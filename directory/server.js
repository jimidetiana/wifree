import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDirectoryServer } from './http.js';
import { createDirectoryService, DEFAULT_PROBE_INTERVAL_MS } from './service.js';

const MAX_TIMER_MS = 2_147_483_647;

export function readDirectoryConfig(env = process.env) {
  const host = env.WIFREE_DIRECTORY_HOST || '127.0.0.1';
  const rawPort = env.WIFREE_DIRECTORY_PORT ?? '4187';
  const port = Number(rawPort);
  if (!/^\d+$/.test(String(rawPort)) || !Number.isInteger(port) || port <= 0 || port > 65_535) {
    throw new Error('WIFREE_DIRECTORY_PORT 应为 1 到 65535 的有效端口。');
  }

  const rawDb = env.WIFREE_DIRECTORY_DB || './data/directory.sqlite';
  const dbPath = rawDb === ':memory:' ? ':memory:' : resolve(rawDb);

  const rawProbe = env.WIFREE_DIRECTORY_PROBE_MS;
  let probeIntervalMs = DEFAULT_PROBE_INTERVAL_MS;
  if (rawProbe !== undefined && rawProbe !== '') {
    const parsed = Number(rawProbe);
    if (!/^\d+$/.test(String(rawProbe)) || !Number.isSafeInteger(parsed) || parsed < 0 || parsed > MAX_TIMER_MS) {
      throw new Error(`WIFREE_DIRECTORY_PROBE_MS 应为 0 到 ${MAX_TIMER_MS} 的整数毫秒。`);
    }
    probeIntervalMs = parsed;
  }

  const adminToken = env.WIFREE_DIRECTORY_ADMIN_TOKEN || undefined;

  return { host, port, dbPath, probeIntervalMs, adminToken };
}

function main() {
  const config = readDirectoryConfig(process.env);
  const service = createDirectoryService({
    dbPath: config.dbPath,
    adminToken: config.adminToken,
    probeIntervalMs: config.probeIntervalMs,
  });
  const server = createDirectoryServer(service);

  let closing = false;
  function stop() {
    if (closing) return;
    closing = true;
    service.stop();
    server.close(() => {
      service.close();
    });
  }

  server.on('error', (error) => {
    console.error(error.code === 'EADDRINUSE' ? '目录服务端口已被占用。' : '无法启动目录服务。');
    process.exitCode = 1;
    stop();
  });

  server.listen(config.port, config.host, () => {
    service.start();
    console.log(`WiFree 目录服务已启动，监听 ${config.host}:${config.port}`);
  });

  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    main();
  } catch (error) {
    console.error('目录服务启动失败。', error.message);
    process.exitCode = 1;
  }
}
