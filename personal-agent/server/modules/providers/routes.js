// providers 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['POST', /^\/api\/providers\/test$/, (_, body) => desk.testProvider(body)],
    ['POST', /^\/api\/providers$/, (_, body) => desk.saveProvider(body), 201],
    ['PUT', /^\/api\/providers\/([\w-]+)$/, (id, body) => desk.saveProvider(body, id)],
    ['DELETE', /^\/api\/providers\/([\w-]+)$/, (id) => desk.deleteProvider(id)],
  ];
}
