import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { publishPersonal } from '../personal-agent/server/modules/publications/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { Tasks } from '@wifree/shared/tasks.js';
import {
  normalizeConversationSignal, normalizeNegotiationPayload, rankNegotiationBranches,
  validateNegotiationMessage,
} from '@wifree/shared/negotiation.js';
import { jsonRequest } from './helpers/json-request.js';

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
function setup(t, { clock } = {}) {
  const key = token();
  const poolStore = createExchangeStore(':memory:');
  const backend = jsonRequest(createExchangeServer(poolStore, memoryTasks(), key));
  const servers = new Map([['pool.test', backend]]);
  const request = (target, options) => {
    const url = new URL(target);
    const handler = servers.get(url.host);
    assert.ok(handler, 'unexpected host ' + url.host);
    return handler('http://' + url.host + url.pathname + url.search, options);
  };
  const desks = [];
  function makeDesk(name, host) {
    const store = createStore(':memory:', randomBytes(32));
    const desk = new Desk(store, {
      request, clientName: name,
      ...(clock ? { clock } : {}),
      desiredStatePath: join(mkdtempSync(join(tmpdir(), 'wifree-desired-')), 'state.json'),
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
    return { desk, call };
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
  let buyerThread = await buyer.desk.negotiate({ action: 'status', publicationId });
  assert.equal(buyerThread.branches.length, 1);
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

  // 池中只有信号，无消息原文/价格/成本
  const poolPub = poolStore.v2.get(publicationId);
  assert.ok(poolPub.conversation, 'conversation signal in pool');
  assert.equal(poolPub.conversation.stage, 'deal');
  const poolJson = JSON.stringify(poolPub);
  assert.ok(!poolJson.includes('抽纸2提含配送'), 'note not in pool');
  assert.ok(!poolJson.includes('costBreakdown'), 'cost breakdown not in pool');
  assert.ok(!poolJson.includes('1980'), 'deal price not in pool signal');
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

  // 池信号不变（不含批准/价格等原文）
  const poolPub = poolStore.v2.get(publicationId);
  assert.equal(poolPub.conversation.stage, 'deal');
  assert.ok(!JSON.stringify(poolPub).includes('ownerApprovedBelowCost'));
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
