const scope = self.registration.scope;
const prefix = 'mediamanager-shell:' + scope + ':';
const cacheName = prefix + revision;
const urls = new Set(files.map(path => new URL(path, scope).href));
const lazy = new Set(lazyFiles.map(path => new URL(path, scope).href));
const home = new URL('index.html', scope).href;
const runtime = new URL(enginePath, scope).href;
const runtimePrefix = 'mediamanager-engine:' + scope + ':';
const runtimeCache = runtimePrefix + enginePath;
self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })))));
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if ((name.startsWith(prefix) && name !== cacheName) || (name.startsWith(runtimePrefix) && name !== runtimeCache)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || event.request.headers.has('Range')) return;
  const url = new URL(event.request.url);
  if (lazy.has(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      const saved = await cache.match(event.request);
      if (saved) return saved;
      const response = await fetch(event.request);
      if (response.status === 200 && !response.redirected) event.waitUntil(cache.put(event.request, response.clone()).catch(() => {}));
      return response;
    })());
    return;
  }
  if (url.href.startsWith(runtime) && /^(avplayer\/[\w.-]+\.js|(decode|resample|scale|stretchpitch)\/[\w.-]+\.wasm)$/.test(url.href.slice(runtime.length))) {
    event.respondWith((async () => {
      const cache = await caches.open(runtimeCache);
      const saved = await cache.match(event.request);
      if (saved) return saved;
      const response = await fetch(event.request);
      const type = response.headers.get('Content-Type')?.split(';')[0].trim();
      const expected = url.pathname.endsWith('.wasm') ? type === 'application/wasm' : /^(text|application)\/javascript$/.test(type ?? '');
      if (response.status === 200 && expected && !response.redirected) {
        event.waitUntil(cache.put(event.request, response.clone()).catch(() => {}));
      }
      return response;
    })());
    return;
  }
  const start = event.request.mode === 'navigate' && (url.origin + url.pathname === scope || url.origin + url.pathname === home);
  if (!start && !urls.has(url.href)) return;
  event.respondWith(caches.open(cacheName).then(async cache => (await cache.match(start ? home : url.href)) ?? fetch(event.request)));
});
