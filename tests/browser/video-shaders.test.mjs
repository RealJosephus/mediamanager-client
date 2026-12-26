import { openPanel } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { build, createServer } from 'vite';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { listVideoShaderPasses } from '../../packages/plugins/shader-pack/shaders.mjs';

// In CI, ANGLE, the compositor and Dawn must share the selected Vulkan ICD
// to import decoded frames and present the compute result to a canvas.
const mesa = process.env.SHADER_TEST_VULKAN === 'mesa';
const launchOptions = { channel: 'chromium', headless: !mesa, args: mesa ? [
  '--enable-unsafe-webgpu', '--ignore-gpu-blocklist', '--use-angle=vulkan', '--use-vulkan=native',
  '--enable-features=Vulkan,DefaultANGLEVulkan,VulkanFromANGLE', '--enable-skia-graphite',
  '--skia-graphite-dawn-backend=vulkan', '--disable-vulkan-surface', '--disable-gpu-watchdog',
] : [] };

async function shaderPage(t) {
  const server = await createServer({ root: resolve('apps/web'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch(launchOptions);
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/shader-test', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html>' }));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/shader-test');
  return page;
}

function delta(a, b) {
  const left = PNG.sync.read(a), right = PNG.sync.read(b);
  assert.deepEqual([left.width, left.height], [right.width, right.height]);
  let sum = 0;
  for (let i = 0; i < left.data.length; i++) sum += Math.abs(left.data[i] - right.data[i]);
  return sum / left.data.length;
}

// A paused compositor can present the previous frame for several consecutive
// screenshots after seeked and requestVideoFrameCallback have both fired.
// Check the direct picture at each decoded pixel centre before using it as a
// reference. Shader quality and restoration are still compared at full size.
function directPictureError(reference, screenshot) {
  const picture = PNG.sync.read(screenshot);
  let sum = 0;
  for (let y = 0; y < reference.height; y++) {
    const py = Math.floor((y + .5) * picture.height / reference.height);
    for (let x = 0; x < reference.width; x++) {
      const px = Math.floor((x + .5) * picture.width / reference.width);
      const source = (y * reference.width + x) * 4;
      const display = (py * picture.width + px) * 4;
      for (let c = 0; c < 3; c++) sum += Math.abs(reference.data[source + c] - picture.data[display + c]);
    }
  }
  return sum / (reference.width * reference.height * 3);
}

test('packaged player applies selected WebGPU passes to decoded frames and restores direct playback', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-shader-player-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'Edges.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-t', '12', '-c:v', 'libvpx', '-threads', '1', '-an', movie]);
  const config = { root: resolve('apps/web'), build: { outDir: join(dir, 'dist') }, logLevel: 'error' };
  await build(config);
  const server = await createPlayerServer(config.build.outDir);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const origin = 'http://127.0.0.1:' + server.address().port;
  const pinned = await fetch(origin + '/plugins/shader-pack/sources.json').then(r => r.json());
  for (const notice of new Set(Object.values(pinned.upstream).map(s => s.notice))) {
    const stored = await readFile(new URL('../../packages/plugins/shader-pack/' + notice, import.meta.url), 'utf8');
    assert.equal(await fetch(origin + '/plugins/shader-pack/' + notice).then(r => r.text()), stored);
  }
  const browser = await chromium.launch(launchOptions);
  t.after(() => browser.close());
  const page = await browser.newPage({ serviceWorkers: 'block' });
  const assets = [], errors = [];
  page.on('request', r => { if (r.url().endsWith('.wgsl')) assets.push(r.url()); });
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(origin);
  await page.getByLabel('Media files').setInputFiles(movie);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const video = page.locator('.surface video'), output = page.locator('.video-shader-output');
  async function shot(name) {
    // Compositor readback can lag both video presentation and WebGPU work.
    // Require a stationary picture independently of the comparison below.
    const hide = await page.addStyleTag({ content: '.stage > :not(.surface), .stage:has([data-inline-strip])::after {visibility:hidden!important}' });
    try {
      const sample = await video.evaluate(async el => {
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        const bounds = node => {
          const { x, y, width, height } = node.getBoundingClientRect();
          return [x, y, width, height];
        };
        const canvas = el.parentElement.querySelector('.video-shader-output:not([hidden])');
        const reference = document.createElement('canvas');
        reference.width = el.videoWidth;
        reference.height = el.videoHeight;
        reference.getContext('2d').drawImage(el, 0, 0);
        const frame = new VideoFrame(el);
        try {
          return { time: frame.timestamp, video: bounds(el), output: canvas && bounds(canvas), decoded: reference.toDataURL() };
        } finally { frame.close(); }
      });
      const { decoded, ...geometry } = sample;
      t.diagnostic(JSON.stringify({ name, ...geometry }));
      const directory = process.env.SHADER_FRAME_DIRECTORY;
      const bytes = Buffer.from(decoded.split(',')[1], 'base64');
      const reference = sample.output ? null : PNG.sync.read(bytes);
      if (directory) {
        await mkdir(directory, { recursive: true });
        await writeFile(join(directory, name + '-decoded.png'), bytes);
      }
      let previous = await video.screenshot();
      const deadline = Date.now() + 10000;
      let pictureError;
      while (Date.now() < deadline) {
        const current = await video.screenshot();
        if (directory) await writeFile(join(directory, name + '-presented.png'), current);
        if (previous.equals(current)) {
          if (reference) {
            pictureError = directPictureError(reference, current);
            if (pictureError > 14) continue;
          }
          if (sample.output) assert.deepEqual(sample.output, sample.video, 'The shader must cover the decoded image');
          return { pixels: current, decoded };
        }
        previous = current;
      }
      assert.fail('No stable ' + name + ' picture at ' + sample.time + ', last direct RGB error: ' + pictureError);
    } finally { await hide.evaluate(el => el.remove()); }
  }
  async function seekFrame(time) {
    // A decoder can report the new timestamp before the browser presents it.
    await video.evaluate((el, target) => new Promise((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('No frame presented at ' + target)), 10000);
      const presented = (_, frame) => {
        if (frame.mediaTime !== target) { el.requestVideoFrameCallback(presented); return; }
        clearTimeout(timeout);
        resolve();
      };
      el.requestVideoFrameCallback(presented);
      el.currentTime = target + .05; // inside the selected 8 fps frame
    }), time);
    await page.waitForFunction(() => {
      const el = document.querySelector('.surface video');
      return el.paused && !el.seeking && el.readyState >= 2;
    });
  }
  const timestamp = el => {
    if (!el.paused || el.seeking || el.readyState < 2) return null;
    const frame = new VideoFrame(el);
    try { return frame.timestamp; }
    finally { frame.close(); }
  };
  async function choose(label, name) {
    await page.getByRole('button', { name: new RegExp('^' + label + ' ') }).click();
    await page.getByRole('option', { name, exact: true }).click();
  }
  await openPanel(page, 'effects');
  await page.locator('summary').filter({ hasText: /^Video shaders$/ }).click();
  await choose('Shader pack', 'Standard video shaders');
  const allow = page.getByRole('switch', { name: 'Allow HDR to SDR conversion' });
  await allow.waitFor();
  assert.equal(await allow.getAttribute('aria-checked'), 'false');
  assert.ok(await page.getByRole('button', { name: 'Video shader Off', exact: true }).isEnabled());
  assert.equal(assets.length, 0);
  assert.equal(await output.count(), 0);
  // Capture the reference in exactly the same panel and scroll position as the effects.
  await seekFrame(2.5);
  assert.equal(await video.evaluate(timestamp), 2_500_000);
  const original = await shot('direct');
  await choose('Video shader', 'AMD FSR 1.0');
  await output.waitFor({ state: 'visible' });
  assert.deepEqual(await output.evaluate(el => [el.width, el.height]), [256, 144]);
  const sharpened = await shot('fsr');
  assert.equal(await video.evaluate(timestamp), 2_500_000);
  const difference = delta(original.pixels, sharpened.pixels);
  assert.deepEqual(assets.map(url => url.split('/').pop()).sort(), ['easu.wgsl', 'rcas.wgsl']);
  await choose('Video shader', 'Off');
  await output.waitFor({ state: 'detached' });
  const off = await shot('restored');
  const restored = delta(original.pixels, off.pixels);
  assert.equal(await video.evaluate(timestamp), 2_500_000);
  assert.ok(original.decoded === sharpened.decoded && original.decoded === off.decoded, 'The decoded picture changed while paused');
  assert.ok(difference > 0.4 && difference < 20, 'FSR / direct mean byte difference ' + difference);
  assert.ok(restored < 0.15, 'Restored / direct mean byte difference ' + restored);
  await choose('Video shader', 'Anime4K v4 Fast');
  await output.waitFor({ state: 'visible' });
  const cnn = await shot('anime');
  assert.equal(await video.evaluate(timestamp), 2_500_000);
  assert.ok(cnn.decoded === original.decoded, 'The CNN must receive the same input frame as FSR');
  assert.ok(delta(sharpened.pixels, cnn.pixels) > 0.25);
  await seekFrame(6);
  await output.waitFor({ state: 'visible' });
  assert.equal(await video.evaluate(timestamp), 6_000_000);
  const sought = await shot('seek');
  assert.ok(sought.decoded !== cnn.decoded && delta(cnn.pixels, sought.pixels) > 1);
  await choose('Video shader', 'Deband');
  await page.waitForFunction(() => document.querySelector('.video-shader-output')?.width === 128);
  // Receipt of init data blocks sampling even before keys have been attached.
  await video.evaluate(el => el.dispatchEvent(new Event('encrypted')));
  await output.waitFor({ state: 'detached' });
  assert.equal(await page.getByText('Video shaders', { exact: true }).count(), 0);
  assert.equal(await video.evaluate(el => el.readyState >= 2), true);
  assert.deepEqual(errors, []);
  t.diagnostic('FSR / direct mean byte difference ' + difference.toFixed(3));
});

test('a separate site renders its original MSE video with no frame transport, stops on EME and forgets the next document', async t => {
  const host = await shaderPage(t);
  const site = await host.context().browser().newPage();
  const renderer = await site.context().newCDPSession(site);
  const errors = [], requests = [];
  site.on('pageerror', e => errors.push(e.message));
  const media = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-t', '12', '-c:v', 'libvpx', '-threads', '1', '-an', '-f', 'webm', 'pipe:1']);
  const origin = 'https://player.example.org';
  await site.route('**/*', route => {
    const url = route.request().url();
    requests.push(url);
    if (url === origin + '/segments') return route.fulfill({ contentType: 'video/webm', body: media });
    return route.fulfill({ contentType: 'text/html', headers: {
      'Content-Security-Policy': "script-src 'none'; require-trusted-types-for 'script'; connect-src 'self'; media-src blob:",
    }, body: '<!doctype html><main style="position:relative;margin:20px"><video width="384" height="216" muted></video></main>' });
  });
  const lengths = [];
  await host.exposeFunction('exchange', async (tab, expression) => {
    assert.equal(tab, 'owned');
    assert.ok(Buffer.byteLength(expression) <= 512 * 1024);
    const evaluated = await renderer.send('Runtime.evaluate', { expression, returnByValue: true });
    assert.ok(!evaluated.exceptionDetails, evaluated.exceptionDetails?.exception?.description);
    const reply = evaluated.result.value;
    lengths.push(reply?.length ?? 0);
    return reply;
  });
  const source = await host.evaluate(async () => {
    // The test shell is fulfilled by Playwright, outside Vite's normal
    // HTML transform. Load the same build definitions as the player.
    await import('/@vite/client');
    const { viewportFrames } = await import('/src/viewport-frames.ts');
    window.activation = new AbortController();
    window.videoService = viewportFrames(async (...args) => {
      const delay = window.holdFrame;
      window.holdFrame = undefined;
      const reply = await window.exchange(...args);
      if (delay) {
        delay.read.resolve();
        await delay.resume.promise;
        if (delay.drop) throw Error('Old viewport closed');
      }
      return reply;
    }, activation.signal);
    return videoService.frames.initialization;
  });
  // Playwright's addInitScript wraps its argument in a function, which
  // would discard the lexical channel before the first native-style read.
  await renderer.send('Page.enable');
  await renderer.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await site.goto(origin + '/movie');
  await site.evaluate(async () => {
    const video = document.querySelector('video');
    window.original = video;
    const mse = new MediaSource();
    video.src = URL.createObjectURL(mse);
    await new Promise(resolve => mse.addEventListener('sourceopen', resolve, { once: true }));
    const buffer = mse.addSourceBuffer('video/webm; codecs="vp8"');
    const done = new Promise(resolve => buffer.addEventListener('updateend', resolve, { once: true }));
    buffer.appendBuffer(await fetch('/segments').then(r => r.arrayBuffer()));
    await done;
    mse.endOfStream();
    await video.play();
    video.pause();
  });
  const video = site.locator('video'), output = site.locator('.video-shader-output');
  const original = await video.screenshot();
  const inspect = () => host.evaluate(() => videoService.frames.inspect('owned'));
  const select = () => host.evaluate(() => videoService.frames.select('owned', 'webgpu-canvas'));
  assert.deepEqual(errors, []);
  assert.equal((await inspect())?.status, 'available');
  const delayed = await host.evaluate(async () => {
    const hold = () => window.holdFrame = { read: Promise.withResolvers(), resume: Promise.withResolvers() };
    const { frames, target } = videoService;
    const pending = hold();
    const opening = frames.select('owned', 'webgpu-canvas').then(result => result.active, error => error.message);
    await pending.read.promise;
    await frames.select('owned', 'none');
    pending.resume.resolve();
    const cancelled = await opening;
    const restored = Boolean(target('owned'));
    const blocked = await frames.select('owned', 'webgpu-canvas', {
      signal: activation.signal, mediaKey: 'old-document',
    }).then(result => result.active, error => error.message);
    const checking = hold();
    checking.drop = true;
    const probe = frames.inspect('owned');
    await checking.read.promise;
    await frames.select('owned', 'webgpu-canvas');
    const selected = target('owned');
    checking.resume.resolve();
    await probe;
    return { cancelled, restored, blocked, attached: Boolean(selected) && target('owned') === selected };
  });
  assert.deepEqual(delayed, { cancelled: 'Viewport changed', restored: false, blocked: 'Video changed', attached: true });
  assert.equal((await select()).active, true);
  const plan = { ...listVideoShaderPasses().find(item => item.id === 'fsr1'), pluginId: 'shader-pack' };
  await host.evaluate(async plan => {
    const target = videoService.target('owned');
    await target.tier();
    window.render = () => target.apply(plan, false, new AbortController().signal, () => { window.failed = true; });
    await render();
  }, plan);
  await output.waitFor({ state: 'visible', timeout: 10000 });
  assert.deepEqual(await output.evaluate(el => [el.width, el.height]), [256, 144]);
  assert.deepEqual(await video.boundingBox(), await output.boundingBox());
  const difference = delta(original, await video.screenshot());
  assert.ok(difference > 0.4 && difference < 20, 'Viewport FSR / direct difference ' + difference);
  assert.equal((await inspect()).target, 'webgpu-canvas');
  await video.evaluate(el => {
    window.RealFrame = window.VideoFrame;
    window.VideoFrame = class { colorSpace = { transfer: 'pq' }; close() {} };
    el.dispatchEvent(new Event('resize'));
  });
  await output.waitFor({ state: 'hidden' });
  await video.evaluate(el => {
    window.VideoFrame = window.RealFrame;
    el.dispatchEvent(new Event('resize'));
  });
  await output.waitFor({ state: 'visible' });
  await video.evaluate(el => new Promise(resolve => {
    el.addEventListener('seeked', () => resolve(), { once: true });
    el.currentTime = 6;
  }));
  await output.waitFor({ state: 'visible', timeout: 10000 });
  assert.ok(delta(original, await video.screenshot()) > 1);
  const before = (await inspect()).mediaKey;
  await video.evaluate(el => {
    Object.defineProperty(el, 'webkitDisplayingFullscreen', { configurable: true, value: true });
    el.dispatchEvent(new Event('webkitbeginfullscreen'));
  });
  await output.waitFor({ state: 'detached' });
  assert.equal((await inspect()).status, 'unavailable');
  assert.equal(await host.evaluate(() => !!videoService.target('owned')), false);
  await video.evaluate(el => {
    delete el.webkitDisplayingFullscreen;
    el.dispatchEvent(new Event('emptied'));
  });
  assert.notEqual((await inspect()).mediaKey, before);
  assert.equal((await select()).active, true);
  await host.evaluate(async plan => {
    await videoService.target('owned').apply(plan, true, new AbortController().signal, () => { window.failed = true; });
  }, plan);
  await output.waitFor({ state: 'visible', timeout: 10000 });
  await video.evaluate(el => el.dispatchEvent(new Event('encrypted')));
  await output.waitFor({ state: 'detached' });
  assert.equal((await inspect()).status, 'protected');
  assert.deepEqual(await select(), { active: false, protectedContentBypassed: true });
  assert.ok(await video.evaluate(el => el === original && el.readyState >= 2 && el.currentSrc.startsWith('blob:')));
  assert.deepEqual(requests.filter(url => !url.endsWith('favicon.ico')), [origin + '/movie', origin + '/segments']);
  await site.goto(origin + '/next');
  assert.equal(await inspect(), undefined);
  assert.ok(lengths.length > 4 && Math.max(...lengths) < 1024);
  assert.equal(await host.evaluate(() => !!videoService.target('owned') || !!window.failed), false);
  assert.deepEqual(errors, []);
});

test('a headset viewport keeps one site player, exports only active captions and blanks on protection', async t => {
  const host = await shaderPage(t);
  const site = await host.context().browser().newPage({ viewport: { width: 640, height: 360 } });
  const renderer = await site.context().newCDPSession(site);
  const dir = await mkdtemp(join(tmpdir(), 'mm-spatial-site-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clip = join(dir, 'clip.webm');
  // Write a seekable index and duration. A live WebM pipe has neither.
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=lime:size=320x180:rate=8',
    '-t', '12', '-c:v', 'libvpx', '-threads', '1', '-an', clip]);
  const movie = await readFile(clip);
  const mediaRequests = [];
  await site.route('**/*', route => {
    if (route.request().url().endsWith('/clip')) {
      mediaRequests.push(route.request().url());
      const range = /^bytes=(\d+)-(\d*)$/.exec(route.request().headers().range ?? '');
      const start = range ? Number(range[1]) : 0;
      const end = range?.[2] ? Math.min(Number(range[2]), movie.length - 1) : movie.length - 1;
      return route.fulfill({ status: range ? 206 : 200, contentType: 'video/webm', body: movie.subarray(start, end + 1),
        headers: { 'Accept-Ranges': 'bytes', ...range && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + movie.length } } });
    }
    return route.fulfill({ contentType: 'text/html', body: '<!doctype html><main>' +
      '<video style="position:fixed;inset:0;width:100vw;height:100vh" src="/clip" muted></video>' +
      '<aside data-mm-screen-caption>Page subtitle</aside>' +
      '<button hidden style="position:fixed;inset:0;background:red;z-index:2147483647">Site controls</button></main>' });
  });
  async function run(expression) {
    const evaluated = await renderer.send('Runtime.evaluate', { expression, returnByValue: true });
    assert.ok(!evaluated.exceptionDetails, evaluated.exceptionDetails?.exception?.description);
    return evaluated.result.value;
  }
  await host.exposeFunction('exchange', (_, expression) => run(expression));
  const source = await host.evaluate(async () => {
    await import('/@vite/client');
    const { viewportFrames } = await import('/src/viewport-frames.ts');
    window.service = viewportFrames(window.exchange, new AbortController().signal, true);
    return service.frames.initialization;
  });
  await renderer.send('Page.enable');
  await renderer.send('Page.addScriptToEvaluateOnNewDocument', { source });
  await site.goto('https://viewport.example/watch');
  await site.evaluate(async () => {
    Object.defineProperty(navigator, 'gpu', { value: undefined });
    const video = window.original = document.querySelector('video');
    await video.play();
    video.pause();
  });
  // Use this browser's actual decoded frame as the reference, including its YUV color conversion.
  const sample = async () => {
    const { data, width } = PNG.sync.read(await site.screenshot());
    return [[64, 36], [576, 36], [320, 180], [64, 324], [576, 324]].map(([x, y]) => {
      const offset = (y * width + x) * 4;
      return [...data.subarray(offset, offset + 3)];
    });
  };
  const decoded = await sample();
  for (const [r, g, b] of decoded) assert.ok(g > 220 && g - r > 165 && b < 30, 'Expected lime video, RGB ' + [r, g, b]);
  await site.evaluate(async () => {
    const video = window.original;
    video.removeAttribute('style');
    video.controls = true;
    document.querySelector('main').style.transform = 'translateX(10px)';
    document.querySelector('button').hidden = false;
    const track = video.addTextTrack('subtitles');
    track.mode = 'showing';
    track.addCue(new VTTCue(0, 4, '<i>First</i>\nSecond'));
    await video.play();
    video.pause();
  });
  assert.ok((await sample()).some(([r, g, b]) => r > 220 && g < 30 && b < 30), 'Site overlay must cover the movie first');
  const inspect = () => host.evaluate(() => service.frames.inspect('owned'));
  const before = await inspect();
  assert.equal(before.status, 'unavailable');
  assert.deepEqual(before.spatial, { width: 320, height: 180 });
  const frame = await host.evaluate(key => service.space('owned', key), before.mediaKey);
  const command = async (op, extra = {}) => {
    const result = await run(frame.binding + '(' + JSON.stringify({
      action: 'space', document: frame.document, media: frame.media, op, subtitles: true, ...extra,
    }) + ')');
    return result && JSON.parse(result);
  };
  assert.equal(await command('enter', { media: frame.media + 1 }), undefined);
  assert.equal((await command('enter')).caption, 'First\nSecond');
  assert.deepEqual(await site.locator('video').boundingBox(), { x: 0, y: 0, width: 640, height: 360 });
  assert.deepEqual(await sample(), decoded, 'Site controls must be hidden on the compositor');
  assert.equal((await command('play')).paused, false);
  assert.equal((await command('pause')).paused, true);
  const seek = await command('seek', { seconds: 6 });
  assert.ok(seek?.seekable && seek.duration === 12, 'Expected a seekable 12-second asset, got ' + JSON.stringify(seek));
  assert.equal(seek.time, 6);
  await site.waitForFunction(() => !original.seeking && original.currentTime === 6, null, { polling: 50 });
  assert.equal((await command('read')).caption, 'Page subtitle');
  await command('leave');
  assert.deepEqual(await site.evaluate(() => [original === document.querySelector('video'), original.controls,
    original.textTracks[0].mode, original.currentTime, document.adoptedStyleSheets.length]), [true, true, 'showing', 6, 0]);
  assert.equal((await command('enter', { subtitles: false })).caption, '');
  await site.evaluate(() => original.dispatchEvent(new Event('encrypted')));
  assert.equal(await command('read'), undefined);
  assert.equal((await inspect()).spatial, undefined);
  assert.deepEqual(await sample(), decoded.map(() => [0, 0, 0]));
  await command('leave');
  assert.equal(await command('enter'), undefined);
  assert.deepEqual(mediaRequests, ['https://viewport.example/clip']);
});

test('all packaged compute graphs render; C4F16 agrees with the upstream ONNX model', async t => {
  const page = await shaderPage(t);
  const frames = await page.evaluate(async passes => {
    const { compileShaderGraph } = await import('/src/video-shader-gpu.ts');
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    if (!adapter) throw new Error('Chromium did not expose a WebGPU adapter');
    const device = await adapter.requestDevice();
    try {
      const input = document.createElement('canvas');
      input.width = 32; input.height = 24;
      const brush = input.getContext('2d'), pixels = brush.createImageData(32, 24);
      for (let y = 0; y < 24; y++) for (let x = 0; x < 32; x++) {
        const n = 32 + (x*13 + y*7 + (x^y)*3) % 190;
        pixels.data.set([n, n, n, 255], 4 * (y*32 + x));
      }
      brush.putImageData(pixels, 0, 0);
      const results = [];
      for (const pass of passes) {
        device.pushErrorScope('validation');
        const graph = await compileShaderGraph(device, { ...pass, pluginId: 'shader-pack' }, new AbortController().signal);
        const images = graph.allocate(32, 24), canvas = document.createElement('canvas');
        canvas.width = images.outputWidth; canvas.height = images.outputHeight;
        const context = canvas.getContext('webgpu');
        context.configure({ device, format: graph.format, usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC });
        images.draw(input, context);
        const size = [canvas.width, canvas.height], stride = 256;
        const readback = device.createBuffer({ size: stride*canvas.height, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: context.getCurrentTexture() }, { buffer: readback, bytesPerRow: stride }, size);
        device.queue.submit([encoder.finish()]);
        await readback.mapAsync(GPUMapMode.READ);
        const data = new Uint8Array(readback.getMappedRange());
        const red = Array.from({ length: canvas.width * canvas.height }, (_, i) =>
          data[Math.floor(i / canvas.width)*stride + (i % canvas.width)*4 + (graph.format.startsWith('bgra') ? 2 : 0)]);
        readback.unmap(); readback.destroy(); context.unconfigure(); images.destroy();
        const error = await device.popErrorScope();
        if (error) throw Error(pass.id + ': ' + error.message);
        results.push(red);
      }
      return results;
    } finally { device.destroy(); }
  }, listVideoShaderPasses());
  assert.equal(new Set(frames.map(f => Buffer.from(f).toString('base64'))).size, frames.length);
  for (const frame of frames) assert.ok(Math.max(...frame) - Math.min(...frame) > 160);
  // CPUExecutionProvider, pinned ONNX/ArtCNN_C4F16.onnx, input n/255 above;
  // round the clipped NCHW luma output to the nearest byte.
  const reference = PNG.sync.read(await readFile(new URL('./fixtures/shader-artcnn-c4f16.png', import.meta.url)));
  const art = frames[listVideoShaderPasses().findIndex(p => p.id === 'artcnn')];
  assert.equal(art.length, reference.width * reference.height);
  const diffs = art.map((n, i) => Math.abs(reference.data[i*4] - n));
  const mean = diffs.reduce((a,b) => a+b) / diffs.length;
  t.diagnostic('C4F16 GPU vs ONNX mean / max byte error ' + mean.toFixed(3) + ' / ' + Math.max(...diffs));
  assert.ok(mean < 0.6 && Math.max(...diffs) <= 3);
});

test('shader presentation follows late and replacement decoder canvases', async t => {
  const page = await shaderPage(t);
  await page.evaluate(async pass => {
    const { webShaderTarget } = await import('/src/video-shader-target.ts');
    const host = document.createElement('div');
    host.style.position = 'relative';
    document.body.append(host);
    const shutdown = new AbortController();
    window.stopShader = () => shutdown.abort();
    const target = webShaderTarget(host, shutdown.signal, () => 1);
    await target.apply({ ...pass, pluginId: 'shader-pack' }, true, shutdown.signal, () => { throw Error('Shader failed'); });
    window.replaceDecoder = (size, color) => {
      const next = document.createElement('canvas');
      next.className = 'decoder';
      next.width = next.height = size;
      const ctx = next.getContext('2d');
      ctx.fillStyle = color; ctx.fillRect(0, 0, size, size);
      const old = host.querySelector('.decoder');
      if (old) old.replaceWith(next); else host.append(next);
    };
  }, listVideoShaderPasses().find(p => p.id === 'fsr1'));
  const output = page.locator('.video-shader-output');
  assert.equal(await output.count(), 0);
  for (const [size, color, rgb] of [[32, 'red', [255, 0, 0]], [24, 'blue', [0, 0, 255]]]) {
    await page.evaluate(([size, color]) => window.replaceDecoder(size, color), [size, color]);
    await page.waitForFunction(w => {
      const el = document.querySelector('.video-shader-output');
      return el && !el.hidden && el.width === w;
    }, size * 2);
    const img = PNG.sync.read(await output.screenshot());
    const middle = Math.floor(img.height / 2) * img.width + Math.floor(img.width / 2);
    assert.deepEqual([...img.data.subarray(middle * 4, middle * 4 + 3)], rgb);
  }
  await page.evaluate(() => window.stopShader());
  await output.waitFor({ state: 'detached' });
});

test('declared protected streams and video with attached EME keys cannot start a shader', async t => {
  const page = await shaderPage(t);
  const gated = await page.evaluate(async () => {
    const { shaderLifetime, webShaderTarget } = await import('/src/video-shader-target.ts');
    const host = document.createElement('div'), video = document.createElement('video');
    host.append(video); document.body.append(host);
    const signal = new AbortController().signal;
    const declared = shaderLifetime(host, signal, true);
    const keys = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{
      initDataTypes: ['webm'], videoCapabilities: [{ contentType: 'video/webm; codecs="vp8"' }],
    }]);
    await video.setMediaKeys(await keys.createMediaKeys());
    return [declared.aborted && !webShaderTarget(document.createElement('canvas'), declared),
      !!video.mediaKeys && !webShaderTarget(video, signal), !webShaderTarget(host, signal)];
  });
  assert.deepEqual(gated, [true, true, true]);
});
