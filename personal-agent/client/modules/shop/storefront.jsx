import { useEffect, useRef, useState } from 'react';
import {
  BadgeCheck, Bike, Check, Copy, ExternalLink, MapPin, Minus, Plus, Search,
  Send, Settings2, ShieldCheck, ShoppingCart, Store, X,
} from 'lucide-react';
import { api, Button, Field, Notice } from '../core/index.js';
import {
  buildDeliveryJudgeBody, buildShopOrderBody, checkoutPoint, createOrderIdempotencyKey,
  emptyCheckout, numberOrNull, prefillCheckout, updateCheckoutAddress,
} from './checkout.js';
import {
  contactHref, contactMeta, coordinateSystems, deliveryFeeText, hasTransparency,
  itemSummary, priceText, ProductVisual, yuanText,
} from './shop-helpers.jsx';
import { PaymentPanel, ProductDetail } from './product-detail.jsx';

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
