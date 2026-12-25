import { useCallback, useEffect, useRef, useState } from 'react';
import { BadgeCheck, Bike, Bot, Check, ClipboardList, Copy, Download, ExternalLink, Eye, Globe, Mail, MapPin, Minus, Package, Plus, Search, Send, Settings2, ShieldCheck, ShoppingCart, Sparkles, Store, Trash2, X } from 'lucide-react';
import { api } from '../core/index.js';
import { Button, Field, Modal, Notice } from '../core/index.js';
import {
  buildDeliveryJudgeBody, buildShopOrderBody, checkoutPoint, createOrderIdempotencyKey,
  emptyCheckout, numberOrNull, prefillCheckout, updateCheckoutAddress,
} from './checkout.js';

// 店铺是「我的」之下的一个可开关功能模块，不是工作站中心。
// 「店铺」页以顾客为主、只卖商品：商品按类目货架陈列，可进购物车下单。
// 服务与特长不进商店，留在「我的 · 能力」。管理维护全部在「店铺管理」页。
const coordinateSystems = [
  { value: 'gcj02', label: 'GCJ-02（国内地图选点）' },
  { value: 'wgs84', label: 'WGS84（手机定位）' },
];

function emptyCenter() {
  return { lat: '', lng: '', crs: 'gcj02', addressText: '' };
}

function emptyShopForm() {
  return {
    enabled: false, name: '', category: '', intro: '', contactType: 'email', contactValue: '', paymentNote: '',
    payment: { wechatQr: '', alipayQr: '', payeeName: '' },
    delivery: { center: emptyCenter(), tiers: [] },
  };
}

function deliveryForm(delivery) {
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

function shopForm(shop) {
  return { ...emptyShopForm(), ...shop, payment: { ...emptyShopForm().payment, ...(shop?.payment ?? {}) }, delivery: deliveryForm(shop?.delivery) };
}

// 把表单里的字符串换算成服务端 JSON：档位半径用公里，配送费由元换算为整数分。
function deliveryPayload(delivery) {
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

function emptyAddressForm() {
  return { label: '', addressText: '', lat: '', lng: '', crs: 'wgs84' };
}


const kindMeta = {
  products: { label: '商品', icon: Package, tone: 'peach' },
};

// 无图占位：按类目配低饱和色块 + 商品首字，避免廉价图标感（见 docs/shop-design.md）。
const categoryTones = {
  '饮料': 'drink', '方便食品': 'instant', '零食': 'snack',
  '调味品': 'seasoning', '日用品': 'daily', '文具': 'stationery',
};

function ProductVisual({ item, large = false }) {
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

function hasTransparency(item) {
  const info = item.details?.productInfo ?? {};
  return info.cost?.totalCents != null || Boolean(info.invoice?.number || info.standard?.code);
}

function priceText(item) {
  const cents = item.details?.priceCents;
  if (cents == null) return null;
  const yuan = Number(cents) / 100;
  return '¥' + (Number.isInteger(yuan) ? yuan : yuan.toFixed(2)) + (item.details?.unit ? ' / ' + item.details.unit : '');
}

function itemImage(item) {
  const match = String(item.description ?? '').match(/图片：(https?:\S+)/);
  return match ? match[1] : null;
}

function itemSummary(item) {
  return String(item.description ?? '').replace(/图片：https?:\S+/, '').trim();
}


const contactMeta = {
  email: { label: '邮箱联系', icon: Mail },
  website: { label: '访问店家网址', icon: Globe },
  agent: { label: '联系店家智能体', icon: Bot },
};

function contactHref(shop, item, verb = '咨询') {
  if (!shop.contactValue) return null;
  if (shop.contactType === 'email') {
    const subject = item ? verb + '「' + item.title + '」' : '咨询「' + (shop.name || '店铺') + '」';
    return 'mailto:' + shop.contactValue + '?subject=' + encodeURIComponent(subject);
  }
  return /^https?:\/\//i.test(shop.contactValue) ? shop.contactValue : null;
}


function yuanText(cents) {
  if (cents == null) return null;
  const yuan = Number(cents) / 100;
  return '¥' + (Number.isInteger(yuan) ? yuan : yuan.toFixed(2));
}

const orderStatusMeta = {
  pending: { label: '待确认', tone: 'pending' },
  confirmed: { label: '已确认', tone: 'confirmed' },
  completed: { label: '已完成', tone: 'completed' },
  cancelled: { label: '已取消', tone: 'cancelled' },
};

function deliveryFeeText(order) {
  const delivery = order.delivery ?? {};
  if (delivery.status === 'pickup') return '自取';
  if (delivery.feeCents != null) {
    return (delivery.feeCents === 0 ? '免配送费' : '配送费 ' + yuanText(delivery.feeCents))
      + (delivery.distanceKm != null ? '（约 ' + delivery.distanceKm + ' 公里）' : '');
  }
  return '配送费待店家确认';
}

const paymentStatusMeta = {
  unpaid: { label: '待付款', tone: 'unpaid' },
  claimed_paid: { label: '顾客称已付', tone: 'claimed' },
  paid: { label: '已收款', tone: 'paid' },
};

// 顾客付款区：扫店家自己的收款码，钱直达店家，平台不抽成、不经手资金。
function PaymentPanel({ shop, order, busy, onClaimed }) {
  const payment = shop.payment ?? {};
  const codes = [
    payment.wechatQr && { label: '微信收款码', src: payment.wechatQr },
    payment.alipayQr && { label: '支付宝收款码', src: payment.alipayQr },
  ].filter(Boolean);
  if (order.paymentStatus === 'paid') {
    return <p className="shop-pay-done"><Check size={15} /> 店家已确认收款，谢谢惠顾。</p>;
  }
  if (order.paymentStatus === 'claimed_paid') {
    return <p className="shop-pay-done"><Check size={15} /> 已提交付款确认，店家核对到账后会确认收款。</p>;
  }
  if (order.totalCents == null) {
    return (
      <p className="shop-pay-wait">本单含面议商品或配送费未定，合计待店家确认；
        请等店家确认金额后再扫码付款，不要先付。</p>
    );
  }
  return (
    <div className="shop-pay">
      <div className="shop-pay-head">
        <strong>扫码付款 {yuanText(order.totalCents)}</strong>
        <span>钱直达店家，平台不抽成</span>
      </div>
      {codes.length > 0 ? (
        <div className="shop-pay-codes">
          {codes.map((code) => (
            <figure key={code.label}>
              <img src={code.src} alt={code.label} />
              <figcaption>{code.label}</figcaption>
            </figure>
          ))}
        </div>
      ) : (
        <p className="shop-pay-wait">店家还没配置收款码{order.paymentNote ? '：' + order.paymentNote : '，请按联系方式与店家对接付款。'}</p>
      )}
      <p className="shop-pay-note">
        付款金额请填 <strong>{yuanText(order.totalCents)}</strong>，备注填订单号 <strong>{order.code}</strong>
        {payment.payeeName ? <>，收款人应为 <strong>{payment.payeeName}</strong>，付前请核对</> : ''}。
        付完点下面按钮，店家核对到账后确认收款。
      </p>
      <Button icon={Check} busy={busy} onClick={() => void onClaimed()}>我已付款</Button>
    </div>
  );
}

// 商品详情（成本透明）：结构见 docs/product-detail.md。
// 店家填了什么展示什么；没填的明确标「未提供」，不留空猜测。
const NOT_PROVIDED = '未提供';

function DetailRow({ label, children }) {
  const empty = children == null || children === '';
  return (
    <div className="product-detail-row">
      <dt>{label}</dt>
      <dd className={empty ? 'product-detail-missing' : ''}>{empty ? NOT_PROVIDED : children}</dd>
    </div>
  );
}

function batchExpiry(batch) {
  if (batch.expiresOn) return batch.expiresOn;
  if (batch.producedOn && batch.shelfLifeDays) {
    const date = new Date(batch.producedOn + 'T00:00:00Z');
    date.setUTCDate(date.getUTCDate() + batch.shelfLifeDays);
    return date.toISOString().slice(0, 10) + '（按保质期推算）';
  }
  return '';
}

// 标准号前缀的通用含义（系统说明，与店家填写的标准含义分开标注）。
function standardKindNote(code) {
  const text = String(code ?? '').trim().toUpperCase();
  if (text.startsWith('GB/T')) return 'GB/T 为推荐性国家标准：国家推荐采用，生产者自愿执行，但一旦标注即须符合。';
  if (text.startsWith('GB')) return 'GB 为强制性国家标准：必须执行，不符合不得生产销售。';
  if (/^(QB|NY|SB|DB)/.test(text)) return '行业/地方标准：在相应行业或地区范围内适用。';
  if (text.startsWith('Q/')) return 'Q/ 开头为企业标准：由生产企业自己制定并公开，指标不得低于强制性国家标准。';
  return '';
}

export function ProductDetail({ item, shop, onClose }) {
  const info = item.details?.productInfo ?? {};
  const price = item.details?.priceCents;
  const cost = info.cost?.totalCents;
  const parts = info.cost?.parts ?? [];
  const invoice = info.invoice ?? {};
  const hasInvoice = Boolean(invoice.number || invoice.seller || invoice.imageUrl || invoice.issuedOn);
  const batches = info.batches ?? [];
  const standard = info.standard ?? {};
  const certifications = info.certifications ?? [];
  const margin = price != null && cost != null ? price - cost : null;
  const image = itemImage(item);
  const summary = itemSummary(item);
  const stock = item.kind === 'products' ? item.details?.stock : null;
  const href = shop?.enabled ? contactHref(shop, item) : null;

  return (
    <Modal wide title={item.title} description="商品详情 · 成本与标准透明" onClose={onClose}>
      <div className="dialog-body product-detail">
        <div className="detail-top">
          <ProductVisual item={item} large />
          <div className="detail-top-copy">
            <div className="detail-price">{priceText(item) ?? '面议'}</div>
            <div className="detail-tags">
              {item.category && <span className="store-cat">{item.category}</span>}
              {hasTransparency(item) && <span className="detail-tag-trust"><ShieldCheck size={12} />成本透明</span>}
              {stock === 0 && <span className="detail-tag-out">已售罄</span>}
            </div>
            {summary && <p className="product-detail-summary">{summary}</p>}
          </div>
        </div>

        <h3>基本信息</h3>
        <dl>
          <DetailRow label="规格">{info.spec}</DetailRow>
          <DetailRow label="净含量">{info.netContent}</DetailRow>
          <DetailRow label="类目">{item.category}</DetailRow>
          <DetailRow label="库存">{stock == null ? '' : (stock === 0 ? '已售罄' : stock + ' 件')}</DetailRow>
        </dl>

        <h3>成本透明</h3>
        <dl>
          <DetailRow label="成本价（单件）">{cost == null ? '' : yuanText(cost)}</DetailRow>
          {parts.map((part, index) => (
            <DetailRow key={index} label={'· ' + part.label}>{yuanText(part.cents)}</DetailRow>
          ))}
          {parts.length === 0 && <DetailRow label="成本构成">{''}</DetailRow>}
          <DetailRow label="毛利（售价−成本）">
            {margin == null ? '' : yuanText(margin)
              + (cost > 0 ? '，加价率 ' + Math.round((margin / cost) * 100) + '%' : '')
              + (price > 0 ? '，毛利率 ' + Math.round((margin / price) * 100) + '%' : '')}
          </DetailRow>
        </dl>
        <h4>发票证明</h4>
        {hasInvoice ? (
          <dl>
            <DetailRow label="发票号码">{invoice.number}</DetailRow>
            <DetailRow label="开票日期">{invoice.issuedOn}</DetailRow>
            <DetailRow label="销售方">{invoice.seller}</DetailRow>
            <DetailRow label="发票金额">{invoice.amountCents == null ? '' : yuanText(invoice.amountCents)}</DetailRow>
            <DetailRow label="发票图片">
              {invoice.imageUrl
                ? <a href={invoice.imageUrl} target="_blank" rel="noreferrer">查看发票图片</a> : ''}
            </DetailRow>
            {invoice.note && <DetailRow label="备注">{invoice.note}</DetailRow>}
          </dl>
        ) : (
          <p className="product-detail-missing">发票证明：{NOT_PROVIDED}（店家未提供进货发票，请自行判断）</p>
        )}

        <h3>生产与批次</h3>
        {batches.length === 0
          ? <p className="product-detail-missing">生产日期/批次：{NOT_PROVIDED}</p>
          : (
            <>
              {batches.length === 1 && <p className="shop-card-note">本批为整批统一批次。</p>}
              {batches.length > 1 && <p className="shop-card-note">多批次在售，发货批次以实物标签为准。</p>}
              <ul className="product-detail-batches">
                {batches.map((batch, index) => (
                  <li key={index}>
                    <strong>{batch.batchNo || '批次 ' + (index + 1)}</strong>
                    <span>生产日期 {batch.producedOn || NOT_PROVIDED}</span>
                    <span>保质期 {batch.shelfLifeDays ? batch.shelfLifeDays + ' 天' : NOT_PROVIDED}</span>
                    <span>到期日 {batchExpiry(batch) || NOT_PROVIDED}</span>
                    {batch.quantity != null && <span>本批 {batch.quantity} 件</span>}
                  </li>
                ))}
              </ul>
            </>
          )}
        <dl>
          <DetailRow label="产地">{info.origin}</DetailRow>
          <DetailRow label="生产商">{info.producer}</DetailRow>
          <DetailRow label="生产许可证号">{info.producerLicense}</DetailRow>
        </dl>

        <h3>产品标准</h3>
        <dl>
          <DetailRow label="执行标准">{[standard.code, standard.name && '《' + standard.name + '》']
            .filter(Boolean).join(' ')}</DetailRow>
          <DetailRow label="等级">{standard.grade}</DetailRow>
          {standardKindNote(standard.code) && (
            <DetailRow label="标准类型">{standardKindNote(standard.code)}</DetailRow>
          )}
          <DetailRow label="标准含义（店家说明）">{standard.meaning}</DetailRow>
        </dl>
        <h4>认证与质检</h4>
        {certifications.length === 0
          ? <p className="product-detail-missing">认证/质检证明：{NOT_PROVIDED}</p>
          : (
            <ul className="product-detail-batches">
              {certifications.map((cert, index) => (
                <li key={index}>
                  <strong>{cert.name}</strong>
                  {cert.issuer && <span>{cert.issuer}</span>}
                  {cert.reportNo && <span>编号 {cert.reportNo}</span>}
                  {cert.imageUrl && <a href={cert.imageUrl} target="_blank" rel="noreferrer">查看证明</a>}
                  {cert.note && <span>{cert.note}</span>}
                </li>
              ))}
            </ul>
          )}

        <h3>其他说明</h3>
        <dl>
          <DetailRow label="配料/成分">{info.ingredients}</DetailRow>
          <DetailRow label="储存方式">{info.storage}</DetailRow>
          <DetailRow label="售后/退换">{info.afterSales}</DetailRow>
          <DetailRow label="配送说明">{info.deliveryNote}</DetailRow>
        </dl>
        {href && (
          <div className="shop-form-actions">
            <a className="button button-secondary shop-contact-btn" href={href}
              {...(shop.contactType === 'email' ? {} : { target: '_blank', rel: 'noreferrer' })}>
              联系店家咨询</a>
          </div>
        )}
      </div>
    </Modal>
  );
}

function yuanInput(cents) {
  return cents == null ? '' : String(cents / 100);
}

function centsInput(yuan) {
  const text = String(yuan ?? '').trim();
  return text === '' ? null : Math.round(Number(text) * 100);
}

function infoForm(item) {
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

// 店家侧商品详情编辑：成本/发票/批次/标准等字段录入，存 details.productInfo。
export function ProductInfoEditor({ item, onClose, onSaved }) {
  const [form, setForm] = useState(() => infoForm(item));
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const set = (patch) => setForm((current) => ({ ...current, ...patch }));
  const setNested = (key, patch) => setForm((current) => ({ ...current, [key]: { ...current[key], ...patch } }));
  const setRow = (key, index, patch) => setForm((current) => ({
    ...current, [key]: current[key].map((row, at) => at === index ? { ...row, ...patch } : row),
  }));
  const addRow = (key, row) => setForm((current) => ({ ...current, [key]: [...current[key], row] }));
  const removeRow = (key, index) => setForm((current) => ({
    ...current, [key]: current[key].filter((_, at) => at !== index),
  }));

  async function save() {
    setBusy(true);
    try {
      const parts = form.parts
        .filter((part) => part.label.trim() || String(part.yuan).trim())
        .map((part) => ({ label: part.label.trim(), cents: centsInput(part.yuan) }));
      const productInfo = {
        spec: form.spec, netContent: form.netContent, ingredients: form.ingredients,
        storage: form.storage, afterSales: form.afterSales, deliveryNote: form.deliveryNote,
        origin: form.origin, producer: form.producer, producerLicense: form.producerLicense,
        cost: { totalCents: parts.length ? null : centsInput(form.costYuan), parts },
        invoice: {
          number: form.invoice.number, issuedOn: form.invoice.issuedOn,
          seller: form.invoice.seller, amountCents: centsInput(form.invoice.amountYuan),
          imageUrl: form.invoice.imageUrl, note: form.invoice.note,
        },
        batches: form.batches
          .filter((batch) => Object.values(batch).some((value) => String(value).trim()))
          .map((batch) => ({
            batchNo: batch.batchNo, producedOn: batch.producedOn,
            shelfLifeDays: String(batch.shelfLifeDays).trim() === '' ? null : Number(batch.shelfLifeDays),
            expiresOn: batch.expiresOn,
            quantity: String(batch.quantity).trim() === '' ? null : Number(batch.quantity),
          })),
        standard: form.standard,
        certifications: form.certifications.filter((cert) => cert.name.trim()),
      };
      const saved = await api('personal/products/' + item.id, {
        method: 'PUT',
        body: {
          title: item.title, category: item.category, description: item.description,
          status: item.status, details: { ...item.details, productInfo },
        },
      });
      onSaved(saved);
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  const text = (label, value, onChange, props = {}) => (
    <Field label={label}><input value={value} onChange={(e) => onChange(e.target.value)} {...props} /></Field>
  );

  return (
    <Modal wide title={'商品详情 · ' + item.title}
      description="成本、发票、批次、标准填多少顾客看到多少；没填的显示「未提供」。" onClose={onClose}>
      <div className="dialog-body product-detail-editor">
        {error && <Notice message={error} />}
        <h3>基本信息</h3>
        <div className="shop-form-grid">
          {text('规格（如 280g/瓶）', form.spec, (v) => set({ spec: v }))}
          {text('净含量', form.netContent, (v) => set({ netContent: v }))}
          {text('配料/成分', form.ingredients, (v) => set({ ingredients: v }))}
          {text('储存方式', form.storage, (v) => set({ storage: v }))}
        </div>
        <h3>成本透明</h3>
        <div className="shop-form-grid">
          {text('成本价（元/件，无构成明细时填）', form.costYuan, (v) => set({ costYuan: v }),
            { inputMode: 'decimal', disabled: form.parts.length > 0 })}
        </div>
        {form.parts.map((part, index) => (
          <div className="shop-tier-row" key={index}>
            {text('构成名称（如 进货价）', part.label, (v) => setRow('parts', index, { label: v }))}
            {text('金额（元）', part.yuan, (v) => setRow('parts', index, { yuan: v }), { inputMode: 'decimal' })}
            <Button variant="quiet" icon={Trash2} aria-label="删除成本构成" onClick={() => removeRow('parts', index)} />
          </div>
        ))}
        <Button variant="quiet" icon={Plus} disabled={form.parts.length >= 10}
          onClick={() => addRow('parts', { label: '', yuan: '' })}>添加成本构成（进货价/运费/包装…）</Button>
        <h4>发票证明（没有就留空，顾客会看到「未提供」）</h4>
        <div className="shop-form-grid">
          {text('发票号码', form.invoice.number, (v) => setNested('invoice', { number: v }))}
          {text('开票日期', form.invoice.issuedOn, (v) => setNested('invoice', { issuedOn: v }), { type: 'date' })}
          {text('销售方', form.invoice.seller, (v) => setNested('invoice', { seller: v }))}
          {text('发票金额（元）', form.invoice.amountYuan, (v) => setNested('invoice', { amountYuan: v }),
            { inputMode: 'decimal' })}
          {text('发票图片链接（暂无上传，先填链接）', form.invoice.imageUrl,
            (v) => setNested('invoice', { imageUrl: v }), { placeholder: 'https://…' })}
          {text('发票备注', form.invoice.note, (v) => setNested('invoice', { note: v }))}
        </div>
        <h3>生产与批次</h3>
        {form.batches.map((batch, index) => (
          <div className="product-detail-batch-form" key={index}>
            <div className="shop-form-grid">
              {text('批次号', batch.batchNo, (v) => setRow('batches', index, { batchNo: v }))}
              {text('生产日期', batch.producedOn, (v) => setRow('batches', index, { producedOn: v }), { type: 'date' })}
              {text('保质期（天）', batch.shelfLifeDays, (v) => setRow('batches', index, { shelfLifeDays: v }),
                { inputMode: 'numeric' })}
              {text('到期日（可留空按保质期推算）', batch.expiresOn,
                (v) => setRow('batches', index, { expiresOn: v }), { type: 'date' })}
              {text('本批数量', batch.quantity, (v) => setRow('batches', index, { quantity: v }),
                { inputMode: 'numeric' })}
            </div>
            <Button variant="quiet" icon={Trash2} onClick={() => removeRow('batches', index)}>删除此批次</Button>
          </div>
        ))}
        <Button variant="quiet" icon={Plus} disabled={form.batches.length >= 10}
          onClick={() => addRow('batches', { batchNo: '', producedOn: '', shelfLifeDays: '', expiresOn: '', quantity: '' })}>
          添加批次（批次统一只填一批）</Button>
        <div className="shop-form-grid">
          {text('产地', form.origin, (v) => set({ origin: v }))}
          {text('生产商', form.producer, (v) => set({ producer: v }))}
          {text('生产许可证号（SC）', form.producerLicense, (v) => set({ producerLicense: v }))}
        </div>
        <h3>产品标准</h3>
        <div className="shop-form-grid">
          {text('执行标准号（如 GB/T 20293-2006）', form.standard.code, (v) => setNested('standard', { code: v }))}
          {text('标准名称（如 油辣椒）', form.standard.name, (v) => setNested('standard', { name: v }))}
          {text('等级', form.standard.grade, (v) => setNested('standard', { grade: v }))}
        </div>
        <Field label="标准含义通俗解释（这个标准管什么、关键指标、等级含义）">
          <textarea rows={3} maxLength={1000} value={form.standard.meaning}
            onChange={(e) => setNested('standard', { meaning: e.target.value })} />
        </Field>
        <h4>认证与质检</h4>
        {form.certifications.map((cert, index) => (
          <div className="product-detail-batch-form" key={index}>
            <div className="shop-form-grid">
              {text('认证名称（如 质检报告/有机）', cert.name, (v) => setRow('certifications', index, { name: v }))}
              {text('发证/检测机构', cert.issuer, (v) => setRow('certifications', index, { issuer: v }))}
              {text('报告/证书编号', cert.reportNo, (v) => setRow('certifications', index, { reportNo: v }))}
              {text('证明链接', cert.imageUrl, (v) => setRow('certifications', index, { imageUrl: v }),
                { placeholder: 'https://…' })}
            </div>
            <Button variant="quiet" icon={Trash2} onClick={() => removeRow('certifications', index)}>删除此认证</Button>
          </div>
        ))}
        <Button variant="quiet" icon={Plus} disabled={form.certifications.length >= 10}
          onClick={() => addRow('certifications', { name: '', issuer: '', reportNo: '', imageUrl: '', note: '' })}>
          添加认证/质检</Button>
        <h3>其他说明</h3>
        <div className="shop-form-grid">
          {text('售后/退换说明', form.afterSales, (v) => set({ afterSales: v }))}
          {text('配送说明', form.deliveryNote, (v) => set({ deliveryNote: v }))}
        </div>
        <div className="shop-form-actions">
          <Button variant="quiet" onClick={onClose}>取消</Button>
          <Button busy={busy} onClick={() => void save()}>保存商品详情</Button>
        </div>
      </div>
    </Modal>
  );
}

// 顾客视角的店铺页：像顾客打开一家店看到的样子，不出现任何管理维护功能。
export function ShopStorefront({ standalone = false } = {}) {
  const [shop, setShop] = useState(null);
  const [items, setItems] = useState([]);
  const [error, setError] = useState('');
  const [cart, setCart] = useState({});
  const [checkout, setCheckout] = useState(emptyCheckout);
  const [coordDraft, setCoordDraft] = useState(null);
  const [feeQuote, setFeeQuote] = useState(null);
  const [placed, setPlaced] = useState(null);
  const [detailItem, setDetailItem] = useState(null);
  const [activeCategory, setActiveCategory] = useState('全部');
  const [query, setQuery] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [paying, setPaying] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const orderKeyRef = useRef(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [current, products] = await Promise.all([
          api('shop'), api('personal/products'),
        ]);
        if (cancelled) return;
        setShop(current);
        setItems(products);
        // 下单预填复用个人信息与常用地址（主人自己下单时免填；顾客可改）。
        try {
          const [profile, addresses] = await Promise.all([api('profile'), api('addresses')]);
          if (cancelled) return;
          setCheckout((prev) => prefillCheckout(prev, profile, addresses));
        } catch { /* 个人信息未填不影响顾客下单 */ }
      } catch (failure) { if (!cancelled) setError(failure.message); }
    })();
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (standalone && shop?.name) document.title = shop.name;
  }, [standalone, shop?.name]);

  async function copyStandaloneLink() {
    const url = window.location.origin + '/shop';
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(url);
      } else {
        // 预览版是明文 HTTP，Clipboard API 可能不可用，退回选中复制。
        const input = document.createElement('textarea');
        input.value = url;
        input.style.position = 'fixed';
        input.style.opacity = '0';
        document.body.append(input);
        input.select();
        document.execCommand('copy');
        input.remove();
      }
      setLinkCopied(true);
      setTimeout(() => setLinkCopied(false), 2000);
    } catch {
      window.prompt('复制店铺链接', url);
    }
  }

  if (!shop) return <section className="panel"><p className="muted">正在加载店铺…</p>{error && <Notice message={error} />}</section>;

  const products = items.filter((item) => item.kind === 'products');
  const categories = ['全部', ...new Set(products.map((item) => item.category || '其他'))];
  const keyword = query.trim().toLowerCase();
  const visibleProducts = products.filter((item) =>
    (activeCategory === '全部' || (item.category || '其他') === activeCategory)
    && (!keyword || (item.title + ' ' + (item.category || '') + ' ' + itemSummary(item)).toLowerCase().includes(keyword)));
  const cartLines = products
    .map((item) => ({ item, quantity: cart[item.kind + '/' + item.id] ?? 0 }))
    .filter((line) => line.quantity > 0);
  const cartCount = cartLines.reduce((sum, line) => sum + line.quantity, 0);
  const cartKnownCents = cartLines.reduce(
    (sum, line) => sum + (line.item.details?.priceCents ?? 0) * line.quantity, 0);
  const cartHasUnpriced = cartLines.some((line) => line.item.details?.priceCents == null);

  function setQuantity(item, quantity) {
    const stock = item.kind === 'products' ? item.details?.stock : null;
    const capped = Math.max(0, Math.min(99, stock ?? 99, quantity));
    setCart((current) => ({ ...current, [item.kind + '/' + item.id]: capped }));
    orderKeyRef.current = null;
    setPlaced(null);
  }

  async function quoteFee() {
    try {
      // 只填收货地址即可：服务端自动解析坐标算配送费；手填坐标时优先用坐标。
      const result = await api('shop/delivery-judge', {
        method: 'POST',
        body: buildDeliveryJudgeBody(checkout),
      });
      setFeeQuote(result); setError('');
    } catch (failure) { setError(failure.message); }
  }

  async function submitOrder() {
    setSubmitting(true);
    try {
      if (!orderKeyRef.current) orderKeyRef.current = createOrderIdempotencyKey();
      const order = await api('shop/orders', {
        method: 'POST',
        body: buildShopOrderBody(checkout, cartLines, orderKeyRef.current),
      });
      orderKeyRef.current = null;
      setPlaced(order);
      setCart({});
      setFeeQuote(null);
      setItems(await api('personal/products'));
      setError('');
    } catch (failure) { setError(failure.message); } finally { setSubmitting(false); }
  }

  async function claimPaid() {
    if (!placed) return;
    setPaying(true);
    try {
      setPlaced(await api('shop/orders/' + placed.id, { method: 'PATCH', body: { paymentStatus: 'claimed_paid' } }));
      setError('');
    } catch (failure) { setError(failure.message); } finally { setPaying(false); }
  }

  const tiers = [...(shop.delivery?.tiers ?? [])].sort((a, b) => a.maxKm - b.maxKm);
  const addressText = shop.delivery?.center?.addressText;
  const contact = contactMeta[shop.contactType] ?? contactMeta.email;
  const ContactIcon = contact.icon;
  const href = shop.enabled ? contactHref(shop) : null;

  if (!shop.enabled && !shop.name) {
    return (
      <section className="panel shop-card">
        <div className="shop-empty">
          <Store size={34} />
          <strong>店铺还没开张</strong>
          <p>{standalone ? '店铺还没开张，过段时间再来看看。'
            : '开店后，这里就是顾客看到的店铺页：只陈列商品，服务与特长在「我的 · 能力」。'}</p>
          {!standalone && <a className="button button-primary" href="#shop/manage"><Settings2 size={16} />去店铺管理开店</a>}
        </div>
      </section>
    );
  }

  return (
    <div className="shop-page storefront">
      <header className={'store-head' + (shop.enabled ? '' : ' store-head-closed')}>
        <div className="store-head-main">
          <div className="store-avatar" aria-hidden="true">{(shop.name || '店').slice(0, 1)}</div>
          <div className="store-head-copy">
            <div className="store-head-title">
              <h2>{shop.name || '我的店铺'}</h2>
              <span className={'store-status' + (shop.enabled ? ' open' : '')}>
                <span className="shop-status-dot" />{shop.enabled ? '营业中' : '已打烊'}
              </span>
              {shop.category && <span className="store-cat">{shop.category}</span>}
            </div>
            {shop.intro && <p className="store-intro">{shop.intro}</p>}
            <div className="store-meta">
              <span>{products.length} 件商品</span>
              {tiers.length > 0 && <span><Bike size={13} /> {tiers[tiers.length - 1].maxKm} 公里内配送{tiers[0].feeCents === 0 ? ' · ' + tiers[0].maxKm + ' 公里内免配送费' : ''}</span>}
              {addressText && <span><MapPin size={13} /> {addressText}</span>}
            </div>
          </div>
        </div>
        <div className="store-head-actions">
          {href && (
            <a className="button button-secondary shop-contact-btn" href={href}
              {...(shop.contactType === 'email' ? {} : { target: '_blank', rel: 'noreferrer' })}>
              <ContactIcon size={15} />{contact.label}
            </a>
          )}
          {!standalone && <>
            <a className="store-manage-link" href="/shop" target="_blank" rel="noreferrer">
              <ExternalLink size={13} />单独打开</a>
            <button type="button" className="store-manage-link store-copy-link" onClick={() => void copyStandaloneLink()}>
              {linkCopied ? <Check size={13} /> : <Copy size={13} />}{linkCopied ? '已复制' : '复制链接'}</button>
            <a className="store-manage-link" href="#shop/manage"><Settings2 size={13} />管理</a>
          </>}
        </div>
      </header>
      {error && <Notice message={error} />}
      {!shop.enabled && <Notice message="店铺已打烊，暂时不接单；以下商品仅供浏览。" />}

      <div className="store-toolbar">
        <label className="store-search">
          <Search size={16} />
          <input value={query} placeholder="搜索商品，如 可乐、纸巾" aria-label="搜索商品"
            onChange={(e) => setQuery(e.target.value)} />
          {query && <button type="button" aria-label="清空搜索" onClick={() => setQuery('')}><X size={14} /></button>}
        </label>
        {categories.length > 2 && (
          <nav className="store-cats" aria-label="商品类目">
            {categories.map((category) => (
              <button key={category} type="button" aria-current={activeCategory === category || undefined}
                className={'store-cat-chip' + (activeCategory === category ? ' active' : '')}
                onClick={() => setActiveCategory(category)}>
                {category}
                <small>{category === '全部' ? products.length
                  : products.filter((item) => (item.category || '其他') === category).length}</small>
              </button>
            ))}
          </nav>
        )}
      </div>

      {(tiers.length > 0 || shop.paymentNote) && (
        <div className="store-info-strip">
          {tiers.map((tier, index) => (
            <span key={index}><Bike size={13} /> {index === 0 ? '0' : tiers[index - 1].maxKm}–{tier.maxKm} 公里
              <strong>{tier.feeCents === 0 ? '免配送费' : '配送费 ¥' + (tier.feeCents / 100)}</strong></span>
          ))}
          {(shop.payment?.wechatQr || shop.payment?.alipayQr)
            ? <span>收款：扫码直达店家 · 平台不抽成</span>
            : shop.paymentNote && <span>收款：{shop.paymentNote}</span>}
          <span className="store-info-note">点商品可看成本 / 发票 / 生产批次 / 执行标准</span>
        </div>
      )}

      {products.length === 0 ? (
        <div className="shop-empty">
          <Store size={30} />
          <strong>货架还空着</strong>
          <p>店家还没上架商品，过段时间再来看看。</p>
        </div>
      ) : visibleProducts.length === 0 ? (
        <div className="shop-empty">
          <Search size={28} />
          <strong>没找到「{query}」</strong>
          <p>换个关键词，或看看其他类目。</p>
          <button type="button" className="button button-secondary" onClick={() => { setQuery(''); setActiveCategory('全部'); }}>看全部商品</button>
        </div>
      ) : (
        <ul className="store-goods">
          {visibleProducts.map((item) => {
            const price = priceText(item);
            const summary = itemSummary(item);
            const stock = item.details?.stock;
            const qty = cart[item.kind + '/' + item.id] ?? 0;
            const itemHref = shop.enabled && stock !== 0 ? contactHref(shop, item) : null;
            return (
              <li className={'store-good' + (stock === 0 ? ' sold-out' : '')} key={item.kind + '/' + item.id}>
                <button type="button" className="store-good-visual" aria-label={'查看详情 ' + item.title}
                  onClick={() => setDetailItem(item)}>
                  <ProductVisual item={item} />
                  {hasTransparency(item) && <span className="store-tag store-tag-trust"><ShieldCheck size={11} />成本透明</span>}
                  {stock === 0 && <span className="store-tag store-tag-out">已售罄</span>}
                </button>
                <div className="store-good-body">
                  <button type="button" className="store-good-title" onClick={() => setDetailItem(item)}>{item.title}</button>
                  {summary && <p className="store-good-summary">{summary}</p>}
                  <button type="button" className="store-detail-link" onClick={() => setDetailItem(item)}>
                    <BadgeCheck size={12} />成本 · 发票 · 批次 · 标准</button>
                  <div className="store-good-foot">
                    <span className="store-price-wrap">
                      {price ? <span className="store-price">{price}</span> : <span className="shop-price-none">面议</span>}
                      {stock != null && stock > 0 && <small>库存 {stock}</small>}
                    </span>
                    {shop.enabled && stock !== 0 ? (
                      qty === 0 ? (
                        <button type="button" className="store-add" aria-label={'加入购物车 ' + item.title}
                          onClick={() => setQuantity(item, 1)}><Plus size={17} /></button>
                      ) : (
                        <span className="store-stepper">
                          <button type="button" aria-label={'减少 ' + item.title}
                            onClick={() => setQuantity(item, qty - 1)}><Minus size={14} /></button>
                          <strong>{qty}</strong>
                          <button type="button" aria-label={'增加 ' + item.title}
                            disabled={stock != null && qty >= stock}
                            onClick={() => setQuantity(item, qty + 1)}><Plus size={14} /></button>
                        </span>
                      )
                    ) : itemHref && (
                      <a className="button button-secondary shop-contact-btn" href={itemHref}
                        {...(shop.contactType === 'email' ? {} : { target: '_blank', rel: 'noreferrer' })}>
                        <ContactIcon size={14} />联系店家
                      </a>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      {shop.enabled && (
        <section className="panel shop-card" id="shop-checkout">
          <div className="shop-card-heading">
            <h3><ShoppingCart size={16} /> 购物车与下单</h3>
            <span className="muted">{cartCount > 0 ? '已选 ' + cartCount + ' 件' : '在上方商品上点 + 加入购物车'}</span>
          </div>
          {placed && (
            <div className="shop-order-success" role="status">
              <Check size={18} />
              <div>
                <strong>下单成功，订单号 {placed.code}</strong>
                <p>店家确认后会按你留的联系方式对接。{deliveryFeeText(placed)}；
                  {placed.totalCents != null ? '合计 ' + yuanText(placed.totalCents) : '合计待店家确认'}。</p>
                <PaymentPanel shop={shop} order={placed} busy={paying} onClaimed={claimPaid} />
              </div>
            </div>
          )}
          {cartLines.length === 0 ? (
            <p className="muted shop-card-note">购物车还是空的。</p>
          ) : (
            <>
              <ul className="shop-cart-lines">
                {cartLines.map(({ item, quantity }) => (
                  <li key={item.kind + '/' + item.id}>
                    <span>{item.title}<small> × {quantity}</small></span>
                    <strong>{item.details?.priceCents == null
                      ? '面议' : yuanText(item.details.priceCents * quantity)}</strong>
                  </li>
                ))}
                <li className="shop-cart-total">
                  <span>商品小计{cartHasUnpriced ? '（含面议商品）' : ''}</span>
                  <strong>{yuanText(cartKnownCents)}</strong>
                </li>
              </ul>
              <div className="shop-form-grid">
                <Field label="姓名"><input maxLength={40} value={checkout.name} placeholder="收货人姓名"
                  onChange={(e) => setCheckout({ ...checkout, name: e.target.value })} /></Field>
                <Field label="联系方式"><input maxLength={100} value={checkout.contact} placeholder="手机号或邮箱"
                  onChange={(e) => setCheckout({ ...checkout, contact: e.target.value })} /></Field>
                <Field label="取货方式">
                  <select value={checkout.fulfillment}
                    onChange={(e) => setCheckout({ ...checkout, fulfillment: e.target.value })}>
                    <option value="delivery">配送到家</option><option value="pickup">到店自取</option>
                  </select>
                </Field>
                {checkout.fulfillment === 'delivery' && (
                  <Field label="收货地址" hint="精确地址只发给店家个人端，不进池子。">
                    <input maxLength={300} value={checkout.addressText} placeholder="小区、楼栋、门牌"
                      onChange={(e) => {
                        setCheckout((prev) => updateCheckoutAddress(prev, e.target.value));
                        setCoordDraft(null);
                        setFeeQuote(null);
                      }} /></Field>
                )}
              </div>
              {checkout.fulfillment === 'delivery' && tiers.length > 0 && (
                <>
                  <p className="shop-card-note">
                    填收货地址即可自动算配送费（地址自动解析坐标，不用填经纬度）；
                    地址写完整一点（省市区+小区/道路）更准。解析不准时可展开手动填坐标修正。
                  </p>
                  <details>
                    <summary className="muted">手动填坐标（可选兜底）</summary>
                    <div className="shop-form-grid shop-form-grid-2">
                      <Field label="收货纬度"><input inputMode="decimal" value={coordDraft?.lat ?? (checkout.lat ?? '')}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setCoordDraft((prev) => ({ ...(prev ?? {}), lat: raw }));
                          setCheckout((prev) => ({ ...prev, lat: numberOrNull(raw) }));
                          setFeeQuote(null);
                        }}
                        onBlur={() => setCoordDraft((prev) => (prev ? { ...prev, lat: undefined } : null))} /></Field>
                      <Field label="收货经度"><input inputMode="decimal" value={coordDraft?.lng ?? (checkout.lng ?? '')}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setCoordDraft((prev) => ({ ...(prev ?? {}), lng: raw }));
                          setCheckout((prev) => ({ ...prev, lng: numberOrNull(raw) }));
                          setFeeQuote(null);
                        }}
                        onBlur={() => setCoordDraft((prev) => (prev ? { ...prev, lng: undefined } : null))} /></Field>
                      <Field label="坐标系">
                        <select value={checkout.crs} onChange={(e) => { setCheckout((prev) => ({ ...prev, crs: e.target.value })); setFeeQuote(null); }}>
                          {coordinateSystems.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      </Field>
                    </div>
                  </details>
                  <div className="shop-form-actions">
                    <Button variant="quiet" disabled={!checkout.addressText && !checkoutPoint(checkout)} onClick={() => void quoteFee()}>
                      按地址计算配送费</Button>
                    {feeQuote && <span className="shop-fee-quote">{feeQuote.replyText}</span>}
                  </div>
                </>
              )}
              <Field label="备注（可选）"><input maxLength={300} value={checkout.note} placeholder="例如 少辣、放门口"
                onChange={(e) => setCheckout({ ...checkout, note: e.target.value })} /></Field>
              <div className="shop-form-actions">
                <span className="muted">
                  {checkout.fulfillment === 'pickup' ? '自取无配送费' : '配送费按档位计算或由店家确认'}
                  {(shop.payment?.wechatQr || shop.payment?.alipayQr) ? '；下单后扫店家收款码付款，平台不抽成' : shop.paymentNote ? '；收款：' + shop.paymentNote : ''}
                </span>
                <Button icon={Send} busy={submitting}
                  disabled={!checkout.name || !checkout.contact
                    || (checkout.fulfillment === 'delivery' && !checkout.addressText)}
                  onClick={() => void submitOrder()}>提交订单</Button>
              </div>
            </>
          )}
        </section>
      )}
      {shop.enabled && cartCount > 0 && (
        <button type="button" className="store-cart-bar"
          onClick={() => document.getElementById('shop-checkout')?.scrollIntoView({ behavior: 'smooth' })}>
          <span className="store-cart-icon"><ShoppingCart size={19} /><em>{cartCount}</em></span>
          <span className="store-cart-total">{yuanText(cartKnownCents)}{cartHasUnpriced && <small> 含面议</small>}</span>
          <span className="store-cart-go">去结算</span>
        </button>
      )}
      {detailItem && <ProductDetail item={detailItem} shop={shop} onClose={() => setDetailItem(null)} />}
    </div>
  );
}

// 店铺管理页：开关店、资料、快速上架、配送配置、常用地址、发布与导出。
export function ShopManagePanel({ onPublishItem }) {
  const [shop, setShop] = useState(null);
  const [form, setForm] = useState(emptyShopForm);
  const [items, setItems] = useState([]);
  const [addresses, setAddresses] = useState([]);
  const [addressForm, setAddressForm] = useState(emptyAddressForm);
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState({ title: '', category: '', price: '', stock: '', image: '', summary: '' });
  const [orders, setOrders] = useState([]);
  const [editingInfo, setEditingInfo] = useState(null);

  const load = useCallback(async () => {
    try {
      const [current, products, savedAddresses, savedOrders] = await Promise.all([
        api('shop'), api('personal/products'), api('addresses'),
        api('shop/orders'),
      ]);
      setShop(current);
      setForm(shopForm(current));
      setItems(products);
      setAddresses(savedAddresses);
      setOrders(savedOrders);
      setError('');
    } catch (failure) { setError(failure.message); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function save(enabled) {
    setBusy(true);
    try {
      const saved = await api('shop', {
        method: 'PUT', body: { ...form, enabled, delivery: deliveryPayload(form.delivery) },
      });
      setShop(saved); setForm(shopForm(saved)); setPage(null); setError('');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }


  async function updateOrder(order, status) {
    setBusy(true);
    try {
      await api('shop/orders/' + order.id, { method: 'PATCH', body: { status } });
      await load();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  async function confirmPaid(order) {
    setBusy(true);
    try {
      await api('shop/orders/' + order.id, { method: 'PATCH', body: { paymentStatus: 'paid' } });
      await load();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  function uploadQr(key, file) {
    if (!file) return;
    if (file.size > 500_000) { setError('收款码图片超过 500KB，请压缩后重试或改用图片链接。'); return; }
    const reader = new FileReader();
    reader.onload = () => setForm((current) => ({
      ...current, payment: { ...current.payment, [key]: String(reader.result) },
    }));
    reader.readAsDataURL(file);
  }

  async function preview() {
    setBusy(true);
    try { setPage(await api('shop/page')); setError(''); }
    catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  function download() {
    if (!page) return;
    const url = URL.createObjectURL(new Blob([page.html], { type: 'text/html;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url; link.download = page.filename;
    document.body.append(link); link.click(); link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function suggest() {
    try {
      const result = await api('shop/copy', { method: 'POST', body: { title: listing.title, category: listing.category || form.category, kind: 'products' } });
      setListing((current) => ({ ...current, summary: result.summary }));
    } catch (failure) { setError(failure.message); }
  }

  async function quickList() {
    setBusy(true);
    try {
      const details = {};
      if (listing.price) details.priceCents = Math.round(Number(listing.price) * 100);
      if (listing.stock) details.stock = Number(listing.stock);
      await api('personal/products', {
        method: 'POST',
        body: {
          title: listing.title, category: listing.category || form.category,
          description: [listing.summary, listing.image ? '图片：' + listing.image : ''].filter(Boolean).join('\n'),
          status: 'available', details,
        },
      });
      setListing({ title: '', category: '', price: '', stock: '', image: '', summary: '' });
      await load();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  function updateCenter(patch) {
    setForm((current) => ({ ...current, delivery: { ...current.delivery, center: { ...current.delivery.center, ...patch } } }));
  }

  function updateTier(index, patch) {
    setForm((current) => ({
      ...current,
      delivery: {
        ...current.delivery,
        tiers: current.delivery.tiers.map((tier, at) => at === index ? { ...tier, ...patch } : tier),
      },
    }));
  }

  function addTier() {
    setForm((current) => ({
      ...current,
      delivery: { ...current.delivery, tiers: [...current.delivery.tiers, { maxKm: '', feeYuan: '' }] },
    }));
  }

  function removeTier(index) {
    setForm((current) => ({
      ...current,
      delivery: { ...current.delivery, tiers: current.delivery.tiers.filter((_, at) => at !== index) },
    }));
  }

  async function addAddress() {
    setBusy(true);
    try {
      await api('addresses', {
        method: 'POST',
        body: {
          ...addressForm,
          lat: numberOrNull(addressForm.lat), lng: numberOrNull(addressForm.lng),
        },
      });
      setAddressForm(emptyAddressForm());
      setAddresses(await api('addresses'));
      setError('');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  async function removeAddress(id) {
    setBusy(true);
    try {
      await api('addresses/' + id, { method: 'DELETE' });
      setAddresses(await api('addresses'));
      setError('');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  if (!shop) return <section className="panel"><p className="muted">正在加载店铺…</p>{error && <Notice message={error} />}</section>;

  const products = items.filter((item) => item.kind === 'products');
  const publishedCount = items.filter((item) => item.publicationTaskId).length;
  const tierCount = form.delivery.tiers.filter((tier) => tier.maxKm).length;

  return (
    <div className="shop-page">
      {/* 店招 */}
      <header className={'shop-hero' + (shop.enabled ? '' : ' shop-hero-closed')}>
        <div className="shop-hero-main">
          <div className="shop-avatar" aria-hidden="true">{(form.name || '店').slice(0, 1)}</div>
          <div className="shop-hero-copy">
            <div className="shop-hero-title">
              <h2>{form.name || '我的店铺'}</h2>
              <span className={'shop-status' + (shop.enabled ? ' shop-status-open' : '')}>
                <span className="shop-status-dot" />{shop.enabled ? '营业中' : '已打烊'}
              </span>
              {form.category && <span className="shop-category">{form.category}</span>}
            </div>
            <p>{form.intro || '店铺是工作站的一个功能模块，开启后成为对外展示中心；关闭不影响需求、特长等其他功能。'}</p>
            <div className="shop-hero-stats">
              <span><strong>{products.length}</strong> 件商品</span>
              <span><strong>{publishedCount}</strong> 已发布到池子</span>
              <span><strong>{tierCount}</strong> 配送档位</span>
            </div>
          </div>
        </div>
        <div className="shop-hero-actions">
          <a className="shop-manage-link" href="#shop/storefront"><Eye size={14} />查看店铺页</a>
          {shop.enabled
            ? <Button variant="hero" busy={busy} onClick={() => void save(false)}>关闭店铺</Button>
            : <Button variant="accent" busy={busy} onClick={() => void save(true)}>开店营业</Button>}
          {shop.enabled && (
            <>
              <Button icon={Eye} variant="hero" busy={busy} onClick={() => void preview()}>预览店铺页</Button>
              <Button icon={Download} variant="hero" disabled={!page} onClick={download}>导出 HTML</Button>
            </>
          )}
        </div>
      </header>
      {error && <Notice message={error} />}
      {page && (
        <section className="panel shop-card">
          <div className="shop-card-heading"><h3><Eye size={16} /> 店铺页预览</h3>
            <span className="muted">不会自动公网暴露，导出后自行托管</span></div>
          <iframe className="showcase-preview shop-preview-frame" title="店铺页预览" sandbox="" srcDoc={page.html} />
        </section>
      )}

      <div className="shop-layout">
        <div className="shop-main">
          {shop.enabled ? (
            <>

              {/* 订单 */}
              <section className="panel shop-card">
                <div className="shop-card-heading">
                  <h3><ClipboardList size={16} /> 订单</h3>
                  <span className="muted">
                    {orders.filter((order) => order.status === 'pending').length} 单待确认 · {orders.filter((order) => order.paymentStatus === 'claimed_paid').length} 单称已付待核对 · 共 {orders.length} 单
                  </span>
                </div>
                {orders.length === 0 ? (
                  <p className="muted shop-card-note">还没有订单。顾客在店铺页下单后会出现在这里。</p>
                ) : (
                  <ul className="shop-orders">
                    {orders.map((order) => {
                      const meta = orderStatusMeta[order.status] ?? orderStatusMeta.pending;
                      const payMeta = paymentStatusMeta[order.paymentStatus] ?? paymentStatusMeta.unpaid;
                      return (
                        <li className="shop-order" key={order.id}>
                          <div className="shop-order-top">
                            <strong>订单 {order.code}</strong>
                            <span className={'shop-order-status shop-order-' + meta.tone}>{meta.label}</span>
                            <span className={'shop-pay-status shop-pay-' + payMeta.tone}>{payMeta.label}</span>
                            <span className="muted">{new Date(order.createdAt).toLocaleString('zh-CN')}</span>
                            <span className="shop-order-total">
                              {order.totalCents != null ? yuanText(order.totalCents) : '合计待确认'}
                            </span>
                          </div>
                          <ul className="shop-order-lines">
                            {order.items.map((line, index) => (
                              <li key={index}>
                                <span>{line.title} × {line.quantity}{line.unit ? ' ' + line.unit : ''}</span>
                                <span>{line.subtotalCents == null ? '面议' : yuanText(line.subtotalCents)}</span>
                              </li>
                            ))}
                          </ul>
                          <p className="shop-order-meta">
                            {order.customer.name} · {order.customer.contact}
                            {order.fulfillment === 'pickup'
                              ? ' · 到店自取'
                              : ' · 配送：' + order.addressText}
                            {' · ' + deliveryFeeText(order)}
                            {order.note ? ' · 备注：' + order.note : ''}
                          </p>
                          {((order.status === 'pending' || order.status === 'confirmed')
                            || (order.paymentStatus !== 'paid' && order.status !== 'cancelled')) && (
                            <div className="shop-order-actions">
                              {order.paymentStatus !== 'paid' && order.status !== 'cancelled' && (
                                <Button icon={Check} variant={order.paymentStatus === 'claimed_paid' ? 'accent' : 'secondary'}
                                  busy={busy} onClick={() => void confirmPaid(order)}>
                                  确认已收款</Button>
                              )}
                              {order.status === 'pending' && (
                                <Button icon={Check} busy={busy} onClick={() => void updateOrder(order, 'confirmed')}>
                                  确认订单</Button>
                              )}
                              {order.status === 'confirmed' && (
                                <Button icon={Check} busy={busy} onClick={() => void updateOrder(order, 'completed')}>
                                  完成订单</Button>
                              )}
                              {order.paymentStatus !== 'paid' && (order.status === 'pending' || order.status === 'confirmed') && (
                                <Button icon={X} variant="quiet" busy={busy}
                                  onClick={() => void updateOrder(order, 'cancelled')}>
                                  取消（回补库存）</Button>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {/* 商品区：店铺以商品为主，网格陈列，可下单 */}
              <section className="panel shop-card">
                <div className="shop-card-heading">
                  <h3><Package size={16} /> 商品</h3>
                  <span className="muted">{products.length} 件 · 顾客可进购物车下单 · 池子只放摘要</span>
                </div>
                {products.length === 0 ? (
                  <div className="shop-empty">
                    <Store size={30} />
                    <strong>货架还空着</strong>
                    <p>在下面快速上架第一件商品，再一键发布到池子。</p>
                  </div>
                ) : (
                  <ul className="shop-goods">
                    {products.map((item) => {
                      const price = priceText(item);
                      const image = itemImage(item);
                      const summary = itemSummary(item);
                      return (
                        <li className="shop-good" key={item.kind + '/' + item.id}>
                          {image
                            ? <img className="shop-good-image" src={image} alt="" loading="lazy" />
                            : <div className="shop-good-image shop-good-placeholder mark-peach"><Package size={26} /></div>}
                          <div className="shop-good-body">
                            <div className="shop-good-top">
                              <span className="shop-kind shop-kind-peach">商品</span>
                              {item.publicationTaskId
                                ? <span className="shop-published">已发布到池子</span>
                                : <span className="shop-unpublished">未发布</span>}
                            </div>
                            <strong className="shop-good-title">{item.title}</strong>
                            {summary && <p className="shop-good-summary">{summary}</p>}
                            <div className="shop-good-foot">
                              {price
                                ? <span className="shop-price">{price}</span>
                                : <span className="shop-price-none">面议</span>}
                              {item.details?.stock != null &&
                                <span className="muted">库存 {item.details.stock}</span>}
                              <Button variant="quiet" onClick={() => setEditingInfo(item)}>编辑详情</Button>
                              {onPublishItem && (
                                <Button icon={Send} variant={item.publicationTaskId ? 'quiet' : 'secondary'}
                                  onClick={() => onPublishItem(item.kind, item)}>
                                  {item.publicationTaskId ? '重新发布' : '发布到池子'}
                                </Button>
                              )}
                            </div>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <p className="page-note">池子定向联系在「池子」页处理，智能体消息在「设置 · 智能体收件箱」查看；店铺订单在上方处理。服务与特长不在商店陈列，去「我的 · 能力」管理。</p>

              {/* 快速上架 */}
              <section className="panel shop-card">
                <div className="shop-card-heading"><h3><Plus size={16} /> 快速上架</h3>
                  <span className="muted">只上架商品，进货架可下单，可再发布到池子；服务去「我的 · 能力」</span></div>
                <div className="shop-form-grid">
                  <Field label="标题"><input maxLength={80} value={listing.title} placeholder="例如 可口可乐 330ml"
                    onChange={(e) => setListing({ ...listing, title: e.target.value })} /></Field>
                  <Field label="类目"><input maxLength={40} value={listing.category} placeholder="例如 饮料"
                    onChange={(e) => setListing({ ...listing, category: e.target.value })} /></Field>
                  <Field label="价格（元，可选）"><input inputMode="decimal" value={listing.price} placeholder="面议可留空"
                    onChange={(e) => setListing({ ...listing, price: e.target.value })} /></Field>
                  <Field label="库存（可选）">
                    <input value={listing.stock} onChange={(e) => setListing({ ...listing, stock: e.target.value })} /></Field>
                  <Field label="图片地址（可选）"><input value={listing.image} placeholder="https://…"
                    onChange={(e) => setListing({ ...listing, image: e.target.value })} /></Field>
                  <Field label="一句话摘要"><input maxLength={200} value={listing.summary}
                    onChange={(e) => setListing({ ...listing, summary: e.target.value })} /></Field>
                </div>
                <div className="shop-form-actions">
                  <Button icon={Sparkles} variant="quiet" disabled={!listing.title} onClick={() => void suggest()}>AI 文案建议</Button>
                  <Button icon={Plus} busy={busy} disabled={!listing.title} onClick={() => void quickList()}>上架到货架</Button>
                </div>
              </section>
            </>
          ) : (
            <section className="panel shop-card">
              <div className="shop-empty">
                <Store size={34} />
                <strong>店铺还没开张</strong>
                <p>先在右侧填好店名和介绍，点「开店营业」就能上架商品、发布到池子。</p>
                <Button busy={busy} onClick={() => void save(true)}>开店营业</Button>
              </div>
            </section>
          )}
        </div>

        <aside className="shop-side">
          {/* 店铺资料 */}
          <section className="panel shop-card">
            <div className="shop-card-heading"><h3><Store size={16} /> 店铺资料</h3></div>
            <div className="shop-form-stack">
              <Field label="店名"><input maxLength={60} value={form.name} placeholder="例如 阿张维修铺"
                onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
              <Field label="类目"><input maxLength={40} value={form.category} placeholder="例如 家电维修"
                onChange={(e) => setForm({ ...form, category: e.target.value })} /></Field>
              <Field label="一句话介绍"><input maxLength={200} value={form.intro} placeholder="说说你的店有什么不一样"
                onChange={(e) => setForm({ ...form, intro: e.target.value })} /></Field>
              <div className="shop-form-grid shop-form-grid-2">
                <Field label="联系方式类型">
                  <select value={form.contactType} onChange={(e) => setForm({ ...form, contactType: e.target.value })}>
                    <option value="email">邮箱</option><option value="website">个人网址</option><option value="agent">智能体地址</option>
                  </select>
                </Field>
                <Field label="联系方式"><input maxLength={200} value={form.contactValue} placeholder="you@example.com"
                  onChange={(e) => setForm({ ...form, contactValue: e.target.value })} /></Field>
              </div>
              <Field label="收款补充说明" hint="例如：大额请先联系。">
                <input maxLength={200} value={form.paymentNote}
                  onChange={(e) => setForm({ ...form, paymentNote: e.target.value })} /></Field>
              <Button variant="secondary" busy={busy} onClick={() => void save(shop.enabled)}>保存店铺资料</Button>
            </div>
          </section>

          {/* 收款码：免费收款，钱直达店家 */}
          <section className="panel shop-card">
            <div className="shop-card-heading"><h3><ShieldCheck size={16} /> 收款码</h3>
              <span className="muted">免费 · 平台不抽成</span></div>
            <p className="shop-card-note">
              顾客下单后扫你的微信/支付宝收款码付款，钱直达你本人账户，平台不经手、不抽成；
              你在订单区核对到账后点「确认已收款」。个人收款码量大时建议升级经营收款码，以免被风控限额。
            </p>
            <div className="shop-form-stack">
              <Field label="收款人姓名" hint="顾客付款前核对，防付错人。">
                <input maxLength={40} value={form.payment.payeeName} placeholder="例如 张三"
                  onChange={(e) => setForm({ ...form, payment: { ...form.payment, payeeName: e.target.value } })} /></Field>
              {[['wechatQr', '微信收款码'], ['alipayQr', '支付宝收款码']].map(([key, label]) => (
                <div key={key} className="shop-qr-field">
                  <Field label={label + '（图片链接或上传）'}>
                    <input value={form.payment[key].startsWith('data:') ? '' : form.payment[key]}
                      placeholder={form.payment[key].startsWith('data:') ? '已上传图片（填链接可替换）' : 'https://…'}
                      onChange={(e) => setForm({ ...form, payment: { ...form.payment, [key]: e.target.value } })} />
                  </Field>
                  <div className="shop-qr-row">
                    {form.payment[key]
                      ? <img className="shop-qr-thumb" src={form.payment[key]} alt={label} />
                      : <span className="muted">未配置</span>}
                    <label className="button button-quiet shop-qr-upload">
                      上传图片
                      <input type="file" accept="image/png,image/jpeg,image/webp,image/gif" hidden
                        onChange={(e) => uploadQr(key, e.target.files?.[0])} />
                    </label>
                    {form.payment[key] && (
                      <Button variant="quiet" icon={Trash2} aria-label={'清除' + label}
                        onClick={() => setForm({ ...form, payment: { ...form.payment, [key]: '' } })} />
                    )}
                  </div>
                </div>
              ))}
              <Button variant="secondary" busy={busy} onClick={() => void save(shop.enabled)}>保存收款设置</Button>
            </div>
          </section>

          {/* 配送范围 */}
          <section className="panel shop-card">
            <div className="shop-card-heading"><h3><Bike size={16} /> 配送范围</h3>
              <span className="muted">可选</span></div>
            {tierCount > 0 && (
              <ul className="shop-tiers">
                {form.delivery.tiers.filter((tier) => tier.maxKm).map((tier, index) => (
                  <li key={index}>
                    <span><MapPin size={13} /> {index === 0 ? '0' : form.delivery.tiers[index - 1]?.maxKm}–{tier.maxKm} 公里</span>
                    <strong>{Number(tier.feeYuan) === 0 ? '免配送费' : '¥' + tier.feeYuan}</strong>
                  </li>
                ))}
              </ul>
            )}
            <p className="shop-card-note">
              只填配送中心地址即可，保存时自动解析坐标（不用手填经纬度）；解析不准可手动修正。
              坐标只存本机，店铺页只展示地址文字与档位费用，绝不输出经纬度。
            </p>
            <div className="shop-form-stack">
              <Field label="配送中心地址" hint="会展示在店铺页；写完整一点（省市区+小区/道路）自动定位更准。">
                <input maxLength={200} value={form.delivery.center.addressText} placeholder="例如 幸福小区东门"
                  onChange={(e) => updateCenter({ addressText: e.target.value })} /></Field>
              <div className="shop-form-grid shop-form-grid-2">
                <Field label="纬度（可选，自动解析）" hint="留空自动解析"><input inputMode="decimal" value={form.delivery.center.lat}
                  onChange={(e) => updateCenter({ lat: e.target.value })} /></Field>
                <Field label="经度（可选，自动解析）" hint="留空自动解析"><input inputMode="decimal" value={form.delivery.center.lng}
                  onChange={(e) => updateCenter({ lng: e.target.value })} /></Field>
              </div>
              <Field label="坐标系">
                <select value={form.delivery.center.crs} onChange={(e) => updateCenter({ crs: e.target.value })}>
                  {coordinateSystems.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </Field>
              {/* 地图选点组件预留：后续接入国内地图 SDK 时，在此替换经纬度手工输入，
                  选点结果写回 form.delivery.center（crs 固定 gcj02）；本轮保留经纬度输入。 */}
              {form.delivery.tiers.map((tier, index) => (
                <div className="shop-tier-row" key={index}>
                  <Field label={'第 ' + (index + 1) + ' 档半径（公里）'}>
                    <input inputMode="decimal" value={tier.maxKm} onChange={(e) => updateTier(index, { maxKm: e.target.value })} />
                  </Field>
                  <Field label="配送费（元）">
                    <input inputMode="decimal" value={tier.feeYuan} onChange={(e) => updateTier(index, { feeYuan: e.target.value })} />
                  </Field>
                  <Button variant="quiet" icon={Trash2} aria-label={'删除第 ' + (index + 1) + ' 档'} onClick={() => removeTier(index)} />
                </div>
              ))}
              <Button variant="quiet" icon={Plus} disabled={form.delivery.tiers.length >= 5} onClick={addTier}>
                添加配送档位（最多 5 档，半径从小到大）
              </Button>
              <Button variant="secondary" busy={busy} onClick={() => void save(shop.enabled)}>保存配送设置</Button>
            </div>
          </section>

          {/* 常用收货地址 */}
          <section className="panel shop-card">
            <div className="shop-card-heading"><h3><MapPin size={16} /> 常用收货地址</h3>
              <span className="muted">买家</span></div>
            <p className="shop-card-note">
              只填详细地址即可，保存时自动解析坐标；精确地址只保存在本机，不进入池子、不写日志。
            </p>
            {addresses.length === 0
              ? <p className="muted shop-card-note">还没有常用地址。</p>
              : (
                <ul className="shop-addresses">
                  {addresses.map((address) => (
                    <li key={address.id}>
                      <span><strong>{address.label}</strong><small>{address.addressText}（{address.crs}）</small></span>
                      <Button variant="quiet" icon={Trash2} aria-label={'删除地址 ' + address.label}
                        onClick={() => void removeAddress(address.id)} />
                    </li>
                  ))}
                </ul>
              )}
            <div className="shop-form-stack">
              <div className="shop-form-grid shop-form-grid-2">
                <Field label="地址标签"><input maxLength={40} value={addressForm.label} placeholder="例如 家"
                  onChange={(e) => setAddressForm({ ...addressForm, label: e.target.value })} /></Field>
                <Field label="详细地址"><input maxLength={200} value={addressForm.addressText} placeholder="门牌与小区"
                  onChange={(e) => setAddressForm({ ...addressForm, addressText: e.target.value })} /></Field>
                <Field label="纬度（可选）"><input inputMode="decimal" value={addressForm.lat}
                  onChange={(e) => setAddressForm({ ...addressForm, lat: e.target.value })} /></Field>
                <Field label="经度（可选）"><input inputMode="decimal" value={addressForm.lng}
                  onChange={(e) => setAddressForm({ ...addressForm, lng: e.target.value })} /></Field>
              </div>
              <Field label="坐标系">
                <select value={addressForm.crs} onChange={(e) => setAddressForm({ ...addressForm, crs: e.target.value })}>
                  {coordinateSystems.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                </select>
              </Field>
              <Button icon={Plus} busy={busy} disabled={!addressForm.label || !addressForm.addressText}
                onClick={() => void addAddress()}>保存地址</Button>
            </div>
          </section>
        </aside>
      </div>
      {editingInfo && (
        <ProductInfoEditor item={editingInfo} onClose={() => setEditingInfo(null)}
          onSaved={() => { setEditingInfo(null); void load(); }} />
      )}
    </div>
  );
}
