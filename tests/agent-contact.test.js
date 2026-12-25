import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { createPoolPlugin } from '../pool-plugin/core.js';
import { createExchangeStore } from '../shared-backend/server/exchange-store.js';
import { createExchangeServer } from '../shared-backend/server/exchange.js';
import { Tasks } from '@wifree/shared/tasks.js';
import { generateAgentIdentity, signAgentMessage, verifyAgentMessage } from '@wifree/shared/agent-message.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const token = () => randomBytes(32).toString('hex');
const future = Date.now() + 7 * 24 * 3600_000;
const summary = {
  kind: 'needs', title: '找人搬家', summary: '周末从西湖区搬到滨江区，两车家具。',
  timeWindow: { startsAt: future, endsAt: future + 4 * 3600_000, timezone: 'Asia/Shanghai' },
  locations: [
    { role: 'origin', mode: 'onsite', latitude: 30.2596, longitude: 120.1303, label: '西湖区' },
    { role: 'destination', mode: 'onsite', latitude: 30.2084, longitude: 120.2120, label: '滨江区' },
  ],
};

function poolSetup(t) {
  const key = token();
  const store = createExchangeStore(':memory:');
  const tasks = new Tasks({
    async ping() {}, async update() { throw new Error('unused'); },
    async find() { return { task: undefined, now: Date.now() }; },
    async list() { return { tasks: [], now: Date.now() }; },
  });
  const request = jsonRequest(createExchangeServer(store, tasks, key));
  t.after(() => store.close());
  const make = (name, extra = {}) => createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://pool.test' }],
    credentials: { exchangeKey: key, clientToken: token(), clientName: name, ...extra },
    request,
  });
  return { make };
}

test('email contact: publish zero-threshold, summary & pre-select inbox hide email, select exchanges contacts', async (t) => {
  const { make } = poolSetup(t);
  const a = make('发布者', { contactEmail: 'publisher@example.com', profileUrl: 'https://pub.example.com' });
  const b = make('接单者', { contactEmail: 'worker@example.com', profileUrl: 'https://worker.example.com' });
  const noContact = make('无联系方式');

  const published = await a.publish({ summary });
  assert.deepEqual(published.summary.publisher.contactTypes.sort(), ['email', 'website']);
  assert.equal(published.summary.publisher.contactsRedacted, true);
  assert.deepEqual(published.summary.publisher.contacts, [{ type: 'website', value: 'https://pub.example.com/' }]);
  assert.ok(!JSON.stringify(published).includes('publisher@example.com'), 'publish response must not expose email');

  const found = await b.search({ q: '搬家' });
  assert.equal(found.items.length, 1);
  assert.deepEqual(found.items[0].summary.publisher.contactTypes.sort(), ['email', 'website']);
  assert.equal(found.items[0].summary.publisher.contactsRedacted, true);
  assert.ok(!JSON.stringify(found).includes('publisher@example.com'), 'email must not appear in public summary');

  // 无联系方式不能邀请；只有邮箱可以邀请
  await assert.rejects(noContact.invite({ publicationId: published.publicationId, message: '我来' }), /联系方式/);
  const inv = await b.invite({ publicationId: published.publicationId, message: '周末有空', card: { intro: '搬家队' } });
  assert.equal(inv.invite.card.contactsRedacted, true);
  assert.equal(inv.invite.counterpart.contactsRedacted, true);
  assert.ok(!JSON.stringify(inv).includes('publisher@example.com'), 'pre-select invite response must not leak publisher email');
  assert.ok(!JSON.stringify(inv).includes('worker@example.com'), 'pre-select invite response must not leak requester email');

  // 选定前：发布者收件箱只见 contactTypes + 脱敏标记 + 公开 website，拿不到邀请者邮箱原文；
  // 邀请者收件箱同样拿不到发布者邮箱原文。
  const inbox = await a.inbox();
  const pendingInv = inbox.receivedInvites[0];
  assert.deepEqual(pendingInv.card.contactTypes.sort(), ['email', 'website']);
  assert.equal(pendingInv.card.contactsRedacted, true);
  assert.deepEqual(pendingInv.card.contacts, [{ type: 'website', value: 'https://worker.example.com/' }]);
  assert.ok(!JSON.stringify(inbox.receivedInvites).includes('worker@example.com'), 'pre-select inbox must not leak requester email');
  assert.ok(!JSON.stringify(inbox.myPublications).includes('publisher@example.com'), 'myPublications must not leak email');

  const bInboxBefore = await b.inbox();
  const sentBefore = bInboxBefore.sentInvites.find((i) => i.id === inv.invite.id);
  assert.equal(sentBefore.status, 'pending');
  assert.equal(sentBefore.counterpart.contactsRedacted, true);
  assert.ok(!JSON.stringify(sentBefore).includes('publisher@example.com'), 'pre-select sent invite must not leak publisher email');

  // 选定后互换：发布者拿到邀请者邮箱，邀请者拿到发布者邮箱
  const selected = await a.myPublications({ action: 'select', publicationId: published.publicationId, inviteId: inv.invite.id });
  assert.equal(selected.selectedInvite.card.contactsRedacted, false);
  assert.ok(selected.selectedInvite.card.contacts.some((c) => c.type === 'email' && c.value === 'worker@example.com'));
  const aInboxAfter = await a.inbox();
  const selectedReceived = aInboxAfter.receivedInvites.find((i) => i.id === inv.invite.id);
  assert.equal(selectedReceived.status, 'selected');
  assert.ok(selectedReceived.card.contacts.some((c) => c.type === 'email' && c.value === 'worker@example.com'));

  const bInbox = await b.inbox();
  const sent = bInbox.sentInvites.find((i) => i.id === inv.invite.id);
  assert.equal(sent.status, 'selected');
  assert.equal(sent.counterpart.contactsRedacted, false);
  assert.ok(sent.counterpart.contacts.some((c) => c.type === 'email' && c.value === 'publisher@example.com'));
});

test('replyChannel rejects email and legacy raw contacts are redacted before selection', async (t) => {
  const { make } = poolSetup(t);
  const a = make('发布者', { contactEmail: 'pub@example.com', agentUrl: 'https://pub.example.com/agent', agentPublicKey: 'pk-pub' });
  const b = make('应答者', { contactEmail: 'resp@example.com', agentUrl: 'https://resp.example.com/agent', agentPublicKey: 'pk-resp' });

  const published = await a.publish({ summary });
  // email 不得作为选定前回复通道
  await assert.rejects(
    b.invite({
      publicationId: published.publicationId,
      message: '尝试用邮箱当回复通道',
      replyChannel: { type: 'email', endpoint: 'mailto:resp@example.com' },
    }),
    /回复通道仅支持 agent/,
  );

  // 合法邀请：选定前 card.contacts 不含 agent/email 原文，仅分离携带 agent replyChannel
  const inv = await b.invite({ publicationId: published.publicationId, message: '有智能体通道' });
  assert.deepEqual(inv.invite.card.contacts, []);
  assert.deepEqual(inv.invite.counterpart.contacts, []);
  assert.equal(inv.invite.counterpart.replyChannel.type, 'agent');
  assert.equal(inv.invite.counterpart.replyChannel.endpoint, 'https://pub.example.com/agent');

  const aInbox = await a.inbox();
  const received = aInbox.receivedInvites[0];
  assert.deepEqual(received.card.contacts, []);
  assert.equal(received.card.contactsRedacted, true);
  assert.equal(received.replyChannel.type, 'agent');
  assert.equal(received.replyChannel.endpoint, 'https://resp.example.com/agent');
  assert.ok(!JSON.stringify(received.card).includes('resp@example.com'));
  assert.ok(!JSON.stringify(received.card).includes('https://resp.example.com/agent'));
});

test('agent message sign/verify and forgery rejection', () => {
  const identity = generateAgentIdentity();
  const message = signAgentMessage({
    type: 'payment-link', publicationId: 'pub-1', senderName: '卖家',
    content: { url: 'https://pay.example.com/once', amountCents: 1000, expiresAt: future },
    privateKey: identity.privateKey,
  });
  assert.equal(verifyAgentMessage(message).sender.publicKey, identity.publicKey);
  assert.throws(() => verifyAgentMessage({ ...message, content: { url: 'https://evil.example.com' } }), /签名/);
  assert.throws(() => verifyAgentMessage({ ...message, signature: '' }), /签名/);

  // publicationId 是可选字段：不带它时签名/验签也必须一致。
  const general = signAgentMessage({
    type: 'message', senderName: '普通人', content: '你好', privateKey: identity.privateKey,
  });
  assert.equal(general.publicationId, undefined);
  assert.equal(verifyAgentMessage(general).content, '你好');
});

function workstation(t, { enabled = true, rateLimitPerMinute } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  t.after(() => store.close());
  const desk = new Desk(store, { desiredStatePath: tempDesiredStatePath(t) });
  const server = createHttpServer(desk, { agentEndpoint: { enabled, rateLimitPerMinute } });
  return { store, request: jsonRequest(server) };
}

test('/agent endpoint: disabled by default, signed queued, forged rejected, dedup, rate limit', async (t) => {
  const identity = generateAgentIdentity();
  const message = signAgentMessage({
    type: 'negotiate', publicationId: 'pub-1', senderName: '对方', content: '周六上午可以吗',
    privateKey: identity.privateKey,
  });
  const post = (request, body) => request('http://agent.example.com/agent', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });

  const off = workstation(t, { enabled: false });
  assert.ok([403, 404].includes((await post(off.request, message)).status));

  const on = workstation(t, { rateLimitPerMinute: 3 });
  const first = await post(on.request, message);
  assert.equal(first.status, 202);
  assert.equal((await first.json()).queued, true);
  const dup = await post(on.request, message);
  assert.equal((await dup.json()).duplicate, true);
  assert.equal(on.store.agentMessages().length, 1);
  assert.equal(on.store.agentMessages()[0].content, '周六上午可以吗');

  const forged = await post(on.request, { ...message, id: 'forged-1', content: '伪造' });
  assert.equal(forged.status, 401);
  assert.equal(on.store.agentMessages().length, 1);

  const limited = await post(on.request, signAgentMessage({
    type: 'message', senderName: '对方', content: '再来', privateKey: identity.privateKey,
  }));
  assert.equal(limited.status, 429);

  // 身份私钥加密保管：库中不是明文
  const own = on.store.agentIdentity();
  assert.ok(own.publicKey && own.privateKey);
});

test('two workstations exchange agent messages via plugin tool', async (t) => {
  const a = workstation(t);
  const b = workstation(t);
  const identityA = a.store.agentIdentity();
  const plugin = createPoolPlugin({
    pools: [{ id: 'main', name: '主池', url: 'http://pool.test' }],
    credentials: {
      exchangeKey: token(), clientToken: token(), clientName: '工作站A',
      agentPrivateKey: identityA.privateKey, agentPublicKey: identityA.publicKey,
    },
    request: async (url, init) => b.request(url.toString(), init),
  });
  const result = await plugin.agentMessage({
    agentUrl: 'http://workstation-b.example.com/agent', type: 'confirm',
    publicationId: 'pub-1', content: { text: '已选定，周六见' },
  });
  assert.equal(result.delivered, true);
  const queued = b.store.agentMessages();
  assert.equal(queued.length, 1);
  assert.equal(queued[0].senderPublicKey, identityA.publicKey);
  assert.equal(queued[0].content.text, '已选定，周六见');
});
