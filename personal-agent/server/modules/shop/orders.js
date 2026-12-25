// 店铺在线下单：顾客在店铺页选商品、填收货信息提交订单，店家在店铺管理确认。
// 订单存个人端 app_settings 键 'shopOrders'（JSON 数组，终态历史最多保留 500 单，
// 未完成订单永不淘汰），不新增表、不进池子。收款走店家自己的收款码（免费、直达店家、
// 平台不抽成），人工确认：
// paymentStatus 与订单 status 分开流转 unpaid（待付款）→ claimed_paid（顾客称已付）
// → paid（店家确认已收款）。金额未确认（面议/配送费待确认）时不能称已付。
// 顾客精确地址/坐标只存个人端本地，永不进池子摘要。
// 鉴权形态：下单接口本身不要求顾客账号（顾客无登录下单）；当前预览环境由预览口令
// 在 HTTP 层整体保护，真实对外时店铺页公开与否是发布决策，不在本模块内写死。
import { randomUUID } from 'node:crypto';
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';
import { evaluateDelivery, normalizePoint } from '../delivery/index.js';

export const shopOrderStatuses = ['pending', 'confirmed', 'completed', 'cancelled'];
export const shopPaymentStatuses = ['unpaid', 'claimed_paid', 'paid'];
export const shopPaymentStatusLabels = {
  unpaid: '待付款', claimed_paid: '顾客称已付', paid: '已收款',
};
export const shopOrderStatusLabels = {
  pending: '待确认', confirmed: '已确认', completed: '已完成', cancelled: '已取消',
};
const orderableKinds = ['products'];
const maxOrders = 500;
const maxLines = 20;
const maxQuantity = 99;
const terminalStatuses = new Set(['completed', 'cancelled']);

// 合法状态流转：待确认→已确认/已取消；已确认→已完成/已取消；终态不可再变。
const transitions = {
  pending: ['confirmed', 'cancelled'],
  confirmed: ['completed', 'cancelled'],
  completed: [],
  cancelled: [],
};

export function normalizeIdempotencyKey(value) {
  if (value == null) return null;
  const key = field(value, '幂等键', 128);
  return key || null;
}

export function findShopOrderByIdempotencyKey(orders, idempotencyKey) {
  if (!idempotencyKey) return null;
  return orders.find((order) => order.idempotencyKey === idempotencyKey) ?? null;
}

export function parseShopOrders(raw) {
  if (!raw) return [];
  try {
    const list = JSON.parse(raw);
    return Array.isArray(list) ? list.filter((order) => order && typeof order.id === 'string') : [];
  } catch { return []; }
}

function normalizeLines(input) {
  if (!Array.isArray(input) || input.length === 0) throw new InputError('请至少选择一件商品。');
  if (input.length > maxLines) throw new InputError('一单最多 ' + maxLines + ' 种商品。');
  const merged = new Map();
  for (const raw of input) {
    const line = jsonObject(raw, '订单商品');
    const kind = line.kind;
    if (!orderableKinds.includes(kind)) {
      throw new InputError('店铺订单只支持商品（products），不支持服务或特长。', 400);
    }
    const itemId = field(line.itemId ?? line.id, '商品编号', 100, { required: true });
    const quantity = line.quantity;
    if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > maxQuantity) {
      throw new InputError('商品数量应为 1 到 ' + maxQuantity + ' 之间的整数。');
    }
    const key = kind + '/' + itemId;
    const previous = merged.get(key);
    const total = (previous?.quantity ?? 0) + quantity;
    if (total > maxQuantity) throw new InputError('单件商品数量不能超过 ' + maxQuantity + '。');
    merged.set(key, { kind, itemId, quantity: total });
  }
  return [...merged.values()];
}

function normalizeCustomer(input) {
  const customer = jsonObject(input, '顾客信息');
  return {
    name: field(customer.name, '姓名', 40, { required: true }),
    contact: field(customer.contact, '联系方式', 100, { required: true }),
  };
}

// 收货点：坐标可选（填了就自动算配送费）；只填地址文本则配送费待店家确认。
// 现实方案：顾客可从国内地图选点后填经纬度（GCJ-02），或手机定位坐标（WGS84）；
// 本轮不接地图 SDK，不编造自动定位/地址解析能力。
function normalizeBuyerPoint(input) {
  if (input == null) return null;
  const point = jsonObject(input, '收货坐标');
  if (point.lat == null && point.lng == null) return null;
  return normalizePoint(point, '收货坐标');
}

function judgeOrderDelivery(shop, fulfillment, point) {
  if (fulfillment === 'pickup') {
    return { status: 'pickup', feeCents: 0, distanceKm: null, tierMaxKm: null };
  }
  const center = shop.delivery?.center;
  const tiers = shop.delivery?.tiers ?? [];
  if (!center || center.lat == null || !tiers.length) {
    return { status: 'not_configured', feeCents: null, distanceKm: null, tierMaxKm: null };
  }
  if (!point) {
    return { status: 'pending_manual', feeCents: null, distanceKm: null, tierMaxKm: null };
  }
  const evaluation = evaluateDelivery({ center, tiers, point });
  if (!evaluation.inRange) {
    const maxKm = Math.max(...tiers.map((tier) => tier.maxKm));
    throw new InputError(
      '收货地址距本店约 ' + evaluation.distanceKm + ' 公里，超出配送范围（最远 ' + maxKm + ' 公里），无法下单；可改自取或联系店家。',
      400,
    );
  }
  return {
    status: 'calculated',
    feeCents: evaluation.feeCents,
    distanceKm: evaluation.distanceKm,
    tierMaxKm: evaluation.tier.maxKm,
  };
}

// 组装订单（纯函数）：校验店铺营业、商品可售与库存，计算金额与配送费。
// items 为个人端全部条目；返回 { order, stockChanges }，库存扣减由调用方落库。
export function buildShopOrder({ shop, items, input, now = Date.now(), id = randomUUID() }) {
  if (!shop?.enabled) throw new InputError('店铺已打烊，暂时不接单。', 409);
  const body = jsonObject(input ?? {}, '订单');
  const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey);
  const lines = normalizeLines(body.items);
  const customer = normalizeCustomer(body.customer);
  const fulfillment = body.fulfillment ?? 'delivery';
  if (!['delivery', 'pickup'].includes(fulfillment)) throw new InputError('请选择配送或自取。');
  const addressText = field(body.addressText, '收货地址', 300, { required: fulfillment === 'delivery' });
  const point = normalizeBuyerPoint(body.point);
  const note = field(body.note, '备注', 300);

  const byKey = new Map(items.map((item) => [item.kind + '/' + item.id, item]));
  const orderLines = [];
  const stockChanges = [];
  let knownGoodsCents = 0;
  let hasUnpriced = false;
  for (const line of lines) {
    const item = byKey.get(line.kind + '/' + line.itemId);
    if (!item) throw new InputError('所选商品已下架，请刷新店铺页后重试。', 404);
    if (item.status !== 'available') {
      throw new InputError('「' + item.title + '」当前不可售。', 409);
    }
    const stock = item.details?.stock ?? null;
    if (stock != null && line.quantity > stock) {
      throw new InputError(
        stock === 0 ? '「' + item.title + '」已售罄。' : '「' + item.title + '」库存不足，仅剩 ' + stock + '。',
        409,
      );
    }
    const unitPriceCents = item.details?.priceCents ?? null;
    if (unitPriceCents == null) hasUnpriced = true;
    else knownGoodsCents += unitPriceCents * line.quantity;
    orderLines.push({
      kind: line.kind,
      itemId: line.itemId,
      title: item.title,
      unit: item.details?.unit ?? '',
      unitPriceCents,
      quantity: line.quantity,
      subtotalCents: unitPriceCents == null ? null : unitPriceCents * line.quantity,
    });
    if (stock != null) stockChanges.push({ item, stock: stock - line.quantity });
  }

  const delivery = judgeOrderDelivery(shop, fulfillment, point);
  const totalCents = hasUnpriced || delivery.feeCents == null
    ? null
    : knownGoodsCents + delivery.feeCents;
  const order = {
    id,
    code: id.replace(/-/g, '').slice(0, 8).toUpperCase(),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    status: 'pending',
    items: orderLines,
    customer,
    fulfillment,
    addressText,
    point,
    note,
    knownGoodsCents,
    hasUnpriced,
    delivery,
    totalCents,
    paymentStatus: 'unpaid',
    claimedPaidAt: null,
    paidAt: null,
    paymentNote: shop.paymentNote ?? '',
    createdAt: now,
    updatedAt: now,
  };
  return { order, stockChanges };
}

// 500 仅作终态（completed/cancelled）历史保留上限：超出时只淘汰最老的终态订单，
// 未完成订单（pending/confirmed）全部保留，哪怕总数超过 500。
export function appendShopOrder(orders, order) {
  const retained = [];
  let terminalCount = 0;
  for (const item of [order, ...orders]) {
    if (terminalStatuses.has(item?.status)) {
      if (terminalCount >= maxOrders) continue;
      terminalCount += 1;
    }
    retained.push(item);
  }
  return retained;
}

// 需求协商成交生成的订单草稿（纯函数）：进既有订单流，金额/数量/单位/条件完全引用冻结的报价快照，
// 备注标明协商来源；付款仍走收款码直达，协商层不碰资金。
export function buildNegotiationOrderDraft({ branch, agreedPriceCents, paymentNote = '', now = Date.now(), id = randomUUID() }) {
  const snapshot = branch.quoteSnapshot ?? null;
  const dealPriceCents = snapshot?.priceCents ?? agreedPriceCents ?? null;
  const quantity = snapshot?.quantity != null && snapshot.quantity > 0 ? snapshot.quantity : 1;
  const unit = snapshot?.unit ?? '';
  const unitPriceCents = dealPriceCents == null
    ? null
    : (quantity === 1 ? dealPriceCents : Math.round(dealPriceCents / quantity));
  return {
    id,
    code: id.replace(/-/g, '').slice(0, 8).toUpperCase(),
    status: 'pending',
    source: 'negotiation',
    negotiation: {
      threadId: branch.threadId,
      branchId: branch.branchId,
      ...(snapshot ? { quoteSnapshot: snapshot } : {}),
    },
    items: [{
      kind: 'products', itemId: branch.threadId, title: branch.title || '协商成交',
      unit, unitPriceCents, quantity,
      subtotalCents: dealPriceCents,
    }],
    customer: { name: branch.peerName || '协商对方', contact: '' },
    fulfillment: 'delivery',
    addressText: '',
    point: null,
    note: '需求协商成交自动生成订单草稿（' + branch.title + '）'
      + (snapshot?.conditions ? '，条件：' + snapshot.conditions : '')
      + '，请核对配送与付款。',
    knownGoodsCents: dealPriceCents ?? 0,
    hasUnpriced: dealPriceCents == null,
    delivery: { status: 'pending_manual', feeCents: null, distanceKm: null, tierMaxKm: null },
    totalCents: null,
    paymentStatus: 'unpaid',
    claimedPaidAt: null,
    paidAt: null,
    paymentNote: paymentNote ?? '',
    createdAt: now,
    updatedAt: now,
  };
}

// 状态流转（纯函数）：返回 { order, restoreLines }；取消时 restoreLines 为需回补库存的行。
export function transitionShopOrder(order, nextStatus, now = Date.now()) {
  if (!shopOrderStatuses.includes(nextStatus)) throw new InputError('订单状态无效。');
  if (nextStatus === 'cancelled' && order.paymentStatus === 'paid') {
    throw new InputError('订单已收款，不能直接取消；请先与顾客协商退款。', 409);
  }
  if (!transitions[order.status]?.includes(nextStatus)) {
    throw new InputError(
      '订单当前为「' + (shopOrderStatusLabels[order.status] ?? order.status) + '」，不能改为「'
      + shopOrderStatusLabels[nextStatus] + '」。',
      409,
    );
  }
  return {
    order: { ...order, status: nextStatus, updatedAt: now },
    restoreLines: nextStatus === 'cancelled'
      ? order.items.filter((line) => line.kind === 'products')
      : [],
  };
}

// 支付状态流转（纯函数，与订单状态分开）：
// 顾客点「我已付款」unpaid→claimed_paid（金额未确认时拒绝，先等店家确认金额）；
// 店家核对到账后点「确认已收款」claimed_paid/unpaid→paid（顾客没点已付也可直接确认）。
export function transitionShopPayment(order, nextStatus, now = Date.now()) {
  if (!shopPaymentStatuses.includes(nextStatus) || nextStatus === 'unpaid') {
    throw new InputError('支付状态无效。');
  }
  if (order.status === 'cancelled') throw new InputError('订单已取消，不能再付款。', 409);
  const current = order.paymentStatus ?? 'unpaid';
  if (current === 'paid') throw new InputError('订单已确认收款，不能重复操作。', 409);
  if (nextStatus === 'claimed_paid') {
    if (current !== 'unpaid') throw new InputError('已提交付款确认，等店家核对到账即可。', 409);
    if (order.totalCents == null) {
      throw new InputError('金额待店家确认（面议或配送费未定），请等店家确认合计后再付款。', 409);
    }
    return { ...order, paymentStatus: 'claimed_paid', claimedPaidAt: now, updatedAt: now };
  }
  return { ...order, paymentStatus: 'paid', paidAt: now, updatedAt: now };
}
