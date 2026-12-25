import { useCallback, useEffect, useState } from 'react';
import {
  Bike, Check, ClipboardList, Download, Eye, MapPin, Package, Plus, Send,
  ShieldCheck, Sparkles, Store, Trash2, X,
} from 'lucide-react';
import { api, Button, Field, Notice } from '../core/index.js';
import { numberOrNull } from './checkout.js';
import {
  coordinateSystems, deliveryFeeText, deliveryPayload, emptyAddressForm,
  emptyShopForm, itemImage, itemSummary, orderStatusMeta, paymentStatusMeta,
  priceText, shopForm, yuanText,
} from './shop-helpers.jsx';
import { ProductInfoEditor } from './product-editor.jsx';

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
