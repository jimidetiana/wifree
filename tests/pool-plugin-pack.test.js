import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const repo = new URL('..', import.meta.url).pathname;

function mcpCall(dir, messages, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [join(dir, 'mcp-server.js')], {
      cwd: dir, env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let buf = '';
    const replies = [];
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        if (line.trim()) replies.push(JSON.parse(line));
        if (replies.length === messages.length) { child.kill(); resolve(replies); }
      }
    });
    child.on('error', reject);
    setTimeout(() => { child.kill(); reject(new Error('mcp timeout')); }, 10000);
    for (const m of messages) child.stdin.write(JSON.stringify(m) + '\n');
  });
}

test('分发包自包含：干净目录仅 node 可启动 MCP', async () => {
  const tmp = mkdtempSync(join(tmpdir(), 'pool-pack-'));
  try {
    const out = join(tmp, 'pkg');
    execFileSync('node', [join(repo, 'pool-plugin/scripts/pack.mjs'), out], { stdio: 'pipe' });
    const clean = join(tmp, 'clean');
    cpSync(out, clean, { recursive: true });
    const pkg = JSON.parse(readFileSync(join(clean, 'package.json'), 'utf8'));
    assert.equal(pkg.dependencies, undefined);
    const core = readFileSync(join(clean, 'core.js'), 'utf8');
    assert.ok(!core.includes('@wifree/shared'));
    const config = JSON.parse(readFileSync(join(clean, 'mcp-config.example.json'), 'utf8'));
    assert.ok(config.mcpServers['wifree-pool'].env.WIFREE_POOL_URL);
    assert.ok(readdirSync(clean).includes('MANIFEST.txt'));
    const replies = await mcpCall(clean, [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'pool_list', arguments: {} } },
    ], { WIFREE_DIRECTORY_URL: 'off' });
    assert.equal(replies[0].result.serverInfo.name, 'wifree-pool-plugin');
    assert.equal(replies[0].result.serverInfo.version, '0.4.0');
    assert.equal(replies[1].result.tools.length, 11);
    assert.ok(!replies[2].result.isError);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('README 中 MCP 配置 JSON 可解析且字段一致', () => {
  const readme = readFileSync(join(repo, 'pool-plugin/README.md'), 'utf8');
  const blocks = [...readme.matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]);
  assert.ok(blocks.length >= 1);
  const parsed = blocks.map((b) => JSON.parse(b));
  const env = parsed[0].mcpServers['wifree-pool'].env;
  for (const key of ['WIFREE_POOL_URL', 'WIFREE_EXCHANGE_KEY', 'WIFREE_CLIENT_TOKEN', 'WIFREE_CLIENT_NAME']) {
    assert.ok(key in env, key);
  }
});

test('通过 bin 符号链接启动 MCP 服务（npx 路径）', async () => {
  const { symlinkSync } = await import('node:fs');
  const tmp = mkdtempSync(join(tmpdir(), 'wifree-bin-link-'));
  try {
    // 打包到临时目录（pack.mjs 会对临时产物 chmod +x），不依赖工作区源文件执行位。
    const out = join(tmp, 'pkg');
    execFileSync(process.execPath, [join(repo, 'pool-plugin/scripts/pack.mjs'), out], { stdio: 'pipe' });
    const link = join(tmp, 'wifree-pool-mcp');
    symlinkSync(join(out, 'mcp-server.js'), link);
    const replies = await new Promise((resolve, reject) => {
      const child = spawn(link, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      const out = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error('符号链接启动无响应')); }, 10000);
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.trim()) out.push(JSON.parse(line));
        }
        if (out.length >= 1) { clearTimeout(timer); child.kill(); resolve(out); }
      });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }) + '\n');
    });
    assert.equal(replies[0].result.serverInfo.name, 'wifree-pool-plugin');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
