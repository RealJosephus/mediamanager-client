import { openWebPlayback } from '/modules/native-playback.ts';

const cycle = document.querySelector('p');
const device = new URL(location.href).searchParams.get('device');
const result = window.mobilePlayback = { device, userAgent: navigator.userAgent, platform: navigator.platform, touchPoints: navigator.maxTouchPoints,
  deviceMemory: navigator.deviceMemory, standaloneIDL: 'standalone' in navigator, orientationIDL: 'orientation' in window,
  standalone: navigator.standalone, displayStandalone: matchMedia('(display-mode: standalone)').matches,
  completed: 0, errors: window.mobileErrors, done: false };

async function waitForOfflineWorker() {
  const states = result.workerStates = ['registering (' + document.visibilityState + ')'];
  const listeners = new AbortController();
  let timeout;
  try {
    return await Promise.race([(async () => {
      const expected = new URL('/sw.js', location.href).href;
      const workers = navigator.serviceWorker;
      const controlled = new Promise(resolve => {
        function check() {
          if (workers.controller?.scriptURL === expected) resolve(workers.controller);
        }
        workers.addEventListener('controllerchange', check, { signal: listeners.signal });
        check();
      });
      function matching(registration) {
        return registration.active ?? registration.waiting ?? registration.installing;
      }
      const current = await Promise.race([
        workers.register(expected).then(registration => { states.push('registered'); return matching(registration); }),
        workers.ready.then(registration => { states.push('ready'); return matching(registration); }),
        controlled.then(worker => { states.push('controlled'); return worker; }),
      ]);
      if (!current || current.scriptURL !== expected) throw Error('The player has no matching offline worker');
      states.push(current.state);
      if (current.state !== 'activated') await new Promise((resolve, reject) => {
        function changed() {
          states.push(current.state);
          if (current.state === 'activated' || current.state === 'redundant') {
            current.removeEventListener('statechange', changed);
            if (current.state === 'activated') resolve(); else reject(Error('The offline worker installation was discarded'));
          }
        }
        current.addEventListener('statechange', changed, { signal: listeners.signal });
        changed();
      });
      const icon = await caches.match(new URL('/app-icon-192.png', location.href));
      if (!icon?.ok) throw Error('The active offline worker did not cache the app icon');
      const bytes = new Uint8Array(await icon.arrayBuffer());
      if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47)
        throw Error('The cached app icon is not a PNG');
      result.offlineIconBytes = bytes.length;
      return current.state;
    })(), new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('The offline worker did not activate: ' + states.join(', '))), 120000);
    })]);
  } finally { listeners.abort(); clearTimeout(timeout); }
}

async function immersiveFrame(session, finishFirst) {
  const { video } = session;
  const listeners = new AbortController();
  let callback, timer, replay;
  try {
    // Let one clip finish naturally before resizing. On busy simulators the other clips
    // may also reach the end while entering immersive mode.
    if (finishFirst && !video.ended) {
      await new Promise((resolve, reject) => {
        video.addEventListener('ended', resolve, { once: true, signal: listeners.signal });
        timer = setTimeout(() => reject(Error('The first clip did not finish')), 12000);
      });
      clearTimeout(timer);
    }
    const presented = await new Promise((resolve, reject) => {
      function observe() {
        callback = video.requestVideoFrameCallback((_, frame) => {
          if (video.seeking || video.ended || (replay && frame.mediaTime === 0)) { observe(); return; }
          if (replay) replay.then(() => resolve(frame), reject);
          else resolve(frame);
        });
      }
      function restart() {
        if (replay) return;
        if (callback !== undefined) video.cancelVideoFrameCallback(callback);
        const events = result.replayEvents = [];
        for (const name of ['play', 'playing', 'seeking', 'seeked', 'waiting', 'emptied', 'loadeddata', 'pause', 'error']) {
          video.addEventListener(name, () => {
            if (events.length < 24) events.push([name, video.currentTime, video.readyState, video.seeking, video.paused, document.hidden]);
            if (name === 'loadeddata') {
              if (callback !== undefined) video.cancelVideoFrameCallback(callback);
              observe();
            }
          }, { signal: listeners.signal });
        }
        observe();
        replay = session.play();
        replay.catch(reject);
      }
      timer = setTimeout(() => reject(Error('No immersive frame at ' + video.currentTime
        + 's (readyState=' + video.readyState + ', paused=' + video.paused + ', ended=' + video.ended + ')')), 12000);
      video.addEventListener('ended', restart, { once: true, signal: listeners.signal });
      session.setImmersive(true);
      if (video.ended) restart();
      else observe();
    });
    if (finishFirst) {
      if (!replay || !(presented.mediaTime > 0 && presented.mediaTime < video.duration)) throw Error('Missing replay frame');
      result.replayed = { time: presented.mediaTime, duration: video.duration };
    }
    return presented;
  } finally {
    listeners.abort();
    clearTimeout(timer);
    if (callback !== undefined) video.cancelVideoFrameCallback(callback);
  }
}

async function play() {
  let heaps = 0;
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) {
    heaps++;
    return Reflect.construct(target, args);
  } });
  const container = document.querySelector('main');
  if (device === 'android') result.presentedCycles = [];
  for (let i = 0; i < 20; i++) {
    cycle.textContent = `Opening video ${i + 1} of 20`;
    const trace = device === 'android' ? new AbortController() : undefined;
    if (trace) {
      const current = result.currentTitle = { index: i, phase: 'opening', events: [] };
      for (const name of ['loadstart', 'loadedmetadata', 'loadeddata', 'canplay', 'play', 'playing', 'waiting', 'stalled',
        'suspend', 'error', 'pause', 'ended', 'emptied']) {
        container.addEventListener(name, ({ target }) => {
          if (target instanceof HTMLVideoElement && current.events.length < 24)
            current.events.push([name, target.currentTime, target.readyState, target.networkState, target.paused, document.hidden]);
        }, { capture: true, signal: trace.signal });
      }
    }
    let session;
    try {
      session = await openWebPlayback({ container, native: { url: '/movie.mp4?cycle=' + i,
        contentType: 'video/mp4; codecs="avc1.42C00A"', hasAudio: false, metadata: { title: 'Mobile playback' } },
        openEngine: () => { throw Error('A direct source unexpectedly required a decoder'); } });
      if (trace) result.currentTitle.phase = 'immersive';
      const presented = await immersiveFrame(session, i === 0);
      const bounds = container.getBoundingClientRect();
      if (presented.width !== 128 || presented.height !== 72 || !session.video.playsInline) throw Error('Missing inline video frame');
      if (Math.abs(bounds.width - visualViewport.width) > 2 || Math.abs(bounds.height - visualViewport.height) > 2) {
        throw Error(`Unexpected immersive viewport ${bounds.width}x${bounds.height} versus ${visualViewport.width}x${visualViewport.height}`);
      }
      result.audioSession = navigator.audioSession?.type;
      result.mediaState = navigator.mediaSession?.playbackState;
      result.viewport = [bounds.width, bounds.height];
      if (trace) result.presentedCycles.push(new URL(session.video.currentSrc).searchParams.get('cycle'));
    } finally {
      trace?.abort();
      session?.destroy();
    }
    if (container.children.length || container.style.position) throw Error('Video or immersive viewport remained after disposal');
    delete result.currentTitle;
    result.completed++;
  }
  result.directHeaps = heaps;
  await new Promise((resolve, reject) => {
    const script = document.createElement('script');
    script.onload = resolve; script.onerror = () => reject(Error('Cannot load the engine'));
    script.src = '/avplayer/avplayer.js'; document.head.append(script);
  });
  const { Config, Memory } = window.CHeap;
  const flags = Config.USE_THREADS ? 3 : 1;
  const source = Uint8Array.of(0,97,115,109,1,0,0,0,2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,flags,1,2);
  const { module } = await AVPlayer.Util.compile({ source }, { enableThread: Config.USE_THREADS });
  await WebAssembly.instantiate(module, { env: { memory: Memory } });
  result.heap = { initial: Config.HEAP_INITIAL, maximum: Config.HEAP_MAXIMUM, bytes: Memory.buffer.byteLength, shared: !!Config.USE_THREADS };
  result.managedSource = typeof ManagedMediaSource === 'function';
}

const button = document.querySelector('button');
// Start installing when the page loads, as the production entry point does.
const worker = waitForOfflineWorker().then(state => { result.workerState = state; },
  error => { result.workerError = String(error); });
function publish() {
  return fetch('/receipt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) });
}
button.addEventListener('click', () => {
  button.disabled = true;
  button.textContent = 'Playing twenty titles';
  const apple = device === 'iPhone' || device === 'iPad';
  play().catch(error => result.errors.push(String(error))).finally(async () => {
    if (!apple) await worker;
    result.done = true;
    await publish();
    cycle.textContent = result.errors.length ? result.errors.join(' / ') : 'Playback complete';
    if (!result.errors.length && apple) {
      const next = document.createElement('button');
      next.disabled = true; next.textContent = 'Loading managed video'; document.body.append(next);
      result.managedPlayback = {};
      try {
        const { measureManagedPlayback } = await import('./safari-managed-playback.mjs');
        const receiverUrl = result.displayStandalone ? '/receiver/movie.m3u8' : undefined;
        await measureManagedPlayback(document.querySelector('main'), next, result.managedPlayback, receiverUrl);
      } catch (error) { result.managedPlayback.error = String(error); }
      await worker;
      await publish();
      next.remove();
      const completed = document.createElement('p');
      completed.textContent = 'Managed playback measured'; document.body.append(completed);
    }
  });
}, { once: true });
button.disabled = false;
button.textContent = 'Play twenty titles';
