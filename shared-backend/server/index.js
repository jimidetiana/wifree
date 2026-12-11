import { mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadToken } from '@wifree/shared/credentials.js';
import { createExchangeStore } from './exchange-store.js';
import { createExchangeServer } from './exchange.js';
import { createRedisTaskStore, createTaskRedis } from '@wifree/shared/redis-tasks.js';
import { Tasks } from '@wifree/shared/tasks.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function main() {
  const port = Number(process.env.AGENT_DESK_EXCHANGE_PORT || 4180);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error('AGENT_DESK_EXCHANGE_PORT 应为有效端口。');
  const host = process.env.AGENT_DESK_EXCHANGE_HOST || '127.0.0.1';
  const data = resolve(process.env.AGENT_DESK_EXCHANGE_DATA_DIR || join(root, 'data'));
  mkdirSync(data, { recursive: true });
  const key = process.env.AGENT_DESK_EXCHANGE_KEY || loadToken(join(data, 'exchange-api.token'), '共享需求后台');
  const namespace = loadToken(join(data, 'tasks-api.token'), '共享任务');
  const redis = createTaskRedis();
  const store = createExchangeStore(join(data, 'exchange.sqlite'));
  const server = createExchangeServer(store, new Tasks(createRedisTaskStore(redis, namespace)), key);

  let closing = false;
  function stop() {
    if (closing) return;
    closing = true;
    server.close(() => {
      if (redis.isOpen) redis.destroy();
      store.close();
    });
  }
  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? '共享需求后台端口已被占用。' : '无法启动共享需求后台。');
    process.exitCode = 1;
    stop();
  });
  server.listen(port, host, () => {
    void redis.connect().catch(() => {});
    console.log('共享需求后台已启动，端口 ' + port);
  });
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

try {
  main();
} catch (error) {
  console.error('共享需求后台启动失败。', error.message);
  process.exitCode = 1;
}
