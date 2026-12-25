import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPrivateFile, loadToken } from '@wifree/shared/credentials.js';
import { Desk } from './desk.js';
import { createExchangeClient } from './modules/exchange/index.js';
import { createHttpServer } from './http.js';
import { createRedisTaskStore, createTaskRedis } from '@wifree/shared/redis-tasks.js';
import { createStore } from './modules/core/index.js';
import { defaultOutboxPath } from './modules/reconcile/index.js';
import { defaultDesiredStatePath } from './modules/reconcile/index.js';
import { Tasks } from '@wifree/shared/tasks.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.AGENT_DESK_DATA_DIR || join(root, 'data'));
const port = Number(process.env.AGENT_DESK_PORT || 4173);
const host = process.env.AGENT_DESK_HOST || '127.0.0.1';
const development = process.argv.includes('--dev');

function loadKey(file, database) {
  if (!existsSync(file)) {
    if (existsSync(database)) throw new Error('缺少本地凭据文件，请恢复数据目录中的 credentials.key。');
    createPrivateFile(file, randomBytes(32));
  }
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error('本地凭据文件损坏，请从备份恢复。');
  return key;
}

async function main() {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('AGENT_DESK_PORT 应为有效端口。');
  const dist = join(root, 'dist');
  if (!development && !existsSync(join(dist, 'index.html'))) throw new Error('请先运行 npm run build。');
  mkdirSync(dataDir, { recursive: true });
  const token = loadToken(join(dataDir, 'tasks-api.token'), '任务 API');
  const exchange = process.env.AGENT_DESK_EXCHANGE_URL ? createExchangeClient({
    url: process.env.AGENT_DESK_EXCHANGE_URL,
    key: process.env.AGENT_DESK_EXCHANGE_KEY,
    token: loadToken(join(dataDir, 'exchange-client.token'), '客户端'),
    name: process.env.AGENT_DESK_CLIENT_NAME,
  }) : null;
  const vite = development
    ? await (await import('vite')).createServer({
      root,
      // Deleting Vite's bundled config after import triggers Node's watcher.
      configLoader: 'native',
      server: { middlewareMode: true },
      appType: 'spa',
    })
    : null;
  const redis = exchange ? null : createTaskRedis();
  const database = join(dataDir, 'agent-desk.sqlite');
  const store = createStore(database, loadKey(join(dataDir, 'credentials.key'), database));
  const tasks = { service: exchange?.tasks ?? new Tasks(createRedisTaskStore(redis, token)), token };
  // 环境变量池作为回退：界面手动添加并选中的池子优先。
  const desk = new Desk(store, {
    tasks: tasks.service, exchange, desiredStatePath: defaultDesiredStatePath(), dataDir,
    clientName: process.env.AGENT_DESK_CLIENT_NAME,
  });
  const server = createHttpServer(desk, {
    dist, middleware: vite?.middlewares, tasks,
    outboxPath: defaultOutboxPath(),
    // 端点开关持久化在本机设置里，界面保存后即时生效；环境变量强制开启。
    agentEndpoint: { enabled: () => desk.agentEndpointEnabled() },
    // 预览部署（服务器）时设置口令，允许远程访问但全部要求口令；本地不设置。
    previewKey: process.env.AGENT_DESK_PREVIEW_KEY || '',
  });
  server.on('error', async (error) => {
    console.error(error.code === 'EADDRINUSE' ? '本地端口已被占用。' : '无法启动本地服务。');
    await vite?.close();
    store.close();
    process.exitCode = 1;
  });
  server.listen(port, host, () => {
    desk.start();
    void redis?.connect().catch(() => {});
    console.log('Agent Desk 已启动，打开 http://127.0.0.1:' + port);
  });
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    const closed = new Promise((done) => server.close(done));
    await vite?.close();
    await closed;
    if (redis?.isOpen) redis.destroy();
    await desk.stop();
    store.close();
  }
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

main().catch((error) => {
  console.error('Agent Desk 启动失败。' , error.message);
  process.exitCode = 1;
});
