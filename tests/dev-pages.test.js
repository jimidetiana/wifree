import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { Desk } from '../personal-agent/server/desk.js';
import { createHttpServer } from '../personal-agent/server/http.js';
import { createStore } from '../personal-agent/server/modules/core/index.js';
import {
  buildDevMessages, buildPreviewHtml, devLimits, extractDevHtml, validateDevHtml,
} from '../personal-agent/server/modules/dev-pages/index.js';
import { jsonRequest } from './helpers/json-request.js';
import { tempDesiredStatePath } from './helpers/temp-dir.js';

const providerInput = {
  name: '本地模型', format: 'openai', endpoint: 'https://model.test/v1/chat/completions',
  model: 'sample-v1', apiKey: 'fixture-key',
};

function htmlPage(body = '<h1>你好</h1>') {
  return '<!DOCTYPE html><html lang="zh-CN"><head><title>样例</title>'
    + '<style>body{font-family:sans-serif}</style></head><body>' + body
    + '<script>document.body.dataset.ready="1"</script></body></html>';
}

// 用 OpenAI 兼容响应模拟模型；replies 按调用顺序返回，记录请求体方便断言上下文。
function mockModel(replies) {
  const calls = [];
  const request = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    const content = replies.length > 1 ? replies.shift() : replies[0];
    return Response.json({ choices: [{ message: { content } }] });
  };
  return { request, calls };
}

function app(t, { replies = [htmlPage()] } = {}) {
  const store = createStore(':memory:', randomBytes(32));
  const model = mockModel(replies);
  const desk = new Desk(store, { env: {}, request: model.request, desiredStatePath: tempDesiredStatePath(t) });
  const request = jsonRequest(createHttpServer(desk, {}));
  t.after(() => store.close());
  async function call(path, { method = 'GET', body, status = 200 } = {}) {
    const response = await request('http://127.0.0.1:4173/api/' + path, {
      method,
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    assert.equal(response.status, status, method + ' ' + path + ' → ' + response.status);
    return response.json();
  }
  async function addProvider() {
    await call('providers', { method: 'POST', status: 201, body: providerInput });
    return (await call('state')).providers[0];
  }
  return { call, desk, model, addProvider };
}

test('dev system prompt asks for a single inline, offline HTML file', () => {
  const context = buildDevMessages({ prompt: '做一个倒计时页面' });
  assert.match(context.system, /单文件/);
  assert.match(context.system, /内联/);
  assert.match(context.system, /fetch/);
  assert.match(context.system, /action/);
  assert.equal(context.messages.length, 1);
  assert.match(context.messages[0].content, /倒计时/);
  const revised = buildDevMessages({ prompt: '改成深色', currentHtml: htmlPage() });
  assert.match(revised.messages[0].content, /```html/);
  assert.match(revised.messages[0].content, /<!DOCTYPE html>/);
  assert.match(revised.messages[0].content, /改成深色/);
});

test('extracts HTML from fenced output or the first document start', () => {
  assert.equal(extractDevHtml('说明\n```html\n' + htmlPage() + '\n```\n谢谢'), htmlPage());
  assert.equal(extractDevHtml('前言\n' + htmlPage()), htmlPage());
  assert.equal(extractDevHtml(htmlPage() + '\n以上是页面。'), htmlPage());
  assert.throws(() => extractDevHtml('这段文字没有页面'), /没有找到 HTML/);
  assert.throws(() => extractDevHtml(''), /没有返回内容/);
});

test('validation rejects external resources, network code, form posts and refresh', () => {
  assert.equal(validateDevHtml(htmlPage()), htmlPage());
  for (const [body, message] of [
    ['<script src="https://cdn.test/app.js"></script>', /外部脚本/],
    ['<script src="/local.js"></script>', /外部脚本/],
    ['<link rel="stylesheet" href="https://cdn.test/a.css">', /外部/],
    ['<img src="https://img.test/a.png">', /外部图片/],
    ['<img srcset="https://img.test/a.png 1x">', /srcset/],
    ['<iframe src="https://other.test"></iframe>', /外部页面/],
    ['<p>见 https://example.test</p>', /http\(s\)/],
    ['<script>fetch("/api/data")</script>', /网络请求/],
    ['<script>new XMLHttpRequest()</script>', /网络请求/],
    ['<script>new WebSocket("ws://x")</script>', /网络请求/],
    ['<script>navigator.sendBeacon("/x")</script>', /网络请求/],
    ['<form action="https://collect.test"></form>', /表单/],
    ['<form action="/submit"></form>', /表单/],
    ['<meta http-equiv="refresh" content="0;url=https://x">', /refresh/],
    ['<a href="#x" target="_top">x</a>', /target/],
    ['<style>@import url("a.css");</style>', /@import/],
    ['<div style="background:url(https://x.test/a.png)"></div>', /url\(\)/],
  ]) {
    assert.throws(() => validateDevHtml(htmlPage(body)), message, body);
  }
  // 内联 SVG、data: 图片和锚点链接仍然允许。
  validateDevHtml(htmlPage('<svg xmlns="http://www.w3.org/2000/svg"><circle r="4"/></svg>'
    + '<img src="data:image/png;base64,AAA"><a href="#top">顶部</a>'));
});

test('validation enforces the 256KB limit and preview injects a restrictive CSP', () => {
  const big = htmlPage('<p>' + 'a'.repeat(devLimits.maxHtmlBytes) + '</p>');
  assert.throws(() => validateDevHtml(big), (error) => error.status === 413 && /256 KB/.test(error.message));

  const preview = buildPreviewHtml(htmlPage());
  assert.match(preview, /http-equiv="Content-Security-Policy"/);
  assert.match(preview, /default-src 'none'/);
  assert.match(preview, /script-src 'unsafe-inline'/);
  assert.match(preview, /style-src 'unsafe-inline'/);
  assert.match(preview, /img-src data:/);
  assert.ok(preview.indexOf('Content-Security-Policy') < preview.indexOf('<style>'));
  const bare = buildPreviewHtml('<p>片段</p>');
  assert.ok(bare.startsWith('<meta http-equiv="Content-Security-Policy"'));
});

test('generates, previews, revises and rolls back a project', async (t) => {
  const { call, desk, model, addProvider } = app(t, {
    replies: [htmlPage('<h1>第一版</h1>'), htmlPage('<h1>第二版</h1>'), htmlPage('<h1>第三版</h1>')],
  });
  assert.equal((await call('dev-pages')).length, 0);
  const provider = await addProvider();

  const created = await call('dev-pages/generate', {
    method: 'POST', body: { prompt: '做一个倒计时页面', name: '倒计时' },
  });
  assert.equal(created.name, '倒计时');
  assert.equal(created.currentVersion, 1);
  assert.equal(created.publishedVersion, null);
  assert.match(created.html, /第一版/);
  assert.match(created.previewHtml, /Content-Security-Policy/);
  assert.match(created.previewHtml, /第一版/);
  assert.equal(model.calls.length, 1);
  assert.equal(model.calls[0].body.model, 'sample-v1');
  assert.equal(model.calls[0].body.messages[0].role, 'system');

  const list = await call('dev-pages');
  assert.equal(list.length, 1);
  assert.equal(list[0].versionCount, 1);
  assert.equal(list[0].html, undefined, '列表不返回 HTML 全文');
  assert.equal(list[0].versions[0].version, 1);
  assert.equal(list[0].providerId, provider.id);

  const detail = await call('dev-pages/' + created.id);
  assert.equal(detail.currentVersion, 1);
  assert.match(detail.html, /第一版/);

  // 改版：请求里带当前版本完整代码作为上下文。
  const revised = await call('dev-pages/' + created.id + '/revise', {
    method: 'POST', body: { prompt: '改成深色主题' },
  });
  assert.equal(revised.currentVersion, 2);
  assert.equal(revised.versions.length, 2);
  assert.match(revised.html, /第二版/);
  assert.equal(model.calls[1].body.messages.at(-1).content.includes('第一版'), true);
  assert.equal(model.calls[1].body.messages.at(-1).content.includes('改成深色主题'), true);

  const third = await call('dev-pages/' + created.id + '/revise', {
    method: 'POST', body: { prompt: '加一个按钮', providerId: provider.id },
  });
  assert.equal(third.currentVersion, 3);

  // 回滚：复制为新的 v4，并保留历史。
  const rolled = await call('dev-pages/' + created.id + '/rollback', {
    method: 'POST', body: { version: 1 },
  });
  assert.equal(rolled.currentVersion, 4);
  assert.equal(rolled.versions.length, 4);
  assert.match(rolled.html, /第一版/);
  assert.equal(rolled.versions.at(-1).sourceVersion, 1);
  assert.match(rolled.versions.at(-1).prompt, /回滚/);
  assert.equal(model.calls.length, 3, '回滚不调用模型');

  await call('dev-pages/' + created.id + '/rollback', { method: 'POST', body: { version: 4 }, status: 409 });
  await call('dev-pages/' + created.id + '/rollback', { method: 'POST', body: { version: 99 }, status: 404 });
  assert.equal(desk.listDevPages().length, 1);
});

test('publishes a version and exports static HTML downloads', async (t) => {
  const { call, addProvider } = app(t, { replies: [htmlPage('<h1>第一版</h1>'), htmlPage('<h1>第二版</h1>')] });
  await addProvider();
  const created = await call('dev-pages/generate', { method: 'POST', body: { prompt: '做一个页面', name: '工具页' } });
  await call('dev-pages/' + created.id + '/revise', { method: 'POST', body: { prompt: '第二版' } });

  const published = await call('dev-pages/' + created.id + '/publish', { method: 'POST', body: { version: 1 } });
  assert.equal(published.publishedVersion, 1);
  assert.equal(published.currentVersion, 2, '发布不改变当前版本');

  const exported = await call('dev-pages/' + created.id + '/export?version=1');
  assert.match(exported.html, /第一版/);
  assert.equal(exported.filename, 'dev-工具页-v1.html');
  const latest = await call('dev-pages/' + created.id + '/export');
  assert.match(latest.html, /第二版/);
  assert.equal(latest.filename, 'dev-工具页-v2.html');
  await call('dev-pages/' + created.id + '/export?version=9', { status: 404 });

  const unpublished = await call('dev-pages/' + created.id + '/unpublish', { method: 'POST', body: {} });
  assert.equal(unpublished.publishedVersion, null);
  assert.match(unpublished.previewHtml, /第二版/);

  await call('dev-pages/' + created.id, { method: 'DELETE', status: 200 });
  await call('dev-pages/' + created.id, { status: 404 });
  await call('dev-pages', { status: 200 });
});

test('generation without a provider explains where to configure one', async (t) => {
  const { call } = app(t);
  await call('dev-pages/generate', {
    method: 'POST', body: { prompt: '做一个页面' }, status: 400,
  }).then((result) => assert.match(result.error, /设置 · 模型连接/));
  await assert.rejects(
    new Desk(createStore(':memory:', randomBytes(32)), { env: {}, desiredStatePath: tempDesiredStatePath(t) }).generateDevPage({ prompt: 'x' }),
    (error) => error.status === 400 && /模型连接/.test(error.message),
  );
});

test('dangerous model output and oversized pages are rejected with clear reasons', async (t) => {
  const dangerous = [
    [htmlPage('<script src="https://evil.test/x.js"></script>'), /外部脚本/],
    [htmlPage('<script>fetch("https://evil.test")</script>'), /网络请求/],
    [htmlPage('<form action="https://evil.test/collect"></form>'), /表单/],
    [htmlPage('<p>' + 'a'.repeat(devLimits.maxHtmlBytes) + '</p>'), /256 KB/, 413],
  ];
  for (const [reply, message, status = 400] of dangerous) {
    const { call, addProvider } = app(t, { replies: [reply] });
    await addProvider();
    const result = await call('dev-pages/generate', { method: 'POST', body: { prompt: '危险页面' }, status });
    assert.match(result.error, message);
    assert.equal((await call('dev-pages')).length, 0, '被拒绝的生成不落库');
  }
});

test('validates project limits and input fields', async (t) => {
  const { call, desk, addProvider } = app(t);
  await addProvider();
  await call('dev-pages/generate', { method: 'POST', body: { prompt: '' }, status: 400 });
  await call('dev-pages/generate', { method: 'POST', body: { prompt: 'x'.repeat(devLimits.maxPrompt + 1) }, status: 400 });
  await call('dev-pages/generate', { method: 'POST', body: { prompt: '页面', providerId: 'missing' }, status: 400 });
  await call('dev-pages/missing', { status: 404 });
  await call('dev-pages/missing/revise', { method: 'POST', body: { prompt: 'x' }, status: 404 });

  // 版本上限 20：连续改版后仍只保留最近 20 个版本，且不删当前/已发布版本。
  const created = await call('dev-pages/generate', { method: 'POST', body: { prompt: '版本上限' } });
  await call('dev-pages/' + created.id + '/publish', { method: 'POST', body: { version: 1 } });
  for (let index = 0; index < devLimits.maxVersions + 2; index += 1) {
    await call('dev-pages/' + created.id + '/revise', { method: 'POST', body: { prompt: '第 ' + index + ' 次修改' } });
  }
  const detail = await call('dev-pages/' + created.id);
  assert.equal(detail.versions.length, devLimits.maxVersions);
  assert.equal(detail.versions.some(({ version }) => version === 1), true, '已发布版本保留');
  assert.equal(detail.versions.at(-1).version, created.currentVersion + devLimits.maxVersions + 2);
  assert.equal(desk.listDevPages()[0].versionCount, devLimits.maxVersions);
});

test('project limit stops new generation at 50 projects', async (t) => {
  const { call, desk, addProvider } = app(t);
  await addProvider();
  desk.store.saveAppSetting('devPages', JSON.stringify(Array.from({ length: devLimits.maxProjects }, (_, index) => ({
    id: 'project-' + index, name: '项目 ' + index, prompt: '需求', createdAt: 1, updatedAt: 1,
    currentVersion: 1, publishedVersion: null, publishedAt: null,
    versions: [{ version: 1, html: htmlPage(), prompt: '需求', createdAt: 1, sourceVersion: null }],
  }))));
  assert.equal((await call('dev-pages')).length, devLimits.maxProjects);
  await call('dev-pages/generate', { method: 'POST', body: { prompt: '再来一个' }, status: 409 });
});
