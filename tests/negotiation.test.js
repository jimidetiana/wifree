import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { publishPersonal } from '../personal-agent/server/modules/publications/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { signAgentMessage } from '@wifree/shared/agent-message.js';
import {
  mergeConversationSignal, normalizeConversationSignal, normalizeNegotiationPayload,
  rankNegotiationBranches, summarizeNegotiationStage, validateNegotiationMessage,
} from '@wifree/shared/negotiation.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const token = () => randomBytes(32).toString('hex');
const quotePayload = (priceCents, costCents = 600) => normalizeNegotiationPayload('quote', {
  priceCents, costBreakdown: [{ label: '进货', amountCents: costCents }],
});

test('engine: one-price quotes, no counter, no requote', () => {
  const branch = { stage: 'invited', role: 'publisher', budgetCents: 3000 };
  const q = { from: 'responder', type: 'quote', payload: quotePayload(2000) };
  const r1 = validateNegotiationMessage({ branch, messages: [], ...q });
  assert.equal(r1.stage, 'quoted');
  // 一口价：重复/改价重报都被拒（no_requote / no_increment）
  assert.throws(
    () => validateNegotiationMessage({ branch: { ...branch, stage: 'quoted' }, messages: [q], ...q }),
    /no_increment|no_requote/,
  );
  assert.throws(() => validateNegotiationMessage({
    branch: { ...branch, stage: 'quoted' }, messages: [q], from: 'responder', type: 'quote',
    payload: quotePayload(1800),
  }), /no_requote/);
  // 不还价：counter 类型直接拒（normalize 与 validate 双拦）
  assert.throws(() => normalizeNegotiationPayload('counter', { priceCents: 1500 }), /no_counter/);
  assert.throws(() => validateNegotiationMessage({
    branch: { ...branch, stage: 'quoted' }, messages: [q], from: 'publisher', type: 'counter',
    payload: { priceCents: 1500 },
  }), /no_counter/);
  // 发布者不能报价（只比价/接受/拒绝）
  assert.throws(() => validateNegotiationMessage({
    branch, messages: [], from: 'publisher', type: 'quote', payload: quotePayload(1500),
  }), /bad_role/);
  assert.throws(() => normalizeNegotiationPayload('chat', {}), /bad_type/);
  // 报价不带成本构成拒收
  assert.throws(() => normalizeNegotiationPayload('quote', { priceCents: 100 }), /costBreakdown/);
});

test('engine: below-cost flagged and not selected, over-budget needs owner', () => {
  const branch = { stage: 'invited', role: 'publisher', budgetCents: 1000 };
  const cheap = { from: 'responder', type: 'quote', payload: quotePayload(500, 800) };
  const r = validateNegotiationMessage({ branch, messages: [], ...cheap });
  assert.equal(r.belowCost, true);
  const ranked = rankNegotiationBranches([
    { branchId: 'a', peerName: '低价店', stage: 'quoted', currentPriceCents: 500, belowCost: true },
    { branchId: 'b', peerName: '正常店', stage: 'quoted', currentPriceCents: 900, belowCost: false },
  ]);
  assert.equal(ranked.recommendedBranchId, 'b');
  assert.equal(ranked.ranked[0].branchId, 'b');
  // 超预算报价 → needsOwner，发布者 accept 被拦
  const pricey = { from: 'responder', type: 'quote', payload: quotePayload(2000) };
  const r2 = validateNegotiationMessage({ branch, messages: [], ...pricey });
  assert.equal(r2.needsOwner, true);
  assert.throws(() => validateNegotiationMessage({
    branch: { ...branch, stage: 'quoted', needsOwner: true, ownerReason: r2.ownerReason },
    messages: [pricey], from: 'publisher', type: 'accept',
    payload: normalizeNegotiationPayload('accept', {}),
  }), /needs_owner/);
  // 信号白名单：原文/价格字段进不去
  const signal = normalizeConversationSignal({
    participants: 2, stage: 'quoted', lastActivityAt: Date.now(), unreadFor: ['a'.repeat(32)],
    note: '秘密原文', priceCents: 999,
  });
  assert.deepEqual(Object.keys(signal).sort(), ['lastActivityAt', 'participants', 'stage', 'unreadFor']);
});

function memoryTasks() {
  const items = new Map();
  return new Tasks({
    async ping() {},
    async update(operation, id, [body, , duration]) {
      const saved = items.get(id);
      if (saved) return { code: 'exists', value: JSON.stringify(saved), now: Date.now() };
      const task = { ...JSON.parse(body), createdAt: Date.now(), expiresAt: Date.now() + Number(duration) };
      items.set(id, task);
      return { code: 'created', value: JSON.stringify(task), now: Date.now() };
    },
    async find(id) { return { task: items.get(id), now: Date.now() }; },
    async list() { return { tasks: [...items.values()], now: Date.now() }; },
  });
}

// 池 + 两个个人端，请求按主机名路由（pool/buyer/seller 各自的服务）。
function setup(t, { clock, intercept } = {}) {
  const key = token();
  const poolStore = createExchangeStore(':memory:');
  const backend = jsonRequest(createExchangeServer(poolStore, memoryTasks(), key));
  const servers = new Map([['pool.test', backend]]);
  const request = (target, options) => {
    const url = new URL(target);
    const handler = servers.get(url.host);
    assert.ok(handler, 'unexpected host ' + url.host);
    const deliver = () => handler('http://' + url.host + url.pathname + url.search, options);
    return intercept ? intercept({ url, options, deliver }) : deliver();
  };
  const desks = [];
  function makeDesk(name, host) {
    const store = createStore(':memory:', randomBytes(32));
    const desk = new Desk(store, {
      request, clientName: name,
      ...(clock ? { clock } : {}),
      desiredStatePath: tempDesiredStatePath(t),
      env: { AGENT_DESK_PUBLIC_URL: 'http://' + host, AGENT_DESK_AGENT_ENDPOINT: '1' },
    });
    const send = jsonRequest(createHttpServer(desk, {
      agentEndpoint: { enabled: () => desk.agentEndpointEnabled() },
    }));
    servers.set(host, send);
    desks.push({ desk, store });
    const call = async (path, { method = 'GET', body, status = 200 } = {}) => {
      const response = await send('http://127.0.0.1:4173/api/' + path, {
        method,
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, method + ' ' + path + ' ' + (data.error ?? ''));
      return data;
    };
    return { desk, store, call };
  }
  t.after(async () => {
    for (const { desk, store } of desks) { await desk.stop(); store.close(); }
    poolStore.close();
  });
  return { key, makeDesk, poolStore };
}

test('two personal ends: one-price quotes, compare, deal, order draft, pool signal only', async (t) => {
  const { key, makeDesk, poolStore } = setup(t);
  const buyer = makeDesk('买家小王', 'buyer.test');
  const seller = makeDesk('楼下便利店', 'seller.test');
  const seller2 = makeDesk('小区超市', 'seller2.test');
  buyer.desk.saveProfile({ displayName: '买家小王', email: 'buyer@example.com', region: '文三路一带' });
  seller.desk.saveProfile({ displayName: '楼下便利店', email: 'shop@example.com', region: '幸福小区一带' });
  seller2.desk.saveProfile({ displayName: '小区超市', email: 'shop2@example.com', region: '幸福小区一带' });
  for (const side of [buyer, seller, seller2]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const now = Date.now();
  const need = buyer.desk.savePersonal('needs', {
    title: '买纸巾（协商测试）', description: '抽纸2提，今天内配送到文三路一带。', category: '日用品',
    details: {
      budgetCents: 3000,
      spacetime: {
        startsAt: now - 3600_000, endsAt: now + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
        location: { mode: 'delivery', latitude: 30.274741, longitude: 120.147823, label: '文三路一带', radiusKm: 5 },
      },
    },
  });
  const published = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  const publicationId = published.publicationId ?? published.id;
  assert.ok(publicationId);

  // 卖家助手报价（带成本构成）→ 买家个人端收到分支
  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 2200,
    costBreakdown: [{ label: '进货', amountCents: 1400 }, { label: '配送', amountCents: 200 }],
    note: '抽纸2提含配送',
  });
  const branchId = quoted.branch.branchId;
  assert.equal(quoted.branch.stage, 'quoted');
  // 选定前：协商分支视图不得泄露对方智能体地址/公钥或邮箱原文，只给通信能力与脱敏标记
  assert.equal(quoted.branch.contactsRedacted, true);
  assert.equal(quoted.branch.hasReplyChannel, true);
  assert.equal(quoted.branch.replyChannelType, 'agent');
  assert.equal(quoted.branch.peerEndpoint, undefined);
  assert.equal(quoted.branch.peerPublicKey, undefined);
  assert.ok(!JSON.stringify(quoted.branch).includes('buyer.test/agent'));
  assert.ok(!JSON.stringify(quoted.branch).includes('buyer@example.com'));

  let buyerThread = await buyer.desk.negotiate({ action: 'status', publicationId });
  assert.equal(buyerThread.branches.length, 1);
  assert.equal(buyerThread.branches[0].contactsRedacted, true);
  assert.equal(buyerThread.branches[0].peerEndpoint, undefined);
  assert.equal(buyerThread.branches[0].peerPublicKey, undefined);
  assert.ok(!JSON.stringify(buyerThread).includes('seller.test/agent'));
  assert.ok(!JSON.stringify(buyerThread).includes('shop@example.com'));
  assert.equal(buyerThread.branches[0].currentPriceCents, 2200);
  assert.equal(buyerThread.branches[0].messages[0].payload.costBreakdown.totalCents, 1600);

  // 一口价拦截：卖家重复/改价重报被拒；买家还价被拒（no_counter）
  await assert.rejects(seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 1980,
    costBreakdown: [{ label: '进货', amountCents: 1400 }, { label: '配送', amountCents: 200 }],
  }), /no_requote/);
  await assert.rejects(buyer.desk.negotiate({ action: 'counter', branchId, priceCents: 1800 }), /不还价/);

  // 第二应答者一口价 1980，买家比价选优（不还价）选定便宜且成本透明的
  const quoted2 = await seller2.desk.negotiate({
    action: 'quote', publicationId, priceCents: 1980,
    costBreakdown: [{ label: '进货', amountCents: 1500 }, { label: '配送', amountCents: 100 }],
    note: '抽纸2提含配送',
  });
  const branch2Id = quoted2.branch.branchId;
  const compared = await buyer.desk.negotiate({ action: 'compare', publicationId });
  assert.equal(compared.recommendedBranchId, branch2Id);
  await buyer.desk.negotiate({ action: 'confirm', branchId: branch2Id, priceCents: 1980 });
  await seller2.desk.negotiate({ action: 'confirm', branchId: branch2Id, priceCents: 1980 });
  await buyer.desk.negotiate({ action: 'accept', branchId: branch2Id, priceCents: 1980 });
  const dealt = await seller2.desk.negotiate({ action: 'accept', branchId: branch2Id, priceCents: 1980 });
  assert.equal(dealt.branch.stage, 'deal');
  assert.ok(dealt.branch.orderDraftId, 'seller order draft created');

  buyerThread = await buyer.desk.negotiate({ action: 'status', publicationId });
  const dealBranch = buyerThread.branches.find((b) => b.stage === 'deal');
  assert.ok(dealBranch, 'deal branch exists');
  assert.ok(dealBranch.orderDraftId, 'buyer order draft created');
  assert.ok(buyerThread.branches.every((b) => b.messages.every((m) => m.type !== 'counter')), 'no counter messages');
  const buyerOrders = buyer.desk.shopOrders();
  assert.equal(buyerOrders[0].source, 'negotiation');
  assert.equal(buyerOrders[0].items[0].unitPriceCents, 1980);

  // 池中只有信号白名单字段，无消息原文/价格/成本
  const poolPub = poolStore.v2.get(publicationId);
  assert.ok(poolPub.conversation, 'conversation signal in pool');
  assert.deepEqual(
    Object.keys(poolPub.conversation).sort(),
    ['lastActivityAt', 'participants', 'stage', 'unreadFor', 'version'],
  );
  assert.equal(poolPub.conversation.stage, 'deal');
  assert.equal(poolPub.conversation.participants, 2);
  assert.equal(poolPub.conversation.priceCents, undefined);
  assert.equal(poolPub.conversation.agreedPriceCents, undefined);
  assert.equal(poolPub.conversation.costBreakdown, undefined);
  assert.equal(poolPub.conversation.note, undefined);
  assert.equal(poolPub.conversation.messages, undefined);
  assert.equal(poolPub.summary.extensions?.costBreakdown, undefined);
  assert.equal(poolPub.summary.extensions?.agreedPriceCents, undefined);
  assert.equal(poolPub.summary.price, null);
  assert.notEqual(poolPub.summary.summary, '抽纸2提含配送');
});

test('engine: quote snapshot freezes price and accept deviating price cannot alter deal price', () => {
  const now = Date.now();
  const qPayload = normalizeNegotiationPayload('quote', {
    priceCents: 2400, quantity: 2, unit: '提', conditions: '今日送达',
    validUntil: now + 3600_000,
    costBreakdown: [{ label: '进货', amountCents: 1500 }],
  });
  const qMsg = { from: 'responder', type: 'quote', payload: qPayload };
  const r1 = validateNegotiationMessage({
    branch: { stage: 'invited', role: 'publisher', budgetCents: 3000 },
    messages: [], ...qMsg, now,
  });
  assert.equal(r1.quoteSnapshot.priceCents, 2400);
  assert.equal(r1.quoteSnapshot.quantity, 2);
  assert.equal(r1.quoteSnapshot.unit, '提');
  assert.equal(r1.quoteSnapshot.conditions, '今日送达');

  // normalize 忽略 accept 携带金额
  const normAccept = normalizeNegotiationPayload('accept', { priceCents: 1 });
  assert.equal(normAccept.priceCents, undefined);

  // 即使直接绕过 normalize 塞入偏离金额，成交价仍锁定为报价快照 2400
  const r2 = validateNegotiationMessage({
    branch: { stage: 'quoted', role: 'publisher', quoteSnapshot: r1.quoteSnapshot },
    messages: [qMsg], from: 'publisher', type: 'accept', payload: { priceCents: 1 }, now,
  });
  assert.equal(r2.stage, 'accepted');
  assert.equal(r2.agreedPriceCents, 2400);

  const r3 = validateNegotiationMessage({
    branch: { stage: 'accepted', role: 'responder', quoteSnapshot: r1.quoteSnapshot },
    messages: [qMsg, { from: 'publisher', type: 'accept', payload: {} }],
    from: 'responder', type: 'accept', payload: { priceCents: 99999 }, now,
  });
  assert.equal(r3.stage, 'deal');
  assert.equal(r3.agreedPriceCents, 2400);
});

test('engine: validUntil accepts future ms timestamps and rejects expired quotes in confirm/accept', () => {
  const now = Date.now();
  const future = now + 60_000;
  // 未来 Unix 毫秒时间戳（远超 1 亿分上限）应通过
  const qPayload = normalizeNegotiationPayload('quote', {
    priceCents: 1200, validUntil: future,
    costBreakdown: [{ label: '材料', amountCents: 800 }],
  });
  assert.equal(qPayload.validUntil, future);

  // 非法时间戳拒绝
  for (const bad of [0, -1, 1.5, '2026-12-25', Date.UTC(2101, 0, 1)]) {
    assert.throws(() => normalizeNegotiationPayload('quote', {
      priceCents: 1200, validUntil: bad,
      costBreakdown: [{ label: '材料', amountCents: 800 }],
    }), /bad_field/);
  }
  // 过远有效期（超过 365 天）在报价校验被拒
  assert.throws(() => validateNegotiationMessage({
    branch: { stage: 'invited', role: 'responder' }, messages: [],
    from: 'responder', type: 'quote',
    payload: normalizeNegotiationPayload('quote', {
      priceCents: 1200, validUntil: now + 400 * 24 * 3600_000,
      costBreakdown: [{ label: '材料', amountCents: 800 }],
    }),
    now,
  }), /bad_field/);

  const qMsg = { from: 'responder', type: 'quote', payload: qPayload };
  const quoted = validateNegotiationMessage({
    branch: { stage: 'invited', role: 'publisher' }, messages: [], ...qMsg, now,
  });
  assert.equal(quoted.stage, 'quoted');

  // 过期后 confirm、发布者 accept、应答者 accept 全部明确拒绝
  const expiredNow = future + 1;
  assert.throws(() => validateNegotiationMessage({
    branch: { stage: 'quoted', role: 'publisher', quoteSnapshot: quoted.quoteSnapshot },
    messages: [qMsg], from: 'publisher', type: 'confirm', payload: { priceCents: 1200 }, now: expiredNow,
  }), /quote_expired/);

  assert.throws(() => validateNegotiationMessage({
    branch: { stage: 'quoted', role: 'publisher', quoteSnapshot: quoted.quoteSnapshot },
    messages: [qMsg], from: 'publisher', type: 'accept', payload: {}, now: expiredNow,
  }), /quote_expired/);

  assert.throws(() => validateNegotiationMessage({
    branch: { stage: 'accepted', role: 'responder', quoteSnapshot: quoted.quoteSnapshot },
    messages: [qMsg, { from: 'publisher', type: 'accept', payload: {} }],
    from: 'responder', type: 'accept', payload: {}, now: expiredNow,
  }), /quote_expired/);

  // 过期后仍允许 decline 关闭分支
  const declined = validateNegotiationMessage({
    branch: { stage: 'quoted', role: 'publisher', quoteSnapshot: quoted.quoteSnapshot },
    messages: [qMsg], from: 'publisher', type: 'decline', payload: { reason: 'time' }, now: expiredNow,
  });
  assert.equal(declined.stage, 'closed');
});

test('two personal ends: accept deviating price does not change deal price or order draft', async (t) => {
  const { key, makeDesk } = setup(t);
  const buyer = makeDesk('买家小李', 'buyer-snap.test');
  const seller = makeDesk('水果摊', 'seller-snap.test');
  buyer.desk.saveProfile({ displayName: '买家小李', email: 'li@example.com', region: '文三路' });
  seller.desk.saveProfile({ displayName: '水果摊', email: 'fruit@example.com', region: '文三路' });
  for (const side of [buyer, seller]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const now = Date.now();
  const need = buyer.desk.savePersonal('needs', {
    title: '买苹果', description: '红富士 2 箱', category: '水果',
    details: {
      budgetCents: 5000,
      spacetime: {
        startsAt: now - 3600_000, endsAt: now + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
        location: { mode: 'delivery', latitude: 30.27, longitude: 120.14, label: '文三路', radiusKm: 5 },
      },
    },
  });
  const pub = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  const publicationId = pub.publicationId ?? pub.id;

  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 3600, quantity: 2, unit: '箱',
    conditions: '当日冷链配送', validUntil: now + 3600_000,
    costBreakdown: [{ label: '货款', amountCents: 2600 }, { label: '配送', amountCents: 300 }],
  });
  const branchId = quoted.branch.branchId;
  assert.equal(quoted.branch.quoteSnapshot.priceCents, 3600);
  assert.equal(quoted.branch.quoteSnapshot.quantity, 2);
  assert.equal(quoted.branch.quoteSnapshot.unit, '箱');
  assert.equal(quoted.branch.quoteSnapshot.conditions, '当日冷链配送');

  // 双方 accept 都故意传偏离金额，成交价与订单草稿必须严格等于冻结报价 3600
  await buyer.desk.negotiate({ action: 'accept', branchId, priceCents: 100 });
  const dealt = await seller.desk.negotiate({ action: 'accept', branchId, priceCents: 99900 });
  assert.equal(dealt.branch.stage, 'deal');

  const buyerOrder = buyer.desk.shopOrders()[0];
  const sellerOrder = seller.desk.shopOrders()[0];
  assert.equal(buyerOrder.knownGoodsCents, 3600);
  assert.equal(buyerOrder.items[0].subtotalCents, 3600);
  assert.equal(buyerOrder.items[0].quantity, 2);
  assert.equal(buyerOrder.items[0].unit, '箱');
  assert.equal(buyerOrder.negotiation.quoteSnapshot.priceCents, 3600);
  assert.equal(sellerOrder.knownGoodsCents, 3600);
  assert.equal(sellerOrder.items[0].subtotalCents, 3600);
});

test('two personal ends: below-cost requires publisher force approval and closes cleanly on both sides', async (t) => {
  const { key, makeDesk, poolStore } = setup(t);
  const buyer = makeDesk('买家小周', 'buyer-bc.test');
  const seller = makeDesk('清仓店', 'seller-bc.test');
  buyer.desk.saveProfile({ displayName: '买家小周', email: 'zhou@example.com', region: '文三路' });
  seller.desk.saveProfile({ displayName: '清仓店', email: 'clear@example.com', region: '文三路' });
  for (const side of [buyer, seller]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const now = Date.now();
  const need = buyer.desk.savePersonal('needs', {
    title: '买矿泉水', description: '一箱矿泉水', category: '饮料',
    details: {
      budgetCents: 3000,
      spacetime: {
        startsAt: now - 3600_000, endsAt: now + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
        location: { mode: 'delivery', latitude: 30.27, longitude: 120.14, label: '文三路', radiusKm: 5 },
      },
    },
  });
  const pub = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  const publicationId = pub.publicationId ?? pub.id;

  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 500,
    costBreakdown: [{ label: '进货', amountCents: 800 }],
  });
  const branchId = quoted.branch.branchId;
  assert.equal(quoted.branch.belowCost, true);

  // 默认比价不推荐低于成本报价
  const compared = await buyer.desk.negotiate({ action: 'compare', publicationId });
  assert.equal(compared.recommendedBranchId, null);
  assert.equal(compared.ranked[0].selectable, false);

  // 未批准时发布者直接 accept 被拒
  await assert.rejects(buyer.desk.negotiate({ action: 'accept', branchId }), /below_cost/);
  // 应答者不能伪造批准或 force
  await assert.rejects(seller.desk.negotiate({ action: 'approve', branchId }), /bad_role/);
  await assert.rejects(seller.desk.negotiate({ action: 'accept', branchId, force: true }), /bad_role/);
  assert.throws(() => validateNegotiationMessage({
    branch: { stage: 'accepted', role: 'publisher', belowCost: true, ownerApprovedBelowCost: false },
    messages: [{ from: 'responder', type: 'quote', payload: quotePayload(500, 800) }],
    from: 'responder', type: 'accept', payload: { ownerApprovedBelowCost: true },
  }), /bad_role/);

  // 发布者 force 批准后，应答端校验接受并可完成成交
  const accepted = await buyer.desk.negotiate({ action: 'accept', branchId, force: true });
  assert.equal(accepted.branch.stage, 'accepted');
  const sellerStatus = await seller.desk.negotiate({ action: 'status', publicationId });
  assert.equal(sellerStatus.branches[0].stage, 'accepted');
  assert.equal(sellerStatus.branches[0].ownerApprovedBelowCost, true);

  const dealt = await seller.desk.negotiate({ action: 'accept', branchId });
  assert.equal(dealt.branch.stage, 'deal');
  assert.ok(dealt.branch.orderDraftId);
  assert.equal(buyer.desk.shopOrders()[0].knownGoodsCents, 500);
  assert.equal(seller.desk.shopOrders()[0].knownGoodsCents, 500);

  // 池信号仅保留白名单字段（不含批准/价格等原文）
  const poolPub = poolStore.v2.get(publicationId);
  assert.deepEqual(
    Object.keys(poolPub.conversation).sort(),
    ['lastActivityAt', 'participants', 'stage', 'unreadFor', 'version'],
  );
  assert.equal(poolPub.conversation.stage, 'deal');
  assert.equal(poolPub.conversation.ownerApprovedBelowCost, undefined);
  assert.equal(poolPub.conversation.agreedPriceCents, undefined);
});

test('two personal ends: validUntil expires across clock advance and blocks confirm/accept', async (t) => {
  let currentTime = Date.now();
  const { key, makeDesk } = setup(t, { clock: () => currentTime });
  const buyer = makeDesk('买家小陈', 'buyer-exp.test');
  const seller = makeDesk('面包店', 'seller-exp.test');
  buyer.desk.saveProfile({ displayName: '买家小陈', email: 'chen@example.com', region: '文三路' });
  seller.desk.saveProfile({ displayName: '面包店', email: 'bread@example.com', region: '文三路' });
  for (const side of [buyer, seller]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const need = buyer.desk.savePersonal('needs', {
    title: '买吐司', description: '全麦吐司 1 袋', category: '食品',
    details: {
      budgetCents: 2000,
      spacetime: {
        startsAt: currentTime - 3600_000, endsAt: currentTime + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
        location: { mode: 'delivery', latitude: 30.27, longitude: 120.14, label: '文三路', radiusKm: 5 },
      },
    },
  });
  const pub = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  const publicationId = pub.publicationId ?? pub.id;

  const validUntil = currentTime + 60_000;
  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 1500, validUntil,
    costBreakdown: [{ label: '烘焙', amountCents: 900 }],
  });
  const branchId = quoted.branch.branchId;
  assert.equal(quoted.branch.stage, 'quoted');

  // 时间推进超过 validUntil，确认与选定都被拒绝
  currentTime = validUntil + 1000;
  await assert.rejects(buyer.desk.negotiate({ action: 'confirm', branchId, priceCents: 1500 }), /quote_expired/);
  await assert.rejects(buyer.desk.negotiate({ action: 'accept', branchId }), /quote_expired/);
});

async function createPublishedNeed(buyer, key, title = '买纸巾（故障注入测试）', budgetCents = 3000) {
  const now = Date.now();
  const need = buyer.desk.savePersonal('needs', {
    title, description: '抽纸2提，今天内配送到文三路一带。', category: '日用品',
    details: {
      budgetCents,
      spacetime: {
        startsAt: now - 3600_000, endsAt: now + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
        location: { mode: 'delivery', latitude: 30.274741, longitude: 120.147823, label: '文三路一带', radiusKm: 5 },
      },
    },
  });
  const pub = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  return pub.publicationId ?? pub.id;
}

test('H4: message retry after lost response reuses stable messageId/seq and receiver deduplicates', async (t) => {
  let dropNextConfirmResponse = false;
  const { key, makeDesk } = setup(t, {
    intercept: async ({ url, options, deliver }) => {
      if (dropNextConfirmResponse && url.host === 'seller-retry.test' && url.pathname === '/agent') {
        const body = JSON.parse(options.body);
        if (body?.content?.negotiation?.type === 'confirm') {
          // 模拟对端已接收并落账，但响应在网络中丢失
          await deliver();
          dropNextConfirmResponse = false;
          throw new Error('simulated lost response');
        }
      }
      return deliver();
    },
  });
  const buyer = makeDesk('买家小马', 'buyer-retry.test');
  const seller = makeDesk('便利店A', 'seller-retry.test');
  buyer.desk.saveProfile({ displayName: '买家小马', email: 'ma@example.com', region: '文三路' });
  seller.desk.saveProfile({ displayName: '便利店A', email: 'shopa@example.com', region: '文三路' });
  for (const side of [buyer, seller]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const publicationId = await createPublishedNeed(buyer, key);
  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 2000,
    costBreakdown: [{ label: '进货', amountCents: 1400 }],
  });
  const branchId = quoted.branch.branchId;

  // 注入响应丢失：卖家已收到 seq=2 confirm，买家未收到响应
  dropNextConfirmResponse = true;
  await assert.rejects(
    buyer.desk.negotiate({ action: 'confirm', branchId, priceCents: 2000 }),
    /无法连接到对方智能体地址/,
  );

  // 买家本地应保留待发送记录（稳定 messageId / seq=2 / payloadDigest），未重复落账
  const pending = buyer.store.negotiationPending(branchId);
  assert.ok(pending, 'pending message persisted before send');
  assert.equal(pending.seq, 2);
  assert.equal(pending.type, 'confirm');
  assert.ok(pending.payloadDigest);
  assert.equal(buyer.store.negotiationMessages(branchId).length, 1);
  // 卖家已落账 seq=2
  const sellerMsgsBefore = seller.store.negotiationMessages(branchId);
  assert.equal(sellerMsgsBefore.length, 2);
  assert.equal(sellerMsgsBefore[1].id, pending.messageId);

  // 买家重试 confirm：复用同一 messageId 与 seq，卖家按 messageId 去重返回原结果，不重复入账
  const retried = await buyer.desk.negotiate({ action: 'confirm', branchId, priceCents: 2000 });
  assert.equal(retried.message.id, pending.messageId);
  assert.equal(retried.message.seq, 2);
  assert.equal(retried.deduplicated, true);
  assert.equal(retried.receipt.duplicate, true);
  assert.equal(buyer.store.negotiationPending(branchId), null);
  assert.equal(buyer.store.negotiationMessages(branchId).length, 2);
  assert.equal(seller.store.negotiationMessages(branchId).length, 2);

  // 序号对齐后，后续消息可正常推进成交
  await seller.desk.negotiate({ action: 'confirm', branchId, priceCents: 2000 });
  await buyer.desk.negotiate({ action: 'accept', branchId });
  const dealt = await seller.desk.negotiate({ action: 'accept', branchId });
  assert.equal(dealt.branch.stage, 'deal');
  assert.equal(buyer.store.negotiationMessages(branchId).length, 5);
  assert.equal(seller.store.negotiationMessages(branchId).length, 5);
});

test('H4: pool select transient failure retains accepted state and recovers on retry; terminal failure marks selection_failed', async (t) => {
  let failPoolSelectMode = 'transient'; // 'transient' | 'lost_after_commit' | null
  const { key, makeDesk, poolStore } = setup(t, {
    intercept: async ({ url, options, deliver }) => {
      if (url.host === 'pool.test' && options?.method === 'PATCH'
        && /^\/api\/exchange\/v2\/publications\/[0-9a-f-]+$/.test(url.pathname)) {
        const body = JSON.parse(options.body);
        if (body?.action === 'select' && failPoolSelectMode === 'transient') {
          return new Response(JSON.stringify({ error: '池服务暂时不可用' }), {
            status: 503, headers: { 'content-type': 'application/json' },
          });
        }
        if (body?.action === 'select' && failPoolSelectMode === 'lost_after_commit') {
          await deliver();
          failPoolSelectMode = null;
          throw new Error('simulated lost pool select response');
        }
      }
      return deliver();
    },
  });
  const buyer = makeDesk('买家小赵', 'buyer-sel.test');
  const seller1 = makeDesk('商店1', 'seller1-sel.test');
  const seller2 = makeDesk('商店2', 'seller2-sel.test');
  buyer.desk.saveProfile({ displayName: '买家小赵', email: 'zhao@example.com', region: '文三路' });
  seller1.desk.saveProfile({ displayName: '商店1', email: 's1@example.com', region: '文三路' });
  seller2.desk.saveProfile({ displayName: '商店2', email: 's2@example.com', region: '文三路' });
  for (const side of [buyer, seller1, seller2]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }

  // 场景 A：池 select 临时失败（503）→ 保留 accepted 与 selection_pending → 重试恢复 selected 并关闭其余分支
  const pubId = await createPublishedNeed(buyer, key, '买纸巾（池故障恢复）');
  const q1 = await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId, priceCents: 1800,
    costBreakdown: [{ label: '进货', amountCents: 1200 }],
  });
  const q2 = await seller2.desk.negotiate({
    action: 'quote', publicationId: pubId, priceCents: 2100,
    costBreakdown: [{ label: '进货', amountCents: 1200 }],
  });
  const b1 = q1.branch.branchId;
  const b2 = q2.branch.branchId;

  const firstAccept = await buyer.desk.negotiate({ action: 'accept', branchId: b1 });
  assert.equal(firstAccept.branch.stage, 'accepted');
  assert.equal(firstAccept.selectionStatus, 'selection_pending');
  assert.equal(firstAccept.branch.selectionStatus, 'selection_pending');
  assert.ok(firstAccept.selectionError);
  // 池摘要信号仅保留白名单字段，不泄露本地 selectionStatus
  const poolPubBefore = poolStore.v2.get(pubId);
  assert.equal(poolPubBefore.status, 'open');
  assert.deepEqual(
    Object.keys(poolPubBefore.conversation).sort(),
    ['lastActivityAt', 'participants', 'stage', 'unreadFor', 'version'],
  );
  assert.equal(poolPubBefore.conversation.selectionStatus, undefined);

  // 恢复池服务，重复调用 accept（不被 bad_stage 拦截）完成池 select
  failPoolSelectMode = null;
  const recovered = await buyer.desk.negotiate({ action: 'accept', branchId: b1 });
  assert.equal(recovered.branch.stage, 'accepted');
  assert.equal(recovered.selectionStatus, 'selected');
  assert.equal(recovered.recovered, true);
  assert.equal(poolStore.v2.get(pubId).status, 'locked');
  assert.equal(buyer.store.negotiationBranch(b2).stage, 'closed');

  // 场景 B：池 select 实际已成功但响应丢失 → 重试遇 409 后核对池收件箱识别为 selected
  const pubId2 = await createPublishedNeed(buyer, key, '买纸巾（池响应丢失）');
  const q3 = await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId2, priceCents: 1900,
    costBreakdown: [{ label: '进货', amountCents: 1200 }],
  });
  const b3 = q3.branch.branchId;
  failPoolSelectMode = 'lost_after_commit';
  const pendingLost = await buyer.desk.negotiate({ action: 'accept', branchId: b3 });
  assert.equal(pendingLost.branch.stage, 'accepted');
  assert.equal(pendingLost.selectionStatus, 'selection_pending');
  const recoveredViaInbox = await buyer.desk.negotiate({ action: 'select', branchId: b3 });
  assert.equal(recoveredViaInbox.selectionStatus, 'selected');
  assert.equal(recoveredViaInbox.recovered, true);

  // 场景 C：池发布已关闭（终态 409 not_open）→ 标记 selection_failed 但保留成交记录可见，重复 accept/select 幂等
  const pubId3 = await createPublishedNeed(buyer, key, '买纸巾（发布已关闭）');
  const q4 = await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId3, priceCents: 1700,
    costBreakdown: [{ label: '进货', amountCents: 1200 }],
  });
  const b4 = q4.branch.branchId;
  // 先撤回池发布，使后续 select 遇到 409 not_open
  await buyer.desk.poolPlugin().myPublications({ action: 'withdraw', publicationId: pubId3 });
  const failedSel = await buyer.desk.negotiate({ action: 'accept', branchId: b4 });
  assert.equal(failedSel.branch.stage, 'accepted');
  assert.equal(failedSel.selectionStatus, 'selection_failed');
  assert.equal(failedSel.branch.selectionTerminalReason, 'not_open');

  // 重复 accept / select 幂等返回，不被阶段限制误挡，成交记录仍可见
  const repeatFailed = await buyer.desk.negotiate({ action: 'accept', branchId: b4 });
  assert.equal(repeatFailed.idempotent, true);
  assert.equal(repeatFailed.selectionStatus, 'selection_failed');
  const repeatSelect = await buyer.desk.negotiate({ action: 'select', branchId: b4 });
  assert.equal(repeatSelect.idempotent, true);
  assert.equal(repeatSelect.selectionStatus, 'selection_failed');
  const dealtAfterFailed = await seller1.desk.negotiate({ action: 'accept', branchId: b4 });
  assert.equal(dealtAfterFailed.branch.stage, 'deal');
  assert.ok(dealtAfterFailed.branch.orderDraftId);
  const buyerStatus = await buyer.desk.negotiate({ action: 'status', publicationId: pubId3 });
  assert.equal(buyerStatus.branches[0].stage, 'deal');
  assert.equal(buyerStatus.branches[0].selectionStatus, 'selection_failed');
  assert.ok(buyerStatus.branches[0].orderDraftId);
});

test('H4: repeated accept is idempotent on both publisher and responder without duplicate orders', async (t) => {
  const { key, makeDesk } = setup(t);
  const buyer = makeDesk('买家小孙', 'buyer-idem.test');
  const seller = makeDesk('杂货铺', 'seller-idem.test');
  buyer.desk.saveProfile({ displayName: '买家小孙', email: 'sun@example.com', region: '文三路' });
  seller.desk.saveProfile({ displayName: '杂货铺', email: 'shop@example.com', region: '文三路' });
  for (const side of [buyer, seller]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const pubId = await createPublishedNeed(buyer, key, '买矿泉水（幂等测试）');
  const quoted = await seller.desk.negotiate({
    action: 'quote', publicationId: pubId, priceCents: 1600,
    costBreakdown: [{ label: '进货', amountCents: 1000 }],
  });
  const branchId = quoted.branch.branchId;

  // 发布者连续两次 accept：第二次幂等返回原结果，不报 bad_stage，不重复发消息
  const a1 = await buyer.desk.negotiate({ action: 'accept', branchId });
  const a2 = await buyer.desk.negotiate({ action: 'accept', branchId });
  assert.equal(a1.branch.stage, 'accepted');
  assert.equal(a1.selectionStatus, 'selected');
  assert.equal(a2.idempotent, true);
  assert.equal(a2.selectionStatus, 'selected');
  assert.equal(a2.message.id, a1.message.id);
  assert.equal(buyer.store.negotiationMessages(branchId).length, 2);

  // 应答者连续两次 accept：第二次幂等返回原结果与同一订单草稿，不报 branch_closed，不重复建单
  const d1 = await seller.desk.negotiate({ action: 'accept', branchId });
  const d2 = await seller.desk.negotiate({ action: 'accept', branchId });
  assert.equal(d1.branch.stage, 'deal');
  assert.equal(d2.idempotent, true);
  assert.equal(d2.branch.stage, 'deal');
  assert.equal(d2.branch.orderDraftId, d1.branch.orderDraftId);
  assert.equal(seller.desk.shopOrders().length, 1);
  assert.equal(buyer.desk.shopOrders().length, 1);
  // 发布者在 deal 状态下重复 accept 也幂等
  const a3 = await buyer.desk.negotiate({ action: 'accept', branchId });
  assert.equal(a3.idempotent, true);
  assert.equal(a3.branch.stage, 'deal');
});

test('H4: dual-end inconsistency repair via subsequent message and status sync, preserving branch isolation', async (t) => {
  let dropPublisherAcceptResponse = false;
  const { key, makeDesk } = setup(t, {
    intercept: async ({ url, options, deliver }) => {
      if (dropPublisherAcceptResponse && url.host === 'seller1-rec.test' && url.pathname === '/agent') {
        const body = JSON.parse(options.body);
        if (body?.content?.negotiation?.type === 'accept') {
          // 卖家收到 accept 并进入 accepted，但返回给买家的响应丢失
          await deliver();
          dropPublisherAcceptResponse = false;
          throw new Error('simulated lost accept response');
        }
      }
      return deliver();
    },
  });
  const buyer = makeDesk('买家小钱', 'buyer-rec.test');
  const seller1 = makeDesk('店铺甲', 'seller1-rec.test');
  const seller2 = makeDesk('店铺乙', 'seller2-rec.test');
  buyer.desk.saveProfile({ displayName: '买家小钱', email: 'qian@example.com', region: '文三路' });
  seller1.desk.saveProfile({ displayName: '店铺甲', email: 's1@example.com', region: '文三路' });
  seller2.desk.saveProfile({ displayName: '店铺乙', email: 's2@example.com', region: '文三路' });
  for (const side of [buyer, seller1, seller2]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }

  // 场景 A：买家 accept 响应丢失（卖家已 accepted、买家仅待发），卖家紧接着发 accept → 买家收到后续消息自动补落待发并收敛到 deal
  const pubId1 = await createPublishedNeed(buyer, key, '买零食（后续消息自动修复）');
  const q1 = await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId1, priceCents: 1500,
    costBreakdown: [{ label: '进货', amountCents: 900 }],
  });
  const b1 = q1.branch.branchId;
  dropPublisherAcceptResponse = true;
  await assert.rejects(buyer.desk.negotiate({ action: 'accept', branchId: b1 }), /无法连接到对方智能体地址/);
  assert.equal(buyer.store.negotiationBranch(b1).stage, 'quoted');
  assert.ok(buyer.store.negotiationPending(b1));
  assert.equal(seller1.store.negotiationBranch(b1).stage, 'accepted');

  // 卖家直接发送 accept（seq=3, prevHash=pending.hash）→ 买家自动推进 pending（seq=2）并落账 seq=3 进入 deal
  const sellerDealt = await seller1.desk.negotiate({ action: 'accept', branchId: b1 });
  assert.equal(sellerDealt.branch.stage, 'deal');
  assert.equal(buyer.store.negotiationBranch(b1).stage, 'deal');
  assert.equal(buyer.store.negotiationPending(b1), null);
  assert.equal(buyer.store.negotiationMessages(b1).length, 3);
  assert.ok(buyer.store.negotiationBranch(b1).orderDraftId);
  // 买家再补执行池 select 完成池选定
  const selAfter = await buyer.desk.negotiate({ action: 'select', branchId: b1 });
  assert.equal(selAfter.selectionStatus, 'selected');

  // 场景 B：双端本地状态失同步（发布者已 accepted，应答者缺失 accept 消息）→ 应答者通过 status 查询同步校正
  const pubId2 = await createPublishedNeed(buyer, key, '买水果（状态查询同步修复）');
  const q2 = await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId2, priceCents: 2300,
    costBreakdown: [{ label: '货款', amountCents: 1500 }],
  });
  const q3 = await seller2.desk.negotiate({
    action: 'quote', publicationId: pubId2, priceCents: 2600,
    costBreakdown: [{ label: '货款', amountCents: 1500 }],
  });
  const b2 = q2.branch.branchId;
  await buyer.desk.negotiate({ action: 'accept', branchId: b2 });
  assert.equal(buyer.store.negotiationBranch(b2).stage, 'accepted');

  // 模拟应答者端本地丢失了 seq=2 的 accept 消息且停留在 quoted（制造双端不一致）
  const seller1Branch = seller1.store.negotiationBranch(b2);
  seller1.store.saveNegotiationBranch({ ...seller1Branch, stage: 'quoted', updatedAt: Date.now() });
  // 用新 store 或删除消息行难以直接调内部 db，模拟一个滞后但有效的场景：构造同 branchId 仅保留 seq=1 的状态
  // 通过在 seller2 分支验证跨分支同步被拒（分支互不可见）
  const forgedSync = signAgentMessage({
    type: 'negotiate',
    publicationId: pubId2,
    content: {
      negotiation: { sync: true, threadId: pubId2, branchId: b2, from: 'responder', lastSeq: 0, lastHash: 'genesis' },
      senderEndpoint: 'http://seller2-rec.test/agent',
    },
    senderName: '店铺乙',
    privateKey: seller2.store.agentIdentity().privateKey,
  });
  await assert.rejects(buyer.desk.receiveNegotiation(forgedSync), /bad_sender/);

  // 模拟 seller1 本地滞后（缺 seq=2，通过重新创建仅含 seq=1 的状态验证 status 同步拉齐）
  const buyerMsgs = buyer.store.negotiationMessages(b2);
  assert.equal(buyerMsgs.length, 2);
  const seller1Reconciled = makeDesk('店铺甲重连', 'seller1-reconn.test');
  await seller1Reconciled.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  // 复用 seller1 原密钥并只写入 seq=1（quoted），模拟本端滞后于发布者
  seller1Reconciled.store.saveNegotiationBranch({
    ...seller1.store.negotiationBranch(b2),
    stage: 'quoted',
    peerPublicKey: buyer.store.agentIdentity().publicKey,
    updatedAt: Date.now(),
  });
  seller1Reconciled.store.insertNegotiationMessage(buyerMsgs[0]);
  // 同步公钥身份使发布者认出该分支对应同一应答者
  const origIdentity = seller1.store.agentIdentity();
  buyer.store.saveNegotiationBranch({
    ...buyer.store.negotiationBranch(b2),
    peerPublicKey: seller1Reconciled.store.agentIdentity().publicKey,
    peerEndpoint: 'http://seller1-reconn.test/agent',
  });
  assert.ok(origIdentity.publicKey);

  // 调用既有 status 查询路径 → 自动同步拉齐 seq=2 accept，本地校正为 accepted
  const syncedStatus = await seller1Reconciled.desk.negotiate({ action: 'status', publicationId: pubId2 });
  assert.equal(syncedStatus.branches[0].stage, 'accepted');
  assert.equal(syncedStatus.branches[0].messageCount, 2);
  // 校正后可正常完成 accept 成交，且一口价语义不变
  const finalDeal = await seller1Reconciled.desk.negotiate({ action: 'accept', branchId: b2 });
  assert.equal(finalDeal.branch.stage, 'deal');
  assert.equal(finalDeal.branch.currentPriceCents, 2300);
  // 仍拒收 counter 还价
  await assert.rejects(buyer.desk.negotiate({ action: 'counter', branchId: q3.branch.branchId, priceCents: 2000 }), /不还价/);
});

test('batch6 4.4: monotonic conversation signal versioning ignores stale replays and preserves publisher summary', async (t) => {
  // 纯函数校验：阶段按业务顺序汇总（非字典序），旧版本回放被忽略，终态 deal 不回退
  assert.equal(summarizeNegotiationStage(['quoted', 'confirming', 'invited']), 'confirming');
  assert.equal(summarizeNegotiationStage(['quoted', 'accepted', 'closed']), 'accepted');
  assert.equal(summarizeNegotiationStage(['quoted', 'deal', 'closed']), 'deal');
  assert.equal(summarizeNegotiationStage(['closed', 'closed']), 'closed');

  const v1 = mergeConversationSignal(null, {
    participants: 2, stage: 'quoted', lastActivityAt: 1000, unreadFor: [], version: 2,
  }, { isPublisher: true });
  assert.equal(v1.accepted, true);
  assert.equal(v1.signal.version, 2);

  // 旧版本回放（version=1 <= 2）被忽略，不覆盖当前状态
  const stale = mergeConversationSignal(v1.signal, {
    participants: 1, stage: 'invited', lastActivityAt: 2000, unreadFor: [], version: 1,
  }, { isPublisher: true });
  assert.equal(stale.ignored, true);
  assert.equal(stale.reason, 'stale_version');
  assert.equal(stale.signal.stage, 'quoted');
  assert.equal(stale.signal.participants, 2);

  // 应答者提交单分支信号（participants=1, stage='quoted'），不得压低发布者参与者总数
  const responderBump = mergeConversationSignal(v1.signal, {
    participants: 1, stage: 'confirming', lastActivityAt: 3000, unreadFor: ['a'.repeat(32)], version: 3,
  }, { isPublisher: false });
  assert.equal(responderBump.accepted, true);
  assert.equal(responderBump.signal.version, 3);
  assert.equal(responderBump.signal.participants, 2, 'responder must not lower publisher participant count');
  assert.equal(responderBump.signal.stage, 'confirming');

  // 终态 deal 不可被后续信号回退
  const deal = mergeConversationSignal(responderBump.signal, {
    participants: 2, stage: 'deal', lastActivityAt: 4000, unreadFor: [], version: 4,
  }, { isPublisher: true });
  assert.equal(deal.signal.stage, 'deal');
  const afterDeal = mergeConversationSignal(deal.signal, {
    participants: 1, stage: 'quoted', lastActivityAt: 5000, unreadFor: [], version: 5,
  }, { isPublisher: true });
  assert.equal(afterDeal.signal.stage, 'deal');

  // 端到端：池端与发布者汇总视图 + 个人端撤回不复活
  const { key, makeDesk, poolStore } = setup(t);
  const buyer = makeDesk('买家小吴', 'buyer-sig.test');
  const seller1 = makeDesk('商家甲', 'seller1-sig.test');
  const seller2 = makeDesk('商家乙', 'seller2-sig.test');
  buyer.desk.saveProfile({ displayName: '买家小吴', email: 'wu@example.com', region: '文三路' });
  seller1.desk.saveProfile({ displayName: '商家甲', email: 'm1@example.com', region: '文三路' });
  seller2.desk.saveProfile({ displayName: '商家乙', email: 'm2@example.com', region: '文三路' });
  for (const side of [buyer, seller1, seller2]) {
    await side.call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  }
  const pubId = await createPublishedNeed(buyer, key, '买咖啡豆（信号版本测试）');
  await seller1.desk.negotiate({
    action: 'quote', publicationId: pubId, priceCents: 1800,
    costBreakdown: [{ label: '原料', amountCents: 1200 }],
  });
  await seller2.desk.negotiate({
    action: 'quote', publicationId: pubId, priceCents: 1900,
    costBreakdown: [{ label: '原料', amountCents: 1200 }],
  });

  const poolPub = poolStore.v2.get(pubId);
  assert.ok(poolPub.conversation.version >= 1);
  assert.equal(poolPub.conversation.participants, 2);
  assert.equal(poolPub.conversation.stage, 'quoted');
  const currentVersion = poolPub.conversation.version;

  // 发布者通过池接口回放旧版本信号：被忽略，不覆盖池中版本和参与者数
  const client = buyer.desk.poolPlugin().client();
  const replay = await client.v2.conversationSignal(pubId, {
    participants: 1, stage: 'invited', lastActivityAt: Date.now(), unreadFor: [], version: 1,
  });
  assert.equal(replay.ignored, true);
  assert.equal(poolStore.v2.get(pubId).conversation.version, currentVersion);
  assert.equal(poolStore.v2.get(pubId).conversation.participants, 2);

  // 发布者汇总视图带 signalSummary
  const buyerStatus = await buyer.desk.negotiate({ action: 'status', publicationId: pubId });
  assert.equal(buyerStatus.signalSummary.participants, 2);
  assert.equal(buyerStatus.signalSummary.stage, 'quoted');

  // 个人端撤回后，期望状态清单同步标记 withdrawn，守护不会重发复活
  await buyer.desk.withdrawPoolPublication(pubId);
  const { loadDesiredState, reconcileOnce } = await import('../pool-plugin/reconcile.js');
  const desired = loadDesiredState(buyer.desk.desiredStatePath);
  const desiredEntry = desired.publications.find((p) => p.publicationId === pubId);
  assert.equal(desiredEntry.withdrawn, true);
  let publishCalled = 0;
  const fakePoolPlugin = {
    publish: async () => { publishCalled += 1; return { publicationId: 'should-not-happen' }; },
    myPublications: async () => ({}),
    agentMessage: async () => ({ delivered: true }),
    budget: () => ({ readOnly: false }),
  };
  await reconcileOnce({
    plugin: fakePoolPlugin, poolId: desiredEntry.poolId, state: desired,
    inbox: { receivedInvites: [], myPublications: [] }, log: () => {},
  });
  assert.equal(publishCalled, 0, 'withdrawn publication from personal end must never be resurrected by daemon');
});
