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

test('engine: convergence rules intercept repeat quotes and non-concessions', () => {
  const branch = { stage: 'invited', role: 'publisher', budgetCents: 3000 };
  const q = { from: 'responder', type: 'quote', payload: quotePayload(2000) };
  const r1 = validateNegotiationMessage({ branch, messages: [], ...q });
  assert.equal(r1.stage, 'quoted');
  // 重复报价同价 → no_increment
  assert.throws(
    () => validateNegotiationMessage({ branch: { ...branch, stage: 'quoted' }, messages: [q], ...q }),
    /no_increment/,
  );
  // 发布者还价 1500（首还），应答者不让步报 2000 → no_concession
  const counter = {
    from: 'publisher', type: 'counter',
    payload: normalizeNegotiationPayload('counter', { priceCents: 1500, reason: 'over_budget' }),
  };
  const r2 = validateNegotiationMessage({ branch: { ...branch, stage: 'quoted' }, messages: [q], ...counter });
  assert.equal(r2.stage, 'negotiating');
  assert.throws(() => validateNegotiationMessage({
    branch: { ...branch, stage: 'negotiating' }, messages: [q, counter],
    from: 'responder', type: 'counter',
    payload: normalizeNegotiationPayload('counter', { priceCents: 2000 }),
  }), /no_concession/);
  // 真让步 1800 通过
  const r3 = validateNegotiationMessage({
    branch: { ...branch, stage: 'negotiating' }, messages: [q, counter],
    from: 'responder', type: 'counter',
    payload: normalizeNegotiationPayload('counter', { priceCents: 1800 }),
  });
  assert.equal(r3.currentPriceCents, 1800);
  // 客套话不是合法类型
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
function setup(t) {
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

test('two personal ends negotiate on one need: quote, counter, deal, order draft, pool signal only', async (t) => {
  const { key, makeDesk, poolStore } = setup(t);
  const buyer = makeDesk('买家小王', 'buyer.test');
  const seller = makeDesk('楼下便利店', 'seller.test');
  buyer.desk.saveProfile({ displayName: '买家小王', email: 'buyer@example.com', region: '文三路一带' });
  seller.desk.saveProfile({ displayName: '楼下便利店', email: 'shop@example.com', region: '幸福小区一带' });
  for (const side of [buyer, seller]) {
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

  // 收敛拦截：卖家重复同价报价被拒
  await assert.rejects(seller.desk.negotiate({
    action: 'quote', publicationId, priceCents: 2200,
    costBreakdown: [{ label: '进货', amountCents: 1400 }, { label: '配送', amountCents: 200 }],
    note: '抽纸2提含配送',
  }), /no_increment/);

  // 买家还价 1800，卖家让步 1980，双方 confirm，买家 accept，卖家 accept 成交
  await buyer.desk.negotiate({ action: 'counter', branchId, priceCents: 1800, reason: 'over_budget' });
  await seller.desk.negotiate({ action: 'counter', branchId, priceCents: 1980 });
  const compared = await buyer.desk.negotiate({ action: 'compare', publicationId });
  assert.equal(compared.recommendedBranchId, branchId);
  await buyer.desk.negotiate({ action: 'confirm', branchId, priceCents: 1980 });
  await seller.desk.negotiate({ action: 'confirm', branchId, priceCents: 1980 });
  await buyer.desk.negotiate({ action: 'accept', branchId, priceCents: 1980 });
  const dealt = await seller.desk.negotiate({ action: 'accept', branchId, priceCents: 1980 });
  assert.equal(dealt.branch.stage, 'deal');
  assert.ok(dealt.branch.orderDraftId, 'seller order draft created');

  buyerThread = await buyer.desk.negotiate({ action: 'status', publicationId });
  assert.equal(buyerThread.branches[0].stage, 'deal');
  assert.ok(buyerThread.branches[0].orderDraftId, 'buyer order draft created');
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
