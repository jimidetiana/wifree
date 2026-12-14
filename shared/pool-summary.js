// WiFree 池协议 v2：摘要、地点、容量、个人信息卡的校验与公开视图。
// 池子只存摘要：精确坐标在进入摘要前模糊，详情留在个人网站/个人端。
import { parseSpacetimeText, publicLocation, regionCodePattern } from './spacetime.js';
import { field, httpUrl, InputError, jsonObject } from './validation.js';

export const poolProtocolVersion = 2;
export const summaryKinds = ['needs', 'skills', 'services', 'products'];
export const locationRoles = ['origin', 'destination', 'service', 'delivery', 'meeting'];
export const capacityModes = ['single', 'multi', 'unlimited'];
export const publicationStatuses = ['open', 'locked', 'completed', 'withdrawn', 'expired'];
export const summaryLimits = { title: 120, summary: 200, category: 60, locations: 8, extensionsBytes: 4096 };

// 个人网址门槛（用户定版）：发布可选（没网站也能发布，靠后台轮询守护收提醒），
// 邀请必填（个人信息卡需要可联系入口）。填了就校验格式。
function profileUrl(value, { required = false } = {}) {
  const label = '个人网址或智能体联系地址';
  if (value == null || value === '') {
    if (required) {
      throw new InputError('邀请必须附个人网址或智能体联系地址（个人信息卡需要可联系入口）；发布则不强制。' +
        '请设置 WIFREE_PROFILE_URL 后重试。');
    }
    return null;
  }
  const text = field(value, label, 500, { required: true });
  return httpUrl(text, label).toString();
}

function optionalInt(value, label, min, max) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new InputError(label + '应为 ' + min + ' 到 ' + max + ' 之间的整数。');
  }
  return value;
}

function numberIn(value, label, min, max) {
  if (value == null) return null;
  if (!Number.isFinite(value) || value < min || value > max) {
    throw new InputError(label + '应为 ' + min + ' 到 ' + max + ' 之间的数字。');
  }
  return value;
}

// 单个地址：校验后立即模糊，返回值里没有精确坐标。
export function normalizeSummaryLocation(input, { role } = {}) {
  const loc = jsonObject(input, '地点');
  const mode = loc.mode ?? 'onsite';
  if (!['onsite', 'online', 'delivery'].includes(mode)) throw new InputError('地点方式应为 onsite、online 或 delivery。');
  const latitude = numberIn(loc.latitude, '纬度', -90, 90);
  const longitude = numberIn(loc.longitude, '经度', -180, 180);
  if (mode !== 'online' && (latitude == null || longitude == null)) {
    throw new InputError('现场或配送地点必须填写经纬度，坐标请由用户提供、不要编造。');
  }
  const regionCode = field(loc.regionCode, '区域编码', 12);
  if (regionCode && !regionCodePattern.test(regionCode)) throw new InputError('区域编码应为 2 到 12 位数字。');
  const fuzzed = publicLocation({
    mode, latitude, longitude, regionCode,
    label: field(loc.label, '地点名称', 80),
    radiusKm: numberIn(loc.radiusKm, '可达半径（公里）', 0.1, 500) ?? 5,
    precisionMeters: optionalInt(loc.precisionMeters, '披露精度（米）', 1, 50_000) ?? 500,
  });
  const roleText = field(role ?? loc.role, '地点角色', 20);
  return { ...(roleText ? { role: roleText } : {}), ...fuzzed };
}

function normalizeTimeWindow(input) {
  const tw = jsonObject(input, '时间窗');
  const timezone = field(tw.timezone, '时区', 80, { required: true });
  try { new Intl.DateTimeFormat('zh-CN', { timeZone: timezone }); } catch {
    throw new InputError('请选择有效的 IANA 时区，例如 Asia/Shanghai。');
  }
  let { startsAt, endsAt } = tw;
  if (tw.text != null) {
    if (startsAt != null || endsAt != null) throw new InputError('时间文本与 startsAt/endsAt 不能同时填写。');
    ({ startsAt, endsAt } = parseSpacetimeText(tw.text, timezone));
  }
  if (!Number.isSafeInteger(startsAt) || !Number.isSafeInteger(endsAt)) {
    throw new InputError('请填写具体开始与结束时间（startsAt/endsAt Unix 毫秒，或 text 文本区间），这是匹配核心。');
  }
  if (endsAt <= startsAt) throw new InputError('结束时间必须晚于开始时间。');
  return {
    startsAt, endsAt, timezone,
    flexibilityMinutes: optionalInt(tw.flexibilityMinutes, '时间灵活度（分钟）', 0, 10_080) ?? 0,
  };
}

function normalizeExtensions(input) {
  if (input == null) return {};
  const ext = jsonObject(input, '扩展字段');
  const entries = Object.entries(ext);
  if (entries.length > 32) throw new InputError('扩展字段最多 32 个。');
  for (const [k, v] of entries) {
    if (!k || k.length > 40) throw new InputError('扩展字段键名应为 1 到 40 个字符。');
    if (!['string', 'number', 'boolean'].includes(typeof v)) {
      throw new InputError('扩展字段值只允许字符串、数字或布尔。');
    }
    if (typeof v === 'string' && v.length > 500) throw new InputError('扩展字段字符串值不能超过 500 个字符。');
  }
  if (JSON.stringify(ext).length > summaryLimits.extensionsBytes) {
    throw new InputError('扩展字段总大小不能超过 4KB，详情请放在个人网站。');
  }
  return ext;
}

export function normalizeCapacity(input, kind) {
  const cap = jsonObject(input, '容量');
  const mode = cap.mode ?? (kind === 'needs' ? 'single' : 'unlimited');
  if (!capacityModes.includes(mode)) throw new InputError('容量模式应为 single、multi 或 unlimited。');
  if (mode === 'single') return { mode, total: 1 };
  if (mode === 'unlimited') return { mode, total: null };
  const total = optionalInt(cap.total, '多接名额上限', 2, 1000);
  if (total == null) throw new InputError('多接模式请填写名额上限 total。');
  return { mode, total };
}

// 摘要校验：核心定死、扩展放开。now 用于拒绝已过去的时间窗。
export function normalizeSummary(input, { now = Date.now() } = {}) {
  const body = jsonObject(input, '发布摘要');
  const kind = body.kind;
  if (!summaryKinds.includes(kind)) throw new InputError('发布类型应为 needs、skills、services 或 products。');
  const timeWindow = normalizeTimeWindow(body.timeWindow);
  if (timeWindow.endsAt <= now) throw new InputError('结束时间已经过去，请改到未来时间窗。不支持补录过去时间。');
  const locationsInput = body.locations;
  if (!Array.isArray(locationsInput) || locationsInput.length < 1 || locationsInput.length > summaryLimits.locations) {
    throw new InputError('请填写 1 到 ' + summaryLimits.locations + ' 个需求相关地址（带角色），纯线上也要明示 mode=online。');
  }
  const locations = locationsInput.map((loc) => normalizeSummaryLocation(loc));
  const publisher = jsonObject(body.publisher, '发布者');
  const price = body.price == null ? null : {
    amountCents: optionalInt(jsonObject(body.price, '价格').amountCents, '价格金额（分）', 0, 100_000_000),
    unit: field(jsonObject(body.price, '价格').unit, '计价单位', 20),
  };
  if (price && price.amountCents == null) throw new InputError('填写价格时请给出 amountCents（分）。');
  return {
    protocolVersion: poolProtocolVersion,
    kind,
    title: field(body.title, '标题', summaryLimits.title, { required: true }),
    summary: field(body.summary, '一句话摘要', summaryLimits.summary, { required: true }),
    category: field(body.category, '分类', summaryLimits.category),
    price,
    budgetCents: optionalInt(body.budgetCents, '预算金额（分）', 0, 100_000_000),
    timeWindow,
    publisherLocation: body.publisherLocation == null ? null
      : normalizeSummaryLocation({ precisionMeters: 5000, ...jsonObject(body.publisherLocation, '发布者地址') }),
    locations,
    publisher: {
      name: field(publisher.name, '发布者名称', 60, { required: true }),
      profileUrl: profileUrl(publisher.profileUrl),
    },
    capacity: normalizeCapacity(body.capacity, kind),
    extensions: normalizeExtensions(body.extensions),
  };
}

// 邀请个人信息卡：只给被邀请发布的发布者看。
export function normalizeContactCard(input) {
  const card = jsonObject(input, '个人信息卡');
  return {
    protocolVersion: poolProtocolVersion,
    name: field(card.name, '姓名或名称', 60, { required: true }),
    profileUrl: profileUrl(card.profileUrl, { required: true }),
    intro: field(card.intro, '一句话介绍', 200),
    areaLabel: field(card.areaLabel, '所在区域', 80),
    proposedTime: field(card.proposedTime, '提议时间', 80),
    proposedPriceCents: optionalInt(card.proposedPriceCents, '提议价格（分）', 0, 100_000_000),
  };
}

export function poolRules() {
  return {
    protocolVersion: poolProtocolVersion,
    positioning: '摘要索引+撮合闸门：池子只存摘要、不存详情与消息；选定后经个人网站/智能体地址直接联系。',
    kinds: summaryKinds,
    capacityModes,
    publicationStatuses,
    locationRoles,
    summaryLimits,
    profileUrlRequiredForPublish: false,
    profileUrlRequiredForInvite: true,
    pendingInviteLimit: 5,
    searchDefaultLimit: 5,
    searchMaxLimit: 20,
    lockTimeoutHours: 72,
  };
}
