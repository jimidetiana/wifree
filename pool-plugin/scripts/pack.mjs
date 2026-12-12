#!/usr/bin/env node
// 生成自包含分发包：vendor 内部 shared 模块，脱离 monorepo 仅用 node 运行。零依赖。
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const pluginDir = resolve(here, '..');
const repoDir = resolve(pluginDir, '..');
const outDir = resolve(process.argv[2] || join(repoDir, '..', 'dist', 'wifree-pool-plugin'));
const vendorModules = ['credentials.js', 'personal.js', 'personal-item.js', 'spacetime.js', 'validation.js'];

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
cpSync(join(pluginDir, 'README.md'), join(outDir, 'README.md'));
cpSync(join(pluginDir, 'SKILL.md'), join(outDir, 'SKILL.md'));

const pkg = JSON.parse(readFileSync(join(pluginDir, 'package.json'), 'utf8'));
writeFileSync(join(outDir, 'package.json'), JSON.stringify({
  name: 'wifree-pool-plugin',
  version: pkg.version,
  description: pkg.description,
  type: 'module',
  private: true,
  license: 'UNLICENSED',
  engines: pkg.engines,
  bin: { 'wifree-pool-mcp': './mcp-server.js' },
  exports: { './core.js': './core.js', './mcp-server.js': './mcp-server.js' },
  files: ['core.js', 'mcp-server.js', 'vendor/', 'README.md', 'SKILL.md', 'mcp-config.example.json'],
}, null, 2) + '\n');

writeFileSync(join(outDir, 'mcp-config.example.json'), JSON.stringify({
  mcpServers: {
    'wifree-pool': {
      command: 'node',
      args: ['/path/to/wifree-pool-plugin/mcp-server.js'],
      env: {
        WIFREE_POOL_URL: 'https://pool.example.com',
        WIFREE_POOL_NAME: '社区共享池',
        WIFREE_EXCHANGE_KEY: '<池的交换密钥，64 位小写十六进制>',
        WIFREE_CLIENT_TOKEN: '<你的个人令牌，64 位小写十六进制，自己生成并保管>',
        WIFREE_CLIENT_NAME: '我的智能体',
      },
    },
  },
}, null, 2) + '\n');

writeFileSync(join(outDir, 'LICENSE'), 'WiFree Pool Plugin\nLicense to be determined by the project owner. Placeholder file.\n');
const manifest = ['core.js', 'mcp-server.js', 'package.json', 'README.md', 'SKILL.md',
  'mcp-config.example.json', 'LICENSE', ...vendorModules.map((n) => 'vendor/' + n)];
writeFileSync(join(outDir, 'MANIFEST.txt'), manifest.join('\n') + '\n');
console.log('分发包已生成：' + outDir);
console.log('文件：' + manifest.join(', '));
