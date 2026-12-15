// 店铺模块：个人工作站「我的」之下的一个可开关功能，不是工作站中心。
// 开启后店铺页成为对外展示中心；关闭不影响需求/特长/成长等其他功能。
// 店铺资料存 app_settings 键 'shop'（JSON），不新增表；收款仅占位说明，不接真实支付。
import { field, InputError } from '@wifree/shared/validation.js';
import { escapeHtml } from './showcase.js';

export const shopContactTypes = ['email', 'website', 'agent'];

export function normalizeShop(input = {}) {
  const enabled = input.enabled === true;
  const contactType = input.contactType ?? 'email';
  if (!shopContactTypes.includes(contactType)) throw new InputError('请选择联系方式类型：邮箱、网址或智能体地址。');
  const shop = {
    enabled,
    name: field(input.name, '店名', 60, { required: enabled }),
    category: field(input.category, '店铺类目', 40),
    intro: field(input.intro, '一句话介绍', 200),
    contactType,
    contactValue: field(input.contactValue, '联系方式', 200, { required: enabled }),
    // 收款方式占位：只存说明文本（如「邮箱联系后发收款链接」），不存支付凭据、不接真实支付。
    paymentNote: field(input.paymentNote, '收款方式说明', 200),
  };
  if (enabled && contactType === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(shop.contactValue)) {
    throw new InputError('请填写有效的联系邮箱。');
  }
  if (enabled && contactType !== 'email' && !/^https?:\/\//i.test(shop.contactValue)) {
    throw new InputError('网址或智能体地址应以 http:// 或 https:// 开头。');
  }
  return shop;
}

export function parseShop(raw) {
  if (!raw) return { enabled: false, name: '', category: '', intro: '', contactType: 'email', contactValue: '', paymentNote: '' };
  try { return normalizeShop(JSON.parse(raw)); } catch { return parseShop(null); }
}

const kindTitles = { products: '商品', services: '服务', skills: '特长' };

function contactHtml(shop) {
  const value = escapeHtml(shop.contactValue);
  if (shop.contactType === 'email') return `<p>联系：<a href="mailto:${value}">${value}</a></p>`;
  return `<p>联系：<a href="${value}" rel="noopener noreferrer">${value}</a></p>`;
}

// 店铺展示页：单个静态 HTML，内联样式、无脚本无外部资源、用户内容转义。
// 条目带池子 publicationId（已发布时），实现店铺页与池子条目互链标识。
export function buildShopHtml({ shop, items }) {
  const listed = items.filter((item) => kindTitles[item.kind]);
  const cards = listed.map((item) => {
    const price = item.details?.priceCents;
    const meta = [
      kindTitles[item.kind],
      item.category,
      price != null ? '¥' + (price / 100).toFixed(2) : '',
      item.details?.stock != null ? '库存 ' + item.details.stock : '',
      item.publicationTaskId ? '池子发布 ID：' + item.publicationTaskId : '',
    ].filter(Boolean).map((part) => `<span>${escapeHtml(part)}</span>`).join(' ');
    return `<article><h3>${escapeHtml(item.title)}</h3>${item.description ? `<p>${escapeHtml(item.description)}</p>` : ''}<p class="meta">${meta}</p></article>`;
  }).join('\n');
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(shop.name)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2rem auto;padding:0 1rem;line-height:1.6}article{border:1px solid #ddd;border-radius:12px;padding:1rem;margin:1rem 0}.meta{color:#666;font-size:.9em}</style>
</head><body>
<header><h1>${escapeHtml(shop.name)}</h1>
${shop.category ? `<p>${escapeHtml(shop.category)}</p>` : ''}
${shop.intro ? `<p>${escapeHtml(shop.intro)}</p>` : ''}
${contactHtml(shop)}
${shop.paymentNote ? `<p>收款：${escapeHtml(shop.paymentNote)}</p>` : ''}
</header>
<main>${cards || '<p>暂无上架商品或特长。</p>'}</main>
<footer><p>由 WiFree 个人工作站生成 · 需求对接请通过上方联系方式</p></footer>
</body></html>`;
}

export function shopFilename(shop, date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  return `wifree-shop-${day}.html`;
}

// AI 辅助文案接口占位：当前返回模板建议；接入模型连接后在此替换为真实生成，失败不阻塞上架。
export function copySuggestion({ title, category, kind }) {
  const name = field(title, '标题', 80, { required: true });
  const cat = field(category, '类目', 40);
  const label = kindTitles[kind] ?? '商品';
  return {
    source: 'template',
    summary: `${name}${cat ? '（' + cat + '）' : ''}，${label}详情与交付方式可通过联系方式确认。`,
    note: 'AI 文案生成接口已预留，当前为模板建议，可直接修改使用。',
  };
}
