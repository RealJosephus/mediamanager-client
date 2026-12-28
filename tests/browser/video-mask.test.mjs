import { openPanel, closePanel } from './playback-controls.mjs';
import { observeStep } from './observe-step.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium, firefox, webkit } from 'playwright';
import { PNG } from 'pngjs';
import { build } from 'vite';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { describeVideoMask } from '../../packages/plugins/mask-mediapipe-selfie/mask.mjs';

const fixture = fileURLToPath(new URL('./fixtures/mask-portrait.png', import.meta.url));
const confidence = PNG.sync.read(await readFile(new URL('./fixtures/mask-confidence.png', import.meta.url)));

// Count glyph pixels well inside and outside the CPU reference silhouette.
function glyphs(screenshot, mirrored = false) {
  const frame = PNG.sync.read(screenshot);
  let foreground = 0, background = 0;
  for (let y = 40; y < frame.height - 70; y++) for (let x = 0; x < frame.width; x++) {
    const p = (y * frame.width + x) * 4;
    if (frame.data[p] < 210 || frame.data[p + 1] > 45 || frame.data[p + 2] < 210) continue;
    const mx = Math.floor(x * confidence.width / frame.width), my = Math.floor(y * confidence.height / frame.height);
    const probability = confidence.data[(my * confidence.width + (mirrored ? confidence.width - 1 - mx : mx)) * 4];
    if (probability > 250) foreground++;
    if (probability < 5) background++;
  }
  return { foreground, background };
}

async function checkTemporalBlend(page, url) {
  const [unmasked, start, middle, end, cleared, edge, late, interrupted, resumed, mixed, exempt, masked] = await page.evaluate(async url => {
    const canvas = document.createElement('canvas');
    canvas.width = 96; canvas.height = 48;
    document.body.append(canvas);
    const renderer = new Worker(url, { type: 'module' });
    const readback = new OffscreenCanvas(96, 48).getContext('2d', { willReadFrequently: true });
    const next = () => new Promise((resolve, reject) => {
      renderer.onmessage = ({ data }) => resolve(data);
      renderer.onerror = event => reject(new Error(event.message));
    });
    async function opacity(mediaTime, maskMode) {
      const drawn = next();
      renderer.postMessage({ type: 'time', time: 1, motion: 1, rate: 1, epoch: 0, mediaTime, maskMode });
      if (await drawn !== 'drawn') throw new Error('Overlay draw failed');
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      readback.clearRect(0, 0, 96, 48);
      readback.drawImage(canvas, 0, 0);
      return readback.getImageData(0, 0, 96, 48).data.reduce((sum, v, i) => sum + (i % 4 === 3 ? v : 0), 0);
    }
    function push(value, pts) {
      const buffer = new OffscreenCanvas(2, 2), brush = buffer.getContext('2d');
      brush.fillStyle = value; brush.fillRect(0, 0, 2, 2);
      const image = buffer.transferToImageBitmap();
      renderer.postMessage({ type: 'mask', image, pts, rect: [0, 0, 96, 48], temporalAlpha: 1 }, [image]);
    }
    try {
      const ready = next(), target = canvas.transferControlToOffscreen();
      renderer.postMessage({ type: 'open', canvas: target }, [target]);
      if (!(await ready).maskAvailable) throw new Error('Worker GPU unavailable');
      renderer.postMessage({ type: 'size', width: 96, height: 48, scale: 1 });
      renderer.postMessage({ type: 'comments', comments: [{ timeSeconds: 0, text: '████', mode: 'top' }] });
      const original = await opacity(1);
      push('black', 1); push('red', 2);
      const start = await opacity(2), middle = await opacity(2.5), end = await opacity(3);
      renderer.postMessage({ type: 'mask-clear' });
      const cleared = await opacity(3);
      push('black', 3);
      push('rgb(32,0,0)', 3.1);
      const edge = await opacity(3.2);
      // A late sample starts at the displayed opacity. A new sample cannot finish the previous fade abruptly.
      push('red', 3.2);
      const late = await opacity(3.25);
      push('black', 3.24);
      const interrupted = await opacity(3.25), resumed = await opacity(3.3);
      renderer.postMessage({ type: 'mask-clear' });
      renderer.postMessage({ type: 'comments', comments: [
        { timeSeconds: 0, text: '████', mode: 'bottom' },
        { timeSeconds: 0, text: '████', mode: 'scroll', color: '#ff00ff' },
      ] });
      push('red', 3.3);
      return [original, start, middle, end, cleared, edge, late, interrupted, resumed,
        await opacity(3.3, 'off'), await opacity(3.3, 'scroll'), await opacity(3.3, 'all')];
    } finally { renderer.terminate(); canvas.remove(); }
  }, url);
  assert.ok(unmasked > 0);
  assert.ok(mixed > exempt && Math.abs(exempt / unmasked - 1) < 0.02);
  assert.equal(masked, 0);
  assert.equal(start, unmasked);
  assert.ok(Math.abs(middle / unmasked - 0.5) < 0.015);
  assert.equal(end, 0);
  assert.equal(cleared, unmasked);
  assert.ok(edge / unmasked > 0.94 && edge / unmasked < 0.99);
  assert.ok(late / unmasked > 0.4 && late / unmasked < 0.6);
  assert.ok(Math.abs((interrupted - late) / unmasked) < 0.015);
  assert.ok(resumed > interrupted);
}

test('the packaged player masks only foreground glyphs with the local GPU model and releases it on disable', { timeout: 120_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-mask-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const engine = { chromium, firefox, webkit }[process.env.MASK_TEST_BROWSER ?? 'chromium'];
  assert.ok(engine, 'Unknown test browser');
  const apple = engine === webkit, filename = 'Portrait.' + (apple ? 'mp4' : 'webm');
  const movie = join(dir, filename);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-loop', '1', '-i', fixture, '-t', '6', '-r', '8',
    '-vf', "hflip=enable='gte(t,3)'", '-pix_fmt', 'yuv420p', '-c:v', apple ? 'libx264' : 'libvpx', '-threads', '1', '-an', movie]);
  const config = { root: resolve('apps/web'), build: { outDir: join(dir, 'dist') }, logLevel: 'error' };
  await build(config);
  const packageDir = 'packages/plugins/mask-mediapipe-selfie', publishedDir = join(dir, 'dist/plugins/mask-mediapipe-selfie');
  for (const asset of ['model.json', 'LICENSE', 'NOTICE', 'selfie_segmenter_landscape.tflite']) {
    assert.deepEqual(await readFile(join(publishedDir, asset)), await readFile(join(packageDir, asset)));
  }
  const app = await createPlayerServer(config.build.outDir);
  await new Promise(resolve => app.listen(0, '127.0.0.1', resolve));
  t.after(() => { app.closeAllConnections(); return new Promise(resolve => app.close(resolve)); });
  const origin = 'http://127.0.0.1:' + app.address().port;
  const browser = await engine.launch(engine === chromium ? {
    args: ['--enable-gpu', '--use-angle=' + (process.env.MASK_TEST_ANGLE || 'swiftshader'), '--enable-unsafe-swiftshader', '--host-resolver-rules=MAP mediamanager-lan.test 127.0.0.1', '--no-proxy-server'],
  } : {});
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1100, height: 800 }, serviceWorkers: 'block', hasTouch: true });
  const page = await context.newPage(), requests = [], errors = [];
  context.on('request', r => requests.push([r.method(), r.url()]));
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const records = window.maskStages = [];
    window.Worker = class extends Worker {
      constructor(url, options) {
        super(url, options);
        const role = /\/(danmaku-render|video-mask)-worker-/.exec(String(url))?.[1];
        if (!role) return;
        const record = this.record = { role, created: Math.round(performance.now()), incoming: {}, outgoing: {} };
        records.push(record);
        this.addEventListener('message', ({ data }) => {
          const type = typeof data === 'string' ? data : data?.type ?? (data?.maskAvailable ? 'gpu' : 'other');
          record.incoming[type] = (record.incoming[type] ?? 0) + 1;
        });
        this.addEventListener('error', () => { record.error = true; });
        this.addEventListener('messageerror', () => { record.messageError = true; });
      }
      postMessage(...args) {
        if (this.record) {
          const type = args[0]?.type ?? 'other';
          const counts = this.record.outgoing;
          counts[type] = (counts[type] ?? 0) + 1;
        }
        return super.postMessage(...args);
      }
      terminate() {
        if (this.record) this.record.terminated = Math.round(performance.now());
        return super.terminate();
      }
    };
  });
  await page.goto(origin);
  const xml = '<i>' + Array.from({ length: 10 }, (_, i) =>
    '<d p="0,5,25,16711935,0,0,user,' + i + '">' + '█'.repeat(70) + '</d>').join('') + '</i>';
  await page.getByLabel('Media files').setInputFiles([
    { name: filename, mimeType: apple ? 'video/mp4' : 'video/webm', buffer: await readFile(movie) },
    { name: 'Portrait.xml', mimeType: 'text/xml', buffer: Buffer.from(xml) },
  ]);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const stage = page.locator('.stage'), panel = stage.locator('.danmaku-panel');
  const toggle = panel.getByRole('switch', { name: 'Keep comments off people' });
  await openPanel(page, 'comments');
  await observeStep(t, 'load local comments', [page], async () => {
    await panel.getByRole('switch', { name: 'Show danmaku' }).click();
    await stage.locator('.danmaku-overlay canvas').waitFor();
  }, () => ({ engine: engine.name(), pageErrors: errors.length }));
  const assets = await readdir(join(dir, 'dist/assets'));
  const workerAsset = name => origin + '/assets/' + assets.find(file => file.startsWith(name + '-') && file.endsWith('.js'));
  if (engine !== chromium) {
    const supported = await page.evaluate(async url => {
      if (!HTMLCanvasElement.prototype.transferControlToOffscreen || typeof createImageBitmap !== 'function') return false;
      const worker = new Worker(url, { type: 'module' });
      try {
        return await new Promise((resolve, reject) => {
          worker.onmessage = ({ data }) => resolve(data.maskAvailable);
          worker.onerror = event => reject(new Error(event.message));
          const canvas = new OffscreenCanvas(8, 8);
          worker.postMessage({ type: 'open', canvas }, [canvas]);
        });
      } finally { worker.terminate(); }
    }, workerAsset('danmaku-render-worker'));
    if (!supported) {
      assert.equal(await toggle.count(), 0);
      await closePanel(page);
      assert.ok(glyphs(await stage.screenshot()).foreground > 250);
      assert.ok(!requests.some(([, url]) => url.endsWith('.tflite')));
      assert.deepEqual(errors, []);
      t.diagnostic(engine.name() + ' rendered ordinary comments without worker GPU mask support');
      return;
    }
  }
  await toggle.waitFor();
  await closePanel(page);
  const baseline = await stage.screenshot(), before = glyphs(baseline);
  assert.ok(before.foreground > 250 && before.background > 250, JSON.stringify(before));
  assert.ok(!requests.some(([, url]) => url.endsWith('.tflite') || url.includes('vision_wasm')));
  const maskWorkers = () => page.workers().filter(worker => worker.url().includes('video-mask-worker'));
  const baselineWorkers = page.workers().map(worker => worker.url());
  assert.equal(maskWorkers().length, 0);
  async function checkReleased() {
    // A short-lived startup worker can close while inference is running. Count
    // workers per asset so that its exit cannot hide a leaked mask worker.
    const excessWorkers = () => {
      const available = [...baselineWorkers];
      return page.workers().map(worker => worker.url()).filter(url => {
        const index = available.indexOf(url);
        if (index < 0) return true;
        available.splice(index, 1);
        return false;
      });
    };
    for (let i = 0; i < 30 && excessWorkers().length; i++) await delay(50);
    assert.equal(maskWorkers().length, 0);
    assert.deepEqual(excessWorkers(), []);
  }
  await openPanel(page, 'comments');
  await toggle.click();
  const controls = panel.getByRole('switch', { name: 'Suspend masking while controls are visible' });
  const fixed = panel.getByRole('switch', { name: 'Exclude fixed comments from masking' });
  assert.equal(await controls.getAttribute('aria-checked'), 'true');
  assert.equal(await fixed.getAttribute('aria-checked'), 'true');
  // The silhouette fixture consists entirely of fixed comments.
  await fixed.click();
  const ranges = [
    ['Desktop samples per second', 8, 12, 1, 10],
    ['Mobile samples per second', 6, 8, 1, 7],
    ['Foreground confidence', 0.05, 0.95, 0.05, 0.5],
    ['Edge feather (mask pixels)', 0, 4, 0.5, 1.5],
  ];
  for (const [name, min, max, step, value] of ranges) {
    const slider = panel.getByRole('slider', { name, exact: true });
    assert.deepEqual(await slider.evaluate(input => [Number(input.min), Number(input.max), Number(input.step), input.valueAsNumber]),
      [min, max, step, value]);
    await slider.press('ArrowRight');
    assert.ok(Math.abs(Number(await slider.inputValue()) - value - step) < 1e-6);
    await slider.press('ArrowLeft');
  }
  const rate = panel.getByRole('slider', { name: 'Desktop samples per second' });
  await rate.press('ArrowRight');
  await panel.getByRole('button', { name: 'Apply mask settings' }).click();
  assert.equal(await rate.inputValue(), '11');
  await closePanel(page);
  async function checkSilhouette(mirrored) {
    const original = glyphs(baseline, mirrored);
    let after;
    for (let i = 0; i < 80; i++) {
      after = glyphs(await stage.screenshot(), mirrored);
      if (after.foreground < original.foreground * 0.25 && after.background > original.background * 0.9) return;
      await delay(80);
    }
    assert.fail(JSON.stringify({ engine: engine.name(), original, after, mirrored, errors,
      workers: await page.evaluate(() => window.maskStages), status: await panel.textContent() }));
  }
  async function seek(time) {
    await stage.locator('video').first().evaluate((video, seconds) => new Promise(resolve => {
      video.addEventListener('seeked', resolve, { once: true });
      video.currentTime = seconds;
    }), time);
  }
  const toggleOsd = async hidden => {
    const bounds = await stage.boundingBox();
    await page.touchscreen.tap(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
    await page.waitForFunction(hidden => document.querySelector('.stage').classList.contains('inactive') === hidden, hidden);
    await delay(240);
  };
  await toggleOsd(true);
  await checkSilhouette(false);
  await toggleOsd(false);
  assert.ok(glyphs(await stage.screenshot()).foreground > before.foreground * 0.95);
  // A paused decoder can have no display rectangle briefly during a presentation change.
  // Restoring its geometry must not require another seek or an OSD toggle.
  const surface = stage.locator('video').first();
  const transform = await surface.evaluate(video => {
    const original = video.style.transform;
    video.style.transform = 'scale(0)';
    return original;
  });
  await toggleOsd(true);
  await surface.evaluate((video, original) => { video.style.transform = original; }, transform);
  await checkSilhouette(false);
  await seek(3.3); await checkSilhouette(true);
  await seek(1); await checkSilhouette(false);
  const [inferenceWorker] = maskWorkers();
  if (engine === chromium) assert.equal(maskWorkers().length, 1);
  const workerUrl = inferenceWorker?.url() ?? workerAsset('video-mask-worker');
  await toggleOsd(false);
  await openPanel(page, 'comments');
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  assert.equal(await fixed.getAttribute('aria-checked'), 'false');
  await toggle.click(); await closePanel(page);
  await checkReleased();
  assert.ok(glyphs(await stage.screenshot()).foreground > before.foreground * 0.95);

  // Compare the entire worker result with the independently generated XNNPACK reference.
  const infer = async ({ workerUrl, portrait, plan }) => {
    const worker = new Worker(workerUrl, { type: 'module' });
    const next = () => new Promise((resolve, reject) => {
      worker.onmessage = ({ data }) => data.type === 'failed' ? reject(new Error('GPU mask inference failed')) : resolve(data);
      worker.onerror = event => reject(new Error(event.message));
    });
    try {
      let reply = next();
      worker.postMessage({ type: 'open', plan, assetRoot: location.origin + '/' });
      await reply;
      const photo = new Blob([Uint8Array.from(atob(portrait), c => c.charCodeAt(0))], { type: 'image/png' });
      const output = new OffscreenCanvas(plan.inputWidth, plan.inputHeight);
      const brush = output.getContext('2d', { willReadFrequently: true }), elapsed = [];
      let pixels;
      for (let i = 0; i < 6; i++) {
        const frame = await createImageBitmap(photo);
        reply = next();
        const started = performance.now();
        worker.postMessage({ type: 'frame', frame }, [frame]);
        const { image } = await reply;
        try { brush.drawImage(image, 0, 0); } finally { image.close(); }
        pixels = brush.getImageData(0, 0, output.width, output.height).data;
        elapsed.push(performance.now() - started);
      }
      const probe = new OffscreenCanvas(1, 1).getContext('webgl2');
      const debug = probe.getExtension('WEBGL_debug_renderer_info');
      const renderer = debug ? probe.getParameter(debug.UNMASKED_RENDERER_WEBGL) : 'WebGL2';
      probe.getExtension('WEBGL_lose_context')?.loseContext();
      return { mask: Array.from(pixels.filter((_, i) => i % 4 === 0)), elapsed, renderer };
    } finally { worker.terminate(); }
  };
  const input = { workerUrl, portrait: (await readFile(fixture)).toString('base64'),
    plan: { ...describeVideoMask({ featherRadiusPx: 0 }), pluginId: 'mask-mediapipe-selfie' } };
  const result = await page.evaluate(infer, input);
  let intersection = 0, union = 0;
  assert.equal(result.mask.length, confidence.width * confidence.height);
  result.mask.forEach((value, i) => {
    const expected = confidence.data[4 * i] >= 128, actual = value >= 128;
    if (expected || actual) union++;
    if (expected && actual) intersection++;
  });
  t.diagnostic(result.renderer + ', CPU/GPU foreground IoU ' + (intersection / union).toFixed(4)
    + ', first frame ' + result.elapsed[0].toFixed(1) + ' ms, warm median ' + result.elapsed.slice(1).sort((a,b) => a-b)[2].toFixed(1)
    + ' ms (worker transfer, inference and test readback)');
  assert.ok(intersection / union > 0.96);
  await checkTemporalBlend(page, workerAsset('danmaku-render-worker'));

  await context.route('**/*.tflite', async route => {
    const response = await route.fetch(), body = Buffer.from(await response.body());
    body[body.length >> 1] ^= 0xff;
    await route.fulfill({ response, body });
  });
  await openPanel(page, 'comments'); await toggle.click();
  await panel.getByText('Foreground masking is unavailable for this video. Comments are still visible.').waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  assert.ok(await stage.locator('.danmaku-overlay canvas').count());
  await checkReleased();
  await context.unroute('**/*.tflite');
  await toggle.click(); await closePanel(page);
  await toggleOsd(true);
  await checkSilhouette(false);
  await toggleOsd(false);
  if (engine === chromium) assert.equal(maskWorkers().length, 1);
  await stage.locator('video').first().evaluate(video => video.dispatchEvent(new Event('encrypted')));
  await openPanel(page, 'comments');
  await toggle.waitFor({ state: 'detached' });
  await closePanel(page);
  await checkReleased();
  assert.ok(glyphs(await stage.screenshot()).foreground > before.foreground * 0.95);
  assert.deepEqual(errors, []);
  assert.ok(requests.every(([method, url]) => method === 'GET' && (!/^https?:/.test(url) || new URL(url).origin === origin)));
  if (engine === chromium) {
    const lan = await browser.newPage();
    const address = origin.replace('127.0.0.1', 'mediamanager-lan.test');
    await lan.goto(address);
    assert.equal(await lan.evaluate(() => !isSecureContext && !crypto.subtle), true);
    const options = { ...input, workerUrl: workerUrl.replace(origin, address) };
    const second = await lan.evaluate(infer, options);
    assert.deepEqual(second.mask, result.mask, 'LAN and loopback workers must use the same verified weights');
    await lan.context().route('**/*.tflite', async route => {
      const body = await readFile(join(publishedDir, 'selfie_segmenter_landscape.tflite'));
      body[body.length >> 1] ^= 0xff;
      await route.fulfill({ status: 200, contentType: 'application/octet-stream', body });
    });
    await assert.rejects(lan.evaluate(infer, options), /GPU mask inference failed/);
    await lan.close();
  }
});
