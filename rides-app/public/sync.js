// App 全量同步：链接工作站后把各域数据拉到手机本地缓存，离线可看；
// 增量刷新逐源更新，单源失败保留旧缓存并记录错误。写操作仍回工作站执行。
import { stationConnected, stationRequest } from './services.js?v=23';

export const syncCacheKey = 'wifree.sync.v1';

export const SYNC_SOURCES = [
  ['profile', '个人信息', '/api/profile'],
  ['state', '设置摘要', '/api/state'],
  ['memories', '记忆', '/api/memories'],
  ['needs', '需求', '/api/personal/needs'],
  ['skills', '能力', '/api/personal/skills'],
  ['services', '服务', '/api/personal/services'],
  ['products', '商品', '/api/personal/products'],
  ['shop', '店铺', '/api/shop'],
  ['shopOrders', '店铺订单', '/api/shop/orders'],
  ['videos', '视频', '/api/videos'],
  ['videoPlatforms', '视频平台', '/api/videos/platforms'],
  ['pools', '池子', '/api/pools'],
  ['publicPage', '对外主页', '/api/public-page/settings'],
  ['publicConversations', '对外对话', '/api/public-page/conversations'],
  ['ridesTrips', '顺风车行程', '/api/rides/trips'],
  ['ridesSettings', '出行设置', '/api/rides/settings'],
  ['ridesRules', '出行规则', '/api/rides/rules'],
  ['addresses', '地址', '/api/addresses'],
  ['showcase', '展示页', '/api/showcase'],
  ['devPages', '开发页', '/api/dev-pages'],
  ['agentInbox', '智能体收件箱', '/api/agent-inbox'],
  ['chatHistory', '对话记录', '/api/chat/history'],
];

// 进缓存前脱敏：设置摘要只留名称/状态，任何密钥字段不落手机缓存。
export function sanitizeSource(key, data) {
  if (key !== 'state' || !data || typeof data !== 'object') return data;
  return {
    providers: (data.providers || []).map(p => ({ id: p.id, name: p.name, hasKey: Boolean(p.hasKey) })),
    agents: (data.agents || []).map(a => ({ id: a.id, name: a.name, providerId: a.providerId || null })),
    schedules: data.schedules || [],
    notifications: data.notifications || [],
    unread: data.unread || 0,
    settings: data.settings || {},
    personalCounts: data.personalCounts || {},
    ridesEnabled: Boolean(data.ridesEnabled),
    exchangeEnabled: Boolean(data.exchangeEnabled),
    currentPoolId: data.currentPoolId || null,
    profile: data.profile || null,
  };
}

export function emptyCache(station = '') {
  return { station, syncedAt: null, sources: {} };
}

export function loadSyncCache(storage, station = '') {
  try {
    const parsed = JSON.parse(storage.getItem(syncCacheKey));
    if (parsed && typeof parsed === 'object' && parsed.sources && typeof parsed.sources === 'object') {
      // 换了工作站就不用旧站缓存，避免串数据。
      if (station && parsed.station && parsed.station !== station) return emptyCache(station);
      return { station: parsed.station || station, syncedAt: parsed.syncedAt || null, sources: parsed.sources };
    }
  } catch { /* 缓存损坏回退空 */ }
  return emptyCache(station);
}

export function saveSyncCache(storage, cache) {
  try { storage.setItem(syncCacheKey, JSON.stringify(cache)); return true; }
  catch { return false; } // 配额满等：内存里仍可用
}

const fingerprint = data => {
  try { return JSON.stringify(data); } catch { return ''; }
};

// 逐源合并：成功源替换并标记 changed，失败源保留旧数据只记错误。
export function mergeSyncResults(cache, results, now = Date.now()) {
  const next = { station: cache.station, syncedAt: cache.syncedAt, sources: { ...cache.sources } };
  let ok = 0, failed = 0, changed = 0;
  for (const { key, data, error } of results) {
    const prev = next.sources[key];
    if (error) {
      failed++;
      next.sources[key] = { data: prev?.data ?? null, at: prev?.at ?? null, error: String(error.message || error) };
    } else {
      ok++;
      const clean = sanitizeSource(key, data);
      if (fingerprint(clean) !== fingerprint(prev?.data)) changed++;
      next.sources[key] = { data: clean, at: now, error: null };
    }
  }
  if (ok) next.syncedAt = now;
  return { cache: next, ok, failed, changed };
}

export function syncSummary(cache) {
  const entries = Object.entries(cache?.sources || {});
  const withData = entries.filter(([, v]) => v?.data != null).length;
  const errors = entries.filter(([, v]) => v?.error).map(([k]) => k);
  return { total: SYNC_SOURCES.length, withData, errors, syncedAt: cache?.syncedAt || null };
}

export function formatSyncTime(ts, now = Date.now()) {
  if (!ts) return '尚未同步';
  const diff = Math.max(0, now - ts);
  if (diff < 60_000) return '刚刚同步';
  if (diff < 3600_000) return Math.floor(diff / 60_000) + ' 分钟前同步';
  const d = new Date(ts);
  const pad = n => String(n).padStart(2, '0');
  return `上次同步 ${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function cachedData(cache, key) {
  return cache?.sources?.[key]?.data ?? null;
}

// 全量/增量同步：并行拉全部源（keys 指定时只拉子集做增量刷新）。
export async function syncAll(settings, { storage, keys, request = stationRequest, now = Date.now, onProgress } = {}) {
  if (!stationConnected(settings)) throw new Error('尚未链接工作站');
  const sources = keys?.length ? SYNC_SOURCES.filter(([k]) => keys.includes(k)) : SYNC_SOURCES;
  let cache = loadSyncCache(storage, settings.station);
  cache.station = settings.station;
  let done = 0;
  const results = await Promise.all(sources.map(async ([key, , path]) => {
    try {
      const data = await request(settings, 'GET', path);
      return { key, data };
    } catch (error) {
      return { key, error };
    } finally {
      onProgress?.(++done, sources.length);
    }
  }));
  const merged = mergeSyncResults(cache, results, now());
  saveSyncCache(storage, merged.cache);
  return merged;
}
