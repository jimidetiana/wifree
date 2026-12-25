import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { appendShopOrder, buildShopHtml, normalizeShop } from '../personal-agent/server/modules/shop/index.js';
import {
  buildDeliveryJudgeBody, buildShopOrderBody, checkoutPoint, createOrderIdempotencyKey,
  emptyCheckout, numberOrNull, prefillCheckout, updateCheckoutAddress,
} from '../personal-agent/client/modules/shop/checkout.js';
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
  return { call, request, store, desk };
}

test('shop is off by default, opens via wizard fields, closes without losing data', async (t) => {
  const { call } = app(t);
  assert.equal((await call('shop')).enabled, false);
  await call('shop/page', { status: 409 });
  await call('shop', { method: 'PUT', body: { enabled: true, name: '阿张铺' }, status: 400 });
  const opened = await call('shop', { method: 'PUT', body: {
    enabled: true, name: '阿张维修铺', category: '家电维修', intro: '上门维修',
    contactType: 'email', contactValue: 'shop@example.com', paymentNote: '联系后邮箱发收款链接',
  } });
  assert.equal(opened.enabled, true);
  const closed = await call('shop', { method: 'PUT', body: { ...opened, enabled: false } });
  assert.equal(closed.enabled, false);
  assert.equal(closed.name, '阿张维修铺');
});

test('shop page lists only products with pool id, escapes content, no external resources', async (t) => {
  const { call } = app(t);
  await call('shop', { method: 'PUT', body: {
    enabled: true, name: '<script>x</script>铺', contactType: 'email', contactValue: 'a@b.com',
  } });
  await call('personal/products', { method: 'POST', status: 201, body: {
    title: '二手路由器', status: 'available', details: { priceCents: 9900, stock: 2 },
  } });
  const page = await call('shop/page');
  assert.match(page.html, /&lt;script&gt;/);
  assert.ok(!page.html.includes('<script>'));
  assert.match(page.html, /二手路由器/);
  assert.match(page.html, /¥99\.00/);
  assert.ok(!/<[^>]+\ssrc=/i.test(page.html));
  assert.match(page.filename, /^wifree-shop-\d{4}-\d{2}-\d{2}\.html$/);
  const direct = buildShopHtml({
    shop: normalizeShop({ enabled: true, name: '铺', contactType: 'email', contactValue: 'a@b.com' }),
    items: [
      { kind: 'products', title: '可乐', details: {}, publicationTaskId: 'pub-9' },
      { kind: 'services', title: '上门保洁', details: {} },
      { kind: 'skills', title: '修电脑', details: {} },
    ],
  });
  assert.match(direct, /池子发布 ID：pub-9/);
  assert.ok(!direct.includes('上门保洁') && !direct.includes('修电脑'), '服务与特长不进商店');
});

test('shop copy suggestion interface returns editable template', async (t) => {
  const { call } = app(t);
  const result = await call('shop/copy', { method: 'POST', body: { title: '上门维修', category: '家电', kind: 'services' } });
  assert.equal(result.source, 'template');
  assert.match(result.summary, /上门维修/);
});

async function openShopWithGoods(call) {
  await call('shop', { method: 'PUT', body: {
    enabled: true, name: '阿张小吃', contactType: 'email', contactValue: 'shop@example.com',
    paymentNote: '确认订单后邮箱发收款链接',
    delivery: {
      center: { lat: 30.2596, lng: 120.1303, crs: 'gcj02', addressText: '幸福小区东门' },
      tiers: [{ maxKm: 3, feeCents: 0 }, { maxKm: 5, feeCents: 500 }],
    },
  } });
  const dumplings = await call('personal/products', { method: 'POST', status: 201, body: {
    title: '手工水饺', status: 'available', details: { priceCents: 2000, stock: 3 },
  } });
  const repair = await call('personal/services', { method: 'POST', status: 201, body: {
    title: '上门维修', status: 'available', details: { priceCents: 8000, unit: '次' },
  } });
  return { dumplings, repair };
}

test('online order: cart, delivery fee by tier, stock deducted, owner confirms/completes', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  // 买家坐标约 1 公里内（GCJ-02），命中免配送费档。
  const order = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 2 }],
    customer: { name: '李四', contact: '13800000000' },
    fulfillment: 'delivery', addressText: '幸福小区 3 栋 501',
    point: { lat: 30.265, lng: 120.135, crs: 'gcj02' }, note: '少辣',
  } });
  assert.equal(order.status, 'pending');
  assert.equal(order.knownGoodsCents, 4000);
  assert.equal(order.delivery.status, 'calculated');
  assert.equal(order.delivery.feeCents, 0);
  assert.equal(order.totalCents, 4000);
  assert.equal(order.paymentStatus, 'unpaid');
  assert.equal(order.addressText, '幸福小区 3 栋 501');
  const products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 1);
  const listed = await call('shop/orders');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].code, order.code);
  const confirmed = await call('shop/orders/' + order.id, { method: 'PATCH', body: { status: 'confirmed' } });
  assert.equal(confirmed.status, 'confirmed');
  const completed = await call('shop/orders/' + order.id, { method: 'PATCH', body: { status: 'completed' } });
  assert.equal(completed.status, 'completed');
  await call('shop/orders/' + order.id, { method: 'PATCH', body: { status: 'cancelled' }, status: 409 });
});

test('online order validation: closed shop, sold out, missing fields, out of range', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const base = {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '王五', contact: 'wang@example.com' },
    fulfillment: 'delivery', addressText: '某小区 1 号',
  };
  await call('shop/orders', { method: 'POST', status: 400, body: { ...base, customer: { name: '', contact: 'x' } } });
  await call('shop/orders', { method: 'POST', status: 400, body: { ...base, addressText: '' } });
  await call('shop/orders', { method: 'POST', status: 409, body: {
    ...base, items: [{ kind: 'products', itemId: dumplings.id, quantity: 4 }],
  } });
  // 约 20 公里外，超出 5 公里配送范围。
  await call('shop/orders', { method: 'POST', status: 400, body: {
    ...base, point: { lat: 30.44, lng: 120.13, crs: 'gcj02' },
  } });
  const shop = await call('shop');
  await call('shop', { method: 'PUT', body: { ...shop, enabled: false } });
  await call('shop/orders', { method: 'POST', status: 409, body: base });
  assert.equal((await call('shop/orders')).length, 0);
});

test('online order rejects non-product kinds (services/skills and mixed orders)', async (t) => {
  const { call } = app(t);
  const { dumplings, repair } = await openShopWithGoods(call);
  const skill = await call('personal/skills', { method: 'POST', status: 201, body: {
    title: '修电脑', status: 'proficient', details: { priceCents: 5000 },
  } });
  const base = {
    customer: { name: '赵六', contact: 'zhao@example.com' },
    fulfillment: 'delivery', addressText: '和平路 88 号',
  };
  // 混合订单（商品+服务）拒绝，不落单不扣库存
  const mixedErr = await call('shop/orders', { method: 'POST', status: 400, body: {
    ...base,
    items: [
      { kind: 'products', itemId: dumplings.id, quantity: 2 },
      { kind: 'services', itemId: repair.id, quantity: 1 },
    ],
  } });
  assert.match(mixedErr.error, /商品|products/);
  // 纯服务、纯特长订单同样拒绝
  const svcErr = await call('shop/orders', { method: 'POST', status: 400, body: {
    ...base, items: [{ kind: 'services', itemId: repair.id, quantity: 1 }],
  } });
  assert.match(svcErr.error, /商品|products/);
  const skillErr = await call('shop/orders', { method: 'POST', status: 400, body: {
    ...base, items: [{ kind: 'skills', itemId: skill.id, quantity: 1 }],
  } });
  assert.match(skillErr.error, /商品|products/);
  assert.equal((await call('shop/orders')).length, 0);
  const products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 3);
});

test('online order: pure product with no coordinates means fee pending manual; cancel restores stock', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const order = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 3 }],
    customer: { name: '赵六', contact: 'zhao@example.com' },
    fulfillment: 'delivery', addressText: '和平路 88 号',
  } });
  assert.equal(order.delivery.status, 'pending_manual');
  assert.equal(order.delivery.feeCents, null);
  assert.equal(order.totalCents, null);
  assert.equal(order.knownGoodsCents, 6000);
  let products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 0);
  const cancelled = await call('shop/orders/' + order.id, { method: 'PATCH', body: { status: 'cancelled' } });
  assert.equal(cancelled.status, 'cancelled');
  products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 3);
  await call('shop/orders/' + order.id, { method: 'PATCH', body: { status: 'confirmed' }, status: 409 });
  await call('shop/orders/nope', { method: 'PATCH', body: { status: 'confirmed' }, status: 404 });
});

test('checkout prefill with numeric address coordinates does not crash and clears coords on address edit', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  // 常用地址经服务端保存后 lat/lng 为数字类型
  const savedAddr = await call('addresses', { method: 'POST', status: 201, body: {
    label: '家', addressText: '幸福小区 3 栋 501', lat: 30.265, lng: 120.135, crs: 'gcj02',
  } });
  assert.equal(typeof savedAddr.lat, 'number');
  assert.equal(typeof savedAddr.lng, 'number');

  const prefilled = prefillCheckout(
    emptyCheckout(),
    { displayName: '张三', phone: '13800000000' },
    [savedAddr],
  );
  assert.equal(prefilled.lat, 30.265);
  assert.equal(prefilled.lng, 120.135);
  assert.deepEqual(checkoutPoint(prefilled), { lat: 30.265, lng: 120.135, crs: 'gcj02' });

  // 配送费试算与下单输入路径（数字坐标不触发 .trim() 崩溃）
  const judgeBody = buildDeliveryJudgeBody(prefilled);
  assert.deepEqual(judgeBody, { buyerPoint: { lat: 30.265, lng: 120.135, crs: 'gcj02' } });
  const judge = await call('shop/delivery-judge', { method: 'POST', body: judgeBody });
  assert.equal(judge.decision, 'accept');
  assert.equal(judge.feeCents, 0);

  const orderBody = buildShopOrderBody(prefilled, [{ item: dumplings, quantity: 1 }]);
  assert.deepEqual(orderBody.point, { lat: 30.265, lng: 120.135, crs: 'gcj02' });
  const order = await call('shop/orders', { method: 'POST', status: 201, body: orderBody });
  assert.equal(order.delivery.status, 'calculated');
  assert.equal(order.delivery.feeCents, 0);

  // 修改收货地址文字时清除旧坐标，配送费请求退回按新地址判定
  const edited = updateCheckoutAddress(prefilled, '文三路 99 号');
  assert.equal(edited.addressText, '文三路 99 号');
  assert.equal(edited.lat, null);
  assert.equal(edited.lng, null);
  assert.equal(checkoutPoint(edited), null);
  assert.deepEqual(buildDeliveryJudgeBody(edited), { addressText: '文三路 99 号' });
  assert.equal(buildShopOrderBody(edited, [{ item: dumplings, quantity: 1 }]).point, null);

  // numberOrNull 边界值（含 0 与空串/非法值）
  assert.equal(numberOrNull(0), 0);
  assert.equal(numberOrNull('0'), 0);
  assert.equal(numberOrNull(' 30.5 '), 30.5);
  assert.equal(numberOrNull(''), null);
  assert.equal(numberOrNull('   '), null);
  assert.equal(numberOrNull(null), null);
  assert.equal(numberOrNull('abc'), null);
});

test('online order: pickup has no delivery fee and needs no address', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const order = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '钱七', contact: '13900000000' },
    fulfillment: 'pickup',
  } });
  assert.equal(order.delivery.status, 'pickup');
  assert.equal(order.delivery.feeCents, 0);
  assert.equal(order.totalCents, 2000);
});

test('product detail: cost/invoice/batch/standard stored, validated, kept local', async (t) => {
  const { call } = app(t);
  const productInfo = {
    spec: '280g/瓶', netContent: '280g', ingredients: '辣椒、菜籽油、盐',
    storage: '阴凉干燥处', afterSales: '破损包赔', origin: '四川成都',
    producer: '示例食品有限公司', producerLicense: 'SC12345678901234',
    cost: { parts: [
      { label: '进货价', cents: 800 }, { label: '运费分摊', cents: 80 }, { label: '包装', cents: 70 },
    ] },
    invoice: { number: 'INV-001', issuedOn: '2026-12-01', seller: '示例食品有限公司', amountCents: 475000 },
    batches: [{ batchNo: '20261201A', producedOn: '2026-12-01', shelfLifeDays: 365, quantity: 500 }],
    standard: { code: 'GB/T 20293-2006', name: '油辣椒', grade: '一级', meaning: '规定油辣椒的感官与理化指标。' },
    certifications: [{ name: '质检报告', issuer: '示例检测中心', reportNo: 'QC-1' }],
  };
  const created = await call('personal/products', { method: 'POST', status: 201, body: {
    title: '手工辣椒酱', category: '食品', status: 'available',
    details: { priceCents: 1800, stock: 18, productInfo },
  } });
  // 成本价由构成明细合计得出
  assert.equal(created.details.productInfo.cost.totalCents, 950);
  assert.equal(created.details.productInfo.invoice.number, 'INV-001');
  assert.equal(created.details.productInfo.batches[0].producedOn, '2026-12-01');
  const listed = await call('personal/products');
  assert.equal(listed[0].details.productInfo.standard.code, 'GB/T 20293-2006');

  // 校验：成本价与明细合计不一致、坏日期、坏链接都拒绝
  await call('personal/products', { method: 'POST', status: 400, body: {
    title: 'x', status: 'available',
    details: { productInfo: { cost: { totalCents: 1, parts: [{ label: '进货价', cents: 800 }] } } },
  } });
  await call('personal/products', { method: 'POST', status: 400, body: {
    title: 'x', status: 'available',
    details: { productInfo: { batches: [{ producedOn: '2026-13-01' }] } },
  } });
  await call('personal/products', { method: 'POST', status: 400, body: {
    title: 'x', status: 'available',
    details: { productInfo: { invoice: { imageUrl: 'javascript:alert(1)' } } },
  } });
  // 非商品不带 productInfo
  const skill = await call('personal/skills', { method: 'POST', status: 201, body: {
    title: '修电脑', status: 'proficient', details: { productInfo },
  } });
  assert.equal(skill.details.productInfo, undefined);
});

test('free payment: QR config stored, claim paid, owner confirms, states separate', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  // 店家配置收款码（链接 + 上传 data URL）与收款人；坏链接拒绝
  const shop = await call('shop');
  const saved = await call('shop', { method: 'PUT', body: { ...shop, payment: {
    wechatQr: 'https://example.com/wechat-qr.png',
    alipayQr: 'data:image/png;base64,iVBORw0KGgo=',
    payeeName: '张三',
  } } });
  assert.equal(saved.payment.payeeName, '张三');
  assert.match(saved.payment.wechatQr, /wechat-qr/);
  await call('shop', { method: 'PUT', status: 400, body: { ...saved, payment: { wechatQr: 'javascript:alert(1)' } } });

  const order = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '李四', contact: '13800000000' }, fulfillment: 'pickup',
  } });
  assert.equal(order.paymentStatus, 'unpaid');
  // 店家直接确认收款（顾客没点已付也行），订单状态不受影响
  const paidDirect = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '王五', contact: '13900000000' }, fulfillment: 'pickup',
  } });
  const confirmedPay = await call('shop/orders/' + paidDirect.id,
    { method: 'PATCH', body: { paymentStatus: 'paid' } });
  assert.equal(confirmedPay.paymentStatus, 'paid');
  assert.equal(confirmedPay.status, 'pending');
  assert.ok(confirmedPay.paidAt > 0);
  // 已收款不能取消、不能重复确认
  await call('shop/orders/' + paidDirect.id, { method: 'PATCH', body: { status: 'cancelled' }, status: 409 });
  await call('shop/orders/' + paidDirect.id, { method: 'PATCH', body: { paymentStatus: 'paid' }, status: 409 });

  // 顾客称已付 → 店家确认已收款
  const claimed = await call('shop/orders/' + order.id,
    { method: 'PATCH', body: { paymentStatus: 'claimed_paid' } });
  assert.equal(claimed.paymentStatus, 'claimed_paid');
  assert.ok(claimed.claimedPaidAt > 0);
  await call('shop/orders/' + order.id, { method: 'PATCH', body: { paymentStatus: 'claimed_paid' }, status: 409 });
  const paid = await call('shop/orders/' + order.id, { method: 'PATCH', body: { paymentStatus: 'paid' } });
  assert.equal(paid.paymentStatus, 'paid');

  // 金额待确认（无坐标配送）不能称已付；未收款可取消，取消后不能付款
  const pendingAmount = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '赵六', contact: 'zhao@example.com' },
    fulfillment: 'delivery', addressText: '和平路 88 号',
  } });
  assert.equal(pendingAmount.totalCents, null);
  await call('shop/orders/' + pendingAmount.id,
    { method: 'PATCH', body: { paymentStatus: 'claimed_paid' }, status: 409 });
  const cancelled = await call('shop/orders/' + pendingAmount.id,
    { method: 'PATCH', body: { status: 'cancelled' } });
  assert.equal(cancelled.paymentStatus, 'unpaid');
  await call('shop/orders/' + pendingAmount.id,
    { method: 'PATCH', body: { paymentStatus: 'claimed_paid' }, status: 409 });
});

test('appendShopOrder never evicts unfinished orders; only terminal orders over 500 are evicted', () => {
  const oldestPending = { id: 'pending-oldest', status: 'pending', createdAt: 1 };
  const oldestConfirmed = { id: 'confirmed-oldest', status: 'confirmed', createdAt: 2 };
  const oldestCompleted = { id: 'completed-oldest', status: 'completed', createdAt: 3 };
  // 构造 499 笔较新的终态订单 + 1 笔最老终态订单（共 500 笔终态）+ 2 笔最老未完成订单
  const existing = [];
  for (let i = 0; i < 499; i++) {
    existing.push({ id: 'term-' + i, status: i % 2 === 0 ? 'completed' : 'cancelled', createdAt: 1000 - i });
  }
  existing.push(oldestCompleted, oldestConfirmed, oldestPending);

  // 第 501 笔为未完成订单：总数为 503，所有未完成订单与 500 笔终态均保留
  const afterPending = appendShopOrder(existing, { id: 'pending-new', status: 'pending', createdAt: 2000 });
  assert.equal(afterPending.length, 503);
  assert.ok(afterPending.some((o) => o.id === 'pending-oldest'));
  assert.ok(afterPending.some((o) => o.id === 'confirmed-oldest'));
  assert.ok(afterPending.some((o) => o.id === 'completed-oldest'));

  // 再追加一笔终态订单（终态达到 501）：只淘汰最老终态 completed-oldest，未完成订单仍保留
  const afterTerminal = appendShopOrder(afterPending, { id: 'completed-new', status: 'completed', createdAt: 3000 });
  assert.equal(afterTerminal.length, 503);
  assert.ok(afterTerminal.some((o) => o.id === 'pending-oldest'), '最老 pending 永不淘汰');
  assert.ok(afterTerminal.some((o) => o.id === 'confirmed-oldest'), '最老 confirmed 永不淘汰');
  assert.ok(!afterTerminal.some((o) => o.id === 'completed-oldest'), '超限最老终态订单被淘汰');

  // 全部 501 笔均为未完成订单时全部保留
  let allPending = [];
  for (let i = 0; i < 501; i++) {
    allPending = appendShopOrder(allPending, { id: 'p-' + i, status: 'pending', createdAt: i });
  }
  assert.equal(allPending.length, 501);
  assert.ok(allPending.some((o) => o.id === 'p-0'));
});

test('order idempotency: duplicate idempotencyKey returns original order and deducts stock once', async (t) => {
  const { call } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const key = createOrderIdempotencyKey();
  assert.ok(typeof key === 'string' && key.length > 0);
  const body = buildShopOrderBody(
    { ...emptyCheckout(), name: '李四', contact: '13800000000', fulfillment: 'pickup' },
    [{ item: dumplings, quantity: 2 }],
    key,
  );
  assert.equal(body.idempotencyKey, key);

  const first = await call('shop/orders', { method: 'POST', status: 201, body });
  const second = await call('shop/orders', { method: 'POST', status: 201, body });
  assert.equal(second.id, first.id);
  assert.equal(second.idempotencyKey, key);
  assert.equal((await call('shop/orders')).length, 1);
  const products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 1);

  // 并发提交同一幂等键也只成一单、库存只扣一次
  const key2 = 'concurrent-key-1';
  const body2 = {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
    customer: { name: '王五', contact: '13900000000' },
    fulfillment: 'pickup',
    idempotencyKey: key2,
  };
  const [r1, r2, r3] = await Promise.all([
    call('shop/orders', { method: 'POST', status: 201, body: body2 }),
    call('shop/orders', { method: 'POST', status: 201, body: body2 }),
    call('shop/orders', { method: 'POST', status: 201, body: body2 }),
  ]);
  assert.equal(r1.id, r2.id);
  assert.equal(r2.id, r3.id);
  assert.equal((await call('shop/orders')).length, 2);
  const productsAfter = await call('personal/products');
  assert.equal(productsAfter.find((item) => item.id === dumplings.id).details.stock, 0);
});

test('order atomicity: mid-transaction failure rolls back both stock and orders', async (t) => {
  const { call, store, desk } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const buns = await call('personal/products', { method: 'POST', status: 201, body: {
    title: '鲜肉包', status: 'available', details: { priceCents: 1000, stock: 1 },
  } });

  // 1) 多商品订单第二项库存不足：第一项库存不扣、不落单
  await call('shop/orders', { method: 'POST', status: 409, body: {
    items: [
      { kind: 'products', itemId: dumplings.id, quantity: 2 },
      { kind: 'products', itemId: buns.id, quantity: 2 },
    ],
    customer: { name: '张三', contact: '13800000000' },
    fulfillment: 'pickup',
  } });
  let products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 3);
  assert.equal(products.find((item) => item.id === buns.id).details.stock, 1);
  assert.equal((await call('shop/orders')).length, 0);

  // 2) 注入保存订单失败（已执行完扣库存后抛出）：事务回滚，两项商品库存均恢复
  const originalSaveAppSetting = store.saveAppSetting.bind(store);
  store.saveAppSetting = (key, value) => {
    if (key === 'shopOrders') throw new Error('simulated disk full');
    return originalSaveAppSetting(key, value);
  };
  await assert.rejects(
    () => desk.placeShopOrder({
      items: [
        { kind: 'products', itemId: dumplings.id, quantity: 2 },
        { kind: 'products', itemId: buns.id, quantity: 1 },
      ],
      customer: { name: '张三', contact: '13800000000' },
      fulfillment: 'pickup',
    }),
    /simulated disk full/,
  );
  store.saveAppSetting = originalSaveAppSetting;
  products = await call('personal/products');
  assert.equal(products.find((item) => item.id === dumplings.id).details.stock, 3);
  assert.equal(products.find((item) => item.id === buns.id).details.stock, 1);
  assert.equal((await call('shop/orders')).length, 0);

  // 3) 取消中途保存失败：回补库存也回滚，订单仍为 pending
  const created = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 2 }],
    customer: { name: '张三', contact: '13800000000' },
    fulfillment: 'pickup',
  } });
  assert.equal((await call('personal/products')).find((item) => item.id === dumplings.id).details.stock, 1);
  store.saveAppSetting = (key, value) => {
    if (key === 'shopOrders') throw new Error('simulated cancel write failure');
    return originalSaveAppSetting(key, value);
  };
  assert.throws(
    () => desk.updateShopOrder(created.id, { status: 'cancelled' }),
    /simulated cancel write failure/,
  );
  store.saveAppSetting = originalSaveAppSetting;
  assert.equal((await call('personal/products')).find((item) => item.id === dumplings.id).details.stock, 1);
  assert.equal((await call('shop/orders'))[0].status, 'pending');

  // 4) paymentStatus + status 非法组合变更（确认收款同时取消）不留半成品状态
  await call('shop/orders/' + created.id, {
    method: 'PATCH', status: 409, body: { paymentStatus: 'paid', status: 'cancelled' },
  });
  const afterInvalidCombo = (await call('shop/orders')).find((o) => o.id === created.id);
  assert.equal(afterInvalidCombo.paymentStatus, 'unpaid');
  assert.equal(afterInvalidCombo.status, 'pending');
});

test('cancel restores stock only once; duplicate cancel and cancel/complete race are safe', async (t) => {
  const { call, request } = app(t);
  const { dumplings } = await openShopWithGoods(call);
  const order1 = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 2 }],
    customer: { name: '甲', contact: '13800000001' },
    fulfillment: 'pickup',
  } });
  assert.equal((await call('personal/products')).find((item) => item.id === dumplings.id).details.stock, 1);

  // 重复取消：第一次回补，第二次 409 且不再回补
  await call('shop/orders/' + order1.id, { method: 'PATCH', body: { status: 'cancelled' } });
  await call('shop/orders/' + order1.id, { method: 'PATCH', body: { status: 'cancelled' }, status: 409 });
  assert.equal((await call('personal/products')).find((item) => item.id === dumplings.id).details.stock, 3);

  // 取消与完成竞态：只有一个成功，库存回补与胜出状态严格一致
  const order2 = await call('shop/orders', { method: 'POST', status: 201, body: {
    items: [{ kind: 'products', itemId: dumplings.id, quantity: 2 }],
    customer: { name: '乙', contact: '13800000002' },
    fulfillment: 'pickup',
  } });
  await call('shop/orders/' + order2.id, { method: 'PATCH', body: { status: 'confirmed' } });
  const [resCancel, resComplete] = await Promise.all([
    request('http://127.0.0.1:4173/api/shop/orders/' + order2.id, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'cancelled' }),
    }),
    request('http://127.0.0.1:4173/api/shop/orders/' + order2.id, {
      method: 'PATCH', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ status: 'completed' }),
    }),
  ]);
  const statuses = [resCancel.status, resComplete.status].sort((a, b) => a - b);
  assert.deepEqual(statuses, [200, 409]);
  const finalOrder = (await call('shop/orders')).find((o) => o.id === order2.id);
  const finalStock = (await call('personal/products')).find((item) => item.id === dumplings.id).details.stock;
  assert.equal(finalStock, finalOrder.status === 'cancelled' ? 3 : 1);
});

test('concurrent orders for same product never oversell stock', async (t) => {
  const { call, request } = app(t);
  const { dumplings } = await openShopWithGoods(call); // stock = 3

  const responses = await Promise.all(Array.from({ length: 5 }, (_, i) =>
    request('http://127.0.0.1:4173/api/shop/orders', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'products', itemId: dumplings.id, quantity: 1 }],
        customer: { name: '顾客' + i, contact: '1380000000' + i },
        fulfillment: 'pickup',
      }),
    })));
  const succeeded = responses.filter((r) => r.status === 201);
  const rejected = responses.filter((r) => r.status === 409);
  assert.equal(succeeded.length, 3);
  assert.equal(rejected.length, 2);
  assert.equal((await call('shop/orders')).length, 3);
  assert.equal((await call('personal/products')).find((item) => item.id === dumplings.id).details.stock, 0);
});
