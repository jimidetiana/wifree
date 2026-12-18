// core 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  const personalCollection = /^\/api\/personal\/([\w-]+)$/;
  const personalItem = /^\/api\/personal\/([\w-]+)\/([\w-]+)$/;
  return [
    ['GET', /^\/api\/health$/, () => ({ ok: true })],
    ['GET', /^\/api\/state$/, () => desk.state()],
    ['GET', personalCollection, (kind) => desk.listPersonal(kind)],
    ['POST', personalCollection, (kind, body) => desk.savePersonal(kind, body), 201],
    ['PUT', personalItem, (kind, body, { params }) => desk.savePersonal(kind, body, params[1])],
    ['DELETE', personalItem, (kind, _, { params }) => desk.deletePersonal(kind, params[1])],
    ['PATCH', /^\/api\/personal\/([\w-]+)\/([\w-]+)\/solved$/, (kind, body, { params }) => desk.setPersonalSolved(kind, params[1], body?.solved)],
  ];
}
