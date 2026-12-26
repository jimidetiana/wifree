import { InputError } from '@wifree/shared/validation.js';

// 试点配置，金额均为分。默认市区基准参考杭发改价格〔2019〕455号，部署时按适用运价核定。
export const hangzhouV1 = Object.freeze({
  regionCode: '330100', city: '杭州', timezone: 'Asia/Shanghai',
  version: 'v1', effectiveFrom: '2026-12-25', maxTripsPerDay: 4,
  taxiCentsPerKm: 250, shareBps: 5000,
  // 临安、桐庐、淳安、建德不套用市区运价，未明确配置当地基准时仅支持免费合乘。
  separateFareRegions: Object.freeze(['330112', '330122', '330127', '330182']),
});

export function hangzhouRules(env = {}) {
  const taxiCentsPerKm = Number(env.WIFREE_RIDES_TAXI_CENTS_PER_KM ?? hangzhouV1.taxiCentsPerKm);
  if (!Number.isSafeInteger(taxiCentsPerKm) || taxiCentsPerKm < 1 || taxiCentsPerKm > 10000) {
    throw new InputError('请检查杭州巡游出租车每公里运价配置（整数分）。', 503);
  }
  // 修改运价也产生不同的规则编号，已发布的行程保留完整旧快照。
  const configuredFare = env.WIFREE_RIDES_TAXI_CENTS_PER_KM != null;
  return { ...hangzhouV1, taxiCentsPerKm, configuredFare,
    version: configuredFare ? hangzhouV1.version + '-' + taxiCentsPerKm : hangzhouV1.version };
}

export function departureDay(startsAt, rules = hangzhouV1) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: rules.timezone }).format(startsAt);
}

// 单工作站按一个司机计数，换车不重置。发布中预占，取消释放，完成仍计入。
export function checkDailyLimit(trips, startsAt, rules = hangzhouV1) {
  const day = departureDay(startsAt, rules);
  if (day < rules.effectiveFrom) throw new InputError('出发日早于本版杭州合乘规则生效日期。');
  const count = trips.filter((trip) => ['publishing', 'published', 'completed'].includes(trip.status)
    && departureDay(trip.startsAt, rules) === day).length;
  if (count >= rules.maxTripsPerDay) {
    throw new InputError(day + ' 已达杭州每日合乘上限 ' + rules.maxTripsPerDay + ' 次，请改选其他日期。', 409);
  }
  return { day, count };
}

export function calculateShare({ distanceMeters, centsPerKm, amountCents }, rules = hangzhouV1) {
  if (!Number.isSafeInteger(distanceMeters) || distanceMeters <= 0 || distanceMeters > 10_000_000) {
    throw new InputError('合乘里程应为 1 到 10000000 米之间的整数。');
  }
  if (!Number.isSafeInteger(centsPerKm) || centsPerKm < 0) throw new InputError('每公里分摊价应为非负整数分。');
  const rate = rules.taxiCentsPerKm * rules.shareBps;
  if (centsPerKm > Math.floor(rate / 10000)) {
    throw new InputError('每公里分摊价不得超过巡游出租车运价的 ' + rules.shareBps / 100 + '%（最多 ' + Math.floor(rate / 10000) + ' 分/公里）。');
  }
  // 先乘里程，再统一向下取整到分，不按人数或时间加价。
  const maxAmountCents = Math.floor(distanceMeters * rate / 10_000_000);
  const total = Math.floor(distanceMeters * centsPerKm / 1000);
  if (amountCents !== undefined) {
    if (!Number.isSafeInteger(amountCents) || amountCents < 0) throw new InputError('总分摊金额应为非负整数分。');
    if (amountCents > maxAmountCents) throw new InputError('整组分摊金额超过里程上限 ' + maxAmountCents + ' 分。');
    if (amountCents !== total) throw new InputError('整组一口价必须与里程和每公里分摊价一致，不可另行加价。');
  }
  return { amountCents: total, maxAmountCents };
}
