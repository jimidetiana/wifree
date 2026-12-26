import { normalizeSummary } from '@wifree/shared/pool-summary.js';
import { isUnixMillis, publicLocation } from '@wifree/shared/spacetime.js';
import { InputError, uuidPattern } from '@wifree/shared/validation.js';
import { pointToWgs84 } from '../delivery/index.js';
import { calculateShare } from './rules.js';

const category = 'travel.carpool';
// 只选区县时使用区域示意点，不解析地址。公开名称永远来自白名单。
const districts = {
  330102: ['上城区', 30.25, 120.20], 330105: ['拱墅区', 30.32, 120.14],
  330106: ['西湖区', 30.27, 120.13], 330108: ['滨江区', 30.21, 120.21],
  330109: ['萧山区', 30.18, 120.26], 330110: ['余杭区', 30.28, 119.98],
  330111: ['富阳区', 30.05, 119.95], 330112: ['临安区', 30.23, 119.72],
  330113: ['临平区', 30.42, 120.30], 330114: ['钱塘区', 30.32, 120.35],
  330122: ['桐庐县', 29.79, 119.69], 330127: ['淳安县', 29.61, 119.04],
  330182: ['建德市', 29.47, 119.28],
};
export const areas = Object.entries(districts).map(([regionCode, [label]]) => ({ regionCode, label }));

function district(code) {
  if (typeof code !== 'string' || !Object.hasOwn(districts, code)) throw new InputError('请选择杭州的出发或到达区域。');
  return districts[code];
}

function area(input, role) {
  const regionCode = input?.regionCode;
  const [label, lat, lng] = district(regionCode);
  const hasPoint = input.lat != null || input.lng != null || input.latitude != null || input.longitude != null;
  if (hasPoint && !input.crs) throw new InputError('坐标必须注明 crs（wgs84 或 gcj02）。');
  const point = hasPoint ? pointToWgs84(input) : { lat, lng };
  // 不复制传入的 label、addressText、联系人或原始坐标，存草稿前即模糊化。
  return { role, ...publicLocation({ mode: 'onsite', regionCode, label, latitude: point.lat,
    longitude: point.lng, precisionMeters: 1000, radiusKm: 5 }), crs: 'wgs84' };
}

// 精确地址只存个人端草稿，选定后交换；池摘要只用 area() 的区县模糊位置，永不带这里。
function exact(input) {
  const addressText = typeof input?.addressText === 'string' ? input.addressText.trim().slice(0, 200) : '';
  const hasPoint = input?.lat != null || input?.lng != null;
  if (!addressText && !hasPoint) return null;
  if (hasPoint && !input.crs) throw new InputError('坐标必须注明 crs（wgs84 或 gcj02）。');
  const point = hasPoint ? pointToWgs84(input) : null;
  return { addressText, ...(point ? { lat: point.lat, lng: point.lng, crs: 'wgs84' } : {}) };
}

function seats(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 6) throw new InputError('座位数应为 1 到 6 的整数。');
  return value;
}

export function normalizeTrip(input, rules, now) {
  if ([input.service, input.serviceType, input.travelService, input.extensions?.travelService]
    .some((type) => type != null && type !== 'carpool') || (input.role ?? 'driver') !== 'driver'
    || (input.category ?? category) !== category) {
    throw new InputError('目前仅支持司机发布顺风车。专业打车即将推出，需营运资质。');
  }
  const { startsAt, endsAt, distanceMeters, centsPerKm } = input;
  if (!isUnixMillis(startsAt) || !isUnixMillis(endsAt) || startsAt < now || endsAt <= startsAt) {
    throw new InputError('请设置未来的出发时间窗，最晚出发应晚于最早出发。');
  }
  if (endsAt - startsAt >= 86400000) throw new InputError('请填写具体顺路行程，不能全天待命。');
  if (centsPerKm > 0 && !rules.configuredFare && [input.origin, input.destination]
    .some((point) => rules.separateFareRegions.includes(point?.regionCode))) {
    throw new InputError('该区域不适用默认市区运价，请先配置当地巡游出租车运价或选择免费合乘。');
  }
  return {
    service: 'carpool', role: 'driver', origin: area(input.origin, 'origin'), destination: area(input.destination, 'destination'),
    exactOrigin: exact(input.origin) ?? exact(input.exactOrigin), exactDestination: exact(input.destination) ?? exact(input.exactDestination),
    startsAt, endsAt, seatCount: seats(input.seatCount), distanceMeters, centsPerKm, ...calculateShare(input, rules),
  };
}

export function routeTitle(trip) {
  return trip.origin.label + ' → ' + trip.destination.label + (trip.role === 'passenger' ? ' 顺风车需求' : ' 顺风车');
}

export function normalizeRequest(input, rules, now) {
  if ([input.service, input.serviceType, input.travelService, input.extensions?.travelService]
    .some((type) => type != null && type !== 'carpool') || (input.role ?? 'passenger') !== 'passenger'
    || (input.category ?? category) !== category) {
    throw new InputError('目前仅支持乘客发布顺风车需求。专业打车即将推出，需营运资质。');
  }
  const { startsAt, endsAt } = input;
  if (!isUnixMillis(startsAt) || !isUnixMillis(endsAt) || startsAt < now || endsAt <= startsAt) {
    throw new InputError('请设置未来的出发时间窗，最晚出发应晚于最早出发。');
  }
  if (endsAt - startsAt >= 86400000) throw new InputError('请填写具体出行需求，不能全天待命。');
  return {
    service: 'carpool', role: 'passenger', origin: area(input.origin, 'origin'),
    destination: area(input.destination, 'destination'), exactOrigin: exact(input.origin) ?? exact(input.exactOrigin), exactDestination: exact(input.destination) ?? exact(input.exactDestination),
    startsAt, endsAt, seatCount: seats(input.seatCount),
  };
}

export function requestSummary(trip, rules, now) {
  return normalizeSummary({
    kind: 'needs', category, title: routeTitle(trip),
    summary: trip.seatCount + ' 人同行寻找顺路车辆，整组一口价，精确上下车点选定后交换。',
    timeWindow: { startsAt: trip.startsAt, endsAt: trip.endsAt, timezone: rules.timezone },
    locations: [trip.origin, trip.destination], publisherLocation: null,
    publisher: { name: '顺风车乘客', contacts: [] }, capacity: { mode: 'single' },
    extensions: {
      travelVersion: 1, travelService: 'carpool', travelRole: 'passenger', seatCount: trip.seatCount,
      pricingUnit: 'group', regionPolicy: 'hangzhou-' + rules.version, travelRef: trip.travelRef,
    },
  }, { now });
}

export function rideSummary(trip, rules, now) {
  return normalizeSummary({
    kind: 'services', category, title: routeTitle(trip),
    summary: '顺路提供 ' + trip.seatCount + ' 个座位，限一组同行，按里程分摊，一口价。',
    timeWindow: { startsAt: trip.startsAt, endsAt: trip.endsAt, timezone: rules.timezone },
    locations: [trip.origin, trip.destination], publisherLocation: null,
    publisher: { name: '顺风车司机', contacts: [] }, capacity: { mode: 'single' },
    price: { amountCents: trip.amountCents, unit: '组' },
    extensions: {
      travelVersion: 1, travelService: 'carpool', travelRole: 'driver', seatCount: trip.seatCount,
      priceMode: trip.amountCents ? 'cost_share' : 'free', pricingUnit: 'group',
      regionPolicy: 'hangzhou-' + rules.version, travelRef: trip.travelRef,
    },
  }, { now });
}

// 只投影出行卡片需要的字段。通用 services 的自定义分类不能充当出行服务。
function candidate({ id, status, summary, isMine }, now, role = 'driver') {
  const ext = summary?.extensions;
  const origin = summary?.locations?.find((point) => point.role === 'origin');
  const destination = summary?.locations?.find((point) => point.role === 'destination');
  const { startsAt, endsAt } = summary?.timeWindow ?? {};
  const amountCents = summary?.price?.amountCents;
  if (isMine || status !== 'open' || !uuidPattern.test(id) || summary?.category !== category
    || summary.kind !== (role === 'driver' ? 'services' : 'needs')
    || ext?.travelVersion !== 1 || ext.travelService !== 'carpool' || ext.travelRole !== role
    || !Number.isInteger(ext.seatCount) || ext.seatCount < 1 || ext.seatCount > 6
    || !Object.hasOwn(districts, origin?.regionCode) || !Object.hasOwn(districts, destination?.regionCode)
    || !isUnixMillis(startsAt) || !isUnixMillis(endsAt) || endsAt <= now || endsAt <= startsAt
    || summary.capacity?.mode !== 'single' || (role === 'driver' && (!Number.isSafeInteger(amountCents) || amountCents < 0 || summary.price.unit !== '组'))) return null;
  return {
    publicationId: id, startsAt, endsAt, amountCents: role === 'driver' ? amountCents : null, seatCount: ext.seatCount, role,
    origin: district(origin.regionCode)[0], destination: district(destination.regionCode)[0],
  };
}

export async function searchRides(plugin, filters, now) {
  const { origin, destination, from, to, cursor } = filters;
  const count = seats(filters.seatCount ?? 1);
  const start = origin ? district(origin)[0] : null;
  const end = destination ? district(destination)[0] : null;
  if ((from != null && !isUnixMillis(from)) || (to != null && !isUnixMillis(to)) || (from != null && to != null && to < from)) {
    throw new InputError('请检查搜索时间范围。');
  }
  if (cursor && !uuidPattern.test(cursor)) throw new InputError('无效的翻页位置。');
  const result = await plugin.search({ kind: 'services', category, region: origin || destination,
    from: from ?? now, to, cursor, limit: 20 });
  const items = result.items.map((pub) => candidate(pub, now)).filter((item) => item && item.seatCount >= count
    && (!start || item.origin === start) && (!end || item.destination === end));
  return { items, nextCursor: result.nextCursor ?? null };
}

export async function searchRequests(plugin, filters, now) {
  const { origin, destination, from, to, cursor } = filters;
  const count = seats(filters.seatCount ?? 1);
  const start = origin ? district(origin)[0] : null;
  const end = destination ? district(destination)[0] : null;
  if ((from != null && !isUnixMillis(from)) || (to != null && !isUnixMillis(to)) || (from != null && to != null && to < from)) {
    throw new InputError('请检查搜索时间范围。');
  }
  if (cursor && !uuidPattern.test(cursor)) throw new InputError('无效的翻页位置。');
  const result = await plugin.search({ kind: 'needs', category, region: origin || destination,
    from: from ?? now, to, cursor, limit: 20 });
  const items = result.items.map((pub) => candidate(pub, now, 'passenger')).filter((item) => item && item.seatCount <= count
    && (!start || item.origin === start) && (!end || item.destination === end));
  return { items, nextCursor: result.nextCursor ?? null };
}
