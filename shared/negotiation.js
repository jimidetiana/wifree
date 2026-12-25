// 同一条需求上的多 AI 协商引擎（docs/need-conversation.md 最小版）。
// 纯函数校验：目的必填（type 即目的）、阶段单调、一口价不还价（无 counter）、
// 信息增量、硬帽兜底。消息本体只存双方个人端，池子只挂信号。
import { createHash } from 'node:crypto';
import { field, InputError, jsonObject } from './validation.js';

// 一口价：报价即最终价，买家只比价选优/接受/拒绝，没有还价（counter 已移除，旧消息仅兼容读取）。
export const negotiationTypes = ['quote', 'question', 'answer', 'confirm', 'accept', 'decline'];
export const negotiationStages = ['invited', 'quoted', 'negotiating', 'confirming', 'agreed', 'accepted', 'deal', 'closed'];
export const negotiationLimits = { maxBranches: 8, maxMessagesPerBranch: 20, maxUnansweredQuestions: 3, noteMax: 200 };
export const declineReasons = ['price', 'time', 'distance', 'taken', 'no_stock', 'other'];

export class NegotiationError extends InputError {
  constructor(code, message, status = 409) {
    super('[' + code + '] ' + message, status);
    this.code = code;
  }
}

const MAX_VALID_UNTIL_MS = Date.UTC(2100, 0, 1);
const MAX_QUOTE_VALIDITY_MS = 365 * 24 * 60 * 60 * 1000;

function cents(value, label, { required = false } = {}) {
  if (value == null) {
    if (required) throw new NegotiationError('missing_field', '请填写' + label + '（分）。', 400);
    return null;
  }
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000) {
    throw new NegotiationError('bad_field', label + '应为 0 到 100000000 之间的整数分。', 400);
  }
  return value;
}

function timestampMs(value, label) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value <= 0 || value > MAX_VALID_UNTIL_MS) {
    throw new NegotiationError('bad_field', label + '应为合法的 Unix 毫秒时间戳（正整数且不过分遥远）。', 400);
  }
  return value;
}

function snapshotFromQuotePayload(payload) {
  if (!payload) return null;
  return {
    priceCents: payload.priceCents,
    quantity: payload.quantity ?? null,
    unit: payload.unit ?? '',
    costBreakdown: payload.costBreakdown ?? null,
    validUntil: payload.validUntil ?? null,
    conditions: payload.conditions ?? '',
  };
}

function resolveQuoteSnapshot(branch, messages) {
  if (branch?.quoteSnapshot) return branch.quoteSnapshot;
  const quote = [...messages].reverse().find((m) => m.type === 'quote');
  return quote ? snapshotFromQuotePayload(quote.payload) : null;
}

function assertQuoteNotExpired(snapshot, now, actionLabel) {
  if (snapshot?.validUntil != null && snapshot.validUntil <= now) {
    throw new NegotiationError('quote_expired', '报价已过期（validUntil 已过去），无法' + actionLabel + '。');
  }
}

// 成本构成：[{label, amountCents}]，总成本由引擎算，不接受手填总数。
export function normalizeCostBreakdown(input) {
  if (input == null) return null;
  // 已归一形态 {items,totalCents}（接收方复检发送方 payload）同样接受，总数重算。
  if (!Array.isArray(input) && Array.isArray(input.items)) input = input.items;
  if (!Array.isArray(input) || input.length === 0 || input.length > 12) {
    throw new NegotiationError('bad_field', '成本构成 costBreakdown 应为 1 到 12 项数组。', 400);
  }
  const items = input.map((raw) => {
    const item = jsonObject(raw, '成本构成项');
    return {
      label: field(item.label, '成本项名称', 40, { required: true }),
      amountCents: cents(item.amountCents, '成本项金额', { required: true }),
    };
  });
  return { items, totalCents: items.reduce((sum, item) => sum + item.amountCents, 0) };
}

const exactAddressPattern = /(?:\d+\s*号(?:楼|单元|室)?|\d+\s*栋|\d+\s*单元\s*\d+)/u;

export function normalizeNegotiationPayload(type, input) {
  if (type === 'counter') {
    throw new NegotiationError('no_counter', '不还价：报价即一口价，买家只比价选优、接受或拒绝。', 400);
  }
  if (!negotiationTypes.includes(type)) {
    throw new NegotiationError('bad_type', '协商消息类型应为 ' + negotiationTypes.join('、') + '；无目的的客套话不是合法消息。', 400);
  }
  const body = jsonObject(input ?? {}, '协商消息字段');
  switch (type) {
    case 'quote': {
      const costBreakdown = normalizeCostBreakdown(body.costBreakdown);
      if (!costBreakdown) {
        throw new NegotiationError('missing_field', '报价必须带成本构成 costBreakdown（成本透明，防恶性竞争）。', 400);
      }
      return {
        priceCents: cents(body.priceCents, '报价', { required: true }),
        unit: field(body.unit, '计价单位', 20),
        quantity: body.quantity == null ? null : cents(body.quantity, '数量'),
        costBreakdown,
        validUntil: timestampMs(body.validUntil, '报价有效期'),
        conditions: field(body.conditions, '条件', 200),
      };
    }
    case 'question':
      return { field: field(body.field, '问题字段', 60, { required: true }) };
    case 'answer':
      return {
        field: field(body.field, '回答字段', 60, { required: true }),
        value: field(body.value, '回答内容', 300, { required: true }),
      };
    case 'confirm':
      return { priceCents: cents(body.priceCents, '确认价格', { required: true }) };
    case 'accept': {
      // accept 只表达同意，忽略携带的任何金额（成交价完全引用冻结的报价快照）；
      // 仅允许发布者附带 ownerApprovedBelowCost 标记供应答端校验。
      const normalized = {};
      if (body.ownerApprovedBelowCost === true) normalized.ownerApprovedBelowCost = true;
      return normalized;
    }
    case 'decline':
      return { reason: declineReasons.includes(body.reason) ? body.reason : 'other' };
    default:
      throw new NegotiationError('bad_type', '不支持的协商消息类型。', 400);
  }
}

export function normalizeNegotiationNote(note) {
  const text = field(note, '附注', negotiationLimits.noteMax);
  if (text && exactAddressPattern.test(text)) {
    throw new NegotiationError('exact_address', '附注里不能写精确地址（门牌号等），精确地址只在选定后个人端互换。', 400);
  }
  return text;
}

function latestPrice(messages, from) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m.from === from && ['quote', 'counter'].includes(m.type)) return m.payload.priceCents;
  }
  return null;
}

function unansweredQuestions(messages) {
  const open = [];
  for (const m of messages) {
    if (m.type === 'question') open.push(m);
    if (m.type === 'answer') {
      const idx = open.findIndex((q) => q.from !== m.from && q.payload.field === m.payload.field);
      if (idx >= 0) open.splice(idx, 1);
    }
  }
  return open;
}

const terminal = ['deal', 'closed'];

// 校验一条待发/待收消息。branch: {stage, role, budgetCents, needsOwner, ownerApproved}
// messages: 本分支已有消息（按 seq）。from: 'publisher'|'responder'（相对发布者）。
// 返回 {stage, belowCost, needsOwner, ownerReason, agreedPriceCents}。
export function validateNegotiationMessage({ branch, messages = [], from, type, payload, note = '', now = Date.now() }) {
  if (type === 'counter') {
    throw new NegotiationError('no_counter', '不还价：报价即一口价，买家只比价选优、接受或拒绝。', 400);
  }
  const stage = branch.stage ?? 'invited';
  if (terminal.includes(stage)) {
    throw new NegotiationError('branch_closed', '该协商分支已' + (stage === 'deal' ? '成交' : '关闭') + '，不能再发消息。');
  }
  if (messages.length >= negotiationLimits.maxMessagesPerBranch) {
    throw new NegotiationError('hard_cap', '该分支已达消息硬帽（' + negotiationLimits.maxMessagesPerBranch + ' 条），已冻结请主人介入。');
  }
  normalizeNegotiationNote(note);
  const open = unansweredQuestions(messages);
  const ownPrice = latestPrice(messages, from);
  const lastOffer = [...messages].reverse().find((m) => ['quote', 'counter'].includes(m.type));
  let quoteSnapshot = resolveQuoteSnapshot(branch, messages);
  const currentPrice = quoteSnapshot?.priceCents ?? lastOffer?.payload.priceCents ?? null;

  // 信息增量：与本方上一条同类型消息 payload 完全相同 → 拒收。
  const lastOwnSameType = [...messages].reverse().find((m) => m.from === from && m.type === type);
  if (lastOwnSameType && JSON.stringify(lastOwnSameType.payload) === JSON.stringify(payload)
    && type !== 'accept') {
    throw new NegotiationError('no_increment', '这条消息与上一条同类型消息内容相同，没有新信息，已拦截（防重复报价/原地打转）。');
  }

  let nextStage = stage;
  let belowCost = false;
  let needsOwner = Boolean(branch.needsOwner);
  let ownerReason = branch.ownerReason ?? '';
  let ownerApprovedBelowCost = Boolean(branch.ownerApprovedBelowCost);

  switch (type) {
    case 'quote': {
      if (from !== 'responder') throw new NegotiationError('bad_role', '只有应答者能报价；发布者不还价，只比价选优、接受或拒绝。');
      if (stage !== 'invited' || ownPrice != null) {
        throw new NegotiationError('no_requote', '报价即一口价：每个分支只能报一次价，不能改价或还价（当前阶段 ' + stage + '）。');
      }
      if (payload.validUntil != null && payload.validUntil <= now) {
        throw new NegotiationError('quote_expired', '报价已过期（validUntil 已过去），请重新报价。');
      }
      if (payload.validUntil != null && payload.validUntil > now + MAX_QUOTE_VALIDITY_MS) {
        throw new NegotiationError('bad_field', '报价有效期过远，不能超过 365 天。', 400);
      }
      belowCost = payload.costBreakdown.totalCents > payload.priceCents;
      quoteSnapshot = snapshotFromQuotePayload(payload);
      nextStage = 'quoted';
      break;
    }
    case 'question': {
      if (!['invited', 'quoted'].includes(stage)) {
        throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能再提问。');
      }
      if (open.length >= negotiationLimits.maxUnansweredQuestions) {
        throw new NegotiationError('too_many_questions', '未答问题已达上限（' + negotiationLimits.maxUnansweredQuestions + ' 个），等对方回答后再问。');
      }
      if (open.some((q) => q.from === from && q.payload.field === payload.field)) {
        throw new NegotiationError('no_increment', '这个问题已经问过且对方未答，重复提问已拦截。');
      }
      break;
    }
    case 'answer': {
      if (!open.some((q) => q.from !== from && q.payload.field === payload.field)) {
        throw new NegotiationError('no_question', '没有对应的未答问题（field=' + payload.field + '），回答无的放矢已拦截。');
      }
      break;
    }
    case 'confirm': {
      if (!['quoted', 'confirming'].includes(stage)) {
        throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能确认条件。');
      }
      if (open.length) {
        throw new NegotiationError('open_questions', '还有 ' + open.length + ' 个未答问题，悬空问题阻塞确认。');
      }
      assertQuoteNotExpired(quoteSnapshot, now, '确认');
      if (currentPrice == null || payload.priceCents !== currentPrice) {
        throw new NegotiationError('price_mismatch', '确认价格必须等于当前最新报价（' + currentPrice + ' 分）。');
      }
      const peerConfirmed = messages.some((m) => m.type === 'confirm' && m.from !== from
        && m.payload.priceCents === payload.priceCents);
      nextStage = peerConfirmed ? 'agreed' : 'confirming';
      break;
    }
    case 'accept': {
      if (from === 'publisher') {
        if (!['quoted', 'confirming', 'agreed'].includes(stage)) {
          throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能选定成交。');
        }
        assertQuoteNotExpired(quoteSnapshot, now, '选定');
        // 发布者侧发送时必须本地已批准；应答者侧收到发布者签名 accept 时承认其携带的批准标记。
        const approved = branch.role === 'responder'
          ? Boolean(branch.ownerApprovedBelowCost || payload.ownerApprovedBelowCost === true)
          : Boolean(branch.ownerApprovedBelowCost);
        if (branch.belowCost && !approved) {
          throw new NegotiationError('below_cost', '该报价低于成本，默认不选；主人明确同意后带 force 才能选定。');
        }
        ownerApprovedBelowCost = approved;
        nextStage = 'accepted';
      } else {
        if (payload.ownerApprovedBelowCost === true) {
          throw new NegotiationError('bad_role', '低于成本批准只能由发布者发出，应答者不能伪造批准。');
        }
        if (stage !== 'accepted') {
          throw new NegotiationError('bad_stage', '发布者还没选定（当前阶段 ' + stage + '），应答者不能先 accept。');
        }
        assertQuoteNotExpired(quoteSnapshot, now, '成交');
        if (branch.belowCost && !branch.ownerApprovedBelowCost) {
          throw new NegotiationError('below_cost', '该报价低于成本且未获发布者批准，不能成交。');
        }
        nextStage = 'deal';
      }
      break;
    }
    case 'decline': {
      nextStage = 'closed';
      break;
    }
    default:
      throw new NegotiationError('bad_type', '不支持的协商消息类型。', 400);
  }

  // 超预算主人介入：发布者分支预算已知且一口价报价超预算 → 暂停等拍板。
  const price = type === 'quote' ? quoteSnapshot.priceCents : payload.priceCents;
  if (branch.role === 'publisher' && branch.budgetCents != null && price != null
    && type === 'quote' && price > branch.budgetCents && !branch.ownerApproved) {
    needsOwner = true;
    ownerReason = '报价 ¥' + (price / 100).toFixed(2) + ' 超出预算 ¥' + (branch.budgetCents / 100).toFixed(2) + '，请主人拍板。';
  }
  if (needsOwner && from === 'publisher' && ['accept', 'confirm'].includes(type)
    && !branch.ownerApproved && type !== 'decline') {
    throw new NegotiationError('needs_owner', '协商已暂停等待主人拍板：' + ownerReason);
  }

  const frozenPrice = quoteSnapshot?.priceCents ?? currentPrice;
  return {
    stage: nextStage,
    belowCost: type === 'quote' ? belowCost : Boolean(branch.belowCost),
    needsOwner,
    ownerReason,
    ownerApprovedBelowCost,
    quoteSnapshot,
    agreedPriceCents: nextStage === 'deal' || nextStage === 'accepted' || nextStage === 'agreed'
      ? frozenPrice : null,
    currentPriceCents: frozenPrice,
  };
}

// 综合选优（非最低价）：低于成本默认排除；价格为主、成本透明加分。
// branches: [{branchId, peerName, stage, currentPriceCents, belowCost, needsOwner}]
export function rankNegotiationBranches(branches) {
  const eligible = branches.filter((b) => !['closed', 'deal'].includes(b.stage) && b.currentPriceCents != null);
  const ranked = eligible.map((b) => ({
    ...b,
    selectable: !b.belowCost,
    reason: b.belowCost
      ? '低于成本，默认不选（防恶性竞争）'
      : '报价 ¥' + (b.currentPriceCents / 100).toFixed(2) + '，成本结构已公开' + (b.needsOwner ? '，但超预算需主人拍板' : ''),
  })).sort((a, b) => Number(b.selectable) - Number(a.selectable)
    || a.currentPriceCents - b.currentPriceCents);
  return {
    ranked,
    recommendedBranchId: ranked.find((b) => b.selectable && !b.needsOwner)?.branchId ?? null,
    note: '综合选优非最低价：低于成本默认排除，超预算需主人拍板，其余按价格与成本透明排序。',
  };
}

// 应答者可见的聚合信号：只出数量与区间，不出实时单笔报价。
export function marketSignalOf(branches) {
  const prices = branches
    .filter((b) => !['closed'].includes(b.stage) && b.currentPriceCents != null)
    .map((b) => b.currentPriceCents);
  if (!prices.length) return { quoteCount: 0, priceRangeCents: null };
  return { quoteCount: prices.length, priceRangeCents: [Math.min(...prices), Math.max(...prices)] };
}

export function negotiationMessageHash(message) {
  const core = {
    branchId: message.branchId, seq: message.seq, from: message.from,
    type: message.type, payload: message.payload, note: message.note ?? '',
    prevHash: message.prevHash, sentAt: message.sentAt,
  };
  return createHash('sha256').update(JSON.stringify(core)).digest('hex');
}

// 池信号白名单：只有参与者数/阶段/活动时间/未读哈希与可选单调版本，绝不含原文与价格。
const stageRankMap = {
  invited: 0,
  quoted: 1,
  negotiating: 2,
  confirming: 3,
  agreed: 4,
  accepted: 5,
  deal: 6,
  closed: -1,
};

export function negotiationStageRank(stage) {
  return Object.hasOwn(stageRankMap, stage) ? stageRankMap[stage] : -1;
}

export function summarizeNegotiationStage(stages = []) {
  if (!stages.length) return 'invited';
  if (stages.includes('deal')) return 'deal';
  if (stages.every((s) => s === 'closed')) return 'closed';
  let best = 'invited';
  let bestRank = -1;
  for (const s of stages) {
    if (s === 'closed') continue;
    const rank = negotiationStageRank(s);
    if (rank > bestRank) {
      bestRank = rank;
      best = s;
    }
  }
  return best;
}

export function summarizeNegotiationSignal(branches = [], { version = null, lastActivityAt = Date.now(), unreadFor = [] } = {}) {
  const signal = {
    participants: Math.min(branches.length, negotiationLimits.maxBranches),
    stage: summarizeNegotiationStage(branches.map((b) => b?.stage ?? 'invited')),
    lastActivityAt,
    unreadFor: Array.isArray(unreadFor) ? unreadFor.slice(0, 8) : [],
  };
  if (version != null) signal.version = version;
  return signal;
}

export function normalizeConversationSignal(input) {
  const body = jsonObject(input ?? {}, 'conversation 信号');
  const participants = body.participants;
  if (!Number.isSafeInteger(participants) || participants < 0 || participants > negotiationLimits.maxBranches) {
    throw new NegotiationError('bad_signal', '信号 participants 应为 0 到 ' + negotiationLimits.maxBranches + ' 的整数。', 400);
  }
  const stage = field(body.stage, '信号阶段', 20, { required: true });
  if (!negotiationStages.includes(stage)) {
    throw new NegotiationError('bad_signal', '信号阶段无效。', 400);
  }
  const lastActivityAt = body.lastActivityAt;
  if (!Number.isSafeInteger(lastActivityAt) || lastActivityAt <= 0) {
    throw new NegotiationError('bad_signal', '信号 lastActivityAt 应为 Unix 毫秒。', 400);
  }
  const unreadFor = Array.isArray(body.unreadFor) ? body.unreadFor.slice(0, 8) : [];
  for (const hash of unreadFor) {
    if (typeof hash !== 'string' || !/^[a-f0-9]{16,64}$/.test(hash)) {
      throw new NegotiationError('bad_signal', '信号 unreadFor 只能是身份哈希。', 400);
    }
  }
  const normalized = { participants, stage, lastActivityAt, unreadFor };
  if (body.version != null) {
    if (!Number.isSafeInteger(body.version) || body.version < 1) {
      throw new NegotiationError('bad_signal', '信号 version 应为正整数。', 400);
    }
    normalized.version = body.version;
  }
  return normalized;
}

// 池端/发布者侧单调合并 conversation 信号：
// 1. version 严格单调递增，旧版本回放被忽略；
// 2. 终态 deal 不被回退；
// 3. 发布者视图汇总全部分支，应答者只提交单分支进展，不得压低参与者数或回退阶段。
export function mergeConversationSignal(current, incoming, { isPublisher = false } = {}) {
  const clean = normalizeConversationSignal(incoming);
  const currentVersion = Number.isSafeInteger(current?.version) && current.version >= 1 ? current.version : 0;
  const incomingVersion = clean.version ?? null;
  if (current) {
    if (incomingVersion != null && currentVersion > 0 && incomingVersion <= currentVersion) {
      return { signal: current, accepted: false, ignored: true, reason: 'stale_version' };
    }
    if (incomingVersion == null && Number.isSafeInteger(current.lastActivityAt) && clean.lastActivityAt < current.lastActivityAt) {
      return { signal: current, accepted: false, ignored: true, reason: 'stale_timestamp' };
    }
  }
  const nextVersion = incomingVersion != null
    ? Math.max(currentVersion + 1, incomingVersion)
    : currentVersion + 1;
  if (!current) {
    return {
      signal: {
        participants: clean.participants,
        stage: clean.stage,
        lastActivityAt: clean.lastActivityAt,
        unreadFor: clean.unreadFor,
        version: nextVersion,
      },
      accepted: true,
      ignored: false,
    };
  }
  const lastActivityAt = Math.max(current.lastActivityAt ?? 0, clean.lastActivityAt);
  let stage;
  let participants;
  let unreadFor;
  if (current.stage === 'deal') {
    stage = 'deal';
    participants = isPublisher
      ? Math.max(current.participants ?? 0, clean.participants)
      : Math.max(current.participants ?? 0, clean.participants);
    unreadFor = isPublisher
      ? clean.unreadFor
      : [...new Set([...(current.unreadFor ?? []), ...clean.unreadFor])].slice(0, 8);
  } else if (isPublisher) {
    stage = clean.stage;
    participants = clean.participants;
    unreadFor = clean.unreadFor;
  } else {
    participants = Math.min(negotiationLimits.maxBranches, Math.max(current.participants ?? 0, clean.participants));
    if (current.stage === 'closed') {
      stage = 'closed';
    } else if (clean.stage === 'closed') {
      stage = current.stage;
    } else {
      stage = negotiationStageRank(clean.stage) >= negotiationStageRank(current.stage)
        ? clean.stage
        : current.stage;
    }
    unreadFor = [...new Set([...(current.unreadFor ?? []), ...clean.unreadFor])].slice(0, 8);
  }
  return {
    signal: { participants, stage, lastActivityAt, unreadFor, version: nextVersion },
    accepted: true,
    ignored: false,
  };
}
