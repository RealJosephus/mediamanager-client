import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createEngineServer } from './engine-server.mjs';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { chromium, firefox, webkit } from 'playwright';
import { PNG } from 'pngjs';
import { serveHlsFixture } from './hls-fixture.mjs';
import { verifyHdrBoxes, withHdrBoxes } from './mp4-metadata.mjs';

const engineDist = process.env.LIBMEDIA_DIST;
const fixture = process.env.VP8_FIXTURE;
if (!engineDist || !fixture) throw new Error('Set LIBMEDIA_DIST and VP8_FIXTURE to the built player and sample.');

const server = createEngineServer(engineDist);

before(() => new Promise(resolve => server.listen(0, '127.0.0.1', resolve)));
after(() => new Promise(resolve => server.close(resolve)));

test('plays through actual heap pressure and resumes read-ahead when allocations are freed', { timeout: 35000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_MAXIMUM = 2048; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const bytes = await readFile(fixture);
  const result = await page.evaluate(async data => {
    const { Allocator, Config, Memory } = window.CHeap;
    const measure = Allocator.getUsedBytes.bind(Allocator);
    const maximum = Config.HEAP_MAXIMUM * 65536;
    let highProbes = 0, lowProbes = 0, reservation = 0, freedAt = 0, timer, timeout, high, low, committed;
    const player = new AVPlayer({ container: document.querySelector('#player'), checkUseMSE: () => false,
      enableWorker: false, enableWebGPU: false, enableWebCodecs: true, wasmBaseUrl: location.origin });
    try {
      await player.load(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'pressure.webm'));
      reservation = Allocator.malloc(Math.ceil(maximum * 0.81 - measure()));
      if (!reservation) throw Error('Cannot create a constrained heap fixture');
      high = measure();
      Allocator.getUsedBytes = () => {
        const used = measure();
        if (used >= maximum * 0.8) highProbes++;
        if (used < maximum * 0.65) lowProbes++;
        return used;
      };
      const ended = new Promise((resolve, reject) => {
        player.on(AVPlayer.Events.ENDED, resolve);
        player.on(AVPlayer.Events.ERROR, () => reject(Error('Playback under pressure failed')));
        timeout = setTimeout(() => reject(Error('Demux demand did not drain the queue')), 15000);
      });
      timer = setInterval(() => {
        const count = Number(player.getStats().videoFrameRenderCount);
        if (reservation && count >= 4) {
          freedAt = count;
          Allocator.free(reservation);
          reservation = 0;
          low = measure();
          committed = Memory.buffer.byteLength;
        }
      }, 20);
      await Promise.all([ended, player.play({ audio: false, video: true, subtitle: false })]);
      return { maximum, high, low, committed, highProbes, lowProbes, freedAt, rendered: Number(player.getStats().videoFrameRenderCount) };
    } finally {
      clearInterval(timer); clearTimeout(timeout);
      if (reservation) Allocator.free(reservation);
      Allocator.getUsedBytes = measure;
      await player.destroy();
    }
  }, bytes.toString('base64'));
  t.diagnostic(JSON.stringify({ browser: browser.version(), sha256: createHash('sha256').update(bytes).digest('hex'), ...result }));
  assert.deepEqual(errors, []);
  assert.ok(result.high >= result.maximum * 0.8 && result.low < result.maximum * 0.65);
  assert.ok(result.committed >= result.high);
  assert.ok(result.highProbes > 0 && result.lowProbes > 0);
  assert.ok(result.freedAt >= 4 && result.freedAt < result.rendered && result.rendered >= 23);
});

test('a constrained WebCodecs player releases every native frame and keeps at most three live', { timeout: 35000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage(), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.CHEAP_DISABLE_THREAD = true;
    Object.defineProperty(navigator, 'deviceMemory', { value: 4 });
    const Native = VideoDecoder, close = VideoFrame.prototype.close, live = new Set();
    window.frameCounts = { decoded: 0, closed: 0, peak: 0 };
    // The hosted machine has a software VP8 decoder. Keep actual VideoFrames and their transfer/close lifecycle.
    const hosted = config => ({ ...config, hardwareAcceleration: 'prefer-software' });
    window.VideoDecoder = class extends Native {
      static isConfigSupported(config) { return Native.isConfigSupported(hosted(config)); }
      constructor(callbacks) {
        super({ ...callbacks, output(frame) {
          live.add(frame.timestamp); frameCounts.decoded++; frameCounts.peak = Math.max(frameCounts.peak, live.size);
          callbacks.output(frame);
        } });
      }
      configure(config) { super.configure(hosted(config)); }
    };
    VideoFrame.prototype.close = function() {
      if (live.delete(this.timestamp)) frameCounts.closed++;
      return close.call(this);
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const bytes = await readFile(fixture);
  const result = await page.evaluate(async data => {
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin, enableWebGPU: false,
      enableWorker: false, enableWebCodecs: true, enableHardware: true, checkUseMSE: () => false });
    let timeout, rendered, paths;
    try {
      await player.load(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'movie.webm'));
      const ended = new Promise((resolve, reject) => {
        player.on(AVPlayer.Events.ENDED, resolve);
        player.on(AVPlayer.Events.ERROR, () => reject(Error('Frame-limited playback failed')));
        timeout = setTimeout(() => reject(Error('No progress with frame limit: ' + JSON.stringify(window.frameCounts))), 15000);
      });
      await Promise.all([ended, player.play({ audio: false, video: true, subtitle: false })]);
      rendered = Number(player.getStats().videoFrameRenderCount);
      paths = player.getPlaybackPaths();
    } finally { clearTimeout(timeout); await player.destroy(); }
    return { ...window.frameCounts, rendered, paths };
  }, bytes.toString('base64'));
  t.diagnostic(JSON.stringify({ browser: browser.version(), ...result, sha256: createHash('sha256').update(bytes).digest('hex') }));
  assert.deepEqual(errors, []);
  assert.equal(result.decoded, 24); assert.equal(result.closed, 24);
  assert.equal(result.paths.videoDecoder, 'WebCodecs');
  assert.equal(result.paths.videoRenderer, 'Canvas2D');
  assert.equal(result.paths.audioDecoder, undefined);
  assert.ok(result.peak > 0 && result.peak <= 3);
  assert.ok(result.rendered >= 23);
});

for (const failure of ['blocked queue', 'blocked flush', 'decoder error']) {
  test(`replays the original VP8 stream in WASM after a hardware ${failure}`, { timeout: 35000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage(), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(failure => {
      window.CHEAP_DISABLE_THREAD = true;
      window.probe = { submissions: 0, closed: 0, first: 0, elapsed: 0, flush: 0 };
      window.VideoDecoder = class extends EventTarget {
        state = 'unconfigured';
        constructor(callbacks) { super(); this.callbacks = callbacks; }
        static async isConfigSupported(config) { return { config, supported: config.hardwareAcceleration === 'prefer-hardware' }; }
        configure() { this.state = 'configured'; }
        reset() { this.state = 'unconfigured'; }
        decode() {
          if (!probe.submissions++) probe.first = performance.now();
          if (failure === 'decoder error' && probe.submissions === 2) {
            queueMicrotask(() => this.callbacks.error(new DOMException('Injected decoder error', 'EncodingError')));
          }
        }
        get decodeQueueSize() { return failure === 'blocked queue' ? probe.submissions : 0; }
        flush() { probe.flush++; return new Promise(resolve => { this.finish = resolve; }); }
        close() { this.state = 'closed'; probe.closed++; probe.elapsed = performance.now() - probe.first; this.finish?.(); }
      };
    }, failure);
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const bytes = await readFile(fixture);
    const outcome = await page.evaluate(async data => {
      const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: true, enableHardware: true, enableWorker: false, enableWebGPU: false });
      let timeout;
      try {
        await player.load(new File([Uint8Array.from(atob(data), c => c.charCodeAt(0))], 'movie.webm'));
        const ended = new Promise((resolve, reject) => {
          player.on(AVPlayer.Events.ENDED, resolve);
          player.on(AVPlayer.Events.ERROR, () => reject(Error('Player failed after hardware startup')));
          timeout = setTimeout(() => reject(Error('Decoder fallback stalled: ' + JSON.stringify(probe))), 15000);
        });
        await Promise.all([ended, player.play({ video: true, audio: false, subtitle: false })]);
        const stats = player.getStats();
        return { ...probe, paths: player.getPlaybackPaths(), decoded: Number(stats.videoFrameDecodeCount), rendered: Number(stats.videoFrameRenderCount) };
      } finally { clearTimeout(timeout); await player.destroy(); }
    }, bytes.toString('base64'));
    assert.deepEqual(errors, []);
    assert.equal(outcome.closed, 1);
    assert.equal(outcome.paths.videoDecoder, 'WASM');
    assert.equal(outcome.paths.videoRenderer, 'WebGL');
    assert.equal(outcome.decoded, 24);
    assert.ok(outcome.rendered > 0);
    if (failure === 'blocked flush') assert.equal(outcome.flush, 1);
    if (failure !== 'decoder error') assert.ok(outcome.elapsed >= 1450 && outcome.elapsed < 2500, JSON.stringify(outcome));
    t.diagnostic(JSON.stringify({ failure, browser: browser.version(), ...outcome,
      fixtureSha256: createHash('sha256').update(bytes).digest('hex') }));
  });
}

test('10-bit WebGL interpolates a sharp luma step without sampling padded Y or UV columns', { timeout: 60000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
  await page.goto('http://127.0.0.1:' + server.address().port + '/');
  const bytes = await readFile(join(process.env.COLOR_FIXTURE_DIR, 'padded10.mkv'));
  await page.evaluate(async base64 => {
    const container = document.querySelector('#player');
    container.style.width = '564px';
    container.style.height = '324px';
    window.player = new AVPlayer({ container, wasmBaseUrl: location.origin, enableWebCodecs: false, enableWebGPU: false,
      enableWorker: false, checkUseMSE: () => false });
    await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'padded10.mkv'));
    await player.play({ video: true, audio: false, subtitle: false });
  }, bytes.toString('base64'));
  await page.waitForFunction(() => Number(player.getStats().videoFrameRenderCount) >= 2);
  assert.equal(await page.evaluate(() => player.getPlaybackPaths().videoRenderer), 'WebGL');
  await page.evaluate(() => player.pause());
  const { data, width, height } = PNG.sync.read(await page.locator('#player').screenshot());
  await page.evaluate(() => player.destroy());
  assert.deepEqual([width, height], [564, 324]);
  const rgb = x => [...data.subarray((width * (height / 2) + x) * 4, (width * (height / 2) + x) * 4 + 3)];
  const step = Array.from({ length: 16 }, (_, i) => rgb(width / 2 - 8 + i)[0]);
  const edge = Array.from({ length: 8 }, (_, i) => rgb(width - 1 - i));
  t.diagnostic(JSON.stringify({ step, edge }));
  assert.ok(step[0] < 15 && step.at(-1) > 235);
  assert.ok(new Set(step.filter(value => value > 15 && value < 235)).size >= 3, 'Expected bilinear interpolation');
  assert.ok(edge.every(pixel => Math.min(...pixel) > 235 && Math.max(...pixel) - Math.min(...pixel) < 10),
    'The final pixel must stay neutral white');
  assert.deepEqual(errors, []);
});

for (const [name, engine] of Object.entries({ chromium, firefox, webkit })) {
  test(`${name} links the runtime heap and consumes a VP8 video`, { timeout: 90000 }, async t => {
    const browser = await engine.launch(name === 'firefox' ? {
      headless: false, firefoxUserPrefs: { 'webgl.force-enabled': true },
    } : {});
    t.after(() => browser.close());
    const page = await browser.newPage();
    const pageErrors = new Map();
    page.on('pageerror', error => {
      if (!pageErrors.has(error.message)) pageErrors.set(error.message, error.stack);
    });
    await page.addInitScript(() => {
      window.CHEAP_HEAP_INITIAL = 256;
      window.CHEAP_HEAP_MAXIMUM = 4096;
      window.CHEAP_DISABLE_THREAD = true;
    });
    const decoderRequests = [];
    await page.route('**/decode/vp8*.wasm', async route => {
      decoderRequests.push(route.request().url());
      if (name === 'chromium') await route.fulfill({ status: 404, body: 'Missing decoder' });
      else await route.continue();
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);

    const failed = await page.evaluate(async () => {
      try {
        await AVPlayer.Util.compile({ source: location.origin + '/missing-decoder.wasm' });
        return null;
      } catch (error) {
        return String(error);
      }
    });
    assert.match(failed, /HTTP 404/);
    await page.evaluate(async () => {
      if (!crossOriginIsolated) throw new Error('Shared memory requires an isolated origin');
      if (!document.createElement('canvas').getContext('webgl')) throw new Error('WebGL is unavailable');
      for (const flags of [1, 3]) {
        for (const enableThread of [true, false]) {
          // A one-memory module lets the linker distinguish the rewritten import from the original flags.
          const bytes = Uint8Array.of(0,97,115,109,1,0,0,0, 2,16,1,3,101,110,118,6,109,101,109,111,114,121,2,flags,1,2);
          const { module } = await AVPlayer.Util.compile({ source: bytes }, { enableThread });
          const memory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: enableThread });
          await WebAssembly.instantiate(module, { env: { memory } });
          const wrongMemory = new WebAssembly.Memory({ initial: 256, maximum: 4096, shared: !enableThread });
          try {
            await WebAssembly.instantiate(module, { env: { memory: wrongMemory } });
          } catch (error) {
            if (error instanceof WebAssembly.LinkError) continue;
            throw error;
          }
          throw new Error('Engine accepted the wrong memory sharing mode');
        }
      }
    });

    const sample = await readFile(fixture);
    const outcome = await page.evaluate(async ({ base64, native }) => {
      const player = new AVPlayer({
        container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: native, enableHardware: false,
        enableWorker: false, enableWebGPU: false,
      });
      let timeout;
      try {
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        await player.load(new File([bytes], 'sample.webm', { type: 'video/webm' }));
        const ended = new Promise((resolve, reject) => {
          player.on(AVPlayer.Events.ENDED, resolve);
          player.on(AVPlayer.Events.ERROR, () => reject(new Error('Player reported an error')));
          timeout = setTimeout(() => reject(new Error('Video did not reach its end')), 20000);
        });
        await Promise.all([ended, player.play({ video: true, audio: false, subtitle: false })]);
        const { videoFrameDecodeCount, videoFrameRenderCount } = player.getStats();
        return { decoded: Number(videoFrameDecodeCount), rendered: Number(videoFrameRenderCount) };
      } finally {
        clearTimeout(timeout);
        await player.destroy();
        if (AVPlayer.Instances.includes(player)) throw new Error('Destroyed player still registered');
      }
    }, { base64: sample.toString('base64'), native: name === 'chromium' });
    assert.ok(decoderRequests.length > 0, 'The fixture must exercise the WASM lookup');
    assert.ok(outcome.decoded > 0 && outcome.rendered > 0, JSON.stringify(outcome));
    t.diagnostic(JSON.stringify({ engine: name, version: browser.version(), ...outcome,
      fixtureSha256: createHash('sha256').update(sample).digest('hex') }));
    for (const stack of pageErrors.values()) {
      t.diagnostic(stack);
      const location = /\/avplayer\/([\w.-]+\.js):1:(\d+)/.exec(stack);
      if (location) {
        const bundle = await readFile(join(engineDist, 'avplayer', location[1]), 'utf8');
        const column = Number(location[2]) - 1;
        t.diagnostic(bundle.slice(Math.max(0, column - 180), column + 180));
      }
    }
    assert.deepEqual([...pageErrors.keys()], [], 'Playback and teardown must finish without page exceptions');
  });
}

for (const live of [false, true]) {
  test(`Chromium decodes encrypted byte ranges in a ${live ? 'sliding live' : 'VOD'} playlist`, { timeout: 60000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const hls = await serveHlsFixture(page, process.env.HLS_FIXTURE_DIR, live);
    page.on('console', message => {
      if (message.type() === 'error') t.diagnostic(message.text());
    });
    t.after(() => t.diagnostic(JSON.stringify({ rangeRequests: hls.requests, errors })));
    await page.addInitScript(() => {
      window.CHEAP_HEAP_INITIAL = 256;
      window.CHEAP_HEAP_MAXIMUM = 4096;
      window.CHEAP_DISABLE_THREAD = true;
      window.decryptions = [];
      const decrypt = SubtleCrypto.prototype.decrypt;
      SubtleCrypto.prototype.decrypt = function(algorithm, key, data) {
        if (algorithm.name === 'AES-CBC') {
          const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
          const hex = bytes => Array.from(bytes, n => n.toString(16).padStart(2, '0')).join('');
          window.decryptions.push({ iv: hex(new Uint8Array(algorithm.iv)), block: hex(bytes.subarray(0, 16)) });
        }
        return decrypt.call(this, algorithm, key, data);
      };
    });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.evaluate(async live => {
      window.player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
        checkUseMSE: () => false, enableWebCodecs: false, enableWorker: false, enableWebGPU: false,
        enableJitterBuffer: false, preLoadTime: 0.1 });
      await player.load(location.origin + '/hls/sample.m3u8', { isLive: live, ioLoaderOptions: { retryCount: 0 } });
      await player.play({ video: true, audio: false, subtitle: false });
    }, live);
    await page.waitForFunction(() => Number(player.getStats().videoFrameDecodeCount) === 36
      && Number(player.getStats().videoFrameRenderCount) > 0, undefined, { timeout: 20000 });
    const outcome = await page.evaluate(async () => {
      const stats = player.getStats();
      const decoded = Number(stats.videoFrameDecodeCount);
      await player.destroy();
      if (AVPlayer.Instances.includes(player)) throw new Error('Destroyed HLS player still registered');
      return { decoded, decryptions: window.decryptions };
    });
    const digest = hls.verify(outcome.decryptions);
    assert.deepEqual(errors, []);
    t.diagnostic(JSON.stringify({ live, decoded: outcome.decoded, encryptedFixtureSha256: digest }));
  });
}

test('H.264 High 10 renders in WASM when the platform claims AVC support', { timeout: 60000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [], errors = [];
  page.on('response', response => {
    if (/\/decode\/h264[^/]*\.wasm$/.test(response.url())) requests.push(response.status());
  });
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const bytes = await readFile(join(process.env.COLOR_FIXTURE_DIR, 'high10.mkv'));
  const result = await page.evaluate(async base64 => {
    const nativeSupport = MediaSource.isTypeSupported.bind(MediaSource);
    MediaSource.isTypeSupported = type => type.includes('avc1') || nativeSupport(type);
    const configure = VideoDecoder.prototype.configure;
    const configured = [];
    VideoDecoder.prototype.configure = function(config) {
      configured.push(config.codec);
      return configure.call(this, config);
    };
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
      enableHardware: true, enableWebCodecs: true, enableWorker: false, checkUseMSE: () => true });
    let timer;
    try {
      await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'high10.mkv'));
      const ended = new Promise((resolve, reject) => {
        player.on(AVPlayer.Events.ENDED, resolve);
        player.on(AVPlayer.Events.ERROR, () => reject(new Error('High 10 playback failed')));
        timer = setTimeout(() => reject(new Error('High 10 did not reach EOF')), 15000);
      });
      await Promise.all([ended, player.play({ video: true, audio: false, subtitle: false })]);
      const stats = player.getStats();
      return { mse: player.isMSE(), configured, decoded: Number(stats.videoFrameDecodeCount), rendered: Number(stats.videoFrameRenderCount) };
    } finally { clearTimeout(timer); await player.destroy(); }
  }, bytes.toString('base64'));
  assert.deepEqual(result, { mse: false, configured: [], decoded: 16, rendered: 16 });
  assert.deepEqual(requests, [200]);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ ...result, inputSha256: createHash('sha256').update(bytes).digest('hex') }));
});

test('a live segment loader reads byte zero and rejects a server that ignores the range', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const requests = [];
  await page.route('**/byte-zero/*', route => {
    requests.push(route.request().headers().range);
    if (route.request().url().endsWith('/ignored')) return route.fulfill({ status: 200, body: 'abc' });
    if (route.request().url().endsWith('/wrong')) return route.fulfill({ status: 206, headers: { 'Content-Range': 'bytes 1-1/3' }, body: 'b' });
    return route.fulfill({ status: 206, headers: { 'Content-Range': 'bytes 0-0/3' }, body: 'a' });
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const result = await page.evaluate(async () => {
    async function read(path) {
      const loader = new AVPlayer.IOLoader.FetchIOLoader({ isLive: true, disableSegment: true, retryCount: 0 });
      try {
        await loader.open({ url: location.origin + '/byte-zero/' + path }, { from: 0, to: 0 });
        const bytes = new Uint8Array(4);
        const count = await loader.read(bytes);
        return count < 0 ? count : Array.from(bytes.subarray(0, count));
      } finally {
        await loader.stop();
      }
    }
    return { bytes: await read('partial'), ignored: await read('ignored'), wrong: await read('wrong') };
  });
  assert.deepEqual(result.bytes, [97]);
  // FetchIOLoader propagates IOError.NETWORK_ERROR to the demuxer as a signed read result.
  const networkError = -(1 << 20) + 3;
  assert.equal(result.ignored, networkError);
  assert.equal(result.wrong, networkError);
  assert.deepEqual(requests, ['bytes=0-0', 'bytes=0-0', 'bytes=0-0']);
});

test('MediaSource remuxing preserves the mastering display and content light boxes', { timeout: 60000 }, async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    window.CHEAP_DISABLE_THREAD = true;
    window.CHEAP_HEAP_INITIAL = 256;
    const append = SourceBuffer.prototype.appendBuffer;
    window.appended = [];
    SourceBuffer.prototype.appendBuffer = function(data) {
      const bytes = ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data);
      window.appended.push(Array.from(bytes));
      return append.call(this, data);
    };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);
  const input = withHdrBoxes(await readFile(process.env.MP4_FIXTURE));
  const appended = await page.evaluate(async base64 => {
    const player = new AVPlayer({ container: document.querySelector('#player'), wasmBaseUrl: location.origin,
      enableWorker: false, checkUseMSE: () => true });
    try {
      const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
      await player.load(new File([bytes], 'hdr.mp4', { type: 'video/mp4' }));
      await player.play({ video: true, audio: false, subtitle: false });
      return window.appended;
    } finally {
      await player.destroy();
    }
  }, input.toString('base64'));
  verifyHdrBoxes(appended);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ fixtureSha256: createHash('sha256').update(input).digest('hex') }));
});

for (const curve of ['pq', 'hlg']) {
  test(`WebGL renders a 10-bit ${curve.toUpperCase()} ICtCp gray patch and RGB primaries`, { timeout: 60000 }, async t => {
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => { window.CHEAP_DISABLE_THREAD = true; window.CHEAP_HEAP_INITIAL = 512; });
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    const bytes = await readFile(join(process.env.COLOR_FIXTURE_DIR, curve + '.mkv'));
    await page.evaluate(async base64 => {
      const container = document.querySelector('#player');
      container.style.width = container.style.height = '192px';
      window.player = new AVPlayer({ container, wasmBaseUrl: location.origin, enableWebCodecs: false, enableWebGPU: false,
        enableWorker: false, checkUseMSE: () => false });
      await player.load(new File([Uint8Array.from(atob(base64), c => c.charCodeAt(0))], 'bars.mkv'));
      await player.play({ video: true, audio: false, subtitle: false });
    }, bytes.toString('base64'));
    await page.waitForFunction(() => Number(player.getStats().videoFrameRenderCount) > 0);
    const { data, width, height } = PNG.sync.read(await page.locator('#player').screenshot());
    const samples = [1, 3, 5, 7].map(x => {
      const offset = (Math.floor(height / 2) * width + Math.floor(width * x / 8)) * 4;
      return [...data.subarray(offset, offset + 3)];
    });
    await page.evaluate(() => player.destroy());
    t.diagnostic(JSON.stringify({ curve, samples, fixtureSha256: createHash('sha256').update(bytes).digest('hex') }));
    const [gray, ...primaries] = samples;
    assert.ok(Math.max(...gray) - Math.min(...gray) < 10 && Math.min(...gray) > 35, JSON.stringify(samples));
    for (const [channel, rgb] of primaries.entries()) {
      assert.ok(rgb[channel] > Math.max(...rgb.filter((_, i) => i !== channel)) + 70, JSON.stringify(samples));
    }
    assert.deepEqual(errors, []);
  });
}
