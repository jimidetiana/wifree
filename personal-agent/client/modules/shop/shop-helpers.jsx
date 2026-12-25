import { Bot, Globe, Mail, Package } from 'lucide-react';
import { numberOrNull } from './checkout.js';

// 店铺是「我的」之下的一个可开关功能模块，不是工作站中心。
// 「店铺」页以顾客为主、只卖商品：商品按类目货架陈列，可进购物车下单。
// 服务与特长不进商店，留在「我的 · 能力」。管理维护全部在「店铺管理」页。
export const coordinateSystems = [
  { value: 'gcj02', label: 'GCJ-02（国内地图选点）' },
  { value: 'wgs84', label: 'WGS84（手机定位）' },
];

export function emptyCenter() {
  return { lat: '', lng: '', crs: 'gcj02', addressText: '' };
}

export function emptyShopForm() {
  return {
    enabled: false, name: '', category: '', intro: '', contactType: 'email', contactValue: '', paymentNote: '',
    payment: { wechatQr: '', alipayQr: '', payeeName: '' },
    delivery: { center: emptyCenter(), tiers: [] },
  };
}

export function deliveryForm(delivery) {
  const center = delivery?.center;
  return {
    center: center
      ? {
        lat: String(center.lat ?? ''), lng: String(center.lng ?? ''),
        crs: center.crs ?? 'gcj02', addressText: center.addressText ?? '',
      }
      : emptyCenter(),
    tiers: Array.isArray(delivery?.tiers)
      ? delivery.tiers.map((tier) => ({
        maxKm: String(tier.maxKm ?? ''),
        feeYuan: String(Number(tier.feeCents ?? 0) / 100),
      }))
      : [],
  };
}

export function shopForm(shop) {
  return { ...emptyShopForm(), ...shop, payment: { ...emptyShopForm().payment, ...(shop?.payment ?? {}) }, delivery: deliveryForm(shop?.delivery) };
}

// 把表单里的字符串换算成服务端 JSON：档位半径用公里，配送费由元换算为整数分。
export function deliveryPayload(delivery) {
  const centerSource = delivery?.center ?? {};
  const centerFields = ['lat', 'lng', 'addressText'];
  const filled = centerFields.filter((key) => String(centerSource[key] ?? '').trim() !== '');
  const center = filled.length
    ? {
      lat: numberOrNull(centerSource.lat), lng: numberOrNull(centerSource.lng),
      crs: centerSource.crs || 'gcj02', addressText: String(centerSource.addressText ?? '').trim(),
    }
    : null;
  const tiers = (delivery?.tiers ?? [])
    .filter((tier) => String(tier.maxKm ?? '').trim() !== '' || String(tier.feeYuan ?? '').trim() !== '')
    .map((tier) => ({
      maxKm: numberOrNull(tier.maxKm),
      feeCents: String(tier.feeYuan ?? '').trim() === '' ? null : Math.round(Number(tier.feeYuan) * 100),
    }));
  return { center, tiers };
}

export function emptyAddressForm() {
  return { label: '', addressText: '', lat: '', lng: '', crs: 'wgs84' };
}

export const kindMeta = {
  products: { label: '商品', icon: Package, tone: 'peach' },
};

// 无图占位：按类目配低饱和色块 + 商品首字，避免廉价图标感（见 docs/shop-design.md）。
const categoryTones = {
  '饮料': 'drink', '方便食品': 'instant', '零食': 'snack',
  '调味品': 'seasoning', '日用品': 'daily', '文具': 'stationery',
};

export function ProductVisual({ item, large = false }) {
  const image = itemImage(item);
  if (image) return <img className={'shop-good-image' + (large ? ' shop-good-image-large' : '')} src={image} alt="" loading="lazy" />;
  const tone = categoryTones[item.category] ?? 'neutral';
  return (
    <span className={'shop-good-image shop-good-placeholder tone-' + tone + (large ? ' shop-good-image-large' : '')} aria-hidden="true">
      <span className="shop-good-initial">{(item.title || '商').slice(0, 1)}</span>
      {item.category && <span className="shop-good-visual-cat">{item.category}</span>}
    </span>
  );
}

export function hasTransparency(item) {
  const info = item.details?.productInfo ?? {};
  return info.cost?.totalCents != null || Boolean(info.invoice?.number || info.standard?.code);
}

export function priceText(item) {
  const cents = item.details?.priceCents;
  if (cents == null) return null;
  const yuan = Number(cents) / 100;
  return '¥' + (Number.isInteger(yuan) ? yuan : yuan.toFixed(2)) + (item.details?.unit ? ' / ' + item.details.unit : '');
}

export function itemImage(item) {
  const match = String(item.description ?? '').match(/图片：(https?:\S+)/);
  return match ? match[1] : null;
}

export function itemSummary(item) {
  return String(item.description ?? '').replace(/图片：https?:\S+/, '').trim();
}

export const contactMeta = {
  email: { label: '邮箱联系', icon: Mail },
  website: { label: '访问店家网址', icon: Globe },
  agent: { label: '联系店家智能体', icon: Bot },
};

export function contactHref(shop, item, verb = '咨询') {
  if (!shop.contactValue) return null;
  if (shop.contactType === 'email') {
    const subject = item ? verb + '「' + item.title + '」' : '咨询「' + (shop.name || '店铺') + '」';
    return 'mailto:' + shop.contactValue + '?subject=' + encodeURIComponent(subject);
  }
  return /^https?:\/\//i.test(shop.contactValue) ? shop.contactValue : null;
}

export function yuanText(cents) {
  if (cents == null) return null;
  const yuan = Number(cents) / 100;
  return '¥' + (Number.isInteger(yuan) ? yuan : yuan.toFixed(2));
}

export const orderStatusMeta = {
  pending: { label: '待确认', tone: 'pending' },
  confirmed: { label: '已确认', tone: 'confirmed' },
  completed: { label: '已完成', tone: 'completed' },
  cancelled: { label: '已取消', tone: 'cancelled' },
};

export function deliveryFeeText(order) {
  const delivery = order.delivery ?? {};
  if (delivery.status === 'pickup') return '自取';
  if (delivery.feeCents != null) {
    return (delivery.feeCents === 0 ? '免配送费' : '配送费 ' + yuanText(delivery.feeCents))
      + (delivery.distanceKm != null ? '（约 ' + delivery.distanceKm + ' 公里）' : '');
  }
  return '配送费待店家确认';
}

export const paymentStatusMeta = {
  unpaid: { label: '待付款', tone: 'unpaid' },
  claimed_paid: { label: '顾客称已付', tone: 'claimed' },
  paid: { label: '已收款', tone: 'paid' },
};

// 商品详情（成本透明）：结构见 docs/product-detail.md。
// 店家填了什么展示什么；没填的明确标「未提供」，不留空猜测。
export const NOT_PROVIDED = '未提供';

export function DetailRow({ label, children }) {
  const empty = children == null || children === '';
  return (
    <div className="product-detail-row">
      <dt>{label}</dt>
      <dd className={empty ? 'product-detail-missing' : ''}>{empty ? NOT_PROVIDED : children}</dd>
    </div>
  );
}

export function batchExpiry(batch) {
  if (batch.expiresOn) return batch.expiresOn;
  if (batch.producedOn && batch.shelfLifeDays) {
    const date = new Date(batch.producedOn + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + batch.shelfLifeDays);
    return date.toISOString().slice(0, 10) + '（按保质期推算）';
  }
  return '';
}

// 标准号前缀的通用含义（系统说明，与店家填写的标准含义分开标注）。
export function standardKindNote(code) {
  const text = String(code ?? '').trim().toUpperCase();
  if (text.startsWith('GB/T')) return 'GB/T 为推荐性国家标准：国家推荐采用，生产者自愿执行，但一旦标注即须符合。';
  if (text.startsWith('GB')) return 'GB 为强制性国家标准：必须执行，不符合不得生产销售。';
  if (/^(QB|NY|SB|DB)/.test(text)) return '行业/地方标准：在相应行业或地区范围内适用。';
  if (text.startsWith('Q/')) return 'Q/ 开头为企业标准：由生产企业自己制定并公开，指标不得低于强制性国家标准。';
  return '';
}

export function yuanInput(cents) {
  return cents == null ? '' : String(cents / 100);
}

export function centsInput(yuan) {
  const text = String(yuan ?? '').trim();
  return text === '' ? null : Math.round(Number(text) * 100);
}

export function infoForm(item) {
  const info = item.details?.productInfo ?? {};
  return {
    spec: info.spec ?? '', netContent: info.netContent ?? '',
    ingredients: info.ingredients ?? '', storage: info.storage ?? '',
    afterSales: info.afterSales ?? '', deliveryNote: info.deliveryNote ?? '',
    origin: info.origin ?? '', producer: info.producer ?? '',
    producerLicense: info.producerLicense ?? '',
    costYuan: yuanInput(info.cost?.totalCents),
    parts: (info.cost?.parts ?? []).map((part) => ({ label: part.label, yuan: yuanInput(part.cents) })),
    invoice: {
      number: info.invoice?.number ?? '', issuedOn: info.invoice?.issuedOn ?? '',
      seller: info.invoice?.seller ?? '', amountYuan: yuanInput(info.invoice?.amountCents),
      imageUrl: info.invoice?.imageUrl ?? '', note: info.invoice?.note ?? '',
    },
    batches: (info.batches ?? []).map((batch) => ({
      batchNo: batch.batchNo ?? '', producedOn: batch.producedOn ?? '',
      shelfLifeDays: batch.shelfLifeDays ?? '', expiresOn: batch.expiresOn ?? '',
      quantity: batch.quantity ?? '',
    })),
    standard: {
      code: info.standard?.code ?? '', name: info.standard?.name ?? '',
      meaning: info.standard?.meaning ?? '', grade: info.standard?.grade ?? '',
    },
    certifications: (info.certifications ?? []).map((cert) => ({
      name: cert.name ?? '', issuer: cert.issuer ?? '', reportNo: cert.reportNo ?? '',
      imageUrl: cert.imageUrl ?? '', note: cert.note ?? '',
    })),
  };
}
