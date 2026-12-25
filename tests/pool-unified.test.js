import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { publishPersonal, buildPoolSummary } from '../personal-agent/server/modules/publications/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { jsonRequest } from './helpers/json-request.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const token = () => randomBytes(32).toString('hex');
const future = () => {
  const now = Date.now();
  return {
    startsAt: now - 3600_000, endsAt: now + 7 * 24 * 3600_000, timezone: 'Asia/Shanghai',
    location: {
      mode: 'delivery', latitude: 30.274741, longitude: 120.147823,
      regionCode: '330106', label: '幸福小区一带', radiusKm: 5,
    },
  };
};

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

// 一个共享池 + 两个个人端（卖家/买家），请求按主机名路由到池后端。
function setup(t) {
  const key = token();
  const backend = jsonRequest(createExchangeServer(createExchangeStore(':memory:'), memoryTasks(), key));
  const request = (target, options) => {
    const url = new URL(target);
    assert.equal(url.host, 'pool.test');
    return backend('http://pool.test' + url.pathname + url.search, options);
  };
  const desks = [];
  function makeDesk(clientName) {
    const store = createStore(':memory:', randomBytes(32));
    const desk = new Desk(store, { request, clientName, desiredStatePath: join(mkdtempSync(join(tmpdir(), 'wifree-desired-')), 'state.json') });
    desks.push({ desk, store });
    const send = jsonRequest(createHttpServer(desk, {}));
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
  });
  return { key, makeDesk };
}

async function joinPool({ call }, key) {
  await call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
}

test('personal publish goes to v2 summary: assistant search, invite, inbox, withdraw', async (t) => {
  const { key, makeDesk } = setup(t);
  const seller = makeDesk('preview');
  const buyer = makeDesk('preview');
  await seller.desk.saveShop({ ...seller.desk.shop(), enabled: true, name: '楼下便利店', contactValue: 'shop@example.com' });
  buyer.desk.saveProfile({ displayName: '买家小王', email: 'buyer@example.com', region: '文三路一带' });
  await joinPool(seller, key);
  await joinPool(buyer, key);

  const product = seller.desk.savePersonal('products', {
    title: '抽纸 3层120抽', description: '抽纸三包一提，楼下便利店现货。', category: '日用品',
    details: { priceCents: 990, stock: 40, spacetime: future() },
  });
  // 工作站自带池插件同一核心：发布经插件，预算计数在插件内。
  assert.ok(seller.desk.poolPlugin());
  assert.equal(seller.desk.poolPlugin(), seller.desk.poolPlugin());
  const published = await publishPersonal(seller.desk, seller.desk.tasks, { kind: 'products', id: product.id });
  assert.equal(seller.desk.poolPlugin().budget().used.publish, 1);
  assert.match(published.publicationId, /^[0-9a-f-]{36}$/);
  assert.equal(published.publication.summary.publisher.name, '楼下便利店');
  // 精确坐标不进摘要：地点已模糊到 500 米网格。
  const loc = published.publication.summary.locations[0];
  assert.notEqual(loc.latitude, 30.274741);

  // 买家助手工具搜得到（此前 v2 搜索返回 0 条的断点）。
  const host = buyer.desk.assistantHost(() => { throw new Error('unused'); });
  const found = await host.poolSearch({ q: '抽纸', kind: 'products' });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].id, published.publicationId);
  assert.equal(found.items[0].summary.publisher.name, '楼下便利店');

  // 池子页同一批条目（含自己发布的标记在卖家侧）。
  const page = await buyer.call('exchange/publications?q=' + encodeURIComponent('抽纸'));
  assert.equal(page.items.length, 1);
  assert.equal(page.items[0].protocolVersion, 2);
  const sellerPage = await seller.call('exchange/publications?q=' + encodeURIComponent('抽纸'));
  assert.equal(sellerPage.items[0].isMine, true);

  // 助手邀请 -> 卖家收件箱收到，卡片带主人名。
  const invited = await host.poolInvite({ publicationId: published.publicationId, message: '要 2 提抽纸，配送到文三路。' });
  assert.equal(invited.created, true);
  const sellerHost = seller.desk.assistantHost(() => { throw new Error('unused'); });
  const inbox = await sellerHost.poolInbox();
  assert.equal(inbox.receivedInvites.length, 1);
  assert.equal(inbox.receivedInvites[0].card.name, '买家小王');
  assert.equal(inbox.receivedInvites[0].publicationTitle, '抽纸 3层120抽');

  // 卖家在池子页选定（accept 适配为 v2 select）。
  const contacts = await seller.call('exchange/contacts');
  const v2Contact = contacts.find((c) => c.protocolVersion === 2);
  assert.equal(v2Contact.direction, 'received');
  const accepted = await seller.call('exchange/contacts/' + v2Contact.id + '/accept', { method: 'POST', body: {} });
  assert.equal(accepted.status, 'selected');

  // 撤回：个人端可用，撤回后助手搜不到、本地状态回落。
  const withdrawn = await seller.call(
    'exchange/publications/' + published.publicationId + '/withdraw', { method: 'POST', body: {} });
  assert.equal(withdrawn.publication.status, 'withdrawn');
  assert.equal((await host.poolSearch({ q: '抽纸' })).items.length, 0);
  assert.equal(seller.desk.getPersonal('products', product.id).publicationTaskId, undefined);
});

test('buildPoolSummary strips product detail and keeps capacity/contact rules', () => {
  const item = {
    id: 'item-1', kind: 'products', title: '辣椒酱', description: '手工辣椒酱。', category: '调味品',
    details: {
      priceCents: 1800, stock: 20, spacetime: future(),
      productInfo: {
        cost: { totalCents: 950, parts: [{ label: '原料', amountCents: 950 }] },
        invoice: { number: 'INV-1' },
      },
    },
  };
  const summary = buildPoolSummary(item, {
    publisher: { name: '幸福小区小卖部', profileUrl: null, contacts: [{ type: 'email', value: 'shop@example.com' }] },
  });
  const allowedTopKeys = [
    'budgetCents', 'capacity', 'category', 'extensions', 'kind', 'locations',
    'price', 'protocolVersion', 'publisher', 'publisherLocation', 'summary', 'timeWindow', 'title',
  ];
  assert.deepEqual(Object.keys(summary).sort(), allowedTopKeys);
  assert.equal(summary.capacity.mode, 'unlimited');
  assert.equal(summary.extensions.stock, 20);
  assert.equal(summary.extensions.productInfo, undefined);
  assert.equal(summary.extensions.cost, undefined);
  assert.equal(summary.extensions.invoice, undefined);
  assert.notEqual(summary.locations[0].latitude, 30.274741);
  assert.notEqual(summary.locations[0].longitude, 120.147823);
  const need = buildPoolSummary(
    { ...item, kind: 'needs', details: { budgetCents: 3000, spacetime: future() } },
    { publisher: { name: '买家', profileUrl: null, contacts: [] } },
  );
  assert.equal(need.capacity.mode, 'single');
  assert.equal(need.budgetCents, 3000);
  assert.equal(need.locations[0].role, 'destination');
});

test('marking a need solved cancels its pool summary immediately', async (t) => {
  const { key, makeDesk } = setup(t);
  const buyer = makeDesk('preview');
  const peer = makeDesk('preview');
  buyer.desk.saveProfile({ displayName: '买家小王', email: 'buyer@example.com', region: '文三路一带' });
  await joinPool(buyer, key);
  await joinPool(peer, key);
  const need = buyer.desk.savePersonal('needs', {
    title: '买可乐和抽纸', description: '买2瓶可乐和1提抽纸，今天内配送。', category: '日用品',
    details: { budgetCents: 5000, spacetime: future() },
  });
  const published = await publishPersonal(buyer.desk, buyer.desk.tasks, { kind: 'needs', id: need.id });
  const peerHost = peer.desk.assistantHost(() => { throw new Error('unused'); });
  assert.equal((await peerHost.poolSearch({ q: '可乐' })).items.length, 1);

  const solved = await buyer.call('personal/needs/' + need.id + '/solved', {
    method: 'PATCH', body: { solved: true },
  });
  assert.equal(solved.solved, true);
  assert.equal(solved.poolSync, 'withdrawn');
  // 池摘要已取消：对方搜不到，自己 my-publications 为 withdrawn。
  assert.equal((await peerHost.poolSearch({ q: '可乐' })).items.length, 0);
  const mine = await buyer.desk.poolPlugin().myPublications();
  assert.equal(mine.items.find((pub) => pub.id === published.publicationId).status, 'withdrawn');
});

test('publication check does not poll legacy tasks when a v2 pool is connected', async (t) => {
  const { key, makeDesk } = setup(t);
  const deskSide = makeDesk('preview');
  await joinPool(deskSide, key);
  // 演示/旧条目：状态 active 但无 v2 发布编号，旧逻辑每 30 秒 tasks.find，
  // 池后端回 401 累积触发网关封禁。连池后应完全跳过旧轮询。
  deskSide.desk.savePersonal('needs', {
    title: '演示需求：找人修水管', status: 'active', description: '厨房水管漏水。',
    details: { spacetime: future() },
  });
  let finds = 0;
  const tasks = { find: async () => { finds += 1; throw new Error('should not poll'); } };
  const { checkPersonalPublications } = await import(
    '../personal-agent/server/modules/publications/index.js');
  await checkPersonalPublications(
    deskSide.desk.store, tasks, Date.now, deskSide.desk.poolPlugin());
  assert.equal(finds, 0);
});

test('spacetime addressText stays local and never enters the pool summary', () => {
  const spacetime = future();
  spacetime.location.addressText = '杭州市西湖区文三路100号';
  const summary = buildPoolSummary(
    { id: 'n1', kind: 'needs', title: '买可乐', description: '买2瓶可乐，今天内配送。', category: '日用品', details: { budgetCents: 5000, spacetime } },
    { publisher: { name: '买家', profileUrl: null, contacts: [] } },
  );
  assert.ok(!JSON.stringify(summary).includes('文三路100号'));
  assert.equal(summary.locations[0].label, '幸福小区一带');
});
