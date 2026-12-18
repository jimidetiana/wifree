import { randomBytes } from 'node:crypto';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { field, httpUrl, InputError } from '@wifree/shared/validation.js';

export const poolVisibilities = ['public', 'unlisted', 'private'];
export const poolAccesses = ['open', 'invite', 'organization'];
export const defaultPoolVisibility = 'unlisted';
export const defaultPoolAccess = 'open';
export const probeTimeoutMs = 5000;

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
