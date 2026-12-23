// profile 模块路由：个人信息读写（地址走 delivery 模块 /api/addresses）。
export function routes(desk) {
  return [
    ['GET', /^\/api\/profile$/, () => desk.profile()],
    ['PUT', /^\/api\/profile$/, (_, body) => desk.saveProfile(body)],
  ];
}
