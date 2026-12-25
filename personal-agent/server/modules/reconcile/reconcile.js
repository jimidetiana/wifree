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

// 与 reconcile.js 的 planPublication 同一判定：已解决→取消；未解决且消失→重发；
// 已撤回/已完成/已成交终态不重发；待确认草稿标记 awaiting_confirmation。
export function classifyReconcile({
  solved, poolStatus, withdrawn = false, terminalStatus = null, state = null, pendingConfirmation = null,
}) {
  const status = poolStatus ?? 'missing';
  if (terminalStatus === 'completed' || terminalStatus === 'deal' || status === 'completed') {
    if (status === 'open') return { state: 'solved_pending', action: 'withdraw' };
    if (status === 'locked') return { state: 'solved_pending', action: 'complete' };
    return { state: 'solved_done', action: 'none' };
  }
  if (withdrawn || terminalStatus === 'withdrawn') {
    if (status === 'open') return { state: 'solved_pending', action: 'withdraw' };
    return { state: 'withdrawn', action: 'none' };
  }
  if (solved) {
    if (status === 'open') return { state: 'solved_pending', action: 'withdraw' };
    if (status === 'locked') return { state: 'solved_pending', action: 'complete' };
    return { state: 'solved_done', action: 'none' };
  }
  if (status === 'open' || status === 'locked') return { state: 'published', action: 'none' };
  if (state === 'awaiting_confirmation' || pendingConfirmation) {
    return { state: 'awaiting_confirmation', action: 'confirm' };
  }
  return { state: 'missing', action: 'republish' };
}

function titleOf(entry) {
  return entry?.summary?.title ?? entry?.title ?? '';
}

function kindOf(entry) {
  return entry?.summary?.kind ?? entry?.kind ?? '';
}

function normalizePoolMap(input) {
  if (!input) return new Map();
  if (input instanceof Map) return input;
  return new Map(Object.entries(input));
}

export function buildReconcileView({
  desired,
  mine = [],
  mineByPool = null,
  poolErrors = null,
  poolNames = null,
  currentPoolId = null,
  localItems = [],
}) {
  const errors = normalizePoolMap(poolErrors);
  const names = normalizePoolMap(poolNames);
  const mineIndexByPool = new Map();
  if (mineByPool) {
    for (const [poolId, items] of normalizePoolMap(mineByPool).entries()) {
      mineIndexByPool.set(
        poolId,
        new Map((items ?? []).filter((item) => item && item.id).map((item) => [item.id, item])),
      );
    }
  } else {
    const fallbackPoolId = currentPoolId ?? 'default';
    mineIndexByPool.set(
      fallbackPoolId,
      new Map(mine.filter((item) => item && item.id).map((item) => [item.id, item])),
    );
  }

  const localByPub = new Map();
  const localByItemId = new Map();
  const localByTitle = new Map();
  for (const item of localItems) {
    if (item.id) localByItemId.set(item.id, item);
    if (item.lastPublicationId) localByPub.set(item.lastPublicationId, item);
    for (const pub of item.publications ?? []) {
      if (pub.publicationId) localByPub.set(pub.publicationId, item);
    }
    if (item.title) localByTitle.set(item.title, item);
  }
  const entries = [];
  const seen = new Set();
  const seenKey = (poolId, publicationId) => `${poolId ?? ''}:${publicationId ?? ''}`;

  for (const entry of desired?.publications ?? []) {
    const publicationId = entry.publicationId ?? null;
    const poolId = entry.poolId ?? null;
    const local = (entry.localId && localByItemId.get(entry.localId))
      || (publicationId && localByPub.get(publicationId))
      || localByTitle.get(titleOf(entry))
      || null;
    const solved = Boolean(entry.solved);
    const poolName = poolId ? (names.get(poolId) ?? null) : null;

    if (!poolId) {
      entries.push({
        source: 'desired',
        localId: entry.localId ?? null,
        poolId: null,
        poolName: null,
        publicationId,
        title: titleOf(entry) || '（无标题）',
        kind: kindOf(entry),
        solved,
        localSolved: Boolean(local?.solved),
        poolStatus: 'unknown',
        state: 'pending_verification',
        action: 'none',
      });
    } else if (errors.has(poolId) || !mineIndexByPool.has(poolId)) {
      entries.push({
        source: 'desired',
        localId: entry.localId ?? null,
        poolId,
        poolName,
        publicationId,
        title: titleOf(entry) || '（无标题）',
        kind: kindOf(entry),
        solved,
        localSolved: Boolean(local?.solved),
        poolStatus: errors.has(poolId) ? 'error' : 'unconnected',
        state: 'unverified',
        action: 'none',
        ...(errors.has(poolId) ? { error: errors.get(poolId) } : {}),
      });
    } else {
      const pool = publicationId ? mineIndexByPool.get(poolId).get(publicationId) : null;
      entries.push({
        source: 'desired',
        localId: entry.localId ?? null,
        poolId,
        poolName,
        publicationId,
        title: titleOf(entry) || '（无标题）',
        kind: kindOf(entry),
        solved,
        localSolved: Boolean(local?.solved),
        poolStatus: pool?.status ?? 'missing',
        ...classifyReconcile({
          solved,
          poolStatus: pool?.status,
          withdrawn: Boolean(entry.withdrawn),
          terminalStatus: entry.terminalStatus ?? null,
          state: entry.state ?? null,
          pendingConfirmation: entry.pendingConfirmation ?? null,
        }),
        ...(entry.pendingConfirmation?.preparedId ? { preparedId: entry.pendingConfirmation.preparedId } : {}),
      });
    }
    if (publicationId) seen.add(seenKey(poolId, publicationId));
  }

  // 本地条目按所属 poolId 分组比对；无 poolId 的 pending_verification 明确标记待核对，不臆测为消失。
  let unregistered = 0;
  for (const item of localItems) {
    if (Array.isArray(item.publications) && item.publications.length > 0) {
      for (const assoc of item.publications) {
        if (assoc.status === 'closed') continue;
        const key = seenKey(assoc.poolId, assoc.publicationId);
        if (seen.has(key)) continue;
        seen.add(key);
        const solved = Boolean(item.solved);
        if (!assoc.poolId || assoc.status === 'pending_verification') {
          entries.push({
            source: 'local',
            localId: item.id,
            poolId: null,
            poolName: null,
            publicationId: assoc.publicationId,
            title: item.title,
            kind: item.kind,
            solved,
            localSolved: solved,
            poolStatus: 'unknown',
            state: 'pending_verification',
            action: 'none',
          });
          continue;
        }
        const poolName = names.get(assoc.poolId) ?? null;
        if (errors.has(assoc.poolId) || !mineIndexByPool.has(assoc.poolId)) {
          entries.push({
            source: 'local',
            localId: item.id,
            poolId: assoc.poolId,
            poolName,
            publicationId: assoc.publicationId,
            title: item.title,
            kind: item.kind,
            solved,
            localSolved: solved,
            poolStatus: errors.has(assoc.poolId) ? 'error' : 'unconnected',
            state: 'unverified',
            action: 'none',
            ...(errors.has(assoc.poolId) ? { error: errors.get(assoc.poolId) } : {}),
          });
          continue;
        }
        const pool = mineIndexByPool.get(assoc.poolId).get(assoc.publicationId);
        entries.push({
          source: 'local',
          localId: item.id,
          poolId: assoc.poolId,
          poolName,
          publicationId: assoc.publicationId,
          title: item.title,
          kind: item.kind,
          solved,
          localSolved: solved,
          poolStatus: pool?.status ?? 'missing',
          ...classifyReconcile({ solved, poolStatus: pool?.status }),
        });
      }
      continue;
    }

    // 兼容无 publications 关联的旧/v1 本地条目：只在当前池查得见时纳入，未命中只计 unregistered。
    const fallbackPoolId = currentPoolId ?? 'default';
    if (!item.lastPublicationId || seen.has(seenKey(fallbackPoolId, item.lastPublicationId))) continue;
    const currentMine = mineIndexByPool.get(fallbackPoolId);
    const pool = currentMine?.get(item.lastPublicationId);
    if (!pool) {
      unregistered += 1;
      continue;
    }
    entries.push({
      source: 'local',
      localId: item.id,
      poolId: fallbackPoolId,
      poolName: names.get(fallbackPoolId) ?? null,
      publicationId: pool.id,
      title: item.title,
      kind: item.kind,
      solved: Boolean(item.solved),
      localSolved: Boolean(item.solved),
      poolStatus: pool.status,
      ...classifyReconcile({ solved: Boolean(item.solved), poolStatus: pool.status }),
    });
    seen.add(seenKey(fallbackPoolId, pool.id));
  }

  return { entries, unregistered };
}
