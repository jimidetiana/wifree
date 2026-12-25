import { Check, ShieldCheck } from 'lucide-react';
import { Button, Modal } from '../core/index.js';
import {
  batchExpiry, contactHref, DetailRow, hasTransparency, itemImage, itemSummary,
  NOT_PROVIDED, priceText, ProductVisual, standardKindNote, yuanText,
} from './shop-helpers.jsx';

// 顾客付款区：扫店家自己的收款码，钱直达店家，平台不抽成、不经手资金。
export function PaymentPanel({ shop, order, busy, onClaimed }) {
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
