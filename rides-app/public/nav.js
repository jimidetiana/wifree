// 底部导航：左「对话」右「我的」固定，中间为可滑动/拖动排序/增删的模块条。
// 纯逻辑（顺序、吸附、手势阈值）与 DOM 控制器分离，便于单测。
export const NAV_MODULES = [
  { id: 'pools', label: '池子', icon: 'layers', kind: 'page' },
  { id: 'shop', label: '店铺', icon: 'store', kind: 'page' },
  { id: 'rides', label: '出行', icon: 'car', kind: 'page' },
  { id: 'video', label: '视频', icon: 'video', kind: 'detail', title: '视频' },
  { id: 'publicHome', label: '对外主页', icon: 'globe', kind: 'detail', title: '对外主页' },
  { id: 'memory', label: '记忆', icon: 'book', kind: 'detail', title: '记忆' },
  { id: 'needs', label: '需求', icon: 'list', kind: 'detail', title: '我的需求' },
  { id: 'abilities', label: '能力', icon: 'stars', kind: 'detail', title: '我的能力' },
  { id: 'shopManage', label: '店铺管理', icon: 'store', kind: 'detail', title: '店铺管理' },
  { id: 'showcase', label: '展示页', icon: 'panel', kind: 'detail', title: '展示页' },
  { id: 'dev', label: '开发', icon: 'dev', kind: 'detail', title: '开发' },
  { id: 'settings', label: '设置', icon: 'tune', kind: 'detail', title: '设置' },
];
export const DEFAULT_NAV = ['pools', 'shop', 'rides'];
export const NAV_KEY = 'wifree.nav.v1';
const known = new Set(NAV_MODULES.map(m => m.id));
export const moduleById = id => NAV_MODULES.find(m => m.id === id);

export function normalizeOrder(value) {
  if (!Array.isArray(value)) return [...DEFAULT_NAV];
  const order = [...new Set(value.filter(id => known.has(id)))];
  return order.length ? order : [...DEFAULT_NAV];
}
export const addModule = (order, id) => known.has(id) && !order.includes(id) ? [...order, id] : [...order];
export const removeModule = (order, id) => order.length <= 1 ? [...order] : order.filter(x => x !== id);
export const pinModule = (order, id) => order.includes(id) ? [id, ...order.filter(x => x !== id)] : [...order];
export function moveModule(order, from, to) {
  const next = [...order];
  if (from < 0 || from >= next.length) return next;
  const [item] = next.splice(from, 1);
  next.splice(Math.max(0, Math.min(to, next.length)), 0, item);
  return next;
}

// 偏移钳制：不留白。靠边项无法真正居中时贴边，能居中则居中。
export function offsetRange(orderCount, itemW, viewW) {
  const trackW = (orderCount + 1) * itemW; // 含末尾「+」
  const centerLast = viewW / 2 - ((orderCount - 1) * itemW + itemW / 2);
  return { min: Math.min(0, centerLast, viewW - trackW), max: 0 };
}
export const clampOffset = (offset, orderCount, itemW, viewW) => {
  const { min, max } = offsetRange(orderCount, itemW, viewW);
  return Math.max(min, Math.min(max, offset));
};
export const centerOffset = (index, orderCount, itemW, viewW) =>
  clampOffset(viewW / 2 - (index * itemW + itemW / 2), orderCount, itemW, viewW);
// 吸附目标：按模块格对齐（0、-itemW、-2*itemW…）并钳制到末尾露出「+」的偏移。
// 横滑只浏览导航条、吸附对齐，不自动切页（防误切）；点选才切换并居中高亮。
export function snapOffset(offset, orderCount, itemW, viewW) {
  const { min } = offsetRange(orderCount, itemW, viewW);
  const candidates = new Set([0, min]);
  for (let i = 1; i <= orderCount; i++) candidates.add(clampOffset(-i * itemW, orderCount, itemW, viewW));
  return [...candidates].reduce((best, c) => Math.abs(c - offset) < Math.abs(best - offset) ? c : best, 0);
}
// 某偏移下最靠近视口中心的模块下标（横滑吸附后选中它）。
export function centeredIndex(offset, orderCount, itemW, viewW) {
  let best = 0, bestDist = Infinity;
  for (let i = 0; i < orderCount; i++) {
    const dist = Math.abs(offset + i * itemW + itemW / 2 - viewW / 2);
    if (dist < bestDist) { bestDist = dist; best = i; }
  }
  return best;
}
// 手势阈值：移动超 8px 且未满 300ms = 横滑；静止满 300ms = 浮起待拖；
export const GESTURE = { movePx: 8, liftMs: 300, menuMs: 600 };

export function createNav({ viewport, track, menu, library, onSelect, onActiveRemoved, toast }) {
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  let order;
  try { order = normalizeOrder(JSON.parse(localStorage.getItem(NAV_KEY))); }
  catch { order = [...DEFAULT_NAV]; }
  let active = null; // 中间模块 id，或 null（当前在对话/我的）
  let offset = 0, raf = 0, suppressClickUntil = 0;
  const itemW = () => track.querySelector('.navItem')?.offsetWidth || 64;
  const viewW = () => viewport.clientWidth;
  const persist = () => { try { localStorage.setItem(NAV_KEY, JSON.stringify(order)); } catch { /* 持久化失败不阻断使用 */ } };
  const vibrate = ms => { try { navigator.vibrate?.(ms); } catch { /* 不支持则忽略 */ } };

  function applyOffset() { track.style.transform = `translate3d(${offset}px,0,0)`; }
  function animateOffset(target, done) {
    cancelAnimationFrame(raf);
    if (reduced || Math.abs(target - offset) < 1) { offset = target; applyOffset(); done?.(); return; }
    const from = offset, start = performance.now(), dur = 260;
    const step = now => {
      const t = Math.min(1, (now - start) / dur);
      offset = from + (target - from) * (1 - (1 - t) ** 3);
      applyOffset();
      if (t < 1) raf = requestAnimationFrame(step); else done?.();
    };
    raf = requestAnimationFrame(step);
  }
  const centerOn = (index, done) => animateOffset(centerOffset(index, order.length, itemW(), viewW()), done);

  function render() {
    const oldBadge = track.querySelector('#rideIndicator');
    const badge = oldBadge ? { hidden: oldBadge.hidden, text: oldBadge.textContent } : null;
    track.replaceChildren();
    track.style.width = (order.length + 1) * itemW() + 'px';
    order.forEach((id, index) => {
      const mod = moduleById(id);
      const button = document.createElement('button');
      button.className = 'navItem';
      button.dataset.navId = id;
      button.style.transform = `translate3d(${index * itemW()}px,0,0)`;
      if (id === active) button.setAttribute('aria-current', 'page');
      button.setAttribute('aria-label', mod.label + '（长按可排序或删除）');
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#' + mod.icon);
      svg.append(use);
      button.append(svg, document.createTextNode(mod.label));
      if (id === 'rides') {
        const span = document.createElement('span');
        span.id = 'rideIndicator';
        span.hidden = badge ? badge.hidden : true;
        span.textContent = badge ? badge.text : '';
        button.append(span);
      }
      button.onclick = () => { if (performance.now() > suppressClickUntil) select(id, true); };
      button.onfocus = () => centerOn(index);
      track.append(button);
    });
    const plus = document.createElement('button');
    plus.className = 'navItem navPlus';
    plus.dataset.navId = '__plus';
    plus.style.transform = `translate3d(${order.length * itemW()}px,0,0)`;
    plus.setAttribute('aria-label', '添加模块到导航');
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#plus');
    svg.append(use);
    plus.append(svg, document.createTextNode('添加'));
    plus.onclick = () => { if (performance.now() > suppressClickUntil) openLibrary(); };
    track.append(plus);
    offset = clampOffset(offset, order.length, itemW(), viewW());
    applyOffset();
  }

  function select(id, center) {
    active = id;
    render();
    if (center) centerOn(order.indexOf(id));
    onSelect(moduleById(id));
  }
  function setActive(id) {
    active = order.includes(id) ? id : null;
    render();
    if (active) centerOn(order.indexOf(active));
  }

  // ---- 长按菜单 ----
  let menuTarget = null;
  function openMenu(id) {
    menuTarget = id;
    menu.querySelector('#navMenuTitle').textContent = moduleById(id).label;
    menu.querySelector('[data-nav-action="delete"]').disabled = order.length <= 1;
    if (!menu.open) menu.showModal();
  }
  menu.addEventListener('click', event => {
    const action = event.target.closest('[data-nav-action]')?.dataset.navAction;
    if (!action) return;
    menu.close();
    if (!menuTarget) return;
    const id = menuTarget; menuTarget = null;
    if (action === 'pin') {
      order = pinModule(order, id); persist(); render(); centerOn(0);
      toast('已置顶「' + moduleById(id).label + '」');
    } else if (action === 'delete') {
      const index = order.indexOf(id), wasActive = active === id;
      order = removeModule(order, id); persist();
      if (wasActive) { active = null; render(); onActiveRemoved(); }
      else render();
      toast('已从导航移除「' + moduleById(id).label + '」，在「我的」里仍可找到', '撤销', () => {
        const next = addModule(order, id);
        order = moveModule(next, next.length - 1, index);
        persist(); render();
        if (wasActive) select(id, true);
      });
    }
  });

  // ---- 模块库 ----
  function openLibrary() {
    const list = library.querySelector('#navLibraryList');
    list.replaceChildren();
    const available = NAV_MODULES.filter(m => !order.includes(m.id));
    if (!available.length) {
      const p = document.createElement('p');
      p.className = 'hint'; p.textContent = '所有模块都已在导航中。';
      list.append(p);
    }
    for (const mod of available) {
      const button = document.createElement('button');
      button.className = 'navLibraryItem';
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#' + mod.icon);
      svg.append(use);
      const label = document.createElement('span'); label.textContent = mod.label;
      const add = document.createElement('small'); add.textContent = '添加';
      button.append(svg, label, add);
      button.onclick = () => {
        order = addModule(order, mod.id); persist(); library.close();
        select(mod.id, true);
        toast('已添加「' + mod.label + '」到导航');
      };
      list.append(button);
    }
    if (!library.open) library.showModal();
  }
  library.querySelector('[data-nav-close]').onclick = () => library.close();

  // ---- 手势：点选 / 横滑 / 按住拖动 / 长按菜单 ----
  let gesture = null;
  viewport.addEventListener('contextmenu', event => {
    const item = event.target.closest('.navItem[data-nav-id]');
    if (item && item.dataset.navId !== '__plus') { event.preventDefault(); openMenu(item.dataset.navId); }
  });
  viewport.addEventListener('pointerdown', event => {
    if (event.button > 0) return;
    const item = event.target.closest('.navItem[data-nav-id]');
    cancelAnimationFrame(raf);
    gesture = {
      id: event.pointerId, mode: 'pending', startX: event.clientX, startY: event.clientY,
      startOffset: offset, lastX: event.clientX, lastT: performance.now(), velocity: 0,
      targetId: item?.dataset.navId, dragIndex: item ? order.indexOf(item.dataset.navId) : -1,
      samples: [{ x: event.clientX, t: performance.now() }],
    };
    try { viewport.setPointerCapture(event.pointerId); } catch { /* 合成事件无活跃指针时忽略 */ }
    if (gesture.dragIndex >= 0) {
      gesture.liftTimer = setTimeout(() => {
        if (!gesture || gesture.mode !== 'pending') return;
        gesture.mode = 'lifted';
        vibrate(10);
        track.querySelector(`[data-nav-id="${gesture.targetId}"]`)?.classList.add('lifted');
        gesture.menuTimer = setTimeout(() => {
          if (!gesture || gesture.mode !== 'lifted') return;
          const id = gesture.targetId;
          endGesture(false);
          vibrate(15);
          openMenu(id);
        }, GESTURE.menuMs - GESTURE.liftMs);
      }, GESTURE.liftMs);
    }
  });
  viewport.addEventListener('pointermove', event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const dx = event.clientX - gesture.startX;
    const now = performance.now();
    gesture.samples.push({ x: event.clientX, t: now });
    gesture.samples = gesture.samples.filter(s => now - s.t < 100);
    if (gesture.mode === 'pending' && Math.abs(dx) > GESTURE.movePx) {
      gesture.mode = 'swipe';
      clearTimeout(gesture.liftTimer);
    }
    if (gesture.mode === 'swipe') {
      const { min, max } = offsetRange(order.length, itemW(), viewW());
      let next = gesture.startOffset + dx;
      if (next > max) next = max + (next - max) * 0.35; // 边缘阻尼
      if (next < min) next = min + (next - min) * 0.35;
      offset = next; applyOffset();
    } else if (gesture.mode === 'lifted' && Math.abs(dx) > 4) {
      gesture.mode = 'drag';
      clearTimeout(gesture.menuTimer);
      viewport.classList.add('dragging');
    }
    if (gesture.mode === 'drag') dragMove(event.clientX);
    gesture.lastX = event.clientX; gesture.lastT = now;
  });
  function dragMove(clientX) {
    const rect = viewport.getBoundingClientRect();
    const w = itemW();
    // 边缘自动滚动
    const edge = 36;
    if (clientX < rect.left + edge) offset = clampOffset(offset + 4, order.length, w, viewW());
    else if (clientX > rect.right - edge) offset = clampOffset(offset - 4, order.length, w, viewW());
    applyOffset();
    const trackX = clientX - rect.left - offset;
    const target = Math.max(0, Math.min(order.length - 1, Math.floor(trackX / w)));
    if (target !== gesture.dragIndex) {
      order = moveModule(order, gesture.dragIndex, target);
      gesture.dragIndex = target;
      // 其他项 transform 让位（CSS transition），拖动项跟手
      order.forEach((id, index) => {
        if (id === gesture.targetId) return;
        const el = track.querySelector(`[data-nav-id="${id}"]`);
        if (el) el.style.transform = `translate3d(${index * w}px,0,0)`;
      });
      vibrate(5);
    }
    const el = track.querySelector(`[data-nav-id="${gesture.targetId}"]`);
    if (el) el.style.transform = `translate3d(${trackX - w / 2}px,-6px,0) scale(1.12)`;
  }
  function endGesture(commit) {
    if (!gesture) return;
    clearTimeout(gesture.liftTimer); clearTimeout(gesture.menuTimer);
    viewport.classList.remove('dragging');
    track.querySelector('.lifted')?.classList.remove('lifted');
    gesture = null;
    if (commit) suppressClickUntil = performance.now() + 350;
  }
  function finishGesture(event) {
    if (!gesture || event.pointerId !== gesture.id) return;
    const { mode, samples } = gesture;
    if (mode === 'swipe') {
      const first = samples[0], last = samples[samples.length - 1];
      let velocity = last && first && last.t > first.t ? (last.x - first.x) / (last.t - first.t) * 1000 : 0;
      endGesture(true);
      if (reduced) velocity = 0;
      // 惯性：按速度投影滑行后吸附对齐；不自动切页，点选才切换
      let projected = offset + velocity * 0.18;
      projected = clampOffset(projected, order.length, itemW(), viewW());
      animateOffset(snapOffset(projected, order.length, itemW(), viewW()));
    } else if (mode === 'drag') {
      persist();
      endGesture(true);
      render();
      if (active) centerOn(order.indexOf(active));
      toast('导航顺序已保存');
    } else if (mode === 'lifted') {
      endGesture(true); // 按住浮起后松手：不切换、不弹菜单
      render();
    } else {
      endGesture(false); // 点选交给 button click
    }
  }
  viewport.addEventListener('pointerup', finishGesture);
  viewport.addEventListener('pointercancel', event => {
    if (!gesture || event.pointerId !== gesture.id) return;
    const wasDrag = gesture.mode === 'drag';
    endGesture(true);
    if (wasDrag) persist();
    render();
    offset = clampOffset(offset, order.length, itemW(), viewW());
    applyOffset();
  });
  addEventListener('resize', () => {
    offset = clampOffset(offset, order.length, itemW(), viewW());
    render();
  });

  render();
  return { setActive, getOrder: () => [...order] };
}
