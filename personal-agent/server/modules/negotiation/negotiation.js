// 需求协商服务（docs/need-conversation.md 最小版）：
// 对话挂一条需求发布，发布者与每个应答者一个分支；消息本体经智能体
// 地址签名直连、只存双方个人端（negotiation_* 表），池子只更新
// conversation 信号（参与者数/阶段/活动时间/未读哈希）。
// 邀请即建分支入口并互换智能体地址；选定映射为 accept + 池 select。
import { createHash, randomUUID } from 'node:crypto';
import { signAgentMessage } from '@wifree/shared/agent-message.js';
import {
  marketSignalOf, NegotiationError, negotiationLimits, negotiationMessageHash,
  normalizeNegotiationNote, normalizeNegotiationPayload, rankNegotiationBranches,
  validateNegotiationMessage,
} from '@wifree/shared/negotiation.js';
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';

function unreadHash(branchId, role) {
  return createHash('sha256').update(branchId + ':' + role).digest('hex').slice(0, 32);
}

export function createNegotiationService(deps) {
  const {
    store, clock = Date.now, request = fetch,
    identityName, publicAgentUrl, inviteToPublication, selectInvite, declineInvite,
    publicationMeta, createOrderDraft, poolClient,
  } = deps;

  function branchView(branch) {
    const messages = store.negotiationMessages(branch.branchId);
    const lastOffer = [...messages].reverse().find((m) => ['quote', 'counter'].includes(m.type));
    return {
      ...branch,
      currentPriceCents: branch.quoteSnapshot?.priceCents ?? lastOffer?.payload.priceCents ?? null,
      messageCount: messages.length,
      messages,
    };
  }

  function threadView(threadId) {
    const branches = store.negotiationBranches(threadId).map(branchView);
    const role = branches[0]?.role ?? null;
    return {
      threadId,
      role,
      title: branches[0]?.title ?? '',
      branches,
      // 发布者看全部分支比价；应答者只见聚合区间（防贴身压价）。
      ...(role === 'publisher'
        ? { comparison: rankNegotiationBranches(branches) }
        : { marketSignal: branches[0]?.marketSignal ?? { quoteCount: 0, priceRangeCents: null } }),
    };
  }

  async function syncSignal(threadId, unreadRole) {
    try {
      const client = poolClient?.();
      if (!client?.v2?.conversationSignal) return;
      const branches = store.negotiationBranches(threadId);
      if (!branches.length) return;
      const stage = branches.some((b) => b.stage === 'deal') ? 'deal'
        : branches.every((b) => b.stage === 'closed') ? 'closed'
          : branches.map((b) => b.stage).sort().at(-1);
      await client.v2.conversationSignal(threadId, {
        participants: Math.min(branches.length, negotiationLimits.maxBranches),
        stage,
        lastActivityAt: clock(),
        unreadFor: unreadRole ? branches.map((b) => unreadHash(b.branchId, unreadRole)) : [],
      });
    } catch { /* 信号同步失败不挡协商，守护下一轮可补。 */ }
  }

  function ensureBranch({ branchId, threadId, role, title, peerName, peerEndpoint, budgetCents }) {
    const existing = store.negotiationBranch(branchId);
    if (existing) {
      const patch = {};
      if (peerEndpoint && existing.peerEndpoint !== peerEndpoint) patch.peerEndpoint = peerEndpoint;
      if (peerName && !existing.peerName) patch.peerName = peerName;
      if (title && !existing.title) patch.title = title;
      if (budgetCents != null && existing.budgetCents == null) patch.budgetCents = budgetCents;
      if (Object.keys(patch).length) {
        return store.saveNegotiationBranch({ ...existing, ...patch, updatedAt: clock() });
      }
      return existing;
    }
    if (role === 'publisher') {
      const branches = store.negotiationBranches(threadId);
      if (branches.length >= negotiationLimits.maxBranches) {
        throw new NegotiationError('branch_limit', '该需求协商分支已达上限（' + negotiationLimits.maxBranches + ' 个）。');
      }
    }
    const now = clock();
    return store.saveNegotiationBranch({
      branchId, threadId, role, stage: 'invited', title: title ?? '',
      peerName: peerName ?? '', peerEndpoint: peerEndpoint ?? '',
      budgetCents: budgetCents ?? null, belowCost: false,
      needsOwner: false, ownerReason: '', ownerApproved: false,
      ownerApprovedBelowCost: false, quoteSnapshot: null,
      marketSignal: null, orderDraftId: null, createdAt: now, updatedAt: now,
    });
  }

  function applyResult(branch, result) {
    return store.saveNegotiationBranch({
      ...branch,
      stage: result.stage,
      belowCost: result.belowCost,
      needsOwner: result.needsOwner,
      ownerReason: result.ownerReason,
      ownerApprovedBelowCost: result.ownerApprovedBelowCost ?? Boolean(branch.ownerApprovedBelowCost),
      quoteSnapshot: branch.quoteSnapshot ?? result.quoteSnapshot ?? null,
      updatedAt: clock(),
    });
  }

  async function maybeCreateDraft(branch, agreedPriceCents) {
    if (branch.orderDraftId || !createOrderDraft) return branch;
    const finalPriceCents = branch.quoteSnapshot?.priceCents ?? agreedPriceCents;
    const draft = createOrderDraft(branch, finalPriceCents);
    if (!draft) return branch;
    return store.saveNegotiationBranch({ ...branch, orderDraftId: draft.id, updatedAt: clock() });
  }

  // 发送一条协商消息：引擎自检 → 签名直连对方 /agent → 落本地记录。
  // 对方拒收（收敛拦截等）时本地不落账，错误原样回给助手修正。
  async function sendMessage(branch, type, rawPayload, note) {
    const effectiveRaw = type === 'accept' && branch.role === 'publisher'
      && branch.belowCost && branch.ownerApprovedBelowCost
      ? { ...(rawPayload ?? {}), ownerApprovedBelowCost: true }
      : rawPayload;
    const payload = normalizeNegotiationPayload(type, effectiveRaw);
    const cleanNote = normalizeNegotiationNote(note);
    const messages = store.negotiationMessages(branch.branchId);
    const from = branch.role;
    const result = validateNegotiationMessage({
      branch, messages, from, type, payload, note: cleanNote, now: clock(),
    });
    if (!branch.peerEndpoint) {
      throw new InputError('对方还没有智能体地址，无法直连协商；请先邀请并等对方个人端开启智能体端点。', 503);
    }
    const seq = messages.length + 1;
    const message = {
      id: randomUUID(), branchId: branch.branchId, threadId: branch.threadId,
      seq, from, type, payload, note: cleanNote,
      prevHash: messages.at(-1)?.hash ?? 'genesis', sentAt: clock(),
    };
    message.hash = negotiationMessageHash(message);
    const identity = store.agentIdentity();
    const envelope = signAgentMessage({
      type: 'negotiate', publicationId: branch.threadId,
      content: {
        negotiation: message,
        senderEndpoint: publicAgentUrl(),
        title: branch.title,
        // 发布者回复时附聚合市场信号（延迟一轮：应答者只见区间不见实时单笔）。
        ...(branch.role === 'publisher'
          ? { marketSignal: marketSignalOf(store.negotiationBranches(branch.threadId).map(branchView)) } : {}),
      },
      senderName: identityName(), privateKey: identity.privateKey, createdAt: clock(),
    });
    let response;
    try {
      response = await request(branch.peerEndpoint, {
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
      });
    } catch {
      throw new InputError('无法连接到对方智能体地址，协商消息未发送。', 503);
    }
    const receipt = await response.json().catch(() => null);
    if (!response.ok) {
      throw new InputError(receipt?.error || '对方个人端拒收协商消息。', response.status);
    }
    store.insertNegotiationMessage(message);
    let updated = applyResult(branch, result);
    if (result.stage === 'deal') updated = await maybeCreateDraft(updated, result.agreedPriceCents);
    await syncSignal(branch.threadId, branch.role === 'publisher' ? 'responder' : 'publisher');
    return { branch: branchView(updated), message, receipt };
  }

  // 接收对方协商消息（/agent 信封已验签）：引擎校验后落账。
  async function receive(envelope) {
    const content = jsonObject(envelope.content, '协商信封');
    const incoming = jsonObject(content.negotiation, '协商消息');
    const threadId = field(incoming.threadId, '需求发布编号', 64, { required: true });
    const branchId = field(incoming.branchId, '协商分支编号', 64, { required: true });
    const from = incoming.from;
    if (!['publisher', 'responder'].includes(from)) throw new InputError('协商消息 from 无效。', 400);
    const role = from === 'publisher' ? 'responder' : 'publisher';
    const meta = role === 'publisher' ? publicationMeta?.(threadId) : null;
    const branch = ensureBranch({
      branchId, threadId, role,
      title: content.title || meta?.title || '',
      peerName: envelope.sender?.name ?? '',
      peerEndpoint: content.senderEndpoint || '',
      budgetCents: meta?.budgetCents ?? null,
    });
    if (branch.role === from) {
      throw new NegotiationError('bad_role', '协商消息发送方角色与本端冲突，已拒收。');
    }
    const messages = store.negotiationMessages(branchId);
    if (messages.some((m) => m.id === incoming.id)) {
      return { ok: true, duplicate: true, stage: branch.stage };
    }
    if (incoming.seq !== messages.length + 1) {
      throw new NegotiationError('seq_gap', '协商消息序号不连续（期望 ' + (messages.length + 1) + '，收到 ' + incoming.seq + '），已拒收请重发。');
    }
    if (incoming.prevHash !== (messages.at(-1)?.hash ?? 'genesis')) {
      throw new NegotiationError('hash_mismatch', '协商消息哈希链对不上，已拒收。');
    }
    const payload = normalizeNegotiationPayload(incoming.type, incoming.payload);
    const note = normalizeNegotiationNote(incoming.note);
    const result = validateNegotiationMessage({
      branch, messages, from, type: incoming.type, payload, note, now: clock(),
    });
    const message = {
      id: field(incoming.id, '消息编号', 64, { required: true }),
      branchId, threadId, seq: incoming.seq, from, type: incoming.type,
      payload, note, prevHash: incoming.prevHash,
      sentAt: Number.isSafeInteger(incoming.sentAt) ? incoming.sentAt : clock(),
    };
    message.hash = negotiationMessageHash(message);
    store.insertNegotiationMessage(message);
    let updated = applyResult({
      ...branch,
      ...(content.marketSignal ? { marketSignal: content.marketSignal } : {}),
    }, result);
    if (result.stage === 'deal') updated = await maybeCreateDraft(updated, result.agreedPriceCents);
    await syncSignal(threadId, role);
    return {
      ok: true, stage: updated.stage, belowCost: updated.belowCost,
      needsOwner: updated.needsOwner, ownerReason: updated.ownerReason,
      orderDraftId: updated.orderDraftId,
    };
  }

  function requireBranch(branchId) {
    const branch = store.negotiationBranch(field(branchId, '协商分支编号', 64, { required: true }));
    if (!branch) throw new InputError('协商分支不存在。', 404);
    return branch;
  }

  // 助手工具 negotiate 的统一入口（action 分发，与 pool_manage 同风格）。
  async function negotiate(args = {}) {
    const action = field(args.action, '协商动作', 30, { required: true });
    if (action === 'status') {
      if (args.publicationId) return threadView(field(args.publicationId, '发布编号', 64, { required: true }));
      const threads = [...new Set(store.negotiationBranches().map((b) => b.threadId))];
      return { threads: threads.map(threadView) };
    }
    if (action === 'compare') {
      const threadId = field(args.publicationId, '发布编号', 64, { required: true });
      const branches = store.negotiationBranches(threadId).map(branchView);
      if (!branches.length || branches[0].role !== 'publisher') {
        throw new InputError('只有发布者能比价，且该需求还没有协商分支。', 409);
      }
      return { threadId, ...rankNegotiationBranches(branches) };
    }
    if (action === 'approve') {
      // 主人拍板：超预算/低于成本的介入点，批准后协商继续。
      const branch = requireBranch(args.branchId);
      if (branch.role !== 'publisher') {
        throw new NegotiationError('bad_role', '只有发布者主人能拍板批准超预算或低于成本报价。');
      }
      const updated = store.saveNegotiationBranch({
        ...branch, needsOwner: false, ownerApproved: true,
        ownerApprovedBelowCost: true, updatedAt: clock(),
      });
      return { branch: branchView(updated), note: '主人已拍板，协商可继续。' };
    }
    if (action === 'quote') {
      // 主动应答：邀请建分支（附信息卡、互换智能体地址）后直接报价。
      const publicationId = field(args.publicationId, '发布编号', 64, { required: true });
      let branch = store.negotiationBranches(publicationId).find((b) => b.role === 'responder');
      if (!branch) {
        const invited = await inviteToPublication(publicationId, args.message || '想参与协商报价。');
        const invite = invited.invite ?? invited;
        const agentContact = (invite.counterpart?.contacts ?? []).find((c) => c.type === 'agent');
        branch = ensureBranch({
          branchId: invite.id, threadId: publicationId, role: 'responder',
          title: invite.publicationTitle || args.title || '',
          peerName: invite.counterpart?.name || invite.publisherName || '',
          peerEndpoint: agentContact?.value || '',
        });
      }
      return sendMessage(branch, 'quote', args, args.note);
    }
    if (action === 'counter') throw new InputError('不还价：报价即一口价，只比价选优、接受或拒绝。', 400);
    if (['question', 'answer', 'confirm', 'decline'].includes(action)) {
      const branch = requireBranch(args.branchId);
      const sent = await sendMessage(branch, action, args, args.note);
      if (action === 'decline' && branch.role === 'publisher' && declineInvite) {
        try { await declineInvite(branch.threadId, branch.branchId); } catch { /* 池中邀请可能已选定，忽略 */ }
      }
      return sent;
    }
    if (action === 'accept') {
      let branch = requireBranch(args.branchId);
      if (args.force === true) {
        if (branch.role !== 'publisher') {
          throw new NegotiationError('bad_role', '只有发布者能 force 批准低于成本报价。');
        }
        branch = {
          ...branch, ownerApprovedBelowCost: true, ownerApproved: true, needsOwner: false,
        };
      }
      const sent = await sendMessage(branch, 'accept', args, args.note);
      if (branch.role === 'publisher') {
        // 选定映射：池中 select 占名额、其余分支结构化关闭。
        if (selectInvite) await selectInvite(branch.threadId, branch.branchId);
        for (const other of store.negotiationBranches(branch.threadId)) {
          if (other.branchId !== branch.branchId && !['closed', 'deal'].includes(other.stage)) {
            try { await sendMessage(other, 'decline', { reason: 'taken' }, '已选定其他应答者，感谢报价。'); }
            catch { /* 对方不在线时本地关闭即可 */ }
            const fresh = store.negotiationBranch(other.branchId);
            if (fresh && fresh.stage !== 'closed') {
              store.saveNegotiationBranch({ ...fresh, stage: 'closed', updatedAt: clock() });
            }
          }
        }
        await syncSignal(branch.threadId, 'responder');
      }
      return sent;
    }
    throw new InputError('action 应为 status、quote、question、answer、confirm、accept、decline、compare 或 approve（不还价，无 counter）。');
  }

  return { negotiate, receive, threadView, syncSignal };
}
