// WiFree 池对账自动化：本地期望状态登记 + 守护轮询时对账。
// 用户定版（2026-12-15）：后台检测包含自身需求状态与定向联系需求；
// 未解决却消失 → 重新发布；已解决还挂着 → 取消；定向联系全部接收，
// 按规则判定接收/取消，并经对方联系方式回复「已接收/已取消」。
// 清单不存凭据；摘要不存联系方式原文（重发时由插件配置补）；
// 选定前不保存对方邮箱/智能体联系方式原文，仅保留协商专用 agent replyChannel（回复后剥除）。
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { judgeDirectedContact } from './delivery.js';

export function defaultDesiredStatePath(env = process.env) {
  return env.WIFREE_WATCH_DESIRED_STATE || join(homedir(), '.wifree', 'pool-desired-state.json');
}
export function defaultOutboxPath(env = process.env) {
  return env.WIFREE_WATCH_OUTBOX || join(homedir(), '.wifree', 'pool-outbox.jsonl');
}

export function emptyDesiredState() {
  return { version: 1, publications: [], invites: [] };
}

export function loadDesiredState(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed && Array.isArray(parsed.publications) && Array.isArray(parsed.invites)) {
      return { version: 1, publications: parsed.publications, invites: parsed.invites };
    }
  } catch { /* 不存在或损坏：空清单 */ }
  return emptyDesiredState();
}

export function saveDesiredState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp-' + process.pid;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

// 摘要入清单前剥掉联系方式原文与精确坐标（坐标本已模糊）；重发时插件配置补联系方式。
export function summaryForRegistry(summary) {
  if (!summary) return summary;
  const { publisher, ...rest } = summary;
  return { ...rest, publisher: { name: publisher?.name ?? '' } };
}

export function registerPublication(state, { poolId = 'default', publicationId, summary, ttlSeconds, solved = false, preparedId = null, now = Date.now() }) {
  const existing = state.publications.find((p) =>
    (publicationId && p.publicationId === publicationId && p.poolId === poolId)
    || (preparedId && p.pendingConfirmation?.preparedId === preparedId && p.poolId === poolId));
  if (existing) {
    if (publicationId) existing.publicationId = publicationId;
    if (summary) existing.summary = summaryForRegistry(summary);
    if (ttlSeconds != null) existing.ttlSeconds = ttlSeconds;
    if (preparedId && existing.pendingConfirmation?.preparedId === preparedId) {
      existing.pendingConfirmation = null;
      if (existing.state === 'awaiting_confirmation') existing.state = 'active';
    }
    // 终态单调：已解决/已撤回/已成交条目不被普通重登回退为未解决。
    if (solved && !existing.solved) existing.solved = true;
    existing.updatedAt = now;
    return existing;
  }
  const entry = {
    localId: randomUUID(), poolId, publicationId: publicationId ?? null,
    solved: Boolean(solved), withdrawn: false,
    state: solved ? 'solved' : 'active',
    terminalStatus: solved ? 'solved' : null,
    pendingConfirmation: null,
    conversationVersion: null, conversationStage: null,
    lastPoolUpdatedAt: null, lastSnapshotAt: null,
    summary: summaryForRegistry(summary),
    ttlSeconds: ttlSeconds ?? null, createdAt: now, updatedAt: now,
    lastAction: null, lastActionAt: null, failureCount: 0, nextRetryAt: null, lastError: null,
  };
  state.publications.push(entry);
  return entry;
}

export function markSolved(state, { publicationId, localId, solved, now = Date.now() }) {
  const entry = state.publications.find((p) =>
    (localId && p.localId === localId) || (publicationId && p.publicationId === publicationId));
  if (!entry) throw new Error('期望清单里找不到这条发布（publicationId/localId 不匹配）。先 pool_publish 或 pool_desired_state register 登记。');
  entry.solved = Boolean(solved);
  if (entry.solved) {
    entry.pendingConfirmation = null;
    if (!entry.terminalStatus) entry.terminalStatus = 'solved';
    entry.state = entry.terminalStatus;
  } else {
    if (entry.terminalStatus === 'solved' || entry.terminalStatus === 'withdrawn') {
      entry.terminalStatus = null;
      entry.withdrawn = false;
    }
    if (!entry.terminalStatus) entry.state = 'active';
  }
  entry.updatedAt = now;
  entry.failureCount = 0;
  entry.nextRetryAt = null;
  return entry;
}

export function markWithdrawn(state, { publicationId, localId, now = Date.now() }) {
  const entry = state.publications.find((p) =>
    (localId && p.localId === localId) || (publicationId && p.publicationId === publicationId));
  if (!entry) return null;
  entry.withdrawn = true;
  entry.pendingConfirmation = null;
  if (!['completed', 'deal'].includes(entry.terminalStatus)) {
    entry.terminalStatus = 'withdrawn';
    entry.state = 'withdrawn';
  }
  entry.updatedAt = now;
  entry.failureCount = 0;
  entry.nextRetryAt = null;
  return entry;
}

export function markTerminal(state, { publicationId, localId, terminalStatus = 'completed', now = Date.now() }) {
  const entry = state.publications.find((p) =>
    (localId && p.localId === localId) || (publicationId && p.publicationId === publicationId));
  if (!entry) return null;
  entry.solved = true;
  entry.pendingConfirmation = null;
  entry.terminalStatus = terminalStatus;
  entry.state = terminalStatus;
  entry.updatedAt = now;
  entry.failureCount = 0;
  entry.nextRetryAt = null;
  return entry;
}

// 时间窗已过：按原时长顺延到从现在起，日志明示。
export function shiftedSummary(summary, now = Date.now()) {
  const tw = summary?.timeWindow;
  if (!tw || tw.endsAt > now) return { summary, shifted: false };
  const duration = tw.endsAt - tw.startsAt;
  const startsAt = now + 60_000;
  return {
    summary: { ...summary, timeWindow: { ...tw, startsAt, endsAt: startsAt + duration } },
    shifted: true,
  };
}

// 判断一条发布是否处于活跃协商中（或已协商成交）：
// 协商中的需求由协商状态机决定选定，守护只做提醒/同步/恢复，不得自动 select 抢选定。
export function isPublicationNegotiating(poolPub, desiredEntry, negotiatingIds = null) {
  const pubId = poolPub?.id ?? desiredEntry?.publicationId ?? null;
  if (pubId && negotiatingIds) {
    if (negotiatingIds instanceof Set ? negotiatingIds.has(pubId) : Array.isArray(negotiatingIds) && negotiatingIds.includes(pubId)) {
      return { active: true, stage: poolPub?.conversation?.stage ?? 'negotiating', reason: '协商中由协商状态机决定选定' };
    }
  }
  if (desiredEntry?.handlingMode === 'negotiation' || desiredEntry?.negotiating === true) {
    return { active: true, stage: poolPub?.conversation?.stage ?? desiredEntry?.conversationStage ?? 'negotiating', reason: '发布策略为协商比价，守护不自动选定' };
  }
  const conv = poolPub?.conversation;
  if (conv && typeof conv === 'object') {
    if (conv.stage === 'deal') {
      return { active: true, stage: 'deal', reason: '协商已成交，守护不再自动选定' };
    }
    if ((conv.participants ?? 0) > 0 && conv.stage !== 'closed') {
      return { active: true, stage: conv.stage ?? 'invited', reason: '存在活跃协商分支，等待协商比价选定' };
    }
  }
  if (desiredEntry?.conversationStage && !['closed'].includes(desiredEntry.conversationStage)) {
    return { active: true, stage: desiredEntry.conversationStage, reason: '本地记录存在活跃协商，等待协商比价选定' };
  }
  return { active: false, stage: null, reason: null };
}

// 对账计划（纯函数）：desired 条目 vs 池中我的发布。
// 状态机单调推进：已成交/已解决/已撤回/已完成终态不被对账回退或重发复活；
// 待确认草稿 awaiting_confirmation 不重复重发。
export function planPublication(entry, poolPub, now = Date.now()) {
  if (entry.nextRetryAt && entry.nextRetryAt > now) return { action: 'wait_retry' };
  const status = poolPub?.status ?? 'missing';
  const convStage = poolPub?.conversation?.stage ?? entry.conversationStage ?? null;
  const isDealOrCompleted = entry.terminalStatus === 'completed'
    || entry.terminalStatus === 'deal'
    || status === 'completed'
    || convStage === 'deal';

  if (isDealOrCompleted) {
    if (status === 'open') return { action: 'withdraw', reason: 'terminal_still_open' };
    if (status === 'locked' && status !== 'completed') return { action: 'complete', reason: 'terminal_still_locked' };
    return { action: 'none', reason: 'terminal_consistent_' + status };
  }
  if (entry.withdrawn || entry.terminalStatus === 'withdrawn') {
    if (status === 'open') return { action: 'withdraw', reason: 'withdrawn_still_open' };
    return { action: 'none', reason: 'withdrawn_consistent_' + status };
  }
  if (entry.solved) {
    if (status === 'open') return { action: 'withdraw', reason: 'solved_still_open' };
    if (status === 'locked') return { action: 'complete', reason: 'solved_still_locked' };
    return { action: 'none', reason: 'solved_consistent_' + status };
  }
  if (status === 'open' || status === 'locked') return { action: 'none', reason: 'unsolved_present_' + status };
  if (entry.state === 'awaiting_confirmation' || entry.pendingConfirmation) {
    return {
      action: 'awaiting_confirmation',
      reason: 'pending_owner_confirmation',
      preparedId: entry.pendingConfirmation?.preparedId ?? null,
    };
  }
  return { action: 'republish', reason: 'unsolved_missing_' + status };
}

// 定向联系判定（纯函数）：已解决→取消；容量满→取消；否则接收。
export function decideInvite({ solved, capacityRemaining, capacityMode }) {
  if (solved) return { decision: 'cancelled', reason: '需求已解决' };
  if (capacityMode !== 'unlimited' && capacityRemaining != null && capacityRemaining <= 0) {
    return { decision: 'cancelled', reason: '名额已满' };
  }
  return { decision: 'accepted', reason: '需求未解决且有名额' };
}

export function replyText({ decision, reason, publicationTitle, text }) {
  if (text) return text;
  const title = publicationTitle ? `「${publicationTitle}」` : '';
  return decision === 'accepted'
    ? `你的联系已被接收：发布${title}已选定你，请按互换的联系方式继续对接。`
    : `你的联系已被取消：发布${title}${reason ? '（' + reason + '）' : ''}，感谢关注。`;
}

// 结构化邮件（规格第 11 节格式）：主题 + 正文首行 JSON + 人话。
export function buildEmailReply({ to, decision, reason, publicationId, publicationTitle, text: customText }) {
  const text = replyText({ decision, reason, publicationTitle, text: customText });
  const structured = {
    publicationId, type: 'confirm', decision, reason,
    intent: decision === 'accepted' ? '联系已接收' : '联系已取消',
  };
  return {
    kind: 'email', status: 'queued', to,
    subject: `[WiFree] 确认 ${(publicationId ?? '').slice(0, 8)} ${publicationTitle ?? ''}`.trim(),
    body: JSON.stringify(structured) + '\n' + text,
    structured, createdAt: new Date().toISOString(),
    note: '真实 SMTP 未接：已落本地发件队列，未发送。',
  };
}

export function appendOutbox(path, item) {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify(item) + '\n', { mode: 0o600 });
}

function pickContact(contacts = []) {
  return contacts.find((c) => c.type === 'agent')
    ?? contacts.find((c) => c.type === 'email')
    ?? contacts.find((c) => c.type === 'website')
    ?? null;
}

function extractAgentReplyChannel(invite) {
  const ch = invite?.replyChannel ?? invite?.card?.replyChannel ?? null;
  if (ch?.type === 'agent' && ch.endpoint) {
    return { type: 'agent', endpoint: ch.endpoint, ...(ch.publicKey ? { publicKey: ch.publicKey } : {}) };
  }
  return null;
}

// 经对方回复通道或选定后互换的联系方式回复。返回 {channel, status}；不回显联系方式原文到日志。
// 选定前只允许使用本次协商专用 agent replyChannel；email 绝不在选定前读取或发送，只记录待回复/靠池状态信号。
export async function sendReply({
  plugin, poolId, invite, decision, reason, publicationTitle, outboxPath, text: customText,
  selected = false, contacts = null, replyChannel = null,
}) {
  const channel = replyChannel ?? extractAgentReplyChannel(invite);
  const text = replyText({ decision, reason, publicationTitle, text: customText });
  if (channel?.type === 'agent' && channel.endpoint) {
    await plugin.agentMessage({
      poolId, agentUrl: channel.endpoint, type: 'confirm',
      publicationId: invite.publicationId,
      content: { decision, reason, publicationTitle, text },
    });
    return { channel: 'agent', status: 'sent' };
  }
  if (!selected) {
    const types = invite?.contactTypes ?? invite?.card?.contactTypes ?? [];
    if (types.includes('email')) {
      return {
        channel: 'pool_signal', status: 'pending_reply',
        note: '选定前不获取对方邮箱原文，已记录待回复，对方通过池状态信号同步。',
      };
    }
    if (types.includes('website')) {
      return { channel: 'website', status: 'manual', note: '对方只有个人网站，无法主动回复，已记录待人工/智能体处理。' };
    }
    return { channel: 'none', status: 'manual', note: '选定前无可用智能体回复通道，已记录待人工/智能体处理。' };
  }
  const contact = pickContact(contacts ?? invite?.contacts ?? invite?.card?.contacts ?? []);
  if (!contact) return { channel: 'none', status: 'manual', note: '邀请未带可回复联系方式，待人工/智能体处理。' };
  if (contact.type === 'agent') {
    await plugin.agentMessage({
      poolId, agentUrl: contact.value, type: 'confirm',
      publicationId: invite.publicationId,
      content: { decision, reason, publicationTitle, text },
    });
    return { channel: 'agent', status: 'sent' };
  }
  if (contact.type === 'email') {
    const mail = buildEmailReply({
      to: contact.value, decision, reason, text: customText,
      publicationId: invite.publicationId, publicationTitle,
    });
    if (outboxPath) appendOutbox(outboxPath, mail);
    return { channel: 'email', status: 'queued', note: mail.note };
  }
  return { channel: 'website', status: 'manual', note: '对方只有个人网站，无法主动回复，已记录待人工/智能体处理。' };
}

function logAction(log, action) {
  log(JSON.stringify({ kind: 'wifree-pool-reconcile', ...action }));
}

function toIdSet(value) {
  if (!value) return null;
  if (value instanceof Set) return value;
  if (Array.isArray(value)) return new Set(value);
  return null;
}

// 单池对账一轮。plugin 需提供 inbox/myPublications/publish/agentMessage/budget。
// 返回本轮动作记录数组。readOnly 时只计划不执行、不写清单。
export async function reconcileOnce({
  plugin, poolId = 'default', inbox, state, desiredStatePath, outboxPath,
  autoAccept = true, maxActions = 10, readOnly = false, delivery = null, buyerPoints = {},
  negotiatingPublicationIds = null, localTruth = null, snapshotAt = null,
  log = console.log, now = () => Date.now(),
} = {}) {
  const actions = [];
  const at = now();
  const pubs = new Map((inbox.myPublications ?? []).map((p) => [p.id, p]));
  const titles = new Map((inbox.myPublications ?? []).map((p) => [p.id, p.summary?.title ?? '']));
  const inboxInviteById = new Map((inbox.receivedInvites ?? []).map((inv) => [inv.id, inv]));
  const negotiatingSet = toIdSet(negotiatingPublicationIds);
  const solvedTruth = toIdSet(localTruth?.solvedPublicationIds);
  const withdrawnTruth = toIdSet(localTruth?.withdrawnPublicationIds);
  let budgetLeft = maxActions;
  const record = (action) => { actions.push(action); logAction(log, action); };

  // 先把个人端真相与池端终态/单调信号同步到期望清单，供后续邀请判定与发布对账使用。
  const stalePubLocalIds = new Set();
  for (const entry of state.publications.filter((p) => p.poolId === poolId)) {
    const pub = entry.publicationId ? pubs.get(entry.publicationId) : null;
    if (snapshotAt != null && entry.lastSnapshotAt != null && snapshotAt < entry.lastSnapshotAt) {
      stalePubLocalIds.add(entry.localId);
      record({
        action: 'stale_snapshot_ignored', poolId, localId: entry.localId,
        publicationId: entry.publicationId, snapshotAt, lastSnapshotAt: entry.lastSnapshotAt,
      });
      continue;
    }
    if (pub?.updatedAt != null && entry.lastPoolUpdatedAt != null && pub.updatedAt < entry.lastPoolUpdatedAt) {
      stalePubLocalIds.add(entry.localId);
      record({
        action: 'stale_snapshot_ignored', poolId, localId: entry.localId,
        publicationId: entry.publicationId, poolUpdatedAt: pub.updatedAt, lastPoolUpdatedAt: entry.lastPoolUpdatedAt,
      });
      continue;
    }
    if (!readOnly) {
      if (snapshotAt != null) entry.lastSnapshotAt = Math.max(entry.lastSnapshotAt ?? 0, snapshotAt);
      if (pub?.updatedAt != null) entry.lastPoolUpdatedAt = Math.max(entry.lastPoolUpdatedAt ?? 0, pub.updatedAt);
      if (entry.publicationId && withdrawnTruth?.has(entry.publicationId)) {
        markWithdrawn(state, { localId: entry.localId, now: at });
      }
      if (entry.publicationId && solvedTruth?.has(entry.publicationId) && !entry.solved) {
        markSolved(state, { localId: entry.localId, solved: true, now: at });
      }
      if (pub?.conversation && typeof pub.conversation === 'object') {
        const incomingVer = pub.conversation.version ?? null;
        const currentVer = entry.conversationVersion ?? null;
        const staleConv = incomingVer != null && currentVer != null && incomingVer < currentVer;
        if (!staleConv) {
          if (incomingVer != null) entry.conversationVersion = Math.max(currentVer ?? 0, incomingVer);
          if (entry.conversationStage !== 'deal') {
            entry.conversationStage = pub.conversation.stage ?? entry.conversationStage;
          }
        }
      }
      if (pub?.status === 'completed' || pub?.conversation?.stage === 'deal') {
        markTerminal(state, {
          localId: entry.localId,
          terminalStatus: pub?.status === 'completed' ? 'completed' : 'deal',
          now: at,
        });
      }
      // 池中已重新出现 open/locked 时自动清理旧的待确认重发草稿。
      if ((pub?.status === 'open' || pub?.status === 'locked') && entry.pendingConfirmation?.action === 'republish') {
        entry.pendingConfirmation = null;
        if (entry.state === 'awaiting_confirmation') entry.state = 'active';
      }
    }
  }

  // 1A) 定向联系决策阶段：只处理池中 pending 邀请；决策落账后不再重复决策。
  // 需求处于协商中时不得自动 select 抢选定，只提醒/同步/恢复。
  const roundSelectedContacts = new Map();
  const decidedInThisRound = new Set();

  for (const invite of inbox.receivedInvites ?? []) {
    if (invite.status !== 'pending') continue;
    let entry = state.invites.find((i) => i.inviteId === invite.id && i.poolId === poolId);
    if (!entry) {
      entry = {
        inviteId: invite.id, poolId, publicationId: invite.publicationId,
        publicationTitle: titles.get(invite.publicationId) ?? '',
        fromName: invite.card?.name ?? '',
        contactTypes: invite.card?.contactTypes ?? (invite.card?.contacts ?? []).map((c) => c.type),
        // 选定前不保存对方 email/agent 原文；只保存本次协商专用 agent replyChannel（回复后剥除）。
        contacts: [],
        replyChannel: extractAgentReplyChannel(invite),
        decision: 'pending', reason: null, reply: null,
        state: 'pending', pendingConfirmation: null,
        receivedAt: invite.createdAt ?? at, decidedAt: null, failureCount: 0, nextRetryAt: null,
      };
      if (!readOnly) state.invites.push(entry);
      record({ action: 'invite_registered', poolId, inviteId: invite.id, publicationId: invite.publicationId, readOnly });
    } else if (entry.contacts?.length) {
      // 旧清单兼容：历史记录若含联系方式原文，在选定前读取时立即剥离。
      entry.contacts = [];
    }
    if (!autoAccept || entry.decision !== 'pending') continue;
    if (entry.state === 'awaiting_confirmation' || entry.pendingConfirmation) continue;
    if (entry.nextRetryAt && entry.nextRetryAt > at) continue;
    if (budgetLeft <= 0) { record({ action: 'deferred', reason: 'max_actions', inviteId: invite.id }); continue; }

    const desired = state.publications.find((p) => p.publicationId === invite.publicationId && p.poolId === poolId);
    const pub = pubs.get(invite.publicationId);
    let { decision, reason } = decideInvite({
      solved: Boolean(desired?.solved || desired?.withdrawn || ['completed', 'deal'].includes(desired?.terminalStatus)),
      capacityRemaining: pub?.capacity?.remaining ?? null,
      capacityMode: pub?.capacity?.mode ?? desired?.summary?.capacity?.mode,
    });

    // 协商比价保护：处于协商中（或已协商成交）的需求，守护绝不自动 select 抢选定。
    const negotiating = isPublicationNegotiating(pub, desired, negotiatingSet);
    if (decision === 'accepted' && negotiating.active) {
      record({
        action: 'invite_negotiating_deferred', poolId, inviteId: invite.id,
        publicationId: invite.publicationId, stage: negotiating.stage,
        reason: negotiating.reason, readOnly,
      });
      continue;
    }

    // 距离判定（配了配送配置才接）：买家精确坐标只从本地取，永不进池子。
    // 范围内接收带距离/档位/费；超出取消说明；无地址请求补地址、不误杀（保持待处理）。
    let replyCustomText = entry.replyText ?? null;
    let needAddress = null;
    if (delivery && decision === 'accepted') {
      const buyerPoint = buyerPoints[invite.id] ?? buyerPoints[invite.publicationId] ?? invite.buyerPoint ?? null;
      const judged = judgeDirectedContact({ shop: { delivery }, buyerPoint });
      if (judged.decision === 'decline') {
        decision = 'cancelled'; reason = '超出配送范围'; replyCustomText = judged.replyText;
      } else if (judged.decision === 'accept') {
        reason = '在配送范围内'; replyCustomText = judged.replyText;
      } else {
        needAddress = judged;
      }
    }
    if (needAddress) {
      if (readOnly) {
        record({ action: 'would_request_address', poolId, inviteId: invite.id, reason: needAddress.reason, readOnly: true });
        continue;
      }
      if (entry.addressRequestedAt) continue; // 已请求过，等买家补地址，不重复打扰
      budgetLeft -= 1;
      try {
        const reply = await sendReply({
          plugin, poolId, invite: entry, decision: 'need_address', reason: needAddress.reason,
          publicationTitle: entry.publicationTitle, outboxPath, text: needAddress.replyText,
          selected: false, replyChannel: entry.replyChannel,
        });
        entry.addressRequestedAt = at;
        entry.reply = { ...reply, at, kind: 'need_address' };
        record({ action: 'invite_need_address', poolId, inviteId: invite.id, publicationId: invite.publicationId, reason: needAddress.reason, replyChannel: reply.channel, replyStatus: reply.status });
      } catch (error) {
        entry.failureCount = (entry.failureCount ?? 0) + 1;
        entry.nextRetryAt = at + Math.min(60_000 * 2 ** entry.failureCount, 30 * 60_000);
        record({ action: 'invite_need_address_failed', poolId, inviteId: invite.id, error: error.message, nextRetryAt: entry.nextRetryAt });
      }
      continue;
    }
    if (readOnly) {
      record({ action: 'would_decide_invite', poolId, inviteId: invite.id, decision, reason, readOnly: true });
      continue;
    }
    budgetLeft -= 1;
    try {
      let selectedContacts = [];
      let selectedReplyChannel = entry.replyChannel;
      let manageResult = null;
      try {
        manageResult = await plugin.myPublications({
          poolId, action: decision === 'accepted' ? 'select' : 'decline',
          publicationId: invite.publicationId, inviteId: invite.id,
        });
      } catch (error) {
        if (decision === 'accepted') {
          // 选定失败（如名额刚被占）→ 转取消并回复。
          decision = 'cancelled'; reason = '名额已被占（' + error.message + '）';
          manageResult = await plugin.myPublications({
            poolId, action: 'decline', publicationId: invite.publicationId, inviteId: invite.id,
          }).catch(() => null);
        } else throw error;
      }
      if (manageResult?.needsConfirmation === true) {
        entry.state = 'awaiting_confirmation';
        entry.pendingConfirmation = {
          action: decision === 'accepted' ? 'select' : 'decline',
          decision, reason, preparedId: manageResult.preparedId ?? null,
          createdAt: at, note: manageResult.note ?? '',
        };
        record({
          action: 'invite_awaiting_confirmation', poolId, inviteId: invite.id,
          publicationId: invite.publicationId, decision,
          preparedId: manageResult.preparedId ?? null, reason,
        });
        continue;
      }
      if (decision === 'accepted') {
        selectedContacts = manageResult?.selectedInvite?.card?.contacts ?? [];
        selectedReplyChannel = selectedReplyChannel ?? extractAgentReplyChannel(manageResult?.selectedInvite);
      }
      // 决策立即落账：与回复投递解耦，后续回复失败只重试投递不重复决策。
      entry.decision = decision;
      entry.reason = reason;
      entry.decidedAt = at;
      entry.replyText = replyCustomText;
      entry.replyChannel = selectedReplyChannel;
      entry.reply = { status: 'pending', at };
      entry.state = decision;
      entry.pendingConfirmation = null;
      entry.failureCount = 0;
      entry.nextRetryAt = null;
      if (selectedContacts.length) roundSelectedContacts.set(entry.inviteId, selectedContacts);
      decidedInThisRound.add(entry.inviteId);
      // 本地容量估算递减，防同轮超选。
      if (decision === 'accepted' && pub?.capacity?.remaining != null) pub.capacity.remaining -= 1;
    } catch (error) {
      entry.failureCount = (entry.failureCount ?? 0) + 1;
      entry.nextRetryAt = at + Math.min(60_000 * 2 ** entry.failureCount, 30 * 60_000);
      record({ action: 'invite_decide_failed', poolId, inviteId: invite.id, error: error.message, nextRetryAt: entry.nextRetryAt });
    }
  }

  // 1B) 回复投递阶段（独立于 invite.status === 'pending'）：
  // 即使邀请在池中已变为 selected/expired，本地未成功投递的回复仍按退避重试，绝不重复调用 select/decline。
  if (!readOnly) {
    for (const entry of state.invites.filter((i) => i.poolId === poolId)) {
      if (entry.decision !== 'accepted' && entry.decision !== 'cancelled') continue;
      const replyStatus = entry.reply?.status;
      if (replyStatus && replyStatus !== 'pending' && replyStatus !== 'failed') continue;
      if (entry.nextRetryAt && entry.nextRetryAt > at) continue;
      const isFreshDecision = decidedInThisRound.has(entry.inviteId);
      if (!isFreshDecision) {
        if (budgetLeft <= 0) {
          record({ action: 'deferred', reason: 'max_actions', inviteId: entry.inviteId });
          continue;
        }
        budgetLeft -= 1;
      }
      const inboxInvite = inboxInviteById.get(entry.inviteId);
      const selectedContacts = entry.decision === 'accepted'
        ? (roundSelectedContacts.get(entry.inviteId)
          ?? (inboxInvite?.status === 'selected' ? (inboxInvite.card?.contacts ?? []) : []))
        : [];
      const replyChannel = entry.replyChannel ?? extractAgentReplyChannel(inboxInvite);
      try {
        const reply = await sendReply({
          plugin, poolId, invite: entry, decision: entry.decision, reason: entry.reason,
          text: entry.replyText ?? null,
          publicationTitle: entry.publicationTitle, outboxPath,
          selected: entry.decision === 'accepted',
          contacts: selectedContacts,
          replyChannel,
        });
        entry.reply = { ...reply, at };
        entry.failureCount = 0;
        entry.nextRetryAt = null;
        entry.contacts = [];
        if (reply.status === 'sent' || reply.status === 'queued' || reply.status === 'pending_reply') {
          entry.replyChannel = null;
        }
        record({
          action: isFreshDecision
            ? (entry.decision === 'accepted' ? 'invite_accepted' : 'invite_cancelled')
            : 'invite_reply_delivered',
          poolId, inviteId: entry.inviteId, publicationId: entry.publicationId,
          ...(isFreshDecision ? {} : { decision: entry.decision }),
          reason: entry.reason, replyChannel: reply.channel, replyStatus: reply.status,
        });
      } catch (error) {
        entry.failureCount = (entry.failureCount ?? 0) + 1;
        entry.nextRetryAt = at + Math.min(60_000 * 2 ** entry.failureCount, 30 * 60_000);
        entry.reply = { status: 'failed', error: error.message, at };
        entry.contacts = [];
        record({
          action: 'invite_reply_failed', poolId, inviteId: entry.inviteId,
          publicationId: entry.publicationId, decision: entry.decision,
          error: error.message, nextRetryAt: entry.nextRetryAt,
        });
      }
    }
  }

  // 2) 自身发布对账：消失重发 / 已解决取消 / 待确认草稿保留。
  for (const entry of state.publications.filter((p) => p.poolId === poolId)) {
    if (stalePubLocalIds.has(entry.localId)) continue;
    const pub = entry.publicationId ? pubs.get(entry.publicationId) : null;
    const plan = planPublication(entry, pub, at);
    if (plan.action === 'none' || plan.action === 'wait_retry' || plan.action === 'awaiting_confirmation') continue;
    if (budgetLeft <= 0) { record({ action: 'deferred', reason: 'max_actions', localId: entry.localId }); continue; }
    if (readOnly) {
      record({ action: 'would_' + plan.action, poolId, localId: entry.localId, publicationId: entry.publicationId, reason: plan.reason, readOnly: true });
      continue;
    }
    budgetLeft -= 1;
    try {
      if (plan.action === 'republish') {
        const { summary, shifted } = shiftedSummary(entry.summary, at);
        const result = await plugin.publish({
          poolId, summary, ttlSeconds: entry.ttlSeconds ?? undefined, reconcile: true,
        });
        if (result?.needsConfirmation === true || (!result?.publicationId && result?.preparedId)) {
          // 确认模式：不覆写原 publicationId，落为 awaiting_confirmation 待确认草稿。
          entry.state = 'awaiting_confirmation';
          entry.pendingConfirmation = {
            action: 'republish',
            preparedId: result.preparedId ?? null,
            summary: summaryForRegistry(result.summary ?? summary),
            createdAt: at,
            note: result.note ?? '',
          };
          entry.lastAction = 'awaiting_confirmation';
          entry.lastActionAt = at;
          entry.failureCount = 0; entry.nextRetryAt = null; entry.lastError = null; entry.updatedAt = at;
          record({
            action: 'republish_awaiting_confirmation', poolId, localId: entry.localId,
            publicationId: entry.publicationId, preparedId: result.preparedId ?? null,
            reason: plan.reason, timeWindowShifted: shifted,
          });
          continue;
        }
        entry.publicationId = result.publicationId;
        entry.summary = summaryForRegistry(result.summary ?? summary);
        entry.state = 'active';
        entry.pendingConfirmation = null;
        record({
          action: 'republished', poolId, localId: entry.localId,
          publicationId: result.publicationId, reason: plan.reason, timeWindowShifted: shifted,
        });
      } else {
        const result = await plugin.myPublications({ poolId, action: plan.action, publicationId: entry.publicationId });
        if (result?.needsConfirmation === true) {
          entry.state = 'awaiting_confirmation';
          entry.pendingConfirmation = {
            action: plan.action,
            preparedId: result.preparedId ?? null,
            createdAt: at,
            note: result.note ?? '',
          };
          entry.lastAction = 'awaiting_confirmation';
          entry.lastActionAt = at;
          entry.failureCount = 0; entry.nextRetryAt = null; entry.lastError = null; entry.updatedAt = at;
          record({
            action: plan.action + '_awaiting_confirmation', poolId, localId: entry.localId,
            publicationId: entry.publicationId, preparedId: result.preparedId ?? null, reason: plan.reason,
          });
          continue;
        }
        entry.pendingConfirmation = null;
        if (plan.action === 'complete') {
          entry.terminalStatus = 'completed';
          entry.state = 'completed';
        } else if (entry.withdrawn) {
          entry.state = 'withdrawn';
        } else {
          entry.state = 'solved';
        }
        record({ action: plan.action === 'withdraw' ? 'withdrawn' : 'completed', poolId, localId: entry.localId, publicationId: entry.publicationId, reason: plan.reason });
      }
      entry.lastAction = plan.action; entry.lastActionAt = at;
      entry.failureCount = 0; entry.nextRetryAt = null; entry.lastError = null; entry.updatedAt = at;
    } catch (error) {
      entry.failureCount = (entry.failureCount ?? 0) + 1;
      entry.nextRetryAt = at + Math.min(60_000 * 2 ** entry.failureCount, 30 * 60_000);
      entry.lastError = error.message;
      record({ action: plan.action + '_failed', poolId, localId: entry.localId, error: error.message, nextRetryAt: entry.nextRetryAt });
    }
  }

  if (!readOnly && desiredStatePath) saveDesiredState(desiredStatePath, state);
  return actions;
}

export function desiredStateExists(path) {
  return existsSync(path);
}
