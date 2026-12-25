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
function profileUrl(value) {
  if (value == null || value === '') return null;
  return httpUrl(field(value, '个人网址', 500, { required: true }), '个人网址').toString();
}

export const contactTypes = ['email', 'website', 'agent'];
const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 联系方式三档：邮箱（最轻）/ 个人网站（展示）/ 智能体地址（全自动）。
// 摘要与待处理邀请只公开类型；原文选定后才互换（见 sanitize*）。
export function normalizeContacts(input, { profileUrl: legacyUrl, email, agentUrl, agentPublicKey } = {}) {
  const raw = [];
  if (Array.isArray(input)) raw.push(...input);
  else if (input != null) throw new InputError('联系方式 contacts 应为数组。');
  if (email) raw.push({ type: 'email', value: email });
  if (legacyUrl) raw.push({ type: 'website', value: legacyUrl });
  if (agentUrl) raw.push({ type: 'agent', value: agentUrl, publicKey: agentPublicKey });
  const byType = new Map();
  for (const item of raw) {
    const contact = jsonObject(item, '联系方式');
    if (!contactTypes.includes(contact.type)) throw new InputError('联系方式类型应为 email、website 或 agent。');
    let value;
    if (contact.type === 'email') {
      value = field(contact.value, '联系邮箱', 200, { required: true });
      if (!emailPattern.test(value)) throw new InputError('联系邮箱格式无效。');
    } else {
      value = httpUrl(field(contact.value, '联系地址', 500, { required: true }), '联系地址').toString();
    }
    const normalized = { type: contact.type, value };
    if (contact.type === 'agent' && contact.publicKey) {
      normalized.publicKey = field(contact.publicKey, '智能体公钥', 200, { required: true });
    }
    byType.set(contact.type, normalized);
  }
  return [...byType.values()];
}

export function contactTypesOf(contacts = []) {
  return contacts.map((c) => c.type);
}

// 协商专用回复通道：与 contacts[] 长期联系方式分离，仅允许 type:'agent'（含 endpoint 与可选 publicKey）。
// email 绝不得作为选定前回复通道原文下发。
export function normalizeReplyChannel(input) {
  if (input == null) return null;
  const ch = jsonObject(input, '回复通道');
  if (ch.type !== 'agent') {
    throw new InputError('协商回复通道仅支持 agent（含 endpoint），email 不得作为选定前回复通道。');
  }
  const endpoint = httpUrl(field(ch.endpoint, '回复通道地址', 500, { required: true }), '回复通道地址').toString();
  const publicKey = ch.publicKey ? field(ch.publicKey, '回复通道公钥', 200, { required: true }) : null;
  return { type: 'agent', endpoint, ...(publicKey ? { publicKey } : {}) };
}

export function replyChannelFromContacts(contacts = []) {
  const agent = (contacts ?? []).find((c) => c?.type === 'agent' && c.value);
  if (!agent) return null;
  return {
    type: 'agent',
    endpoint: agent.value,
    ...(agent.publicKey ? { publicKey: agent.publicKey } : {}),
  };
}

export function hasRedactedContacts(contacts = [], reveal = false) {
  if (reveal) return false;
  return (contacts ?? []).some((c) => c && c.type !== 'website');
}

// 公开视图与选定前视图：只标联系方式类型，不公开邮箱/智能体地址原文；网站本为展示页可公开。
export function sanitizeContacts(contacts = [], reveal = false) {
  if (reveal) return contacts;
  return contacts.filter((c) => c.type === 'website');
}

export function sanitizeSummary(summary, revealContacts = false) {
  if (!summary?.publisher) return summary;
  const contacts = summary.publisher.contacts ?? normalizeContacts(null, { profileUrl: summary.publisher.profileUrl });
  const { email: _e, agentUrl: _a, agentPublicKey: _k, ...pubRest } = summary.publisher;
  return {
    ...summary,
    publisher: {
      ...pubRest,
      contacts: sanitizeContacts(contacts, revealContacts),
      contactTypes: contactTypesOf(contacts),
      contactsRedacted: hasRedactedContacts(contacts, revealContacts),
    },
  };
}

export function sanitizeCard(card, revealContacts = false) {
  if (!card) return card;
  const contacts = card.contacts ?? normalizeContacts(null, { profileUrl: card.profileUrl });
  const { email: _e, agentUrl: _a, agentPublicKey: _k, replyChannel: _r, ...rest } = card;
  return {
    ...rest,
    contacts: sanitizeContacts(contacts, revealContacts),
    contactTypes: contactTypesOf(contacts),
    contactsRedacted: hasRedactedContacts(contacts, revealContacts),
  };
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

const sensitiveExtensionExactKeys = new Set([
  'lat', 'lng', 'lon', 'latitude', 'longitude', 'coord', 'coords', 'coordinate', 'coordinates',
  'exactlocation', 'preciselocation', 'preciseaddress', 'detailaddress', 'detailedaddress',
  'fulladdress', 'streetaddress', 'doornumber', 'addresstext',
  'contact', 'contacts', 'email', 'mail', 'phone', 'mobile', 'tel', 'telephone',
  'wechat', 'wx', 'qq', 'whatsapp', 'telegram',
  'agenturl', 'agentaddress', 'agentendpoint', 'agentpublickey', 'publickey', 'privatekey', 'replychannel',
  'paymenturl', 'payurl', 'paymentlink', 'paylink', 'checkouturl', 'qrcode', 'payqr', 'paymentqr',
  'alipay', 'wechatpay',
]);

const sensitiveExtensionSubstrings = [
  'latitude', 'longitude', 'exactcoord', 'precisecoord', 'preciseaddress', 'detailaddress',
  'contactemail', 'agentaddress', 'agenturl', 'agentendpoint',
  'paymenturl', 'paymentlink', 'payurl', 'paylink', 'checkouturl',
  '精确坐标', '经纬度', '经度', '纬度', '门牌号', '详细地址',
  '联系方式', '邮箱', '手机号', '电话', '微信号', '智能体地址',
  '支付链接', '付款链接', '收款码',
];

function isSensitiveExtensionKey(key) {
  const lower = String(key).toLowerCase();
  const compact = lower.replace(/[\s_-]+/g, '');
  if (sensitiveExtensionExactKeys.has(compact)) return true;
  return sensitiveExtensionSubstrings.some((pattern) => compact.includes(pattern) || lower.includes(pattern));
}

function assertNoSensitiveExtensionKeys(value, path = '') {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoSensitiveExtensionKeys(value[i], `${path}[${i}]`);
    }
    return;
  }
  if (!value || typeof value !== 'object') return;
  for (const [k, v] of Object.entries(value)) {
    const full = path ? `${path}.${k}` : k;
    if (isSensitiveExtensionKey(k)) {
      throw new InputError(`扩展字段禁止包含敏感键（精确坐标/联系方式/支付链接等）：${full}。`);
    }
    assertNoSensitiveExtensionKeys(v, full);
  }
}

function normalizeExtensions(input) {
  if (input == null) return {};
  const ext = jsonObject(input, '扩展字段');
  assertNoSensitiveExtensionKeys(ext);
  const entries = Object.entries(ext);
  if (entries.length > 32) throw new InputError('扩展字段最多 32 个。');
  for (const [k, v] of entries) {
    if (!k || k.length > 40) throw new InputError('扩展字段键名应为 1 到 40 个字符。');
    if (!['string', 'number', 'boolean'].includes(typeof v)) {
      throw new InputError('扩展字段值只允许字符串、数字或布尔。');
    }
    if (typeof v === 'string' && v.length > 500) throw new InputError('扩展字段字符串值不能超过 500 个字符。');
  }
  if (Buffer.byteLength(JSON.stringify(ext), 'utf8') > summaryLimits.extensionsBytes) {
    throw new InputError('扩展字段总大小不能超过 4KB（按 UTF-8 字节计算），详情请放在个人网站。');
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
    publisher: (() => {
      const url = profileUrl(publisher.profileUrl);
      const contacts = normalizeContacts(publisher.contacts, {
        profileUrl: url, email: publisher.email,
        agentUrl: publisher.agentUrl, agentPublicKey: publisher.agentPublicKey,
      });
      return {
        name: field(publisher.name, '发布者名称', 60, { required: true }),
        profileUrl: url,
        contacts,
        contactTypes: contactTypesOf(contacts),
      };
    })(),
    capacity: normalizeCapacity(body.capacity, kind),
    extensions: normalizeExtensions(body.extensions),
  };
}

// 邀请个人信息卡：只给被邀请发布的发布者看；选定前剥离 email/agent 原文，选定后互换。
// 可选携带本次协商专用 replyChannel（仅 type:'agent'，与长期联系方式 contacts[] 分离）。
export function normalizeContactCard(input) {
  const card = jsonObject(input, '个人信息卡');
  const url = profileUrl(card.profileUrl);
  const contacts = normalizeContacts(card.contacts, {
    profileUrl: url, email: card.email, agentUrl: card.agentUrl, agentPublicKey: card.agentPublicKey,
  });
  const replyChannel = normalizeReplyChannel(card.replyChannel);
  if (!contacts.length) {
    throw new InputError('邀请必须附至少一种联系方式（邮箱、个人网站或智能体地址任一，邮箱即可）；发布则不强制。' +
      '请设置 WIFREE_CONTACT_EMAIL 或 WIFREE_PROFILE_URL 后重试。');
  }
  return {
    protocolVersion: poolProtocolVersion,
    name: field(card.name, '姓名或名称', 60, { required: true }),
    profileUrl: url,
    contacts,
    contactTypes: contactTypesOf(contacts),
    ...(replyChannel ? { replyChannel } : {}),
    intro: field(card.intro, '一句话介绍', 200),
    areaLabel: field(card.areaLabel, '所在区域', 80),
    proposedTime: field(card.proposedTime, '提议时间', 80),
    proposedPriceCents: optionalInt(card.proposedPriceCents, '提议价格（分）', 0, 100_000_000),
  };
}

export function poolRules() {
  return {
    protocolVersion: poolProtocolVersion,
    positioning: '摘要索引+撮合闸门：池子只存摘要、不存详情与消息；联系方式三档（邮箱/个人网站/智能体地址），摘要只标类型，选定后互换原文直接联系。',
    kinds: summaryKinds,
    capacityModes,
    publicationStatuses,
    locationRoles,
    summaryLimits,
    profileUrlRequiredForPublish: false,
    profileUrlRequiredForInvite: false,
    contactRequiredForInvite: true,
    contactTypes,
    pendingInviteLimit: 8,
    negotiation: { maxBranches: 8, maxMessagesPerBranch: 20, messageBodyInPool: false },
    searchDefaultLimit: 5,
    searchMaxLimit: 20,
    lockTimeoutHours: 72,
  };
}
