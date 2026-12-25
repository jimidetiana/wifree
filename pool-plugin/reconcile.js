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

export function registerPublication(state, { poolId = 'default', publicationId, summary, ttlSeconds, solved = false, now = Date.now() }) {
  const existing = state.publications.find((p) =>
    (publicationId && p.publicationId === publicationId && p.poolId === poolId));
  if (existing) {
    if (summary) existing.summary = summaryForRegistry(summary);
    if (ttlSeconds != null) existing.ttlSeconds = ttlSeconds;
    existing.updatedAt = now;
    return existing;
  }
  const entry = {
    localId: randomUUID(), poolId, publicationId: publicationId ?? null,
    solved: Boolean(solved), summary: summaryForRegistry(summary),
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

// 对账计划（纯函数）：desired 条目 vs 池中我的发布。
export function planPublication(entry, poolPub, now = Date.now()) {
  if (entry.nextRetryAt && entry.nextRetryAt > now) return { action: 'wait_retry' };
  const status = poolPub?.status ?? 'missing';
  if (entry.solved) {
    if (status === 'open') return { action: 'withdraw', reason: 'solved_still_open' };
    if (status === 'locked') return { action: 'complete', reason: 'solved_still_locked' };
    return { action: 'none', reason: 'solved_consistent_' + status };
  }
  if (status === 'open' || status === 'locked') return { action: 'none', reason: 'unsolved_present_' + status };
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

// 单池对账一轮。plugin 需提供 inbox/myPublications/publish/agentMessage/budget。
// 返回本轮动作记录数组。readOnly 时只计划不执行、不写清单。
export async function reconcileOnce({
  plugin, poolId = 'default', inbox, state, desiredStatePath, outboxPath,
  autoAccept = true, maxActions = 10, readOnly = false, delivery = null, buyerPoints = {},
  log = console.log, now = () => Date.now(),
} = {}) {
  const actions = [];
  const at = now();
  const pubs = new Map((inbox.myPublications ?? []).map((p) => [p.id, p]));
  const titles = new Map((inbox.myPublications ?? []).map((p) => [p.id, p.summary?.title ?? '']));
  let budgetLeft = maxActions;
  const record = (action) => { actions.push(action); logAction(log, action); };

  // 1) 定向联系：全部接收进清单，按规则判定并回复。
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
        receivedAt: invite.createdAt ?? at, decidedAt: null, failureCount: 0, nextRetryAt: null,
      };
      if (!readOnly) state.invites.push(entry);
      record({ action: 'invite_registered', poolId, inviteId: invite.id, publicationId: invite.publicationId, readOnly });
    } else if (entry.contacts?.length) {
      // 旧清单兼容：历史记录若含联系方式原文，在选定前读取时立即剥离。
      entry.contacts = [];
    }
    if (!autoAccept || entry.decision !== 'pending' && entry.reply?.status !== 'failed') continue;
    if (entry.nextRetryAt && entry.nextRetryAt > at) continue;
    if (budgetLeft <= 0) { record({ action: 'deferred', reason: 'max_actions', inviteId: invite.id }); continue; }

    const desired = state.publications.find((p) => p.publicationId === invite.publicationId && p.poolId === poolId);
    const pub = pubs.get(invite.publicationId);
    let { decision, reason } = entry.decision !== 'pending'
      ? { decision: entry.decision, reason: entry.reason }
      : decideInvite({
        solved: desired?.solved ?? false,
        capacityRemaining: pub?.capacity?.remaining ?? null,
        capacityMode: pub?.capacity?.mode ?? desired?.summary?.capacity?.mode,
      });
    // 距离判定（配了配送配置才接）：买家精确坐标只从本地取，永不进池子。
    // 范围内接收带距离/档位/费；超出取消说明；无地址请求补地址、不误杀（保持待处理）。
    let replyCustomText = entry.replyText ?? null;
    let needAddress = null;
    if (delivery && entry.decision === 'pending' && decision === 'accepted') {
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
      if (entry.decision === 'pending') {
        // 池内动作：接收=select 占名额（此时才互换联系方式原文）；取消=decline 失效邀请。
        try {
          const manageResult = await plugin.myPublications({
            poolId, action: decision === 'accepted' ? 'select' : 'decline',
            publicationId: invite.publicationId, inviteId: invite.id,
          });
          if (decision === 'accepted') {
            selectedContacts = manageResult?.selectedInvite?.card?.contacts ?? [];
            selectedReplyChannel = selectedReplyChannel ?? extractAgentReplyChannel(manageResult?.selectedInvite);
          }
        } catch (error) {
          if (decision === 'accepted') {
            // 选定失败（如名额刚被占）→ 转取消并回复。
            decision = 'cancelled'; reason = '名额已被占（' + error.message + '）';
            await plugin.myPublications({
              poolId, action: 'decline', publicationId: invite.publicationId, inviteId: invite.id,
            }).catch(() => {});
          } else throw error;
        }
        entry.decision = decision; entry.reason = reason; entry.decidedAt = at; entry.replyText = replyCustomText;
        // 本地容量估算递减，防同轮超选。
        if (decision === 'accepted' && pub?.capacity?.remaining != null) pub.capacity.remaining -= 1;
      }
      const reply = await sendReply({
        plugin, poolId, invite: entry, decision, reason, text: replyCustomText,
        publicationTitle: entry.publicationTitle, outboxPath,
        selected: decision === 'accepted',
        contacts: selectedContacts,
        replyChannel: selectedReplyChannel,
      });
      entry.reply = { ...reply, at };
      entry.failureCount = 0; entry.nextRetryAt = null;
      entry.contacts = [];
      if (reply.status === 'sent' || reply.status === 'queued' || reply.status === 'pending_reply') {
        entry.replyChannel = null;
      }
      record({
        action: decision === 'accepted' ? 'invite_accepted' : 'invite_cancelled',
        poolId, inviteId: invite.id, publicationId: invite.publicationId,
        reason, replyChannel: reply.channel, replyStatus: reply.status,
      });
    } catch (error) {
      entry.failureCount = (entry.failureCount ?? 0) + 1;
      entry.nextRetryAt = at + Math.min(60_000 * 2 ** entry.failureCount, 30 * 60_000);
      if (entry.decision !== 'pending') entry.reply = { status: 'failed', error: error.message, at };
      record({ action: 'invite_decide_failed', poolId, inviteId: invite.id, error: error.message, nextRetryAt: entry.nextRetryAt });
    }
  }

  // 2) 自身发布对账：消失重发 / 已解决取消。
  for (const entry of state.publications.filter((p) => p.poolId === poolId)) {
    const pub = entry.publicationId ? pubs.get(entry.publicationId) : null;
    const plan = planPublication(entry, pub, at);
    if (plan.action === 'none' || plan.action === 'wait_retry') continue;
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
        entry.publicationId = result.publicationId;
        entry.summary = summaryForRegistry(result.summary ?? summary);
        record({
          action: 'republished', poolId, localId: entry.localId,
          publicationId: result.publicationId, reason: plan.reason, timeWindowShifted: shifted,
        });
      } else {
        await plugin.myPublications({ poolId, action: plan.action, publicationId: entry.publicationId });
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
