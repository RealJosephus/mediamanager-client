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
  t.after(() => rm(dir, { recursive: true, force: true }));
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24', '-t', '12',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-an', '-threads', '1', '-g', '24', '-bf', '0',
    '-flags:v', '+bitexact', '-fflags', '+bitexact', '-movflags', '+faststart', 'movie.mp4'], { cwd: dir });
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'movie.mp4', '-c', 'copy', '-f', 'hls', '-hls_time', '1',
    '-hls_list_size', '0', '-hls_segment_type', 'fmp4', '-hls_segment_filename', 'part%d.m4s', 'receiver.m3u8'], { cwd: dir });
  const fixture = await readFile(join(dir, 'movie.mp4'));
  const requests = [];
  const server = createEngineServer(process.env.LIBMEDIA_DIST, undefined, async (path, req, res) => {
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
  const browser = await (apple ? webkit : chromium).launch();
  t.after(async () => { await browser.close(); await new Promise(resolve => server.close(resolve)); });
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  await page.addInitScript(native => {
    window.CHEAP_DISABLE_THREAD = true;
    window.CHEAP_HEAP_INITIAL = 512;
    window.probe = { events: [], appends: 0, revoked: [] };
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
      buffer.appendBuffer = data => { probe.appends++; return append(data); };
      return buffer;
    };
  }, apple);
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const timeout = setTimeout(() => page.close(), 35000);
  t.after(() => clearTimeout(timeout));
  const result = await page.evaluate(async ({ native, data }) => {
    if (typeof ManagedMediaSource !== 'function') throw new Error('ManagedMediaSource is unavailable in this browser');
    const wait = async (label, condition) => {
      const end = performance.now() + 7000;
      do {
        if (condition()) return;
        await new Promise(resolve => setTimeout(resolve, 25));
      } while (performance.now() < end);
      throw new Error(`${label}: ${JSON.stringify({ events: probe.events.slice(-10), appends: probe.appends,
        state: probe.source?.readyState, time: document.querySelector('video')?.currentTime })}`);
    };
    const player = new AVPlayer({ container: document.querySelector('#player'), checkUseMSE: () => true,
      enableWorker: false, wasmBaseUrl: location.origin });
    let result;
    try {
      const file = new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'movie.mp4');
      await player.load(file, { nativeHlsUrl: '/receiver/receiver.m3u8' });
      const playing = player.play({ video: true, audio: false, subtitle: false });
      await wait('source buffers', () => probe.buffer);
      const video = document.querySelector('#player video');
      if (!native) {
        if (probe.appends) throw new Error('Appended before managed demand');
        probe.source.setDemand(true);
      }
      await playing;
      await wait('managed playback', () => video.currentTime > 0.1 && probe.appends >= 2);
      if (!native) {
        probe.source.setDemand(false);
        await new Promise(resolve => setTimeout(resolve, 200));
        const stopped = probe.appends;
        await new Promise(resolve => setTimeout(resolve, 450));
        if (probe.appends !== stopped) throw new Error('Continued appending after endstreaming');
        probe.source.setDemand(true);
        await wait('resumed appends', () => probe.appends > stopped);
      }
      else await wait('managed range changes', () => probe.events.includes('bufferedchange'));
      result = { types: [...video.querySelectorAll('source')].map(node => node.type),
        sameBlob: video.querySelector('source')?.src === probe.url, remote: video.disableRemotePlayback,
        fallback: video.querySelectorAll('source')[1]?.getAttribute('src'), managed: player.isMSE(),
        appends: probe.appends, events: [...new Set(probe.events)], width: video.videoWidth };
    } finally { await player.destroy(); }
    result.released = probe.revoked.includes(probe.url) && !AVPlayer.Instances.includes(player);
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
  }, { native: apple, data: fixture.toString('base64') });
  t.diagnostic(JSON.stringify({ apple, version: browser.version(), ...result, requests, errors,
    fixtureSha256: createHash('sha256').update(fixture).digest('hex') }));
  assert.deepEqual(result.types, ['video/mp4', 'application/x-mpegURL']);
  assert.equal(result.fallback, '/receiver/receiver.m3u8');
  assert.ok(result.sameBlob && result.managed && result.released);
  assert.equal(result.remote, false);
  assert.equal(result.width, 128);
  assert.ok(result.events.includes('startstreaming'));
  if (apple) assert.equal(result.hlsWidth, 128);
  else assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
});
