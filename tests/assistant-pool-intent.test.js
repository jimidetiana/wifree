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
