import { randomInt, randomUUID } from 'node:crypto';
import { InputError, uuidPattern } from '@wifree/shared/validation.js';
import { hangzhouRules } from './rules.js';
import { normalizeQualification, qualificationView, reviewQualification } from './qualification.js';
import { recognizeQualificationDoc } from './ocr.js';
import { areas, normalizeRequest, normalizeTrip, requestSummary, rideSummary, routeTitle, searchRequests, searchRides } from './publications.js';

// 本地独立 kind，通用个人条目接口不接受它。对外只使用 v2 services。
const kind = 'rides';
function requireStatus(item, ...allowed) {
  if (!allowed.includes(item.status)) throw new InputError('当前行程状态不允许此操作，已发布的价格和路线不可修改。', 409);
}

function view(item, detail = false) {
  const { locationRoomId, roomSource, travelRef, poolUrlSnapshot, ...fields } = item.details;
  const code = item.status === 'published' ? locationRoomId ?? null : null;
  return {
    id: item.id, status: item.status, ...fields, updatedAt: item.updatedAt,
    publicationId: item.lastPublicationId ?? null, poolActive: Boolean(item.publicationTaskId),
    ...(detail ? { locationRoomId: code, locationRoom: code ? { code, source: roomSource, protocol: 'rides-app' } : null } : {}),
  };
}

export function createRidesService({ store, clock = Date.now, env, currentPoolId, poolPluginFor, contacts, callModel }) {
  const settings = () => ({ enabled: store.appSetting('rides.enabled') === '1' });
  function requireEnabled() {
    if (!settings().enabled) throw new InputError('出行服务未开启，请先在设置中开启。', 403);
  }
  function get(id) {
    const item = store.personalItem(kind, id);
    if (!item) throw new InputError('行程不存在。', 404);
    return item;
  }
  function update(item, status, details = item.details) {
    return store.updatePersonal({ ...item, status, title: routeTitle(details), details, updatedAt: Math.max(clock(), item.updatedAt + 1) });
  }
  function pool(poolId, expectedUrl) {
    const plugin = poolId && poolPluginFor(poolId);
    if (!plugin) throw new InputError('请先连接行程所属的共享池。', 503);
    const url = plugin.listPools().pools.find((entry) => entry.id === poolId)?.url;
    if (expectedUrl && url !== expectedUrl) throw new InputError('原共享池地址已变更，请先恢复原池配置。', 409);
    return { plugin, url };
  }
  const originalPool = ({ details }) => pool(details.poolId, details.poolUrlSnapshot).plugin;

  function saveDraft(input, id) {
    requireEnabled();
    const item = id ? get(id) : null;
    if (item) requireStatus(item, 'draft');
    const now = clock();
    if (item && input.role == null) input = { ...input, role: item.details.role ?? 'driver' };
    const details = input.role === 'passenger'
      ? normalizeRequest(input, hangzhouRules(env), now)
      : normalizeTrip(input, hangzhouRules(env), now);
    if (item) return view(update(item, 'draft', details));
    return view(store.insertPersonal({
      id: randomUUID(), kind, category: 'travel.carpool', title: routeTitle(details), description: '',
      details, status: 'draft', createdAt: now, updatedAt: now,
    }));
  }

  function prepare(item) {
    requireStatus(item, 'draft');
    const rules = hangzhouRules(env);
    const now = clock();
    if (item.details.role === 'passenger') {
      const trip = normalizeRequest(item.details, rules, now);
      const details = { ...trip, rules, ruleVersion: rules.version, travelRef: randomUUID() };
      return { details, daily: null, summary: requestSummary(details, rules, now) };
    }
    const trip = normalizeTrip(item.details, rules, now);
    const details = { ...trip, rules, ruleVersion: rules.version, travelRef: randomUUID() };
    return { details, daily: null, summary: rideSummary(details, rules, now) };
  }

  function bind(item, publicationId) {
    const published = store.finishPersonalPublication(item, 'published', clock(), publicationId, item.details.poolId);
    if (!published) throw new InputError('行程已变动，请重新核对池中发布。', 409);
    return published;
  }

  // 响应丢失或进程中断时，按原池随机引用找回发布，避免直接重发。
  async function recover(item) {
    const mine = await originalPool(item).myPublications();
    const found = mine.items.find((pub) => pub.summary.extensions?.travelRef === item.details.travelRef);
    if (found) return bind(item, found.id);
    const { rules, ruleVersion, poolId, poolUrlSnapshot, travelRef, ...draft } = item.details;
    return update(item, 'draft', draft);
  }

  async function publish(id, confirmation = {}) {
    requireEnabled();
    if (get(id).details.role !== 'passenger') requireDriverQualified();
    let item = get(id);
    if (item.status === 'publishing') item = await recover(item);
    if (item.status === 'published') return view(item);
    const poolId = currentPoolId();
    const { plugin, url } = pool(poolId);
    // 单个 SQLite 事务落发布中状态。网络调用期间不持有数据库写锁。
    const { pending, summary } = store.transaction(() => {
      const current = get(id);
      const { details, summary } = prepare(current);
      if ((confirmation.updatedAt != null && confirmation.updatedAt !== current.updatedAt)
        || (confirmation.ruleVersion && confirmation.ruleVersion !== details.ruleVersion)
        || (confirmation.poolId && confirmation.poolId !== poolId)) {
        throw new InputError('行程、规则或当前池已变化，请重新预览。', 409);
      }
      return { pending: update(current, 'publishing', { ...details, poolId, poolUrlSnapshot: url }), summary };
    });
    let result;
    try {
      result = await plugin.publish({ summary, trackDesired: false,
        ttlSeconds: Math.min(30 * 86400, Math.ceil((summary.timeWindow.endsAt - clock()) / 1000)) });
      if (!uuidPattern.test(result.publicationId)) throw new InputError('未收到有效发布编号，请核对原池。', 502);
    } catch (error) {
      // 明确拒绝则释放预占。连接中断不能确定是否已发布，保留引用供重试核对。
      if (error.status >= 400 && error.status < 500) update(pending, 'draft', item.details);
      throw error;
    }
    return view(bind(pending, result.publicationId));
  }

  async function close(item, status) {
    if (item.status === 'publishing') item = await recover(item);
    if (item.status === status) return view(item);
    if (item.status === 'draft' && status === 'cancelled') return view(update(item, status));
    requireStatus(item, 'published');
    if (item.publicationTaskId) {
      const publicationId = item.publicationTaskId;
      await originalPool(item).myPublications({ action: status === 'completed' ? 'complete' : 'withdraw', publicationId });
      store.closePersonalPublication({ localItemId: item.id, poolId: item.details.poolId, publicationId,
        statusAfterClose: status, now: clock() });
    }
    const { locationRoomId, roomSource, ...details } = item.details;
    return view(update(get(item.id), status, details));
  }

  async function saveSettings({ enabled }) {
    if (typeof enabled !== 'boolean') throw new InputError('请选择是否开启出行服务。');
    store.saveAppSetting('rides.enabled', enabled ? '1' : '0');
    if (enabled) return settings();
    // 关闭不会删除历史，也不会把已选定的约定静默取消。原池离线可再次请求关闭重试。
    let selected = 0;
    let pending = 0;
    const snapshots = new Map();
    for (let item of store.personalItems(kind)) {
      try {
        if (item.status === 'publishing') item = await recover(item);
        if (item.status !== 'published' || !item.publicationTaskId) continue;
        const { poolId } = item.details;
        if (!snapshots.has(poolId)) snapshots.set(poolId, await originalPool(item).myPublications());
        const pub = snapshots.get(poolId).items.find((entry) => entry.id === item.publicationTaskId);
        if (pub?.status === 'locked') selected++;
        else if (pub?.status === 'open') await close(item, 'cancelled');
      } catch { pending++; }
    }
    return { enabled, selected, pending };
  }

  async function search(filters) {
    requireEnabled();
    const poolId = currentPoolId();
    const result = await searchRides(pool(poolId).plugin, filters, clock());
    return { ...result, poolId };
  }

  async function invite({ publicationId, poolId, seatCount, cursor, origin, destination, from, to, amountCents }) {
    requireEnabled();
    if (poolId !== currentPoolId()) throw new InputError('当前池已切换，请重新搜索。', 409);
    const { plugin } = pool(poolId);
    const result = await searchRides(plugin, { seatCount, cursor, origin, destination, from, to }, clock());
    const ride = result.items.find((entry) => entry.publicationId === publicationId);
    if (!ride || ride.amountCents !== amountCents) throw new InputError('行程、座位或一口价已变化，请重新搜索。', 409);
    // v2 联系卡必须有联系渠道。网站会提前公开，故只用选定后可见的邮箱或智能体。
    const contact = contacts().find((entry) => ['email', 'agent'].includes(entry.type));
    if (!contact) throw new InputError('请先在「我的」填写联系邮箱或启用智能体地址。');
    const { invite, created } = await plugin.invite({ publicationId, replyChannel: null,
      card: { name: '顺风车乘客（' + (seatCount ?? 1) + ' 人）', profileUrl: null, contacts: [contact] } });
    return { created, inviteId: invite.id, status: invite.status };
  }

  async function searchPassengerRequests(filters) {
    requireEnabled();
    const poolId = currentPoolId();
    const result = await searchRequests(pool(poolId).plugin, filters, clock());
    return { ...result, poolId };
  }

  async function inviteRequest({ publicationId, poolId, seatCount, cursor, origin, destination, from, to }) {
    requireEnabled();
    requireDriverQualified();
    if (poolId !== currentPoolId()) throw new InputError('当前池已切换，请重新搜索。', 409);
    const { plugin } = pool(poolId);
    const result = await searchRequests(plugin, { seatCount: seatCount ?? 6, cursor, origin, destination, from, to }, clock());
    const request = result.items.find((entry) => entry.publicationId === publicationId);
    if (!request) throw new InputError('乘客需求已变化，请重新搜索。', 409);
    const contact = contacts().find((entry) => ['email', 'agent'].includes(entry.type));
    if (!contact) throw new InputError('请先在「我的」填写联系邮箱或启用智能体地址。');
    const { invite, created } = await plugin.invite({ publicationId, replyChannel: null,
      card: { name: '顺风车司机（可载 ' + (seatCount ?? request.seatCount) + ' 人）', profileUrl: null, contacts: [contact] } });
    return { created, inviteId: invite.id, status: invite.status };
  }

  async function room(id, { locationRoomId }) {
    requireEnabled();
    const item = get(id);
    requireStatus(item, 'published');
    if (locationRoomId !== undefined && (typeof locationRoomId !== 'string' || !/^\d{6}$/.test(locationRoomId))) {
      throw new InputError('请输入 6 位数字加入码。');
    }
    const inbox = await originalPool(item).inbox();
    const selected = inbox.receivedInvites.find((entry) => entry.publicationId === item.publicationTaskId && entry.status === 'selected');
    const locked = inbox.myPublications.find((pub) => pub.id === item.publicationTaskId && pub.status === 'locked');
    if (!selected || !locked) throw new InputError('请先在行程所属池的消息中选定乘客。', 409);
    // 4188 rides-app 的 POST /api/rooms/join 使用 {code}。这里只预留或绑定加入码，
    // 不向 App 建房，不获取身份会话，也不采集或订阅位置。
    if (locationRoomId === undefined && item.details.locationRoomId) return view(item, true);
    return view(update(item, item.status, { ...item.details, inviteId: selected.id,
      locationRoomId: locationRoomId ?? String(randomInt(100000, 1000000)), roomSource: locationRoomId ? 'bound' : 'local',
    }), true);
  }

  // 司机资质：加密存 app_settings，摘要永不进池。过期即下线（发布/接单拦截）。
  function loadQualification() {
    const raw = store.appSetting('rides.driverQualification');
    if (!raw) return {};
    try { return JSON.parse(store.decryptSecret(raw)); } catch { return {}; }
  }
  function saveQualification(data) {
    store.saveAppSetting('rides.driverQualification', store.encryptSecret(JSON.stringify(data)));
    return qualificationView(data, clock());
  }
  function requireDriverQualified() {
    const view = qualificationView(loadQualification(), clock());
    if (!view.carpoolReady) {
      throw new InputError('顺风车司机资质未通过，不能发布行程或接单。缺：' + view.missingCarpool.join('、')
        + '。请到「我的 → 司机信息」或出行司机面板「司机资质认证」录入车辆/驾驶证/行驶证/保险并等待审核。', 403);
    }
    return view;
  }

  // 同一工作站串行化异步写操作，防止切换开关、取消和发布回执相互覆盖。
  let tail = Promise.resolve();
  function serial(action) {
    return (...args) => {
      const result = tail.then(() => action(...args));
      tail = result.catch(() => {});
      return result;
    };
  }
  return {
    settings, saveSettings: serial(saveSettings),
    ownsPublication(id) { return store.findPersonalPublication(id, currentPoolId())?.kind === kind; },
    rules() { requireEnabled(); return { ...hangzhouRules(env), areas }; },
    list(role) {
      requireEnabled();
      return store.personalItems(kind)
        .filter((item) => !role || (item.details.role ?? 'driver') === role)
        .map((item) => view(item));
    },
    detail(id) { requireEnabled(); return view(get(id), true); },
    saveDraft,
    remove(id) {
      requireEnabled();
      requireStatus(get(id), 'draft', 'cancelled');
      store.deletePersonal(kind, id);
      return { ok: true };
    },
    preview(id) {
      requireEnabled();
      const item = get(id);
      const { daily, summary, details } = prepare(item);
      return { daily, summary, rules: details.rules, maxAmountCents: details.maxAmountCents ?? null,
        confirmation: { updatedAt: item.updatedAt, ruleVersion: details.ruleVersion, poolId: currentPoolId() } };
    },
    qualification() { requireEnabled(); return qualificationView(loadQualification(), clock()); },
    saveQualification(input) {
      requireEnabled();
      return saveQualification(normalizeQualification(input, loadQualification(), clock()));
    },
    async recognizeQualification(input) {
      requireEnabled();
      return recognizeQualificationDoc(input, { callModel, env });
    },
    reviewQualification(input) {
      requireEnabled();
      return saveQualification(reviewQualification(loadQualification(), input, clock()));
    },
    // 助手代填：把口语要素整理成表单卡片；要素齐全先建草稿，缺项留给弹窗补。
    formDraft(input = {}) {
      requireEnabled();
      const role = input.role === 'passenger' ? 'passenger' : 'driver';
      const districtOf = (value, text) => {
        const found = areas.find((a) => a.regionCode === String(value ?? '')
          || (text && String(text).includes(a.label.replace(/[区县市]$/u, ''))));
        return found ?? null;
      };
      const endpoint = (raw, text) => {
        const obj = raw && typeof raw === 'object' ? raw : {};
        const addressText = String(obj.addressText ?? text ?? '').trim().slice(0, 200);
        const district = districtOf(obj.regionCode, addressText);
        return { regionCode: district?.regionCode ?? '', districtLabel: district?.label ?? '',
          addressText, ...(obj.lat != null && obj.lng != null ? { lat: obj.lat, lng: obj.lng, crs: obj.crs ?? 'gcj02' } : {}) };
      };
      const origin = endpoint(input.origin, input.originText);
      const destination = endpoint(input.destination, input.destinationText);
      const startsAt = Number.isFinite(input.startsAt) ? input.startsAt
        : (input.startsAtText ? Date.parse(String(input.startsAtText).replace(' ', 'T') + (String(input.startsAtText).includes('+') ? '' : '+08:00')) : NaN);
      const seatCount = Number.isInteger(input.seatCount) ? input.seatCount : (role === 'driver' ? 3 : 1);
      const distanceMeters = Number.isInteger(input.distanceMeters) ? input.distanceMeters
        : (Number(input.distanceKm) > 0 ? Math.round(Number(input.distanceKm) * 1000) : null);
      const amountCents = Number.isInteger(input.amountCents) ? input.amountCents
        : (Number(input.amountYuan) >= 0 && input.amountYuan != null ? Math.round(Number(input.amountYuan) * 100)
        : (distanceMeters && Number.isInteger(input.centsPerKm) ? Math.floor(distanceMeters * input.centsPerKm / 1000) : null));
      const fields = { role, origin, destination, startsAt: Number.isFinite(startsAt) ? startsAt : null,
        endsAt: Number.isFinite(startsAt) ? startsAt + 3600000 : null, seatCount, distanceMeters, amountCents };
      const missing = [];
      if (!origin.regionCode) missing.push('出发区域');
      if (!destination.regionCode) missing.push('到达区域');
      if (!fields.startsAt || fields.startsAt < clock()) missing.push('出发时间');
      if (role === 'driver' && amountCents == null) missing.push('一口价');
      let draft = null;
      if (!missing.length) {
        try { draft = saveDraft({ role, origin, destination, startsAt: fields.startsAt, endsAt: fields.endsAt,
          seatCount, distanceMeters, amountCents: amountCents ?? 0 }); } catch { draft = null; }
      }
      return { formCard: { type: 'ride-form', draftId: draft?.id ?? null, fields, missing },
        message: '已代填顺风车表单，弹窗核对后一键发布。' + (missing.length ? '还缺：' + missing.join('、') + '，请在弹窗补齐。' : '') };
    },
    publish: serial(publish), search, invite: serial(invite), searchRequests: searchPassengerRequests, inviteRequest: serial(inviteRequest), room: serial(room),
    transition: serial((id, status) => {
      requireEnabled();
      if (!['cancelled', 'completed'].includes(status)) throw new InputError('请选择取消或完成行程。');
      return close(get(id), status);
    }),
  };
}
