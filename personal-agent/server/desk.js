import { randomUUID } from 'node:crypto';
import { exchangeCommand } from '@wifree/shared/exchange.js';
import { publicationIdPattern } from '@wifree/shared/personal.js';
import { providerTimeout } from '../shared/providers.js';
import { DEFAULT_ASSISTANT_PROMPT, runChat } from './modules/chat/index.js';
import { createEmbeddedPoolPlugin, createPoolService, runExchangeCommand } from './modules/exchange/index.js';
import {
  canonicalPoolUrl, fetchDirectoryPools, normalizeDirectoryUrl, normalizePoolUrl,
  parseDirectoryRegistrations, parsePools, poolKeyCipher, poolMetadata, poolTokenCipher,
  probePool as probePoolHealth, publicDirectoryRegistration, publicPool,
  registerPoolInDirectory, resolveDefaultDirectoryUrl, unregisterPoolInDirectory,
} from './modules/pools/index.js';
import { normalizePersonalItem, requirePersonalModule, requirePublication } from '@wifree/shared/personal-item.js';
import { callProvider, normalizeProvider } from './modules/providers/index.js';
import {
  checkPersonalPublications, migrateLegacyPublications, publishPersonal,
  statusAfterPublicationExpires, summarizePublication,
} from './modules/publications/index.js';
import { nextOccurrence, normalizeTiming } from './modules/schedules/index.js';
import { normalizeWebhook, sendWebhook } from './modules/schedules/index.js';
import { field, InputError, uuidPattern } from '@wifree/shared/validation.js';
import { buildShowcaseHtml, showcaseFilename } from './modules/showcase/index.js';
import { buildReconcileView, defaultDesiredStatePath, loadDesiredState } from './modules/reconcile/index.js';
import {
  appendShopOrder, buildNegotiationOrderDraft, buildShopHtml, buildShopOrder, copySuggestion,
  findShopOrderByIdempotencyKey, normalizeIdempotencyKey, normalizeShop, parseShop,
  parseShopOrders, shopFilename, transitionShopOrder, transitionShopPayment,
} from './modules/shop/index.js';
import {
  geocodeAddressText, normalizeAddress, parseAddresses, parseGeocodeCache, withGeocodeCache,
} from './modules/delivery/index.js';
import { judgeDirectedContact } from './modules/delivery/index.js';
import { createAssistantHost } from './modules/assistant/index.js';
import { createDevPagesService } from './modules/dev-pages/index.js';
import { normalizeProfile, parseProfile, profileContacts } from './modules/profile/index.js';
import { createMemory } from './modules/memory/index.js';
import { normalizeContactCard, replyChannelFromContacts } from '@wifree/shared/pool-summary.js';
import { createNegotiationService } from './modules/negotiation/index.js';

const runRecoveryMs = 90_000;
const runRecoveryGraceMs = 30_000;
const publicationCheckIntervalMs = 30_000;
const poolHealthTtlMs = 60_000;
const personalKinds = ['needs', 'skills', 'services', 'products'];

function requiredItem(item, label) {
  if (!item) throw new InputError(label + '不存在。', 404);
  return item;
}

function visibleProvider({ apiKey, ...provider }) {
  return { ...provider, hasKey: Boolean(apiKey) };
}

function visibleSettings({ url, ...settings }) {
  return { ...settings, hasUrl: Boolean(url) };
}

function clientName(value) {
  const name = typeof value === 'string' ? value.trim() : '';
  return name && name.length <= 60 ? name : '我的工作站';
}

export class Desk {
  #work = new Set();
  #timer;
  #publicationCheck;
  #nextPublicationCheckAt = 0;
  #defaultExchange;
  #defaultTasks;
  #poolPlugins = new Map();
  #negotiation = null;
  #clientName;

  constructor(store, { clock = Date.now, request = fetch, tasks, exchange, desiredStatePath, env = process.env, clientName: name } = {}) {
    this.store = store;
    this.clock = clock;
    this.request = request;
    this.#defaultTasks = tasks ?? null;
    this.#defaultExchange = exchange ?? null;
    this.#clientName = clientName(name ?? env.AGENT_DESK_CLIENT_NAME);
    this.desiredStatePath = desiredStatePath ?? defaultDesiredStatePath(env);
    this.env = env;
    this.memory = createMemory(store, clock);
    this.devPages = createDevPagesService({ store, clock, request });
  }

  // 当前选中且有密钥的池子优先；没有手动选池时回退到环境变量注入的客户端。
  // 低层客户端也来自内嵌池插件核心（plugin.client()），不再有第二套协议路径。
  get exchange() {
    // 手动选中了池子就以它为准（没密钥即未连接），不回退环境池。
    if (this.#currentPool()) return this.poolPlugin()?.client() ?? null;
    return this.poolPlugin()?.client() ?? this.#defaultExchange;
  }

  // 工作站自带池插件：与外部 agent 独立安装的是同一核心（pool-plugin/core.js）。
  // 个人 agent 的池工具、个人端发布、池子页全部经这个插件实例调用需求池；
  // 插件也可独立安装给外部 agent，同一核心同一协议。
  currentPoolId() {
    const pool = this.#currentPool();
    if (pool) return pool.id;
    return this.#defaultExchange?.config ? 'default' : null;
  }

  joinedPoolIds() {
    const ids = this.#pools().map((pool) => pool.id);
    if (ids.length > 0) return ids;
    return this.#defaultExchange?.config ? ['default'] : [];
  }

  poolPluginFor(poolId) {
    if (!poolId) return this.poolPlugin();
    const profile = this.profile();
    const identity = this.poolIdentityName();
    let config = null;
    let cacheKey = null;
    if (poolId === 'default' && this.#defaultExchange?.config) {
      const { url, key, token, name, request } = this.#defaultExchange.config;
      config = { id: 'default', name: '共享池', url, key, token, fallbackName: name, request };
      cacheKey = ['default', url].join('|');
    } else {
      const pool = this.#pools().find((entry) => entry.id === poolId);
      if (pool?.keyCipher && pool?.tokenCipher) {
        try {
          config = {
            id: pool.id, name: pool.name, url: pool.url,
            key: this.store.decryptSecret(pool.keyCipher),
            token: this.store.decryptSecret(pool.tokenCipher),
          };
          cacheKey = [pool.id, pool.url, pool.keyCipher, pool.tokenCipher, pool.updatedAt].join('|');
        } catch { return null; }
      }
    }
    if (!config) return null;
    const signature = [cacheKey, identity, profile.website || '', profile.email || ''].join('|');
    const cached = this.#poolPlugins.get(cacheKey);
    if (cached?.signature === signature) return cached.plugin;
    try {
      const plugin = createEmbeddedPoolPlugin({
        ...config,
        clientName: identity || config.fallbackName,
        profileUrl: profile.website || undefined,
        contactEmail: profile.email || undefined,
        desiredStatePath: this.desiredStatePath,
        request: config.request ?? this.request,
      });
      this.#poolPlugins.set(cacheKey, { signature, plugin });
      return plugin;
    } catch { return null; }
  }

  poolPlugin() {
    const id = this.currentPoolId();
    return id ? this.poolPluginFor(id) : null;
  }

  allPoolPlugins() {
    const plugins = [];
    const pools = this.#pools();
    for (const pool of pools) {
      const plugin = this.poolPluginFor(pool.id);
      if (plugin) plugins.push({ poolId: pool.id, poolName: pool.name, plugin });
    }
    if (!pools.length && this.#defaultExchange?.config) {
      const plugin = this.poolPluginFor('default');
      if (plugin) plugins.push({ poolId: 'default', poolName: '共享池', plugin });
    }
    return plugins;
  }

  #poolResolver() {
    if (!this.allPoolPlugins().length && !this.joinedPoolIds().length) return null;
    return {
      poolPluginFor: (poolId) => this.poolPluginFor(poolId),
      allPoolPlugins: () => this.allPoolPlugins(),
      joinedPoolIds: () => this.joinedPoolIds(),
    };
  }

  async migrateLegacyPublications() {
    return migrateLegacyPublications(this.store, this.#poolResolver(), this.clock);
  }

  #requirePoolPlugin() {
    const plugin = this.poolPlugin();
    if (!plugin) throw new InputError('还没有连接池子，请先在「池子」里添加并选中。', 503);
    return plugin;
  }

  get tasks() {
    return this.exchange?.tasks ?? this.#defaultTasks ?? null;
  }

  #storedCurrentPoolId() {
    return this.store.appSetting('currentPoolId') || null;
  }

  #pools() {
    return parsePools(this.store.appSetting('pools'));
  }

  #savePools(pools) {
    this.store.saveAppSetting('pools', JSON.stringify(pools));
  }

  #currentPool() {
    const id = this.#storedCurrentPoolId();
    return id ? this.#pools().find((pool) => pool.id === id) ?? null : null;
  }

  // 池中身份：优先主人称呼，其次店铺名，最后环境客户端名。
  // 两个预览实例不再都叫 preview——填了个人信息或开了店就带自己的名字。
  poolIdentityName() {
    const profile = this.profile();
    const shop = this.shop();
    return profile.displayName || profile.name
      || (shop.enabled && shop.name) || this.#clientName;
  }

  // v2 摘要发布者：商品带店铺名（顾客认店），其余带主人名；联系方式原文
  // 只随摘要存池端，公开视图只标类型（sanitizeSummary），选定后互换。
  poolPublisher(kind) {
    const profile = this.profile();
    const shop = this.shop();
    const name = kind === 'products' && shop.enabled && shop.name
      ? shop.name : this.poolIdentityName();
    return {
      name,
      profileUrl: profile.website || null,
      contacts: this.poolContacts(profile),
    };
  }

  // 对外智能体地址：AGENT_DESK_PUBLIC_URL（预览/自有服务器）+ /agent。
  // 协商消息经此签名直连；未配置时协商降级为不可直连（明确报错不假装）。
  publicAgentUrl() {
    const base = (this.env.AGENT_DESK_PUBLIC_URL || '').replace(/\/$/, '');
    return base ? base + '/agent' : '';
  }

  // 联系方式 = 个人信息邮箱/网站 + 智能体地址（开启端点且有对外地址时）。
  // 公开摘要与待处理邀请只标类型；邀请可附本次协商专用 replyChannel（仅 agent），
  // 邮箱与智能体长期联系方式原文选定后才互换。
  poolContacts(profile = this.profile()) {
    const contacts = profileContacts(profile);
    const agentUrl = this.publicAgentUrl();
    if (agentUrl && this.agentEndpointEnabled()) {
      contacts.push({ type: 'agent', value: agentUrl, publicKey: this.store.agentIdentity().publicKey });
    }
    return contacts;
  }

  // 需求协商服务（同一条需求多 AI 沟通）：懒构造，依赖收拢在此注入。
  negotiationService() {
    if (this.#negotiation) return this.#negotiation;
    const desk = this;
    this.#negotiation = createNegotiationService({
      store: this.store,
      clock: this.clock,
      request: this.request,
      identityName: () => desk.poolIdentityName(),
      publicAgentUrl: () => desk.publicAgentUrl(),
      poolClient: () => desk.poolPlugin()?.client() ?? null,
      inviteToPublication: async (publicationId, message) => {
        const profile = desk.profile();
        const ownContacts = desk.poolContacts(profile);
        const replyChannel = replyChannelFromContacts(ownContacts);
        const card = normalizeContactCard({
          name: desk.poolIdentityName(),
          profileUrl: profile.website || undefined,
          contacts: ownContacts,
          ...(replyChannel ? { replyChannel } : {}),
          intro: profile.bio,
          areaLabel: profile.region,
        });
        return desk.#requirePoolPlugin().invite({ publicationId, card, message });
      },
      selectInvite: (publicationId, inviteId) =>
        desk.#requirePoolPlugin().myPublications({ action: 'select', publicationId, inviteId }),
      declineInvite: (publicationId, inviteId) =>
        desk.#requirePoolPlugin().myPublications({ action: 'decline', publicationId, inviteId }),
      publicationMeta: (publicationId) => {
        const item = desk.allPersonalItems().find((entry) =>
          entry.publicationTaskId === publicationId
          || entry.publications?.some((pub) => pub.publicationId === publicationId));
        if (!item) return null;
        return {
          title: item.title,
          budgetCents: item.details?.budgetCents ?? item.details?.priceCents ?? null,
        };
      },
      // 成交生成订单草稿/约定单：进既有订单流（待确认→…），金额=成交价，
      // 备注标明协商来源；付款仍走收款码直达，协商层不碰资金。
      createOrderDraft: (branch, agreedPriceCents) => {
        return desk.store.transaction(() => {
          const order = buildNegotiationOrderDraft({
            branch,
            agreedPriceCents,
            paymentNote: desk.shop().paymentNote ?? '',
            now: desk.clock(),
          });
          desk.#saveShopOrders(appendShopOrder(desk.shopOrders(), order));
          return order;
        });
      },
    });
    return this.#negotiation;
  }

  negotiate(args) {
    return this.negotiationService().negotiate(args ?? {});
  }

  receiveNegotiation(envelope) {
    return this.negotiationService().receive(envelope);
  }


  state() {
    const pools = this.listPools();
    return {
      providers: this.store.providers(),
      agents: this.store.agents(),
      schedules: this.store.schedules(),
      runs: this.store.runs(),
      notifications: this.store.notifications(),
      unread: this.store.unread(),
      settings: visibleSettings(this.store.settings()),
      personalCounts: this.store.personalCounts(),
      exchangeEnabled: Boolean(this.exchange),
      pools: pools.pools,
      currentPoolId: pools.currentPoolId,
      profile: this.profile(),
    };
  }

  // 个人信息：存 app_settings.profile；电话/邮箱/精确地址不进池摘要，
  // 发布/下单/展示页可复用，助手经工具读取（主人自己的数据）。
  profile() {
    return parseProfile(this.store.appSetting('profile'));
  }

  saveProfile(input) {
    const profile = normalizeProfile(input ?? {});
    this.store.saveAppSetting('profile', JSON.stringify(profile));
    return profile;
  }

  // 助手长期记忆：只存个人端，主人可在「我的 · 记忆」查看/编辑/删除。
  addMemory(input) {
    return this.memory.add(input ?? {});
  }

  searchMemory(query, options) {
    return this.memory.search(query, options);
  }

  listMemories({ q = '', category, status = 'active', limit } = {}) {
    if (q && status === 'active') return this.memory.search(q, { category, limit: limit ?? 50 });
    const { results } = this.memory.list({ category, status, limit: limit ?? 200 });
    const keyword = String(q).trim();
    return {
      results: keyword
        ? results.filter((item) => item.content.includes(keyword))
        : results,
      counts: this.memory.counts(),
    };
  }

  updateMemory(id, input) {
    return this.memory.update(id, input ?? {});
  }

  deleteMemory(id) {
    return this.memory.remove(id);
  }

  showcaseInfo() {
    const items = this.allPersonalItems();
    const profile = this.profile();
    return {
      counts: Object.fromEntries(personalKinds.map((kind) => [kind, items.filter((item) => item.kind === kind).length])),
      contact: profile.email || profile.website || '',
      displayName: profile.displayName || profile.name || '',
    };
  }

  // 设置概览给助手：只回名称/状态，密钥原文永不进工具结果。
  settingsOverview() {
    const state = this.state();
    return {
      providers: state.providers.map(({ id, name, format, model, hasKey }) => ({ id, name, format, model, hasKey })),
      agents: state.agents.map(({ id, name, description, providerId }) => ({ id, name, description, providerId })),
      schedules: state.schedules.map(({ id, name, enabled, nextAt }) => ({ id, name, enabled, nextAt })),
      notifications: state.settings,
      unread: state.unread,
      exchangeEnabled: state.exchangeEnabled,
    };
  }

  // 助手工具宿主：委托给 assistant 模块的 createAssistantHost。
  assistantHost(publish) {
    const desk = this;
    return createAssistantHost({
      profile: () => desk.profile(),
      saveProfile: (input) => desk.saveProfile(input),
      searchMemory: (query, options) => desk.searchMemory(query, options),
      addMemory: (input) => desk.addMemory(input),
      listMemories: (options) => desk.listMemories(options),
      deleteMemory: (id) => desk.deleteMemory(id),
      memory: {
        contextFor: (prompt) => desk.memory.contextFor(prompt),
        counts: () => desk.memory.counts(),
      },
      addresses: () => desk.addresses(),
      saveAddress: (input, id) => desk.saveAddress(input, id),
      deleteAddress: (id) => desk.deleteAddress(id),
      listPersonal: (kind) => desk.listPersonal(kind),
      getPersonal: (kind, id) => desk.getPersonal(kind, id),
      savePersonal: (kind, input, id) => desk.savePersonal(kind, input, id),
      deletePersonal: (kind, id) => desk.deletePersonal(kind, id),
      setPersonalSolved: (kind, id, solved) => desk.setPersonalSolved(kind, id, solved),
      shop: () => desk.shop(),
      saveShop: (input) => desk.saveShop(input),
      shopOrders: () => desk.shopOrders(),
      updateShopOrder: (id, input) => desk.updateShopOrder(id, input),
      listPools: () => desk.listPools(),
      directoryConfig: () => desk.directoryConfig(),
      saveDirectoryConfig: (input) => desk.saveDirectoryConfig(input),
      resetDirectoryConfig: () => desk.resetDirectoryConfig(),
      discoverPools: (filters) => desk.discoverPools(filters),
      registerPoolToDirectory: (input) => desk.registerPoolToDirectory(input),
      listDirectoryRegistrations: () => desk.listDirectoryRegistrations(),
      unregisterFromDirectory: (id) => desk.unregisterFromDirectory(id),
      judgeDelivery: (args) => desk.judgeDelivery(args),
      agentInbox: () => desk.agentInbox(),
      readAgentMessage: (id) => desk.readAgentMessage(id),
      listDevPages: () => desk.listDevPages(),
      getDevPage: (id) => desk.getDevPage(id),
      showcaseInfo: () => desk.showcaseInfo(),
      settingsOverview: () => desk.settingsOverview(),
      negotiate: (args) => desk.negotiate(args),
      poolIdentityName: () => desk.poolIdentityName(),
      poolContacts: (profile) => desk.poolContacts(profile),
      tryGeocode: (text) => desk.#tryGeocode(text),
      requirePoolPlugin: () => desk.#requirePoolPlugin(),
    }, publish);
  }

  listPersonal(kind) {
    requirePersonalModule(kind);
    return this.store.personalItems(kind);
  }

  getPersonal(kind, id) {
    requirePersonalModule(kind);
    return requiredItem(this.store.personalItem(kind, id), '记录');
  }

  savePersonal(kind, input, id) {
    const details = normalizePersonalItem(kind, input);
    const item = { ...details, kind, id: id ?? randomUUID(), updatedAt: this.clock() };
    if (id) return requiredItem(this.store.updatePersonal(item), '记录');
    return this.store.insertPersonal({ ...item, createdAt: item.updatedAt });
  }

  deletePersonal(kind, id) {
    requirePersonalModule(kind);
    const existing = this.store.personalItem(kind, id);
    requiredItem(this.store.deletePersonal(kind, id), '记录');
    // 本地条目已删除时，同步标记期望清单为已撤回，避免守护重发复活已删条目。
    if (existing) {
      const pubIds = new Set();
      if (existing.publicationTaskId && uuidPattern.test(existing.publicationTaskId)) pubIds.add(existing.publicationTaskId);
      if (existing.lastPublicationId && uuidPattern.test(existing.lastPublicationId)) pubIds.add(existing.lastPublicationId);
      for (const pub of existing.publications ?? []) {
        if (pub.publicationId && uuidPattern.test(pub.publicationId)) pubIds.add(pub.publicationId);
      }
      for (const publicationId of pubIds) {
        try {
          this.poolPlugin()?.desiredState({ action: 'mark_withdrawn', publicationId, localId: existing.id });
        } catch { /* 清单未登记或未连池时忽略 */ }
      }
    }
  }

  // 已解决标记：本地 solved 列为准，不进入发布摘要；条目已发 v2 池子时
  // 按所属 poolId 分组同步期望状态清单并立即取消对应池中的摘要（open 撤回 / locked 完成），
  // 不再用当前池覆盖其他池，也不误清无 poolId 的待核对记录。池同步失败不回滚本地标记。
  async setPersonalSolved(kind, id, solved) {
    requirePersonalModule(kind);
    if (typeof solved !== 'boolean') throw new InputError('请选择已解决或未解决。');
    const item = requiredItem(this.store.setPersonalSolved(kind, id, solved), '记录');
    this.store.migrateLegacyPublications();
    let livePubs = this.store.personalPublications({ localItemId: item.id })
      .filter((pub) => pub.status !== 'closed' && uuidPattern.test(pub.publicationId));
    if (livePubs.some((pub) => pub.status === 'pending_verification')) {
      await this.migrateLegacyPublications();
      livePubs = this.store.personalPublications({ localItemId: item.id })
        .filter((pub) => pub.status !== 'closed' && uuidPattern.test(pub.publicationId));
    }
    if (!livePubs.length) return item;

    const byPool = new Map();
    for (const pub of livePubs) {
      const key = pub.poolId ?? null;
      const list = byPool.get(key) ?? [];
      list.push(pub);
      byPool.set(key, list);
    }

    const details = [];
    for (const [poolId, pubs] of byPool.entries()) {
      if (!poolId) {
        for (const pub of pubs) {
          details.push({ poolId: null, publicationId: pub.publicationId, poolSync: 'pending_verification' });
        }
        continue;
      }
      const plugin = this.poolPluginFor(poolId);
      if (!plugin) {
        for (const pub of pubs) {
          details.push({
            poolId, publicationId: pub.publicationId, poolSync: 'failed',
            error: '该发布所属的池子未连接或缺少密钥。',
          });
        }
        continue;
      }
      try {
        for (const pub of pubs) {
          try {
            plugin.desiredState({
              action: solved ? 'mark_solved' : 'mark_unsolved',
              publicationId: pub.publicationId,
              localId: item.id,
            });
          } catch { /* 期望清单未登记该条目时忽略，下面直接动池中摘要。 */ }
        }
        if (!solved) {
          for (const pub of pubs) {
            details.push({ poolId, publicationId: pub.publicationId, poolSync: 'marked_unsolved' });
          }
          continue;
        }
        const mine = await plugin.myPublications();
        const mineById = new Map((mine.items ?? []).map((entry) => [entry.id, entry]));
        for (const pub of pubs) {
          const remote = mineById.get(pub.publicationId);
          if (!remote || ['withdrawn', 'expired', 'completed'].includes(remote.status)) {
            this.store.closePersonalPublication({
              localItemId: item.id, poolId, publicationId: pub.publicationId,
              now: this.clock(), statusAfterClose: statusAfterPublicationExpires,
            });
            details.push({ poolId, publicationId: pub.publicationId, poolSync: 'already_closed' });
            continue;
          }
          const action = remote.status === 'locked' ? 'complete' : 'withdraw';
          await plugin.myPublications({ action, publicationId: pub.publicationId });
          this.store.closePersonalPublication({
            localItemId: item.id, poolId, publicationId: pub.publicationId,
            now: this.clock(), statusAfterClose: statusAfterPublicationExpires,
          });
          details.push({
            poolId, publicationId: pub.publicationId,
            poolSync: action === 'complete' ? 'completed' : 'withdrawn',
          });
        }
      } catch (error) {
        for (const pub of pubs) {
          details.push({ poolId, publicationId: pub.publicationId, poolSync: 'failed', error: error.message });
        }
      }
    }

    const latestItem = this.store.personalItem(kind, id) ?? item;
    const failed = details.find((entry) => entry.poolSync === 'failed');
    const summarySync = details.length === 1
      ? details[0].poolSync
      : failed
        ? 'failed'
        : details.some((entry) => entry.poolSync === 'pending_verification')
          ? 'pending_verification'
          : details.find((entry) => entry.poolSync === 'withdrawn' || entry.poolSync === 'completed')?.poolSync
            ?? details[0].poolSync;
    return {
      ...latestItem,
      poolSync: summarySync,
      ...(failed?.error ? { poolSyncError: failed.error } : {}),
      poolSyncDetails: details,
    };
  }

  allPersonalItems() {
    return personalKinds.flatMap((kind) => this.store.personalItems(kind));
  }

  // 一键展示页：只生成静态 HTML 文本，不写文件、不对外暴露。
  showcase(contact) {
    const value = field(contact, '联系方式', 200);
    const items = this.allPersonalItems();
    return {
      html: buildShowcaseHtml({ items, contact: value }),
      filename: showcaseFilename(),
      counts: Object.fromEntries(personalKinds.map((kind) => [kind, items.filter((item) => item.kind === kind).length])),
    };
  }

  // 店铺：「我的」之下的可开关模块；资料存 app_settings.shop，不新增表。
  shop() {
    return parseShop(this.store.appSetting('shop'));
  }

  async saveShop(input) {
    const shop = normalizeShop(input ?? {});
    // 配送中心只填了地址：自动解析坐标回填，用户不用手填经纬度。
    const center = shop.delivery.center;
    if (center && center.lat == null && center.addressText) {
      const resolved = await this.#tryGeocode(center.addressText);
      if (resolved) {
        shop.delivery.center = {
          ...center, lat: resolved.lat, lng: resolved.lng, crs: resolved.crs,
          geocodeSource: resolved.provider,
        };
      }
    }
    this.store.saveAppSetting('shop', JSON.stringify(shop));
    return shop;
  }

  // ---- 地理编码：地址→坐标。配置存 app_settings.geocode（高德 key 加密），
  // 没配 key 用 OpenStreetMap 兜底；结果缓存 app_settings.geocodeCache。----
  #geocodeConfig() {
    try { return JSON.parse(this.store.appSetting('geocode') || '{}'); } catch { return {}; }
  }

  #amapKey() {
    const cipher = this.#geocodeConfig().amapKeyCipher;
    if (cipher) {
      try { return this.store.decryptSecret(cipher); } catch { return ''; }
    }
    return this.env.WIFREE_AMAP_KEY || '';
  }

  geocodeSettings() {
    const hasAmapKey = Boolean(this.#amapKey());
    return {
      hasAmapKey,
      provider: hasAmapKey ? 'amap' : 'nominatim',
      providerLabel: hasAmapKey ? '高德地图（已配 key）' : 'OpenStreetMap（免 key 兜底，国内门牌精度有限）',
    };
  }

  saveGeocodeSettings(input) {
    const body = input ?? {};
    const config = this.#geocodeConfig();
    if (body.clear === true) delete config.amapKeyCipher;
    else if (typeof body.amapKey === 'string' && body.amapKey.trim()) {
      config.amapKeyCipher = this.store.encryptSecret(body.amapKey.trim());
    }
    this.store.saveAppSetting('geocode', JSON.stringify(config));
    return this.geocodeSettings();
  }

  async geocode(text) {
    const address = typeof text === 'string' ? text.trim() : '';
    const cache = parseGeocodeCache(this.store.appSetting('geocodeCache'));
    if (address && cache[address]) return { ...cache[address], cached: true };
    const result = await geocodeAddressText(address, {
      amapKey: this.#amapKey(), request: this.request,
    });
    this.store.saveAppSetting('geocodeCache', JSON.stringify(withGeocodeCache(cache, address, result)));
    return result;
  }

  // 解析失败不阻断保存/下单：返回 null，调用方降级（手填兜底/待人工确认）。
  async #tryGeocode(text) {
    if (this.env.WIFREE_GEOCODE === 'off') return null;
    try { return await this.geocode(text); } catch { return null; }
  }

  // ---- 手动池子：清单存 app_settings.pools，密钥/令牌只存 AES-256-GCM 密文 ----
  listPools() {
    const pools = this.#pools();
    const stored = this.#storedCurrentPoolId();
    const currentPoolId = stored && pools.some((pool) => pool.id === stored) ? stored : null;
    return { pools: pools.map((pool) => publicPool(pool, currentPoolId)), currentPoolId };
  }

  // 列表接口前按 TTL 复探：health 缺失或 checkedAt 超过 60 秒时并行重探并写回，
  // 探活失败同样更新 checkedAt，避免每次打开列表都触发 5 秒超时。
  async listPoolsFresh() {
    const pools = this.#pools();
    const now = this.clock();
    const stale = pools.filter((pool) =>
      !pool.health || !Number.isFinite(pool.health.checkedAt) || now - pool.health.checkedAt > poolHealthTtlMs);
    if (stale.length > 0) {
      const probed = await Promise.all(stale.map(async (pool) => {
        let health;
        try {
          health = await probePoolHealth(pool.url, this.request);
        } catch {
          health = { reachable: false, error: '无法连接到池子。' };
        }
        return [pool.id, { verified: health.reachable === true, health: { ...health, checkedAt: this.clock() } }];
      }));
      const updates = new Map(probed);
      const latest = this.#pools();
      let changed = false;
      const merged = latest.map((pool) => {
        const update = updates.get(pool.id);
        if (!update) return pool;
        if (Number.isFinite(pool.health?.checkedAt) && pool.health.checkedAt >= update.health.checkedAt) return pool;
        changed = true;
        return { ...pool, verified: update.verified, health: update.health };
      });
      if (changed) this.#savePools(merged);
    }
    return this.listPools();
  }

  // 探活：只请求公开的 GET /api/tasks/health，不带任何凭据。
  async probePool(url) {
    return probePoolHealth(url, this.request);
  }

  async savePool(input, id) {
    const pools = this.#pools();
    const index = id ? pools.findIndex((pool) => pool.id === id) : -1;
    if (id && index < 0) throw new InputError('池子不存在。', 404);
    const previous = index >= 0 ? pools[index] : undefined;
    const body = input ?? {};
    const url = normalizePoolUrl(body.url ?? previous?.url);
    const { name, visibility, access } = poolMetadata(body, previous, url);
    const keyCipher = poolKeyCipher(body, previous, this.store.encryptSecret);
    if (!previous) {
      const targetUrl = canonicalPoolUrl(url.toString());
      const existing = pools.find((pool) => canonicalPoolUrl(pool.url) === targetUrl);
      if (existing) {
        return { ...publicPool(existing, this.#storedCurrentPoolId()), alreadyJoined: true };
      }
    }
    const tokenCipher = poolTokenCipher(previous, this.store.encryptSecret);
    const now = this.clock();
    const health = await probePoolHealth(url.toString(), this.request);
    const entry = {
      id: previous?.id ?? randomUUID(),
      name, url: url.toString(), visibility, access,
      keyCipher, tokenCipher,
      verified: health.reachable === true,
      health: { ...health, checkedAt: now },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    if (previous) pools[index] = entry;
    else pools.push(entry);
    this.#savePools(pools);
    this.#invalidatePoolPlugin(entry.id);
    // 首次添加或当前池已失效时自动选中新池，避免保存后仍无法连接。
    const current = this.#storedCurrentPoolId();
    if (!current || !pools.some((pool) => pool.id === current)) {
      this.store.saveAppSetting('currentPoolId', entry.id);
    }
    return publicPool(entry, this.#storedCurrentPoolId());
  }

  // ---- 公开池目录：默认目录可改，管理令牌加密存本机，绝不回传原文 ----
  #directoryRegistrations() {
    return parseDirectoryRegistrations(this.store.appSetting('directoryRegistrations'));
  }

  #saveDirectoryRegistrations(list) {
    this.store.saveAppSetting('directoryRegistrations', JSON.stringify(list));
  }

  directoryConfig() {
    const defaultUrl = resolveDefaultDirectoryUrl(this.env);
    const saved = (this.store.appSetting('directoryUrl') || '').trim();
    if (saved) return { url: saved, defaultUrl, isCustom: true };
    return { url: defaultUrl, defaultUrl, isCustom: false };
  }

  saveDirectoryConfig(input) {
    const url = normalizeDirectoryUrl(input?.url, '目录地址');
    this.store.saveAppSetting('directoryUrl', url);
    return this.directoryConfig();
  }

  resetDirectoryConfig() {
    this.store.saveAppSetting('directoryUrl', '');
    return this.directoryConfig();
  }

  async discoverPools(filters = {}) {
    const directory = this.directoryConfig();
    const result = await fetchDirectoryPools(directory.url, filters ?? {}, this.request);
    const joinedUrls = new Set(this.#pools().map((pool) => canonicalPoolUrl(pool.url)));
    const pools = result.pools.map((entry) => ({
      ...entry,
      joined: joinedUrls.has(canonicalPoolUrl(entry.url)),
    }));
    return { directory, pools, total: result.total };
  }

  async registerPoolToDirectory(input) {
    const directory = this.directoryConfig();
    const { pool, manageToken } = await registerPoolInDirectory(directory.url, input, this.request);
    const tokenCipher = this.store.encryptSecret(manageToken);
    const record = {
      id: pool.id,
      name: pool.name,
      url: pool.url,
      directoryUrl: directory.url,
      tokenCipher,
      registeredAt: pool.registeredAt ?? this.clock(),
    };
    const list = this.#directoryRegistrations().filter((item) => item.id !== record.id);
    list.push(record);
    this.#saveDirectoryRegistrations(list);
    return { pool, registered: true };
  }

  listDirectoryRegistrations() {
    return { registrations: this.#directoryRegistrations().map(publicDirectoryRegistration) };
  }

  async unregisterFromDirectory(id) {
    const targetId = field(id, '注册编号', 128, { required: true });
    const list = this.#directoryRegistrations();
    const record = list.find((item) => item.id === targetId);
    if (!record) throw new InputError('目录注册记录不存在。', 404);
    let manageToken;
    try {
      manageToken = this.store.decryptSecret(record.tokenCipher);
    } catch {
      throw new InputError('无法解密本地保存的管理令牌。', 500);
    }
    await unregisterPoolInDirectory(record.directoryUrl, record.id, manageToken, this.request);
    this.#saveDirectoryRegistrations(list.filter((item) => item.id !== targetId));
    return { ok: true };
  }

  selectPool(id) {
    if (!this.#pools().some((pool) => pool.id === id)) throw new InputError('池子不存在。', 404);
    this.store.saveAppSetting('currentPoolId', id);
    return this.listPools();
  }

  deletePool(id) {
    const pools = this.#pools();
    const remaining = pools.filter((pool) => pool.id !== id);
    if (remaining.length === pools.length) throw new InputError('池子不存在。', 404);
    this.#savePools(remaining);
    this.#invalidatePoolPlugin(id);
    // 删除当前池后切到剩余第一个；没有剩余池时置空，回退环境变量池。
    if (this.#storedCurrentPoolId() === id) {
      this.store.saveAppSetting('currentPoolId', remaining[0]?.id ?? '');
    }
    return this.listPools();
  }

  #invalidatePoolPlugin(id) {
    if (!id || id === 'default') return;
    const prefix = `${id}|`;
    for (const key of this.#poolPlugins.keys()) {
      if (key === id || key.startsWith(prefix)) this.#poolPlugins.delete(key);
    }
  }

  shopPage() {
    const shop = this.shop();
    if (!shop.enabled) throw new InputError('店铺未开启，先完成开店向导。', 409);
    const items = this.allPersonalItems();
    return { shop, html: buildShopHtml({ shop, items }), filename: shopFilename(shop) };
  }

  shopCopy(input) {
    return copySuggestion(input ?? {});
  }

  // 在线下单：订单存 app_settings.shopOrders，不进池子；收款码直达店家、人工确认。
  // 下单即扣库存（预留），取消回补；顾客精确地址只存本机。
  shopOrders() {
    return parseShopOrders(this.store.appSetting('shopOrders'));
  }

  #saveShopOrders(orders) {
    this.store.saveAppSetting('shopOrders', JSON.stringify(orders));
  }

  #applyStock(item, stock) {
    this.store.updatePersonal({
      ...item, details: { ...item.details, stock }, updatedAt: this.clock(),
    });
  }

  async placeShopOrder(input) {
    const body = { ...(input ?? {}) };
    const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey);
    if (idempotencyKey) {
      const existing = findShopOrderByIdempotencyKey(this.shopOrders(), idempotencyKey);
      if (existing) return existing;
    }
    // 顾客只填收货地址即可：无坐标时自动解析，配送费照常自动算；
    // 解析失败不拦单，配送费标待店家确认（原 pending_manual 口径）。
    if ((body.fulfillment ?? 'delivery') === 'delivery' && !body.point?.lat && body.addressText) {
      const resolved = await this.#tryGeocode(body.addressText);
      if (resolved) body.point = { lat: resolved.lat, lng: resolved.lng, crs: resolved.crs };
    }
    return this.store.transaction(() => {
      const orders = this.shopOrders();
      if (idempotencyKey) {
        const existing = findShopOrderByIdempotencyKey(orders, idempotencyKey);
        if (existing) return existing;
      }
      const { order, stockChanges } = buildShopOrder({
        shop: this.shop(), items: this.allPersonalItems(), input: body, now: this.clock(),
      });
      for (const change of stockChanges) this.#applyStock(change.item, change.stock);
      this.#saveShopOrders(appendShopOrder(orders, order));
      return order;
    });
  }

  updateShopOrder(id, input) {
    return this.store.transaction(() => {
      const orders = this.shopOrders();
      const index = orders.findIndex((order) => order.id === id);
      if (index < 0) throw new InputError('订单不存在。', 404);
      const now = this.clock();
      const hasPayment = input?.paymentStatus != null;
      const hasStatus = input?.status != null;
      // 支付状态与订单状态分开：支持单独或组合流转，同一事务内先校验全部状态机再落库，
      // 任一步失败全部回滚，不留半成品状态；取消回补库存与订单状态原子提交。
      let nextOrder = orders[index];
      let restoreLines = [];
      if (hasPayment) {
        nextOrder = transitionShopPayment(nextOrder, input.paymentStatus, now);
      }
      if (hasStatus || !hasPayment) {
        const transitioned = transitionShopOrder(nextOrder, input?.status, now);
        nextOrder = transitioned.order;
        restoreLines = transitioned.restoreLines;
      }
      for (const line of restoreLines) {
        const item = this.store.personalItem(line.kind, line.itemId);
        if (item && item.details?.stock != null) this.#applyStock(item, item.details.stock + line.quantity);
      }
      orders[index] = nextOrder;
      this.#saveShopOrders(orders);
      return nextOrder;
    });
  }

  // 买家常用地址：精确地址只存本机 app_settings.addresses，不进池子、不写日志。
  addresses() {
    return parseAddresses(this.store.appSetting('addresses'));
  }

  async saveAddress(input, id) {
    const list = this.addresses();
    if (id && !list.some((address) => address.id === id)) {
      throw new InputError('地址不存在。', 404);
    }
    let address = normalizeAddress(input ?? {}, { id });
    // 只填地址没填坐标：自动解析回填并缓存到地址记录；用户手填坐标优先，
    // 解析失败仍保存（坐标为空，界面提示可手填兜底）。
    if (address.lat == null && address.addressText) {
      const resolved = await this.#tryGeocode(address.addressText);
      if (resolved) {
        address = {
          ...address, lat: resolved.lat, lng: resolved.lng, crs: resolved.crs,
          geocodeSource: resolved.provider, formattedAddress: resolved.formattedAddress || '',
        };
      }
    }
    const next = id
      ? list.map((item) => item.id === id ? address : item)
      : [...list, address];
    this.store.saveAppSetting('addresses', JSON.stringify(next));
    return address;
  }

  deleteAddress(id) {
    const list = this.addresses();
    const remaining = list.filter((address) => address.id !== id);
    if (remaining.length === list.length) throw new InputError('地址不存在。', 404);
    this.store.saveAppSetting('addresses', JSON.stringify(remaining));
  }

  // 定向联系配送判定：纯函数计算，不回显精确地址，也不写日志。
  async judgeDelivery(input) {
    const body = input ?? {};
    let buyerPoint = body.buyerPoint
      ?? (body.lat != null || body.lng != null ? { lat: body.lat, lng: body.lng, crs: body.crs } : null);
    // 只给收货地址也能判定：先自动解析坐标。
    if (!buyerPoint?.lat && body.addressText) {
      const resolved = await this.#tryGeocode(body.addressText);
      if (resolved) buyerPoint = { lat: resolved.lat, lng: resolved.lng, crs: resolved.crs };
    }
    return judgeDirectedContact({ shop: this.shop(), buyerPoint });
  }

  agentEndpointEnabled() {
    if (this.env.AGENT_DESK_AGENT_ENDPOINT === '1') return true;
    return this.store.appSetting('agentEndpoint') === '1';
  }

  agentEndpointInfo(request) {
    const forced = this.env.AGENT_DESK_AGENT_ENDPOINT === '1';
    const port = request?.socket?.localPort;
    return {
      enabled: this.agentEndpointEnabled(),
      forced,
      immediate: true,
      protocolVersion: 2,
      address: port ? 'http://127.0.0.1:' + port + '/agent' : '/agent',
      publicKey: this.store.agentIdentity().publicKey,
    };
  }

  saveAgentEndpoint(input, request) {
    if (typeof input?.enabled !== 'boolean') throw new InputError('请选择开启或关闭智能体端点。');
    if (this.env.AGENT_DESK_AGENT_ENDPOINT === '1') {
      throw new InputError('环境变量 AGENT_DESK_AGENT_ENDPOINT=1 已强制开启，不能在界面关闭。', 409);
    }
    this.store.saveAppSetting('agentEndpoint', input.enabled ? '1' : '0');
    return this.agentEndpointInfo(request);
  }

  agentInbox() {
    return {
      enabled: this.agentEndpointEnabled(),
      unread: this.store.unreadAgentMessages(),
      publicKey: this.store.agentIdentity().publicKey,
      messages: this.store.agentMessages({ limit: 100 }),
    };
  }

  readAgentMessage(id) {
    const message = this.store.markAgentMessageRead(
      field(id, '消息编号', 64, { required: true }), this.clock(),
    );
    if (!message) throw new InputError('智能体消息不存在。', 404);
    return { message, unread: this.store.unreadAgentMessages() };
  }

  // 只读对账视图：按所属 poolId 分组向各自池子读取 mine，禁止用当前池判定其他池条目消失。
  async poolReconcile() {
    const desiredStatePath = this.desiredStatePath;
    const desired = loadDesiredState(desiredStatePath);
    const localItems = this.allPersonalItems();
    const plugins = this.allPoolPlugins();
    const poolNames = new Map(this.#pools().map((pool) => [pool.id, pool.name]));
    const currentPoolId = this.currentPoolId();

    if (!plugins.length) {
      if (!this.exchange) {
        return { connected: false, desiredStatePath, entries: [], unregistered: 0 };
      }
      try {
        const result = await this.exchange.v2.myPublications();
        const mine = Array.isArray(result?.items) ? result.items : [];
        const mineByPool = new Map([['default', mine]]);
        return {
          connected: true, desiredStatePath, currentPoolId: currentPoolId ?? 'default',
          ...buildReconcileView({ desired, mine, mineByPool, poolNames, currentPoolId: currentPoolId ?? 'default', localItems }),
        };
      } catch (error) {
        return {
          connected: true, desiredStatePath, entries: [], unregistered: 0,
          error: error instanceof InputError ? error.message : '无法读取池中发布状态。',
        };
      }
    }

    const mineByPool = new Map();
    const poolErrors = new Map();
    await Promise.all(plugins.map(async ({ poolId, poolName, plugin }) => {
      if (poolName) poolNames.set(poolId, poolName);
      try {
        const result = await plugin.myPublications();
        mineByPool.set(poolId, Array.isArray(result?.items) ? result.items : []);
      } catch (error) {
        poolErrors.set(poolId, error instanceof InputError ? error.message : '无法读取池中发布状态。');
      }
    }));

    return {
      connected: true,
      desiredStatePath,
      currentPoolId,
      ...buildReconcileView({ desired, mineByPool, poolErrors, poolNames, currentPoolId, localItems }),
      ...(poolErrors.size === plugins.length && plugins.length > 0
        ? { error: [...poolErrors.values()][0] }
        : {}),
    };
  }

  // 撤回自己在池中的 v2 发布（个人端可用；按所属 poolId 路由并只关闭该池关联，不影响其他池）。
  async withdrawPoolPublication(id, poolId = null) {
    const publicationId = field(id, '发布编号', 64, { required: true });
    const assoc = this.store.findPersonalPublication(publicationId, poolId);
    const targetPoolId = poolId ?? assoc?.poolId ?? this.currentPoolId();
    const plugin = targetPoolId ? this.poolPluginFor(targetPoolId) : this.#requirePoolPlugin();
    if (!plugin) throw new InputError('还没有连接池子，请先在「池子」里添加并选中。', 503);
    const result = await plugin.myPublications({ action: 'withdraw', publicationId });
    // 确保期望状态清单同步标记为已撤回，守护后续对账不会重发复活。
    try {
      plugin.desiredState({ action: 'mark_withdrawn', publicationId, localId: assoc?.localItemId });
    } catch { /* 清单未登记时忽略 */ }
    const updated = this.store.closePersonalPublication({
      poolId: targetPoolId,
      publicationId,
      now: this.clock(),
      statusAfterClose: statusAfterPublicationExpires,
    });
    if (!updated.length) {
      for (const kind of personalKinds) {
        const item = this.store.personalItems(kind)
          .find((entry) => entry.publicationTaskId === publicationId
            && !entry.publications?.some((pub) => pub.status !== 'closed' && pub.poolId !== targetPoolId));
        if (item) this.store.finishPersonalPublication(item, statusAfterPublicationExpires(item), this.clock());
      }
    }
    return result;
  }

  // 池子页统一服务：委托给 exchange 模块的 pool-service。
  poolService() {
    return createPoolService({
      plugin: this.poolPlugin(),
      legacy: this.#defaultExchange,
      hasCurrentPool: Boolean(this.#currentPool()),
      profile: () => this.profile(),
      shop: () => this.shop(),
      identityName: () => this.poolIdentityName(),
      contacts: (profile) => this.poolContacts(profile),
      withdraw: (id) => this.withdrawPoolPublication(id, this.currentPoolId()),
    });
  }

  async publicationStatus(id) {
    const publicationId = field(id, '发布 ID', 64, { required: true }).toLowerCase();
    if (uuidPattern.test(publicationId)) {
      const assoc = this.store.findPersonalPublication(publicationId);
      const plugin = assoc?.poolId ? this.poolPluginFor(assoc.poolId) : this.#requirePoolPlugin();
      if (!plugin) throw new InputError('该发布所属的池子未连接或缺少密钥。', 503);
      const mine = await plugin.myPublications();
      const own = mine.items.find((entry) => entry.id === publicationId);
      if (own) {
        return {
          id: own.id, status: own.status, protocolVersion: 2, expiresAt: own.expiresAt, exists: true,
          ...(assoc?.poolId ? { poolId: assoc.poolId } : {}),
        };
      }
      const found = await plugin.search({ limit: 20, includeMine: '1' });
      const pub = found.items.find((entry) => entry.id === publicationId);
      if (!pub) {
        return {
          id: publicationId, status: 'missing', protocolVersion: 2, exists: false,
          ...(assoc?.poolId ? { poolId: assoc.poolId } : {}),
        };
      }
      return {
        id: pub.id, status: 'active', protocolVersion: 2, expiresAt: pub.expiresAt, exists: true,
        ...(assoc?.poolId ? { poolId: assoc.poolId } : {}),
      };
    }
    if (!publicationIdPattern.test(publicationId)) throw new InputError('发布 ID 格式无效。');
    if (!this.tasks) throw new InputError('任务后台暂不可用，请检查本机 Redis。', 503);
    return this.tasks.publicationStatus(publicationId, this.store.hasPersonalPublication(publicationId));
  }

  savePersonalDraft(kind, id, fields, publication) {
    const preserveStatus = Boolean(publication.publishedStatus);
    const now = this.clock();
    const item = this.store.insertPersonal({ ...fields, kind, id, createdAt: now, updatedAt: now }, { upsert: true, preserveStatus });
    if (!item) throw new InputError('草稿编号已用于其他记录。', 409);
    return item;
  }

  finishPersonalPublication(item, status, taskId = null, poolId = null) {
    const published = this.store.finishPersonalPublication(item, status, this.clock(), taskId, poolId);
    if (published) return published;
    const current = this.store.personalItem(item.kind, item.id);
    if (current && current.title === item.title && current.category === item.category
      && current.description === item.description && JSON.stringify(current.details) === JSON.stringify(item.details)) {
      const matchingStatus = current.status === status;
      const alreadyBound = !poolId
        || current.publications?.some((pub) => pub.poolId === poolId && pub.publicationId === taskId && pub.status === 'active');
      if (matchingStatus && (current.publicationTaskId ?? null) === taskId && alreadyBound) return current;
      const expired = item.publicationTaskId && current.status === statusAfterPublicationExpires(item);
      if (taskId && (!current.publicationTaskId || poolId) && (matchingStatus || expired)) {
        const republished = this.store.finishPersonalPublication(current, status, this.clock(), taskId, poolId);
        if (republished) return republished;
      }
    }
    throw new InputError('后台已收到此版本，当前条目已变更。请重新发布最新内容。', 409);
  }

  // ---- AI 开发：委托给 dev-pages 模块服务 ----
  listDevPages() {
    return this.devPages.listDevPages();
  }

  getDevPage(id) {
    return this.devPages.getDevPage(id);
  }

  generateDevPage(input = {}) {
    return this.devPages.generateDevPage(input);
  }

  reviseDevPage(id, input = {}) {
    return this.devPages.reviseDevPage(id, input);
  }

  rollbackDevPage(id, input = {}) {
    return this.devPages.rollbackDevPage(id, input);
  }

  publishDevPage(id, input = {}) {
    return this.devPages.publishDevPage(id, input);
  }

  unpublishDevPage(id) {
    return this.devPages.unpublishDevPage(id);
  }

  exportDevPage(id, version) {
    return this.devPages.exportDevPage(id, version);
  }

  deleteDevPage(id) {
    return this.devPages.deleteDevPage(id);
  }

  saveProvider(input, id) {
    const previous = id ? requiredItem(this.store.provider(id), '连接') : undefined;
    const provider = { id: id ?? randomUUID(), ...normalizeProvider(input, previous) };
    this.store.saveProvider(provider);
    return visibleProvider(provider);
  }

  async testProvider(input) {
    const previous = input.id ? requiredItem(this.store.provider(input.id), '连接') : undefined;
    const provider = normalizeProvider(input, previous);
    const output = await callProvider(provider, {
      system: '',
      messages: [{ role: 'user', content: '请只回复 OK。' }],
      temperature: null,
    }, this.request);
    return { output: output.slice(0, 500) };
  }

  deleteProvider(id) {
    requiredItem(this.store.deleteProvider(id), '连接');
  }

  saveAgent(input, id) {
    if (id) requiredItem(this.store.agent(id), 'Agent');
    const providerId = field(input.providerId, 'API 连接', 64) || null;
    if (providerId) requiredItem(this.store.provider(providerId), '连接');
    const temperature = input.temperature ?? null;
    if (temperature != null && (!Number.isFinite(temperature) || temperature < 0 || temperature > 1)) {
      throw new InputError('温度应在 0 到 1 之间。');
    }
    const agent = {
      id: id ?? randomUUID(),
      name: field(input.name, 'Agent 名称', 80, { required: true }),
      description: field(input.description, '简介', 280),
      providerId,
      systemPrompt: field(input.systemPrompt, '系统提示词', 30_000),
      temperature,
    };
    this.store.saveAgent(agent);
    return agent;
  }

  deleteAgent(id) {
    requiredItem(this.store.deleteAgent(id), 'Agent');
  }

  agentRuns(id) {
    requiredItem(this.store.agent(id), 'Agent');
    return this.store.agentRuns(id);
  }

  run(id) {
    return requiredItem(this.store.run(id), '运行记录');
  }

  runAgent(id, input) {
    const agent = requiredItem(this.store.agent(id), 'Agent');
    const prompt = field(input.prompt, '运行指令', 40_000, { required: true });
    const interactive = input.chat === true;
    const exchangeRequest = interactive && this.exchange && exchangeCommand(prompt);
    if (!agent.providerId && !exchangeRequest) throw new InputError('请先为这个 Agent 选择 API 连接。');
    return this.#queue(agent, prompt, { interactive });
  }

  async draftRequirement(id, input) {
    return this.draftPersonal(id, 'needs', input);
  }

  async draftPersonal(id, kind, input) {
    requirePublication(kind);
    const agent = requiredItem(this.store.agent(id), 'Agent');
    if (!agent.providerId) throw new InputError('请先为这个 Agent 选择 API 连接。');
    const through = field(input.throughRunId, '对话记录', 64, { required: true });
    const turns = this.store.draftTurns(agent.id, through).filter(({ prompt }) => !exchangeCommand(prompt));
    if (!turns.length) throw new InputError('请先完成一轮对话，再生成草稿。');
    const provider = requiredItem(this.store.provider(agent.providerId), '连接');
    return summarizePublication(kind, provider, turns, this.request);
  }

  saveSchedule(input, id) {
    const previous = id ? requiredItem(this.store.schedule(id), '任务') : undefined;
    const agentId = field(input.agentId, 'Agent', 64, { required: true });
    const agent = requiredItem(this.store.agent(agentId), 'Agent');
    const timing = normalizeTiming(input.timing);
    const enabled = input.enabled !== false;
    if (enabled && !agent.providerId) throw new InputError('请先为这个 Agent 选择 API 连接，或暂时停用任务。');
    const sameTiming = previous?.enabled && JSON.stringify(timing) === JSON.stringify(previous.timing);
    const nextAt = !enabled ? null : sameTiming ? previous.nextAt : nextOccurrence(timing, this.clock());
    if (enabled && nextAt == null) throw new InputError('请选择未来的运行时间。');
    const schedule = {
      id: id ?? randomUUID(),
      name: field(input.name, '任务名称', 80, { required: true }),
      agentId,
      prompt: field(input.prompt, '任务指令', 40_000, { required: true }),
      timing,
      enabled,
      notify: input.notify !== false,
      nextAt,
    };
    this.store.saveSchedule(schedule);
    return schedule;
  }

  toggleSchedule(id, enabled) {
    const schedule = requiredItem(this.store.schedule(id), '任务');
    if (typeof enabled !== 'boolean') throw new InputError('请选择启用或停用任务。');
    if (schedule.enabled === enabled) return schedule;
    if (!enabled) {
      const paused = { ...schedule, enabled: false, nextAt: null };
      this.store.saveSchedule(paused);
      return paused;
    }
    return this.saveSchedule({ ...schedule, enabled }, id);
  }

  deleteSchedule(id) {
    requiredItem(this.store.deleteSchedule(id), '任务');
  }

  runSchedule(id) {
    const schedule = requiredItem(this.store.schedule(id), '任务');
    const agent = schedule.agentId && this.store.agent(schedule.agentId);
    if (!agent?.providerId) throw new InputError('请为任务选择已连接 API 的 Agent。');
    return this.#queue(agent, schedule.prompt, { schedule });
  }

  readNotifications(input) {
    const id = field(input.id, '消息 ID', 64);
    this.store.readNotifications(id, this.clock());
  }

  saveSettings(input) {
    const settings = normalizeWebhook(input, this.store.settings());
    this.store.saveSettings(settings);
    return visibleSettings(settings);
  }

  async testNotification() {
    await sendWebhook(this.store.settings(), {
      title: 'Agent Desk · 测试消息',
      message: 'Webhook 已接通，定时任务的执行结果会发送到这里。',
      runId: null,
      status: 'test',
    }, this.request);
  }

  #queue(agent, prompt, { schedule, recurrence, interactive = false } = {}) {
    const run = {
      id: randomUUID(),
      agentId: agent.id,
      agentName: agent.name,
      scheduleId: schedule?.id ?? null,
      scheduleName: schedule?.name ?? null,
      source: schedule ? 'schedule' : 'manual',
      prompt,
      notify: schedule?.notify ?? false,
      createdAt: this.clock(),
    };
    if (!this.store.enqueue(run, recurrence)) return null;
    this.#track(this.#execute(run, agent, interactive));
    return { ...run, status: 'running' };
  }

  #track(promise) {
    const pending = promise.catch((error) => {
      console.error('后台任务未能写入结果。', error.code ?? error.name);
    }).finally(() => this.#work.delete(pending));
    this.#work.add(pending);
  }

  async #execute(run, agent, interactive) {
    let result;
    try {
      if (interactive && this.exchange) result = await runExchangeCommand(this.poolService(), run.prompt, run.id);
      result ??= await this.#modelResult(run, agent, interactive);
    } catch (error) {
      result = { error: error instanceof InputError ? error.message : '执行失败，请检查本地连接配置。' };
    }
    await this.#finish(run, result);
  }

  async #modelResult(run, agent, interactive) {
    if (!agent.providerId) throw new InputError('这个 Agent 尚未配置 API 连接。');
    const provider = requiredItem(this.store.provider(agent.providerId), '连接');
    const recoveryMs = (provider.timeoutSeconds ?? providerTimeout.defaultSeconds) * 1000 + runRecoveryGraceMs;
    if (recoveryMs > runRecoveryMs) this.store.setRunRecoveryAt(run.id, run.createdAt + recoveryMs);
    const turns = run.source === 'manual'
      ? this.store.context(agent.id, run.id).filter(({ prompt }) => !exchangeCommand(prompt))
      : [];
    const messages = turns.flatMap(({ prompt, output }) => [
      { role: 'user', content: prompt.slice(0, 5000) },
      { role: 'assistant', content: output.slice(0, 5000) },
    ]);
    messages.push({ role: 'user', content: run.prompt });
    const publish = (input) => {
      const saved = this.store.personalItem(input.kind, input.id);
      return publishPersonal(this, this.tasks, saved ? { ...input, item: undefined } : input);
    };
    return interactive ? runChat(provider, agent, messages, turns.at(-1)?.chatAction, {
      request: this.request, publish, listPersonal: (kind) => this.listPersonal(kind),
      host: this.assistantHost(publish),
    }) : {
      output: await callProvider(provider, {
        system: [DEFAULT_ASSISTANT_PROMPT, agent.systemPrompt && '## 主人补充设定\n' + agent.systemPrompt].filter(Boolean).join('\n\n'), messages, temperature: agent.temperature,
      }, this.request),
    };
  }

  async #finish(run, result) {
    const settings = run.notify ? this.store.settings() : null;
    const delivery = settings?.enabled ? 'pending' : 'inbox';
    const notification = this.store.finish(run, result, this.clock(), delivery);
    if (!notification || delivery !== 'pending') return;
    let failure = null;
    try {
      await sendWebhook(settings, notification, this.request);
    } catch (error) {
      failure = error.message;
    }
    this.store.recordDelivery(notification.id, failure);
  }

  tick() {
    const now = this.clock();
    const poolResolver = this.#poolResolver();
    if ((this.tasks || poolResolver) && !this.#publicationCheck && now >= this.#nextPublicationCheckAt) {
      this.#nextPublicationCheckAt = now + publicationCheckIntervalMs;
      this.#publicationCheck = checkPersonalPublications(this.store, this.tasks, this.clock, poolResolver)
        .catch((error) => console.error('发布状态检查失败。', error.code ?? error.name))
        .finally(() => { this.#publicationCheck = undefined; });
    }
    this.store.expireDeliveries(now - 90_000);
    for (const run of this.store.staleRuns(now, runRecoveryMs)) {
      this.#track(this.#finish(run, { error: '运行中断，请重新执行。' }));
    }
    const slots = 4 - this.#work.size;
    if (slots <= 0) return;
    for (const schedule of this.store.dueSchedules(now, slots)) {
      const agent = schedule.agentId && this.store.agent(schedule.agentId);
      if (!agent) {
        this.toggleSchedule(schedule.id, false);
        continue;
      }
      const nextAt = nextOccurrence(schedule.timing, now, schedule.nextAt);
      try {
        this.#queue(agent, schedule.prompt, { schedule, recurrence: { dueAt: schedule.nextAt, nextAt } });
      } catch (error) {
        if (!(error instanceof InputError) || error.status !== 409) throw error;
      }
    }
  }

  start() {
    if (this.#timer) return;
    const poll = () => {
      try {
        this.tick();
      } catch (error) {
        console.error('后台任务检查失败。', error.code ?? error.name);
      }
    };
    poll();
    this.#timer = setInterval(poll, 1500);
    this.#timer.unref();
  }

  async stop() {
    clearInterval(this.#timer);
    this.#timer = undefined;
    await Promise.all([...this.#work, this.#publicationCheck]);
  }
}
