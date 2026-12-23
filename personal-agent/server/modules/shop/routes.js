// shop 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/shop$/, () => desk.shop()],
    ['PUT', /^\/api\/shop$/, (_, body) => desk.saveShop(body)],
    ['GET', /^\/api\/shop\/page$/, () => desk.shopPage()],
    ['POST', /^\/api\/shop\/copy$/, (_, body) => desk.shopCopy(body)],
    ['POST', /^\/api\/shop\/delivery-judge$/, (_, body) => desk.judgeDelivery(body)],
    // 在线下单：POST 为顾客下单（无账号；预览口令在 HTTP 层保护），
    // GET/PATCH 为店家订单管理。真实对外时顾客下单公开、管理需鉴权是发布决策。
    ['POST', /^\/api\/shop\/orders$/, (_, body) => desk.placeShopOrder(body), 201],
    ['GET', /^\/api\/shop\/orders$/, () => desk.shopOrders()],
    ['PATCH', /^\/api\/shop\/orders\/([^/]+)$/, (id, body) => desk.updateShopOrder(id, body)],
  ];
}
