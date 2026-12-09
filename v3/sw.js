// Service worker：讓 App 可安裝、開啟更快。
// 每次修改前端檔案都要把 CACHE_VERSION 加 1，已安裝的裝置才會拿到新版。
const CACHE_VERSION = 'supplies3-v20';
const SHELL = ['./', 'index.html', 'style.css', 'app.js', 'ops.js', 'help.js', 'config.js', 'manifest.webmanifest', 'icons/icon-192.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE_VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE_VERSION).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // Firebase、後端 API 一律走網路（跨網域，下面不處理）
  if (url.hostname.endsWith('script.google.com') || url.hostname.endsWith('googleusercontent.com')) return;

  // 外部程式庫（網址含版本號）：快取優先
  if (url.hostname === 'cdn.jsdelivr.net' || url.hostname === 'www.gstatic.com') {
    e.respondWith(caches.open(CACHE_VERSION).then(async c => {
      const hit = await c.match(req);
      if (hit) return hit;
      const res = await fetch(req);
      if (res.ok) c.put(req, res.clone());
      return res;
    }));
    return;
  }

  // 自己的檔案：網路優先，離線用快取
  if (url.origin === location.origin) {
    e.respondWith(
      fetch(req)
        .then(async res => {
          if (res.ok) {
            const copy = res.clone();
            caches.open(CACHE_VERSION).then(c => c.put(req, copy));
            return res;
          }
          // 網站暫時故障（404／5xx）：有快取就用快取，不要把錯誤頁給店員看
          return (await caches.match(req)) || (req.mode === 'navigate' && await caches.match('index.html')) || res;
        })
        .catch(() => caches.match(req).then(r => r || caches.match('index.html')))
    );
  }
});
