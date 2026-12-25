import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { DEFAULT_DIRECTORY_URL } from '../personal-agent/server/modules/pools/index.js';
import { ASSISTANT_TOOLS, executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const host = 'http://127.0.0.1:4173';
const fakeToken = () => randomBytes(32).toString('hex');

function app(t, { request, env = {}, clock } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { request, env, clock, desiredStatePath: tempDesiredStatePath(t) });
  const server = createHttpServer(desk);
  const send = jsonRequest(server);
  t.after(async () => {
    await desk.stop();
    store.close();
  });

  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const result = await send(host + '/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await result.json();
    assert.equal(result.status, status, `${method} ${path} returned ${result.status}: ${data.error ?? ''}`);
    return data;
  }

  return { store, desk, call };
}

test('directory config supports default, env override, custom save, validation, and reset without route collision', async (t) => {
  // 默认目录常量
  const base = app(t, { request: async () => Response.json({ pools: [], total: 0 }) });
  const initial = await base.call('pools/directory-config');
  assert.deepEqual(initial, {
    url: DEFAULT_DIRECTORY_URL,
    defaultUrl: DEFAULT_DIRECTORY_URL,
    isCustom: false,
  });

  // env WIFREE_DIRECTORY_URL 覆盖默认值
  const customEnv = app(t, {
    env: { WIFREE_DIRECTORY_URL: 'https://env-dir.example.com/' },
    request: async () => Response.json({ pools: [], total: 0 }),
  });
  const envCfg = await customEnv.call('pools/directory-config');
  assert.deepEqual(envCfg, {
    url: 'https://env-dir.example.com',
    defaultUrl: 'https://env-dir.example.com',
    isCustom: false,
  });

  // 非法目录地址被拦截
  for (const bad of [
    'ftp://dir.example.com',
    'https://user:pass@dir.example.com',
    'https://dir.example.com/?k=1',
    'https://dir.example.com/#frag',
    'not-a-url',
    '',
  ]) {
    await customEnv.call('pools/directory-config', { method: 'PUT', body: { url: bad }, status: 400 });
  }

  // PUT /api/pools/directory-config 不会被 PUT /api/pools/:id 吞掉
  const saved = await customEnv.call('pools/directory-config', {
    method: 'PUT',
    body: { url: 'https://my-dir.example.com/' },
  });
  assert.deepEqual(saved, {
    url: 'https://my-dir.example.com',
    defaultUrl: 'https://env-dir.example.com',
    isCustom: true,
  });
  assert.equal(customEnv.store.appSetting('directoryUrl'), 'https://my-dir.example.com');

  // DELETE /api/pools/directory-config 恢复默认且不被 DELETE /api/pools/:id 吞掉
  const reset = await customEnv.call('pools/directory-config', { method: 'DELETE' });
  assert.deepEqual(reset, {
    url: 'https://env-dir.example.com',
    defaultUrl: 'https://env-dir.example.com',
    isCustom: false,
  });
  assert.equal(customEnv.store.appSetting('directoryUrl'), '');
});

test('discoverPools marks joined pools by normalized URL, forwards filters, and surfaces directory errors', async (t) => {
  const seenUrls = [];
  let mode = 'ok';
  const request = async (target) => {
    const url = new URL(target);
    seenUrls.push(url.toString());
    if (url.pathname.endsWith('/api/tasks/health')) {
      return Response.json({ ok: true, version: '1.0.0', gridMeters: 500 });
    }
    if (mode === 'offline') throw new Error('ECONNREFUSED');
    if (mode === '503') return Response.json({ error: '目录维护中' }, { status: 503 });
    return Response.json({
      pools: [
        {
          id: 'p1', name: '杭州社区池', url: 'https://hz.pool.test',
          region: '杭州', category: '社区', access: 'open', alive: true, version: '1.2.0',
        },
        {
          id: 'p2', name: '北京技能池', url: 'https://bj.pool.test/',
          region: '北京', category: '技能', access: 'invite', alive: false, version: '1.1.0',
        },
      ],
      total: 2,
    });
  };
  const { call } = app(t, { env: { WIFREE_DIRECTORY_URL: 'https://dir.test' }, request });

  // 先加入一个池子（带末尾斜杠，目录里不带末尾斜杠，应按规范化 URL 匹配）
  const joined = await call('pools', {
    method: 'POST', status: 201,
    body: { url: 'https://hz.pool.test/', name: '杭州社区池', visibility: 'public', access: 'open' },
  });
  assert.equal(joined.alreadyJoined, undefined);

  // 重复加入同 URL 不产生两条，返回已有并标注 alreadyJoined
  const duplicate = await call('pools', {
    method: 'POST', status: 200,
    body: { url: 'https://hz.pool.test', name: '重复名称', visibility: 'public', access: 'open' },
  });
  assert.equal(duplicate.alreadyJoined, true);
  assert.equal(duplicate.id, joined.id);
  assert.equal((await call('pools')).pools.length, 1);

  // 发现列表透传筛选参数并正确标记 joined
  const discovered = await call('pools/discover?q=' + encodeURIComponent('社区') + '&region=' + encodeURIComponent('杭州') + '&access=open');
  assert.equal(discovered.directory.url, 'https://dir.test');
  assert.equal(discovered.total, 2);
  assert.equal(discovered.pools[0].joined, true);
  assert.equal(discovered.pools[1].joined, false);
  const lastDirReq = new URL(seenUrls.at(-1));
  assert.equal(lastDirReq.pathname, '/api/directory/pools');
  assert.equal(lastDirReq.searchParams.get('q'), '社区');
  assert.equal(lastDirReq.searchParams.get('region'), '杭州');
  assert.equal(lastDirReq.searchParams.get('access'), 'open');

  // 目录不可达时抛错，不吞成空列表
  mode = 'offline';
  const offlineRes = await call('pools/discover', { status: 502 });
  assert.match(offlineRes.error, /无法连接到目录服务/);

  // 目录非 200 时带状态码报错
  mode = '503';
  const errRes = await call('pools/discover', { status: 502 });
  assert.match(errRes.error, /503/);
  assert.match(errRes.error, /目录维护中/);
});

test('register encrypts manageToken, hides it from responses, passes through 409/422, and unregisters via recorded directoryUrl', async (t) => {
  const manageToken = fakeToken();
  const requests = [];
  let nextRegisterResponse = null;
  let nextDeleteStatus = 200;

  const request = async (target, options = {}) => {
    const url = new URL(target);
    requests.push({
      method: options.method ?? 'GET',
      url: url.toString(),
      headers: options.headers ?? {},
      body: options.body ? JSON.parse(options.body) : undefined,
    });
    if (options.method === 'POST' && url.pathname === '/api/directory/pools') {
      if (nextRegisterResponse) {
        const res = nextRegisterResponse;
        nextRegisterResponse = null;
        return res;
      }
      return Response.json({
        pool: {
          id: 'reg-1',
          name: '我的公开池',
          url: 'https://my.pool.test',
          access: 'open',
          alive: true,
          registeredAt: 1700000000000,
        },
        manageToken,
      }, { status: 201 });
    }
    if (options.method === 'DELETE' && url.pathname.startsWith('/api/directory/pools/')) {
      return Response.json(nextDeleteStatus === 404 ? { error: '未找到' } : { ok: true }, { status: nextDeleteStatus });
    }
    return Response.json({ pools: [], total: 0 });
  };

  const { call, store } = app(t, { env: { WIFREE_DIRECTORY_URL: 'https://dir-a.test' }, request });

  // 私有池不注册
  await call('pools/directory-register', {
    method: 'POST', status: 400,
    body: { name: '私有池', url: 'https://priv.pool.test', visibility: 'private' },
  });

  // 409 / 422 错误透传
  nextRegisterResponse = Response.json({ error: '该池子网址已注册' }, { status: 409 });
  const conflict = await call('pools/directory-register', {
    method: 'POST', status: 409,
    body: { name: '重复池', url: 'https://dup.pool.test' },
  });
  assert.equal(conflict.error, '该池子网址已注册');

  nextRegisterResponse = Response.json({ error: '池子探活失败：连接超时' }, { status: 422 });
  const unprocessable = await call('pools/directory-register', {
    method: 'POST', status: 422,
    body: { name: '离线池', url: 'https://dead.pool.test' },
  });
  assert.equal(unprocessable.error, '池子探活失败：连接超时');

  // 正常注册：响应绝不含 manageToken，本地密文保存
  const registered = await call('pools/directory-register', {
    method: 'POST', status: 201,
    body: {
      name: '我的公开池',
      url: 'https://my.pool.test',
      description: '社区池',
      region: '上海',
      category: '社区',
      access: 'open',
      operatorContact: 'ops@pool.test',
      visibility: 'public',
    },
  });
  assert.equal(registered.registered, true);
  assert.equal(registered.pool.id, 'reg-1');
  assert.equal(registered.manageToken, undefined);
  assert.ok(!JSON.stringify(registered).includes(manageToken));

  const rawStored = store.appSetting('directoryRegistrations');
  assert.ok(rawStored && !rawStored.includes(manageToken));
  const [storedRec] = JSON.parse(rawStored);
  assert.equal(storedRec.directoryUrl, 'https://dir-a.test');
  assert.equal(store.decryptSecret(storedRec.tokenCipher), manageToken);

  // 已注册清单不含 tokenCipher
  const listed = await call('pools/directory-registrations');
  assert.equal(listed.registrations.length, 1);
  assert.equal(listed.registrations[0].id, 'reg-1');
  assert.equal(listed.registrations[0].tokenCipher, undefined);
  assert.ok(!JSON.stringify(listed).includes(manageToken));

  // 切换当前目录为 dir-b.test 后注销：仍应向注册时的 dir-a.test 发 DELETE 且携带解密后的令牌
  await call('pools/directory-config', { method: 'PUT', body: { url: 'https://dir-b.test' } });
  const unregistered = await call('pools/directory-registrations/reg-1', { method: 'DELETE' });
  assert.deepEqual(unregistered, { ok: true });
  const deleteReq = requests.at(-1);
  assert.equal(deleteReq.method, 'DELETE');
  assert.equal(deleteReq.url, 'https://dir-a.test/api/directory/pools/reg-1');
  assert.equal(deleteReq.headers.authorization, 'Bearer ' + manageToken);
  assert.deepEqual((await call('pools/directory-registrations')).registrations, []);

  // 目录返回 404 时同样清理本地记录
  await call('pools/directory-register', {
    method: 'POST', status: 201,
    body: { name: '我的公开池', url: 'https://my.pool.test' },
  });
  nextDeleteStatus = 404;
  const goneRes = await call('pools/directory-registrations/reg-1', { method: 'DELETE' });
  assert.deepEqual(goneRes, { ok: true });
  assert.deepEqual((await call('pools/directory-registrations')).registrations, []);
});

test('assistant directory tools work, hide manageToken, and guard unregister with confirm=true', async (t) => {
  const manageToken = fakeToken();
  const request = async (target, options = {}) => {
    const url = new URL(target);
    if (options.method === 'POST' && url.pathname === '/api/directory/pools') {
      return Response.json({
        pool: { id: 'tool-reg-1', name: '工具注册池', url: 'https://tool.pool.test', alive: true },
        manageToken,
      }, { status: 201 });
    }
    if (options.method === 'DELETE' && url.pathname === '/api/directory/pools/tool-reg-1') {
      assert.equal(options.headers.authorization, 'Bearer ' + manageToken);
      return Response.json({ ok: true });
    }
    return Response.json({
      pools: [{ id: 'tool-reg-1', name: '工具注册池', url: 'https://tool.pool.test', alive: true }],
      total: 1,
    });
  };
  const { desk } = app(t, { env: { WIFREE_DIRECTORY_URL: 'https://dir.test' }, request });
  const hostObj = desk.assistantHost(async () => ({ publicationId: 'x' }));

  const names = ASSISTANT_TOOLS.map((tool) => tool.name);
  for (const expected of [
    'discover_pools', 'directory_config', 'set_directory_config',
    'register_pool_to_directory', 'unregister_pool_from_directory',
  ]) {
    assert.ok(names.includes(expected), expected);
  }

  // directory_config & set_directory_config
  const cfg = await executeAssistantTool(hostObj, 'directory_config', {});
  assert.equal(cfg.url, 'https://dir.test');
  assert.equal(cfg.isCustom, false);

  const updated = await executeAssistantTool(hostObj, 'set_directory_config', { url: 'https://custom.dir.test' });
  assert.equal(updated.url, 'https://custom.dir.test');
  assert.equal(updated.isCustom, true);

  const reset = await executeAssistantTool(hostObj, 'set_directory_config', { reset: true });
  assert.equal(reset.url, 'https://dir.test');
  assert.equal(reset.isCustom, false);

  // discover_pools
  const discovered = await executeAssistantTool(hostObj, 'discover_pools', { q: '工具' });
  assert.equal(discovered.total, 1);
  assert.equal(discovered.pools[0].joined, false);

  // register_pool_to_directory 结果不含令牌
  const regResult = await executeAssistantTool(hostObj, 'register_pool_to_directory', {
    name: '工具注册池', url: 'https://tool.pool.test', region: '深圳',
  });
  assert.equal(regResult.registered, true);
  assert.equal(regResult.manageToken, undefined);
  assert.ok(!JSON.stringify(regResult).includes(manageToken));

  // unregister_pool_from_directory 无 confirm=true 被拦截
  const blocked = await executeAssistantTool(hostObj, 'unregister_pool_from_directory', { id: 'tool-reg-1' });
  assert.equal(blocked.needsConfirmation, true);
  assert.equal(desk.listDirectoryRegistrations().registrations.length, 1);

  // 带 confirm=true 正常注销
  const ok = await executeAssistantTool(hostObj, 'unregister_pool_from_directory', { id: 'tool-reg-1', confirm: true });
  assert.deepEqual(ok, { ok: true });
  assert.equal(desk.listDirectoryRegistrations().registrations.length, 0);
});
