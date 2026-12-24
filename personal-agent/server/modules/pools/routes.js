// pools 模块路由注册：只调用组装层传入的 desk 接口。
// 具体路径必须排在 /api/pools/:id 之前，避免 PUT/DELETE /api/pools/directory-config 等被参数路由吞掉。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/pools$/, () => desk.listPoolsFresh()],
    ['POST', /^\/api\/pools$/, (_, body) => desk.savePool(body), (result) => (result?.alreadyJoined ? 200 : 201)],
    ['POST', /^\/api\/pools\/probe$/, (_, body) => desk.probePool(body?.url)],
    ['GET', /^\/api\/pools\/directory-config$/, () => desk.directoryConfig()],
    ['PUT', /^\/api\/pools\/directory-config$/, (_, body) => desk.saveDirectoryConfig(body)],
    ['DELETE', /^\/api\/pools\/directory-config$/, () => desk.resetDirectoryConfig()],
    ['GET', /^\/api\/pools\/discover$/, (_, __, { query }) => desk.discoverPools({
      q: query?.get('q') || undefined,
      region: query?.get('region') || undefined,
      category: query?.get('category') || undefined,
      access: query?.get('access') || undefined,
    })],
    ['POST', /^\/api\/pools\/directory-register$/, (_, body) => desk.registerPoolToDirectory(body), 201],
    ['GET', /^\/api\/pools\/directory-registrations$/, () => desk.listDirectoryRegistrations()],
    ['DELETE', /^\/api\/pools\/directory-registrations\/([\w-]+)$/, (id) => desk.unregisterFromDirectory(id)],
    ['PUT', /^\/api\/pools\/([\w-]+)$/, (id, body) => desk.savePool(body, id)],
    ['DELETE', /^\/api\/pools\/([\w-]+)$/, (id) => desk.deletePool(id)],
    ['POST', /^\/api\/pools\/([\w-]+)\/select$/, (id) => desk.selectPool(id)],
  ];
}
