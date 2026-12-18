import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { buildShopHtml, normalizeShop } from '../personal-agent/server/modules/shop/index.js';
import { jsonRequest } from './helpers/json-request.js';

function app(t) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { env: {} });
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
  return { call, request };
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

test('shop page lists products/skills with pool id, escapes content, no external resources', async (t) => {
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
    items: [{ kind: 'skills', title: '修电脑', details: {}, publicationTaskId: 'pub-9' }],
  });
  assert.match(direct, /池子发布 ID：pub-9/);
});

test('shop copy suggestion interface returns editable template', async (t) => {
  const { call } = app(t);
  const result = await call('shop/copy', { method: 'POST', body: { title: '上门维修', category: '家电', kind: 'services' } });
  assert.equal(result.source, 'template');
  assert.match(result.summary, /上门维修/);
});
