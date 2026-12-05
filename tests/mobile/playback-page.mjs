import { openWebPlayback } from '/modules/native-playback.ts';

const cycle = document.querySelector('p');
const device = new URL(location.href).searchParams.get('device');
const result = window.mobilePlayback = { device, userAgent: navigator.userAgent, platform: navigator.platform, touchPoints: navigator.maxTouchPoints,
  deviceMemory: navigator.deviceMemory, standaloneIDL: 'standalone' in navigator, orientationIDL: 'orientation' in window,
  standalone: navigator.standalone, displayStandalone: matchMedia('(display-mode: standalone)').matches,
  completed: 0, errors: window.mobileErrors, done: false };

const worker = navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready);
worker.catch(error => result.errors.push(String(error)));

async function play() {
  let heaps = 0;
  WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) {
    heaps++;
    return Reflect.construct(target, args);
  } });
  const container = document.querySelector('main');
  for (let i = 0; i < 20; i++) {
    cycle.textContent = `Opening video ${i + 1} of 20`;
    const session = await openWebPlayback({ container, native: { url: '/movie.mp4?cycle=' + i,
      contentType: 'video/mp4; codecs="avc1.42C00A"', hasAudio: false, metadata: { title: 'Mobile playback' } },
      openEngine: () => { throw Error('A direct source unexpectedly required a decoder'); } });
    try {
      session.setImmersive(true);
      const presented = await new Promise(resolve => session.video.requestVideoFrameCallback((_, frame) => resolve(frame)));
      const bounds = container.getBoundingClientRect();
      if (presented.width !== 128 || presented.height !== 72 || !session.video.playsInline) throw Error('Missing inline video frame');
      if (Math.abs(bounds.width - visualViewport.width) > 2 || Math.abs(bounds.height - visualViewport.height) > 2) {
        throw Error(`Unexpected immersive viewport ${bounds.width}x${bounds.height} versus ${visualViewport.width}x${visualViewport.height}`);
      }
      result.audioSession = navigator.audioSession?.type;
      result.mediaState = navigator.mediaSession?.playbackState;
      result.viewport = [bounds.width, bounds.height];
    } finally { session.destroy(); }
    if (container.children.length || container.style.position) throw Error('Video or immersive viewport remained after disposal');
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
  let timeout;
  try {
    const registration = await Promise.race([worker, new Promise((_, reject) => {
      timeout = setTimeout(() => reject(Error('The offline worker did not activate')), 20000);
    })]);
    result.workerState = registration.active?.state;
    if (result.workerState !== 'activated') throw Error('Offline worker state: ' + result.workerState);
  } finally { clearTimeout(timeout); }
}

const button = document.querySelector('button');
button.addEventListener('click', () => {
  button.disabled = true;
  play().catch(error => result.errors.push(String(error))).finally(async () => {
    result.done = true;
    await fetch('/receipt', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(result) });
    cycle.textContent = result.errors.length ? result.errors.join(' / ') : 'Playback complete';
  });
}, { once: true });
button.disabled = false;
button.textContent = 'Play twenty titles';
