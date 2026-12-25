// 店铺订单、页面与地址服务：管理店铺展示页/文案、在线下单与状态/库存原子流转、
// 买家常用地址本与定向配送判定。订单与精确地址只存本机，不进池子。
import { InputError } from '@wifree/shared/validation.js';
import { judgeDirectedContact, normalizeAddress, parseAddresses } from '../delivery/index.js';
import { buildShopHtml, copySuggestion, shopFilename } from './shop.js';
import {
  appendShopOrder, buildNegotiationOrderDraft, buildShopOrder, findShopOrderByIdempotencyKey,
  normalizeIdempotencyKey, parseShopOrders, transitionShopOrder, transitionShopPayment,
} from './orders.js';

export function createShopOrderService({
  store,
  clock = Date.now,
  shop,
  allPersonalItems,
  tryGeocode,
}) {
  function shopPage() {
    const currentShop = shop();
    if (!currentShop.enabled) throw new InputError('店铺未开启，先完成开店向导。', 409);
    const items = allPersonalItems();
    return { shop: currentShop, html: buildShopHtml({ shop: currentShop, items }), filename: shopFilename(currentShop) };
  }

  function shopCopy(input) {
    return copySuggestion(input ?? {});
  }

  // 在线下单：订单存 app_settings.shopOrders，不进池子；收款码直达店家、人工确认。
  // 下单即扣库存（预留），取消回补；顾客精确地址只存本机。
  function shopOrders() {
    return parseShopOrders(store.appSetting('shopOrders'));
  }

  function saveShopOrders(orders) {
    store.saveAppSetting('shopOrders', JSON.stringify(orders));
  }

  function applyStock(item, stock) {
    store.updatePersonal({
      ...item, details: { ...item.details, stock }, updatedAt: clock(),
    });
  }

  async function placeShopOrder(input) {
    const body = { ...(input ?? {}) };
    const idempotencyKey = normalizeIdempotencyKey(body.idempotencyKey);
    if (idempotencyKey) {
      const existing = findShopOrderByIdempotencyKey(shopOrders(), idempotencyKey);
      if (existing) return existing;
    }
    // 顾客只填收货地址即可：无坐标时自动解析，配送费照常自动算；
    // 解析失败不拦单，配送费标待店家确认（原 pending_manual 口径）。
    if ((body.fulfillment ?? 'delivery') === 'delivery' && !body.point?.lat && body.addressText) {
      const resolved = await tryGeocode(body.addressText);
      if (resolved) body.point = { lat: resolved.lat, lng: resolved.lng, crs: resolved.crs };
    }
    return store.transaction(() => {
      const orders = shopOrders();
      if (idempotencyKey) {
        const existing = findShopOrderByIdempotencyKey(orders, idempotencyKey);
        if (existing) return existing;
      }
      const { order, stockChanges } = buildShopOrder({
        shop: shop(), items: allPersonalItems(), input: body, now: clock(),
      });
      for (const change of stockChanges) applyStock(change.item, change.stock);
      saveShopOrders(appendShopOrder(orders, order));
      return order;
    });
  }

  function updateShopOrder(id, input) {
    return store.transaction(() => {
      const orders = shopOrders();
      const index = orders.findIndex((order) => order.id === id);
      if (index < 0) throw new InputError('订单不存在。', 404);
      const now = clock();
      const hasPayment = input?.paymentStatus != null;
      const hasStatus = input?.status != null;
      // 支付状态与订单状态分开：支持单独或组合流转，同一事务内先校验全部状态机再落库，
      // 任一步失败全部回滚，不留半成品状态；取消回补库存与订单状态原子提交。
      let nextOrder = orders[index];
      let restoreLines = [];
      if (hasPayment) {
        nextOrder = transitionShopPayment(nextOrder, input.paymentStatus, now);
      }
      if (hasStatus || !hasPayment) {
        const transitioned = transitionShopOrder(nextOrder, input?.status, now);
        nextOrder = transitioned.order;
        restoreLines = transitioned.restoreLines;
      }
      for (const line of restoreLines) {
        const item = store.personalItem(line.kind, line.itemId);
        if (item && item.details?.stock != null) applyStock(item, item.details.stock + line.quantity);
      }
      orders[index] = nextOrder;
      saveShopOrders(orders);
      return nextOrder;
    });
  }

  // 成交生成订单草稿/约定单：进既有订单流（待确认→…），金额=成交价，
  // 备注标明协商来源；付款仍走收款码直达，协商层不碰资金。
  function createNegotiationOrderDraft(branch, agreedPriceCents) {
    return store.transaction(() => {
      const order = buildNegotiationOrderDraft({
        branch,
        agreedPriceCents,
        paymentNote: shop().paymentNote ?? '',
        now: clock(),
      });
      saveShopOrders(appendShopOrder(shopOrders(), order));
      return order;
    });
  }

  // 买家常用地址：精确地址只存本机 app_settings.addresses，不进池子、不写日志。
  function addresses() {
    return parseAddresses(store.appSetting('addresses'));
  }

  async function saveAddress(input, id) {
    const list = addresses();
    if (id && !list.some((address) => address.id === id)) {
      throw new InputError('地址不存在。', 404);
    }
    let address = normalizeAddress(input ?? {}, { id });
    // 只填地址没填坐标：自动解析回填并缓存到地址记录；用户手填坐标优先，
    // 解析失败仍保存（坐标为空，界面提示可手填兜底）。
    if (address.lat == null && address.addressText) {
      const resolved = await tryGeocode(address.addressText);
      if (resolved) {
        address = {
          ...address, lat: resolved.lat, lng: resolved.lng, crs: resolved.crs,
          geocodeSource: resolved.provider, formattedAddress: resolved.formattedAddress || '',
        };
      }
    }
    const next = id
      ? list.map((item) => item.id === id ? address : item)
      : [...list, address];
    store.saveAppSetting('addresses', JSON.stringify(next));
    return address;
  }

  function deleteAddress(id) {
    const list = addresses();
    const remaining = list.filter((address) => address.id !== id);
    if (remaining.length === list.length) throw new InputError('地址不存在。', 404);
    store.saveAppSetting('addresses', JSON.stringify(remaining));
  }

  // 定向联系配送判定：纯函数计算，不回显精确地址，也不写日志。
  async function judgeDelivery(input) {
    const body = input ?? {};
    let buyerPoint = body.buyerPoint
      ?? (body.lat != null || body.lng != null ? { lat: body.lat, lng: body.lng, crs: body.crs } : null);
    // 只给收货地址也能判定：先自动解析坐标。
    if (!buyerPoint?.lat && body.addressText) {
      const resolved = await tryGeocode(body.addressText);
      if (resolved) buyerPoint = { lat: resolved.lat, lng: resolved.lng, crs: resolved.crs };
    }
    return judgeDirectedContact({ shop: shop(), buyerPoint });
  }

  return {
    shopPage,
    shopCopy,
    shopOrders,
    placeShopOrder,
    updateShopOrder,
    createNegotiationOrderDraft,
    addresses,
    saveAddress,
    deleteAddress,
    judgeDelivery,
  };
}
