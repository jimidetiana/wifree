// 地理与配送范围：坐标系转换、距离、坐标校验、档位判定、定向联系判定。
// 定版：买家精确地址只在个人端，永不进池子；池子只做模糊发现。
// 坐标系：GCJ-02（国内地图选点）与 WGS84（手机定位）都带 crs 存储标记，
// 进入距离计算前统一换算到 WGS84；中国境外 GCJ-02 不偏移。
import { InputError } from '@wifree/shared/validation.js';
import { publicLocation } from '@wifree/shared/spacetime.js';

const PI = Math.PI;
// 标准 GCJ-02 算法常数（WGS84 -> GCJ-02 正向偏移）。
const GCJ_A = 6378245.0;
const GCJ_EE = 0.00669342162296594323;

export const coordinateSystems = ['gcj02', 'wgs84'];

function outOfChina(lat, lng) {
  return lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271;
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(y * PI) + 40.0 * Math.sin(y / 3.0 * PI)) * 2.0 / 3.0;
  ret += (160.0 * Math.sin(y / 12.0 * PI) + 320 * Math.sin(y * PI / 30.0)) * 2.0 / 3.0;
  return ret;
}

function transformLng(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x));
  ret += (20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0 / 3.0;
  ret += (20.0 * Math.sin(x * PI) + 40.0 * Math.sin(x / 3.0 * PI)) * 2.0 / 3.0;
  ret += (150.0 * Math.sin(x / 12.0 * PI) + 300.0 * Math.sin(x / 30.0 * PI)) * 2.0 / 3.0;
  return ret;
}

function gcjDelta(lat, lng) {
  let dLat = transformLat(lng - 105.0, lat - 35.0);
  let dLng = transformLng(lng - 105.0, lat - 35.0);
  const radLat = lat / 180.0 * PI;
  let magic = Math.sin(radLat);
  magic = 1 - GCJ_EE * magic * magic;
  const sqrtMagic = Math.sqrt(magic);
  dLat = (dLat * 180.0) / ((GCJ_A * (1 - GCJ_EE)) / (magic * sqrtMagic) * PI);
  dLng = (dLng * 180.0) / (GCJ_A / sqrtMagic * Math.cos(radLat) * PI);
  return { dLat, dLng };
}

// WGS84 -> GCJ-02。中国境外原样返回（不偏移）。
export function wgs84ToGcj02(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new InputError('坐标无效。');
  if (outOfChina(lat, lng)) return { lat, lng };
  const { dLat, dLng } = gcjDelta(lat, lng);
  return { lat: lat + dLat, lng: lng + dLng };
}

// GCJ-02 -> WGS84。迭代反解，往返误差远小于 5 米；中国境外原样返回。
export function gcj02ToWgs84(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new InputError('坐标无效。');
  if (outOfChina(lat, lng)) return { lat, lng };
  let wgsLat = lat;
  let wgsLng = lng;
  for (let i = 0; i < 12; i += 1) {
    const gcj = wgs84ToGcj02(wgsLat, wgsLng);
    const dLat = gcj.lat - lat;
    const dLng = gcj.lng - lng;
    wgsLat -= dLat;
    wgsLng -= dLng;
    if (Math.abs(dLat) < 1e-10 && Math.abs(dLng) < 1e-10) break;
  }
  return { lat: wgsLat, lng: wgsLng };
}

// 球面距离（公里），WGS84 经纬度。
export function haversineKm(lat1, lng1, lat2, lng2) {
  const radians = (degrees) => degrees * PI / 180;
  const distance = Math.sin(radians(lat2 - lat1) / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(radians(lng2 - lng1) / 2) ** 2;
  return 2 * 6371.0088 * Math.asin(Math.sqrt(Math.min(1, distance)));
}

export function normalizeCrs(value) {
  const key = String(value ?? 'gcj02').toLowerCase().replace(/[\s_-]/g, '');
  if (key === 'gcj02') return 'gcj02';
  if (key === 'wgs84') return 'wgs84';
  throw new InputError('坐标系应为 gcj02 或 wgs84。');
}

function finiteIn(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

// 坐标规范化：{lat, lng, crs}；兼容 latitude/longitude 别名。crs 默认 gcj02。
export function normalizePoint(input, label = '坐标') {
  if (input == null) throw new InputError('请填写' + label + '。');
  if (typeof input !== 'object' || Array.isArray(input)) throw new InputError(label + '应为对象。');
  const lat = input.lat ?? input.latitude;
  const lng = input.lng ?? input.longitude;
  if (!finiteIn(lat, -90, 90)) throw new InputError(label + '纬度应为 -90 到 90 之间的数字。');
  if (!finiteIn(lng, -180, 180)) throw new InputError(label + '经度应为 -180 到 180 之间的数字。');
  return { lat, lng, crs: normalizeCrs(input.crs) };
}

function tryNormalizePoint(input, label) {
  try { return normalizePoint(input, label); } catch { return null; }
}

// 统一换算到 WGS84，便于混合坐标系计算距离。
export function pointToWgs84(point) {
  const normalized = normalizePoint(point);
  return normalized.crs === 'wgs84'
    ? { lat: normalized.lat, lng: normalized.lng }
    : gcj02ToWgs84(normalized.lat, normalized.lng);
}

function roundKm(value) {
  return Math.round(value * 1000) / 1000;
}

function sortedTiers(tiers) {
  if (!Array.isArray(tiers)) return [];
  return tiers
    .filter((tier) => tier && Number.isFinite(tier.maxKm) && Number.isFinite(tier.feeCents))
    .sort((a, b) => a.maxKm - b.maxKm);
}

// 配送档位判定：distance <= maxKm 的第一档生效。tiers 升序 [{maxKm, feeCents}]。
// 返回 {inRange, distanceKm, tier, tierIndex, feeCents}；坐标缺失时各值为 null / false。
export function evaluateDelivery({ center, tiers, point } = {}) {
  const empty = { inRange: false, distanceKm: null, tier: null, tierIndex: null, feeCents: null };
  const centerPoint = tryNormalizePoint(center, '配送中心坐标');
  const buyerPoint = tryNormalizePoint(point, '买家地址坐标');
  if (!centerPoint || !buyerPoint) return empty;
  const centerWgs = pointToWgs84(centerPoint);
  const buyerWgs = pointToWgs84(buyerPoint);
  const distanceKm = haversineKm(centerWgs.lat, centerWgs.lng, buyerWgs.lat, buyerWgs.lng);
  const ordered = sortedTiers(tiers);
  const index = ordered.findIndex((tier) => distanceKm <= tier.maxKm + 1e-9);
  if (index === -1) return { ...empty, distanceKm: roundKm(distanceKm) };
  const tier = ordered[index];
  return {
    inRange: true,
    distanceKm: roundKm(distanceKm),
    tier,
    tierIndex: index,
    feeCents: tier.feeCents,
  };
}

function feeYuan(feeCents) {
  return (feeCents / 100).toFixed(2);
}

function distanceLabel(distanceKm) {
  return Math.round(distanceKm * 10) / 10;
}

// 定向联系判定（纯函数）。不打印、不回显任何精确地址。
// - 买家没有精确地址：need_address，请买家经联系方式补发；
// - 店铺未配置配送中心/档位：need_address，提示先补配置；
// - 范围内：accept，附距离与档位费用；
// - 超出：decline，说明超出配送范围。
export function judgeDirectedContact({ shop, buyerPoint } = {}) {
  const addressHint = '请通过已互换的联系方式把精确收货地址和坐标发给卖家个人端；'
    + '卖家在本机计算配送距离，池子里只保留模糊位置。';
  const buyer = tryNormalizePoint(buyerPoint, '买家地址坐标');
  if (!buyer) {
    return { decision: 'need_address', reason: 'missing_buyer_point', replyText: addressHint };
  }
  const delivery = shop?.delivery;
  const center = tryNormalizePoint(delivery?.center, '配送中心坐标');
  const tiers = sortedTiers(delivery?.tiers);
  if (!center || !tiers.length) {
    return {
      decision: 'need_address',
      reason: 'shop_delivery_missing',
      replyText: '店铺尚未设置配送中心与配送档位，无法判断配送范围；请先在个人端店铺模块补充。',
    };
  }
  const evaluation = evaluateDelivery({ center, tiers, point: buyer });
  if (evaluation.inRange) {
    return {
      decision: 'accept',
      distanceKm: evaluation.distanceKm,
      feeCents: evaluation.feeCents,
      tier: evaluation.tier,
      replyText: '您的地址距本店约 ' + distanceLabel(evaluation.distanceKm) + ' 公里，在 '
        + evaluation.tier.maxKm + ' 公里配送档内，配送费 ¥' + feeYuan(evaluation.feeCents)
        + '；已接收这次定向联系，请按互换的联系方式继续对接。',
    };
  }
  const maxKm = tiers.at(-1)?.maxKm;
  const farText = evaluation.distanceKm == null
    ? '暂时无法计算距离'
    : '您的地址距本店约 ' + distanceLabel(evaluation.distanceKm) + ' 公里';
  return {
    decision: 'decline',
    distanceKm: evaluation.distanceKm,
    feeCents: null,
    tier: null,
    replyText: farText + '，超出配送范围' + (maxKm != null ? '（最远 ' + maxKm + ' 公里）' : '')
      + '，暂时无法接单，感谢联系。',
  };
}

// 上架发布时带到池子的配送地点：一律先模糊（500 米网格），绝不传精确坐标。
// radiusKm 取最大档半径，label 用店铺对外地址文字。
export function buildDeliveryLocation(shop) {
  if (!shop?.enabled) return null;
  const delivery = shop.delivery;
  const center = tryNormalizePoint(delivery?.center, '配送中心坐标');
  const tiers = sortedTiers(delivery?.tiers);
  if (!center || !tiers.length) return null;
  const radiusKm = tiers.at(-1).maxKm;
  if (!(radiusKm > 0)) return null;
  // 池协议不带 crs，统一换算成 WGS84 后再模糊，避免把 GCJ-02 偏移带进池子。
  const wgs = pointToWgs84(center);
  const fuzzed = publicLocation({
    mode: 'delivery', latitude: wgs.lat, longitude: wgs.lng,
    radiusKm, label: delivery.center.addressText ?? '',
  });
  return {
    role: 'delivery',
    mode: 'delivery',
    latitude: fuzzed.latitude,
    longitude: fuzzed.longitude,
    precisionMeters: fuzzed.precisionMeters,
    radiusKm,
    label: fuzzed.label,
  };
}
