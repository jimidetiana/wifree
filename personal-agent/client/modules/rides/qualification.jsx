import { useEffect, useRef, useState } from 'react';
import { BadgeCheck, Camera, Car, ScanLine, ShieldCheck, Sparkles } from 'lucide-react';
import { api, Badge, Button, Notice, useAction } from '../core/index.js';

const stateLabel = { missing: '未提交', pending: '待审核', approved: '已通过', rejected: '已驳回', expired: '已过期' };
const stateTone = { missing: 'gray', pending: 'amber', approved: 'green', rejected: 'red', expired: 'red' };
const requiredLabel = { carpool: '顺风车必需', pro: '专业打车必需', optional: '可选' };
const docIcon = { driverLicense: '🪪', vehicleLicense: '🚗', insurance: '🛡️', idCard: '👤', professionalDriverCert: '🚕', vehicleTransportCert: '📋' };

// 拍照原图常超 1MB：浏览器内缩放压缩后再识别/上传。
function compressImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 1600 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL('image/jpeg', 0.85));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败，请换一张。')); };
    img.src = url;
  });
}

export function DriverQualification({ flash }) {
  const { perform, busy, feedback } = useAction();
  const [data, setData] = useState(null);
  const [vehicle, setVehicle] = useState({ plate: '', model: '', color: '', seats: 5 });
  const [docs, setDocs] = useState({});
  const [previews, setPreviews] = useState({});
  const [recognizing, setRecognizing] = useState('');
  const [notes, setNotes] = useState({});
  const fileRefs = useRef({});
  useEffect(() => {
    api('rides/qualification').then((result) => {
      setData(result);
      if (result.vehicle?.plate) setVehicle({ seats: 5, ...result.vehicle });
      setDocs(Object.fromEntries(result.docs.map((d) => [d.id, {
        name: d.name ?? '', number: '', issuer: d.issuer ?? '',
        validUntil: d.validUntil ? new Date(d.validUntil).toISOString().slice(0, 10) : '',
      }])));
    }).catch((error) => flash(error.message, true));
  }, []);
  if (!data) return <section className="panel rides-card"><p>正在读取司机资质…</p></section>;

  const approvedCount = data.docs.filter((d) => d.state === 'approved').length;
  const progress = Math.round(((approvedCount + (data.vehicleComplete ? 1 : 0)) / (data.docs.length + 1)) * 100);

  function setDoc(id, patch) { setDocs((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } })); }

  async function onPick(doc, file) {
    if (!file) return;
    try {
      const image = await compressImage(file);
      setPreviews((prev) => ({ ...prev, [doc.id]: image }));
      setDoc(doc.id, { image });
      setRecognizing(doc.id);
      setNotes((prev) => ({ ...prev, [doc.id]: '正在识别…' }));
      const result = await api('rides/qualification/recognize', { method: 'POST', body: { docId: doc.id, image } });
      const f = result.fields ?? {};
      setDoc(doc.id, {
        ...(f.name ? { name: f.name } : {}), ...(f.number ? { number: f.number } : {}),
        ...(f.issuer ? { issuer: f.issuer } : {}), ...(f.validUntil ? { validUntil: f.validUntil } : {}),
      });
      if (f.plate || f.model || f.color || f.seats) {
        setVehicle((prev) => ({ ...prev,
          ...(f.plate ? { plate: f.plate } : {}), ...(f.model ? { model: f.model } : {}),
          ...(f.color ? { color: f.color } : {}), ...(f.seats ? { seats: f.seats } : {}) }));
      }
      setNotes((prev) => ({ ...prev, [doc.id]: result.note }));
      if (result.recognized) flash(doc.label + '已识别填充，请核对后保存。');
    } catch (error) {
      setNotes((prev) => ({ ...prev, [doc.id]: '识别失败：' + error.message + ' 图片已保留，可手动填写。' }));
    } finally { setRecognizing(''); }
  }

  async function submit(event) {
    event.preventDefault();
    await perform('save', async () => {
      const payloadDocs = {};
      for (const doc of data.docs) {
        const entry = docs[doc.id] ?? {};
        const clean = Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== '' && v != null));
        if (Object.keys(clean).length) payloadDocs[doc.id] = clean;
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
    <form className="qual-page" onSubmit={submit}>
      <section className="qual-hero">
        <div className="qual-hero-main">
          <h2><ShieldCheck size={22} /> 司机信息</h2>
          <p>拍照上传证件自动识别填充，核对后保存。证件加密存个人端，不进共享池；过期自动下线。</p>
          <p className="qual-hero-state">{data.proReady ? '✅ 专业打车个人证件已通过' : data.carpoolReady ? '✅ 顺风车资质已通过' : '顺风车资质尚未通过'}</p>
          {!data.carpoolReady && <p className="qual-hero-missing">顺风车缺：{(data.missingCarpool ?? data.missing).join('、')}</p>}
          {!data.proReady && <p className="qual-hero-missing">专业打车另缺：{(data.missingPro ?? []).join('、') || '无'}。{data.platformQualification}</p>}
        </div>
        <div className="qual-progress" aria-label={'完成度 ' + progress + '%'}>
          <strong>{progress}%</strong><span>已完成</span>
          <div className="qual-progress-bar"><i style={{ width: progress + '%' }} /></div>
        </div>
        <Notice {...feedback} />
      </section>

      <section className="qual-card">
        <header><span className="qual-card-icon"><Car size={20} /></span>
          <div><h3>车辆信息</h3><p>上传行驶证可自动填充车牌、车型、颜色、座位</p></div>
          <Badge label={data.vehicleComplete ? '已填完整' : '未填完整'} tone={data.vehicleComplete ? 'green' : 'gray'} />
        </header>
        <div className="qual-fields">
          {[['plate', '车牌号', '浙A12345'], ['model', '车型', '如 比亚迪秦PLUS'], ['color', '颜色', '如 白色']].map(([key, label, hint]) => (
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

      <div className="qual-grid">
        {data.docs.map((doc) => (
          <section className={'qual-card qual-doc state-' + doc.state} key={doc.id}>
            <header><span className="qual-card-icon" aria-hidden>{docIcon[doc.id]}</span>
              <div><h3>{doc.label}</h3><p>{requiredLabel[doc.required]}</p></div>
              <Badge label={stateLabel[doc.state]} tone={stateTone[doc.state]} />
            </header>
            <button type="button" className={'qual-slot' + (previews[doc.id] || doc.hasImage ? ' has-image' : '')}
              onClick={() => fileRefs.current[doc.id]?.click()}>
              {previews[doc.id]
                ? <img src={previews[doc.id]} alt={doc.label + '预览'} />
                : <span className="qual-slot-empty"><Camera size={26} />
                    <strong>{doc.hasImage ? '已上传，点此更换并重新识别' : '拍照 / 上传' + doc.label}</strong>
                    <small><Sparkles size={13} /> 自动识别填充</small></span>}
              {recognizing === doc.id && <span className="qual-slot-busy"><ScanLine size={18} /> 识别中…</span>}
            </button>
            <input ref={(el) => { fileRefs.current[doc.id] = el; }} type="file" accept="image/*" hidden
              onChange={(e) => { void onPick(doc, e.target.files?.[0]); e.target.value = ''; }} />
            {notes[doc.id] && <p className="qual-note">{notes[doc.id]}</p>}
            {doc.numberMasked && <p className="qual-saved">已存号码 {doc.numberMasked}
              {doc.validUntil ? ' · 有效期至 ' + new Date(doc.validUntil).toLocaleDateString() : ''}
              {doc.reviewNote ? ' · 审核备注：' + doc.reviewNote : ''}</p>}
            <div className="qual-fields">
              <label className="field">姓名<input value={docs[doc.id]?.name ?? ''} placeholder="识别或手动填写"
                onChange={(e) => setDoc(doc.id, { name: e.target.value })} /></label>
              <label className="field">证件号码<input value={docs[doc.id]?.number ?? ''} placeholder={doc.numberMasked || '识别或手动填写'}
                onChange={(e) => setDoc(doc.id, { number: e.target.value })} /></label>
              <label className="field">发证/承保机构<input value={docs[doc.id]?.issuer ?? ''}
                onChange={(e) => setDoc(doc.id, { issuer: e.target.value })} /></label>
              <label className="field">有效期至<input type="date" value={docs[doc.id]?.validUntil ?? ''}
                onChange={(e) => setDoc(doc.id, { validUntil: e.target.value })} /></label>
            </div>
            {doc.state === 'pending' && (
              <div className="rides-actions">
                <span>人工审核：</span>
                <Button type="button" icon={BadgeCheck} busy={busy === 'review-' + doc.id}
                  onClick={() => review(doc.id, 'approved')}>通过</Button>
                <Button type="button" variant="secondary" onClick={() => review(doc.id, 'rejected')}>驳回</Button>
              </div>
            )}
          </section>
        ))}
      </div>
      <div className="qual-submit">
        <Button busy={busy === 'save'}>核对无误，提交资质审核</Button>
      </div>
    </form>
  );
}
