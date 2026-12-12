import { personalLimits, personalModules, personalPublications } from './personal.js';
import { normalizeSpacetime, publicLocation } from './spacetime.js';
import { field, InputError, jsonObject } from './validation.js';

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
