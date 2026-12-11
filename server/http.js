import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { exchangeRoutes } from './exchange-routes.js';
import { publishPersonal } from './publications.js';
import { taskRoutes } from './tasks.js';
import { InputError } from './validation.js';

const maxBodyBytes = 256 * 1024;
const securityHeaders = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
};

function reply(response, status, payload) {
  response.writeHead(status, {
    ...securityHeaders,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  response.end(JSON.stringify(payload));
}

async function readBody(request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new InputError('请求内容应为 JSON。', 415);
  }
  if (Number(request.headers['content-length']) > maxBodyBytes) {
    request.resume();
    throw new InputError('请求内容过长。', 413);
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > maxBodyBytes) {
      request.resume();
      throw new InputError('请求内容过长。', 413);
    }
    chunks.push(chunk);
  }
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error();
    return parsed;
  } catch {
    throw new InputError('请求内容应为有效的 JSON 对象。');
  }
}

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

export function createRoutedServer(routes, { locate = (request) => new URL(request.url, 'http://localhost'), page } = {}) {
  return createServer(async (request, response) => {
    try {
      const url = locate(request);
      if (page && !url.pathname.startsWith('/api/')) return await page(request, response, url.pathname);
      for (const [method, pattern, action, status = 200, authorize] of routes) {
        if (method !== request.method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        const actor = authorize?.(request.headers);
        const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(request) : undefined;
        const result = await action(match[1], body, {
          query: url.searchParams, headers: request.headers, params: match.slice(1), actor,
        });
        const code = typeof status === 'function' ? status(result) : status;
        return reply(response, code, result ?? { ok: true });
      }
      throw new InputError('接口不存在。', 404);
    } catch (error) {
      if (response.headersSent || response.destroyed) return response.destroy();
      if (error instanceof InputError) return reply(response, error.status, { error: error.message });
      console.error('应用处理请求失败。', error.code ?? error.name);
      reply(response, 500, { error: '应用处理请求失败，请重试。' });
    }
  });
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

export function createHttpServer(desk, { dist, middleware, tasks, exchange } = {}) {
  const routes = apiRoutes(desk, tasks?.service);
  if (tasks) routes.push(...taskRoutes(tasks));
  if (exchange) routes.push(...exchangeRoutes(() => exchange));
  else routes.push(['GET', /^\/api\/exchange$/, () => ({ enabled: false })]);
  return createRoutedServer(routes, {
    locate: localUrl,
    page: (request, response, pathname) => middleware
      ? middleware(request, response)
      : serveStatic(dist, pathname, request, response),
  });
}
