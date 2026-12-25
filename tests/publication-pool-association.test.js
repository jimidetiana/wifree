import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { jsonRequest } from './helpers/json-request.js';

const host = 'http://127.0.0.1:4173';
const token = () => randomBytes(32).toString('hex');
const futureSpacetime = () => {
  const now = Date.now();
  return {
    startsAt: now - 3600_000,
    endsAt: now + 7 * 24 * 3600_000,
    timezone: 'Asia/Shanghai',
    location: {
      mode: 'delivery',
      latitude: 30.274741,
      longitude: 120.147823,
      regionCode: '330106',
      label: '文三路一带',
      radiusKm: 5,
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

function makePoolBackend(hostname) {
  const key = token();
  const exchangeStore = createExchangeStore(':memory:');
  const send = jsonRequest(createExchangeServer(exchangeStore, memoryTasks(), key));
  let offline = false;
  return {
    hostname,
    key,
    exchangeStore,
    setOffline(value) { offline = value; },
    send(target, options) {
      if (offline) throw new Error('pool unreachable');
      return send(target, options);
    },
  };
}

function routedRequest(backends) {
  return (target, options) => {
    const url = new URL(target);
    const matched = backends.find((entry) => entry.hostname === url.host);
    if (!matched) throw new Error('unknown pool host: ' + url.host);
    return matched.send('http://' + url.host + url.pathname + url.search, options);
  };
}

function makeApp(t, { backends, clock = Date.now, dbPath = ':memory:', key = randomBytes(32), desiredStatePath } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-h1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dbPath, key);
  const desk = new Desk(store, {
    request: routedRequest(backends),
    clock,
    desiredStatePath: desiredStatePath ?? join(dir, 'pool-desired-state.json'),
    clientName: '测试工作站',
  });
  const server = createHttpServer(desk, {});
  const send = jsonRequest(server);
  t.after(async () => {
    await desk.stop();
    store.close();
  });

  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await send(host + '/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' -> ' + response.status + ' ' + (data.error ?? ''));
    return data;
  }

  return { store, desk, call, dir };
}

async function joinPool(call, backend, name) {
  return call('pools', {
    method: 'POST',
    status: 201,
    body: { url: 'http://' + backend.hostname, key: backend.key, name },
  });
}

test('publish in pool A -> switch to pool B -> run scheduled check -> switch back to pool A keeps status and association intact', async (t) => {
  const poolABackend = makePoolBackend('pool-a.test');
  const poolBBackend = makePoolBackend('pool-b.test');
  let now = 1_000_000;
  const { call, desk } = makeApp(t, { backends: [poolABackend, poolBBackend], clock: () => now });

  const poolA = await joinPool(call, poolABackend, 'A池');
  const poolB = await joinPool(call, poolBBackend, 'B池');
  assert.equal((await call('state')).currentPoolId, poolA.id);

  // 在 A 池发布商品
  const product = await call('personal/products', {
    method: 'POST',
    status: 201,
    body: {
      title: 'A池专用咖啡豆',
      description: '中深烘手冲咖啡豆 250g，支持附近配送。',
      category: '饮品',
      details: { priceCents: 6800, stock: 10, spacetime: futureSpacetime() },
    },
  });
  const publishedA = await call('publications', {
    method: 'POST',
    status: 201,
    body: { kind: 'products', id: product.id },
  });
  assert.equal(publishedA.poolId, poolA.id);
  assert.equal(publishedA.item.status, 'available');
  assert.equal(publishedA.item.publicationTaskId, publishedA.publicationId);
  assert.equal(publishedA.item.publications.length, 1);
  assert.equal(publishedA.item.publications[0].poolId, poolA.id);
  assert.equal(publishedA.item.publications[0].publicationId, publishedA.publicationId);
  assert.equal(publishedA.item.publications[0].status, 'active');

  // 切到 B 池：切池本身不得改变任何条目的发布状态
  await call('pools/' + poolB.id + '/select', { method: 'POST', body: {} });
  assert.equal((await call('state')).currentPoolId, poolB.id);
  const afterSwitch = desk.getPersonal('products', product.id);
  assert.equal(afterSwitch.status, 'available');
  assert.equal(afterSwitch.publicationTaskId, publishedA.publicationId);

  // 在 B 池状态下运行定时状态检查：不得用 B 池的 mine 判 A 池条目消失
  now += 35_000;
  desk.tick();
  await desk.stop();

  const afterCheck = desk.getPersonal('products', product.id);
  assert.equal(afterCheck.status, 'available');
  assert.equal(afterCheck.publicationTaskId, publishedA.publicationId);
  assert.equal(afterCheck.publications.length, 1);
  assert.equal(afterCheck.publications[0].poolId, poolA.id);
  assert.equal(afterCheck.publications[0].status, 'active');

  // 在 B 池时查询该发布状态，也应查到 A 池的真实开放状态
  const statusInB = await call('publications/' + publishedA.publicationId);
  assert.equal(statusInB.exists, true);
  assert.equal(statusInB.status, 'open');
  assert.equal(statusInB.poolId, poolA.id);

  // 即使 A 池暂时不可达，在 B 池运行状态检查也绝不能误清 A 池关联
  poolABackend.setOffline(true);
  now += 35_000;
  desk.tick();
  await desk.stop();
  assert.equal(desk.getPersonal('products', product.id).status, 'available');
  assert.equal(desk.getPersonal('products', product.id).publications[0].status, 'active');
  poolABackend.setOffline(false);

  // 切回 A 池，条目状态与关联完整
  await call('pools/' + poolA.id + '/select', { method: 'POST', body: {} });
  const backInA = desk.getPersonal('products', product.id);
  assert.equal(backInA.status, 'available');
  assert.equal(backInA.publicationTaskId, publishedA.publicationId);
  assert.equal(backInA.publications[0].poolId, poolA.id);
  assert.equal(backInA.publications[0].status, 'active');
});

test('same item published to multiple pools stays independent on withdraw, expiry, solved sync, and reconcile', async (t) => {
  const poolABackend = makePoolBackend('multi-a.test');
  const poolBBackend = makePoolBackend('multi-b.test');
  let now = 2_000_000;
  const { call, desk } = makeApp(t, { backends: [poolABackend, poolBBackend], clock: () => now });

  const poolA = await joinPool(call, poolABackend, '多池A');
  const poolB = await joinPool(call, poolBBackend, '多池B');

  const service = await call('personal/services', {
    method: 'POST',
    status: 201,
    body: {
      title: '上门安装路由器',
      description: '提供双频路由器调试与布线检测服务。',
      category: '网络',
      details: { priceCents: 12000, unit: '次', spacetime: futureSpacetime() },
    },
  });

  // 发布到 A 池
  const pubA = await call('publications', {
    method: 'POST',
    status: 201,
    body: { kind: 'services', id: service.id },
  });
  assert.equal(pubA.poolId, poolA.id);

  // 切到 B 池，同一条目再发布到 B 池
  await call('pools/' + poolB.id + '/select', { method: 'POST', body: {} });
  const pubB = await call('publications', {
    method: 'POST',
    status: 201,
    body: { kind: 'services', id: service.id },
  });
  assert.equal(pubB.poolId, poolB.id);
  assert.notEqual(pubB.publicationId, pubA.publicationId);

  const both = desk.getPersonal('services', service.id);
  assert.equal(both.status, 'available');
  assert.equal(both.publications.filter((entry) => entry.status === 'active').length, 2);
  assert.deepEqual(
    new Set(both.publications.map((entry) => `${entry.poolId}:${entry.publicationId}`)),
    new Set([`${poolA.id}:${pubA.publicationId}`, `${poolB.id}:${pubB.publicationId}`]),
  );

  // 跨池对账视图：两条发布均按各自所属池判定为 published
  const reconcileBoth = await call('pool-reconcile');
  assert.equal(reconcileBoth.connected, true);
  const entryA = reconcileBoth.entries.find((e) => e.publicationId === pubA.publicationId);
  const entryB = reconcileBoth.entries.find((e) => e.publicationId === pubB.publicationId);
  assert.equal(entryA.poolId, poolA.id);
  assert.equal(entryA.state, 'published');
  assert.equal(entryB.poolId, poolB.id);
  assert.equal(entryB.state, 'published');

  // 在 B 池撤回 B 的发布：A 池关联与条目已发布状态不受影响
  await call('exchange/publications/' + pubB.publicationId + '/withdraw', { method: 'POST', body: {} });
  const afterWithdrawB = desk.getPersonal('services', service.id);
  assert.equal(afterWithdrawB.status, 'available');
  assert.equal(afterWithdrawB.publicationTaskId, pubA.publicationId);
  const assocA = afterWithdrawB.publications.find((entry) => entry.poolId === poolA.id);
  const assocB = afterWithdrawB.publications.find((entry) => entry.poolId === poolB.id);
  assert.equal(assocA.status, 'active');
  assert.equal(assocB.status, 'closed');

  // 定时状态检查确认 B 已闭、A 仍活跃
  now += 35_000;
  desk.tick();
  await desk.stop();
  assert.equal(desk.getPersonal('services', service.id).status, 'available');
  assert.equal(desk.getPersonal('services', service.id).publicationTaskId, pubA.publicationId);

  // 当前在 B 池，但标记该条目已解决：应按所属池同步撤回 A 池的摘要（而不是错查 B 池）
  const solved = await call('personal/services/' + service.id + '/solved', {
    method: 'PATCH',
    body: { solved: true },
  });
  assert.equal(solved.solved, true);
  assert.equal(solved.poolSync, 'withdrawn');
  const mineA = await desk.poolPluginFor(poolA.id).myPublications();
  assert.equal(mineA.items.find((entry) => entry.id === pubA.publicationId).status, 'withdrawn');
  const afterSolved = desk.getPersonal('services', service.id);
  assert.equal(afterSolved.publications.find((entry) => entry.poolId === poolA.id).status, 'closed');
  assert.equal(afterSolved.publicationTaskId, undefined);
});

test('multi-pool solved sync withdraws open summaries from every pool', async (t) => {
  const poolABackend = makePoolBackend('solve-a.test');
  const poolBBackend = makePoolBackend('solve-b.test');
  const { call, desk } = makeApp(t, { backends: [poolABackend, poolBBackend] });

  const poolA = await joinPool(call, poolABackend, '解决池A');
  const poolB = await joinPool(call, poolBBackend, '解决池B');

  const need = await call('personal/needs', {
    method: 'POST',
    status: 201,
    body: {
      title: '找人修水龙头',
      description: '厨房水龙头漏水，周末上门维修。',
      category: '维修',
      details: { budgetCents: 15000, spacetime: futureSpacetime() },
    },
  });

  const pubA = await call('publications', { method: 'POST', status: 201, body: { kind: 'needs', id: need.id } });
  await call('pools/' + poolB.id + '/select', { method: 'POST', body: {} });
  const pubB = await call('publications', { method: 'POST', status: 201, body: { kind: 'needs', id: need.id } });

  const solved = await call('personal/needs/' + need.id + '/solved', { method: 'PATCH', body: { solved: true } });
  assert.equal(solved.solved, true);
  assert.equal(solved.poolSync, 'withdrawn');
  assert.equal(solved.poolSyncDetails.length, 2);

  const mineA = await desk.poolPluginFor(poolA.id).myPublications();
  const mineB = await desk.poolPluginFor(poolB.id).myPublications();
  assert.equal(mineA.items.find((entry) => entry.id === pubA.publicationId).status, 'withdrawn');
  assert.equal(mineB.items.find((entry) => entry.id === pubB.publicationId).status, 'withdrawn');
});

test('legacy publication migration: pending_verification is never cleared, inferable poolId is backfilled, and migration is idempotent', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-legacy-mig-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'desk.sqlite');
  const secretKey = randomBytes(32);

  const poolABackend = makePoolBackend('legacy-a.test');
  const poolBBackend = makePoolBackend('legacy-b.test');
  const request = routedRequest([poolABackend, poolBBackend]);
  let now = 3_000_000;

  // 1) 准备一个已加入双池、且在 A 池发布过的旧格式库，然后抹掉 personal_publications 表模拟升级前历史数据
  const initialStore = createStore(dbPath, secretKey);
  const initialDesk = new Desk(initialStore, { request, clock: () => now, desiredStatePath: join(dir, 'desired.json') });
  const poolA = await initialDesk.savePool({ url: 'http://legacy-a.test', key: poolABackend.key, name: '旧池A' });
  const poolB = await initialDesk.savePool({ url: 'http://legacy-b.test', key: poolBBackend.key, name: '旧池B' });

  // 条目 1：真实发在 A 池，后续可经 mine 推断补齐 poolId
  const inferable = initialDesk.savePersonal('products', {
    title: '可推断归属的旧商品',
    description: '升级前发布在 A 池的旧商品。',
    details: { priceCents: 2500, stock: 3, spacetime: futureSpacetime() },
  });
  const publishedInferable = await (await import('../personal-agent/server/modules/publications/index.js'))
    .publishPersonal(initialDesk, initialDesk.tasks, { kind: 'products', id: inferable.id });

  // 条目 2：历史 UUID 发布，不在 A/B 任一池的 mine 中（例如旧池已删除），应保持待核对不误清
  const orphanPubId = randomUUID();
  const orphan = initialDesk.savePersonal('services', {
    title: '未知旧池的服务',
    description: '升级前发布的旧服务，所属池已不可查。',
    details: { priceCents: 8000, unit: '次', spacetime: futureSpacetime() },
  });
  initialStore.finishPersonalPublication(orphan, 'available', now, orphanPubId);
  await initialDesk.stop();
  initialStore.close();

  // 模拟旧库：删掉 personal_publications 表，保留 personal_items 中的 publicationTaskId
  const rawDb = new DatabaseSync(dbPath);
  rawDb.exec('DROP TABLE personal_publications');
  rawDb.close();

  // 2) 重新打开数据库：启动迁移自动把无 poolId 的旧 v2 关联标记为 pending_verification
  const upgradedStore = createStore(dbPath, secretKey);
  const upgradedDesk = new Desk(upgradedStore, { request, clock: () => now, desiredStatePath: join(dir, 'desired.json') });
  t.after(async () => {
    await upgradedDesk.stop();
    upgradedStore.close();
  });

  const beforeInferOrphan = upgradedStore.personalItem('services', orphan.id);
  assert.equal(beforeInferOrphan.status, 'available');
  assert.equal(beforeInferOrphan.publicationTaskId, orphanPubId);
  assert.equal(beforeInferOrphan.publications.length, 1);
  assert.equal(beforeInferOrphan.publications[0].poolId, null);
  assert.equal(beforeInferOrphan.publications[0].status, 'pending_verification');

  const beforeInferKnown = upgradedStore.personalItem('products', inferable.id);
  assert.equal(beforeInferKnown.publications[0].poolId, null);
  assert.equal(beforeInferKnown.publications[0].status, 'pending_verification');

  // 切到 B 池并运行定时状态检查：
  // - inferable 能在 A 池 mine 中找到 -> 补齐 poolId = poolA.id、状态 active
  // - orphan 在 A/B 均找不到 -> 保持 pending_verification、不得清关联、不得回落草稿
  upgradedDesk.selectPool(poolB.id);
  now += 35_000;
  upgradedDesk.tick();
  await upgradedDesk.stop();

  const afterInferKnown = upgradedStore.personalItem('products', inferable.id);
  assert.equal(afterInferKnown.status, 'available');
  assert.equal(afterInferKnown.publications.length, 1);
  assert.equal(afterInferKnown.publications[0].poolId, poolA.id);
  assert.equal(afterInferKnown.publications[0].publicationId, publishedInferable.publicationId);
  assert.equal(afterInferKnown.publications[0].status, 'active');

  const afterInferOrphan = upgradedStore.personalItem('services', orphan.id);
  assert.equal(afterInferOrphan.status, 'available');
  assert.equal(afterInferOrphan.publicationTaskId, orphanPubId);
  assert.equal(afterInferOrphan.publications.length, 1);
  assert.equal(afterInferOrphan.publications[0].poolId, null);
  assert.equal(afterInferOrphan.publications[0].status, 'pending_verification');

  // 对账视图中 orphan 标为 pending_verification，绝不误判 missing
  const reconcile = await upgradedDesk.poolReconcile();
  const orphanEntry = reconcile.entries.find((e) => e.publicationId === orphanPubId);
  assert.equal(orphanEntry.state, 'pending_verification');
  assert.equal(orphanEntry.poolStatus, 'unknown');

  // 3) 幂等性：重复运行迁移与状态检查，结果完全一致、不产生重复关联行
  const snapshotBefore = upgradedStore.personalPublications();
  const repeat1 = await upgradedDesk.migrateLegacyPublications();
  const repeat2 = await upgradedDesk.migrateLegacyPublications();
  assert.equal(repeat1.migrated, 0);
  assert.equal(repeat1.inferred, 0);
  assert.equal(repeat1.pending, 1);
  assert.equal(repeat2.migrated, 0);
  assert.equal(repeat2.inferred, 0);
  assert.equal(repeat2.pending, 1);
  assert.deepEqual(upgradedStore.personalPublications(), snapshotBefore);

  // 4) 单池推断：仅有一个已加入池时，无 poolId 的待核对关联自动补齐为该池 poolId
  upgradedDesk.deletePool(poolB.id);
  const singleInfer = await upgradedDesk.migrateLegacyPublications();
  assert.equal(singleInfer.inferred, 1);
  assert.equal(singleInfer.pending, 0);
  const inferredBySinglePool = upgradedStore.personalItem('services', orphan.id);
  assert.equal(inferredBySinglePool.publications[0].poolId, poolA.id);
  assert.equal(inferredBySinglePool.publications[0].status, 'active');
  // 再次运行迁移仍然幂等
  const afterSingle = upgradedStore.personalPublications();
  const repeat3 = await upgradedDesk.migrateLegacyPublications();
  assert.equal(repeat3.migrated, 0);
  assert.equal(repeat3.inferred, 0);
  assert.deepEqual(upgradedStore.personalPublications(), afterSingle);
});

test('reconcile view groups desired entries by poolId and never judges other pools using current pool mine', async (t) => {
  const poolABackend = makePoolBackend('rec-a.test');
  const poolBBackend = makePoolBackend('rec-b.test');
  const { call, dir } = makeApp(t, { backends: [poolABackend, poolBBackend] });

  const poolA = await joinPool(call, poolABackend, '对账池A');
  const poolB = await joinPool(call, poolBBackend, '对账池B');

  const pubA = await call('publications', {
    method: 'POST',
    status: 201,
    body: {
      kind: 'products',
      id: (await call('personal/products', {
        method: 'POST',
        status: 201,
        body: {
          title: '对账A商品',
          description: '挂在 A 池的对账商品。',
          details: { priceCents: 1990, stock: 5, spacetime: futureSpacetime() },
        },
      })).id,
    },
  });

  // 写入跨池期望清单：包含 A 池（已发布）、未知旧池（未连接）、无 poolId（待核对）
  writeFileSync(join(dir, 'pool-desired-state.json'), JSON.stringify({
    version: 1,
    publications: [
      { localId: 'loc-a', poolId: poolA.id, publicationId: pubA.publicationId, solved: false, summary: { title: '对账A商品', kind: 'products' } },
      { localId: 'loc-off', poolId: 'removed-pool-id', publicationId: randomUUID(), solved: false, summary: { title: '已移除池的条目', kind: 'needs' } },
      { localId: 'loc-legacy', publicationId: randomUUID(), solved: false, summary: { title: '无池归属旧条目', kind: 'services' } },
    ],
    invites: [],
  }));

  // 切到 B 池再查对账视图
  await call('pools/' + poolB.id + '/select', { method: 'POST', body: {} });
  const result = await call('pool-reconcile');
  assert.equal(result.connected, true);
  assert.equal(result.currentPoolId, poolB.id);

  const byTitle = new Map(result.entries.map((entry) => [entry.title, entry]));
  assert.equal(byTitle.get('对账A商品').state, 'published');
  assert.equal(byTitle.get('对账A商品').poolId, poolA.id);
  assert.equal(byTitle.get('已移除池的条目').state, 'unverified');
  assert.equal(byTitle.get('已移除池的条目').poolStatus, 'unconnected');
  assert.equal(byTitle.get('无池归属旧条目').state, 'pending_verification');
  assert.equal(byTitle.get('无池归属旧条目').poolStatus, 'unknown');
});
