// Offline cache for وکتورساز لیزر. Bump VERSION on every deploy.
const VERSION = 'vector-v2';
const FILES = ['./', './index.html', './hark.css', './hark.js', './laser-core.js',
  './BYekan.woff', './BTitr.woff', './carbon-hero-lite.mp4', './carbon-hero-lite-poster.jpg', './manifest.webmanifest',
  './icons/icon-192.png', './icons/icon-512.png', './icons/icon-maskable-512.png'];
self.addEventListener('install', e => { e.waitUntil(caches.open(VERSION).then(c => c.addAll(FILES))); self.skipWaiting(); });
self.addEventListener('activate', e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== VERSION).map(k => caches.delete(k))))); self.clients.claim(); });
self.addEventListener('fetch', e => {
  if (e.request.method !== 'GET') return;
  // network first (fresh updates), cache fallback (offline)
  e.respondWith(fetch(e.request).then(r => { const copy = r.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
