// showcase 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/showcase$/, (_, __, { query }) => desk.showcase(query?.get('contact'))],
  ];
}
