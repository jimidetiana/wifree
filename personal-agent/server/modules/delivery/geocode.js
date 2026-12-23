// 地址→经纬度（地理编码）：用户只填地址，坐标自动解析，不用手填。
// 方案取舍：
// - 高德 WebService（优先，需 key，国内地址质量最好，返回 GCJ-02）：
//   个人开发者免费额度足够小卖部量级；key 在设置里填，只存个人端加密。
// - OpenStreetMap Nominatim（免 key 兜底，返回 WGS84）：免费但国内门牌/
//   小区级地址质量参差，且公共实例有使用政策（限速、须标注来源），
//   只作没配 key 时的兜底并标注精度，正式经营建议配高德 key。
// 解析在个人端服务端进行，地址只发给所选地图服务，不进池子。
import { InputError } from '@wifree/shared/validation.js';

export const geocodeProviders = {
  amap: { label: '高德地图', crs: 'gcj02', needsKey: true },
  nominatim: { label: 'OpenStreetMap', crs: 'wgs84', needsKey: false },
};

const timeoutMs = 8000;

async function fetchJson(request, url, headers = {}) {
  const response = await request(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) throw new Error('地图服务返回 ' + response.status);
  return response.json();
}

// 高德：GET restapi.amap.com/v3/geocode/geo?key=&address=
// 返回 geocodes[0].location = "lng,lat"（GCJ-02），level 表示精度等级。
export function parseAmapGeocode(payload) {
  const first = payload?.geocodes?.[0];
  if (payload?.status !== '1' || !first?.location) return null;
  const [lng, lat] = String(first.location).split(',').map(Number);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    lat, lng, crs: 'gcj02', provider: 'amap',
    precision: first.level || '',
    formattedAddress: first.formatted_address || '',
  };
}

// Nominatim：GET nominatim.openstreetmap.org/search?format=jsonv2&limit=1&q=
// 返回 [{lat, lon, display_name, addresstype}]（WGS84）。
export function parseNominatimGeocode(payload) {
  const first = Array.isArray(payload) ? payload[0] : null;
  if (!first) return null;
  const lat = Number(first.lat);
  const lng = Number(first.lon);
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  return {
    lat, lng, crs: 'wgs84', provider: 'nominatim',
    precision: first.addresstype || first.type || '',
    formattedAddress: first.display_name || '',
  };
}

// 解析一条地址文本。配了高德 key 先走高德，失败/无结果再兜底 Nominatim；
// 都失败抛 InputError 说明原因，调用方可降级为手填坐标或待人工确认。
export async function geocodeAddressText(text, { amapKey = '', request = fetch } = {}) {
  const address = typeof text === 'string' ? text.trim() : '';
  if (!address) throw new InputError('请先填写地址，再自动解析坐标。');
  const errors = [];
  if (amapKey) {
    try {
      const url = 'https://restapi.amap.com/v3/geocode/geo?key=' + encodeURIComponent(amapKey)
        + '&address=' + encodeURIComponent(address);
      const result = parseAmapGeocode(await fetchJson(request, url));
      if (result) return result;
      errors.push('高德未找到该地址');
    } catch (error) {
      errors.push('高德解析失败（' + error.message + '）');
    }
  }
  try {
    const url = 'https://nominatim.openstreetmap.org/search?format=jsonv2&limit=1&accept-language=zh-CN&q='
      + encodeURIComponent(address);
    const result = parseNominatimGeocode(await fetchJson(request, url, {
      'user-agent': 'WiFree personal workstation (self-hosted)',
    }));
    if (result) return result;
    errors.push('OpenStreetMap 未找到该地址');
  } catch (error) {
    errors.push('OpenStreetMap 解析失败（' + error.message + '）');
  }
  throw new InputError(
    '地址自动解析失败：' + errors.join('；') + '。请把地址写得更完整（省市区+道路/小区），或手动填写经纬度兜底。',
    422,
  );
}

// 解析缓存：地址文本 → 结果，存 app_settings，避免重复请求外部服务。
export function parseGeocodeCache(raw) {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

export function withGeocodeCache(cache, text, result, cap = 200) {
  const next = { ...cache, [text]: result };
  const keys = Object.keys(next);
  for (const key of keys.slice(0, Math.max(0, keys.length - cap))) delete next[key];
  return next;
}
