#!/usr/bin/env node
// 模块边界守卫：跨模块 import 只能走对方 index.js（公共接口），禁止直达内部文件。
// 组装层（server/desk.js、http.js、index.js、client/App.jsx、main.jsx）同样只能 import 模块 index。
// 例外：tests 可直达模块内部文件做单元测试；模块内部文件互相 import 不受限。
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const scanRoots = ['personal-agent/server', 'personal-agent/client'];
const violations = [];

function* walk(dir) {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) yield* walk(path);
    else if (/\.(js|jsx|mjs)$/.test(name)) yield path;
  }
}

for (const scanRoot of scanRoots) {
  for (const file of walk(join(root, scanRoot))) {
    const rel = relative(root, file);
    const parts = rel.split('/');
    const ownModule = parts[2] === 'modules' ? parts[3] : null;
    const source = readFileSync(file, 'utf8');
    for (const match of source.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
      const target = relative(root, resolve(dirname(file), match[1]));
      const t = target.split('/');
      if (t[0] !== 'personal-agent' || t[2] !== 'modules') continue;
      if (t.length === 4) continue; // modules/registry.js 组装登记表
      if (t[3] === ownModule) continue;
      if (t.length === 5 && t[4] === 'index.js') continue;
      if (t.length === 5 && t[4] === 'routes.js' && parts[2] === 'modules' && parts[3] === undefined) continue;
      // registry.js 是组装层登记表，允许 import 各模块 routes.js
      if (rel.endsWith('modules/registry.js') && t[4] === 'routes.js') continue;
      violations.push(`${rel} -> ${match[1]}（跨模块必须走 modules/${t[3]}/index.js）`);
    }
  }
}

if (violations.length) {
  console.error('模块边界违规：\n' + violations.join('\n'));
  process.exit(1);
}
console.log('模块边界检查通过：跨模块 import 全部经 index.js 公共接口。');
