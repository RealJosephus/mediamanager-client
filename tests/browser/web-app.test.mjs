import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { preview } from 'vite';

test('opens local media online and offline and loads the pinned engine only for an unsupported container', { timeout: 90000 }, async t => {
  const root = fileURLToPath(new URL('../../apps/web/', import.meta.url));
  const server = await preview({ root, configFile: join(root, 'vite.config.ts'), preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.httpServer.address().port;
  const work = await mkdtemp(join(tmpdir(), 'mediamanager-web-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const direct = join(work, 'Opening.webm'), remux = join(work, 'Closing.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12', '-f', 'lavfi', '-i', 'sine=frequency=480',
    '-t', '6', '-c:v', 'libvpx', '-threads', '1', '-g', '12', '-c:a', 'libopus', '-flags:v', '+bitexact', '-fflags', '+bitexact', direct]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', direct, '-map', '0:v', '-an', '-c', 'copy', '-fflags', '+bitexact', remux]);
  const browser = await chromium.launch(); t.after(() => browser.close());
  const context = await browser.newContext(), page = await context.newPage();
  const errors = [], engineAssets = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/engine/')) engineAssets.push(request.url()); });
  await page.addInitScript(() => {
    window.heapCount = 0;
    WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) { heapCount++; return Reflect.construct(target, args); } });
  });
  await page.goto(url);
  const receipt = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    const manifest = await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
    const cache = await caches.open((await caches.keys()).find(name => name.startsWith('mediamanager-shell:')));
    return { scope: registration.scope, manifest, cached: (await cache.keys()).map(request => new URL(request.url).pathname) };
  });
  assert.equal(receipt.scope, url + '/'); assert.equal(receipt.manifest.display, 'standalone');
  for (const size of [192, 512]) assert.ok(receipt.cached.includes('/app-icon-' + size + '.png'));
  assert.ok(receipt.cached.includes('/index.html') && receipt.cached.some(path => path.endsWith('.js')));
  assert.ok(receipt.cached.every(path => !path.includes('native-player')));
  const select = (...files) => page.getByLabel('Media files').setInputFiles(files);
  const start = () => page.getByRole('button', { name: 'Start playback' }).click();
  const stop = () => page.getByRole('button', { name: 'Stop playback' }).click();
  async function checkDirect() {
    await start();
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('video').paused);
    await page.getByRole('slider', { name: 'Seek' }).press('End');
    await page.getByRole('slider', { name: 'Seek' }).press('ArrowLeft');
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return Math.abs(video.currentTime - video.duration) < 0.2;
    });
    await page.getByRole('button', { name: 'Enter immersive view' }).click();
    const bounds = await page.locator('.stage').boundingBox();
    assert.equal(bounds.width, page.viewportSize().width); assert.equal(bounds.height, page.viewportSize().height);
    await page.keyboard.press('Escape');
    assert.equal(await page.evaluate(() => window.heapCount), 0);
    await stop();
    assert.equal(await page.locator('video').count(), 0);
  }
  await select(direct, remux); await checkDirect();
  assert.deepEqual(engineAssets, []);
  await context.setOffline(true); await page.reload(); await select(direct, remux); await checkDirect();
  assert.deepEqual(engineAssets, []);
  await context.setOffline(false);
  await page.getByRole('button', { name: 'Closing.mkv' }).click(); await start();
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(p => Number(p.getStats().videoFrameRenderCount) > 0), null, { timeout: 24000 });
  await stop();
  await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.ok(engineAssets.some(asset => asset.endsWith('/avplayer/avplayer.js')));
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ browser: browser.version(), direct: createHash('sha256').update(await readFile(direct)).digest('hex'),
    matroska: createHash('sha256').update(await readFile(remux)).digest('hex'), cached: receipt.cached, engineRequests: engineAssets.length }));
});
