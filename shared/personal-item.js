import { personalLimits, personalModules, personalPublications } from './personal.js';
import { normalizeSpacetime, publicLocation } from './spacetime.js';
import { field, httpUrl, InputError, jsonObject } from './validation.js';

export function requirePublication(kind) {
  if (typeof kind !== 'string' || !Object.hasOwn(personalPublications, kind)) throw new InputError('发布类型不存在。', 404);
  return personalPublications[kind];
}

export function requirePersonalModule(kind) {
  if (!Object.hasOwn(personalModules, kind)) throw new InputError('个人管理模块不存在。', 404);
  return personalModules[kind];
}

function optionalInteger(value, label) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new InputError(label + '必须是非负整数。');
  return value;
}

function deadline(value) {
  const text = field(value, '截止日期', 10);
  if (!text) return null;
  const date = new Date(text);
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== text) {
    throw new InputError('请选择有效的截止日期。');
  }
  return text;
}

// 商品详情（成本透明）：只存个人端 details.productInfo，发布到池子时剥掉，
// 池子仍只有摘要。结构与设计理由见 docs/product-detail.md。
// 缺失字段保留空值，页面明确标「未提供」，不在服务端编造或补全。
function dateField(value, label) {
  const text = field(value, label, 10);
  if (!text) return '';
  const date = new Date(text + 'T00:00:00Z');
  if (!/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(text) || !Number.isFinite(date.getTime())
    || date.toISOString().slice(0, 10) !== text) {
    throw new InputError(label + '应为有效的日期（YYYY-MM-DD）。');
  }
  return text;
}

function urlField(value, label) {
  const text = field(value, label, 500);
  if (!text) return '';
  return httpUrl(text, label).toString();
}

function centsField(value, label) {
  if (value == null || value === '') return null;
  if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000_00) {
    throw new InputError(label + '应为非负整数分。');
  }
  return value;
}

function listField(value, label, max, normalize) {
  if (value == null) return [];
  if (!Array.isArray(value)) throw new InputError(label + '应为数组。');
  if (value.length > max) throw new InputError(label + '最多 ' + max + ' 条。');
  return value.map((entry) => normalize(jsonObject(entry, label)));
}

export function normalizeProductInfo(input) {
  const info = jsonObject(input, '商品详情');
  const cost = jsonObject(info.cost, '成本');
  const parts = listField(cost.parts, '成本构成', 10, (part) => ({
    label: field(part.label, '成本构成名称', 40, { required: true }),
    cents: centsField(part.cents, '成本构成金额（分）') ?? (() => { throw new InputError('请填写成本构成金额。'); })(),
  }));
  const partsTotal = parts.reduce((sum, part) => sum + part.cents, 0);
  const declaredTotal = centsField(cost.totalCents, '成本价（分）');
  if (parts.length && declaredTotal != null && declaredTotal !== partsTotal) {
    throw new InputError('成本价应等于成本构成明细合计。');
  }
  const invoice = jsonObject(info.invoice, '发票证明');
  const standard = jsonObject(info.standard, '产品标准');
  return {
    spec: field(info.spec, '规格', 80),
    netContent: field(info.netContent, '净含量', 40),
    ingredients: field(info.ingredients, '配料/成分', 500),
    storage: field(info.storage, '储存方式', 200),
    afterSales: field(info.afterSales, '售后/退换说明', 500),
    deliveryNote: field(info.deliveryNote, '配送说明', 300),
    cost: { totalCents: parts.length ? partsTotal : declaredTotal, parts },
    invoice: {
      number: field(invoice.number, '发票号码', 40),
      issuedOn: dateField(invoice.issuedOn, '开票日期'),
      seller: field(invoice.seller, '发票销售方', 120),
      amountCents: centsField(invoice.amountCents, '发票金额（分）'),
      imageUrl: urlField(invoice.imageUrl, '发票图片链接'),
      note: field(invoice.note, '发票备注', 200),
    },
    batches: listField(info.batches, '生产批次', 10, (batch) => {
      const shelfLifeDays = batch.shelfLifeDays == null || batch.shelfLifeDays === ''
        ? null : batch.shelfLifeDays;
      if (shelfLifeDays != null
        && (!Number.isSafeInteger(shelfLifeDays) || shelfLifeDays <= 0 || shelfLifeDays > 36500)) {
        throw new InputError('保质期应为正整数天。');
      }
      return {
        batchNo: field(batch.batchNo, '批次号', 60),
        producedOn: dateField(batch.producedOn, '生产日期'),
        shelfLifeDays,
        expiresOn: dateField(batch.expiresOn, '到期日'),
        quantity: optionalInteger(batch.quantity, '本批数量'),
      };
    }),
    origin: field(info.origin, '产地', 80),
    producer: field(info.producer, '生产商', 120),
    producerLicense: field(info.producerLicense, '生产许可证号', 60),
    standard: {
      code: field(standard.code, '执行标准号', 60),
      name: field(standard.name, '标准名称', 120),
      meaning: field(standard.meaning, '标准含义说明', 1000),
      grade: field(standard.grade, '等级', 40),
    },
    certifications: listField(info.certifications, '认证/质检', 10, (cert) => ({
      name: field(cert.name, '认证名称', 80, { required: true }),
      issuer: field(cert.issuer, '发证/检测机构', 120),
      reportNo: field(cert.reportNo, '报告/证书编号', 80),
      imageUrl: urlField(cert.imageUrl, '证明链接'),
      note: field(cert.note, '认证备注', 200),
    })),
  };
}

const parsers = {
  budgetCents: (value) => optionalInteger(value, '预算金额（分）'),
  priceCents: (value) => optionalInteger(value, '价格金额（分）'),
  stock: (value) => optionalInteger(value, '库存'),
  deadline,
  unit: (value) => field(value, '计价单位', personalLimits.unit),
};

export function normalizePersonalItem(kind, input, { requireSpacetime = false } = {}) {
  const module = requirePersonalModule(kind);
  const status = input.status ?? Object.keys(module.statuses)[0];
  if (typeof status !== 'string' || !Object.hasOwn(module.statuses, status)) {
    throw new InputError('请选择有效的' + module.statusLabel + '。');
  }
  const details = jsonObject(input.details, '条目详情');
  const spacetime = normalizeSpacetime(details.spacetime, { required: requireSpacetime });
  return {
    title: field(input.title, module.singular + '名称', personalLimits.title, { required: true }),
    category: field(input.category, '分类', personalLimits.category),
    description: field(input.description, '说明', personalLimits.description),
    status,
    details: {
      ...Object.fromEntries(module.fields.map((name) => [name, parsers[name](details[name])])),
      ...(kind === 'products' && details.productInfo != null
        ? { productInfo: normalizeProductInfo(details.productInfo) } : {}),
      ...(spacetime || Object.hasOwn(details, 'spacetime') ? { spacetime } : {}),
    },
  };
}

export function publicPublication(publication) {
  const item = publication.item;
  const details = item?.details;
  const spacetime = details?.spacetime;
  if (!spacetime?.location) return publication;
  return {
    ...publication,
    item: { ...item, details: { ...details, spacetime: { ...spacetime, location: publicLocation(spacetime.location) } } },
  };
}
