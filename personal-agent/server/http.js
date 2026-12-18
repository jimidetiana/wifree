import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createRoutedServer, securityHeaders } from '@wifree/shared/http.js';
import { exchangeRoutes } from '@wifree/shared/exchange-routes.js';
import { taskRoutes } from '@wifree/shared/tasks.js';
import { InputError } from '@wifree/shared/validation.js';
import { verifyAgentMessage } from '@wifree/shared/agent-message.js';
import { defaultOutboxPath } from './modules/reconcile/index.js';
import { allModuleRoutes } from './modules/registry.js';

const contentTypes = {
  '.css': 'text/css; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
};

async function serveStatic(root, pathname, request, response) {
  if (!['GET', 'HEAD'].includes(request.method)) throw new InputError('请求方法不受支持。', 405);
  const name = pathname === '/' ? '/index.html' : pathname;
  let path;
  try {
    path = resolve(root, '.' + decodeURIComponent(name));
  } catch {
    throw new InputError('无效的地址。', 400);
  }
  if (!path.startsWith(root + sep)) throw new InputError('页面不存在。', 404);
  let metadata;
  try {
    metadata = await stat(path);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      throw new InputError(name === '/index.html' ? '请先运行 npm run build，再启动应用。' : '文件不存在。', 404);
    }
    throw error;
  }
  if (!metadata.isFile()) throw new InputError('文件不存在。', 404);
  response.writeHead(200, {
    ...securityHeaders,
    'Content-Type': contentTypes[extname(path)] ?? 'application/octet-stream',
    'Content-Length': metadata.size,
    'Cache-Control': name.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache',
    'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:",
  });
  if (request.method === 'HEAD') return response.end();
  await pipeline(createReadStream(path), response);
}

function localUrl(request) {
  const host = request.headers.host;
  const port = request.socket.localPort;
  const suffix = port === 80 ? '' : ':' + port;
  if (host !== '127.0.0.1' + suffix && host !== 'localhost' + suffix) {
    throw new InputError('请通过本机地址访问 Agent Desk。', 403);
  }
  const origin = 'http://' + host;
  const url = new URL(request.url, origin);
  if (url.origin !== origin || (request.headers.origin && request.headers.origin !== origin)) {
    throw new InputError('请求必须来自本机工作台。', 403);
  }
  return url;
}

// 没有可用池子时仍保留 exchange 路由：会话回 enabled:false，其余动作明确提示先添加池子。
function unavailableExchange() {
  const addPool = () => {
    throw new InputError('尚未连接共享池。请先在「池子」页填写池子网址和交换密钥。', 503);
  };
  return {
    session: () => ({ enabled: false }),
    publications: addPool,
    contacts: addPool,
    invite: addPool,
    contact: addPool,
    accept: addPool,
    messages: addPool,
    send: addPool,
  };
}

export function createHttpServer(desk, {
  dist, middleware, tasks, agentEndpoint = {}, outboxPath = defaultOutboxPath(),
} = {}) {
  const routes = allModuleRoutes(desk, { outboxPath });
  // 智能体地址端点：默认关，配置开启后对外只接受签名协议消息。
  // enabled 可以是函数，读取本地设置后即时生效；环境变量在 Desk 中强制优先。
  const agentEnabled = typeof agentEndpoint.enabled === 'function'
    ? agentEndpoint.enabled
    : () => Boolean(agentEndpoint.enabled);
  const agentRateLimit = agentEndpoint.rateLimitPerMinute ?? 30;
  const agentHits = new Map();
  // 路由始终注册，处理时再检查开关；关闭时行为与「接口不存在」一致。
  routes.push(['POST', /^\/agent$/, (_, body, { request }) => {
    if (!agentEnabled()) throw new InputError('智能体端点未开启。', 404);
    const now = Date.now();
    const ip = request?.socket?.remoteAddress ?? 'unknown';
    const key = ip + '|' + String(body?.sender?.publicKey ?? '').slice(0, 64);
    const hits = (agentHits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= agentRateLimit) throw new InputError('智能体消息太频繁，请稍后再试。', 429);
    hits.push(now);
    agentHits.set(key, hits);
    const message = verifyAgentMessage(body);
    const result = desk.store.insertAgentMessage(message, now);
    return { ok: true, queued: result.created, duplicate: result.duplicate, messageId: message.id };
  }, 202]);
  routes.push(['GET', /^\/agent$/, () => {
    if (!agentEnabled()) throw new InputError('智能体端点未开启。', 404);
    return {
      ok: true, protocolVersion: 2, endpoint: '/agent',
      publicKey: desk.store.agentIdentity().publicKey,
      accepts: 'POST 签名 JSON 消息（invite/negotiate/confirm/payment-link/complete/message）',
    };
  }]);
  if (tasks) routes.push(...taskRoutes(tasks));
  // 始终注册 exchange 路由，处理时动态读取当前池子（Desk.exchange）。
  routes.push(...exchangeRoutes(() => desk.exchange ?? unavailableExchange()));
  return createRoutedServer(routes, {
    locate: (request) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      // /agent 是唯一对外入口（开启时），其余路径仍限本机；关闭时按接口不存在处理。
      if (pathname === '/agent') {
        if (agentEnabled()) return new URL(request.url, 'http://agent.local');
        throw new InputError('接口不存在。', 404);
      }
      return localUrl(request);
    },
    page: (request, response, pathname) => pathname === '/agent'
      ? Promise.reject(new InputError('接口不存在。', 404))
      : middleware
        ? middleware(request, response)
        : serveStatic(dist, pathname, request, response),
  });
}
