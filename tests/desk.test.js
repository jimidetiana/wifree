import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const connection = {
  name: '本地测试', format: 'openai', model: 'fixture-chat',
  endpoint: 'http://model.test/chat/completions', apiKey: 'fixture-model-key',
};
const mockOutput = (text) => Response.json({ choices: [{ message: { content: text } }] });
const startTime = new Date(2026, 11, 10, 8).getTime();

function fixture(t, request = async () => mockOutput('回复')) {
  const store = createStore(':memory:', randomBytes(32));
  let now = startTime;
  const desk = new Desk(store, { clock: () => now, request, desiredStatePath: tempDesiredStatePath(t) });
  t.after(async () => {
    await desk.stop();
    store.close();
  });
  const provider = desk.saveProvider(connection);
  const agent = desk.saveAgent({ name: '简报助手', description: '整理任务', systemPrompt: '写简报。', providerId: provider.id });
  return { desk, store, agent, provider, setTime: (time) => { now = time; } };
}

test('tests and edits providers without revealing stored credentials', async (t) => {
  let seenToken;
  const { desk, provider } = fixture(t, async (_, { headers }) => {
    seenToken = headers.get('authorization');
    return mockOutput('OK');
  });
  assert.equal(provider.hasKey, true);
  assert.equal(provider.apiKey, undefined);
  const updated = desk.saveProvider({ ...connection, name: '已修改', apiKey: '' }, provider.id);
  assert.equal(updated.name, '已修改');
  assert.equal(desk.state().providers[0].apiKey, undefined);
  assert.deepEqual(await desk.testProvider({ ...updated, apiKey: '' }), { output: 'OK' });
  assert.equal(seenToken, 'Bearer fixture-model-key');
  const cleared = desk.saveProvider({ ...updated, clearKey: true }, provider.id);
  assert.equal(cleared.hasKey, false);
  assert.throws(() => desk.saveProvider(connection, 'missing'), { status: 404 });
  assert.throws(() => desk.deleteProvider('missing'), { status: 404 });
  await assert.rejects(desk.testProvider({ ...connection, id: 'missing' }), { status: 404 });
});

test('keeps conversation turns and includes system prompt on subsequent manual runs', async (t) => {
  const requests = [];
  const { desk, agent } = fixture(t, async (_, { body }) => {
    requests.push(JSON.parse(body));
    return mockOutput(requests.length === 1 ? '第一条回复' : '第二条回复');
  });
  const run = desk.runAgent(agent.id, { prompt: '第一次' });
  assert.equal(run.status, 'running');
  await desk.stop();
  assert.equal(desk.run(run.id).output, '第一条回复');
  desk.runAgent(agent.id, { prompt: '继续' });
  await desk.stop();
  assert.match(requests[1].messages[0].content, /外层封装[\s\S]*主人补充设定\n写简报。$/);
  assert.deepEqual(requests[1].messages.slice(1), [
    { role: 'user', content: '第一次' },
    { role: 'assistant', content: '第一条回复' },
    { role: 'user', content: '继续' },
  ]);
  assert.deepEqual(desk.agentRuns(agent.id).map((item) => item.output), ['第一条回复', '第二条回复']);
  assert.equal(desk.state().unread, 0);
  assert.throws(() => desk.runAgent(agent.id, { prompt: '' }), /填写/);
  assert.throws(() => desk.run('missing'), { status: 404 });
  assert.throws(() => desk.agentRuns('missing'), { status: 404 });
});

test('prevents duplicate in-flight runs and saves provider errors', async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const { desk, agent } = fixture(t, async () => gate);
  const run = desk.runAgent(agent.id, { prompt: 'first' });
  assert.throws(() => desk.runAgent(agent.id, { prompt: 'second' }), { status: 409 });
  finish(new Response('private upstream error', { status: 401 }));
  await desk.stop();
  assert.equal(desk.run(run.id).status, 'failed');
  assert.match(desk.run(run.id).error, /401/);
  assert.doesNotMatch(desk.run(run.id).error, /private/);
});

test('keeps slow runs active until the configured timeout and recovery grace have elapsed', async (t) => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  const { desk, store, agent, provider, setTime } = fixture(t, async () => gate);
  desk.saveProvider({ ...provider, timeoutSeconds: 180 }, provider.id);
  assert.equal(desk.state().providers[0].timeoutSeconds, 180);
  const run = desk.runAgent(agent.id, { prompt: '生成一条较慢的回复' });
  try {
    setTime(startTime + 100_000);
    desk.tick();
    assert.equal(desk.run(run.id).status, 'running');
    assert.equal(store.staleRuns(startTime + 210_000, 90_000).length, 0);
    assert.equal(store.staleRuns(startTime + 210_001, 90_000)[0].id, run.id);
  } finally {
    finish(mockOutput('回复完成'));
  }
  await desk.stop();
  assert.equal(desk.run(run.id).output, '回复完成');
});

test('detaches removed providers and agents without discarding schedule configuration', async (t) => {
  const { desk, agent, provider } = fixture(t);
  const task = desk.saveSchedule({ name: '晚报', agentId: agent.id, prompt: '写晚报', timing: { type: 'daily', time: '18:00' } });
  assert.throws(() => desk.saveAgent({ ...agent, temperature: 1.1 }, agent.id), /温度/);
  assert.throws(() => desk.saveAgent({ ...agent, providerId: 'missing' }, agent.id), { status: 404 });
  assert.throws(() => desk.saveAgent(agent, 'missing'), { status: 404 });
  const updated = desk.saveAgent({ ...agent, temperature: 0.4, name: '晚报助手' }, agent.id);
  assert.equal(updated.temperature, 0.4);
  desk.deleteProvider(provider.id);
  assert.equal(desk.state().agents[0].providerId, null);
  assert.equal(desk.state().schedules[0].enabled, false);
  assert.throws(() => desk.runAgent(agent.id, { prompt: '写晚报' }), /选择 API 连接/);
  assert.throws(() => desk.runSchedule(task.id), /已连接 API/);
  assert.throws(() => desk.toggleSchedule(task.id, true), /选择 API 连接/);
  desk.deleteAgent(agent.id);
  assert.equal(desk.state().schedules[0].agentId, null);
  assert.throws(() => desk.deleteAgent(agent.id), { status: 404 });
  desk.deleteSchedule(task.id);
  assert.equal(desk.state().schedules.length, 0);
  assert.throws(() => desk.deleteSchedule(task.id), { status: 404 });
});

test('claims one-time schedules exactly once, then records and delivers notices', async (t) => {
  const posted = [];
  const { desk, agent, setTime } = fixture(t, async (url, options) => {
    const body = JSON.parse(options.body);
    if (url === 'http://hook.test/send?key=fixture') {
      posted.push(body);
      return new Response(null, { status: 204 });
    }
    assert.equal(body.messages.length, 2);
    assert.equal(body.messages[1].content, '写每日简报');
    return mockOutput('定时任务结果');
  });
  const settings = desk.saveSettings({ channel: 'generic', enabled: true, url: 'http://hook.test/send?key=fixture' });
  assert.equal(settings.url, undefined);
  assert.equal(settings.hasUrl, true);
  await desk.testNotification();
  assert.equal(posted[0].status, 'test');
  const task = desk.saveSchedule({ name: '简报', agentId: agent.id, prompt: '写每日简报', timing: { type: 'once', at: startTime + 1000 } });
  desk.tick();
  assert.equal(desk.state().runs.length, 0);
  setTime(startTime + 1000);
  desk.start();
  desk.start();
  desk.tick();
  await desk.stop();
  desk.tick();
  const state = desk.state();
  assert.equal(state.runs.length, 1);
  assert.equal(state.runs[0].scheduleId, task.id);
  assert.equal(state.schedules[0].nextAt, null);
  assert.equal(state.schedules[0].enabled, false);
  assert.equal(state.notifications[0].message, '定时任务结果');
  assert.equal(state.notifications[0].delivery, 'sent');
  assert.equal(posted[1].runId, state.runs[0].id);
  assert.equal(state.unread, 1);
  desk.readNotifications({ id: state.notifications[0].id });
  assert.equal(desk.state().unread, 0);
  assert.throws(() => desk.toggleSchedule(task.id, true), /未来/);
});

test('keeps interval phase, allows immediate runs, and updates task enablement', async (t) => {
  const { desk, agent, setTime } = fixture(t);
  const task = desk.saveSchedule({ name: '定期整理', agentId: agent.id, prompt: '归纳', notify: false, timing: { type: 'interval', minutes: 2 } });
  setTime(startTime + 50_000);
  const renamed = desk.saveSchedule({ ...task, name: '两分钟整理' }, task.id);
  assert.equal(renamed.nextAt, task.nextAt);
  assert.equal(desk.toggleSchedule(task.id, true).nextAt, task.nextAt);
  desk.runSchedule(task.id);
  assert.throws(() => desk.runSchedule(task.id), { status: 409 });
  await desk.stop();
  assert.equal(desk.state().schedules[0].nextAt, task.nextAt);
  assert.equal(desk.state().notifications.length, 0);
  setTime(startTime + 495_000);
  desk.tick();
  await desk.stop();
  assert.equal(desk.state().runs.length, 2);
  assert.equal(desk.state().schedules[0].nextAt, startTime + 600_000);
  assert.equal(desk.toggleSchedule(task.id, false).nextAt, null);
  assert.equal(desk.toggleSchedule(task.id, true).nextAt, startTime + 615_000);
  assert.throws(() => desk.toggleSchedule(task.id, 'true'), /启用/);
  assert.throws(() => desk.runSchedule('missing'), { status: 404 });
});

test('keeps the inbox result when a webhook fails and reconciles interrupted runs', async (t) => {
  const { desk, store, agent, setTime } = fixture(t, async (url) => {
    if (url.startsWith('http://hook.test')) return new Response(null, { status: 503 });
    return new Response('error', { status: 429 });
  });
  await assert.rejects(desk.testNotification(), /先启用/);
  desk.saveSettings({ enabled: true, url: 'http://hook.test/fail', channel: 'generic' });
  const task = desk.saveSchedule({ name: '失败测试', agentId: agent.id, prompt: '测试', timing: { type: 'daily', time: '18:00' } });
  const run = desk.runSchedule(task.id);
  await desk.stop();
  assert.equal(desk.run(run.id).status, 'failed');
  assert.equal(desk.state().notifications[0].delivery, 'failed');
  assert.match(desk.state().notifications[0].deliveryError, /503/);
  assert.match(desk.state().notifications[0].message, /429/);
  store.enqueue({
    id: 'interrupted', agentId: agent.id, agentName: agent.name, scheduleId: task.id, scheduleName: task.name,
    prompt: task.prompt, source: 'schedule', notify: true, createdAt: startTime,
  });
  setTime(startTime + 90_001);
  desk.tick();
  await desk.stop();
  assert.match(desk.run('interrupted').error, /中断/);
  assert.equal(desk.state().unread, 2);
  desk.readNotifications({});
  assert.equal(desk.state().unread, 0);
});

test('reopens stored data and credentials from SQLite', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-desk-data-'));
  const filename = join(directory, 'state.sqlite');
  const key = randomBytes(32);
  let store = createStore(filename, key);
  t.after(() => {
    store.close();
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });
  const desiredStatePath = join(directory, 'desired-state.json');
  const first = new Desk(store, { desiredStatePath, request: async () => mockOutput('磁盘回复') });
  const provider = first.saveProvider(connection);
  const agent = first.saveAgent({ name: '持久化 Agent', providerId: provider.id });
  const task = first.saveSchedule({ name: '持久化任务', agentId: agent.id, prompt: '输入', timing: { type: 'interval', minutes: 1 } });
  const run = first.runSchedule(task.id);
  await first.stop();
  first.saveSettings({ enabled: false, url: 'http://hook.test/path', channel: 'generic' });
  store.close();
  store = createStore(filename, key);
  const reopened = new Desk(store, { desiredStatePath });
  assert.equal(reopened.state().providers[0].hasKey, true);
  assert.equal(store.provider(provider.id).apiKey, connection.apiKey);
  assert.equal(store.settings().url, 'http://hook.test/path');
  assert.equal(reopened.state().agents[0].name, agent.name);
  assert.equal(reopened.state().schedules[0].nextAt, task.nextAt);
  assert.equal(reopened.run(run.id).output, '磁盘回复');
  assert.equal(reopened.state().unread, 1);
});
