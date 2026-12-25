// 店铺下单结算纯函数：统一 checkout 经纬度为数字或 null，避免对数字坐标调用字符串方法，
// 并在修改收货地址文字时清除旧坐标，便于独立单测与前端复用。

export function numberOrNull(value) {
  if (value == null) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  const text = String(value).trim();
  if (text === '') return null;
  const parsed = Number(text);
  return Number.isFinite(parsed) ? parsed : null;
}

export function emptyCheckout() {
  return {
    name: '',
    contact: '',
    fulfillment: 'delivery',
    addressText: '',
    lat: null,
    lng: null,
    crs: 'gcj02',
    note: '',
  };
}

export function prefillCheckout(prev, profile = {}, addresses = []) {
  const first = Array.isArray(addresses) ? addresses[0] : null;
  const prevLat = numberOrNull(prev?.lat);
  const prevLng = numberOrNull(prev?.lng);
  const useFirstAddress = !prev?.addressText && Boolean(first);
  return {
    ...prev,
    name: prev?.name || profile?.displayName || profile?.name || '',
    contact: prev?.contact || profile?.phone || profile?.email || '',
    addressText: prev?.addressText || first?.addressText || '',
    lat: prevLat ?? (useFirstAddress ? numberOrNull(first?.lat) : null),
    lng: prevLng ?? (useFirstAddress ? numberOrNull(first?.lng) : null),
    crs: (useFirstAddress && first?.crs) || prev?.crs || 'gcj02',
  };
}

export function updateCheckoutAddress(checkout, addressText) {
  return {
    ...checkout,
    addressText,
    lat: null,
    lng: null,
  };
}

export function checkoutPoint(checkout) {
  const lat = numberOrNull(checkout?.lat);
  const lng = numberOrNull(checkout?.lng);
  if (lat == null || lng == null) return null;
  return { lat, lng, crs: checkout?.crs || 'gcj02' };
}

export function buildDeliveryJudgeBody(checkout) {
  const point = checkoutPoint(checkout);
  return point
    ? { buyerPoint: point }
    : { addressText: checkout?.addressText ?? '' };
}

export function createOrderIdempotencyKey() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `ord-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function buildShopOrderBody(checkout, cartLines, idempotencyKey) {
  return {
    items: cartLines.map((line) => ({
      kind: line.item.kind,
      itemId: line.item.id,
      quantity: line.quantity,
    })),
    customer: { name: checkout.name, contact: checkout.contact },
    fulfillment: checkout.fulfillment,
    addressText: checkout.addressText,
    point: checkoutPoint(checkout),
    note: checkout.note,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  };
}
