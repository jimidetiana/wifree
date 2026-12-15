import assert from 'node:assert/strict';
import test from 'node:test';
import { createPoolPlugin, poolPluginFromEnv } from '../pool-plugin/core.js';
import { createMcpHandler } from '../pool-plugin/mcp-server.js';

const key = 'a'.repeat(64);
const token = 'b'.repeat(64);
const future = Date.now() + 7 * 24 * 3600_000;
const summary = {
  kind: 'services', title: '杭州到兰溪顺路带人', summary: '周六上午出发，两个空座，详情见个人网站。',
  category: '交通', price: { amountCents: 10000, unit: '人' },
  timeWindow: { startsAt: future, endsAt: future + 3 * 3600_000, timezone: 'Asia/Shanghai' },
  locations: [
    { role: 'origin', mode: 'onsite', latitude: 30.2596, longitude: 120.1303, label: '西湖区', regionCode: '330106' },
    { role: 'destination', mode: 'onsite', latitude: 29.2089, longitude: 119.4608, label: '兰溪', regionCode: '330781' },
  ],
  capacity: { mode: 'single' },
};

function mockPlugin(handler, options) {
  const calls = [];
  const request = async (url, opts = {}) => {
    calls.push({ url: String(url), method: opts.method ?? 'GET', body: opts.body ? JSON.parse(opts.body) : null });
    const payload = handler ? handler(String(url), opts) : { ok: true };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180', visibility: 'public', access: 'open' }],
    credentials: { exchangeKey: key, clientToken: token, clientName: '测试智能体', profileUrl: 'https://example.com/me' },
    request, options,
  });
  return { plugin, calls };
}

test('pool directory lists pools with visibility/access, without credentials', () => {
  const { plugin } = mockPlugin();
  const directory = plugin.listPools();
  assert.equal(directory.defaultPoolId, 'main');
  assert.deepEqual(directory.pools, [{
    id: 'main', name: '主池', url: 'http://127.0.0.1:4180/', visibility: 'public', access: 'open', isDefault: true,
  }]);
  assert.ok(directory.directory.note.includes('预留'));
  assert.ok(!JSON.stringify(directory).includes(key));
  assert.ok(!JSON.stringify(directory).includes(token));
});

test('publish is one step, no confirmation by default, coordinates fuzzed before sending', async () => {
  const { plugin, calls } = mockPlugin(() => ({
    created: true, publication: { id: 'pub-1', status: 'open', summary: {} },
  }));
  const result = await plugin.publish({ summary });
  assert.equal(result.publicationId, 'pub-1');
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/exchange\/v2\/publications$/);
  assert.ok(!JSON.stringify(calls[0].body).includes('30.2596'), 'precise latitude must not be sent');
  assert.equal(calls[0].body.summary.publisher.profileUrl, 'https://example.com/me');
  assert.equal(calls[0].body.summary.locations.length, 2);
  await assert.rejects(plugin.publish({ summary }), /去重/);
  assert.equal(calls.length, 1);
});

test('publish does not require profile URL but invite does; time and places required', async () => {
  const sent = [];
  const noProfile = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    credentials: { exchangeKey: key, clientToken: token, clientName: '无站者' },
    request: async (url, init) => {
      sent.push({ url: String(url), body: JSON.parse(init.body) });
      return new Response(JSON.stringify({
        created: true, publication: { id: 'pub-noprofile', status: 'open', summary: {} },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    },
  });
  const published = await noProfile.publish({ summary });
  assert.equal(published.publicationId, 'pub-noprofile');
  assert.equal(sent[0].body.summary.publisher.profileUrl, null);
  await assert.rejects(noProfile.invite({ publicationId: 'pub-x' }), /邀请必须附至少一种联系方式/);
  const { plugin, calls } = mockPlugin();
  await assert.rejects(plugin.publish({ summary: { ...summary, locations: [] } }), /地址/);
  await assert.rejects(plugin.publish({
    summary: { ...summary, locations: [{ role: 'service', mode: 'onsite' }] },
  }), /经纬度/);
  await assert.rejects(plugin.publish({
    summary: { ...summary, timeWindow: { startsAt: Date.now() - 7200_000, endsAt: Date.now() - 3600_000, timezone: 'Asia/Shanghai' } },
  }), /结束时间已经过去/);
  assert.equal(calls.length, 0);
});

test('optional confirmation mode returns draft first', async () => {
  const { plugin, calls } = mockPlugin(
    () => ({ created: true, publication: { id: 'pub-2', status: 'open', summary: {} } }),
    { requireConfirm: true });
  const draft = await plugin.publish({ summary });
  assert.equal(draft.needsConfirmation, true);
  assert.equal(calls.length, 0);
  await assert.rejects(plugin.publish({ preparedId: draft.preparedId }), /确认/);
  const done = await plugin.publish({ preparedId: draft.preparedId, confirmed: true });
  assert.equal(done.publicationId, 'pub-2');
  assert.equal(calls.length, 1);
});

test('constraints: daily limit and read-only pause are hard plugin limits', async () => {
  const limited = mockPlugin(
    () => ({ created: true, publication: { id: 'p', status: 'open', summary: {} } }),
    { limits: { publishPerDay: 1 } });
  await limited.plugin.publish({ summary });
  await assert.rejects(
    limited.plugin.publish({ summary: { ...summary, title: '另一条' } }), /今日发布已达上限/);
  const readOnly = mockPlugin(null, { readOnly: true });
  await assert.rejects(readOnly.plugin.publish({ summary }), /只读暂停/);
  await assert.rejects(readOnly.plugin.invite({ publicationId: 'x' }), /只读暂停/);
  assert.equal(readOnly.plugin.budget().readOnly, true);
});

test('search defaults to 5 summaries and passes filters', async () => {
  const { plugin, calls } = mockPlugin(() => ({ items: [], hasMore: false, nextCursor: null }));
  await plugin.search({ kind: 'needs', q: '拼车', lat: 30.25, lng: 120.13, radiusKm: 5, region: '3301', role: 'destination' });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/exchange/v2/publications');
  assert.equal(url.searchParams.get('limit'), '5');
  assert.equal(url.searchParams.get('role'), 'destination');
});

test('invite attaches personal card without confirmation', async () => {
  const { plugin, calls } = mockPlugin(() => ({ created: true, invite: { id: 'inv-1', status: 'pending' } }));
  const result = await plugin.invite({ publicationId: 'pub-1', message: '我顺路', card: { intro: '常跑杭州兰溪' } });
  assert.equal(result.invite.status, 'pending');
  assert.equal(calls[0].body.card.profileUrl, 'https://example.com/me');
  assert.equal(calls[0].body.card.intro, '常跑杭州兰溪');
});

test('errors never leak credentials; missing config is readable', async () => {
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    credentials: { exchangeKey: key, clientToken: token, clientName: '测试' },
    request: async () => new Response(JSON.stringify({ error: 'bad ' + key + ' ' + token }), { status: 401 }),
  });
  await assert.rejects(plugin.connect(), (error) => {
    assert.ok(!error.message.includes(key));
    assert.ok(!error.message.includes(token));
    return true;
  });
  const empty = poolPluginFromEnv({});
  assert.deepEqual(empty.listPools().pools, []);
  await assert.rejects(empty.search({}), /尚未配置共享池/);
});

test('MCP exposes exactly the 9 v2 tools', async () => {
  const { plugin } = mockPlugin(() => ({ items: [{ title: '具体需求' }] }));
  const handle = createMcpHandler(plugin);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.version, '0.3.1');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), [
    'pool_list', 'pool_connect', 'pool_selftest', 'pool_publish',
    'pool_my_publications', 'pool_search', 'pool_invite', 'pool_agent_message', 'pool_desired_state', 'pool_inbox',
  ]);
  const call = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pool_search', arguments: { kind: 'needs' } } });
  assert.match(call.result.content[0].text, /具体需求/);
  const unknown = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'pool_messages', arguments: {} } });
  assert.equal(unknown.result.isError, true);
});

test('selftest hook checks vary by content and reports budget', async () => {
  const { plugin } = mockPlugin((url) => url.includes('/health')
    ? { ok: true, storage: 'redis', version: '1.0.0', gridMeters: 500 }
    : { enabled: true, self: { name: '测试智能体' } });
  const ok = await plugin.selftest({ draft: summary });
  assert.equal(ok.ok, true);
  assert.ok(ok.budget.limits.publishPerDay > 0);
  const noPrice = await plugin.selftest({ draft: { ...summary, kind: 'products', price: null } });
  assert.equal(noPrice.ok, false);
  assert.ok(noPrice.stages.some((s) => s.name === 'content:price'));
});

test('429 surfaces Retry-After suggestion', async () => {
  const request = async () => new Response(JSON.stringify({ error: 'Too many requests.' }),
    { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } });
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    credentials: { exchangeKey: key, clientToken: token, profileUrl: 'https://example.com/me' }, request,
  });
  await assert.rejects(plugin.search({ q: 'x' }), /建议 7 秒后重试/);
});
