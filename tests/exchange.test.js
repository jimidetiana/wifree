import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createExchangeClient } from '../personal-agent/server/exchange-client.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/store.js';
import { Tasks } from '@wifree/shared/tasks.js';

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

async function serve(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  return 'http://127.0.0.1:' + server.address().port;
}

async function localClient(t, hub, key, name) {
  const exchange = createExchangeClient({ url: hub, key, token: token(), name });
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { tasks: exchange.tasks, exchange, request: async () => assert.fail('Called a model') });
  const apiToken = token();
  const url = await serve(t, createHttpServer(desk, { tasks: { token: apiToken, service: exchange.tasks }, exchange }));
  t.after(async () => { await desk.stop(); store.close(); });
  const agent = desk.saveAgent({ name });
  async function call(path, body, status = 200, headers = {}) {
    const result = await fetch(url + '/api/' + path, {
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
  const hub = await serve(t, createExchangeServer(store, tasks, key));
  t.after(() => store.close());
  const a = await localClient(t, hub, key, '发布者 A');
  const b = await localClient(t, hub, key, '买家 B');
  const c = await localClient(t, hub, key, '买家 C');
  assert.equal((await fetch(hub + '/api/exchange')).status, 401);
  const mismatched = createExchangeClient({ url: hub, key: token(), token: token(), name: '陌生客户端' });
  await assert.rejects(mismatched.session(), { status: 401 });

  const identityA = (await a.call('exchange')).self;
  const identityB = (await b.call('exchange')).self;
  assert.notEqual(identityA.id, identityB.id);
  assert.equal(identityB.name, '买家 B');
  const input = { kind: 'products', id: randomUUID(), item: { title: '旧书', description: '自取' } };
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

test('validates the shared endpoint and maps network failures to unavailability', async () => {
  const options = { url: 'http://localhost:4180', name: '客户端', key: token(), token: token() };
  assert.throws(() => createExchangeClient({ ...options, key: 'wrong' }), { status: 400 });
  assert.throws(() => createExchangeClient({ ...options, url: options.url + '/?q=1' }), { status: 400 });
  const offline = createExchangeClient(options, async () => { throw new Error('offline'); });
  await assert.rejects(offline.session(), { status: 503 });
  const invalid = createExchangeClient(options, async () => new Response('invalid'));
  await assert.rejects(invalid.session(), { status: 502 });
});
