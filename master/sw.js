/* App-open cache (Pho Dec 16): reopening from Viber must be instant.
 * Stale-while-revalidate shell: cached index/app/style serve at once,
 * network refreshes in the background; if the shell changed and the user
 * has not typed yet, the page reloads once onto the new version.
 * Same-origin GET only — PocketBase/bot API (cross-origin) never cached.
 * Cache name is versioned per release; old caches deleted on activate.
 * Web only: APK WebView (file://) has no serviceWorker, files are local. */
const CACHE_NAME = '2d-master-shell-v281';
const CACHE_PREFIX = '2d-master-shell-';
const SHELL = [
    './',
    './index.html',
    './app.js?v=v281',
    './ui-port.js?v=4',
    './ui-port.css?v=3',
    './style.css?v=21',
    './manifest.json',
    './icon-192.png',
    './icon-512.png',
    '../shared/parser.js?v=47',
    '../shared/pb.js?v=5',
    '../shared/utils.js?v=7',
    '../shared/direct.js?v=1',
];

self.addEventListener('install', (e) => {
    e.waitUntil(
        caches.open(CACHE_NAME)
            .then((c) => c.addAll(SHELL))
            .then(() => self.skipWaiting())
            .catch(() => self.skipWaiting())
    );
});

self.addEventListener('activate', (e) => {
    e.waitUntil(
        caches.keys()
            .then((keys) => Promise.all(
                keys.filter((k) => k.indexOf(CACHE_PREFIX) === 0 && k !== CACHE_NAME)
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
    if (req.headers.get('range')) return;
    const isNav = req.mode === 'navigate';
    e.respondWith(
        caches.open(CACHE_NAME).then((cache) =>
            cache.match(req, { ignoreSearch: isNav }).then((cached) => {
                const net = fetch(req).then((res) => {
                    if (res && res.ok) {
                        const putReq = isNav ? new Request(new URL('./index.html', self.location.href).href) : req;
                        const forCache = res.clone();
                        const forCompare = res.clone();
                        cache.put(putReq, forCache).catch(() => {});
                        if (cached && (isNav || /\.(?:js|css|html)(?:\?|$)/.test(url.pathname + url.search))) {
                            Promise.all([cached.clone().text(), forCompare.text()])
                                .then(([oldText, newText]) => {
                                    if (oldText !== newText) {
                                        return self.clients.matchAll({ type: 'window' }).then((clients) => {
                                            clients.forEach((cl) => cl.postMessage({ type: 'shell-updated' }));
                                        });
                                    }
                                }).catch(() => {});
                        }
                    }
                    return res;
                }).catch(() => undefined);
                e.waitUntil(net.catch(() => {}));
                return cached || net.then((res) => res || cache.match('./index.html'));
            })
        )
    );
});
