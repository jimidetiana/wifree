// 店铺模块：个人工作站「我的」之下的一个可开关功能，不是工作站中心。
// 开启后店铺页成为对外展示中心；关闭不影响需求/特长/成长等其他功能。
// 店铺资料存 app_settings 键 'shop'（JSON），不新增表。收款走店家自己的微信/支付宝
// 收款码（免费、钱直达店家、平台不抽成、不碰资金），店家人工确认到账。
import { field, InputError, jsonObject } from '@wifree/shared/validation.js';
import { escapeHtml } from '../showcase/index.js';
import { normalizePoint } from '../delivery/index.js';

export const shopContactTypes = ['email', 'website', 'agent'];

// 配送配置：center 为精确配送中心（本地存储，页面只展示地址文字，不输出经纬度），
// tiers 为升序档位 [{maxKm, feeCents}]，最多 5 档。均为纯数据，存 app_settings shop JSON。
export function normalizeDelivery(input) {
  const delivery = input == null ? {} : jsonObject(input, '配送配置');
  return {
    center: normalizeDeliveryCenter(delivery.center),
    tiers: normalizeDeliveryTiers(delivery.tiers),
  };
}

function normalizeDeliveryCenter(input) {
  if (input == null) return null;
  const center = jsonObject(input, '配送中心');
  if (center.lat == null && center.lng == null && !center.addressText) return null;
  const addressText = field(center.addressText, '配送中心地址文字', 200, { required: true });
  // 只填地址也可保存：坐标由保存时自动解析回填（见 desk.saveShop）；
  // 解析失败时 lat/lng 为 null，配送判定按未配置处理，界面提示手填兜底。
  if (center.lat == null && center.lng == null) {
    return { lat: null, lng: null, crs: center.crs === 'wgs84' ? 'wgs84' : 'gcj02', addressText, geocodeSource: '' };
  }
  const point = normalizePoint({ lat: center.lat, lng: center.lng, crs: center.crs }, '配送中心坐标');
  const geocodeSource = field(center.geocodeSource, '坐标来源', 20);
  return {
    lat: point.lat,
    lng: point.lng,
    crs: point.crs,
    addressText,
    ...(geocodeSource ? { geocodeSource } : {}),
  };
}

function normalizeDeliveryTiers(input) {
  if (input == null) return [];
  if (!Array.isArray(input)) throw new InputError('配送档位应为数组。');
  if (input.length > 5) throw new InputError('配送档位最多 5 档。');
  let previous = 0;
  return input.map((item) => {
    const tier = jsonObject(item, '配送档位');
    const maxKm = tier.maxKm;
    if (!Number.isFinite(maxKm) || maxKm <= 0 || maxKm > 500) {
      throw new InputError('配送档位半径应为 0 到 500 之间的大于 0 的数字（公里）。');
    }
    if (maxKm <= previous) throw new InputError('配送档位半径应从小到大升序排列，不能重复。');
    previous = maxKm;
    const feeCents = tier.feeCents;
    if (!Number.isSafeInteger(feeCents) || feeCents < 0 || feeCents > 100_000_000) {
      throw new InputError('配送费应为非负整数分。');
    }
    return { maxKm, feeCents };
  });
}

// 收款码：店家自己的微信/支付宝二维码（图片链接或上传的 data URL），存个人端。
// 平台不经手资金；payeeName 为收款人姓名提示，顾客付款前核对。
const maxQrLength = 700_000; // data URL 上限（约 500KB 图片），防设置 JSON 膨胀

function normalizeQrCode(value, label) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return '';
  if (raw.length > maxQrLength) throw new InputError(label + '图片过大，请压缩后重试或改用图片链接。');
  if (/^https?:\/\/\S+$/i.test(raw)) return raw;
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/.test(raw)) return raw;
  throw new InputError(label + '应为 http(s) 图片链接或上传的二维码图片。');
}

export function normalizePayment(input) {
  const payment = input == null ? {} : jsonObject(input, '收款设置');
  return {
    wechatQr: normalizeQrCode(payment.wechatQr, '微信收款码'),
    alipayQr: normalizeQrCode(payment.alipayQr, '支付宝收款码'),
    payeeName: field(payment.payeeName, '收款人姓名', 40),
  };
}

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
    // 收款说明文本（补充说明，如「大额请先联系」）；收款码在 payment 里。
    paymentNote: field(input.paymentNote, '收款方式说明', 200),
    payment: normalizePayment(input.payment),
    delivery: normalizeDelivery(input.delivery),
  };
  if (enabled && contactType === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(shop.contactValue)) {
    throw new InputError('请填写有效的联系邮箱。');
  }
  if (enabled && contactType !== 'email' && !/^https?:\/\//i.test(shop.contactValue)) {
    throw new InputError('网址或智能体地址应以 http:// 或 https:// 开头。');
  }
  return shop;
}

export function emptyShop() {
  return {
    enabled: false, name: '', category: '', intro: '', contactType: 'email', contactValue: '', paymentNote: '',
    payment: { wechatQr: '', alipayQr: '', payeeName: '' },
    delivery: { center: null, tiers: [] },
  };
}

export function parseShop(raw) {
  if (!raw) return emptyShop();
  try { return normalizeShop(JSON.parse(raw)); } catch { return emptyShop(); }
}

// 商店只卖商品：服务与特长不进商店（在「我的 · 能力」）。
const kindTitles = { products: '商品' };

function contactHtml(shop) {
  const value = escapeHtml(shop.contactValue);
  if (shop.contactType === 'email') return `<p>联系：<a href="mailto:${value}">${value}</a></p>`;
  return `<p>联系：<a href="${value}" rel="noopener noreferrer">${value}</a></p>`;
}

// 配送范围说明：只展示档位、费用与地址文字，绝不输出精确经纬度。
function deliveryHtml(delivery) {
  const center = delivery?.center;
  const tiers = Array.isArray(delivery?.tiers) ? delivery.tiers : [];
  if (!center) return '';
  const rows = tiers.map((tier) =>
    `<li>${escapeHtml(String(tier.maxKm))} 公里内：配送费 ¥${(tier.feeCents / 100).toFixed(2)}</li>`).join('');
  return `<section class="delivery"><h2>配送范围</h2>`
    + `<p>配送中心：${escapeHtml(center.addressText)}</p>`
    + (rows ? `<ul>${rows}</ul>` : '<p>暂未设置配送档位，请通过联系方式确认配送费。</p>')
    + '<p class="meta">精确收货地址请通过上方联系方式直接发给卖家；池子只展示模糊位置。</p>'
    + '</section>';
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
${deliveryHtml(shop.delivery)}
</header>
<main>${cards || '<p>暂无上架商品。</p>'}</main>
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
