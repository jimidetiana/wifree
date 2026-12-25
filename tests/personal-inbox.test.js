import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { generateAgentIdentity, signAgentMessage } from '@wifree/shared/agent-message.js';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { defaultOutboxPath, readOutbox } from '../personal-agent/server/modules/reconcile/index.js';
import { buildShowcaseHtml, escapeHtml } from '../personal-agent/server/modules/showcase/index.js';
import { classifyReconcile } from '../personal-agent/server/modules/reconcile/index.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const host = 'http://127.0.0.1:4173';

function app(t, { env = {}, outboxPath, desiredStatePath, exchange } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, {
    env,
    desiredStatePath: desiredStatePath ?? tempDesiredStatePath(t),
    exchange,
  });
  const server = createHttpServer(desk, {
    outboxPath,
    agentEndpoint: { enabled: () => desk.agentEndpointEnabled() },
  });
  const request = jsonRequest(server);
  t.after(() => store.close());

  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await request(host + '/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path);
    return response.json();
  }

  return { store, desk, request, call };
}

test('agent endpoint toggles locally, queues signed messages and marks them read', async (t) => {
  const { call, request } = app(t);

  const initial = await call('agent-endpoint');
  assert.equal(initial.enabled, false);
  assert.equal(initial.forced, false);
  assert.equal(initial.immediate, true);
  assert.match(initial.address, /\/agent$/);
  assert.ok(initial.publicKey);

  const enabled = await call('agent-endpoint', { method: 'PUT', body: { enabled: true } });
  assert.equal(enabled.enabled, true);

  const identity = generateAgentIdentity();
  const message = signAgentMessage({
    type: 'negotiate', publicationId: 'pub-1', senderName: '对方智能体',
    content: { text: '周六上午可以吗' }, privateKey: identity.privateKey,
  });
  const posted = await request('http://agent.example.com/agent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(message),
  });
  assert.equal(posted.status, 202);
  assert.equal((await posted.json()).queued, true);

  const inbox = await call('agent-inbox');
  assert.equal(inbox.messages.length, 1);
  assert.equal(inbox.messages[0].senderName, '对方智能体');
  assert.equal(inbox.messages[0].status, 'unread');
  assert.equal(inbox.messages[0].readAt, null);
  assert.equal(inbox.unread, 1);
  assert.deepEqual(inbox.messages[0].content, { text: '周六上午可以吗' });

  const read = await call('agent-inbox/' + message.id + '/read', { method: 'POST', body: {} });
  assert.equal(read.unread, 0);
  assert.equal(read.message.status, 'read');
  assert.ok(read.message.readAt);
  assert.equal((await call('agent-inbox')).messages[0].readAt, read.message.readAt);

  // 收件箱 API 仍限本机，不随 /agent 对外开放。
  const foreign = await request('http://foreign.test/api/agent-inbox');
  assert.equal(foreign.status, 403);

  await call('agent-endpoint', { method: 'PUT', body: { enabled: 'yes' }, status: 400 });
});

test('environment variable forces the agent endpoint on and blocks disabling', async (t) => {
  const { call } = app(t, { env: { AGENT_DESK_AGENT_ENDPOINT: '1' } });
  const info = await call('agent-endpoint');
  assert.equal(info.enabled, true);
  assert.equal(info.forced, true);
  await call('agent-endpoint', { method: 'PUT', body: { enabled: false }, status: 409 });
  assert.equal((await call('agent-endpoint')).enabled, true);
});

test('showcase HTML escapes user content and contains no external resources', async (t) => {
  const { call } = app(t);
  const malicious = '<script>alert("x")</script>';
  await call('personal/needs', {
    method: 'POST',
    body: { title: malicious, category: '"><img src=x onerror=alert(1)>', description: '第一行\n第二行' },
    status: 201,
  });

  const contact = '"><img src=x onerror=alert(2)>';
  const showcase = await call('showcase?contact=' + encodeURIComponent(contact));
  assert.match(showcase.html, /&lt;script&gt;/);
  assert.ok(!showcase.html.includes('<script>'));
  assert.ok(!showcase.html.includes('<img'));
  assert.match(showcase.html, /&quot;&gt;&lt;img/);
  assert.match(showcase.filename, /^wifree-showcase-\d{4}-\d{2}-\d{2}\.html$/);
  assert.equal(showcase.counts.needs, 1);
  assert.ok(!/<link\b/i.test(showcase.html));
  // 转义后的文本里可能出现 " src=" 字样，断言的是不存在真正的带 src 属性的标签。
  assert.ok(!/<[^>]+\ssrc=/i.test(showcase.html));

  const direct = buildShowcaseHtml({
    items: [{ kind: 'products', title: '<b>商品</b>', category: '', description: '', status: 'available', details: {} }],
    contact: 'http://example.com/?q=<script>',
  });
  assert.ok(direct.includes('&lt;b&gt;商品&lt;/b&gt;'));
  assert.ok(!direct.includes('<script>'));
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;');
});

test('outbox reads a fixed configured path, ignores request paths and handles missing files', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-outbox-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pool-outbox.jsonl');
  const item = {
    kind: 'email', status: 'queued', to: 'a@example.com', subject: '[WiFree] 确认',
    body: '{"type":"confirm"}\n已接收', createdAt: '2026-12-15T01:00:00.000Z',
    note: '真实 SMTP 未接：已落本地发件队列，未发送。', secret: 'should-not-leak',
  };
  writeFileSync(file, JSON.stringify(item) + '\nnot-json\n' + JSON.stringify({ ...item, subject: '第二封' }) + '\n');

  const { call } = app(t, { outboxPath: file });
  const result = await call('pool-outbox?path=' + encodeURIComponent('/etc/passwd'));
  assert.equal(result.exists, true);
  assert.equal(result.path, file);
  assert.equal(result.items.length, 2);
  assert.equal(result.items[0].subject, '第二封');
  assert.equal(result.items[0].secret, undefined);
  assert.equal(result.malformed, 1);

  const direct = readOutbox(file);
  assert.equal(direct.items.length, 2);
  assert.equal(direct.items[1].to, 'a@example.com');

  // 路径只认服务端配置：换一个不存在的配置路径，API 应返回空而不报错。
  const missingApp = app(t, { outboxPath: join(dir, 'missing.jsonl') });
  const missing = await missingApp.call('pool-outbox');
  assert.equal(missing.exists, false);
  assert.deepEqual(missing.items, []);

  assert.match(defaultOutboxPath({ WIFREE_WATCH_OUTBOX: '/tmp/custom.jsonl' }), /custom\.jsonl$/);
  assert.match(defaultOutboxPath({}), /\.wifree\/pool-outbox\.jsonl$/);
});

test('outbox route returns friendly empty state for a missing configured file', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-outbox-empty-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { call } = app(t, { outboxPath: join(dir, 'nope.jsonl') });
  const result = await call('pool-outbox');
  assert.equal(result.exists, false);
  assert.deepEqual(result.items, []);
});

test('reconcile view is read-only, reports connected status and classifies entries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-desired-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const desired = join(dir, 'pool-desired-state.json');
  writeFileSync(desired, JSON.stringify({
    version: 1,
    publications: [
      { localId: 'a', poolId: 'default', publicationId: 'pub-open', solved: true, summary: { title: '已解决但仍开放', kind: 'needs' } },
      { localId: 'b', poolId: 'default', publicationId: 'pub-gone', solved: false, summary: { title: '消失的发布', kind: 'products' } },
      { localId: 'c', poolId: 'default', publicationId: 'pub-live', solved: false, summary: { title: '正常发布', kind: 'services' } },
    ],
    invites: [],
  }));

  const exchange = {
    v2: {
      async myPublications() {
        return { items: [{ id: 'pub-open', status: 'open' }, { id: 'pub-live', status: 'open' }] };
      },
    },
  };
  const { call } = app(t, { desiredStatePath: desired, exchange });
  const result = await call('pool-reconcile');
  assert.equal(result.connected, true);
  const byTitle = new Map(result.entries.map((entry) => [entry.title, entry]));
  assert.equal(byTitle.get('已解决但仍开放').state, 'solved_pending');
  assert.equal(byTitle.get('已解决但仍开放').action, 'withdraw');
  assert.equal(byTitle.get('消失的发布').state, 'missing');
  assert.equal(byTitle.get('消失的发布').poolStatus, 'missing');
  assert.equal(byTitle.get('正常发布').state, 'published');

  const offline = app(t, { desiredStatePath: desired });
  assert.deepEqual((await offline.call('pool-reconcile')).connected, false);
});

test('classified states match the pool reconcile rules', () => {
  assert.deepEqual(classifyReconcile({ solved: true, poolStatus: 'open' }), { state: 'solved_pending', action: 'withdraw' });
  assert.deepEqual(classifyReconcile({ solved: true, poolStatus: 'locked' }), { state: 'solved_pending', action: 'complete' });
  assert.deepEqual(classifyReconcile({ solved: true, poolStatus: 'expired' }), { state: 'solved_done', action: 'none' });
  assert.deepEqual(classifyReconcile({ solved: false, poolStatus: 'open' }), { state: 'published', action: 'none' });
  assert.deepEqual(classifyReconcile({ solved: false, poolStatus: 'withdrawn' }), { state: 'missing', action: 'republish' });
});

test('local solved marker is stored without entering publication details', async (t) => {
  const { call } = app(t);
  const created = await call('personal/needs', {
    method: 'POST', body: { title: '换路由器', details: { budgetCents: 29900 } }, status: 201,
  });
  assert.equal(created.solved, undefined);
  assert.equal(created.details.solved, undefined);

  const solved = await call('personal/needs/' + created.id + '/solved', { method: 'PATCH', body: { solved: true } });
  assert.equal(solved.solved, true);
  assert.equal(solved.details.solved, undefined);
  assert.equal((await call('personal/needs'))[0].solved, true);

  // 编辑其他字段不应丢掉已解决标记。
  const edited = await call('personal/needs/' + created.id, {
    method: 'PUT', body: { title: '换路由器（已买）', details: { budgetCents: 29900 } },
  });
  assert.equal(edited.solved, true);
  assert.equal(edited.details.solved, undefined);

  const reopened = await call('personal/needs/' + created.id + '/solved', { method: 'PATCH', body: { solved: false } });
  assert.equal(reopened.solved, undefined);
  assert.equal((await call('personal/needs'))[0].solved, undefined);

  await call('personal/needs/' + created.id + '/solved', { method: 'PATCH', body: { solved: 'yes' }, status: 400 });
});
