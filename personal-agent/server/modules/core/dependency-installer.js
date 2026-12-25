// 模块只提供固定的发行源、选包规则、解包器和版本探针。HTTP 请求只能确认安装。
import { createHash } from 'node:crypto';
import { renameSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { InputError } from '@wifree/shared/validation.js';

// 每一跳都检查 origin，超时覆盖重定向和读取正文，不能只相信 Content-Length。
export function createDependencyDownload({ origins, request = fetch, timeoutMs = 60_000 }) {
  return async function download(address, maxBytes) {
    const signal = AbortSignal.timeout(timeoutMs);
    let url = new URL(address);
    try {
      for (let hop = 0; hop <= 3; hop++) {
        if (url.protocol !== 'https:' || url.username || url.password || !origins.includes(url.origin)) {
          throw new InputError('安装下载仅允许官方 HTTPS 地址。');
        }
        const response = await request(url.href, { redirect: 'manual', signal, headers: { 'Accept-Encoding': 'identity' } });
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (!location) throw new InputError('下载重定向缺少目标地址。');
          url = new URL(location, url);
          continue;
        }
        if (response.status !== 200 || !response.body) {
          await response.body?.cancel();
          throw new InputError('官方源下载失败（HTTP ' + response.status + '）。');
        }
        if (Number(response.headers.get('content-length')) > maxBytes) {
          await response.body.cancel();
          throw new InputError('下载文件超过大小限制。');
        }
        const chunks = [];
        let size = 0;
        for await (const chunk of response.body) {
          size += chunk.byteLength;
          if (size > maxBytes) throw new InputError('下载文件超过大小限制。');
          chunks.push(chunk);
        }
        return Buffer.concat(chunks, size);
      }
      throw new InputError('下载重定向次数过多。');
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError(signal.aborted ? '下载超时，请重试。' : '无法连接官方源，请检查网络后重试。');
    }
  };
}

// 暂存目录和目标同属一个文件系统。校验、试运行、回执全部完成后才移动旧目录。
async function replaceDirectory(directory, moveSync, prepare) {
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  if (!(await lstat(parent)).isDirectory()) throw new InputError('工具目录必须是普通目录。');
  const temp = await mkdtemp(join(parent, '.' + basename(directory) + '-'));
  const staged = join(temp, 'new');
  const backup = join(temp, 'previous');
  let hasBackup = false;
  try {
    await mkdir(staged, { mode: 0o700 });
    await prepare(staged);
    const previous = await lstat(directory).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    // 非空目录无法直接覆盖。只在连续的同盘 rename 之间不让出事件循环，避免本进程读到空档。
    if (previous) {
      if (!previous.isDirectory()) throw new InputError('安装位置必须是普通目录。');
      moveSync(directory, backup);
      hasBackup = true;
    }
    try {
      moveSync(staged, directory);
    } catch (error) {
      if (hasBackup) {
        try {
          moveSync(backup, directory);
          hasBackup = false;
        } catch {
          throw new InputError('恢复失败，旧版保留在工具目录 ' + basename(temp) + '/previous。');
        }
      }
      throw error;
    }
    hasBackup = false;
  } finally {
    // 恢复也失败时绝不能删掉唯一的备份。
    await rm(hasBackup ? staged : temp, { recursive: true, force: true }).catch(() => {});
  }
}

export function createDependencyInstaller({
  directory, currentVersion, resolvePackage, download, maxBytes, extract, verify, clock = Date.now, moveSync = renameSync,
}) {
  let state = { state: 'idle', stage: null, reason: null, version: null };
  const status = () => ({ ...state });
  const progress = (stage, version = state.version) => { state = { ...state, stage, version }; };
  function fail(error) {
    const reason = error instanceof InputError ? error.message
      : error?.code === 'ENOSPC' ? '安装空间不足。'
        : '安装失败，请检查工具目录权限后重试。';
    state = { ...state, state: 'failed', reason };
  }

  async function install() {
    const pkg = await resolvePackage(progress);
    progress('download', pkg.version);
    const bytes = await download(pkg.url, maxBytes);
    progress('checksum');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== pkg.sha256) throw new InputError('安装包 SHA-256 校验失败。');
    progress('extract');
    await replaceDirectory(directory, moveSync, async (staged) => {
      await extract(bytes, staged, pkg);
      progress('verify');
      await verify(staged, pkg.version);
      const receipt = { version: pkg.version, installedAt: clock(), sha256 };
      await writeFile(join(staged, 'receipt.json'), JSON.stringify(receipt) + '\n', { flag: 'wx', mode: 0o600 });
      progress('replace');
    });
    state = { ...state, state: 'done', stage: 'installed' };
  }

  async function start(body) {
    if (body?.confirm !== true) throw new InputError('请先确认安装。');
    if (state.state === 'installing') return status();
    // 在第一个 await 前占用任务，连并发探测也只做一次。已安装时 POST 直接返回版本。
    state = { state: 'installing', stage: 'check', reason: null, version: null };
    try {
      const version = await currentVersion();
      if (version) state = { ...state, state: 'done', stage: 'existing', version };
      else void install().catch(fail);
    } catch (error) {
      fail(error);
    }
    return status();
  }

  return { start, status };
}
