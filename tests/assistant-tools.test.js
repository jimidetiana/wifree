import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { ASSISTANT_TOOLS, executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { normalizeProfile } from '../personal-agent/server/modules/profile/index.js';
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

test('profile validates and round-trips, bad email/phone/website rejected', (t) => {
  const { desk } = fixture(t);
  assert.equal(desk.profile().name, '');
  const saved = desk.saveProfile({
    name: '张三', displayName: '阿张', phone: '13800000000', email: 'a@b.com',
    website: 'https://example.com', bio: '社区小卖部', region: '杭州西湖区',
  });
  assert.equal(saved.displayName, '阿张');
  assert.equal(desk.profile().email, 'a@b.com');
  assert.equal(desk.state().profile.phone, '13800000000');
  assert.throws(() => normalizeProfile({ email: 'nope' }), /邮箱/);
  assert.throws(() => normalizeProfile({ phone: 'abc' }), /电话/);
  assert.throws(() => normalizeProfile({ website: 'example.com' }), /个人网址/);
});

test('assistant tools cover every data domain, read and write with limits', async (t) => {
  const { desk } = fixture(t);
  const host = desk.assistantHost(async () => ({ publicationId: 'x' }));
  const names = ASSISTANT_TOOLS.map((tool) => tool.name);
  for (const expected of ['overview', 'get_profile', 'list_addresses', 'list_items', 'get_shop', 'list_orders',
    'list_pools', 'pool_my_publications', 'pool_inbox', 'agent_inbox', 'list_dev_pages', 'showcase_info',
    'settings_overview', 'update_profile', 'create_item', 'update_order', 'publish_item', 'pool_invite']) {
    assert.ok(names.includes(expected), expected);
  }
  await executeAssistantTool(host, 'update_profile', { displayName: '阿张', email: 'a@b.com' });
  assert.equal((await executeAssistantTool(host, 'get_profile', {})).displayName, '阿张');
  const need = await executeAssistantTool(host, 'create_item', {
    kind: 'needs', item: { title: '修路由器', description: '家里 Wi-Fi 掉线' },
  });
  assert.equal((await executeAssistantTool(host, 'list_items', { kind: 'needs' })).length, 1);
  const overview = await executeAssistantTool(host, 'overview', {});
  assert.equal(overview.counts.needs, 1);
  assert.equal(overview.profileFilled, true);
  // 删除需确认：不带 confirm 不执行
  const pending = await executeAssistantTool(host, 'delete_item', { kind: 'needs', id: need.id });
  assert.equal(pending.needsConfirmation, true);
  assert.equal((await executeAssistantTool(host, 'list_items', { kind: 'needs' })).length, 1);
  await executeAssistantTool(host, 'delete_item', { kind: 'needs', id: need.id, confirm: true });
  assert.equal((await executeAssistantTool(host, 'list_items', { kind: 'needs' })).length, 0);
  // 设置概览不含密钥
  desk.saveProvider({ name: '模型', format: 'openai', endpoint: 'http://model.test/v1', model: 'm', apiKey: 'secret-key-123' });
  const settings = await executeAssistantTool(host, 'settings_overview', {});
  assert.ok(!JSON.stringify(settings).includes('secret-key-123'));
  assert.equal(settings.providers[0].hasKey, true);
  // 写限额
  const limits = { writes: 10, poolWrites: 0 };
  await assert.rejects(() => executeAssistantTool(host, 'update_profile', { bio: 'x' }, limits), /上限/);
  await assert.rejects(() => executeAssistantTool(host, 'nope', {}), /未知工具/);
});

test('chat tool loop: model calls list_orders, result fed back, human answer', async (t) => {
  const { desk, requests } = fixture(t, [
    { tool: 'workstation_tool', arguments: { name: 'create_item', args: { kind: 'needs', item: { title: '借梯子', description: '换灯泡用' } } } },
    { tool: 'workstation_tool', arguments: { name: 'list_items', args: { kind: 'needs' } } },
    '已帮你记下需求「借梯子」，现在共 1 条需求。',
  ]);
  const connection = desk.saveProvider({ name: '模型', format: 'openai', endpoint: 'http://model.test/v1', model: 'm' });
  const agent = desk.saveAgent({ name: '助手', providerId: connection.id });
  const run = desk.runAgent(agent.id, { prompt: '帮我记个需求：借梯子换灯泡', chat: true });
  await desk.stop();
  const done = desk.run(run.id);
  assert.match(done.output, /借梯子/);
  assert.equal(desk.listPersonal('needs').length, 1);
  assert.equal(requests.length, 3);
  // 系统提示词含工具清单与概览
  const system = requests[0].messages[0].content;
  assert.match(system, /workstation_tool/);
  assert.match(system, /当前工作站概览/);
});
