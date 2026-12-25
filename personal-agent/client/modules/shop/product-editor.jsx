import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { api, Button, Field, Modal, Notice } from '../core/index.js';
import { centsInput, infoForm } from './shop-helpers.jsx';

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
