import { chmod } from 'node:fs/promises';
import { join } from 'node:path';
import { InputError } from '@wifree/shared/validation.js';
import { createDependencyDownload, createDependencyInstaller } from '../core/index.js';
import { extractDouyinArchive } from './douyin-archive.js';
import { createDouyinCli, DOUYIN_CLI } from './douyin-cli.js';

const versionUrl = 'https://open.douyin.com/api/douyin/v1/cli/version/';
const releaseBase = 'https://lf-aihub.douyinpic.com/obj/developer/douyin-open-cli/';
const origins = [new URL(versionUrl).origin, new URL(releaseBase).origin];
const versionPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(bytes) {
  let response;
  try { response = JSON.parse(bytes.toString('utf8')); } catch { /* 下方统一拒绝 */ }
  const data = response?.data ?? response;
  const raw = data?.latest_version ?? data?.version;
  const version = typeof raw === 'string' ? raw.trim() : '';
  if (response?.err_no || data?.error_code || version.length > 80 || !versionPattern.test(version)) {
    throw new InputError('抖音官方版本接口未返回有效版本号。');
  }
  return version;
}

function selectPackage(manifest, stem, platform) {
  // 只使用自己拼出的精确文件名，不信任响应中可能出现的 URL、路径或其它平台的散列。
  const entries = manifest.toString('utf8').split(/\r?\n/).map((line) => line.trim().split(/\s+\*?/));
  for (const format of platform === 'win32' ? ['zip', 'tar.gz'] : ['tar.gz']) {
    const name = stem + '.' + format;
    const matches = entries.filter(([, file]) => file === name);
    if (!matches.length) continue;
    if (matches.length !== 1 || matches[0].length !== 2 || !/^[a-fA-F0-9]{64}$/.test(matches[0][0])) {
      throw new InputError('官方 SHA-256 清单存在重复或无效记录。');
    }
    return { format, url: releaseBase + name, sha256: matches[0][0].toLowerCase() };
  }
  throw new InputError('官方 SHA-256 清单缺少当前系统和架构的安装包。');
}

export function createDouyinInstaller(options = {}) {
  const {
    platform = process.platform, arch = process.arch, clock, request,
    download = createDependencyDownload({ origins, request }), extract = extractDouyinArchive,
  } = options;
  const cli = createDouyinCli(options);

  async function resolvePackage(progress) {
    if (!['linux', 'darwin', 'win32'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
      throw new InputError('抖音 CLI 暂不支持此系统或架构（' + platform + '/' + arch + '）。');
    }
    const os = platform === 'win32' ? 'windows' : platform;
    const cpu = arch === 'x64' ? 'amd64' : arch;
    progress('version');
    const version = parseVersion(await download(versionUrl, 64 * 1024));
    progress('manifest', version);
    const manifest = await download(releaseBase + 'SHA256SUMS-' + version, 256 * 1024);
    const stem = [DOUYIN_CLI, version, os, cpu].join('-');
    return { ...selectPackage(manifest, stem, platform), version, binary: cli.binary };
  }

  async function probe(file) {
    const result = await cli.execute(['--version'], { timeoutMs: 10_000 }, file);
    if (result.notFound) return null;
    if (result.code !== 0) {
      if (file === cli.configured) throw new InputError('指定的抖音 CLI 无法运行，请检查 WIFREE_DOUYIN_CLI_PATH。');
      return null;
    }
    const line = String(result.stdout || result.stderr || '').trim().split('\n')[0].slice(0, 120);
    return line.match(/\b[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/)?.[1] || line || null;
  }

  return createDependencyInstaller({
    directory: cli.directory, clock, resolvePackage, download, maxBytes: 64 * 1024 * 1024, extract,
    async currentVersion() {
      if (cli.configured) {
        const version = await probe(cli.configured);
        if (version) return version;
      }
      const file = await cli.managedPath();
      return file ? probe(file) : null;
    },
    async verify(staged, version) {
      const file = join(staged, 'bin', cli.binary);
      await chmod(file, 0o755);
      if (await probe(file) !== version) throw new InputError('抖音 CLI --version 验证失败，无法运行或版本不符。');
    },
  });
}
