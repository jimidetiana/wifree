// publications 模块路由注册：只调用组装层传入的 desk 接口。
import { publishPersonal } from './index.js';
const publicationStatus = (result) => result.created ? 201 : 200;
export function routes(desk, ctx = {}) {
  return [
    ['POST', /^\/api\/publications$/, (_, body) => publishPersonal(desk, desk.tasks, body), publicationStatus],
    ['GET', /^\/api\/publications\/([^/]+)$/, (id) => desk.publicationStatus(id)],
    ['POST', /^\/api\/personal\/([\w-]+)\/([\w-]+)\/publish$/, (kind, body, { params }) => publishPersonal(desk, desk.tasks, { kind, id: params[1], item: body.draft, ttlSeconds: body.ttlSeconds }), publicationStatus],
  ];
}
