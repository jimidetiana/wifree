import { useEffect, useState } from 'react';
import { BadgeCheck, ShieldCheck } from 'lucide-react';
import { api, Badge, Button, Notice, useAction } from '../core/index.js';

const stateLabel = { missing: '未提交', pending: '待审核', approved: '已通过', rejected: '已驳回', expired: '已过期' };
const stateTone = { missing: 'gray', pending: 'amber', approved: 'green', rejected: 'red', expired: 'red' };
const requiredLabel = { carpool: '顺风车必需', pro: '专业打车必需', optional: '可选' };

function readImage(file) {
  return new Promise((resolve, reject) => {
    if (!file) return resolve('');
    if (file.size > 1_100_000) return reject(new Error('图片超过 1MB，请压缩后再上传。'));
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

export function DriverQualification({ flash }) {
  const { perform, busy, feedback } = useAction();
  const [data, setData] = useState(null);
  const [vehicle, setVehicle] = useState({ plate: '', model: '', color: '', seats: 5 });
  const [docs, setDocs] = useState({});
  useEffect(() => {
    api('rides/qualification').then((result) => {
      setData(result);
      if (result.vehicle?.plate) setVehicle({ seats: 5, ...result.vehicle });
    }).catch((error) => flash(error.message, true));
  }, []);
  if (!data) return <section className="panel rides-card"><p>正在读取司机资质…</p></section>;

  async function submit(event) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    await perform('save', async () => {
      const payloadDocs = {};
      for (const doc of data.docs) {
        const image = await readImage(form.get(doc.id + '-image')?.size ? form.get(doc.id + '-image') : null);
        const entry = {
          number: form.get(doc.id + '-number') || undefined,
          issuer: form.get(doc.id + '-issuer') || undefined,
          validUntil: form.get(doc.id + '-validUntil') || undefined,
          ...(image ? { image } : {}),
        };
        if (Object.values(entry).some(Boolean)) payloadDocs[doc.id] = entry;
      }
      const result = await api('rides/qualification', { method: 'PUT', body: {
        vehicle: { ...vehicle, seats: Number(vehicle.seats) }, docs: payloadDocs,
      } });
      setData(result);
      flash('资质已提交，等待审核。证件只加密存本机，不进共享池。');
    });
  }
  function review(docId, decision) {
    void perform('review-' + docId, async () => {
      setData(await api('rides/qualification/review', { method: 'POST', body: { docId, decision } }));
      flash(decision === 'approved' ? '已通过审核。' : '已驳回，请重新提交。');
    });
  }
  return (
    <form className="rides-stack" onSubmit={submit}>
      <section className="panel rides-card">
        <h2><ShieldCheck size={19} /> 司机资质认证</h2>
        <p>顺风车司机需驾驶证、行驶证、保险与车辆信息全部通过；专业打车另需网约车驾驶员证与车辆运输证。
          证件加密存个人端，池摘要不含证件信息。过期自动下线，不能发布行程或接单。</p>
        <p><strong>{data.proReady ? '专业打车个人证件已通过' : data.carpoolReady ? '顺风车资质已通过' : '顺风车资质尚未通过'}</strong></p>
        {!data.carpoolReady && <p>顺风车缺：{(data.missingCarpool ?? data.missing).join('、')}。在此页录入车辆、驾驶证、行驶证、保险并提交审核。</p>}
        {!data.proReady && <p>专业打车另缺：{(data.missingPro ?? []).join('、') || '无'}。{data.platformQualification}</p>}
        <Notice {...feedback} />
      </section>
      <section className="panel rides-card">
        <h3>车辆信息</h3>
        <div className="rides-fields">
          {[['plate', '车牌号', '浙A·12345'], ['model', '车型', '如 比亚迪秦PLUS'], ['color', '颜色', '如 白色']].map(([key, label, hint]) => (
            <label className="field" key={key}>{label}
              <input value={vehicle[key] || ''} placeholder={hint} required
                onChange={(e) => setVehicle({ ...vehicle, [key]: e.target.value })} />
            </label>
          ))}
          <label className="field">座位数（含司机）
            <input type="number" min="2" max="9" value={vehicle.seats}
              onChange={(e) => setVehicle({ ...vehicle, seats: e.target.value })} />
          </label>
        </div>
      </section>
      {data.docs.map((doc) => (
        <section className="panel rides-card" key={doc.id}>
          <div className="rides-row">
            <h3>{doc.label} <small>{requiredLabel[doc.required]}</small></h3>
            <Badge label={stateLabel[doc.state]} tone={stateTone[doc.state]} />
          </div>
          {doc.numberMasked && <p>已存号码 {doc.numberMasked}{doc.hasImage ? ' · 已上传图片' : ''}
            {doc.validUntil ? ' · 有效期至 ' + new Date(doc.validUntil).toLocaleDateString() : ''}
            {doc.reviewNote ? ' · 审核备注：' + doc.reviewNote : ''}</p>}
          <div className="rides-fields">
            <label className="field">证件号码<input name={doc.id + '-number'} placeholder="填写后提交审核" /></label>
            <label className="field">发证/承保机构<input name={doc.id + '-issuer'} /></label>
            <label className="field">有效期至<input type="date" name={doc.id + '-validUntil'} /></label>
            <label className="field">证件图片（≤1MB）<input type="file" accept="image/*" name={doc.id + '-image'} /></label>
          </div>
          {doc.state === 'pending' && (
            <div className="rides-actions">
              <span>人工审核（平台/本人核对原件后）：</span>
              <Button type="button" icon={BadgeCheck} busy={busy === 'review-' + doc.id}
                onClick={() => review(doc.id, 'approved')}>通过</Button>
              <Button type="button" variant="secondary" onClick={() => review(doc.id, 'rejected')}>驳回</Button>
            </div>
          )}
        </section>
      ))}
      <div className="rides-actions">
        <Button busy={busy === 'save'}>提交资质审核</Button>
      </div>
    </form>
  );
}
