import { InputError } from '@wifree/shared/validation.js';

// 司机资质：个人端加密存储（store.encryptSecret），永不进池摘要。
// 顺风车司机需驾驶证+行驶证+保险+车辆信息；专业打车另需网约车驾驶员证+车辆运输证。
export const qualificationDocs = [
  { id: 'driverLicense', label: '驾驶证', required: 'carpool' },
  { id: 'vehicleLicense', label: '行驶证', required: 'carpool' },
  { id: 'insurance', label: '保险（交强险/商业险）', required: 'carpool' },
  { id: 'idCard', label: '身份证', required: 'optional' },
  { id: 'professionalDriverCert', label: '网约车驾驶员证', required: 'pro' },
  { id: 'vehicleTransportCert', label: '车辆运输证', required: 'pro' },
];
const statuses = ['pending', 'approved', 'rejected'];
const maxImageChars = 1_500_000; // data URL 约 1.1MB 图片

function text(value, label, max = 80) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' || value.length > max) throw new InputError(label + '格式不正确。');
  return value.trim();
}
function image(value, label) {
  if (!value) return '';
  if (typeof value !== 'string' || value.length > maxImageChars
    || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(value)) {
    throw new InputError(label + '图片格式不正确或过大（请压缩到 1MB 内）。');
  }
  return value;
}
function dateMs(value, label) {
  if (!value) return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) throw new InputError(label + '有效期不正确。');
  return ms;
}

export function normalizeQualification(input = {}, previous = {}, now = Date.now()) {
  const vehicleIn = input.vehicle ?? {};
  const vehicle = {
    plate: text(vehicleIn.plate ?? previous.vehicle?.plate, '车牌号', 16).toUpperCase(),
    model: text(vehicleIn.model ?? previous.vehicle?.model, '车型', 60),
    color: text(vehicleIn.color ?? previous.vehicle?.color, '车辆颜色', 20),
    seats: vehicleIn.seats ?? previous.vehicle?.seats ?? null,
  };
  if (vehicle.seats != null && (!Number.isInteger(vehicle.seats) || vehicle.seats < 2 || vehicle.seats > 9)) {
    throw new InputError('座位数应为 2-9。');
  }
  const docs = {};
  for (const { id, label } of qualificationDocs) {
    const incoming = input.docs?.[id];
    const before = previous.docs?.[id] ?? {};
    if (!incoming && !before.submittedAt) continue;
    const merged = {
      name: text(incoming?.name ?? before.name, label + '姓名', 40),
      number: text(incoming?.number ?? before.number, label + '号码', 40),
      issuer: text(incoming?.issuer ?? before.issuer, label + '发证/承保机构', 60),
      validUntil: dateMs(incoming?.validUntil ?? before.validUntil, label),
      image: image(incoming?.image ?? before.image, label),
    };
    const changed = incoming && JSON.stringify(merged) !== JSON.stringify({
      name: before.name ?? '', number: before.number ?? '', issuer: before.issuer ?? '',
      validUntil: before.validUntil ?? null, image: before.image ?? '',
    });
    docs[id] = {
      ...merged,
      // 新提交/改动回到待审；未改动保留原审核状态。
      status: changed || !before.status ? 'pending' : before.status,
      reviewNote: changed ? '' : (before.reviewNote ?? ''),
      submittedAt: changed || !before.submittedAt ? now : before.submittedAt,
      reviewedAt: changed ? null : (before.reviewedAt ?? null),
    };
  }
  return { vehicle, docs, updatedAt: now };
}

export function reviewQualification(current, { docId, decision, note } = {}, now = Date.now()) {
  const doc = current.docs?.[docId];
  if (!doc) throw new InputError('该证件尚未提交。', 404);
  if (!['approved', 'rejected'].includes(decision)) throw new InputError('请选择通过或驳回。');
  return { ...current, updatedAt: now, docs: { ...current.docs,
    [docId]: { ...doc, status: decision, reviewNote: text(note, '审核备注', 200), reviewedAt: now } } };
}

function docState(doc, now) {
  if (!doc) return 'missing';
  if (doc.validUntil && doc.validUntil < now) return 'expired';
  return statuses.includes(doc.status) ? doc.status : 'pending';
}

// 对外视图：不回图片原文（只报有无），号码打码。
export function qualificationView(data = {}, now = Date.now()) {
  const docs = qualificationDocs.map(({ id, label, required }) => {
    const doc = data.docs?.[id];
    return { id, label, required, state: docState(doc, now),
      name: doc?.name ?? '',
      numberMasked: doc?.number ? doc.number.slice(0, 2) + '***' + doc.number.slice(-2) : '',
      issuer: doc?.issuer ?? '', validUntil: doc?.validUntil ?? null,
      hasImage: Boolean(doc?.image), reviewNote: doc?.reviewNote ?? '',
      submittedAt: doc?.submittedAt ?? null, reviewedAt: doc?.reviewedAt ?? null };
  });
  const vehicle = data.vehicle ?? {};
  const vehicleComplete = Boolean(vehicle.plate && vehicle.model && vehicle.color && vehicle.seats);
  const ok = (level) => docs.filter((d) => d.required === level).every((d) => d.state === 'approved');
  const carpoolReady = vehicleComplete && ok('carpool');
  const proReady = carpoolReady && ok('pro');
  const labelOf = (d) => d.label + '（' + ({ missing: '未提交', pending: '待审核', rejected: '已驳回', expired: '已过期' })[d.state] + '）';
  const missingCarpool = docs.filter((d) => d.required === 'carpool' && d.state !== 'approved').map(labelOf);
  if (!vehicleComplete) missingCarpool.unshift('车辆信息（车牌/车型/颜色/座位）未填完整');
  const missingPro = docs.filter((d) => d.required === 'pro' && d.state !== 'approved').map(labelOf);
  return { vehicle, docs, vehicleComplete, carpoolReady, proReady,
    missing: missingCarpool, missingCarpool, missingPro,
    platformQualification: '专业打车还需平台取得网约车经营资质（企业法人主体），个人证件齐全也不能单独运营。',
    updatedAt: data.updatedAt ?? null };
}
