// delivery 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/addresses$/, () => desk.addresses()],
    ['POST', /^\/api\/addresses$/, (_, body) => desk.saveAddress(body), 201],
    ['PUT', /^\/api\/addresses\/([\w-]+)$/, (id, body) => desk.saveAddress(body, id)],
    ['DELETE', /^\/api\/addresses\/([\w-]+)$/, (id) => desk.deleteAddress(id)],
    // 地址自动解析坐标（高德优先、OpenStreetMap 兜底）与地图服务配置。
    ['POST', /^\/api\/geocode$/, (_, body) => desk.geocode(body?.addressText ?? body?.address)],
    ['GET', /^\/api\/settings\/geocode$/, () => desk.geocodeSettings()],
    ['PUT', /^\/api\/settings\/geocode$/, (_, body) => desk.saveGeocodeSettings(body)],
  ];
}
