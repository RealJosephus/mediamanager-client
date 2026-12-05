import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

test('opens local media online and offline and loads the pinned engine only for an unsupported container', { timeout: 90000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(head.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal((await fetch(url + '/sw.js', { method: 'POST' })).status, 405);
  assert.equal((await fetch(url + '/missing.js')).status, 404);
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
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/engine/')) engineAssets.push(request.url()); });
  await page.addInitScript(() => {
    window.heapCount = 0;
    WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) { heapCount++; return Reflect.construct(target, args); } });
  });
  await page.goto(url);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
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
  async function checkStats(pipeline, audioTrack) {
    const panel = page.locator('details.playback-stats');
    const summary = panel.locator('summary');
    assert.equal(await panel.evaluate(element => element.open), false);
    await summary.focus(); await page.keyboard.press('Enter');
    await panel.getByText(pipeline, { exact: true }).waitFor();
    await panel.getByText('128 × 72', { exact: true }).waitFor();
    assert.equal(await panel.getByText('Local file', { exact: true }).count(), 1);
    assert.ok(Number(await panel.locator('dt').filter({ hasText: 'Rendered frames' }).locator('..').locator('dd').innerText()) > 0);
    if (audioTrack) {
      await panel.getByText(audioTrack, { exact: true }).waitFor();
      await panel.locator('dd').filter({ hasText: /^[+-]?\d+\.\d{2} ms$/ }).waitFor();
    }
    await summary.press('Enter');
    await panel.locator('dl').waitFor({ state: 'detached' });
  }
  async function checkDirect() {
    await start();
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1);
    await checkStats('Tier 1 · Browser media element');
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
    await page.getByRole('button', { name: 'System fullscreen' }).click();
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('video'));
    await page.evaluate(() => document.exitFullscreen());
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
  await checkStats('Tier 3 · libmedia decoder');
  await stop();
  await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.ok(engineAssets.some(asset => asset.endsWith('/avplayer/avplayer.js')));
  const pinned = await page.evaluate(async () => {
    const names = await caches.keys();
    const cache = await caches.open(names.find(name => name.startsWith('mediamanager-engine:')));
    return (await cache.keys()).map(request => new URL(request.url).pathname);
  });
  assert.ok(pinned.some(path => /^\/engine\/[0-9a-f]{40}\/avplayer\/avplayer\.js$/.test(path)));
  assert.ok(pinned.every(path => path.startsWith('/engine/')));
  await context.setOffline(true); await page.reload(); await select(remux); await start();
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(p => Number(p.getStats().videoFrameRenderCount) > 0));
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  await context.setOffline(false);
  const folder = join(work, 'Movie folder');
  await mkdir(folder);
  const movie = join(folder, 'Movie.mp4'), audio = join(folder, 'Movie.en.mka');
  const cue = 'WEBVTT\n\n00:00:00.000 --> 00:00:18.000\nOpening caption\n';
  await writeFile(join(folder, 'Movie.en.vtt'), cue);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24', '-t', '18',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '24', '-threads', '1', '-an', '-movflags', '+faststart', movie]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000', '-map', '0:a', '-map', '1:a',
    '-metadata:s:a:0', 'title=Main', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'title=Commentary',
    '-metadata:s:a:1', 'language=jpn', '-c:a', 'flac', '-t', '18', audio]);
  await page.getByLabel('Media folder').setInputFiles(folder);
  assert.equal(await page.getByRole('region', { name: 'Media player' }).count(), 1);
  assert.equal(await page.getByRole('complementary', { name: 'Play queue' }).getByRole('button').count(), 1);
  await start();
  await page.getByRole('button', { name: 'Main · eng' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'System fullscreen' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Picture in picture' }).count(), 0);
  async function checkCaption() {
    const group = page.getByRole('group', { name: 'Subtitles' });
    await group.getByRole('button', { name: 'Movie.en.vtt' }).click();
    await page.waitForFunction(() => document.querySelector('video').textTracks[0]?.activeCues?.[0]?.text === 'Opening caption');
    const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
    await delay.fill('16000');
    await page.waitForFunction(() => {
      const track = document.querySelector('video').textTracks[0];
      return track.cues[0].startTime === 16 && !track.activeCues.length;
    });
    await delay.fill('-800');
    await page.waitForFunction(() => {
      const track = document.querySelector('video').textTracks[0];
      return track.cues[0].startTime === -0.8 && track.activeCues[0]?.text === 'Opening caption';
    });
    await delay.fill('0');
    await page.waitForFunction(() => document.querySelector('video').textTracks[0].cues[0].endTime === 18);
    const blob = await page.locator('track').getAttribute('src');
    await group.getByRole('button', { name: 'Off' }).click();
    assert.equal(await page.evaluate(() => document.querySelector('video').textTracks[0].mode), 'disabled');
    return blob;
  }
  const captionBlob = await checkCaption();
  async function tone(frequency) {
    return page.evaluate(async wanted => {
      const output = AVPlayer.Instances.map(player => player.getAudioOutputNode()).find(Boolean);
      const analyser = output.context.createAnalyser();
      analyser.fftSize = 4096; analyser.smoothingTimeConstant = 0;
      const bins = new Float32Array(analyser.frequencyBinCount);
      try {
        output.connect(analyser);
        const until = performance.now() + 5000;
        let matches = 0;
        while (performance.now() < until) {
          analyser.getFloatFrequencyData(bins);
          const peak = bins.indexOf(Math.max(...bins));
          const hz = peak * output.context.sampleRate / analyser.fftSize;
          matches = bins[peak] > -75 && Math.abs(hz - wanted) < 20 ? matches + 1 : 0;
          if (matches >= 4) return hz;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw Error('The selected output did not reach ' + wanted + ' Hz');
      } finally { output.disconnect(analyser); analyser.disconnect(); }
    }, frequency);
  }
  const firstTone = await tone(480);
  await page.getByRole('button', { name: 'Commentary · jpn' }).click();
  const secondTone = await tone(960);
  assert.equal(await page.getByRole('button', { name: 'Commentary · jpn' }).getAttribute('aria-pressed'), 'true');
  await page.getByRole('spinbutton', { name: 'Audio delay (ms)' }).fill('125');
  assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 2);
  await page.getByRole('button', { name: 'Enter immersive view' }).click();
  assert.equal((await page.locator('.stage').boundingBox()).height, page.viewportSize().height);
  await page.keyboard.press('Escape');
  await stop();
  await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.equal(await page.evaluate(url => fetch(url).then(() => true, () => false), captionBlob), false);
  await page.getByRole('button', { name: 'Original audio' }).click();
  await start(); await checkCaption(); await stop();
  const secondFolder = join(work, 'Software folder');
  await mkdir(secondFolder);
  await copyFile(remux, join(secondFolder, 'Closing.mkv'));
  await writeFile(join(secondFolder, 'Closing.en.vtt'), cue.trimEnd());
  await page.getByLabel('Media folder').setInputFiles(secondFolder);
  await start();
  const options = page.getByRole('group', { name: 'Subtitles' });
  try {
    await options.or(page.getByRole('alert')).first().waitFor({ timeout: 15000 });
    assert.equal(await page.getByRole('alert').count(), 0, await page.locator('main').innerText());
  } catch (error) {
    const snapshot = await page.evaluate(() => ({ screen: document.querySelector('main').innerText,
      players: window.AVPlayer?.Instances.map(p => ({ status: p.status,
        streams: p.getStreams().map(({ mediaType, id, metadata }) => ({ mediaType, id, title: metadata.title })) })) }));
    t.diagnostic(JSON.stringify(snapshot));
    throw error;
  }
  const visibleCaption = page.locator('.ASS-dialogue').filter({ hasText: 'Opening caption' }).first();
  await visibleCaption.waitFor({ timeout: 5000 });
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const off = options.getByRole('button', { name: 'Off' });
  await off.scrollIntoViewIfNeeded();
  assert.equal(await off.evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), true, 'Rendered subtitles must keep the controls clickable');
  await off.click();
  await visibleCaption.waitFor({ state: 'hidden', timeout: 5000 });
  await options.getByRole('button', { name: 'Closing.en.vtt' }).click();
  await page.waitForFunction(() => AVPlayer.Instances[0]?.getSelectedSubtitleStreamId() >= 0);
  await visibleCaption.waitFor({ timeout: 5000 });
  const subtitleDelay = options.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
  await subtitleDelay.fill('16000');
  await visibleCaption.waitFor({ state: 'hidden', timeout: 5000 });
  await subtitleDelay.fill('-800');
  await visibleCaption.waitFor({ timeout: 5000 });
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  const embedded = join(work, 'Embedded tracks.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', movie, '-i', audio, '-map', '0:v:0', '-map', '1:a',
    '-c', 'copy', '-disposition:a:0', '0', '-disposition:a:1', 'default', '-fflags', '+bitexact', embedded]);
  await select(embedded); await start();
  const embeddedTracks = page.getByRole('group', { name: 'Audio tracks' });
  try { await embeddedTracks.or(page.getByRole('alert')).first().waitFor({ timeout: 15000 }); }
  catch (error) {
    const stats = page.locator('details.playback-stats summary');
    if (await stats.count()) { await stats.click(); await stats.locator('..').locator('dl').waitFor({ timeout: 1500 }).catch(() => {}); }
    const snapshot = await page.evaluate(() => ({ screen: document.querySelector('main').innerText,
      players: AVPlayer.Instances.map(p => ({ hybrid: p.getHybridAudioStreamId(), mse: p.isMSE(), status: p.status,
        video: p.getSelectedVideoStreamId(), audio: p.getSelectedAudioStreamId(), streams: p.getStreams().map(s => ({
          id: s.id, type: s.mediaType, codec: s.codecparProxy.codecId, profile: s.codecparProxy.profile, disposition: s.disposition,
          title: s.metadata.title, language: s.metadata.language })) })) }));
    t.diagnostic(JSON.stringify(snapshot));
    throw error;
  }
  assert.equal(await page.getByRole('alert').count(), 0, await page.locator('main').innerText());
  assert.equal(await embeddedTracks.getByRole('button', { name: 'Commentary · jpn' }).getAttribute('aria-pressed'), 'true');
  const embeddedVideo = await page.evaluate(async () => {
    const video = document.querySelector('video');
    const frame = await new Promise(resolve => video.requestVideoFrameCallback((_, frame) => resolve(frame)));
    const native = AVPlayer.Instances.find(p => p.isMSE()), software = AVPlayer.Instances.find(p => !p.isMSE());
    return { count: AVPlayer.Instances.length, videoWidth: frame.width, videoHeight: frame.height,
      videoAudio: native.getSelectedAudioStreamId(), audioVideo: software.getSelectedVideoStreamId(),
      preferredIndex: native.getStreams().find(stream => stream.id === native.getHybridAudioStreamId())?.index,
      selectedIndex: software.getStreams().find(stream => stream.id === software.getSelectedAudioStreamId())?.index,
      separateOutput: Boolean(software.getAudioOutputNode()) };
  });
  assert.deepEqual([embeddedVideo.count, embeddedVideo.videoWidth, embeddedVideo.videoHeight, embeddedVideo.videoAudio,
    embeddedVideo.audioVideo, embeddedVideo.separateOutput], [2, 128, 72, -1, -1, true]);
  assert.equal(embeddedVideo.preferredIndex, 2);
  assert.equal(embeddedVideo.selectedIndex, embeddedVideo.preferredIndex);
  const embeddedCommentary = await tone(960);
  await checkStats('Tier 2 · Media source and AudioWorklet', 'Commentary · jpn');
  await embeddedTracks.getByRole('button', { name: 'Main · eng' }).click();
  const embeddedMain = await tone(480);
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  await page.evaluate(() => {
    const play = AVPlayer.prototype.play;
    AVPlayer.prototype.play = function (options) {
      if (options?.preferMSE && !options.audio) {
        AVPlayer.prototype.play = play;
        throw Error('Simulated native surface initialization failure');
      }
      return play.call(this, options);
    };
  });
  await start();
  await page.waitForFunction(() => AVPlayer.Instances.length === 1 && !AVPlayer.Instances[0].isMSE()
    && Number(AVPlayer.Instances[0].getStats().videoFrameRenderCount) > 0);
  await tone(960);
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ browser: browser.version(), direct: createHash('sha256').update(await readFile(direct)).digest('hex'),
    matroska: createHash('sha256').update(await readFile(remux)).digest('hex'), sidecar: createHash('sha256').update(await readFile(audio)).digest('hex'),
    firstTone, secondTone, embedded: createHash('sha256').update(await readFile(embedded)).digest('hex'),
    embeddedVideo, embeddedCommentary, embeddedMain, cached: receipt.cached, offlineDecoder: pinned, engineRequests: engineAssets.length }));
});
