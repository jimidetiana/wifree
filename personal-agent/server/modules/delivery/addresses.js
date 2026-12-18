// 买家常用地址：个人端本地精确存储（app_settings 键 'addresses'），不进池子。
// 定向联系时由 buildContactAddressPayload 生成可附在智能体消息/邮件中的结构。
import { randomUUID } from 'node:crypto';
import { field, InputError } from '@wifree/shared/validation.js';
import { normalizePoint } from './geo.js';

export function normalizeAddress(input = {}, { id } = {}) {
  const body = input ?? {};
  const point = normalizePoint(
    { lat: body.lat, lng: body.lng, crs: body.crs }, '地址坐标',
  );
  const addressId = id ?? field(body.id, '地址编号', 64) ?? randomUUID();
  return {
    id: addressId || randomUUID(),
    label: field(body.label, '地址标签', 40, { required: true }),
    addressText: field(body.addressText, '详细地址', 200, { required: true }),
    lat: point.lat,
    lng: point.lng,
    crs: point.crs,
  };
}

// 读取 app_settings 里的 JSON 数组；损坏或非法条目静默跳过，避免整页报错。
export function parseAddresses(raw) {
  if (!raw) return [];
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.flatMap((item) => {
    try { return [normalizeAddress(item, { id: item?.id })]; } catch { return []; }
  });
}

// 定向联系时可附带的精确地址结构。只在双方选定后的联系方式里发送，不进池子。
export function buildContactAddressPayload(address) {
  const normalized = normalizeAddress(address, { id: address?.id });
  return {
    type: 'address',
    addressId: normalized.id,
    label: normalized.label,
    addressText: normalized.addressText,
    point: { lat: normalized.lat, lng: normalized.lng, crs: normalized.crs },
    text: [normalized.label, normalized.addressText].filter(Boolean).join(' '),
    note: '精确地址只经选定后的联系方式发送给卖家个人端；池子只保留模糊位置。',
  };
}
