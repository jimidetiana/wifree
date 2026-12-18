// 个人端「AI 开发」：让本机模型生成单文件 HTML 页面。
// 约束：生成物只在本机保存、只在沙箱 iframe 中预览，不接触池协议和个人数据。
// 本模块是纯逻辑：提示词、输出提取、安全校验、预览 CSP 注入，方便单独测试。
import { field, InputError } from '@wifree/shared/validation.js';

export const devLimits = {
  maxProjects: 50,
  maxVersions: 20,
  maxHtmlBytes: 256 * 1024,
  maxPrompt: 4000,
};

export const devSystemPrompt = [
  '你是一个只输出单文件网页的前端工程师。',
  '请严格按下面的约束生成：',
  '1. 只输出一个完整的 HTML 文档（以 <!DOCTYPE html> 开头），放在 ```html 代码块中，不要输出解释。',
  '2. 所有 CSS 和 JavaScript 都内联在同一个文件里；不要引用任何外部资源：不要 <script src>、不要 <link>、不要 CDN、外部字体或外部图片。',
  '3. 图片只能使用内联 SVG 或 data: URI。',
  '4. 禁止任何网络请求：不要使用 fetch、XMLHttpRequest、WebSocket、EventSource、sendBeacon，也不要加载远程模块。',
  '5. 表单只做本地交互，不要设置 action 或提交到任何地址。',
  '6. 不要使用 meta refresh，不要使用 target="_top" 或 target="_parent"。',
  '7. 不要读写个人数据、Cookie 或本地存储；页面必须能完全离线运行。',
  '8. 整个文件不超过 256 KB；界面使用简体中文，布局自适应手机和桌面。',
].join('\n');

function devPrompt(requirement, { currentHtml = '', name = '' } = {}) {
  const title = name ? '页面名称：' + name + '\n' : '';
  if (!currentHtml) {
    return title + '请创建这个页面：\n' + requirement;
  }
  return title + '这是当前页面的完整代码：\n\n```html\n' + currentHtml + '\n```\n\n'
    + '请在保持可用功能的前提下继续修改，只输出修改后的完整单文件 HTML。\n修改要求：\n' + requirement;
}

// 统一构建模型请求上下文：新项目只给需求，改版额外带当前版本完整代码。
export function buildDevMessages({ prompt, currentHtml = '', name = '' }) {
  return {
    system: devSystemPrompt,
    messages: [{ role: 'user', content: devPrompt(prompt, { currentHtml, name }) }],
    temperature: 0.4,
  };
}

function hasHtmlDocument(value) {
  return /<!doctype\s+html|<html[\s>]/i.test(value);
}

function htmlStart(text) {
  return text.search(/<!doctype\s+html|<html[\s>]/i);
}

// 从模型输出中取出 HTML：优先取包含 HTML 的代码围栏，否则从 <!DOCTYPE/<html 起截取。
export function extractDevHtml(output) {
  const text = String(output ?? '').replace(/^\uFEFF/, '').trim();
  if (!text) throw new InputError('模型没有返回内容，请重试。', 502);

  const fence = /```[a-zA-Z0-9-]*[ \t]*\r?\n([\s\S]*?)```/g;
  let candidate = null;
  for (const match of text.matchAll(fence)) {
    const body = match[1].trim();
    if (hasHtmlDocument(body)) {
      candidate = body;
      break;
    }
  }

  if (candidate == null) {
    const start = htmlStart(text);
    if (start < 0) {
      throw new InputError('模型输出中没有找到 HTML 页面。请重试，或在需求中说明「只输出单个 HTML 文件」。', 502);
    }
    candidate = text.slice(start);
  }

  // 去掉 </html> 之后的解释性文字，避免把正常页面判成不安全内容。
  const end = /<\/html\s*>/i.exec(candidate);
  if (end) candidate = candidate.slice(0, end.index + end[0].length);
  candidate = candidate.trim();

  if (!hasHtmlDocument(candidate)) {
    throw new InputError('模型输出中没有找到完整的 HTML 页面，请重试。', 502);
  }
  return candidate;
}

function attribute(attributes, name) {
  const pattern = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i');
  const match = pattern.exec(attributes);
  if (!match) return null;
  return (match[1] ?? match[2] ?? match[3] ?? '').trim();
}

const resourceTags = {
  script: { attribute: 'src', label: '外部脚本' },
  link: { attribute: 'href', label: '外部样式表或资源' },
  img: { attribute: 'src', label: '外部图片' },
  iframe: { attribute: 'src', label: '外部页面' },
  source: { attribute: 'src', label: '外部媒体' },
  video: { attribute: 'src', label: '外部视频' },
  audio: { attribute: 'src', label: '外部音频' },
  embed: { attribute: 'src', label: '外部嵌入内容' },
  object: { attribute: 'data', label: '外部对象' },
  track: { attribute: 'src', label: '外部字幕' },
};

function embedded(value) {
  return /^data:/i.test(value) || /^about:blank$/i.test(value);
}

function unsafe(message) {
  return new InputError('生成的页面不安全：' + message + '已拒绝。请重试，并在需求里说明只使用内联代码。');
}

// 校验模型生成的 HTML：只允许自包含、离线、无外发的页面。
export function validateDevHtml(html) {
  if (typeof html !== 'string' || !html.trim()) {
    throw new InputError('生成的页面为空，请重试。');
  }
  const bytes = Buffer.byteLength(html, 'utf8');
  if (bytes > devLimits.maxHtmlBytes) {
    throw new InputError('生成的页面超过 256 KB 上限（' + Math.ceil(bytes / 1024) + ' KB），已拒绝。请缩小需求后重试。', 413);
  }

  const tagPattern = /<([a-z][a-z0-9:-]*)((?:"[^"]*"|'[^']*'|[^>"'])*)>/gi;
  for (const match of html.matchAll(tagPattern)) {
    const tag = match[1].toLowerCase();
    const attributes = match[2];

    if (tag === 'base') throw unsafe('页面使用了 <base> 标签。');

    const resource = resourceTags[tag];
    if (resource) {
      const value = attribute(attributes, resource.attribute);
      if (value && !embedded(value)) {
        throw unsafe('页面引用了' + resource.label + '（<' + tag + '>），不能加载网络资源。');
      }
      if (tag === 'img' || tag === 'source') {
        const srcset = attribute(attributes, 'srcset');
        if (srcset) {
          const candidates = srcset.split(',').map((item) => item.trim().split(/\s+/)[0]).filter(Boolean);
          if (candidates.some((item) => !/^data:/i.test(item))) {
            throw unsafe('页面通过 srcset 引用了外部图片。');
          }
        }
      }
    }

    if (tag === 'form') {
      const action = attribute(attributes, 'action');
      if (action != null && action !== '' && action !== '#') {
        throw unsafe('页面包含会向外提交的表单（form action），不能发送表单数据。');
      }
    }
    const formAction = attribute(attributes, 'formaction');
    if (formAction != null && formAction !== '' && formAction !== '#') {
      throw unsafe('页面包含会向外提交的表单（formaction），不能发送表单数据。');
    }
  }

  // 先做具体的危险写法检查，再兜底扫描任何 http(s) 引用，确保报错信息指向真正原因。
  if (/<meta\b[^>]*http-equiv\s*=\s*(?:"|')?\s*refresh/i.test(html)) {
    throw unsafe('页面使用了 meta refresh 自动跳转。');
  }
  if (/\btarget\s*=\s*(?:"|')?\s*_(?:top|parent)\b/i.test(html)) {
    throw unsafe('页面使用了 target="_top" 或 target="_parent"，可能跳出沙箱。');
  }
  if (/@import\b/i.test(html)) {
    throw unsafe('页面样式使用了 @import 加载外部资源。');
  }
  for (const match of html.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*))\s*\)/gi)) {
    const value = (match[1] ?? match[2] ?? match[3] ?? '').trim();
    if (!value || value.startsWith('#') || /^data:/i.test(value)) continue;
    throw unsafe('页面样式通过 url() 引用了外部资源。');
  }
  if (/(?:\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bsendBeacon\b)/i.test(html)) {
    throw unsafe('页面包含网络请求代码（fetch/XMLHttpRequest/WebSocket/EventSource/sendBeacon）。');
  }

  // xmlns 只是 XML 命名空间，不是网络请求；SVG 页面会被模型正常使用，先剔除再检查 http(s)。
  const withoutNamespaces = html.replace(/xmlns(?::[\w-]+)?\s*=\s*(?:"[^"]*"|'[^']*')/gi, '');
  if (/https?:\/\//i.test(withoutNamespaces)) {
    throw unsafe('页面引用了 http(s) 网络地址。生成物必须完全离线、自包含。');
  }

  return html;
}

// 预览用 HTML：注入严格 CSP，保证即使有遗漏也无法发起网络请求。
export function buildPreviewHtml(html) {
  const meta = '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'unsafe-inline\'; style-src \'unsafe-inline\'; img-src data:">';
  const head = /<head\b[^>]*>/i.exec(html);
  if (head) {
    const at = head.index + head[0].length;
    return html.slice(0, at) + meta + html.slice(at);
  }
  const root = /<html\b[^>]*>/i.exec(html);
  if (root) {
    const at = root.index + root[0].length;
    return html.slice(0, at) + '<head>' + meta + '</head>' + html.slice(at);
  }
  return meta + html;
}

export function normalizeDevPrompt(value) {
  return field(value, '需求描述', devLimits.maxPrompt, { required: true });
}

// 项目名称可选：未填写时用需求第一行做默认名称。
export function normalizeDevName(value, prompt = '') {
  const name = field(value, '项目名称', 60).replace(/\s+/g, ' ');
  if (name) return name;
  const firstLine = String(prompt ?? '').split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
  return firstLine.slice(0, 40) || '未命名页面';
}

export function devPageFilename(name, version) {
  const slug = String(name ?? '')
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'dev-page';
  return 'dev-' + slug + '-v' + version + '.html';
}

export function parseDevPages(raw) {
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((project) => {
    if (!project || typeof project !== 'object' || typeof project.id !== 'string') return [];
    if (!Array.isArray(project.versions)) return [];
    const versions = project.versions.flatMap((version) => {
      if (!version || !Number.isInteger(version.version) || typeof version.html !== 'string') return [];
      return [{
        version: version.version,
        html: version.html,
        prompt: typeof version.prompt === 'string' ? version.prompt : '',
        createdAt: Number.isFinite(version.createdAt) ? version.createdAt : 0,
        sourceVersion: Number.isInteger(version.sourceVersion) ? version.sourceVersion : null,
      }];
    });
    if (!versions.length) return [];
    const currentVersion = versions.some(({ version }) => version === project.currentVersion)
      ? project.currentVersion
      : versions.at(-1).version;
    return [{
      id: project.id,
      name: typeof project.name === 'string' && project.name.trim() ? project.name : '未命名页面',
      prompt: typeof project.prompt === 'string' ? project.prompt : '',
      createdAt: Number.isFinite(project.createdAt) ? project.createdAt : 0,
      updatedAt: Number.isFinite(project.updatedAt) ? project.updatedAt : 0,
      currentVersion,
      publishedVersion: versions.some(({ version }) => version === project.publishedVersion)
        ? project.publishedVersion
        : null,
      publishedAt: Number.isFinite(project.publishedAt) ? project.publishedAt : null,
      providerId: typeof project.providerId === 'string' ? project.providerId : null,
      versions,
    }];
  });
}

function versionSummary(version) {
  return {
    version: version.version,
    createdAt: version.createdAt,
    prompt: version.prompt.slice(0, 200),
    bytes: Buffer.byteLength(version.html, 'utf8'),
    sourceVersion: version.sourceVersion ?? null,
  };
}

// 列表视图：绝不带 HTML 全文，只给版本元信息与已发布版本。
export function devProjectSummary(project) {
  const current = project.versions.find(({ version }) => version === project.currentVersion) ?? project.versions.at(-1);
  return {
    id: project.id,
    name: project.name,
    prompt: project.prompt.slice(0, 300),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
    currentVersion: current.version,
    publishedVersion: project.publishedVersion,
    publishedAt: project.publishedAt,
    providerId: project.providerId ?? null,
    versionCount: project.versions.length,
    versions: project.versions.map(versionSummary),
  };
}

export function devProjectDetail(project) {
  const current = project.versions.find(({ version }) => version === project.currentVersion) ?? project.versions.at(-1);
  return {
    ...devProjectSummary(project),
    html: current.html,
    previewHtml: buildPreviewHtml(current.html),
  };
}
