// WiFree 共享池插件核心：池目录、池对接、信息发布、信息获取。
// 任何宿主智能体（Trae、WorkBuddy、dsh 等）或本平台工作站都调用同一份代码。
// 原则：池里只有具体需求、能力、商品；人没有状态，状态由个人 AI 分析；
// 池子只存摘要、不存详情与消息；默认免确认+约束兜底；精确坐标不进摘要。
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { requirePublication } from '@wifree/shared/personal-item.js';
import { normalizeContactCard, normalizeContacts, normalizeSummary, replyChannelFromContacts } from '@wifree/shared/pool-summary.js';
import { signAgentMessage } from '@wifree/shared/agent-message.js';
import { field, httpUrl, InputError, jsonObject } from '@wifree/shared/validation.js';
import {
  defaultDesiredStatePath, loadDesiredState, markSolved, markTerminal, markWithdrawn,
  registerPublication, saveDesiredState,
} from './reconcile.js';

export const PLUGIN_VERSION = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version;
export const poolKinds = ['needs', 'skills', 'services', 'products'];
export const DEFAULT_DIRECTORY_URL = 'http://118.89.137.41:4187';

export function defaultDirectoryRegistrationsPath(env = process.env) {
  return env.WIFREE_DIRECTORY_REGISTRATIONS_PATH || join(homedir(), '.wifree', 'directory-registrations.json');
}

function resolveDirectoryUrl(raw) {
  if (raw == null || String(raw).trim() === '') return DEFAULT_DIRECTORY_URL;
  const text = String(raw).trim();
  if (text.toLowerCase() === 'off') return null;
  const parsed = httpUrl(text, '目录服务地址');
  if (parsed.search) throw new InputError('目录服务地址不能包含查询参数。');
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
}

function canonicalPoolUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? '').trim());
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(raw ?? '').trim().replace(/\/+$/, '');
  }
}

function saveDirectoryRegistration(filePath, record) {
  const dir = dirname(filePath);
  const createdDir = !existsSync(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (createdDir || basename(dir) === '.wifree') {
    try { chmodSync(dir, 0o700); } catch { /* 忽略不支持 chmod 的文件系统 */ }
  }
  let list = [];
  if (existsSync(filePath)) {
    const raw = readFileSync(filePath, 'utf8');
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) list = parsed;
    } catch { /* 旧文件损坏时按空数组重写 */ }
  }
  const index = list.findIndex((item) => item && typeof item === 'object' && item.id === record.id);
  if (index >= 0) list[index] = record;
  else list.push(record);
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify(list, null, 2) + '\n', { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, filePath);
}

function querySuffix(query) {
  return query?.size ? '?' + query.toString() : '';
}

// 低层池客户端：与工作站原 exchange-client 行为一致。
export function createPoolClient({ url, key, token, name }, request = fetch) {
  const base = httpUrl(url, '共享池地址');
  if (base.search) throw new InputError('共享池地址不能包含查询参数。');
  if (!tokenPattern.test(key ?? '') || !tokenPattern.test(token ?? '')) {
    throw new InputError('共享池凭据格式无效。');
  }
  base.pathname = base.pathname.replace(/\/?$/, '/');
  const credentials = {
    Authorization: 'Bearer ' + token,
    'X-Agent-Desk-Exchange-Key': key,
    'X-Agent-Desk-Client-Name': encodeURIComponent(field(name, '客户端名称', 60)),
  };

  async function call(path, { method = 'GET', body, headers = {} } = {}) {
    let response;
    try {
      response = await request(new URL('api/' + path, base), {
        method, signal: AbortSignal.timeout(5000), redirect: 'error',
        headers: { ...credentials, ...headers, ...(body == null ? {} : { 'Content-Type': 'application/json' }) },
        body: body == null ? undefined : JSON.stringify(body),
      });
    } catch {
      throw new InputError('无法连接到共享池。', 503);
    }
    const payload = await response.json().catch(() => null);
    if (!response.ok) {
      let message = typeof payload?.error === 'string' ? payload.error : '共享池请求失败。';
      const retryAfter = Number(response.headers.get('retry-after'));
      if (response.status === 429 && Number.isFinite(retryAfter) && retryAfter > 0) {
        message += '建议 ' + Math.ceil(retryAfter) + ' 秒后重试。';
      }
      throw new InputError(scrub(message, [key, token]), response.status);
    }
    if (payload == null) throw new InputError('共享池响应无效。', 502);
    return payload;
  }
  const post = (path, body) => call(path, { method: 'POST', body });
  const taskPath = (id) => 'tasks/' + encodeURIComponent(id);
  const contactPath = (id) => 'exchange/contacts/' + encodeURIComponent(id);

  return {
    tasks: {
      health: () => call('tasks/health'),
      submit: (input, publication) => publication
        ? post('exchange/publications', { input, publication })
        : post('tasks', input),
      find: (id, lockToken) => call(taskPath(id), lockToken ? { headers: { 'Lock-Token': lockToken } } : undefined),
      list: (query) => call('tasks' + querySuffix(query)),
      lock: (id, body) => post(taskPath(id) + '/lock', body),
      unlock: (id, lockToken) => call(taskPath(id) + '/lock', {
        method: 'DELETE', headers: lockToken == null ? {} : { 'Lock-Token': lockToken },
      }),
      publicationStatus: (id) => call('exchange/publications/' + encodeURIComponent(id) + '/status'),
    },
    session: () => call('exchange'),
    publications: (query) => call('exchange/publications' + querySuffix(query)),
    contacts: () => call('exchange/contacts'),
    invite: (body) => post('exchange/contacts', body),
    contact: (id) => call(contactPath(id)),
    accept: (id) => post(contactPath(id) + '/accept', {}),
    messages: (id, query) => call(contactPath(id) + '/messages' + querySuffix(query)),
    send: (id, body) => post(contactPath(id) + '/messages', body),
    v2: {
      rules: () => call('exchange/v2/rules'),
      publish: (body) => post('exchange/v2/publications', body),
      search: (query) => call('exchange/v2/publications' + querySuffix(query)),
      myPublications: () => call('exchange/v2/my-publications'),
      update: (id, body) => call('exchange/v2/publications/' + encodeURIComponent(id), { method: 'PATCH', body }),
      invite: (body) => post('exchange/v2/invites', body),
      inbox: () => call('exchange/v2/inbox'),
      conversationSignal: (id, signal) => call('exchange/v2/publications/' + encodeURIComponent(id) + '/conversation', { method: 'PATCH', body: signal }),
    },
  };
}

function scrub(text, secrets) {
  let result = String(text);
  for (const secret of secrets) {
    if (secret) result = result.split(secret).join('[已隐藏]');
  }
  return result;
}


function resolveKind(kind, abilityType) {
  if (kind === 'ability') {
    if (abilityType === 'skill') return 'skills';
    if (abilityType === 'service') return 'services';
    throw new InputError('发布能力时请注明 abilityType：skill（特长）或 service（服务）。');
  }
  requirePublication(kind);
  return kind;
}

// 把发布输入（新摘要格式或旧 item 格式）归一为 v2 摘要。
function toSummary(input, { kind, abilityType, profile }) {
  const body = jsonObject(input?.summary && typeof input.summary === 'object' ? input.summary : input, '发布摘要');
  const resolvedKind = resolveKind(kind ?? body.kind, abilityType ?? body.abilityType);
  let timeWindow = body.timeWindow;
  let locations = body.locations;
  const spacetime = body.spacetime ?? body.details?.spacetime;
  if (!timeWindow && spacetime) {
    timeWindow = {
      startsAt: spacetime.startsAt, endsAt: spacetime.endsAt, text: spacetime.text,
      timezone: spacetime.timezone, flexibilityMinutes: spacetime.flexibilityMinutes,
    };
    if (!locations && spacetime.location) locations = [{ role: 'service', ...spacetime.location }];
  }
  const details = body.details ?? {};
  const price = body.price ?? (details.priceCents != null
    ? { amountCents: details.priceCents, unit: details.unit ?? '' } : null);
  return normalizeSummary({
    kind: resolvedKind,
    title: body.title,
    summary: body.summaryText ?? (typeof body.summary === 'string' ? body.summary : body.description),
    category: body.category,
    price,
    budgetCents: body.budgetCents ?? details.budgetCents,
    timeWindow,
    publisherLocation: body.publisherLocation,
    locations,
    publisher: body.publisher ?? profile,
    capacity: body.capacity,
    extensions: body.extensions,
  });
}

// selftest 钩子：检查项随发布内容/类型变化，可注册扩展。
const builtinHooks = [
  (summary) => summary.kind === 'products' && !summary.price && !/面议/.test(summary.summary)
    ? { name: 'content:price', ok: false, detail: '商品未填价格', hint: '补 price.amountCents，或在摘要里说明面议。' } : null,
  (summary) => summary.locations.some((l) => l.mode !== 'online' && l.latitude == null)
    ? { name: 'content:location', ok: false, detail: '线下地点缺坐标', hint: '请用户提供经纬度，不要编造。' } : null,
  (summary) => summary.summary.length < 8
    ? { name: 'content:summary', ok: false, detail: '一句话摘要太短', hint: '用一句话说清具体需求/能力/商品，详情放个人网站。' } : null,
];

export const defaultLimits = { publishPerDay: 20, invitePerDay: 30, writePerDay: 100, writePerMinute: 20 };

// 插件核心。pools: [{id,name,url,key?,token?,clientName?,visibility?,access?}]
// credentials: {exchangeKey, clientToken, clientName, profileUrl}
// options: {requireConfirm, readOnly, limits, selftestHooks, directoryUrl, directoryRegistrationsPath, desiredStatePath}
export function createPoolPlugin({ pools = [], defaultPoolId, credentials = {}, request = fetch, options = {} } = {}) {
  const effectiveDirectoryUrl = resolveDirectoryUrl(options.directoryUrl);
  const directoryRegistrationsPath = options.directoryRegistrationsPath || defaultDirectoryRegistrationsPath();
  const directory = new Map();
  for (const pool of pools) {
    const id = field(pool?.id, '池编号', 60, { required: true });
    if (directory.has(id)) throw new InputError('池编号重复：' + id);
    const url = httpUrl(pool.url, '共享池地址');
    if (url.search) throw new InputError('共享池地址不能包含查询参数。');
    const visibility = pool.visibility ?? 'unlisted';
    const access = pool.access ?? 'open';
    if (!['public', 'unlisted', 'private'].includes(visibility)) throw new InputError('池可见性应为 public、unlisted 或 private。');
    if (!['open', 'invite', 'organization'].includes(access)) throw new InputError('池接入控制应为 open、invite 或 organization。');
    directory.set(id, {
      id, name: field(pool.name, '池名称', 60) || id, url: url.toString(),
      key: pool.key ?? credentials.exchangeKey,
      token: pool.token ?? credentials.clientToken,
      clientName: pool.clientName ?? credentials.clientName ?? 'WiFree 池插件',
      profileUrl: pool.profileUrl ?? credentials.profileUrl,
      contactEmail: pool.contactEmail ?? credentials.contactEmail,
      agentUrl: pool.agentUrl ?? credentials.agentUrl,
      agentPublicKey: pool.agentPublicKey ?? credentials.agentPublicKey,
      agentPrivateKey: pool.agentPrivateKey ?? credentials.agentPrivateKey,
      visibility, access,
    });
  }
  let currentId = defaultPoolId ?? pools[0]?.id ?? null;
  if (currentId != null && !directory.has(currentId)) throw new InputError('默认池不存在：' + currentId);
  const clients = new Map();
  const drafts = new Map();
  const limits = { ...defaultLimits, ...(options.limits ?? {}) };
  const hooks = [...builtinHooks, ...(options.selftestHooks ?? [])];
  // 约束：用量计数（按本地日期）、去重指纹、搜索冷却缓存。
  const usage = { day: '', publish: 0, invite: 0, write: 0, minuteWindow: [] };
  const fingerprints = new Map();

  function poolEntry(poolId) {
    const id = poolId ?? currentId;
    if (!id || !directory.has(id)) {
      throw new InputError(directory.size
        ? '请先从池目录选择一个池。可用池：' + [...directory.keys()].join('、')
        : '尚未配置共享池。请设置 WIFREE_POOL_URL 等环境变量，或在配置中提供 pools。', 503);
    }
    return directory.get(id);
  }
  function client(poolId) {
    const entry = poolEntry(poolId);
    if (!clients.has(entry.id)) {
      if (!entry.key || !entry.token) {
        throw new InputError('池「' + entry.name + '」缺少凭据。请配置交换密钥与个人令牌（环境变量 WIFREE_EXCHANGE_KEY、WIFREE_CLIENT_TOKEN）。', 503);
      }
      clients.set(entry.id, createPoolClient(
        { url: entry.url, key: entry.key, token: entry.token, name: entry.clientName }, request));
    }
    return clients.get(entry.id);
  }
  function rollDay() {
    const day = new Date().toISOString().slice(0, 10);
    if (usage.day !== day) Object.assign(usage, { day, publish: 0, invite: 0, write: 0 });
  }
  function budget() {
    rollDay();
    return {
      day: usage.day, readOnly: Boolean(options.readOnly), requireConfirm: Boolean(options.requireConfirm),
      used: { publish: usage.publish, invite: usage.invite, write: usage.write },
      limits: { ...limits },
    };
  }
  // 写动作闸门：只读暂停 + 日限额 + 分钟频次。智能体绕不过。
  function guardWrite(action) {
    rollDay();
    if (options.readOnly) throw new InputError('插件处于只读暂停（WIFREE_READ_ONLY=1），写动作已停用。', 403);
    const now = Date.now();
    usage.minuteWindow = usage.minuteWindow.filter((t) => now - t < 60_000);
    if (usage.minuteWindow.length >= limits.writePerMinute) {
      throw new InputError('写动作太频繁，已触发约束冷却，请 1 分钟后再试。', 429);
    }
    if (action === 'publish' && usage.publish >= limits.publishPerDay) {
      throw new InputError('今日发布已达上限 ' + limits.publishPerDay + ' 条（约束防 token 失控），明天恢复或调高限额。', 429);
    }
    if (action === 'invite' && usage.invite >= limits.invitePerDay) {
      throw new InputError('今日邀请已达上限 ' + limits.invitePerDay + ' 次，明天恢复或调高限额。', 429);
    }
    if (usage.write >= limits.writePerDay) {
      throw new InputError('今日写动作已达上限 ' + limits.writePerDay + ' 次，明天恢复或调高限额。', 429);
    }
  }
  function countWrite(action) {
    rollDay();
    usage.write += 1;
    if (action === 'publish') usage.publish += 1;
    if (action === 'invite') usage.invite += 1;
    usage.minuteWindow.push(Date.now());
  }
  function profileOf(entry) {
    return {
      name: entry.clientName, profileUrl: entry.profileUrl,
      contacts: normalizeContacts(null, {
        profileUrl: entry.profileUrl, email: entry.contactEmail,
        agentUrl: entry.agentUrl, agentPublicKey: entry.agentPublicKey,
      }),
    };
  }
  function contentChecks(summary) {
    const stages = [];
    for (const hook of hooks) {
      const result = hook(summary);
      if (result) stages.push(result);
    }
    if (!stages.length) stages.push({ name: 'content', ok: true, detail: '摘要内容检查通过（' + summary.kind + '）' });
    return stages;
  }

  return {
    listPools() {
      return {
        pools: [...directory.values()].map(({ id, name, url, visibility, access }) => ({
          id, name, url, visibility, access, isDefault: id === currentId,
        })),
        defaultPoolId: currentId,
        directory: effectiveDirectoryUrl
          ? { url: effectiveDirectoryUrl, note: '默认公开池目录（WIFREE_DIRECTORY_URL 可覆盖，设为 off 禁用）；私有池不进目录。' }
          : { url: null, note: '目录发现已禁用（WIFREE_DIRECTORY_URL=off）；私有池不进目录。' },
      };
    },
    async discoverDirectory({ q, region, category, access } = {}) {
      if (!effectiveDirectoryUrl) {
        return { url: null, pools: [], total: 0, note: '目录发现已禁用（WIFREE_DIRECTORY_URL=off）' };
      }
      const target = new URL(effectiveDirectoryUrl + '/api/directory/pools');
      for (const [k, v] of [['q', q], ['region', region], ['category', category], ['access', access]]) {
        if (typeof v === 'string' && v.trim()) target.searchParams.set(k, v.trim());
      }
      let response;
      try {
        response = await request(target, {
          method: 'GET',
          signal: AbortSignal.timeout(5000),
          redirect: 'error',
        });
      } catch {
        return { url: effectiveDirectoryUrl, pools: [], total: 0, error: '无法连接到目录服务（网络不可达或请求超时）。' };
      }
      const payload = await response.json().catch(() => null);
      if (response.status !== 200) {
        const detail = typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : '';
        return {
          url: effectiveDirectoryUrl,
          pools: [],
          total: 0,
          error: detail ? `目录服务返回 ${response.status}：${detail}` : `目录服务返回异常状态（HTTP ${response.status}）。`,
        };
      }
      if (!payload || !Array.isArray(payload.pools)) {
        return { url: effectiveDirectoryUrl, pools: [], total: 0, error: '目录服务响应格式无效。' };
      }
      const localUrls = new Set([...directory.values()].map((p) => canonicalPoolUrl(p.url)));
      const discovered = payload.pools.map((item) => ({
        ...item,
        joined: localUrls.has(canonicalPoolUrl(item?.url)),
      }));
      return {
        url: effectiveDirectoryUrl,
        pools: discovered,
        total: typeof payload.total === 'number' ? payload.total : discovered.length,
      };
    },
    async listPoolsWithDirectory(args = {}) {
      const local = this.listPools();
      const discovered = await this.discoverDirectory(args);
      return {
        ...local,
        directory: discovered,
      };
    },
    async registerToDirectory(input = {}) {
      guardWrite('register');
      if (!effectiveDirectoryUrl) {
        throw new InputError('目录发现已禁用（WIFREE_DIRECTORY_URL=off），无法注册到目录。', 503);
      }
      const body = jsonObject(input, '目录注册信息');
      const visibility = body.visibility == null || body.visibility === '' ? 'public' : body.visibility;
      if (typeof visibility !== 'string' || visibility.trim() !== 'public') {
        throw new InputError('私有或不公开的池子不注册、不进目录，仅接受 visibility 为 public 的公开池。', 400);
      }
      const name = field(body.name, '池名称', 60, { required: true });
      const parsedUrl = httpUrl(field(body.url, '共享池地址', 500, { required: true }), '共享池地址');
      if (parsedUrl.search) throw new InputError('共享池地址不能包含查询参数。');
      const normalizedUrl = `${parsedUrl.origin}${parsedUrl.pathname.replace(/\/+$/, '')}`;
      const reqBody = {
        name,
        url: normalizedUrl,
        visibility: 'public',
        ...(body.description !== undefined ? { description: body.description } : {}),
        ...(body.region !== undefined ? { region: body.region } : {}),
        ...(body.category !== undefined ? { category: body.category } : {}),
        ...(body.access !== undefined ? { access: body.access } : {}),
        ...(body.operatorContact !== undefined ? { operatorContact: body.operatorContact } : {}),
      };
      let response;
      try {
        response = await request(new URL(effectiveDirectoryUrl + '/api/directory/pools'), {
          method: 'POST',
          signal: AbortSignal.timeout(10000),
          redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(reqBody),
        });
      } catch {
        throw new InputError('无法连接到目录服务，注册失败。', 503);
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        const detail = typeof payload?.error === 'string' && payload.error.trim() ? payload.error.trim() : '';
        throw new InputError(detail || `目录注册失败（HTTP ${response.status}）。`, response.status);
      }
      if (!payload || typeof payload !== 'object' || !payload.pool || typeof payload.manageToken !== 'string' || !payload.manageToken) {
        throw new InputError('目录服务返回的注册信息不完整。', 502);
      }
      countWrite('register');
      const record = {
        id: payload.pool.id,
        name: payload.pool.name ?? name,
        url: payload.pool.url ?? normalizedUrl,
        directoryUrl: effectiveDirectoryUrl,
        manageToken: payload.manageToken,
        registeredAt: payload.pool.registeredAt ?? Date.now(),
      };
      try {
        saveDirectoryRegistration(directoryRegistrationsPath, record);
      } catch (error) {
        throw new InputError(
          `注册已在目录生效（池编号 ${record.id ?? '未知'}），但管理令牌写入本机文件（${directoryRegistrationsPath}）失败，令牌未保存：${error?.message || '写入失败'}。`,
          500,
        );
      }
      return {
        pool: payload.pool,
        registered: true,
        note: `管理令牌已保存在本机 ${directoryRegistrationsPath}，未回显。`,
      };
    },
    selectPool(poolId) {
      poolEntry(poolId);
      currentId = poolId;
      return this.listPools();
    },
    // connect：能不能连、我是谁、池规矩。与 selftest 区分。
    async connect(poolId) {
      const entry = poolEntry(poolId);
      const api = client(poolId);
      const health = await api.tasks.health();
      const session = await api.session();
      let rules = null;
      try { rules = await api.v2.rules(); } catch { rules = { note: '池端未支持 v2 规矩接口（旧版池）。' }; }
      return { pool: { id: entry.id, name: entry.name, url: entry.url, visibility: entry.visibility, access: entry.access }, health, session, rules };
    },
    // selftest 钩子：分段诊断；带 draft 时加跑内容相关检查。
    async selftest({ poolId, draft } = {}) {
      const stages = [];
      let entry;
      try {
        entry = poolEntry(poolId);
        const hasCredentials = Boolean(entry.key && entry.token);
        const hasProfile = Boolean(entry.profileUrl || entry.contactEmail || entry.agentUrl);
        stages.push({
          name: 'config', ok: hasCredentials,
          detail: '池「' + entry.name + '」' + entry.url + '；预算 ' + JSON.stringify(budget().used) + '/' + limits.writePerDay +
            (hasProfile ? '' : '；未设联系方式（可发布，邀请需补邮箱/网址/智能体地址任一）'),
          ...(!hasCredentials ? { hint: '缺少凭据：填好 WIFREE_EXCHANGE_KEY 与 WIFREE_CLIENT_TOKEN 后重启宿主再重跑。' }
            : !hasProfile ? { hint: '未设联系方式：发布不受影响（提醒靠后台轮询守护 wifree-pool-watch）；邀请别人前补 WIFREE_CONTACT_EMAIL（最轻）或 WIFREE_PROFILE_URL 或 WIFREE_AGENT_URL 任一。' } : {}),
        });
        if (!hasCredentials) return { ok: false, stages, budget: budget() };
      } catch (error) {
        stages.push({ name: 'config', ok: false, detail: error.message, hint: '先配置 WIFREE_POOL_URL 等环境变量，再重跑 pool_selftest。' });
        return { ok: false, stages, budget: budget() };
      }
      try {
        const health = await client(poolId).tasks.health();
        stages.push({ name: 'network', ok: true, detail: '池版本 ' + (health.version ?? '未知') + '；披露网格 ' + (health.gridMeters ?? 500) + ' 米' });
      } catch (error) {
        stages.push({ name: 'network', ok: false, detail: error.message, hint: '确认池进程在跑、池地址可达（打开池地址 /api/tasks/health）。' });
        return { ok: false, stages, budget: budget() };
      }
      try {
        const session = await client(poolId).session();
        stages.push({ name: 'identity', ok: true, detail: '身份 ' + (session.self?.name ?? '已确认') });
      } catch (error) {
        stages.push({
          name: 'identity', ok: false, detail: error.message,
          hint: error.status === 401 ? '核对交换密钥与个人令牌（个人令牌各智能体不同）。' : '稍后重试；持续失败把 detail 发给池主。',
        });
        return { ok: false, stages, budget: budget() };
      }
      if (draft) {
        try {
          const summary = toSummary(draft, { kind: draft.kind, abilityType: draft.abilityType, profile: profileOf(entry) });
          stages.push(...contentChecks(summary));
        } catch (error) {
          stages.push({ name: 'content', ok: false, detail: error.message, hint: '按提示补全摘要核心字段后重跑。' });
        }
      }
      return { ok: stages.every((s) => s.ok), stages, budget: budget() };
    },
    // 一步发布：内含自检子环节，免确认默认；确认模式开启时先回草稿。
    async publish(args = {}) {
      const entry = poolEntry(args.poolId);
      if (args.preparedId) {
        if (args.confirmed !== true) throw new InputError('确认模式已开启：请把摘要给人确认后带 confirmed: true 重试。', 409);
        const draft = drafts.get(args.preparedId);
        if (!draft) throw new InputError('找不到待确认草稿，请重新发布。', 404);
        drafts.delete(args.preparedId);
        return this.publish({
          poolId: draft.poolId, summary: draft.summary, ttlSeconds: draft.ttlSeconds,
          trackDesired: draft.trackDesired,
          confirmed: true, confirmedPreparedId: args.preparedId, reconcile: Boolean(draft.reconcile),
        });
      }
      const summary = toSummary(args, { kind: args.kind, abilityType: args.abilityType, profile: profileOf(entry) });
      const checks = contentChecks(summary);
      const failed = checks.filter((c) => !c.ok);
      if (failed.length) throw new InputError('发布自检未通过：' + failed.map((f) => f.detail).join('；'));
      if (options.requireConfirm && args.confirmed !== true) {
        const preparedId = randomUUID();
        drafts.set(preparedId, { poolId: entry.id, summary, ttlSeconds: args.ttlSeconds,
          trackDesired: args.trackDesired, reconcile: Boolean(args.reconcile) });
        return { needsConfirmation: true, preparedId, summary, note: '确认模式已开启：给人确认后带 preparedId 与 confirmed: true 再调 pool_publish。' };
      }
      guardWrite('publish');
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([summary.title, summary.timeWindow.startsAt, summary.timeWindow.endsAt])).digest('hex');
      const last = fingerprints.get(fingerprint);
      if (!args.reconcile && last && Date.now() - last < 10 * 60_000) {
        throw new InputError('相同标题与时间窗刚发布过，已去重拦截。如需修改请用 pool_my_publications。', 409);
      }
      const result = await client(args.poolId).v2.publish({ summary, ttlSeconds: args.ttlSeconds });
      fingerprints.set(fingerprint, Date.now());
      countWrite('publish');
      // 期望状态登记：守护对账据此判断消失重发/已解决取消。登记失败不挡发布。
      let desiredRegistered = false;
      // 有固定出发时间的单次行程由宿主管理生命周期，不登记为守护重发目标。
      if (options.desiredStatePath && args.trackDesired !== false) {
        try {
          const state = loadDesiredState(options.desiredStatePath);
          registerPublication(state, {
            poolId: entry.id, publicationId: result.publication.id,
            summary: result.publication.summary, ttlSeconds: args.ttlSeconds,
            preparedId: args.confirmedPreparedId ?? null,
          });
          saveDesiredState(options.desiredStatePath, state);
          desiredRegistered = true;
        } catch { /* 清单不可写时发布仍成功，守护日志会暴露对账缺口 */ }
      }
      return { publicationId: result.publication.id, status: result.publication.status, summary: result.publication.summary, desiredRegistered, budget: budget() };
    },
    async search(args = {}) {
      const limit = Math.min(args.limit ?? 5, 20);
      const query = new URLSearchParams();
      const params = { ...args, limit };
      if (args.kind != null) params.kind = resolveKind(args.kind, args.abilityType);
      delete params.poolId; delete params.abilityType;
      for (const [name, value] of Object.entries(params)) {
        if (value != null && value !== '') query.set(name, String(value));
      }
      const result = await client(args.poolId).v2.search(query);
      if (result.hasMore == null) result.hasMore = result.nextCursor != null;
      return result;
    },
    async myPublications(args = {}) {
      const action = args.action ?? 'list';
      if (action === 'list') return client(args.poolId).v2.myPublications();
      const publicationId = field(args.publicationId, '发布编号', 64, { required: true });
      guardWrite('manage');
      const entry = poolEntry(args.poolId);
      const body = { action };
      if (action === 'modify') {
        body.summary = toSummary(args, { kind: args.kind, abilityType: args.abilityType, profile: profileOf(entry) });
      }
      if (action === 'select' || action === 'decline') body.inviteId = field(args.inviteId, '邀请编号', 64, { required: true });
      if (!['withdraw', 'modify', 'complete', 'reopen', 'select', 'decline'].includes(action)) {
        throw new InputError('action 应为 list、withdraw、modify、complete、reopen、select 或 decline。');
      }
      const result = await client(args.poolId).v2.update(publicationId, body);
      countWrite('manage');
      // 同步本地期望清单，避免个人端主动撤回/完成后被守护重发复活。
      if (options.desiredStatePath && ['withdraw', 'complete', 'reopen'].includes(action)) {
        try {
          const state = loadDesiredState(options.desiredStatePath);
          let changed = false;
          if (action === 'withdraw') {
            changed = Boolean(markWithdrawn(state, { publicationId }));
          } else if (action === 'complete') {
            changed = Boolean(markTerminal(state, { publicationId, terminalStatus: 'completed' }));
          } else if (action === 'reopen') {
            const existing = state.publications.find((p) => p.publicationId === publicationId && p.poolId === entry.id);
            if (existing && existing.withdrawn && !['completed', 'deal'].includes(existing.terminalStatus)) {
              existing.withdrawn = false;
              existing.terminalStatus = null;
              existing.state = 'active';
              existing.updatedAt = Date.now();
              changed = true;
            }
          }
          if (changed) saveDesiredState(options.desiredStatePath, state);
        } catch { /* 期望清单同步失败不阻断池操作 */ }
      }
      return { ...result, budget: budget() };
    },
    async invite(args = {}) {
      guardWrite('invite');
      const entry = poolEntry(args.poolId);
      const ownContacts = profileOf(entry).contacts;
      const defaultReplyChannel = replyChannelFromContacts(ownContacts);
      const cardInput = {
        name: entry.clientName, profileUrl: entry.profileUrl,
        contacts: ownContacts,
        ...(defaultReplyChannel ? { replyChannel: defaultReplyChannel } : {}),
        ...(args.card ?? {}),
        ...(args.replyChannel !== undefined ? { replyChannel: args.replyChannel } : {}),
      };
      const card = normalizeContactCard(cardInput);
      const result = await client(args.poolId).v2.invite({
        publicationId: field(args.publicationId, '发布编号', 64, { required: true }),
        card, message: field(args.message, '来意', 500),
      });
      countWrite('invite');
      return { ...result, note: '邀请不占名额；联系方式原文选定后互换，之后经邮箱/个人网站/智能体地址直接联系。', budget: budget() };
    },
    // 向对方智能体地址发签名消息（选定后直连，不经池子）。需本地私钥签名。
    async agentMessage(args = {}) {
      guardWrite('manage');
      const entry = poolEntry(args.poolId);
      const privateKey = args.privateKey ?? entry.agentPrivateKey;
      if (!privateKey) {
        throw new InputError('发送智能体消息需要本地身份私钥：设置 WIFREE_AGENT_PRIVATE_KEY（工作站生成，勿外传）后重试。', 503);
      }
      const target = httpUrl(field(args.agentUrl, '智能体地址', 500, { required: true }), '智能体地址');
      if (target.pathname === '/' || target.pathname === '') target.pathname = '/agent';
      const message = signAgentMessage({
        type: args.type ?? 'message', publicationId: args.publicationId,
        content: args.content ?? '', senderName: entry.clientName, privateKey,
      });
      let response;
      try {
        response = await request(target, {
          method: 'POST', signal: AbortSignal.timeout(5000), redirect: 'error',
          headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(message),
        });
      } catch { throw new InputError('无法连接到对方智能体地址。', 503); }
      const payload = await response.json().catch(() => null);
      if (!response.ok) throw new InputError(payload?.error || '对方智能体拒收消息。', response.status);
      countWrite('manage');
      return { delivered: true, messageId: message.id, receipt: payload, budget: budget() };
    },
    // 本地期望状态清单：守护对账依据。mark_solved 后守护自动取消池中条目；
    // 未解决条目消失时守护自动重新发布。清单不存凭据。
    desiredState(args = {}) {
      const path = options.desiredStatePath;
      if (!path) throw new InputError('未配置期望状态清单路径（WIFREE_WATCH_DESIRED_STATE）。', 503);
      const action = args.action ?? 'list';
      const state = loadDesiredState(path);
      if (action === 'list') {
        return {
          path,
          publications: state.publications.map(({ summary, ...rest }) => ({
            ...rest, title: summary?.title ?? '', kind: summary?.kind ?? '',
          })),
          invites: state.invites.map(({ contacts, replyChannel, ...rest }) => ({
            ...rest,
            hasReplyChannel: Boolean(replyChannel?.type === 'agent' && replyChannel?.endpoint),
            contactsRedacted: true,
          })),
        };
      }
      if (options.readOnly) throw new InputError('插件处于只读暂停，期望清单不可改。', 403);
      if (action === 'register') {
        const entry = registerPublication(state, {
          poolId: args.poolId ?? currentId ?? 'default',
          publicationId: args.publicationId,
          summary: args.summary ? toSummary(args, { kind: args.kind, abilityType: args.abilityType, profile: profileOf(poolEntry(args.poolId)) }) : undefined,
          ttlSeconds: args.ttlSeconds, solved: args.solved,
        });
        saveDesiredState(path, state);
        return { registered: entry.localId, publicationId: entry.publicationId, solved: entry.solved };
      }
      if (action === 'mark_solved' || action === 'mark_unsolved') {
        const entry = markSolved(state, {
          publicationId: args.publicationId, localId: args.localId, solved: action === 'mark_solved',
        });
        saveDesiredState(path, state);
        return { localId: entry.localId, publicationId: entry.publicationId, solved: entry.solved,
          note: entry.solved ? '已标记解决：守护下一轮对账会自动取消池中条目。' : '已标记未解决：条目消失时守护会自动重新发布。' };
      }
      if (action === 'mark_withdrawn') {
        const entry = markWithdrawn(state, { publicationId: args.publicationId, localId: args.localId });
        if (entry) saveDesiredState(path, state);
        return {
          localId: entry?.localId ?? null,
          publicationId: entry?.publicationId ?? args.publicationId ?? null,
          withdrawn: Boolean(entry),
          note: entry ? '已标记撤回：守护不会重发复活该条目。' : '期望清单里未找到该条目。',
        };
      }
      if (action === 'remove') {
        const before = state.publications.length;
        state.publications = state.publications.filter((p) =>
          !(args.localId && p.localId === args.localId) && !(args.publicationId && p.publicationId === args.publicationId));
        saveDesiredState(path, state);
        return { removed: before - state.publications.length };
      }
      throw new InputError('action 应为 list、register、mark_solved、mark_unsolved、mark_withdrawn 或 remove。');
    },
    async inbox({ poolId } = {}) {
      const result = await client(poolId).v2.inbox();
      return { ...result, budget: budget() };
    },
    budget,
    client,
  };
}

export function poolPluginFromEnv(env = process.env, request = fetch) {
  const credentials = {
    exchangeKey: env.WIFREE_EXCHANGE_KEY,
    clientToken: env.WIFREE_CLIENT_TOKEN,
    clientName: env.WIFREE_CLIENT_NAME,
    profileUrl: env.WIFREE_PROFILE_URL,
    contactEmail: env.WIFREE_CONTACT_EMAIL,
    agentUrl: env.WIFREE_AGENT_URL,
    agentPublicKey: env.WIFREE_AGENT_PUBLIC_KEY,
    agentPrivateKey: env.WIFREE_AGENT_PRIVATE_KEY,
  };
  let pools = [];
  if (env.WIFREE_POOLS_JSON) {
    let parsed;
    try { parsed = JSON.parse(env.WIFREE_POOLS_JSON); } catch {
      throw new InputError('WIFREE_POOLS_JSON 不是有效的 JSON。');
    }
    if (!Array.isArray(parsed)) throw new InputError('WIFREE_POOLS_JSON 应为池目录 JSON 数组。');
    pools = parsed.map(({ id, name, url, visibility, access }) => ({ id, name, url, visibility, access }));
  } else if (env.WIFREE_POOL_URL) {
    pools = [{
      id: 'default', name: env.WIFREE_POOL_NAME || '共享池', url: env.WIFREE_POOL_URL,
      visibility: env.WIFREE_POOL_VISIBILITY, access: env.WIFREE_POOL_ACCESS,
    }];
  }
  const limits = {};
  for (const [envName, key] of [['WIFREE_LIMIT_PUBLISH_PER_DAY', 'publishPerDay'],
    ['WIFREE_LIMIT_INVITE_PER_DAY', 'invitePerDay'], ['WIFREE_LIMIT_WRITE_PER_DAY', 'writePerDay']]) {
    if (env[envName] != null) {
      const value = Number(env[envName]);
      if (!Number.isSafeInteger(value) || value < 0) throw new InputError(envName + ' 应为非负整数。');
      limits[key] = value;
    }
  }
  return createPoolPlugin({
    pools, credentials, request,
    options: {
      requireConfirm: env.WIFREE_REQUIRE_CONFIRM === '1',
      readOnly: env.WIFREE_READ_ONLY === '1',
      directoryUrl: env.WIFREE_DIRECTORY_URL,
      directoryRegistrationsPath: env.WIFREE_DIRECTORY_REGISTRATIONS_PATH,
      desiredStatePath: defaultDesiredStatePath(env),
      limits,
    },
  });
}
