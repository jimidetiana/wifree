import { field, InputError } from './validation.js';

const minuteMs = 60_000;
const earthRadiusKm = 6371.0088;
const metersPerDegree = earthRadiusKm * 1000 * Math.PI / 180;
const publicPrecisionMeters = 500;
const requiredMessage = '发布前请补全具体时间和地点，这是需求匹配的核心信息。';

export const publicGridMeters = publicPrecisionMeters;

// 文本区间换算（W-05）：只支持明确日期写法，不支持口语相对时间。
function zonedToUtc(year, month, day, hour, minute, second, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).formatToParts(guess);
  const get = (type) => Number(parts.find((part) => part.type === type).value);
  const shown = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') % 24, get('minute'), get('second'));
  return guess + (guess - shown);
}

const textRangePattern = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s*(?:-|~|至|到)\s*(?:(\d{4})-(\d{2})-(\d{2})[ T])?(\d{2}):(\d{2})(?::(\d{2}))?$/;

export function parseSpacetimeText(text, timeZone) {
  const match = typeof text === 'string' && textRangePattern.exec(text.trim());
  if (!match) {
    throw new InputError('时间文本写法应为 "2026-12-13 14:00-17:00" 或 "2026-12-13 14:00 至 2026-12-14 09:00"，不支持口语相对时间。');
  }
  const [, y, mo, d, h, mi, s, ey, emo, ed, eh, emi, es] = match;
  const valid = (yy, mm, dd, hh, mn, ss) => mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31 && hh <= 23 && mn <= 59 && (ss ?? 0) <= 59;
  if (!valid(+y, +mo, +d, +h, +mi, +(s ?? 0)) || !valid(+(ey ?? y), +(emo ?? mo), +(ed ?? d), +eh, +emi, +(es ?? 0))) {
    throw new InputError('时间文本中的日期或时刻无效。');
  }
  return {
    startsAt: zonedToUtc(+y, +mo, +d, +h, +mi, +(s ?? 0), timeZone),
    endsAt: zonedToUtc(+(ey ?? y), +(emo ?? mo), +(ed ?? d), +eh, +emi, +(es ?? 0), timeZone),
  };
}

export const spacetimeModes = { onsite: '现场', online: '线上', delivery: '配送' };
export const regionCodePattern = /^\d{2,12}$/;

export function isUnixMillis(value) {
  return Number.isSafeInteger(value) && Math.abs(value) <= 8_640_000_000_000_000;
}

function timestamp(value, label) {
  if (value == null) return null;
  if (!isUnixMillis(value)) throw new InputError(label + '应为有效的 Unix 毫秒整数。');
  return value;
}

function timezoneName(value) {
  const timeZone = field(value, '时区', 80);
  if (!timeZone) return null;
  if (!/^[+-]/.test(timeZone)) {
    try {
      new Intl.DateTimeFormat('zh-CN', { timeZone });
      return timeZone;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  throw new InputError('请选择有效的 IANA 时区，例如 Asia/Shanghai。');
}

function inRange(value, min, max) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function numberField(value, label, min, max, integer = false) {
  if (value == null) return null;
  if (!inRange(value, min, max) || (integer && !Number.isInteger(value))) {
    throw new InputError(label + '应为 ' + min + ' 到 ' + max + ' 之间的' + (integer ? '整数。' : '数字。'));
  }
  return value;
}

function normalizeLocation(input) {
  if (input == null) return null;
  if (typeof input !== 'object' || Array.isArray(input)) throw new InputError('地点应为对象。');
  const mode = input.mode ?? null;
  if (mode !== null && (typeof mode !== 'string' || !Object.hasOwn(spacetimeModes, mode))) {
    throw new InputError('请选择现场、线上或配送。');
  }
  const regionCode = field(input.regionCode, '区域编码', 12);
  if (regionCode && !regionCodePattern.test(regionCode)) throw new InputError('区域编码应为 2 到 12 位数字。');
  return {
    mode,
    latitude: numberField(input.latitude, '纬度', -90, 90),
    longitude: numberField(input.longitude, '经度', -180, 180),
    precisionMeters: numberField(input.precisionMeters, '披露精度（米）', 1, 50_000, true) ?? publicPrecisionMeters,
    regionCode,
    label: field(input.label, '地点名称', 80),
    // 精确地址只留个人端：发布前据此自动解析坐标，池摘要白名单不带此字段。
    ...(field(input.addressText, '精确地址', 200)
      ? { addressText: field(input.addressText, '精确地址', 200) } : {}),
    radiusKm: numberField(input.radiusKm, '可达半径（公里）', 0.1, 500) ?? 5,
  };
}

export function normalizeSpacetime(input, { required = false } = {}) {
  if (input == null) {
    if (required) throw new InputError(requiredMessage);
    return null;
  }
  try {
    if (typeof input !== 'object' || Array.isArray(input)) throw new InputError('时空标签应为对象。');
    const timezone = timezoneName(input.timezone);
    let startsAt = timestamp(input.startsAt, '开始时间');
    let endsAt = timestamp(input.endsAt, '结束时间');
    if (input.text != null) {
      if (startsAt != null || endsAt != null) throw new InputError('时间文本与 startsAt/endsAt 不能同时填写。');
      if (!timezone) throw new InputError('使用时间文本时请填写 timezone 时区。');
      ({ startsAt, endsAt } = parseSpacetimeText(input.text, timezone));
    }
    if (startsAt != null && endsAt != null && endsAt <= startsAt) throw new InputError('结束时间必须晚于开始时间。');
    const flexibilityMinutes = numberField(input.flexibilityMinutes, '时间灵活度（分钟）', 0, 10_080, true) ?? 0;
    const location = normalizeLocation(input.location);
    if (required) {
      if (startsAt == null || endsAt == null || !timezone) throw new InputError('请填写开始时间、结束时间和时区。');
      if (!location?.mode) throw new InputError('请选择地点方式。');
      if (location.mode !== 'online' && (location.latitude == null || location.longitude == null)) {
        throw new InputError('现场或配送方式必须填写经纬度。');
      }
    }
    return { startsAt, endsAt, timezone, flexibilityMinutes, location };
  } catch (error) {
    if (required && error instanceof InputError) throw new InputError(requiredMessage + error.message);
    throw error;
  }
}

export function timeOverlap(first, second) {
  const firstFlex = (first.flexibilityMinutes ?? 0) * minuteMs;
  const secondFlex = (second.flexibilityMinutes ?? 0) * minuteMs;
  return (first.startsAt ?? -Infinity) - firstFlex <= (second.endsAt ?? Infinity) + secondFlex
    && (second.startsAt ?? -Infinity) - secondFlex <= (first.endsAt ?? Infinity) + firstFlex;
}

function radians(degrees) {
  return degrees * Math.PI / 180;
}

export function haversineKm(lat1, lng1, lat2, lng2) {
  const distance = Math.sin(radians(lat2 - lat1) / 2) ** 2
    + Math.cos(radians(lat1)) * Math.cos(radians(lat2)) * Math.sin(radians(lng2 - lng1) / 2) ** 2;
  return 2 * earthRadiusKm * Math.asin(Math.sqrt(Math.min(1, distance)));
}

function cellCenter(value, span, cells) {
  const step = span / cells;
  const index = Math.min(cells - 1, Math.floor((value + span / 2) / step));
  return (index + 0.5) * step - span / 2;
}

export function publicLocation(location) {
  const { mode, regionCode = '', label = '', radiusKm = 5 } = location;
  const precisionMeters = Math.max(publicPrecisionMeters, location.precisionMeters ?? publicPrecisionMeters);
  let latitude = null;
  let longitude = null;
  if (inRange(location.latitude, -90, 90) && inRange(location.longitude, -180, 180)) {
    const rows = Math.floor(180 * metersPerDegree / precisionMeters);
    latitude = cellCenter(location.latitude, 180, rows);
    const columns = Math.max(1, Math.floor(360 * metersPerDegree * Math.cos(radians(latitude)) / precisionMeters));
    longitude = cellCenter(location.longitude, 360, columns);
  }
  return { mode, latitude, longitude, precisionMeters, regionCode, label, radiusKm };
}

export function matchesSpacetime(spacetime, { from, to, lat, lng, radiusKm, region } = {}) {
  const location = spacetime?.location;
  if (spacetime?.startsAt == null || spacetime.endsAt == null || !location?.mode) return false;
  if (!timeOverlap(spacetime, { startsAt: from, endsAt: to })) return false;
  if (region && !location.regionCode?.startsWith(region)) return false;
  if (lat == null) return true;
  return inRange(location.latitude, -90, 90) && inRange(location.longitude, -180, 180)
    && haversineKm(lat, lng, location.latitude, location.longitude) <= Math.min(location.radiusKm, radiusKm);
}

export function formatSpacetimeWindow(spacetime) {
  if (spacetime?.startsAt == null || spacetime.endsAt == null || !spacetime.timezone) return '';
  const format = new Intl.DateTimeFormat('zh-CN', {
    timeZone: spacetime.timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  });
  return format.format(spacetime.startsAt) + ' 至 ' + format.format(spacetime.endsAt) + '（' + spacetime.timezone + '）';
}

export function spacetimeLocationLabel(location) {
  if (!location) return '';
  return [spacetimeModes[location.mode], location.label, location.regionCode && '区域 ' + location.regionCode]
    .filter(Boolean).join(' · ');
}
