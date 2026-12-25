import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createPoolPlugin } from '../pool-plugin/core.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { jsonRequest } from './helpers/json-request.js';

const token = () => randomBytes(32).toString('hex');
const future = Date.now() + 7 * 24 * 3600_000;

function setup(t, clock) {
  const key = token();
  const store = createExchangeStore(':memory:', clock);
  const tasks = new Tasks({
    async ping() {},
    async update() { throw new Error('legacy submit not used in v2 test'); },
    async find() { return { task: undefined, now: Date.now() }; },
    async list() { return { tasks: [], now: Date.now() }; },
  });
  const request = jsonRequest(createExchangeServer(store, tasks, key));
  t.after(() => store.close());
  const make = (name, profileUrl) => createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://pool.test', visibility: 'public', access: 'open' }],
    credentials: {
      exchangeKey: key, clientToken: token(), clientName: name,
      profileUrl: profileUrl === undefined ? 'https://example.com/' + encodeURIComponent(name) : profileUrl,
    },
    request,
  });
  return { store, make };
}

const needSummary = {
  kind: 'needs', title: '找人修空调', summary: '西湖区两台空调清洗加检修，详情见个人网站。',
  category: '家政', budgetCents: 30000,
  timeWindow: { startsAt: future, endsAt: future + 4 * 3600_000, timezone: 'Asia/Shanghai' },
  locations: [{ role: 'service', mode: 'onsite', latitude: 30.2596, longitude: 120.1303, label: '西湖区', regionCode: '330106' }],
  extensions: { units: 2, brand: '某品牌' },
};

test('v2 full chain: publish summary, search, invite with card, select locks, complete', async (t) => {
  const { make } = setup(t);
  const a = make('发布者A');
  const b = make('师傅B');
  const c = make('师傅C');

  const published = await a.publish({ summary: needSummary });
  assert.equal(published.status, 'open');
  assert.equal(published.summary.capacity.mode, 'single');
  assert.ok(!JSON.stringify(published).includes('30.2596'), 'summary must not carry precise coordinates');
  assert.equal(published.summary.extensions.units, 2);

  // 本人搜索默认排除自己；别人能搜到摘要
  assert.equal((await a.search({ q: '空调' })).items.length, 0);
  const found = await b.search({ q: '空调', lat: 30.26, lng: 120.13, radiusKm: 10 });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].summary.publisher.profileUrl, 'https://example.com/%E5%8F%91%E5%B8%83%E8%80%85A');
  assert.ok(found.items[0].distanceKm != null);

  // 邀请附个人信息卡，不占名额；重复邀请去重
  const invB = await b.invite({ publicationId: published.publicationId, message: '明天可上门', card: { intro: '十年空调维修' } });
  const invC = await c.invite({ publicationId: published.publicationId, message: '我也可以', card: { intro: '家电维修' } });
  const again = await b.invite({ publicationId: published.publicationId, message: '再问一次' });
  assert.equal(again.created, false);
  assert.equal(again.invite.id, invB.invite.id);
  assert.equal((await b.search({ q: '空调' })).items.length, 1, 'invite must not lock');

  // 收件箱：发布者看到两张个人信息卡
  const inbox = await a.inbox();
  assert.equal(inbox.counts.pendingReceived, 2);
  assert.ok(inbox.receivedInvites.some((i) => i.card.intro === '十年空调维修'));

  // 选定 B：占名额锁定，C 的邀请失效，搜索不再出现
  const selected = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: invB.invite.id });
  assert.equal(selected.publication.status, 'locked');
  assert.equal(selected.publication.capacity.remaining, 0);
  assert.equal((await b.search({ q: '空调' })).items.length, 0);
  const cInbox = await c.inbox();
  assert.equal(cInbox.sentInvites[0].status, 'expired');
  assert.equal(cInbox.sentInvites[0].reason, 'taken');

  // 完成后状态落定
  const completed = await a.myPublications({ action: 'complete', publicationId: published.publicationId });
  assert.equal(completed.publication.status, 'completed');
  const mine = await a.myPublications({ action: 'list' });
  assert.equal(mine.items[0].status, 'completed');
});

test('v2 modify, withdraw, unlimited capacity and invite cap', async (t) => {
  const { make } = setup(t);
  const a = make('卖家A');
  const product = {
    kind: 'products', title: '自家茶叶', summary: '明前龙井小包装，详情与库存见个人网站。',
    category: '食品', price: { amountCents: 8800, unit: '盒' },
    timeWindow: { startsAt: future, endsAt: future + 30 * 24 * 3600_000, timezone: 'Asia/Shanghai' },
    locations: [{ role: 'delivery', mode: 'delivery', latitude: 30.2596, longitude: 120.1303, label: '杭州发货', regionCode: '330100' }],
  };
  const published = await a.publish({ summary: product });
  assert.equal(published.summary.capacity.mode, 'unlimited');
  const modified = await a.myPublications({
    action: 'modify', publicationId: published.publicationId,
    summary: { ...product, title: '自家茶叶（新茶）' },
  });
  assert.equal(modified.publication.summary.title, '自家茶叶（新茶）');

  // 不限容量：选定一个邀请后仍开放
  const b = make('买家B');
  const inv = await b.invite({ publicationId: published.publicationId, message: '想买两盒' });
  const selected = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: inv.invite.id });
  assert.equal(selected.publication.status, 'open');

  // 待处理邀请上限 8（协商分支上限，docs/need-conversation.md）
  for (let i = 0; i < 8; i++) {
    await make('买家' + i).invite({ publicationId: published.publicationId, message: '咨询' });
  }
  await assert.rejects(make('买家X').invite({ publicationId: published.publicationId, message: '咨询' }), /待处理邀请已满/);

  const withdrawn = await a.myPublications({ action: 'withdraw', publicationId: published.publicationId });
  assert.equal(withdrawn.publication.status, 'withdrawn');
  assert.equal((await b.search({ q: '茶叶' })).items.length, 0);
});

test('v2 lock timeout releases capacity back to open', async (t) => {
  let now = Date.now();
  const { make } = setup(t, () => now);
  const a = make('发布者A');
  const b = make('接取者B');
  const published = await a.publish({ summary: needSummary, ttlSeconds: 7 * 24 * 3600 });
  const inv = await b.invite({ publicationId: published.publicationId, message: '我来' });
  const selected = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: inv.invite.id });
  assert.equal(selected.publication.status, 'locked');
  now += 73 * 3600_000; // 超过 72 小时锁定超时
  const mine = await a.myPublications({ action: 'list' });
  assert.equal(mine.items[0].status, 'open');
  assert.equal(mine.items[0].capacity.remaining, 1);
  const bInbox = await b.inbox();
  assert.equal(bInbox.sentInvites[0].reason, 'lock_timeout');
});

test('v2 search default page is 5 and connect returns pool rules', async (t) => {
  const { make } = setup(t);
  const a = make('发布者A');
  for (let i = 0; i < 7; i++) {
    await a.publish({ summary: { ...needSummary, title: '需求条目' + i } });
  }
  const b = make('搜索者B');
  const page = await b.search({ kind: 'needs' });
  assert.equal(page.items.length, 5);
  assert.equal(page.hasMore, true);
  const rest = await b.search({ kind: 'needs', cursor: page.nextCursor });
  assert.equal(rest.items.length, 2);
  const connected = await b.connect();
  assert.equal(connected.rules.protocolVersion, 2);
  assert.ok(connected.rules.capacityModes.includes('single'));
});

test('v2 profileUrl: no-website user can publish but cannot invite', async (t) => {
  const { make } = setup(t);
  const noSite = make('无网站用户', null);
  const published = await noSite.publish({ summary: { ...needSummary, title: '无网站也能发布' } });
  assert.equal(published.status, 'open');
  assert.equal(published.summary.publisher.profileUrl, null);
  const withSite = make('有网站师傅');
  const target = await withSite.publish({ summary: { ...needSummary, title: '有网站发布' } });
  await assert.rejects(
    () => noSite.invite({ publicationId: target.publicationId, message: '我想接' }),
    /邀请必须附至少一种联系方式/);
  const ok = await withSite.invite({ publicationId: published.publicationId, message: '我来接' });
  assert.equal(ok.created, true);
  const selftest = await noSite.selftest();
  assert.equal(selftest.stages.find((s) => s.name === 'config').ok, true);
});

test('v2 multi capacity invariant: modify, reopen, and lock timeout never reset occupied slots', async (t) => {
  let now = Date.now();
  const { make } = setup(t, () => now);
  const a = make('发布者A');
  const b = make('接取者B');
  const c = make('接取者C');
  const d = make('接取者D');
  const e = make('接取者E');

  const multiNeed = {
    ...needSummary,
    title: '招 3 位帮手搬家',
    capacity: { mode: 'multi', total: 3 },
  };
  const published = await a.publish({ summary: multiNeed, ttlSeconds: 7 * 24 * 3600 });
  assert.equal(published.summary.capacity.total, 3);
  const initialMine = await a.myPublications({ action: 'list' });
  assert.equal(initialMine.items[0].capacity.remaining, 3);

  // 选定 1 人后 remaining=2
  const invB = await b.invite({ publicationId: published.publicationId, message: 'B 报名' });
  const invC = await c.invite({ publicationId: published.publicationId, message: 'C 报名' });
  const invD = await d.invite({ publicationId: published.publicationId, message: 'D 报名' });
  const invE = await e.invite({ publicationId: published.publicationId, message: 'E 报名' });
  const selB = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: invB.invite.id });
  assert.equal(selB.publication.status, 'open');
  assert.equal(selB.publication.capacity.remaining, 2);

  // modify 仅改标题（total 仍为 3）：remaining 保持 2，不得重置为 3
  const modTitle = await a.myPublications({
    action: 'modify', publicationId: published.publicationId,
    summary: { ...multiNeed, title: '招 3 位帮手搬家（包午饭）' },
  });
  assert.equal(modTitle.publication.capacity.total, 3);
  assert.equal(modTitle.publication.capacity.remaining, 2);

  // modify 调小 total 到 2：remaining = 2 - 1 = 1
  const modSmaller = await a.myPublications({
    action: 'modify', publicationId: published.publicationId,
    summary: { ...multiNeed, capacity: { mode: 'multi', total: 2 } },
  });
  assert.equal(modSmaller.publication.capacity.total, 2);
  assert.equal(modSmaller.publication.capacity.remaining, 1);

  // modify 调回 total=3：remaining = 3 - 1 = 2
  const modBack = await a.myPublications({
    action: 'modify', publicationId: published.publicationId,
    summary: { ...multiNeed, capacity: { mode: 'multi', total: 3 } },
  });
  assert.equal(modBack.publication.capacity.remaining, 2);

  // withdraw 后 reopen：已占用 1 个名额不丢失，remaining=2（不重置为 3）
  await a.myPublications({ action: 'withdraw', publicationId: published.publicationId });
  const reopened = await a.myPublications({ action: 'reopen', publicationId: published.publicationId });
  assert.equal(reopened.publication.status, 'open');
  assert.equal(reopened.publication.capacity.remaining, 2);

  // 重新邀请 C/D/E（withdraw 已使原 pending 邀请失效），选定 C 后 remaining=1
  const invC2 = await c.invite({ publicationId: published.publicationId, message: 'C 再报名' });
  const invD2 = await d.invite({ publicationId: published.publicationId, message: 'D 再报名' });
  const invE2 = await e.invite({ publicationId: published.publicationId, message: 'E 再报名' });
  assert.equal(invC2.created, false); // 已存在 (publicationId, requesterId) 唯一键；改用新接取者
  const f = make('接取者F');
  const g = make('接取者G');
  const h = make('接取者H');
  const invF = await f.invite({ publicationId: published.publicationId, message: 'F 报名' });
  const invG = await g.invite({ publicationId: published.publicationId, message: 'G 报名' });
  const invH = await h.invite({ publicationId: published.publicationId, message: 'H 报名' });

  const selF = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: invF.invite.id });
  assert.equal(selF.publication.capacity.remaining, 1);

  // 已选定 2 人时，modify 把 total 降到 1（小于已占用）明确拒绝，不超卖
  await assert.rejects(
    () => a.myPublications({
      action: 'modify', publicationId: published.publicationId,
      summary: { ...multiNeed, capacity: { mode: 'single', total: 1 } },
    }),
    /新名额上限不能小于已选定人数/,
  );

  // 选定第 3 人 G：remaining=0 且锁定，H 邀请失效（不超卖）
  const selG = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: invG.invite.id });
  assert.equal(selG.publication.status, 'locked');
  assert.equal(selG.publication.capacity.remaining, 0);
  await assert.rejects(
    () => a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: invH.invite.id }),
    /不在开放状态/,
  );

  // 已满（3/3）时 reopen 明确拒绝，不得重置名额超卖
  await assert.rejects(
    () => a.myPublications({ action: 'reopen', publicationId: published.publicationId }),
    /名额已满/,
  );

  // 多接锁超时后 sweep 不重置已选定名额（remaining 保持 0，已选定 3 人不被清空）
  now += 73 * 3600_000;
  const mine = await a.myPublications({ action: 'list' });
  assert.equal(mine.items[0].capacity.remaining, 0);
  assert.equal(mine.items[0].status, 'locked');
  const bInbox = await b.inbox();
  assert.equal(bInbox.sentInvites[0].status, 'selected');
  assert.equal(invD2.invite.id, invD.invite.id);
  assert.equal(invE2.invite.id, invE.invite.id);
});

test('v2 extensions: UTF-8 byte limit for multi-byte Chinese, sensitive keys rejected, valid extensions kept', async () => {
  const { normalizeSummary } = await import('@wifree/shared/pool-summary.js');
  const base = {
    ...needSummary,
    publisher: { name: '发布者' },
  };

  // 多字节中文：字符串长度 < 4096，但 UTF-8 字节数 > 4096 必须拒绝
  const bigChinese = {};
  for (let i = 0; i < 4; i += 1) {
    bigChinese['k' + i] = '中'.repeat(350); // 4 * (350 * 3) = 4200 bytes > 4096, string length ~ 1425 < 4096
  }
  assert.ok(JSON.stringify(bigChinese).length < 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(bigChinese), 'utf8') > 4096);
  assert.throws(
    () => normalizeSummary({ ...base, extensions: bigChinese }),
    /4KB|UTF-8/,
  );

  // 敏感键拒绝：精确坐标、联系方式、支付链接类键
  const badKeys = [
    { latitude: 30.2596 },
    { longitude: 120.1303 },
    { contacts: 'a@b.com' },
    { email: 'a@b.com' },
    { agentAddress: 'https://agent.example.com/agent' },
    { paymentUrl: 'https://pay.example.com/once' },
    { 支付链接: 'https://pay.example.com/once' },
    { 精确坐标: '30.2596,120.1303' },
  ];
  for (const extensions of badKeys) {
    assert.throws(
      () => normalizeSummary({ ...base, extensions }),
      /敏感键/,
      'must reject sensitive extension key: ' + Object.keys(extensions)[0],
    );
  }

  // 合法扩展字段仍可用
  const valid = normalizeSummary({
    ...base,
    extensions: { units: 2, brand: '某品牌', floor: '三楼无电梯', urgent: true },
  });
  assert.deepEqual(valid.extensions, { units: 2, brand: '某品牌', floor: '三楼无电梯', urgent: true });
});

test('v2 summary whitelist & leakage audit across publish, search, invite, inbox, myPublications, desiredState', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = mkdtempSync(join(tmpdir(), 'wifree-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const key = token();
  const store = createExchangeStore(':memory:');
  const tasks = new Tasks({
    async ping() {},
    async update() { throw new Error('unused'); },
    async find() { return { task: undefined, now: Date.now() }; },
    async list() { return { tasks: [], now: Date.now() }; },
  });
  const request = jsonRequest(createExchangeServer(store, tasks, key));
  t.after(() => store.close());

  const desiredStatePath = join(dir, 'desired.json');
  const a = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://pool.test' }],
    credentials: {
      exchangeKey: key, clientToken: token(), clientName: '发布者A',
      contactEmail: 'secret-pub@example.com', profileUrl: 'https://pub.example.com',
    },
    options: { desiredStatePath },
    request,
  });
  const b = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://pool.test' }],
    credentials: {
      exchangeKey: key, clientToken: token(), clientName: '应答者B',
      contactEmail: 'secret-resp@example.com',
    },
    request,
  });

  const exactLat = 30.259612;
  const exactLng = 120.130345;
  const published = await a.publish({
    summary: {
      ...needSummary,
      locations: [{ role: 'service', mode: 'onsite', latitude: exactLat, longitude: exactLng, label: '西湖区', regionCode: '330106' }],
    },
  });

  const assertNoLeak = (obj, label) => {
    const serialized = JSON.stringify(obj);
    assert.ok(!serialized.includes('secret-pub@example.com'), label + ' leaked publisher email');
    assert.ok(!serialized.includes('secret-resp@example.com'), label + ' leaked responder email');
    assert.ok(!serialized.includes(String(exactLat)), label + ' leaked exact latitude');
    assert.ok(!serialized.includes(String(exactLng)), label + ' leaked exact longitude');
    assert.ok(!serialized.includes('paymentUrl') && !serialized.includes('payUrl'), label + ' leaked payment link');
  };

  // 字段级检查：坐标已模糊且不等于原始精确值
  const pubLoc = published.summary.locations[0];
  assert.notEqual(pubLoc.latitude, exactLat);
  assert.notEqual(pubLoc.longitude, exactLng);
  assert.ok(pubLoc.precisionMeters >= 500);
  assert.deepEqual(published.summary.publisher.contacts, [{ type: 'website', value: 'https://pub.example.com/' }]);
  assert.equal(published.summary.publisher.contactsRedacted, true);
  assertNoLeak(published, 'publish');

  const found = await b.search({ q: '空调' });
  assert.equal(found.items.length, 1);
  assert.notEqual(found.items[0].summary.locations[0].latitude, exactLat);
  assert.deepEqual(found.items[0].summary.publisher.contacts, [{ type: 'website', value: 'https://pub.example.com/' }]);
  assertNoLeak(found, 'search');

  const inv = await b.invite({ publicationId: published.publicationId, message: '我可以上门' });
  assert.deepEqual(inv.invite.card.contacts, []);
  assert.deepEqual(inv.invite.counterpart.contacts, [{ type: 'website', value: 'https://pub.example.com/' }]);
  assertNoLeak(inv, 'invite');

  const aInbox = await a.inbox();
  assert.deepEqual(aInbox.receivedInvites[0].card.contacts, []);
  assert.equal(aInbox.receivedInvites[0].card.contactsRedacted, true);
  assertNoLeak(aInbox, 'a.inbox');

  const bInbox = await b.inbox();
  assert.deepEqual(bInbox.sentInvites[0].counterpart.contacts, [{ type: 'website', value: 'https://pub.example.com/' }]);
  assertNoLeak(bInbox, 'b.inbox');

  const mine = await a.myPublications({ action: 'list' });
  assertNoLeak(mine, 'myPublications');

  const desired = a.desiredState({ action: 'list' });
  assertNoLeak(desired, 'desiredState');
});
