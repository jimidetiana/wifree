import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runChat } from '../personal-agent/server/modules/chat/chat.js';

const provider = { format: 'openai', endpoint: 'http://model.test', model: 'fixture' };
const agent = { systemPrompt: '', temperature: 0 };

test('pool search intent routes to tools instead of canned draft questions', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shopOrders: () => [], shop: () => ({ enabled: false }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    poolSearch: async (args) => {
      calls.push(['pool_search', args]);
      return { items: [{ id: 'pub-1', summary: { title: '抽纸 3包', publisher: { name: '楼下便利店' }, price: { amountCents: 990 } } }] };
    },
    poolInvite: async (args) => { calls.push(['pool_invite', args]); return { created: true }; },
  };
  const result = await runChat(provider, agent,
    [{ role: 'user', content: '帮我在池子里找抽纸，我要买2提。找到了就定向联系卖家，留言说明要2提配送。' }],
    { kind: 'needs', draft: null }, { request: async () => { throw new Error('model should not be called'); }, publish: async () => {}, listPersonal: () => [], host });
  assert.match(result.output, /楼下便利店/);
  assert.match(result.output, /已定向联系/);
  assert.deepEqual(calls.map(([name]) => name), ['pool_search', 'pool_invite']);
  assert.equal(calls[0][1].q, '抽纸');
});

test('seller inbox intent judges delivery and selects via tools', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shopOrders: () => [], shop: () => ({ enabled: true, name: '小卖部' }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    poolInbox: async () => ({
      receivedInvites: [{ id: 'inv-1', publicationId: 'pub-1', status: 'pending', publicationTitle: '抽纸', message: '要2提', card: { name: '买家' } }],
    }),
    judgeDelivery: async (args) => { calls.push(['delivery_judge', args]); return { decision: 'accept', distanceKm: 2.5, feeCents: 0 }; },
    poolManage: async (args) => { calls.push(['pool_manage', args]); return {}; },
  };
  const result = await runChat(provider, agent,
    [{ role: 'user', content: '查看收件箱的定向联系，收货地址杭州市西湖区文三路100号，在配送范围内就接受。' }],
    null, { request: async () => { throw new Error('model should not be called'); }, publish: async () => {}, listPersonal: () => [], host });
  assert.match(result.output, /已选定接受/);
  assert.deepEqual(calls.map(([name]) => name), ['delivery_judge', 'pool_manage']);
});

test('search intent mentioning 发布者 still routes to tools', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shopOrders: () => [], shop: () => ({ enabled: false }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    poolSearch: async (args) => {
      calls.push(['pool_search', args]);
      return { items: [{ id: 'pub-2', summary: { title: '招人帮忙搬货', publisher: { name: '幸福小区小卖部' } } }] };
    },
    poolInvite: async (args) => { calls.push(['pool_invite', args]); return { created: true }; },
  };
  const result = await runChat(provider, agent,
    [{ role: 'user', content: '帮我在池子里找搬货，找到了就定向联系发布者，留言说明我可以帮忙搬货，今天下午有空。' }],
    null, { request: async () => { throw new Error('model should not be called'); }, publish: async () => {}, listPersonal: () => [], host });
  assert.match(result.output, /已定向联系/);
  assert.deepEqual(calls.map(([name]) => name), ['pool_search', 'pool_invite']);
  assert.equal(calls[0][1].q, '搬货');
});

test('DSML tool markup from the model is executed, not leaked to the user', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shopOrders: () => [], shop: () => ({ enabled: false }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    poolInvite: async (args) => { calls.push(['pool_invite', args]); return { created: true }; },
  };
  const dsml = '<｜｜DSML｜｜ calls> <｜｜DSML｜｜ invoke name="workstation_tool"> '
    + '<｜｜DSML｜｜ parameter name="arguments" string="false">'
    + '{"name": "pool_invite", "args": {"publicationId": "pub-2", "message": "我可以帮忙搬货。"}}'
    + '</｜｜DSML｜｜ parameter> </｜｜DSML｜｜ invoke> </｜｜DSML｜｜ calls>';
  const replies = [dsml, '已定向联系发布者，等对方选定。'];
  const result = await runChat({ ...provider, endpoint: 'http://model.test/v1/chat/completions', headers: {}, method: 'POST' }, agent,
    [{ role: 'user', content: '联系一下刚才那条搬货需求的发布者。' }],
    null, {
      request: async () => Response.json({ choices: [{ message: { content: replies.shift() } }] }),
      publish: async () => {}, listPersonal: () => [], host,
    });
  assert.deepEqual(calls.map(([name]) => name), ['pool_invite']);
  assert.equal(calls[0][1].publicationId, 'pub-2');
  assert.match(result.output, /已定向联系/);
  assert.ok(!result.output.includes('DSML'));
});

test('DSML split name/arguments parameters are executed too', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shopOrders: () => [], shop: () => ({ enabled: true }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    listPersonal: (kind) => { calls.push(['list_items', kind]); return []; },
  };
  const dsml = '<｜｜DSML｜｜ calls>\n<｜｜DSML｜｜ invoke name="workstation_tool">\n'
    + '<｜｜DSML｜｜ parameter name="arguments" string="false">{"kind": "products"}</｜｜DSML｜｜ parameter>\n'
    + '<｜｜DSML｜｜ parameter name="name" string="true">list_items</｜｜DSML｜｜ parameter>\n'
    + '</｜｜DSML｜｜ invoke>\n</｜｜DSML｜｜ calls>';
  const replies = [dsml, '商品清单为空。'];
  const result = await runChat({ ...provider, endpoint: 'http://model.test/v1/chat/completions', headers: {}, method: 'POST' }, agent,
    [{ role: 'user', content: '列一下我的商品。' }],
    null, {
      request: async () => Response.json({ choices: [{ message: { content: replies.shift() } }] }),
      publish: async () => {}, listPersonal: () => [], host,
    });
  assert.ok(calls.some(([name, kind]) => name === 'list_items' && kind === 'products'));
  assert.ok(!result.output.includes('DSML'));
});

test('bare invoke markup without DSML wrapper is executed, not leaked', async () => {
  const calls = [];
  const host = {
    profile: () => ({}), listPersonal: () => [], shop: () => ({ enabled: true }),
    listPools: () => ({ pools: [], currentPoolId: null }), agentInbox: () => ({ unread: 0 }),
    listDevPages: () => [], memoryCounts: () => ({ active: 0 }), memoryContext: () => '',
    shopOrders: () => { calls.push(['list_orders']); return []; },
  };
  const bare = '\n\n<invoke name="workstation_tool">\n<parameter name="name">list_orders</parameter>\n</invoke>';
  const replies = [bare, '最近没有订单。'];
  const result = await runChat({ ...provider, endpoint: 'http://model.test/v1/chat/completions', headers: {}, method: 'POST' }, agent,
    [{ role: 'user', content: '查看最近的订单，汇报最新一单状态' }],
    null, {
      request: async () => Response.json({ choices: [{ message: { content: replies.shift() } }] }),
      publish: async () => {}, listPersonal: () => [], host,
    });
  assert.ok(calls.some(([name]) => name === 'list_orders'));
  assert.ok(!result.output.includes('invoke'));
  assert.match(result.output, /没有订单/);
});
