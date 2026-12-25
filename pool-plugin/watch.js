#!/usr/bin/env node
// WiFree 共享池后台轮询提醒守护：纯程序定时查 pool_inbox 摘要，
// 有新邀请/状态变化时通知。轮询不经过大模型，不消耗 token。
// 发布需求不设门槛：没有个人网站也能靠本守护收到提醒；
// 个人网址通知是可选增强（见 docs/pool-protocol-v2.md 提醒机制一节）。
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { poolPluginFromEnv } from './core.js';
import {
  defaultDesiredStatePath, defaultOutboxPath, loadDesiredState, reconcileOnce,
} from './reconcile.js';
import { loadBuyerPoints, loadDeliveryConfig } from './delivery.js';

export const defaultIntervalSeconds = 300;
export const minIntervalSeconds = 30;
const maxBackoffMs = 30 * 60_000;
const maxSeenEvents = 2000;

export function defaultStatePath(env = process.env) {
  return env.WIFREE_WATCH_STATE || join(homedir(), '.wifree', 'pool-watch-state.json');
}

// 从 inbox 摘要提取可提醒事件。只取摘要字段，不带消息正文与凭据。
export function extractEvents(inbox, poolId = 'default') {
  const events = [];
  const titles = new Map((inbox.myPublications ?? []).map((p) => [p.id, p.summary?.title ?? '']));
  for (const invite of inbox.receivedInvites ?? []) {
    if (invite.status !== 'pending') continue;
    events.push({
      id: `${poolId}:invite-received:${invite.id}`,
      type: 'invite_received',
      poolId,
      publicationId: invite.publicationId,
      publicationTitle: titles.get(invite.publicationId) ?? '',
      fromName: invite.card?.name ?? '',
      profileUrl: invite.card?.profileUrl ?? '',
      at: invite.createdAt ?? null,
    });
  }
  for (const invite of inbox.sentInvites ?? []) {
    if (invite.status === 'selected') {
      events.push({
        id: `${poolId}:invite-selected:${invite.id}`,
        type: 'invite_selected', poolId,
        publicationId: invite.publicationId, publicationTitle: '',
        fromName: '', profileUrl: '', at: invite.updatedAt ?? null,
      });
    } else if (invite.status === 'expired') {
      events.push({
        id: `${poolId}:invite-expired:${invite.id}:${invite.reason ?? ''}`,
        type: 'invite_expired', poolId,
        publicationId: invite.publicationId, publicationTitle: '',
        fromName: '', profileUrl: '', at: invite.updatedAt ?? null,
      });
    }
  }
  for (const pub of inbox.myPublications ?? []) {
    if (pub.status !== 'open') {
      events.push({
        id: `${poolId}:publication-${pub.status}:${pub.id}`,
        type: 'publication_status', poolId,
        publicationId: pub.id, publicationTitle: pub.summary?.title ?? '',
        status: pub.status, fromName: '', profileUrl: '', at: pub.updatedAt ?? null,
      });
    }
    if (pub.conversation && typeof pub.conversation === 'object') {
      const conv = pub.conversation;
      const versionKey = conv.version != null
        ? `v${conv.version}`
        : `${conv.stage ?? ''}:${conv.participants ?? 0}:${conv.lastActivityAt ?? 0}`;
      events.push({
        id: `${poolId}:conversation:${pub.id}:${versionKey}`,
        type: 'conversation_signal', poolId,
        publicationId: pub.id, publicationTitle: pub.summary?.title ?? '',
        stage: conv.stage ?? '', participants: conv.participants ?? 0,
        version: conv.version ?? null,
        fromName: '', profileUrl: '', at: conv.lastActivityAt ?? pub.updatedAt ?? null,
      });
    }
  }
  return events;
}

export function loadState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && typeof parsed === 'object' && parsed.seen && typeof parsed.seen === 'object') {
      return { seen: parsed.seen };
    }
  } catch { /* 不存在或损坏：从空状态开始 */ }
  return { seen: {} };
}

export function saveState(path, state) {
  const entries = Object.entries(state.seen).sort((a, b) => String(a[1]).localeCompare(String(b[1])));
  const trimmed = Object.fromEntries(entries.slice(-maxSeenEvents));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({ seen: trimmed }, null, 2) + '\n', { mode: 0o600 });
}

export function describeEvent(event) {
  const title = event.publicationTitle ? `「${event.publicationTitle}」` : '';
  switch (event.type) {
    case 'invite_received':
      return `新邀请：${event.fromName || '有人'} 想对接你的发布${title}` +
        (event.profileUrl ? `，对方网址 ${event.profileUrl}` : '');
    case 'invite_selected':
      return `你发出的邀请已被选定${title}，请经对方个人网址联系。`;
    case 'invite_expired':
      return `你发出的邀请已失效${title}。`;
    case 'publication_status':
      return `你的发布${title}状态变为 ${event.status}。`;
    case 'conversation_signal':
      return `你的发布${title}有协商进展（阶段 ${event.stage || '未知'}，${event.participants ?? 0} 个分支），请在个人端查看比价与选定。`;
    default:
      return `池子新事件 ${event.type}${title}`;
  }
}

// WIFREE_WATCH_COMMAND：JSON 数组（如 ["notify-send","WiFree"]）或单个可执行文件路径。
// 不经 shell 拼接，事件摘要经 stdin JSON 与环境变量传入，防注入。
export function parseCommand(value) {
  if (!value) return null;
  const text = String(value).trim();
  if (text.startsWith('[')) {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed) || !parsed.length || parsed.some((p) => typeof p !== 'string')) {
      throw new Error('WIFREE_WATCH_COMMAND 的 JSON 数组应为非空字符串数组。');
    }
    return parsed;
  }
  return [text];
}

export async function notifyEvent(event, { webhookUrl, command, log = console.log, request = fetch, spawnImpl = spawn } = {}) {
  const payload = { ...event, text: describeEvent(event) };
  log(JSON.stringify({ kind: 'wifree-pool-event', ...payload }));
  if (webhookUrl) {
    const response = await request(webhookUrl, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw new Error('Webhook 返回 HTTP ' + response.status);
  }
  if (command?.length) {
    await new Promise((resolve, reject) => {
      const child = spawnImpl(command[0], command.slice(1), {
        shell: false, stdio: ['pipe', 'ignore', 'ignore'],
        env: {
          ...process.env,
          WIFREE_EVENT_TYPE: event.type,
          WIFREE_EVENT_TEXT: payload.text,
          WIFREE_EVENT_PUBLICATION_ID: event.publicationId ?? '',
        },
      });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 ? resolve() : reject(new Error('通知命令退出码 ' + code))));
      child.stdin.end(JSON.stringify(payload));
    });
  }
}

export function backoffMs(intervalMs, failures) {
  if (!failures) return intervalMs;
  return Math.min(intervalMs * 2 ** failures, maxBackoffMs);
}

// 单次轮询：查所有池 inbox，去重通知新事件，并执行对账自动化
// （自身需求状态 + 定向联系判定回复）。对账默认开，WIFREE_WATCH_RECONCILE=0 关。
export async function pollOnce({
  plugin, state, statePath, notify, now = () => new Date().toISOString(),
  reconcile = null, log = console.log,
}) {
  const pools = plugin.listPools().pools;
  const fresh = [];
  const desired = reconcile ? loadDesiredState(reconcile.desiredStatePath) : null;
  for (const pool of pools.length ? pools : [{ id: undefined }]) {
    const inbox = await plugin.inbox({ poolId: pool.id });
    for (const event of extractEvents(inbox, pool.id ?? 'default')) {
      if (state.seen[event.id]) continue;
      await notify(event);
      state.seen[event.id] = now();
      fresh.push(event);
    }
    if (reconcile) {
      await reconcileOnce({
        plugin, poolId: pool.id ?? 'default', inbox, state: desired,
        desiredStatePath: reconcile.desiredStatePath, outboxPath: reconcile.outboxPath,
        autoAccept: reconcile.autoAccept, maxActions: reconcile.maxActions,
        readOnly: reconcile.readOnly, log,
        delivery: reconcile.delivery ?? null,
        buyerPoints: reconcile.buyerPoints ?? loadBuyerPoints(),
      });
    }
  }
  if (statePath) saveState(statePath, state);
  return fresh;
}

// 单实例锁：锁文件存 pid，进程已死则接管。
export function acquireLock(lockPath) {
  mkdirSync(dirname(lockPath), { recursive: true });
  if (existsSync(lockPath)) {
    const pid = Number(readFileSync(lockPath, 'utf8').trim());
    if (pid && pid !== process.pid) {
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch { alive = false; }
      if (alive) throw new Error(`已有守护程序在运行（pid ${pid}，锁文件 ${lockPath}）。先停掉它再启动。`);
    }
  }
  writeFileSync(lockPath, String(process.pid) + '\n', { mode: 0o600 });
  return () => { try { rmSync(lockPath); } catch { /* 已清理 */ } };
}

export function watchConfigFromEnv(env = process.env) {
  const raw = Number(env.WIFREE_WATCH_INTERVAL_SECONDS ?? defaultIntervalSeconds);
  if (!Number.isFinite(raw) || raw <= 0) throw new Error('WIFREE_WATCH_INTERVAL_SECONDS 应为正数秒。');
  const intervalSeconds = Math.max(raw, minIntervalSeconds);
  const maxActionsRaw = Number(env.WIFREE_WATCH_MAX_ACTIONS ?? 10);
  if (!Number.isSafeInteger(maxActionsRaw) || maxActionsRaw < 0) {
    throw new Error('WIFREE_WATCH_MAX_ACTIONS 应为非负整数。');
  }
  return {
    intervalMs: intervalSeconds * 1000,
    statePath: defaultStatePath(env),
    webhookUrl: env.WIFREE_WATCH_WEBHOOK_URL || null,
    command: parseCommand(env.WIFREE_WATCH_COMMAND),
    reconcile: env.WIFREE_WATCH_RECONCILE === '0' ? null : {
      desiredStatePath: defaultDesiredStatePath(env),
      outboxPath: defaultOutboxPath(env),
      autoAccept: env.WIFREE_WATCH_AUTO_ACCEPT !== '0',
      maxActions: maxActionsRaw,
      readOnly: env.WIFREE_READ_ONLY === '1',
      delivery: loadDeliveryConfig(env),
    },
  };
}

export async function runWatch({
  plugin, intervalMs, statePath, webhookUrl, command, reconcile = null,
  log = console.log, errorLog = console.error,
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  shouldStop = () => false, maxRounds = Infinity,
} = {}) {
  const state = statePath ? loadState(statePath) : { seen: {} };
  const notify = (event) => notifyEvent(event, { webhookUrl, command, log });
  let failures = 0;
  let rounds = 0;
  while (!shouldStop() && rounds < maxRounds) {
    rounds += 1;
    try {
      await pollOnce({ plugin, state, statePath, notify, reconcile, log });
      failures = 0;
    } catch (error) {
      failures += 1;
      errorLog(JSON.stringify({
        kind: 'wifree-pool-watch-error', message: error.message,
        failures, retryInMs: backoffMs(intervalMs, failures),
      }));
    }
    if (!shouldStop() && rounds < maxRounds) await sleep(backoffMs(intervalMs, failures));
  }
  return { rounds, failures };
}

async function main() {
  const config = watchConfigFromEnv();
  const plugin = poolPluginFromEnv();
  const releaseLock = acquireLock(config.statePath + '.lock');
  let stopping = false;
  const stop = () => { stopping = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  console.log(JSON.stringify({
    kind: 'wifree-pool-watch-start',
    intervalSeconds: config.intervalMs / 1000, statePath: config.statePath,
    webhook: Boolean(config.webhookUrl), command: Boolean(config.command),
    reconcile: Boolean(config.reconcile),
    desiredStatePath: config.reconcile?.desiredStatePath ?? null,
  }));
  try {
    // 轮询间隔可被信号打断：分段 sleep。
    const sleep = async (ms) => {
      const end = Date.now() + ms;
      while (!stopping && Date.now() < end) {
        await new Promise((r) => setTimeout(r, Math.min(1000, end - Date.now())));
      }
    };
    await runWatch({ plugin, ...config, sleep, shouldStop: () => stopping });
  } finally {
    releaseLock();
  }
  console.log(JSON.stringify({ kind: 'wifree-pool-watch-stop' }));
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainModule()) {
  main().catch((error) => {
    console.error('池提醒守护退出：' + error.message);
    process.exitCode = 1;
  });
}
