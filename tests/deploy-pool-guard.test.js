import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

// 护栏映射回归：2026-12-23 开发池重建漏带 --env-file 误用主池密钥。
// dry-run 输出必须带对每个实例的 compose 文件、环境文件与项目名。
test('deploy-pool-guard dry-run 映射正确', (t) => {
  const cases = [
    ['main', 'compose.pool.yml', '.env', 'wifree-pool', '4181'],
    ['dev', 'compose.devpool.yml', '.env.devpool', 'wifree-devpool', '4183'],
  ];
  for (const [inst, compose, env, project, port] of cases) {
    const r = spawnSync('python3', ['scripts/deploy-pool-guard.py', '--instance', inst], { encoding: 'utf8' });
    if (r.error?.code === 'ENOENT') return t.skip('无 python3');
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /\[dry-run\]/);
    assert.ok(r.stdout.includes(`-f ${compose}`), r.stdout);
    assert.ok(r.stdout.includes(`--env-file ${env}`), r.stdout);
    assert.ok(r.stdout.includes(`-p ${project}`), r.stdout);
    assert.ok(r.stdout.includes(`:${port}/`), r.stdout);
  }
});

test('compose 文件项目名与护栏映射一致', () => {
  assert.match(readFileSync('compose.pool.yml', 'utf8'), /^name: wifree-pool$/m);
  assert.match(readFileSync('compose.devpool.yml', 'utf8'), /^name: wifree-devpool$/m);
});
