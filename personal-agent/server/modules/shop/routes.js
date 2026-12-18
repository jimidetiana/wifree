// shop 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/shop$/, () => desk.shop()],
    ['PUT', /^\/api\/shop$/, (_, body) => desk.saveShop(body)],
    ['GET', /^\/api\/shop\/page$/, () => desk.shopPage()],
    ['POST', /^\/api\/shop\/copy$/, (_, body) => desk.shopCopy(body)],
    ['POST', /^\/api\/shop\/delivery-judge$/, (_, body) => desk.judgeDelivery(body)],
  ];
}
