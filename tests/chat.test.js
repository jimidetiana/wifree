import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Desk } from '../server/desk.js';
import { createStore } from '../server/store.js';

const model = { name: '测试模型', format: 'openai', endpoint: 'http://model.test/v1/chat/completions', model: 'fixture' };
const service = {
  title: '家庭网络调试', description: '上门检查 Wi-Fi 掉线问题。', category: '网络',
  details: { priceCents: 20000, unit: '次' },
};

function completion(content) {
  return Response.json({ choices: [{ message: { content } }] });
}

function fixture(t, responses, provider = model) {
  const store = createStore(':memory:', randomBytes(32));
  const requests = [];
  const desk = new Desk(store, {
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
    { action: 'publication', kind: 'services', reply: '已帮你发布', draft: service },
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
  assert.match(second.output, /核对内容后确认/);
  assert.equal(desk.agentRuns(agent.id).at(-1).chatAction.draft.id, second.chatAction.draft.id);
  assert.equal(requests[0].temperature, 0);
  assert.match(requests[0].messages[0].content, /称呼我为用户[\s\S]*Agent Desk[\s\S]*发布服务[\s\S]*上轮在收集服务资料/);
  assert.equal(requests[0].messages[1].content, '请帮我发布一个服务');
  assert.deepEqual(desk.listPersonal('services'), []);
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
  assert.equal(requests.at(-1).messages[0].content, '称呼我为用户。');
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
  const before = createStore(filename, key);
  const oldDesk = new Desk(before, { request: async () => completion('旧对话内容。') });
  const provider = oldDesk.saveProvider(model);
  const agent = oldDesk.saveAgent({ name: '旧 Agent', providerId: provider.id });
  const original = oldDesk.runAgent(agent.id, { prompt: '一条旧消息。' });
  await oldDesk.stop();
  before.close();
  const oldDb = new DatabaseSync(filename);
  oldDb.exec('ALTER TABLE runs DROP COLUMN chatAction');
  oldDb.close();
  const migrated = createStore(filename, key);
  const desk = new Desk(migrated, { request: async () => completion(JSON.stringify({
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
