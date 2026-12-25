import { normalizeContactCard, replyChannelFromContacts, sanitizeCard } from '@wifree/shared/pool-summary.js';
import { field, InputError, uuidPattern } from '@wifree/shared/validation.js';

// 池子页统一服务：v2 摘要与旧 exchange 条目合并成同一列表形状，
// 助手 pool_search 与池子页看到同一批条目；旧条目只读兼容（邀请走旧联系）。
export function createPoolService({
  plugin,
  legacy,
  hasCurrentPool,
  profile,
  shop,
  identityName,
  contacts,
  withdraw,
}) {
  if (!plugin) {
    // 仅兼容注入的无凭据旧客户端（生产入口恒带配置走插件核心）。
    if (hasCurrentPool || !legacy) return null;
    return {
      session: () => legacy.session(),
      publications: (query) => legacy.publications(query),
      contacts: () => legacy.contacts(),
      invite: (body) => legacy.invite(body),
      contact: (id) => legacy.contact(id),
      accept: (id) => legacy.accept(id),
      decline: async () => { throw new InputError('定向联系不存在。', 404); },
      withdraw: async () => { throw new InputError('旧条目无撤回接口，到期自动消失。', 409); },
      messages: (id, query) => legacy.messages(id, query),
      send: (id, body) => legacy.send(id, body),
    };
  }
  // 旧条目兼容读取走插件核心的低层客户端；v2 动作走插件工具面。
  const exchange = plugin.client();
  const normalizeV2 = (pub) => ({
    id: pub.id,
    title: pub.summary.title,
    createdAt: pub.createdAt,
    protocolVersion: 2,
    status: pub.status,
    isMine: Boolean(pub.isMine),
    distanceKm: pub.distanceKm ?? null,
    publisher: { id: pub.isMine ? 'self' : 'peer', name: pub.summary.publisher?.name ?? '发布者' },
    publication: {
      kind: pub.summary.kind,
      item: {
        title: pub.summary.title,
        category: pub.summary.category,
        description: pub.summary.summary,
        details: {
          priceCents: pub.summary.price?.amountCents ?? null,
          budgetCents: pub.summary.budgetCents ?? null,
          spacetime: {
            startsAt: pub.summary.timeWindow.startsAt, endsAt: pub.summary.timeWindow.endsAt,
            timezone: pub.summary.timeWindow.timezone,
            location: pub.summary.locations?.[0] ?? null,
          },
        },
      },
    },
    summary: pub.summary,
    conversation: pub.conversation ?? null,
  });
  const normalizeInvite = (invite, direction) => {
    const isSelected = invite.status === 'selected';
    return {
      id: invite.id,
      protocolVersion: 2,
      direction,
      publicationId: invite.publicationId,
      title: invite.publicationTitle ?? '池中发布',
      message: invite.message ?? '',
      card: invite.card ? sanitizeCard(invite.card, isSelected) : null,
      status: invite.status,
      createdAt: invite.createdAt,
      acceptedAt: isSelected ? invite.updatedAt : null,
      publisher: direction === 'received'
        ? { id: 'self', name: identityName() }
        : { id: 'peer', name: invite.publisherName ?? '发布者' },
      requester: direction === 'received'
        ? { id: 'peer', name: invite.card?.name ?? '邀请者' }
        : { id: 'self', name: identityName() },
    };
  };
  return {
    session: async () => {
      const session = await exchange.session();
      const currentProfile = profile();
      const currentShop = shop();
      const named = currentProfile.displayName || currentProfile.name || (currentShop.enabled && currentShop.name);
      return named ? { ...session, self: { ...session.self, name: named } } : session;
    },
    publications: async (query) => {
      const params = new URLSearchParams(query);
      const limit = Math.min(Math.max(Number(params.get('limit')) || 12, 1), 20);
      const v2Query = new URLSearchParams();
      for (const key of ['q', 'kind', 'category', 'from', 'to', 'lat', 'lng', 'radiusKm', 'region', 'role']) {
        if (params.get(key)) v2Query.set(key, params.get(key));
      }
      v2Query.set('limit', String(limit));
      v2Query.set('includeMine', '1');
      if (params.get('cursor') && uuidPattern.test(params.get('cursor'))) v2Query.set('cursor', params.get('cursor'));
      const [v2, legacyResult] = await Promise.allSettled([
        plugin.search(Object.fromEntries(v2Query)),
        exchange.publications(params),
      ]);
      const items = [];
      if (v2.status === 'fulfilled') items.push(...v2.value.items.map(normalizeV2));
      if (legacyResult.status === 'fulfilled') {
        items.push(...legacyResult.value.items.map((task) => ({ ...task, protocolVersion: 1 })));
      }
      if (!items.length && v2.status === 'rejected' && legacyResult.status === 'rejected') throw v2.reason;
      items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      return {
        items: items.slice(0, limit),
        nextCursor: v2.status === 'fulfilled' ? v2.value.nextCursor : null,
        hasMore: v2.status === 'fulfilled' ? Boolean(v2.value.hasMore) : false,
      };
    },
    contacts: async () => {
      const [legacyResult, inbox] = await Promise.allSettled([exchange.contacts(), plugin.inbox()]);
      const list = [];
      if (inbox.status === 'fulfilled') {
        list.push(...(inbox.value.receivedInvites ?? []).map((invite) => normalizeInvite(invite, 'received')));
        list.push(...(inbox.value.sentInvites ?? []).map((invite) => normalizeInvite(invite, 'sent')));
      }
      if (legacyResult.status === 'fulfilled') {
        list.push(...legacyResult.value.map((contact) => ({ ...contact, protocolVersion: 1 })));
      }
      if (!list.length && legacyResult.status === 'rejected' && inbox.status === 'rejected') throw inbox.reason;
      return list.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
    },
    invite: async (body) => {
      if (uuidPattern.test(body?.publicationId ?? '')) {
        const currentProfile = profile();
        const ownContacts = contacts(currentProfile);
        const replyChannel = replyChannelFromContacts(ownContacts);
        const card = normalizeContactCard({
          name: identityName(),
          profileUrl: currentProfile.website || undefined,
          contacts: ownContacts,
          ...(replyChannel ? { replyChannel } : {}),
          intro: currentProfile.bio,
          areaLabel: currentProfile.region,
        });
        const result = await plugin.invite({
          publicationId: body.publicationId, card,
          message: field(body.message, '联系留言', 500),
        });
        return { created: result.created, contact: normalizeInvite(result.invite, 'sent') };
      }
      return exchange.invite(body);
    },
    contact: async (id) => {
      if (!uuidPattern.test(id)) return exchange.contact(id);
      const inbox = await plugin.inbox();
      const received = (inbox.receivedInvites ?? []).find((invite) => invite.id === id);
      if (received) return normalizeInvite(received, 'received');
      const sent = (inbox.sentInvites ?? []).find((invite) => invite.id === id);
      if (sent) return normalizeInvite(sent, 'sent');
      throw new InputError('定向联系不存在。', 404);
    },
    accept: async (id) => {
      // v2 没有旧 accept：发布者选定邀请者即接受，联系方式随之互换。
      const inbox = await plugin.inbox();
      const invite = (inbox.receivedInvites ?? []).find((entry) => entry.id === id);
      if (!invite) return exchange.accept(id);
      const result = await plugin.myPublications({ action: 'select', publicationId: invite.publicationId, inviteId: id });
      return normalizeInvite(result.selectedInvite ?? { ...invite, status: 'selected' }, 'received');
    },
    decline: async (id) => {
      const inbox = await plugin.inbox();
      const invite = (inbox.receivedInvites ?? []).find((entry) => entry.id === id);
      if (!invite) throw new InputError('定向联系不存在。', 404);
      await plugin.myPublications({ action: 'decline', publicationId: invite.publicationId, inviteId: id });
      return normalizeInvite({ ...invite, status: 'expired' }, 'received');
    },
    withdraw: (id) => withdraw(id),
    messages: async (id, query) => {
      if (uuidPattern.test(id)) return { items: [], nextAfter: 0, hasMore: false };
      return exchange.messages(id, query);
    },
    send: async (id, body) => {
      if (uuidPattern.test(id)) {
        throw new InputError('池内没有消息功能：选定后经邮箱/个人网站/智能体地址直接联系。', 409);
      }
      return exchange.send(id, body);
    },
  };
}
