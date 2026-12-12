// WiFree 共享池插件核心：池目录、池对接、信息发布、信息获取。
// 任何宿主智能体（Trae、WorkBuddy、dsh 等）或本平台工作站都调用同一份代码。
// 原则：池里只有具体需求、能力、商品；人没有状态，状态由个人 AI 分析；
// 发布/接取必须经人确认；精确坐标只进后端匹配，摘要与错误中不出现。
import { createHash, randomUUID } from 'node:crypto';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { formatCents, personalModules, personalPublications } from '@wifree/shared/personal.js';
import { normalizePersonalItem, requirePublication } from '@wifree/shared/personal-item.js';
import { formatSpacetimeWindow, spacetimeLocationLabel } from '@wifree/shared/spacetime.js';
import { field, httpUrl, InputError, jsonObject } from '@wifree/shared/validation.js';

export const poolKinds = ['needs', 'skills', 'services', 'products'];
export const draftTtlMs = 30 * 60 * 1000;
function formatMoment(ms, timeZone) {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(ms) + '（' + timeZone + '）';
}
const kindLabels = { needs: '需求', skills: '能力（特长）', services: '能力（服务）', products: '商品' };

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

function taskContent(kind, item) {
  const { budgetCents, deadline, priceCents, stock, unit, spacetime } = item.details;
  const lines = [item.description || item.title];
  if (kind !== 'needs') lines.push('类型 ' + personalModules[kind].singular);
  if (item.category) lines.push('分类 ' + item.category);
  if (budgetCents != null) lines.push('预算 ' + formatCents(budgetCents) + ' 元');
  if (deadline) lines.push('截止日期 ' + deadline);
  if (priceCents != null) lines.push('价格 ' + formatCents(priceCents) + ' 元');
  if (stock != null) lines.push('库存 ' + stock);
  if (unit) lines.push('计价单位 ' + unit);
  const timeWindow = formatSpacetimeWindow(spacetime);
  const place = spacetimeLocationLabel(spacetime?.location);
  if (timeWindow) lines.push('时间窗 ' + timeWindow);
  if (place) lines.push('地点 ' + place);
  return lines.join('\n');
}

function requireConfirmed(confirmed, action) {
  if (confirmed !== true) {
    throw new InputError(action + '前必须先把摘要给人看并得到确认，智能体不得擅自承诺。确认后带 confirmed: true 重试。', 409);
  }
}

// 插件核心。pools: [{id, name, url, key?, token?, clientName?}]；
// credentials 为各池共用凭据 {exchangeKey, clientToken, clientName}，池内字段优先。
export function createPoolPlugin({ pools = [], defaultPoolId, credentials = {}, request = fetch } = {}) {
  const directory = new Map();
  for (const pool of pools) {
    const id = field(pool?.id, '池编号', 60, { required: true });
    if (directory.has(id)) throw new InputError('池编号重复：' + id);
    const url = httpUrl(pool.url, '共享池地址');
    if (url.search) throw new InputError('共享池地址不能包含查询参数。');
    directory.set(id, {
      id,
      name: field(pool.name, '池名称', 60) || id,
      url: url.toString(),
      key: pool.key ?? credentials.exchangeKey,
      token: pool.token ?? credentials.clientToken,
      clientName: pool.clientName ?? credentials.clientName ?? 'WiFree 池插件',
    });
  }
  let currentId = defaultPoolId ?? pools[0]?.id ?? null;
  if (currentId != null && !directory.has(currentId)) throw new InputError('默认池不存在：' + currentId);
  const clients = new Map();
  const prepared = new Map();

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

  return {
    // 池目录：不含任何凭据。
    listPools() {
      return {
        pools: [...directory.values()].map(({ id, name, url }) => ({ id, name, url, isDefault: id === currentId })),
        defaultPoolId: currentId,
      };
    },
    selectPool(poolId) {
      poolEntry(poolId);
      currentId = poolId;
      return this.listPools();
    },
    // 池对接：健康检查 + 身份确认。
    async connect(poolId) {
      const entry = poolEntry(poolId);
      const api = client(poolId);
      const health = await api.tasks.health();
      const session = await api.session();
      return { pool: { id: entry.id, name: entry.name, url: entry.url }, health, session };
    },
    // 发布第一步：校验并生成确认摘要，不发送任何请求。
    preparePublish({ poolId, kind, abilityType, item, ttlSeconds = 24 * 3600 } = {}) {
      const entry = poolEntry(poolId);
      const resolvedKind = resolveKind(kind, abilityType);
      const input = jsonObject(item, '发布内容');
      const details = jsonObject(input.details, '条目详情');
      const allowed = [...personalModules[resolvedKind].fields, 'spacetime'];
      if (Object.keys(details).some((name) => !allowed.includes(name))) {
        throw new InputError('条目详情包含此发布类型不支持的字段。');
      }
      // 人没有状态：不接受宿主传入的状态维护，统一用发布默认状态。
      const { status, ...fields } = normalizePersonalItem(resolvedKind,
        { ...input, details, status: personalPublications[resolvedKind].draftStatus },
        { requireSpacetime: true });
      if (!fields.description) throw new InputError('发布说明为空，请补充具体内容。');
      const spacetime = fields.details.spacetime;
      if (spacetime.endsAt <= Date.now()) {
        throw new InputError('结束时间已经过去，当前时间 ' + formatMoment(Date.now(), spacetime.timezone)
          + '，请改到未来时间窗。不支持补录过去时间。');
      }
      if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) throw new InputError('保留时间应为有效的正整数秒。');
      const localId = typeof input.id === 'string' && input.id ? field(input.id, '条目编号', 64) : randomUUID();
      const publication = { kind: resolvedKind, id: localId, item: fields };
      const content = taskContent(resolvedKind, fields);
      const version = createHash('sha256')
        .update(JSON.stringify([fields.title, content, fields.details.spacetime])).digest('hex').slice(0, 32);
      const submission = {
        requestId: personalPublications[resolvedKind].prefix + ':' + localId + ':' + version,
        title: fields.title, content, ttlSeconds,
      };
      const preparedId = randomUUID();
      const summary = {
        pool: { id: entry.id, name: entry.name },
        kind: resolvedKind,
        kindLabel: kindLabels[resolvedKind],
        title: fields.title,
        category: fields.category,
        description: fields.description,
        timeWindow: formatSpacetimeWindow(fields.details.spacetime),
        place: spacetimeLocationLabel(fields.details.spacetime?.location),
        draftExpiresAt: formatMoment(Date.now() + draftTtlMs, spacetime.timezone),
        draftExpiresAtMs: Date.now() + draftTtlMs,
        note: '请把以上摘要给人确认；确认后调用 pool_publish_confirm 发送。精确坐标不会出现在摘要中。草稿 30 分钟内有效，过期需重新 prepare。',
      };
      prepared.set(preparedId, { poolId: entry.id, submission, publication, expiresAtMs: summary.draftExpiresAtMs });
      return { preparedId, summary };
    },
    // 发布第二步：人确认后才发送。
    async confirmPublish({ preparedId, confirmed } = {}) {
      requireConfirmed(confirmed, '发布');
      const draft = prepared.get(preparedId);
      if (!draft) throw new InputError('找不到待确认的发布草稿，请重新 prepare。', 404);
      if (draft.expiresAtMs <= Date.now()) {
        prepared.delete(preparedId);
        throw new InputError('发布草稿已过期，请重新 prepare 生成摘要并确认。', 410);
      }
      const result = await client(draft.poolId).tasks.submit(draft.submission, draft.publication);
      prepared.delete(preparedId);
      return {
        publicationId: result.task?.id ?? result.publicationId ?? null,
        created: result.created ?? null,
        kind: draft.publication.kind,
        title: draft.publication.item.title,
      };
    },
    // 信息获取：只返回具体需求、能力、商品；坐标由后端脱敏。
    async search({ poolId, q, kind, abilityType, from, to, lat, lng, radiusKm, region, limit, cursor } = {}) {
      const query = new URLSearchParams();
      const params = { q, from, to, lat, lng, radiusKm, region, limit, cursor };
      if (kind != null) params.kind = resolveKind(kind, abilityType);
      for (const [name, value] of Object.entries(params)) {
        if (value != null && value !== '') query.set(name, String(value));
      }
      const result = await client(poolId).publications(query);
      if (result && typeof result === 'object') {
        if (result.hasMore == null) result.hasMore = result.nextCursor != null;
        if (lat != null && Array.isArray(result.items)) {
          for (const item of result.items) {
            if (item.distanceKm != null) item.display = { ...(item.display ?? {}), distanceKm: item.distanceKm };
          }
          result.items.sort((a, b) => (a.distanceKm ?? Infinity) - (b.distanceKm ?? Infinity));
        }
      }
      return result;
    },
    async contacts({ poolId } = {}) {
      const result = await client(poolId).contacts();
      const items = Array.isArray(result) ? result : result?.items;
      if (Array.isArray(items) && items.length === 0) return { items: [], note: '目前没有对接请求。' };
      return result;
    },
    async invite({ poolId, publicationId, message, confirmed } = {}) {
      requireConfirmed(confirmed, '发起联系');
      return client(poolId).invite({
        publicationId: field(publicationId, '发布编号', 64, { required: true }),
        message: field(message, '留言', 4000, { required: true }),
      });
    },
    async accept({ poolId, contactId, confirmed } = {}) {
      requireConfirmed(confirmed, '同意联系');
      return client(poolId).accept(field(contactId, '对接编号', 64, { required: true }));
    },
    async messages({ poolId, contactId, after, limit } = {}) {
      const query = new URLSearchParams();
      if (after != null) query.set('after', String(after));
      if (limit != null) query.set('limit', String(limit));
      return client(poolId).messages(field(contactId, '对接编号', 64, { required: true }), query);
    },
    async sendMessage({ poolId, contactId, message, clientMessageId, confirmed } = {}) {
      requireConfirmed(confirmed, '发送消息');
      return client(poolId).send(field(contactId, '对接编号', 64, { required: true }), {
        message: field(message, '消息', 4000, { required: true }),
        clientMessageId: field(clientMessageId, '消息编号', 64) || randomUUID(),
      });
    },
    // 自检（W-11）：分段报告，失败给下一步建议；不回显凭据值。
    async selftest({ poolId } = {}) {
      const stages = [];
      let entry;
      try {
        entry = poolEntry(poolId);
        const hasCredentials = Boolean(entry.key && entry.token);
        stages.push({
          name: 'config', ok: hasCredentials,
          detail: '池「' + entry.name + '」' + entry.url,
          ...(hasCredentials ? {} : { hint: '缺少凭据：填好 WIFREE_EXCHANGE_KEY 与 WIFREE_CLIENT_TOKEN 环境变量后，重启宿主智能体再重跑 pool_selftest。' }),
        });
        if (!hasCredentials) return { ok: false, stages };
      } catch (error) {
        stages.push({ name: 'config', ok: false, detail: error.message, hint: '先配置 WIFREE_POOL_URL 等环境变量，再重跑 pool_selftest。' });
        return { ok: false, stages };
      }
      let health;
      try {
        health = await client(poolId).tasks.health();
        stages.push({
          name: 'network', ok: true,
          detail: '池版本 ' + (health.version ?? '未知（旧版池端）') + '；披露网格 ' + (health.gridMeters ?? 500) + ' 米',
        });
      } catch (error) {
        stages.push({
          name: 'network', ok: false, detail: error.message,
          hint: '先确认池进程是否在跑、池地址是否可达（浏览器或 curl 打开池地址的 /api/tasks/health）。',
        });
        return { ok: false, stages };
      }
      try {
        const session = await client(poolId).session();
        stages.push({ name: 'identity', ok: true, detail: '身份 ' + (session.self?.name ?? '已确认') });
      } catch (error) {
        stages.push({
          name: 'identity', ok: false, detail: error.message,
          hint: error.status === 401
            ? '核对交换密钥与个人令牌：交换密钥与池主一致，个人令牌为自己生成的 64 位十六进制且各智能体不同。'
            : '稍后重试；持续失败把本段 detail 发给池主。',
        });
        return { ok: false, stages };
      }
      return { ok: true, stages };
    },
    // 低层客户端，供本平台工作站复用原有行为。
    client,
  };
}

// 从环境变量构建：单池 WIFREE_POOL_URL，或多池 WIFREE_POOLS_JSON
// （JSON 数组 [{id,name,url}]，凭据仍走环境变量，不写进 JSON）。
export function poolPluginFromEnv(env = process.env, request = fetch) {
  const credentials = {
    exchangeKey: env.WIFREE_EXCHANGE_KEY,
    clientToken: env.WIFREE_CLIENT_TOKEN,
    clientName: env.WIFREE_CLIENT_NAME,
  };
  let pools = [];
  if (env.WIFREE_POOLS_JSON) {
    let parsed;
    try {
      parsed = JSON.parse(env.WIFREE_POOLS_JSON);
    } catch {
      throw new InputError('WIFREE_POOLS_JSON 不是有效的 JSON。');
    }
    if (!Array.isArray(parsed)) throw new InputError('WIFREE_POOLS_JSON 应为池目录 JSON 数组。');
    pools = parsed.map(({ id, name, url }) => ({ id, name, url }));
  } else if (env.WIFREE_POOL_URL) {
    pools = [{ id: 'default', name: env.WIFREE_POOL_NAME || '共享池', url: env.WIFREE_POOL_URL }];
  }
  return createPoolPlugin({ pools, credentials, request });
}
