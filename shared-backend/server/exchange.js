import { createHash, timingSafeEqual } from 'node:crypto';
import { exchangeMessageLimit } from '@wifree/shared/exchange.js';
import { personalPublications, publicationIdPattern } from '@wifree/shared/personal.js';
import { tokenPattern } from '@wifree/shared/credentials.js';
import { exchangeRoutes } from '@wifree/shared/exchange-routes.js';
import { createRoutedServer } from '@wifree/shared/http.js';
import { normalizePersonalItem, requirePublication } from '@wifree/shared/personal-item.js';
import { haversineKm, isUnixMillis, matchesSpacetime, regionCodePattern } from '@wifree/shared/spacetime.js';
import { taskRoutes } from '@wifree/shared/tasks.js';
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';
import { normalizeContactCard, normalizeSummary, poolRules } from '@wifree/shared/pool-summary.js';
import { normalizeConversationSignal } from '@wifree/shared/negotiation.js';

function peerAuthorization(key) {
  if (!tokenPattern.test(key)) throw new Error('共享需求后台密钥应为 64 位小写十六进制字符。');
  const expected = Buffer.from(key, 'hex');
  return (headers) => {
    const key = headers['x-agent-desk-exchange-key'];
    const token = /^Bearer ([a-f0-9]{64})$/.exec(headers.authorization)?.[1];
    if (!token || !tokenPattern.test(key) || !timingSafeEqual(expected, Buffer.from(key, 'hex'))) {
      throw new InputError('共享需求后台凭据无效。', 401);
    }
    let name;
    try {
      name = decodeURIComponent(headers['x-agent-desk-client-name'] ?? '');
    } catch {
      throw new InputError('客户端名称格式无效。');
    }
    const id = createHash('sha256').update(token).digest('hex');
    return { id, name: field(name, '客户端名称', 60) || '客户端 ' + id.slice(0, 8) };
  };
}

function publicationIdOf(value) {
  const id = field(value, '发布 ID', 64, { required: true }).toLowerCase();
  if (!publicationIdPattern.test(id)) throw new InputError('发布 ID 应为 64 位十六进制字符。');
  return id;
}

function messageCursor(query) {
  const value = query.get('after') ?? '0';
  const after = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(after)) throw new InputError('消息游标无效。');
  return after;
}

function publisherPublication(task) {
  return Boolean(task.publisher && task.publicationJson);
}

const matchParameters = ['kind', 'from', 'to', 'lat', 'lng', 'radiusKm', 'region'];
const publicationParameters = new Set(['q', 'limit', 'cursor', ...matchParameters]);

function queryMillis(query, key) {
  const value = query.get(key);
  if (value == null) return null;
  const number = Number(value);
  if (!/^-?\d+$/.test(value) || !isUnixMillis(number)) throw new InputError(key + ' 应为有效的 Unix 毫秒整数。');
  return number;
}

function queryNumber(query, key, min, max) {
  const value = query.get(key);
  if (value == null) return null;
  const number = Number(value);
  if (!/^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/.test(value) || !Number.isFinite(number) || number < min || number > max) {
    throw new InputError(key + ' 应为 ' + min + ' 到 ' + max + ' 之间的数字。');
  }
  return number;
}

function publicationFilter(query) {
  const seen = new Set();
  for (const key of query.keys()) {
    if (!publicationParameters.has(key) || seen.has(key)) throw new InputError('发布查询包含不支持或重复的参数。');
    seen.add(key);
  }
  if (!matchParameters.some((key) => seen.has(key))) return { include: publisherPublication, lat: null, lng: null };

  const kind = query.get('kind');
  if (kind != null && !Object.hasOwn(personalPublications, kind)) throw new InputError('请选择有效的发布类型。');
  const from = queryMillis(query, 'from');
  const to = queryMillis(query, 'to');
  if (from != null && to != null && from > to) throw new InputError('from 不能晚于 to。');
  const lat = queryNumber(query, 'lat', -90, 90);
  const lng = queryNumber(query, 'lng', -180, 180);
  const radiusKm = queryNumber(query, 'radiusKm', 0.1, 500);
  if ((lat == null) !== (lng == null)) throw new InputError('lat 与 lng 需要同时填写。');
  if (radiusKm != null && lat == null) throw new InputError('距离筛选需要同时填写 lat、lng 和 radiusKm。');
  const region = query.get('region');
  if (region != null && !regionCodePattern.test(region)) throw new InputError('region 应为 2 到 12 位数字的区域前缀。');

  const filter = { from, to, lat, lng, radiusKm: radiusKm ?? 500, region };
  const include = (task) => {
    if (!publisherPublication(task)) return false;
    const publication = JSON.parse(task.publicationJson);
    return (kind == null || kind === publication.kind) && matchesSpacetime(publication.item?.details?.spacetime, filter);
  };
  return { include, lat, lng };
}

function serviceFor(store, tasks, actor) {
  function contact(id) {
    const result = store.contact(id, actor.id);
    if (!result) throw new InputError('对接请求不存在。', 404);
    return result;
  }

  return {
    session() {
      return { enabled: true, self: actor };
    },
    async publications(query) {
      const { include, lat, lng } = publicationFilter(query);
      const result = await tasks.list(query, include);
      if (lat == null) return result;
      // W-08：距离用已披露的模糊网格中心计算，不用原始坐标，防多点三角定位。
      for (const item of result.items) {
        const location = item.publication?.item?.details?.spacetime?.location;
        if (location?.latitude != null && location?.longitude != null) {
          item.distanceKm = Math.round(haversineKm(lat, lng, location.latitude, location.longitude) * 10) / 10;
        }
      }
      return result;
    },
    contacts() {
      return store.contacts(actor.id);
    },
    contact,
    async invite(body) {
      const publicationId = publicationIdOf(body.publicationId);
      const message = field(body.message, '联系留言', exchangeMessageLimit, { required: true });
      const existing = store.existingContact(publicationId, actor.id);
      if (existing) return { created: false, contact: existing };
      const task = await tasks.find(publicationId);
      if (!task.publisher || !task.publication) throw new InputError('发布不存在或已到期。', 404);
      if (task.publisher.id === actor.id) throw new InputError('请从另一个客户端发起联系。', 409);
      return store.invite(task, actor, message);
    },
    accept(id) {
      const current = contact(id);
      if (current.publisher.id !== actor.id) throw new InputError('只有发布者可以同意联系。', 403);
      return store.accept(id, actor.id);
    },
    messages(id, query) {
      contact(id);
      const after = messageCursor(query);
      const rows = store.messages(id, after, 101);
      const items = rows.slice(0, 100);
      return { items, nextAfter: items.at(-1)?.id ?? after, hasMore: rows.length > items.length };
    },
    send(id, body) {
      const current = contact(id);
      if (current.acceptedAt == null) throw new InputError('发布者同意后可以发送消息。', 409);
      const message = field(body.message, '消息', exchangeMessageLimit, { required: true });
      const clientMessageId = field(body.clientMessageId, '消息编号', 64, { required: true });
      const result = store.send(id, actor.id, clientMessageId, message);
      if (result.message.message !== message) throw new InputError('该消息编号已用于另一条消息。', 409);
      return result;
    },
  };
}

function publish(tasks, body, actor) {
  const { kind, id, item } = jsonObject(body.publication, '发布内容');
  requirePublication(kind);
  const localId = field(id, '条目编号', 64, { required: true });
  const input = jsonObject(item, '条目内容');
  const { status, ...fields } = normalizePersonalItem(kind, input, { requireSpacetime: true });
  const publication = { kind, id: localId, item: { ...fields, ...(input.status == null ? {} : { status }) } };
  return tasks.submit(jsonObject(body.input, '任务内容'), publication, actor);
}

// ---- 池协议 v2：摘要索引 + 撮合闸门 ----
function v2Search(store, query, actor) {
  const allowed = new Set(['q', 'kind', 'category', 'from', 'to', 'lat', 'lng', 'radiusKm', 'region', 'limit', 'cursor', 'includeMine', 'role']);
  for (const key of query.keys()) if (!allowed.has(key)) throw new InputError('搜索包含不支持的参数：' + key);
  const limitRaw = query.get('limit') ?? '5';
  if (!/^[1-9]\d?$/.test(limitRaw) || Number(limitRaw) > 20) throw new InputError('每页条数应为 1 到 20，默认 5。');
  const limit = Number(limitRaw);
  const q = field(query.get('q'), '关键词', 200).toLowerCase();
  const kind = query.get('kind');
  const category = query.get('category');
  const region = query.get('region');
  if (region && !regionCodePattern.test(region)) throw new InputError('region 应为 2 到 12 位数字的区域前缀。');
  const from = queryMillis(query, 'from');
  const to = queryMillis(query, 'to');
  const lat = queryNumber(query, 'lat', -90, 90);
  const lng = queryNumber(query, 'lng', -180, 180);
  const radiusKm = queryNumber(query, 'radiusKm', 0.1, 500);
  if ((lat == null) !== (lng == null)) throw new InputError('lat 与 lng 需要同时填写。');
  const role = query.get('role');
  const includeMine = query.get('includeMine') === '1';
  let items = store.v2.listOpen().map((pub) => {
    const s = pub.summary;
    const locs = role ? s.locations.filter((l) => l.role === role) : s.locations;
    let distanceKm = null;
    if (lat != null) {
      const dists = locs.filter((l) => l.latitude != null)
        .map((l) => haversineKm(lat, lng, l.latitude, l.longitude));
      if (dists.length) distanceKm = Math.round(Math.min(...dists) * 10) / 10;
    }
    return { ...pub, isMine: pub.publisherId === actor.id, distanceKm };
  }).filter((pub) => {
    const s = pub.summary;
    if (!includeMine && pub.isMine) return false;
    if (kind && s.kind !== kind) return false;
    if (category && s.category !== category) return false;
    if (q && !(s.title + ' ' + s.summary + ' ' + s.category).toLowerCase().includes(q)) return false;
    if (from != null && s.timeWindow.endsAt < from) return false;
    if (to != null && s.timeWindow.startsAt > to) return false;
    if (region && !s.locations.some((l) => l.regionCode?.startsWith(region))) return false;
    if (lat != null && (pub.distanceKm == null || (radiusKm != null && pub.distanceKm > radiusKm))) return false;
    return true;
  });
  if (lat != null) items.sort((a, b) => a.distanceKm - b.distanceKm || b.createdAt - a.createdAt);
  const cursor = query.get('cursor');
  if (cursor) {
    const idx = items.findIndex((i) => i.id === cursor);
    if (idx >= 0) items = items.slice(idx + 1);
  }
  const page = items.slice(0, limit).map(({ publisherId, ...rest }) => rest);
  return { items: page, hasMore: items.length > limit, nextCursor: items.length > limit ? page.at(-1)?.id ?? null : null };
}

const v2Errors = {
  not_found: ['发布不存在或不属于你。', 404],
  not_open: ['发布不在开放状态。', 409],
  invite_not_pending: ['邀请不存在或已失效。', 409],
  no_capacity: ['名额已满。', 409],
  capacity_below_occupied: ['新名额上限不能小于已选定人数。', 409],
  not_reopenable: ['当前状态不能重新开放。', 409],
  bad_action: ['不支持的操作。', 400],
  self: ['不能邀请自己的发布。', 409],
  invite_full: ['该发布待处理邀请已满（8 个分支上限），请稍后再试。', 409],
  not_participant: ['只有发布者与协商参与者能更新 conversation 信号。', 403],
};

export function createExchangeServer(store, tasks, key) {
  const authenticate = peerAuthorization(key);
  const v2 = (method, pattern, action, status = 200) => [method, pattern, action, status, authenticate];
  return createRoutedServer([
    ...taskRoutes({ service: tasks, authenticate }),
    ...exchangeRoutes((actor) => serviceFor(store, tasks, actor), authenticate),
    ['POST', /^\/api\/exchange\/publications$/, (_, body, { actor }) => publish(tasks, body, actor),
      (result) => result.created ? 201 : 200, authenticate],
    ['GET', /^\/api\/exchange\/publications\/([a-f0-9]{64})\/status$/, (id) => tasks.publicationStatus(id), 200, authenticate],
    v2('GET', /^\/api\/exchange\/v2\/rules$/, () => poolRules()),
    v2('POST', /^\/api\/exchange\/v2\/publications$/, (_, body, { actor }) => {
      const summary = normalizeSummary(body.summary ?? body);
      const ttl = body.ttlSeconds ?? 24 * 3600;
      if (!Number.isSafeInteger(ttl) || ttl <= 0 || ttl > 30 * 24 * 3600) throw new InputError('保留时间应为 1 秒到 30 天的整数秒。');
      const { publisherId, ...pub } = store.v2.publish(actor.id, summary, ttl);
      return { created: true, publication: pub };
    }, 201),
    v2('GET', /^\/api\/exchange\/v2\/publications$/, (_, _b, { query, actor }) => v2Search(store, query, actor)),
    v2('GET', /^\/api\/exchange\/v2\/my-publications$/, (_, _b, { actor }) => ({
      items: store.v2.mine(actor.id).map(({ publisherId, ...rest }) => rest),
    })),
    v2('PATCH', /^\/api\/exchange\/v2\/publications\/([0-9a-f-]{36})$/, (id, body, { actor }) => {
      const action = field(body.action, '操作', 20, { required: true });
      const payload = {};
      if (action === 'modify') payload.summary = normalizeSummary(body.summary ?? body);
      if (action === 'select' || action === 'decline') payload.inviteId = field(body.inviteId, '邀请编号', 64, { required: true });
      const result = store.v2.update(id, actor.id, action, payload);
      if (result.error) throw new InputError(...v2Errors[result.error]);
      const { publisherId, ...pub } = result.publication;
      return { publication: pub, ...(result.selectedInvite ? { selectedInvite: result.selectedInvite } : {}) };
    }),
    v2('POST', /^\/api\/exchange\/v2\/invites$/, (_, body, { actor }) => {
      const publicationId = field(body.publicationId, '发布编号', 64, { required: true });
      const cardInput = body.replyChannel != null && body.card && typeof body.card === 'object' && !Array.isArray(body.card)
        ? { ...body.card, replyChannel: body.card.replyChannel ?? body.replyChannel }
        : body.card;
      const card = normalizeContactCard(cardInput);
      const message = field(body.message, '来意', 500);
      const result = store.v2.invite(publicationId, actor.id, card, message);
      if (result.error) throw new InputError(...(v2Errors[result.error] ?? ['邀请失败。', 409]));
      return result;
    }, (result) => result.created ? 201 : 200),
    v2('PATCH', /^\/api\/exchange\/v2\/publications\/([0-9a-f-]{36})\/conversation$/, (id, body, { actor }) => {
      const signal = normalizeConversationSignal(body);
      const result = store.v2.conversationSignal(id, actor.id, signal);
      if (result.error) throw new InputError(...(v2Errors[result.error] ?? ['信号更新失败。', 409]));
      return result;
    }),
    v2('GET', /^\/api\/exchange\/v2\/inbox$/, (_, _b, { actor }) => {
      const inbox = store.v2.inbox(actor.id);
      inbox.myPublications = inbox.myPublications.map(({ publisherId, ...rest }) => rest);
      return inbox;
    }),
  ]);
}
