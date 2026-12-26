// App 配对：主人生成一次性配对码（二维码含工作站网址+配对码，5 分钟、单次），
// App 扫码/手动输入换取长期访问令牌。配对码与令牌只存 SHA-256 哈希，明文仅生成/兑换响应出现一次。
// 令牌与预览口令并存：任一通过即可访问 /api/*；令牌可逐台撤销。
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import QRCode from 'qrcode';
import { InputError } from '@wifree/shared/validation.js';

export const PAIRING_TTL_MS = 5 * 60_000;
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // 去掉易混字符

const hash = (value) => createHash('sha256').update(String(value)).digest('hex');

function pairingCode() {
  const bytes = randomBytes(10);
  return [...bytes].map((b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join('');
}

function stationUrl(value) {
  let url;
  try { url = new URL(String(value ?? '')); } catch { throw new InputError('工作站网址不正确。'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new InputError('工作站网址不正确。');
  }
  return url.href.replace(/\/+$/, '');
}

export function createPairingService({ store, clock = Date.now }) {
  const redeemHits = new Map();
  return {
    async createCode(input = {}, fallbackStation = '') {
      const station = stationUrl(input.stationUrl || fallbackStation);
      const code = pairingCode();
      const now = clock();
      const record = {
        id: randomUUID(), codeHash: hash(code), stationUrl: station,
        expiresAt: now + PAIRING_TTL_MS, usedAt: null, createdAt: now,
      };
      store.insertPairingCode(record);
      const payload = JSON.stringify({ type: 'wifree-pair', station, code });
      const qrSvg = await QRCode.toString(payload, { type: 'svg', margin: 1, width: 240 });
      return { code, station, expiresAt: record.expiresAt, qrPayload: payload, qrSvg };
    },
    redeem(input = {}, ip = '') {
      const now = clock();
      const hits = (redeemHits.get(ip) ?? []).filter((t) => now - t < 60_000);
      if (hits.length >= 10) throw new InputError('配对尝试太频繁，请稍后再试。', 429);
      hits.push(now); redeemHits.set(ip, hits);
      const code = String(input.code ?? '').trim().toUpperCase().replace(/[\s-]/g, '');
      if (!code) throw new InputError('请输入配对码。');
      const record = store.pairingCodeByHash(hash(code));
      if (!record || record.usedAt || record.expiresAt <= now) {
        throw new InputError('配对码无效或已过期，请在工作站重新生成。', 401);
      }
      if (!store.markPairingCodeUsed(record.id, now)) {
        throw new InputError('配对码已被使用，请在工作站重新生成。', 401);
      }
      const token = 'wfp_' + randomBytes(32).toString('base64url');
      const label = String(input.deviceLabel ?? '').trim().slice(0, 60) || 'App 设备';
      store.insertAppToken({
        id: randomUUID(), tokenHash: hash(token), label,
        createdAt: now, lastUsedAt: now, revokedAt: null,
      });
      return { token, station: record.stationUrl };
    },
    verifyToken(token) {
      if (!token || !String(token).startsWith('wfp_')) return false;
      const record = store.appTokenByHash(hash(token));
      if (!record || record.revokedAt) return false;
      store.touchAppToken(record.id, clock());
      return true;
    },
    listTokens() {
      return store.appTokens().map(({ id, label, createdAt, lastUsedAt, revokedAt }) => (
        { id, label, createdAt, lastUsedAt, revoked: Boolean(revokedAt) }
      ));
    },
    revokeToken(id) {
      if (!store.revokeAppToken(id, clock())) throw new InputError('令牌不存在。', 404);
      return { ok: true };
    },
  };
}
