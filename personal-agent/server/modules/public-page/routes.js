// public-page 路由：/public/* 对外层（无需主人登录，只读公开 DTO + 访客对话），
// /api/public-page/* 管理层（主人鉴权在 HTTP 层，与其它 /api/* 一致）。
function visitorToken(headers) {
  const bearer = /^Bearer\s+(.+)$/.exec(headers?.authorization ?? '')?.[1];
  return bearer ?? headers?.['x-visitor-token'] ?? '';
}

function clientIp(request) {
  return request?.socket?.remoteAddress ?? '';
}

export function routes(desk) {
  return [
    ['GET', /^\/public\/api\/([a-z0-9-]+)$/, (slug) => desk.publicPageDto(slug)],
    ['POST', /^\/public\/api\/([a-z0-9-]+)\/conversations$/,
      (slug, body, { request }) => desk.openPublicConversation(slug, body, clientIp(request)), 201],
    ['GET', /^\/public\/api\/conversations\/([0-9a-f-]{36})$/,
      (id, _, { headers }) => desk.visitorPublicConversation(id, visitorToken(headers))],
    ['POST', /^\/public\/api\/conversations\/([0-9a-f-]{36})\/messages$/,
      (id, body, { headers, request }) => desk.visitorPublicMessage(id, visitorToken(headers), body, clientIp(request))],
    ['GET', /^\/api\/public-page\/settings$/, () => desk.publicPageSettings()],
    ['PUT', /^\/api\/public-page\/settings$/, (_, body) => desk.savePublicPageSettings(body)],
    ['GET', /^\/api\/public-page\/conversations$/, () => desk.ownerPublicConversations()],
    ['GET', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})$/, (id) => desk.ownerPublicConversation(id)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/messages$/,
      (id, body) => desk.ownerPublicMessage(id, body)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/takeover$/,
      (id, body) => desk.ownerPublicTakeover(id, body)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/mode$/,
      (id, body) => desk.ownerPublicSetMode(id, body)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/draft\/send$/,
      (id, body) => desk.ownerPublicSendDraft(id, body)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/draft\/discard$/,
      (id) => desk.ownerPublicDiscardDraft(id)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/close$/,
      (id) => desk.ownerPublicClose(id)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/block$/,
      (id) => desk.ownerPublicBlock(id)],
    ['POST', /^\/api\/public-page\/conversations\/([0-9a-f-]{36})\/revoke-token$/,
      (id) => desk.ownerPublicRevokeToken(id)],
  ];
}
