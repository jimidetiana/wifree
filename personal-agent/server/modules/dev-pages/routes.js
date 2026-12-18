// dev-pages 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/dev-pages$/, () => desk.listDevPages()],
    ['POST', /^\/api\/dev-pages\/generate$/, (_, body) => desk.generateDevPage(body)],
    ['GET', /^\/api\/dev-pages\/([\w-]+)$/, (id) => desk.getDevPage(id)],
    ['DELETE', /^\/api\/dev-pages\/([\w-]+)$/, (id) => desk.deleteDevPage(id)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/revise$/, (id, body) => desk.reviseDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/rollback$/, (id, body) => desk.rollbackDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/publish$/, (id, body) => desk.publishDevPage(id, body)],
    ['POST', /^\/api\/dev-pages\/([\w-]+)\/unpublish$/, (id) => desk.unpublishDevPage(id)],
    ['GET', /^\/api\/dev-pages\/([\w-]+)\/export$/, (id, _, { query }) => desk.exportDevPage(id, query?.get('version'))],
  ];
}
