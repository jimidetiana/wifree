export const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export class InputError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

export function field(value, label, max, { required = false, trim = true } = {}) {
  if (value == null) value = '';
  if (typeof value !== 'string') throw new InputError(label + '必须是文本。');
  if (trim) value = value.trim();
  if (required && !value) throw new InputError('请填写' + label + '。');
  if (value.length > max) throw new InputError(label + '不能超过 ' + max + ' 个字符。');
  return value;
}

export function httpUrl(value, label = '地址') {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new InputError(label + '应为完整的 HTTP 或 HTTPS 地址。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) {
    throw new InputError(label + '应为不含用户名、密码和片段的 HTTP 或 HTTPS 地址。');
  }
  return url;
}

export function jsonObject(value, label) {
  if (value == null || value === '') return {};
  let object = value;
  if (typeof value === 'string') {
    try {
      object = JSON.parse(value);
    } catch {
      throw new InputError(label + '应为有效的 JSON 对象。');
    }
  }
  if (!object || typeof object !== 'object' || Array.isArray(object)) {
    throw new InputError(label + '应为有效的 JSON 对象。');
  }
  return object;
}
