// negotiation 模块路由：线程视图与协商动作（助手工具走同一 negotiate 入口）。
export function routes(desk) {
  return [
    ['GET', /^\/api\/negotiation$/, () => desk.negotiate({ action: 'status' })],
    ['GET', /^\/api\/negotiation\/([0-9a-f-]{36})$/, (id) => desk.negotiate({ action: 'status', publicationId: id })],
    ['POST', /^\/api\/negotiation$/, (_, body) => desk.negotiate(body ?? {})],
  ];
}
