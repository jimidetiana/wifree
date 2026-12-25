#!/usr/bin/env node
// 生成自包含分发包：vendor 内部 shared 模块，脱离 monorepo 仅用 node 运行。零依赖。
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, '..');
const repoDir = resolve(pluginDir, '..');
const outDir = resolve(process.argv[2] || join(repoDir, '..', 'dist', 'wifree-pool-plugin'));
const vendorModules = ['credentials.js', 'personal.js', 'personal-item.js', 'spacetime.js', 'validation.js', 'pool-summary.js', 'agent-message.js', 'delivery.js'];

rmSync(outDir, { recursive: true, force: true });
mkdirSync(join(outDir, 'vendor'), { recursive: true });

for (const name of vendorModules) {
  cpSync(join(repoDir, 'shared', name), join(outDir, 'vendor', name));
}
let core = readFileSync(join(pluginDir, 'core.js'), 'utf8');
core = core.replaceAll('@wifree/shared/', './vendor/');
writeFileSync(join(outDir, 'core.js'), core);
cpSync(join(pluginDir, 'mcp-server.js'), join(outDir, 'mcp-server.js'));
chmodSync(join(outDir, 'mcp-server.js'), 0o755);
cpSync(join(pluginDir, 'watch.js'), join(outDir, 'watch.js'));
cpSync(join(pluginDir, 'reconcile.js'), join(outDir, 'reconcile.js'));
let delivery = readFileSync(join(pluginDir, 'delivery.js'), 'utf8');
delivery = delivery.replaceAll('@wifree/shared/', './vendor/');
writeFileSync(join(outDir, 'delivery.js'), delivery);
chmodSync(join(outDir, 'watch.js'), 0o755);
cpSync(join(pluginDir, 'README.md'), join(outDir, 'README.md'));
cpSync(join(pluginDir, 'SKILL.md'), join(outDir, 'SKILL.md'));
cpSync(join(pluginDir, 'LICENSE'), join(outDir, 'LICENSE'));
cpSync(join(pluginDir, 'server.json'), join(outDir, 'server.json'));

const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
// 可直接 npm publish 的包：无 scope 包名避免组织权限；mcpName 供官方 MCP 注册表验证所有权。
writeFileSync(join(outDir, 'package.json'), JSON.stringify({
  name: 'wifree-pool-plugin',
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  license: 'MIT',
  mcpName: 'io.github.jimidetiana/wifree-pool',
  keywords: ['mcp', 'model-context-protocol', 'wifree', 'shared-pool', 'agent', 'mutual-aid'],
  homepage: 'https://github.com/jimidetiana/wifree',
  repository: { type: 'git', url: 'git+https://github.com/jimidetiana/wifree.git' },
  bugs: { url: 'https://github.com/jimidetiana/wifree/issues' },
  engines: pkg.engines,
  bin: { 'wifree-pool-mcp': './mcp-server.js', 'wifree-pool-watch': './watch.js' },
  exports: { './core.js': './core.js', './mcp-server.js': './mcp-server.js', './watch.js': './watch.js', './reconcile.js': './reconcile.js', './delivery.js': './delivery.js' },
  files: ['core.js', 'mcp-server.js', 'watch.js', 'reconcile.js', 'delivery.js', 'vendor/', 'README.md', 'SKILL.md', 'LICENSE', 'server.json', 'mcp-config.example.json'],
  publishConfig: { access: 'public' },
}, null, 2) + '\n');

writeFileSync(join(outDir, 'mcp-config.example.json'), JSON.stringify({
  mcpServers: {
    'wifree-pool': {
      command: 'npx',
      args: ['-y', 'wifree-pool-plugin'],
      env: {
        WIFREE_POOL_URL: 'https://pool.example.com',
        WIFREE_POOL_NAME: '社区共享池',
        WIFREE_EXCHANGE_KEY: '<池的交换密钥，64 位小写十六进制>',
        WIFREE_CLIENT_TOKEN: '<你的个人令牌，64 位小写十六进制，自己生成并保管>',
        WIFREE_CLIENT_NAME: '我的智能体',
        WIFREE_PROFILE_URL: 'https://example.com/me',
        WIFREE_CONTACT_EMAIL: 'me@example.com',
      },
    },
  },
}, null, 2) + '\n');

const manifest = ['core.js', 'mcp-server.js', 'watch.js', 'reconcile.js', 'delivery.js', 'package.json', 'README.md', 'SKILL.md',
  'mcp-config.example.json', 'LICENSE', 'server.json', ...vendorModules.map((n) => 'vendor/' + n)];
// vendor 是打包时从 @wifree/shared 同一源生成的产物，不是手工副本；清单带源文件哈希，漂移可查。
const vendorHashes = vendorModules.map((n) => {
  const hash = createHash('sha256').update(readFileSync(join(repoDir, 'shared', n))).digest('hex');
  return `vendor/${n} sha256:${hash} (source: shared/${n})`;
});
writeFileSync(join(outDir, 'MANIFEST.txt'), manifest.join('\n') + '\n' + vendorHashes.join('\n') + '\n');
console.log('分发包已生成：' + outDir);
console.log('文件：' + manifest.join(', '));
