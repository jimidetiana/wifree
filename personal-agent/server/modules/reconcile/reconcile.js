// 个人端只读对账视图：读取插件期望清单（口径与 pool-plugin/reconcile.js 一致），
// 与池中我的发布状态比对，给出「已发布 / 已消失待重发 / 已解决待取消」提示。
// 这里只读，不执行任何池动作；真正对账由池插件守护完成。
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// 与 pool-plugin/reconcile.js 的 defaultDesiredStatePath 保持同一默认值与同一环境变量。
export function defaultDesiredStatePath(env = process.env) {
  return env.WIFREE_WATCH_DESIRED_STATE || join(homedir(), '.wifree', 'pool-desired-state.json');
}

export function loadDesiredState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && Array.isArray(parsed.publications) && Array.isArray(parsed.invites)) {
      return { version: 1, publications: parsed.publications, invites: parsed.invites };
    }
  } catch { /* 不存在或损坏：空清单 */ }
  return { version: 1, publications: [], invites: [] };
}

// 与 reconcile.js 的 planPublication 同一判定：已解决→取消；未解决且消失→重发。
export function classifyReconcile({ solved, poolStatus }) {
  const status = poolStatus ?? 'missing';
  if (solved) {
    if (status === 'open') return { state: 'solved_pending', action: 'withdraw' };
    if (status === 'locked') return { state: 'solved_pending', action: 'complete' };
    return { state: 'solved_done', action: 'none' };
  }
  if (status === 'open' || status === 'locked') return { state: 'published', action: 'none' };
  return { state: 'missing', action: 'republish' };
}

function titleOf(entry) {
  return entry?.summary?.title ?? entry?.title ?? '';
}

function kindOf(entry) {
  return entry?.summary?.kind ?? entry?.kind ?? '';
}

export function buildReconcileView({ desired, mine = [], localItems = [] }) {
  const mineById = new Map(mine.filter((item) => item && item.id).map((item) => [item.id, item]));
  const localById = new Map();
  const localByTitle = new Map();
  for (const item of localItems) {
    if (item.lastPublicationId) localById.set(item.lastPublicationId, item);
    if (item.title) localByTitle.set(item.title, item);
  }
  const entries = [];
  const seen = new Set();

  for (const entry of desired?.publications ?? []) {
    const publicationId = entry.publicationId ?? null;
    const pool = publicationId ? mineById.get(publicationId) : null;
    const local = (publicationId && localById.get(publicationId)) || localByTitle.get(titleOf(entry)) || null;
    const solved = Boolean(entry.solved);
    entries.push({
      source: 'desired',
      localId: entry.localId ?? null,
      publicationId,
      title: titleOf(entry) || '（无标题）',
      kind: kindOf(entry),
      solved,
      localSolved: Boolean(local?.solved),
      poolStatus: pool?.status ?? 'missing',
      ...classifyReconcile({ solved, poolStatus: pool?.status }),
    });
    if (publicationId) seen.add(publicationId);
  }

  // 本地条目若已链接到池中发布（lastPublicationId 命中），也纳入只读视图。
  // 未登记的本地发布先计数提示，不臆测为「已消失」，避免 v1 任务编号误报。
  let unregistered = 0;
  for (const item of localItems) {
    if (!item.lastPublicationId || seen.has(item.lastPublicationId)) continue;
    const pool = mineById.get(item.lastPublicationId);
    if (!pool) {
      unregistered += 1;
      continue;
    }
    entries.push({
      source: 'local',
      localId: item.id,
      publicationId: pool.id,
      title: item.title,
      kind: item.kind,
      solved: Boolean(item.solved),
      localSolved: Boolean(item.solved),
      poolStatus: pool.status,
      ...classifyReconcile({ solved: Boolean(item.solved), poolStatus: pool.status }),
    });
    seen.add(pool.id);
  }

  return { entries, unregistered };
}
