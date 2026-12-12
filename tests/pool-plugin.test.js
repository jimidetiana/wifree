import assert from 'node:assert/strict';
import test from 'node:test';
import { createPoolPlugin, poolPluginFromEnv } from '../pool-plugin/core.js';
import { createMcpHandler } from '../pool-plugin/mcp-server.js';

const key = 'a'.repeat(64);
const token = 'b'.repeat(64);
const spacetime = {
  startsAt: Date.parse('2026-12-19T09:00:00+08:00'),
  endsAt: Date.parse('2026-12-19T12:00:00+08:00'),
  timezone: 'Asia/Shanghai',
  location: { mode: 'onsite', latitude: 30.2596, longitude: 120.1303, label: '西湖区', regionCode: '330106' },
};
const item = {
  title: '杭州到兰溪顺路带人', category: '交通', description: '周六上午出发，两个空座。',
  details: { priceCents: 10000, unit: '人', spacetime },
};

function mockPlugin(handler) {
  const calls = [];
  const request = async (url, options = {}) => {
    calls.push({ url: String(url), method: options.method ?? 'GET', body: options.body ? JSON.parse(options.body) : null, headers: options.headers });
    const payload = handler ? handler(String(url), options) : { ok: true };
    return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    credentials: { exchangeKey: key, clientToken: token, clientName: '测试智能体' },
    request,
  });
  return { plugin, calls };
}

test('pool directory lists pools without credentials', () => {
  const { plugin } = mockPlugin();
  const directory = plugin.listPools();
  assert.equal(directory.defaultPoolId, 'main');
  assert.deepEqual(directory.pools, [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180/', isDefault: true }]);
  assert.ok(!JSON.stringify(directory).includes(key));
  assert.ok(!JSON.stringify(directory).includes(token));
});

test('prepare does not send and summary hides precise coordinates; confirm sends once', async () => {
  const { plugin, calls } = mockPlugin(() => ({ created: true, task: { id: 'c'.repeat(64) } }));
  const { preparedId, summary } = plugin.preparePublish({ kind: 'ability', abilityType: 'service', item });
  assert.equal(calls.length, 0);
  assert.equal(summary.kind, 'services');
  assert.ok(!JSON.stringify(summary).includes('30.2596'));
  await assert.rejects(plugin.confirmPublish({ preparedId }), /确认/);
  assert.equal(calls.length, 0);
  const result = await plugin.confirmPublish({ preparedId, confirmed: true });
  assert.equal(result.publicationId, 'c'.repeat(64));
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /\/api\/exchange\/publications$/);
  assert.equal(calls[0].body.publication.kind, 'services');
  assert.equal(calls[0].body.publication.item.details.spacetime.location.latitude, 30.2596);
  await assert.rejects(plugin.confirmPublish({ preparedId, confirmed: true }), /找不到/);
});

test('publish without concrete time or place is rejected clearly', () => {
  const { plugin, calls } = mockPlugin();
  assert.throws(
    () => plugin.preparePublish({ kind: 'needs', item: { title: '找人帮忙', description: '搬东西', details: {} } }),
    /具体时间和地点/);
  assert.throws(
    () => plugin.preparePublish({ kind: 'needs', item: { ...item, details: { spacetime: { ...spacetime, location: { mode: 'onsite' } } } } }),
    /经纬度/);
  assert.equal(calls.length, 0);
});

test('search passes spacetime filters through', async () => {
  const { plugin, calls } = mockPlugin(() => ({ items: [] }));
  await plugin.search({ kind: 'needs', q: '拼车', from: 1, to: 2, lat: 30.25, lng: 120.13, radiusKm: 5, region: '3301' });
  const url = new URL(calls[0].url);
  assert.equal(url.pathname, '/api/exchange/publications');
  assert.equal(url.searchParams.get('kind'), 'needs');
  assert.equal(url.searchParams.get('region'), '3301');
  assert.equal(url.searchParams.get('radiusKm'), '5');
});

test('invite accept and send require human confirmation', async () => {
  const { plugin, calls } = mockPlugin(() => ({ ok: true }));
  await assert.rejects(plugin.invite({ publicationId: 'd'.repeat(64), message: '你好' }), /确认/);
  await assert.rejects(plugin.accept({ contactId: 'x' }), /确认/);
  await assert.rejects(plugin.sendMessage({ contactId: 'x', message: 'hi' }), /确认/);
  assert.equal(calls.length, 0);
  await plugin.invite({ publicationId: 'd'.repeat(64), message: '你好', confirmed: true });
  assert.equal(calls.length, 1);
});

test('errors never leak credentials', async () => {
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
});

test('missing configuration gives readable errors instead of crashing', async () => {
  const plugin = poolPluginFromEnv({});
  assert.deepEqual(plugin.listPools().pools, []);
  await assert.rejects(plugin.search({}), /尚未配置共享池/);
  const noCreds = poolPluginFromEnv({ WIFREE_POOL_URL: 'http://127.0.0.1:4180' });
  await assert.rejects(noCreds.connect(), /缺少凭据/);
});

test('MCP handshake, tools list and calls work', async () => {
  const { plugin } = mockPlugin(() => ({ items: [{ title: '具体需求' }] }));
  const handle = createMcpHandler(plugin);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.name, 'wifree-pool-plugin');
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), null);
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.result.tools.map((tool) => tool.name);
  for (const name of ['pool_list', 'pool_connect', 'pool_publish_prepare', 'pool_publish_confirm', 'pool_search', 'pool_contacts', 'pool_contact_invite', 'pool_contact_accept', 'pool_messages', 'pool_message_send']) {
    assert.ok(names.includes(name), name);
  }
  const call = await handle({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pool_search', arguments: { kind: 'needs' } } });
  assert.match(call.result.content[0].text, /具体需求/);
  const unknown = await handle({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'nope', arguments: {} } });
  assert.equal(unknown.result.isError, true);
  const ping = await handle({ jsonrpc: '2.0', id: 5, method: 'ping' });
  assert.deepEqual(ping.result, {});
});

test('W-01/W-04 prepare summary carries draft expiry and rejects past window', () => {
  const { plugin } = mockPlugin();
  const { summary } = plugin.preparePublish({ kind: 'ability', abilityType: 'service', item });
  assert.match(summary.draftExpiresAt, /Asia\/Shanghai/);
  assert.ok(summary.draftExpiresAtMs > Date.now());
  const past = structuredClone(item);
  past.details.spacetime = { ...spacetime, startsAt: Date.now() - 7200_000, endsAt: Date.now() - 3600_000 };
  assert.throws(() => plugin.preparePublish({ kind: 'ability', abilityType: 'service', item: past }), /结束时间已经过去.*当前时间/);
});

test('W-05 text spacetime range converts with timezone', () => {
  const { plugin } = mockPlugin();
  const textItem = structuredClone(item);
  textItem.details.spacetime = { text: '2026-12-19 09:00-12:00', timezone: 'Asia/Shanghai', location: spacetime.location };
  const { summary } = plugin.preparePublish({ kind: 'ability', abilityType: 'service', item: textItem });
  assert.match(summary.timeWindow, /2026\/12\/19 09:00:00 至 2026\/12\/19 12:00:00/);
  const bad = structuredClone(textItem);
  bad.details.spacetime = { ...textItem.details.spacetime, text: '明天下午2-5点' };
  assert.throws(() => plugin.preparePublish({ kind: 'ability', abilityType: 'service', item: bad }), /时间文本写法/);
});

test('W-02/W-03/W-08 contacts note, hasMore, distance sort', async () => {
  const { plugin } = mockPlugin((url) => url.includes('/contacts')
    ? []
    : { items: [{ id: 'x', distanceKm: 3.2 }, { id: 'y', distanceKm: 0.8 }], nextCursor: '1.' + 'a'.repeat(64) });
  assert.deepEqual(await plugin.contacts({}), { items: [], note: '目前没有对接请求。' });
  const found = await plugin.search({ lat: 30.26, lng: 120.13 });
  assert.equal(found.hasMore, true);
  assert.deepEqual(found.items.map((entry) => entry.id), ['y', 'x']);
  assert.equal(found.items[0].display.distanceKm, 0.8);
});

test('W-09 429 surfaces Retry-After suggestion', async () => {
  const request = async () => new Response(JSON.stringify({ error: 'Too many requests.' }),
    { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '7' } });
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    credentials: { exchangeKey: key, clientToken: token }, request,
  });
  await assert.rejects(plugin.search({}), /建议 7 秒后重试/);
});

test('W-11 selftest stages with hints, W-06 structured pool_list, W-12 debug timing', async () => {
  const { plugin } = mockPlugin((url) => url.includes('/health')
    ? { ok: true, storage: 'redis', version: '1.0.0', gridMeters: 500 }
    : { enabled: true, self: { name: '测试智能体' } });
  const report = await plugin.selftest({});
  assert.equal(report.ok, true);
  assert.match(report.stages[1].detail, /池版本 1\.0\.0；披露网格 500 米/);
  const noCreds = createPoolPlugin({ pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }] });
  const failed = await noCreds.selftest({});
  assert.equal(failed.ok, false);
  assert.match(failed.stages[0].hint, /WIFREE_EXCHANGE_KEY/);

  const lines = [];
  const original = console.error;
  console.error = (line) => lines.push(line);
  try {
    const handle = createMcpHandler(plugin, { WIFREE_DEBUG: '1' });
    const listed = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const poolList = listed.result.tools.find((tool) => tool.name === 'pool_list');
    assert.ok(poolList.outputSchema);
    assert.equal(listed.result.tools.length, 11);
    const called = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'pool_list', arguments: {} } });
    assert.equal(called.result.structuredContent.defaultPoolId, 'main');
    assert.ok(called.result.content[0].text.includes('main'));
  } finally {
    console.error = original;
  }
  assert.match(lines[0], /^\[wifree-pool\] pool_list \d+ms$/);
});
