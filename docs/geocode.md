# 地址自动解析坐标（地理编码）

用户只填地址，经纬度自动解析回填，不用手填。距离判定仍按坐标算，
入口变成地址：个人信息常用地址、店铺配送中心、下单收货地址、
配送判定接口都支持只给地址文本。

## 方案取舍

| 方案 | 门槛 | 坐标系 | 国内地址质量 | 定位 |
| --- | --- | --- | --- | --- |
| 高德 WebService | 需 key（个人开发者免费额度） | GCJ-02 | 好，小区/门牌可达 | 配了 key 时优先 |
| OpenStreetMap Nominatim | 免 key | WGS84 | 参差，门牌级常缺失；公共实例有限速与使用政策 | 没配 key 时兜底，标注来源与精度 |

- key 在「设置 · 地图服务」填写，只存个人端（加密），不回显。
  也可环境变量 `WIFREE_AMAP_KEY` 注入；`WIFREE_GEOCODE=off` 关闭自动解析。
- 解析在个人端服务端进行，地址只发给所选地图服务，不进共享池；
  结果缓存到个人端（地址记录 + 解析缓存），重复地址不重复请求。
- 手填坐标永远优先（可手动修正自动解析结果）；解析失败不阻断
  保存/下单：地址照常保存，下单配送费标待店家确认，界面提示手填兜底。
- 坐标来源记在地址/配送中心上（`geocodeSource`: amap/nominatim/manual）。

## 接口

- `POST /api/geocode {addressText}` → `{lat, lng, crs, provider, precision, formattedAddress}`
- `GET/PUT /api/settings/geocode` → `{hasAmapKey, provider, providerLabel}`（PUT `{amapKey}` 或 `{clear:true}`）
