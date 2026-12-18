import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createExchangeClient } from '../personal-agent/server/modules/exchange/index.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { haversineKm, publicLocation } from '@wifree/shared/spacetime.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { jsonRequest } from './helpers/json-request.js';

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

const token = () => randomBytes(32).toString('hex');
const hub = 'http://shared.test';

function localClient(t, request, key, name) {
  const exchange = createExchangeClient({ url: hub, key, token: token(), name }, request);
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { tasks: exchange.tasks, exchange, request: async () => assert.fail('Called a model') });
  const apiToken = token();
  const send = jsonRequest(createHttpServer(desk, { tasks: { token: apiToken, service: exchange.tasks }, exchange }));
  t.after(async () => { await desk.stop(); store.close(); });
  const agent = desk.saveAgent({ name });
  async function call(path, body, status = 200, headers = {}) {
    const result = await send('http://127.0.0.1/api/' + path, {
      method: body == null ? 'GET' : 'POST',
      headers: body == null ? headers : { ...headers, 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    });
    const data = await result.json();
    assert.ok([status].flat().includes(result.status), path + ' returned ' + result.status + ' ' + (data.error ?? ''));
    return data;
  }
  async function chat(prompt) {
    const result = await call('agents/' + agent.id + '/run', { prompt, chat: true }, 202);
    await desk.stop();
    return call('runs/' + result.id);
  }
  return { call, chat, apiToken };
}

test('connects independent Agent Desk clients through shared publications and publisher consent', async (t) => {
  const key = token();
  const { tasks, items } = memoryTasks();
  const store = createExchangeStore(':memory:', () => 1000);
  const request = jsonRequest(createExchangeServer(store, tasks, key));
  t.after(() => store.close());
  const a = localClient(t, request, key, '发布者 A');
  const b = localClient(t, request, key, '买家 B');
  const c = localClient(t, request, key, '买家 C');
  assert.equal((await request(hub + '/api/exchange')).status, 401);
  const mismatched = createExchangeClient({ url: hub, key: token(), token: token(), name: '陌生客户端' }, request);
  await assert.rejects(mismatched.session(), { status: 401 });

  const identityA = (await a.call('exchange')).self;
  const identityB = (await b.call('exchange')).self;
  assert.notEqual(identityA.id, identityB.id);
  assert.equal(identityB.name, '买家 B');
  const input = { kind: 'products', id: randomUUID(), item: { title: '旧书', description: '自取', details: { spacetime } } };
  const published = await a.call('publications', input, 201);
  assert.deepEqual(published.task.publisher, identityA);
  assert.equal((await a.call('publications', input)).publicationId, published.publicationId);
  const separate = await b.call('publications', input, 201);
  assert.notEqual(separate.publicationId, published.publicationId);
  await b.call('tasks', { requestId: 'private-record', title: '其它任务', content: '说明', ttlSeconds: 30 }, 201,
    { Authorization: 'Bearer ' + b.apiToken });
  const { items: shared } = await b.call('exchange/publications?q=' + encodeURIComponent('旧书'));
  assert.equal(shared.length, 2);
  assert.equal((await b.call('exchange/publications')).items.length, 2);
  assert.match((await b.chat('查找发布 旧书')).output, new RegExp(published.publicationId));
  assert.equal((await b.call('publications/' + published.publicationId)).status, 'active');
  await a.call('exchange/contacts', { publicationId: published.publicationId, message: '自己的发布' }, 409);

  const inviteBody = { publicationId: published.publicationId, message: '还可以自取吗？' };
  const [first, replay] = await Promise.all([
    b.call('exchange/contacts', inviteBody, [200, 201]),
    b.call('exchange/contacts', inviteBody, [200, 201]),
  ]);
  assert.notEqual(first.created, replay.created);
  assert.equal(replay.contact.id, first.contact.id);
  assert.equal(first.contact.message, inviteBody.message);
  const contact = 'exchange/contacts/' + first.contact.id;
  const message = { message: '约个时间。', clientMessageId: 'initial-message' };
  await b.call(contact + '/accept', {}, 403);
  await a.call(contact + '/messages', message, 409);
  await b.call(contact + '/messages', message, 409);
  await c.call(contact, null, 404);
  await c.call(contact + '/accept', {}, 404);
  await c.call(contact + '/messages', null, 404);
  await c.call(contact + '/messages', message, 404);

  const requested = await c.chat('发起联系 ' + published.publicationId + ' 我排下一位。');
  assert.match(requested.output, /等待发布者同意/);
  const [firstInQueue, secondInQueue] = await a.call('exchange/contacts');
  assert.equal(firstInQueue.id, first.contact.id);
  assert.equal(secondInQueue.requester.name, '买家 C');
  assert.match((await a.chat('查看对接')).output, /待发布者同意/);

  items.clear();
  assert.equal((await b.call('publications/' + published.publicationId)).exists, false);
  assert.equal((await b.call('exchange/contacts', inviteBody)).contact.id, first.contact.id);
  assert.match((await a.chat('同意联系 ' + first.contact.id)).output, /已同意与 买家 B/);
  const accepted = await b.call(contact);
  assert.equal(accepted.acceptedAt, 1000);
  assert.equal((await a.call(contact + '/accept', {})).acceptedAt, accepted.acceptedAt);
  assert.equal((await c.call('exchange/contacts'))[0].acceptedAt, null);
  const sent = await b.call(contact + '/messages', message, 201);
  assert.equal((await b.call(contact + '/messages', message)).message.id, sent.message.id);
  await b.call(contact + '/messages', { ...message, message: '另一条消息' }, 409);
  assert.match((await a.chat('发送对接消息 ' + first.contact.id + ' 周末见。')).output, /消息已发送/);
  const page = await b.call(contact + '/messages');
  assert.deepEqual(page.items.map(({ message }) => message), ['约个时间。', '周末见。']);
  assert.equal((await b.call(contact + '/messages?after=' + sent.message.id)).items[0].senderId, identityA.id);
  await b.call(contact + '/messages?after=-1', null, 400);
  assert.match((await b.chat('查看对接 ' + first.contact.id)).output, /周末见/);
});

test('redacts all task views while keeping coordinate edits and publication retries distinct', async (t) => {
  const key = token();
  const { tasks, items } = memoryTasks();
  const request = jsonRequest(createExchangeServer(null, tasks, key));
  const local = localClient(t, request, key, '发布者');
  const peer = createExchangeClient({ url: hub, key, token: token(), name: '另一客户端' }, request);
  const input = { kind: 'needs', id: randomUUID(), item: { title: '上门调试', details: { spacetime } } };

  const first = await local.call('publications', input, 201);
  const { location } = spacetime;
  const exposedLocation = ({ publication }) => publication.item.details.spacetime.location;
  const coarse = publicLocation(location);
  assert.notEqual(coarse.latitude, location.latitude);
  assert.notEqual(coarse.longitude, location.longitude);
  assert.deepEqual(first.item.details.spacetime.location, location);
  assert.deepEqual(exposedLocation(first.task), coarse);
  assert.match(first.task.content, /Asia\/Shanghai[\s\S]*文三路一带 · 区域 330106/);
  assert.ok(!first.task.content.includes(String(location.latitude)) && !first.task.content.includes(String(location.longitude)));
  assert.deepEqual(exposedLocation(await peer.tasks.find(first.publicationId)), coarse);
  assert.deepEqual(exposedLocation((await peer.tasks.list(new URLSearchParams())).items[0]), coarse);
  const listing = await local.call('exchange/publications?kind=needs&region=3301');
  assert.deepEqual(exposedLocation(listing.items[0]), coarse);

  assert.equal((await local.call('publications', input)).publicationId, first.publicationId);
  assert.equal(items.size, 1);
  const changedLocation = { ...location, latitude: location.latitude + 0.000001 };
  const updated = { ...input, item: { ...input.item, details: { spacetime: { ...spacetime, location: changedLocation } } } };
  const second = await local.call('publications', updated, 201);
  assert.notEqual(second.publicationId, first.publicationId);
  assert.deepEqual(exposedLocation(second.task), coarse);
  const stored = (id) => JSON.parse(items.get(id).publicationJson).item.details.spacetime.location;
  assert.deepEqual(stored(first.publicationId), location);
  assert.deepEqual(stored(second.publicationId), changedLocation);
  assert.equal((await local.call('publications', updated)).publicationId, second.publicationId);
  assert.equal(items.size, 2);
});

test('rejects shared publications from old clients without a valid spacetime tag', async () => {
  const key = token();
  const { tasks, items } = memoryTasks();
  const request = jsonRequest(createExchangeServer(null, tasks, key));
  const client = createExchangeClient({ url: hub, key, token: token(), name: '旧客户端' }, request);
  const input = { requestId: 'legacy-client', title: '无效发布', content: '说明', ttlSeconds: 30 };
  for (const tag of [undefined, null, { ...spacetime, timezone: 'Invalid/TZ' }, { ...spacetime, location: { mode: 'onsite' } }]) {
    const publication = { kind: 'services', id: randomUUID(), item: { title: input.title, details: { spacetime: tag } } };
    await assert.rejects(client.tasks.submit(input, publication), { status: 400, message: /补全具体时间和地点/ });
  }
  assert.equal(items.size, 0);
});

test('combines kind, flexible time, raw distance and region before paging and skips legacy records only for match filters', async () => {
  const key = token();
  const { tasks } = memoryTasks();
  const request = jsonRequest(createExchangeServer(null, tasks, key));
  const client = createExchangeClient({ url: hub, key, token: token(), name: '发布者' }, request);
  const { self } = await client.session();
  const input = (title) => ({ requestId: title, title, content: '匹配筛选', ttlSeconds: 30 });
  const publication = (kind, title, details) => ({ kind, id: randomUUID(), item: { title, details } });
  const submit = async (title, kind = 'services', tag = spacetime) => (
    await client.tasks.submit(input(title), publication(kind, title, { spacetime: tag }))
  ).task;

  const { location, endsAt } = spacetime;
  const match = await submit('合适的服务');
  await submit('另一种类型', 'products');
  await submit('没有时间交集', 'services', { ...spacetime, flexibilityMinutes: 0 });
  await submit('超出查询半径', 'services', { ...spacetime, location: { ...location, latitude: location.latitude + 0.01 } });
  await submit('超出发布半径', 'services', {
    ...spacetime, location: { ...location, latitude: location.latitude + 0.004, radiusKm: 0.1 },
  });
  await submit('不同区域', 'services', { ...spacetime, location: { ...location, regionCode: '310101' } });
  await submit('没有坐标', 'services', { ...spacetime, location: { mode: 'online', regionCode: location.regionCode } });
  const legacy = (await tasks.submit(input('存量服务'), publication('services', '存量服务', {}), self)).task;

  const criteria = {
    kind: 'services', from: endsAt + 10 * 60_000, to: endsAt + 12 * 60_000,
    lat: location.latitude, lng: location.longitude, radiusKm: 1, region: '3301',
  };
  const result = await client.publications(new URLSearchParams({ ...criteria, limit: 1 }));
  assert.deepEqual(result.items.map(({ id }) => id), [match.id]);
  assert.equal(result.nextCursor, null);
  const coarse = result.items[0].publication.item.details.spacetime.location;
  assert.ok(haversineKm(location.latitude, location.longitude, coarse.latitude, coarse.longitude) > criteria.radiusKm);

  const list = async (params) => (await client.publications(new URLSearchParams(params))).items.map(({ id }) => id);
  assert.equal((await list()).length, 8);
  assert.deepEqual(await list({ q: '存量' }), [legacy.id]);
  assert.equal((await list({ kind: 'services' })).length, 6);
  assert.ok(!(await list({ kind: 'services' })).includes(legacy.id));
  assert.deepEqual(await list({ from: endsAt + 16 * 60_000 }), []);
  assert.deepEqual(await list({ to: spacetime.startsAt - 16 * 60_000 }), []);

  for (const query of [
    'kind=', 'kind=notes', 'kind=services&kind=products', 'from=1.5', 'to=NaN', 'from=8640000000000001', 'from=11&to=10',
    'lat=30', 'radiusKm=5', 'lat=91&lng=120&radiusKm=5', 'lat=30&lng=-181&radiusKm=5', 'lat=30&lng=120&radiusKm=0',
    'lat=0x10&lng=0&radiusKm=5', 'lat=&lng=0&radiusKm=5', 'region=3', 'region=3301A', 'region=', 'unknown=1',
  ]) await assert.rejects(client.publications(new URLSearchParams(query)), { status: 400 }, query);
});

test('validates the shared endpoint and maps network failures to unavailability', async () => {
  const options = { url: 'http://localhost:4180', name: '客户端', key: token(), token: token() };
  assert.throws(() => createExchangeClient({ ...options, key: 'wrong' }), { status: 400 });
  assert.throws(() => createExchangeClient({ ...options, url: options.url + '/?q=1' }), { status: 400 });
  const offline = createExchangeClient(options, async () => { throw new Error('offline'); });
  await assert.rejects(offline.session(), { status: 503 });
  const invalid = createExchangeClient(options, async () => new Response('invalid'));
  await assert.rejects(invalid.session(), { status: 502 });
});
