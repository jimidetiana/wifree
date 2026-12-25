import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export const DOUYIN_CLI = 'douyin-open-cli';

function defaultExec(file, args, { timeoutMs = 60_000, env } = {}) {
  return new Promise((resolve) => {
    const killSignal = args[0] === '--version' ? 'SIGKILL' : 'SIGTERM';
    execFile(file, args, { timeout: timeoutMs, killSignal, maxBuffer: 4 * 1024 * 1024, env }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        notFound: error?.code === 'ENOENT',
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
      });
    });
  });
}

// 安装探针与平台命令共享配置和路径优先级。每次执行时再定位，安装后无需重启服务。
export function createDouyinCli({
  exec = defaultExec, cliPath, env = process.env, dataDir, configDir, platform = process.platform,
} = {}) {
  const root = resolve(dataDir ?? env.AGENT_DESK_DATA_DIR ?? join(process.cwd(), 'data'));
  const credentialsDir = resolve(configDir ?? env.DOUYIN_OPEN_CLI_CONFIG_DIR ?? join(root, 'douyin-cli'));
  const directory = join(root, 'tools', 'douyin');
  const binary = platform === 'win32' ? DOUYIN_CLI + '.exe' : DOUYIN_CLI;
  const configured = cliPath || env.WIFREE_DOUYIN_CLI_PATH;
  const managed = join(directory, 'bin', binary);

  async function managedPath() {
    try {
      // 不沿工具目录内的符号链接执行外部程序。外部路径必须通过配置显式指定。
      for (const dir of [join(root, 'tools'), directory, join(directory, 'bin')]) {
        if (!(await lstat(dir)).isDirectory()) return null;
      }
      return (await lstat(managed)).isFile() ? managed : null;
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function execute(args, options, file) {
    await mkdir(credentialsDir, { recursive: true, mode: 0o700 });
    try { await chmod(credentialsDir, 0o700); } catch { /* Windows 等平台尽力设置 */ }
    const settings = { ...options, env: { ...process.env, ...env, DOUYIN_OPEN_CLI_CONFIG_DIR: credentialsDir } };
    if (file) return exec(file, args, settings);
    if (configured) {
      const result = await exec(configured, args, settings);
      if (!result.notFound) return result;
      const local = await managedPath();
      return local ? exec(local, args, settings) : result;
    }
    return exec(await managedPath() ?? DOUYIN_CLI, args, settings);
  }

  return { directory, binary, configured, managedPath, execute };
}
