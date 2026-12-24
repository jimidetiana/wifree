import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDirectoryStore } from '../directory/store.js';
import { createDirectoryService, normalizePoolUrl, sha256Hex } from '../directory/service.js';
import { createDirectoryServer, MAX_BODY_BYTES } from '../directory/http.js';
import { readDirectoryConfig } from '../directory/server.js';

function createFakeProbe(routes = {}) {
  const calls = [];
  const request = async (url, opts) => {
    calls.push({ url, opts });
    const handler = routes[url];
    if (typeof handler === 'function') return handler(url, opts);
    if (handler instanceof Error) throw handler;
    if (handler) return handler;
    return {
      status: 200,
      body: JSON.stringify({
        ok: true,
        version: '1.0.0',
        protocolVersion: '2',
        gridMeters: 500,
      }),
    };
  };
  return { request, calls };
}

async function withServer(options = {}, fn) {
  const probe = options.request ? null : createFakeProbe(options.routes);
  const service = createDirectoryService({
    dbPath: ':memory:',
    probeIntervalMs: 0,
    request: options.request ?? probe.request,
    ...options,
  });
  const server = createDirectoryServer(service);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    return await fn({ baseUrl, service, probe });
  } finally {
    await new Promise((resolve) => server.close(resolve));
    service.close();
  }
}

async function jsonReq(baseUrl, path, { method = 'GET', body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(`${baseUrl}${path}`, init);
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  return { status: res.status, headers: res.headers, data };
}

describe('directory service', () => {
  it('health、空列表、CORS、安全头与 404/405/413 处理', async () => {
    await withServer({}, async ({ baseUrl }) => {
      const health = await jsonReq(baseUrl, '/api/directory/health');
      assert.equal(health.status, 200);
      assert.deepEqual(health.data, {
        ok: true,
        service: 'wifree-directory',
        version: '1.0.0',
      });
      assert.equal(health.headers.get('access-control-allow-origin'), '*');
      assert.match(health.headers.get('access-control-allow-methods'), /POST/);
      assert.match(health.headers.get('access-control-allow-headers'), /Authorization/);
      assert.equal(health.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(health.headers.get('cache-control'), 'no-store');
      assert.equal(health.headers.get('referrer-policy'), 'no-referrer');

      const preflight = await fetch(`${baseUrl}/api/directory/pools`, { method: 'OPTIONS' });
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers.get('access-control-allow-origin'), '*');

      const list = await jsonReq(baseUrl, '/api/directory/pools');
      assert.equal(list.status, 200);
      assert.deepEqual(list.data, { pools: [], total: 0 });

      const notFound = await jsonReq(baseUrl, '/api/directory/unknown');
      assert.equal(notFound.status, 404);

      const badMethod = await jsonReq(baseUrl, '/api/directory/health', { method: 'POST', body: {} });
      assert.equal(badMethod.status, 405);

      const badJson = await jsonReq(baseUrl, '/api/directory/pools', { method: 'POST', body: '{bad' });
      assert.equal(badJson.status, 400);

      const tooLarge = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: JSON.stringify({ name: 'x', url: 'https://a.example', description: 'a'.repeat(MAX_BODY_BYTES + 10) }),
      });
      assert.equal(tooLarge.status, 413);
    });
  });

  it('探活注册、字段规范化、管理令牌只存哈希与重复 409', async () => {
    const store = createDirectoryStore(':memory:');
    const probe = createFakeProbe({
      'https://pool.example.com/api/tasks/health': {
        status: 200,
        body: JSON.stringify({ ok: true, version: '1.2.3', protocolVersion: '2', gridMeters: 800 }),
      },
    });
    let now = 1_700_000_000_000;
    await withServer({ store, request: probe.request, clock: () => now }, async ({ baseUrl }) => {
      const reg = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: {
          name: '  北京社区池  ',
          url: 'https://POOL.EXAMPLE.COM///',
          description: '周边互助',
          region: '北京',
          category: '社区',
          access: 'open',
          operatorContact: 'ops@example.com',
          visibility: 'public',
        },
      });
      assert.equal(reg.status, 201);
      assert.equal(probe.calls.length, 1);
      assert.equal(probe.calls[0].url, 'https://pool.example.com/api/tasks/health');

      const { pool, manageToken, note } = reg.data;
      assert.ok(pool.id);
      assert.equal(pool.name, '北京社区池');
      assert.equal(pool.url, 'https://pool.example.com');
      assert.equal(pool.version, '1.2.3');
      assert.equal(pool.protocolVersion, '2');
      assert.equal(pool.gridMeters, 800);
      assert.equal(pool.alive, true);
      assert.equal(pool.lastCheckedAt, now);
      assert.equal(pool.registeredAt, now);
      assert.equal(pool.updatedAt, now);
      assert.equal(Object.hasOwn(pool, 'manageToken'), false);
      assert.equal(Object.hasOwn(pool, 'manage_token_hash'), false);
      assert.match(manageToken, /^[a-f0-9]{64}$/);
      assert.ok(note.includes('哈希'));

      // 确认数据库只存 SHA-256 哈希，不存明文令牌
      const row = store.getById(pool.id);
      assert.equal(row.manage_token_hash, sha256Hex(manageToken));
      assert.notEqual(row.manage_token_hash, manageToken);

      // 规范化后同 URL 重复注册返回 409
      const dup = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: '重复池', url: 'https://pool.example.com/' },
      });
      assert.equal(dup.status, 409);
    });
    store.close();
  });

  it('探活失败场景均拒绝注册（422）且不入库', async () => {
    const routes = {
      'https://unreachable.example/api/tasks/health': Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }),
      'https://timeout.example/api/tasks/health': Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      'https://large.example/api/tasks/health': Object.assign(new Error('RESPONSE_TOO_LARGE'), { code: 'RESPONSE_TOO_LARGE' }),
      'https://redirect.example/api/tasks/health': { status: 302, body: '' },
      'https://err500.example/api/tasks/health': { status: 500, body: '{}' },
      'https://badjson.example/api/tasks/health': { status: 200, body: 'not-json' },
      'https://noversion.example/api/tasks/health': { status: 200, body: JSON.stringify({ ok: true }) },
      'https://notok.example/api/tasks/health': { status: 200, body: JSON.stringify({ ok: false, version: '1.0.0' }) },
    };

    await withServer({ routes, rateLimitMax: 20 }, async ({ baseUrl }) => {
      for (const host of Object.keys(routes)) {
        const poolUrl = host.replace('/api/tasks/health', '');
        const res = await jsonReq(baseUrl, '/api/directory/pools', {
          method: 'POST',
          body: { name: '坏池', url: poolUrl },
        });
        assert.equal(res.status, 422, `expected 422 for ${poolUrl}, got ${res.status}`);
      }
      const list = await jsonReq(baseUrl, '/api/directory/pools');
      assert.equal(list.data.total, 0);
    });
  });

  it('非 public 可见性、非法 access、SSRF 轻防护与字段上限校验', async () => {
    await withServer({ rateLimitMax: 50 }, async ({ baseUrl }) => {
      // 非 public 拒绝
      for (const visibility of ['private', 'unlisted', '', false]) {
        const res = await jsonReq(baseUrl, '/api/directory/pools', {
          method: 'POST',
          body: { name: '私有池', url: 'https://priv.example', visibility },
        });
        assert.equal(res.status, 400);
      }

      // 非法 access
      const badAccess = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: '池', url: 'https://acc.example', access: 'secret' },
      });
      assert.equal(badAccess.status, 400);

      // SSRF 轻防护与 URL 限制
      const badUrls = [
        'ftp://pool.example',
        'file:///etc/passwd',
        'https://user:pass@pool.example',
        'https://pool.example?token=1',
        'https://pool.example#frag',
        'http://169.254.169.254/latest/meta-data',
        'http://169.254.1.10',
        'http://100.100.100.200',
        'http://metadata.google.internal',
        'http://metadata.goog',
        'http://[::ffff:169.254.169.254]',
        'http://[::ffff:a9fe:a9fe]',
        'http://0xa9fea9fe',
      ];
      for (const badUrl of badUrls) {
        assert.throws(() => normalizePoolUrl(badUrl), /池子地址/);
        const res = await jsonReq(baseUrl, '/api/directory/pools', {
          method: 'POST',
          body: { name: 'SSRF', url: badUrl },
        });
        assert.equal(res.status, 400, `expected 400 for ${badUrl}`);
      }

      // 字段长度上限
      const overLimitBodies = [
        { name: '', url: 'https://ok.example' },
        { name: 'a'.repeat(61), url: 'https://ok.example' },
        { name: 'ok', url: `https://ok.example/${'a'.repeat(490)}` },
        { name: 'ok', url: 'https://ok.example', description: 'a'.repeat(201) },
        { name: 'ok', url: 'https://ok.example', region: 'a'.repeat(61) },
        { name: 'ok', url: 'https://ok.example', category: 'a'.repeat(61) },
        { name: 'ok', url: 'https://ok.example', operatorContact: 'a'.repeat(201) },
      ];
      for (const body of overLimitBodies) {
        const res = await jsonReq(baseUrl, '/api/directory/pools', { method: 'POST', body });
        assert.equal(res.status, 400);
      }
    });
  });

  it('列表筛选（q/region/category/access）与排序（alive 优先）', async () => {
    let now = 1_700_000_000_000;
    let poolBFails = false;
    const probe = createFakeProbe({
      'https://b.example/api/tasks/health': () => {
        if (poolBFails) return { status: 503, body: '' };
        return { status: 200, body: JSON.stringify({ ok: true, version: '1.0.0' }) };
      },
    });

    await withServer({ request: probe.request, clock: () => now }, async ({ baseUrl, service }) => {
      await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: 'Alpha 社区', url: 'https://a.example', region: 'Beijing', category: '社区', access: 'open', description: '维修互助' },
      });
      now += 1000;
      await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: 'Beta 校园', url: 'https://b.example', region: 'Shanghai', category: '校园', access: 'invite', description: '二手教材' },
      });
      now += 1000;
      await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: 'Gamma 组织', url: 'https://c.example', region: 'beijing', category: '企业', access: 'organization', description: '内部协作' },
      });

      const byRegion = await jsonReq(baseUrl, '/api/directory/pools?region=BEIJING');
      assert.equal(byRegion.data.total, 2);

      const byCategory = await jsonReq(baseUrl, '/api/directory/pools?category=%E6%A0%A1%E5%9B%AD');
      assert.equal(byCategory.data.total, 1);
      assert.equal(byCategory.data.pools[0].name, 'Beta 校园');

      const byAccess = await jsonReq(baseUrl, '/api/directory/pools?access=organization');
      assert.equal(byAccess.data.total, 1);
      assert.equal(byAccess.data.pools[0].name, 'Gamma 组织');

      const byQuery = await jsonReq(baseUrl, '/api/directory/pools?q=%E7%BB%B4%E4%BF%AE');
      assert.equal(byQuery.data.total, 1);
      assert.equal(byQuery.data.pools[0].name, 'Alpha 社区');

      const badAccessFilter = await jsonReq(baseUrl, '/api/directory/pools?access=invalid');
      assert.equal(badAccessFilter.status, 400);

      // 让 Beta 探活失败，排序应沉底
      poolBFails = true;
      now += 5000;
      const probeStats = await service.probeAll();
      assert.deepEqual(probeStats, { total: 3, alive: 2, dead: 1 });

      const all = await jsonReq(baseUrl, '/api/directory/pools');
      assert.deepEqual(all.data.pools.map((p) => [p.name, p.alive]), [
        ['Gamma 组织', true],
        ['Alpha 社区', true],
        ['Beta 校园', false],
      ]);
      // 失活池保留历史 version
      assert.equal(all.data.pools[2].version, '1.0.0');
      assert.equal(all.data.pools[2].lastCheckedAt, now);

      // 恢复探活后重新变活
      poolBFails = false;
      now += 5000;
      const recoverStats = await service.probeAll();
      assert.deepEqual(recoverStats, { total: 3, alive: 3, dead: 0 });
      const recovered = await jsonReq(baseUrl, '/api/directory/pools?q=Beta');
      assert.equal(recovered.data.pools[0].alive, true);
    });
  });

  it('PUT/DELETE 令牌校验、改 URL 复探活与管理员令牌兜底', async () => {
    const adminToken = 'super-secret-admin-token-123456';
    const routes = {
      'https://dead-new.example/api/tasks/health': { status: 502, body: '' },
      'https://moved.example/api/tasks/health': {
        status: 200,
        body: JSON.stringify({ ok: true, version: '2.0.0', protocolVersion: '2', gridMeters: 1000 }),
      },
    };
    await withServer({ adminToken, routes }, async ({ baseUrl }) => {
      const reg1 = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: '池一', url: 'https://one.example' },
      });
      const reg2 = await jsonReq(baseUrl, '/api/directory/pools', {
        method: 'POST',
        body: { name: '池二', url: 'https://two.example' },
      });
      const id1 = reg1.data.pool.id;
      const token1 = reg1.data.manageToken;
      const id2 = reg2.data.pool.id;

      // 缺少或错误令牌 -> 401
      const noAuth = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        body: { name: '改名' },
      });
      assert.equal(noAuth.status, 401);

      const wrongAuth = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${reg2.data.manageToken}` },
        body: { name: '越权' },
      });
      assert.equal(wrongAuth.status, 401);

      // 不存在的 ID -> 404
      const missing = await jsonReq(baseUrl, '/api/directory/pools/non-existent-id', {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token1}` },
      });
      assert.equal(missing.status, 404);

      // 改成非 public -> 400
      const makePriv = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token1}` },
        body: { visibility: 'private' },
      });
      assert.equal(makePriv.status, 400);

      // 改 URL 冲突 -> 409；新 URL 不可达 -> 422；新 URL 可达 -> 200
      const urlConflict = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token1}` },
        body: { url: 'https://two.example' },
      });
      assert.equal(urlConflict.status, 409);

      const urlDead = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token1}` },
        body: { url: 'https://dead-new.example' },
      });
      assert.equal(urlDead.status, 422);

      const updated = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${token1}` },
        body: { name: '池一改名', url: 'https://moved.example/', access: 'invite', region: '深圳' },
      });
      assert.equal(updated.status, 200);
      assert.equal(updated.data.pool.name, '池一改名');
      assert.equal(updated.data.pool.url, 'https://moved.example');
      assert.equal(updated.data.pool.version, '2.0.0');
      assert.equal(updated.data.pool.gridMeters, 1000);
      assert.equal(updated.data.pool.access, 'invite');

      // 管理员令牌可修改/删除任意池
      const adminEdit = await jsonReq(baseUrl, `/api/directory/pools/${id2}`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${adminToken}` },
        body: { description: '管理员维护' },
      });
      assert.equal(adminEdit.status, 200);
      assert.equal(adminEdit.data.pool.description, '管理员维护');

      const adminDel = await jsonReq(baseUrl, `/api/directory/pools/${id2}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      assert.equal(adminDel.status, 200);
      assert.deepEqual(adminDel.data, { ok: true });

      // 原令牌删除自己的池
      const ownerDel = await jsonReq(baseUrl, `/api/directory/pools/${id1}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${token1}` },
      });
      assert.equal(ownerDel.status, 200);

      const after = await jsonReq(baseUrl, '/api/directory/pools');
      assert.equal(after.data.total, 0);
    });
  });

  it('按 IP 限流（每小时 10 次）与窗口过期恢复', async () => {
    let now = 1_700_000_000_000;
    const probe = createFakeProbe();
    const service = createDirectoryService({
      dbPath: ':memory:',
      probeIntervalMs: 0,
      request: probe.request,
      clock: () => now,
    });
    try {
      for (let i = 0; i < 10; i++) {
        await service.registerPool(
          { name: `池 ${i}`, url: `https://pool-${i}.example` },
          { clientIp: '203.0.113.10' },
        );
      }

      // 第 11 次触发 429
      await assert.rejects(
        () => service.registerPool(
          { name: '超限池', url: 'https://pool-over.example' },
          { clientIp: '203.0.113.10' },
        ),
        (err) => err.status === 429,
      );

      // 另一 IP 不受影响
      const otherIp = await service.registerPool(
        { name: '另一 IP 池', url: 'https://pool-other-ip.example' },
        { clientIp: '203.0.113.11' },
      );
      assert.ok(otherIp.pool.id);

      // 1 小时后窗口过期，原 IP 可继续注册
      now += 60 * 60 * 1000 + 1;
      const afterWindow = await service.registerPool(
        { name: '恢复池', url: 'https://pool-recovered.example' },
        { clientIp: '203.0.113.10' },
      );
      assert.ok(afterWindow.pool.id);
    } finally {
      service.close();
    }
  });

  it('临时文件 SQLite 持久化与 readDirectoryConfig 环境变量校验', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'wifree-dir-test-'));
    const dbPath = join(dir, 'directory.sqlite');
    const probe = createFakeProbe();
    try {
      const s1 = createDirectoryService({ dbPath, probeIntervalMs: 0, request: probe.request });
      const { pool, manageToken } = await s1.registerPool({ name: '持久化池', url: 'https://persist.example' });
      s1.close();

      const s2 = createDirectoryService({ dbPath, probeIntervalMs: 0, request: probe.request });
      const listed = s2.listPools();
      assert.equal(listed.total, 1);
      assert.equal(listed.pools[0].id, pool.id);
      const updated = await s2.updatePool(pool.id, { description: '重启后仍可管理' }, { authorization: `Bearer ${manageToken}` });
      assert.equal(updated.pool.description, '重启后仍可管理');
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    const defaults = readDirectoryConfig({});
    assert.equal(defaults.host, '127.0.0.1');
    assert.equal(defaults.port, 4187);
    assert.equal(defaults.probeIntervalMs, 300_000);
    assert.equal(defaults.adminToken, undefined);

    const custom = readDirectoryConfig({
      WIFREE_DIRECTORY_HOST: '0.0.0.0',
      WIFREE_DIRECTORY_PORT: '4200',
      WIFREE_DIRECTORY_DB: ':memory:',
      WIFREE_DIRECTORY_PROBE_MS: '0',
      WIFREE_DIRECTORY_ADMIN_TOKEN: 'admin-xyz',
    });
    assert.equal(custom.host, '0.0.0.0');
    assert.equal(custom.port, 4200);
    assert.equal(custom.dbPath, ':memory:');
    assert.equal(custom.probeIntervalMs, 0);
    assert.equal(custom.adminToken, 'admin-xyz');

    assert.throws(() => readDirectoryConfig({ WIFREE_DIRECTORY_PORT: '99999' }));
    assert.throws(() => readDirectoryConfig({ WIFREE_DIRECTORY_PROBE_MS: '-1' }));
  });
});
