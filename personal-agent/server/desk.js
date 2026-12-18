import { randomUUID } from 'node:crypto';
import { exchangeCommand } from '@wifree/shared/exchange.js';
import { publicationIdPattern } from '@wifree/shared/personal.js';
import { providerTimeout } from '../shared/providers.js';
import { runChat } from './modules/chat/index.js';
import { createExchangeClient } from './modules/exchange/index.js';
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
import { buildShopHtml, copySuggestion, normalizeShop, parseShop, shopFilename } from './modules/shop/index.js';
import { normalizeAddress, parseAddresses } from './modules/delivery/index.js';
import { judgeDirectedContact } from './modules/delivery/index.js';
import {
  buildDevMessages, devLimits, devPageFilename, devProjectDetail, devProjectSummary,
  extractDevHtml, normalizeDevName, normalizeDevPrompt, parseDevPages, validateDevHtml,
} from './modules/dev-pages/index.js';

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
  #exchangeClients = new Map();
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
  }

  // 当前选中且有密钥的池子优先；没有手动选池时回退到环境变量注入的客户端。
  get exchange() {
    const pool = this.#currentPool();
    if (pool) return this.#clientFor(pool);
    return this.#defaultExchange;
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

  #clientFor(pool) {
    if (!pool?.keyCipher || !pool?.tokenCipher) return null;
    const signature = [pool.url, pool.keyCipher, pool.tokenCipher, pool.updatedAt].join('|');
    const cached = this.#exchangeClients.get(pool.id);
    if (cached?.signature === signature) return cached.client;
    try {
      const client = createExchangeClient({
        url: pool.url,
        key: this.store.decryptSecret(pool.keyCipher),
        token: this.store.decryptSecret(pool.tokenCipher),
        name: this.#clientName,
      }, this.request);
      this.#exchangeClients.set(pool.id, { signature, client });
      return client;
    } catch {
      // 密文损坏或配置无效时按未配置处理，不把明文细节抛给界面或日志。
      this.#exchangeClients.delete(pool.id);
      return null;
    }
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

  // 本地已解决标记：只写本地 solved 列，不进入发布摘要，也不调用池子。
  setPersonalSolved(kind, id, solved) {
    requirePersonalModule(kind);
    if (typeof solved !== 'boolean') throw new InputError('请选择已解决或未解决。');
    return requiredItem(this.store.setPersonalSolved(kind, id, solved), '记录');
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

  saveShop(input) {
    const shop = normalizeShop(input ?? {});
    this.store.saveAppSetting('shop', JSON.stringify(shop));
    return shop;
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
    this.#exchangeClients.delete(entry.id);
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
    this.#exchangeClients.delete(id);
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

  // 买家常用地址：精确地址只存本机 app_settings.addresses，不进池子、不写日志。
  addresses() {
    return parseAddresses(this.store.appSetting('addresses'));
  }

  saveAddress(input, id) {
    const list = this.addresses();
    if (id) {
      const existing = list.find((address) => address.id === id);
      if (!existing) throw new InputError('地址不存在。', 404);
      const address = normalizeAddress(input ?? {}, { id });
      this.store.saveAppSetting('addresses', JSON.stringify(list.map((item) => item.id === id ? address : item)));
      return address;
    }
    const address = normalizeAddress(input ?? {});
    this.store.saveAppSetting('addresses', JSON.stringify([...list, address]));
    return address;
  }

  deleteAddress(id) {
    const list = this.addresses();
    const remaining = list.filter((address) => address.id !== id);
    if (remaining.length === list.length) throw new InputError('地址不存在。', 404);
    this.store.saveAppSetting('addresses', JSON.stringify(remaining));
  }

  // 定向联系配送判定：纯函数计算，不回显精确地址，也不写日志。
  judgeDelivery(input) {
    const body = input ?? {};
    const buyerPoint = body.buyerPoint
      ?? (body.lat != null || body.lng != null ? { lat: body.lat, lng: body.lng, crs: body.crs } : null);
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
      const result = await this.exchange.v2.myPublications();
      const mine = Array.isArray(result?.items) ? result.items : [];
      return { connected: true, desiredStatePath, ...buildReconcileView({ desired, mine, localItems }) };
    } catch (error) {
      return {
        connected: true, desiredStatePath, entries: [], unregistered: 0,
        error: error instanceof InputError ? error.message : '无法读取池中发布状态。',
      };
    }
  }

  publicationStatus(id) {
    const publicationId = field(id, '发布 ID', 64, { required: true }).toLowerCase();
    if (!publicationIdPattern.test(publicationId)) throw new InputError('发布 ID 应为 64 位十六进制字符。');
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
      if (interactive && this.exchange) result = await runExchangeCommand(this.exchange, run.prompt, run.id);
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
    }) : {
      output: await callProvider(provider, {
        system: agent.systemPrompt, messages, temperature: agent.temperature,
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
      this.#publicationCheck = checkPersonalPublications(this.store, this.tasks, this.clock)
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
