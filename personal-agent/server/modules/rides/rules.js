import { InputError } from '@wifree/shared/validation.js';

// 地区规则仅作提示，不拦截：不做每日次数限制，不做里程计价/分摊上限，价格自由定一口价。
export const hangzhouV1 = Object.freeze({
  regionCode: '330100', city: '杭州', timezone: 'Asia/Shanghai',
  version: 'v2-free-price', effectiveFrom: '2026-12-26',
  pricing: 'free', enforcement: 'none',
  notice: '杭州合乘地区规则（如每日合乘次数、分摊参考）仅作提示，本站不拦截、不按里程计价；价格由司机自由定整组一口价，请自行核对当地规定。',
  separateFareRegions: Object.freeze([]),
});

export function hangzhouRules() {
  return { ...hangzhouV1 };
}

export function departureDay(startsAt, rules = hangzhouV1) {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: rules.timezone }).format(startsAt);
}

// 兼容旧调用：只统计不拦截。
export function checkDailyLimit(trips, startsAt, rules = hangzhouV1) {
  const day = departureDay(startsAt, rules);
  const count = trips.filter((trip) => ['publishing', 'published', 'completed'].includes(trip.status)
    && departureDay(trip.startsAt, rules) === day).length;
  return { day, count };
}

// 自由一口价：amountCents 直接采用；旧草稿只有里程+每公里价时换算一次兼容。
export function normalizePrice({ distanceMeters, centsPerKm, amountCents } = {}) {
  if (distanceMeters != null && (!Number.isSafeInteger(distanceMeters) || distanceMeters <= 0 || distanceMeters > 10_000_000)) {
    throw new InputError('里程如填写应为 1 到 10000000 米之间的整数。');
  }
  let amount = amountCents;
  if (amount == null && distanceMeters != null && centsPerKm != null) {
    if (!Number.isSafeInteger(centsPerKm) || centsPerKm < 0) throw new InputError('价格应为非负整数分。');
    amount = Math.floor(distanceMeters * centsPerKm / 1000);
  }
  if (amount == null) amount = 0;
  if (!Number.isSafeInteger(amount) || amount < 0 || amount > 100_000_000) {
    throw new InputError('一口价应为非负整数分。');
  }
  return { amountCents: amount, maxAmountCents: null };
}
export const calculateShare = normalizePrice;
