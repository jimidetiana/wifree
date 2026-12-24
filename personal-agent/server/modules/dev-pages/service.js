// AI 开发服务：管理单文件 HTML 页面的生成、改版、回滚、发布、导出与删除。
// 项目存 app_settings.devPages（JSON 数组）；生成物只在本机保存、只在沙箱 iframe 预览。
import { randomUUID } from 'node:crypto';
import { field, InputError } from '@wifree/shared/validation.js';
import { callProvider } from '../providers/index.js';
import {
  buildDevMessages, devLimits, devPageFilename, devProjectDetail, devProjectSummary,
  extractDevHtml, normalizeDevName, normalizeDevPrompt, parseDevPages, validateDevHtml,
} from './dev-pages.js';

function requiredItem(item, label) {
  if (!item) throw new InputError(label + '不存在。', 404);
  return item;
}

export function createDevPagesService({ store, clock = Date.now, request = fetch }) {
  function devProjects() {
    return parseDevPages(store.appSetting('devPages'));
  }

  function saveDevProjects(projects) {
    store.saveAppSetting('devPages', JSON.stringify(projects));
  }

  function devProject(id) {
    const projectId = field(id, '项目编号', 64, { required: true });
    const project = devProjects().find((entry) => entry.id === projectId);
    if (!project) throw new InputError('项目不存在。', 404);
    return project;
  }

  function devVersion(project, value) {
    if (value == null || value === '') return project.versions.find((entry) => entry.version === project.currentVersion);
    const version = Number(value);
    const found = Number.isInteger(version) ? project.versions.find((entry) => entry.version === version) : null;
    if (!found) throw new InputError('版本不存在。', 404);
    return found;
  }

  function devProvider(input) {
    const providers = store.providers();
    if (!providers.length) {
      throw new InputError('还没有配置模型连接。请先到「设置 · 模型连接」添加一个 API 连接，再回来生成页面。');
    }
    if (input?.providerId) {
      const provider = providers.find(({ id }) => id === input.providerId);
      if (!provider) throw new InputError('选择的模型连接不存在，请到「设置 · 模型连接」检查。');
      return requiredItem(store.provider(provider.id), '连接');
    }
    return requiredItem(store.provider(providers[0].id), '连接');
  }

  async function generateDevHtml(provider, input) {
    const output = await callProvider(provider, buildDevMessages(input), request);
    return validateDevHtml(extractDevHtml(output));
  }

  function storeDevVersion(project, html, prompt, sourceVersion) {
    const version = (project.versions.at(-1)?.version ?? 0) + 1;
    const now = clock();
    project.versions.push({ version, html, prompt, createdAt: now, sourceVersion: sourceVersion ?? null });
    // 版本上限：删除最早且不是当前/已发布版本，避免误删正在使用或对外标记的版本。
    while (project.versions.length > devLimits.maxVersions) {
      const index = project.versions.findIndex((entry) => (
        entry.version !== project.currentVersion && entry.version !== project.publishedVersion
      ));
      if (index < 0) break;
      project.versions.splice(index, 1);
    }
    project.currentVersion = version;
    project.updatedAt = now;
    return project.versions.find((entry) => entry.version === version);
  }

  function listDevPages() {
    return devProjects()
      .slice()
      .sort((first, second) => second.updatedAt - first.updatedAt)
      .map(devProjectSummary);
  }

  function getDevPage(id) {
    return devProjectDetail(devProject(id));
  }

  async function generateDevPage(input = {}) {
    const prompt = normalizeDevPrompt(input.prompt);
    const name = normalizeDevName(input.name, prompt);
    const provider = devProvider(input);
    const projects = devProjects();
    if (projects.length >= devLimits.maxProjects) {
      throw new InputError('最多保存 ' + devLimits.maxProjects + ' 个项目，请先删除不用的项目。', 409);
    }
    const html = await generateDevHtml(provider, { prompt, name });
    const now = clock();
    const project = {
      id: randomUUID(),
      name,
      prompt,
      providerId: provider.id,
      createdAt: now,
      updatedAt: now,
      currentVersion: 1,
      publishedVersion: null,
      publishedAt: null,
      versions: [{ version: 1, html, prompt, createdAt: now, sourceVersion: null }],
    };
    projects.push(project);
    saveDevProjects(projects);
    return devProjectDetail(project);
  }

  async function reviseDevPage(id, input = {}) {
    const project = devProject(id);
    const prompt = normalizeDevPrompt(input.prompt);
    const provider = devProvider(input?.providerId ? { providerId: input.providerId } : {});
    const current = devVersion(project, null);
    const html = await generateDevHtml(provider, { prompt, name: project.name, currentHtml: current.html });
    const projects = devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    const sourceVersion = stored.currentVersion;
    storeDevVersion(stored, html, prompt, sourceVersion);
    saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  // 回滚：把指定版本的代码复制成一个新版本（不重写历史），旧版本仍可追溯。
  function rollbackDevPage(id, input = {}) {
    const project = devProject(id);
    const version = input?.version;
    if (version == null || version === '') throw new InputError('请选择要回滚的版本。');
    if (Number(version) === project.currentVersion) throw new InputError('这已经是当前版本。', 409);
    const source = devVersion(project, version);
    const projects = devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    storeDevVersion(stored, source.html, '回滚到 v' + source.version, source.version);
    saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  function publishDevPage(id, input = {}) {
    const project = devProject(id);
    const version = devVersion(project, input?.version ?? project.currentVersion);
    const projects = devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    stored.publishedVersion = version.version;
    stored.publishedAt = clock();
    stored.updatedAt = stored.publishedAt;
    saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  function unpublishDevPage(id) {
    const project = devProject(id);
    const projects = devProjects();
    const stored = projects.find((entry) => entry.id === project.id);
    stored.publishedVersion = null;
    stored.publishedAt = null;
    stored.updatedAt = clock();
    saveDevProjects(projects);
    return devProjectDetail(stored);
  }

  function exportDevPage(id, version) {
    const project = devProject(id);
    // 只接受数字版本号；空值/缺省取当前版本，避免把任意字符串当版本。
    const selected = devVersion(project, version == null || version === '' ? null : Number(version));
    return { html: selected.html, filename: devPageFilename(project.name, selected.version) };
  }

  function deleteDevPage(id) {
    const projects = devProjects();
    const remaining = projects.filter((project) => project.id !== id);
    if (remaining.length === projects.length) throw new InputError('项目不存在。', 404);
    saveDevProjects(remaining);
  }

  return {
    listDevPages,
    getDevPage,
    generateDevPage,
    reviseDevPage,
    rollbackDevPage,
    publishDevPage,
    unpublishDevPage,
    exportDevPage,
    deleteDevPage,
  };
}
