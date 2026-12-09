/* 2D Agent Offline v1.0.16 — caching service worker.
 * First load downloads the shell once; repeat opens serve from cache
 * (stale-while-revalidate), so the app opens instantly even offline or on
 * a 0.2KB/s link, and fixes still arrive automatically on the next load
 * after a deploy. Cache name is versioned — a new deploy's new SW
 * re-caches cleanly and deletes old caches on activate.
 * NOTE: the service worker only runs on the web (https origin). In the
 * APK WebView (file://) there is no serviceWorker, so registration in
 * app.js is guarded and the APK needs no cache at all (files are local). */
const CACHE_NAME = 'a2d-shell-v1.0.16';
const SHELL = [
    './',
    './index.html',
    './app.js?v=17',
    './style.css?v=17',
    './manifest.json',
    './lib/db.js?v=17',
    './lib/parser.js?v=17',
    './lib/utils.js?v=17',
    './icon-192.png',
    './icon-512.png',
];

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(CACHE_NAME).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k.indexOf('a2d-shell-') === 0 && k !== CACHE_NAME)
                    .map((k) => caches.delete(k))
            ))
            .then(() => self.clients.claim())
    );
});

self.addEventListener('fetch', (e) => {
    const req = e.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;
    e.respondWith(
        caches.match(req).then((cached) => {
            const net = fetch(req).then((res) => {
                if (res && res.ok) {
                    caches.open(CACHE_NAME).then((c) => c.put(req, res.clone())).catch(() => {});
                }
                return res;
            }).catch(() => undefined);
            // Serve the cached shell at once; the network refreshes it in the background.
            return cached || net;
        })
    );
});
