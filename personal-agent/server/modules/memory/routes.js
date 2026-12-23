// memory 模块路由：主人查看/搜索/编辑/删除记忆（含被取代历史）。
export function routes(desk) {
  return [
    ['GET', /^\/api\/memories$/, (_, __, { query }) => desk.listMemories({
      q: query?.get('q') || '',
      category: query?.get('category') || undefined,
      status: query?.get('status') || 'active',
    })],
    ['POST', /^\/api\/memories$/, (_, body) => desk.addMemory({ ...body, source: body?.source ?? 'owner' }), 201],
    ['PUT', /^\/api\/memories\/([\w-]+)$/, (id, body) => desk.updateMemory(id, body)],
    ['DELETE', /^\/api\/memories\/([\w-]+)$/, (id) => desk.deleteMemory(id)],
  ];
}
