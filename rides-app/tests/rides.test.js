import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { duplexPair, Readable } from 'node:stream';
import { createRidesServer } from '../server.js';
import { distanceMeters, wgs84ToGcj02 } from '../public/geo.js';

async function setup(t, env = {}) {
  let now = Date.now();
  const server = createRidesServer({ env, now: () => now, tickMs: 20 });
  const sockets = new Set();
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  } catch (error) {
    if (error.code !== 'EPERM' && error.code !== 'EACCES') throw error;
    t.diagnostic('禁止绑定临时端口，使用 duplexPair 传输 HTTP/1.1');
  }
  t.after(() => {
    for (const socket of sockets) socket.destroy();
    server.close();
    server.closeAllConnections();
  });
  function request(path, body, cookie = '') {
    const options = {
      method: body ? 'POST' : 'GET', headers: { cookie, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(5000),
    };
    const data = JSON.stringify(body);
    if (server.listening) return fetch('http://127.0.0.1:' + server.address().port + path, { ...options, body: data });
    // 无 TCP 权限时仅替换字节流，两端仍用 Node 原生 HTTP 解析器。
    return new Promise((resolve, reject) => {
      const [client, peer] = duplexPair();
      sockets.add(client).add(peer);
      server.emit('connection', peer);
      const req = http.request({ ...options, path, createConnection: () => client }, res => {
        resolve(new Response(Readable.toWeb(res), { status: res.statusCode, headers: res.headers }));
      });
      req.on('error', reject);
      req.end(data);
    });
  }
  async function enter(code) {
    const res = await request(code ? '/api/rooms/join' : '/api/rooms', { code });
    assert.equal(res.status, 201);
    assert.match(res.headers.get('set-cookie'), /HttpOnly; SameSite=Strict/);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const data = await res.json();
    assert.deepEqual(Object.keys(data).sort(), ['code', 'id', 'role']);
    const path = '/api/rooms/' + data.id + '/' + data.role;
    const send = (action, body) => request(path + action, body, cookie);
    return {
      ...data, cookie, path, send,
      state: async () => (await send('')).json(),
      share: enabled => send('/share', { enabled }),
      point: (epoch, extra) => send('/location', { epoch, lat: 30.27, lng: 120.15, crs: 'wgs84',
        capturedAt: now, accuracyMeters: 8, simulated: true, ...extra }),
    };
  }
  async function pair() {
    const a = await enter();
    const b = await enter(a.code);
    assert.equal((await a.share(true)).status, 200);
    assert.equal((await b.share(true)).status, 200);
    return { a, b, epoch: (await a.state()).epoch };
  }
  return { request, enter, pair, advance: ms => { now += ms; } };
}

async function subscribe(member) {
  const res = await member.send('/events');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/event-stream');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const stream = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '';
  return async function next(name = 'state') {
    while (!pending.includes('\n\n')) {
      const { done, value } = await stream.read();
      assert.equal(done, false);
      pending += value;
    }
    const [frame, ...rest] = pending.split('\n\n');
    pending = rest.join('\n\n');
    if (frame.startsWith('event: ping')) return next(name);
    const [event, data] = frame.split('\n');
    assert.equal(event, 'event: ' + name);
    return JSON.parse(data.slice(6));
  };
}

test('创建、凭码加入、拒绝无效码及第三人，房间身份互相隔离', async t => {
  const { enter, request } = await setup(t);
  const a = await enter();
  assert.match(a.code, /^\d{6}$/);
  assert.equal(a.role, 'host');
  assert.equal((await request('/api/rooms/join', { code: '123' })).status, 400);
  assert.equal((await request('/api/rooms/join', { code: '000000' })).status, 404);
  const b = await enter(a.code);
  assert.equal(b.role, 'guest');
  assert.equal(a.id, b.id);
  assert.equal((await request('/api/rooms/join', { code: a.code })).status, 409);
  const other = await enter();
  assert.equal((await request(a.path + '/events')).status, 403);
  assert.equal((await request(a.path + '/end', {}, b.cookie)).status, 403);
  assert.equal((await request(a.path, undefined, other.cookie)).status, 403);
  const state = await a.state();
  assert.equal(state.members.length, 2);
  assert.ok(!JSON.stringify(state).includes(b.cookie.slice(6)));
});

test('双方授权后才允许上报，停止即清空，旧授权不能复用', async t => {
  const { enter } = await setup(t);
  const a = await enter();
  await a.share(true);
  assert.equal((await a.point((await a.state()).epoch)).status, 409);
  const b = await enter(a.code);
  assert.equal((await a.point((await a.state()).epoch)).status, 409);
  await b.share(true);
  const { epoch } = await b.state();
  assert.equal((await a.point(epoch)).status, 200);
  assert.equal((await b.point(epoch)).status, 200);
  await b.share(false);
  const state = await a.state();
  assert.equal(state.active, false);
  assert.ok(state.members.every(m => m.position === null));
  await b.share(true);
  assert.equal((await b.point(epoch)).status, 409);
  assert.equal((await b.point((await b.state()).epoch)).status, 200);
});

test('只接受有效、递增、近期的 WGS84 点，忽略额外字段', async t => {
  const { pair } = await setup(t);
  const { a, b, epoch } = await pair();
  for (const extra of [{ lat: 91 }, { lng: '120' }, { crs: 'gcj02' }, { crs: undefined }, { accuracyMeters: -1 }]) {
    assert.equal((await a.point(epoch, extra)).status, 400);
  }
  assert.equal((await a.point(epoch, { capturedAt: 1 })).status, 422);
  assert.equal((await a.point(epoch, { secret: 'private' })).status, 200);
  assert.equal((await a.point(epoch)).status, 422);
  assert.equal((await b.state()).members[0].position.secret, undefined);
});

test('SSE 收到对方新位置及结束通知，结束后两端都无法上报、订阅或重新加入', async t => {
  const { pair, request } = await setup(t);
  const { a, b, epoch } = await pair();
  const next = await subscribe(b);
  assert.equal((await next()).active, true);
  await a.point(epoch);
  const state = await next();
  assert.equal(state.members[0].position.lat, 30.27);
  assert.equal(state.members[0].position.simulated, true);
  assert.equal((await b.send('/end', {})).status, 200);
  assert.equal((await next('ended')).reason, 'ended');
  for (const member of [a, b]) {
    assert.equal((await member.point(epoch)).status, 410);
    assert.equal((await member.send('/events')).status, 410);
  }
  assert.equal((await request('/api/rooms/join', { code: a.code })).status, 404);
});

test('按服务端收件时间计租，30 秒过期主动推送 stale，重授权才恢复', async t => {
  const { pair, advance } = await setup(t);
  const { a, b, epoch } = await pair();
  await a.point(epoch);
  advance(29_999);
  await b.point(epoch);
  const next = await subscribe(b);
  assert.equal((await next()).active, true);
  advance(2);
  const state = await next();
  assert.equal(state.active, false);
  assert.deepEqual(state.members.map(m => m.stale), [true, false]);
  assert.ok(state.members.every(m => !m.position));
  assert.equal((await a.point(epoch)).status, 409);
  await a.share(true);
  assert.equal((await a.point((await b.state()).epoch)).status, 200);
});

test('订阅、查询和心跳不延长房间空闲期，到期销毁并拒绝读写', async t => {
  const { enter, advance } = await setup(t);
  const a = await enter();
  const next = await subscribe(a);
  await next();
  advance(14 * 60_000);
  await a.state();
  advance(60_000);
  assert.equal((await next('ended')).reason, 'expired');
  assert.equal((await a.send('/events')).status, 410);
  assert.equal((await a.point(0)).status, 410);
});

test('无 JS Key 时明确降级，绝不复用 Web 服务密钥', async t => {
  const { request } = await setup(t, { AMAP_KEY: 'web', WIFREE_AMAP_KEY: 'web', WIFREE_AMAP_JS_SECURITY_CODE: 'private' });
  const res = await request('/api/config');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await res.json(), { amapEnabled: false, jsKey: null, serviceHost: null });
});

test('配置只提供浏览器 JS Key 与受限代理地址，安全密钥不回显', async t => {
  const { request } = await setup(t, { WIFREE_AMAP_JS_KEY: 'browser', WIFREE_AMAP_JS_SECURITY_CODE: 'private' });
  assert.deepEqual(await (await request('/api/config')).json(), {
    amapEnabled: true, jsKey: 'browser', serviceHost: '/_AMapService',
  });
  assert.equal((await request('/_AMapService/v3/unknown')).status, 404);
  assert.throws(() => createRidesServer({ env: { RIDES_TLS_KEY: 'only' } }), /必须一起配置/);
});

test('高德代理只向指定上游追加安全密钥，拦截包含密钥的响应', async t => {
  const { request } = await setup(t, { WIFREE_AMAP_JS_KEY: 'browser', WIFREE_AMAP_JS_SECURITY_CODE: 'private' });
  const original = globalThis.fetch;
  let upstream;
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('http://127.0.0.1:')) return original(url, options);
    upstream = new URL(url);
    return Response.json({ value: upstream.searchParams.has('echo') ? 'private' : 'ok' });
  });
  const path = '/_AMapService/v3/log/init?key=other&jscode=other';
  assert.deepEqual(await (await request(path)).json(), { value: 'ok' });
  assert.equal(upstream.origin, 'https://restapi.amap.com');
  assert.equal(upstream.searchParams.get('key'), 'browser');
  assert.deepEqual(upstream.searchParams.getAll('jscode'), ['private']);
  // 逆地理/POI 选点接口必须放行，否则地图选点解析不了地址
  for (const pick of ['/_AMapService/v3/geocode/regeo?location=120.155,30.26', '/_AMapService/v3/place/text?keywords=西湖']) {
    assert.deepEqual(await (await request(pick)).json(), { value: 'ok' });
    assert.equal(upstream.origin, 'https://restapi.amap.com');
  }
  const blocked = await request(path + '&echo=1');
  assert.equal(blocked.status, 502);
  assert.doesNotMatch(await blocked.text(), /private/);
});

test('目录代理只接受固定 GET 路径，查询参数原样发往固定上游，不携带房间身份', async t => {
  const { request } = await setup(t);
  const original = globalThis.fetch;
  const calls = [];
  const directory = { pools: [{ name: '公开池', alive: true, region: '杭州' }] };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('http://127.0.0.1:')) return original(url, options);
    calls.push({ url, options });
    return Response.json(directory);
  });
  const path = '/api/directory-proxy';
  assert.equal((await request(path, {})).status, 405);
  for (const suffix of ['/other', '/api/directory/pools', '/123', '-other']) {
    assert.equal((await request(path + suffix)).status, 404);
  }
  assert.equal(calls.length, 0);
  const query = '?region=%E6%9D%AD%E5%B7%9E&url=https%3A%2F%2Fother.test&path=/other';
  const response = await request(path + query, undefined, 'rides=private');
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), directory);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://118.89.137.41:4187/api/directory/pools' + query);
  assert.equal(calls[0].options.redirect, 'error');
  assert.equal(calls[0].options.headers, undefined);
});

test('上游异常、重定向、非目录数据均返回 502，不用演示池替换', async t => {
  const { request } = await setup(t);
  const original = globalThis.fetch;
  const responses = [Response.redirect('https://other.test'), Response.json({ error: 'bad' }), new Response('no')];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (url.startsWith('http://127.0.0.1:')) return original(url, options);
    if (!responses.length) throw new Error('连接失败');
    return responses.shift();
  });
  for (let i = 0; i < 4; i++) {
    const response = await request('/api/directory-proxy');
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: '公开池目录暂时不可用' });
  }
});

test('WGS84 转 GCJ-02 杭州、北京参考点及境外不偏移，距离按米估算', () => {
  for (const [lat, lng, y, x] of [[30.2741, 120.1551, 30.271771, 120.159794], [39.908823, 116.39747, 39.910226, 116.403714]]) {
    const p = wgs84ToGcj02(lat, lng);
    assert.ok(Math.abs(p.lat - y) < 1e-6 && Math.abs(p.lng - x) < 1e-6);
  }
  assert.deepEqual(wgs84ToGcj02(51.5, -0.12), { lat: 51.5, lng: -0.12 });
  assert.equal(Math.round(distanceMeters({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })), 111195);
});


test('健康检查、静态壳、manifest 及主屏图标可达，服务端源码不可达', async t => {
  const { request } = await setup(t);
  assert.deepEqual(await (await request('/api/health')).json(), { ok: true });
  const homepage = await request('/');
  assert.match(homepage.headers.get('content-type'), /text\/html/);
  assert.match(await homepage.text(), /manifest\.webmanifest/);
  for (const path of ['/styles.css', '/app.js', '/geo.js', '/location.js', '/map.js', '/hangzhou.svg', '/sw.js',
    '/workstation.css', '/workstation.js', '/services.js', '/shop.js', '/lake.svg']) {
    const res = await request(path);
    assert.equal(res.status, 200, path);
    assert.ok((await res.text()).length > 0);
  }
  const res = await request('/manifest.webmanifest');
  assert.match(res.headers.get('content-type'), /application\/manifest\+json/);
  const manifest = await res.json();
  assert.equal(manifest.display, 'standalone');
  assert.equal(manifest.start_url, '/');
  assert.deepEqual(manifest.icons.map(icon => icon.sizes), ['192x192', '512x512']);
  for (const icon of manifest.icons) {
    const bytes = Buffer.from(await (await request(icon.src)).arrayBuffer());
    assert.equal(bytes.toString('ascii', 1, 4), 'PNG');
    assert.equal(bytes.readUInt32BE(16) + 'x' + bytes.readUInt32BE(20), icon.sizes);
  }
  assert.equal((await request('/server.js')).status, 404);
});
