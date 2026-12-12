import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createClient } from '@redis/client';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createRedisTaskStore } from '@wifree/shared/redis-tasks.js';
import { Tasks } from '@wifree/shared/tasks.js';

const redisUrl = process.env.AGENT_DESK_TEST_REDIS_URL;
const requireRedis = { skip: !redisUrl && 'Set AGENT_DESK_TEST_REDIS_URL to run the Redis integration tests.' };
const submission = { requestId: 'call-1', title: '客户回访', content: '联系客户，汇总反馈。', ttlSeconds: 30 };
const otherToken = 'x'.repeat(32);

async function serve(t, store, token) {
  const tasks = { service: new Tasks(store), token };
  const server = createHttpServer({}, { tasks });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((done) => server.close(done)));
  const root = 'http://127.0.0.1:' + server.address().port;

  return async function call(path = '', { method = 'GET', body, auth = token, lockToken } = {}) {
    const headers = {};
    if (auth) headers.authorization = 'Bearer ' + auth;
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (lockToken) headers['lock-token'] = lockToken;
    const response = await fetch(root + '/api/tasks' + path, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  };
}

async function redisApp(t) {
  const client = createClient({ url: redisUrl, socket: { reconnectStrategy: false, connectTimeout: 2000 } });
  client.on('error', () => {});
  await client.connect();
  const token = randomBytes(32).toString('hex');
  const store = createRedisTaskStore(client, token);
  const prefix = 'agent-desk:tasks:v1:' + createHash('sha256').update(token).digest('hex') + ':';
  t.after(async () => {
    try {
      if (client.isReady) {
        for await (const keys of client.scanIterator({ MATCH: prefix + '*' })) {
          if (keys.length) await client.del(keys);
        }
      }
    } finally {
      if (client.isOpen) client.destroy();
    }
  });
  const call = await serve(t, store, token);
  return { call, store };
}

async function waitPast(store, id, deadline) {
  const { now } = await store.find(id);
  await setTimeout(Math.max(0, deadline - now + 35));
}

test('returns structured publications in task search while preserving active expiry and locks', requireRedis, async (t) => {
  const { call, store } = await redisApp(t);
  const input = { ...submission, title: '咖啡拉花', content: '每周练习。\n熟练度 熟练' };
  const publication = {
    kind: 'skills', id: 'cb8b02bd-fd5e-49b0-95a9-0fa512088256',
    item: { title: input.title, description: '每周练习。', details: {}, status: 'proficient' },
  };
  const old = await call('', { method: 'POST', body: { ...input, publication } });
  assert.equal(old.status, 201);
  assert.equal(old.data.task.publication, undefined);
  const id = old.data.task.id;
  const lock = await call('/' + id + '/lock', { method: 'POST', body: { leaseSeconds: 40 } });
  const result = await new Tasks(store).submit(input, publication);
  assert.equal(result.created, false);
  assert.equal(result.task.id, id);
  assert.equal(result.task.expiresAt, old.data.task.expiresAt);
  assert.equal(result.task.lockedUntil, lock.data.lockedUntil);
  assert.deepEqual(result.task.publication, publication);
  const fetched = await call('/' + id);
  assert.deepEqual(fetched.data.publication, publication);
  assert.equal(fetched.data.publicationJson, undefined);
  const search = await call('?q=' + encodeURIComponent('咖啡'));
  assert.deepEqual(search.data.items[0].publication, publication);
});

test('task endpoints check credentials and validate requests during Redis downtime', async (t) => {
  const token = 'test-api-token';
  const call = await serve(t, createRedisTaskStore({ isReady: false }, token), token);
  const path = '/' + 'a'.repeat(64);
  assert.equal((await call('/health', { auth: '' })).status, 503);
  assert.equal((await call('', { auth: '' })).status, 401);
  assert.equal((await call('', { auth: 'invalid-token' })).status, 401);
  assert.equal((await call()).status, 503);
  assert.equal((await call('/invalid-task-id')).status, 404);
  for (const query of ['?limit=0', '?limit=101', '?q=' + 'a'.repeat(201), '?cursor=x', '?cursor=9999999999999999.' + 'a'.repeat(64)]) {
    assert.equal((await call(query)).status, 400);
  }
  for (const fields of [
    { requestId: '' }, { title: '' }, { content: '' }, { ttlSeconds: null }, { ttlSeconds: 1.5 },
    { ttlSeconds: 0 }, { ttlSeconds: 1, expiresAt: 12 }, { ttlSeconds: null, expiresAt: 'later' },
  ]) {
    assert.equal((await call('', { method: 'POST', body: { ...submission, ...fields } })).status, 400);
  }
  assert.equal((await call(path + '/lock', { method: 'POST', body: { leaseSeconds: -1 } })).status, 400);
  assert.equal((await call(path + '/lock', { method: 'DELETE', lockToken: 'invalid' })).status, 400);
  assert.equal((await call(path)).status, 503);
});

test('Redis disconnects surface a recoverable unavailable error', async () => {
  const client = {
    isReady: true,
    ping() {
      this.isReady = false;
      throw new Error('Disconnected');
    },
  };
  const store = createRedisTaskStore(client, 'test');
  await assert.rejects(store.ping(), { status: 503 });
  client.isReady = true;
  client.ping = () => { throw new Error('Unexpected command failure'); };
  await assert.rejects(store.ping(), /Unexpected command failure/);
});

test('submits idempotently, searches title and content, and pages matching Redis tasks', requireRedis, async (t) => {
  const { call, store } = await redisApp(t);
  assert.deepEqual(await call('/health', { auth: '' }), { status: 200, data: { ok: true, storage: 'redis' } });
  const first = await call('', { method: 'POST', body: submission });
  assert.equal(first.status, 201);
  const { task: old } = first.data;
  assert.equal(old.lockedUntil, null);
  assert.equal(old.expiresAt - old.createdAt, 30_000);
  const duplicate = await call('', { method: 'POST', body: { ...submission, title: '其他标题', ttlSeconds: 50 } });
  assert.deepEqual(duplicate, { status: 200, data: { created: false, task: old } });
  const { now } = await store.find(old.id);
  const absolute = await call('', {
    method: 'POST',
    body: { requestId: 'call-2', title: '另一件事', content: '记录客户回访结论。', expiresAt: now + 30_000 },
  });
  assert.equal(absolute.status, 201);
  assert.equal(absolute.data.task.expiresAt, now + 30_000);
  const other = await call('', { method: 'POST', body: { ...submission, requestId: 'call-3', title: 'Agent Desk', content: '安排日程' } });
  assert.equal(other.status, 201);
  const keyword = '?q=' + encodeURIComponent('客户回访') + '&limit=1';
  const page = await call(keyword);
  assert.equal(page.data.items.length, 1);
  assert.ok(page.data.nextCursor);
  const next = await call(keyword + '&cursor=' + page.data.nextCursor);
  assert.equal(next.data.items.length, 1);
  assert.ok(next.data.items[0].id !== page.data.items[0].id);
  assert.equal(next.data.nextCursor, null);
  const empty = await call('?q=unknown');
  assert.deepEqual(empty.data, { items: [], nextCursor: null, hasMore: false });
  assert.equal((await call('?q=agent%20desk')).data.items[0].id, other.data.task.id);
  assert.deepEqual((await call('/' + old.id)).data, old);
  const oldDeadline = await call('', { method: 'POST', body: { ...submission, requestId: 'call-4', ttlSeconds: null, expiresAt: now - 1000 } });
  assert.equal(oldDeadline.status, 400);
});

test('serializes concurrent locks, protects expired tasks and permits repushing the same ID', requireRedis, async (t) => {
  const { call, store } = await redisApp(t);
  const created = await call('', { method: 'POST', body: { ...submission, ttlSeconds: 2 } });
  const task = created.data.task;
  const path = '/' + task.id;
  const lockPath = path + '/lock';
  const attempts = await Promise.all([
    call(lockPath, { method: 'POST', body: { leaseSeconds: 30 } }),
    call(lockPath, { method: 'POST', body: { leaseSeconds: 30 } }),
  ]);
  assert.deepEqual(attempts.map(({ status }) => status).sort(), [200, 409]);
  const { lockToken, lockedUntil } = attempts.find(({ status }) => status === 200).data;
  assert.ok(lockedUntil > task.expiresAt);
  const visible = (await call(path)).data;
  assert.equal(visible.lockedUntil, lockedUntil);
  assert.ok(!Object.hasOwn(visible, 'lockTokenHash'));
  assert.equal((await call(lockPath, { method: 'DELETE', lockToken: otherToken })).status, 403);
  await waitPast(store, task.id, task.expiresAt);
  assert.equal((await call(path)).status, 404);
  assert.equal((await call(path, { lockToken: otherToken })).status, 404);
  assert.equal((await call(path, { lockToken })).data.content, task.content);
  assert.equal((await call()).data.items.length, 0);
  assert.equal((await call(lockPath, { method: 'POST', body: {} })).status, 410);
  assert.equal((await call('', { method: 'POST', body: submission })).status, 410);
  assert.equal((await call(lockPath, { method: 'DELETE', lockToken })).status, 200);
  assert.equal((await store.find(task.id)).task, null);
  assert.equal((await call(lockPath, { method: 'POST', body: {} })).status, 404);
  const pushedAgain = await call('', { method: 'POST', body: submission });
  assert.equal(pushedAgain.status, 201);
  assert.equal(pushedAgain.data.task.id, task.id);
  assert.equal((await call(lockPath, { method: 'DELETE', lockToken })).status, 409);
  const fresh = await call(lockPath, { method: 'POST', body: {} });
  assert.equal(fresh.status, 200);
  assert.notEqual(fresh.data.lockToken, lockToken);
  assert.equal((await call(lockPath, { method: 'DELETE', lockToken })).status, 403);
  const unlocked = await call(lockPath, { method: 'DELETE', lockToken: fresh.data.lockToken });
  assert.equal(unlocked.status, 200);
  const { data } = await call(path);
  assert.equal(data.lockedUntil, null);
  assert.equal(data.expiresAt, pushedAgain.data.task.expiresAt);
});

test('Redis TTL removes ordinary tasks and tasks past both expiry and lock deadlines', requireRedis, async (t) => {
  const { call, store } = await redisApp(t);
  const plain = (await call('', { method: 'POST', body: { ...submission, ttlSeconds: 1 } })).data.task;
  const held = (await call('', { method: 'POST', body: { ...submission, requestId: 'held', ttlSeconds: 1 } })).data.task;
  const lock = await call('/' + held.id + '/lock', { method: 'POST', body: { leaseSeconds: 2 } });
  assert.equal(lock.status, 200);
  await waitPast(store, plain.id, plain.expiresAt);
  assert.equal((await store.find(plain.id)).task, null);
  assert.ok((await store.find(held.id)).task);
  await waitPast(store, held.id, lock.data.lockedUntil);
  assert.equal((await store.find(held.id)).task, null);
  assert.deepEqual((await call()).data, { items: [], nextCursor: null, hasMore: false });
});
