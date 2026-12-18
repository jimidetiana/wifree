// reconcile 模块路由注册：只调用组装层传入的 desk 接口。
import { readOutbox } from './index.js';
export function routes(desk, ctx = {}) {
  return [
    ['GET', /^\/api\/pool-reconcile$/, () => desk.poolReconcile()],
    ['GET', /^\/api\/pool-outbox$/, () => readOutbox(ctx.outboxPath)],
  ];
}
