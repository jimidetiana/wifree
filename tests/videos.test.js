import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { access, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import { executeAssistantTool } from '../personal-agent/server/modules/assistant/index.js';
import { buildPublishCommand, createDouyinAdapter } from '../personal-agent/server/modules/videos/index.js';
import { createVideosService } from '../personal-agent/server/modules/videos/service.js';
import { makeTempDir, tempDesiredStatePath } from './helpers/temp-dir.js';

function fixture(t) {
  const store = createStore(':memory:', randomBytes(32));
  const desk = new Desk(store, { env: {}, desiredStatePath: tempDesiredStatePath(t) });
  t.after(async () => { await desk.stop(); store.close(); });
  return { desk, store };
}

// 未安装 CLI 的 mock exec：所有调用都 ENOENT。
const notInstalledExec = async () => ({ code: null, notFound: true, stdout: '', stderr: '' });

test('video library CRUD + search + tag filter', (t) => {
  const { desk } = fixture(t);
  const a = desk.addVideo({ title: '西湖骑行', description: '环湖一圈', filePath: '/v/xihu.mp4', tags: ['杭州', '骑行'] });
  desk.addVideo({ title: '做饭日常', filePath: '/v/cook.mp4', tags: '美食, 日常' });
  assert.equal(desk.listVideos({}).videos.length, 2);
  assert.deepEqual(new Set(desk.listVideos({}).tags), new Set(['杭州', '日常', '美食', '骑行']));
  assert.equal(desk.listVideos({ q: '西湖' }).videos.length, 1);
  assert.equal(desk.listVideos({ q: '美食' }).videos.length, 1);
  assert.equal(desk.listVideos({ tag: '骑行' }).videos[0].id, a.id);
  assert.equal(desk.listVideos({ tag: '#骑行' }).videos.length, 1);
  const updated = desk.updateVideo(a.id, { title: '西湖夜骑' });
  assert.equal(updated.title, '西湖夜骑');
  assert.equal(updated.filePath, '/v/xihu.mp4'); // 未传字段保留
  assert.throws(() => desk.addVideo({ title: '' }), /视频标题/);
  assert.throws(() => desk.addVideo({ title: 'x', status: 'nope' }), /视频状态/);
  desk.deleteVideo(a.id);
  assert.equal(desk.listVideos({}).videos.length, 1);
  assert.throws(() => desk.getVideo(a.id), /不存在/);
});

test('publish state machine: preview -> confirm -> publish, no confirm no publish', async (t) => {
  const { store } = fixture(t);
  const service = createVideosService({
    store,
    adapters: { douyin: createDouyinAdapter({ exec: notInstalledExec }) },
  });
  const video = service.addVideo({ title: '测试视频', filePath: '/v/a.mp4', tags: ['杭州'] });
  const publication = service.createPublication(video.id, { platform: 'douyin' });
  assert.equal(publication.status, 'draft');
  // 未预览不能确认，未确认不能发布
  assert.throws(() => service.confirmPublication(publication.id), /先预览/);
  await assert.rejects(() => service.publishPublication(publication.id), /未经确认不能发布/);
  const { preview } = service.previewPublication(publication.id);
  assert.equal(preview.title, '测试视频');
  // 真机核对：官方 CLI 无发布命令，预览如实标 unsupported，不组装假命令
  assert.equal(preview.unsupported, true);
  assert.deepEqual(preview.command, []);
  assert.match(preview.note, /没有 upload\/publish 命令/);
  const confirmed = service.confirmPublication(publication.id);
  assert.equal(confirmed.status, 'confirmed');
  // CLI 未安装：明确降级，状态 failed + lastError，不假装成功
  await assert.rejects(
    () => service.publishPublication(publication.id),
    (error) => error.code === 'platform_not_installed' && /未检测到 douyin-open-cli/.test(error.message),
  );
  const after = service.getVideo(video.id).publications[0];
  assert.equal(after.status, 'failed');
  assert.match(after.lastError, /未检测到/);
  // 失败后可重新预览
  assert.equal(service.previewPublication(publication.id).publication.status, 'previewed');
});

test('preview requires local file path; unknown platform rejected', (t) => {
  const { desk } = fixture(t);
  const video = desk.addVideo({ title: '仅平台记录' });
  const publication = desk.createVideoPublication(video.id, { platform: 'douyin' });
  assert.throws(() => desk.previewVideoPublication(publication.id), /本地文件路径/);
  assert.throws(() => desk.createVideoPublication(video.id, { platform: 'bilibili' }), /暂不支持的平台/);
});

test('douyin adapter detect degradation + command assembly', async () => {
  const missing = createDouyinAdapter({ exec: notInstalledExec });
  const state = await missing.detect();
  assert.equal(state.installed, false);
  assert.equal(state.authState, 'not_installed');
  await assert.rejects(() => missing.listRemote({}), (error) => error.code === 'platform_not_installed');

  const installed = createDouyinAdapter({
    exec: async (file, args) => {
      if (args[0] === '--version') return { code: 0, notFound: false, stdout: 'douyin-open-cli version 1.0.12\n', stderr: '' };
      if (args[0] === 'auth') return { code: 0, notFound: false, stdout: JSON.stringify({ ok: true, data: { logged_in: false, credential_status: 'missing' } }), stderr: '' };
      return { code: 1, notFound: false, stdout: '', stderr: 'unauthorized: please login' };
    },
  });
  const detected = await installed.detect();
  assert.equal(detected.installed, true);
  assert.match(detected.version, /1\.0\.12/);
  assert.equal(detected.authState, 'expired'); // auth status 真探针
  assert.equal(detected.canPublish, false);
  await assert.rejects(() => installed.listRemote({}), (error) => error.code === 'platform_unauthorized');
  await assert.rejects(() => installed.publish({}, {}), (error) => error.code === 'platform_unsupported');

  const video = { title: '标题', description: '简介', filePath: '/v/a.mp4', coverPath: '/v/c.jpg', tags: ['杭州', '旅行'] };
  const dry = buildPublishCommand(video, { titleOverride: '', tagsOverride: null }, { dryRun: true });
  assert.equal(dry.unsupported, true);
  assert.deepEqual(dry.args, []);
});

test('douyin QR login is data-only, polls pending to connected, expires, and logs out', async (t) => {
  const dir = makeTempDir(t, 'wifree-douyin-login-');
  const qrPath = join(dir, 'qr.png');
  await writeFile(qrPath, Buffer.from([137, 80, 78, 71]));
  let pending = true;
  let loggedIn = false;
  const calls = [];
  const expiresAt = Math.floor(Date.now() / 1000) + 3600;
  const adapter = createDouyinAdapter({
    configDir: join(dir, 'cli-config'),
    exec: async (file, args, options) => {
      calls.push({ file, args, options });
      if (args.join(' ') === 'auth login --begin') {
        return { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: {
          expires_at: expiresAt, interval_seconds: 4, qr_image_path: qrPath,
          status: 'pending', verification_url: 'must-not-leak', open_id: 'must-not-leak',
        } }) };
      }
      if (args.join(' ') === 'auth login --complete') {
        return { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: pending
          ? { status: 'pending', expires_at: expiresAt, open_id: 'must-not-leak' }
          : { status: 'complete' } }) };
      }
      if (args.join(' ') === 'auth status') {
        return { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: {
          credential_status: loggedIn ? 'valid' : 'missing', expires_at: expiresAt,
          logged_in: loggedIn, missing_scopes: ['must-not-leak'], open_id: 'must-not-leak',
        } }) };
      }
      if (args.join(' ') === 'auth logout') {
        loggedIn = false;
        return { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: {} }) };
      }
      return { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: {} }) };
    },
  });
  const begin = await adapter.beginLogin();
  assert.match(begin.qrDataUrl, /^data:image\/png;base64,/);
  assert.equal(begin.intervalSeconds, 4);
  assert.equal(begin.expiresAt, expiresAt * 1000);
  assert.equal(begin.verification_url, undefined);
  assert.equal(begin.open_id, undefined);
  assert.equal(begin.qr_image_path, undefined);
  await assert.rejects(() => access(qrPath));
  assert.equal(calls[0].options.env.DOUYIN_OPEN_CLI_CONFIG_DIR, join(dir, 'cli-config'));

  assert.deepEqual(await adapter.loginStatus(), { state: 'pending', expiresAt: expiresAt * 1000 });
  pending = false;
  loggedIn = true;
  assert.deepEqual(await adapter.loginStatus(), { state: 'connected', expiresAt: expiresAt * 1000 });
  loggedIn = false;
  const expired = createDouyinAdapter({
    configDir: join(dir, 'expired-config'),
    exec: async (file, args) => args[0] === 'auth' && args[1] === 'login'
      ? { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: { status: 'complete' } }) }
      : { code: 0, notFound: false, stderr: '', stdout: JSON.stringify({ ok: true, data: {
        logged_in: false, credential_status: 'expired', expires_at: Math.floor(Date.now() / 1000) - 1,
      } }) },
  });
  assert.equal((await expired.loginStatus()).state, 'expired');
  assert.deepEqual(await adapter.logout(), { state: 'disconnected' });
});

test('douyin login endpoints degrade clearly when CLI is missing', async () => {
  const missing = createDouyinAdapter({ exec: notInstalledExec });
  for (const action of [() => missing.beginLogin(), () => missing.loginStatus(), () => missing.logout()]) {
    await assert.rejects(action, (error) => error.code === 'platform_not_installed'
      && /未检测到 douyin-open-cli/.test(error.message));
  }
});

test('sync reconciles remote works into local library idempotently', async (t) => {
  const { store } = fixture(t);
  const remote = [
    { id: 'dy1', title: '抖音作品一', create_time: 1766000000000 },
    { id: 'dy2', title: '抖音作品二' },
  ];
  const adapter = createDouyinAdapter({
    exec: async (file, args) => (args[0] === '--version'
      ? { code: 0, notFound: false, stdout: '1.0.0', stderr: '' }
      : { code: 0, notFound: false, stdout: JSON.stringify({ ok: true, data: { list: remote } }), stderr: '' }),
  });
  const service = createVideosService({ store, adapters: { douyin: adapter } });
  const first = await service.syncPlatform('douyin');
  assert.deepEqual(first, { platform: 'douyin', remote: 2, created: 2, updated: 0 });
  const second = await service.syncPlatform('douyin');
  assert.deepEqual(second, { platform: 'douyin', remote: 2, created: 0, updated: 0 });
  const videos = service.listVideos({}).videos;
  assert.equal(videos.length, 2);
  assert.equal(videos[0].status, 'published');
  assert.equal(videos[0].filePath, '');
  assert.ok(videos.every((video) => video.publications[0].platformVideoId));
});

test('assistant tools: list/add/update/preview only, delete needs confirm, no publish tool', async (t) => {
  const { desk } = fixture(t);
  const host = desk.assistantHost(async () => { throw new Error('不应发布到池子'); });
  const limits = { writes: 0, poolWrites: 0 };
  const added = await executeAssistantTool(host, 'add_video',
    { title: '助手登记', filePath: '/v/b.mp4', tags: ['杭州'] }, limits);
  assert.equal(added.title, '助手登记');
  const listed = await executeAssistantTool(host, 'list_videos', { tag: '杭州' }, limits);
  assert.equal(listed.videos.length, 1);
  const preview = await executeAssistantTool(host, 'preview_video_publish', { videoId: added.id }, limits);
  assert.equal(preview.publication.status, 'previewed');
  assert.equal(preview.preview.unsupported, true);
  // 没有真发布工具
  await assert.rejects(() => executeAssistantTool(host, 'publish_video', { id: added.id }, limits), /未知工具/);
  await assert.rejects(() => executeAssistantTool(host, 'video_platform_login', {}, limits), /未知工具/);
  await assert.rejects(() => executeAssistantTool(host, 'video_platform_logout', {}, limits), /未知工具/);
  // 删除需 confirm
  const needs = await executeAssistantTool(host, 'delete_video', { id: added.id }, limits);
  assert.equal(needs.needsConfirmation, true);
  const deleted = await executeAssistantTool(host, 'delete_video', { id: added.id, confirm: true }, limits);
  assert.equal(deleted.deleted, true);
});
