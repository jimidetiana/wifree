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
    // 两尾巴根治：冒烟短重试 + overlay 权限修复（.env* 强制 600）
    assert.match(r.stdout, /重试/);
    assert.match(r.stdout, /chmod a\+rX/);
    assert.match(r.stdout, /\.env\* 强制 600/);
  }
});

// 冒烟重试与权限修复的行为回归（直接 import 护栏模块跑假 fetch/临时目录）：
// 网关没起来时前两轮连接失败、第三轮通过应判 OK；一直失败超时判 FAIL；
// overlay 的 660 文件修成可读、.env 收紧 600、node_modules 不动。
test('deploy-pool-guard 冒烟重试与 overlay 权限修复', (t) => {
  const code = `
import importlib.util, os, pathlib, stat, tempfile
spec = importlib.util.spec_from_file_location("guard", "scripts/deploy-pool-guard.py")
g = importlib.util.module_from_spec(spec); spec.loader.exec_module(g)
# 前两轮连接失败，第三轮正常
calls = {"n": 0}
def flaky(url, timeout):
    calls["n"] += 1
    if calls["n"] <= 4:
        return "Connection refused"
    return 200 if url.endswith("/health") else 401
res = g.smoke("dev", timeout=5, interval=0.01, fetch=flaky)
assert all(p for *_, p in res), res
assert calls["n"] == 6, calls
# 一直失败：超时后判 FAIL（不无限重试）
res = g.smoke("dev", timeout=0.05, interval=0.01, fetch=lambda u, t: "down")
assert not any(p for *_, p in res), res
# 权限修复
with tempfile.TemporaryDirectory() as d:
    root = pathlib.Path(d)
    (root / "sub").mkdir(); os.chmod(root / "sub", 0o700)
    (root / "sub" / "code.js").write_text("x"); os.chmod(root / "sub" / "code.js", 0o660)
    (root / ".env").write_text("K=v"); os.chmod(root / ".env", 0o644)
    (root / ".env.devpool").write_text("K=v"); os.chmod(root / ".env.devpool", 0o664)
    (root / "node_modules").mkdir()
    (root / "node_modules" / "x.js").write_text("x"); os.chmod(root / "node_modules" / "x.js", 0o660)
    fixed, errors = g.fix_overlay_permissions(d)
    assert not errors, errors
    mode = lambda p: stat.S_IMODE(os.stat(p).st_mode)
    assert mode(root / "sub" / "code.js") & 0o444 == 0o444
    assert mode(root / "sub") & 0o555 == 0o555
    assert mode(root / ".env") == 0o600
    assert mode(root / ".env.devpool") == 0o600
    assert mode(root / "node_modules" / "x.js") == 0o660
print("GUARD_OK")
`;
  const r = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  if (r.error?.code === 'ENOENT') return t.skip('无 python3');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /GUARD_OK/);
});

test('compose 文件项目名与护栏映射一致', () => {
  assert.match(readFileSync('compose.pool.yml', 'utf8'), /^name: wifree-pool$/m);
  assert.match(readFileSync('compose.devpool.yml', 'utf8'), /^name: wifree-devpool$/m);
});
