import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

async function app(t, options = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { desiredStatePath: tempDesiredStatePath(t) });
  const server = createHttpServer(desk, { dist: resolve('personal-agent'), previewKey: 'preview-secret', ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    await desk.stop();
    store.close();
  });
  return { desk, url: 'http://127.0.0.1:' + server.address().port };
}

const json = (response) => response.json();

test('配对码生成二维码、兑换单次、令牌与预览口令并存且可撤销', async (t) => {
  const { url } = await app(t);
  // 未登录不能生成配对码
  assert.equal((await fetch(url + '/api/pairing/codes', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })).status, 401);
  const created = await fetch(url + '/api/pairing/codes', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer preview-secret' },
    body: JSON.stringify({ stationUrl: 'http://example.test:4185' }),
  }).then(json);
  assert.match(created.code, /^[A-Z2-9]{10}$/);
  assert.equal(created.station, 'http://example.test:4185');
  assert.ok(created.qrSvg.includes('<svg'));
  assert.deepEqual(JSON.parse(created.qrPayload), { type: 'wifree-pair', station: created.station, code: created.code });
  assert.ok(created.expiresAt > Date.now() && created.expiresAt <= Date.now() + 5 * 60_000);

  // 兑换无需登录，拿到长期令牌
  const redeemed = await fetch(url + '/api/pairing/redeem', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: created.code.toLowerCase(), deviceLabel: '测试手机' }),
  }).then(json);
  assert.match(redeemed.token, /^wfp_/);
  assert.equal(redeemed.station, created.station);
  // 单次使用：再兑换拒绝
  const again = await fetch(url + '/api/pairing/redeem', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: created.code }),
  });
  assert.equal(again.status, 401);
  // 令牌可访问管理 API，预览口令照常
  for (const key of [redeemed.token, 'preview-secret']) {
    const state = await fetch(url + '/api/state', { headers: { Authorization: 'Bearer ' + key } });
    assert.equal(state.status, 200);
  }
  assert.equal((await fetch(url + '/api/state', { headers: { Authorization: 'Bearer wfp_wrong' } })).status, 401);
  // 列表不回显令牌，撤销后失效
  const tokens = await fetch(url + '/api/pairing/tokens', { headers: { Authorization: 'Bearer preview-secret' } }).then(json);
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].label, '测试手机');
  assert.ok(!JSON.stringify(tokens).includes(redeemed.token));
  await fetch(url + '/api/pairing/tokens/' + tokens[0].id, {
    method: 'DELETE', headers: { Authorization: 'Bearer preview-secret' },
  });
  assert.equal((await fetch(url + '/api/state', { headers: { Authorization: 'Bearer ' + redeemed.token } })).status, 401);
});

test('过期配对码不能兑换', async (t) => {
  const store = createStore(':memory:', randomBytes(32));
  let now = Date.now();
  const desk = new Desk(store, { desiredStatePath: tempDesiredStatePath(t), clock: () => now });
  t.after(async () => { await desk.stop(); store.close(); });
  const created = await desk.createPairingCode({ stationUrl: 'http://example.test' });
  now += 5 * 60_000 + 1;
  assert.throws(() => desk.redeemPairingCode({ code: created.code }, '127.0.0.1'), /已过期/);
});
