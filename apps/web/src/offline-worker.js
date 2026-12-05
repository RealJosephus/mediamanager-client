const scope = self.registration.scope;
const prefix = 'mediamanager-shell:' + scope + ':';
const cacheName = prefix + revision;
const urls = new Set(files.map(path => new URL(path, scope).href));
const home = new URL('index.html', scope).href;
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })))));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || event.request.headers.has('Range')) return;
  const url = new URL(event.request.url);
  const start = event.request.mode === 'navigate' && (url.origin + url.pathname === scope || url.origin + url.pathname === home);
  if (!start && !urls.has(url.href)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(start ? home : url.href)) ?? fetch(event.request)));
});
