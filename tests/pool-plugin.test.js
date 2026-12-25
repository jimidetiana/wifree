import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPoolPlugin, DEFAULT_DIRECTORY_URL, poolPluginFromEnv } from '../pool-plugin/core.js';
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
  assert.equal(directory.directory.url, DEFAULT_DIRECTORY_URL);
  assert.ok(directory.directory.note.includes('私有池不进目录'));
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

test('MCP exposes exactly the 11 v2 tools', async () => {
  const { plugin } = mockPlugin(() => ({ items: [{ title: '具体需求' }] }));
  const handle = createMcpHandler(plugin);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.version, '0.4.0');
  const list = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(list.result.tools.map((t) => t.name), [
    'pool_list', 'pool_directory_register', 'pool_connect', 'pool_selftest', 'pool_publish',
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

test('directory: default URL, env override, and off disable', async () => {
  const seenUrls = [];
  const fakeReq = async (url) => {
    seenUrls.push(String(url));
    return new Response(JSON.stringify({ pools: [], total: 0 }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  const def = poolPluginFromEnv({}, fakeReq);
  assert.equal(def.listPools().directory.url, DEFAULT_DIRECTORY_URL);
  const defRes = await def.discoverDirectory({ q: '社区', region: '北京', category: '互助', access: 'open' });
  assert.equal(defRes.url, DEFAULT_DIRECTORY_URL);
  assert.equal(seenUrls[0], DEFAULT_DIRECTORY_URL + '/api/directory/pools?q=%E7%A4%BE%E5%8C%BA&region=%E5%8C%97%E4%BA%AC&category=%E4%BA%92%E5%8A%A9&access=open');

  const custom = poolPluginFromEnv({ WIFREE_DIRECTORY_URL: 'https://dir.example.com/custom/' }, fakeReq);
  assert.equal(custom.listPools().directory.url, 'https://dir.example.com/custom');
  const customRes = await custom.discoverDirectory();
  assert.equal(customRes.url, 'https://dir.example.com/custom');
  assert.equal(seenUrls[1], 'https://dir.example.com/custom/api/directory/pools');

  const disabled = poolPluginFromEnv({ WIFREE_DIRECTORY_URL: 'off' }, fakeReq);
  assert.equal(disabled.listPools().directory.url, null);
  const offRes = await disabled.discoverDirectory();
  assert.deepEqual(offRes, { url: null, pools: [], total: 0, note: '目录发现已禁用（WIFREE_DIRECTORY_URL=off）' });
  assert.equal(seenUrls.length, 2, 'off mode must not issue network requests');
});

test('directory: joined marker matches normalized local pool URLs and MCP pool_list uses it', async () => {
  const { plugin } = mockPlugin(() => ({
    pools: [
      { id: 'd1', name: '主池', url: 'http://127.0.0.1:4180', alive: true, access: 'open' },
      { id: 'd2', name: '其他公开池', url: 'https://other.example.com/', alive: true, access: 'invite' },
    ],
    total: 2,
  }));
  const handle = createMcpHandler(plugin);
  const reply = await handle({
    jsonrpc: '2.0', id: 10, method: 'tools/call',
    params: { name: 'pool_list', arguments: { region: '杭州' } },
  });
  assert.ok(!reply.result.isError);
  const data = reply.result.structuredContent;
  assert.equal(data.pools.length, 1);
  assert.equal(data.defaultPoolId, 'main');
  assert.equal(data.directory.url, DEFAULT_DIRECTORY_URL);
  assert.equal(data.directory.total, 2);
  assert.equal(data.directory.pools[0].joined, true);
  assert.equal(data.directory.pools[1].joined, false);
});

test('directory: unreachable or non-200 still returns local pools with error', async () => {
  const unreachable = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    request: async () => { throw new Error('ECONNREFUSED'); },
  });
  const res1 = await unreachable.listPoolsWithDirectory();
  assert.equal(res1.pools.length, 1);
  assert.equal(res1.directory.url, DEFAULT_DIRECTORY_URL);
  assert.deepEqual(res1.directory.pools, []);
  assert.equal(res1.directory.total, 0);
  assert.match(res1.directory.error, /无法连接/);

  const badStatus = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
    request: async () => new Response(JSON.stringify({ error: '服务维护中' }), {
      status: 503, headers: { 'Content-Type': 'application/json' },
    }),
  });
  const handle = createMcpHandler(badStatus);
  const reply = await handle({
    jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'pool_list', arguments: {} },
  });
  assert.ok(!reply.result.isError);
  assert.equal(reply.result.structuredContent.pools.length, 1);
  assert.match(reply.result.structuredContent.directory.error, /503.*服务维护中/);
});

test('directory register: saves manageToken with 0600, omits token from result, overwrites same id', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'wifree-dir-reg-'));
  try {
    const regDir = join(tmp, 'nested');
    const regFile = join(regDir, 'directory-registrations.json');
    const secretToken1 = 'c'.repeat(64);
    const secretToken2 = 'd'.repeat(64);
    let callCount = 0;
    const plugin = createPoolPlugin({
      request: async (url, init) => {
        callCount += 1;
        assert.equal(String(url), 'https://dir.example.com/api/directory/pools');
        assert.equal(init.method, 'POST');
        const body = JSON.parse(init.body);
        assert.equal(body.visibility, 'public');
        return new Response(JSON.stringify({
          pool: { id: 'pool-uuid-1', name: body.name, url: body.url, alive: true, registeredAt: 1700000000000 },
          manageToken: callCount === 1 ? secretToken1 : secretToken2,
          note: '请保存管理令牌',
        }), { status: 201, headers: { 'Content-Type': 'application/json' } });
      },
      options: { directoryUrl: 'https://dir.example.com', directoryRegistrationsPath: regFile },
    });

    const handle = createMcpHandler(plugin);
    const reply = await handle({
      jsonrpc: '2.0', id: 12, method: 'tools/call',
      params: {
        name: 'pool_directory_register',
        arguments: {
          name: '社区公开池', url: 'https://pool.example.com/', description: '邻里互助',
          region: '杭州', category: '社区', access: 'open', operatorContact: 'ops@example.com',
        },
      },
    });
    assert.ok(!reply.result.isError);
    const text = reply.result.content[0].text;
    assert.ok(!text.includes(secretToken1), 'manageToken must never be echoed in tool result');
    const parsed = JSON.parse(text);
    assert.equal(parsed.registered, true);
    assert.equal(parsed.pool.id, 'pool-uuid-1');
    assert.equal(parsed.manageToken, undefined);
    assert.match(parsed.note, /未回显/);

    const dirMode = statSync(regDir).mode & 0o777;
    const fileMode = statSync(regFile).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);
    const saved1 = JSON.parse(readFileSync(regFile, 'utf8'));
    assert.equal(saved1.length, 1);
    assert.equal(saved1[0].id, 'pool-uuid-1');
    assert.equal(saved1[0].manageToken, secretToken1);
    assert.equal(saved1[0].directoryUrl, 'https://dir.example.com');

    // Same id overwrites existing entry and keeps 0600 file mode
    await plugin.registerToDirectory({ name: '社区公开池v2', url: 'https://pool.example.com' });
    const saved2 = JSON.parse(readFileSync(regFile, 'utf8'));
    assert.equal(saved2.length, 1);
    assert.equal(saved2[0].name, '社区公开池v2');
    assert.equal(saved2[0].manageToken, secretToken2);
    if (process.platform !== 'win32') {
      assert.equal(statSync(regFile).mode & 0o777, 0o600);
    }

    // Pre-existing .wifree directory with loose 0755 and file with 0644 are tightened to 0700 / 0600
    if (process.platform !== 'win32') {
      const { chmodSync, mkdirSync } = await import('node:fs');
      const looseDir = join(tmp, '.wifree');
      const looseFile = join(looseDir, 'directory-registrations.json');
      mkdirSync(looseDir, { mode: 0o755 });
      chmodSync(looseDir, 0o755);
      writeFileSync(looseFile, '[]\n', { mode: 0o644 });
      chmodSync(looseFile, 0o644);
      const pluginLoose = createPoolPlugin({
        request: async () => new Response(JSON.stringify({
          pool: { id: 'pool-loose-1', name: '宽松目录池', url: 'https://loose.example.com', alive: true, registeredAt: 1700000000000 },
          manageToken: 'f'.repeat(64),
        }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
        options: { directoryUrl: 'https://dir.example.com', directoryRegistrationsPath: looseFile },
      });
      const resLoose = await pluginLoose.registerToDirectory({ name: '宽松目录池', url: 'https://loose.example.com' });
      assert.ok(!JSON.stringify(resLoose).includes('f'.repeat(64)));
      assert.equal(statSync(looseDir).mode & 0o777, 0o700);
      assert.equal(statSync(looseFile).mode & 0o777, 0o600);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('directory register: rejects non-public locally, propagates 409/422, blocks read-only, reports disk failure clearly', async () => {
  let called = 0;
  const plugin = createPoolPlugin({
    request: async () => {
      called += 1;
      return new Response(JSON.stringify({ error: '该池子地址已注册。' }), {
        status: 409, headers: { 'Content-Type': 'application/json' },
      });
    },
  });
  await assert.rejects(
    plugin.registerToDirectory({ name: '私有池', url: 'https://priv.example.com', visibility: 'private' }),
    (err) => err.status === 400 && /私有/.test(err.message),
  );
  await assert.rejects(
    plugin.registerToDirectory({ name: '未列出池', url: 'https://unlisted.example.com', visibility: 'unlisted' }),
    (err) => err.status === 400 && /私有/.test(err.message),
  );
  assert.equal(called, 0, 'non-public pools must be rejected locally without network request');

  await assert.rejects(
    plugin.registerToDirectory({ name: '重复池', url: 'https://dup.example.com' }),
    (err) => err.status === 409 && /已注册/.test(err.message),
  );
  assert.equal(called, 1);

  const probeFail = createPoolPlugin({
    request: async () => new Response(JSON.stringify({ error: '目标池探活失败。' }), {
      status: 422, headers: { 'Content-Type': 'application/json' },
    }),
  });
  await assert.rejects(
    probeFail.registerToDirectory({ name: '坏池', url: 'https://bad.example.com' }),
    (err) => err.status === 422 && /探活失败/.test(err.message),
  );

  let roCalled = 0;
  const readOnly = poolPluginFromEnv({ WIFREE_READ_ONLY: '1' }, async () => {
    roCalled += 1;
    return new Response('{}', { status: 201 });
  });
  await assert.rejects(
    readOnly.registerToDirectory({ name: '公开池', url: 'https://pub.example.com' }),
    (err) => err.status === 403 && /只读暂停/.test(err.message),
  );
  assert.equal(roCalled, 0);

  // Disk write failure: file path collides with an existing regular file as parent directory
  const tmp = mkdtempSync(join(tmpdir(), 'wifree-dir-fail-'));
  try {
    const blocker = join(tmp, 'not-a-dir');
    writeFileSync(blocker, 'x');
    const secret = 'e'.repeat(64);
    const badDisk = createPoolPlugin({
      request: async () => new Response(JSON.stringify({
        pool: { id: 'pool-disk-fail', name: '公开池', url: 'https://pub.example.com', registeredAt: 1700000000000 },
        manageToken: secret,
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
      options: { directoryRegistrationsPath: join(blocker, 'registrations.json') },
    });
    await assert.rejects(
      badDisk.registerToDirectory({ name: '公开池', url: 'https://pub.example.com' }),
      (err) => /已在目录生效/.test(err.message) && /令牌未保存/.test(err.message) && !err.message.includes(secret),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
