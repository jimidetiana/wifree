import { randomUUID } from 'node:crypto';
import { exchangeCommand } from '@wifree/shared/exchange.js';
import { publicationIdPattern } from '@wifree/shared/personal.js';
import { providerTimeout } from '../shared/providers.js';
import { DEFAULT_ASSISTANT_PROMPT, runChat } from './modules/chat/index.js';
import { createEmbeddedPoolPlugin } from './modules/exchange/index.js';
import { runExchangeCommand } from './modules/exchange/index.js';
import {
  normalizePoolUrl, parsePools, poolKeyCipher, poolMetadata, poolTokenCipher, probePool as probePoolHealth, publicPool,
} from './modules/pools/index.js';
import { normalizePersonalItem, requirePersonalModule, requirePublication } from '@wifree/shared/personal-item.js';
import { callProvider, normalizeProvider } from './modules/providers/index.js';
import { checkPersonalPublications, publishPersonal, statusAfterPublicationExpires, summarizePublication } from './modules/publications/index.js';
import { nextOccurrence, normalizeTiming } from './modules/schedules/index.js';
import { normalizeWebhook, sendWebhook } from './modules/schedules/index.js';
import { field, InputError } from '@wifree/shared/validation.js';
import { buildShowcaseHtml, showcaseFilename } from './modules/showcase/index.js';
import { buildReconcileView, defaultDesiredStatePath, loadDesiredState } from './modules/reconcile/index.js';
import {
  appendShopOrder, buildShopHtml, buildShopOrder, copySuggestion, normalizeShop, parseShop,
  parseShopOrders, shopFilename, transitionShopOrder, transitionShopPayment,
} from './modules/shop/index.js';
import {
  geocodeAddressText, normalizeAddress, parseAddresses, parseGeocodeCache, withGeocodeCache,
} from './modules/delivery/index.js';
import { judgeDirectedContact, pointToWgs84 } from './modules/delivery/index.js';
import {
  buildDevMessages, devLimits, devPageFilename, devProjectDetail, devProjectSummary,
  extractDevHtml, normalizeDevName, normalizeDevPrompt, parseDevPages, validateDevHtml,
} from './modules/dev-pages/index.js';
import { normalizeProfile, parseProfile, profileContacts } from './modules/profile/index.js';
import { createMemory } from './modules/memory/index.js';
import { normalizeContactCard } from '@wifree/shared/pool-summary.js';
import { createNegotiationService } from './modules/negotiation/index.js';

const runRecoveryMs = 90_000;
const runRecoveryGraceMs = 30_000;
const publicationCheckIntervalMs = 30_000;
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
  poolPlugin() {
    const profile = this.profile();
    const identity = this.poolIdentityName();
    const pool = this.#currentPool();
    let config = null;
    let cacheKey = null;
    if (pool?.keyCipher && pool?.tokenCipher) {
      try {
        config = {
          id: pool.id, name: pool.name, url: pool.url,
          key: this.store.decryptSecret(pool.keyCipher),
          token: this.store.decryptSecret(pool.tokenCipher),
        };
        cacheKey = [pool.id, pool.url, pool.keyCipher, pool.tokenCipher, pool.updatedAt].join('|');
      } catch { return null; }
    } else if (this.#defaultExchange?.config) {
      const { url, key, token, name, request } = this.#defaultExchange.config;
      config = { id: 'default', name: '共享池', url, key, token, fallbackName: name, request };
      cacheKey = ['default', url].join('|');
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
  // 公开摘要只标类型；邀请成立互换智能体地址供协商直连，邮箱选定后互换。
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
        const card = normalizeContactCard({
          name: desk.poolIdentityName(),
          profileUrl: profile.website || undefined,
          contacts: desk.poolContacts(profile),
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
        const item = desk.allPersonalItems().find((entry) => entry.publicationTaskId === publicationId);
        if (!item) return null;
        return {
          title: item.title,
          budgetCents: item.details?.budgetCents ?? item.details?.priceCents ?? null,
        };
      },
      // 成交生成订单草稿/约定单：进既有订单流（待确认→…），金额=成交价，
      // 备注标明协商来源；付款仍走收款码直达，协商层不碰资金。
      createOrderDraft: (branch, agreedPriceCents) => {
        const now = desk.clock();
        const id = randomUUID();
        const order = {
          id,
          code: id.replace(/-/g, '').slice(0, 8).toUpperCase(),
          status: 'pending',
          source: 'negotiation',
          negotiation: { threadId: branch.threadId, branchId: branch.branchId },
          items: [{
            kind: 'products', itemId: branch.threadId, title: branch.title || '协商成交',
            unit: '', unitPriceCents: agreedPriceCents, quantity: 1,
            subtotalCents: agreedPriceCents,
          }],
          customer: { name: branch.peerName || '协商对方', contact: '' },
          fulfillment: 'delivery',
          addressText: '',
          point: null,
          note: '需求协商成交自动生成订单草稿（' + branch.title + '），请核对配送与付款。',
          knownGoodsCents: agreedPriceCents ?? 0,
          hasUnpriced: agreedPriceCents == null,
          delivery: { status: 'pending_manual', feeCents: null, distanceKm: null, tierMaxKm: null },
          totalCents: null,
          paymentStatus: 'unpaid',
          claimedPaidAt: null,
          paidAt: null,
          paymentNote: desk.shop().paymentNote ?? '',
          createdAt: now,
          updatedAt: now,
        };
        desk.#saveShopOrders(appendShopOrder(desk.shopOrders(), order));
        return order;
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

  // 助手工具宿主：把各数据域操作收拢成一个接口给 assistant 模块执行器。
  assistantHost(publish) {
    const desk = this;
    return {
      profile: () => desk.profile(),
      saveProfile: (input) => desk.saveProfile(input),
      memorySearch: (query, options) => desk.searchMemory(query, options),
      memorySave: (input) => desk.addMemory(input),
      memoryList: (options) => desk.listMemories(options ?? {}),
      memoryDelete: (id) => desk.deleteMemory(id),
      memoryContext: (prompt) => desk.memory.contextFor(prompt),
      memoryCounts: () => desk.memory.counts(),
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
      judgeDelivery: (args) => desk.judgeDelivery(args),
      agentInbox: () => desk.agentInbox(),
      readAgentMessage: (id) => desk.readAgentMessage(id),
      listDevPages: () => desk.listDevPages(),
      getDevPage: (id) => {
        const { versions, ...detail } = desk.getDevPage(id);
        return { ...detail, versions: versions.map(({ html, ...version }) => version) };
      },
      showcaseInfo: () => desk.showcaseInfo(),
      settingsOverview: () => desk.settingsOverview(),
      publishItem: async (kind, id) => {
        // 助手建条目时只写地址不写经纬度：发布前自动解析坐标回填，
        // 不让模型编造坐标（2026-12-23 实测模型自编经纬度）。
        const item = desk.getPersonal(kind, id);
        const location = item.details?.spacetime?.location;
        if (location?.addressText && location.latitude == null && location.mode !== 'online') {
          const resolved = await desk.#tryGeocode(location.addressText);
          if (resolved) {
            const point = pointToWgs84({ lat: resolved.lat, lng: resolved.lng, crs: resolved.crs });
            desk.savePersonal(kind, {
              ...item,
              details: {
                ...item.details,
                spacetime: {
                  ...item.details.spacetime,
                  location: { ...location, latitude: point.lat, longitude: point.lng },
                },
              },
            }, id);
          }
        }
        return publish({ kind, id });
      },
      // 个人 agent 池工具全部经内嵌池插件核心，与外部 agent 同一协议。
      poolMyPublications: () => desk.#requirePoolPlugin().myPublications(),
      poolInbox: () => desk.#requirePoolPlugin().inbox(),
      poolSearch: (args) => desk.#requirePoolPlugin().search({
        q: args.q, kind: args.kind, category: args.category, cursor: args.cursor,
        limit: Math.min(Math.max(Number(args.limit) || 5, 1), 20),
      }),
      poolManage: (args) => {
        const action = field(args.action, '操作', 20, { required: true });
        if (!['withdraw', 'complete', 'reopen', 'select', 'decline'].includes(action)) {
          throw new InputError('action 应为 withdraw、complete、reopen、select 或 decline。');
        }
        return desk.#requirePoolPlugin().myPublications({
          action,
          publicationId: field(args.publicationId, '发布编号', 64, { required: true }),
          ...(action === 'select' || action === 'decline'
            ? { inviteId: field(args.inviteId, '邀请编号', 64, { required: true }) } : {}),
        });
      },
      negotiate: (args) => desk.negotiate(args),
      poolInvite: (args) => {
        const profile = desk.profile();
        const card = normalizeContactCard({
          name: desk.poolIdentityName(),
          profileUrl: profile.website || undefined,
          contacts: desk.poolContacts(profile),
          intro: profile.bio,
          areaLabel: profile.region,
          ...(args.card ?? {}),
        });
        return desk.#requirePoolPlugin().invite({
          publicationId: field(args.publicationId, '发布编号', 64, { required: true }),
          card,
          message: field(args.message, '来意', 500),
        });
      },
    };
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
    requiredItem(this.store.deletePersonal(kind, id), '记录');
  }

  // 已解决标记：本地 solved 列为准，不进入发布摘要；条目已发 v2 池子时
  // 同步期望状态清单并立即取消池中摘要（open 撤回 / locked 完成），不等
  // 守护下一轮——否则解决掉的需求还挂在池子里被继续邀请。池同步失败不
  // 回滚本地标记，返回 poolSync 说明，守护对账会兜底。
  async setPersonalSolved(kind, id, solved) {
    requirePersonalModule(kind);
    if (typeof solved !== 'boolean') throw new InputError('请选择已解决或未解决。');
    const item = requiredItem(this.store.setPersonalSolved(kind, id, solved), '记录');
    const publicationId = item.publicationTaskId;
    const plugin = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(publicationId ?? '')
      ? this.poolPlugin() : null;
    if (!plugin) return item;
    try {
      try {
        plugin.desiredState({
          action: solved ? 'mark_solved' : 'mark_unsolved', publicationId, localId: item.id,
        });
      } catch { /* 期望清单未登记该条目时忽略，下面直接动池中摘要。 */ }
      if (!solved) return { ...item, poolSync: 'marked_unsolved' };
      const mine = await plugin.myPublications();
      const pub = (mine.items ?? []).find((entry) => entry.id === publicationId);
      if (!pub || ['withdrawn', 'expired', 'completed'].includes(pub.status)) {
        return { ...item, poolSync: 'already_closed' };
      }
      const action = pub.status === 'locked' ? 'complete' : 'withdraw';
      await plugin.myPublications({ action, publicationId });
      return { ...item, poolSync: action === 'complete' ? 'completed' : 'withdrawn' };
    } catch (error) {
      return { ...item, poolSync: 'failed', poolSyncError: error.message };
    }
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
    this.#poolPlugins.delete(entry.id);
    // 首次添加或当前池已失效时自动选中新池，避免保存后仍无法连接。
    const current = this.#storedCurrentPoolId();
    if (!current || !pools.some((pool) => pool.id === current)) {
      this.store.saveAppSetting('currentPoolId', entry.id);
    }
    return publicPool(entry, this.#storedCurrentPoolId());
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
    this.#poolPlugins.delete(id);
    // 删除当前池后切到剩余第一个；没有剩余池时置空，回退环境变量池。
    if (this.#storedCurrentPoolId() === id) {
      this.store.saveAppSetting('currentPoolId', remaining[0]?.id ?? '');
    }
    return this.listPools();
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
    // 顾客只填收货地址即可：无坐标时自动解析，配送费照常自动算；
    // 解析失败不拦单，配送费标待店家确认（原 pending_manual 口径）。
    if ((body.fulfillment ?? 'delivery') === 'delivery' && !body.point?.lat && body.addressText) {
      const resolved = await this.#tryGeocode(body.addressText);
      if (resolved) body.point = { lat: resolved.lat, lng: resolved.lng, crs: resolved.crs };
    }
    const { order, stockChanges } = buildShopOrder({
      shop: this.shop(), items: this.allPersonalItems(), input: body, now: this.clock(),
    });
    for (const change of stockChanges) this.#applyStock(change.item, change.stock);
    this.#saveShopOrders(appendShopOrder(this.shopOrders(), order));
    return order;
  }

  updateShopOrder(id, input) {
    const orders = this.shopOrders();
    const index = orders.findIndex((order) => order.id === id);
    if (index < 0) throw new InputError('订单不存在。', 404);
    // 支付状态与订单状态分开：body.paymentStatus 走收款流转，body.status 走订单流转。
    if (input?.paymentStatus != null) {
      orders[index] = transitionShopPayment(orders[index], input.paymentStatus, this.clock());
      this.#saveShopOrders(orders);
      return orders[index];
    }
    const { order, restoreLines } = transitionShopOrder(orders[index], input?.status, this.clock());
    for (const line of restoreLines) {
      const item = this.store.personalItem(line.kind, line.itemId);
      if (item && item.details?.stock != null) this.#applyStock(item, item.details.stock + line.quantity);
    }
    orders[index] = order;
    this.#saveShopOrders(orders);
    return order;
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

  // 只读对账视图：未连接共享后台时明确返回 connected=false，不假装比对。
  async poolReconcile() {
    const desiredStatePath = this.desiredStatePath;
    const desired = loadDesiredState(desiredStatePath);
    const localItems = this.allPersonalItems();
    if (!this.exchange) {
      return { connected: false, desiredStatePath, entries: [], unregistered: 0 };
    }
    try {
      const plugin = this.poolPlugin();
      const result = plugin ? await plugin.myPublications() : await this.exchange.v2.myPublications();
      const mine = Array.isArray(result?.items) ? result.items : [];
      return { connected: true, desiredStatePath, ...buildReconcileView({ desired, mine, localItems }) };
    } catch (error) {
      return {
        connected: true, desiredStatePath, entries: [], unregistered: 0,
        error: error instanceof InputError ? error.message : '无法读取池中发布状态。',
      };
    }
  }

  // 撤回自己在池中的 v2 发布（个人端可用；旧条目无撤回接口，只能等过期）。
  async withdrawPoolPublication(id) {
    const publicationId = field(id, '发布编号', 64, { required: true });
    const result = await this.#requirePoolPlugin().myPublications({ action: 'withdraw', publicationId });
    for (const kind of personalKinds) {
      const item = this.store.personalItems(kind)
        .find((entry) => entry.publicationTaskId === publicationId);
      if (item) this.store.finishPersonalPublication(item, statusAfterPublicationExpires(item), this.clock());
    }
    return result;
  }

  // 池子页统一服务：v2 摘要与旧 exchange 条目合并成同一列表形状，
  // 助手 pool_search 与池子页看到同一批条目；旧条目只读兼容（邀请走旧联系）。
  poolService() {
    const desk = this;
    const plugin = this.poolPlugin();
    if (!plugin) {
      // 仅兼容注入的无凭据旧客户端（生产入口恒带配置走插件核心）。
      if (this.#currentPool() || !this.#defaultExchange) return null;
      const legacy = this.#defaultExchange;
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
    const v2Id = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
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
    const normalizeInvite = (invite, direction) => ({
      id: invite.id,
      protocolVersion: 2,
      direction,
      publicationId: invite.publicationId,
      title: invite.publicationTitle ?? '池中发布',
      message: invite.message ?? '',
      card: invite.card ?? null,
      status: invite.status,
      createdAt: invite.createdAt,
      acceptedAt: invite.status === 'selected' ? invite.updatedAt : null,
      publisher: direction === 'received'
        ? { id: 'self', name: desk.poolIdentityName() }
        : { id: 'peer', name: invite.publisherName ?? '发布者' },
      requester: direction === 'received'
        ? { id: 'peer', name: invite.card?.name ?? '邀请者' }
        : { id: 'self', name: desk.poolIdentityName() },
    });
    return {
      session: async () => {
        const session = await exchange.session();
        const profile = desk.profile();
        const shop = desk.shop();
        const named = profile.displayName || profile.name || (shop.enabled && shop.name);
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
        if (params.get('cursor') && v2Id.test(params.get('cursor'))) v2Query.set('cursor', params.get('cursor'));
        const [v2, legacy] = await Promise.allSettled([
          plugin.search(Object.fromEntries(v2Query)),
          exchange.publications(params),
        ]);
        const items = [];
        if (v2.status === 'fulfilled') items.push(...v2.value.items.map(normalizeV2));
        if (legacy.status === 'fulfilled') {
          items.push(...legacy.value.items.map((task) => ({ ...task, protocolVersion: 1 })));
        }
        if (!items.length && v2.status === 'rejected' && legacy.status === 'rejected') throw v2.reason;
        items.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
        return {
          items: items.slice(0, limit),
          nextCursor: v2.status === 'fulfilled' ? v2.value.nextCursor : null,
          hasMore: v2.status === 'fulfilled' ? Boolean(v2.value.hasMore) : false,
        };
      },
      contacts: async () => {
        const [legacy, inbox] = await Promise.allSettled([exchange.contacts(), plugin.inbox()]);
        const contacts = [];
        if (inbox.status === 'fulfilled') {
          contacts.push(...(inbox.value.receivedInvites ?? []).map((invite) => normalizeInvite(invite, 'received')));
          contacts.push(...(inbox.value.sentInvites ?? []).map((invite) => normalizeInvite(invite, 'sent')));
        }
        if (legacy.status === 'fulfilled') {
          contacts.push(...legacy.value.map((contact) => ({ ...contact, protocolVersion: 1 })));
        }
        if (!contacts.length && legacy.status === 'rejected' && inbox.status === 'rejected') throw inbox.reason;
        return contacts.sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0));
      },
      invite: async (body) => {
        if (v2Id.test(body?.publicationId ?? '')) {
          const profile = desk.profile();
          const card = normalizeContactCard({
            name: desk.poolIdentityName(),
            profileUrl: profile.website || undefined,
            contacts: desk.poolContacts(profile),
            intro: profile.bio,
            areaLabel: profile.region,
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
        if (!v2Id.test(id)) return exchange.contact(id);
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
      withdraw: (id) => desk.withdrawPoolPublication(id),
      messages: async (id, query) => {
        if (v2Id.test(id)) return { items: [], nextAfter: 0, hasMore: false };
        return exchange.messages(id, query);
      },
      send: async (id, body) => {
        if (v2Id.test(id)) {
          throw new InputError('池内没有消息功能：选定后经邮箱/个人网站/智能体地址直接联系。', 409);
        }
        return exchange.send(id, body);
      },
    };
  }

  async publicationStatus(id) {
    const publicationId = field(id, '发布 ID', 64, { required: true }).toLowerCase();
    if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(publicationId)) {
      const mine = await this.#requirePoolPlugin().myPublications();
      const own = mine.items.find((entry) => entry.id === publicationId);
      if (own) return { id: own.id, status: own.status, protocolVersion: 2, expiresAt: own.expiresAt, exists: true };
      const found = await this.#requirePoolPlugin().search({ limit: 20, includeMine: '1' });
      const pub = found.items.find((entry) => entry.id === publicationId);
      if (!pub) return { id: publicationId, status: 'missing', protocolVersion: 2, exists: false };
      return { id: pub.id, status: 'active', protocolVersion: 2, expiresAt: pub.expiresAt, exists: true };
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

  finishPersonalPublication(item, status, taskId = null) {
    const published = this.store.finishPersonalPublication(item, status, this.clock(), taskId);
    if (published) return published;
    const current = this.store.personalItem(item.kind, item.id);
    if (current && current.title === item.title && current.category === item.category
      && current.description === item.description && JSON.stringify(current.details) === JSON.stringify(item.details)) {
      const matchingStatus = current.status === status;
      if (matchingStatus && (current.publicationTaskId ?? null) === taskId) return current;
      const expired = item.publicationTaskId && current.status === statusAfterPublicationExpires(item);
      if (taskId && !current.publicationTaskId && (matchingStatus || expired)) {
        const republished = this.store.finishPersonalPublication(current, status, this.clock(), taskId);
        if (republished) return republished;
      }
    }
    throw new InputError('后台已收到此版本，当前条目已变更。请重新发布最新内容。', 409);
  }

  // ---- AI 开发：生成单文件 HTML 页面，项目存 app_settings.devPages（JSON 数组）----
  // 生成物只在本机保存、只在沙箱 iframe 预览；发布只是标记，导出后才由用户自行托管。
  #devProjects() {
    return parseDevPages(this.store.appSetting('devPages'));
  }

  #saveDevProjects(projects) {
    this.store.saveAppSetting('devPages', JSON.stringify(projects));
  }

  #devProject(id) {
    const projectId = field(id, '项目编号', 64, { required: true });
    const project = this.#devProjects().find((entry) => entry.id === projectId);
    if (!project) throw new InputError('项目不存在。', 404);
    return project;
  }

  #devVersion(project, value) {
    if (value == null || value === '') return project.versions.find((entry) => entry.version === project.currentVersion);
    const version = Number(value);
    const found = Number.isInteger(version) ? project.versions.find((entry) => entry.version === version) : null;
    if (!found) throw new InputError('版本不存在。', 404);
    return found;
  }

  #devProvider(input) {
    const providers = this.store.providers();
    if (!providers.length) {
      throw new InputError('还没有配置模型连接。请先到「设置 · 模型连接」添加一个 API 连接，再回来生成页面。');
    }
    if (input?.providerId) {
      const provider = providers.find(({ id }) => id === input.providerId);
      if (!provider) throw new InputError('选择的模型连接不存在，请到「设置 · 模型连接」检查。');
      return requiredItem(this.store.provider(provider.id), '连接');
    }
    return requiredItem(this.store.provider(providers[0].id), '连接');
  }

  async #generateDevHtml(provider, input) {
    const output = await callProvider(provider, buildDevMessages(input), this.request);
    return validateDevHtml(extractDevHtml(output));
  }

  #storeDevVersion(project, html, prompt, sourceVersion) {
    const version = (project.versions.at(-1)?.version ?? 0) + 1;
    const now = this.clock();
    project.versions.push({ version, html, prompt, createdAt: now, sourceVersion: sourceVersion ?? null });
    // 版本上限：删除最早且不是当前/已发布版本，避免误删正在使用或对外标记的版本。
    while (project.versions.length > devLimits.maxVersions) {
      const index = project.versions.findIndex((entry) => (
        entry.version !== project.currentVersion && entry.version !== project.publishedVersion
      ));
      if (index < 0) break;
      project.versions.splice(index, 1);
    }
    project.currentVersion = version;
    project.updatedAt = now;
    return project.versions.find((entry) => entry.version === version);
  }

  listDevPages() {
    return this.#devProjects()
      .slice()
      .sort((first, second) => second.updatedAt - first.updatedAt)
      .map(devProjectSummary);
  }

  getDevPage(id) {
    return devProjectDetail(this.#devProject(id));
  }

  async generateDevPage(input = {}) {
    const prompt = normalizeDevPrompt(input.prompt);
    const name = normalizeDevName(input.name, prompt);
    const provider = this.#devProvider(input);
    const projects = this.#devProjects();
    if (projects.length >= devLimits.maxProjects) {
      throw new InputError('最多保存 ' + devLimits.maxProjects + ' 个项目，请先删除不用的项目。', 409);
    }
    const html = await this.#generateDevHtml(provider, { prompt, name });
    const now = this.clock();
    const project = {
      id: randomUUID(),
      name,
      prompt,
      providerId: provider.id,
      createdAt: now,
      updatedAt: now,
      currentVersion: 1,
      publishedVersion: null,
      publishedAt: null,
      versions: [{ version: 1, html, prompt, createdAt: now, sourceVersion: null }],
    };
    projects.push(project);
    this.#saveDevProjects(projects);
    return devProjectDetail(project);
  }

  async reviseDevPage(id, input = {}) {
    const project = this.#devProject(id);
    const prompt = normalizeDevPrompt(input.prompt);
    const provider = this.#devProvider(input?.providerId ? { providerId: input.providerId } : {});
    const current = this.#devVersion(project, null);
    const html = await this.#generateDevHtml(provider, { prompt, name: project.name, currentHtml: current.html });
    const projects = this.#devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    const sourceVersion = stored.currentVersion;
    this.#storeDevVersion(stored, html, prompt, sourceVersion);
    this.#saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  // 回滚：把指定版本的代码复制成一个新版本（不重写历史），旧版本仍可追溯。
  rollbackDevPage(id, input = {}) {
    const project = this.#devProject(id);
    const version = input?.version;
    if (version == null || version === '') throw new InputError('请选择要回滚的版本。');
    if (Number(version) === project.currentVersion) throw new InputError('这已经是当前版本。', 409);
    const source = this.#devVersion(project, version);
    const projects = this.#devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    this.#storeDevVersion(stored, source.html, '回滚到 v' + source.version, source.version);
    this.#saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  publishDevPage(id, input = {}) {
    const project = this.#devProject(id);
    const version = this.#devVersion(project, input?.version ?? project.currentVersion);
    const projects = this.#devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    stored.publishedVersion = version.version;
    stored.publishedAt = this.clock();
    stored.updatedAt = stored.publishedAt;
    this.#saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  unpublishDevPage(id) {
    const project = this.#devProject(id);
    const projects = this.#devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    stored.publishedVersion = null;
    stored.publishedAt = null;
    stored.updatedAt = this.clock();
    this.#saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  exportDevPage(id, version) {
    const project = this.#devProject(id);
    // 只接受数字版本号；空值/缺省取当前版本，避免把任意字符串当版本。
    const selected = this.#devVersion(project, version == null || version === '' ? null : Number(version));
    return { html: selected.html, filename: devPageFilename(project.name, selected.version) };
  }

  deleteDevPage(id) {
    const projects = this.#devProjects();
    const remaining = projects.filter((project) => project.id !== id);
    if (remaining.length === projects.length) throw new InputError('项目不存在。', 404);
    this.#saveDevProjects(remaining);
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
    if (this.tasks && !this.#publicationCheck && now >= this.#nextPublicationCheckAt) {
      this.#nextPublicationCheckAt = now + publicationCheckIntervalMs;
      this.#publicationCheck = checkPersonalPublications(this.store, this.tasks, this.clock, this.poolPlugin())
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
