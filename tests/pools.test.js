import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const host = 'http://127.0.0.1:4173';
const token = () => randomBytes(32).toString('hex');
const spacetime = {
  startsAt: Date.UTC(2028, 0, 1, 1), endsAt: Date.UTC(2028, 0, 1, 3), timezone: 'Asia/Shanghai', flexibilityMinutes: 15,
  location: {
    mode: 'onsite', latitude: 30.274741, longitude: 120.147823, precisionMeters: 20_000,
    regionCode: '330106', label: '文三路一带', radiusKm: 5,
  },
};

function memoryTasks() {
  const items = new Map();
  return { items, tasks: new Tasks({
    async ping() {},
    async update(operation, id, [body, , duration]) {
      assert.equal(operation, 'submit');
      const saved = items.get(id);
      if (saved) return { code: 'exists', value: JSON.stringify(saved), now: 1000 };
      const task = { ...JSON.parse(body), createdAt: 1000, expiresAt: 1000 + Number(duration) };
      items.set(id, task);
      return { code: 'created', value: JSON.stringify(task), now: 1000 };
    },
    async find(id) { return { task: items.get(id), now: 1000 }; },
    async list() { return { tasks: [...items.values()], now: 1000 }; },
  }) };
}

function backend(hostname) {
  const key = token();
  const { tasks, items } = memoryTasks();
  const send = jsonRequest(createExchangeServer(createExchangeStore(':memory:'), tasks, key));
  return { hostname, key, tasks, items, send };
}

// 按主机名把探活/池客户端请求分发给各自的后台，模拟多个真实共享池。
function routedRequest(backends) {
  return (target, options) => {
    const url = new URL(target);
    const backend = backends.find((item) => item.hostname === url.host);
    if (!backend) throw new Error('unknown pool host');
    return backend.send('http://' + url.host + url.pathname + url.search, options);
  };
}

function app(t, { request, exchange, env = {}, tasks, clientName, clock } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { request, exchange, env, tasks, clientName, clock, desiredStatePath: tempDesiredStatePath(t) });
  const server = createHttpServer(desk, { tasks: tasks && { service: tasks, token: token() } });
  const send = jsonRequest(server);
  t.after(async () => {
    await desk.stop();
    store.close();
  });

  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const result = await send(host + '/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await result.json();
    assert.equal(result.status, status, method + ' ' + path + ' returned ' + result.status + ' ' + (data.error ?? ''));
    return data;
  }

  return { store, desk, call };
}

async function createProduct(call, title) {
  return call('personal/products', {
    method: 'POST',
    status: 201,
    body: { title, description: '用于验证手动池子的商品', details: { priceCents: 1200, stock: 1, spacetime } },
  });
}

test('rejects invalid pool urls before saving', async (t) => {
  const { call, store } = app(t, { request: async () => Response.json({ ok: true, version: '1.0.0' }) });
  for (const url of [
    'ftp://pool.test', 'http://user:pass@pool.test', 'http://pool.test/?token=1',
    'http://pool.test/#fragment', 'not-a-url', '',
  ]) {
    await call('pools', { method: 'POST', body: { url }, status: 400 });
  }
  assert.equal(store.appSetting('pools'), null);
});

test('adds pools with a credential-free health probe and keeps unreachable pools unverified', async (t) => {
  let probeOptions;
  const request = async (target, options) => {
    probeOptions = options;
    const url = new URL(target);
    if (url.host === 'up.test') return Response.json({ ok: true, version: '1.2.3', gridMeters: 500 });
    throw new Error('offline');
  };
  const { call } = app(t, { request });

  const up = await call('pools', { method: 'POST', status: 201, body: { url: 'http://up.test' } });
  assert.equal(up.verified, true);
  assert.equal(up.health.version, '1.2.3');
  assert.equal(up.health.gridMeters, 500);
  assert.equal(up.hasKey, false);
  assert.equal(up.name, 'up.test');
  assert.equal(up.visibility, 'unlisted');
  assert.equal(up.access, 'open');
  assert.equal(up.isCurrent, true);
  assert.equal(probeOptions.redirect, 'error');
  assert.equal(probeOptions.headers, undefined);

  const down = await call('pools', { method: 'POST', status: 201, body: { url: 'http://down.test' } });
  assert.equal(down.verified, false);
  assert.match(down.health.error, /无法连接/);

  const probed = await call('pools/probe', { method: 'POST', body: { url: 'http://up.test' } });
  assert.equal(probed.reachable, true);
  assert.equal(probed.version, '1.2.3');
  const failed = await call('pools/probe', { method: 'POST', body: { url: 'http://down.test' } });
  assert.equal(failed.reachable, false);

  const listed = await call('pools');
  assert.equal(listed.pools.length, 2);
  assert.equal(listed.currentPoolId, up.id);
});

test('encrypts exchange keys and per-pool client tokens without echoing them', async (t) => {
  const { call, store } = app(t, {
    request: async () => Response.json({ ok: true, version: '1.0.0', gridMeters: 500 }),
  });
  const key = token();
  const added = await call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  assert.equal(added.hasKey, true);
  assert.equal(added.key, undefined);
  assert.equal(added.keyCipher, undefined);
  assert.equal(added.tokenCipher, undefined);
  assert.ok(!JSON.stringify(added).includes(key));

  const raw = store.appSetting('pools');
  assert.ok(!raw.includes(key));
  const [stored] = JSON.parse(raw);
  assert.equal(stored.key, undefined);
  assert.notEqual(stored.keyCipher, key);
  assert.equal(store.decryptSecret(stored.keyCipher), key);
  const clientToken = store.decryptSecret(stored.tokenCipher);
  assert.match(clientToken, /^[a-f0-9]{64}$/);
  assert.notEqual(clientToken, key);
  assert.ok(!raw.includes(clientToken));

  const listed = await call('pools');
  assert.equal(listed.pools[0].hasKey, true);
  assert.ok(!JSON.stringify(listed).includes(key));
  assert.ok(!JSON.stringify(listed).includes(clientToken));
});

test('keeps the saved key when editing with a blank key and clears it explicitly', async (t) => {
  const { call, store } = app(t, {
    request: async () => Response.json({ ok: true, version: '1.0.0' }),
  });
  const key = token();
  const added = await call('pools', { method: 'POST', status: 201, body: { url: 'http://pool.test', key } });
  const keyCipher = JSON.parse(store.appSetting('pools'))[0].keyCipher;

  const retained = await call('pools/' + added.id, {
    method: 'PUT',
    body: { url: 'http://pool.test', name: '保留密钥', key: '', visibility: 'private', access: 'invite' },
  });
  assert.equal(retained.hasKey, true);
  assert.equal(retained.name, '保留密钥');
  assert.equal(retained.visibility, 'private');
  assert.equal(retained.access, 'invite');
  assert.equal(JSON.parse(store.appSetting('pools'))[0].keyCipher, keyCipher);

  const cleared = await call('pools/' + added.id, {
    method: 'PUT', body: { url: 'http://pool.test', key: '', clearKey: true },
  });
  assert.equal(cleared.hasKey, false);
  assert.equal(JSON.parse(store.appSetting('pools'))[0].keyCipher, '');

  await call('pools', { method: 'POST', body: { url: 'http://pool.test', key: 'not-hex' }, status: 400 });
});

test('switches the current pool so publishing and searching use the new pool', async (t) => {
  const first = backend('a.test');
  const second = backend('b.test');
  const { call } = app(t, { request: routedRequest([first, second]) });

  const poolA = await call('pools', {
    method: 'POST', status: 201, body: { url: 'http://a.test', key: first.key },
  });
  const poolB = await call('pools', {
    method: 'POST', status: 201, body: { url: 'http://b.test', key: second.key },
  });
  assert.equal((await call('state')).currentPoolId, poolA.id);

  const firstItem = await createProduct(call, 'A 池商品');
  const publishedA = await call('publications', {
    method: 'POST', status: 201, body: { kind: 'products', id: firstItem.id },
  });
  assert.match(publishedA.publicationId, /^[0-9a-f-]{36}$/);
  const foundA = await call('exchange/publications?q=' + encodeURIComponent('A 池商品'));
  assert.equal(foundA.items.length, 1);

  const selected = await call('pools/' + poolB.id + '/select', { method: 'POST', body: {} });
  assert.equal(selected.currentPoolId, poolB.id);
  const state = await call('state');
  assert.equal(state.currentPoolId, poolB.id);
  assert.equal(state.exchangeEnabled, true);

  const missingInB = await call('exchange/publications?q=' + encodeURIComponent('A 池商品'));
  assert.equal(missingInB.items.length, 0);

  const secondItem = await createProduct(call, 'B 池商品');
  const publishedB = await call('publications', {
    method: 'POST', status: 201, body: { kind: 'products', id: secondItem.id },
  });
  assert.match(publishedB.publicationId, /^[0-9a-f-]{36}$/);
  const foundB = await call('exchange/publications?q=' + encodeURIComponent('B 池商品'));
  assert.equal(foundB.items.length, 1);
  assert.equal(foundB.items[0].id, publishedB.publicationId);
});

test('deletes pools and moves the current pool to the first remaining one', async (t) => {
  const { call } = app(t, {
    request: async () => Response.json({ ok: true, version: '1.0.0' }),
  });
  const first = await call('pools', { method: 'POST', status: 201, body: { url: 'http://a.test' } });
  const second = await call('pools', { method: 'POST', status: 201, body: { url: 'http://b.test' } });
  assert.equal((await call('state')).currentPoolId, first.id);

  const afterFirst = await call('pools/' + first.id, { method: 'DELETE' });
  assert.equal(afterFirst.currentPoolId, second.id);
  assert.deepEqual(afterFirst.pools.map((pool) => pool.id), [second.id]);

  const empty = await call('pools/' + second.id, { method: 'DELETE' });
  assert.equal(empty.currentPoolId, null);
  assert.deepEqual(empty.pools, []);
  assert.equal((await call('state')).exchangeEnabled, false);

  await call('pools/' + second.id, { method: 'DELETE', status: 404 });
});

test('falls back to the environment pool and refuses to connect without a key', async (t) => {
  const exchange = {
    tasks: { async publicationStatus() { return {}; } },
    session() {
      return { enabled: true, self: { id: 'env-client', name: '环境池客户端' } };
    },
  };
  const { call } = app(t, {
    exchange,
    request: async () => Response.json({ ok: true, version: '1.0.0' }),
  });

  assert.equal((await call('state')).exchangeEnabled, true);
  assert.equal((await call('state')).currentPoolId, null);
  const session = await call('exchange');
  assert.equal(session.enabled, true);
  assert.equal(session.self.name, '环境池客户端');

  const pool = await call('pools', {
    method: 'POST', status: 201, body: { url: 'http://no-key.test' },
  });
  assert.equal(pool.hasKey, false);
  assert.equal(pool.verified, true);
  const state = await call('state');
  assert.equal(state.currentPoolId, pool.id);
  assert.equal(state.exchangeEnabled, false);
  assert.deepEqual(await call('exchange'), { enabled: false });
  await call('exchange/contacts', {
    method: 'POST', status: 503, body: { publicationId: 'x', message: 'x' },
  });

  await call('pools/' + pool.id, { method: 'DELETE' });
  assert.equal((await call('state')).exchangeEnabled, true);
});

test('adds a manually entered pool through the personal API, publishes, searches and deletes it', async (t) => {
  const shared = backend('shared.test');
  const { call } = app(t, {
    request: routedRequest([shared]),
    env: { AGENT_DESK_CLIENT_NAME: '测试工作站' },
  });

  const added = await call('pools', {
    method: 'POST', status: 201,
    body: { url: 'http://shared.test', key: shared.key, visibility: 'private', access: 'invite' },
  });
  assert.equal(added.verified, true);
  assert.equal(added.health.version, '1.0.0');
  assert.equal(added.visibility, 'private');
  assert.equal((await call('state')).exchangeEnabled, true);
  assert.equal((await call('exchange')).self.name, '测试工作站');

  const item = await createProduct(call, '手动池子 E2E ' + randomUUID().slice(0, 8));
  const published = await call('publications', {
    method: 'POST', status: 201, body: { kind: 'products', id: item.id },
  });
  assert.match(published.publicationId, /^[0-9a-f-]{36}$/);

  const found = await call('exchange/publications?q=' + encodeURIComponent(item.title));
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].id, published.publicationId);

  const removed = await call('pools/' + added.id, { method: 'DELETE' });
  assert.equal(removed.currentPoolId, null);
  assert.equal((await call('state')).exchangeEnabled, false);
  await call('exchange/publications', { status: 503 });
});

test('re-probes stale pool health on GET /api/pools and skips fresh pools', async (t) => {
  let now = 1_000_000;
  let healthy = false;
  const probedHosts = [];
  const request = async (target) => {
    const url = new URL(target);
    probedHosts.push(url.host);
    if (url.host === 'recover.test') {
      return healthy
        ? Response.json({ ok: true, version: '2.0.0', gridMeters: 500 })
        : new Response('Forbidden', { status: 403 });
    }
    if (url.host === 'down.test') {
      return new Response('Forbidden', { status: 403 });
    }
    return Response.json({ ok: true, version: '1.0.0' });
  };
  const { call, store } = app(t, { request, clock: () => now });

  // 首次保存时 recover.test 返回 403，记录为未验证。
  const added = await call('pools', { method: 'POST', status: 201, body: { url: 'http://recover.test' } });
  const down = await call('pools', { method: 'POST', status: 201, body: { url: 'http://down.test' } });
  assert.equal(added.verified, false);
  assert.match(added.health.error, /403/);
  assert.equal(down.verified, false);
  probedHosts.length = 0;

  // 60 秒内 health 新鲜：GET /api/pools 不发探活请求。
  healthy = true;
  now += 30_000;
  const freshList = await call('pools');
  assert.deepEqual(probedHosts, []);
  assert.equal(freshList.pools.find((p) => p.id === added.id).verified, false);

  // 超过 60 秒后：GET /api/pools 并行复探并写回存储；恢复的池子变为 verified=true，
  // 仍失败的池子也更新 checkedAt，避免下次列表继续打超时。
  now += 31_000;
  const refreshed = await call('pools');
  assert.deepEqual([...probedHosts].sort(), ['down.test', 'recover.test']);
  const recoveredPool = refreshed.pools.find((p) => p.id === added.id);
  const stillDownPool = refreshed.pools.find((p) => p.id === down.id);
  assert.equal(recoveredPool.verified, true);
  assert.equal(recoveredPool.health.version, '2.0.0');
  assert.equal(recoveredPool.health.checkedAt, now);
  assert.equal(stillDownPool.verified, false);
  assert.equal(stillDownPool.health.checkedAt, now);

  // 存储已同步更新。
  const stored = JSON.parse(store.appSetting('pools'));
  const storedRecovered = stored.find((p) => p.id === added.id);
  assert.equal(storedRecovered.verified, true);
  assert.equal(storedRecovered.health.checkedAt, now);
  assert.equal(stored.find((p) => p.id === down.id).health.checkedAt, now);

  // 复探后 60 秒内再次 GET /api/pools 不再发探活请求（含失败池子）。
  probedHosts.length = 0;
  now += 10_000;
  await call('pools');
  assert.deepEqual(probedHosts, []);
});
