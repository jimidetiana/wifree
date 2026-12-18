// schedules 模块路由注册：只调用组装层传入的 desk 接口。
export function routes(desk, ctx = {}) {
  return [
    ['POST', /^\/api\/schedules$/, (_, body) => desk.saveSchedule(body), 201],
    ['PUT', /^\/api\/schedules\/([\w-]+)$/, (id, body) => desk.saveSchedule(body, id)],
    ['DELETE', /^\/api\/schedules\/([\w-]+)$/, (id) => desk.deleteSchedule(id)],
    ['PATCH', /^\/api\/schedules\/([\w-]+)$/, (id, body) => desk.toggleSchedule(id, body.enabled)],
    ['POST', /^\/api\/schedules\/([\w-]+)\/run$/, (id) => desk.runSchedule(id), 202],
    ['POST', /^\/api\/notifications\/read$/, (_, body) => desk.readNotifications(body)],
    ['PUT', /^\/api\/settings\/notifications$/, (_, body) => desk.saveSettings(body)],
    ['POST', /^\/api\/settings\/notifications\/test$/, () => desk.testNotification()],
  ];
}
