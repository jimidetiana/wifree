// 需求协商服务（docs/need-conversation.md 最小版）：
// 对话挂一条需求发布，发布者与每个应答者一个分支；消息本体经本次协商专用
// 回复通道（replyChannel，type:'agent'）签名直连、只存双方个人端（negotiation_* 表），
// 池子只更新 conversation 信号（参与者数/阶段/活动时间/未读哈希）。
// 邀请可携带协商专用 replyChannel（与长期联系方式 contacts[] 分离）；
// 邮箱/智能体联系方式原文选定后才互换，选定前分支视图不下发对端地址原文；
// 选定映射为 accept + 池 select。
// 一致性保证（H4）：
// 1. 发送前持久化待发记录（稳定 messageId/seq/payloadDigest），重试复用；接收端按 messageId 去重。
// 2. accept 与池 select 解耦可恢复：本地保留 selectionStatus（selection_pending/selected/selection_failed），
//    池 select 失败不丢成交，重复 accept/select 幂等返回。
// 3. 双端状态对账：收到后续/重复消息或查询状态时校正本地分支状态，不破坏分支隔离与一口价语义。
import { createHash, randomUUID } from 'node:crypto';
import { signAgentMessage } from '@wifree/shared/agent-message.js';
import {
  marketSignalOf, mergeConversationSignal, NegotiationError, negotiationLimits, negotiationMessageHash,
  normalizeNegotiationNote, normalizeNegotiationPayload, rankNegotiationBranches,
  summarizeNegotiationSignal, validateNegotiationMessage,
} from '@wifree/shared/negotiation.js';
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';

function unreadHash(branchId, role) {
  return createHash('sha256').update(branchId + ':' + role).digest('hex').slice(0, 32);
}

function payloadDigestOf(type, payload, note) {
  return createHash('sha256').update(JSON.stringify({ type, payload, note: note ?? '' })).digest('hex');
}

function pendingSummary(pending) {
  if (!pending) return null;
  return {
    messageId: pending.messageId,
    seq: pending.seq,
    type: pending.type,
    payloadDigest: pending.payloadDigest,
    attempts: pending.attempts,
    lastError: pending.lastError ?? '',
    sentAt: pending.sentAt,
    updatedAt: pending.updatedAt,
  };
}

function classifySelectionError(error) {
  const status = error?.status;
  const message = String(error?.message ?? '');
  if (status === 404 || /发布不存在|not_found/.test(message)) {
    return { terminal: true, reason: 'not_found' };
  }
  if (status === 409 || status === 400 || status === 410) {
    if (/发布不在开放状态|not_open/.test(message)) return { terminal: true, reason: 'not_open' };
    if (/名额已满|no_capacity/.test(message)) return { terminal: true, reason: 'no_capacity' };
    if (/邀请不存在或已失效|invite_not_pending/.test(message)) return { terminal: true, reason: 'invite_not_pending' };
    return { terminal: true, reason: 'pool_rejected' };
  }
  return { terminal: false, reason: 'transient' };
}

export function createNegotiationService(deps) {
  const {
    store, clock = Date.now, request = fetch,
    identityName, publicAgentUrl, inviteToPublication, selectInvite, declineInvite,
    publicationMeta, createOrderDraft, poolClient,
  } = deps;

  function branchView(branch) {
    const messages = store.negotiationMessages(branch.branchId);
    const pending = store.negotiationPending ? store.negotiationPending(branch.branchId) : null;
    const lastOffer = [...messages].reverse().find((m) => ['quote', 'counter'].includes(m.type));
    const selectionStatus = branch.selectionStatus ?? 'none';
    const isSelected = selectionStatus === 'selected' || branch.stage === 'deal';
    // 选定前分支视图不得暴露对端智能体地址/公钥原文，只给通道能力与脱敏标记。
    const { peerEndpoint, peerPublicKey, ...safeBranch } = branch;
    return {
      ...safeBranch,
      ...(isSelected ? { peerEndpoint: peerEndpoint ?? '', peerPublicKey: peerPublicKey ?? '' } : {}),
      hasReplyChannel: Boolean(peerEndpoint),
      replyChannelType: peerEndpoint ? 'agent' : null,
      contactsRedacted: !isSelected,
      selectionStatus,
      selectionError: branch.selectionError ?? '',
      selectionTerminalReason: branch.selectionTerminalReason ?? '',
      selectionAttempts: branch.selectionAttempts ?? 0,
      currentPriceCents: branch.quoteSnapshot?.priceCents ?? lastOffer?.payload.priceCents ?? null,
      messageCount: messages.length,
      pendingMessage: pendingSummary(pending),
      messages,
    };
  }

  const signalCache = new Map();

  function ingestPoolSignal(threadId, poolSignal, { isPublisher = true } = {}) {
    if (!poolSignal || typeof poolSignal !== 'object') return signalCache.get(threadId) ?? null;
    const current = signalCache.get(threadId) ?? null;
    try {
      const merged = mergeConversationSignal(current, poolSignal, { isPublisher });
      if (!merged.ignored) signalCache.set(threadId, merged.signal);
      return signalCache.get(threadId) ?? merged.signal;
    } catch {
      return current;
    }
  }

  function threadView(threadId) {
    const branches = store.negotiationBranches(threadId).map(branchView);
    const role = branches[0]?.role ?? null;
    const cachedSignal = signalCache.get(threadId) ?? null;
    const localSummary = branches.length
      ? summarizeNegotiationSignal(branches, {
        version: cachedSignal?.version ?? null,
        lastActivityAt: Math.max(
          cachedSignal?.lastActivityAt ?? 0,
          ...branches.map((b) => b.updatedAt ?? 0),
        ) || clock(),
        unreadFor: cachedSignal?.unreadFor ?? [],
      })
      : cachedSignal;
    return {
      threadId,
      role,
      title: branches[0]?.title ?? '',
      branches,
      // 发布者看全部分支比价与按版本取最新的汇总信号；应答者只见聚合区间（防贴身压价）。
      ...(role === 'publisher'
        ? {
          comparison: rankNegotiationBranches(branches),
          signalSummary: cachedSignal && localSummary && (cachedSignal.version ?? 0) > (localSummary.version ?? 0)
            ? cachedSignal
            : localSummary,
        }
        : { marketSignal: branches[0]?.marketSignal ?? { quoteCount: 0, priceRangeCents: null } }),
    };
  }

  async function syncSignal(threadId, unreadRole) {
    try {
      const client = poolClient?.();
      if (!client?.v2?.conversationSignal) return;
      const branches = store.negotiationBranches(threadId);
      if (!branches.length) return;
      const isPublisher = branches[0]?.role === 'publisher';
      const prev = signalCache.get(threadId) ?? null;
      const nextVersion = (prev?.version ?? 0) + 1;
      const signal = summarizeNegotiationSignal(branches, {
        version: nextVersion,
        lastActivityAt: clock(),
        unreadFor: unreadRole ? branches.map((b) => unreadHash(b.branchId, unreadRole)) : [],
      });
      const response = await client.v2.conversationSignal(threadId, signal);
      if (response?.conversation) {
        const current = signalCache.get(threadId) ?? null;
        if (!current || (response.conversation.version ?? 0) >= (current.version ?? 0)) {
          signalCache.set(threadId, response.conversation);
        }
      } else {
        ingestPoolSignal(threadId, signal, { isPublisher });
      }
    } catch { /* 信号同步失败不挡协商，守护下一轮可补。 */ }
  }

  function ensureBranch({ branchId, threadId, role, title, peerName, peerEndpoint, peerPublicKey, budgetCents }) {
    const existing = store.negotiationBranch(branchId);
    if (existing) {
      const patch = {};
      if (peerEndpoint && existing.peerEndpoint !== peerEndpoint) patch.peerEndpoint = peerEndpoint;
      if (peerPublicKey && !existing.peerPublicKey) patch.peerPublicKey = peerPublicKey;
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
      peerPublicKey: peerPublicKey ?? '',
      budgetCents: budgetCents ?? null, belowCost: false,
      needsOwner: false, ownerReason: '', ownerApproved: false,
      ownerApprovedBelowCost: false, quoteSnapshot: null,
      marketSignal: null, orderDraftId: null,
      selectionStatus: 'none', selectionError: '', selectionTerminalReason: '',
      selectionAttempts: 0, selectionUpdatedAt: null,
      createdAt: now, updatedAt: now,
    });
  }

  function applyResult(branch, result, extraPatch = {}) {
    return store.saveNegotiationBranch({
      ...branch,
      stage: result.stage,
      belowCost: result.belowCost,
      needsOwner: result.needsOwner,
      ownerReason: result.ownerReason,
      ownerApprovedBelowCost: result.ownerApprovedBelowCost ?? Boolean(branch.ownerApprovedBelowCost),
      quoteSnapshot: branch.quoteSnapshot ?? result.quoteSnapshot ?? null,
      ...extraPatch,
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

  function signNegotiationEnvelope(branch, negotiationPayload, { includeMarketSignal = false } = {}) {
    const identity = store.agentIdentity();
    return signAgentMessage({
      type: 'negotiate',
      publicationId: branch.threadId,
      content: {
        negotiation: negotiationPayload,
        senderEndpoint: publicAgentUrl(),
        title: branch.title,
        ...(includeMarketSignal && branch.role === 'publisher'
          ? { marketSignal: marketSignalOf(store.negotiationBranches(branch.threadId).map(branchView)) } : {}),
      },
      senderName: identityName(),
      privateKey: identity.privateKey,
      createdAt: clock(),
    });
  }

  // 把已校验或对端同步来的单条消息落账并推进状态。
  async function commitIncomingMessage(branch, incoming, { marketSignal, historical = false } = {}) {
    const messages = store.negotiationMessages(branch.branchId);
    const existing = messages.find((m) => m.id === incoming.id);
    if (existing) {
      return { branch, duplicate: true, message: existing };
    }
    if (incoming.seq !== messages.length + 1) {
      throw new NegotiationError('seq_gap', '协商消息序号不连续（期望 ' + (messages.length + 1) + '，收到 ' + incoming.seq + '），已拒收请重发。');
    }
    if (incoming.prevHash !== (messages.at(-1)?.hash ?? 'genesis')) {
      throw new NegotiationError('hash_mismatch', '协商消息哈希链对不上，已拒收。');
    }
    const payload = normalizeNegotiationPayload(incoming.type, incoming.payload);
    const note = normalizeNegotiationNote(incoming.note);
    const sentAt = Number.isSafeInteger(incoming.sentAt) ? incoming.sentAt : clock();
    const result = validateNegotiationMessage({
      branch, messages, from: incoming.from, type: incoming.type, payload, note,
      now: historical ? sentAt : clock(),
    });
    const message = {
      id: field(incoming.id, '消息编号', 64, { required: true }),
      branchId: branch.branchId,
      threadId: branch.threadId,
      seq: incoming.seq,
      from: incoming.from,
      type: incoming.type,
      payload,
      note,
      prevHash: incoming.prevHash,
      sentAt,
    };
    message.hash = negotiationMessageHash(message);
    if (incoming.hash && incoming.hash !== message.hash) {
      throw new NegotiationError('hash_mismatch', '协商消息内容哈希校验失败，已拒收。');
    }
    store.insertNegotiationMessage(message);
    const extraPatch = {};
    if (marketSignal) extraPatch.marketSignal = marketSignal;
    if (branch.role === 'publisher' && incoming.from === 'publisher' && incoming.type === 'accept'
      && (!branch.selectionStatus || branch.selectionStatus === 'none')) {
      extraPatch.selectionStatus = 'selection_pending';
      extraPatch.selectionUpdatedAt = clock();
    }
    let updated = applyResult(branch, result, extraPatch);
    if (result.stage === 'deal') updated = await maybeCreateDraft(updated, result.agreedPriceCents);
    return { branch: updated, duplicate: false, message, result };
  }

  // 若本地有待发消息且对端发来的下一条消息 prevHash 恰好指向它，说明对端已落账该消息，补落本地账本对齐序号。
  async function promotePendingIfMatched(branch, incoming) {
    const pending = store.negotiationPending?.(branch.branchId);
    if (!pending) return branch;
    const messages = store.negotiationMessages(branch.branchId);
    if (pending.seq <= messages.length || messages.some((m) => m.id === pending.messageId)) {
      store.deleteNegotiationPending?.(branch.branchId);
      return branch;
    }
    if (pending.seq === messages.length + 1
      && incoming.seq === pending.seq + 1
      && incoming.prevHash === pending.hash) {
      const pendingResult = validateNegotiationMessage({
        branch, messages, from: pending.from, type: pending.type,
        payload: pending.payload, note: pending.note, now: pending.sentAt,
      });
      const committed = {
        id: pending.messageId,
        branchId: pending.branchId,
        threadId: pending.threadId,
        seq: pending.seq,
        from: pending.from,
        type: pending.type,
        payload: pending.payload,
        note: pending.note,
        prevHash: pending.prevHash,
        hash: pending.hash,
        sentAt: pending.sentAt,
      };
      store.insertNegotiationMessage(committed);
      store.deleteNegotiationPending?.(branch.branchId);
      const extraPatch = {};
      if (branch.role === 'publisher' && pending.type === 'accept'
        && (!branch.selectionStatus || branch.selectionStatus === 'none')) {
        extraPatch.selectionStatus = 'selection_pending';
        extraPatch.selectionUpdatedAt = clock();
      }
      let updated = applyResult(branch, pendingResult, extraPatch);
      if (pendingResult.stage === 'deal') updated = await maybeCreateDraft(updated, pendingResult.agreedPriceCents);
      return updated;
    }
    return branch;
  }

  // 回放对端同步返回的缺失消息（按 seq 顺序校验哈希链与规则）。
  async function applyMissingMessages(branch, missingMessages, { marketSignal } = {}) {
    if (!Array.isArray(missingMessages) || !missingMessages.length) return branch;
    const sorted = [...missingMessages].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    let current = branch;
    for (const msg of sorted) {
      if (!msg || typeof msg !== 'object') continue;
      const fresh = store.negotiationBranch(current.branchId) ?? current;
      try {
        const applied = await commitIncomingMessage(fresh, msg, { marketSignal, historical: true });
        current = applied.branch;
      } catch {
        // 遇到不连续或校验不通过的消息停止回放，保持账本完整性。
        break;
      }
    }
    return current;
  }

  // 发送一条协商消息：引擎自检 → 持久化待发记录（稳定 messageId/seq/payloadDigest）→ 签名直连对方 /agent → 落本地账本。
  // 响应丢失后重试复用同一 messageId 与 seq，接收端按 messageId 去重返回原结果，避免序号错位。
  async function sendMessage(branch, type, rawPayload, note) {
    const effectiveRaw = type === 'accept' && branch.role === 'publisher'
      && branch.belowCost && branch.ownerApprovedBelowCost
      ? { ...(rawPayload ?? {}), ownerApprovedBelowCost: true }
      : rawPayload;
    const payload = normalizeNegotiationPayload(type, effectiveRaw);
    const cleanNote = normalizeNegotiationNote(note);
    const digest = payloadDigestOf(type, payload, cleanNote);
    const messages = store.negotiationMessages(branch.branchId);
    const from = branch.role;
    const expectedSeq = messages.length + 1;
    const expectedPrevHash = messages.at(-1)?.hash ?? 'genesis';

    let pending = store.negotiationPending?.(branch.branchId) ?? null;
    if (pending && (pending.seq <= messages.length || messages.some((m) => m.id === pending.messageId))) {
      store.deleteNegotiationPending?.(branch.branchId);
      pending = null;
    }

    const canReusePending = Boolean(
      pending
      && pending.seq === expectedSeq
      && pending.prevHash === expectedPrevHash
      && pending.type === type
      && pending.payloadDigest === digest,
    );

    const validationNow = canReusePending ? pending.sentAt : clock();
    const result = validateNegotiationMessage({
      branch, messages, from, type, payload, note: cleanNote, now: validationNow,
    });
    if (!branch.peerEndpoint) {
      throw new InputError('对方还没有智能体地址，无法直连协商；请先邀请并等对方个人端开启智能体端点。', 503);
    }

    let message;
    const now = clock();
    if (canReusePending) {
      message = {
        id: pending.messageId,
        branchId: branch.branchId,
        threadId: branch.threadId,
        seq: pending.seq,
        from,
        type,
        payload,
        note: cleanNote,
        prevHash: pending.prevHash,
        sentAt: pending.sentAt,
        hash: pending.hash,
      };
      store.saveNegotiationPending?.({
        ...pending,
        attempts: (pending.attempts ?? 1) + 1,
        updatedAt: now,
      });
    } else {
      message = {
        id: randomUUID(),
        branchId: branch.branchId,
        threadId: branch.threadId,
        seq: expectedSeq,
        from,
        type,
        payload,
        note: cleanNote,
        prevHash: expectedPrevHash,
        sentAt: now,
      };
      message.hash = negotiationMessageHash(message);
      store.saveNegotiationPending?.({
        branchId: branch.branchId,
        messageId: message.id,
        threadId: branch.threadId,
        seq: message.seq,
        from,
        type,
        payload,
        payloadDigest: digest,
        note: cleanNote,
        prevHash: message.prevHash,
        hash: message.hash,
        sentAt: message.sentAt,
        attempts: 1,
        lastError: '',
        createdAt: now,
        updatedAt: now,
      });
    }

    const envelope = signNegotiationEnvelope(branch, message, { includeMarketSignal: true });
    let response;
    try {
      response = await request(branch.peerEndpoint, {
        method: 'POST', signal: AbortSignal.timeout(8000), redirect: 'error',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
      });
    } catch {
      const currentPending = store.negotiationPending?.(branch.branchId);
      if (currentPending) {
        store.saveNegotiationPending?.({
          ...currentPending,
          lastError: '无法连接到对方智能体地址，协商消息待重试。',
          updatedAt: clock(),
        });
      }
      throw new InputError('无法连接到对方智能体地址，协商消息未发送。', 503);
    }
    const receipt = await response.json().catch(() => null);
    if (!response.ok) {
      if (response.status >= 500 || response.status === 408 || response.status === 429) {
        const currentPending = store.negotiationPending?.(branch.branchId);
        if (currentPending) {
          store.saveNegotiationPending?.({
            ...currentPending,
            lastError: receipt?.error || ('对方个人端暂不可用（HTTP ' + response.status + '）。'),
            updatedAt: clock(),
          });
        }
      } else {
        // 4xx 业务拒收说明对端未落账，清理待发记录避免卡死后续修正。
        store.deleteNegotiationPending?.(branch.branchId);
      }
      throw new InputError(receipt?.error || '对方个人端拒收协商消息。', response.status);
    }
    store.insertNegotiationMessage(message);
    store.deleteNegotiationPending?.(branch.branchId);
    const extraPatch = {};
    if (branch.role === 'publisher' && type === 'accept'
      && (!branch.selectionStatus || branch.selectionStatus === 'none')) {
      extraPatch.selectionStatus = 'selection_pending';
      extraPatch.selectionUpdatedAt = clock();
    }
    let updated = applyResult(branch, result, extraPatch);
    if (result.stage === 'deal') updated = await maybeCreateDraft(updated, result.agreedPriceCents);
    if (Array.isArray(receipt?.missingMessages) && receipt.missingMessages.length) {
      updated = await applyMissingMessages(updated, receipt.missingMessages);
    }
    await syncSignal(branch.threadId, branch.role === 'publisher' ? 'responder' : 'publisher');
    return {
      branch: branchView(updated),
      message,
      receipt,
      ...(receipt?.duplicate ? { deduplicated: true } : {}),
    };
  }

  async function checkPoolInviteSelected(branch) {
    try {
      const client = poolClient?.();
      if (!client?.v2?.inbox) return false;
      const inbox = await client.v2.inbox();
      const list = branch.role === 'publisher' ? inbox?.receivedInvites : inbox?.sentInvites;
      if (!Array.isArray(list)) return false;
      return list.some((inv) =>
        inv.id === branch.branchId && inv.publicationId === branch.threadId && inv.status === 'selected');
    } catch {
      return false;
    }
  }

  async function closeSiblingBranches(threadId, selectedBranchId) {
    for (const other of store.negotiationBranches(threadId)) {
      if (other.branchId !== selectedBranchId && !['closed', 'deal'].includes(other.stage)) {
        try { await sendMessage(other, 'decline', { reason: 'taken' }, '已选定其他应答者，感谢报价。'); }
        catch { /* 对方不在线时本地关闭即可 */ }
        const fresh = store.negotiationBranch(other.branchId);
        if (fresh && fresh.stage !== 'closed') {
          store.deleteNegotiationPending?.(other.branchId);
          store.saveNegotiationBranch({ ...fresh, stage: 'closed', updatedAt: clock() });
        }
      }
    }
  }

  // 可恢复的池选定流程：失败保留已 accept/deal 状态与 selection_pending，终态错误标 selection_failed 且不丢成交。
  async function runPoolSelection(branch) {
    let current = store.negotiationBranch(branch.branchId) ?? branch;
    if (current.selectionStatus === 'selected') {
      await closeSiblingBranches(current.threadId, current.branchId);
      return { branch: current, selectionStatus: 'selected', selectionError: '' };
    }
    if (!selectInvite) {
      const updated = store.saveNegotiationBranch({
        ...current,
        selectionStatus: 'selected',
        selectionError: '',
        selectionTerminalReason: '',
        selectionAttempts: (current.selectionAttempts ?? 0) + 1,
        selectionUpdatedAt: clock(),
        updatedAt: clock(),
      });
      await closeSiblingBranches(updated.threadId, updated.branchId);
      await syncSignal(updated.threadId, 'responder');
      return { branch: updated, selectionStatus: 'selected', selectionError: '' };
    }
    if (current.selectionStatus !== 'selection_pending') {
      current = store.saveNegotiationBranch({
        ...current,
        selectionStatus: 'selection_pending',
        selectionUpdatedAt: clock(),
        updatedAt: clock(),
      });
    }
    try {
      await selectInvite(current.threadId, current.branchId);
      const fresh = store.negotiationBranch(current.branchId) ?? current;
      const updated = store.saveNegotiationBranch({
        ...fresh,
        selectionStatus: 'selected',
        selectionError: '',
        selectionTerminalReason: '',
        selectionAttempts: (fresh.selectionAttempts ?? 0) + 1,
        selectionUpdatedAt: clock(),
        updatedAt: clock(),
      });
      await closeSiblingBranches(updated.threadId, updated.branchId);
      await syncSignal(updated.threadId, 'responder');
      return { branch: updated, selectionStatus: 'selected', selectionError: '' };
    } catch (error) {
      // 若池端返回 409（如前一次 select 已成功但响应丢失），先核对池收件箱确认是否已选定。
      if (error?.status === 409 && await checkPoolInviteSelected(current)) {
        const fresh = store.negotiationBranch(current.branchId) ?? current;
        const updated = store.saveNegotiationBranch({
          ...fresh,
          selectionStatus: 'selected',
          selectionError: '',
          selectionTerminalReason: '',
          selectionAttempts: (fresh.selectionAttempts ?? 0) + 1,
          selectionUpdatedAt: clock(),
          updatedAt: clock(),
        });
        await closeSiblingBranches(updated.threadId, updated.branchId);
        await syncSignal(updated.threadId, 'responder');
        return { branch: updated, selectionStatus: 'selected', selectionError: '' };
      }
      const { terminal, reason } = classifySelectionError(error);
      const fresh = store.negotiationBranch(current.branchId) ?? current;
      const nextStatus = terminal ? 'selection_failed' : 'selection_pending';
      const errMsg = error?.message || (terminal ? '池选定失败。' : '池选定暂不可用，可重试。');
      const updated = store.saveNegotiationBranch({
        ...fresh,
        selectionStatus: nextStatus,
        selectionError: errMsg,
        selectionTerminalReason: terminal ? reason : '',
        selectionAttempts: (fresh.selectionAttempts ?? 0) + 1,
        selectionUpdatedAt: clock(),
        updatedAt: clock(),
      });
      await syncSignal(updated.threadId, 'responder');
      return { branch: updated, selectionStatus: nextStatus, selectionError: errMsg };
    }
  }

  // 双端状态对账：补发待发消息、向对端拉取缺失消息并回放、核对池选定状态。
  // 任何网络不可达错误静默容错，不阻断只读查询。
  async function reconcileBranch(branch) {
    let current = store.negotiationBranch(branch.branchId) ?? branch;
    // 1. 若本地存在待发消息，尝试复用同一 messageId/seq 补发并对齐。
    const pending = store.negotiationPending?.(current.branchId);
    if (pending && current.peerEndpoint) {
      try {
        const sent = await sendMessage(current, pending.type, pending.payload, pending.note);
        current = store.negotiationBranch(current.branchId) ?? sent.branch;
      } catch { /* 对端暂不可达或业务拦截，留待后续重试 */ }
    }
    // 2. 向对端请求该分支缺失消息（仅限本分支，不跨分支泄露）。
    current = store.negotiationBranch(current.branchId) ?? current;
    if (current.peerEndpoint && current.stage !== 'closed') {
      try {
        const messages = store.negotiationMessages(current.branchId);
        const envelope = signNegotiationEnvelope(current, {
          sync: true,
          threadId: current.threadId,
          branchId: current.branchId,
          from: current.role,
          lastSeq: messages.length,
          lastHash: messages.at(-1)?.hash ?? 'genesis',
        });
        const response = await request(current.peerEndpoint, {
          method: 'POST', signal: AbortSignal.timeout(3000), redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(envelope),
        });
        if (response.ok) {
          const data = await response.json().catch(() => null);
          if (data?.ok && Array.isArray(data.missingMessages) && data.missingMessages.length) {
            current = await applyMissingMessages(current, data.missingMessages, {
              marketSignal: data.marketSignal,
            });
            await syncSignal(current.threadId, current.role === 'publisher' ? 'responder' : 'publisher');
          }
        }
      } catch { /* 对端离线时静默跳过 */ }
    }
    // 3. 发布者待选定状态若池端已选定，同步校正本地 selectionStatus。
    current = store.negotiationBranch(current.branchId) ?? current;
    if (current.role === 'publisher' && current.selectionStatus === 'selection_pending') {
      if (await checkPoolInviteSelected(current)) {
        current = store.saveNegotiationBranch({
          ...current,
          selectionStatus: 'selected',
          selectionError: '',
          selectionTerminalReason: '',
          selectionUpdatedAt: clock(),
          updatedAt: clock(),
        });
        await closeSiblingBranches(current.threadId, current.branchId);
        await syncSignal(current.threadId, 'responder');
      }
    }
    return current;
  }

  async function reconcileThread(threadId) {
    const branches = store.negotiationBranches(threadId);
    for (const branch of branches) {
      await reconcileBranch(branch);
    }
  }

  // 接收对方协商消息（/agent 信封已验签）：支持按 messageId 去重、待发消息自动推进与分支内状态同步。
  async function receive(envelope) {
    const content = jsonObject(envelope.content, '协商信封');
    const incoming = jsonObject(content.negotiation, '协商消息');
    const threadId = field(incoming.threadId, '需求发布编号', 64, { required: true });
    const branchId = field(incoming.branchId, '协商分支编号', 64, { required: true });
    const from = incoming.from;
    if (!['publisher', 'responder'].includes(from)) throw new InputError('协商消息 from 无效。', 400);
    const senderPubKey = envelope.sender?.publicKey ?? '';

    // 分支内只读状态同步请求：仅返回本分支缺失消息，严守分支互不可见。
    if (incoming.sync === true) {
      const branch = store.negotiationBranch(branchId);
      if (!branch || branch.threadId !== threadId || branch.role === from) {
        throw new NegotiationError('not_found', '协商分支不存在。', 404);
      }
      if (branch.peerPublicKey && senderPubKey && branch.peerPublicKey !== senderPubKey) {
        throw new NegotiationError('bad_sender', '发送方公钥与该协商分支不匹配，已拒收。', 403);
      }
      if (!branch.peerPublicKey && senderPubKey) {
        store.saveNegotiationBranch({ ...branch, peerPublicKey: senderPubKey, updatedAt: clock() });
      }
      const messages = store.negotiationMessages(branchId);
      const lastSeq = Number.isSafeInteger(incoming.lastSeq) && incoming.lastSeq >= 0 ? incoming.lastSeq : 0;
      return {
        ok: true,
        sync: true,
        branchId,
        stage: branch.stage,
        selectionStatus: branch.selectionStatus ?? 'none',
        lastSeq: messages.length,
        lastHash: messages.at(-1)?.hash ?? 'genesis',
        missingMessages: messages.filter((m) => m.seq > lastSeq),
        ...(branch.role === 'publisher'
          ? { marketSignal: marketSignalOf(store.negotiationBranches(threadId).map(branchView)) } : {}),
      };
    }

    const role = from === 'publisher' ? 'responder' : 'publisher';
    const meta = role === 'publisher' ? publicationMeta?.(threadId) : null;
    let branch = ensureBranch({
      branchId, threadId, role,
      title: content.title || meta?.title || '',
      peerName: envelope.sender?.name ?? '',
      peerEndpoint: content.senderEndpoint || '',
      peerPublicKey: senderPubKey,
      budgetCents: meta?.budgetCents ?? null,
    });
    if (branch.role === from) {
      throw new NegotiationError('bad_role', '协商消息发送方角色与本端冲突，已拒收。');
    }
    if (branch.peerPublicKey && senderPubKey && branch.peerPublicKey !== senderPubKey) {
      throw new NegotiationError('bad_sender', '发送方公钥与该协商分支不匹配，已拒收。', 403);
    }

    const messages = store.negotiationMessages(branchId);
    const existingMsg = messages.find((m) => m.id === incoming.id);
    if (existingMsg) {
      return {
        ok: true,
        duplicate: true,
        messageId: existingMsg.id,
        seq: existingMsg.seq,
        stage: branch.stage,
        selectionStatus: branch.selectionStatus ?? 'none',
        belowCost: branch.belowCost,
        needsOwner: branch.needsOwner,
        ownerReason: branch.ownerReason,
        orderDraftId: branch.orderDraftId,
        missingMessages: messages.filter((m) => m.seq > existingMsg.seq),
      };
    }

    // 若对端发来的消息 prevHash 恰好衔接我方待发消息，先补落我方待发消息再处理对端消息。
    branch = await promotePendingIfMatched(branch, incoming);

    const committed = await commitIncomingMessage(branch, incoming, {
      marketSignal: content.marketSignal,
      historical: false,
    });
    const updated = committed.branch;
    await syncSignal(threadId, role);
    return {
      ok: true,
      messageId: committed.message.id,
      seq: committed.message.seq,
      stage: updated.stage,
      selectionStatus: updated.selectionStatus ?? 'none',
      belowCost: updated.belowCost,
      needsOwner: updated.needsOwner,
      ownerReason: updated.ownerReason,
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
      if (args.publicationId) {
        const threadId = field(args.publicationId, '发布编号', 64, { required: true });
        await reconcileThread(threadId);
        return threadView(threadId);
      }
      const threads = [...new Set(store.negotiationBranches().map((b) => b.threadId))];
      for (const threadId of threads) {
        await reconcileThread(threadId);
      }
      return { threads: threads.map(threadView) };
    }
    if (action === 'reconcile') {
      if (args.branchId) {
        const branch = requireBranch(args.branchId);
        const reconciled = await reconcileBranch(branch);
        return { branch: branchView(reconciled) };
      }
      const threadId = field(args.publicationId, '发布编号', 64, { required: true });
      await reconcileThread(threadId);
      return threadView(threadId);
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
      // 主动应答：邀请建分支（附信息卡与本次协商专用 replyChannel）后直接报价；长期联系方式原文选定后才互换。
      const publicationId = field(args.publicationId, '发布编号', 64, { required: true });
      let branch = store.negotiationBranches(publicationId).find((b) => b.role === 'responder');
      if (!branch) {
        const invited = await inviteToPublication(publicationId, args.message || '想参与协商报价。');
        const invite = invited.invite ?? invited;
        const replyCh = invite.counterpart?.replyChannel?.type === 'agent'
          ? invite.counterpart.replyChannel : null;
        const agentContact = (invite.counterpart?.contacts ?? []).find((c) => c.type === 'agent');
        branch = ensureBranch({
          branchId: invite.id, threadId: publicationId, role: 'responder',
          title: invite.publicationTitle || args.title || '',
          peerName: invite.counterpart?.name || invite.publisherName || '',
          peerEndpoint: replyCh?.endpoint || agentContact?.value || '',
          peerPublicKey: replyCh?.publicKey || agentContact?.publicKey || '',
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
    if (action === 'select') {
      const branch = requireBranch(args.branchId);
      if (branch.role !== 'publisher') {
        throw new NegotiationError('bad_role', '只有发布者能执行池选定。');
      }
      if (!['accepted', 'deal'].includes(branch.stage)) {
        throw new NegotiationError('bad_stage', '该分支尚未 accept（当前阶段 ' + branch.stage + '），请先执行 accept。');
      }
      const existingAccept = [...store.negotiationMessages(branch.branchId)].reverse()
        .find((m) => m.from === 'publisher' && m.type === 'accept') ?? null;
      if (branch.selectionStatus === 'selected') {
        await closeSiblingBranches(branch.threadId, branch.branchId);
        return { branch: branchView(branch), message: existingAccept, idempotent: true, selectionStatus: 'selected' };
      }
      if (branch.selectionStatus === 'selection_failed') {
        return {
          branch: branchView(branch),
          message: existingAccept,
          idempotent: true,
          selectionStatus: 'selection_failed',
          selectionError: branch.selectionError ?? '',
        };
      }
      const sel = await runPoolSelection(branch);
      return {
        branch: branchView(sel.branch),
        message: existingAccept,
        recovered: sel.selectionStatus === 'selected',
        selectionStatus: sel.selectionStatus,
        ...(sel.selectionError ? { selectionError: sel.selectionError } : {}),
      };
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

      // 应答者侧：重复 accept 幂等返回；若本地滞后先尝试对账补齐发布者 accept。
      if (branch.role === 'responder') {
        if (branch.stage === 'deal') {
          const ensured = await maybeCreateDraft(branch, branch.quoteSnapshot?.priceCents ?? null);
          const existingAccept = [...store.negotiationMessages(ensured.branchId)].reverse()
            .find((m) => m.from === 'responder' && m.type === 'accept') ?? null;
          return { branch: branchView(ensured), message: existingAccept, idempotent: true };
        }
        if (branch.stage !== 'accepted') {
          branch = await reconcileBranch(branch);
          if (branch.stage === 'deal') {
            const ensured = await maybeCreateDraft(branch, branch.quoteSnapshot?.priceCents ?? null);
            const existingAccept = [...store.negotiationMessages(ensured.branchId)].reverse()
              .find((m) => m.from === 'responder' && m.type === 'accept') ?? null;
            return { branch: branchView(ensured), message: existingAccept, idempotent: true };
          }
        }
        return sendMessage(branch, 'accept', args, args.note);
      }

      // 发布者侧：若已进入 accepted/deal，重复 accept 幂等返回或恢复待选定池操作，不被阶段限制误挡。
      if (['accepted', 'deal'].includes(branch.stage)) {
        const existingAccept = [...store.negotiationMessages(branch.branchId)].reverse()
          .find((m) => m.from === 'publisher' && m.type === 'accept') ?? null;
        if (branch.selectionStatus === 'selected') {
          await closeSiblingBranches(branch.threadId, branch.branchId);
          return { branch: branchView(branch), message: existingAccept, idempotent: true, selectionStatus: 'selected' };
        }
        if (branch.selectionStatus === 'selection_failed') {
          return {
            branch: branchView(branch),
            message: existingAccept,
            idempotent: true,
            selectionStatus: 'selection_failed',
            selectionError: branch.selectionError ?? '',
          };
        }
        const sel = await runPoolSelection(branch);
        return {
          branch: branchView(sel.branch),
          message: existingAccept,
          recovered: sel.selectionStatus === 'selected',
          selectionStatus: sel.selectionStatus,
          ...(sel.selectionError ? { selectionError: sel.selectionError } : {}),
        };
      }

      const sent = await sendMessage(branch, 'accept', args, args.note);
      const fresh = store.negotiationBranch(branch.branchId) ?? sent.branch;
      const sel = await runPoolSelection(fresh);
      return {
        ...sent,
        branch: branchView(sel.branch),
        selectionStatus: sel.selectionStatus,
        ...(sel.selectionError ? { selectionError: sel.selectionError } : {}),
      };
    }
    throw new InputError('action 应为 status、reconcile、quote、question、answer、confirm、accept、select、decline、compare 或 approve（不还价，无 counter）。');
  }

  return { negotiate, receive, threadView, syncSignal, ingestPoolSignal };
}
