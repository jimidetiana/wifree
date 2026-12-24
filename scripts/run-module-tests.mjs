#!/usr/bin/env node
// 按模块跑测试：npm run test:module -- shop（无参数列出模块与对应测试文件）
import { spawnSync } from 'node:child_process';

export const moduleTests = {
  'pool-plugin': ['tests/pool-plugin.test.js', 'tests/pool-plugin-pack.test.js', 'tests/pool-protocol-v2.test.js', 'tests/pool-watch.test.js', 'tests/pool-reconcile.test.js', 'tests/agent-contact.test.js'],
  'agent-inbox': ['tests/agent-contact.test.js'],
  assistant: ['tests/assistant-tools.test.js', 'tests/assistant-pool-intent.test.js'],
  shop: ['tests/shop.test.js', 'tests/geo-delivery.test.js'],
  delivery: ['tests/geo-delivery.test.js', 'tests/geocode.test.js'],
  'dev-pages': ['tests/dev-pages.test.js'],
  'dev-panel': ['tests/dev-panel.test.js'],
  memory: ['tests/memory.test.js'],
  negotiation: ['tests/negotiation.test.js'],
  pools: ['tests/pools.test.js', 'tests/pool-unified.test.js'],
  profile: ['tests/assistant-tools.test.js'],
  publications: ['tests/publications.test.js', 'tests/personal.test.js'],
  providers: ['tests/providers.test.js'],
  chat: ['tests/chat.test.js'],
  schedules: ['tests/timing.test.js'],
  reconcile: ['tests/personal-inbox.test.js', 'tests/pool-reconcile.test.js'],
  showcase: ['tests/personal-inbox.test.js'],
  exchange: ['tests/exchange.test.js'],
  core: ['tests/desk.test.js', 'tests/http.test.js', 'tests/tasks.test.js', 'tests/spacetime.test.js', 'tests/deploy-pool-guard.test.js'],
  'backend-shell': ['tests/backend-shell.test.js'],
};

const name = process.argv[2];
if (!name || !moduleTests[name]) {
  console.log('用法：npm run test:module -- <模块>\n可用模块：' + Object.keys(moduleTests).join(', '));
  process.exit(name ? 1 : 0);
}
const result = spawnSync(process.execPath, ['--test', ...moduleTests[name]], { stdio: 'inherit' });
process.exit(result.status ?? 1);
