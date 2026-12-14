import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createRoutedServer, securityHeaders } from '@wifree/shared/http.js';
import { exchangeRoutes } from '@wifree/shared/exchange-routes.js';
import { publishPersonal } from './publications.js';
import { taskRoutes } from '@wifree/shared/tasks.js';
import { InputError } from '@wifree/shared/validation.js';
import { verifyAgentMessage } from '@wifree/shared/agent-message.js';

function apiRoutes(desk, tasks) {
  const personalCollection = /^\/api\/personal\/([\w-]+)$/;
  const personalItem = /^\/api\/personal\/([\w-]+)\/([\w-]+)$/;
  const publicationStatus = (result) => result.created ? 201 : 200;
  return [
    ['GET', /^\/api\/health$/, () => ({ ok: true })],
    ['GET', /^\/api\/state$/, () => desk.state()],
    ['GET', personalCollection, (kind) => desk.listPersonal(kind)],
    ['POST', personalCollection, (kind, body) => desk.savePersonal(kind, body), 201],
    ['PUT', personalItem, (kind, body, { params }) => desk.savePersonal(kind, body, params[1])],
    ['DELETE', personalItem, (kind, _, { params }) => desk.deletePersonal(kind, params[1])],
    ['POST', /^\/api\/publications$/, (_, body) => publishPersonal(desk, tasks, body), publicationStatus],
    ['GET', /^\/api\/publications\/([^/]+)$/, (id) => desk.publicationStatus(id)],
    ['POST', /^\/api\/personal\/([\w-]+)\/([\w-]+)\/publish$/, (kind, body, { params }) => publishPersonal(desk, tasks, {
      kind, id: params[1], item: body.draft, ttlSeconds: body.ttlSeconds,
    }), publicationStatus],
    ['POST', /^\/api\/providers\/test$/, (_, body) => desk.testProvider(body)],
    ['POST', /^\/api\/providers$/, (_, body) => desk.saveProvider(body), 201],
    ['PUT', /^\/api\/providers\/([\w-]+)$/, (id, body) => desk.saveProvider(body, id)],
    ['DELETE', /^\/api\/providers\/([\w-]+)$/, (id) => desk.deleteProvider(id)],
    ['POST', /^\/api\/agents$/, (_, body) => desk.saveAgent(body), 201],
    ['PUT', /^\/api\/agents\/([\w-]+)$/, (id, body) => desk.saveAgent(body, id)],
    ['DELETE', /^\/api\/agents\/([\w-]+)$/, (id) => desk.deleteAgent(id)],
    ['GET', /^\/api\/agents\/([\w-]+)\/runs$/, (id) => desk.agentRuns(id)],
    ['POST', /^\/api\/agents\/([\w-]+)\/run$/, (id, body) => desk.runAgent(id, body), 202],
    ['POST', /^\/api\/agents\/([\w-]+)\/requirements\/draft$/, (id, body) => desk.draftRequirement(id, body)],
    ['POST', /^\/api\/agents\/([\w-]+)\/drafts\/([\w-]+)$/, (id, body, { params }) => desk.draftPersonal(id, params[1], body)],
    ['GET', /^\/api\/runs\/([\w-]+)$/, (id) => desk.run(id)],
    ['POST', /^\/api\/schedules$/, (_, body) => desk.saveSchedule(body), 201],
    ['PUT', /^\/api\/schedules\/([\w-]+)$/, (id, body) => desk.saveSchedule(body, id)],
    ['DELETE', /^\/api\/schedules\/([\w-]+)$/, (id) => desk.deleteSchedule(id)],
    ['PATCH', /^\/api\/schedules\/([\w-]+)$/, (id, body) => desk.toggleSchedule(id, body.enabled)],
    ['POST', /^\/api\/schedules\/([\w-]+)\/run$/, (id) => desk.runSchedule(id), 202],
    ['POST', /^\/api\/notifications\/read$/, (_, body) => desk.readNotifications(body)],
    ['PUT', /^\/api\/settings\/notifications$/, (_, body) => desk.saveSettings(body)],
    ['POST', /^\/api\/settings\/notifications\/test$/, () => desk.testNotification()],
  ];
}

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

export function createHttpServer(desk, { dist, middleware, tasks, exchange, agentEndpoint = {} } = {}) {
  const routes = apiRoutes(desk, tasks?.service);
  // 智能体地址端点：默认关，配置开启后对外只接受签名协议消息。
  const agentEnabled = Boolean(agentEndpoint.enabled);
  const agentRateLimit = agentEndpoint.rateLimitPerMinute ?? 30;
  const agentHits = new Map();
  if (agentEnabled) {
    routes.push(['POST', /^\/agent$/, (_, body, { request }) => {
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
    routes.push(['GET', /^\/agent$/, () => ({
      ok: true, protocolVersion: 2, endpoint: '/agent',
      publicKey: desk.store.agentIdentity().publicKey,
      accepts: 'POST 签名 JSON 消息（invite/negotiate/confirm/payment-link/complete/message）',
    })]);
  }
  if (tasks) routes.push(...taskRoutes(tasks));
  if (exchange) routes.push(...exchangeRoutes(() => exchange));
  else routes.push(['GET', /^\/api\/exchange$/, () => ({ enabled: false })]);
  return createRoutedServer(routes, {
    locate: (request) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      // /agent 是唯一对外入口（开启时），其余路径仍限本机。
      if (agentEnabled && pathname === '/agent') return new URL(request.url, 'http://agent.local');
      return localUrl(request);
    },
    page: (request, response, pathname) => pathname === '/agent'
      ? Promise.reject(new InputError('接口不存在。', 404))
      : middleware
        ? middleware(request, response)
        : serveStatic(dist, pathname, request, response),
  });
}
