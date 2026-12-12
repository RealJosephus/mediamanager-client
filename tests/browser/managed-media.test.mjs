import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createEngineServer } from './engine-server.mjs';

const apple = process.env.MANAGED_BROWSER === 'webkit';
test(apple ? 'WebKit plays a managed source with an independently playable HLS alternative'
  : 'native SourceBuffer appends follow injected managed demand and preserve the HLS alternative', { timeout: 60000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mediamanager-managed-'));
  let browser, server;
  t.after(async () => {
    try { await browser?.close(); }
    finally {
      try {
        if (server?.listening) {
          const closed = new Promise(resolve => server.close(resolve));
          server.closeAllConnections();
          await closed;
        }
      } finally { await rm(dir, { recursive: true, force: true }); }
    }
  });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24', '-t', '12',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-an', '-threads', '1', '-g', '24', '-bf', '0',
    '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+faststart', 'movie.mp4'], { cwd: dir });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'movie.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '1',
    '-hls_list_size', '0', '-hls_segment_type', 'fmp4', '-hls_segment_filename', 'part%d.m4s', 'receiver.m3u8'], { cwd: dir });
  const fixture = await readFile(join(dir, 'movie.mp4'));
  const requests = [];
  server = createEngineServer(process.env.LIBMEDIA_DIST, undefined, async (path, req, res) => {
    const name = /^\/receiver\/(receiver\.m3u8|init\.mp4|part\d+\.m4s)$/.exec(path)?.[1];
    if (!name) return false;
    requests.push(name);
    const bytes = await readFile(join(dir, name));
    res.setHeader('Content-Type', name.endsWith('.m3u8') ? 'application/vnd.apple.mpegurl' : 'video/mp4');
    res.setHeader('Accept-Ranges', 'bytes');
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
    if (start > end) res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
    else {
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      res.setHeader('Content-Length', end - start + 1);
      res.writeHead(range ? 206 : 200).end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    return true;
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  browser = apple ? await webkit.launch({ headless: false }) : await chromium.launch();
  const page = await browser.newPage(), errors = [];
  const failedResources = new Map();
  page.on('response', response => {
    if (response.status() < 400) return;
    const key = response.status() + ' ' + new URL(response.url()).pathname;
    failedResources.set(key, (failedResources.get(key) ?? 0) + 1);
  });
  t.after(() => t.diagnostic(JSON.stringify({ failedResources: Object.fromEntries(failedResources), receiverRequests: requests })));
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => {
    if (message.type() === 'error' && !message.text().startsWith('Failed to load resource')) t.diagnostic(message.text());
  });
  await page.addInitScript(native => {
    window.CHEAP_DISABLE_THREAD = true;
    window.CHEAP_HEAP_INITIAL = 512;
    window.probe = { events: [], appends: 0, revoked: [], seeks: [] };
    document.addEventListener('seeking', event => {
      if (event.target instanceof HTMLVideoElement) probe.seeks.push(event.target.currentTime);
    }, true);
    if (!native) {
      class ControlledSource extends MediaSource {
        streaming = false;
        onstartstreaming = null;
        setDemand(value) { this.streaming = value; this.dispatchEvent(new Event(value ? 'startstreaming' : 'endstreaming')); }
      }
      Object.defineProperty(window, 'ManagedMediaSource', { value: ControlledSource, configurable: true });
    }
    if (typeof ManagedMediaSource !== 'function') return;
    const createUrl = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = source => {
      const url = createUrl(source);
      if (source instanceof ManagedMediaSource) {
        probe.source = source; probe.url = url;
        for (const name of ['sourceopen', 'startstreaming', 'endstreaming']) {
          source.addEventListener(name, () => probe.events.push(name));
        }
      }
      return url;
    };
    URL.revokeObjectURL = url => { probe.revoked.push(url); revoke(url); };
    const add = ManagedMediaSource.prototype.addSourceBuffer;
    ManagedMediaSource.prototype.addSourceBuffer = function(type) {
      const buffer = add.call(this, type);
      probe.buffer = buffer;
      buffer.addEventListener('bufferedchange', () => probe.events.push('bufferedchange'));
      const append = buffer.appendBuffer.bind(buffer);
      buffer.appendBuffer = data => {
        probe.appends++;
        const result = append(data);
        if (!native && probe.injectLateEnd) queueMicrotask(() => {
          if (!buffer.updating) return;
          // A completion queued by abort() can arrive after a new append begins.
          probe.lateEnds++;
          buffer.dispatchEvent(new Event('updateend'));
        });
        return result;
      };
      return buffer;
    };
  }, apple);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  await page.bringToFront();
  const timeout = setTimeout(() => page.close(), 35000);
  t.after(() => clearTimeout(timeout));
  await page.evaluate(async data => {
    if (typeof ManagedMediaSource !== 'function') throw new Error('ManagedMediaSource is unavailable in this browser');
    const player = window.managedPlayer = new AVPlayer({ container: document.querySelector('#player'), checkUseMSE: () => true,
      enableWorker: false, wasmBaseUrl: location.origin });
    const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'movie.mp4');
    await player.load(file, { nativeHlsUrl: '/receiver/receiver.m3u8' });
    const start = document.createElement('button');
    start.textContent = 'Play managed video';
    start.onclick = () => { window.managedPlay = player.play({ video: true, audio: false, subtitle: false }); };
    document.body.append(start);
  }, fixture.toString('base64'));
  await page.getByRole('button', { name: 'Play managed video' }).click();
  const result = await page.evaluate(async native => {
    const wait = async (label, condition) => {
      const end = performance.now() + 10000;
      do {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (performance.now() < end);
      const video = document.querySelector('#player video');
      throw new Error(`${label}: ${JSON.stringify({ events: [...new Set(probe.events)], appends: probe.appends,
        state: probe.source?.readyState, time: video?.currentTime, paused: video?.paused, seeks: probe.seeks,
        width: video?.videoWidth, ready: video?.readyState, error: video?.error?.message, rate: video?.playbackRate,
        visible: document.visibilityState, focus: document.hasFocus(), frames: video?.getVideoPlaybackQuality?.().totalVideoFrames,
        buffered: video && Array.from({ length: video.buffered.length }, (_, i) => [video.buffered.start(i), video.buffered.end(i)]) })}`);
    };
    const player = window.managedPlayer;
    let result;
    try {
      await wait('source buffers', () => probe.buffer);
      const video = document.querySelector('#player video');
      let frame;
      video.requestVideoFrameCallback((_, metadata) => { frame = { width: metadata.width, height: metadata.height }; });
      if (!native) {
        if (probe.appends) throw new Error('Appended before managed demand');
        probe.source.setDemand(true);
      }
      await window.managedPlay;
      await wait('managed playback', () => frame && video.currentTime > 0.1 && probe.appends >= 2);
      if (!native) {
        probe.source.setDemand(false);
        await new Promise(resolve => setTimeout(resolve, 200));
        const stopped = probe.appends;
        await new Promise(resolve => setTimeout(resolve, 450));
        if (probe.appends !== stopped) throw new Error('Continued appending after endstreaming');
        probe.source.setDemand(true);
        await wait('resumed appends', () => probe.appends > stopped);
        probe.injectLateEnd = true;
        probe.lateEnds = 0;
        for (const target of [7, 2, 8, 1]) {
          await player.seek(BigInt(target * 1000));
          await wait('reversed seek ' + target, () => !video.seeking && video.readyState >= 2 &&
            video.currentTime >= target - 0.1 && video.currentTime < target + 1);
        }
        if (!probe.lateEnds) throw Error('No overlapping SourceBuffer completions were exercised');
        probe.injectLateEnd = false;
      }
      else await wait('managed range changes', () => probe.events.includes('bufferedchange'));
      result = { types: [...video.querySelectorAll('source')].map(node => node.type),
        sameBlob: video.querySelector('source')?.src === probe.url, remote: video.disableRemotePlayback,
        fallback: video.querySelectorAll('source')[1]?.getAttribute('src'), managed: player.isMSE(),
        appends: probe.appends, lateEnds: probe.lateEnds, events: [...new Set(probe.events)], seeks: probe.seeks, time: video.currentTime, frame, width: video.videoWidth };
    } finally {
      if (!native) probe.source.setDemand(false);
      await player.destroy();
    }
    const appendsAtClose = probe.appends;
    await new Promise(resolve => setTimeout(resolve, 120));
    result.appendsAfterClose = probe.appends - appendsAtClose;
    result.released = probe.revoked.includes(probe.url) && !AVPlayer.Instances.includes(player) && !document.querySelector('#player video');
    if (native) {
      const receiver = document.createElement('video');
      receiver.muted = true; receiver.playsInline = true; receiver.src = '/receiver/receiver.m3u8';
      document.body.appendChild(receiver);
      try {
        await receiver.play();
        await wait('HLS fallback playback', () => receiver.currentTime > 0);
        result.hlsWidth = receiver.videoWidth;
      } finally { receiver.removeAttribute('src'); receiver.load(); receiver.remove(); }
    }
    return result;
  }, apple);
  t.diagnostic(JSON.stringify({ apple, version: browser.version(), ...result, requests, errors,
    fixtureSha256: createHash('sha256').update(fixture).digest('hex') }));
  assert.deepEqual(result.types, ['video/mp4', 'application/x-mpegURL']);
  assert.equal(result.fallback, '/receiver/receiver.m3u8');
  assert.ok(result.sameBlob && result.managed && result.released);
  assert.equal(result.appendsAfterClose, 0);
  assert.equal(result.remote, false);
  assert.equal(result.width, 128);
  assert.ok(result.time > 0.1);
  const missingDecoderRequests = [...failedResources].filter(([key]) => /^404 \/decode\/h264.*\.wasm$/.test(key))
    .reduce((total, [, count]) => total + count, 0);
  assert.ok(missingDecoderRequests <= 1, 'Stream analysis repeatedly fetched the same missing optional decoder');
  assert.deepEqual(result.frame, { width: 128, height: 72 });
  assert.ok(result.events.includes('startstreaming'));
  if (apple) assert.equal(result.hlsWidth, 128);
  else assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});
