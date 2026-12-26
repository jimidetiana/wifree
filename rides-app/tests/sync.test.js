import assert from 'node:assert/strict';
import test from 'node:test';
import { cachedData, formatSyncTime, loadSyncCache, mergeSyncResults, sanitizeSource, syncAll, syncSummary, SYNC_SOURCES } from '../public/sync.js';
import { validateStationRequest } from '../server.js';

const memStorage = () => {
  const map = new Map();
  return { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), map };
};

test('sync sources cover all domains and proxy allowlist permits them', () => {
  const base = { station: 'http://127.0.0.1:4185', key: 'secret-key-123', method: 'GET' };
  for (const [, , path] of SYNC_SOURCES) {
    assert.equal(validateStationRequest({ ...base, path }).pathname, path);
  }
  // 写操作回工作站
  assert.equal(validateStationRequest({ ...base, method: 'POST', path: '/api/memories', payload: { content: 'x' } }).method, 'POST');
  assert.equal(validateStationRequest({ ...base, method: 'DELETE', path: '/api/memories/abc-1' }).method, 'DELETE');
  assert.equal(validateStationRequest({ ...base, method: 'PATCH', path: '/api/shop/orders/abc-1', payload: {} }).method, 'PATCH');
  assert.throws(() => validateStationRequest({ ...base, path: '/api/providers' }), /允许范围/);
});

test('merge keeps old cache on per-source failure and counts changes', () => {
  const cache = { station: 's', syncedAt: 1, sources: { profile: { data: { name: '旧' }, at: 1, error: null } } };
  const { cache: next, ok, failed, changed } = mergeSyncResults(cache, [
    { key: 'profile', error: new Error('离线') },
    { key: 'needs', data: [{ title: '借帐篷' }] },
  ], 2000);
  assert.equal(ok, 1); assert.equal(failed, 1); assert.equal(changed, 1);
  assert.equal(cachedData(next, 'profile').name, '旧');
  assert.equal(next.sources.profile.error, '离线');
  assert.equal(next.syncedAt, 2000);
});

test('state sanitized before caching: no provider config or keys', () => {
  const clean = sanitizeSource('state', {
    providers: [{ id: 'p1', name: 'DeepSeek', apiKey: 'sk-secret', baseUrl: 'x', hasKey: true }],
    agents: [{ id: 'a1', name: '助手', providerId: 'p1', prompt: 'secret prompt' }],
    settings: { hasUrl: true }, unread: 2,
  });
  assert.equal(JSON.stringify(clean).includes('sk-secret'), false);
  assert.equal(clean.providers[0].hasKey, true);
  assert.equal(clean.agents[0].name, '助手');
});

test('syncAll pulls all sources, persists cache, station switch invalidates', async () => {
  const storage = memStorage();
  const settings = { station: 'http://127.0.0.1:4185', key: 'secret-key-123' };
  const request = async (_s, _m, path) => {
    if (path === '/api/profile') return { name: '张三', region: '杭州市临平区' };
    if (path === '/api/videos') throw new Error('工作站请求失败（500）');
    return [];
  };
  const { cache, ok, failed } = await syncAll(settings, { storage, request, now: () => 5000 });
  assert.equal(ok, SYNC_SOURCES.length - 1);
  assert.equal(failed, 1);
  assert.equal(cachedData(cache, 'profile').name, '张三');
  assert.equal(syncSummary(cache).withData, SYNC_SOURCES.length - 1);
  assert.equal(loadSyncCache(storage, settings.station).syncedAt, 5000);
  assert.equal(loadSyncCache(storage, 'http://other:4185').syncedAt, null);
  // 增量刷新子集
  const again = await syncAll(settings, { storage, keys: ['profile'], request, now: () => 6000 });
  assert.equal(again.ok, 1);
  assert.equal(again.cache.syncedAt, 6000);
});

test('formatSyncTime', () => {
  assert.equal(formatSyncTime(null), '尚未同步');
  assert.equal(formatSyncTime(1000, 2000), '刚刚同步');
  assert.equal(formatSyncTime(1000, 1000 + 5 * 60_000), '5 分钟前同步');
});
