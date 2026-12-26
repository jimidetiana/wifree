import { wgs84ToGcj02 } from './geo.js?v=11';

function coordinates({ lat, lng }) {
  const point = wgs84ToGcj02(lat, lng);
  return [point.lng, point.lat];
}

function loadSdk(config) {
  if (window.AMap?.Map) return Promise.resolve(window.AMap);
  if (config.serviceHost) window._AMapSecurityConfig = { serviceHost: location.origin + config.serviceHost };
  return new Promise((resolve, reject) => {
    const script = document.createElement('script');
    const timeout = setTimeout(() => finish(false), 10_000);
    function finish(ready) {
      clearTimeout(timeout);
      delete window.wifreeMapReady;
      if (ready && window.AMap?.Map) resolve(window.AMap);
      else reject();
    }
    window.wifreeMapReady = () => finish(true);
    script.onerror = () => finish(false);
    script.src = 'https://webapi.amap.com/maps?v=2.0&callback=wifreeMapReady&key=' + encodeURIComponent(config.jsKey);
    document.head.append(script);
  });
}

export function createMapView(container, note) {
  let config, map, sdk, loading, visible = false;
  let tracks = [[], []];
  const center = [120.155, 30.26];

  function reset() {
    map?.destroy();
    map = null;
    container.replaceChildren();
    container.hidden = true;
  }

  function fallback() {
    config = null;
    reset();
    note.textContent = '高德地图加载失败，已切换到 WGS84 坐标列表';
  }

  function draw(resize = false) {
    if (!map || !visible) return;
    try {
      if (resize) map.resize?.();
      map.clearMap();
      const markers = [];
      tracks.forEach((points, index) => {
        if (!points.length) return;
        const path = points.map(coordinates);
        const color = index ? '#df732e' : '#007869';
        if (path.length > 1) map.add(new sdk.Polyline({ path, strokeColor: color, strokeWeight: 5 }));
        const content = document.createElement('span');
        content.className = 'marker';
        content.style.background = color;
        content.textContent = index ? '对方' : '我';
        const marker = new sdk.Marker({ position: path.at(-1), content, anchor: 'center' });
        markers.push(marker);
        map.add(marker);
      });
      if (markers.length) map.setFitView(markers, true, [54, 54, 54, 54], 16);
      else map.setZoomAndCenter(12, center, true);
    } catch { fallback(); }
  }

  async function open() {
    if (!visible || !config?.amapEnabled || loading || map) return;
    loading = true;
    note.textContent = '正在加载高德地图…';
    try {
      sdk = await loadSdk(config);
      if (!visible) return;
      container.hidden = false;
      map = new sdk.Map(container, { zoom: 12, center, viewMode: '2D' });
      note.textContent = '高德地图使用 GCJ-02，坐标列表使用 WGS84';
      draw();
    } catch { fallback(); }
    finally { loading = false; }
  }

  fetch('/api/config', { cache: 'no-store' }).then(res => res.json()).then(data => {
    config = data;
    note.textContent = config.amapEnabled ? '进入房间后将使用高德地图显示位置和轨迹'
      : '未配置高德 JS Key，使用 WGS84 坐标列表';
    open();
  }).catch(() => { note.textContent = '无法获取地图配置，使用 WGS84 坐标列表'; });

  return {
    show() {
      visible = true;
      if (!map) return open();
      draw(true);
    },
    hide() { visible = false; },
    update(points) { tracks = points; draw(); },
    close() {
      visible = false;
      tracks = [[], []];
      reset();
      if (config?.amapEnabled) note.textContent = '进入房间后将使用高德地图显示位置和轨迹';
    },
  };
}
