import { createHash, timingSafeEqual } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { buffer } from 'node:stream/consumers';
import { gatewayDefaults, healthPath, parseHttpUrl } from './config.js';
import { DeadlineError, logJson, replyJson, securityHeaders, withDeadline } from './http.js';
import { createAuthBan, createRateLimiter } from './limits.js';

const methods = new Set(['GET', 'POST', 'PATCH', 'DELETE']);
const hopByHop = [
  'connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer', 'upgrade',
  'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'host',
];
const exchangeHeader = 'x-agent-desk-exchange-key';

function stripHopByHop(headers) {
  const connection = new Set(String(headers.connection ?? '').split(',').map((name) => name.trim().toLowerCase()));
  return Object.fromEntries(Object.entries(headers).filter(([name]) => !hopByHop.includes(name) && !connection.has(name)));
}

function isCredential(value) {
  return typeof value === 'string' && value.length === 64 && /^[a-f0-9]+$/.test(value);
}

function singleHeader(request, headers, name) {
  if ((request.headersDistinct?.[name]?.length ?? 1) !== 1) return undefined;
  return typeof headers[name] === 'string' ? headers[name] : undefined;
}

async function readBody(request, limit) {
  if (Number(request.headers['content-length']) > limit) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.byteLength;
    if (size > limit) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}

function proxyRequest(target, { body, ...options }) {
  const request = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const upstream = request(target, options, async (response) => {
      try {
        resolve({ status: response.statusCode, headers: response.headers, body: await buffer(response) });
      } catch (error) {
        reject(error);
      }
    });
    upstream.once('error', reject);
    upstream.end(body);
  });
}

export function createGatewayHandler(options = {}) {
  const {
    upstream, maxBodyBytes, upstreamTimeoutMs, ipRateLimit, tokenRateLimit,
    authFailureThreshold, authFailureWindowMs, authBanMs, exchangeKey,
    now = Date.now, logger = console.log, request: forward = proxyRequest,
  } = { ...gatewayDefaults, ...options };
  const target = parseHttpUrl(upstream, 'WIFREE_SHELL_UPSTREAM', true);
  if (exchangeKey !== undefined && !isCredential(exchangeKey)) {
    throw new Error('AGENT_DESK_EXCHANGE_KEY must be 64 lowercase hexadecimal characters.');
  }
  const expectedKey = exchangeKey === undefined ? null : Buffer.from(exchangeKey, 'hex');
  const takeIp = createRateLimiter({ limit: ipRateLimit, now });
  const takeToken = createRateLimiter({ limit: tokenRateLimit, now });
  const ban = createAuthBan({ threshold: authFailureThreshold, windowMs: authFailureWindowMs, banMs: authBanMs, now });

  return async function gateway(request, response) {
    const startedAt = now();
    const ip = request.socket.remoteAddress ?? null;
    const originForm = request.url.startsWith('/') && !request.url.startsWith('//') && !request.url.startsWith('/\\');
    const path = originForm ? new URL(request.url, 'http://localhost').pathname : null;
    const headers = stripHopByHop(request.headers);
    const authorization = singleHeader(request, headers, 'authorization');
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    const tokenHash = isCredential(token) ? createHash('sha256').update(token).digest('hex') : null;

    function reject(status, error, headers) {
      const unreadBody = !request.readableEnded &&
        (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding']);
      replyJson(response, status, { error }, unreadBody ? { ...headers, connection: 'close' } : headers);
    }

    try {
      if (!request.url.startsWith('/api/') || !path?.startsWith('/api/')) return reject(404, 'Not found.');
      if (!methods.has(request.method)) return reject(405, 'Method not allowed.', { allow: [...methods].join(', ') });
      if (ban.isBanned(ip)) return reject(403, 'Temporarily banned.');
      const ipRetry = takeIp(ip);
      if (ipRetry) return reject(429, 'Too many requests.', { 'retry-after': String(ipRetry) });

      const anonymous = request.method === 'GET' && path === healthPath;
      if (!anonymous) {
        const key = singleHeader(request, headers, exchangeHeader);
        if (!tokenHash || !isCredential(key) || (expectedKey && !timingSafeEqual(expectedKey, Buffer.from(key, 'hex')))) {
          if (ban.recordFailure(ip)) return reject(403, 'Temporarily banned.');
          return reject(401, 'Invalid credentials.');
        }
      }
      const tokenRetry = tokenHash ? takeToken(tokenHash) : 0;
      if (tokenRetry) return reject(429, 'Too many requests.', { 'retry-after': String(tokenRetry) });

      let body;
      try {
        body = await readBody(request, maxBodyBytes);
      } catch {
        if (!response.destroyed) reject(400, 'Invalid request body.');
        return;
      }
      if (body === null) return reject(413, 'Request body too large.');
      if (response.destroyed) return;

      delete headers.forwarded;
      delete headers['x-forwarded-for'];
      if (ip) headers['x-forwarded-for'] = ip;
      headers['x-forwarded-proto'] = request.socket.encrypted ? 'https' : 'http';
      if (body.length || Object.hasOwn(request.headers, 'content-length')) headers['content-length'] = String(body.length);

      const client = new AbortController();
      const onClose = () => client.abort();
      response.once('close', onClose);
      let result;
      try {
        result = await withDeadline(upstreamTimeoutMs, (deadline) => forward(target, {
          path: request.url, method: request.method, headers, body, signal: AbortSignal.any([deadline, client.signal]),
        }));
      } catch (error) {
        if (!response.destroyed) {
          if (error instanceof DeadlineError) return reject(504, 'Upstream timed out.');
          return reject(502, 'Upstream unavailable.');
        }
        return;
      } finally {
        response.off('close', onClose);
      }
      if (response.destroyed) return;
      if (!anonymous) {
        // 交换密钥已在网关本地验过（expectedKey 匹配）时，上游 401 是
        // 资源级授权问题、不是猜密钥，不计入封禁；否则正常客户端轮询
        // 旧条目会把同 IP 的全部池流量一起封掉。无本地密钥可验时才计数。
        if (result.status === 401 && !expectedKey) {
          if (ban.recordFailure(ip)) return reject(403, 'Temporarily banned.');
        } else if (expectedKey || (result.status >= 200 && result.status < 300)) {
          ban.recordSuccess(ip);
        }
      }
      response.writeHead(result.status, { ...stripHopByHop(result.headers), ...securityHeaders });
      response.end(result.body);
    } catch {
      if (response.headersSent) response.destroy();
      else if (!response.destroyed) reject(500, 'Gateway error.');
    } finally {
      logJson(logger, {
        time: new Date(startedAt).toISOString(),
        method: request.method,
        path: path?.replace(/[a-f0-9]{64}/gi, '[redacted]') ?? null,
        status: response.headersSent ? response.statusCode : 499,
        durationMs: Math.max(0, now() - startedAt),
        ip,
        tokenHash: tokenHash?.slice(0, 12) ?? null,
      });
    }
  };
}
