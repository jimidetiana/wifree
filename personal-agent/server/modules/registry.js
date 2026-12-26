// 模块注册表：组装层只从这里拿各模块路由；新增模块在此登记一行。
import { routes as core } from './core/routes.js';
import { routes as showcase } from './showcase/routes.js';
import { routes as publications } from './publications/routes.js';
import { routes as providers } from './providers/routes.js';
import { routes as chat } from './chat/routes.js';
import { routes as schedules } from './schedules/routes.js';
import { routes as agent_inbox } from './agent-inbox/routes.js';
import { routes as reconcile } from './reconcile/routes.js';
import { routes as pools } from './pools/routes.js';
import { routes as shop } from './shop/routes.js';
import { routes as rides } from './rides/routes.js';
import { routes as delivery } from './delivery/routes.js';
import { routes as dev_pages } from './dev-pages/routes.js';
import { routes as profile } from './profile/routes.js';
import { routes as memory } from './memory/routes.js';
import { routes as negotiation } from './negotiation/routes.js';
import { routes as videos } from './videos/routes.js';
import { routes as public_page } from './public-page/routes.js';
import { routes as pairing } from './pairing/routes.js';

export const moduleRoutes = [
  { name: 'core', routes: core },
  { name: 'showcase', routes: showcase },
  { name: 'publications', routes: publications },
  { name: 'providers', routes: providers },
  { name: 'chat', routes: chat },
  { name: 'schedules', routes: schedules },
  { name: 'agent-inbox', routes: agent_inbox },
  { name: 'reconcile', routes: reconcile },
  { name: 'pools', routes: pools },
  { name: 'shop', routes: shop },
  { name: 'rides', routes: rides },
  { name: 'delivery', routes: delivery },
  { name: 'dev-pages', routes: dev_pages },
  { name: 'profile', routes: profile },
  { name: 'memory', routes: memory },
  { name: 'negotiation', routes: negotiation },
  { name: 'videos', routes: videos },
  { name: 'public-page', routes: public_page },
  { name: 'pairing', routes: pairing },
];

export function allModuleRoutes(desk, ctx) {
  return moduleRoutes.flatMap((m) => m.routes(desk, ctx));
}
