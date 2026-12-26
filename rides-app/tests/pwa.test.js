import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { setImmediate } from 'node:timers/promises';
import { createMapView } from '../public/map.js';
import { phoneIssue, watchLocation } from '../public/location.js';

test('Service Worker 只接管同源静态壳，不缓存 API、SSE、地图和带参数请求', async () => {
  const handlers = {};
  const origin = 'https://rides.test';
  let shell;
  runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    URL, fetch: async () => ({}),
    self: { location: { origin }, skipWaiting: async () => {}, clients: { claim: async () => {} }, addEventListener(name, handler) { handlers[name] = handler; } },
    caches: { open: async () => ({ addAll: assets => { shell = assets; }, put: async () => {}, match: async () => undefined }), keys: async () => [], delete: async () => true },
  });
  let installed;
  handlers.install({ waitUntil: promise => { installed = promise; } });
  await installed;
  for (const asset of ['/', '/app.js?v=14', '/workstation.js?v=14', '/services.js?v=14', '/shop.js?v=14', '/features.js?v=14', '/nav.js?v=14', '/sync.js?v=14', '/origin.js?v=14', '/lake.svg', '/workstation.css?v=14']) {
    assert.ok(shell.includes(asset), asset);
  }
  assert.ok(shell.every(path => path.startsWith('/') && !path.startsWith('/api/')));
  function intercepted(path, method = 'GET') {
    let result = false;
    handlers.fetch({ request: { url: new URL(path, origin).href, method }, respondWith() { result = true; } });
    return result;
  }
  for (const path of shell) assert.ok(intercepted(path));
  for (const path of ['/api/directory-proxy', '/api/shop', '/api/chat', '/api/config', '/api/rooms', '/api/rooms/id/guest/events', '/_AMapService/v3/log/init',
    'https://other.test/app.js', '/?code=123456']) assert.equal(intercepted(path), false);
  assert.equal(intercepted('/', 'POST'), false);
});

function globals(t, entries) {
  for (const [name, value] of Object.entries(entries)) {
    const original = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => {
      if (original) Object.defineProperty(globalThis, name, original);
      else delete globalThis[name];
    });
  }
}

test('手机定位安全提示、精度、权限错误与 clearWatch 后的迟到回调', t => {
  let ok, error, cleared;
  globals(t, { window: { isSecureContext: false }, navigator: { geolocation: {
    watchPosition(success, failure) { ok = success; error = failure; return 42; },
    clearWatch(id) { cleared = id; },
  } } });
  assert.match(phoneIssue(), /HTTPS 或 localhost/);
  window.isSecureContext = true;
  const run = new AbortController();
  const points = [], messages = [];
  watchLocation(false, run.signal, p => points.push(p), msg => messages.push(msg));
  const fix = { coords: { latitude: 30, longitude: 120, accuracy: 12 }, timestamp: 1234 };
  ok(fix);
  error({ code: 1 });
  error({ code: 3 });
  run.abort();
  ok(fix);
  assert.equal(cleared, 42);
  assert.match(messages[0], /权限被拒绝/);
  assert.match(messages[1], /超时/);
  assert.deepEqual(points, [{ lat: 30, lng: 120, crs: 'wgs84', accuracyMeters: 12, capturedAt: 1234, simulated: false }]);
});

test('模拟位置在杭州附近并带有明确标识', () => {
  const run = new AbortController();
  let point;
  watchLocation(true, run.signal, p => { point = p; }, assert.fail);
  run.abort();
  assert.ok(point.simulated);
  assert.ok(Math.abs(point.lat - 30.25) < 0.02 && Math.abs(point.lng - 120.15) < 0.02);
});

test('地图用转换后的经纬度绘制两个标记和轨迹，清空后删除覆盖物', async t => {
  const overlays = [];
  let created = 0, resized = 0;
  class Overlay { constructor(options) { Object.assign(this, options); } }
  class MapView {
    constructor() { created++; }
    resize() { resized++; }
    clearMap() { overlays.length = 0; }
    add(item) { overlays.push(item); }
    setFitView() {}
    setZoomAndCenter() {}
    destroy() {}
  }
  globals(t, {
    fetch: async () => Response.json({ amapEnabled: true, jsKey: 'browser' }),
    window: { AMap: { Map: MapView, Marker: Overlay, Polyline: Overlay } },
    document: { createElement: () => ({ style: {} }) },
  });
  const container = { hidden: true, replaceChildren() {} };
  const map = createMapView(container, {});
  await setImmediate();
  assert.equal(created, 0);
  map.show();
  await setImmediate();
  assert.equal(container.hidden, false);
  const p = { lat: 30.2741, lng: 120.1551 };
  map.update([[p, { ...p, lat: 30.28 }], [p]]);
  assert.equal(overlays.length, 3);
  assert.deepEqual(overlays[0].path[0], overlays[2].position);
  assert.ok(Math.abs(overlays[2].position[0] - 120.159794) < 1e-6);
  assert.ok(Math.abs(overlays[2].position[1] - 30.271771) < 1e-6);
  map.hide();
  map.update([[p], []]);
  assert.equal(overlays.length, 3);
  map.show();
  assert.equal(created, 1);
  assert.equal(resized, 1);
  assert.equal(overlays.length, 1);
  map.update([[], []]);
  assert.equal(overlays.length, 0);
  map.close();
  assert.ok(container.hidden);
});

test('刷新后先恢复房间连接，进入出行才读取地图配置，切换页签不重新连接或暂停前台定位', async t => {
  const elements = new Map();
  function element(id) {
    if (!elements.has(id)) elements.set(id, {
      hidden: id === 'rides', classList: { toggle() {} }, replaceChildren() {}, close() {},
      querySelector: name => element(id + ' ' + name),
    });
    return elements.get(id);
  }
  const saved = { id: '12345678-1234-1234-1234-123456789012', code: '123456', role: 'host' };
  const base = '/api/rooms/' + saved.id + '/host';
  const requests = [], streams = [];
  class RoomEvents extends EventTarget {
    constructor(url) { super(); this.url = url; streams.push(this); }
    close() { this.closed = true; }
  }
  const document = Object.assign(new EventTarget(), {
    getElementById: element, querySelectorAll: () => [element('phone'), element('simulation')],
    createElement: () => ({ append() {}, className: '', textContent: '' }),
  });
  globals(t, {
    window: new EventTarget(), document, navigator: { onLine: true }, EventSource: RoomEvents,
    sessionStorage: { getItem: () => JSON.stringify(saved), setItem() {}, removeItem() {} },
    fetch: async (path, options) => {
      requests.push([path, options.body]);
      return Response.json({ amapEnabled: false });
    },
  });
  const { setRidesVisible } = await import('../public/app.js');
  const [stream] = streams;
  const end = () => stream.dispatchEvent(new MessageEvent('ended', { data: '{"reason":"ended"}' }));
  try {
    assert.equal(stream.url, base + '/events');
    assert.equal(element('roomCode').textContent, saved.code);
    assert.equal(requests.length, 0);
    stream.dispatchEvent(new MessageEvent('state', { data: JSON.stringify({
      epoch: 0, active: false, members: [{ role: 'host', sharing: false, stale: false }],
    }) }));
    element('rides').hidden = false;
    setRidesVisible(true);
    element('share').onclick();
    setRidesVisible(false);
    element('rides').hidden = true;
    await setImmediate();
    assert.equal(element('rideIndicator').textContent, '定位中');
    element('rides').hidden = false;
    setRidesVisible(true);
    assert.equal(element('share span').textContent, '停止共享');
    assert.equal(streams.length, 1);
    assert.ok(!stream.closed);
    assert.deepEqual(requests, [['/api/config', undefined], [base + '/share', '{"enabled":true}']]);
  } finally { end(); }
  assert.ok(stream.closed);
  assert.ok(element('rideIndicator').hidden);
  assert.ok(element('room').hidden);
});
