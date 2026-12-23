// 同一条需求上的多 AI 协商引擎（docs/need-conversation.md 最小版）。
// 纯函数校验：目的必填（type 即目的）、阶段单调、让步真让步、
// 信息增量、硬帽兜底。消息本体只存双方个人端，池子只挂信号。
import { createHash } from 'node:crypto';
import { field, InputError, jsonObject } from './validation.js';

export const negotiationTypes = ['quote', 'counter', 'question', 'answer', 'confirm', 'accept', 'decline'];
export const negotiationStages = ['invited', 'quoted', 'negotiating', 'confirming', 'agreed', 'accepted', 'deal', 'closed'];
export const negotiationLimits = { maxBranches: 8, maxMessagesPerBranch: 20, maxUnansweredQuestions: 3, noteMax: 200 };
export const declineReasons = ['price', 'time', 'distance', 'taken', 'no_stock', 'other'];
export const counterReasons = ['over_budget', 'time_mismatch', 'quantity_change', 'other'];

export class NegotiationError extends InputError {
  constructor(code, message, status = 409) {
    super('[' + code + '] ' + message, status);
    this.code = code;
  }
}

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
        validUntil: body.validUntil == null ? null : cents(body.validUntil, '报价有效期'),
        conditions: field(body.conditions, '条件', 200),
      };
    }
    case 'counter':
      return {
        priceCents: cents(body.priceCents, '还价', { required: true }),
        reason: counterReasons.includes(body.reason) ? body.reason : 'other',
        costBreakdown: normalizeCostBreakdown(body.costBreakdown),
        conditions: field(body.conditions, '条件', 200),
      };
    case 'question':
      return { field: field(body.field, '问题字段', 60, { required: true }) };
    case 'answer':
      return {
        field: field(body.field, '回答字段', 60, { required: true }),
        value: field(body.value, '回答内容', 300, { required: true }),
      };
    case 'confirm':
      return { priceCents: cents(body.priceCents, '确认价格', { required: true }) };
    case 'accept':
      return { priceCents: cents(body.priceCents, '成交价格') };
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
  const peerPrice = latestPrice(messages, from === 'publisher' ? 'responder' : 'publisher');
  const latestAnyPrice = latestPrice(messages, 'responder') ?? latestPrice(messages, 'publisher');
  const lastOffer = [...messages].reverse().find((m) => ['quote', 'counter'].includes(m.type));
  const currentPrice = lastOffer?.payload.priceCents ?? null;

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

  switch (type) {
    case 'quote': {
      if (from !== 'responder') throw new NegotiationError('bad_role', '只有应答者能报价，发布者还价请用 counter。');
      if (!['invited', 'quoted'].includes(stage)) {
        throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能重新报价，改价请用 counter 让步。');
      }
      if (payload.validUntil != null && payload.validUntil <= now) {
        throw new NegotiationError('quote_expired', '报价已过期（validUntil 已过去），请重新报价。');
      }
      if (ownPrice != null && payload.priceCents === ownPrice) {
        throw new NegotiationError('no_increment', '重复报价：与上一轮报价相同，没有新信息，已拦截。');
      }
      belowCost = payload.costBreakdown.totalCents > payload.priceCents;
      nextStage = 'quoted';
      break;
    }
    case 'counter': {
      if (!['quoted', 'negotiating', 'confirming'].includes(stage)) {
        throw new NegotiationError('bad_stage', '还没有报价可还（当前阶段 ' + stage + '），先等对方报价。');
      }
      if (peerPrice == null) throw new NegotiationError('bad_stage', '对方还没有出价，不能还价。');
      if (ownPrice != null) {
        // 让步真让步：新价必须比本方上一轮更接近对方价，步长有下限；
        // 直接接受对方价（相等）视为达成一致，允许。
        const gapBefore = Math.abs(ownPrice - peerPrice);
        const gapAfter = Math.abs(payload.priceCents - peerPrice);
        const movedToward = gapAfter < gapBefore
          && Math.sign(payload.priceCents - ownPrice) === Math.sign(peerPrice - ownPrice);
        if (!movedToward) {
          throw new NegotiationError('no_concession', '还价必须真让步：新价格要比上一轮更接近对方报价，不让步的还价已拦截。');
        }
        const step = Math.abs(payload.priceCents - ownPrice);
        const minStep = Math.min(gapBefore, Math.max(100, Math.ceil(gapBefore * 0.05)));
        if (payload.priceCents !== peerPrice && step < minStep) {
          throw new NegotiationError('step_too_small', '让步步长太小（至少 ' + minStep + ' 分或直接接受对方价），小步拉扯已拦截。');
        }
      } else if (payload.priceCents === peerPrice) {
        throw new NegotiationError('no_increment', '还价与对方报价相同即已达成一致，请直接 confirm/accept，不要用 counter 重复。');
      }
      belowCost = Boolean(payload.costBreakdown && payload.costBreakdown.totalCents > payload.priceCents);
      nextStage = 'negotiating';
      break;
    }
    case 'question': {
      if (!['invited', 'quoted', 'negotiating'].includes(stage)) {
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
      if (!['quoted', 'negotiating', 'confirming'].includes(stage)) {
        throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能确认条件。');
      }
      if (open.length) {
        throw new NegotiationError('open_questions', '还有 ' + open.length + ' 个未答问题，悬空问题阻塞确认。');
      }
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
        if (!['quoted', 'negotiating', 'confirming', 'agreed'].includes(stage)) {
          throw new NegotiationError('bad_stage', '当前阶段（' + stage + '）不能选定成交。');
        }
        if (branch.belowCost && !branch.ownerApprovedBelowCost) {
          throw new NegotiationError('below_cost', '该报价低于成本，默认不选；主人明确同意后带 force 才能选定。');
        }
        nextStage = 'accepted';
      } else {
        if (stage !== 'accepted') {
          throw new NegotiationError('bad_stage', '发布者还没选定（当前阶段 ' + stage + '），应答者不能先 accept。');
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

  // 超预算主人介入：发布者分支预算已知且报价/还价超预算 → 暂停等拍板。
  const price = payload.priceCents;
  if (branch.role === 'publisher' && branch.budgetCents != null && price != null
    && ['quote', 'counter'].includes(type) && price > branch.budgetCents && !branch.ownerApproved) {
    needsOwner = true;
    ownerReason = '报价 ¥' + (price / 100).toFixed(2) + ' 超出预算 ¥' + (branch.budgetCents / 100).toFixed(2) + '，请主人拍板。';
  }
  if (needsOwner && from === 'publisher' && ['counter', 'accept', 'confirm'].includes(type)
    && !branch.ownerApproved && type !== 'decline') {
    throw new NegotiationError('needs_owner', '协商已暂停等待主人拍板：' + ownerReason);
  }

  return {
    stage: nextStage,
    belowCost: type === 'quote' || type === 'counter' ? belowCost : Boolean(branch.belowCost),
    needsOwner,
    ownerReason,
    agreedPriceCents: nextStage === 'deal' || nextStage === 'accepted' || nextStage === 'agreed'
      ? (payload.priceCents ?? currentPrice) : null,
    currentPriceCents: type === 'quote' || type === 'counter' ? price : currentPrice,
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

// 池信号白名单：只有参与者数/阶段/活动时间/未读哈希，绝不含原文与价格。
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
  return { participants, stage, lastActivityAt, unreadFor };
}
