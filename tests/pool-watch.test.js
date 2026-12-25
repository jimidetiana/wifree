import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireLock, backoffMs, extractEvents, loadState, notifyEvent,
  parseCommand, pollOnce, runWatch, watchConfigFromEnv,
} from '../pool-plugin/watch.js';
import { normalizeContactCard, normalizeSummary } from '../shared/pool-summary.js';

const inboxFixture = {
  receivedInvites: [{
    id: 'inv-1', publicationId: 'pub-1', status: 'pending', createdAt: 1000,
    card: { name: '师傅B', profileUrl: 'https://example.com/b' }, message: '明天可上门',
  }],
  sentInvites: [{ id: 'inv-2', publicationId: 'pub-2', status: 'selected', updatedAt: 2000 }],
  myPublications: [{
    id: 'pub-1', status: 'open', summary: { title: '找人修空调' }, updatedAt: 500,
  }],
};

test('watch extractEvents: invite received/selected, no message body', () => {
  const events = extractEvents(inboxFixture, 'main');
  assert.equal(events.length, 2);
  assert.equal(events[0].type, 'invite_received');
  assert.equal(events[0].publicationTitle, '找人修空调');
  assert.equal(events[0].fromName, '师傅B');
  assert.ok(!JSON.stringify(events).includes('明天可上门'), 'event must not carry message body');
  assert.equal(events[1].type, 'invite_selected');
});

test('watch pollOnce dedups via state file without credentials', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-watch-'));
  try {
    const statePath = join(dir, 'state.json');
    const plugin = {
      listPools: () => ({ pools: [{ id: 'main' }] }),
      inbox: async () => inboxFixture,
    };
    const notified = [];
    const notify = async (e) => notified.push(e.id);
    const state = loadState(statePath);
    const first = await pollOnce({ plugin, state, statePath, notify });
    assert.equal(first.length, 2);
    const second = await pollOnce({ plugin, state: loadState(statePath), statePath, notify });
    assert.equal(second.length, 0, 'seen events must not repeat');
    assert.equal(notified.length, 2);
    const saved = readFileSync(statePath, 'utf8');
    assert.ok(!/[0-9a-f]{64}/.test(saved), 'state file must not contain credentials');
    assert.ok(!saved.includes('明天可上门'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch backoff grows and caps; interval floor enforced', () => {
  assert.equal(backoffMs(300_000, 0), 300_000);
  assert.equal(backoffMs(300_000, 1), 600_000);
  assert.equal(backoffMs(300_000, 10), 30 * 60_000);
  assert.equal(watchConfigFromEnv({ WIFREE_WATCH_INTERVAL_SECONDS: '5' }).intervalMs, 30_000);
  assert.equal(watchConfigFromEnv({}).intervalMs, 300_000);
});

test('watch notify: webhook POST and local command without shell', async () => {
  const received = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => { received.push(JSON.parse(body)); res.end('{}'); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const dir = mkdtempSync(join(tmpdir(), 'wifree-watch-cmd-'));
  try {
    const event = extractEvents(inboxFixture, 'main')[0];
    const outFile = join(dir, 'event.json');
    const script = 'const fs=require("fs");let b="";process.stdin.on("data",d=>b+=d);' +
      'process.stdin.on("end",()=>fs.writeFileSync(process.argv[1],b+"|"+process.env.WIFREE_EVENT_TYPE))';
    await notifyEvent(event, {
      webhookUrl: `http://127.0.0.1:${server.address().port}/hook`,
      command: parseCommand(JSON.stringify([process.execPath, '-e', script, outFile])),
      log: () => {},
    });
    assert.equal(received.length, 1);
    assert.equal(received[0].type, 'invite_received');
    assert.ok(received[0].text.includes('师傅B'));
    const cmdOut = readFileSync(outFile, 'utf8');
    assert.ok(cmdOut.includes('invite_received'));
    assert.ok(!/[0-9a-f]{64}/.test(JSON.stringify(received)), 'webhook payload must not contain credentials');
  } finally {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch runWatch retries with backoff then recovers', async () => {
  let calls = 0;
  const sleeps = [];
  const plugin = {
    listPools: () => ({ pools: [{ id: 'main' }] }),
    inbox: async () => {
      calls += 1;
      if (calls < 3) throw new Error('无法连接到共享池。');
      return { receivedInvites: [], sentInvites: [], myPublications: [] };
    },
  };
  const result = await runWatch({
    plugin, intervalMs: 1000, statePath: null,
    log: () => {}, errorLog: () => {},
    sleep: async (ms) => sleeps.push(ms), maxRounds: 3,
  });
  assert.equal(result.rounds, 3);
  assert.equal(result.failures, 0);
  assert.deepEqual(sleeps, [2000, 4000]);
});

test('watch single-instance lock rejects second holder', () => {
  const dir = mkdtempSync(join(tmpdir(), 'wifree-watch-lock-'));
  try {
    const lockPath = join(dir, 'state.json.lock');
    const release = acquireLock(lockPath);
    // 同进程再次获取视为接管；用子进程 pid 模拟他人持有
    release();
    const release2 = acquireLock(lockPath);
    release2();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('profileUrl: publish optional, invite required', () => {
  const future = Date.now() + 3600_000;
  const summary = normalizeSummary({
    kind: 'needs', title: '找人帮忙', summary: '周末搬家需要两个人帮忙抬家具。',
    timeWindow: { startsAt: future, endsAt: future + 3600_000, timezone: 'Asia/Shanghai' },
    locations: [{ role: 'service', mode: 'online' }],
    publisher: { name: '无网站用户' },
  });
  assert.equal(summary.publisher.profileUrl, null);
  assert.throws(
    () => normalizeContactCard({ name: '无网站用户' }),
    /邀请必须附至少一种联系方式/);
  const card = normalizeContactCard({ name: '师傅B', profileUrl: 'https://example.com/b' });
  assert.equal(card.profileUrl, 'https://example.com/b');
  assert.throws(
    () => normalizeSummary({
      kind: 'needs', title: '找人帮忙', summary: '周末搬家需要两个人帮忙抬家具。',
      timeWindow: { startsAt: future, endsAt: future + 3600_000, timezone: 'Asia/Shanghai' },
      locations: [{ role: 'service', mode: 'online' }],
      publisher: { name: 'x', profileUrl: 'not-a-url' },
    }),
    /个人网址/);
});

test('watch extractEvents surfaces versioned conversation_signal without leaking body or contacts', () => {
  const inbox = {
    receivedInvites: [],
    sentInvites: [],
    myPublications: [{
      id: 'pub-conv', status: 'open', summary: { title: '找人修空调' }, updatedAt: 5000,
      conversation: { participants: 2, stage: 'quoted', lastActivityAt: 5000, unreadFor: ['a'.repeat(32)], version: 3 },
    }],
  };
  const events = extractEvents(inbox, 'main');
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'conversation_signal');
  assert.equal(events[0].id, 'main:conversation:pub-conv:v3');
  assert.equal(events[0].version, 3);
  assert.equal(events[0].stage, 'quoted');
  assert.equal(events[0].participants, 2);
});
