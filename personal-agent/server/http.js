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
import { defaultOutboxPath, readOutbox } from './outbox.js';

function apiRoutes(desk, { outboxPath = defaultOutboxPath() } = {}) {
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
    // 本地已解决标记：只改本地存储，不发布、不调用池子。
    ['PATCH', /^\/api\/personal\/([\w-]+)\/([\w-]+)\/solved$/, (kind, body, { params }) => (
      desk.setPersonalSolved(kind, params[1], body?.solved)
    )],
    // 一键展示页：返回可直接预览/下载的静态 HTML 文本，不落盘、不对公网暴露。
    ['GET', /^\/api\/showcase$/, (_, __, { query }) => desk.showcase(query?.get('contact'))],
    // 发布走 Desk.tasks 动态取值：当前手动池子优先，否则本地/环境变量任务后台。
    ['POST', /^\/api\/publications$/, (_, body) => publishPersonal(desk, desk.tasks, body), publicationStatus],
    ['GET', /^\/api\/publications\/([^/]+)$/, (id) => desk.publicationStatus(id)],
    ['POST', /^\/api\/personal\/([\w-]+)\/([\w-]+)\/publish$/, (kind, body, { params }) => publishPersonal(desk, desk.tasks, {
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
    // 智能体收件箱本机 API：与对外的 /agent 分开，仍走 localUrl 本机校验。
    ['GET', /^\/api\/agent-endpoint$/, (_, __, { request }) => desk.agentEndpointInfo(request)],
    ['PUT', /^\/api\/agent-endpoint$/, (_, body, { request }) => desk.saveAgentEndpoint(body, request)],
    ['GET', /^\/api\/agent-inbox$/, () => desk.agentInbox()],
    ['POST', /^\/api\/agent-inbox\/([\w-]+)\/read$/, (id) => desk.readAgentMessage(id)],
    // 池对账只读视图 + 邮箱发件队列只读查看；路径由服务端配置，请求参数不能指定。
    ['GET', /^\/api\/pool-reconcile$/, () => desk.poolReconcile()],
    ['GET', /^\/api\/pool-outbox$/, () => readOutbox(outboxPath)],
    // 手动池子清单：只回脱敏字段（hasKey/verified），密钥与令牌永不回显。
    ['GET', /^\/api\/pools$/, () => desk.listPools()],
    ['POST', /^\/api\/pools$/, (_, body) => desk.savePool(body), 201],
    ['POST', /^\/api\/pools\/probe$/, (_, body) => desk.probePool(body?.url)],
    ['PUT', /^\/api\/pools\/([\w-]+)$/, (id, body) => desk.savePool(body, id)],
    ['DELETE', /^\/api\/pools\/([\w-]+)$/, (id) => desk.deletePool(id)],
    ['POST', /^\/api\/pools\/([\w-]+)\/select$/, (id) => desk.selectPool(id)],
    // 店铺模块（我的页内，可开关）：本机 API，不对外暴露。
    ['GET', /^\/api\/shop$/, () => desk.shop()],
    ['PUT', /^\/api\/shop$/, (_, body) => desk.saveShop(body)],
    ['GET', /^\/api\/shop\/page$/, () => desk.shopPage()],
    ['POST', /^\/api\/shop\/copy$/, (_, body) => desk.shopCopy(body)],
    // 定向联系配送判定：供守护/界面在收到买家精确地址后调用；不打印精确地址。
    ['POST', /^\/api\/shop\/delivery-judge$/, (_, body) => desk.judgeDelivery(body)],
    // 买家常用地址：精确地址只存本机 app_settings.addresses，不进池子。
    ['GET', /^\/api\/addresses$/, () => desk.addresses()],
    ['POST', /^\/api\/addresses$/, (_, body) => desk.saveAddress(body), 201],
    ['PUT', /^\/api\/addresses\/([\w-]+)$/, (id, body) => desk.saveAddress(body, id)],
    ['DELETE', /^\/api\/addresses\/([\w-]+)$/, (id) => desk.deleteAddress(id)],
    // AI 开发：生成单文件 HTML 页面。具体动作路由必须排在 /:id 之前，避免被项目编号吞掉。
    // 生成/改版只在模型调用完成后返回；页面仅在本机保存，不接触池协议。
    ['GET', /^\/api\/dev-pages$/, () => desk.listDevPages()],
    ['POST', /^\/api\/dev-pages\/generate$/, (_, body) => desk.generateDevPage(body)],
    ['GET', /^\/api\/dev-pages\/([\w-]+)$/, (id) => desk.getDevPage(id)],
    ['DELETE', /^\/api\/dev-pages\/([\w-]+)$/, (id) => desk.deleteDevPage(id)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/revise$/, (id, body) => desk.reviseDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/rollback$/, (id, body) => desk.rollbackDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/publish$/, (id, body) => desk.publishDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/unpublish$/, (id) => desk.unpublishDevPage(id)],
    ['GET', /^\/api\/dev-pages\/([\w-]+)\/export$/, (id, _, { query }) => desk.exportDevPage(id, query?.get('version'))],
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
  const routes = apiRoutes(desk, { outboxPath });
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
