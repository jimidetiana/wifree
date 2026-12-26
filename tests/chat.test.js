import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { publicationTool } from '@wifree/shared/personal.js';
import { normalizeSpacetime } from '@wifree/shared/spacetime.js';
import { Desk } from '../personal-agent/server/desk.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { InputError } from '@wifree/shared/validation.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const model = { name: '测试模型', format: 'openai', endpoint: 'http://model.test/v1/chat/completions', model: 'fixture' };
const spacetime = normalizeSpacetime({
  startsAt: Date.UTC(2028, 0, 1, 1), endsAt: Date.UTC(2028, 0, 1, 3), timezone: 'Asia/Shanghai',
  location: { mode: 'onsite', latitude: 30.276451, longitude: 120.123432 },
}, { required: true });
const service = {
  title: '家庭网络调试', description: '上门检查 Wi-Fi 掉线问题。', category: '网络',
  details: { priceCents: 20000, unit: '次', spacetime },
};
const tool = (kind, item) => ({ tool: publicationTool, arguments: { kind, item } });

function completion(content) {
  return Response.json({ choices: [{ message: { content } }] });
}

function fixture(t, responses, provider = model, tasks) {
  const store = createStore(':memory:', randomBytes(32));
  const requests = [];
  const desk = new Desk(store, {
    tasks,
    desiredStatePath: tempDesiredStatePath(t),
    request: async (_, { body }) => {
      requests.push(JSON.parse(body));
      const value = responses[requests.length - 1];
      const content = typeof value === 'string' ? value : JSON.stringify(value);
      return provider.format === 'custom' ? Response.json({ content }) : completion(content);
    },
  });
  const connection = desk.saveProvider(provider);
  const agent = desk.saveAgent({ name: '发布助手', providerId: connection.id, systemPrompt: '称呼我为用户。' });
  t.after(async () => { await desk.stop(); store.close(); });
  async function send(prompt, chat = true) {
    const run = desk.runAgent(agent.id, { prompt, chat });
    await desk.stop();
    return desk.run(run.id);
  }
  return { desk, agent, requests, send };
}

test('asks for missing service details and turns the next chat message into a reviewable draft', async (t) => {
  const { desk, agent, requests, send } = fixture(t, [
    { ...tool('services', {
      ...service, description: service.description + '时空待确认。', details: { ...service.details, spacetime: null },
    }), reply: '已帮你发布' },
  ]);
  const first = await send('请帮我发布一个服务');
  assert.deepEqual(first.chatAction, { kind: 'services', draft: null });
  assert.match(first.output, /服务名称和具体的服务内容/);
  assert.equal(requests.length, 0);

  const second = await send('家庭网络调试，上门检查 Wi-Fi 掉线，每次 200 元。');
  assert.equal(second.status, 'succeeded');
  assert.equal(second.chatAction.kind, 'services');
  assert.equal(second.chatAction.draft.title, service.title);
  assert.equal(second.chatAction.draft.details.priceCents, 20000);
  assert.equal(second.chatAction.draft.details.spacetime, null);
  assert.match(second.chatAction.draft.description, /时空待确认/);
  assert.match(second.output, /确认发布/);
  assert.equal(desk.agentRuns(agent.id).at(-1).chatAction.draft.id, second.chatAction.draft.id);
  assert.equal(requests[0].temperature, 0);
  assert.match(requests[0].messages[0].content, /外层封装[\s\S]*主人补充设定[\s\S]*称呼我为用户[\s\S]*Agent Desk[\s\S]*发布服务[\s\S]*上轮在收集服务资料/);
  assert.match(requests[0].messages[0].content, /publish_personal_item/);
  assert.match(requests[0].messages[0].content, /具体到时刻[\s\S]*不要编造经纬度[\s\S]*待确认/);
  assert.equal(requests[0].messages[1].content, '请帮我发布一个服务');
  assert.deepEqual(desk.listPersonal('services'), []);
});

test('validates a direct tool request before publishing and keeps the same draft for a redis retry', async (t) => {
  const skill = { title: '咖啡拉花', description: '练习心形与树叶图案。', status: 'proficient', details: { spacetime } };
  const published = [];
  let offline = true;
  const { desk, requests, send } = fixture(t, [tool('skills', { ...skill, details: { priceCents: 200 } }), tool('skills', skill)], model, {
    async submit(input, publication) {
      if (offline) throw new InputError('Redis 暂不可用。', 503);
      published.push(publication);
      return { created: true, task: { ...input, id: 'skill-task', publication } };
    },
  });
  const first = await send('直接发布爱好');
  assert.equal(first.chatAction.publishWhenReady, true);
  assert.equal(requests.length, 0);
  const invalid = await send('咖啡拉花，可以制作心形和树叶。');
  assert.equal(invalid.chatAction.draft, null);
  assert.deepEqual(desk.listPersonal('skills'), []);

  const retryable = await send('咖啡拉花，熟练制作心形与树叶。');
  const id = retryable.chatAction.draft.id;
  assert.match(retryable.output, /Redis 暂不可用/);
  const saved = desk.getPersonal('skills', id);
  desk.savePersonal('skills', { ...saved, description: '每周练习制作心形和树叶。' }, id);
  offline = false;
  const confirmation = await send('确认发布');
  assert.equal(confirmation.chatAction.published, true);
  assert.equal(confirmation.chatAction.publicationId, 'skill-task');
  assert.match(confirmation.output, /发布 ID skill-task/);
  assert.equal(confirmation.chatAction.draft.id, id);
  assert.deepEqual(published, [{ kind: 'skills', id, item: { ...skill, category: '', description: '每周练习制作心形和树叶。' } }]);
  assert.equal(desk.getPersonal('skills', id).status, 'proficient');
  assert.match((await send('确认发布')).output, /已提交过[\s\S]*发布 ID skill-task/);
  assert.equal(requests.length, 2);
  assert.equal(published.length, 1);
});

test('requires a user publication command and permits confirming an Agent draft in chat', async (t) => {
  const submitted = [];
  const { desk, requests, send } = fixture(t, [
    { tool: 'unconfigured_tool', arguments: { kind: 'services', item: service } },
    { ...tool('services', service), published: true },
  ], model, {
    async submit(input, publication) {
      submitted.push(publication);
      return { created: true, task: { ...input, id: 'service-task', publication } };
    },
  });
  assert.match((await send('确认发布')).output, /提供需要发布的资料/);
  assert.equal((await send('能提供家庭网络调试吗？')).chatAction, null);
  const draft = await send('帮我发布服务：家庭网络调试。');
  assert.equal(draft.chatAction.published, undefined);
  assert.deepEqual(submitted, []);
  assert.deepEqual(desk.listPersonal('services'), []);
  const completed = await send('确认发布');
  assert.equal(completed.chatAction.published, true);
  assert.equal(desk.getPersonal('services', draft.chatAction.draft.id).status, 'available');
  assert.equal(submitted[0].item.details.priceCents, 20000);
  assert.equal(requests.length, 2);
});

test('finds already registered hobbies in chat and publishes the saved entry without calling the model', async (t) => {
  const publications = [];
  const { desk, requests, send } = fixture(t, [], model, {
    async submit(input, publication) {
      publications.push(publication);
      return { created: true, task: { ...input, id: 'registered-skill-task', publication } };
    },
  });
  assert.match((await send('帮我发布爱好')).output, /请告诉我特长或爱好的名称/);
  await send('我已经在工作台登记好了。');
  const item = desk.savePersonal('skills', { title: '咖啡拉花', description: '练习心形图案。', status: 'proficient', details: { spacetime } });
  desk.savePersonal('skills', { title: '摄影', category: '兴趣' });
  const list = await send('已经登记了');
  assert.match(list.output, /2 条已登记/);
  assert.deepEqual(list.chatAction.choices.find(({ id }) => id === item.id), { id: item.id, title: item.title, category: '' });
  assert.match((await send('确认发布')).output, /请先选择/);
  const index = list.chatAction.choices.findIndex(({ id }) => id === item.id) + 1;
  desk.savePersonal('skills', { title: '后登记的爱好' });
  const selected = await send('第' + index + '条');
  assert.equal(selected.chatAction.selectedId, item.id);
  assert.equal(selected.chatAction.draft, null);
  assert.deepEqual(publications, []);

  desk.savePersonal('skills', { ...item, description: '练习心形和树叶图案。' }, item.id);
  const published = await send('确认发布');
  assert.equal(published.chatAction.published, true);
  assert.equal(published.chatAction.selectedId, item.id);
  assert.deepEqual(publications, [{
    kind: 'skills', id: item.id,
    item: { title: item.title, description: '练习心形和树叶图案。', status: 'proficient', category: '', details: { spacetime } },
  }]);
  assert.equal(desk.listPersonal('skills').length, 3);
  assert.equal(desk.getPersonal('skills', item.id).publicationTaskId, 'registered-skill-task');
  assert.match((await send('确认发布')).output, /已提交过/);
  assert.equal(requests.length, 0);
  assert.equal(publications.length, 1);
});

test('uses an exact name for a direct publication and keeps item selection explicit for duplicate names', async (t) => {
  const publications = [];
  const { desk, requests, send } = fixture(t, [], model, {
    async submit(input, publication) {
      publications.push(publication);
      return { created: true, task: { ...input, id: 'registered-task', publication } };
    },
  });
  const serviceItem = desk.savePersonal('services', service);
  const receipt = await send('直接发布服务：家庭网络调试。');
  assert.equal(receipt.chatAction.published, true);
  assert.equal(publications[0].id, serviceItem.id);
  assert.equal(desk.getPersonal('services', serviceItem.id).status, 'available');

  desk.savePersonal('skills', { title: '摄影', category: '人像', details: { spacetime } });
  desk.savePersonal('skills', { title: '摄影', category: '静物', details: { spacetime } });
  const choices = await send('直接发布爱好：摄影');
  assert.equal(choices.chatAction.choices.length, 2);
  assert.equal(publications.length, 1);
  const choice = await send('选择第２条');
  assert.equal(choice.chatAction.published, true);
  assert.equal(publications[1].id, choices.chatAction.choices[1].id);
  assert.equal(requests.length, 0);
});

test('allows creating a new entry and handles a registered entry removed before confirmation', async (t) => {
  const { desk, requests, send } = fixture(t, [tool('services', service)]);
  const registered = desk.savePersonal('services', { title: '已登记服务' });
  const first = await send('帮我发布服务');
  assert.equal(first.chatAction.choices[0].id, registered.id);
  const selected = await send('1');
  assert.equal(selected.chatAction.selectedId, registered.id);
  desk.deletePersonal('services', registered.id);
  assert.match((await send('确认发布')).output, /本地记录已不存在/);
  assert.deepEqual(desk.listPersonal('services'), []);
  assert.match((await send('重新选择')).output, /本地暂未找到/);
  assert.equal(requests.length, 0);

  desk.savePersonal('services', { title: '其它服务' });
  assert.equal((await send('帮我发布服务')).chatAction.choices.length, 1);
  assert.match((await send('新建')).output, /请告诉我服务名称/);
  const draft = await send('上门检查 Wi-Fi 掉线，每次 200 元。');
  assert.equal(draft.chatAction.draft.title, service.title);
  assert.equal(requests.length, 1);
});

test('responds locally to bare publication requests and uses substantive history for drafts', async (t) => {
  const { requests, send } = fixture(t, [
    { action: 'chat', reply: '可以发布这项服务。' }, { action: 'publication', kind: 'services', draft: service },
  ]);
  assert.equal((await send('我要上架一件商品。')).chatAction.kind, 'products');
  assert.equal((await send('梳理一下需求')).chatAction.kind, 'needs');
  assert.equal((await send('帮我发布服务')).chatAction.kind, 'services');
  assert.equal(requests.length, 0);

  assert.equal((await send('我可以上门检查 Wi-Fi 掉线，每次 200 元。')).output, '可以发布这项服务。');
  const result = await send('帮我发布服务');
  assert.equal(result.chatAction.draft.title, service.title);
  assert.match(requests[1].messages[0].content, /当前用户请求的操作是 发布服务/);
  assert.ok(requests[1].messages.some(({ role, content }) => role === 'user' && content.includes('200 元')));
});

test('keeps ordinary chat and noninteractive runs intact and allows ending a publication conversation', async (t) => {
  const { requests, send } = fixture(t, [
    '在工作台确认草稿即可发布。', { action: 'publication', kind: 'products', reply: '想上架什么商品？', draft: null },
    { action: 'chat', reply: '一本书。' }, { action: 'publication', kind: 'products', draft: null }, '普通运行结果。',
  ]);
  assert.equal((await send('怎么发布服务？')).chatAction, null);
  assert.equal(requests[0].temperature, undefined);
  assert.equal((await send('我想上架商品')).chatAction.kind, 'products');
  const changed = await send('先聊点别的，有什么读书建议？');
  assert.equal(changed.output, '一本书。');
  assert.equal(changed.chatAction, null);
  await send('我想上架商品');
  const cancelled = await send('取消上架');
  assert.equal(cancelled.chatAction, null);
  assert.match(cancelled.output, /取消/);
  assert.equal(requests.length, 4);
  await send('发布服务', false);
  assert.match(requests.at(-1).messages[0].content, /外层封装[\s\S]*主人补充设定\n称呼我为用户。$/);
});

test('accepts a plain draft from a prompt-only custom model and rejects incomplete model fields', async (t) => {
  const { send, requests } = fixture(t, [
    { title: '空白说明', details: { priceCents: 12300 } },
    { title: '路由器', description: '配原装电源。', details: { stock: 2, priceCents: 12300 } },
  ], { ...model, format: 'custom', method: 'POST', body: '{"prompt":"{{prompt}}"}', responsePath: 'content' });
  const first = await send('我要上架商品：一台路由器。');
  assert.deepEqual(first.chatAction, { kind: 'products', draft: null });
  const second = await send('两台路由器，配原装电源，123 元。');
  assert.equal(second.chatAction.draft.details.stock, 2);
  assert.match(requests[1].prompt, /两台路由器[\s\S]*工作台回复格式[\s\S]*priceCents/);
});

test('opens a preexisting database and persists structured chat actions after migration', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-desk-chat-'));
  const filename = join(directory, 'desk.sqlite');
  const key = randomBytes(32);
  t.after(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  const desiredStatePath = join(directory, 'desired-state.json');
  const before = createStore(filename, key);
  const oldDesk = new Desk(before, { desiredStatePath, request: async () => completion('旧对话内容。') });
  const provider = oldDesk.saveProvider(model);
  const agent = oldDesk.saveAgent({ name: '旧 Agent', providerId: provider.id });
  const original = oldDesk.runAgent(agent.id, { prompt: '一条旧消息。' });
  await oldDesk.stop();
  before.close();
  const oldDb = new DatabaseSync(filename);
  oldDb.exec('ALTER TABLE runs DROP COLUMN chatAction');
  oldDb.close();
  const migrated = createStore(filename, key);
  const desk = new Desk(migrated, { desiredStatePath, request: async () => completion(JSON.stringify({
    action: 'publication', kind: 'services', draft: service,
  })) });
  try {
    assert.equal(desk.run(original.id).output, '旧对话内容。');
    assert.equal(desk.run(original.id).chatAction, null);
    await desk.runAgent(agent.id, { chat: true, prompt: '帮我发布服务' });
    await desk.stop();
  } finally {
    migrated.close();
  }
  const reopened = createStore(filename, key);
  try {
    const [oldRun, newRun] = reopened.agentRuns(agent.id);
    assert.equal(oldRun.chatAction, null);
    assert.equal(newRun.chatAction.draft.title, service.title);
  } finally {
    reopened.close();
  }
});

test('模型一次吐两个工具JSON不泄漏，表单卡片标记附在回复末尾', async (t) => {
  const two = '{"tool":"workstation_tool","arguments":{"name":"get_ride_rules","args":{}}}\n'
    + '{"tool":"workstation_tool","arguments":{"name":"list_rides","args":{}}}';
  const { send } = fixture(t, [two, '**已查好**，规则没问题。']);
  const run = await send('看看顺风车规则');
  assert.equal(run.status, 'succeeded');
  assert.doesNotMatch(run.output, /workstation_tool/);
  assert.match(run.output, /\*\*已查好\*\*/);
});
