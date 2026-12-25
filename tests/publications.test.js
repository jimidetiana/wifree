import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { normalizeSpacetime } from '@wifree/shared/spacetime.js';
import { taskIdForRequest, Tasks } from '@wifree/shared/tasks.js';
import { InputError } from '@wifree/shared/validation.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const spacetime = normalizeSpacetime({
  startsAt: Date.UTC(2028, 0, 1, 1), endsAt: Date.UTC(2028, 0, 1, 3), timezone: 'Asia/Shanghai',
  location: { mode: 'online', label: '远程沟通' },
}, { required: true });
const timeAndPlace = '\n时间窗 2028/01/01 09:00:00 至 2028/01/01 11:00:00（Asia/Shanghai）\n地点 线上 · 远程沟通';

async function app(t, { request, tasks, clock } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { request, tasks, clock, desiredStatePath: tempDesiredStatePath(t) });
  const send = jsonRequest(createHttpServer(desk, { tasks: tasks && { service: tasks, token: 'fixture-task-token' } }));
  t.after(async () => {
    await desk.stop();
    store.close();
  });
  async function call(path, body, status = 200, method = body == null ? 'GET' : 'POST') {
    const response = await send('http://127.0.0.1/api/' + path, {
      method,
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
  assert.match(summaries[0], /"spacetime"[\s\S]*具体到时刻[\s\S]*不要编造经纬度[\s\S]*待确认/);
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
    details: { budgetCents: 25050, deadline: '2028-01-02', spacetime },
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
  assert.equal(result.task.content, '按确认范围维修。\n分类 维修\n预算 250.50 元\n截止日期 2028-01-02' + timeAndPlace);
  assert.equal((await call(path, { draft, ttlSeconds: 7200 })).task.id, result.task.id);
  assert.equal((await call(path, {})).created, false);
  const [saved] = await call('personal/needs');
  assert.equal(saved.createdAt, local.createdAt);

  desk.savePersonal('needs', { title: '更新后的需求', details: { spacetime } }, id);
  const updated = await call(path, { ttlSeconds: 3600 }, 201);
  assert.notEqual(updated.task.id, result.task.id);
  assert.equal(updated.task.content, '更新后的需求' + timeAndPlace);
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
  assert.match((await call(path, { draft: { title: '留在本机的需求', details: { spacetime } } }, 503)).error, /需求已保存/);
  assert.equal((await call('personal/needs'))[0].id, id);
});

test('keeps legacy items editable and saves incomplete spacetime drafts without publishing them', async (t) => {
  const { call, desk } = await app(t, { tasks: { submit: () => assert.fail('Pushed incomplete spacetime') } });
  for (const kind of ['needs', 'services', 'products', 'skills']) {
    const item = desk.savePersonal(kind, { title: '旧条目' });
    const path = 'personal/' + kind;
    const [legacy] = await call(path);
    assert.equal(legacy.details.spacetime, undefined);
    const edited = await call(path + '/' + item.id, { ...legacy, title: '编辑后的旧条目' }, 200, 'PUT');
    assert.equal(edited.details.spacetime, undefined);
    assert.deepEqual(await call(path), [edited]);
    assert.match((await call('publications', { kind, id: item.id }, 400)).error, /补全具体时间和地点/);
  }

  const id = randomUUID();
  const partial = { startsAt: spacetime.startsAt, timezone: spacetime.timezone, location: { mode: 'onsite', label: '西湖区' } };
  const draft = { title: '尚待确认的服务', details: { spacetime: partial } };
  assert.match((await call('publications', { kind: 'services', id, item: draft }, 400)).error, /已保存.*补全具体时间和地点/);
  const saved = desk.getPersonal('services', id);
  assert.equal(saved.details.spacetime.startsAt, partial.startsAt);
  assert.equal(saved.details.spacetime.location.label, '西湖区');
  assert.equal(saved.publicationTaskId, undefined);
  const missingCoordinates = { ...spacetime, location: { mode: 'delivery', regionCode: '330106' } };
  const item = { ...draft, details: { spacetime: missingCoordinates } };
  assert.match((await call('publications', { kind: 'services', id, item }, 400)).error, /必须填写经纬度/);
});

test('drafts, publishes and lists services, products and skills from the same Agent conversation', async (t) => {
  const fixtures = {
    services: {
      title: '上门调试', category: '网络', description: '提供家庭网络调试。',
      details: { priceCents: 12500, unit: '次', spacetime },
    },
    products: {
      title: '便携路由器', category: '电子设备', description: '轻便路由器，附充电线。',
      details: { priceCents: 15050, stock: 0, spacetime },
    },
    skills: { title: '摄影', category: '兴趣', description: '拍摄街景。', details: { spacetime }, status: 'proficient' },
  };
  const published = new Map();
  const summaryPrompts = [];
  let offline = false;
  const { call, desk } = await app(t, {
    request: async (_, { body }) => {
      const prompt = JSON.parse(body).messages.at(-1).content;
      const drafting = prompt.includes('对话记录按时间从早到晚排列');
      if (drafting) summaryPrompts.push(prompt);
      const kind = prompt.includes('特长或爱好名称') ? 'skills' : prompt.includes('服务名称') ? 'services' : 'products';
      const content = drafting ? JSON.stringify({ status: 'available', ...fixtures[kind] }) : '收到';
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
  const run = desk.runAgent(agent.id, { prompt: '我可以调试网络，也有一个便携路由器。我熟练掌握街景摄影。' });
  await desk.stop();
  const draftsPath = 'agents/' + agent.id + '/drafts/';
  const input = { throughRunId: run.id };
  await call(draftsPath + 'unknown', input, 404);

  for (const [kind, fixture] of Object.entries(fixtures)) {
    const draft = await call(draftsPath + kind, input);
    assert.equal(draft.title, fixture.title);
    assert.equal(draft.status, fixture.status ?? 'draft');
    assert.deepEqual(draft.details, fixture.details);
    const collection = 'personal/' + kind;
    assert.deepEqual(await call(collection), []);
    const path = collection + '/' + draft.id + '/publish';
    offline = true;
    assert.match((await call(path, { draft }, 503)).error, /已保存到.*列表/);
    assert.equal((await call(collection))[0].status, fixture.status ?? 'draft');
    offline = false;
    const result = await call(path, { draft, ttlSeconds: 3600 }, 201);
    assert.equal(result.item.status, fixture.status ?? 'available');
    assert.equal(result.item.id, draft.id);
    assert.equal(result.item.publicationTaskId, result.task.id);
    assert.equal(result.task.ttlSeconds, 3600);
    assert.deepEqual((await call(collection)), [result.item]);
    const contents = {
      services: /类型 服务[\s\S]*价格 125\.00 元[\s\S]*计价单位 次/,
      products: /类型 商品[\s\S]*价格 150\.50 元[\s\S]*库存 0/,
      skills: /类型 特长或爱好[\s\S]*熟练度 熟练/,
    };
    assert.match(result.task.content, contents[kind]);
    assert.equal((await call(path, {})).created, false);
    offline = true;
    await call(path, { draft }, 503);
    assert.equal((await call(collection))[0].status, fixture.status ?? 'available');
  }
  assert.equal(published.size, 3);
  assert.match(summaryPrompts[0], /服务名称[\s\S]*计价单位[\s\S]*便携路由器/);
  assert.match(summaryPrompts[1], /商品名称[\s\S]*stock[\s\S]*便携路由器/);
  await call('personal/skills/' + run.id + '/publish', {}, 404);
});

test('keeps concurrent edits intact and treats matching publication retries as successful', async (t) => {
  let beforeSubmit;
  const { call, desk } = await app(t, {
    tasks: { async submit(input, publication) {
      beforeSubmit();
      return { created: true, task: { ...input, id: 'redis-item', publication } };
    } },
  });
  const original = { title: '旧商品', status: 'draft', details: { stock: 2, spacetime } };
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

test('publishes all personal types through one structured API and updates their status on expiry', async (t) => {
  const backend = new Map();
  let now = 1000;
  const { call, desk } = await app(t, {
    clock: () => now,
    tasks: {
      async submit(input, publication) {
        const id = taskIdForRequest(input.requestId);
        if (backend.has(id)) return { task: backend.get(id), created: false };
        const task = { ...input, publication, id };
        backend.set(id, task);
        return { task, created: true };
      },
      async find(id) {
        if (!backend.has(id)) throw new InputError('任务不存在。', 404);
        return backend.get(id);
      },
    },
  });
  const skill = { title: '咖啡拉花', description: '练习心形。', status: 'expert', details: { spacetime } };
  await call('publications', { kind: ['skills'], id: randomUUID(), item: skill }, 404);
  await call('publications', { kind: 'skills', item: skill }, 400);
  await call('publications', { kind: 'skills', id: 'invalid', item: skill }, 400);
  await call('publications', { kind: 'skills', id: randomUUID(), item: { ...skill, details: '{}' } }, 400);
  await call('publications', { kind: 'skills', id: randomUUID(), item: { ...skill, details: { stock: 1 } } }, 400);
  await call('publications', { kind: 'products', id: randomUUID(), item: { title: '路由器', details: { stock: '1' } } }, 400);
  assert.equal(backend.size, 0);
  const items = {
    needs: { title: '家庭布线', description: '两间房布线。', status: 'pending', details: { budgetCents: 30000, deadline: '2028-01-02', spacetime } },
    products: { title: '网线', description: '五米长。', details: { priceCents: 1899, stock: 2, spacetime } },
    services: { title: '网络调试', description: '诊断连接故障。', details: { priceCents: 20000, unit: '次', spacetime } },
    skills: skill,
  };
  const ids = {};
  const receipts = {};
  for (const [kind, item] of Object.entries(items)) {
    const id = randomUUID();
    ids[kind] = id;
    const result = await call('publications', { kind, id, item }, 201);
    receipts[kind] = result.publicationId;
    assert.deepEqual(result.task.publication, { kind, id, item: { ...item, category: '' } });
    assert.equal(result.publicationId, result.task.id);
    assert.equal(result.item.publicationTaskId, result.task.id);
    assert.equal(result.item.lastPublicationId, result.publicationId);
    assert.equal(result.item.status, item.status ?? 'available');
    assert.equal(result.task.ttlSeconds, 86400);
    assert.equal((await call('publications', { kind, id })).publicationId, result.publicationId);
  }
  const needs = { kind: 'needs', id: ids.needs };
  const revised = await call('publications', { ...needs, item: { ...items.needs, status: 'active' } }, 201);
  assert.equal(revised.task.publication.item.status, 'active');
  assert.notEqual(revised.publicationId, receipts.needs);
  receipts.needs = revised.publicationId;
  assert.equal((await call('publications', needs)).task.id, revised.task.id);
  assert.equal(backend.size, 5);
  desk.tick();
  await desk.stop();
  backend.clear();
  now += 30_000;
  desk.tick();
  await desk.stop();
  for (const [kind, expected] of Object.entries({ needs: 'active', products: 'draft', services: 'draft', skills: 'expert' })) {
    const saved = desk.getPersonal(kind, ids[kind]);
    assert.equal(saved.status, expected);
    assert.equal(saved.publicationTaskId, undefined);
    assert.equal(saved.lastPublicationId, receipts[kind]);
  }
});

test('looks up only publication IDs and reports the current Redis status', async (t) => {
  const publicationId = taskIdForRequest('publication');
  const otherId = taskIdForRequest('other-task');
  let now = 1000;
  let offline = false;
  const task = { id: publicationId, expiresAt: '2000', publicationJson: '{"kind":"needs"}' };
  const backend = new Map([[publicationId, task], [otherId, { id: otherId, expiresAt: '5000' }]]);
  const tasks = new Tasks({
    async find(id) {
      if (offline) throw new InputError('Redis 暂不可用。', 503);
      return { task: backend.get(id), now };
    },
  });
  const { call, desk } = await app(t, { tasks });
  const path = 'publications/' + publicationId;
  const active = { publicationId, exists: true, status: 'active', expiresAt: 2000, lockedUntil: null };
  const missing = { publicationId, exists: false, status: 'missing', expiresAt: null, lockedUntil: null };
  await call('publications/invalid', null, 400);
  assert.deepEqual(await call('publications/' + publicationId.toUpperCase()), active);
  assert.deepEqual(await call('publications/' + otherId), { ...missing, publicationId: otherId });

  const legacy = desk.savePersonal('services', { title: '旧版服务' });
  desk.finishPersonalPublication(legacy, 'available', otherId);
  assert.deepEqual(await call('publications/' + otherId), { ...active, publicationId: otherId, expiresAt: 5000 });

  task.lockedUntil = '3000';
  task.lockTokenHash = 'private-lock-digest';
  const locked = { ...active, status: 'locked', lockedUntil: 3000 };
  assert.deepEqual(await call(path), locked);
  now = 2500;
  assert.deepEqual(await call(path), locked);
  now = 3000;
  assert.deepEqual(await call(path), missing);
  backend.clear();
  assert.deepEqual(await call(path), missing);
  offline = true;
  assert.match((await call(path, null, 503)).error, /Redis 暂不可用/);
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
  const item = desk.savePersonal('services', { title: '家庭网络调试', details: { spacetime } });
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
  const item = desk.savePersonal('services', { title: '待重复发布的服务', details: { spacetime } });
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
