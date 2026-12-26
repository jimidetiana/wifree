// Shell 缓存 v6：网络优先，离线回退缓存。
// 注意：Cloudflare 会给 JS/CSS 加数小时浏览器缓存，资产 URL 带 ?v= 版本号绕开旧缓存；
// 发新版时同步提升 index.html / import / 本文件的版本号。
const cacheName = 'wifree-rides-shell-v12';
const shell = ['/', '/index.html', '/styles.css?v=12', '/app.js?v=12', '/geo.js?v=12', '/location.js?v=12',
  '/map.js?v=12', '/workstation.js?v=12', '/services.js?v=12', '/shop.js?v=12', '/features.js?v=12',
  '/nav.js?v=12', '/sync.js?v=12', '/origin.js?v=12', '/workstation.css?v=12', '/lake.svg', '/manifest.webmanifest', '/icon-192.png',
  '/icon-512.png', '/hangzhou.svg'];
const shellPaths = new Set(shell.map(path => path.split('?')[0]));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName)
    .then(cache => cache.addAll(shell))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil(caches.keys()
    .then(names => Promise.all(names
      .filter(name => name.startsWith('wifree-rides-shell-') && name !== cacheName)
      .map(name => caches.delete(name))))
    .then(() => self.clients.claim()));
});

self.addEventListener('fetch', event => {
  const { request } = event;
  const url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) return;
  const isNavigation = request.mode === 'navigate';
  if (url.search && !/^\?v=\d+$/.test(url.search)) return; // 房间码等带参请求不进缓存
  if (!isNavigation && !shellPaths.has(url.pathname)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    try {
      const response = await fetch(request);
      if (response.ok) cache.put(request, response.clone());
      return response;
    } catch {
      return (await cache.match(request, { ignoreSearch: true }))
        || (isNavigation ? cache.match('/index.html') : Response.error());
    }
  })());
});
