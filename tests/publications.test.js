import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'node:test';
import { Desk } from '../server/desk.js';
import { createHttpServer } from '../server/http.js';
import { createStore } from '../server/store.js';
import { taskIdForRequest } from '../server/tasks.js';
import { InputError } from '../server/validation.js';

async function app(t, { request, tasks, clock } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { request, tasks, clock });
  const server = createHttpServer(desk, { tasks: tasks && { service: tasks, token: 'fixture-task-token' } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await desk.stop();
    store.close();
  });
  async function call(path, body, status = 200) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method: body == null ? 'GET' : 'POST',
      headers: body == null ? undefined : { 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, path);
    return response.json();
  }
  return { call, desk };
}

function setupAgent(desk, name = '需求助手') {
  const provider = desk.saveProvider({
    name: '测试连接', format: 'openai', endpoint: 'http://model.test/chat/completions', model: 'fixture',
  });
  return desk.saveAgent({ name, providerId: provider.id });
}

test('summarizes completed manual turns up to the selected turn into an editable draft', async (t) => {
  const summaries = [];
  const { call, desk } = await app(t, {
    request: async (_, { body }) => {
      const last = JSON.parse(body).messages.at(-1).content;
      const drafting = last.includes('对话记录按时间从早到晚排列');
      if (drafting) summaries.push(last);
      const content = drafting
        ? '\u0060\u0060\u0060json\n{"title":"网络调试","description":"优化书房 Wi-Fi。","category":"网络","details":{"budgetCents":20000,"deadline":null}}\n\u0060\u0060\u0060'
        : '收到 ' + last;
      return Response.json({ choices: [{ message: { content } }] });
    },
  });
  const agent = setupAgent(desk);
  const first = desk.runAgent(agent.id, { prompt: '书房 Wi-Fi 经常断线。' });
  await desk.stop();
  const last = desk.runAgent(agent.id, { prompt: '预算不超过 200 元。' });
  await desk.stop();
  const schedule = desk.saveSchedule({
    name: '定时提示', agentId: agent.id, prompt: '定时执行的数据', timing: { type: 'daily', time: '08:00' },
  });
  const scheduled = desk.runSchedule(schedule.id);
  await desk.stop();
  desk.runAgent(agent.id, { prompt: '这是更晚的无关话题。' });
  await desk.stop();
  const otherAgent = setupAgent(desk, '另一 Agent');
  const unrelated = desk.runAgent(otherAgent.id, { prompt: '另一 Agent 的对话内容。' });
  await desk.stop();

  const path = 'agents/' + agent.id + '/requirements/draft';
  const draft = await call(path, { throughRunId: last.id });
  assert.match(draft.id, /^[\w-]{36}$/);
  assert.equal(draft.title, '网络调试');
  assert.equal(draft.status, 'pending');
  assert.equal(draft.details.budgetCents, 20000);
  assert.equal(draft.details.deadline, null);
  assert.deepEqual(await call('personal/needs'), []);
  assert.match(summaries[0], /书房 Wi-Fi 经常断线/);
  assert.match(summaries[0], /预算不超过 200 元/);
  assert.doesNotMatch(summaries[0], /定时执行|无关话题。|另一 Agent 的对话/);
  await call(path, { throughRunId: first.id });
  assert.doesNotMatch(summaries[1], /预算不超过 200 元/);
  await call(path, { throughRunId: unrelated.id }, 400);
  await call(path, { throughRunId: scheduled.id }, 400);
  await call(path, {}, 400);
  const noModel = desk.saveAgent({ name: '没有 API' });
  await call('agents/' + noModel.id + '/requirements/draft', { throughRunId: last.id }, 400);
  await call('agents/missing/requirements/draft', { throughRunId: last.id }, 404);
});

test('reports invalid model drafts without saving or publishing model output', async (t) => {
  let reply = '这是一段普通文字';
  const { call, desk } = await app(t, {
    request: async () => Response.json({ choices: [{ message: { content: reply } }] }),
  });
  const agent = setupAgent(desk);
  const run = desk.runAgent(agent.id, { prompt: '帮我整理需求。' });
  await desk.stop();
  const path = 'agents/' + agent.id + '/requirements/draft';
  const body = { throughRunId: run.id };
  assert.match((await call(path, body, 502)).error, /有效的需求草稿/);
  reply = '{"title":"只有标题"}';
  await call(path, body, 502);
  assert.deepEqual(await call('personal/needs'), []);
});

test('retains the confirmed draft when Redis is down and retries publication with the same identity', async (t) => {
  const published = new Map();
  let offline = true;
  const { call, desk } = await app(t, {
    tasks: {
      async submit(payload) {
        if (offline) throw new InputError('Redis 暂不可用。', 503);
        const existing = published.get(payload.requestId);
        if (existing) return { task: existing, created: false };
        const task = { ...payload, id: 'task-' + (published.size + 1) };
        published.set(payload.requestId, task);
        return { task, created: true };
      },
    },
  });
  const id = 'beb1e5d2-e42e-4c85-a418-aefe12e62013';
  const path = 'personal/needs/' + id + '/publish';
  const draft = {
    title: '确认后的需求', category: '维修', description: '按确认范围维修。',
    details: { budgetCents: 25050, deadline: '2028-01-02' },
  };
  await call(path, { draft, ttlSeconds: -1 }, 400);
  await call('personal/needs/not-a-uuid/publish', { draft }, 400);
  assert.deepEqual(await call('personal/needs'), []);
  assert.match((await call(path, { draft }, 503)).error, /需求已保存/);
  const [local] = await call('personal/needs');
  assert.equal(local.id, id);
  assert.equal(local.title, draft.title);
  assert.equal(published.size, 0);

  offline = false;
  const result = await call(path, { draft }, 201);
  assert.equal(result.needId, id);
  assert.equal(result.task.ttlSeconds, 86400);
  assert.equal(result.task.content, '按确认范围维修。\n分类 维修\n预算 250.50 元\n截止日期 2028-01-02');
  assert.equal((await call(path, { draft, ttlSeconds: 7200 })).task.id, result.task.id);
  assert.equal((await call(path, {})).created, false);
  const [saved] = await call('personal/needs');
  assert.equal(saved.createdAt, local.createdAt);

  desk.savePersonal('needs', { title: '更新后的需求' }, id);
  const updated = await call(path, { ttlSeconds: 3600 }, 201);
  assert.notEqual(updated.task.id, result.task.id);
  assert.equal(updated.task.content, '更新后的需求');
  assert.equal(updated.task.ttlSeconds, 3600);
  const skill = desk.savePersonal('skills', { title: '产品摄影' });
  await call('personal/needs/' + skill.id + '/publish', { draft }, 409);
  await call('personal/needs/' + skill.id + '/publish', {}, 404);
  assert.equal(published.size, 2);
  assert.equal((await call('personal/needs')).length, 1);
});

test('keeps the local demand when the task service is not configured', async (t) => {
  const { call } = await app(t);
  const id = '0999ea07-7aa7-468b-8b12-7c6e3a74369a';
  const path = 'personal/needs/' + id + '/publish';
  assert.match((await call(path, { draft: { title: '留在本机的需求' } }, 503)).error, /需求已保存/);
  assert.equal((await call('personal/needs'))[0].id, id);
});

test('drafts, publishes and lists services and products from the same Agent conversation', async (t) => {
  const fixtures = {
    services: {
      title: '上门调试', category: '网络', description: '提供家庭网络调试。',
      details: { priceCents: 12500, unit: '次' },
    },
    products: {
      title: '便携路由器', category: '电子设备', description: '轻便路由器，附充电线。',
      details: { priceCents: 15050, stock: 0 },
    },
  };
  const published = new Map();
  const summaryPrompts = [];
  let offline = false;
  const { call, desk } = await app(t, {
    request: async (_, { body }) => {
      const prompt = JSON.parse(body).messages.at(-1).content;
      const drafting = prompt.includes('对话记录按时间从早到晚排列');
      if (drafting) summaryPrompts.push(prompt);
      const kind = prompt.includes('服务名称') ? 'services' : 'products';
      const content = drafting ? JSON.stringify({ ...fixtures[kind], status: 'available' }) : '收到';
      return Response.json({ choices: [{ message: { content } }] });
    },
    tasks: {
      async submit(payload) {
        if (offline) throw new InputError('Redis 暂不可用。', 503);
        const existing = published.get(payload.requestId);
        if (existing) return { task: existing, created: false };
        const task = { ...payload, id: 'task-' + (published.size + 1) };
        published.set(payload.requestId, task);
        return { task, created: true };
      },
    },
  });
  const agent = setupAgent(desk);
  const run = desk.runAgent(agent.id, { prompt: '我可以调试网络，也有一个便携路由器。' });
  await desk.stop();
  const draftsPath = 'agents/' + agent.id + '/drafts/';
  const input = { throughRunId: run.id };
  await call(draftsPath + 'skills', input, 404);

  for (const [kind, fixture] of Object.entries(fixtures)) {
    const draft = await call(draftsPath + kind, input);
    assert.equal(draft.title, fixture.title);
    assert.equal(draft.status, 'draft');
    assert.deepEqual(draft.details, fixture.details);
    const collection = 'personal/' + kind;
    assert.deepEqual(await call(collection), []);
    const path = collection + '/' + draft.id + '/publish';
    offline = true;
    assert.match((await call(path, { draft }, 503)).error, /已保存到.*列表/);
    assert.equal((await call(collection))[0].status, 'draft');
    offline = false;
    const result = await call(path, { draft, ttlSeconds: 3600 }, 201);
    assert.equal(result.item.status, 'available');
    assert.equal(result.item.id, draft.id);
    assert.equal(result.item.publicationTaskId, kind === 'services' ? result.task.id : undefined);
    assert.equal(result.task.ttlSeconds, 3600);
    assert.deepEqual((await call(collection)), [result.item]);
    assert.match(result.task.content, kind === 'services' ? /类型 服务[\s\S]*价格 125\.00 元[\s\S]*计价单位 次/
      : /类型 商品[\s\S]*价格 150\.50 元[\s\S]*库存 0/);
    assert.equal((await call(path, {})).created, false);
    offline = true;
    await call(path, { draft }, 503);
    assert.equal((await call(collection))[0].status, 'available');
  }
  assert.equal(published.size, 2);
  assert.match(summaryPrompts[0], /服务名称[\s\S]*计价单位[\s\S]*便携路由器/);
  assert.match(summaryPrompts[1], /商品名称[\s\S]*stock[\s\S]*便携路由器/);
  await call('personal/skills/' + run.id + '/publish', {}, 404);
});

test('keeps concurrent edits intact and treats matching publication retries as successful', async (t) => {
  let beforeSubmit;
  const { call, desk } = await app(t, {
    tasks: { async submit() {
      beforeSubmit();
      return { created: true, task: { id: 'redis-item' } };
    } },
  });
  const original = { title: '旧商品', status: 'draft', details: { stock: 2 } };
  const item = desk.savePersonal('products', original);
  const path = 'personal/products/' + item.id + '/publish';
  beforeSubmit = () => desk.savePersonal('products', { ...original, title: '已编辑的商品' }, item.id);
  assert.match((await call(path, {}, 409)).error, /条目已变更/);
  const [edited] = await call('personal/products');
  assert.equal(edited.title, '已编辑的商品');
  assert.equal(edited.status, 'draft');
  beforeSubmit = () => desk.savePersonal('products', { ...edited, status: 'available' }, edited.id);
  assert.equal((await call(path, {}, 201)).item.status, 'available');
});

test('checks service publications on schedule and restores drafts only after confirmed disappearance', async (t) => {
  const backend = new Map();
  const lookups = [];
  let now = 1000;
  let offline = false;
  const { call, desk } = await app(t, {
    clock: () => now,
    tasks: {
      async submit(payload) {
        const task = { ...payload, id: taskIdForRequest(payload.requestId) };
        backend.set(task.id, task);
        return { task, created: true };
      },
      async find(id) {
        lookups.push(id);
        if (offline) throw new InputError('Redis 暂不可用。', 503);
        if (!backend.has(id)) throw new InputError('任务不存在或已到期。', 404);
        return backend.get(id);
      },
    },
  });
  const item = desk.savePersonal('services', { title: '家庭网络调试' });
  const legacy = desk.savePersonal('services', { title: '旧版服务', status: 'available' });
  const paused = desk.savePersonal('services', { title: '已暂停的服务', status: 'paused' });
  const version = createHash('sha256').update(JSON.stringify([legacy.title, legacy.title + '\n类型 服务'])).digest('hex').slice(0, 32);
  const legacyId = taskIdForRequest('service:' + legacy.id + ':' + version);
  backend.set(legacyId, { id: legacyId });
  assert.equal(item.status, 'draft');
  const path = 'personal/services/' + item.id + '/publish';
  const published = await call(path, {}, 201);
  assert.equal(published.item.status, 'available');
  assert.equal(published.item.publicationTaskId, published.task.id);
  desk.tick();
  await desk.stop();
  assert.deepEqual(new Set(lookups), new Set([legacyId, published.task.id]));
  assert.equal(desk.getPersonal('services', legacy.id).publicationTaskId, legacyId);
  now += 29_999;
  desk.tick();
  await desk.stop();
  assert.equal(lookups.length, 2);

  backend.clear();
  offline = true;
  now += 1;
  desk.tick();
  await desk.stop();
  assert.equal(desk.getPersonal('services', item.id).status, 'available');
  offline = false;
  now += 30_000;
  desk.tick();
  await desk.stop();
  const list = await call('personal/services');
  assert.equal(list.find(({ id }) => id === legacy.id).status, 'draft');
  assert.equal(list.find(({ id }) => id === paused.id).status, 'paused');
  const expired = list.find(({ id }) => id === item.id);
  assert.equal(expired.status, 'draft');
  assert.equal(expired.publicationTaskId, undefined);
  assert.equal(expired.title, item.title);
  const republished = await call(path, {}, 201);
  assert.equal(republished.item.status, 'available');
  assert.equal(republished.item.publicationTaskId, published.task.id);
});

test('keeps local publication status current when a check overlaps republishing the same service', async (t) => {
  let now = 1000;
  const submission = { task: { id: 'same-service-task' }, created: true };
  const delayedLookup = Promise.withResolvers();
  const missing = () => new InputError('任务不存在或已到期。', 404);
  let find = () => delayedLookup.promise;
  let submit = async () => submission;
  const { call, desk } = await app(t, {
    clock: () => now,
    tasks: { find: () => find(), submit: () => submit() },
  });
  const item = desk.savePersonal('services', { title: '待重复发布的服务' });
  const path = 'personal/services/' + item.id + '/publish';
  await call(path, {}, 201);
  desk.tick();
  try {
    await call(path, {}, 201);
  } finally {
    delayedLookup.reject(missing());
    await desk.stop();
  }
  assert.equal(desk.getPersonal('services', item.id).status, 'available');

  const delayedSubmit = Promise.withResolvers();
  const submitStarted = Promise.withResolvers();
  submit = () => {
    submitStarted.resolve();
    return delayedSubmit.promise;
  };
  const pending = call(path, {}, 201);
  await submitStarted.promise;
  try {
    find = async () => { throw missing(); };
    now += 30_000;
    desk.tick();
    await desk.stop();
    assert.equal(desk.getPersonal('services', item.id).status, 'draft');
  } finally {
    delayedSubmit.resolve(submission);
  }
  assert.equal((await pending).item.publicationTaskId, submission.task.id);
  assert.equal(desk.getPersonal('services', item.id).status, 'available');
});
