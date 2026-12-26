import { stationConnected, stationRequest } from './services.js?v=23';

const demoShop = {
  name: '湖畔小铺', enabled: true, intro: '杭州风味茶点和日常小物，欢迎到店自提。',
  delivery: { tiers: [{ maxKm: 3, feeCents: 500 }] },
  products: [
    { title: '西湖龙井 · 50 克', icon: 'tea', unit: '罐', price: 6800, cost: 4600, invoice: '提供电子普通发票' },
    { title: '桂花米糕 · 6 块', icon: 'cake', unit: '盒', price: 1850, cost: 1200, invoice: '可随单开票' },
    { title: '湖景帆布袋', icon: 'bag', unit: '个', price: 2600 },
  ],
};

const cents = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const money = value => value == null ? '未提供' : '¥' + (value / 100).toFixed(2);

export function shopFromCache(cached) {
  const shop = cached?.shop;
  if (!shop || typeof shop.enabled !== 'boolean') return null;
  const items = Array.isArray(cached.products) ? cached.products : [];
  return { shop, items };
}

export async function loadShop(settings, cached) {
  if (!stationConnected(settings)) return demoShop;
  let shop, items;
  try {
    shop = await stationRequest(settings, 'GET', '/api/shop');
    if (shop?.enabled) items = await stationRequest(settings, 'GET', '/api/personal/products');
  } catch (error) {
    const fallback = shopFromCache(cached); // 离线/工作站不可达时用同步缓存
    if (!fallback) throw error;
    ({ shop, items } = fallback);
  }
  if (typeof shop?.enabled !== 'boolean' || (shop.enabled && typeof shop.name !== 'string')) {
    throw new Error('店铺资料格式不正确。');
  }
  if (!shop.enabled) return { ...shop, products: [] };
  if (!Array.isArray(items) || items.some(item => typeof item?.title !== 'string')) {
    throw new Error('商品列表格式不正确。');
  }
  const products = items.filter(item => item.kind === 'products').map(({ id, title, details }) => {
    const { priceCents, unit, stock, productInfo } = details || {};
    const invoice = productInfo?.invoice;
    if (stock != null && (!Number.isSafeInteger(stock) || stock < 0)) throw new Error('商品库存格式不正确。');
    return {
      id, title, unit, stock, price: cents(priceCents), cost: cents(productInfo?.cost?.totalCents),
      invoice: invoice?.note || (invoice?.number || invoice?.seller || invoice?.issuedOn || invoice?.imageUrl ? '已提供开票资料' : ''),
    };
  });
  return { ...shop, products };
}

export function cartSummary(products, quantities) {
  let count = 0, total = 0;
  products.forEach((product, index) => {
    count += quantities[index];
    total += product.price * quantities[index];
  });
  return { count, total };
}

function deliveryText(delivery) {
  const tiers = Array.isArray(delivery?.tiers) ? delivery.tiers : [];
  const fees = tiers.filter(t => t?.maxKm > 0 && cents(t.feeCents) !== null)
    .map(t => t.maxKm + ' 公里内 ' + money(t.feeCents));
  return '合计只含商品金额。配送费' + (fees.length ? '另计，' + fees.join('，') : '未提供，请咨询店家') + '。';
}

const $ = id => document.getElementById(id);
function renderShop(shop, toast, settings) {
  const connected = stationConnected(settings);
  $('checkout').textContent = connected ? '确认下单' : '演示下单';
  $('checkoutHint').textContent = connected ? '下单后由店家人工确认收款，不自动扣款。' : '仅在本机演示，不会提交订单或扣款。';
  const { products, enabled } = shop;
  $('shopName').textContent = shop.name || '工作站店铺';
  $('shopIntro').textContent = shop.intro || '';
  $('openStatus').textContent = enabled ? '营业中' : '已打烊';
  $('openStatus').classList.toggle('inactive', !enabled);
  $('delivery').textContent = deliveryText(shop.delivery);
  $('products').classList.toggle('empty', !products.length);
  $('products').textContent = products.length ? '' : enabled ? '暂无商品。' : '店铺休息中，暂不接单。';
  $('cartLines').replaceChildren();
  const quantities = products.map(() => 0);
  function updateTotal() {
    const { count, total } = cartSummary(products, quantities);
    $('emptyCart').hidden = count > 0;
    $('checkout').disabled = !count;
    $('cartCount').textContent = count;
    $('total').textContent = money(total);
    $('orderMessage').hidden = true;
  }
  const lines = products.map(({ title, icon, unit, price, cost, invoice, stock }, index) => {
    const card = $('productRow').content.firstElementChild.cloneNode(true);
    card.querySelector('use').setAttribute('href', '#' + (icon || 'bag'));
    card.querySelector('strong').textContent = title;
    card.querySelector('.price').textContent = money(price) + (unit ? ' / ' + unit : '');
    card.querySelector('.cost').textContent = '成本价 · ' + money(cost);
    card.querySelector('.invoice').textContent = '发票 · ' + (invoice || '未提供');
    const add = card.querySelector('button');
    add.setAttribute('aria-label', '加购 ' + title);
    if (stock === 0 || price == null) {
      add.textContent = stock === 0 ? '售罄' : '暂无价';
      add.removeAttribute('aria-label');
    }
    $('products').append(card);

    const line = $('cartRow').content.firstElementChild.cloneNode(true);
    line.querySelector('strong').textContent = title;
    const [minus, plus] = line.querySelectorAll('button');
    minus.setAttribute('aria-label', '减少 ' + title);
    plus.setAttribute('aria-label', '增加 ' + title);
    const limit = price == null ? 0 : Math.min(99, stock ?? 99);
    function setQuantity(number) {
      const quantity = Math.max(0, Math.min(limit, number));
      quantities[index] = quantity;
      line.hidden = !quantity;
      add.disabled = plus.disabled = quantity >= limit;
      line.querySelector('span').textContent = quantity;
      line.querySelector('small').textContent = money(price * quantity);
    }
    setQuantity(0);
    add.onclick = () => {
      setQuantity(quantities[index] + 1);
      updateTotal();
      toast('已加入购物车 · 共 ' + $('cartCount').textContent + ' 件');
    };
    minus.onclick = () => { setQuantity(quantities[index] - 1); updateTotal(); };
    plus.onclick = () => { setQuantity(quantities[index] + 1); updateTotal(); };
    $('cartLines').append(line);
    return setQuantity;
  });
  updateTotal();
  $('viewCart').onclick = () => {
    $('cart').focus({ preventScroll: true });
    $('cart').scrollIntoView({ block: 'start' });
  };
  $('checkout').onclick = async () => {
    const { count, total } = cartSummary(products, quantities);
    if (!count) return;
    if (!stationConnected(settings)) {
      lines.forEach(setQuantity => setQuantity(0));
      updateTotal();
      $('orderMessage').textContent = '演示完成，' + count + ' 件商品合计 ' + money(total) + '。未提交订单，未扣款。';
      $('orderMessage').hidden = false;
      $('orderMessage').scrollIntoView({ block: 'nearest' });
      return;
    }
    // 真下单：先确认金额，再填姓名/联系方式，自取免地址；提交后店家人工确认收款。
    if (!confirm(`确认下单 ${count} 件，商品合计 ${money(total)}（自取，付款由店家确认）？`)) return;
    const name = prompt('姓名')?.trim();
    if (!name) return;
    const contact = prompt('联系方式（电话或邮箱）')?.trim();
    if (!contact) return;
    const items = products.map((product, index) => ({ kind: 'products', itemId: product.id, quantity: quantities[index] }))
      .filter(item => item.quantity > 0 && item.itemId);
    $('checkout').disabled = true;
    try {
      const order = await stationRequest(settings, 'POST', '/api/shop/orders', {
        customer: { name, contact }, fulfillment: 'pickup', items,
        idempotencyKey: 'app-' + Date.now() + '-' + Math.random().toString(36).slice(2, 10),
      });
      lines.forEach(setQuantity => setQuantity(0));
      updateTotal();
      $('orderMessage').textContent = `订单已提交（${order.id?.slice(0, 8) || ''}），状态 ${order.status || '待确认'}，请等店家确认收款。`;
    } catch (error) {
      $('orderMessage').textContent = '下单失败。' + error.message;
    } finally {
      $('checkout').disabled = false;
      $('orderMessage').hidden = false;
      $('orderMessage').scrollIntoView({ block: 'nearest' });
    }
  };
}

export function createShop(toast) {
  let source;
  function reset() {
    source = undefined;
    $('storefront').hidden = $('viewCart').hidden = $('retryShop').hidden = true;
    $('products').replaceChildren();
    $('cartLines').replaceChildren();
    $('checkout').onclick = null;
  }
  async function open(settings, cached) {
    const station = stationConnected(settings) ? settings.station : '';
    if (source?.station === station) return;
    reset();
    const request = { station };
    source = request;
    $('shopMode').textContent = station ? '工作站店铺' : '演示店铺';
    $('shopMode').classList.toggle('demo', !station);
    $('shopStatus').className = '';
    $('shopStatus').textContent = '正在读取店铺…';
    try {
      const shop = await loadShop(settings, cached);
      if (source !== request) return;
      renderShop(shop, toast, settings);
      $('shopStatus').textContent = '';
      $('storefront').hidden = $('viewCart').hidden = false;
    } catch (error) {
      if (source !== request) return;
      $('shopStatus').className = 'notice';
      $('shopStatus').textContent = '店铺加载失败。' + error.message;
      $('retryShop').hidden = false;
      $('retryShop').onclick = () => { source = undefined; open(settings, cached); };
    }
  }
  return { open, reset };
}
