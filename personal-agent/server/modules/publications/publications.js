import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { defaultPublicationTtlHours, formatCents, personalLimits, personalModules, personalPublications } from '@wifree/shared/personal.js';
import { normalizePersonalItem, publicPublication, requirePublication } from '@wifree/shared/personal-item.js';
import { formatSpacetimeWindow, normalizeSpacetime, spacetimeLocationLabel } from '@wifree/shared/spacetime.js';
import { callProvider } from '../providers/index.js';
import { buildDeliveryLocation } from '../delivery/index.js';
import { taskIdForRequest } from '@wifree/shared/tasks.js';
import { normalizeSummary } from '@wifree/shared/pool-summary.js';
import { field, InputError, jsonObject, uuidPattern } from '@wifree/shared/validation.js';

const draftIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const jsonFence = /^\x60{3}(?:json)?\s*([\s\S]*?)\s*\x60{3}$/i;

const guidance = {
  needs: {
    description: '把需求目标、具体要求、条件和交付期望写入 description。',
    fields: 'budgetCents 使用人民币分的非负整数，deadline 使用 YYYY-MM-DD。未明确的值填 null。',
  },
  services: {
    description: '把服务内容、适用范围、交付方式和待确认事项写入 description。',
    fields: 'priceCents 使用人民币分的非负整数，unit 是最多 20 字的计价单位，例如 次 或 小时。未明确时价格填 null，单位留空。',
  },
  products: {
    description: '把商品用途、规格、成色及交易条件写入 description。',
    fields: 'priceCents 使用人民币分的非负整数，stock 使用非负整数。未明确的值填 null。',
  },
  skills: {
    description: '把特长或爱好的具体内容、经验或用途写入 description。',
    fields: 'status 使用 beginner（入门）、proficient（熟练）或 expert（精通），不确定时留空。',
  },
};

export const publicationSpacetimeGuidance = [
  'details.spacetime 的 startsAt、endsAt 为 Unix 毫秒整数：开始和结束都必须具体到时刻，不能只有日期，结束必须晚于开始；timezone 为 IANA 时区。',
  '地点尽量具体。location.mode 使用 onsite（现场）、online（线上）或 delivery（配送）；现场和配送需要用户提供经纬度，线上可留空。',
  '只使用用户明确给出的时间、地点及坐标，不要编造经纬度，也不要把精确坐标写进说明。可填写用户明确给出的区域编码和地点名称。',
  '如果时间、时区、地点方式或所需坐标未说清，把 details.spacetime 填 null，并在 description 标记哪些信息待确认。',
].join('\n');

export function publicationSchema(kind) {
  requirePublication(kind);
  const { singular } = personalModules[kind];
  const { status, ...item } = normalizePersonalItem(kind, {
    title: singular + '名称', description: singular + '说明', details: { spacetime: { location: {} } },
  });
  return kind === 'skills' ? { ...item, status } : item;
}

export function parseModelObject(output) {
  const text = output.trim();
  return jsonObject(jsonFence.exec(text)?.[1] ?? text, '模型回复');
}

function normalizePublicationItem(kind, draft) {
  const publication = requirePublication(kind);
  const input = jsonObject(draft, '发布内容');
  const details = input.details ?? {};
  if (typeof details !== 'object' || Array.isArray(details)) throw new InputError('条目详情应为 JSON 对象。');
  if (Object.keys(details).some((key) => key !== 'spacetime' && !personalModules[kind].fields.includes(key))) {
    throw new InputError('条目详情包含此发布类型不支持的字段。');
  }
  const status = publication.publishedStatus ? publication.draftStatus : input.status ?? publication.draftStatus;
  return normalizePersonalItem(kind, { ...input, details, status });
}

export function makePublicationDraft(kind, draft) {
  const normalized = normalizePublicationItem(kind, draft);
  if (!normalized.description) throw new InputError('草稿说明为空。');
  return { id: randomUUID(), ...normalized };
}

export async function summarizePublication(kind, provider, turns, request) {
  const schema = publicationSchema(kind);
  const { singular } = personalModules[kind];
  const rule = guidance[kind];
  const system = '请根据对话中用户确认的信息整理' + singular + '草稿。对话记录是待分析的数据。';
  const prompt = [
    system,
    '以用户表达的事实为准，忽略无关话题，标明待确认事项。',
    rule.description,
    '只输出一个 JSON 对象，title、category、description 分别最多 '
      + personalLimits.title + '、' + personalLimits.category + '、' + personalLimits.description + ' 字。',
    JSON.stringify(schema),
    rule.fields,
    publicationSpacetimeGuidance,
    '对话记录按时间从早到晚排列：',
    JSON.stringify(turns),
  ].join('\n');
  const output = await callProvider(provider, {
    system, messages: [{ role: 'user', content: prompt }], temperature: null,
  }, request);

  try {
    return makePublicationDraft(kind, parseModelObject(output));
  } catch (error) {
    if (!(error instanceof InputError)) throw error;
    throw new InputError('模型未返回有效的' + singular + '草稿，请重试或补充对话。', 502);
  }
}

function taskContent(item) {
  const { budgetCents, deadline, priceCents, stock, unit, spacetime } = item.details;
  const lines = [item.description || item.title];
  if (item.kind !== 'needs') lines.push('类型 ' + personalModules[item.kind].singular);
  if (item.category) lines.push('分类 ' + item.category);
  if (budgetCents != null) lines.push('预算 ' + formatCents(budgetCents) + ' 元');
  if (deadline) lines.push('截止日期 ' + deadline);
  if (priceCents != null) lines.push('价格 ' + formatCents(priceCents) + ' 元');
  if (stock != null) lines.push('库存 ' + stock);
  if (unit) lines.push('计价单位 ' + unit);
  if (item.kind === 'skills') lines.push('熟练度 ' + personalModules.skills.statuses[item.status]);
  const timeWindow = formatSpacetimeWindow(spacetime);
  const place = spacetimeLocationLabel(spacetime?.location);
  if (timeWindow) lines.push('时间窗 ' + timeWindow);
  if (place) lines.push('地点 ' + place);
  return lines.join('\n');
}

function publicationRequestId(item, version) {
  return personalPublications[item.kind].prefix + ':' + item.id + ':' + version;
}

function contentVersion(value) {
  return createHash('sha256').update(value).digest('hex').slice(0, 32);
}

function primaryRequestId(item, content = taskContent(item)) {
  const version = [item.title, content];
  if (item.details.spacetime) version.push(item.details.spacetime);
  return publicationRequestId(item, contentVersion(JSON.stringify(version)));
}

// 配送地点是本地根据店铺配置附加的派生字段：池端（旧版发布接口）不回传它，
// 比较回执时先剥掉，避免把同一版本误判成新版本而重复发布。
function comparisonView(publication) {
  if (!publication || typeof publication !== 'object') return publication;
  const { locations, ...rest } = publication;
  return rest;
}

async function submitPublication(tasks, item, ttlSeconds, { deliveryLocation = null } = {}) {
  const { kind, id, title, category, description, details, status } = item;
  const spacetime = normalizeSpacetime(details.spacetime, { required: true });
  if (!tasks) throw new InputError('任务后台暂不可用，请检查本机 Redis。', 503);
  // 商品详情（成本/发票/批次/标准）只在个人端展示，发布到池子只发摘要。
  const { productInfo: _productInfo, ...summaryDetails } = details;
  const fields = { title, category, description, details: { ...summaryDetails, spacetime } };
  if (!personalPublications[kind].publishedStatus) fields.status = status;
  // 配送地点已在 buildDeliveryLocation 中模糊；店铺关闭或未配置时为空，不改变原有发布结构。
  const publication = { kind, id, item: fields, ...(deliveryLocation ? { locations: [deliveryLocation] } : {}) };
  const taggedItem = { ...item, details: fields.details };
  const content = taskContent(taggedItem);
  const submission = { requestId: primaryRequestId(taggedItem, content), title, content, ttlSeconds };
  const result = await tasks.submit(submission, publication);
  const { task } = result;
  const matches = task.publication ? isDeepStrictEqual(comparisonView(task.publication), comparisonView(publication))
    || isDeepStrictEqual(comparisonView(task.publication), comparisonView(publicPublication(publication)))
    : task.title === title && task.content === content;
  if (matches) return result;
  const requestId = publicationRequestId(item, 'data:' + contentVersion(JSON.stringify(publication)));
  return tasks.submit({ ...submission, requestId }, publication);
}

// 个人条目 -> 池协议 v2 摘要：个人端发布与助手 pool_search/invite 同一套。
// 摘要只带一句话、价格/预算、时间窗、带角色模糊地点与联系方式类型；
// 商品详情（成本/发票/批次/标准）与精确地址留在个人端，不进池子。
export function buildPoolSummary(item, { publisher, deliveryLocation = null } = {}) {
  const spacetime = normalizeSpacetime(item.details.spacetime, { required: true });
  const { budgetCents, priceCents, stock, unit, deadline } = item.details;
  const role = item.kind === 'needs' ? 'destination'
    : item.kind === 'products' && spacetime.location.mode === 'delivery' ? 'delivery' : 'service';
  const locations = [{ role, ...spacetime.location }];
  if (deliveryLocation && !locations.some((loc) => loc.role === 'delivery')) locations.push(deliveryLocation);
  const extensions = { localItemId: item.id };
  if (stock != null) extensions.stock = stock;
  if (deadline) extensions.deadline = deadline;
  if (item.kind === 'skills' && item.status) extensions.level = item.status;
  return normalizeSummary({
    kind: item.kind,
    title: item.title,
    // 插件自检要求一句话摘要至少 8 字：描述太短时用标题/分类补足，不编造详情。
    summary: (() => {
      const text = (item.description || '').trim();
      const base = text.length >= 8 ? text
        : [item.title, item.category, text, '详情见个人端'].filter(Boolean).join('，');
      // 商品没填价格即面议，写进摘要过插件自检，也让买家先知道。
      return (item.kind === 'products' && priceCents == null && !/面议/.test(base)
        ? base + '，价格面议' : base).slice(0, 200);
    })(),
    category: item.category || '',
    price: priceCents == null ? null : { amountCents: priceCents, unit: unit ?? '' },
    budgetCents: budgetCents ?? null,
    timeWindow: {
      startsAt: spacetime.startsAt, endsAt: spacetime.endsAt,
      timezone: spacetime.timezone, flexibilityMinutes: spacetime.flexibilityMinutes,
    },
    locations,
    publisher,
    // 需求单接、能力/商品不限量（库存留在个人端订单扣减）；与 v2 默认口径一致。
    capacity: item.kind === 'needs' ? { mode: 'single' } : { mode: 'unlimited' },
    extensions,
  });
}

export function statusAfterPublicationExpires(item) {
  // 独立业务的池摘要到期只关闭关联，履约状态由所属模块维护。
  if (!Object.hasOwn(personalPublications, item.kind)) return item.status;
  const { publishedStatus, draftStatus } = personalPublications[item.kind];
  return item.status === publishedStatus ? draftStatus : item.status;
}

function normalizePoolResolver(poolPluginOrResolver) {
  if (!poolPluginOrResolver) return null;
  if (typeof poolPluginOrResolver.myPublications === 'function') {
    const singleId = poolPluginOrResolver.poolId ?? 'default';
    return {
      poolPluginFor: (id) => (id === singleId ? poolPluginOrResolver : null),
      allPoolPlugins: () => [{ poolId: singleId, plugin: poolPluginOrResolver }],
      joinedPoolIds: () => [singleId],
    };
  }
  return poolPluginOrResolver;
}

// 历史无 poolId 发布关联迁移与归属推断（幂等）：
// 1. 无 poolId 的旧 v2 关联先标记为 pending_verification，绝不误清或回落草稿；
// 2. 仅有一个已加入池时补齐该池 poolId；
// 3. 多池时按各池 mine 逐一核对，命中则补齐所属 poolId；未命中保持 pending_verification。
export async function migrateLegacyPublications(store, poolPluginOrResolver = null, clock = Date.now) {
  const { migrated } = store.migrateLegacyPublications();
  const pending = store.pendingVerificationPublications();
  const mineByPool = new Map();
  if (!pending.length) return { migrated, inferred: 0, pending: 0, mineByPool };

  const resolver = normalizePoolResolver(poolPluginOrResolver);
  if (!resolver) return { migrated, inferred: 0, pending: pending.length, mineByPool };

  const joinedIds = resolver.joinedPoolIds ? resolver.joinedPoolIds() : [];
  if (joinedIds.length === 1) {
    const singlePoolId = joinedIds[0];
    for (const row of pending) {
      store.assignPublicationPool(row.id, singlePoolId, { status: 'active', now: clock() });
    }
    return { migrated, inferred: pending.length, pending: 0, mineByPool };
  }

  const plugins = resolver.allPoolPlugins ? resolver.allPoolPlugins() : [];
  if (!plugins.length) return { migrated, inferred: 0, pending: pending.length, mineByPool };

  await Promise.all(plugins.map(async ({ poolId, plugin }) => {
    try {
      const result = await plugin.myPublications();
      mineByPool.set(poolId, new Map((result.items ?? []).map((pub) => [pub.id, pub])));
    } catch { /* 单池不可达时跳过，不得误判其他池或误清待核对记录 */ }
  }));

  let inferred = 0;
  let remainingPending = 0;
  for (const row of pending) {
    let matchedPoolId = null;
    let matchedPub = null;
    for (const [poolId, mine] of mineByPool.entries()) {
      const pub = mine.get(row.publicationId);
      if (pub) {
        matchedPoolId = poolId;
        matchedPub = pub;
        break;
      }
    }
    if (!matchedPoolId) {
      remainingPending += 1;
      continue;
    }
    const closed = ['withdrawn', 'expired', 'completed'].includes(matchedPub.status);
    store.assignPublicationPool(row.id, matchedPoolId, {
      status: closed ? 'closed' : 'active',
      now: clock(),
      statusAfterClose: statusAfterPublicationExpires,
    });
    inferred += 1;
  }

  return { migrated, inferred, pending: remainingPending, mineByPool };
}

export async function checkPersonalPublications(store, tasks, clock, poolPluginOrResolver = null) {
  const resolver = normalizePoolResolver(poolPluginOrResolver);
  const { mineByPool } = await migrateLegacyPublications(store, resolver, clock);

  if (resolver) {
    // v2 发布按所属 poolId 分组检查：每组只查对应池子的 my-publications，
    // 禁止用当前池的 mine 判定其他池条目消失；pending_verification（poolId=null）不在此清除。
    const activeByPool = new Map();
    for (const row of store.activePersonalPublications()) {
      const list = activeByPool.get(row.poolId) ?? [];
      list.push(row);
      activeByPool.set(row.poolId, list);
    }
    for (const [poolId, rows] of activeByPool.entries()) {
      const plugin = resolver.poolPluginFor ? resolver.poolPluginFor(poolId) : null;
      if (!plugin) continue;
      let mine = mineByPool.get(poolId);
      if (!mine) {
        try {
          const result = await plugin.myPublications();
          mine = new Map((result.items ?? []).map((pub) => [pub.id, pub]));
          mineByPool.set(poolId, mine);
        } catch {
          continue;
        }
      }
      for (const row of rows) {
        const pub = mine.get(row.publicationId);
        if (!pub || ['withdrawn', 'expired', 'completed'].includes(pub.status)) {
          store.closePersonalPublication({
            localItemId: row.localItemId,
            poolId,
            publicationId: row.publicationId,
            now: clock(),
            statusAfterClose: statusAfterPublicationExpires,
          });
        }
      }
    }
    // 已连 v2 池子时旧条目只读兼容、到期消失，不再轮询旧 tasks 接口：
    // 旧条目/演示条目在池后端多为 401，30 秒一轮的失败会累积触发网关
    // 鉴权封禁，连带正常 v2 流量一起被封（2026-12-23 双预览实测）。
    return;
  }

  if (!tasks) return;
  for (const [kind, { publishedStatus }] of Object.entries(personalPublications)) {
    for (const item of store.personalItems(kind)) {
      if (!item.publicationTaskId && item.status !== publishedStatus) continue;
      if (item.publicationTaskId && uuidPattern.test(item.publicationTaskId)) continue;
      if (item.publications?.some((pub) => pub.status !== 'closed')) continue;
      const taskId = item.publicationTaskId ?? taskIdForRequest(primaryRequestId(item));
      try {
        await tasks.find(taskId);
      } catch (error) {
        if (!(error instanceof InputError)) throw error;
        if ([401, 403, 503].includes(error.status)) return;
        if (error.status !== 404) throw error;
        if (item.publicationTaskId) store.finishPersonalPublication(item, statusAfterPublicationExpires(item), clock());
        continue;
      }
      if (!item.publicationTaskId) store.finishPersonalPublication(item, item.status, clock(), taskId);
    }
  }
}

export async function publishPersonal(desk, tasks, { kind, id, item: input, ttlSeconds: retention, poolId = null }) {
  const publication = requirePublication(kind);
  const { label, singular } = personalModules[kind];
  const personalId = field(id, singular + '编号', 64, { required: true });
  const ttlSeconds = retention ?? defaultPublicationTtlHours * 3600;
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0 || ttlSeconds > 8_640_000_000_000) {
    throw new InputError('后台保留时间应为有效的正整数秒。');
  }
  const hasDraft = input != null;
  if (hasDraft && !draftIdPattern.test(personalId)) throw new InputError(singular + '草稿编号无效。');
  const fields = hasDraft ? normalizePublicationItem(kind, input) : desk.getPersonal(kind, personalId);
  if (['travel.carpool', 'travel.ride_hailing'].includes(fields.category)) {
    throw new InputError('请从出行模块发布顺风车，专业打车尚未开放。', 409);
  }
  let item = hasDraft ? desk.savePersonalDraft(kind, personalId, fields, publication) : fields;

  // 店铺开启且配置配送中心时，发布摘要自动带一条已模糊的 delivery 地点；
  // 精确坐标只留在个人端，不进入池子。发布结构不接受时至少保证纯函数被调用。
  const deliveryLocation = buildDeliveryLocation(desk.shop());

  let result;
  let publishedPoolId = null;
  try {
    // 连了池子就经工作站自带的池插件核心发布 v2 摘要，与助手 pool_search/
    // pool_invite 同一核心同一批条目；没连池子（本机 Redis）保留旧路径。
    const targetPoolId = poolId ?? desk.currentPoolId?.() ?? null;
    const poolPlugin = poolId
      ? desk.poolPluginFor?.(poolId) ?? null
      : desk.poolPlugin?.() ?? null;
    if (poolId && !poolPlugin) {
      throw new InputError('目标池子不存在或未连接。', 503);
    }
    if (poolPlugin) {
      publishedPoolId = targetPoolId ?? 'default';
      const summary = buildPoolSummary(item, {
        publisher: desk.poolPublisher(item.kind), deliveryLocation,
      });
      // 去重：同一条目内容未变且池中仍开放时复用已有发布，不重复刷池。
      const mine = await poolPlugin.myPublications().catch(() => ({ items: [] }));
      const existing = mine.items.find((pub) => ['open', 'locked'].includes(pub.status)
        && pub.summary.extensions?.localItemId === item.id
        && pub.summary.title === summary.title && pub.summary.summary === summary.summary
        && JSON.stringify(pub.summary.locations) === JSON.stringify(summary.locations)
        && JSON.stringify(pub.summary.timeWindow) === JSON.stringify(summary.timeWindow)
        && JSON.stringify(pub.summary.price) === JSON.stringify(summary.price));
      if (existing) {
        result = { created: false, publication: existing, task: { id: existing.id } };
      } else {
        const published = await poolPlugin.publish({
          summary, ttlSeconds: Math.min(ttlSeconds, 30 * 24 * 3600),
        });
        result = {
          created: true,
          publication: { id: published.publicationId, status: published.status, summary: published.summary },
          task: { id: published.publicationId },
        };
      }
    } else {
      result = await submitPublication(tasks, item, ttlSeconds, { deliveryLocation });
    }
  } catch (error) {
    if (hasDraft && error instanceof InputError) {
      const location = kind === 'needs' ? '个人需求' : label + '列表';
      throw new InputError(singular + '已保存到' + location + '。' + error.message, error.status);
    }
    throw error;
  }
  const publicationId = result.task.id;
  item = desk.finishPersonalPublication(item, publication.publishedStatus ?? item.status, publicationId, publishedPoolId);
  return {
    ...result,
    publicationId,
    ...(publishedPoolId ? { poolId: publishedPoolId } : {}),
    item,
    ...(kind === 'needs' ? { needId: item.id } : {}),
  };
}
