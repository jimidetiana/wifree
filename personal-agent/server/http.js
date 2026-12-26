import { timingSafeEqual } from 'node:crypto';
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
  // /shop 是店铺独立网页（顾客页），与根路径共用同一 SPA 入口，
  // 客户端按 pathname 只渲染店铺、不带工作站导航。
  const name = pathname === '/' || pathname === '/shop' || pathname === '/shop/'
    ? '/index.html' : pathname;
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
    withdraw: addPool,
    decline: addPool,
  };
}

// 预览模式（AGENT_DESK_PREVIEW_KEY）：部署到服务器供本人远程查看时开启。
// 开启后允许非本机 Host，但除登录页外全部要求口令（Cookie 或 Bearer）；
// 未开启时行为不变，仍只限本机。口令只存服务器 .env，不进代码。
// Cookie 不区分端口：同一 IP 上 4185/4186 两实例若同名会互相覆盖、登录互斥，
// 故 Cookie 名带本实例监听端口（preview_key_4185），两实例可同时登录。
export function previewCookieName(request) {
  const port = request?.socket?.localPort;
  return Number.isInteger(port) && port > 0 ? `preview_key_${port}` : 'preview_key';
}

function previewAuthed(request, previewKey) {
  const bearer = /^Bearer\s+(.+)$/.exec(request.headers.authorization ?? '')?.[1];
  const name = previewCookieName(request).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cookie = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(request.headers.cookie ?? '')?.[1];
  const given = bearer ?? (cookie ? decodeURIComponent(cookie) : '');
  const a = Buffer.from(given);
  const b = Buffer.from(previewKey);
  return a.length === b.length && timingSafeEqual(a, b);
}

function previewLoginPage(response, wrong, next = '/') {
  // 登录后只回跳站内已知页面，避免开放重定向。
  const destination = ['/', '/shop', '/shop/'].includes(next) ? next : '/';
  response.writeHead(wrong ? 401 : 200, {
    ...securityHeaders, 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store',
  });
  response.end(`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>Agent Desk 预览</title></head>
<body style="font-family:system-ui;max-width:22rem;margin:18vh auto;padding:0 1rem">
<h1 style="font-size:1.25rem">Agent Desk 预览版</h1>
${wrong ? '<p style="color:#c00">口令不对，请重试。</p>' : ''}
<form method="get" action="/preview-login">
<input type="hidden" name="next" value="${destination}">
<label>预览口令 <input type="password" name="key" autofocus required
 style="display:block;width:100%;margin:.5rem 0 1rem;padding:.6rem;box-sizing:border-box"></label>
<button style="padding:.6rem 1.4rem">进入</button></form></body></html>`);
}

export function createHttpServer(desk, {
  dist, middleware, tasks, agentEndpoint = {}, outboxPath = defaultOutboxPath(), previewKey = '',
} = {}) {
  const routes = allModuleRoutes(desk, { outboxPath });
  // 智能体地址端点：默认关，配置开启后对外只接受签名协议消息。
  // enabled 可以是函数，读取本地设置后即时生效；环境变量在 Desk 中强制优先。
  const agentEnabled = typeof agentEndpoint.enabled === 'function'
    ? agentEndpoint.enabled
    : () => Boolean(agentEndpoint.enabled);
  const agentRateLimit = agentEndpoint.rateLimitPerMinute ?? 30;
  const agentHits = new Map();
  let lastAgentHitsSweep = 0;
  const sweepAgentHits = (now) => {
    for (const [k, times] of agentHits) {
      const fresh = times.filter((t) => now - t < 60_000);
      if (fresh.length === 0) agentHits.delete(k);
      else if (fresh.length !== times.length) agentHits.set(k, fresh);
    }
    lastAgentHitsSweep = now;
  };
  // 路由始终注册，处理时再检查开关；关闭时行为与「接口不存在」一致。
  routes.push(['POST', /^\/agent$/, (_, body, { request }) => {
    if (!agentEnabled()) throw new InputError('智能体端点未开启。', 404);
    const now = Date.now();
    if (now - lastAgentHitsSweep >= 60_000 || (agentHits.size > 1000 && now - lastAgentHitsSweep >= 5_000)) {
      sweepAgentHits(now);
    }
    const ip = request?.socket?.remoteAddress ?? 'unknown';
    const key = ip + '|' + String(body?.sender?.publicKey ?? '').slice(0, 64);
    const hits = (agentHits.get(key) ?? []).filter((t) => now - t < 60_000);
    if (hits.length >= agentRateLimit) {
      if (hits.length === 0) agentHits.delete(key);
      throw new InputError('智能体消息太频繁，请稍后再试。', 429);
    }
    hits.push(now);
    agentHits.set(key, hits);
    const message = verifyAgentMessage(body);
    // 协商信封：引擎校验后落个人端协商表，不进普通收件箱；
    // 收敛拦截（重复报价等）以结构化错误码拒收，发送方据此修正。
    if (message.type === 'negotiate' && message.content?.negotiation) {
      return desk.receiveNegotiation(message);
    }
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
  // 始终注册 exchange 路由，处理时动态读取当前池子。
  // poolService 把 v2 摘要与旧条目合并，池子页与助手看到同一批条目。
  routes.push(...exchangeRoutes(() => desk.poolService() ?? unavailableExchange()));
  routes.push(
    ['POST', /^\/api\/exchange\/publications\/([0-9a-f-]{36})\/withdraw$/,
      (id) => (desk.poolService() ?? unavailableExchange()).withdraw(id)],
    ['POST', /^\/api\/exchange\/contacts\/([0-9a-f-]{36})\/decline$/,
      (id) => (desk.poolService() ?? unavailableExchange()).decline(id)],
  );
  return createRoutedServer(routes, {
    locate: (request) => {
      const pathname = new URL(request.url, 'http://localhost').pathname;
      // /agent 是唯一对外入口（开启时），其余路径仍限本机；关闭时按接口不存在处理。
      if (pathname === '/agent') {
        if (agentEnabled()) return new URL(request.url, 'http://agent.local');
        throw new InputError('接口不存在。', 404);
      }
      // 对外层：/public/* 无需主人登录（公开主页 + 访客对话），
      // 只暴露脱敏 DTO 与访客令牌接口；/api/* 管理层鉴权不变。
      if (pathname === '/public' || pathname.startsWith('/public/')) {
        return new URL(request.url, 'http://public.local');
      }
      // App 配对兑换：唯一公开的 /api 入口，靠一次性短时配对码+服务层限流保护。
      if (pathname === '/api/pairing/redeem') return new URL(request.url, 'http://pairing.local');
      // App 配对令牌（扫码兑换的长期令牌）与预览口令并存，任一通过即可访问。
      const bearer = /^Bearer\s+(.+)$/.exec(request.headers.authorization ?? '')?.[1];
      if (bearer && desk.verifyAppToken?.(bearer)) return new URL(request.url, 'http://app.local');
      if (previewKey) {
        const url = new URL(request.url, 'http://preview.local');
        if (pathname === '/preview-login' || previewAuthed(request, previewKey)) return url;
        if (pathname.startsWith('/api/')) throw new InputError('预览口令不对或未登录。', 401);
        return url; // 页面请求交给 page 显示登录页
      }
      return localUrl(request);
    },
    page: (request, response, pathname) => {
      if (pathname === '/agent') return Promise.reject(new InputError('接口不存在。', 404));
      // 对外主页服务端原生渲染（/public/<slug>），不经工作站 SPA、不带管理导航。
      const publicPage = /^\/public\/([a-z0-9-]+)\/?$/.exec(pathname);
      if (publicPage) {
        try {
          const html = desk.publicPageHtml(publicPage[1]);
          response.writeHead(200, {
            ...securityHeaders,
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'self'; frame-ancestors 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; img-src 'self' data:; script-src 'unsafe-inline'; style-src 'unsafe-inline'",
          });
          return response.end(html);
        } catch (error) {
          return Promise.reject(error);
        }
      }
      if (pathname === '/public' || pathname.startsWith('/public/')) {
        return Promise.reject(new InputError('对外主页不存在。', 404));
      }
      if (previewKey && pathname === '/preview-login') {
        const params = new URL(request.url, 'http://preview.local').searchParams;
        const key = params.get('key') ?? '';
        const next = params.get('next') ?? '/';
        const destination = ['/', '/shop', '/shop/'].includes(next) ? next : '/';
        const a = Buffer.from(key); const b = Buffer.from(previewKey);
        if (a.length !== b.length || !timingSafeEqual(a, b)) return previewLoginPage(response, true, destination);
        response.writeHead(302, {
          ...securityHeaders, Location: destination,
          'Set-Cookie': `${previewCookieName(request)}=${encodeURIComponent(key)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
        });
        return response.end();
      }
      // 预览口令整体保护（含 /shop 独立页）：未登录先输口令，登录后回跳原页。
      // 真实对外时只公开 /shop 与下单接口，其余页面/API 继续要求口令。
      if (previewKey && !previewAuthed(request, previewKey)) return previewLoginPage(response, false, pathname);
      return middleware
        ? middleware(request, response)
        : serveStatic(dist, pathname, request, response);
    },
  });
}
