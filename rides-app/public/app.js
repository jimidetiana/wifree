import { distanceMeters } from './geo.js?v=14';
import { createMapView } from './map.js?v=14';
import { phoneIssue, watchLocation } from './location.js?v=14';

const $ = id => document.getElementById(id);
let map;
const modes = [...document.querySelectorAll('[name=source]')];
const issue = phoneIssue();
if (issue) {
  $('geoHint').textContent = issue;
  $('geoHint').hidden = false;
  modes[1].checked = true;
}
let room, tracking, entering = false;
let tracks = [[], []];

// 页签只控制地图绘制，不影响房间连接、定位授权和轨迹采集。
export function setRidesVisible(visible) {
  if (!visible) return map?.hide();
  map ??= createMapView($('map'), $('mapNote'));
  if (room) {
    map.update(tracks);
    map.show();
  }
}

function notice(message = '', good = false) {
  $('notice').textContent = message;
  $('notice').hidden = !message;
  $('notice').classList.toggle('good', good);
  if (message && !good) $('notice').scrollIntoView({ block: 'nearest' });
}

async function api(path, body, options = {}) {
  let res;
  try {
    res = await fetch(path, {
      method: body ? 'POST' : 'GET', body: JSON.stringify(body), cache: 'no-store',
      headers: { 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(9000), ...options,
    });
  } catch { throw new Error('无法连接服务，请检查网络后重试。'); }
  const data = await res.json();
  if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
  return data;
}

function coordinates(point) {
  return point.lat.toFixed(6) + ', ' + point.lng.toFixed(6);
}

function time(point) {
  return new Date(point.capturedAt).toTimeString().slice(0, 8);
}

function precision(point) {
  return '±' + Math.round(point.accuracyMeters) + ' 米' + (point.accuracyMeters > 100 ? ' · 精度低' : '');
}

function updateTracks(mine, peer) {
  if (!mine && !peer) tracks = [[], []];
  [mine, peer].forEach((point, i) => {
    const points = tracks[i];
    if (!point || point.capturedAt === points.at(-1)?.capturedAt) return;
    points.push(point);
    if (points.length > 60) points.shift();
  });
  map?.update(tracks);
  const rows = tracks.flatMap((list, i) => list.map(point => ({ point, i })))
    .sort((a, b) => b.point.capturedAt - a.point.capturedAt).slice(0, 20);
  $('track').replaceChildren(...rows.map(({ point, i }) => {
    const item = document.createElement('li');
    item.className = i ? 'peer' : 'me';
    for (const value of [i ? '对方' : '我', point.simulated ? '模拟' : '手机', coordinates(point), precision(point), time(point)]) {
      const span = document.createElement('span');
      span.textContent = value;
      item.append(span);
    }
    return item;
  }));
  if (!rows.length) $('track').textContent = '暂无共享轨迹';
}

function showPerson(id, member, point) {
  const view = $(id);
  let status = '未加入';
  if (member) status = member.stale ? '已过期' : member.sharing ? '已授权' : '未共享';
  if (point) status = point.simulated ? '模拟位置' : '手机定位';
  view.querySelector('span').textContent = status;
  view.querySelector('b').textContent = point ? coordinates(point) : '—';
  view.querySelector('small').textContent = point ? precision(point) + ' · ' + time(point) : '';
}

function render() {
  const badge = $('rideIndicator'); // 出行模块可从导航移除，角标可能不存在
  if (badge) {
    badge.hidden = !room;
    badge.textContent = tracking ? '定位中' : '房间内';
  }
  $('offline').hidden = navigator.onLine;
  $('create').disabled = $('join').disabled = entering || !navigator.onLine;
  $('lobby').hidden = Boolean(room);
  $('room').hidden = $('share').hidden = $('locations').hidden = !room;
  modes[0].disabled = Boolean(tracking || issue);
  modes[1].disabled = Boolean(tracking);
  const mine = tracks[0].at(-1) || tracking?.point;
  const peer = tracks[1].at(-1);
  showPerson('me', room?.me, mine);
  showPerson('peer', room?.peer, peer);
  let distance = '距离待测';
  if (mine && peer) {
    const meters = distanceMeters(mine, peer);
    distance = '直线约 ' + (meters >= 1000 ? (meters / 1000).toFixed(2) + ' 公里' : Math.round(meters) + ' 米');
  }
  $('distance').textContent = distance;
  $('roomCode').textContent = room?.code || '';
  if (!room) return;
  $('role').textContent = (room.role === 'host' ? '发起者' : '加入者') + ' · 房间加入码';
  $('end').disabled = Boolean(room.ending);
  $('share').disabled = !room.me || room.ending || room.stopping || !navigator.onLine;
  $('share').querySelector('span').textContent = tracking ? '停止共享' : '开始共享';
  $('share').className = tracking ? 'stop' : 'primary';
  let status = '双方已加入，请各自点击「开始共享」。';
  if (!room.me) status = '正在连接房间…';
  else if (room.ending) status = '正在结束行程…';
  else if (tracking && !tracking.point) status = '正在获取手机位置…';
  else if (!room.peer) status = '请将加入码发给同行人，等待对方加入。';
  else if (room.me.stale) status = '30 秒没有新位置，你的共享已过期，请重新开始。';
  else if (room.peer.stale) status = '对方的位置已过期，等待对方重新开启。';
  else if (tracking && room.active) status = '双方已授权，正在共享位置。请保持页面在前台。';
  else if (room.me.sharing) status = '已开启本机定位，等待对方授权。';
  else if (room.peer.sharing) status = '对方已授权，点击「开始共享」后互相可见。';
  $('roomStatus').textContent = status;
}

function clearLocal() {
  tracking?.controller.abort();
  clearTimeout(tracking?.timer);
  tracking = null;
  updateTracks();
}

function leave(message) {
  room.events?.close();
  clearTimeout(room.retry);
  clearTimeout(room.watchdog);
  clearLocal();
  room = null;
  map?.close();
  try { sessionStorage.removeItem('rides'); } catch { /* 隐私模式 */ }
  $('confirmEnd').close();
  notice(message, true);
  render();
}

function failure(current, error) {
  if (room !== current) return;
  if (error.status === 410 || error.status === 403) return leave(error.message);
  notice(error.message);
}

async function stop(message = '') {
  const current = room;
  if (!current || current.stopping) return;
  current.stopping = true;
  clearLocal();
  notice(message);
  render();
  try {
    await api(current.base + '/share', { enabled: false }, { keepalive: true });
  } catch (error) {
    failure(current, error);
  } finally {
    current.stopping = false;
    render();
  }
}

// 每轮只保留一个待发点，不重传离线轨迹，也不重复发送静止时的旧坐标。
async function upload() {
  const run = tracking;
  if (!run?.point || !room.active || !room.me?.sharing || run.sending) return;
  if (run.sent === run.point.capturedAt || Date.now() - run.point.capturedAt >= 30_000) return;
  clearTimeout(run.timer);
  const delay = run.lastSend + 5000 - Date.now();
  if (delay > 0) {
    run.timer = setTimeout(upload, delay);
    return;
  }
  const epoch = room.epoch;
  run.sending = true;
  run.sent = run.point.capturedAt;
  run.lastSend = Date.now();
  try {
    const signal = AbortSignal.any([run.controller.signal, AbortSignal.timeout(9000)]);
    await api(room.base + '/location', { ...run.point, epoch }, { signal });
  } catch (error) {
    if (run === tracking && epoch === room.epoch) {
      if (error.status === 410 || error.status === 403) leave(error.message);
      else stop(error.message);
    }
  } finally {
    run.sending = false;
    if (run === tracking) upload();
  }
}

function start() {
  const current = room;
  const run = { controller: new AbortController(), lastSend: 0 };
  tracking = run;
  notice();
  render();
  watchLocation(modes[1].checked, run.controller.signal, point => {
    if (run !== tracking) return;
    const first = !run.point;
    run.point = point;
    // 自身位置本地即时显示：不等对方授权/服务端回传，标记与对方区分（我=绿，对方=橙）。
    updateTracks(point, undefined);
    map?.show();
    render();
    if (!first) return upload();
    // 先取得本人定位，再申请本轮授权。只有 SSE 确认双方授权后才允许上传。
    api(current.base + '/share', { enabled: true }).then(() => {
      if (room === current && !tracking && !current.ending) stop();
    }).catch(error => {
      if (run !== tracking) return;
      clearLocal();
      failure(current, error);
      render();
    });
  }, stop);
}

function connect(current) {
  if (room !== current) return;
  const events = new EventSource(current.base + '/events');
  current.events = events;
  // 连接静默失效时，不能一直展示最后一帧，也不能继续单向上报。
  function heartbeat() {
    clearTimeout(current.watchdog);
    current.watchdog = setTimeout(disconnected, 25_000);
  }
  heartbeat();
  events.addEventListener('ping', heartbeat);
  events.addEventListener('state', event => {
    if (room !== current || current.ending) return;
    heartbeat();
    const state = JSON.parse(event.data);
    const wasSharing = current.me?.sharing;
    const mine = state.members.find(m => m.role === current.role);
    const peer = state.members.find(m => m.role !== current.role);
    current.me = { sharing: mine.sharing, stale: mine.stale };
    current.peer = peer && { sharing: peer.sharing, stale: peer.stale };
    current.active = state.active;
    if (current.epoch !== state.epoch) updateTracks();
    current.epoch = state.epoch;
    if (wasSharing && !current.me.sharing) clearLocal();
    if (current.me.sharing && !tracking && !current.stopping) stop();
    if (state.active && tracking) {
      updateTracks(mine.position, peer.position);
      upload();
    }
    render();
  });
  events.addEventListener('ended', event => {
    if (room === current) leave(JSON.parse(event.data).reason === 'expired' ? '房间已因空闲过期。' : '行程已结束，双方位置已清除。');
  });
  events.onerror = disconnected;
  async function disconnected() {
    if (room !== current || current.events !== events) return;
    clearTimeout(current.watchdog);
    current.events = null;
    events.close();
    current.me = current.peer = null;
    current.active = false;
    if (tracking) stop('连接中断，已暂停共享。重连后请重新开始。');
    render();
    // EventSource 不暴露 HTTP 状态，探测已关闭的房间，避免永久重连。
    try { await api(current.base); } catch (error) { failure(current, error); }
    if (room === current) current.retry = setTimeout(() => connect(current), 2500);
  }
}

function openRoom({ id, role, code }) {
  room = { role, code, base: '/api/rooms/' + id + '/' + role };
  try { sessionStorage.setItem('rides', JSON.stringify({ id, role, code })); } catch { /* 仅当前页面可用 */ }
  $('code').value = '';
  render();
  if (!$('rides').hidden) map.show();
  connect(room);
}

async function enter(join) {
  if (entering || room) return;
  notice();
  entering = true;
  render();
  try {
    openRoom(await api(join ? '/api/rooms/join' : '/api/rooms', join ? { code: $('code').value } : {}));
  } catch (error) { notice(error.message); }
  finally { entering = false; render(); }
}

$('create').onclick = () => enter(false);
$('enter').onsubmit = event => { event.preventDefault(); enter(true); };
$('code').oninput = event => { event.target.value = event.target.value.replace(/\D/g, ''); };
$('share').onclick = () => tracking ? stop() : start();
$('helpButton').onclick = () => $('guide').showModal();
$('copyCode').onclick = async () => {
  try { await navigator.clipboard.writeText(room.code); notice('加入码已复制。', true); }
  catch { notice('请手动复制房间加入码。'); }
};
$('end').onclick = () => {
  $('confirmEnd').returnValue = '';
  $('confirmEnd').showModal();
};
$('confirmEnd').onclose = async () => {
  if (!room || $('confirmEnd').returnValue !== 'end') return;
  const current = room;
  current.ending = true;
  clearLocal();
  render();
  try {
    await api(current.base + '/end', {}, { keepalive: true });
    if (room === current) leave('行程已结束，双方位置已清除。');
  } catch (error) {
    current.ending = false;
    failure(current, error);
    if (room === current) stop('本机已停止定位，尚未确认全房结束，请联网后重试。');
  }
};
function pause() {
  if (tracking) stop('页面离开前台或网络中断，定位已暂停，请重新开始共享。');
}
document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
window.addEventListener('pagehide', pause);
window.addEventListener('offline', () => { pause(); render(); });
window.addEventListener('online', render);
render();
try {
  const saved = JSON.parse(sessionStorage.getItem('rides'));
  if (saved && /^[a-f0-9-]{36}$/.test(saved.id) && ['host', 'guest'].includes(saved.role)) openRoom(saved);
} catch { /* 无持久存储时仍可新建行程 */ }
