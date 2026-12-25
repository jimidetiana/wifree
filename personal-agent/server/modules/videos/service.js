// 视频模块 service：本地资产库（真相源）+ 发布队列状态机 + 平台适配器调度。
// 发布是对外不可逆动作，与池动作免确认不同：draft→previewed→confirmed→publish，
// 未经用户确认（confirm 独立一步）publish 直接拒绝；助手工具只到 preview 为止。
import { randomUUID } from 'node:crypto';
import { field, InputError } from '@wifree/shared/validation.js';
import { createDouyinAdapter, PlatformError } from './douyin-adapter.js';
import { createDouyinInstaller } from './douyin-installer.js';

export const videoStatuses = ['draft', 'ready', 'publishing', 'published', 'failed', 'archived'];
export const publicationStatuses = ['draft', 'previewed', 'confirmed', 'publishing', 'published', 'failed', 'withdrawn'];

function normalizeTags(value) {
  if (value == null) return [];
  const list = Array.isArray(value) ? value : String(value).split(/[,，、\s]+/);
  const tags = [...new Set(list.map((tag) => String(tag).trim().replace(/^#/, '')).filter(Boolean))];
  if (tags.length > 30) throw new InputError('标签不能超过 30 个。');
  for (const tag of tags) if (tag.length > 50) throw new InputError('单个标签不能超过 50 个字符。');
  return tags;
}

function optionalNumber(value, label, { integer = false } = {}) {
  if (value == null || value === '') return null;
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) throw new InputError(label + '应为非负数字。');
  return integer ? Math.round(number) : number;
}

export function normalizeVideoInput(input = {}, existing = null) {
  const body = input ?? {};
  const pick = (key) => (body[key] === undefined ? existing?.[key] : body[key]);
  const status = pick('status') ?? 'draft';
  if (!videoStatuses.includes(status)) {
    throw new InputError('视频状态应为 ' + videoStatuses.join('/') + '。');
  }
  return {
    title: field(pick('title'), '视频标题', 200, { required: true }),
    description: field(pick('description') ?? '', '视频简介', 2000),
    filePath: field(pick('filePath') ?? '', '视频文件路径', 1000),
    fileSize: optionalNumber(pick('fileSize'), '文件大小', { integer: true }),
    durationSec: optionalNumber(pick('durationSec'), '时长（秒）'),
    width: optionalNumber(pick('width'), '宽度', { integer: true }),
    height: optionalNumber(pick('height'), '高度', { integer: true }),
    coverPath: field(pick('coverPath') ?? '', '封面路径', 1000),
    tags: normalizeTags(body.tags === undefined ? existing?.tags : body.tags),
    transcript: field(pick('transcript') ?? '', '逐字稿', 100_000, { trim: false }),
    status,
  };
}

export function createVideosService({
  store, clock = Date.now, adapters, installers, env = process.env, dataDir, configDir, qrTempDir, request,
} = {}) {
  const platformAdapters = adapters ?? { douyin: createDouyinAdapter({ env, dataDir, configDir, qrTempDir }) };
  const platformInstallers = installers ?? { douyin: createDouyinInstaller({ env, dataDir, configDir, clock, request }) };

  function requireVideo(id) {
    const video = store.video(id);
    if (!video) throw new InputError('视频不存在。', 404);
    return video;
  }

  function requirePublication(id) {
    const publication = store.videoPublication(id);
    if (!publication) throw new InputError('发布记录不存在。', 404);
    return publication;
  }

  function requireAdapter(platform) {
    const adapter = platformAdapters[platform];
    if (!adapter) throw new InputError('暂不支持的平台：' + platform + '（当前仅抖音，B站/快手预留）。');
    return adapter;
  }

  function requireInstaller(platform) {
    const installer = platformInstallers[platform];
    if (!installer?.start) throw new InputError('该平台暂不支持一键安装。');
    return installer;
  }

  function present(video) {
    return { ...video, publications: store.videoPublications(video.id) };
  }

  return {
    listVideos({ q = '', tag = '', status = '' } = {}) {
      if (status && !videoStatuses.includes(status)) {
        throw new InputError('视频状态应为 ' + videoStatuses.join('/') + '。');
      }
      const keyword = String(q ?? '').trim().toLowerCase();
      const wantedTag = String(tag ?? '').trim().replace(/^#/, '');
      const videos = store.videos({ status: status || null }).filter((video) => {
        if (wantedTag && !video.tags.includes(wantedTag)) return false;
        if (!keyword) return true;
        return video.title.toLowerCase().includes(keyword)
          || video.description.toLowerCase().includes(keyword)
          || video.tags.some((item) => item.toLowerCase().includes(keyword));
      });
      const tags = [...new Set(store.videos({}).flatMap((video) => video.tags))].sort();
      return { videos: videos.map(present), tags };
    },

    getVideo(id) {
      return present(requireVideo(id));
    },

    addVideo(input) {
      const now = clock();
      const video = store.insertVideo({ id: randomUUID(), ...normalizeVideoInput(input), createdAt: now, updatedAt: now });
      return present(video);
    },

    updateVideo(id, input) {
      const existing = requireVideo(id);
      const video = store.updateVideo(id, { ...normalizeVideoInput(input, existing), updatedAt: clock() });
      return present(video);
    },

    deleteVideo(id) {
      requireVideo(id);
      store.deleteVideo(id);
      return { deleted: true };
    },

    async platformStates() {
      const states = [];
      for (const adapter of Object.values(platformAdapters)) {
        const state = await adapter.detect();
        const installer = platformInstallers[adapter.platform];
        states.push(installer ? { ...state, install: installer.status() } : state);
      }
      return { platforms: states };
    },

    installPlatform(platform, body) {
      return requireInstaller(platform).start(body);
    },

    platformInstallStatus(platform) {
      return requireInstaller(platform).status();
    },

    async beginPlatformLogin(platform = 'douyin') {
      const adapter = requireAdapter(platform);
      if (typeof adapter.beginLogin !== 'function') {
        throw new InputError('该平台暂不支持扫码登录。');
      }
      return adapter.beginLogin();
    },

    async platformLoginStatus(platform = 'douyin') {
      const adapter = requireAdapter(platform);
      if (typeof adapter.loginStatus !== 'function') {
        const detected = await adapter.detect();
        return {
          state: detected.authState === 'authorized' ? 'connected'
            : detected.authState === 'expired' ? 'expired' : 'disconnected',
          ...(detected.expiresAt ? { expiresAt: detected.expiresAt } : {}),
        };
      }
      return adapter.loginStatus();
    },

    async logoutPlatform(platform = 'douyin') {
      const adapter = requireAdapter(platform);
      if (typeof adapter.logout !== 'function') {
        throw new InputError('该平台暂不支持退出登录。');
      }
      return adapter.logout();
    },

    createPublication(videoId, { platform = 'douyin', titleOverride, tagsOverride } = {}) {
      const video = requireVideo(videoId);
      requireAdapter(platform);
      const now = clock();
      return store.insertVideoPublication({
        id: randomUUID(),
        videoId: video.id,
        platform,
        platformVideoId: null,
        status: 'draft',
        titleOverride: field(titleOverride ?? '', '平台标题', 200),
        tagsOverride: tagsOverride === undefined ? null : normalizeTags(tagsOverride),
        publishedAt: null,
        lastError: '',
        createdAt: now,
        updatedAt: now,
      });
    },

    // 预览：组装完整发布命令与文案给用户看，不执行任何平台写入。
    previewPublication(id) {
      const publication = requirePublication(id);
      if (!['draft', 'previewed', 'failed'].includes(publication.status)) {
        throw new InputError('当前状态（' + publication.status + '）不能预览，请先回到草稿。');
      }
      const video = requireVideo(publication.videoId);
      const adapter = requireAdapter(publication.platform);
      if (!video.filePath) throw new InputError('这条视频还没有本地文件路径，无法发布。');
      const command = adapter.buildPublishCommand(video, publication, { dryRun: true });
      const updated = store.updateVideoPublication(id, {
        ...publication, status: 'previewed', lastError: '', updatedAt: clock(),
      });
      return {
        publication: updated,
        preview: {
          platform: publication.platform,
          title: publication.titleOverride || video.title,
          description: video.description,
          tags: publication.tagsOverride ?? video.tags,
          filePath: video.filePath,
          coverPath: video.coverPath || null,
          command: command.unsupported ? [] : [command.file, ...command.args],
          unsupported: Boolean(command.unsupported),
          note: command.unsupported
            ? command.note
            : '这是 dry-run 预览，未向平台写入。确认后才能发布。',
        },
      };
    },

    confirmPublication(id) {
      const publication = requirePublication(id);
      if (publication.status !== 'previewed') {
        throw new InputError('发布前必须先预览并核对文案（当前状态：' + publication.status + '）。');
      }
      return store.updateVideoPublication(id, { ...publication, status: 'confirmed', updatedAt: clock() });
    },

    // 执行发布：必须已 confirm。平台未安装/未授权时明确降级（failed + lastError），不假装成功。
    async publishPublication(id) {
      const publication = requirePublication(id);
      if (publication.status !== 'confirmed') {
        throw new InputError('未经确认不能发布：请先预览并由主人确认（当前状态：' + publication.status + '）。');
      }
      const video = requireVideo(publication.videoId);
      const adapter = requireAdapter(publication.platform);
      const state = await adapter.detect();
      if (!state.installed) {
        const failed = store.updateVideoPublication(id, {
          ...publication, status: 'failed', lastError: state.hint, updatedAt: clock(),
        });
        const error = new PlatformError('platform_not_installed', state.hint);
        error.publication = failed;
        throw error;
      }
      store.updateVideoPublication(id, { ...publication, status: 'publishing', updatedAt: clock() });
      try {
        const { platformVideoId } = await adapter.publish(video, publication);
        const now = clock();
        const done = store.updateVideoPublication(id, {
          ...publication, status: 'published', platformVideoId, publishedAt: now, lastError: '', updatedAt: now,
        });
        store.updateVideo(video.id, { ...video, status: 'published', updatedAt: now });
        return done;
      } catch (error) {
        store.updateVideoPublication(id, {
          ...publication, status: 'failed', lastError: error.message, updatedAt: clock(),
        });
        throw error;
      }
    },

    // 平台作品同步对账：平台有、本地无的建仅平台记录；已绑定的更新标题。
    // 本地标 published 但平台查不到的不自动删，留待主人确认。
    async syncPlatform(platform = 'douyin', { count = 20 } = {}) {
      const adapter = requireAdapter(platform);
      const remote = await adapter.listRemote({ count });
      let created = 0;
      let updated = 0;
      for (const item of remote) {
        const existing = store.videoPublicationByPlatform(platform, item.platformVideoId);
        const now = clock();
        if (existing) {
          const video = store.video(existing.videoId);
          if (video && item.title && video.title !== item.title && !video.filePath) {
            store.updateVideo(video.id, { ...video, title: item.title, updatedAt: now });
            updated += 1;
          }
          continue;
        }
        const video = store.insertVideo({
          id: randomUUID(),
          title: item.title || '（平台同步，未命名）',
          description: '', filePath: '', fileSize: null, durationSec: null, width: null, height: null,
          coverPath: '', tags: [], transcript: '', status: 'published', createdAt: now, updatedAt: now,
        });
        store.insertVideoPublication({
          id: randomUUID(), videoId: video.id, platform, platformVideoId: item.platformVideoId,
          status: 'published', titleOverride: '', tagsOverride: null,
          publishedAt: typeof item.publishedAt === 'number' ? item.publishedAt : null,
          lastError: '', createdAt: now, updatedAt: now,
        });
        created += 1;
      }
      return { platform, remote: remote.length, created, updated };
    },
  };
}
