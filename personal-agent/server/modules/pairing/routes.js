// pairing 路由：生成/列表/撤销走主人鉴权（/api/*）；兑换是唯一公开入口，
// 靠一次性短时配对码+限流保护，兑换成功才发长期令牌。
export function routes(desk) {
  return [
    ['POST', /^\/api\/pairing\/codes$/, (_, body, { request }) => {
      const host = request?.headers?.host;
      const proto = request?.headers?.['x-forwarded-proto'] || 'http';
      return desk.createPairingCode(body, host ? `${proto}://${host}` : '');
    }, 201],
    ['POST', /^\/api\/pairing\/redeem$/,
      (_, body, { request }) => desk.redeemPairingCode(body, request?.socket?.remoteAddress ?? '')],
    ['GET', /^\/api\/pairing\/tokens$/, () => desk.listAppTokens()],
    ['DELETE', /^\/api\/pairing\/tokens\/([0-9a-f-]{36})$/, (id) => desk.revokeAppToken(id)],
  ];
}
