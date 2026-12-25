import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { normalizePersonalItem, requirePersonalModule } from '@wifree/shared/personal-item.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

test('normalizes module fields and validates monetary amounts, stock, dates and statuses', () => {
  assert.equal(requirePersonalModule('skills').statusLabel, '熟练度');
  assert.throws(() => requirePersonalModule('toString'), { status: 404 });
  assert.deepEqual(normalizePersonalItem('needs', { title: '  路由器  ' }), {
    title: '路由器', category: '', description: '', status: 'pending',
    details: { budgetCents: null, deadline: null },
  });
  assert.deepEqual(normalizePersonalItem('products', {
    title: '样品', status: 'available', details: { priceCents: 0, stock: 0, unit: '无关字段' },
  }).details, { priceCents: 0, stock: 0 });
  assert.deepEqual(normalizePersonalItem('services', {
    title: '上门调试', details: { priceCents: 12050, unit: '  次  ' },
  }).details, { priceCents: 12050, unit: '次' });
  assert.deepEqual(normalizePersonalItem('needs', {
    title: '换路由器', details: { deadline: '2028-02-29' },
  }).details, { budgetCents: null, deadline: '2028-02-29' });
  for (const input of [
    { title: '' }, { title: 'x'.repeat(121) }, { status: 'available' }, { status: 1 },
    { details: [] }, { details: { budgetCents: -1 } }, { details: { budgetCents: 0.5 } },
    { details: { budgetCents: Number.MAX_SAFE_INTEGER + 1 } },
    { details: { deadline: '2026-02-29' } }, { details: { deadline: '2026-99-01' } },
    { details: { deadline: '0000-01-01' } },
  ]) assert.throws(() => normalizePersonalItem('needs', { title: '有效名称', ...input }), { status: 400 });
  assert.throws(() => normalizePersonalItem('products', { title: '样品', details: { stock: '1' } }), /库存/);
  assert.throws(() => normalizePersonalItem('services', { title: '调试', details: { unit: 'x'.repeat(21) } }), /计价单位/);
});

test('lists, creates, edits and deletes records in all four modules through the local API', async (t) => {
  const store = createStore(':memory:', randomBytes(32));
  let now = 100;
  const server = createHttpServer(new Desk(store, { clock: () => now, desiredStatePath: tempDesiredStatePath(t) }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise((done) => server.close(done));
    store.close();
  });

  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await fetch('http://127.0.0.1:' + server.address().port + '/api/' + path, {
      method,
      headers: body == null ? undefined : { 'Content-Type': 'application/json' },
      body: body == null ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  }

  const fixtures = {
    needs: { title: '买路由器', status: 'active', details: { budgetCents: 29900, deadline: '2028-01-01' } },
    skills: { title: '网络管理', status: 'expert', details: {} },
    products: { title: '备用路由器', status: 'available', details: { priceCents: 14950, stock: 0 } },
    services: { title: '网络调试', status: 'available', details: { priceCents: 9900, unit: '次' } },
  };
  assert.deepEqual((await call('state')).personalCounts, {});
  for (const [kind, fixture] of Object.entries(fixtures)) {
    const path = 'personal/' + kind;
    assert.deepEqual(await call(path), []);
    const body = { ...fixture, category: '网络', description: '样例说明\n第二行' };
    const created = await call(path, { method: 'POST', body, status: 201 });
    assert.deepEqual(created, { ...body, kind, id: created.id, createdAt: now, updatedAt: now });

    const recordPath = path + '/' + created.id;
    now += 1;
    const saved = await call(recordPath, { method: 'PUT', body: { ...body, title: '已更新' } });
    assert.equal(saved.createdAt, created.createdAt);
    assert.equal(saved.updatedAt, now);
    assert.equal(saved.title, '已更新');
    assert.deepEqual(await call(path), [saved]);

    const wrongPath = 'personal/' + (kind === 'skills' ? 'needs' : 'skills') + '/' + created.id;
    await call(wrongPath, { method: 'PUT', body: { title: '错误分类' }, status: 404 });
    await call(wrongPath, { method: 'DELETE', status: 404 });
    assert.deepEqual(await call(path), [saved]);
  }
  assert.deepEqual((await call('state')).personalCounts, { needs: 1, skills: 1, products: 1, services: 1 });
  for (const kind of Object.keys(fixtures)) {
    const path = 'personal/' + kind;
    const [record] = await call(path);
    await call(path + '/' + record.id, { method: 'DELETE' });
    await call(path + '/' + record.id, { method: 'PUT', body: fixtures[kind], status: 404 });
    assert.deepEqual(await call(path), []);
  }
  await call('personal/unknown', { status: 404 });
  await call('personal/needs', { method: 'POST', body: { title: '无效预算', details: { budgetCents: -150 } }, status: 400 });
  assert.deepEqual((await call('state')).personalCounts, {});
});

test('adds the new table to an existing SQLite database and keeps records after reopening', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-desk-personal-'));
  const filename = join(directory, 'desk.sqlite');
  const key = randomBytes(32);
  t.after(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });

  const desiredStatePath = join(directory, 'desired-state.json');
  const initial = createStore(filename, key);
  const agent = new Desk(initial, { desiredStatePath }).saveAgent({ name: '已有 Agent' });
  initial.close();
  const oldDatabase = new DatabaseSync(filename);
  oldDatabase.exec('DROP TABLE personal_items');
  oldDatabase.close();

  const upgraded = createStore(filename, key);
  const entry = new Desk(upgraded, { desiredStatePath }).savePersonal('skills', { title: '园艺', status: 'proficient' });
  upgraded.close();

  const reopened = createStore(filename, key);
  try {
    assert.equal(reopened.agent(agent.id).name, agent.name);
    assert.deepEqual(new Desk(reopened, { desiredStatePath }).listPersonal('skills'), [entry]);
  } finally {
    reopened.close();
  }
});

test('keeps an older publication ID after migration and clearing its active publication', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'agent-desk-publication-'));
  const filename = join(directory, 'desk.sqlite');
  const key = randomBytes(32);
  t.after(() => {
    for (const file of readdirSync(directory)) unlinkSync(join(directory, file));
    rmdirSync(directory);
  });

  const desiredStatePath = join(directory, 'desired-state.json');
  const publicationId = 'a'.repeat(64);
  const initial = createStore(filename, key);
  const entry = new Desk(initial, { desiredStatePath }).savePersonal('services', { title: '已发布的服务' });
  initial.finishPersonalPublication(entry, 'available', entry.updatedAt, publicationId);
  initial.close();
  const oldDatabase = new DatabaseSync(filename);
  oldDatabase.exec('ALTER TABLE personal_items DROP COLUMN lastPublicationId');
  oldDatabase.close();

  const upgraded = createStore(filename, key);
  const published = upgraded.personalItem(entry.kind, entry.id);
  assert.equal(published.lastPublicationId, publicationId);
  upgraded.finishPersonalPublication(published, 'draft', published.updatedAt);
  upgraded.close();

  const reopened = createStore(filename, key);
  try {
    const saved = reopened.personalItem(entry.kind, entry.id);
    assert.equal(saved.publicationTaskId, undefined);
    assert.equal(saved.lastPublicationId, publicationId);
    assert.equal(reopened.hasPersonalPublication(publicationId), true);
  } finally {
    reopened.close();
  }
});
