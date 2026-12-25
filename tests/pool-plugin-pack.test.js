import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PLUGIN_VERSION, createPoolPlugin } from '../pool-plugin/core.js';
import { createMcpHandler, poolTools } from '../pool-plugin/mcp-server.js';

const repo = new URL('..', import.meta.url).pathname;
const EXPECTED_VERSION = '0.4.0';
const EXPECTED_TOOLS = [
  'pool_list', 'pool_directory_register', 'pool_connect', 'pool_selftest', 'pool_publish',
  'pool_my_publications', 'pool_search', 'pool_invite', 'pool_agent_message', 'pool_desired_state', 'pool_inbox',
];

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
    assert.equal(pkg.version, EXPECTED_VERSION);
    const packedServerJson = JSON.parse(readFileSync(join(clean, 'server.json'), 'utf8'));
    assert.equal(packedServerJson.version, EXPECTED_VERSION);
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
    assert.equal(replies[0].result.serverInfo.version, EXPECTED_VERSION);
    assert.equal(replies[1].result.tools.length, 11);
    assert.deepEqual(replies[1].result.tools.map((t) => t.name), EXPECTED_TOOLS);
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
  const tmp = mkdtempSync(join(tmpdir(), 'wifree-bin-link-'));
  try {
    // 打包到临时目录（pack.mjs 会对临时产物 chmod +x），不依赖工作区源文件执行位。
    const out = join(tmp, 'pkg');
    execFileSync(process.execPath, [join(repo, 'pool-plugin/scripts/pack.mjs'), out], { stdio: 'pipe' });
    const link = join(tmp, 'wifree-pool-mcp');
    symlinkSync(join(out, 'mcp-server.js'), link);
    const requests = [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
    ];
    const replies = await new Promise((resolve, reject) => {
      const child = spawn(link, [], { stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      const collected = [];
      const timer = setTimeout(() => { child.kill(); reject(new Error('符号链接启动无响应')); }, 10000);
      child.stdout.on('data', (d) => {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          if (line.trim()) collected.push(JSON.parse(line));
        }
        if (collected.length >= requests.length) { clearTimeout(timer); child.kill(); resolve(collected); }
      });
      child.on('error', (e) => { clearTimeout(timer); reject(e); });
      for (const req of requests) child.stdin.write(JSON.stringify(req) + '\n');
    });
    assert.equal(replies[0].result.serverInfo.name, 'wifree-pool-plugin');
    assert.equal(replies[0].result.serverInfo.version, EXPECTED_VERSION);
    assert.equal(replies[1].result.tools.length, 11);
    assert.deepEqual(replies[1].result.tools.map((t) => t.name), EXPECTED_TOOLS);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('版本单一来源与文档工具清单一致性守护', async () => {
  const pluginPkg = JSON.parse(readFileSync(join(repo, 'pool-plugin/package.json'), 'utf8'));
  const serverJson = JSON.parse(readFileSync(join(repo, 'pool-plugin/server.json'), 'utf8'));
  assert.equal(pluginPkg.version, EXPECTED_VERSION);
  assert.equal(PLUGIN_VERSION, pluginPkg.version);
  assert.equal(serverJson.version, pluginPkg.version);
  assert.ok(Array.isArray(serverJson.packages) && serverJson.packages.length >= 1);
  for (const item of serverJson.packages) {
    assert.equal(item.version, pluginPkg.version);
  }

  const plugin = createPoolPlugin({ options: { directoryUrl: 'off' } });
  const tools = poolTools(plugin);
  assert.equal(tools.length, 11);
  assert.deepEqual(tools.map((t) => t.name), EXPECTED_TOOLS);
  const handle = createMcpHandler(plugin);
  const init = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } });
  assert.equal(init.result.serverInfo.version, pluginPkg.version);

  // README 工具表格精确匹配 11 个工具
  const readme = readFileSync(join(repo, 'pool-plugin/README.md'), 'utf8');
  const readmeTools = [...readme.matchAll(/^\|\s*`(pool_[a-z_]+)`\s*\|/gm)].map((m) => m[1]);
  assert.equal(readmeTools.length, 11);
  assert.deepEqual([...readmeTools].sort(), [...EXPECTED_TOOLS].sort());

  // 关键文档均覆盖全部 11 个工具名
  const docsWithFullToolList = [
    'pool-plugin/README.md',
    'pool-plugin/SKILL.md',
    'docs/install-update.md',
    'docs/pool-plugin.md',
    'docs/pool-protocol-v2.md',
    'docs/agent-setup.md',
    'docs/github-install.md',
    'docs/release-0.4.0.md',
  ];
  for (const rel of docsWithFullToolList) {
    const content = readFileSync(join(repo, rel), 'utf8');
    for (const toolName of EXPECTED_TOOLS) {
      assert.ok(content.includes(toolName), `${rel} 缺少工具说明：${toolName}`);
    }
  }

  // install-update.md 如实标明 0.4.0 尚未发布、当前 npm 最新仍 0.3.2
  const installDoc = readFileSync(join(repo, 'docs/install-update.md'), 'utf8');
  assert.match(installDoc, /0\.4\.0/);
  assert.match(installDoc, /尚未发布/);
  assert.match(installDoc, /0\.3\.2/);
});
