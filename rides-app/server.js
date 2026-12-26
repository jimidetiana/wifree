import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { pathToFileURL } from 'node:url';
import { defaultDirectory } from './public/services.js';

const leaseMs = 30_000;
const files = {
  'index.html': 'text/html; charset=utf-8',
  'app.js': 'text/javascript; charset=utf-8',
  'workstation.js': 'text/javascript; charset=utf-8',
  'services.js': 'text/javascript; charset=utf-8',
  'shop.js': 'text/javascript; charset=utf-8',
  'features.js': 'text/javascript; charset=utf-8',
  'nav.js': 'text/javascript; charset=utf-8',
  'sync.js': 'text/javascript; charset=utf-8',
  'origin.js': 'text/javascript; charset=utf-8',
  'backstack.js': 'text/javascript; charset=utf-8',
  'geo.js': 'text/javascript; charset=utf-8',
  'location.js': 'text/javascript; charset=utf-8',
  'map.js': 'text/javascript; charset=utf-8',
  'sw.js': 'text/javascript; charset=utf-8',
  'styles.css': 'text/css; charset=utf-8',
  'workstation.css': 'text/css; charset=utf-8',
  'lake.svg': 'image/svg+xml',
  'hangzhou.svg': 'image/svg+xml',
  'icon-192.png': 'image/png',
  'icon-512.png': 'image/png',
  'manifest.webmanifest': 'application/manifest+json',
};

function json(res, status, data) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

async function readBody(req, limit = 2048) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') fail(415, '需要 JSON 请求');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) fail(413, '请求过大');
    chunks.push(chunk);
  }
  let body;
  try { body = JSON.parse(Buffer.concat(chunks).toString()); } catch { fail(400, 'JSON 格式错误'); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, '请求格式错误');
  return body;
}

// 上游协议、主机、端口和路径全部固定。只拼接查询串，不转发用户头或跟随重定向。
async function proxyDirectory(search, res) {
  try {
    const response = await fetch(defaultDirectory + search, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    if (response.ok) {
      const data = await response.json();
      if (Array.isArray(data?.pools)) return json(res, 200, data);
    }
  } catch { /* 统一处理超时、无效响应及连接错误 */ }
  fail(502, '公开池目录暂时不可用');
}

// 只代理基础地图。安全密钥仅在发往高德的请求中添加。
async function proxyMap(url, res, key, securityCode) {
  const path = url.pathname.slice('/_AMapService'.length);
  const hosts = {
    '/v3/log/init': 'restapi.amap.com',
    '/v3/vectormap': 'fmap01.amap.com',
    '/v4/map/styles': 'webapi.amap.com',
    // 逆地理/POI 搜索/输入提示走 serviceHost 代理，缺了选点就解析不了地址。
    '/v3/geocode/regeo': 'restapi.amap.com',
    '/v3/geocode/geo': 'restapi.amap.com',
    '/v3/place/text': 'restapi.amap.com',
    '/v3/place/around': 'restapi.amap.com',
    '/v3/assistant/inputtips': 'restapi.amap.com',
  };
  if (!key || !securityCode || !hosts[path]) fail(404, '未启用该地图服务');
  url.searchParams.set('key', key);
  url.searchParams.set('jscode', securityCode);
  try {
    const upstream = await fetch('https://' + hosts[path] + path + url.search, {
      redirect: 'error', signal: AbortSignal.timeout(8000),
    });
    const data = Buffer.from(await upstream.arrayBuffer());
    if (upstream.ok && !data.includes(securityCode)) {
      res.writeHead(200, { 'Content-Type': upstream.headers.get('content-type') || 'application/octet-stream' });
      return res.end(data);
    }
  } catch { /* 不向客户端或日志传递上游错误和 URL */ }
  fail(502, '地图服务不可用');
}


// 工作站代理：用户在 App 设置里自填网址+密钥（密钥存手机本地），
// 经本站服务端转发并注入 Bearer，解决 HTTPS 页面调 HTTP 工作站的混合内容问题。
// 密钥只在单次请求中透传，不落盘、不进日志、不回显。
// 防滥用：必须带密钥、同源 POST、路径白名单、限流、封云元数据地址。
const stationAllow = [
  // 全量同步读接口
  ['GET', /^\/api\/(state|profile|memories|addresses|showcase|dev-pages|agent-inbox|shop|shop\/orders|videos|videos\/platforms|public-page\/settings|public-page\/conversations|chat\/history|pools|rides\/trips|rides\/trips\/role\/(driver|passenger)|rides\/rules|rides\/settings|rides\/qualification)$/],
  ['GET', /^\/api\/personal\/(needs|skills|services|products)$/],
  ['GET', /^\/api\/runs\/[\w-]+$/],
  // 写操作回工作站
  ['POST', /^\/api\/(shop\/orders|rides\/search|rides\/trips|rides\/requests\/search|rides\/requests\/invites|rides\/invites|rides\/qualification\/recognize|pairing\/redeem|memories)$/],
  ['POST', /^\/api\/rides\/trips\/[\w-]+\/publish$/],
  ['PUT', /^\/api\/rides\/trips\/[\w-]+$/],
  ['GET', /^\/api\/rides\/trips\/[\w-]+(\/preview)?$/],
  ['POST', /^\/api\/agents\/[\w-]+\/run$/],
  ['POST', /^\/api\/personal\/(needs|skills|services|products)$/],
  ['POST', /^\/api\/public-page\/conversations\/[0-9a-f-]{36}\/(messages|takeover|mode|draft\/send|draft\/discard|close)$/],
  ['PUT', /^\/api\/(profile|public-page\/settings|rides\/qualification)$/],
  ['PUT', /^\/api\/memories\/[\w-]+$/],
  ['PUT', /^\/api\/personal\/(needs|skills|services|products)\/[\w-]+$/],
  ['PATCH', /^\/api\/shop\/orders\/[^/]+$/],
  ['PATCH', /^\/api\/personal\/(needs|skills|services|products)\/[\w-]+\/solved$/],
  ['DELETE', /^\/api\/memories\/[\w-]+$/],
  ['DELETE', /^\/api\/personal\/(needs|skills|services|products)\/[\w-]+$/],
];
const blockedHosts = /^(169\.254\.|100\.100\.100\.200$|metadata\.google\.internal$)/i;

export function validateStationRequest(body) {
  const { station, key, method = 'GET', path, payload } = body ?? {};
  let url;
  try { url = new URL(station); } catch { fail(400, '工作站网址不正确'); }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) fail(400, '工作站网址不正确');
  if (blockedHosts.test(url.hostname)) fail(400, '该地址不允许代理');
  // 配对兑换是唯一免密钥代理：靠一次性短时配对码保护；其余接口必须带密钥/令牌。
  const pairingRedeem = method === 'POST' && path === '/api/pairing/redeem';
  if (!pairingRedeem && (typeof key !== 'string' || key.trim().length < 8 || key.length > 512)) fail(401, '请先在设置里填写工作站密钥');
  if (pairingRedeem && (typeof payload?.code !== 'string' || !payload.code.trim())) fail(400, '请输入配对码');
  if (typeof path !== 'string' || path.includes('..') || path.includes('//')) fail(400, '请求路径不正确');
  const [pathname, query = ''] = path.split('?');
  if (!stationAllow.some(([m, re]) => m === method && re.test(pathname))) fail(403, '该工作站接口不在 App 允许范围内');
  if (payload != null && (typeof payload !== 'object' || Array.isArray(payload))) fail(400, '请求格式错误');
  return { base: url.href.replace(/\/+$/, ''), key: typeof key === 'string' ? key.trim() : '', method, pathname, query, payload };
}

async function proxyStation(body, res) {
  const { base, key, method, pathname, query, payload } = validateStationRequest(body);
  let upstream;
  try {
    upstream = await fetch(base + pathname + (query ? '?' + query : ''), {
      method, redirect: 'error',
      // 证件识别走视觉模型可能近百秒，单独放宽；其余接口 20 秒
      signal: AbortSignal.timeout(pathname === '/api/rides/qualification/recognize' ? 130000 : 20000),
      headers: { ...(key ? { Authorization: 'Bearer ' + key } : {}), ...(method !== 'GET' ? { 'Content-Type': 'application/json' } : {}) },
      body: method !== 'GET' ? JSON.stringify(payload ?? {}) : undefined,
    });
  } catch { fail(502, '无法连接工作站，请检查网址和网络'); }
  let data;
  try { data = await upstream.json(); } catch { fail(502, '工作站没有返回有效数据'); }
  return json(res, upstream.status, data);
}

function active(room) {
  return room.members.length === 2 && room.members.every(m => m.sharing);
}

function snapshot(room) {
  return {
    code: room.code, epoch: room.epoch, active: active(room),
    members: room.members.map(({ role, sharing, stale, position }) => ({ role, sharing, stale, position })),
  };
}

function sendState(room, streams = room.streams) {
  const frame = 'event: state\ndata: ' + JSON.stringify(snapshot(room)) + '\n\n';
  for (const res of streams) {
    if (!res.write(frame)) res.destroy(); // 慢连接不积压旧位置
  }
}

// 每次授权变化都丢弃双方旧点，旧一轮的在途请求不能在重新授权后抵达。
function resetPositions(room, now) {
  room.epoch++;
  for (const member of room.members) {
    member.position = null;
    member.lastReport = now;
  }
}

function receivePosition(room, member, body, now) {
  if (!active(room) || room.epoch !== body.epoch) fail(409, '双方尚未授权或共享已过期');
  const { lat, lng, crs, accuracyMeters, capturedAt, simulated = false } = body;
  if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180
      || crs !== 'wgs84' || !Number.isFinite(accuracyMeters) || accuracyMeters < 0
      || typeof simulated !== 'boolean' || !Number.isSafeInteger(capturedAt)) fail(400, '位置格式错误');
  if (capturedAt <= now - leaseMs || capturedAt > now + 5000
      || capturedAt <= member.position?.capturedAt) fail(422, '位置过期或重复，请检查手机时间');
  member.position = { lat, lng, crs, accuracyMeters, capturedAt, simulated };
  member.lastReport = now;
}

// 地址解析兜底：高德 JS 逆地理受域名白名单/安全密钥影响时，服务端解析。
// 配 WIFREE_AMAP_WEB_KEY（Web 服务 key）走高德，否则 OpenStreetMap Nominatim 免 key。
async function geocodeProxy(url, res, webKey) {
  const headers = { 'User-Agent': 'WiFree/0.1 (rides geocode)' };
  try {
    if (url.pathname.endsWith('/reverse')) {
      const lat = Number(url.searchParams.get('lat')), lng = Number(url.searchParams.get('lng'));
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) fail(400, '坐标不正确');
      if (webKey) {
        const r = await fetch('https://restapi.amap.com/v3/geocode/regeo?key=' + webKey
          + '&location=' + lng + ',' + lat + '&extensions=base', { signal: AbortSignal.timeout(8000) });
        const d = await r.json();
        if (d.status === '1' && d.regeocode) return json(res, 200, {
          address: d.regeocode.formatted_address, component: d.regeocode.addressComponent, provider: 'amap' });
      }
      const r = await fetch('https://nominatim.openstreetmap.org/reverse?format=jsonv2&accept-language=zh-CN&lat='
        + lat + '&lon=' + lng, { headers, signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      if (!d.display_name) fail(502, '地址解析失败');
      const a = d.address || {};
      return json(res, 200, { address: d.display_name, provider: 'osm',
        component: { district: a.city_district || a.district || a.county || '', city: a.city || '', province: a.state || '' } });
    }
    const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
    if (q.length < 2) fail(400, '请输入地址关键词');
    if (webKey) {
      const r = await fetch('https://restapi.amap.com/v3/place/text?key=' + webKey + '&city=杭州&citylimit=true&offset=8&keywords='
        + encodeURIComponent(q), { signal: AbortSignal.timeout(8000) });
      const d = await r.json();
      if (d.status === '1') return json(res, 200, { provider: 'amap', pois: (d.pois || []).map((poi) => {
        const [lng, lat] = String(poi.location).split(',').map(Number);
        return { name: poi.name, address: [poi.pname, poi.cityname, poi.adname, poi.address].filter(Boolean).join(''),
          districtName: poi.adname || '', lat, lng, crs: 'gcj02' };
      }) });
    }
    const r = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&accept-language=zh-CN&limit=8&countrycodes=cn&q='
      + encodeURIComponent('杭州市' + q), { headers, signal: AbortSignal.timeout(8000) });
    const d = await r.json();
    return json(res, 200, { provider: 'osm', pois: (Array.isArray(d) ? d : []).map((poi) => ({
      name: poi.name || poi.display_name.split(',')[0], address: poi.display_name,
      districtName: '', lat: Number(poi.lat), lng: Number(poi.lon), crs: 'wgs84' })) });
  } catch (error) {
    if (error.status) throw error;
    fail(502, '地址解析服务不可用');
  }
}

export function createRidesServer({ env = process.env, now = Date.now, idleMs = 15 * 60_000, tickMs = 1000 } = {}) {
  const key = env.WIFREE_AMAP_JS_KEY?.trim();
  const securityCode = env.WIFREE_AMAP_JS_SECURITY_CODE?.trim();
  const { RIDES_TLS_CERT: cert, RIDES_TLS_KEY: privateKey } = env;
  if (Boolean(cert) !== Boolean(privateKey)) throw new Error('RIDES_TLS_CERT 和 RIDES_TLS_KEY 必须一起配置');
  const rooms = new Map();
  const byCode = new Map();
  const attempts = new Map();
  const proxyAttempts = new Map();

  function end(room, reason) {
    rooms.delete(room.id);
    byCode.delete(room.code);
    room.members.length = 0;
    for (const stream of room.streams) stream.end('event: ended\ndata: ' + JSON.stringify({ reason }) + '\n\n');
    room.streams.clear();
  }

  function checkRoom(room, time) {
    if (!room) return false;
    if (time - room.lastActivity >= idleMs) {
      end(room, 'expired');
      return false;
    }
    if (active(room)) {
      const expired = room.members.filter(member => time - member.lastReport >= leaseMs);
      if (expired.length) {
        for (const member of expired) {
          member.sharing = false;
          member.stale = true;
        }
        resetPositions(room, time);
        sendState(room);
      }
    }
    return true;
  }

  function enter(req, res, code, time) {
    const ip = req.socket.remoteAddress;
    let bucket = attempts.get(ip);
    if (!bucket || time >= bucket.until) {
      bucket = { count: 0, until: time + 60_000 };
      attempts.set(ip, bucket);
    }
    if (++bucket.count > 30) fail(429, '操作频繁，请一分钟后再试');
    let room;
    if (code === null) {
      if (rooms.size >= 2000) fail(503, '房间已满，请稍后再试');
      do { code = String(randomInt(100000, 1000000)); } while (byCode.has(code));
      room = { id: randomUUID(), code, epoch: 0, members: [], streams: new Set(), lastPing: time };
      rooms.set(room.id, room);
      byCode.set(code, room);
    } else {
      if (typeof code !== 'string' || !/^\d{6}$/.test(code)) fail(400, '请输入 6 位加入码');
      room = byCode.get(code);
      if (!checkRoom(room, time)) fail(404, '加入码无效或房间已过期');
      if (room.members.length === 2) fail(409, '房间已满，仅限两人');
    }
    const role = room.members.length ? 'guest' : 'host';
    const token = randomBytes(32).toString('hex');
    room.members.push({ role, token, sharing: false, stale: false, position: null });
    room.lastActivity = time;
    const path = '/api/rooms/' + room.id + '/' + role;
    const secure = req.socket.encrypted || req.headers['x-forwarded-proto'] === 'https';
    res.setHeader('Set-Cookie', 'rides=' + token + '; Path=' + path + '; HttpOnly; SameSite=Strict' + (secure ? '; Secure' : ''));
    sendState(room);
    json(res, 201, { id: room.id, role, code });
  }

  async function handle(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    if (req.headers['sec-fetch-site'] === 'cross-site' && req.method === 'POST') fail(403, '仅限本站请求');
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/api/directory-proxy') {
      if (req.method !== 'GET') fail(405, '目录仅支持 GET');
      return proxyDirectory(url.search, res);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      if (path === '/api/health') return json(res, 200, { ok: true });
      if (path === '/api/config') return json(res, 200, {
        amapEnabled: Boolean(key), jsKey: key || null, serviceHost: key && securityCode ? '/_AMapService' : null,
      });
      if (path.startsWith('/_AMapService/')) return proxyMap(url, res, key, securityCode);
      if (path === '/api/geocode/reverse' || path === '/api/geocode/search') {
        return geocodeProxy(url, res, env.WIFREE_AMAP_WEB_KEY?.trim());
      }
      const file = path === '/' ? 'index.html' : path.slice(1);
      if (Object.hasOwn(files, file)) {
        // 图标以 base64 文本存仓库（快照推送不支持二进制），serving 时解码。
        const data = file.endsWith('.png')
          ? Buffer.from(readFileSync(new URL('./public/' + file + '.b64', import.meta.url), 'utf8'), 'base64')
          : readFileSync(new URL('./public/' + file, import.meta.url));
        res.writeHead(200, { 'Content-Type': files[file], 'Cache-Control': 'no-cache' });
        return res.end(data);
      }
    }
    const post = req.method === 'POST';
    if (post && path === '/api/station-proxy') {
      const ip = req.socket.remoteAddress;
      const nowMs = now();
      let bucket = proxyAttempts.get(ip);
      if (!bucket || nowMs >= bucket.until) { bucket = { count: 0, until: nowMs + 60_000 }; proxyAttempts.set(ip, bucket); }
      if (++bucket.count > 180) fail(429, '请求频繁，请一分钟后再试');
      return proxyStation(await readBody(req, 5_000_000), res);
    }
    const body = post ? await readBody(req) : null;
    const time = now(); // 验证必须在读完请求体之后，与写入之间不再等待
    if (post && path === '/api/rooms') return enter(req, res, null, time);
    if (post && path === '/api/rooms/join') return enter(req, res, body.code ?? '', time);
    const match = /^\/api\/rooms\/([\da-f-]+)\/(host|guest)(?:\/(events|share|location|end))?$/.exec(path);
    if (!match) fail(404, '找不到该资源');
    const [, id, role, action] = match;
    const room = rooms.get(id);
    if (!checkRoom(room, time)) fail(410, '行程已结束或过期');
    const member = room.members.find(m => m.role === role);
    if (!member || !req.headers.cookie?.split(/;\s*/).includes('rides=' + member.token)) fail(403, '房间身份无效');
    if (req.method === 'GET' && !action) return json(res, 200, snapshot(room));
    if (req.method === 'GET' && action === 'events') {
      if (room.streams.size >= 6) fail(429, '房间连接过多');
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' });
      room.streams.add(res);
      res.on('close', () => room.streams.delete(res));
      return sendState(room, [res]);
    }
    if (post && action === 'end') {
      end(room, 'ended');
      return json(res, 200, { ended: true });
    }
    if (post && action === 'share') {
      if (typeof body.enabled !== 'boolean') fail(400, '缺少共享授权状态');
      if (member.sharing === body.enabled) return json(res, 200, { ok: true });
      member.sharing = body.enabled;
      member.stale = false;
      resetPositions(room, time);
    } else if (post && action === 'location') {
      receivePosition(room, member, body, time);
    } else {
      fail(405, '不支持该操作');
    }
    room.lastActivity = time;
    sendState(room);
    json(res, 200, { ok: true });
  }

  const server = cert ? https.createServer({ cert: readFileSync(cert), key: readFileSync(privateKey) }) : http.createServer();
  server.on('request', (req, res) => {
    handle(req, res).catch(err => {
      if (res.headersSent) return res.destroy();
      json(res, err.status || 500, { error: err.status ? err.message : '服务暂时不可用' });
    });
  });
  const timer = setInterval(() => {
    const time = now();
    for (const [ip, bucket] of attempts) if (time >= bucket.until) attempts.delete(ip);
    for (const room of rooms.values()) {
      if (checkRoom(room, time) && time - room.lastPing >= 15_000) {
        for (const stream of room.streams) {
          if (!stream.write('event: ping\ndata: {}\n\n')) stream.destroy();
        }
        room.lastPing = time;
      }
    }
  }, tickMs).unref();
  server.once('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const server = createRidesServer();
  const mode = server instanceof https.Server ? 'https' : 'http';
  server.listen(Number(process.env.RIDES_PORT || 4188), '0.0.0.0', () => {
    console.log('WiFree 工作站 · ' + mode.toUpperCase() + ' 监听 ' + mode + '://0.0.0.0:' + server.address().port);
  });
}
