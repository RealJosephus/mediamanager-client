import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { stripTypeScriptTypes } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';

const apple = process.platform === 'darwin';
const engines = apple ? [webkit] : [chromium, firefox];
const type = apple ? 'video/mp4; codecs="avc1.42C00A, mp4a.40.2"' : 'video/webm; codecs="vp8, opus"';
const audioType = apple ? 'audio/mp4; codecs="mp4a.40.2"' : 'audio/webm; codecs="opus"';

for (const engine of engines) {
  test(`${engine.name()} plays direct audio, video and captions without loading a decoder heap`, { timeout: 50000 }, async t => {
    const dir = await mkdtemp(join(tmpdir(), 'mediamanager-direct-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = apple ? 'movie.mp4' : 'movie.webm';
    const encoding = apple ? ['-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac', '-movflags', '+faststart'] :
      ['-c:v', 'libvpx', '-c:a', 'libopus'];
    const alternate = apple ? ['-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000',
      '-map', '0:v', '-map', '1:a', '-map', '2:a', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn',
      '-disposition:a:0', 'default', '-disposition:a:1', '0'] : [];
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12',
      '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', ...alternate, '-t', '3', '-threads', '1',
      ...encoding, '-flags:v', '+bitexact', '-fflags', '+bitexact', file], { cwd: dir });
    const media = await readFile(join(dir, file));
    const audioFile = apple ? 'sound.m4a' : 'sound.webm';
    execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-vn', '-c:a', 'copy', audioFile], { cwd: dir });
    const files = new Map([['/movie', { bytes: media, contentType: type }],
      ['/audio', { bytes: await readFile(join(dir, audioFile)), contentType: audioType }]]);
    if (apple) {
      execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-map', '0:a:0', '-c:a', 'alac', 'album.m4a'], { cwd: dir });
      const bytes = await readFile(join(dir, 'album.m4a'));
      const probe = await inspectLocalMedia(new Blob([bytes]));
      assert.equal(probe?.contentType, 'audio/mp4; codecs="alac"');
      files.set('/lossless', { bytes, contentType: probe.contentType });
    }
    const module = stripTypeScriptTypes(await readFile(new URL('../../packages/libmedia-custom/src/native-playback.ts', import.meta.url), 'utf8'));
    const presentation = stripTypeScriptTypes(await readFile(new URL('../../packages/libmedia-custom/src/playback-presentation.ts', import.meta.url), 'utf8'));
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(req.url);
      switch (req.url) {
        case '/':
          return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><button>Play</button><main></main>');
        case '/native.js': return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(module);
        case '/playback-presentation.ts': return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(presentation);
        case '/captions.vtt': return res.writeHead(200, { 'Content-Type': 'text/vtt' }).end('WEBVTT\n\n00:00:00.000 --> 00:00:03.000\nOpening\n');
        case '/movie':
        case '/audio':
        case '/lossless': {
          const resource = files.get(req.url);
          if (!resource) return res.writeHead(404).end();
          const { bytes, contentType } = resource;
          const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
          const start = range ? Number(range[1]) : 0;
          const end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
          if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${bytes.length}` }).end();
          if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
          return res.writeHead(range ? 206 : 200, { 'Content-Type': contentType.split(';')[0], 'Accept-Ranges': 'bytes',
            'Content-Length': end - start + 1 }).end(bytes.subarray(start, end + 1));
        }
        case '/bad': return res.writeHead(200, { 'Content-Type': type.split(';')[0] }).end('invalid media');
        case '/pending': return;
        default: return res.writeHead(404).end();
      }
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.allocations = 0;
      WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) {
        allocations++;
        return Reflect.construct(target, args);
      } });
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async type => {
      const { openWebPlayback } = await import('/native.js');
      window.calls = 0;
      const container = document.querySelector('main');
      window.open = (overrides = {}, signal) => openWebPlayback({ container, signal,
        native: { url: '/movie', contentType: type, hasAudio: true,
          metadata: { title: 'Direct playback' },
          textTracks: [{ url: '/captions.vtt', language: 'en', label: 'English', default: true }], ...overrides },
        openEngine: async failure => { window.directFailure = failure; return ++window.calls; } });
      document.querySelector('button').onclick = () => { window.opening = window.open(); };
    }, type);
    await page.click('button');
    await page.evaluate(async () => { window.direct = await opening; });
    await page.waitForFunction(() => direct.video?.currentTime > 0.1 && direct.video?.textTracks[0]?.cues?.length === 1);
    const system = await page.evaluate(() => {
      const container = document.querySelector('main');
      const overlay = document.createElement('span');
      overlay.textContent = 'Overlay'; container.append(overlay);
      direct.setImmersive(true);
      const bounds = container.getBoundingClientRect();
      const result = { width: bounds.width, height: bounds.height, viewport: [innerWidth, innerHeight],
        overlay: overlay.isConnected && direct.video.parentNode === overlay.parentNode, audio: navigator.audioSession?.type,
        media: navigator.mediaSession?.playbackState, title: navigator.mediaSession?.metadata?.title };
      direct.setImmersive(false); overlay.remove();
      return { ...result, restored: container.style.position === '' };
    });
    assert.deepEqual([system.width, system.height], system.viewport);
    assert.ok(system.overlay && system.restored);
    if (system.audio !== undefined) assert.equal(system.audio, 'playback');
    if (system.media !== undefined) {
      assert.equal(system.media, 'playing'); assert.equal(system.title, 'Direct playback');
    }
    if (apple) {
      const switched = await page.evaluate(async () => {
        const { audio, video } = direct;
        const native = Array.from(video.audioTracks);
        const choices = audio.tracks;
        const previous = audio.selected();
        const next = choices.find(track => track.id !== previous);
        video.pause();
        const time = video.currentTime;
        await audio.select(next.id);
        const index = choices.indexOf(next);
        const result = { languages: choices.map(track => track.language), selected: audio.selected() === next.id,
          exclusive: native.every((track, i) => track.enabled === (i === index)), held: video.paused && video.currentTime === time };
        await audio.select(previous);
        return { ...result, restored: audio.selected() === previous, time };
      });
      assert.equal(switched.languages.length, 2);
      assert.equal(new Set(switched.languages).size, 2);
      assert.ok(switched.selected && switched.exclusive && switched.held && switched.restored, JSON.stringify(switched));
      await page.evaluate(() => direct.play());
      await page.waitForFunction(time => direct.video.currentTime > time + 0.1, switched.time);
    }
    await page.waitForFunction(() => direct.video.ended);
    const replay = await page.evaluate(async () => {
      const { video } = direct;
      direct.setImmersive(true);
      const presented = new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('Missing video frame after natural end')), 12000);
        const observe = () => video.requestVideoFrameCallback((_, frame) => {
          if (video.seeking || video.ended || frame.mediaTime === 0) { observe(); return; }
          clearTimeout(timer);
          resolve({ time: frame.mediaTime, duration: video.duration, width: frame.width, height: frame.height });
        });
        observe();
      });
      const [frame] = await Promise.all([presented, direct.play()]);
      direct.setImmersive(false);
      return frame;
    });
    assert.ok(replay.time > 0 && replay.time < replay.duration);
    assert.deepEqual([replay.width, replay.height], [128, 72]);
    const initial = await page.evaluate(() => {
      const { video } = direct;
      const result = { route: direct.route, width: video.videoWidth, height: video.videoHeight,
        language: video.textTracks[0].language, label: video.textTracks[0].cues[0].text, inline: video.playsInline,
        ownsAudio: !video.muted && !video.disablePictureInPicture, calls, allocations };
      direct.destroy(); direct.destroy();
      return { ...result, released: !video.isConnected && !video.hasAttribute('src') && !video.children.length };
    });
    assert.deepEqual(initial, { route: 'native', width: 128, height: 72, language: 'en', label: 'Opening', inline: true,
      ownsAudio: true, calls: 0, allocations: 0, released: true });
    assert.ok(requests.includes('/captions.vtt'));
    // Reproduce the stationary zero clock observed in a Home Screen replay.
    // Keep the natural end, reload, second decode and frame delivery native.
    await page.evaluate(async () => { window.again = await window.open({ startTime: 2.4 }); });
    await page.waitForFunction(() => again.video.ended);
    const recovered = await page.evaluate(async () => {
      const { video, audio } = again;
      const selected = audio?.selected();
      video.playbackRate = 1.25;
      video.textTracks[0].mode = 'disabled';
      let loads = 0;
      Object.defineProperty(video, 'currentTime', { configurable: true, value: 0 });
      video.addEventListener('emptied', () => { loads++; delete video.currentTime; });
      await again.play();
      const frame = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('No frame after restarting a stationary replay')), 8000);
        const next = () => video.requestVideoFrameCallback((_, frame) => {
          if (!frame.mediaTime || video.seeking) { next(); return; }
          clearTimeout(timer);
          resolve({ width: frame.width, height: frame.height, time: frame.mediaTime });
        });
        next();
      });
      const state = { frame, loads, rate: video.playbackRate, captions: video.textTracks[0].mode,
        audio: selected === audio?.selected(), playing: !video.paused && !video.ended, attached: video.isConnected };
      again.destroy();
      return state;
    });
    assert.ok(recovered.frame.time > 0 && recovered.frame.time < 2.4, JSON.stringify(recovered));
    assert.deepEqual([recovered.frame.width, recovered.frame.height, recovered.loads, recovered.rate, recovered.captions,
      recovered.audio, recovered.playing, recovered.attached], [128, 72, 1, 1.25, 'disabled', true, true, true]);
    // A Home Screen app can deliver 'playing' while its implicit rewind
    // remains in the seeking state indefinitely. Suppress only the observed
    // completion and clock. Frame delivery after reload must still be real.
    for (const scrub of [false, true]) {
      await page.evaluate(async () => { window.rewind = await window.open({ startTime: 2.4 }); });
      await page.waitForFunction(() => rewind.video.ended);
      const state = await page.evaluate(async scrub => {
        const { video } = rewind;
        let loads = 0;
        const stall = new AbortController();
        const release = () => {
          stall.abort();
          for (const name of ['currentTime', 'seeking', 'readyState']) delete video[name];
        };
        video.addEventListener('emptied', () => { loads++; release(); });
        video.addEventListener('seeked', event => event.stopImmediatePropagation(), { signal: stall.signal });
        for (const [name, value] of Object.entries({ currentTime: 0, seeking: true, readyState: video.HAVE_ENOUGH_DATA }))
          Object.defineProperty(video, name, { configurable: true, value });
        const playing = new Promise(resolve => video.addEventListener('playing', resolve, { once: true }));
        const replay = rewind.play();
        await playing;
        if (scrub) {
          video.dispatchEvent(new Event('seeking'));
          video.dispatchEvent(new Event('seeking'));
          video.playbackRate = 0.5;
          await new Promise(resolve => setTimeout(resolve, 1750));
          video.pause();
        }
        await replay;
        release();
        let pixels;
        if (!scrub) pixels = await new Promise((resolve, reject) => {
          const timer = setTimeout(() => reject(Error('No frame after unfinished rewind')), 8000);
          const next = () => video.requestVideoFrameCallback((_, frame) => {
            if (frame.mediaTime <= 0 || video.seeking) { next(); return; }
            clearTimeout(timer);
            resolve([frame.width, frame.height]);
          });
          next();
        });
        const result = [loads, video.paused, pixels ?? null];
        rewind.destroy();
        return result;
      }, scrub);
      assert.deepEqual(state, scrub ? [0, true, null] : [1, false, [128, 72]]);
    }
    await page.evaluate(async () => { window.held = await window.open({ startTime: 2.4 }); });
    await page.waitForFunction(() => held.video.ended);
    await page.evaluate(() => { window.traceReplay = video => {
      const start = performance.now(), trace = [];
      const record = name => trace.push([name, Math.round(performance.now() - start),
        video.paused, video.ended, video.seeking, video.readyState]);
      record('eof');
      for (const name of ['play', 'playing', 'waiting', 'pause', 'ended', 'emptied', 'seeking', 'seeked']) {
        video.addEventListener(name, () => record(name));
      }
      const load = video.load.bind(video);
      video.load = () => { record('reload'); load(); };
      return { trace, record };
    }; });
    const pausedReplay = await page.evaluate(async () => {
      const { video } = held;
      let loads = 0;
      const { trace, record } = window.traceReplay(video);
      video.addEventListener('emptied', () => loads++);
      Object.defineProperty(video, 'currentTime', { configurable: true, value: 0 });
      const playing = new Promise(resolve => video.addEventListener('playing', resolve, { once: true }));
      const replay = held.play();
      await playing;
      record('user-pause');
      video.pause();
      await replay;
      await new Promise(resolve => setTimeout(resolve, 1700));
      const result = { loads, paused: video.paused, trace: [...trace] };
      held.destroy();
      return result;
    });
    assert.deepEqual([pausedReplay.loads, pausedReplay.paused], [0, true], JSON.stringify(pausedReplay.trace));
    assert.equal(pausedReplay.trace.some(([name]) => name === 'reload'), false, JSON.stringify(pausedReplay.trace));
    await page.evaluate(async () => { window.buffering = await window.open({ startTime: 2.4 }); });
    await page.waitForFunction(() => buffering.video.ended);
    const interrupted = await page.evaluate(async () => {
      const { video } = buffering;
      let loads = 0;
      const { trace, record } = window.traceReplay(video);
      video.addEventListener('emptied', () => loads++);
      Object.defineProperty(video, 'currentTime', { configurable: true, value: 0 });
      const playing = new Promise(resolve => video.addEventListener('playing', resolve, { once: true }));
      const replay = buffering.play();
      await playing;
      video.playbackRate = 0.5;
      // Keep the native decoder and interrupt only the observed readiness.
      // Neither side of the interruption is long enough to qualify as a stall.
      await new Promise(resolve => setTimeout(resolve, 600));
      video.dispatchEvent(new Event('waiting'));
      await new Promise(resolve => setTimeout(resolve, 1100));
      video.dispatchEvent(new Event('playing'));
      await new Promise(resolve => setTimeout(resolve, 150));
      record('user-pause');
      video.pause();
      await replay;
      const result = { loads, paused: video.paused, ended: video.ended, trace: [...trace] };
      buffering.destroy();
      return result;
    });
    const { trace, ...state } = interrupted;
    assert.deepEqual(state, { loads: 0, paused: true, ended: false }, JSON.stringify(trace));
    assert.equal(trace.some(([name]) => name === 'reload'), false, JSON.stringify(trace));
    if (apple) {
      // Force one stationary, buffered clock while switching. The native file,
      // second decode, track identities, subtitles and playback rate are real.
      await page.evaluate(async () => { window.stalled = await window.open(); });
      await page.waitForFunction(() => stalled.video.currentTime > .1 && stalled.video.buffered.length && stalled.video.seekable.length);
      const target = await page.evaluate(async () => {
        const { video, audio } = stalled;
        video.playbackRate = 1.25;
        video.textTracks[0].mode = 'disabled';
        const track = audio.tracks.find(track => track.id !== audio.selected());
        Object.defineProperty(video, 'currentTime', { configurable: true, value: .4 });
        video.addEventListener('emptied', () => { delete video.currentTime; window.reloaded = true; }, { once: true });
        await audio.select(track.id);
        return track;
      });
      await page.waitForFunction(() => window.reloaded && stalled.video.currentTime > .55 && !stalled.video.seeking);
      assert.deepEqual(await page.evaluate(() => {
        const { video, audio } = stalled;
        const values = [audio.tracks.find(track => track.id === audio.selected()), video.playbackRate, video.textTracks[0].mode, video.paused];
        stalled.destroy();
        return values;
      }), [target, 1.25, 'disabled', false]);
    }
    const manifestRoutes = await page.evaluate(async type => {
      const { openWebPlayback } = await import('/native.js');
      const options = { container: document.querySelector('main'), native: { url: '/movie', contentType: type,
        hasAudio: true, groupTransport: {} }, preferManifestEngine: true };
      const controlled = await openWebPlayback({ ...options, openEngine: async () => 'variants' });
      let attempts = 0;
      const system = await openWebPlayback({ ...options, openEngine: async () => {
        attempts++;
        throw new DOMException('Platform decoder required', 'NotSupportedError');
      } });
      const fallback = system.route;
      system.destroy();
      return { controlled, attempts, fallback, remaining: options.container.querySelectorAll('video').length };
    }, type);
    assert.deepEqual(manifestRoutes, { controlled: { route: 'engine', session: 'variants' }, attempts: 1, fallback: 'native', remaining: 0 });
    const fallback = await page.evaluate(async () => {
      const high10 = await window.open({ url: '/forbidden', contentType: 'video/mp4; codecs="avc1.6E001F"' });
      const broken = await window.open({ url: '/bad' });
      const controller = new AbortController();
      const pending = window.open({ url: '/pending' }, controller.signal);
      // A server that has supplied no bytes must stay on the original route beyond the decoder deadline.
      await new Promise(resolve => setTimeout(resolve, 1700));
      controller.abort('switch title');
      const reason = await pending.catch(value => value);
      return { routes: [high10, broken], reason, nodes: document.querySelector('main').children.length, calls, allocations };
    });
    assert.deepEqual(fallback, { routes: [{ route: 'engine', session: 1 }, { route: 'engine', session: 2 }],
      reason: 'switch title', nodes: 0, calls: 2, allocations: 0 });
    for (const [url, { contentType }] of files) {
      if (!contentType.startsWith('audio/')) continue;
      await page.evaluate(options => {
        document.querySelector('button').onclick = () => { window.opening = window.open({ ...options, textTracks: [] }); };
      }, { url, contentType });
      await page.click('button');
      await page.evaluate(async () => { window.direct = await opening; });
      await page.waitForFunction(() => direct.route !== 'native' || direct.video.currentTime > 0.1);
      const music = await page.evaluate(() => {
        if (direct.route !== 'native') return { route: direct.route, failure: window.directFailure };
        try { return { route: direct.route, width: direct.video.videoWidth, playing: !direct.video.paused, calls, allocations }; }
        finally { direct.destroy(); }
      });
      assert.deepEqual(music, { route: 'native', width: 0, playing: true, calls: 2, allocations: 0 }, contentType);
    }
    await page.evaluate(() => {
      Object.defineProperty(HTMLVideoElement.prototype, 'requestVideoFrameCallback', { value: undefined });
      document.querySelector('button').onclick = () => { window.opening = window.open({ textTracks: [] }); };
    });
    for (const counters of ['actual', 'zero', 'dropped', 'missing']) {
      if (counters !== 'actual') await page.evaluate(mode => {
        const frames = mode === 'dropped' ? 8 : 0;
        Object.defineProperty(HTMLVideoElement.prototype, 'getVideoPlaybackQuality', { configurable: true,
          value: mode === 'missing' ? undefined : () => ({ totalVideoFrames: frames, droppedVideoFrames: frames }) });
      }, counters);
      // Each audible title must have its own user gesture, including after a first-frame timeout.
      await page.click('button');
      const observed = await page.evaluate(async mode => {
        const session = await opening;
        if (session.route !== 'native') return { route: session.route, failure: window.directFailure,
          remaining: document.querySelectorAll('video').length };
        try {
          if (mode === 'missing') return { route: session.route };
          const video = session.video, canvas = document.createElement('canvas');
          canvas.width = video.videoWidth; canvas.height = video.videoHeight;
          const context = canvas.getContext('2d');
          context.drawImage(video, 0, 0);
          const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
          return { route: session.route, displayed: data.some((value, i) => i % 4 !== 3 && value > 128) };
        } finally { session.destroy(); }
      }, counters);
      const expected = counters === 'dropped' ? { route: 'engine', failure: 'first-frame-timeout', remaining: 0 }
        : counters === 'missing' ? { route: 'native' } : { route: 'native', displayed: true };
      assert.deepEqual(observed, expected, counters + ' frame counters: ' + JSON.stringify(observed));
    }
    assert.ok(!requests.some(url => url === '/forbidden' || /avplayer|\.wasm/.test(url)));
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ engine: engine.name(), version: browser.version(),
      sha256: createHash('sha256').update(media).digest('hex'), ...initial, system, requests }));
  });
}
