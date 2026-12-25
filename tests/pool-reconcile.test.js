import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  buildEmailReply, decideInvite, emptyDesiredState, loadDesiredState, markSolved,
  markTerminal, markWithdrawn, planPublication, reconcileOnce, registerPublication,
  saveDesiredState, shiftedSummary,
} from '../pool-plugin/reconcile.js';
import { createPoolPlugin } from '../pool-plugin/core.js';
import { buildReconcileView, classifyReconcile } from '../personal-agent/server/modules/reconcile/index.js';
import { watchConfigFromEnv } from '../pool-plugin/watch.js';

const future = Date.now() + 7 * 24 * 3600_000;
const summary = {
  kind: 'needs', title: '找人修空调', summary: '西湖区空调清洗检修，周末上门。',
  timeWindow: { startsAt: future, endsAt: future + 4 * 3600_000, timezone: 'Asia/Shanghai' },
  locations: [{ role: 'service', mode: 'online' }],
  publisher: { name: '我', contacts: [{ type: 'email', value: 'me@example.com' }] },
  capacity: { mode: 'single', total: 1 },
};

function fakePlugin(overrides = {}) {
  const calls = [];
  return {
    calls,
    publish: async (args) => { calls.push(['publish', args]); return { publicationId: 'pub-new', summary: args.summary }; },
    myPublications: async (args) => { calls.push(['manage', args]); return {}; },
    agentMessage: async (args) => { calls.push(['agentMessage', args]); return { delivered: true }; },
    budget: () => ({ readOnly: false }),
    ...overrides,
  };
}

test('desired registry: register/markSolved persist, no credentials or contact values', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-desired-'));
  try {
    const path = join(dir, 'desired.json');
    const state = emptyDesiredState();
    const entry = registerPublication(state, { poolId: 'main', publicationId: 'pub-1', summary });
    saveDesiredState(path, state);
    const loaded = loadDesiredState(path);
    assert.equal(loaded.publications[0].publicationId, 'pub-1');
    assert.equal(loaded.publications[0].solved, false);
    const saved = readFileSync(path, 'utf8');
    assert.ok(!saved.includes('me@example.com'), 'registry must not store own contact values');
    assert.ok(!/[0-9a-f]{64}/.test(saved));
    markSolved(loaded, { publicationId: 'pub-1', solved: true });
    assert.equal(loaded.publications[0].solved, true);
    assert.equal(entry.localId, loaded.publications[0].localId);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('planPublication three branches + shiftedSummary', () => {
  const entry = { solved: false, summary };
  assert.equal(planPublication(entry, null).action, 'republish');
  assert.equal(planPublication(entry, { status: 'expired' }).action, 'republish');
  assert.equal(planPublication(entry, { status: 'open' }).action, 'none');
  assert.equal(planPublication(entry, { status: 'locked' }).action, 'none');
  assert.equal(planPublication({ ...entry, solved: true }, { status: 'open' }).action, 'withdraw');
  assert.equal(planPublication({ ...entry, solved: true }, { status: 'locked' }).action, 'complete');
  assert.equal(planPublication({ ...entry, solved: true }, { status: 'withdrawn' }).action, 'none');
  const past = { ...summary, timeWindow: { startsAt: 1000, endsAt: 2000, timezone: 'Asia/Shanghai' } };
  const { summary: shifted, shifted: did } = shiftedSummary(past, 10_000);
  assert.equal(did, true);
  assert.equal(shifted.timeWindow.endsAt - shifted.timeWindow.startsAt, 1000);
  assert.ok(shifted.timeWindow.startsAt > 10_000);
});

test('decideInvite: solved/full cancel, otherwise accept; email reply queued format', () => {
  assert.equal(decideInvite({ solved: true, capacityRemaining: 1, capacityMode: 'single' }).decision, 'cancelled');
  assert.equal(decideInvite({ solved: false, capacityRemaining: 0, capacityMode: 'single' }).decision, 'cancelled');
  assert.equal(decideInvite({ solved: false, capacityRemaining: 0, capacityMode: 'unlimited' }).decision, 'accepted');
  assert.equal(decideInvite({ solved: false, capacityRemaining: 1, capacityMode: 'single' }).decision, 'accepted');
  const mail = buildEmailReply({
    to: 'worker@example.com', decision: 'cancelled', reason: '需求已解决',
    publicationId: 'pub-12345678', publicationTitle: '找人修空调',
  });
  assert.equal(mail.status, 'queued');
  assert.ok(mail.subject.startsWith('[WiFree] 确认 pub-1234'));
  assert.ok(mail.body.includes('已被取消'));
  assert.ok(mail.note.includes('未发送'));
});

test('reconcile: missing unsolved republishes, solved open withdraws', async () => {
  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-gone', summary });
  registerPublication(state, { poolId: 'main', publicationId: 'pub-solved', summary: { ...summary, title: '已解决的事' }, solved: true });
  const plugin = fakePlugin();
  const logs = [];
  const actions = await reconcileOnce({
    plugin, poolId: 'main', state, log: (l) => logs.push(JSON.parse(l)),
    inbox: {
      receivedInvites: [],
      myPublications: [{ id: 'pub-solved', status: 'open', summary: { title: '已解决的事' }, capacity: { mode: 'single', remaining: 1 } }],
    },
  });
  assert.deepEqual(actions.map((a) => a.action).sort(), ['republished', 'withdrawn']);
  assert.equal(state.publications[0].publicationId, 'pub-new');
  assert.equal(plugin.calls[0][0], 'publish');
  assert.equal(plugin.calls[0][1].reconcile, true);
  assert.ok(logs.every((l) => l.kind === 'wifree-pool-reconcile'));
});

test('reconcile invite: agent replyChannel sends direct; email-only never sends before select, queues after select', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-reconcile-'));
  try {
    const outboxPath = join(dir, 'outbox.jsonl');
    const state = emptyDesiredState();
    registerPublication(state, { poolId: 'main', publicationId: 'pub-1', summary });
    registerPublication(state, { poolId: 'main', publicationId: 'pub-2', summary: { ...summary, title: '已解决' }, solved: true });
    registerPublication(state, { poolId: 'main', publicationId: 'pub-3', summary: { ...summary, title: '邮箱接单' } });
    const plugin = fakePlugin({
      myPublications: async (args) => {
        plugin.calls.push(['manage', args]);
        if (args.action === 'select' && args.inviteId === 'inv-3') {
          return {
            selectedInvite: {
              id: 'inv-3',
              status: 'selected',
              card: { name: '师傅D', contactTypes: ['email'], contacts: [{ type: 'email', value: 'd@example.com' }] },
            },
          };
        }
        return {};
      },
    });
    const inbox = {
      receivedInvites: [
        {
          id: 'inv-1', publicationId: 'pub-1', status: 'pending',
          replyChannel: { type: 'agent', endpoint: 'https://b.example.com/agent' },
          card: { name: '师傅B', contactTypes: ['agent'], contacts: [], contactsRedacted: true },
        },
        {
          // 即使旧数据里误带了 email 原文，未选定（cancelled/decline）前也不得拿邮箱原文发送！
          id: 'inv-2', publicationId: 'pub-2', status: 'pending',
          card: { name: '师傅C', contactTypes: ['email'], contacts: [{ type: 'email', value: 'c@example.com' }], contactsRedacted: true },
        },
        {
          // 只有邮箱：选定前无原文，select 成功后才拿到互换后的 d@example.com 入待发队列
          id: 'inv-3', publicationId: 'pub-3', status: 'pending',
          card: { name: '师傅D', contactTypes: ['email'], contacts: [], contactsRedacted: true },
        },
      ],
      myPublications: [
        { id: 'pub-1', status: 'open', summary: { title: '找人修空调' }, capacity: { mode: 'single', remaining: 1 } },
        { id: 'pub-2', status: 'open', summary: { title: '已解决' }, capacity: { mode: 'single', remaining: 1 } },
        { id: 'pub-3', status: 'open', summary: { title: '邮箱接单' }, capacity: { mode: 'single', remaining: 1 } },
      ],
    };
    const actions = await reconcileOnce({ plugin, poolId: 'main', state, inbox, outboxPath, log: () => {} });
    const kinds = actions.map((a) => a.action);
    assert.ok(kinds.includes('invite_accepted'));
    assert.ok(kinds.includes('invite_cancelled'));
    const agentCall = plugin.calls.find((c) => c[0] === 'agentMessage');
    assert.equal(agentCall[1].content.decision, 'accepted');
    assert.ok(agentCall[1].content.text.includes('已被接收'));
    const manage = plugin.calls.filter((c) => c[0] === 'manage').map((c) => c[1].action);
    assert.ok(manage.includes('select') && manage.includes('decline'));
    // 未选定的 email-only 邀请不写邮箱发件队列，走 pool_signal 待回复
    const cancelledAction = actions.find((a) => a.inviteId === 'inv-2' && a.action === 'invite_cancelled');
    assert.equal(cancelledAction.replyChannel, 'pool_signal');
    assert.equal(cancelledAction.replyStatus, 'pending_reply');
    // 已选定的 email-only 邀请在 select 互换后入待发队列
    const outbox = readFileSync(outboxPath, 'utf8');
    assert.ok(!outbox.includes('c@example.com'), 'pre-select/cancelled email must never be queued');
    assert.ok(outbox.includes('d@example.com') && outbox.includes('已被接收') && outbox.includes('未发送'));
    // 本地清单不保留联系方式原文与已用完的回复通道
    assert.deepEqual(state.invites.map((i) => i.contacts), [[], [], []]);
    assert.ok(!JSON.stringify(state).includes('c@example.com'));
    assert.ok(!JSON.stringify(state).includes('d@example.com'));
    // 第二轮不重复判定
    const again = await reconcileOnce({ plugin, poolId: 'main', state, inbox, outboxPath, log: () => {} });
    assert.equal(again.filter((a) => a.action.startsWith('invite_') && a.action !== 'invite_registered').length, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('reconcile readOnly reports only; maxActions caps; failure backoff', async () => {
  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-gone', summary });
  const plugin = fakePlugin();
  const inbox = { receivedInvites: [], myPublications: [] };
  const actions = await reconcileOnce({ plugin, poolId: 'main', state, inbox, readOnly: true, log: () => {} });
  assert.equal(actions[0].action, 'would_republish');
  assert.equal(plugin.calls.length, 0);
  assert.equal(state.publications[0].publicationId, 'pub-gone');

  const capped = await reconcileOnce({ plugin, poolId: 'main', state, inbox, maxActions: 0, log: () => {} });
  assert.equal(capped[0].action, 'deferred');

  const failing = fakePlugin({ publish: async () => { throw new Error('今日发布已达上限'); } });
  const failed = await reconcileOnce({ plugin: failing, poolId: 'main', state, inbox, log: () => {}, now: () => 1_000_000 });
  assert.equal(failed[0].action, 'republish_failed');
  assert.ok(state.publications[0].nextRetryAt > 1_000_000);
  const waiting = await reconcileOnce({ plugin, poolId: 'main', state, inbox, log: () => {}, now: () => 1_000_001 });
  assert.equal(waiting.length, 0, 'backoff window must not retry');
});

test('watch config reconcile defaults on, can disable', () => {
  assert.equal(watchConfigFromEnv({}).reconcile.autoAccept, true);
  assert.equal(watchConfigFromEnv({}).reconcile.maxActions, 10);
  assert.equal(watchConfigFromEnv({ WIFREE_WATCH_RECONCILE: '0' }).reconcile, null);
  assert.equal(watchConfigFromEnv({ WIFREE_READ_ONLY: '1' }).reconcile.readOnly, true);
});

test('delivery judge in daemon: in-range accept with fee, out-of-range decline, no address requests without killing', async () => {
  const { judgeDirectedContact, loadDeliveryConfig } = await import('../pool-plugin/delivery.js');
  const delivery = { center: { lat: 30.25, lng: 120.16, crs: 'gcj02' }, tiers: [{ maxKm: 3, feeCents: 0 }, { maxKm: 5, feeCents: 500 }] };
  // 与个人端口径一致：近点 accept 带费，远点 decline，无地址 need_address
  const near = judgeDirectedContact({ shop: { delivery }, buyerPoint: { lat: 30.26, lng: 120.17, crs: 'gcj02' } });
  assert.equal(near.decision, 'accept');
  assert.ok(near.replyText.includes('配送费'));
  const far = judgeDirectedContact({ shop: { delivery }, buyerPoint: { lat: 30.45, lng: 120.16, crs: 'wgs84' } });
  assert.equal(far.decision, 'decline');
  assert.equal(judgeDirectedContact({ shop: { delivery }, buyerPoint: null }).decision, 'need_address');
  // GCJ-02/WGS84 混合不误判：同物理点两种坐标距离接近
  const { gcj02ToWgs84 } = await import('../pool-plugin/delivery.js');
  const wgs = gcj02ToWgs84(30.26, 120.17);
  const mixed = judgeDirectedContact({ shop: { delivery }, buyerPoint: { ...wgs, crs: 'wgs84' } });
  assert.equal(mixed.decision, 'accept');
  assert.ok(Math.abs(mixed.distanceKm - near.distanceKm) < 0.05);
  // 配置来源：env JSON
  assert.deepEqual(loadDeliveryConfig({ WIFREE_DELIVERY_CONFIG: JSON.stringify(delivery) }).tiers.length, 2);
  assert.equal(loadDeliveryConfig({ WIFREE_DELIVERY_CONFIG_FILE: '/nonexistent/x.json' }), null);

  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-shop', summary });
  const plugin = fakePlugin();
  const mkInvite = (id) => ({
    id, publicationId: 'pub-shop', status: 'pending',
    replyChannel: { type: 'agent', endpoint: 'https://buyer.example.com/agent' },
    card: { name: '买家', contactTypes: ['agent'], contacts: [], contactsRedacted: true },
  });
  const inbox = {
    receivedInvites: [mkInvite('inv-near'), mkInvite('inv-far'), mkInvite('inv-noaddr')],
    myPublications: [{ id: 'pub-shop', status: 'open', summary: { title: '店铺商品' }, capacity: { mode: 'unlimited', remaining: null } }],
  };
  const buyerPoints = {
    'inv-near': { lat: 30.26, lng: 120.17, crs: 'gcj02' },
    'inv-far': { lat: 30.45, lng: 120.16, crs: 'wgs84' },
  };
  const actions = await reconcileOnce({ plugin, poolId: 'main', state, inbox, delivery, buyerPoints, log: () => {} });
  const kinds = actions.map((a) => a.action);
  assert.ok(kinds.includes('invite_accepted') && kinds.includes('invite_cancelled') && kinds.includes('invite_need_address'));
  const texts = plugin.calls.filter((c) => c[0] === 'agentMessage').map((c) => c[1].content.text);
  assert.ok(texts.some((t) => t.includes('配送费')), 'accept reply carries fee');
  assert.ok(texts.some((t) => t.includes('超出配送范围')), 'decline reply explains range');
  assert.ok(texts.some((t) => t.includes('精确收货地址')), 'need-address reply asks for address');
  // 无地址邀请保持待处理，不 select/decline；第二轮不重复请求
  const noaddr = state.invites.find((i) => i.inviteId === 'inv-noaddr');
  assert.equal(noaddr.decision, 'pending');
  assert.ok(noaddr.addressRequestedAt);
  const manageCount = plugin.calls.filter((c) => c[0] === 'manage').length;
  const again = await reconcileOnce({ plugin, poolId: 'main', state, inbox, delivery, buyerPoints, log: () => {} });
  assert.equal(again.filter((a) => a.action === 'invite_need_address').length, 0);
  assert.equal(plugin.calls.filter((c) => c[0] === 'manage').length, manageCount);
  // 买家补地址后下一轮判定接收
  buyerPoints['inv-noaddr'] = { lat: 30.255, lng: 120.165, crs: 'gcj02' };
  const third = await reconcileOnce({ plugin, poolId: 'main', state, inbox, delivery, buyerPoints, log: () => {} });
  assert.ok(third.some((a) => a.action === 'invite_accepted' && a.inviteId === 'inv-noaddr'));
});

test('delivery need_address on email-only invite does not send email before selection', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-reconcile-email-'));
  try {
    const outboxPath = join(dir, 'outbox.jsonl');
    const delivery = { center: { lat: 30.25, lng: 120.16, crs: 'gcj02' }, tiers: [{ maxKm: 5, feeCents: 0 }] };
    const state = emptyDesiredState();
    registerPublication(state, { poolId: 'main', publicationId: 'pub-shop', summary });
    const plugin = fakePlugin();
    const inbox = {
      receivedInvites: [{
        id: 'inv-email-noaddr',
        publicationId: 'pub-shop',
        status: 'pending',
        card: { name: '邮箱买家', contactTypes: ['email'], contacts: [{ type: 'email', value: 'buyer@example.com' }] },
      }],
      myPublications: [{ id: 'pub-shop', status: 'open', summary: { title: '店铺商品' }, capacity: { mode: 'unlimited', remaining: null } }],
    };
    const actions = await reconcileOnce({ plugin, poolId: 'main', state, inbox, delivery, buyerPoints: {}, outboxPath, log: () => {} });
    const reqAction = actions.find((a) => a.action === 'invite_need_address');
    assert.ok(reqAction);
    assert.equal(reqAction.replyChannel, 'pool_signal');
    assert.equal(reqAction.replyStatus, 'pending_reply');
    assert.equal(plugin.calls.filter((c) => c[0] === 'agentMessage').length, 0);
    assert.throws(() => readFileSync(outboxPath, 'utf8'), /ENOENT/);
    assert.ok(!JSON.stringify(state).includes('buyer@example.com'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('batch6: negotiating publication prevents daemon auto-select while non-negotiation auto-selects', async () => {
  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-neg', summary });
  registerPublication(state, { poolId: 'main', publicationId: 'pub-normal', summary: { ...summary, title: '普通定向联系' } });
  const plugin = fakePlugin();
  const inbox = {
    receivedInvites: [
      {
        id: 'inv-neg-1', publicationId: 'pub-neg', status: 'pending',
        replyChannel: { type: 'agent', endpoint: 'https://seller1.example.com/agent' },
        card: { name: '报价方1', contactTypes: ['agent'], contacts: [], contactsRedacted: true },
      },
      {
        id: 'inv-norm-1', publicationId: 'pub-normal', status: 'pending',
        replyChannel: { type: 'agent', endpoint: 'https://seller2.example.com/agent' },
        card: { name: '普通应答者', contactTypes: ['agent'], contacts: [], contactsRedacted: true },
      },
    ],
    myPublications: [
      {
        id: 'pub-neg', status: 'open', summary: { title: '找人修空调' },
        capacity: { mode: 'single', remaining: 1 },
        conversation: { participants: 2, stage: 'quoted', lastActivityAt: 1000, unreadFor: [], version: 2 },
      },
      {
        id: 'pub-normal', status: 'open', summary: { title: '普通定向联系' },
        capacity: { mode: 'single', remaining: 1 },
      },
    ],
  };
  const actions = await reconcileOnce({ plugin, poolId: 'main', state, inbox, log: () => {} });
  // 协商中的需求：只登记并延后，绝不自动 select
  assert.ok(actions.some((a) => a.action === 'invite_negotiating_deferred' && a.inviteId === 'inv-neg-1'));
  assert.ok(!plugin.calls.some((c) => c[0] === 'manage' && c[1].inviteId === 'inv-neg-1'));
  const negEntry = state.invites.find((i) => i.inviteId === 'inv-neg-1');
  assert.equal(negEntry.decision, 'pending');
  // 非协商需求：原有自动 select 行为保留
  assert.ok(actions.some((a) => a.action === 'invite_accepted' && a.inviteId === 'inv-norm-1'));
  assert.ok(plugin.calls.some((c) => c[0] === 'manage' && c[1].action === 'select' && c[1].inviteId === 'inv-norm-1'));
});

test('batch6 M4: invite decision and reply delivery retry separately without re-deciding', async () => {
  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-1', summary });
  let failReply = true;
  const plugin = fakePlugin({
    agentMessage: async (args) => {
      plugin.calls.push(['agentMessage', args]);
      if (failReply) throw new Error('对端智能体暂时离线');
      return { delivered: true };
    },
  });
  const pendingInbox = {
    receivedInvites: [{
      id: 'inv-retry', publicationId: 'pub-1', status: 'pending',
      replyChannel: { type: 'agent', endpoint: 'https://peer.example.com/agent' },
      card: { name: '师傅A', contactTypes: ['agent'], contacts: [], contactsRedacted: true },
    }],
    myPublications: [{ id: 'pub-1', status: 'open', summary: { title: '找人修空调' }, capacity: { mode: 'single', remaining: 1 } }],
  };
  // 第 1 轮：select 成功并落账 decision='accepted'，但回复投递失败
  const round1 = await reconcileOnce({ plugin, poolId: 'main', state, inbox: pendingInbox, log: () => {}, now: () => 1_000_000 });
  assert.ok(round1.some((a) => a.action === 'invite_reply_failed' && a.inviteId === 'inv-retry'));
  const invState = state.invites.find((i) => i.inviteId === 'inv-retry');
  assert.equal(invState.decision, 'accepted');
  assert.equal(invState.reply.status, 'failed');
  assert.equal(plugin.calls.filter((c) => c[0] === 'manage').length, 1);

  // 第 2 轮：池中该邀请已变为 selected（不再是 pending），退避到期后仅重试回复投递，绝不重复调用 select
  failReply = false;
  const selectedInbox = {
    receivedInvites: [{
      id: 'inv-retry', publicationId: 'pub-1', status: 'selected',
      replyChannel: { type: 'agent', endpoint: 'https://peer.example.com/agent' },
      card: { name: '师傅A', contactTypes: ['agent'], contacts: [{ type: 'agent', value: 'https://peer.example.com/agent' }] },
    }],
    myPublications: [{ id: 'pub-1', status: 'locked', summary: { title: '找人修空调' }, capacity: { mode: 'single', remaining: 0 } }],
  };
  const round2 = await reconcileOnce({
    plugin, poolId: 'main', state, inbox: selectedInbox, log: () => {},
    now: () => invState.nextRetryAt + 1000,
  });
  assert.ok(round2.some((a) => a.action === 'invite_reply_delivered' && a.inviteId === 'inv-retry' && a.decision === 'accepted'));
  assert.equal(plugin.calls.filter((c) => c[0] === 'manage').length, 1, 'must never re-decide or re-select');
  assert.equal(plugin.calls.filter((c) => c[0] === 'agentMessage').length, 2);
  assert.equal(invState.reply.status, 'sent');
  assert.equal(invState.replyChannel, null);
});

test('batch6 M5: requireConfirm republish lands in awaiting_confirmation without losing publicationId', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-reconcile-confirm-'));
  try {
    const desiredStatePath = join(dir, 'desired.json');
    const key = 'a'.repeat(64);
    const token = 'b'.repeat(64);
    const plugin = createPoolPlugin({
      pools: [{ id: 'main', name: '主池', url: 'http://127.0.0.1:4180' }],
      credentials: { exchangeKey: key, clientToken: token, clientName: '测试智能体', profileUrl: 'https://example.com/me' },
      options: { requireConfirm: true, desiredStatePath },
      request: async () => new Response(JSON.stringify({
        created: true,
        publication: { id: 'pub-confirmed-new', status: 'open', summary },
      }), { status: 201, headers: { 'Content-Type': 'application/json' } }),
    });
    const state = emptyDesiredState();
    registerPublication(state, { poolId: 'main', publicationId: 'pub-orig-1', summary });
    saveDesiredState(desiredStatePath, state);

    const emptyInbox = { receivedInvites: [], myPublications: [] };
    const r1 = await reconcileOnce({ plugin, poolId: 'main', state, desiredStatePath, inbox: emptyInbox, log: () => {} });
    assert.equal(r1.length, 1);
    assert.equal(r1[0].action, 'republish_awaiting_confirmation');
    assert.ok(r1[0].preparedId);
    // 原 publicationId 不丢失，不伪造 republished，状态落为 awaiting_confirmation
    assert.equal(state.publications[0].publicationId, 'pub-orig-1');
    assert.equal(state.publications[0].state, 'awaiting_confirmation');
    assert.equal(state.publications[0].pendingConfirmation.preparedId, r1[0].preparedId);

    // 下一轮对账不重复创建草稿、不丢草稿
    const r2 = await reconcileOnce({ plugin, poolId: 'main', state, desiredStatePath, inbox: emptyInbox, log: () => {} });
    assert.equal(r2.length, 0);
    assert.equal(state.publications[0].pendingConfirmation.preparedId, r1[0].preparedId);

    // 个人端只读对账视图也展示 awaiting_confirmation
    const view = buildReconcileView({ desired: state, mineByPool: new Map([['main', []]]), currentPoolId: 'main' });
    assert.equal(view.entries[0].state, 'awaiting_confirmation');
    assert.equal(view.entries[0].action, 'confirm');
    assert.equal(view.entries[0].preparedId, r1[0].preparedId);

    // 主人确认后真正发布，替换 publicationId 并清草稿
    const confirmed = await plugin.publish({ preparedId: r1[0].preparedId, confirmed: true });
    assert.equal(confirmed.publicationId, 'pub-confirmed-new');
    const persisted = loadDesiredState(desiredStatePath);
    assert.equal(persisted.publications.length, 1);
    assert.equal(persisted.publications[0].publicationId, 'pub-confirmed-new');
    assert.equal(persisted.publications[0].state, 'active');
    assert.equal(persisted.publications[0].pendingConfirmation, null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('batch6: monotonic reconcile state machine ignores stale snapshots and never resurrects terminal/withdrawn entries', async () => {
  const state = emptyDesiredState();
  registerPublication(state, { poolId: 'main', publicationId: 'pub-deal', summary });
  registerPublication(state, { poolId: 'main', publicationId: 'pub-withdrawn', summary: { ...summary, title: '已撤回' } });
  registerPublication(state, { poolId: 'main', publicationId: 'pub-active', summary: { ...summary, title: '仍在挂着' } });
  markWithdrawn(state, { publicationId: 'pub-withdrawn' });
  const plugin = fakePlugin();

  // 第 1 轮（snapshotAt=2000）：pub-deal 收到 deal 终态信号，pub-active 处于 open (updatedAt=2000, version=3)
  await reconcileOnce({
    plugin, poolId: 'main', state, snapshotAt: 2000, log: () => {},
    inbox: {
      receivedInvites: [],
      myPublications: [
        {
          id: 'pub-deal', status: 'completed', updatedAt: 2000,
          summary: { title: '找人修空调' },
          conversation: { participants: 1, stage: 'deal', lastActivityAt: 2000, unreadFor: [], version: 4 },
        },
        {
          id: 'pub-active', status: 'open', updatedAt: 2000,
          summary: { title: '仍在挂着' },
          conversation: { participants: 1, stage: 'confirming', lastActivityAt: 2000, unreadFor: [], version: 3 },
        },
      ],
    },
  });
  const dealEntry = state.publications.find((p) => p.publicationId === 'pub-deal');
  const activeEntry = state.publications.find((p) => p.publicationId === 'pub-active');
  assert.equal(dealEntry.terminalStatus, 'completed');
  assert.equal(dealEntry.solved, true);
  assert.equal(activeEntry.conversationVersion, 3);
  assert.equal(activeEntry.conversationStage, 'confirming');

  // 第 2 轮（旧快照 snapshotAt=1500，旧版本 version=1，且 pub-deal/pub-withdrawn 不在列表里）：
  // 旧快照必须被忽略，已成交/已撤回条目绝不被重发复活，活跃条目信号不被旧版本覆盖
  const staleActions = await reconcileOnce({
    plugin, poolId: 'main', state, snapshotAt: 1500, log: () => {},
    inbox: {
      receivedInvites: [],
      myPublications: [
        {
          id: 'pub-active', status: 'expired', updatedAt: 1500,
          summary: { title: '仍在挂着' },
          conversation: { participants: 1, stage: 'quoted', lastActivityAt: 1500, unreadFor: [], version: 1 },
        },
      ],
    },
  });
  assert.ok(staleActions.some((a) => a.action === 'stale_snapshot_ignored'));
  assert.equal(plugin.calls.filter((c) => c[0] === 'publish').length, 0);
  assert.equal(activeEntry.conversationVersion, 3);
  assert.equal(activeEntry.conversationStage, 'confirming');

  // 第 3 轮（新快照 snapshotAt=3000，pub-deal 和 pub-withdrawn 都消失，也不重发复活）
  const r3 = await reconcileOnce({
    plugin, poolId: 'main', state, snapshotAt: 3000, log: () => {},
    inbox: {
      receivedInvites: [],
      myPublications: [
        { id: 'pub-active', status: 'open', updatedAt: 3000, summary: { title: '仍在挂着' } },
      ],
    },
  });
  assert.equal(r3.filter((a) => a.action === 'republished').length, 0);
  assert.equal(plugin.calls.filter((c) => c[0] === 'publish').length, 0);
  assert.equal(classifyReconcile({ solved: false, withdrawn: true, poolStatus: 'missing' }).state, 'withdrawn');
  assert.equal(classifyReconcile({ solved: false, terminalStatus: 'deal', poolStatus: 'missing' }).action, 'none');
  // markTerminal 幂等且单调
  markTerminal(state, { publicationId: 'pub-active', terminalStatus: 'deal' });
  assert.equal(planPublication(activeEntry, null).action, 'none');
});
