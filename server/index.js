import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createClient } from '@redis/client';
import { Desk } from './desk.js';
import { createHttpServer } from './http.js';
import { createRedisTaskStore } from './redis-tasks.js';
import { createStore } from './store.js';
import { Tasks } from './tasks.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = resolve(process.env.AGENT_DESK_DATA_DIR || join(root, 'data'));
const port = Number(process.env.AGENT_DESK_PORT || 4173);
const development = process.argv.includes('--dev');

function createPrivateFile(file, contents) {
  try {
    writeFileSync(file, contents, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}

function loadKey(file, database) {
  if (!existsSync(file)) {
    if (existsSync(database)) throw new Error('缺少本地凭据文件，请恢复数据目录中的 credentials.key。');
    createPrivateFile(file, randomBytes(32));
  }
  const key = readFileSync(file);
  if (key.length !== 32) throw new Error('本地凭据文件损坏，请从备份恢复。');
  return key;
}

function loadTaskToken(file) {
  if (!existsSync(file)) createPrivateFile(file, randomBytes(32).toString('hex'));
  const token = readFileSync(file, 'utf8').trim();
  if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('任务 API 令牌文件损坏。');
  return token;
}

async function main() {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('AGENT_DESK_PORT 应为有效端口。');
  const dist = join(root, 'dist');
  if (!development && !existsSync(join(dist, 'index.html'))) throw new Error('请先运行 npm run build。');
  const vite = development
    ? await (await import('vite')).createServer({
      root,
      // Deleting Vite's bundled config after import triggers Node's watcher.
      configLoader: 'native',
      server: { middlewareMode: true },
      appType: 'spa',
    })
    : null;
  mkdirSync(dataDir, { recursive: true });
  const token = loadTaskToken(join(dataDir, 'tasks-api.token'));
  const redis = createClient({
    url: process.env.AGENT_DESK_REDIS_URL || 'redis://127.0.0.1:6380',
    disableOfflineQueue: true,
    socket: { connectTimeout: 1000, reconnectStrategy: (attempt) => Math.min(250 * (attempt + 1), 3000) },
  });
  // Task routes report availability while the client reconnects.
  redis.on('error', () => {});
  const database = join(dataDir, 'agent-desk.sqlite');
  const store = createStore(database, loadKey(join(dataDir, 'credentials.key'), database));
  const tasks = { service: new Tasks(createRedisTaskStore(redis, token)), token };
  const desk = new Desk(store, { tasks: tasks.service });
  const server = createHttpServer(desk, { dist, middleware: vite?.middlewares, tasks });
  server.on('error', async (error) => {
    console.error(error.code === 'EADDRINUSE' ? '本地端口已被占用。' : '无法启动本地服务。');
    await vite?.close();
    store.close();
    process.exitCode = 1;
  });
  server.listen(port, '127.0.0.1', () => {
    desk.start();
    void redis.connect().catch(() => {});
    console.log('Agent Desk 已启动，打开 http://127.0.0.1:' + port);
  });
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    const closed = new Promise((done) => server.close(done));
    await vite?.close();
    await closed;
    if (redis.isOpen) redis.destroy();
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
