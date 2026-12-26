import { execFile } from 'node:child_process';
import { InputError } from '@wifree/shared/validation.js';
import { qualificationDocs } from './qualification.js';

// 证件图片识别：优先工作站已配置的视觉模型；无模型/模型不支持图片时，
// 本地 OCR 兜底（WIFREE_OCR_COMMAND 或系统 tesseract，图片经 stdin 传入、
// 不落盘）；两者都不可用时明确返回 recognized:false，前端保留图片手动填写。
// 识别结果只回前端核对，绝不自动保存。

const fieldHints = {
  driverLicense: '姓名 name、证号 number、发证机关 issuer、有效期止 validUntil(YYYY-MM-DD)',
  vehicleLicense: '所有人 name、号牌号码 plate、车辆类型/品牌型号 model、车身颜色 color、核定载人数 seats、检验有效期止 validUntil(YYYY-MM-DD)、发证机关 issuer',
  insurance: '保险公司 issuer、保单号 number、被保险人 name、车牌 plate、保险期间止 validUntil(YYYY-MM-DD)',
  idCard: '姓名 name、公民身份号码 number、签发机关 issuer、有效期限止 validUntil(YYYY-MM-DD)',
  professionalDriverCert: '姓名 name、证件号 number、发证机关 issuer、有效期止 validUntil(YYYY-MM-DD)',
  vehicleTransportCert: '业户名称 name、证号 number、车牌 plate、有效期止 validUntil(YYYY-MM-DD)、发证机关 issuer',
};
const allowedFields = ['name', 'number', 'issuer', 'validUntil', 'plate', 'model', 'color', 'seats'];

export function sanitizeRecognized(raw = {}) {
  const fields = {};
  for (const key of allowedFields) {
    let value = raw[key];
    if (value == null || value === '') continue;
    if (key === 'seats') {
      value = Number.parseInt(value, 10);
      if (Number.isInteger(value) && value >= 2 && value <= 9) fields.seats = value;
      continue;
    }
    value = String(value).trim().slice(0, 80);
    if (!value) continue;
    if (key === 'validUntil') {
      const m = /(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(value);
      if (!m) continue;
      value = `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    }
    if (key === 'plate') value = value.replace(/[\s·.]/g, '').toUpperCase();
    fields[key] = value;
  }
  return fields;
}

export function parseRecognizedText(text) {
  if (typeof text !== 'string') return {};
  const jsonMatch = /\{[\s\S]*\}/.exec(text);
  if (jsonMatch) {
    try { return sanitizeRecognized(JSON.parse(jsonMatch[0])); } catch { /* 落到正则抽取 */ }
  }
  return extractFromOcrText(text);
}

// 本地 OCR 纯文本兜底抽取：车牌、身份证号、日期、座位数等高置信字段。
export function extractFromOcrText(text = '') {
  const fields = {};
  const plate = /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼][A-Z][A-Z0-9]{5,6}/.exec(text.replace(/\s/g, ''));
  if (plate) fields.plate = plate[0];
  const id = /\b\d{17}[\dXx]\b/.exec(text);
  if (id) fields.number = id[0].toUpperCase();
  const dates = [...text.matchAll(/(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/g)]
    .map((m) => `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`).sort();
  if (dates.length) fields.validUntil = dates.at(-1); // 有效期取最晚日期
  const seats = /核定载人数?\D{0,4}(\d{1,2})/.exec(text);
  if (seats) fields.seats = Number(seats[1]);
  const name = /(?:姓\s*名|所有人|被保险人)[:：]?\s*([一-龥]{2,4})/.exec(text);
  if (name) fields.name = name[1];
  return sanitizeRecognized(fields);
}

function runLocalOcr(image, env) {
  const command = env?.WIFREE_OCR_COMMAND;
  const [bin, args] = command
    ? [command.split(/\s+/)[0], command.split(/\s+/).slice(1)]
    : ['tesseract', ['stdin', 'stdout', '-l', 'chi_sim+eng', '--psm', '6']];
  const buffer = Buffer.from(image.split(',')[1] ?? '', 'base64');
  return new Promise((resolve) => {
    const child = execFile(bin, args, { timeout: 20_000, maxBuffer: 2 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (!error) return resolve({ text: stdout });
        if (error.code === 'ENOENT') {
          return resolve({ error: `本地 OCR 未安装（找不到 ${bin}，可安装 tesseract-ocr 与中文包或配置 WIFREE_OCR_COMMAND）` });
        }
        if (error.killed) return resolve({ error: '本地 OCR 超时（20 秒），请换一张更清晰、更小的图片重试' });
        const detail = String(stderr || error.message || '').trim().split('\n').at(-1);
        resolve({ error: '本地 OCR 执行失败' + (detail ? `（${detail.slice(0, 120)}）` : '') });
      });
    child.stdin?.on('error', () => {});
    child.stdin?.end(buffer);
  });
}

export async function recognizeQualificationDoc({ docId, image } = {}, { callModel, env, localOcr = runLocalOcr } = {}) {
  const doc = qualificationDocs.find((d) => d.id === docId);
  if (!doc) throw new InputError('请选择要识别的证件类型。');
  if (typeof image !== 'string' || image.length > 1_500_000
    || !/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(image)) {
    throw new InputError('请上传 1MB 内的证件图片（jpg/png/webp）。');
  }
  // 本地 OCR 先行（秒级）：字段够用直接返回，避免视觉模型近百秒等待撞代理超时；
  // 不够再走视觉模型，并与 OCR 结果合并。
  const ocrResult = await localOcr(image, env).catch((e) => ({ error: '本地 OCR 执行失败（' + e.message + '）' }));
  const ocrText = typeof ocrResult === 'string' ? ocrResult : ocrResult?.text;
  let ocrError = typeof ocrResult === 'object' ? ocrResult?.error : '';
  const ocrFields = ocrText ? extractFromOcrText(ocrText) : {};
  // 有任一字段就秒回：真机照片 OCR 字段常不足 3 个，此前转视觉模型近百秒必撞客户端超时。
  if (Object.keys(ocrFields).length >= 1) {
    return { recognized: true, source: 'local-ocr', docId, fields: ocrFields,
      note: '已用本地 OCR 识别，请核对后再保存；没识别出的字段请手动补。' };
  }
  if (ocrText && !Object.keys(ocrFields).length) {
    ocrError = '本地 OCR 已运行，但没从图片里抽出可用字段（请拍正、拍全、避免反光，或手动填写）';
  } else if (!ocrText && !ocrError) {
    ocrError = '本地 OCR 不可用（可安装 tesseract-ocr 与中文包或配置 WIFREE_OCR_COMMAND）';
  }
  let visionError = '';
  if (callModel) {
    try {
      const text = await Promise.race([callModel({
        system: '你是证件信息识别助手。只输出一个 JSON 对象，不要解释；看不清的字段不要填，不要猜测。',
        messages: [{ role: 'user', content: [
          { type: 'text', text: `识别这张${doc.label}图片，提取：${fieldHints[docId]}。只输出 JSON。` },
          { type: 'image', dataUrl: image },
        ] }],
        temperature: 0,
      }), new Promise((_, reject) => setTimeout(
        () => reject(new Error('视觉模型超时（20 秒），已跳过')), 20_000))]);
      if (!text) throw new Error('工作站未配置模型');
      const fields = { ...ocrFields, ...parseRecognizedText(text) };
      if (Object.keys(fields).length) {
        return { recognized: true, source: 'vision', docId, fields,
          note: '已用工作站视觉模型识别，请核对后再保存。' };
      }
      visionError = '视觉模型没有识别出可用字段';
    } catch (error) {
      visionError = '视觉模型识别失败（' + (error.message ?? '未知错误') + '）';
    }
  }
  if (Object.keys(ocrFields).length) {
    return { recognized: true, source: 'local-ocr', docId, fields: ocrFields,
      note: '已用本地 OCR 识别（' + (visionError || '未配置视觉模型') + '），请核对后再保存。' };
  }
  return { recognized: false, source: 'none', docId, fields: {},
    note: ocrError + '；' + (visionError || '工作站未配置视觉模型') + '。图片已保留，请手动填写。' };
}
