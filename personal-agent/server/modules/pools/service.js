// 池子与公开池目录服务：管理手动池子清单、健康探测、当前池切换，
// 以及公开池目录的配置、发现、注册与注销。密钥与管理令牌均只以密文存本机。
import { randomUUID } from 'node:crypto';
import { field, InputError } from '@wifree/shared/validation.js';
import {
  canonicalPoolUrl, fetchDirectoryPools, normalizeDirectoryUrl, normalizePoolUrl,
  parseDirectoryRegistrations, parsePools, poolKeyCipher, poolMetadata, poolTokenCipher,
  probePool as probePoolHealth, publicDirectoryRegistration, publicPool,
  registerPoolInDirectory, resolveDefaultDirectoryUrl, unregisterPoolInDirectory,
} from './pools.js';

const poolHealthTtlMs = 60_000;

export function createPoolsService({
  store,
  clock = Date.now,
  request = fetch,
  env = process.env,
  invalidatePoolPlugin = () => {},
}) {
  function storedCurrentPoolId() {
    return store.appSetting('currentPoolId') || null;
  }

  function pools() {
    return parsePools(store.appSetting('pools'));
  }

  function savePools(list) {
    store.saveAppSetting('pools', JSON.stringify(list));
  }

  function currentPool() {
    const id = storedCurrentPoolId();
    return id ? pools().find((pool) => pool.id === id) ?? null : null;
  }

  function directoryRegistrations() {
    return parseDirectoryRegistrations(store.appSetting('directoryRegistrations'));
  }

  function saveDirectoryRegistrations(list) {
    store.saveAppSetting('directoryRegistrations', JSON.stringify(list));
  }

  // ---- 手动池子：清单存 app_settings.pools，密钥/令牌只存 AES-256-GCM 密文 ----
  function listPools() {
    const list = pools();
    const stored = storedCurrentPoolId();
    const currentPoolId = stored && list.some((pool) => pool.id === stored) ? stored : null;
    return { pools: list.map((pool) => publicPool(pool, currentPoolId)), currentPoolId };
  }

  // 列表接口前按 TTL 复探：health 缺失或 checkedAt 超过 60 秒时并行重探并写回，
  // 探活失败同样更新 checkedAt，避免每次打开列表都触发 5 秒超时。
  async function listPoolsFresh() {
    const list = pools();
    const now = clock();
    const stale = list.filter((pool) =>
      !pool.health || !Number.isFinite(pool.health.checkedAt) || now - pool.health.checkedAt > poolHealthTtlMs);
    if (stale.length > 0) {
      const probed = await Promise.all(stale.map(async (pool) => {
        let health;
        try {
          health = await probePoolHealth(pool.url, request);
        } catch {
          health = { reachable: false, error: '无法连接到池子。' };
        }
        return [pool.id, { verified: health.reachable === true, health: { ...health, checkedAt: clock() } }];
      }));
      const updates = new Map(probed);
      const latest = pools();
      let changed = false;
      const merged = latest.map((pool) => {
        const update = updates.get(pool.id);
        if (!update) return pool;
        if (Number.isFinite(pool.health?.checkedAt) && pool.health.checkedAt >= update.health.checkedAt) return pool;
        changed = true;
        return { ...pool, verified: update.verified, health: update.health };
      });
      if (changed) savePools(merged);
    }
    return listPools();
  }

  // 探活：只请求公开的 GET /api/tasks/health，不带任何凭据。
  async function probePool(url) {
    return probePoolHealth(url, request);
  }

  async function savePool(input, id) {
    const list = pools();
    const index = id ? list.findIndex((pool) => pool.id === id) : -1;
    if (id && index < 0) throw new InputError('池子不存在。', 404);
    const previous = index >= 0 ? list[index] : undefined;
    const body = input ?? {};
    const url = normalizePoolUrl(body.url ?? previous?.url);
    const { name, visibility, access } = poolMetadata(body, previous, url);
    const keyCipher = poolKeyCipher(body, previous, store.encryptSecret);
    if (!previous) {
      const targetUrl = canonicalPoolUrl(url.toString());
      const existing = list.find((pool) => canonicalPoolUrl(pool.url) === targetUrl);
      if (existing) {
        return { ...publicPool(existing, storedCurrentPoolId()), alreadyJoined: true };
      }
    }
    const tokenCipher = poolTokenCipher(previous, store.encryptSecret);
    const now = clock();
    const health = await probePoolHealth(url.toString(), request);
    const entry = {
      id: previous?.id ?? randomUUID(),
      name, url: url.toString(), visibility, access,
      keyCipher, tokenCipher,
      verified: health.reachable === true,
      health: { ...health, checkedAt: now },
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    if (previous) list[index] = entry;
    else list.push(entry);
    savePools(list);
    invalidatePoolPlugin(entry.id);
    // 首次添加或当前池已失效时自动选中新池，避免保存后仍无法连接。
    const current = storedCurrentPoolId();
    if (!current || !list.some((pool) => pool.id === current)) {
      store.saveAppSetting('currentPoolId', entry.id);
    }
    return publicPool(entry, storedCurrentPoolId());
  }

  // ---- 公开池目录：默认目录可改，管理令牌加密存本机，绝不回传原文 ----
  function directoryConfig() {
    const defaultUrl = resolveDefaultDirectoryUrl(env);
    const saved = (store.appSetting('directoryUrl') || '').trim();
    if (saved) return { url: saved, defaultUrl, isCustom: true };
    return { url: defaultUrl, defaultUrl, isCustom: false };
  }

  function saveDirectoryConfig(input) {
    const url = normalizeDirectoryUrl(input?.url, '目录地址');
    store.saveAppSetting('directoryUrl', url);
    return directoryConfig();
  }

  function resetDirectoryConfig() {
    store.saveAppSetting('directoryUrl', '');
    return directoryConfig();
  }

  async function discoverPools(filters = {}) {
    const directory = directoryConfig();
    const result = await fetchDirectoryPools(directory.url, filters ?? {}, request);
    const joinedUrls = new Set(pools().map((pool) => canonicalPoolUrl(pool.url)));
    const items = result.pools.map((entry) => ({
      ...entry,
      joined: joinedUrls.has(canonicalPoolUrl(entry.url)),
    }));
    return { directory, pools: items, total: result.total };
  }

  async function registerPoolToDirectory(input) {
    const directory = directoryConfig();
    const { pool, manageToken } = await registerPoolInDirectory(directory.url, input, request);
    const tokenCipher = store.encryptSecret(manageToken);
    const record = {
      id: pool.id,
      name: pool.name,
      url: pool.url,
      directoryUrl: directory.url,
      tokenCipher,
      registeredAt: pool.registeredAt ?? clock(),
    };
    const list = directoryRegistrations().filter((item) => item.id !== record.id);
    list.push(record);
    saveDirectoryRegistrations(list);
    return { pool, registered: true };
  }

  function listDirectoryRegistrations() {
    return { registrations: directoryRegistrations().map(publicDirectoryRegistration) };
  }

  async function unregisterFromDirectory(id) {
    const targetId = field(id, '注册编号', 128, { required: true });
    const list = directoryRegistrations();
    const record = list.find((item) => item.id === targetId);
    if (!record) throw new InputError('目录注册记录不存在。', 404);
    let manageToken;
    try {
      manageToken = store.decryptSecret(record.tokenCipher);
    } catch {
      throw new InputError('无法解密本地保存的管理令牌。', 500);
    }
    await unregisterPoolInDirectory(record.directoryUrl, record.id, manageToken, request);
    saveDirectoryRegistrations(list.filter((item) => item.id !== targetId));
    return { ok: true };
  }

  function selectPool(id) {
    if (!pools().some((pool) => pool.id === id)) throw new InputError('池子不存在。', 404);
    store.saveAppSetting('currentPoolId', id);
    return listPools();
  }

  function deletePool(id) {
    const list = pools();
    const remaining = list.filter((pool) => pool.id !== id);
    if (remaining.length === list.length) throw new InputError('池子不存在。', 404);
    savePools(remaining);
    invalidatePoolPlugin(id);
    // 删除当前池后切到剩余第一个；没有剩余池时置空，回退环境变量池。
    if (storedCurrentPoolId() === id) {
      store.saveAppSetting('currentPoolId', remaining[0]?.id ?? '');
    }
    return listPools();
  }

  return {
    pools,
    currentPool,
    listPools,
    listPoolsFresh,
    probePool,
    savePool,
    directoryConfig,
    saveDirectoryConfig,
    resetDirectoryConfig,
    discoverPools,
    registerPoolToDirectory,
    listDirectoryRegistrations,
    unregisterFromDirectory,
    selectPool,
    deletePool,
  };
}
