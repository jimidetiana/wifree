import { randomBytes } from 'node:crypto';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { field, httpUrl, InputError } from '@wifree/shared/validation.js';

export const poolVisibilities = ['public', 'unlisted', 'private'];
export const poolAccesses = ['open', 'invite', 'organization'];
export const defaultPoolVisibility = 'unlisted';
export const defaultPoolAccess = 'open';
export const probeTimeoutMs = 5000;
export const DEFAULT_DIRECTORY_URL = 'http://118.89.137.41:4187';

// 池子清单保存在 app_settings.pools 的 JSON 数组里；解析失败时当作空清单，不覆盖旧数据。
export function parsePools(value) {
  if (!value) return [];
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  return Array.isArray(parsed)
    ? parsed.filter((pool) => pool && typeof pool === 'object' && typeof pool.id === 'string' && pool.id)
    : [];
}

// 网址只允许普通 HTTP/HTTPS：拒绝查询参数、内嵌凭据和片段（httpUrl 已拒绝后两者）。
export function normalizePoolUrl(value, label = '池子网址') {
  const url = httpUrl(field(value, label, 500, { required: true }), label);
  if (url.search) throw new InputError(label + '不能包含查询参数。');
  return url;
}

export function poolMetadata(input, previous, url) {
  const body = input ?? {};
  const name = field(body.name, '池子名称', 60) || previous?.name || url.host;
  const visibility = body.visibility == null || body.visibility === ''
    ? previous?.visibility ?? defaultPoolVisibility : body.visibility;
  if (!poolVisibilities.includes(visibility)) {
    throw new InputError('池可见性应为 public、unlisted 或 private。');
  }
  const access = body.access == null || body.access === ''
    ? previous?.access ?? defaultPoolAccess : body.access;
  if (!poolAccesses.includes(access)) {
    throw new InputError('池接入控制应为 open、invite 或 organization。');
  }
  return { name, visibility, access };
}

// 编辑时留空保留原密钥；clearKey:true 明确清除。密钥只以密文保存。
export function poolKeyCipher(input, previous, encryptSecret) {
  const body = input ?? {};
  const key = field(body.key, '交换密钥', 128);
  if (key) {
    if (!tokenPattern.test(key)) throw new InputError('交换密钥应为 64 位小写十六进制字符。');
    return encryptSecret(key);
  }
  if (body.clearKey === true) return '';
  return previous?.keyCipher ?? '';
}

// 每池独立客户端令牌：首次保存时生成，之后保持不变。
export function poolTokenCipher(previous, encryptSecret) {
  return previous?.tokenCipher || encryptSecret(randomBytes(32).toString('hex'));
}

// 探活不带任何凭据，只请求公开的健康检查；5 秒超时且不跟随重定向。
export async function probePool(value, request = fetch) {
  const base = normalizePoolUrl(value);
  base.pathname = base.pathname.replace(/\/?$/, '/');
  const target = new URL('api/tasks/health', base);
  let response;
  try {
    response = await request(target, {
      method: 'GET', signal: AbortSignal.timeout(probeTimeoutMs), redirect: 'error',
    });
  } catch {
    return { reachable: false, error: '无法连接到池子。' };
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    return { reachable: false, error: '池子健康检查返回 ' + response.status + '。' };
  }
  if (!payload || typeof payload !== 'object') {
    return { reachable: false, error: '池子健康检查响应无效。' };
  }
  return {
    reachable: true,
    ...(payload.version != null ? { version: String(payload.version) } : {}),
    ...(payload.protocolVersion != null ? { protocolVersion: payload.protocolVersion } : {}),
    ...(Number.isFinite(payload.gridMeters) ? { gridMeters: payload.gridMeters } : {}),
  };
}

// 对外只回脱敏字段：密文、令牌和密钥一律不返回。
export function publicPool(entry, currentPoolId) {
  const { keyCipher, tokenCipher, ...safe } = entry;
  return {
    ...safe,
    hasKey: Boolean(keyCipher),
    isCurrent: entry.id === currentPoolId,
  };
}

// ---- 公开池目录：配置、发现、注册与注销 ----
export function normalizeDirectoryUrl(value, label = '目录地址') {
  const url = normalizePoolUrl(value, label);
  return url.toString().replace(/\/+$/, '');
}

export function resolveDefaultDirectoryUrl(env = {}) {
  const override = typeof env?.WIFREE_DIRECTORY_URL === 'string' ? env.WIFREE_DIRECTORY_URL.trim() : '';
  if (!override) return DEFAULT_DIRECTORY_URL;
  try {
    return normalizeDirectoryUrl(override, '默认目录地址');
  } catch {
    return DEFAULT_DIRECTORY_URL;
  }
}

export function canonicalPoolUrl(value) {
  try {
    return normalizePoolUrl(value).toString().replace(/\/+$/, '');
  } catch {
    return String(value ?? '').trim().replace(/\/+$/, '');
  }
}

export function parseDirectoryRegistrations(value) {
  if (!value) return [];
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    return [];
  }
  return Array.isArray(parsed)
    ? parsed.filter((item) => item && typeof item === 'object' && typeof item.id === 'string' && item.id)
    : [];
}

export function publicDirectoryRegistration(entry) {
  const { tokenCipher, ...safe } = entry;
  return safe;
}

function directoryEndpoint(directoryUrl, path) {
  const base = normalizeDirectoryUrl(directoryUrl, '目录地址') + '/';
  return new URL(path, base);
}

function directoryErrorStatus(status) {
  if ([400, 401, 403, 404, 409, 422, 429].includes(status)) return status;
  return status >= 400 && status < 500 ? status : 502;
}

export async function fetchDirectoryPools(directoryUrl, filters = {}, request = fetch) {
  const target = directoryEndpoint(directoryUrl, 'api/directory/pools');
  for (const key of ['q', 'region', 'category', 'access']) {
    const value = typeof filters[key] === 'string' ? filters[key].trim() : '';
    if (value) target.searchParams.set(key, value);
  }
  let response;
  try {
    response = await request(target, {
      method: 'GET',
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
  } catch {
    throw new InputError('无法连接到目录服务，请检查目录地址或稍后重试。', 502);
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (response.status !== 200) {
    const detail = typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : '';
    const message = detail
      ? `目录服务返回 ${response.status}：${detail}`
      : `目录服务返回 ${response.status}，无法获取池子列表。`;
    throw new InputError(message, directoryErrorStatus(response.status));
  }
  if (!payload || !Array.isArray(payload.pools)) {
    throw new InputError('目录服务响应格式无效。', 502);
  }
  return {
    pools: payload.pools,
    total: Number.isFinite(payload.total) ? payload.total : payload.pools.length,
  };
}

export async function registerPoolInDirectory(directoryUrl, input, request = fetch) {
  const body = input ?? {};
  if (body.visibility != null && body.visibility !== '' && body.visibility !== 'public') {
    throw new InputError('私有池不注册、不进目录，仅公开池可注册。', 400);
  }
  const payload = {};
  for (const key of ['name', 'url', 'description', 'region', 'category', 'access', 'operatorContact', 'visibility']) {
    if (body[key] !== undefined) payload[key] = body[key];
  }
  const target = directoryEndpoint(directoryUrl, 'api/directory/pools');
  let response;
  try {
    response = await request(target, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
  } catch {
    throw new InputError('无法连接到目录服务，注册失败。', 502);
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  if (!response.ok) {
    const detail = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';
    const message = detail || `目录注册失败（状态码 ${response.status}）。`;
    throw new InputError(message, directoryErrorStatus(response.status));
  }
  if (!data?.pool || typeof data.pool !== 'object' || typeof data.manageToken !== 'string' || !data.manageToken) {
    throw new InputError('目录服务返回的注册信息不完整。', 502);
  }
  return { pool: data.pool, manageToken: data.manageToken };
}

export async function unregisterPoolInDirectory(directoryUrl, id, manageToken, request = fetch) {
  const target = directoryEndpoint(directoryUrl, 'api/directory/pools/' + encodeURIComponent(id));
  let response;
  try {
    response = await request(target, {
      method: 'DELETE',
      headers: { authorization: 'Bearer ' + manageToken },
      signal: AbortSignal.timeout(probeTimeoutMs),
    });
  } catch {
    throw new InputError('无法连接到目录服务，注销失败。', 502);
  }
  if (response.ok || response.status === 404) {
    return { ok: true };
  }
  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }
  const detail = typeof data?.error === 'string' && data.error.trim() ? data.error.trim() : '';
  const message = detail || `目录注销失败（状态码 ${response.status}）。`;
  throw new InputError(message, directoryErrorStatus(response.status));
}
