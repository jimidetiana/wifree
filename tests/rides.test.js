import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { checkDailyLimit, hangzhouRules, normalizePrice, normalizeRequest, rideSummary } from '../personal-agent/server/modules/rides/index.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const hour = 3600000;
// 上海时间次日 08:00，留出多个同日时间窗。
const start = (Math.floor(Date.now() / 86400000) + 2) * 86400000;
function plan(offset = 0) {
  return {
    origin: { regionCode: '330106', lat: 30.274741, lng: 120.147823, crs: 'wgs84', label: '文三路100号 13812345678' },
    destination: { regionCode: '330108', lat: 30.210456, lng: 120.209876, crs: 'gcj02', addressText: '江南大道9号' },
    startsAt: start + offset * hour, endsAt: start + (offset + 1) * hour,
    seatCount: 3, distanceMeters: 12500, centsPerKm: 80,
  };
}

// 真实工作站、插件核心和 v2 池，内存 HTTP 不需要监听端口。
function fixture(t) {
  const key = randomBytes(32).toString('hex');
  const pools = new Map();
  const sent = [];
  let loseReply = false;
  async function request(target, options) {
    const url = new URL(target);
    if (!pools.has(url.host)) {
      const db = createExchangeStore(':memory:');
      t.after(() => db.close());
      pools.set(url.host, jsonRequest(createExchangeServer(db, { health: () => ({ ok: true }) }, key)));
    }
    const response = await pools.get(url.host)(url, options);
    if (options.method === 'POST' && url.pathname.endsWith('/v2/publications')) {
      sent.push(JSON.parse(options.body));
      if (loseReply) { loseReply = false; throw new Error('response lost'); }
    }
    return response;
  }
  function app() {
    const store = createStore(':memory:', randomBytes(32));
    const env = {};
    const desk = new Desk(store, { request, env, desiredStatePath: tempDesiredStatePath(t) });
    t.after(async () => { await desk.stop(); store.close(); });
    const send = jsonRequest(createHttpServer(desk));
    async function call(path, method = 'GET', body, expected = 200) {
      const response = await send('http://127.0.0.1:4173/api/' + path, {
        method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, expected, method + ' ' + path + ' ' + response.status + ' ' + (data.error ?? ''));
      return data;
    }
    const enable = async (enabled = true) => {
      const result = await call('rides/settings', 'PUT', { enabled });
      if (enabled) { // 既有行程测试默认司机资质已通过；资质门禁用例单独构造
        const future = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
        await call('rides/qualification', 'PUT', {
          vehicle: { plate: '浙A12345', model: '测试车', color: '白色', seats: 5 },
          docs: { driverLicense: { number: 'D1', validUntil: future },
            vehicleLicense: { number: 'V1', validUntil: future },
            insurance: { issuer: '测试保险', validUntil: future } },
        });
        for (const docId of ['driverLicense', 'vehicleLicense', 'insurance']) {
          await call('rides/qualification/review', 'POST', { docId, decision: 'approved' });
        }
      }
      return result;
    };
    const join = (host = 'pool.test') => call('pools', 'POST', { url: 'http://' + host, key }, 201);
    const draft = (input = plan()) => call('rides/trips', 'POST', input, 201);
    const publish = (id, status) => call('rides/trips/' + id + '/publish', 'POST', {}, status);
    return { call, desk, store, env, enable, join, draft, publish };
  }
  return { app, sent, dropReply() { loseReply = true; } };
}

test('价格自由定一口价，不按里程计价、无分摊上限', () => {
  assert.deepEqual(normalizePrice({ amountCents: 99999 }), { amountCents: 99999, maxAmountCents: null });
  assert.equal(normalizePrice({}).amountCents, 0);
  assert.equal(normalizePrice({ distanceMeters: 12500, centsPerKm: 80 }).amountCents, 1000, '旧草稿兼容换算');
  assert.throws(() => normalizePrice({ amountCents: -1 }), /一口价/);
  assert.equal(hangzhouRules({}).enforcement, 'none');
  assert.match(hangzhouRules({}).notice, /仅作提示/);
});

test('每日次数只统计不拦截', () => {
  const late = Date.parse('2027-01-01T23:59:00+08:00');
  const trips = Array.from({length: 9}, () => ({ status: 'published', startsAt: late }));
  assert.deepEqual(checkDailyLimit(trips, late), { day: '2027-01-01', count: 9 });
});

test('默认关闭时拒绝出行业务 API 和助手工具，开启后可在未连池时管理草稿', async (t) => {
  const { call, desk, enable, draft, publish } = fixture(t).app();
  assert.equal((await call('state')).ridesEnabled, false);
  for (const [route, method] of [['rules', 'GET'], ['trips', 'GET'], ['trips', 'POST'], ['trips/id', 'DELETE'],
    ['trips/id/preview', 'GET'], ['trips/id/publish', 'POST'], ['trips/id/location-room', 'POST'], ['search', 'POST'], ['invites', 'POST']]) {
    assert.match((await call('rides/' + route, method, method === 'POST' ? {} : undefined, 403)).error, /未开启/);
  }
  const host = desk.assistantHost();
  await assert.rejects(executeAssistantTool(host, 'list_rides'), /未开启/);
  await enable();
  assert.equal((await call('state')).ridesEnabled, true);
  assert.equal((await executeAssistantTool(host, 'get_ride_rules')).enforcement, 'none');
  const trip = await draft();
  const path = 'rides/trips/' + trip.id;
  assert.equal(trip.status, 'draft');
  assert.equal((await call(path, 'PUT', { ...plan(), seatCount: 2 })).seatCount, 2);
  assert.equal((await call(path)).seatCount, 2);
  assert.equal((await executeAssistantTool(host, 'preview_ride', { id: trip.id })).summary.price.amountCents, 1000);
  assert.equal((await executeAssistantTool(host, 'list_rides'))[0].status, 'draft');
  await call(path, 'PATCH', { status: 'completed' }, 409);
  await call(path, 'PATCH', { status: 'published' }, 400);
  await publish(trip.id, 503);
  await enable(false);
  await call(path, 'GET', undefined, 403);
  await enable();
  assert.equal((await call(path, 'PATCH', { status: 'cancelled' })).status, 'cancelled');
  await call(path, 'DELETE');
  await call(path, 'GET', undefined, 404);
  assert.deepEqual(await call('rides/trips'), []);
});

test('拒绝专业打车换标、无坐标系、无效时间窗、座位、非杭州地区和超额行程', async (t) => {
  const { call, enable } = fixture(t).app();
  await enable();
  for (const fields of [{ service: 'ride_hailing' }, { travelService: 'ride_hailing' }, { category: 'travel.ride_hailing' },
    { origin: { regionCode: '310101' } }, { destination: { ...plan().destination, crs: null } },
    { endsAt: start }, { startsAt: 1 }, { seatCount: 0 }, { seatCount: 1.5 }, { amountCents: -1 }, { distanceMeters: 0 }, { serviceType: 'ride_hailing' }, { extensions: { travelService: 'ride_hailing' } }]) {
    await call('rides/trips', 'POST', { ...plan(), ...fields }, 400);
  }
  assert.deepEqual(await call('rides/trips'), []);
});

test('发布冻结规则和价格，v2 请求只含网格与安全字段，切池后仍按原池撤回', async (t) => {
  const { app, sent } = fixture(t);
  const { call, desk, store, env, enable, join, draft, publish } = app();
  await enable();
  const pool = await join();
  desk.saveProfile({ name: '13812345678', email: 'secret@example.com', website: 'https://secret.test' });
  const trip = await draft({ ...plan(), email: 'secret@example.com', extensions: { phone: '13812345678' }, locationRoomId: '123456' });
  const path = 'rides/trips/' + trip.id;
  const published = await publish(trip.id);
  assert.equal(published.status, 'published');
  assert.equal(published.ruleVersion, 'v2-free-price');
  assert.equal(published.maxAmountCents, null);
  assert.equal((await publish(trip.id)).publicationId, published.publicationId);
  assert.equal(sent.length, 1);
  const { summary } = sent[0];
  assert.equal(summary.kind, 'services');
  assert.equal(summary.category, 'travel.carpool');
  assert.equal(summary.capacity.mode, 'single');
  assert.deepEqual(summary.price, { amountCents: 1000, unit: '组' });
  assert.deepEqual(summary.publisher.contacts, []);
  assert.equal(summary.publisherLocation, null);
  assert.deepEqual(summary.locations.map((point) => point.role), ['origin', 'destination']);
  assert.ok(summary.locations.every((point) => point.precisionMeters === 1000));
  for (const secret of ['30.274741', '120.147823', '30.210456', '120.209876', '文三路', '江南大道', '13812345678', 'secret', 'locationRoomId', trip.id]) {
    assert.ok(!JSON.stringify(sent[0]).includes(secret), secret);
  }
  assert.equal(desk.poolPlugin().desiredState().publications.length, 0);
  assert.equal(store.findPersonalPublication(published.publicationId, pool.id).localItemId, trip.id);
  assert.equal(desk.allPersonalItems().length, 0);
  assert.deepEqual((await call(path)).rules, published.rules);
  await call(path, 'PUT', { ...plan(), amountCents: 0 }, 409);
  const other = await join('other.test');
  await call('pools/' + other.id + '/select', 'POST', {});
  assert.equal((await call(path, 'PATCH', { status: 'cancelled' })).status, 'cancelled');
  assert.equal((await desk.poolPluginFor(pool.id).myPublications()).items[0].status, 'withdrawn');
  assert.equal(store.findPersonalPublication(published.publicationId, pool.id).status, 'closed');
});

test('两个工作站跨池插件搜索、邀请、原子选定后才能生成或绑定 4188 加入码', async (t) => {
  const { app } = fixture(t);
  const driver = app();
  const rider = app();
  for (const client of [driver, rider]) { await client.enable(); await client.join(); }
  const trip = await driver.publish((await driver.draft()).id);
  const path = 'rides/trips/' + trip.id;
  const room = (body, status) => driver.call(path + '/location-room', 'POST', body, status);
  await room({}, 409);
  const filters = { origin: '330106', destination: '330108', seatCount: 2 };
  const { items, poolId } = await rider.call('rides/search', 'POST', filters);
  assert.equal(items.length, 1);
  assert.equal(items[0].publicationId, trip.publicationId);
  assert.deepEqual((await rider.call('rides/search', 'POST', { ...filters, seatCount: 4 })).items, []);
  const invite = { ...filters, poolId, publicationId: trip.publicationId, amountCents: trip.amountCents };
  await rider.call('rides/invites', 'POST', invite, 400);
  rider.desk.saveProfile({ email: 'rider@example.com', website: 'https://private.test', bio: '详细地址' });
  await rider.call('rides/invites', 'POST', { ...invite, amountCents: 1 }, 409);
  await rider.call('rides/invites', 'POST', { ...invite, seatCount: 4 }, 409);
  const result = await rider.call('rides/invites', 'POST', invite);
  const pending = await driver.call('exchange/contacts');
  assert.doesNotMatch(JSON.stringify(pending), /rider@|private.test|详细地址/);
  assert.equal(pending[0].id, result.inviteId);
  await room({}, 409);
  await driver.call('exchange/contacts/' + result.inviteId + '/accept', 'POST', {});
  await room({ locationRoomId: 'abc123' }, 400);
  const generated = await room({});
  assert.match(generated.locationRoomId, /^[0-9]{6}$/);
  assert.equal((await room({})).locationRoomId, generated.locationRoomId);
  await room({ locationRoomId: '012345' });
  assert.deepEqual((await driver.call(path)).locationRoom, { code: '012345', source: 'bound', protocol: 'rides-app' });
  assert.doesNotMatch(JSON.stringify(await executeAssistantTool(driver.desk.assistantHost(), 'list_rides')), /012345|locationRoom/);
  assert.equal((await driver.enable(false)).selected, 1);
  await driver.enable();
  await driver.call(path, 'PATCH', { status: 'completed' });
  assert.equal((await driver.call(path)).locationRoom, null);
  await room({}, 409);
  await driver.call(path, 'PATCH', { status: 'cancelled' }, 409);
  assert.equal(driver.desk.shopOrders().length, 0);
});

test('同日可发布多单，无四单限制，关闭撤回未选定摘要', async (t) => {
  const { app, sent } = fixture(t);
  const { enable, join, draft, publish, desk } = app();
  await enable(); await join();
  const trips = await Promise.all([0, 1, 2, 3, 4, 5].map((n) => draft(plan(n))));
  await Promise.all(trips.map((trip) => publish(trip.id)));
  assert.equal(sent.length, 6);
  await enable(false);
  const mine = await desk.poolPlugin().myPublications();
  assert.equal(mine.items.filter((row) => row.status === 'withdrawn').length, 6);
});

test('池已发布但回执丢失时重试找回原发布，无重复摘要和关联', async (t) => {
  const { app, sent, dropReply } = fixture(t);
  const { enable, join, draft, publish, store } = app();
  await enable(); await join();
  const trip = await draft();
  dropReply();
  await publish(trip.id, 503);
  assert.equal((await publish(trip.id)).status, 'published');
  assert.equal(sent.length, 1);
  assert.equal(store.personalPublications({ localItemId: trip.id }).length, 1);
});

test('任意区域自由定价，编辑草稿使旧预览失效', async (t) => {
  const { app, sent } = fixture(t);
  const { call, enable, join, draft } = app();
  await enable(); await join();
  const outside = { ...plan(), destination: { regionCode: '330112' }, amountCents: 8888 };
  const free = await draft({ ...outside, amountCents: 0 });
  assert.equal(free.amountCents, 0);
  const rules = await call('rides/rules');
  assert.equal(rules.pricing, 'free');
  const trip = await draft({ ...plan(), amountCents: 12345 });
  assert.equal(trip.amountCents, 12345);
  const path = 'rides/trips/' + trip.id;
  const before = await call(path + '/preview');
  await call(path, 'PUT', plan());
  await call(path + '/publish', 'POST', before.confirmation, 409);
  const edited = await call(path + '/preview');
  await call(path + '/publish', 'POST', edited.confirmation);
  assert.equal(sent[0].summary.price.amountCents, 1000);
  assert.equal((await draft(outside)).amountCents, 8888);
});

test('通用发布和助手不能绕过出行入口，池子页撤回同步取消行程', async (t) => {
  const { app, sent } = fixture(t);
  const { desk, call, enable, join, draft, publish } = app();
  await join();
  for (const category of ['travel.carpool', 'travel.ride_hailing']) {
    const service = desk.savePersonal('services', { category, title: '出行', description: '提供座位' });
    assert.match((await call('publications', 'POST', { kind: 'services', id: service.id }, 409)).error, /出行模块/);
  }
  assert.equal(sent.length, 0);
  await enable();
  const trip = await publish((await draft()).id);
  const { publicationId } = trip;
  const host = desk.assistantHost();
  await assert.rejects(executeAssistantTool(host, 'pool_manage', { action: 'complete', publicationId }), /出行页/);
  await call('exchange/publications/' + publicationId + '/withdraw', 'POST', {});
  assert.equal((await call('rides/trips/' + trip.id)).status, 'cancelled');
  await assert.rejects(executeAssistantTool(host, 'pool_manage', { action: 'reopen', publicationId }), /出行页/);
});

test('乘客发布需求、司机搜索接单邀请，司机/乘客列表分开', async (t) => {
  const { app } = fixture(t);
  const passenger = app(); const driver = app();
  for (const side of [passenger, driver]) { await side.enable(); await side.join(); }
  await passenger.call('profile', 'PUT', { email: 'passenger@example.com' });
  await driver.call('profile', 'PUT', { email: 'driver@example.com' });
  const req = await passenger.call('rides/trips', 'POST', {
    role: 'passenger', origin: { regionCode: '330106' }, destination: { regionCode: '330108' },
    startsAt: start, endsAt: start + hour, seatCount: 2,
  }, 201);
  assert.equal(req.role, 'passenger');
  assert.deepEqual((await passenger.call('rides/trips/role/passenger')).map((x) => x.id), [req.id]);
  assert.deepEqual(await passenger.call('rides/trips/role/driver'), []);
  const preview = await passenger.call('rides/trips/' + req.id + '/preview');
  assert.equal(preview.summary.kind, 'needs');
  assert.equal(preview.summary.extensions.travelRole, 'passenger');
  await passenger.publish(req.id);
  const found = await driver.call('rides/requests/search', 'POST', { seatCount: 3 });
  assert.equal(found.items.length, 1);
  assert.equal(found.items[0].role, 'passenger');
  assert.equal(found.items[0].seatCount, 2);
  const invite = await driver.call('rides/requests/invites', 'POST', {
    poolId: found.poolId, publicationId: found.items[0].publicationId, seatCount: 3,
  });
  assert.equal(invite.created, true);
});

test('精确地址只存个人端，池摘要只到区县', () => {
  const now = Date.now();
  const trip = normalizeRequest({
    origin: { regionCode: '330106', addressText: '西湖文化广场', lat: 30.28, lng: 120.16, crs: 'gcj02' },
    destination: { regionCode: '330108', addressText: '滨江星光大道', lat: 30.21, lng: 120.21, crs: 'gcj02' },
    startsAt: now + 3600000, endsAt: now + 7200000, seatCount: 1,
  }, hangzhouRules({}), now);
  assert.equal(trip.exactOrigin.addressText, '西湖文化广场');
  assert.equal(trip.origin.label, '西湖区');
  const summary = JSON.stringify(rideSummary({ ...trip, role: 'driver', amountCents: 0, travelRef: 'x' }, hangzhouRules({}), now));
  assert.ok(!summary.includes('西湖文化广场') && !summary.includes('星光大道'));
});

test('司机资质：提交待审、审核通过才可发布，过期下线，证件不进池摘要', async (t) => {
  const { call, enable } = fixture(t).app();
  await call('rides/settings', 'PUT', { enabled: true });
  const empty = await call('rides/qualification');
  assert.equal(empty.carpoolReady, false);
  assert.ok(empty.missing.some((m) => m.includes('驾驶证')));
  const future = new Date(Date.now() + 365 * 86400000).toISOString().slice(0, 10);
  const submitted = await call('rides/qualification', 'PUT', {
    vehicle: { plate: '浙a12345', model: '比亚迪秦PLUS', color: '白色', seats: 5 },
    docs: {
      driverLicense: { number: '330106199001011234', validUntil: future },
      vehicleLicense: { number: '浙A12345', validUntil: future },
      insurance: { issuer: '人保', validUntil: future },
    },
  });
  assert.equal(submitted.vehicle.plate, '浙A12345');
  assert.equal(submitted.docs.find((d) => d.id === 'driverLicense').state, 'pending');
  assert.ok(!JSON.stringify(submitted).includes('330106199001011234'), '号码打码');
  assert.equal(submitted.carpoolReady, false);
  for (const docId of ['driverLicense', 'vehicleLicense', 'insurance']) {
    await call('rides/qualification/review', 'POST', { docId, decision: 'approved' });
  }
  const ready = await call('rides/qualification');
  assert.equal(ready.carpoolReady, true);
  assert.equal(ready.proReady, false, '专业双证未齐');
  // 改动已通过证件回到待审
  const changed = await call('rides/qualification', 'PUT', {
    docs: { insurance: { issuer: '平安', validUntil: future } },
  });
  assert.equal(changed.docs.find((d) => d.id === 'insurance').state, 'pending');
  assert.equal(changed.carpoolReady, false);
});

test('助手代填顺风车表单卡片，缺一口价弹窗补，齐全建草稿且可工具发布', async (t) => {
  const { desk, enable, join } = fixture(t).app();
  await enable();
  const host = desk.assistantHost();
  const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10) + ' 09:00';
  const partial = await executeAssistantTool(host, 'create_ride_draft', {
    role: 'driver', originText: '临平区崇贤街道陆家桥新苑', destinationText: '西湖区西溪泊岸',
    startsAtText: tomorrow,
  });
  assert.equal(partial.formCard.type, 'ride-form');
  assert.equal(partial.formCard.fields.origin.regionCode, '330113');
  assert.equal(partial.formCard.fields.destination.regionCode, '330106');
  assert.deepEqual(partial.formCard.missing, ['一口价']);
  const full = await executeAssistantTool(host, 'create_ride_draft', {
    role: 'driver', originText: '临平区崇贤街道陆家桥新苑', destinationText: '西湖区西溪泊岸',
    startsAtText: tomorrow, seatCount: 3, amountCents: 2500,
  });
  assert.ok(full.formCard.draftId);
  assert.equal(full.formCard.fields.amountCents, 2500);
  await join();
  const published = await executeAssistantTool(host, 'publish_ride', { id: full.formCard.draftId });
  assert.equal(published.status, 'published');
});

test('证件识别：视觉模型优先填充，本地 OCR 兜底抽取，无模型明确降级', async () => {
  const { recognizeQualificationDoc, extractFromOcrText } = await import('../personal-agent/server/modules/rides/ocr.js');
  const image = 'data:image/jpeg;base64,' + Buffer.from('fake-jpeg').toString('base64');
  const vision = await recognizeQualificationDoc({ docId: 'vehicleLicense', image }, {
    callModel: async ({ messages }) => {
      assert.equal(messages[0].content[1].type, 'image');
      return '{"name":"张三","plate":"浙A·12345","model":"比亚迪秦PLUS","color":"白色","seats":5,"validUntil":"2027年6月30日","evil":"x"}';
    },
  });
  assert.equal(vision.source, 'vision');
  assert.deepEqual(vision.fields, { name: '张三', plate: '浙A12345', model: '比亚迪秦PLUS', color: '白色', seats: 5, validUntil: '2027-06-30' });
  const local = await recognizeQualificationDoc({ docId: 'driverLicense', image }, {
    callModel: async () => null,
    localOcr: async () => '姓名 张三 证号 330106199001011234 有效期限 2021-01-01 至 2027-01-01 车牌 浙A12345 核定载人数 5',
  });
  assert.equal(local.source, 'local-ocr');
  assert.equal(local.fields.name, '张三');
  assert.equal(local.fields.validUntil, '2027-01-01');
  const none = await recognizeQualificationDoc({ docId: 'insurance', image }, {
    callModel: async () => { throw new Error('模型不支持图片'); }, localOcr: async () => null,
  });
  assert.equal(none.recognized, false);
  assert.match(none.note, /手动填写/);
  assert.equal(extractFromOcrText('浙B67890').plate, '浙B67890');
  await assert.rejects(recognizeQualificationDoc({ docId: 'x', image }, {}), /证件类型/);
});
