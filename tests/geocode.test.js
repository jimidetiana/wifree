import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import {
  geocodeAddressText, parseAmapGeocode, parseNominatimGeocode,
} from '../personal-agent/server/modules/delivery/index.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

// mock 外部地图服务：按 URL 区分高德 / Nominatim，不发真实请求。
function mockRequest({ amap = null, nominatim = null, calls = [] } = {}) {
  return async (url) => {
    calls.push(String(url));
    const payload = String(url).includes('amap.com') ? amap : nominatim;
    if (payload instanceof Error) throw payload;
    return { ok: true, status: 200, json: async () => payload };
  };
}

const amapOk = {
  status: '1',
  geocodes: [{ location: '120.1227,30.2790', level: '门牌号', formatted_address: '浙江省杭州市西湖区文三路100号' }],
};
const nominatimOk = [{
  lat: '30.2790447', lon: '120.1227338', addresstype: 'building',
  display_name: '文三路, 西湖区, 杭州市, 浙江省, 中国',
}];

function app(t, request) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { env: {}, request, desiredStatePath: tempDesiredStatePath(t) });
  const http = jsonRequest(createHttpServer(desk, {}));
  t.after(() => store.close());
  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await http('http://127.0.0.1:4173/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  }
  return { call, desk };
}

test('parse amap / nominatim payloads', () => {
  assert.deepEqual(parseAmapGeocode(amapOk), {
    lat: 30.279, lng: 120.1227, crs: 'gcj02', provider: 'amap',
    precision: '门牌号', formattedAddress: '浙江省杭州市西湖区文三路100号',
  });
  assert.equal(parseAmapGeocode({ status: '0', geocodes: [] }), null);
  const osm = parseNominatimGeocode(nominatimOk);
  assert.equal(osm.crs, 'wgs84');
  assert.equal(osm.provider, 'nominatim');
  assert.equal(parseNominatimGeocode([]), null);
});

test('geocode: amap key preferred, nominatim fallback, clear failure', async () => {
  const calls = [];
  const withKey = await geocodeAddressText('杭州市西湖区文三路100号', {
    amapKey: 'k', request: mockRequest({ amap: amapOk, nominatim: nominatimOk, calls }),
  });
  assert.equal(withKey.provider, 'amap');
  assert.equal(calls.length, 1);

  const noKey = await geocodeAddressText('杭州市西湖区文三路', {
    request: mockRequest({ nominatim: nominatimOk }),
  });
  assert.equal(noKey.provider, 'nominatim');

  const fallback = await geocodeAddressText('杭州市西湖区文三路', {
    amapKey: 'bad', request: mockRequest({ amap: { status: '0', geocodes: [] }, nominatim: nominatimOk }),
  });
  assert.equal(fallback.provider, 'nominatim');

  await assert.rejects(
    geocodeAddressText('不存在的地方xyz', { request: mockRequest({ nominatim: [] }) }),
    /自动解析失败.*手动填写经纬度/,
  );
});

test('address save auto-geocodes from address text and caches', async (t) => {
  const calls = [];
  const { call } = app(t, mockRequest({ nominatim: nominatimOk, calls }));
  const saved = await call('addresses', {
    method: 'POST', status: 201,
    body: { label: '家', addressText: '杭州市西湖区文三路100号' },
  });
  assert.equal(saved.lat, 30.2790447);
  assert.equal(saved.geocodeSource, 'nominatim');
  assert.ok(saved.formattedAddress.includes('文三路'));
  // 同地址再解析走缓存，不重复请求外部服务
  const again = await call('geocode', { method: 'POST', body: { addressText: '杭州市西湖区文三路100号' } });
  assert.equal(again.cached, true);
  assert.equal(calls.length, 1);
  // 手填坐标优先，不触发解析
  const manual = await call('addresses', {
    method: 'POST', status: 201,
    body: { label: '公司', addressText: '某地', lat: 30.1, lng: 120.1, crs: 'gcj02' },
  });
  assert.equal(manual.geocodeSource, 'manual');
  assert.equal(calls.length, 1);
});

test('geocode failure does not block address save', async (t) => {
  const { call } = app(t, mockRequest({ nominatim: [] }));
  const saved = await call('addresses', {
    method: 'POST', status: 201, body: { label: '家', addressText: '查不到的地址' },
  });
  assert.equal(saved.lat, null);
  await call('geocode', { method: 'POST', status: 422, body: { addressText: '查不到的地址2' } });
});

test('shop center and order delivery fee from address text only', async (t) => {
  const { call, desk } = app(t, mockRequest({ nominatim: nominatimOk }));
  const shop = await call('shop', {
    method: 'PUT',
    body: {
      enabled: true, name: '小卖部', contactType: 'email', contactValue: 'a@b.com',
      delivery: {
        center: { addressText: '杭州市西湖区文三路100号' },
        tiers: [{ maxKm: 3, feeCents: 0 }, { maxKm: 5, feeCents: 500 }],
      },
    },
  });
  assert.equal(shop.delivery.center.lat, 30.2790447);
  assert.equal(shop.delivery.center.geocodeSource, 'nominatim');

  const item = desk.savePersonal('products', {
    title: '可乐', status: 'available', details: { priceCents: 350, stock: 10 },
  });
  const order = await call('shop/orders', {
    method: 'POST', status: 201,
    body: {
      items: [{ kind: 'products', itemId: item.id, quantity: 2 }],
      customer: { name: '张三', contact: '13800000000' },
      fulfillment: 'delivery', addressText: '杭州市西湖区文三路100号',
    },
  });
  assert.equal(order.delivery.status, 'calculated');
  assert.equal(order.delivery.feeCents, 0);
  // 按地址判定接口同样可用
  const judge = await call('shop/delivery-judge', {
    method: 'POST', body: { addressText: '杭州市西湖区文三路100号' },
  });
  assert.equal(judge.decision, 'accept');
});

test('geocode settings: key encrypted, never echoed, clear works', async (t) => {
  const { call } = app(t, mockRequest({ amap: amapOk, nominatim: nominatimOk }));
  assert.equal((await call('settings/geocode')).provider, 'nominatim');
  const saved = await call('settings/geocode', { method: 'PUT', body: { amapKey: 'secret-key-123' } });
  assert.equal(saved.provider, 'amap');
  assert.equal(saved.hasAmapKey, true);
  assert.ok(!JSON.stringify(saved).includes('secret-key-123'));
  const cleared = await call('settings/geocode', { method: 'PUT', body: { clear: true } });
  assert.equal(cleared.provider, 'nominatim');
});
