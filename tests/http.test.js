import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

async function app(t, options = {}) {
  const store = createStore(':memory:', randomBytes(32));
  let lastPush;
  const desk = new Desk(store, {
    desiredStatePath: tempDesiredStatePath(t),
    request: async (url, options) => {
      if (url.startsWith('http://hook.test')) {
        lastPush = JSON.parse(options.body);
        return new Response(null, { status: 204 });
      }
      const { messages } = JSON.parse(options.body);
      return Response.json({ choices: [{ message: { content: '模型回复 ' + messages.at(-1).content } }] });
    },
  });
  const server = createHttpServer(desk, { dist: resolve('personal-agent'), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await desk.stop();
    store.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  async function call(path, method = 'GET', body, status = 200) {
    const response = await fetch(url + '/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    return response.json();
  }
  return { url, call, desk, getLastPush: () => lastPush };
}

test('exposes the complete connection, Agent, schedule and notification workflow', async (t) => {
  const { call, desk, getLastPush } = await app(t);
  assert.deepEqual(await call('health'), { ok: true });
  assert.deepEqual((await call('state')).agents, []);
  const config = {
    name: 'HTTP fixture', format: 'openai', endpoint: 'http://model.test/chat/completions', model: 'fixture', apiKey: 'fixture-secret',
  };
  assert.equal((await call('providers/test', 'POST', config)).output, '模型回复 请只回复 OK。');
  const provider = await call('providers', 'POST', config, 201);
  assert.equal(provider.apiKey, undefined);
  assert.equal((await call('providers/' + provider.id, 'PUT', { ...config, apiKey: '' })).hasKey, true);
  const agent = await call('agents', 'POST', { name: '测试 Agent', providerId: provider.id }, 201);
  await call('agents/' + agent.id, 'PUT', { ...agent, systemPrompt: '列出两点。' });
  const manual = await call('agents/' + agent.id + '/run', 'POST', { prompt: '对话' }, 202);
  await desk.stop();
  assert.equal((await call('agents/' + agent.id + '/runs'))[0].id, manual.id);
  assert.equal((await call('runs/' + manual.id)).output, '模型回复 对话');
  await call('settings/notifications', 'PUT', { channel: 'generic', enabled: true, url: 'http://hook.test/receive' });
  await call('settings/notifications/test', 'POST', {});
  assert.equal(getLastPush().status, 'test');
  const task = await call('schedules', 'POST', {
    name: '每天执行', agentId: agent.id, prompt: '计划', timing: { type: 'daily', time: '09:00' },
  }, 201);
  await call('schedules/' + task.id, 'PUT', { ...task, name: '每天写简报' });
  await call('schedules/' + task.id, 'PATCH', { enabled: false });
  const scheduled = await call('schedules/' + task.id + '/run', 'POST', {}, 202);
  await desk.stop();
  assert.equal(getLastPush().runId, scheduled.id);
  const snapshot = await call('state');
  assert.equal(snapshot.unread, 1);
  assert.equal(snapshot.notifications[0].delivery, 'sent');
  assert.equal(snapshot.settings.url, undefined);
  await call('notifications/read', 'POST', {});
  assert.equal((await call('state')).unread, 0);
  await call('schedules/' + task.id, 'DELETE');
  await call('agents/' + agent.id, 'DELETE');
  await call('providers/' + provider.id, 'DELETE');
  assert.equal((await call('state')).runs.length, 2);
  assert.equal((await call('runs/' + scheduled.id)).scheduleName, '每天写简报');
});

test('limits HTTP bodies, serves static files and checks request origins', async (t) => {
  const { url, call } = await app(t);
  await call('missing', 'GET', undefined, 404);
  await call('providers', 'POST', [], 400);
  await call('notifications/read', 'POST', { id: 'x'.repeat(256 * 1024) }, 413);
  assert.equal((await fetch(url + '/api/providers', { method: 'POST', body: 'bad' })).status, 415);
  assert.equal((await fetch(url + '/api/providers', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{invalid',
  })).status, 400);
  assert.equal((await fetch(url + '/api/state', { headers: { origin: 'http://foreign.test' } })).status, 403);
  assert.equal((await fetch(url + '/api/state', { headers: { origin: url } })).status, 200);
  const unexpectedHost = await new Promise((res, reject) => {
    const req = request(url + '/api/state', { headers: { host: 'other.test' } }, (response) => {
      response.resume();
      res(response.statusCode);
    });
    req.on('error', reject);
    req.end();
  });
  assert.equal(unexpectedHost, 403);
  const page = await fetch(url);
  assert.match(page.headers.get('content-type'), /text\/html/);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.match(await page.text(), /Agent Desk/);
  // 店铺独立网页与根路径共用 SPA 入口，客户端按 /shop 只渲染顾客店铺页。
  for (const path of ['/shop', '/shop/']) {
    const shopPage = await fetch(url + path);
    assert.equal(shopPage.status, 200, path);
    assert.match(await shopPage.text(), /Agent Desk/);
  }
  assert.equal(await (await fetch(url, { method: 'HEAD' })).text(), '');
  assert.equal((await fetch(url + '/unavailable.js')).status, 404);
  assert.equal((await fetch(url + '/tests')).status, 404);
  assert.equal((await fetch(url + '/%E0%A4%A')).status, 400);
  assert.equal((await fetch(url + '/..%2Fprivate.txt')).status, 404);
  assert.equal((await fetch(url, { method: 'POST' })).status, 405);
});

test('preview key protects the standalone shop page and returns there after login', async (t) => {
  const { url } = await app(t, { previewKey: 'preview-secret' });
  const login = await fetch(url + '/shop');
  assert.equal(login.status, 200);
  assert.match(await login.text(), /name="next" value="\/shop"/);
  assert.equal((await fetch(url + '/api/state')).status, 401);
  const wrong = await fetch(url + '/preview-login?key=wrong&next=/shop');
  assert.equal(wrong.status, 401);
  assert.match(await wrong.text(), /name="next" value="\/shop"/);
  const accepted = await fetch(url + '/preview-login?key=preview-secret&next=/shop', { redirect: 'manual' });
  assert.equal(accepted.status, 302);
  assert.equal(accepted.headers.get('location'), '/shop');
  const cookie = accepted.headers.get('set-cookie').split(';')[0];
  const shopPage = await fetch(url + '/shop', { headers: { cookie } });
  assert.equal(shopPage.status, 200);
  assert.match(await shopPage.text(), /Agent Desk/);
  // next 只允许站内已知页面，不做开放重定向。
  const external = await fetch(url + '/preview-login?key=preview-secret&next=https://example.test/', { redirect: 'manual' });
  assert.equal(external.headers.get('location'), '/');
});

test('preview cookies are per-port so two instances on one host stay logged in together', async (t) => {
  // Cookie 不区分端口：同 IP 不同端口的 4185/4186 若同名会互相覆盖、登录互斥。
  const first = await app(t, { previewKey: 'first-secret' });
  const second = await app(t, { previewKey: 'second-secret' });
  const login = async (base, key) => {
    const response = await fetch(`${base}/preview-login?key=${key}`, { redirect: 'manual' });
    assert.equal(response.status, 302);
    return response.headers.get('set-cookie').split(';')[0];
  };
  const firstCookie = await login(first.url, 'first-secret');
  const secondCookie = await login(second.url, 'second-secret');
  const firstName = firstCookie.split('=')[0];
  const secondName = secondCookie.split('=')[0];
  assert.notEqual(firstName, secondName);
  assert.equal(firstName, 'preview_key_' + new URL(first.url).port);
  assert.equal(secondName, 'preview_key_' + new URL(second.url).port);
  // 浏览器会把同域两枚 Cookie 一起带上：两实例应同时保持登录，互不影响。
  const jar = `${firstCookie}; ${secondCookie}`;
  assert.equal((await fetch(first.url + '/api/state', { headers: { cookie: jar } })).status, 200);
  assert.equal((await fetch(second.url + '/api/state', { headers: { cookie: jar } })).status, 200);
  // 对方实例的 Cookie 不能冒充本实例登录。
  assert.equal((await fetch(first.url + '/api/state', { headers: { cookie: secondCookie } })).status, 401);
  assert.equal((await fetch(second.url + '/api/state', { headers: { cookie: firstCookie } })).status, 401);
});
