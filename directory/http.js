import http from 'node:http';
import { DirectoryError } from './service.js';

export const MAX_BODY_BYTES = 16 * 1024;

const BASE_HEADERS = Object.freeze({
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': 'Authorization, Content-Type',
  'x-content-type-options': 'nosniff',
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
});

function replyJson(res, status, payload) {
  res.writeHead(status, {
    ...BASE_HEADERS,
    'content-type': 'application/json; charset=utf-8',
  });
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  const declaredLength = Number(req.headers['content-length']);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_BODY_BYTES) {
    req.resume();
    return Promise.reject(new DirectoryError('请求体过大，上限 16KB。', 413));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let rejected = false;

    req.on('data', (chunk) => {
      if (rejected) return;
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        rejected = true;
        req.resume();
        reject(new DirectoryError('请求体过大，上限 16KB。', 413));
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (rejected) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        reject(new DirectoryError('请求体不能为空。', 400));
        return;
      }
      try {
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          reject(new DirectoryError('请求体必须是有效的 JSON 对象。', 400));
          return;
        }
        resolve(parsed);
      } catch {
        reject(new DirectoryError('请求体必须是有效的 JSON 对象。', 400));
      }
    });

    req.on('error', () => {
      if (!rejected) {
        rejected = true;
        reject(new DirectoryError('读取请求体失败。', 400));
      }
    });
  });
}

const POOL_ITEM_PATTERN = /^\/api\/directory\/pools\/([^/]+)$/;

export function createDirectoryHandler(service) {
  return async function handleRequest(req, res) {
    const method = (req.method || 'GET').toUpperCase();

    if (method === 'OPTIONS') {
      res.writeHead(204, BASE_HEADERS);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', 'http://localhost');
    } catch {
      replyJson(res, 400, { error: '请求路径无效。' });
      return;
    }

    const pathname = url.pathname;

    try {
      if (pathname === '/api/directory/health') {
        if (method !== 'GET') {
          replyJson(res, 405, { error: '不支持的请求方法。' });
          return;
        }
        replyJson(res, 200, service.health());
        return;
      }

      if (pathname === '/api/directory/pools') {
        if (method === 'GET') {
          const result = service.listPools({
            q: url.searchParams.get('q') ?? '',
            region: url.searchParams.get('region') ?? '',
            category: url.searchParams.get('category') ?? '',
            access: url.searchParams.get('access') ?? '',
          });
          replyJson(res, 200, result);
          return;
        }
        if (method === 'POST') {
          const body = await readJsonBody(req);
          const clientIp = req.socket?.remoteAddress || 'unknown';
          const result = await service.registerPool(body, { clientIp });
          replyJson(res, 201, result);
          return;
        }
        replyJson(res, 405, { error: '不支持的请求方法。' });
        return;
      }

      const poolMatch = POOL_ITEM_PATTERN.exec(pathname);
      if (poolMatch) {
        let id;
        try {
          id = decodeURIComponent(poolMatch[1]);
        } catch {
          replyJson(res, 400, { error: '池子 ID 格式无效。' });
          return;
        }
        const authorization = req.headers.authorization;
        if (method === 'PUT') {
          const body = await readJsonBody(req);
          const result = await service.updatePool(id, body, { authorization });
          replyJson(res, 200, result);
          return;
        }
        if (method === 'DELETE') {
          const result = service.deletePool(id, { authorization });
          replyJson(res, 200, result);
          return;
        }
        replyJson(res, 405, { error: '不支持的请求方法。' });
        return;
      }

      replyJson(res, 404, { error: '接口不存在。' });
    } catch (err) {
      if (res.headersSent || res.destroyed) return res.destroy();
      if (err instanceof DirectoryError) {
        replyJson(res, err.status, { error: err.message });
        return;
      }
      replyJson(res, 500, { error: '目录服务内部错误。' });
    }
  };
}

export function createDirectoryServer(service) {
  return http.createServer(createDirectoryHandler(service));
}
