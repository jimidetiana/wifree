// 出发地默认当前位置：定位坐标只在本机用于逆地理编码出区县，
// 提交到工作站/池子的仍只有区县代码，精确坐标与门牌不外发。
export const hangzhouDistricts = [
  { code: '330102', name: '上城区', lat: 30.242, lng: 120.169 },
  { code: '330105', name: '拱墅区', lat: 30.320, lng: 120.142 },
  { code: '330106', name: '西湖区', lat: 30.259, lng: 120.130 },
  { code: '330108', name: '滨江区', lat: 30.208, lng: 120.212 },
  { code: '330109', name: '萧山区', lat: 30.183, lng: 120.264 },
  { code: '330110', name: '余杭区', lat: 30.418, lng: 120.298 },
  { code: '330111', name: '富阳区', lat: 30.049, lng: 119.963 },
  { code: '330112', name: '临安区', lat: 30.234, lng: 119.724 },
  { code: '330113', name: '临平区', lat: 30.418, lng: 120.298 },
  { code: '330114', name: '钱塘区', lat: 30.314, lng: 120.520 },
  { code: '330122', name: '桐庐县', lat: 29.797, lng: 119.689 },
  { code: '330127', name: '淳安县', lat: 29.604, lng: 119.043 },
  { code: '330182', name: '建德市', lat: 29.472, lng: 119.279 },
];

export function districtByCode(code) {
  return hangzhouDistricts.find(d => d.code === String(code)) || null;
}

// 高德逆地理 addressComponent -> 杭州区县（adcode 优先，名称兜底）
export function districtFromComponent(component = {}) {
  const byCode = districtByCode(component.adcode);
  if (byCode) return byCode;
  const name = component.district || '';
  return hangzhouDistricts.find(d => d.name === name) || null;
}

// 无逆地理服务时的兜底：按区县中心就近（仅杭州试点范围粗分，界面会标注可手动改）
export function nearestDistrict(lat, lng) {
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  let best = null;
  for (const d of hangzhouDistricts) {
    const dist = (d.lat - lat) ** 2 + (d.lng - lng) ** 2;
    if (!best || dist < best.dist) best = { district: d, dist };
  }
  return best.district;
}

export function originLabel({ district, address, source }) {
  if (!district) return '尚未定位，请手动选择出发区县';
  const where = address ? `${district.name} · ${address}` : district.name;
  return source === 'manual' ? `出发地（手动）：${where}` : `当前位置：${where}`;
}
