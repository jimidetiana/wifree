// 抖音平台适配器：经官方 douyin-open-cli 与平台说话（设计见
// wifree-video-module-design-2026-12-25.md）。WiFree 不接触抖音密码/token，
// 扫码 OAuth 凭据由 CLI 自己保管；未安装/未授权时明确降级，绝不假装成功。
// exec 可注入方便测试 mock。
//
// 真机核对（2026-12-25，官方 CLI 1.0.12 linux/amd64）：
// - 命令面只有 auth(login/logout/status)、video(list/parse/text)、
//   user favorites、self update。**没有 upload/publish/评论/搜索命令**，
//   与早期报道的 37 命令不符——发布能力当前不存在，publish 如实报
//   platform_unsupported，不组装假命令。
// - `video list --count N`（1-30）查自己作品；`auth status` 返回 JSON
//   {ok,data:{logged_in,credential_status,...}}，可作授权探针。
// - CLI 路径：env WIFREE_DOUYIN_CLI_PATH 优先，其次为个人端工具目录，最后为 PATH 里的
//   douyin-open-cli。凭据目录由 CLI 管，DOUYIN_OPEN_CLI_CONFIG_DIR 可指定，
//   工作站进程与扫码登录须用同一配置目录才共享登录态。
import { readFile, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import { InputError } from '@wifree/shared/validation.js';
import { createDouyinCli, DOUYIN_CLI } from './douyin-cli.js';

export { DOUYIN_CLI };

export class PlatformError extends InputError {
  constructor(code, message, status = 409, hint = '') {
    super(message, status);
    this.code = code;
    this.hint = hint;
  }
}

export const notInstalledHint = '未检测到 douyin-open-cli。可一键安装并扫码登录以同步抖音作品，本地视频库不受影响。';

export const publishUnsupportedHint = '当前官方 douyin-open-cli（1.0.12 真机核对）没有 upload/publish 命令，'
  + '只能查作品列表/逐字稿/收藏，无法经 CLI 发布。发布流水线保留预览与确认，'
  + '等官方开放投稿命令后再接通执行。';

// 发布命令组装（纯函数）：真机核对后确认无发布命令，返回 unsupported 标记，
// 不再组装不存在的 `video publish --file ...` 假命令。
export function buildPublishCommand(video, publication, { dryRun = false } = {}) {
  return {
    file: DOUYIN_CLI,
    args: [],
    unsupported: true,
    dryRun,
    title: publication.titleOverride || video.title,
    note: publishUnsupportedHint,
  };
}

function parseJson(text) {
  try { return JSON.parse(text); } catch { return null; }
}

function normalizeExpiresAt(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.round(value < 1e12 ? value * 1000 : value);
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function statusData(parsed) {
  return parsed?.data && typeof parsed.data === 'object' ? parsed.data : null;
}

function statusIsPending(data) {
  return ['pending', 'authorizing', 'waiting'].includes(String(data?.status ?? data?.state ?? '').toLowerCase())
    || data?.pending === true;
}

function normalizeLoginState(data, now = Date.now()) {
  const expiresAt = normalizeExpiresAt(data?.expires_at ?? data?.expiresAt);
  if (statusIsPending(data)) {
    if (expiresAt && expiresAt <= now) return { state: 'expired', expiresAt };
    return { state: 'pending', ...(expiresAt ? { expiresAt } : {}) };
  }
  const credentialStatus = String(data?.credential_status ?? '').toLowerCase();
  if ((expiresAt && expiresAt <= now) || data?.reauthorization_required === true
    || /expired|expire|invalid|revoked/i.test(credentialStatus)) {
    return { state: 'expired', ...(expiresAt ? { expiresAt } : {}) };
  }
  if (data?.logged_in === true) {
    return { state: 'connected', ...(expiresAt ? { expiresAt } : {}) };
  }
  return { state: 'disconnected', ...(expiresAt ? { expiresAt } : {}) };
}

// video list 输出形状：信封 {ok,data:...}，data 内列表键名待真机登录后核对，
// 兼容 data 数组 / data.{list|videos|items|aweme_list} / 顶层同名键。
function extractItems(parsed) {
  if (Array.isArray(parsed)) return parsed;
  const scopes = [parsed?.data, parsed];
  for (const scope of scopes) {
    if (Array.isArray(scope)) return scope;
    if (scope && typeof scope === 'object') {
      for (const key of ['list', 'videos', 'items', 'aweme_list', 'data']) {
        if (Array.isArray(scope[key])) return scope[key];
      }
    }
  }
  return null;
}

function normalizePublishedAt(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null;
  // 秒级时间戳转毫秒（create_time 常见秒级，MaxTime 口径为毫秒）。
  return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

export function createDouyinAdapter(options = {}) {
  const { execute } = createDouyinCli(options);
  const qrDirectory = options.qrTempDir ?? tmpdir();
  let pendingLoginExpiresAt = null;

  async function run(args, options) {
    const result = await execute(args, options);
    if (result.notFound) {
      throw new PlatformError('platform_not_installed', notInstalledHint, 409, notInstalledHint);
    }
    const parsed = parseJson(result.stdout);
    if (result.code !== 0 || parsed?.ok === false) {
      const detail = String(
        parsed?.error?.message ?? parsed?.message ?? result.stderr ?? result.stdout ?? '',
      ).trim().slice(0, 500);
      if (/unauthor|login|auth|credential|登录|授权|过期/i.test(detail)) {
        throw new PlatformError('platform_unauthorized',
          '抖音授权已过期或未登录，请重新扫码登录（douyin-open-cli auth login，授权约 6 小时有效）。' + (detail ? ' CLI 返回：' + detail : ''));
      }
      throw new PlatformError('platform_cli_error',
        'douyin-open-cli 执行失败（退出码 ' + result.code + '）' + (detail ? '：' + detail : '。'));
    }
    return result.stdout;
  }

  async function loginStatus() {
    const completeResult = await execute(['auth', 'login', '--complete'], { timeoutMs: 15_000 });
    if (completeResult.notFound) {
      throw new PlatformError('platform_not_installed', notInstalledHint, 409, notInstalledHint);
    }
    const completeParsed = parseJson(completeResult.stdout);
    const complete = statusData(completeParsed);
    const completeState = complete && statusIsPending(complete) ? normalizeLoginState(complete) : null;
    if (completeState) {
      if (completeState.state === 'pending') pendingLoginExpiresAt = completeState.expiresAt ?? pendingLoginExpiresAt;
      else pendingLoginExpiresAt = null;
    }

    const statusResult = await execute(['auth', 'status'], { timeoutMs: 15_000 });
    if (statusResult.notFound) {
      throw new PlatformError('platform_not_installed', notInstalledHint, 409, notInstalledHint);
    }
    const parsed = parseJson(statusResult.stdout);
    const data = statusData(parsed);
    if (statusResult.code !== 0 || parsed?.ok === false || !data) {
      const detail = String(parsed?.error?.message ?? parsed?.message ?? statusResult.stderr ?? '').trim().slice(0, 500);
      if (/unauthor|login|auth|credential|登录|授权|过期/i.test(detail)) {
        return completeState?.state === 'pending' ? completeState : { state: 'disconnected' };
      }
      if (completeState?.state === 'pending') return completeState;
      throw new PlatformError('platform_cli_error', 'douyin-open-cli 授权状态探针失败。' + (detail ? ' CLI 返回：' + detail : ''));
    }
    const state = normalizeLoginState(data);
    if (state.state === 'connected' || state.state === 'expired') pendingLoginExpiresAt = null;
    if (completeState?.state === 'pending' && state.state === 'disconnected') return completeState;
    if (state.state === 'disconnected' && pendingLoginExpiresAt) {
      if (pendingLoginExpiresAt > Date.now()) return { state: 'pending', expiresAt: pendingLoginExpiresAt };
      pendingLoginExpiresAt = null;
    }
    return state;
  }

  return {
    platform: 'douyin',
    label: '抖音',
    capabilities: { list: true, transcript: true, favorites: true, publish: false, comments: false },

    // 连接状态探测：--version + auth status（真机核实的只读探针）。
    async detect() {
      const versionResult = await execute(['--version'], { timeoutMs: 10_000 });
      if (versionResult.notFound) {
        return {
          platform: 'douyin', label: '抖音', installed: false, version: null,
          authState: 'not_installed', canPublish: false, hint: notInstalledHint,
        };
      }
      if (versionResult.code !== 0) {
        return {
          platform: 'douyin', label: '抖音', installed: false, version: null,
          authState: 'not_installed', canPublish: false,
          hint: 'douyin-open-cli 存在但 --version 执行失败：' + (versionResult.stderr || '').trim().slice(0, 200),
        };
      }
      const version = versionResult.stdout.trim().split('\n')[0].slice(0, 100) || null;
      const statusResult = await execute(['auth', 'status'], { timeoutMs: 15_000 });
      const status = parseJson(statusResult.stdout)?.data;
      if (status && typeof status.logged_in === 'boolean') {
        const expiresAt = normalizeExpiresAt(status.expires_at ?? status.expiresAt);
        const connectionState = normalizeLoginState(status).state;
        const authState = connectionState === 'connected' ? 'authorized'
          : connectionState === 'expired' ? 'expired' : (status.logged_in ? 'authorized' : 'expired');
        return {
          platform: 'douyin', label: '抖音', installed: true, version,
          authState,
          connectionState,
          ...(expiresAt ? { expiresAt } : {}),
          canPublish: false,
          hint: status.logged_in
            ? '已扫码授权，可同步作品列表/逐字稿。当前 CLI 无发布命令，发布暂不可用。'
            : '已安装但未登录/授权过期，请扫码登录（auth login，授权约 6 小时有效）。当前 CLI 无发布命令。',
        };
      }
      return {
        platform: 'douyin', label: '抖音', installed: true, version,
        authState: 'unknown', canPublish: false,
        hint: '已安装；授权状态探针无有效返回，同步时再验证。当前 CLI 无发布命令。',
      };
    },

    async beginLogin() {
      const stdout = await run(['auth', 'login', '--begin'], { timeoutMs: 30_000 });
      const parsed = parseJson(stdout);
      const data = statusData(parsed);
      const qrImagePath = data?.qr_image_path;
      if (!data || !qrImagePath) {
        throw new PlatformError('platform_cli_error', 'douyin-open-cli 未返回扫码二维码。');
      }
      const qrPath = isAbsolute(String(qrImagePath))
        ? String(qrImagePath) : resolve(qrDirectory, String(qrImagePath));
      let bytes;
      try {
        bytes = await readFile(qrPath);
      } catch {
        throw new PlatformError('platform_cli_error', '无法读取抖音扫码二维码，请重新生成。');
      } finally {
        // CLI 生成的是一次性二维码文件，读取后立即清理，避免留在本机临时目录。
        await unlink(qrPath).catch(() => {});
      }
      const expiresAt = normalizeExpiresAt(data.expires_at ?? data.expiresAt);
      const intervalSeconds = Math.max(1, Math.round(Number(data.interval_seconds) || 1));
      pendingLoginExpiresAt = expiresAt;
      return {
        qrDataUrl: 'data:image/png;base64,' + bytes.toString('base64'),
        expiresAt,
        intervalSeconds,
      };
    },

    loginStatus,

    async logout() {
      try {
        await run(['auth', 'logout'], { timeoutMs: 15_000 });
      } catch (error) {
        // CLI 把「本来就未登录」报作授权错误时，退出登录仍是幂等的。
        if (error?.code !== 'platform_unauthorized') throw error;
      }
      pendingLoginExpiresAt = null;
      return { state: 'disconnected' };
    },

    buildPublishCommand,

    // 平台作品列表（同步对账用）：video list --count N（1-30，真机核实）。
    async listRemote({ count = 20 } = {}) {
      const clamped = Math.min(30, Math.max(1, Math.round(Number(count) || 20)));
      const stdout = await run(['video', 'list', '--count', String(clamped)]);
      const parsed = parseJson(stdout);
      if (!parsed) {
        throw new PlatformError('platform_cli_error', 'douyin-open-cli video list 输出不是 JSON，无法同步。');
      }
      const items = extractItems(parsed);
      if (!Array.isArray(items)) {
        throw new PlatformError('platform_cli_error', 'douyin-open-cli video list 输出形状无法识别，无法同步。');
      }
      return items.map((item) => ({
        platformVideoId: String(item.item_id ?? item.aweme_id ?? item.id ?? item.video_id ?? item.videoId ?? ''),
        title: String(item.title ?? item.desc ?? item.description ?? ''),
        publishedAt: normalizePublishedAt(item.create_time ?? item.createTime ?? item.publishedAt ?? null),
      })).filter((item) => item.platformVideoId);
    },

    // 真发布：官方 CLI 当前无投稿命令，如实拒绝，不假装成功。
    async publish() {
      throw new PlatformError('platform_unsupported', publishUnsupportedHint);
    },
  };
}
