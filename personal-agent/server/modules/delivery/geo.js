// 地理与配送范围：单一事实源在 @wifree/shared/delivery.js，此处保持原有导出接口。
export {
  buildDeliveryLocation,
  coordinateSystems,
  evaluateDelivery,
  gcj02ToWgs84,
  haversineKm,
  judgeDirectedContact,
  normalizeCrs,
  normalizePoint,
  pointToWgs84,
  wgs84ToGcj02,
} from '@wifree/shared/delivery.js';
