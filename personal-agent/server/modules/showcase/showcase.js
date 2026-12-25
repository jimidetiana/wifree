// 「我的展示页」生成器：把本机条目汇总成单个静态 HTML。
// 约束：内联样式、无外部资源、无脚本；所有用户内容先 HTML 转义再拼接，防 XSS。
// 生成结果只在界面预览/下载，不会自动公网暴露，托管由用户自行决定。
import { formatCents, personalModules } from '@wifree/shared/personal.js';
import { formatSpacetimeWindow, spacetimeLocationLabel } from '@wifree/shared/spacetime.js';
import { emailPattern } from '@wifree/shared/validation.js';

const sectionOrder = ['needs', 'skills', 'services', 'products'];
const sectionTitles = {
  needs: '我的需求',
  skills: '我的特长',
  services: '我的服务',
  products: '我的商品',
};

const escapeMap = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (character) => escapeMap[character]);
}

function richText(value) {
  return escapeHtml(value).replace(/\r?\n/g, '<br>');
}

function contactBlock(contact) {
  const value = String(contact ?? '').trim();
  if (!value) return '<p class="muted">暂未填写联系方式，可在个人端补充。</p>';
  if (/^https?:\/\//i.test(value)) {
    const escaped = escapeHtml(value);
    return `<p><a href="${escaped}" rel="noopener noreferrer">${escaped}</a></p>`;
  }
  if (emailPattern.test(value)) {
    const escaped = escapeHtml(value);
    return `<p><a href="mailto:${escaped}">${escaped}</a></p>`;
  }
  return `<p>${richText(value)}</p>`;
}

function detailParts(item) {
  const details = item.details ?? {};
  const parts = [];
  if (item.category) parts.push(item.category);
  const price = details.priceCents ?? details.budgetCents;
  if (price != null) {
    const label = details.budgetCents != null ? '预算' : '价格';
    parts.push(label + ' ' + formatCents(price) + ' 元' + (details.unit ? ' / ' + details.unit : ''));
  }
  if (details.stock != null) parts.push('库存 ' + details.stock);
  if (details.deadline) parts.push('截止 ' + details.deadline);
  const timeWindow = formatSpacetimeWindow(details.spacetime);
  if (timeWindow) parts.push(timeWindow);
  const place = spacetimeLocationLabel(details.spacetime?.location);
  if (place) parts.push(place);
  const status = personalModules[item.kind]?.statuses?.[item.status];
  if (status) parts.push(status);
  return parts;
}

function itemBlock(item) {
  const meta = detailParts(item).map((part) => `<span>${escapeHtml(part)}</span>`).join('');
  return `<article class="item">
      <div class="item-heading">
        <h3>${escapeHtml(item.title)}</h3>
        ${item.solved ? '<span class="solved">已解决</span>' : ''}
      </div>
      ${item.description ? `<p class="description">${richText(item.description)}</p>` : ''}
      ${meta ? `<p class="meta">${meta}</p>` : ''}
    </article>`;
}

export function buildShowcaseHtml({ items = [], contact = '', now = new Date() } = {}) {
  const groups = sectionOrder
    .map((kind) => ({ kind, items: items.filter((item) => item.kind === kind) }))
    .filter(({ items: group }) => group.length);
  const sections = groups.map(({ kind, items: group }) => `<section class="section">
    <h2>${escapeHtml(sectionTitles[kind] ?? personalModules[kind]?.label ?? kind)}</h2>
    <div class="items">${group.map(itemBlock).join('\n')}</div>
  </section>`).join('\n');
  const generated = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();

  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'">
<title>我的展示页</title>
<style>
  :root { color-scheme: light; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 40px 20px; color: #22352a; background: #f6f8f4;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif;
    line-height: 1.65; }
  .page { max-width: 920px; margin: 0 auto; padding: 34px clamp(18px, 4vw, 44px);
    background: #fff; border: 1px solid #e4ebe1; border-radius: 20px; box-shadow: 0 12px 40px #1e382b12; }
  header h1 { margin: 0; font-size: clamp(26px, 4vw, 36px); letter-spacing: -.03em; }
  header p { margin: 8px 0 0; color: #66786c; font-size: 14px; }
  .contact { margin-top: 24px; padding: 16px 18px; border: 1px solid #e3ece0; border-radius: 12px; background: #f8fbf6; }
  .contact h2 { margin: 0 0 6px; font-size: 15px; }
  .contact p { margin: 0; overflow-wrap: anywhere; }
  .contact a { color: #35694a; }
  .section { margin-top: 30px; }
  .section > h2 { margin: 0 0 12px; padding-bottom: 8px; border-bottom: 1px solid #e8ede5; font-size: 19px; }
  .items { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 270px), 1fr)); gap: 12px; }
  .item { padding: 14px 16px; border: 1px solid #e8ede5; border-radius: 12px; background: #fcfdfb; }
  .item-heading { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
  .item h3 { margin: 0; font-size: 16px; overflow-wrap: anywhere; }
  .solved { flex: none; padding: 2px 8px; border-radius: 999px; color: #3b6850; background: #e8f3e7; font-size: 11px; }
  .description { margin: 8px 0 0; color: #465b4c; font-size: 13px; overflow-wrap: anywhere; }
  .meta { display: flex; flex-wrap: wrap; gap: 6px 14px; margin: 10px 0 0; color: #718276; font-size: 12px; }
  .empty { margin-top: 26px; color: #66786c; }
  footer { margin-top: 34px; padding-top: 14px; border-top: 1px solid #e8ede5; color: #819086; font-size: 11px; }
  .muted { color: #819086; }
</style>
</head>
<body>
<main class="page">
  <header>
    <h1>我的展示页</h1>
    <p>需求、能力与商品的个人汇总</p>
  </header>
  <section class="contact">
    <h2>联系方式</h2>
    ${contactBlock(contact)}
  </section>
  ${sections || '<p class="empty">还没有可展示的条目。</p>'}
  <footer>由 Agent Desk 在本机生成 · ${escapeHtml(generated.toISOString().slice(0, 10))} · 内容由本人维护</footer>
</main>
</body>
</html>
`;
}

export function showcaseFilename(now = new Date()) {
  const date = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  return 'wifree-showcase-' + date.toISOString().slice(0, 10) + '.html';
}
