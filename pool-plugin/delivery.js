// 插件侧配送距离判定与本机配置读取：纯判定逻辑来自 @wifree/shared/delivery.js 单一事实源。
// 定版：买家精确地址只在个人端，永不进池子；守护只在本机用它判定并回复。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { normalizePoint } from '@wifree/shared/delivery.js';

export {
  buildDeliveryLocation,
  coordinateSystems,
  evaluateDelivery,
  gcj02ToWgs84,
  haversineKm,
  judgeDirectedContact,
  normalizeCrs,
  normalizePoint,
  pointToWgs84,
  wgs84ToGcj02,
} from '@wifree/shared/delivery.js';

function tryNormalizePoint(input, label) {
  try { return normalizePoint(input, label); } catch { return null; }
}

function sortedTiers(tiers) {
  if (!Array.isArray(tiers)) return [];
  return tiers
    .filter((tier) => tier && Number.isFinite(tier.maxKm) && Number.isFinite(tier.feeCents))
    .sort((a, b) => a.maxKm - b.maxKm);
}

// 配送配置来源（本地，不进池子）：
// - WIFREE_DELIVERY_CONFIG：JSON 字符串 {"center":{lat,lng,crs},"tiers":[{maxKm,feeCents}]}
// - WIFREE_DELIVERY_CONFIG_FILE：同上 JSON 文件路径（默认 ~/.wifree/delivery-config.json，存在才读）
// 未配置返回 null，守护保持原有自动回复行为（不接距离判定）。
export function loadDeliveryConfig(env = process.env) {
  let raw = env.WIFREE_DELIVERY_CONFIG || null;
  if (!raw) {
    const path = env.WIFREE_DELIVERY_CONFIG_FILE || join(homedir(), '.wifree', 'delivery-config.json');
    try { raw = readFileSync(path, 'utf8'); } catch { return null; }
  }
  let parsed;
  try { parsed = JSON.parse(raw); } catch { throw new Error('配送配置不是合法 JSON（WIFREE_DELIVERY_CONFIG / 配置文件）。'); }
  const delivery = parsed?.delivery ?? parsed;
  const center = tryNormalizePoint(delivery?.center, '配送中心坐标');
  const tiers = sortedTiers(delivery?.tiers);
  if (!center || !tiers.length) throw new Error('配送配置需含 center{lat,lng,crs} 与 tiers[{maxKm,feeCents}]。');
  return { center, tiers };
}

// 买家精确坐标来源（本地，不进池子）：定向联系经 agent/邮箱到达个人端后，
// 由个人端或智能体写入本地文件，守护按 inviteId 或 publicationId 取。
// 默认 ~/.wifree/buyer-points.json，WIFREE_BUYER_POINTS_FILE 可改；格式
// {"<inviteId或publicationId>": {lat,lng,crs}}。文件不存在返回空表。
export function loadBuyerPoints(env = process.env) {
  const path = env.WIFREE_BUYER_POINTS_FILE || join(homedir(), '.wifree', 'buyer-points.json');
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}
