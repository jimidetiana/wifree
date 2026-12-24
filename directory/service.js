import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { createDirectoryStore } from './store.js';

export const DIRECTORY_VERSION = '1.0.0';
export const DEFAULT_PROBE_INTERVAL_MS = 300_000;
export const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
export const DEFAULT_MAX_PROBE_BYTES = 64 * 1024;
export const DEFAULT_RATE_LIMIT_MAX = 10;
export const DEFAULT_RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000;

const ALLOWED_ACCESS = new Set(['open', 'invite', 'organization']);
const BLOCKED_HOSTS = new Set([
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  '::ffff:169.254.169.254',
  '::ffff:a9fe:a9fe',
]);

function isBlockedHost(hostname) {
  if (!hostname) return true;
  if (BLOCKED_HOSTS.has(hostname)) return true;
  if (hostname.startsWith('169.254.')) return true;
  return false;
}

export class DirectoryError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'DirectoryError';
    this.status = status;
  }
}

export function sha256Hex(value) {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function timingSafeMatchHash(rawToken, expectedHexHash) {
  if (typeof rawToken !== 'string' || !rawToken) return false;
  const actual = createHash('sha256').update(rawToken, 'utf8').digest();
  const expected = Buffer.from(expectedHexHash, 'hex');
  if (actual.length !== expected.length) return false;
  return timingSafeEqual(actual, expected);
}

function validateStringField(value, label, maxLength, { required = false, defaultValue = '' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new DirectoryError(`${label}为必填项。`, 400);
    return defaultValue;
  }
  if (typeof value !== 'string') {
    throw new DirectoryError(`${label}必须是字符串。`, 400);
  }
  const trimmed = value.trim();
  if (required && !trimmed) {
    throw new DirectoryError(`${label}不能为空。`, 400);
  }
  if (trimmed.length > maxLength) {
    throw new DirectoryError(`${label}长度不能超过 ${maxLength} 个字符。`, 400);
  }
  return trimmed;
}

export function normalizePoolUrl(rawUrl) {
  const input = validateStringField(rawUrl, '池子地址 url', 500, { required: true });
  if (input.includes('?') || input.includes('#')) {
    throw new DirectoryError('池子地址不能包含查询参数或锚点。', 400);
  }
  let parsed;
  try {
    parsed = new URL(input);
  } catch {
    throw new DirectoryError('池子地址必须是有效的 http 或 https URL。', 400);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DirectoryError('池子地址仅支持 http 或 https 协议。', 400);
  }
  if (parsed.username || parsed.password) {
    throw new DirectoryError('池子地址不能包含内嵌凭据。', 400);
  }
  if (parsed.search || parsed.hash) {
    throw new DirectoryError('池子地址不能包含查询参数或锚点。', 400);
  }
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (isBlockedHost(hostname)) {
    throw new DirectoryError('池子地址指向被禁止的主机。', 400);
  }
  const pathname = parsed.pathname.replace(/\/+$/, '');
  const normalized = `${parsed.origin}${pathname}`;
  if (normalized.length > 500) {
    throw new DirectoryError('池子地址长度不能超过 500 个字符。', 400);
  }
  return normalized;
}

function validateAccess(value, { partial = false } = {}) {
  if (value === undefined || value === null) {
    return partial ? undefined : 'open';
  }
  if (typeof value !== 'string' || !ALLOWED_ACCESS.has(value.trim())) {
    throw new DirectoryError('access 仅支持 open、invite 或 organization。', 400);
  }
  return value.trim();
}

function validateVisibility(value) {
  if (value === undefined || value === null) return 'public';
  if (typeof value !== 'string' || value.trim() !== 'public') {
    throw new DirectoryError('私有或不公开的池子不进入目录，仅接受 visibility 为 public 的公开池。', 400);
  }
  return 'public';
}

export function defaultHttpRequest(urlString, { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, maxBytes = DEFAULT_MAX_PROBE_BYTES } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };

    let target;
    try {
      target = new URL(urlString);
    } catch {
      done(reject, new Error('INVALID_URL'));
      return;
    }

    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(target, {
      method: 'GET',
      headers: {
        accept: 'application/json',
        'user-agent': `wifree-directory/${DIRECTORY_VERSION}`,
      },
      timeout: timeoutMs,
    }, (res) => {
      const chunks = [];
      let totalBytes = 0;

      res.on('data', (chunk) => {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          res.destroy();
          req.destroy();
          done(reject, Object.assign(new Error('RESPONSE_TOO_LARGE'), { code: 'RESPONSE_TOO_LARGE' }));
          return;
        }
        chunks.push(chunk);
      });

      res.on('end', () => {
        done(resolve, {
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks).toString('utf8'),
        });
      });

      res.on('error', (err) => {
        done(reject, err);
      });
    });

    req.on('timeout', () => {
      req.destroy(Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }));
    });

    req.on('error', (err) => {
      done(reject, err);
    });

    req.end();
  });
}

function parseProbeHealth(response) {
  if (!response || typeof response.status !== 'number') {
    return { ok: false, reason: '池子探活失败：响应无效。' };
  }
  if (response.status >= 300 && response.status < 400) {
    return { ok: false, reason: `池子探活失败：不支持重定向（状态码 ${response.status}）。` };
  }
  if (response.status !== 200) {
    return { ok: false, reason: `池子探活失败：/api/tasks/health 返回状态码 ${response.status}。` };
  }
  let data;
  try {
    const raw = Buffer.isBuffer(response.body) ? response.body.toString('utf8') : String(response.body ?? '');
    data = JSON.parse(raw);
  } catch {
    return { ok: false, reason: '池子探活失败：响应不是有效的 JSON。' };
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    return { ok: false, reason: '池子探活失败：响应 JSON 格式无效。' };
  }
  if (data.ok === false) {
    return { ok: false, reason: '池子探活失败：池子健康状态异常（ok 为 false）。' };
  }
  if (typeof data.version !== 'string' || !data.version.trim()) {
    return { ok: false, reason: '池子探活失败：响应无效，缺少有效的 version 字段。' };
  }
  const version = data.version.trim().slice(0, 60);
  const rawProtocol = data.protocolVersion ?? data.protocol_version;
  const protocolVersion = typeof rawProtocol === 'string' && rawProtocol.trim()
    ? rawProtocol.trim().slice(0, 60)
    : (typeof rawProtocol === 'number' && Number.isFinite(rawProtocol) ? String(rawProtocol) : null);
  const rawGrid = data.gridMeters ?? data.grid_meters;
  const gridMeters = typeof rawGrid === 'number' && Number.isFinite(rawGrid) && rawGrid >= 0
    ? Math.trunc(rawGrid)
    : null;

  return {
    ok: true,
    version,
    protocolVersion,
    gridMeters,
  };
}

function extractBearerToken(authorization) {
  if (typeof authorization !== 'string') return null;
  const match = /^Bearer\s+(\S+)$/.exec(authorization.trim());
  return match ? match[1] : null;
}

export function createDirectoryService(options = {}) {
  const ownStore = !options.store;
  const store = options.store ?? createDirectoryStore(options.dbPath);
  const request = options.request ?? defaultHttpRequest;
  const clock = options.clock ?? Date.now;
  const rawAdminToken = typeof options.adminToken === 'string' ? options.adminToken.trim() : '';
  const adminTokenHash = rawAdminToken ? sha256Hex(rawAdminToken) : null;
  const probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS;
  const probeTimeoutMs = options.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const maxProbeBytes = options.maxProbeBytes ?? DEFAULT_MAX_PROBE_BYTES;
  const rateLimitMax = options.rateLimitMax ?? DEFAULT_RATE_LIMIT_MAX;
  const rateLimitWindowMs = options.rateLimitWindowMs ?? DEFAULT_RATE_LIMIT_WINDOW_MS;

  const rateBuckets = new Map();
  let probeTimer = null;
  let probing = false;

  function checkRateLimit(clientIp) {
    const key = clientIp || 'unknown';
    const now = clock();
    const cutoff = now - rateLimitWindowMs;

    if (rateBuckets.size > 10_000) {
      for (const [ip, timestamps] of rateBuckets) {
        const fresh = timestamps.filter((t) => t > cutoff);
        if (fresh.length) rateBuckets.set(ip, fresh);
        else rateBuckets.delete(ip);
      }
    }

    const recent = (rateBuckets.get(key) ?? []).filter((t) => t > cutoff);
    if (recent.length >= rateLimitMax) {
      rateBuckets.set(key, recent);
      throw new DirectoryError('注册请求过于频繁，请一小时后再试。', 429);
    }
    recent.push(now);
    rateBuckets.set(key, recent);
  }

  async function probePoolUrl(normalizedUrl) {
    const healthUrl = `${normalizedUrl}/api/tasks/health`;
    let response;
    try {
      response = await request(healthUrl, { timeoutMs: probeTimeoutMs, maxBytes: maxProbeBytes });
    } catch (err) {
      if (err?.code === 'RESPONSE_TOO_LARGE') {
        return { ok: false, reason: '池子探活失败：响应体超过 64KB 上限。' };
      }
      if (err?.code === 'ETIMEDOUT' || err?.name === 'AbortError') {
        return { ok: false, reason: '池子探活失败：请求超时。' };
      }
      return { ok: false, reason: '池子探活失败：目标不可达。' };
    }
    return parseProbeHealth(response);
  }

  function authorizeMutation(id, authorization) {
    const token = extractBearerToken(authorization);
    if (!token) {
      throw new DirectoryError('缺少或无效的认证令牌。', 401);
    }
    const existing = store.getById(id);
    if (!existing) {
      throw new DirectoryError('池子不存在。', 404);
    }
    const isOwner = timingSafeMatchHash(token, existing.manage_token_hash);
    const isAdmin = adminTokenHash !== null && timingSafeMatchHash(token, adminTokenHash);
    if (!isOwner && !isAdmin) {
      throw new DirectoryError('管理令牌无效。', 401);
    }
    return existing;
  }

  async function probeAll() {
    if (probing) return { skipped: true, total: 0, alive: 0, dead: 0 };
    probing = true;
    try {
      const targets = store.listAllForProbe();
      let alive = 0;
      let dead = 0;
      const concurrency = 5;
      let cursor = 0;

      async function worker() {
        while (cursor < targets.length) {
          const item = targets[cursor++];
          const result = await probePoolUrl(item.url);
          const checkedAt = clock();
          if (result.ok) {
            alive++;
            store.updateProbe(item.id, {
              alive: true,
              lastCheckedAt: checkedAt,
              version: result.version,
              protocolVersion: result.protocolVersion,
              gridMeters: result.gridMeters,
            });
          } else {
            dead++;
            store.updateProbe(item.id, {
              alive: false,
              lastCheckedAt: checkedAt,
            });
          }
        }
      }

      const workers = Array.from({ length: Math.min(concurrency, targets.length) }, () => worker());
      await Promise.all(workers);
      return { total: targets.length, alive, dead };
    } finally {
      probing = false;
    }
  }

  return {
    health() {
      return {
        ok: true,
        service: 'wifree-directory',
        version: DIRECTORY_VERSION,
      };
    },

    listPools(filters = {}) {
      const q = typeof filters.q === 'string' ? filters.q.trim().slice(0, 200) : '';
      const region = typeof filters.region === 'string' ? filters.region.trim().slice(0, 60) : '';
      const category = typeof filters.category === 'string' ? filters.category.trim().slice(0, 60) : '';
      const rawAccess = typeof filters.access === 'string' ? filters.access.trim() : '';
      if (rawAccess && !ALLOWED_ACCESS.has(rawAccess)) {
        throw new DirectoryError('access 筛选仅支持 open、invite 或 organization。', 400);
      }
      return store.list({ q, region, category, access: rawAccess, limit: 200 });
    },

    async registerPool(body, { clientIp } = {}) {
      checkRateLimit(clientIp);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new DirectoryError('请求体必须是有效的 JSON 对象。', 400);
      }
      validateVisibility(body.visibility);
      const name = validateStringField(body.name, '池子名称 name', 60, { required: true });
      const url = normalizePoolUrl(body.url);
      const description = validateStringField(body.description, '池子简介 description', 200);
      const region = validateStringField(body.region, '区域 region', 60);
      const category = validateStringField(body.category, '分类 category', 60);
      const access = validateAccess(body.access);
      const operatorContact = validateStringField(body.operatorContact, '运营联系方式 operatorContact', 200);

      if (store.getByUrl(url)) {
        throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
      }

      const probe = await probePoolUrl(url);
      if (!probe.ok) {
        throw new DirectoryError(probe.reason, 422);
      }

      // 探活期间可能存在并发注册同一 URL，再次检查
      if (store.getByUrl(url)) {
        throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
      }

      const now = clock();
      const manageToken = randomBytes(32).toString('hex');
      const manageTokenHash = sha256Hex(manageToken);

      let pool;
      try {
        pool = store.insert({
          id: randomUUID(),
          name,
          url,
          description,
          region,
          category,
          access,
          operatorContact,
          version: probe.version,
          protocolVersion: probe.protocolVersion,
          gridMeters: probe.gridMeters,
          alive: true,
          lastCheckedAt: now,
          manageTokenHash,
          createdAt: now,
          updatedAt: now,
        });
      } catch (err) {
        if (String(err?.message).includes('UNIQUE')) {
          throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
        }
        throw err;
      }

      return {
        pool,
        manageToken,
        note: '请保存管理令牌，更新/注销注册时需要；目录只存哈希，丢失无法找回。',
      };
    },

    async updatePool(id, body, { authorization } = {}) {
      const existing = authorizeMutation(id, authorization);
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new DirectoryError('请求体必须是有效的 JSON 对象。', 400);
      }
      if (Object.hasOwn(body, 'visibility')) {
        validateVisibility(body.visibility);
      }

      const updates = {};
      if (Object.hasOwn(body, 'name')) {
        updates.name = validateStringField(body.name, '池子名称 name', 60, { required: true });
      }
      if (Object.hasOwn(body, 'description')) {
        updates.description = validateStringField(body.description, '池子简介 description', 200);
      }
      if (Object.hasOwn(body, 'region')) {
        updates.region = validateStringField(body.region, '区域 region', 60);
      }
      if (Object.hasOwn(body, 'category')) {
        updates.category = validateStringField(body.category, '分类 category', 60);
      }
      if (Object.hasOwn(body, 'access')) {
        updates.access = validateAccess(body.access);
      }
      if (Object.hasOwn(body, 'operatorContact')) {
        updates.operatorContact = validateStringField(body.operatorContact, '运营联系方式 operatorContact', 200);
      }

      if (Object.hasOwn(body, 'url')) {
        const nextUrl = normalizePoolUrl(body.url);
        if (nextUrl !== existing.url) {
          const conflict = store.getByUrl(nextUrl);
          if (conflict && conflict.id !== existing.id) {
            throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
          }
          const probe = await probePoolUrl(nextUrl);
          if (!probe.ok) {
            throw new DirectoryError(probe.reason, 422);
          }
          const conflictAfterProbe = store.getByUrl(nextUrl);
          if (conflictAfterProbe && conflictAfterProbe.id !== existing.id) {
            throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
          }
          updates.url = nextUrl;
          updates.alive = true;
          updates.lastCheckedAt = clock();
          updates.version = probe.version;
          updates.protocolVersion = probe.protocolVersion;
          updates.gridMeters = probe.gridMeters;
        }
      }

      updates.updatedAt = clock();
      try {
        const pool = store.update(existing.id, updates);
        return { pool };
      } catch (err) {
        if (String(err?.message).includes('UNIQUE')) {
          throw new DirectoryError('该池子 URL 已注册，请勿重复注册。', 409);
        }
        throw err;
      }
    },

    deletePool(id, { authorization } = {}) {
      const existing = authorizeMutation(id, authorization);
      store.delete(existing.id);
      return { ok: true };
    },

    probeAll,

    start() {
      if (probeTimer || probeIntervalMs <= 0) return;
      probeTimer = setInterval(() => {
        void probeAll();
      }, probeIntervalMs);
      if (typeof probeTimer.unref === 'function') {
        probeTimer.unref();
      }
    },

    stop() {
      if (probeTimer) {
        clearInterval(probeTimer);
        probeTimer = null;
      }
    },

    close() {
      this.stop();
      if (ownStore) {
        store.close();
      }
    },
  };
}
