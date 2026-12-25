import { createServer } from 'node:http';
import { InputError } from './validation.js';

const maxBodyBytes = 256 * 1024;
export const securityHeaders = {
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

export function createRoutedServer(routes, { locate = (request) => new URL(request.url, 'http://localhost'), page } = {}) {
  return createServer(async (request, response) => {
    try {
      const url = locate(request);
      const hasRoute = routes.some(([method, pattern]) => method === request.method && pattern.test(url.pathname));
      if (page && !url.pathname.startsWith('/api/') && !hasRoute) return await page(request, response, url.pathname);
      for (const [method, pattern, action, status = 200, authorize] of routes) {
        if (method !== request.method) continue;
        const match = pattern.exec(url.pathname);
        if (!match) continue;
        const actor = authorize?.(request.headers);
        const body = ['POST', 'PUT', 'PATCH'].includes(method) ? await readBody(request) : undefined;
        const result = await action(match[1], body, {
          query: url.searchParams, headers: request.headers, params: match.slice(1), actor, request,
        });
        const code = typeof status === 'function' ? status(result) : status;
        return reply(response, code, result ?? { ok: true });
      }
      throw new InputError('接口不存在。', 404);
    } catch (error) {
      if (response.headersSent || response.destroyed) return response.destroy();
      if (error instanceof InputError) {
        return reply(response, error.status, {
          error: error.message,
          ...(error.code ? { code: error.code } : {}),
          ...(error.hint ? { hint: error.hint } : {}),
        });
      }
      console.error('应用处理请求失败。', error.code ?? error.name);
      reply(response, 500, { error: '应用处理请求失败，请重试。' });
    }
  });
}
