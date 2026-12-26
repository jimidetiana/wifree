// 与 WiFree 配送模块的正向偏移公式一致。输入、距离计算和列表均用 WGS84。
const { sin, cos, sqrt, PI } = Math;
const rad = PI / 180;

export function wgs84ToGcj02(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) throw new RangeError('坐标无效');
  if (lng < 72.004 || lng > 137.8347 || lat < 0.8293 || lat > 55.8271) return { lat, lng };
  const x = lng - 105, y = lat - 35;
  const wave = (20 * sin(6 * x * PI) + 20 * sin(2 * x * PI)) * 2 / 3;
  const dy = -100 + 2 * x + 3 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * sqrt(Math.abs(x)) + wave
    + (20 * sin(y * PI) + 40 * sin(y * PI / 3) + 160 * sin(y * PI / 12) + 320 * sin(y * PI / 30)) * 2 / 3;
  const dx = 300 + x + 2 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * sqrt(Math.abs(x)) + wave
    + (20 * sin(x * PI) + 40 * sin(x * PI / 3) + 150 * sin(x * PI / 12) + 300 * sin(x * PI / 30)) * 2 / 3;
  const a = 6378245, ee = 0.006693421622965943;
  const factor = 1 - ee * sin(lat * rad) ** 2;
  return {
    lat: lat + dy * factor ** 1.5 / (a * (1 - ee) * rad),
    lng: lng + dx * sqrt(factor) / (a * cos(lat * rad) * rad),
  };
}

export function distanceMeters(a, b) {
  const h = sin((a.lat - b.lat) * rad / 2) ** 2
    + cos(a.lat * rad) * cos(b.lat * rad) * sin((a.lng - b.lng) * rad / 2) ** 2;
  return 12_742_000 * Math.asin(Math.min(1, sqrt(h)));
}
