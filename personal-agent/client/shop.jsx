import { useCallback, useEffect, useState } from 'react';
import { Download, Eye, Plus, Sparkles, Store } from 'lucide-react';
import { api } from './api.js';
import { Button, Field, Notice } from './ui.jsx';

// 店铺是「我的」之下的一个可开关功能模块，不是工作站中心。
// 开启后店铺页成为对外展示中心；关闭不影响需求/特长等其他功能。
const emptyShop = { enabled: false, name: '', category: '', intro: '', contactType: 'email', contactValue: '', paymentNote: '' };

export function ShopPanel({ onPublishItem }) {
  const [shop, setShop] = useState(null);
  const [form, setForm] = useState(emptyShop);
  const [items, setItems] = useState([]);
  const [page, setPage] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState({ kind: 'products', title: '', price: '', stock: '', image: '', summary: '' });

  const load = useCallback(async () => {
    try {
      const [current, products, services, skills] = await Promise.all([
        api('shop'), api('personal/products'), api('personal/services'), api('personal/skills'),
      ]);
      setShop(current);
      setForm({ ...emptyShop, ...current });
      setItems([...products, ...services, ...skills]);
      setError('');
    } catch (failure) { setError(failure.message); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function save(enabled) {
    setBusy(true);
    try {
      const saved = await api('shop', { method: 'PUT', body: { ...form, enabled } });
      setShop(saved); setForm({ ...emptyShop, ...saved }); setPage(null); setError('');
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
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
      const result = await api('shop/copy', { method: 'POST', body: { title: listing.title, category: form.category, kind: listing.kind } });
      setListing((current) => ({ ...current, summary: result.summary }));
    } catch (failure) { setError(failure.message); }
  }

  async function quickList() {
    setBusy(true);
    try {
      const details = {};
      if (listing.price) details.priceCents = Math.round(Number(listing.price) * 100);
      if (listing.kind === 'products' && listing.stock) details.stock = Number(listing.stock);
      if (listing.kind === 'services') details.unit = listing.stock || '次';
      await api('personal/' + listing.kind, {
        method: 'POST',
        body: {
          title: listing.title, category: form.category,
          description: [listing.summary, listing.image ? '图片：' + listing.image : ''].filter(Boolean).join('\n'),
          status: listing.kind === 'skills' ? 'proficient' : 'available', details,
        },
      });
      setListing({ kind: 'products', title: '', price: '', stock: '', image: '', summary: '' });
      await load();
    } catch (failure) { setError(failure.message); } finally { setBusy(false); }
  }

  if (!shop) return <section className="panel"><p className="muted">正在加载店铺…</p>{error && <Notice message={error} />}</section>;

  return (
    <section className="panel shop-panel">
      <div className="panel-heading">
        <div>
          <h2><Store size={18} /> 我的店铺</h2>
          <p>店铺只是工作站的一个功能。开启后店铺页成为对外展示中心；关闭不影响需求、特长等其他功能。</p>
        </div>
        {shop.enabled
          ? <Button variant="quiet" busy={busy} onClick={() => void save(false)}>关闭店铺</Button>
          : <Button busy={busy} onClick={() => void save(true)}>开店</Button>}
      </div>
      {error && <div className="panel-note"><Notice message={error} /></div>}
      <div className="showcase-controls">
        <Field label="店名"><input maxLength={60} value={form.name} placeholder="例如 阿张维修铺"
          onChange={(e) => setForm({ ...form, name: e.target.value })} /></Field>
        <Field label="类目"><input maxLength={40} value={form.category} placeholder="例如 家电维修"
          onChange={(e) => setForm({ ...form, category: e.target.value })} /></Field>
        <Field label="一句话介绍"><input maxLength={200} value={form.intro}
          onChange={(e) => setForm({ ...form, intro: e.target.value })} /></Field>
        <Field label="联系方式类型">
          <select value={form.contactType} onChange={(e) => setForm({ ...form, contactType: e.target.value })}>
            <option value="email">邮箱</option><option value="website">个人网址</option><option value="agent">智能体地址</option>
          </select>
        </Field>
        <Field label="联系方式"><input maxLength={200} value={form.contactValue} placeholder="you@example.com"
          onChange={(e) => setForm({ ...form, contactValue: e.target.value })} /></Field>
        <Field label="收款方式（占位说明）" hint="不接真实支付；例如：联系后邮箱发送收款链接。">
          <input maxLength={200} value={form.paymentNote}
            onChange={(e) => setForm({ ...form, paymentNote: e.target.value })} /></Field>
        {shop.enabled && <Button variant="secondary" busy={busy} onClick={() => void save(true)}>保存店铺资料</Button>}
      </div>

      {shop.enabled && (
        <>
          <h3>快速上架商品 / 特长</h3>
          <div className="showcase-controls">
            <Field label="类型">
              <select value={listing.kind} onChange={(e) => setListing({ ...listing, kind: e.target.value })}>
                <option value="products">商品</option><option value="services">服务</option><option value="skills">特长</option>
              </select>
            </Field>
            <Field label="标题"><input maxLength={80} value={listing.title}
              onChange={(e) => setListing({ ...listing, title: e.target.value })} /></Field>
            <Field label="价格（元，可选）"><input inputMode="decimal" value={listing.price}
              onChange={(e) => setListing({ ...listing, price: e.target.value })} /></Field>
            <Field label={listing.kind === 'products' ? '库存（可选）' : '时间窗/单位（可选）'}>
              <input value={listing.stock} onChange={(e) => setListing({ ...listing, stock: e.target.value })} /></Field>
            <Field label="图片地址（占位，可选）"><input value={listing.image} placeholder="https://…"
              onChange={(e) => setListing({ ...listing, image: e.target.value })} /></Field>
            <Field label="一句话摘要"><input maxLength={200} value={listing.summary}
              onChange={(e) => setListing({ ...listing, summary: e.target.value })} /></Field>
            <Button icon={Sparkles} variant="quiet" disabled={!listing.title} onClick={() => void suggest()}>AI 文案建议</Button>
            <Button icon={Plus} busy={busy} disabled={!listing.title} onClick={() => void quickList()}>上架</Button>
          </div>

          <h3>店铺条目（{items.length}）</h3>
          {items.length === 0 && <p className="muted">还没有商品、服务或特长，先快速上架一条。</p>}
          <ul className="shop-items">
            {items.map((item) => (
              <li key={item.kind + '/' + item.id}>
                <span>{item.title}{item.publicationTaskId ? ' · 已发布到池子（' + item.publicationTaskId + '）' : ''}</span>
                {onPublishItem && <Button variant="quiet" onClick={() => onPublishItem(item.kind, item)}>发布到池子</Button>}
              </li>
            ))}
          </ul>
          <p className="page-note">订单与定向联系在「池子」页处理，智能体消息在「设置 · 智能体收件箱」查看。</p>

          <div className="showcase-controls">
            <Button icon={Eye} variant="secondary" busy={busy} onClick={() => void preview()}>预览店铺页</Button>
            <Button icon={Download} variant="secondary" disabled={!page} onClick={download}>导出店铺页 HTML</Button>
          </div>
          {page && <iframe className="showcase-preview" title="店铺页预览" sandbox="" srcDoc={page.html} />}
          <p className="page-note">店铺页不会自动公网暴露，导出后自行托管；池子只放摘要，详情与对接在个人端。</p>
        </>
      )}
    </section>
  );
}
