// chat 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['POST', /^\/api\/agents$/, (_, body) => desk.saveAgent(body), 201],
    ['PUT', /^\/api\/agents\/([\w-]+)$/, (id, body) => desk.saveAgent(body, id)],
    ['DELETE', /^\/api\/agents\/([\w-]+)$/, (id) => desk.deleteAgent(id)],
    ['GET', /^\/api\/agents\/([\w-]+)\/runs$/, (id) => desk.agentRuns(id)],
    ['POST', /^\/api\/agents\/([\w-]+)\/run$/, (id, body) => desk.runAgent(id, body), 202],
    ['POST', /^\/api\/agents\/([\w-]+)\/requirements\/draft$/, (id, body) => desk.draftRequirement(id, body)],
    ['POST', /^\/api\/agents\/([\w-]+)\/drafts\/([\w-]+)$/, (id, body, { params }) => desk.draftPersonal(id, params[1], body)],
    ['GET', /^\/api\/runs\/([\w-]+)$/, (id) => desk.run(id)],
    ['GET', /^\/api\/chat\/history$/, (_, __, { query }) => desk.chatHistory(query?.get('agentId') || undefined)],
  ];
}
