import { closePanel, openPanel } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { build, createServer } from 'vite';
import { createPlayerServer } from '../../apps/web/serve.mjs';

test('a paused browser frame grants crop changes only to the current detector and only once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-filter-activation-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'bars.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    'color=red:s=256x124:r=12:d=3,pad=256:192:0:34:black', '-c:v', 'libvpx', '-threads', '1', movie]);
  const server = await createServer({ root: resolve('apps/web'), logLevel: 'error', server: { host: '127.0.0.1', port: 0 } });
  await server.listen();
  t.after(() => server.close());
  const browser = await chromium.launch({ channel: 'chromium' });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/filter-test', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><main><video muted></video></main>' }));
  await page.route('**/bars.webm', route => route.fulfill({ contentType: 'video/webm', path: movie }));
  await page.goto('http://127.0.0.1:' + server.httpServer.address().port + '/filter-test');
  const result = await page.evaluate(async () => {
    const { browserPlaybackFilters } = await import('/src/playback-filter-target.ts');
    const video = document.querySelector('video');
    await new Promise((resolve, reject) => {
      video.onloadeddata = resolve;
      video.onerror = () => reject(new Error('Failed to decode the crop fixture'));
      video.src = '/bars.webm';
    });
    const scope = new AbortController();
    const target = browserPlaybackFilters({ video, lifetime: scope.signal });
    const activate = async () => {
      await target.execute({ type: 'set', operation: { kind: 'crop', intervalMs: 450, confirmations: 3 } });
      const { width, height, pts, epoch } = await target.execute({ type: 'sample' });
      return { type: 'insets', width, height, pts, epoch, left: 0, right: 0, top: 34, bottom: 34 };
    };
    const style = () => video.parentElement.style.getPropertyValue('--mm-filter-view-box');
    const old = await activate();
    await target.execute({ type: 'clear', kind: 'crop' });
    const current = await activate();
    const expired = await target.execute(old);
    const changed = await target.execute({ ...current, pts: current.pts + 0.1 });
    const before = style();
    const applied = await target.execute(current);
    const replay = await target.execute({ ...current, top: 0, bottom: 0 });
    const active = style();
    scope.abort();
    return { paused: video.paused, sameFrame: old.pts === current.pts, expired, changed, before, applied, replay, active, final: style() };
  });
  const { active, ...observations } = result;
  assert.match(active, /^inset\(/);
  assert.deepEqual(observations, { paused: true, sameFrame: true, expired: false, changed: false,
    before: '', applied: null, replay: false, final: '' });
});

test('packaged player measures hard bars and filters captured PCM independently, then restores native output', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-playback-filters-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'Speech and bars.webm');
  execFileSync('ffmpeg', ['-loglevel','error','-f','lavfi','-i',
    "color=red:s=256x192:r=24:d=30,drawbox=x=0:y=0:w=iw:h=34:color=black:t=fill:enable='lt(t,18)',drawbox=x=0:y=158:w=iw:h=34:color=black:t=fill:enable='lt(t,18)'",
    '-f','lavfi','-i',"aevalsrc=sin(2*PI*150*t)*if(lt(mod(t\\,8)\\,4)\\,0.65\\,0.015)|sin(2*PI*2200*t)*if(lt(mod(t\\,8)\\,4)\\,0.65\\,0.015):s=48000:d=30",
    '-c:v','libvpx','-cpu-used','8','-threads','2','-c:a','libopus','-b:a','160k',movie]);
  const dist = join(dir, 'dist');
  await build({ root: resolve('apps/web'), build: { outDir: dist }, logLevel: 'error' });
  const server = await createPlayerServer(dist);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ channel: 'chromium', args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  // Observe copies of the PCM delivered to the real destination. The player still owns the original connection.
  await page.addInitScript(() => {
    const connect = AudioNode.prototype.connect;
    function meter(node) {
      const splitter = node.context.createChannelSplitter(2);
      connect.call(node, splitter);
      const taps = [0, 1].map(channel => {
        const analyser = node.context.createAnalyser();
        analyser.fftSize = 4096;
        connect.call(splitter, analyser, channel);
        return analyser;
      });
      return () => taps.map(tap => {
        const samples = new Float32Array(tap.fftSize); tap.getFloatTimeDomainData(samples);
        return 10 * Math.log10(samples.reduce((sum, n) => sum + n * n, 0) / samples.length);
      });
    }
    window.testFilterMeters = [];
    AudioNode.prototype.connect = function (destination, ...args) {
      if (destination instanceof AudioDestinationNode) window.testFilterMeters.push({ read: meter(this), context: this.context });
      return connect.call(this, destination, ...args);
    };
    window.testSourceMeter = async video => {
      const context = new AudioContext(), stream = video.captureStream();
      await context.resume();
      const read = meter(context.createMediaStreamSource(stream));
      return { read, context, close: async () => { stream.getTracks().forEach(t => t.stop()); await context.close(); } };
    };
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media files').setInputFiles(movie);
  await page.getByRole('button', { name: 'Start playback' }).click();
  const video = page.locator('.surface video');
  await video.waitFor();
  // A wider viewport makes the change to the actual presented crop visible on all CI screen sizes.
  await page.addStyleTag({ content: '.stage {width:720px!important;height:304px!important;aspect-ratio:auto!important} ' });
  await video.evaluate(v => { v.volume = 0.7; });
  async function redPixels() {
    const p = PNG.sync.read(await video.screenshot({ style: '.stage > :not(.surface) {visibility:hidden!important}' }));
    let red = 0;
    for (let i = 0; i < p.data.length; i += 4) if (p.data[i] > 170 && p.data[i + 1] < 65 && p.data[i + 2] < 65) red++;
    return red;
  }
  async function choose(label, option) {
    await page.getByRole('button', { name: new RegExp('^' + label + ' ') }).click();
    await page.getByRole('option', { name: option, exact: true }).click();
  }
  const time = async seconds => {
    await video.evaluate(async (v, s) => {
      const seeked = new Promise(resolve => v.addEventListener('seeked', resolve, { once: true }));
      v.currentTime = s; await seeked; await v.play();
    }, seconds);
  };
  await openPanel(page, 'effects');
  await page.getByText('Playback filters', { exact: true }).click();
  await choose('Filter provider', 'Standard playback filters');
  await page.getByRole('button', { name: 'Letterbox crop Off', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: /^Display resampling / }).count(), 0);
  assert.equal(await page.evaluate(() => window.testFilterMeters.length), 0);
  for (const label of ['Letterbox crop', 'Dynamic range compression', 'Dialogue enhancement']) {
    assert.equal(await page.getByRole('button', { name: label + ' Off', exact: true }).count(), 1);
  }
  const before = await redPixels();
  await choose('Letterbox crop', 'Detect hard black bars');
  const box = () => video.evaluate(v => getComputedStyle(v).getPropertyValue('object-view-box'));
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.surface video')).getPropertyValue('object-view-box').includes('inset'));
  const measured = await box(), cropped = await redPixels();
  const inset = /inset\(([.\d]+)%/.exec(measured);
  assert.ok(inset && Math.abs(Number(inset[1]) * 192 / 100 - 34) < 0.01, 'Source-pixel crop ' + measured);
  assert.ok(cropped > before * 1.65, 'Visible active picture increased: ' + [before, cropped]);
  await time(14.5);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.surface video')).getPropertyValue('object-view-box').includes('inset'));
  await page.waitForFunction(() => document.querySelector('.surface video').currentTime >= 18);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.surface video')).getPropertyValue('object-view-box') === 'none');
  await time(1);
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.surface video')).getPropertyValue('object-view-box').includes('inset'));
  await choose('Letterbox crop', 'Off');
  assert.equal(await box(), 'none');
  const restored = await redPixels();
  assert.ok(Math.abs(restored - before) < before * 0.01);
  t.diagnostic('Active red pixels ' + [before, cropped, restored].join(' / ') + '; measured ' + measured);

  const read = async (processed, seconds) => {
    await time(seconds);
    const windows = await video.evaluate(async (v, { processed, seconds }) => {
      const meter = processed ? window.testFilterMeters.at(-1) : await window.testSourceMeter(v);
      // Seek completion can precede capture startup. Measure disjoint PCM
      // windows on both clocks within the same constant-amplitude segment.
      try {
        const samples = [], deadline = performance.now() + 8000;
        const interval = 4096 / meter.context.sampleRate + 0.025;
        let next = meter.context.currentTime + 0.45;
        let media = seconds + 0.45;
        while (samples.length < 5) {
          if (performance.now() > deadline || v.currentTime >= seconds + 2.85) {
            throw new Error('PCM window unavailable ' + JSON.stringify({
              samples, seconds, time: v.currentTime, state: meter.context.state, audio: meter.context.currentTime,
            }));
          }
          if (meter.context.currentTime >= next && v.currentTime >= media) {
            samples.push(meter.read().map(db => processed ? db : db + 20 * Math.log10(v.volume)));
            next = meter.context.currentTime + interval;
            media = v.currentTime + interval;
          }
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return samples;
      } finally { if (!processed) await meter.close(); }
    }, { processed, seconds });
    t.diagnostic('Stereo PCM dBFS ' + JSON.stringify({ processed, seconds, windows }));
    assert.ok(windows.flat().every(Number.isFinite), 'Both channels must deliver signal in every window');
    return [0, 1].map(channel => windows.map(sample => sample[channel]).sort((a, b) => a - b)[2]);
  };
  const loud = await read(false, 1), quiet = await read(false, 5);
  await choose('Dialogue enhancement', 'Dialogue presence');
  await page.waitForFunction(() => document.querySelector('.surface video').muted || document.querySelector('.audio-options [role="status"]'));
  assert.deepEqual(await page.evaluate(() => ({
    muted: document.querySelector('.surface video').muted, meters: window.testFilterMeters.length,
    error: document.querySelector('.audio-options [role="status"]')?.textContent ?? '',
  })), { muted: true, meters: 1, error: '' });
  const eq = await read(true, 1);
  assert.ok(Math.abs(eq[1] - loud[1] - 4) < 0.6 && Math.abs(eq[0] - loud[0]) < 0.6, 'EQ levels ' + [loud, eq]);
  await choose('Dynamic range compression', 'Night listening');
  await choose('Dialogue enhancement', 'Off');
  const compressed = await read(true, 1), compressedQuiet = await read(true, 5);
  const range = a => a[0][1] - a[1][1];
  const reduction = range([loud, quiet]) - range([compressed, compressedQuiet]);
  assert.ok(reduction > 5, 'Measured DRC range reduction ' + reduction);
  await choose('Dynamic range compression', 'Off');
  assert.deepEqual(await video.evaluate(v => [v.muted, v.volume]), [false, 0.7]);
  await page.waitForFunction(() => window.testFilterMeters.every(m => m.context.state === 'closed'));
  const off = await read(false, 1);
  for (const channel of [0, 1]) {
    assert.ok(Math.abs(off[channel] - loud[channel]) < 0.25, 'Restored levels ' + [loud, off]);
  }
  t.diagnostic('Web PCM dBFS ' + JSON.stringify({ loud, quiet, eq, compressed, compressedQuiet, off, reduction }));
  await choose('Dialogue enhancement', 'Dialogue presence');
  await page.waitForFunction(() => document.querySelector('.surface video').muted);
  if (await page.evaluate(() => document.pictureInPictureEnabled)) {
    await choose('Letterbox crop', 'Detect hard black bars');
    await page.waitForFunction(() => getComputedStyle(document.querySelector('.surface video')).getPropertyValue('object-view-box').includes('inset'));
    await closePanel(page);
    await page.locator('.controls').getByRole('button', { name: 'Picture in picture', exact: true }).click();
    await page.waitForFunction(() => document.pictureInPictureElement === document.querySelector('.surface video'));
    await page.waitForFunction(() => window.testFilterMeters.every(m => m.context.state === 'closed'));
    assert.equal(await box(), 'none');
    assert.deepEqual(await video.evaluate(v => [v.muted, v.volume, v.paused]), [false, 0.7, false]);
    assert.equal(await page.getByText('Playback filters', { exact: true }).count(), 0);
    await page.evaluate(() => document.exitPictureInPicture());
    await openPanel(page, 'effects');
    await page.getByText('Playback filters', { exact: true }).click();
    await choose('Filter provider', 'Standard playback filters');
    await choose('Dialogue enhancement', 'Dialogue presence');
    await page.waitForFunction(() => document.querySelector('.surface video').muted);
    t.diagnostic('Chromium entered and exited system picture in picture with original picture and audio routing.');
  }
  await video.evaluate(v => v.dispatchEvent(new Event('encrypted', { bubbles: true })));
  await page.waitForFunction(() => !document.querySelector('.surface video').muted && window.testFilterMeters.every(m => m.context.state === 'closed'));
  assert.equal(await page.getByText('Playback filters', { exact: true }).count(), 0);
  assert.equal(await video.evaluate(v => v.readyState >= 2), true);
  assert.deepEqual(errors, []);
});
