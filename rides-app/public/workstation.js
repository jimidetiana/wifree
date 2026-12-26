import { setRidesVisible } from './app.js?v=23';
import { defaultDirectory, loadPools, parsePairingPayload, parseReply, redeemPairing, sendChat, settingsFor, stationConnected, stationRequest } from './services.js?v=23';
import { createShop } from './shop.js?v=23';
import { demoPublicHome, demoRides, demoVideos, normalizePublicHome, normalizeRides, normalizeVideos, platformConnection, validateHangzhouRide } from './features.js?v=23';
import { createNav } from './nav.js?v=23';
import { cachedData, formatSyncTime, loadSyncCache, syncAll, syncSummary } from './sync.js?v=23';
import { districtByCode, districtFromComponent, hangzhouDistricts, nearestDistrict, originLabel } from './origin.js?v=23';
import { loadAmap, reverseGeocode, reverseGeocodeGcj, searchPoi } from './map.js?v=23';
import { wgs84ToGcj02 } from './geo.js?v=23';
import { backAction, createHistoryTrap } from './backstack.js?v=23';

const $ = id => document.getElementById(id);
const row = id => $(id).content.firstElementChild.cloneNode(true);
const settingsKey = 'wifree.settings';
let settings = settingsFor();
let toastTimer;
function toast(text, actionLabel, action) {
  clearTimeout(toastTimer);
  $('toastText').textContent = text;
  const button = $('toastAction');
  button.hidden = !action;
  button.textContent = actionLabel || '';
  button.onclick = action ? () => { $('toast').hidden = true; action(); } : null;
  $('toast').hidden = false;
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, action ? 5000 : 2800);
}
try {
  const saved = JSON.parse(localStorage.getItem(settingsKey));
  if (saved) settings = settingsFor(saved.station, saved.directory, saved.key);
} catch { toast('无法读取设置，已使用默认配置。'); }

const shop = createShop(toast);
let current = 'chat';
let activeNavId = 'chat';
let nav;
let detailOpen = false;
// 返回栈：手势/返回键先关弹窗 → 停扫码 → 回上一级 → 回首页对话 → 才退出 App。
const backTrap = createHistoryTrap({
  push: () => history.pushState({ wifreeBackTrap: true }, ''),
  back: () => history.back(),
  onPop: handler => window.addEventListener('popstate', handler),
  getDepth: () => (document.querySelector('dialog[open]') ? 1 : 0)
    + (!$('scanBox')?.hidden ? 1 : 0) + (detailOpen ? 1 : 0) + (current !== 'chat' ? 1 : 0),
  handleBack: () => {
    const action = backAction({
      dialogOpen: Boolean(document.querySelector('dialog[open]')),
      scanOpen: !$('scanBox')?.hidden,
      detailOpen,
      page: current,
    });
    if (action === 'close-dialog') [...document.querySelectorAll('dialog[open]')].pop()?.close();
    else if (action === 'stop-scan') stopScan();
    else if (action === 'close-detail') back();
    else if (action === 'go-home') showPage('chat');
  },
});
const syncBackTrap = () => backTrap.sync();
// 弹窗打开/关闭（含 form method=dialog、Esc）都同步陷阱深度。
const nativeShowModal = HTMLDialogElement.prototype.showModal;
HTMLDialogElement.prototype.showModal = function (...args) {
  const result = nativeShowModal.apply(this, args);
  syncBackTrap();
  return result;
};
document.addEventListener('close', syncBackTrap, true);
function syncNav() {
  $('navChat').toggleAttribute('aria-current', activeNavId === 'chat');
  if (activeNavId === 'chat') $('navChat').setAttribute('aria-current', 'page');
  $('navMine').toggleAttribute('aria-current', activeNavId === 'mine');
  if (activeNavId === 'mine') $('navMine').setAttribute('aria-current', 'page');
  nav?.setActive(activeNavId);
}
function showPage(id) {
  activeNavId = id;
  if (id === current) { syncNav(); syncBackTrap(); return; }
  if (current === 'rides') setRidesVisible(false);
  $(current).hidden = true;
  current = id;
  $(id).hidden = false;
  syncNav();
  if (id === 'rides') {
    // 第一次点击出行才选身份（入口分流）；选过之后直接进该角色界面，不再弹。
    if (!entryRoleChosen && typeof $('entryRole').showModal === 'function' && !$('entryRole').open) {
      try { $('entryRole').showModal(); } catch { /* 已打开 */ }
    }
    setRidesVisible(true); if (!originLocated && !originManual) locateOrigin();
  }
  if (id === 'pools' && !directoryRequest) refreshDirectory();
  if (id === 'shop') shop.open(settings, shopCache());
  if (id === 'chat' && unread) scrollMessages();
  syncBackTrap();
}
nav = createNav({
  viewport: $('navViewport'), track: $('navTrack'),
  menu: $('navMenu'), library: $('navLibrary'), toast,
  onSelect: mod => {
    if (mod.kind === 'page') showPage(mod.id);
    else openDetail(mod.title, undefined, mod.id);
  },
  onActiveRemoved: () => showPage('chat'),
});
$('navChat').onclick = () => showPage('chat');
$('navMine').onclick = () => {
  showPage('mine');
  showProfile();
  activeNavId = 'mine';
  syncNav();
};

// 消息来源随各次请求记录，修改地址只影响下一条消息。
function chatMode() {
  const demo = !stationConnected(settings);
  $('chatMode').classList.toggle('demo', demo);
  $('chatMode').textContent = demo ? '演示模式' : '工作站';
  $('chatInfo').textContent = demo ? '消息仅在本机处理' : new URL(settings.station).host;
}
chatMode();

// 全量同步：链接后自动拉全部数据到本地缓存，离线可看；逐源增量刷新。
let syncCache = loadSyncCache(localStorage, settings.station);
// 首页问候：工作站是持有者的伙伴和助理，不称呼姓名、不定义身份。
function renderGreeting() {
  $('greetingTitle').textContent = '';
  $('greetingTitle').append('今天想做点什么？', document.createElement('br'), '交给我一起办。');
}
let syncing = false;
function renderSync() {
  const connected = stationConnected(settings);
  const summary = syncSummary(syncCache);
  const profile = cachedData(syncCache, 'profile');
  renderGreeting();
  if (connected && profile) {
    $('identityName').textContent = profile.displayName || profile.name || '我的工作站';
    $('identityBadge').textContent = '工作站'; $('identityBadge').classList.remove('demo');
    $('identitySub').textContent = [profile.region, profile.bio].filter(Boolean).join(' · ') || new URL(settings.station).host;
  } else if (!connected) {
    $('identityName').textContent = '小禾';
    $('identityBadge').textContent = '演示'; $('identityBadge').classList.add('demo');
    $('identitySub').textContent = '杭州 · 社区志愿者';
  }
  $('syncNow').disabled = !connected || syncing;
  $('syncNow').querySelector('span').textContent = syncing ? '同步中…' : '立即同步';
  $('syncStatus').textContent = !connected
    ? '尚未链接工作站，链接后自动同步全部数据到本机。'
    : syncing ? '正在同步工作站数据…'
    : summary.syncedAt
      ? `${formatSyncTime(summary.syncedAt)} · 已缓存 ${summary.withData}/${summary.total} 类数据${summary.errors.length ? ` · ${summary.errors.length} 类失败（保留旧缓存）` : ''}${navigator.onLine ? '' : ' · 当前离线，看的是缓存'}`
      : '已链接，等待首次同步…';
}
async function runSync(keys) {
  if (!stationConnected(settings) || syncing) { renderSync(); return; }
  syncing = true; renderSync();
  try {
    const { cache, ok, failed, changed } = await syncAll(settings, { storage: localStorage, keys });
    syncCache = cache;
    if (ok) toast(failed ? `同步完成 ${ok} 类，${failed} 类失败保留旧缓存` : `同步完成，${changed} 类有更新`);
    else toast('同步失败，离线可看已有缓存');
    refreshMyPools(); restoreChatHistory();
    if (current === 'shop') { shop.reset(); shop.open(settings, shopCache()); }
  } catch (error) {
    toast('同步失败：' + error.message);
  } finally { syncing = false; renderSync(); }
}
function shopCache() {
  return { shop: cachedData(syncCache, 'shop'), products: cachedData(syncCache, 'products') };
}
$('syncNow').onclick = () => runSync();
window.addEventListener('online', () => { renderSync(); runSync(); });
window.addEventListener('offline', renderSync);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && stationConnected(settings)
      && Date.now() - (syncCache.syncedAt || 0) > 5 * 60_000) runSync();
});
setInterval(() => { if (!document.hidden) runSync(); }, 5 * 60_000);
renderSync();
if (stationConnected(settings)) runSync();
const suggestions = [
  [['layers', '怎么找到附近的共享池？'], ['store', '店铺里的商品能看成本价吗？'], ['car', '怎样和同行人共享位置？']],
  [['tune', '如何连接我的工作站？'], ['cartIcon', '在哪里查看商品的发票说明？'], ['route', '没有手机定位，能体验出行吗？']],
];
function showSuggestions(index) {
  $('prompts').replaceChildren(...suggestions[index].map(([icon, text]) => {
    const button = row('suggestion');
    button.querySelector('use').setAttribute('href', '#' + icon);
    button.querySelector('span').textContent = text;
    button.onclick = () => {
      $('message').value = text;
      resizeMessage();
      $('message').focus();
    };
    return button;
  }));
  $('shuffle').onclick = () => showSuggestions((index + 1) % suggestions.length);
}
showSuggestions(0);
let sending = false, unread = false;
function resizeMessage() {
  const input = $('message');
  input.style.height = 'auto';
  input.style.height = input.scrollHeight + 'px';
  $('sendMessage').disabled = sending || !input.value.trim();
}
function scrollMessages() {
  unread = current !== 'chat';
  if (!unread) $('conversation').scrollTop = $('conversation').scrollHeight;
}
// 轻量 Markdown：粗体/行内代码/列表，纯 DOM 节点防注入。
function renderMarkdown(el, text) {
  el.replaceChildren();
  for (const line of String(text).split('\n')) {
    const row = document.createElement('span');
    row.className = 'mdLine';
    const body = line.replace(/^\s*[-*]\s+/u, '• ');
    for (const part of body.split(/(\*\*[^*]+\*\*|`[^`]+`)/g)) {
      if (/^\*\*[^*]+\*\*$/.test(part)) {
        const strong = document.createElement('strong'); strong.textContent = part.slice(2, -2); row.append(strong);
      } else if (/^`[^`]+`$/.test(part)) {
        const code = document.createElement('code'); code.textContent = part.slice(1, -1); row.append(code);
      } else row.append(document.createTextNode(part));
    }
    el.append(row);
  }
}
function bubble(label, text, type) {
  const box = document.createElement('div');
  box.className = 'bubble ' + type;
  const source = document.createElement('small');
  source.textContent = label;
  const content = document.createElement('p');
  renderMarkdown(content, text);
  box.append(source, content);
  $('messages').append(box);
  return box;
}
// 助手代填表单卡片：对话里留卡片入口，同时直接弹窗核对。
let rideFormDraftId = null;
function openRideForm(card) {
  const f = card.fields ?? {};
  rideFormDraftId = card.draftId ?? null;
  const form = $('rideForm');
  for (const name of ['originCode', 'destinationCode']) {
    form.elements[name].replaceChildren(...hangzhouDistricts.map(d => new Option(d.name, d.code)));
  }
  form.elements.role.value = f.role === 'passenger' ? 'passenger' : 'driver';
  form.elements.originCode.value = f.origin?.regionCode || hangzhouDistricts[2].code;
  form.elements.destinationCode.value = f.destination?.regionCode || hangzhouDistricts[2].code;
  form.elements.originText.value = f.origin?.addressText || '';
  form.elements.destinationText.value = f.destination?.addressText || '';
  form.elements.startsAt.value = f.startsAt ? new Date(f.startsAt - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 16) : '';
  form.elements.seatCount.value = f.seatCount || 3;
  form.elements.distanceKm.value = f.distanceMeters ? (f.distanceMeters / 1000) : '';
  form.elements.amount.value = f.amountCents != null ? (f.amountCents / 100).toFixed(2) : '';
  $('rideFormStatus').textContent = card.missing?.length ? '还缺：' + card.missing.join('、') + '，补齐后发布。' : '';
  syncRideFormRole();
  if (!$('rideFormCard').open) $('rideFormCard').showModal();
}
function syncRideFormRole() {
  const driver = $('rideForm').elements.role.value === 'driver';
  document.querySelectorAll('#rideForm [data-driver]').forEach(el => { el.hidden = !driver; });
}
$('rideForm').elements.role.onchange = syncRideFormRole;
$('rideFormCancel').onclick = () => $('rideFormCard').close();
$('rideForm').onsubmit = async event => {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  const startsAt = new Date(form.startsAt).getTime();
  const distanceMeters = Math.round(Number(form.distanceKm) * 1000);
  const payload = {
    role: form.role,
    origin: { regionCode: form.originCode, addressText: form.originText },
    destination: { regionCode: form.destinationCode, addressText: form.destinationText },
    startsAt, endsAt: startsAt + 3600000, seatCount: Number(form.seatCount),
    ...(form.role === 'driver' ? { distanceMeters: distanceMeters || null,
      amountCents: Math.round(Number(form.amount || 0) * 100) } : {}),
  };
  const status = $('rideFormStatus');
  $('rideFormPublish').disabled = true;
  status.textContent = '正在发布…';
  try {
    const draft = rideFormDraftId
      ? await stationRequest(settings, 'PUT', '/api/rides/trips/' + rideFormDraftId, payload)
      : await stationRequest(settings, 'POST', '/api/rides/trips', payload);
    rideFormDraftId = draft.id;
    const published = await stationRequest(settings, 'POST', '/api/rides/trips/' + draft.id + '/publish', {});
    $('rideFormCard').close();
    bubble('工作站', '**顺风车单已发布**\n' + (published.origin?.label || '') + ' → ' + (published.destination?.label || '')
      + '，等乘客邀请后选定。', 'remote');
    scrollMessages(); runSync(['ridesTrips']);
  } catch (error) {
    status.textContent = '发布失败：' + error.message;
  } finally { $('rideFormPublish').disabled = false; }
};
function attachFormCard(box, card) {
  const button = document.createElement('button');
  button.className = 'formCardButton';
  const f = card.fields ?? {};
  button.textContent = '顺风车表单：' + (f.origin?.districtLabel || '出发地') + ' → '
    + (f.destination?.districtLabel || '到达地') + '，点开核对发布';
  button.onclick = () => openRideForm(card);
  box.append(button);
  openRideForm(card);
}
// 对话记录恢复：链接工作站时从同步缓存渲染历史轮次（按工作站隔离，换站清屏重渲染）；
// 演示模式存本机。已渲染轮次去重，同步到新轮次只追加。
const renderedTurns = new Set();
let renderedStation = null;
function restoreChatHistory() {
  const station = stationConnected(settings) ? settings.station : '';
  if (renderedStation !== station) {
    renderedStation = station; renderedTurns.clear();
    $('messages').replaceChildren(); $('welcome').hidden = false;
  }
  let turns = [];
  if (station) {
    turns = cachedData(syncCache, 'chatHistory')?.turns || [];
  } else {
    try { turns = JSON.parse(localStorage.getItem('wifree.chat.demo')) || []; } catch { turns = []; }
  }
  let added = false;
  for (const turn of turns) {
    const id = turn.id || (turn.createdAt + ':' + turn.prompt);
    if (renderedTurns.has(id)) continue;
    renderedTurns.add(id); added = true;
    bubble('我', turn.prompt, 'outgoing');
    if (turn.output) {
      const { text, formCard } = parseReply(turn.output);
      const box = bubble(station ? '工作站 · ' + new URL(station).host : '演示回复 · 本机', text, station ? 'remote' : 'local');
      if (formCard?.type === 'ride-form') {
        const button = document.createElement('button');
        button.className = 'formCardButton';
        button.textContent = '顺风车表单，点开核对发布';
        button.onclick = () => openRideForm(formCard);
        box.append(button);
      }
    } else if (turn.error) bubble('工作站请求失败', turn.error, 'failed');
    else if (turn.status === 'running') bubble('工作站', '正在回复…', 'remote');
  }
  if (added) { $('welcome').hidden = true; scrollMessages(); }
}
function saveDemoTurn(prompt, reply) {
  try {
    const turns = JSON.parse(localStorage.getItem('wifree.chat.demo')) || [];
    turns.push({ id: 'demo-' + Date.now(), prompt, output: reply, createdAt: Date.now() });
    localStorage.setItem('wifree.chat.demo', JSON.stringify(turns.slice(-100)));
  } catch { /* 隐私模式 */ }
}
restoreChatHistory(); // 先用本地缓存恢复，同步完成后 runSync 再追加新轮次
$('message').oninput = resizeMessage;
$('message').onkeydown = event => {
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  if (!$('sendMessage').disabled) $('composer').requestSubmit();
};
$('composer').onsubmit = async event => {
  event.preventDefault();
  const message = $('message').value.trim();
  if (sending || !message) return;
  const stationSettings = settings; const station = stationConnected(settings) ? settings.station : '';
  sending = true;
  $('welcome').hidden = true;
  $('message').value = '';
  resizeMessage();
  bubble('我', message, 'outgoing');
  const pending = document.createElement('small');
  if (station) {
    pending.textContent = '正在等待工作站回复…';
    $('messages').append(pending);
  }
  scrollMessages();
  try {
    const { demo, reply } = await sendChat(stationSettings, message);
    const { text, formCard } = parseReply(reply);
    const box = bubble(demo ? '演示回复 · 本机' : '工作站 · ' + new URL(station).host, text, demo ? 'local' : 'remote');
    if (formCard?.type === 'ride-form') attachFormCard(box, formCard);
    if (demo) saveDemoTurn(message, reply);
    else {
      // 本轮已存工作站：同步对话记录+记忆；记忆提炼异步，10 秒后再拉一次。
      runSync(['chatHistory', 'memories']);
      setTimeout(() => runSync(['memories']), 10_000);
    }
  } catch (error) {
    bubble('工作站请求失败', error.message, 'failed');
  } finally {
    pending.remove();
    sending = false;
    $('sendMessage').disabled = !$('message').value.trim();
    scrollMessages();
  }
};

// 只有公开目录发起请求。下方两个演示池与目录搜索、加载结果互相独立。
let directoryRequest, pools = [];
function filterPools() {
  const query = $('poolSearch').value.trim().toLowerCase();
  const matches = pools.filter(pool => [pool.name, pool.region, pool.category]
    .some(field => typeof field === 'string' && field.toLowerCase().includes(query)));
  $('directoryStatus').textContent = !pools.length ? '目录暂无公开池。' : query
    ? '找到 ' + matches.length + ' 个公开池' : '已加载 ' + pools.length + ' 个公开池';
  $('poolList').replaceChildren(...matches.map(pool => {
    const entry = row('poolRow');
    entry.querySelector('strong').textContent = pool.name;
    const badge = entry.querySelector('.badge');
    badge.textContent = pool.alive === true ? '在线' : pool.alive === false ? '离线' : '状态未知';
    badge.classList.toggle('inactive', pool.alive !== true);
    entry.querySelector('small').textContent = [pool.region || '区域未提供', pool.category].filter(Boolean).join(' · ');
    entry.querySelector('p').textContent = pool.description || '';
    return entry;
  }));
}
async function refreshDirectory() {
  if (!directoryRequest) $('poolSearch').value = '';
  const request = loadPools(settings.directory);
  directoryRequest = request;
  const status = $('directoryStatus');
  const button = $('refreshDirectory');
  button.disabled = true;
  button.querySelector('span').textContent = '刷新';
  status.className = '';
  status.textContent = '正在读取公开池目录…';
  $('poolList').replaceChildren();
  $('filter').hidden = true;
  try {
    const result = await request;
    if (directoryRequest !== request) return;
    pools = result;
    $('filter').hidden = !pools.length;
    filterPools();
  } catch (error) {
    if (directoryRequest !== request) return;
    status.className = 'notice';
    status.textContent = '目录加载失败。' + error.message;
    button.querySelector('span').textContent = '重试';
  } finally {
    if (directoryRequest === request) button.disabled = false;
  }
}
$('poolSearch').oninput = filterPools;
$('refreshDirectory').onclick = refreshDirectory;

const shared = [
  [
    ['需求', '周末借一顶双人帐篷', '计划去露营，周日傍晚清洁后归还。', '西湖区 · 转塘附近'],
    ['能力', '帮邻居修理自行车', '可以补胎、调座椅和检查刹车，周六上午有空。', '西湖区 · 文三路一带'],
    ['商品', '手作桂花米糕', '当天蒸制，六块一盒，可约时间自提。', '西湖区 · 古荡附近'],
  ],
  [
    ['需求', '找人一起做社区地图', '想记录附近的无障碍通道，欢迎一起走访。', '滨江区 · 长河一带'],
    ['能力', '小批量 3D 打印', '可以帮忙检查模型，打印简单的原型零件。', '滨江区 · 浦沿附近'],
    ['商品', '榉木手机支架', '用工作室的余料打磨，适合放在书桌上。', '滨江区 · 西兴附近'],
  ],
];
const poolButtons = document.querySelectorAll('#myPools button');
function selectPool(index) {
  poolButtons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
  $('sharedItems').replaceChildren(...shared[index].map(([type, title, summary, area]) => {
    const entry = row('itemRow');
    entry.querySelector('.badge').textContent = type;
    entry.querySelector('strong').textContent = title;
    entry.querySelector('p').textContent = summary;
    entry.querySelector('small span').textContent = area;
    return entry;
  }));
}
poolButtons.forEach((button, index) => { button.onclick = () => selectPool(index); });
selectPool(0);
async function refreshMyPools() {
  if (!stationConnected(settings)) return;
  try {
    const data = cachedData(syncCache, 'pools') || await stationRequest(settings, 'GET', '/api/pools');
    const mine = Array.isArray(data?.pools) ? data.pools : [];
    if (!mine.length) return;
    $('myPools').replaceChildren(...mine.map(pool => {
      const button = document.createElement('button');
      button.textContent = (pool.name || pool.url || '池子') + (pool.id === data.currentPoolId ? ' · 当前' : '');
      button.setAttribute('aria-pressed', String(pool.id === data.currentPoolId));
      button.onclick = () => toast(pool.health?.ok === false ? '该池探活未通过' : '已加入该池');
      return button;
    }));
    const badge = document.querySelector('#pools .badge.demo');
    if (badge) { badge.textContent = '工作站'; badge.classList.remove('demo'); }
  } catch { /* 保持演示池，不打扰 */ }
}
refreshMyPools();

let returnPage = 'mine';
function showProfile() {
  detailOpen = false;
  $('profile').hidden = false;
  $('detail').hidden = true;
  syncBackTrap();
}
function openDetail(title, field, navId) {
  if (!(navId && current === 'mine')) returnPage = current;
  showPage('mine');
  activeNavId = navId || 'mine';
  syncNav();
  detailOpen = true;
  $('profile').hidden = true;
  $('detail').hidden = false;
  syncBackTrap();
  $('detailTitle').textContent = title;
  $('preferences').hidden = title !== '设置';
  const feature = ['视频', '对外主页', '记忆', '我的需求', '我的能力', '店铺管理', '展示页', '开发'].includes(title);
  $('placeholder').hidden = title === '设置' || feature;
  $('featureDetail').hidden = !feature;
  $('mine').scrollTop = 0;
  if (title === '设置') {
    $('station').value = settings.station || '';
    $('stationKey').value = settings.key || '';
    $('pairCode').value = '';
    $('pairStatus').hidden = true;
    $('directory').placeholder = defaultDirectory;
    $('directory').value = settings.directory;
    $('saveError').hidden = true;
    if (field) $(field).focus();
  }
  if (feature) loadFeature(title);
}
for (const button of document.querySelectorAll('[data-detail]')) {
  button.onclick = () => openDetail(button.dataset.detail);
}
for (const button of document.querySelectorAll('[data-settings]')) {
  button.onclick = () => openDetail('设置', button.dataset.settings);
}
function back() {
  showProfile();
  showPage(returnPage);
  if (returnPage === 'mine') { activeNavId = 'mine'; syncNav(); }
}
$('back').onclick = back;
async function stationJson(path, options = {}) {
  return stationRequest(settings, options.method || 'GET', path,
    options.body ? JSON.parse(options.body) : undefined, options.timeoutMs);
}
function featureLine(label, value) {
  const p = document.createElement('p'); p.textContent = `${label}：${value}`; return p;
}
async function loadFeature(title) {
  const demo = !stationConnected(settings);
  $('featureMode').hidden = !demo;
  $('featureMode').textContent = demo ? '演示' : '工作站';
  $('featureStatus').className = ''; $('featureStatus').textContent = demo ? '以下为本机演示数据' : '正在读取工作站…';
  $('retryFeature').hidden = true; $('featureContent').replaceChildren();
  try {
    if (title === '视频') {
      let videos, platforms;
      if (demo) { videos = demoVideos(); platforms = [{ name: '抖音', installed: true, connected: false }]; }
      else if (cachedData(syncCache, 'videos')) { videos = cachedData(syncCache, 'videos'); platforms = cachedData(syncCache, 'videoPlatforms') || []; }
      else [videos, platforms] = await Promise.all([stationJson('/api/videos'), stationJson('/api/videos/platforms')]);
      const rows = normalizeVideos(videos);
      $('featureStatus').textContent = demo ? '以下为本机演示数据' : platformConnection(platforms);
      const content = document.createDocumentFragment();
      if (!rows.length) content.append(featureLine('视频', '暂无视频'));
      for (const video of rows) {
        const card = document.createElement('article'); card.className = 'entry';
        const heading = document.createElement('strong'); heading.textContent = video.title;
        card.append(heading, featureLine('状态', video.status), featureLine('平台发布状态', video.platformStatus)); content.append(card);
      }
      content.append(featureLine('抖音连接', demo ? '演示 · 未连接（可去工作站网页扫码连接）' : platformConnection(platforms)));
      const hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = '暂不支持在 App 内发布视频。请前往工作站网页管理视频或扫码连接抖音。'; content.append(hint);
      $('featureContent').replaceChildren(content);
    } else if (title !== '对外主页') {
      renderCachedDetail(title, demo);
    } else {
      const home = demo ? demoPublicHome() : normalizePublicHome(cachedData(syncCache, 'publicPage') || await stationJson('/api/public-page/settings'));
      $('featureStatus').textContent = demo ? '以下为本机演示数据' : '';
      const content = document.createDocumentFragment();
      content.append(featureLine('开启状态', home.enabled ? '已开启' : '默认关闭'));
      content.append(featureLine('Slug', home.slug), featureLine('可见性', home.visibility), featureLine('Agent 档位', home.agentTier));
      const hint = document.createElement('p'); hint.className = 'hint'; hint.textContent = '公开主页默认关闭。如需开启，请前往工作站网页设置。展示地区只到区级。'; content.append(hint);
      $('featureContent').replaceChildren(content);
    }
  } catch (error) {
    $('featureStatus').className = 'notice'; $('featureStatus').textContent = '读取失败。' + error.message;
    $('retryFeature').hidden = false;
  }
}
const detailSources = {
  '记忆': ['memories', d => (d?.results || []).map(m => [m.content, [m.category, m.status].filter(Boolean).join(' · '), m.id])],
  '我的需求': ['needs', d => (Array.isArray(d) ? d : []).map(i => [i.title, i.details?.summary || i.status || ''])],
  '我的能力': ['skills', d => (Array.isArray(d) ? d : []).map(i => [i.title, i.details?.summary || i.status || ''])],
  '店铺管理': ['shopOrders', d => (Array.isArray(d) ? d : []).map(o => [`订单 ${String(o.id || '').slice(0, 8)}`, `${o.status || ''} · ${o.customer?.name || ''}`])],
  '展示页': ['showcase', d => d ? [[d.displayName || '展示页', `需求 ${d.counts?.needs ?? 0} · 能力 ${d.counts?.skills ?? 0} · 商品 ${d.counts?.products ?? 0}`]] : []],
  '开发': ['devPages', d => (Array.isArray(d) ? d : d?.pages || []).map(p => [p.title || p.name || p.id, p.status || ''])],
};
function renderCachedDetail(title, demo) {
  const [key, pick] = detailSources[title] || [];
  const data = demo ? null : cachedData(syncCache, key);
  const rows = data ? pick(data) : [];
  $('featureStatus').textContent = demo ? '链接工作站后同步显示' : rows.length
    ? `${formatSyncTime(syncCache.sources[key]?.at)}${navigator.onLine ? '' : ' · 离线缓存'}` : '暂无数据，点立即同步拉取';
  const content = document.createDocumentFragment();
  if (title === '店铺管理' && !demo) {
    const shop = cachedData(syncCache, 'shop');
    if (shop) content.append(featureLine('店铺', `${shop.name || ''} · ${shop.enabled ? '营业中' : '已打烊'} · 商品 ${(cachedData(syncCache, 'products') || []).length} 件`));
  }
  for (const [head, sub, id] of rows) {
    const card = document.createElement('article'); card.className = 'entry';
    const h = document.createElement('strong'); h.textContent = head || '（无标题）';
    card.append(h); if (sub) card.append(featureLine('详情', sub));
    if (title === '记忆' && id && !demo) {
      const del = document.createElement('button'); del.className = 'secondary'; del.textContent = '删除这条记忆';
      del.onclick = async () => {
        if (!confirm('删除这条记忆？将同步回工作站。')) return;
        try { await stationRequest(settings, 'DELETE', '/api/memories/' + id); await runSync(['memories']); loadFeature('记忆'); }
        catch (error) { toast('删除失败：' + error.message); }
      };
      card.append(del);
    }
    content.append(card);
  }
  if (title === '记忆' && !demo) {
    const input = document.createElement('input'); input.placeholder = '新增一条记忆，写回工作站'; input.style.width = '100%';
    const add = document.createElement('button'); add.className = 'primary'; add.textContent = '添加记忆';
    add.onclick = async () => {
      const contentText = input.value.trim(); if (!contentText) return;
      try { await stationRequest(settings, 'POST', '/api/memories', { content: contentText, source: 'owner' }); await runSync(['memories']); loadFeature('记忆'); }
      catch (error) { toast('添加失败：' + error.message); }
    };
    content.append(input, add);
  }
  $('featureContent').replaceChildren(content);
}
$('retryFeature').onclick = () => loadFeature($('detailTitle').textContent);

// 出行场景角色：人是主体、功能多面，乘客/司机只是出行场景里的临时角色。
// 这里存的只是出行页默认视图偏好（先看找车还是发布行程），不定义用户身份/模式，
// 不进首页问候、导航与称呼。第一次点出行时选视图，改视图在「我的 → 出行默认视图」。
let rideRole = 'passenger';
let rideService = 'carpool';
let entryRoleChosen = false;
try {
  rideRole = localStorage.getItem('wifree.rides.role') === 'driver' ? 'driver' : 'passenger';
  rideService = localStorage.getItem('wifree.rides.service') === 'pro' ? 'pro' : 'carpool';
  entryRoleChosen = localStorage.getItem('wifree.entry.roleChosen') === '1';
} catch { /* 隐私模式 */ }
function applyRideRole() {
  $('serviceCarpool').classList.toggle('active', rideService === 'carpool');
  $('servicePro').classList.toggle('active', rideService === 'pro');
  $('proPanel').hidden = rideService !== 'pro';
  $('passengerPanel').hidden = rideService !== 'carpool' || rideRole !== 'passenger';
  $('driverPanel').hidden = rideService !== 'carpool' || rideRole !== 'driver';
  $('proTitle').textContent = '专业打车';
  $('proText').textContent = rideRole === 'driver'
    ? '专业打车另需网约车驾驶员证+车辆运输证，且平台需经营资质（企业法人）；先在「我的→司机信息」录入证件。'
    : '需平台营运资质运营，暂未开放叫车。';
  // 乘客/司机只是出行功能内的身份，不定义用户本人：首页问候保持中性（见 renderGreeting）。
  const driver = rideRole === 'driver';
  $('roleBadge').textContent = driver ? '发布行程' : '找车';
  $('roleCardHint').textContent = driver
    ? '打开出行先看发布行程、接单。' : '打开出行先看找车、发布需求。';
  $('mineRoleToggle').textContent = driver ? '改看找车' : '改看发布行程';
  const ridesNav = document.querySelector('[data-nav-id="rides"]');
  if (ridesNav) ridesNav.setAttribute('aria-label', '出行');
  try {
    localStorage.setItem('wifree.rides.role', rideRole);
    localStorage.setItem('wifree.rides.service', rideService);
  } catch { /* 隐私模式 */ }
}
function chooseEntryRole(role) {
  rideRole = role === 'driver' ? 'driver' : 'passenger';
  entryRoleChosen = true;
  try { localStorage.setItem('wifree.entry.roleChosen', '1'); } catch { /* 隐私模式 */ }
  applyRideRole();
  if ($('entryRole').open) $('entryRole').close();
  toast(rideRole === 'driver' ? '出行默认视图：发布行程' : '出行默认视图：找车');
}
$('mineRoleToggle').onclick = () => chooseEntryRole(rideRole === 'driver' ? 'passenger' : 'driver');
$('entryPassenger').onclick = () => chooseEntryRole('passenger');
$('entryDriver').onclick = () => chooseEntryRole('driver');
$('entrySkip').onclick = () => chooseEntryRole('passenger');
$('serviceCarpool').onclick = () => { rideService = 'carpool'; applyRideRole(); };
$('servicePro').onclick = () => { rideService = 'pro'; applyRideRole(); };
applyRideRole();
// 不在打开 App 时弹身份选择：等第一次点击「出行」时再选（见 showPage），选过后不再弹。


// 起终点具体地址：默认出发地=当前位置（定位+逆地理），可搜索 POI / 地图选点 / 手动改区县。
// 精确地址只随草稿存个人端，池摘要仍只到区县。
const endpointState = new Map(); // "formId:from|to" -> {addressText, lat, lng, crs, source}
let originManual = false;
let originLocated = false;
function endpointKey(formId, field) { return formId + ':' + field; }
function setEndpoint(formId, field, value) {
  endpointState.set(endpointKey(formId, field), value);
  const form = $(formId);
  const select = form?.querySelector(`select[name="${field}"]`);
  if (select && value?.districtCode) select.value = value.districtCode;
  const input = form?.querySelector(`input[data-endpoint="${field}"]`);
  if (input && value?.addressText) input.value = value.addressText;
}
function endpointPayload(formId, field, districtCode) {
  const point = endpointState.get(endpointKey(formId, field));
  if (!point?.addressText && point?.lat == null) return { regionCode: districtCode };
  return { regionCode: districtCode, addressText: point.addressText || '',
    ...(point.lat != null ? { lat: point.lat, lng: point.lng, crs: point.crs || 'wgs84' } : {}) };
}
function applyOriginToForms(value) {
  for (const formId of ['rideSearch', 'rideRequestForm', 'ridePublishForm', 'requestSearch']) {
    setEndpoint(formId, 'from', value);
  }
  $('originStatus').textContent = originLabel({ district: districtByCode(value.districtCode),
    address: value.addressText, source: value.source });
}
async function locateOrigin() {
  $('originStatus').textContent = '正在定位当前位置…';
  if (!window.isSecureContext || !navigator.geolocation) {
    $('originStatus').textContent = '定位不可用（需 HTTPS 并允许定位），请手动选择出发区县或搜索地址。';
    return;
  }
  navigator.geolocation.getCurrentPosition(async ({ coords }) => {
    const { latitude: lat, longitude: lng } = coords;
    let district = nearestDistrict(lat, lng);
    let address = '';
    try {
      const result = await reverseGeocode(lat, lng);
      address = result.address;
      district = districtFromComponent(result.component) || district;
    } catch { /* 无逆地理时就近区县兜底 */ }
    originLocated = true;
    if (!originManual) {
      applyOriginToForms({ districtCode: district?.code, addressText: address, lat, lng, crs: 'wgs84', source: 'gps' });
    }
  }, () => {
    $('originStatus').textContent = '定位失败，请手动选择出发区县，或搜索具体地址。';
  }, { enableHighAccuracy: true, timeout: 10000, maximumAge: 60000 });
}
$('relocate').onclick = () => { originManual = false; locateOrigin(); };

// 给每个起终点下拉加具体地址搜索 + 地图选点
let mapPickTarget = null;
let mapPickValue = null;
async function openMapPick(formId, field) {
  mapPickTarget = { formId, field };
  mapPickValue = null;
  $('mapPickConfirm').disabled = true;
  $('mapPickStatus').textContent = '正在加载地图…';
  $('mapPick').showModal();
  try {
    const sdk = await loadAmap();
    const canvas = $('mapPickCanvas');
    canvas.replaceChildren();
    const map = new sdk.Map(canvas, { zoom: 15, center: [120.155, 30.26] });
    $('mapPickStatus').textContent = '正在定位当前位置…点地图选择具体地址。';
    // 默认定位到自己当前位置：中心+「我」标记，定位失败留在杭州中心手动选。
    if (window.isSecureContext && navigator.geolocation) {
      navigator.geolocation.getCurrentPosition(({ coords }) => {
        const point = wgs84ToGcj02(coords.latitude, coords.longitude);
        map.setZoomAndCenter(16, [point.lng, point.lat]);
        const content = document.createElement('span');
        content.className = 'marker'; content.style.background = '#007869'; content.textContent = '我';
        map.add(new sdk.Marker({ position: [point.lng, point.lat], content, anchor: 'center' }));
        $('mapPickStatus').textContent = '已定位到当前位置，点地图选择具体地址。';
      }, () => { $('mapPickStatus').textContent = '定位失败（请允许定位权限），点地图选择具体地址。'; },
      { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 });
    } else {
      $('mapPickStatus').textContent = '定位需 HTTPS 并允许权限，点地图选择具体地址。';
    }
    let pickMarker = null;
    map.on('click', async event => {
      const { lng, lat } = event.lnglat;
      if (pickMarker) map.remove(pickMarker);
      pickMarker = new sdk.Marker({ position: [lng, lat] });
      map.add(pickMarker);
      $('mapPickStatus').textContent = '正在解析地址…';
      try {
        const info = await reverseGeocodeGcj(lat, lng);
        const district = districtFromComponent(info.component) || nearestDistrict(lat, lng);
        mapPickValue = { districtCode: district?.code, addressText: info.address || '', lat, lng, crs: 'gcj02', source: 'map' };
        $('mapPickStatus').textContent = mapPickValue.addressText || '已选点';
        $('mapPickConfirm').disabled = !district;
        if (!district) $('mapPickStatus').textContent += '（不在杭州试点区县内，请重选）';
      } catch { $('mapPickStatus').textContent = '地址解析失败，请换个位置点选。'; }
    });
  } catch { $('mapPickStatus').textContent = '地图加载失败，请改用地址搜索或手动选区县。'; }
}
$('mapPickConfirm').onclick = event => {
  if (!mapPickTarget || !mapPickValue) return;
  event.preventDefault();
  if (mapPickTarget.field === 'from') originManual = true;
  setEndpoint(mapPickTarget.formId, mapPickTarget.field, mapPickValue);
  if (mapPickTarget.field === 'from') {
    $('originStatus').textContent = originLabel({ district: districtByCode(mapPickValue.districtCode),
      address: mapPickValue.addressText, source: 'manual' });
  }
  $('mapPick').close();
};
for (const formId of ['rideSearch', 'rideRequestForm', 'ridePublishForm', 'requestSearch']) {
  const form = $(formId);
  if (!form) continue;
  for (const field of ['from', 'to']) {
    const select = form.querySelector(`select[name="${field}"]`);
    if (!select) continue;
    const picker = document.createElement('div');
    picker.className = 'endpointPicker';
    picker.innerHTML = `<div class="row"><input type="search" data-endpoint="${field}" placeholder="${field === 'from' ? '出发具体地址（搜索地点）' : '到达具体地址（搜索地点）'}" autocomplete="off"><button type="button" class="secondary">地图选点</button></div><div class="poiResults" hidden></div>`;
    select.closest('label')?.after(picker);
    const input = picker.querySelector('input');
    const results = picker.querySelector('.poiResults');
    picker.querySelector('button').onclick = () => openMapPick(formId, field);
    select.addEventListener('change', () => {
      if (field === 'from') {
        originManual = true;
        const district = districtByCode(select.value);
        $('originStatus').textContent = district
          ? originLabel({ district, address: '', source: 'manual' }) : '出发地：杭州全市（手动）';
      }
      const point = endpointState.get(endpointKey(formId, field));
      if (point) endpointState.set(endpointKey(formId, field), { ...point, districtCode: select.value });
    });
    let timer;
    input.addEventListener('input', () => {
      clearTimeout(timer);
      const keyword = input.value.trim();
      if (keyword.length < 2) { results.hidden = true; return; }
      timer = setTimeout(async () => {
        try {
          const pois = await searchPoi(keyword);
          results.replaceChildren(...pois.map(poi => {
            const button = document.createElement('button');
            button.type = 'button';
            button.innerHTML = '';
            const strong = document.createElement('strong'); strong.textContent = poi.name;
            const small = document.createElement('small'); small.textContent = poi.address;
            button.append(strong, small);
            button.onclick = () => {
              const district = hangzhouDistricts.find(d => d.name === poi.districtName) || nearestDistrict(poi.lat, poi.lng);
              if (field === 'from') originManual = true;
              setEndpoint(formId, field, { districtCode: district?.code, addressText: poi.name + '（' + poi.address + '）',
                lat: poi.lat, lng: poi.lng, crs: 'gcj02', source: 'poi' });
              results.hidden = true;
              if (field === 'from') $('originStatus').textContent = originLabel({ district, address: poi.name, source: 'manual' });
            };
            return button;
          }));
          results.hidden = !pois.length;
          if (!pois.length) results.textContent = '没搜到，换个关键词或地图选点。';
        } catch { results.hidden = false; results.textContent = '地址搜索不可用，请手动选区县或地图选点。'; }
      }, 350);
    });
  }
}

function renderRideResults(rides, demo) {
  $('ridesMode').hidden = !demo; $('ridesMode').textContent = '演示'; $('ridesStatus').textContent = demo ? '以下行程为演示数据' : `找到 ${rides.length} 条行程`;
  $('rideResults').replaceChildren(...rides.map(ride => {
    const card = $('rideRow').content.firstElementChild.cloneNode(true);
    card.querySelector('strong').textContent = `${ride.from} → ${ride.to}`;
    const badge = card.querySelector('.badge'); badge.textContent = demo ? '演示' : '工作站'; badge.classList.toggle('demo', demo);
    card.querySelector('p').textContent = `${ride.departureAt} · ${ride.seats} 个座位 · 一口价 ¥${ride.amount}`;
    card.querySelector('small').textContent = demo ? '演示行程，不可报名' : '';
    card.querySelector('button').onclick = () => { $('code').scrollIntoView({ behavior: 'smooth', block: 'center' }); $('code').focus({ preventScroll: true }); $('ridesStatus').textContent = '选定行程后，可创建房间并把 6 位加入码发给同行人共享位置。精确上下车点请选定后交换，不进入池摘要。'; };
    return card;
  }));
}
async function searchRides(values = {}) {
  $('retryRides').hidden = true;
  if (!stationConnected(settings)) { renderRideResults(demoRides(), true); return; }
  $('ridesStatus').className = ''; $('ridesStatus').textContent = '正在搜索工作站行程…'; $('rideResults').replaceChildren();
  try {
    const rides = normalizeRides(await stationJson('/api/rides/search', { method: 'POST', body: JSON.stringify({ origin: values.from || undefined, destination: values.to || undefined, seatCount: Number(values.seats || 1) }) }));
    renderRideResults(rides, false);
  } catch (error) { $('ridesStatus').className = 'notice'; $('ridesStatus').textContent = '行程搜索失败。' + error.message; $('retryRides').hidden = false; }
}
$('rideSearch').onsubmit = event => { event.preventDefault(); searchRides(Object.fromEntries(new FormData(event.currentTarget))); };
$('retryRides').onclick = () => searchRides(Object.fromEntries(new FormData($('rideSearch'))));
searchRides();

async function submitRideDraft(payload, statusEl, demoText, okText) {
  if (!stationConnected(settings)) { statusEl.className = 'notice good'; statusEl.textContent = demoText; return false; }
  statusEl.className = ''; statusEl.textContent = '正在提交…';
  try {
    await stationJson('/api/rides/trips', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    statusEl.className = 'notice good'; statusEl.textContent = okText; return true;
  } catch (error) { statusEl.className = 'notice'; statusEl.textContent = '提交失败。' + error.message; return false; }
}
$('rideRequestForm').onsubmit = async event => {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  const startsAt = new Date(form.departureAt).getTime();
  await submitRideDraft({
    role: 'passenger', origin: endpointPayload('rideRequestForm', 'from', form.from), destination: endpointPayload('rideRequestForm', 'to', form.to),
    startsAt, endsAt: startsAt + 3600000, seatCount: Number(form.seats),
  }, $('rideRequestStatus'), '演示模式：仅本地提示，需求未发布。', '需求已提交到工作站，去「我的需求」预览发布到池子。');
};
$('ridePublishForm').onsubmit = async event => {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  const error = validateHangzhouRide(form);
  if (error) { $('ridePublishStatus').className = 'notice'; $('ridePublishStatus').textContent = error; return; }
  const startsAt = new Date(form.departureAt).getTime();
  const distanceMeters = Math.round(Number(form.distanceKm) * 1000);
  await submitRideDraft({
    role: 'driver', origin: endpointPayload('ridePublishForm', 'from', form.from), destination: endpointPayload('ridePublishForm', 'to', form.to),
    startsAt, endsAt: startsAt + 3600000, seatCount: Number(form.seats), distanceMeters: distanceMeters || null,
    amountCents: Math.round(Number(form.amount || 0) * 100),
  }, $('ridePublishStatus'), '演示模式：仅本地提示，行程未发布。', '行程已提交到工作站，去「我的行程」预览发布到池子。');
};
$('requestSearch').onsubmit = async event => {
  event.preventDefault();
  const form = Object.fromEntries(new FormData(event.currentTarget));
  if (!stationConnected(settings)) { $('requestStatus').className = 'notice'; $('requestStatus').textContent = '演示模式：链接工作站后可搜索乘客需求接单。'; return; }
  $('requestStatus').className = ''; $('requestStatus').textContent = '正在搜索乘客需求…'; $('requestResults').replaceChildren();
  try {
    const result = await stationJson('/api/rides/requests/search', { method: 'POST', body: JSON.stringify({ origin: form.from || undefined, destination: form.to || undefined, seatCount: 6 }) });
    const items = result.items ?? [];
    $('requestStatus').textContent = `找到 ${items.length} 条乘客需求`;
    $('requestResults').replaceChildren(...items.map(item => {
      const card = $('rideRow').content.firstElementChild.cloneNode(true);
      card.querySelector('strong').textContent = `${item.origin} → ${item.destination}`;
      const badge = card.querySelector('.badge'); badge.textContent = '乘客需求'; badge.classList.remove('demo');
      card.querySelector('p').textContent = `${new Date(item.startsAt).toLocaleString('zh-CN')} · ${item.seatCount} 人同行`;
      card.querySelector('small').textContent = '整组一口价，选定后交换精确上下车点。';
      const button = card.querySelector('button'); button.textContent = '邀请接单';
      button.onclick = async () => {
        button.disabled = true;
        try {
          await stationJson('/api/rides/requests/invites', { method: 'POST', body: JSON.stringify({ poolId: result.poolId, publicationId: item.publicationId, seatCount: 6, origin: form.from || undefined, destination: form.to || undefined }) });
          button.textContent = '已邀请接单';
        } catch (err) { button.disabled = false; $('requestStatus').className = 'notice'; $('requestStatus').textContent = '邀请失败。' + err.message; }
      };
      return card;
    }));
  } catch (error) { $('requestStatus').className = 'notice'; $('requestStatus').textContent = '搜索失败。' + error.message; }
};
// 扫码配对：BarcodeDetector + getUserMedia；不支持/失败时手动输配对码。
let scanStream = null;
function pairStatus(text, ok = false) {
  const el = $('pairStatus');
  el.textContent = text; el.hidden = !text;
  el.className = 'notice' + (ok ? ' good' : '');
}
function stopScan() {
  scanStream?.getTracks().forEach((track) => track.stop());
  scanStream = null;
  $('scanBox').hidden = true;
  syncBackTrap();
}
async function applyPairing(station, code) {
  pairStatus('正在配对…', true);
  const { station: pairedStation, token } = await redeemPairing(station, code);
  const next = settingsFor(pairedStation, $('directory').value, token);
  localStorage.setItem(settingsKey, JSON.stringify(next));
  if (settings.station !== next.station || settings.key !== next.key) shop.reset();
  settings = next;
  $('station').value = next.station;
  $('stationKey').value = token;
  $('pairCode').value = '';
  chatMode(); syncCache = loadSyncCache(localStorage, settings.station); renderSync(); runSync(); refreshMyPools(); searchRides();
  pairStatus('配对成功，已对应你的工作站。', true);
  toast('配对成功');
}
function showManualPairing(message) {
  pairStatus(message + ' 请在下方手动输入工作站网址和 10 位配对码，再点「用配对码连接」。');
  const code = $('pairCode');
  code.scrollIntoView({ behavior: 'smooth', block: 'center' });
  code.focus();
  $('redeemPair').classList.add('primary');
}
$('redeemPair').onclick = async () => {
  try { await applyPairing($('station').value, $('pairCode').value); }
  catch (error) { pairStatus(error.message); }
};
$('scanStop').onclick = stopScan;

// APK 壳内点扫码先弹系统相机权限框；浏览器无此桥时直接走 getUserMedia 自带授权。
function ensureCameraPermission() {
  if (!window.WiFreeNative?.requestCameraPermission) return Promise.resolve(true);
  return new Promise((resolve) => {
    const timer = setTimeout(() => { cleanup(); resolve(true); }, 30000);
    function cleanup() { clearTimeout(timer); window.removeEventListener('wifree-camera-permission', onResult); }
    function onResult(event) { cleanup(); resolve(Boolean(event.detail?.granted)); }
    window.addEventListener('wifree-camera-permission', onResult);
    window.WiFreeNative.requestCameraPermission();
  });
}
$('scanPair').onclick = async () => {
  if (!('BarcodeDetector' in window) || !navigator.mediaDevices?.getUserMedia) {
    showManualPairing('这台设备不支持扫码。');
    return;
  }
  if (!(await ensureCameraPermission())) {
    showManualPairing('相机权限未授予。已弹出系统权限申请；若被拒绝，请在系统设置里允许 WiFree 使用相机后重试，或不用扫码：');
    return;
  }
  try {
    scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });
    $('scanBox').hidden = false;
    syncBackTrap();
    const video = $('scanVideo');
    video.srcObject = scanStream;
    await video.play();
    const detector = new BarcodeDetector({ formats: ['qr_code'] });
    const deadline = Date.now() + 60_000;
    while (scanStream && Date.now() < deadline) {
      const codes = await detector.detect(video).catch(() => []);
      if (codes.length) {
        const { station, code } = parsePairingPayload(codes[0].rawValue);
        stopScan();
        await applyPairing(station, code);
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
    stopScan();
    showManualPairing('没有扫到二维码，可以重试扫码。');
  } catch (error) {
    stopScan();
    const denied = error?.name === 'NotAllowedError' || /permission denied|notallowed/i.test(error?.message || '');
    showManualPairing(denied
      ? '相机权限被拒绝（permission denied）。请在系统设置里允许 WiFree 使用相机后重试，或不用扫码：'
      : '无法打开相机' + (error?.message ? '（' + error.message + '）' : '') + '。');
  }
};
$('preferences').onsubmit = event => {
  event.preventDefault();
  let next;
  try {
    next = settingsFor($('station').value, $('directory').value, $('stationKey').value);
    localStorage.setItem(settingsKey, JSON.stringify(next));
  } catch (error) {
    $('saveError').textContent = next ? '浏览器无法保存设置，请检查本地存储权限。' : error.message;
    $('saveError').hidden = false;
    return;
  }
  if (settings.station !== next.station || settings.key !== next.key) shop.reset();
  if (settings.directory !== next.directory) directoryRequest = undefined;
  settings = next;
  chatMode();
  syncCache = loadSyncCache(localStorage, settings.station); renderSync(); runSync();
  refreshMyPools();
  searchRides();
  back();
  toast('设置已保存');
};

if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js?v=23', { updateViaCache: 'none' }).catch(() => toast('离线页面不可用，联网时仍可使用。'));
}

// 司机信息：拍照上传自动识别填充（工作站视觉模型优先、本地 OCR 兜底），核对后保存。
const qualStateLabel = { missing: '未提交', pending: '待审核', approved: '已通过', rejected: '已驳回', expired: '已过期' };
const qualImages = {};
async function loadQualification() {
  if (!stationConnected(settings)) return;
  try {
    const data = await stationJson('/api/rides/qualification');
    const qualText = (data.proReady ? '专业打车个人证件已通过（平台资质另计）。' : data.carpoolReady ? '顺风车资质已通过。' : '顺风车尚未通过，缺：' + (data.missingCarpool ?? data.missing).join('、') + '，请在此录入。')
      + (!data.proReady ? ' 专业另缺：' + (data.missingPro ?? []).join('、') + '。' : '');
    $('qualStatus').textContent = qualText;
    $('mineQualStatus').textContent = qualText;
    $('driverQualHint').textContent = qualText;
    const form = $('qualForm');
    for (const key of ['plate', 'model', 'color', 'seats']) if (data.vehicle?.[key]) form.elements[key].value = data.vehicle[key];
    for (const doc of data.docs) {
      const badge = document.querySelector(`[data-qual-badge="${doc.id}"]`);
      if (badge) { badge.textContent = qualStateLabel[doc.state]; badge.dataset.state = doc.state; }
      const card = document.querySelector(`.qualCard[data-doc="${doc.id}"]`);
      if (card) card.dataset.state = doc.state;
      if (doc.name && form.elements[doc.id + '-name']) form.elements[doc.id + '-name'].value = doc.name;
      if (doc.issuer) form.elements[doc.id + '-issuer'].value = doc.issuer;
      if (doc.validUntil) form.elements[doc.id + '-validUntil'].value = new Date(doc.validUntil).toISOString().slice(0, 10);
      if (doc.numberMasked) form.elements[doc.id + '-number'].placeholder = '已存 ' + doc.numberMasked;
      if (doc.hasImage) {
        const empty = document.querySelector(`[data-qual-slot="${doc.id}"] .qualSlotEmpty strong`);
        if (empty) empty.textContent = '已上传，点此更换并重新识别';
      }
    }
  } catch (error) { $('qualStatus').textContent = '资质读取失败。' + error.message; }
}
function compressQualImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      canvas.getContext('2d').drawImage(img, 0, 0, canvas.width, canvas.height);
      let dataUrl = canvas.toDataURL('image/jpeg', 0.8);
      if (dataUrl.length > 900_000) dataUrl = canvas.toDataURL('image/jpeg', 0.6);
      resolve(dataUrl);
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('图片读取失败，请换一张。')); };
    img.src = url;
  });
}
async function recognizeQualDoc(docId, file) {
  const slot = document.querySelector(`[data-qual-slot="${docId}"]`);
  const note = document.querySelector(`[data-qual-note="${docId}"]`);
  const busy = slot.querySelector('.qualBusy');
  const form = $('qualForm');
  try {
    const image = await compressQualImage(file);
    qualImages[docId] = image;
    const preview = slot.querySelector('img');
    preview.src = image; preview.hidden = false;
    slot.querySelector('.qualSlotEmpty').hidden = true;
    if (!stationConnected(settings)) {
      note.hidden = false;
      note.textContent = '图片已保留。先在「我的→设置」链接工作站，才能自动识别；也可手动填写后提交。';
      return;
    }
    busy.hidden = false;
    note.hidden = false; note.textContent = '正在识别…';
    const result = await stationJson('/api/rides/qualification/recognize', {
      method: 'POST', timeoutMs: 60_000, body: JSON.stringify({ docId, image }) });
    const f = result.fields ?? {};
    for (const key of ['name', 'number', 'issuer', 'validUntil']) {
      if (f[key]) form.elements[docId + '-' + key].value = f[key];
    }
    for (const key of ['plate', 'model', 'color', 'seats']) {
      if (f[key]) form.elements[key].value = f[key];
    }
    note.textContent = result.note;
    if (result.recognized) toast('已识别填充，请核对后保存');
  } catch (error) {
    note.hidden = false;
    note.textContent = '识别失败：' + error.message + ' 图片已保留，可手动填写。';
  } finally { busy.hidden = true; }
}
document.querySelectorAll('.qualCard[data-doc] input[type="file"]').forEach((input) => {
  input.addEventListener('change', () => {
    const docId = input.closest('.qualCard').dataset.doc;
    if (input.files?.[0]) void recognizeQualDoc(docId, input.files[0]);
  });
});
$('qualForm').onsubmit = async event => {
  event.preventDefault();
  if (!stationConnected(settings)) { $('qualStatus').textContent = '请先在「我的→设置」链接工作站再提交资质。'; return; }
  const form = new FormData(event.currentTarget);
  try {
    const docs = {};
    for (const id of ['driverLicense', 'vehicleLicense', 'insurance', 'idCard', 'professionalDriverCert', 'vehicleTransportCert']) {
      const entry = { name: form.get(id + '-name') || undefined, number: form.get(id + '-number') || undefined,
        issuer: form.get(id + '-issuer') || undefined,
        validUntil: form.get(id + '-validUntil') || undefined,
        ...(qualImages[id] ? { image: qualImages[id] } : {}) };
      if (Object.values(entry).some(Boolean)) docs[id] = entry;
    }
    await stationJson('/api/rides/qualification', { method: 'PUT', body: JSON.stringify({
      vehicle: { plate: form.get('plate'), model: form.get('model'), color: form.get('color'), seats: Number(form.get('seats')) }, docs }) });
    $('qualStatus').textContent = '资质已提交，等待审核。';
    toast('资质已提交');
    loadQualification();
  } catch (error) { $('qualStatus').textContent = '提交失败。' + error.message; }
};
function openQualification() {
  chooseEntryRole('driver'); rideService = 'carpool'; applyRideRole();
  showPage('rides');
  $('qualPanel').open = true;
  $('qualPanel').scrollIntoView({ behavior: 'smooth', block: 'start' });
  loadQualification();
}
$('mineQualEntry').onclick = openQualification;
$('driverQualEntry').onclick = openQualification;
loadQualification();
