// agent-inbox 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/agent-endpoint$/, (_, __, { request }) => desk.agentEndpointInfo(request)],
    ['PUT', /^\/api\/agent-endpoint$/, (_, body, { request }) => desk.saveAgentEndpoint(body, request)],
    ['GET', /^\/api\/agent-inbox$/, () => desk.agentInbox()],
    ['POST', /^\/api\/agent-inbox\/([\w-]+)\/read$/, (id) => desk.readAgentMessage(id)],
  ];
}
