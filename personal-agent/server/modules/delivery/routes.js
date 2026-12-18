// delivery 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/addresses$/, () => desk.addresses()],
    ['POST', /^\/api\/addresses$/, (_, body) => desk.saveAddress(body), 201],
    ['PUT', /^\/api\/addresses\/([\w-]+)$/, (id, body) => desk.saveAddress(body, id)],
    ['DELETE', /^\/api\/addresses\/([\w-]+)$/, (id) => desk.deleteAddress(id)],
  ];
}
