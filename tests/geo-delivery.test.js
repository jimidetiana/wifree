import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { buildShopHtml, normalizeShop } from '../personal-agent/server/modules/shop/index.js';
import {
  buildDeliveryLocation, evaluateDelivery, gcj02ToWgs84, haversineKm,
  judgeDirectedContact, normalizePoint, wgs84ToGcj02,
} from '../personal-agent/server/modules/delivery/index.js';
import { buildContactAddressPayload } from '../personal-agent/server/modules/delivery/index.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

function app(t) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { env: { WIFREE_GEOCODE: 'off' }, desiredStatePath: tempDesiredStatePath(t) });
  const request = jsonRequest(createHttpServer(desk, {}));
  t.after(() => store.close());
  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await request('http://127.0.0.1:4173/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  }
  return { call, desk };
}

const baseShop = {
  enabled: true, name: '阿张铺', contactType: 'email', contactValue: 'shop@example.com',
};

const deliveryShop = () => normalizeShop({
  ...baseShop,
  delivery: {
    center: { lat: 30.2596, lng: 120.1303, crs: 'gcj02', addressText: '文三路口配送中心' },
    tiers: [{ maxKm: 3, feeCents: 500 }, { maxKm: 10, feeCents: 1500 }],
  },
});

test('GCJ-02 <-> WGS84: Beijing offset magnitude, round trip, no offset outside China', () => {
  const wgs = { lat: 39.9042, lng: 116.4074 }; // 北京
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lng);
  const offsetKm = haversineKm(wgs.lat, wgs.lng, gcj.lat, gcj.lng);
  assert.ok(offsetKm >= 0.1 && offsetKm <= 0.7, '北京偏移应在 100-700 米，实际 ' + offsetKm);

  const back = gcj02ToWgs84(gcj.lat, gcj.lng);
  const roundTripMeters = haversineKm(wgs.lat, wgs.lng, back.lat, back.lng) * 1000;
  assert.ok(roundTripMeters < 5, '往返误差应小于 5 米，实际 ' + roundTripMeters);

  for (const point of [{ lat: 48.8566, lng: 2.3522 }, { lat: 40.7128, lng: -74.006 }, { lat: 35.6762, lng: 139.6503 }]) {
    assert.deepEqual(wgs84ToGcj02(point.lat, point.lng), point, '境外不应偏移');
    assert.deepEqual(gcj02ToWgs84(point.lat, point.lng), point, '境外不应偏移');
  }
});

test('haversine distance matches known values', () => {
  assert.equal(haversineKm(30, 120, 30, 120), 0);
  const oneDegreeLat = haversineKm(30, 120, 31, 120);
  assert.ok(Math.abs(oneDegreeLat - 111.195) < 0.01, '一度纬度约 111.195 公里，实际 ' + oneDegreeLat);
  const beijingShanghai = haversineKm(39.9042, 116.4074, 31.2304, 121.4737);
  assert.ok(beijingShanghai > 1050 && beijingShanghai < 1085, '京沪距离应在 1050-1085 公里，实际 ' + beijingShanghai);
});

test('evaluateDelivery resolves in-range first tier, higher tier, and out-of-range', () => {
  const center = { lat: 30, lng: 120, crs: 'wgs84' };
  const tiers = [{ maxKm: 3, feeCents: 500 }, { maxKm: 10, feeCents: 1500 }];

  const near = evaluateDelivery({ center, tiers, point: { lat: 30.01, lng: 120, crs: 'wgs84' } });
  assert.equal(near.inRange, true);
  assert.equal(near.tier.maxKm, 3);
  assert.equal(near.feeCents, 500);
  assert.ok(near.distanceKm > 1 && near.distanceKm < 1.2);

  const middle = evaluateDelivery({ center, tiers, point: { lat: 30.05, lng: 120, crs: 'wgs84' } });
  assert.equal(middle.inRange, true);
  assert.equal(middle.tier.maxKm, 10);
  assert.equal(middle.feeCents, 1500);

  const far = evaluateDelivery({ center, tiers, point: { lat: 30.2, lng: 120, crs: 'wgs84' } });
  assert.equal(far.inRange, false);
  assert.equal(far.tier, null);
  assert.equal(far.feeCents, null);
  assert.ok(far.distanceKm > 20);

  assert.deepEqual(
    evaluateDelivery({ center, tiers, point: null }),
    { inRange: false, distanceKm: null, tier: null, tierIndex: null, feeCents: null },
  );
});

test('evaluateDelivery converts GCJ-02 center and WGS84 buyer point before comparing', () => {
  const wgs = { lat: 30, lng: 120 };
  const gcj = wgs84ToGcj02(wgs.lat, wgs.lng);
  const result = evaluateDelivery({
    center: { lat: gcj.lat, lng: gcj.lng, crs: 'gcj02' },
    tiers: [{ maxKm: 1, feeCents: 0 }],
    point: { lat: wgs.lat, lng: wgs.lng, crs: 'wgs84' },
  });
  assert.equal(result.inRange, true);
  assert.ok(result.distanceKm < 0.01, '统一换算后同一地点距离应接近 0，实际 ' + result.distanceKm);
});

test('judgeDirectedContact covers accept / decline / need_address without echoing the address', () => {
  const shop = deliveryShop();
  const hint = '精确门牌 3 号';

  const accepted = judgeDirectedContact({
    shop, buyerPoint: { lat: 30.261, lng: 120.131, crs: 'gcj02', addressText: hint },
  });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.feeCents, 500);
  assert.match(accepted.replyText, /配送费 ¥5\.00/);
  assert.match(accepted.replyText, /3 公里配送档/);
  assert.ok(!JSON.stringify(accepted).includes(hint), '回复不得回显精确地址');

  const declined = judgeDirectedContact({
    shop, buyerPoint: { lat: 30.5, lng: 120.3, crs: 'gcj02', addressText: hint },
  });
  assert.equal(declined.decision, 'decline');
  assert.equal(declined.feeCents, null);
  assert.match(declined.replyText, /超出配送范围/);
  assert.ok(!JSON.stringify(declined).includes(hint));

  assert.equal(judgeDirectedContact({ shop, buyerPoint: null }).decision, 'need_address');
  assert.equal(judgeDirectedContact({ shop, buyerPoint: { lat: 200, lng: 120 } }).decision, 'need_address');
  assert.equal(judgeDirectedContact({ shop: normalizeShop(baseShop), buyerPoint: { lat: 30, lng: 120 } }).decision, 'need_address');
});

test('normalizeShop validates delivery center, tier ordering, fees, and limit', () => {
  const delivery = (center, tiers) => ({ ...baseShop, delivery: { center, tiers } });
  const center = { lat: 30.2596, lng: 120.1303, crs: 'gcj02', addressText: '中心' };

  assert.throws(() => normalizeShop(delivery(center, [
    { maxKm: 5, feeCents: 500 }, { maxKm: 3, feeCents: 600 },
  ])), /升序/);
  assert.throws(() => normalizeShop(delivery(center, [{ maxKm: 3, feeCents: 5.5 }])), /整数分/);
  assert.throws(() => normalizeShop(delivery(center, [{ maxKm: 0, feeCents: 0 }])), /大于 0/);
  assert.throws(() => normalizeShop(delivery(center, Array.from({ length: 6 }, (_, i) => ({
    maxKm: i + 1, feeCents: 0,
  })))), /最多 5 档/);
  assert.throws(() => normalizeShop(delivery({ ...center, crs: 'bd09' }, [])), /gcj02 或 wgs84/);
  assert.throws(() => normalizeShop(delivery({ lat: 30, crs: 'gcj02', addressText: '中心' }, [])), /经度/);

  const normalized = deliveryShop();
  assert.deepEqual(normalized.delivery.center, {
    lat: 30.2596, lng: 120.1303, crs: 'gcj02', addressText: '文三路口配送中心',
  });
  assert.deepEqual(normalized.delivery.tiers, [{ maxKm: 3, feeCents: 500 }, { maxKm: 10, feeCents: 1500 }]);
  assert.deepEqual(normalizeShop(baseShop).delivery, { center: null, tiers: [] });
});

test('shop page shows delivery tiers and address text but never precise coordinates', () => {
  const html = buildShopHtml({ shop: deliveryShop(), items: [] });
  assert.match(html, /配送范围/);
  assert.match(html, /文三路口配送中心/);
  assert.match(html, /3 公里内：配送费 ¥5\.00/);
  assert.match(html, /10 公里内：配送费 ¥15\.00/);
  assert.match(html, /精确收货地址请通过上方联系方式/);
  assert.ok(!html.includes('30.2596'), '不得输出精确纬度');
  assert.ok(!html.includes('120.1303'), '不得输出精确经度');
});

test('buildDeliveryLocation is fuzzed, uses max tier radius, and is absent when shop is off', () => {
  const shop = deliveryShop();
  const location = buildDeliveryLocation(shop);
  assert.equal(location.role, 'delivery');
  assert.equal(location.mode, 'delivery');
  assert.equal(location.radiusKm, 10);
  assert.equal(location.label, '文三路口配送中心');
  assert.ok(Number.isFinite(location.latitude) && Number.isFinite(location.longitude));
  assert.notEqual(location.latitude, shop.delivery.center.lat);
  assert.notEqual(location.longitude, shop.delivery.center.lng);

  const preciseWgs = gcj02ToWgs84(shop.delivery.center.lat, shop.delivery.center.lng);
  const fuzzKm = haversineKm(location.latitude, location.longitude, preciseWgs.lat, preciseWgs.lng);
  assert.ok(fuzzKm <= 0.5, '模糊点应落在 500 米网格内，实际 ' + fuzzKm);
  assert.ok(!JSON.stringify(location).includes('30.2596'));
  assert.ok(!JSON.stringify(location).includes('120.1303'));

  assert.equal(buildDeliveryLocation({ ...shop, enabled: false }), null);
  assert.equal(buildDeliveryLocation({ ...shop, delivery: { center: null, tiers: [] } }), null);
});

test('normalizePoint validates lat/lng/crs and accepts latitude/longitude aliases', () => {
  assert.deepEqual(normalizePoint({ lat: 30, lng: 120 }), { lat: 30, lng: 120, crs: 'gcj02' });
  assert.deepEqual(normalizePoint({ latitude: 30, longitude: 120, crs: 'WGS-84' }), { lat: 30, lng: 120, crs: 'wgs84' });
  assert.throws(() => normalizePoint({ lat: 91, lng: 120 }), /纬度/);
  assert.throws(() => normalizePoint({ lat: 30, lng: 181 }), /经度/);
  assert.throws(() => normalizePoint(null), /请填写/);
});

test('buyer addresses API: add/list/update/delete plus contact payload', async (t) => {
  const { call } = app(t);
  assert.deepEqual(await call('addresses'), []);

  const created = await call('addresses', { method: 'POST', status: 201, body: {
    label: '家', addressText: '文三路 1 号 2 单元', lat: 30.26, lng: 120.13, crs: 'wgs84',
  } });
  assert.match(created.id, /^[\w-]{36}$/);
  assert.equal((await call('addresses')).length, 1);

  const payload = buildContactAddressPayload(created);
  assert.equal(payload.type, 'address');
  assert.deepEqual(payload.point, { lat: 30.26, lng: 120.13, crs: 'wgs84' });
  assert.match(payload.text, /文三路 1 号/);
  assert.match(payload.note, /池子只保留模糊位置/);

  const updated = await call('addresses/' + created.id, { method: 'PUT', body: {
    label: '公司', addressText: '文二路 8 号', lat: 30.27, lng: 120.14, crs: 'gcj02',
  } });
  assert.equal(updated.id, created.id);
  assert.equal(updated.label, '公司');

  await call('addresses/' + created.id, { method: 'DELETE' });
  assert.deepEqual(await call('addresses'), []);
  await call('addresses/' + created.id, { method: 'DELETE', status: 404 });
});

test('address lat/lng optional: blank saves, one-sided or invalid rejected', async (t) => {
  const { call } = app(t);
  // 经纬度都留空（null / 空串 / 不传）可保存
  const noCoord = await call('addresses', { method: 'POST', status: 201, body: {
    label: '家', addressText: '幸福小区 3 栋', lat: null, lng: null,
  } });
  assert.equal(noCoord.lat, null);
  assert.equal(noCoord.lng, null);
  const blank = await call('addresses', { method: 'POST', status: 201, body: {
    label: '公司', addressText: '文二路 8 号', lat: '', lng: '',
  } });
  assert.equal(blank.lat, null);
  assert.equal(buildContactAddressPayload(noCoord).point, null);
  assert.equal((await call('addresses')).length, 2);
  // 只填一个报错
  await call('addresses', { method: 'POST', status: 400, body: {
    label: 'x', addressText: 'y', lat: 30.26, lng: null,
  } });
  await call('addresses', { method: 'POST', status: 400, body: {
    label: 'x', addressText: 'y', lat: '', lng: 120.13,
  } });
  // 格式错误/超范围报错
  await call('addresses', { method: 'POST', status: 400, body: {
    label: 'x', addressText: 'y', lat: 'abc', lng: 120.13,
  } });
  await call('addresses', { method: 'POST', status: 400, body: {
    label: 'x', addressText: 'y', lat: 91, lng: 120.13,
  } });
  assert.equal((await call('addresses')).length, 2);
});

test('E2E: directed contact with precise address accepts, far address declines, missing address asks for it', async (t) => {
  const { call } = app(t);
  await call('shop', { method: 'PUT', body: {
    ...baseShop,
    delivery: {
      center: { lat: 30, lng: 120, crs: 'wgs84', addressText: '本店配送中心' },
      tiers: [{ maxKm: 3, feeCents: 500 }, { maxKm: 10, feeCents: 1500 }],
    },
  } });

  // 买家带精确地址（本地存，定向联系时附带）→ 接收。
  const nearAddress = await call('addresses', { method: 'POST', status: 201, body: {
    label: '家', addressText: '精确门牌 3 号', lat: 30.01, lng: 120, crs: 'wgs84',
  } });
  const nearPayload = buildContactAddressPayload(nearAddress);
  const accepted = await call('shop/delivery-judge', { method: 'POST', body: { buyerPoint: nearPayload.point } });
  assert.equal(accepted.decision, 'accept');
  assert.equal(accepted.feeCents, 500);
  assert.ok(!JSON.stringify(accepted).includes('精确门牌 3 号'));

  // 超出配送范围 → 取消。
  const farAddress = await call('addresses', { method: 'POST', status: 201, body: {
    label: '仓库', addressText: '远郊 99 号', lat: 30.5, lng: 120, crs: 'wgs84',
  } });
  const farPayload = buildContactAddressPayload(farAddress);
  const declined = await call('shop/delivery-judge', { method: 'POST', body: { buyerPoint: farPayload.point } });
  assert.equal(declined.decision, 'decline');
  assert.match(declined.replyText, /超出配送范围/);

  // 没有精确地址 → 请求补地址。
  const needAddress = await call('shop/delivery-judge', { method: 'POST', body: {} });
  assert.equal(needAddress.decision, 'need_address');
  assert.match(needAddress.replyText, /精确收货地址/);

  // 店铺页不出现买家精确地址或坐标。
  const page = await call('shop/page');
  assert.ok(!page.html.includes('精确门牌 3 号'));
  assert.ok(!page.html.includes('30.01'));
  assert.match(page.html, /本店配送中心/);
});
