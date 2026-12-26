import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

function fixture(t, responses = []) {
  const store = createStore(':memory:', randomBytes(32));
  const requests = [];
  const desk = new Desk(store, {
    env: {},
    desiredStatePath: tempDesiredStatePath(t),
    request: async (_, { body }) => {
      requests.push(JSON.parse(body));
      const content = responses[requests.length - 1] ?? '好的。';
      return Response.json({ choices: [{ message: { content: typeof content === 'string' ? content : JSON.stringify(content) } }] });
    },
  });
  t.after(async () => { await desk.stop(); store.close(); });
  return { desk, requests };
}

async function chatAgent(desk) {
  const connection = desk.saveProvider({ name: '模型', format: 'openai', endpoint: 'http://model.test/v1', model: 'm' });
  const agent = desk.saveAgent({ name: '助手', providerId: connection.id });
  const run = desk.runAgent(agent.id, { prompt: '记住我不吃香菜', chat: true });
  await desk.stop();
  return { agent, done: desk.run(run.id) };
}

test('memory add/search Chinese (FTS trigram + LIKE short word), dedupe, categories', (t) => {
  const { desk } = fixture(t);
  const added = desk.addMemory({ content: '主人不吃香菜，喜欢吃辣', category: '禁忌', source: 'owner' });
  assert.equal(added.results[0].event, 'ADD');
  desk.addMemory({ content: '主人住在幸福小区三栋', category: 'fact' });
  // 2 字词 trigram 查不到，LIKE 兜底
  assert.equal(desk.searchMemory('香菜').results.length, 1);
  // 3 字以上走 FTS5 trigram
  assert.equal(desk.searchMemory('幸福小区').results.length, 1);
  assert.equal(desk.searchMemory('不存在的东西').results.length, 0);
  // 完全相同内容不重复存
  const again = desk.addMemory({ content: '主人不吃香菜，喜欢吃辣', category: 'taboo' });
  assert.equal(again.results[0].event, 'NONE');
  assert.equal(desk.listMemories({}).results.length, 2);
  assert.throws(() => desk.addMemory({ content: 'x', category: 'nope' }), /类别/);
  assert.throws(() => desk.addMemory({ content: '' }), /记忆内容/);
});

test('memory supersede keeps history, search only returns active', (t) => {
  const { desk } = fixture(t);
  const old = desk.addMemory({ content: '主人住在幸福小区', category: 'fact' }).results[0];
  const next = desk.addMemory({ content: '主人搬到滨江花园了', category: 'fact', supersedesId: old.id });
  assert.equal(next.results[0].event, 'UPDATE');
  assert.equal(desk.searchMemory('幸福小区').results.length, 0);
  assert.equal(desk.searchMemory('滨江花园').results.length, 1);
  const all = desk.listMemories({ status: 'all' }).results;
  assert.equal(all.length, 2);
  const superseded = all.find((item) => item.id === old.id);
  assert.equal(superseded.status, 'superseded');
  assert.equal(superseded.supersededById, next.results[0].id);
  assert.throws(() => desk.addMemory({ content: 'y', supersedesId: old.id }), /已被取代/);
});

test('memory tools: save/search/list, delete needs confirmation, per-round cap', async (t) => {
  const { desk } = fixture(t);
  const host = desk.assistantHost(async () => ({ publicationId: 'x' }));
  await executeAssistantTool(host, 'memory_save', { content: '主人决定以后都用免费收款码', category: 'decision' });
  assert.equal((await executeAssistantTool(host, 'memory_search', { query: '收款码' })).results.length, 1);
  const listed = await executeAssistantTool(host, 'memory_list', { category: 'decision' });
  assert.equal(listed.results.length, 1);
  const id = listed.results[0].id;
  const pending = await executeAssistantTool(host, 'memory_delete', { id });
  assert.equal(pending.needsConfirmation, true);
  assert.equal(desk.listMemories({}).results.length, 1);
  await executeAssistantTool(host, 'memory_delete', { id, confirm: true });
  assert.equal(desk.listMemories({}).results.length, 0);
  const limits = { writes: 0, poolWrites: 0, memoryWrites: 3 };
  await assert.rejects(
    () => executeAssistantTool(host, 'memory_save', { content: '又一条' }, limits), /记忆写入已达上限/,
  );
});

test('chat: 记住直存不绕模型，相关记忆注入系统提示词', async (t) => {
  const { desk, requests } = fixture(t, ['今晚吃清汤面，不放香菜。']);
  const { agent, done: first } = await chatAgent(desk);
  assert.match(first.output, /记下了（禁忌）/);
  assert.equal(requests.length, 0);
  assert.equal(desk.searchMemory('香菜').results.length, 1);

  const run = desk.runAgent(agent.id, { prompt: '今晚吃什么好', chat: true });
  await desk.stop();
  const second = desk.run(run.id);
  assert.match(second.output, /清汤面/);
  const system = requests[0].messages.find((m) => m.role === 'system')?.content
    ?? JSON.stringify(requests[0]);
  assert.match(system, /主人记忆/);
  assert.match(system, /不吃香菜/);
});

test('chat history persists turns and each turn auto-extracts memory with dedupe', async (t) => {
  const { desk } = fixture(t, ['好的，记下了。', '[]', '明白。', '[]']);
  const connection = desk.saveProvider({ name: '模型', format: 'openai', endpoint: 'http://model.test/v1', model: 'm' });
  const agent = desk.saveAgent({ name: '助手', providerId: connection.id });
  const run1 = desk.runAgent(agent.id, { prompt: '我不吃香菜，喜欢吃辣', chat: true });
  await desk.stop();
  assert.equal(desk.run(run1.id).status, 'succeeded');
  // 对话记录可恢复
  const history = desk.chatHistory();
  assert.equal(history.agentId, agent.id);
  assert.equal(history.turns.length, 1);
  assert.equal(history.turns[0].prompt, '我不吃香菜，喜欢吃辣');
  assert.ok(history.turns[0].output);
  // 本轮自动提炼进记忆库（source=chat），可查看
  const memories = desk.listMemories({}).results;
  assert.ok(memories.some((m) => m.content.includes('不吃香菜') && m.source === 'chat'), JSON.stringify(memories));
  // 再说一遍不重复存
  const before = memories.length;
  desk.runAgent(agent.id, { prompt: '我不吃香菜，喜欢吃辣', chat: true });
  await desk.stop();
  assert.equal(desk.listMemories({}).results.length, before);
  assert.equal(desk.chatHistory().turns.length, 2);
  // 可删除
  const target = desk.listMemories({}).results[0];
  desk.deleteMemory(target.id);
  assert.ok(!desk.listMemories({}).results.some((m) => m.id === target.id));
});
