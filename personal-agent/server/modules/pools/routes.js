// pools 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/pools$/, () => desk.listPools()],
    ['POST', /^\/api\/pools$/, (_, body) => desk.savePool(body), 201],
    ['POST', /^\/api\/pools\/probe$/, (_, body) => desk.probePool(body?.url)],
    ['PUT', /^\/api\/pools\/([\w-]+)$/, (id, body) => desk.savePool(body, id)],
    ['DELETE', /^\/api\/pools\/([\w-]+)$/, (id) => desk.deletePool(id)],
    ['POST', /^\/api\/pools\/([\w-]+)\/select$/, (id) => desk.selectPool(id)],
  ];
}
