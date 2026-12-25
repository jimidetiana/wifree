import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { renameSync } from 'node:fs';
import { mkdir, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { crc32, deflateRawSync, gzipSync } from 'node:zlib';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { createDependencyDownload, createDependencyInstaller, createStore } from '../personal-agent/server/modules/core/index.js';
import { createDouyinAdapter, createDouyinInstaller } from '../personal-agent/server/modules/videos/index.js';
import { makeTempDir } from './helpers/temp-dir.js';

const cli = 'douyin-open-cli';
const version = '1.0.12';
const versionUrl = 'https://open.douyin.com/api/douyin/v1/cli/version/';
const base = 'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/';
const manifestUrl = base + 'SHA256SUMS-' + version;
const release = Buffer.from(JSON.stringify({ err_no: 0, data: { latest_version: version } }));
const packageName = cli + '-' + version + '-linux-amd64.tar.gz';
const confirm = { confirm: true };
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex');
const binary = { name: cli, content: 'mock CLI' };
const skill = { name: 'skills/douyin-open-cli/SKILL.md', content: '# Mock' };
const ok = { code: 0, stdout: cli + ' version ' + version + '\n' };
const missing = { code: null, notFound: true, stdout: '' };

// 测试包内只有短文本。校验、解包、替换走真实实现，所有网络和进程调用都用 mock。
function tar(...entries) {
  const chunks = [];
  for (const { name, content = '', type = '0', link = '', prefix = '' } of entries) {
    const header = Buffer.alloc(512);
    const data = Buffer.from(content);
    header.write(name, 0);
    header.write(data.length.toString(8).padStart(11, '0'), 124);
    header.fill(32, 148, 156);
    header.write(type, 156);
    header.write(link, 157);
    header.write('ustar', 257);
    header.write(prefix, 345);
    header.write(header.reduce((a, b) => a + b, 0).toString(8).padStart(6, '0'), 148);
    chunks.push(header, data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]));
}

function zip(name, type = 0x8000) {
  const data = Buffer.from('mock exe');
  const packed = deflateRawSync(data);
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50);
  local.writeUInt16LE(8, 8);
  local.writeUInt32LE(crc32(data), 14);
  local.writeUInt32LE(packed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.write(name, 30);
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50);
  local.copy(central, 6, 4, 30);
  central.writeUInt16LE(type, 40);
  central.write(name, 46);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(1, 8);
  end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12);
  end.writeUInt32LE(local.length + packed.length, 16);
  return Buffer.concat([local, packed, central, end]);
}

function fixture(t, { archive = tar(binary, skill,
  { name: 'skills/douyin-open-cli/references', type: '5' },
  { name: 'skills/douyin-open-cli/references/video', type: '5' },
  { name: 'skills/douyin-open-cli/references/video/read.md', content: '# Read' }),
name = packageName, hash = sha(archive), ...options } = {}) {
  const dataDir = makeTempDir(t, 'wifree-cli-test-');
  const directory = join(dataDir, 'tools', 'douyin');
  const calls = [];
  const settings = {
    dataDir, env: {}, platform: 'linux', arch: 'x64', clock: () => 1234,
    exec: async () => ok,
    download: async (url) => {
      calls.push(url);
      if (url === versionUrl) return release;
      if (url === manifestUrl) return Buffer.from(hash + '  ' + name + '\n');
      assert.equal(url, base + name);
      return archive;
    },
    ...options,
  };
  return { installer: createDouyinInstaller(settings), calls, dataDir, directory, settings, hash };
}

async function finished(installer) {
  for (let i = 0; i < 500; i++) {
    const result = installer.status();
    if (result.state !== 'installing') return result;
    await delay(5);
  }
  assert.fail('安装超时');
}

test('confirmed install is single-flight, verifies in staging, records receipt and switches a live adapter', async (t) => {
  const commands = [];
  const { installer, calls, dataDir, directory, settings, hash } = fixture(t, {
    exec: async (file, args, options) => {
      commands.push([file, args, options]);
      if (file === cli) return missing;
      if (args[0] === 'auth') return { code: 0, stdout: '{"data":{"logged_in":false}}' };
      return ok;
    },
  });
  const adapter = createDouyinAdapter(settings);
  assert.equal((await adapter.detect()).installed, false);
  assert.equal(installer.status().state, 'idle');
  const first = installer.start(confirm);
  assert.equal((await installer.start(confirm)).stage, 'check');
  assert.equal((await first).state, 'installing');
  assert.deepEqual(await finished(installer), { state: 'done', stage: 'installed', version, reason: null });
  assert.deepEqual(calls, [versionUrl, manifestUrl, base + packageName]);
  const file = join(directory, 'bin', cli);
  assert.equal(await readFile(file, 'utf8'), binary.content);
  if (process.platform !== 'win32') assert.equal((await stat(file)).mode & 0o777, 0o755);
  assert.equal(await readFile(join(directory, skill.name), 'utf8'), skill.content);
  assert.deepEqual(JSON.parse(await readFile(join(directory, 'receipt.json'))), { version, installedAt: 1234, sha256: hash });
  assert.deepEqual(await readdir(join(dataDir, 'tools')), ['douyin']);
  assert.notEqual(commands[1][0], file);
  assert.deepEqual(commands[1][1], ['--version']);
  assert.equal(commands[1][2].env.DOUYIN_OPEN_CLI_CONFIG_DIR, join(dataDir, 'douyin-cli'));
  assert.equal((await adapter.detect()).installed, true);
  assert.deepEqual(commands.slice(-2).map(([path]) => path), [file, file]);
  assert.deepEqual(await installer.start(confirm), { state: 'done', stage: 'existing', version, reason: null });
  assert.equal(calls.length, 3);
});

test('configured CLI takes priority and skips all downloads', async (t) => {
  const paths = [];
  const { installer, calls, settings, directory } = fixture(t, {
    env: { WIFREE_DOUYIN_CLI_PATH: '/explicit' },
    exec: async (file) => { paths.push(file); return ok; },
  });
  await mkdir(join(directory, 'bin'), { recursive: true });
  await writeFile(join(directory, 'bin', cli), 'old');
  assert.equal((await installer.start(confirm)).version, version);
  await createDouyinAdapter(settings).detect();
  assert.deepEqual(paths, ['/explicit', '/explicit', '/explicit']);
  assert.deepEqual(calls, []);
});

test('wrong checksum never extracts, runs or writes to disk', async (t) => {
  let touched = false;
  const { installer, dataDir } = fixture(t, {
    hash: '0'.repeat(64), extract: async () => { touched = true; }, exec: async () => { touched = true; },
  });
  assert.equal((await installer.start(confirm)).state, 'installing');
  const status = await finished(installer);
  assert.equal(status.state, 'failed');
  assert.equal(status.stage, 'checksum');
  assert.match(status.reason, /SHA-256/);
  assert.deepEqual(await readdir(dataDir), []);
  assert.equal(touched, false);
});

test('tar whitelist rejects extra files, links, unsafe paths and duplicates without publishing', async (t) => {
  for (const extra of [
    { name: 'other' }, { name: 'skills/run.js' }, { name: 'skills/other/file.md' },
    { name: 'skills/s.md', type: '2', link: cli }, { name: 'skills/h.md', type: '1', link: cli },
    { name: '/skills/file.md' }, { name: 'skills/../evil.md' }, { name: '../skills/file.md' },
    { name: 'skills/..\\evil.md' }, { name: 'skills/a.md', prefix: '..' }, { name: 'skills/NUL.md' },
    { name: 'skills/alias.md', type: 'x' }, { name: 'skills/alias.md', type: '6' },
    binary, skill, { name: './' + cli }, { name: 'skills/douyin-open-cli/skill.md' },
  ]) {
    const { installer, dataDir } = fixture(t, { archive: tar(binary, skill, extra) });
    await installer.start(confirm);
    const result = await finished(installer);
    assert.equal(result.state, 'failed', JSON.stringify(extra));
    assert.equal(result.stage, 'extract');
    assert.match(result.reason, /白名单/);
    assert.deepEqual(await readdir(join(dataDir, 'tools')), []);
  }
});

test('failed version verification preserves old installation and allows a confirmed retry', async (t) => {
  let valid = false;
  const { installer, directory, dataDir } = fixture(t, {
    exec: async (file) => file === join(directory, 'bin', cli) ? { code: 1 }
      : valid ? ok : { code: 0, stdout: 'v0.0.1' },
  });
  await mkdir(join(directory, 'bin'), { recursive: true });
  const file = join(directory, 'bin', cli);
  await writeFile(file, 'old');
  await installer.start(confirm);
  const failure = await finished(installer);
  assert.equal(failure.state, 'failed');
  assert.match(failure.reason, /--version/);
  assert.equal(await readFile(file, 'utf8'), 'old');
  assert.deepEqual(await readdir(join(dataDir, 'tools')), ['douyin']);
  valid = true;
  await installer.start(confirm);
  assert.equal((await finished(installer)).state, 'done');
  assert.equal(await readFile(file, 'utf8'), binary.content);
  assert.deepEqual(await readdir(join(dataDir, 'tools')), ['douyin']);
});

test('dependency installer rolls back if the final rename fails after moving the old directory', async (t) => {
  const parent = makeTempDir(t);
  const directory = join(parent, 'example');
  await mkdir(directory);
  await writeFile(join(directory, 'old'), 'previous');
  const bytes = Buffer.from('new');
  let moves = 0;
  const installer = createDependencyInstaller({
    directory, currentVersion: async () => null,
    resolvePackage: async () => ({ version, sha256: sha(bytes) }),
    download: async () => bytes, extract: async () => {}, verify: async () => {},
    moveSync(from, to) {
      if (++moves === 2) throw new Error('simulated write failure');
      renameSync(from, to);
    },
  });
  await installer.start(confirm);
  const result = await finished(installer);
  assert.equal(result.state, 'failed');
  assert.equal(result.stage, 'replace');
  assert.equal(moves, 3);
  assert.deepEqual(await readdir(parent), ['example']);
  assert.equal(await readFile(join(directory, 'old'), 'utf8'), 'previous');
});

test('supported OS/CPU pairs select the official package and executable names', async (t) => {
  for (const [platform, os] of [['linux', 'linux'], ['darwin', 'darwin'], ['win32', 'windows']]) {
    for (const [arch, cpu] of [['x64', 'amd64'], ['arm64', 'arm64']]) {
      const windows = platform === 'win32';
      const name = [cli, version, os, cpu].join('-') + (windows ? '.zip' : '.tar.gz');
      const archive = windows ? zip(cli + '.exe') : tar(binary, { name: 'skills/', type: '5' }, { name: 'skills/a.md' });
      const { installer, directory, calls } = fixture(t, { platform, arch, name, archive });
      await installer.start(confirm);
      assert.equal((await finished(installer)).state, 'done', name);
      assert.equal(calls.at(-1), base + name);
      assert.equal(await readFile(join(directory, 'bin', cli + (windows ? '.exe' : '')), 'utf8'),
        windows ? 'mock exe' : binary.content);
    }
  }
  for (const [platform, arch] of [['freebsd', 'arm64'], ['linux', 'ia32']]) {
    const { installer, calls } = fixture(t, { platform, arch });
    await installer.start(confirm);
    assert.match((await finished(installer)).reason, /不支持/);
    assert.deepEqual(calls, []);
  }
});

test('Windows ZIP rejects symlinks and traversal under the same whitelist', async (t) => {
  for (const archive of [zip(cli + '.exe', 0xa000), zip('../' + cli + '.exe')]) {
    const { installer, dataDir } = fixture(t, {
      platform: 'win32', name: cli + '-' + version + '-windows-amd64.zip', archive,
    });
    await installer.start(confirm);
    assert.match((await finished(installer)).reason, /白名单/);
    assert.deepEqual(await readdir(join(dataDir, 'tools')), []);
  }
});

test('invalid versions and ambiguous or absent checksums stop before package download', async (t) => {
  const digest = 'f'.repeat(64);
  const record = digest + '  ' + packageName + '\n';
  for (const [metadata, manifest] of [
    [Buffer.from('{"data":{"latest_version":"../unknown"}}')], [Buffer.from('invalid')],
    [release, record + record], [release, record + '.other  ' + packageName], [release, record.replace(packageName, 'other')],
  ]) {
    const urls = [];
    const { installer, dataDir } = fixture(t, {
      download: async (url) => {
        urls.push(url);
        return url === versionUrl ? metadata : Buffer.from(manifest);
      },
    });
    await installer.start(confirm);
    assert.equal((await finished(installer)).state, 'failed');
    assert.deepEqual(urls, manifest ? [versionUrl, manifestUrl] : [versionUrl]);
    assert.deepEqual(await readdir(dataDir), []);
  }
});

test('downloads enforce HTTPS origins on every hop, cap declared and actual sizes, and time out', async () => {
  const origins = [new URL(versionUrl).origin, new URL(base).origin];
  for (const location of ['http://open.douyin.com/', 'https://open.douyin.com.invalid/',
    'https://user@open.douyin.com/', 'https://open.douyin.com:9443/']) {
    const calls = [];
    const download = createDependencyDownload({ origins, request: async (url, options) => {
      calls.push([url, options.redirect]);
      return new Response(null, { status: 302, headers: { location } });
    } });
    await assert.rejects(() => download(versionUrl, 1024), /HTTPS/);
    assert.deepEqual(calls, [[versionUrl, 'manual']]);
  }
  for (const response of [new Response('x', { headers: { 'content-length': '100' } }), new Response('abc')]) {
    const download = createDependencyDownload({ origins, request: async () => response });
    await assert.rejects(() => download(base, 2), /大小限制/);
  }
  const download = createDependencyDownload({ origins, timeoutMs: 5, request: async (url, { signal }) => {
    await delay(1000, null, { signal });
  } });
  await assert.rejects(() => download(base, 100), /超时/);
});

test('official metadata, redirected manifest and package use the bounded downloader end to end', async (t) => {
  const archive = tar(binary, skill);
  const urls = [];
  const installer = createDouyinInstaller({
    dataDir: makeTempDir(t), env: {}, platform: 'linux', arch: 'x64', exec: async () => ok,
    request: async (url, options) => {
      urls.push(url);
      assert.equal(options.redirect, 'manual');
      assert.ok(options.signal instanceof AbortSignal);
      if (url === versionUrl) return new Response(release);
      if (url === manifestUrl) return new Response(null, { status: 307, headers: { location: './checksums' } });
      if (url === base + 'checksums') return new Response(sha(archive) + ' *' + packageName + '\r\n');
      return new Response(archive);
    },
  });
  await installer.start(confirm);
  assert.equal((await finished(installer)).state, 'done');
  assert.deepEqual(urls, [versionUrl, manifestUrl, base + 'checksums', base + packageName]);
});

// 走真实路由、JSON 解析和主人鉴权，无需占用 TCP 端口。
function requestInstall(server, method, body, authorized = true) {
  const request = Readable.from(body ? [Buffer.from(JSON.stringify(body))] : []);
  request.method = method;
  request.url = '/api/videos/platforms/douyin/install' + (method === 'GET' ? '/status' : '');
  request.headers = { 'content-type': 'application/json', authorization: authorized ? 'Bearer test-owner' : '' };
  return new Promise((resolve) => {
    server.emit('request', request, {
      writeHead(code) { this.code = code; },
      end(json) { resolve({ code: this.code, body: JSON.parse(json) }); },
    });
  });
}

test('owner routes demand explicit boolean confirmation, expose progress, and only grant the assistant read access', async (t) => {
  const gate = Promise.withResolvers();
  let downloads = 0;
  const { installer, dataDir } = fixture(t, {
    download: async () => { downloads++; await gate.promise; return Buffer.from('invalid'); },
  });
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, {
    env: {}, dataDir, desiredStatePath: join(dataDir, 'desired.json'), videoInstallers: { douyin: installer },
    videoAdapters: { douyin: createDouyinAdapter({ dataDir, env: {}, exec: async () => missing }) },
  });
  const server = createHttpServer(desk, { previewKey: 'test-owner' });
  t.after(async () => { await desk.stop(); store.close(); });
  assert.equal((await requestInstall(server, 'POST', confirm, false)).code, 401);
  assert.equal((await requestInstall(server, 'GET', undefined, false)).code, 401);
  for (const body of [{}, { confirm: false }, { confirm: 'true' }, { confirm: 1 }]) {
    assert.equal((await requestInstall(server, 'POST', body)).code, 400);
  }
  assert.equal((await requestInstall(server, 'GET')).body.state, 'idle');
  assert.equal(downloads, 0);
  const start = await requestInstall(server, 'POST', confirm);
  assert.equal(start.code, 200);
  assert.equal(start.body.state, 'installing');
  assert.deepEqual((await requestInstall(server, 'POST', confirm)).body, start.body);
  assert.equal((await requestInstall(server, 'POST', {})).code, 400);
  const host = desk.assistantHost(async () => assert.fail());
  const limits = { writes: 0, poolWrites: 0 };
  const states = await executeAssistantTool(host, 'video_platforms', {}, limits);
  assert.deepEqual(states.platforms[0].install, start.body);
  assert.equal(host.installVideoPlatform, undefined);
  await assert.rejects(() => executeAssistantTool(host, 'video_platform_install', confirm, limits), /未知工具/);
  gate.resolve();
  const failure = await finished(installer);
  assert.equal(failure.state, 'failed');
  assert.equal(downloads, 1);
  assert.deepEqual((await requestInstall(server, 'GET')).body, failure);
});
