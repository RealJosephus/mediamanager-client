const scope = self.registration.scope;
const prefix = 'mediamanager-shell:' + scope + ':';
const cacheName = prefix + revision;
const urls = new Set(files.map(path => new URL(path, scope).href));
const lazy = new Set(lazyFiles.map(path => new URL(path, scope).href));
const home = new URL('index.html', scope).href;
const runtime = new URL(enginePath, scope).href;
const runtimePrefix = 'mediamanager-engine:' + scope + ':';
const runtimeCache = runtimePrefix + enginePath;
const downloadSupport = 'mediamanager-download-player:' + scope;
const decoderSupport = 'mediamanager-download-decoder:' + scope;
const pins = new Map();
async function pinFiles(name, base, paths, signal) {
  const cache = await caches.open(name);
  for (let i = 0; i < paths.length; i += 4) {
    signal?.throwIfAborted();
    await Promise.all(paths.slice(i, i + 4).map(async path => {
      const url = new URL(path, base).href;
      if (await cache.match(url)) return;
      const timeout = AbortSignal.timeout(60000);
      const response = await fetch(url, { credentials: 'omit', redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
      const type = response.headers.get('Content-Type')?.split(';')[0].trim();
      if (response.status !== 200 || (url.endsWith('.wasm') && type !== 'application/wasm')
        || (url.endsWith('.js') && !/^(?:text|application)\/javascript$/.test(type ?? ''))) throw new Error('Offline playback asset unavailable');
      await cache.put(url, response);
    }));
  }
}
async function pinDownloadPlayer(decoder, signal) {
  signal?.throwIfAborted();
  const marker = decoder ? decoderSupport : downloadSupport;
  const pending = pins.get(marker);
  if (pending) {
    try { return await pending; }
    catch (error) {
      // Another download paused its install. Reuse its cached files if this download still needs them.
      if (error.name !== 'AbortError') throw error;
      return pinDownloadPlayer(decoder, signal);
    }
  }
  const pin = (async () => {
    if (decoder && !engineFiles.includes('avplayer/avplayer.js')) throw new Error('Offline decoder unavailable');
    if (decoder) await pinFiles(runtimeCache, runtime, engineFiles, signal);
    else {
      await pinFiles(cacheName, scope, playbackFiles, signal);
      // Direct video can still have local or downloaded PGS sidecars.
      if (engineFiles.includes('avplayer/pgs.js')) await pinFiles(runtimeCache, runtime, ['avplayer/pgs.js'], signal);
    }
    signal?.throwIfAborted();
    await caches.open(marker);
  })().catch(error => { pins.delete(marker); signal?.throwIfAborted(); throw error; });
  pins.set(marker, pin);
  return pin;
}
self.addEventListener('message', event => {
  const decoder = event.data === 'pin-download-decoder';
  if ((!decoder && event.data !== 'pin-download-player') || !event.ports[0]) return;
  const reply = event.ports[0];
  const controller = new AbortController();
  reply.onmessage = ({ data }) => { if (data === 'cancel') controller.abort(); };
  reply.addEventListener('close', () => controller.abort(), { once: true });
  reply.postMessage('pinning');
  event.waitUntil(pinDownloadPlayer(decoder, controller.signal).then(() => reply.postMessage(true),
    error => reply.postMessage(error.name === 'QuotaExceededError' ? 'space' : false)).finally(() => reply.close()));
});
self.addEventListener('install', event => {
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    await cache.addAll([...urls].map(url => new Request(url, { cache: 'reload' })));
    if (await caches.has(downloadSupport)) await pinDownloadPlayer(false);
    if (await caches.has(decoderSupport)) await pinDownloadPlayer(true);
  })());
});
self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if ((name.startsWith(prefix) && name !== cacheName) || (name.startsWith(runtimePrefix) && name !== runtimeCache)) await caches.delete(name);
    }
    await self.clients.claim();
  })());
});
// Download installation stores the app's immutable files under URL-only requests.
// Browser subresource requests can carry a User-Agent that participates in HTTP Vary.
async function installedAsset(cache, request) {
  return await cache.match(request) ?? await cache.match(request.url);
}
self.addEventListener('fetch', event => {
  if (event.request.method !== 'GET' || event.request.headers.has('Range')) return;
  const url = new URL(event.request.url);
  if (lazy.has(url.href)) {
    event.respondWith((async () => {
      const cache = await caches.open(cacheName);
      const saved = await installedAsset(cache, event.request);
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
      const saved = await installedAsset(cache, event.request);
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
