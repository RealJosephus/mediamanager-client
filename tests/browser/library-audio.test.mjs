import { libraryCard } from './library-controls.mjs';
import { openPanel, closePanel, videoBack } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { makeLibraryAudioFixture, sidecarTitle } from '../integration/library-audio-fixture.mjs';

async function tone(page, hz) {
  await page.waitForFunction(wanted => {
    const peaks = [];
    for (const player of window.AVPlayer?.Instances ?? []) {
      const node = player.getAudioOutputNode();
      if (!node) continue;
      if (!node.observer) {
        node.observer = node.context.createAnalyser();
        node.observer.fftSize = 4096;
        node.observer.smoothingTimeConstant = 0;
        node.connect(node.observer);
      }
      const bins = new Float32Array(node.observer.frequencyBinCount);
      node.observer.getFloatFrequencyData(bins);
      const db = Math.max(...bins);
      if (db > -55) peaks.push(bins.indexOf(db) * node.context.sampleRate / node.observer.fftSize);
    }
    return peaks.length === 1 && Math.abs(peaks[0] - wanted) < 20;
  }, hz, { timeout: 10000 });
}

for (const mode of ['mp4', 'mkv', 'stalled', 'split']) test(mode === 'split'
  ? 'preencoded video switches preserve the PCM node, paused clock and source playback session'
  : mode === 'stalled' ? 'a stalled Matroska probe renews the playback session before reading movie bytes'
  : mode + ' library playback maps HTTP sidecar tracks to audible PCM, seeks and reports the server index', { timeout: 90000 }, async t => {
  const split = mode === 'split', stalled = mode === 'stalled', container = stalled || mode === 'mkv' ? 'mkv' : 'mp4';
  const dir = await mkdtemp(join(tmpdir(), 'mm-audio-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = split ? { audio: join(dir, 'audio.flac'), high: join(dir, 'high.mp4'), low: join(dir, 'low.mp4') }
    : await makeLibraryAudioFixture(dir);
  if (container === 'mkv') {
    const movie = join(dir, 'Recital.mkv');
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', files.movie, '-map', '0', '-c', 'copy', movie]);
    files.movie = movie;
  }
  if (split) {
    const encode = ['-an', '-c:v', 'libx264', '-g', '12', '-bf', '0', '-pix_fmt', 'yuv420p', '-threads', '1', '-movflags', '+faststart'];
    execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=yellow:s=320x180:r=12:d=30', '-f', 'lavfi', '-i', 'color=cyan:s=160x90:r=12:d=30',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=30',
      '-map', '0:v', ...encode, files.high, '-map', '1:v', ...encode, files.low, '-map', '2:a', '-c:a', 'flac', files.audio]);
  }
  const bytes = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, path]) => [name, await readFile(path)])));
  const types = { movie: container === 'mkv' ? 'video/x-matroska' : 'video/mp4', high: 'video/mp4', low: 'video/mp4',
    audio: 'audio/flac', mka: 'audio/x-matroska', flac: 'audio/flac', dts: 'audio/dts' };
  const user = 'a'.repeat(32), id = 'b'.repeat(32), token = 'fixture-token', session = 'f'.repeat(32);
  const movie = { Id: id, Type: 'Movie', Name: sidecarTitle, RunTimeTicks: 300000000 };
  const tracks = [
    { Type: 'Video', Index: 20, Codec: 'h264', SupportsDirectPlay: true },
    { Type: 'Audio', Index: 21, Codec: 'aac', Title: 'Embedded' },
    ...[[11, 'mka', 'Commentary'], [4, 'flac', 'French mix'], [9, 'mka', 'Concert'], [3, 'dts', 'DTS mix']].map(([Index, ext, Title]) =>
      ({ Type: 'Audio', Index, Title, IsExternal: true, Codec: ext === 'dts' ? 'dts' : 'flac', Path: '/private/Recital.' + ext })),
    { Type: 'Audio', Index: 28, IsExternal: true, Codec: 'flac', Path: '/elsewhere/Recital.flac' },
  ];
  const requests = [], reports = [], probes = [], readsBySession = new Set();
  const renewed = 'e'.repeat(32);
  let preparations = 0;
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  const app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (split && /^\/assets\/provider-[a-f0-9]{64}\.js$/.test(req.url)) {
      const original = JSON.stringify(req.url + '?original');
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }).end(`
        import * as original from ${original};
        export * from ${original};
        export async function connectSource(...args) {
          const session = await original.connectSource(...args);
          return { ...session, async prepare(...args) {
            const stream = await session.prepare(...args);
            const resource = name => {
              const url = new URL(stream.url);
              url.pathname = '/source/split/' + name;
              return url.href;
            };
            const qualities = ['high', 'low', 'missing'].map(id => ({
              id, label: id, original: false, deliveryKind: 'preencoded',
            }));
            return { ...stream, url: resource('audio'), extension: 'flac', externalAudio: undefined,
              audioTracks: [{ index: 17, title: 'Alternate' }, { index: 21, title: 'Recital' }],
              serverAudioSelection: true, audioIndex: 21, audioIndices: [21],
              qualities, selectedQualityId: 'high', separateVideo: qualities.map(({ id }) =>
                ({ qualityId: id, url: resource(id), extension: 'mp4' })) };
          } };
        }`);
      return;
    }
    if (!path.startsWith('/source/')) return app(req, res);
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/source/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
    if (path === '/source/Users/AuthenticateByName') return json(200, { User: { Id: user, Policy: { EnableMediaPlayback: true } }, AccessToken: token });
    if (!req.headers.authorization?.includes(token) && url.searchParams.get('ApiKey') !== token) return json(403, {});
    if (path === '/source/Users/' + user + '/Items') return json(200, { Items: [movie], TotalRecordCount: 1 });
    if (path === '/source/Users/' + user + '/Items/' + id) return json(200, movie);
    if (path === '/source/Items/' + id + '/PlaybackInfo') {
      preparations++;
      return json(200, { PlaySessionId: preparations === 1 ? session : renewed, MediaSources: [{ Id: id, Protocol: 'File', IsRemote: false, Container: container,
        Path: '/private/Recital.' + container, SupportsDirectPlay: false, SupportsTranscoding: true,
        TranscodingUrl: '/Videos/' + id + '/master.m3u8?TranscodeReasons=AudioIsExternal', DefaultAudioStreamIndex: 11, MediaStreams: tracks }] });
    }
    if (path.startsWith('/source/Sessions/Playing')) {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      reports.push([path.split('/').pop(), JSON.parse(Buffer.concat(data)).AudioStreamIndex]);
      return res.writeHead(204).end();
    }
    const match = /\/Audios\/(\d+)\/Stream\.(mka|flac|dts)$/.exec(path);
    const key = split && path.startsWith('/source/split/') ? path.split('/').pop() : match?.[2] ?? (path === '/source/Videos/' + id + '/stream' ? 'movie' : '');
    if (split) requests.push(key);
    if (!bytes[key]) return json(404, {});
    if (key === 'movie' && container === 'mkv') {
      const current = url.searchParams.get('PlaySessionId');
      if (req.method === 'HEAD') {
        probes.push(current);
        if (stalled && probes.length === 1) return;
      } else readsBySession.add(current);
      res.setHeader('ETag', '"recital"');
    }
    if (match) {
      requests.push([+match[1], key, req.headers.range]);
      if (path !== '/source/Videos/' + id + '/' + id + '/Audios/' + ({ mka: 9, flac: 4, dts: 3 })[key] + '/Stream.' + key)
        return json(403, {});
    }
    const block = bytes[key], range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || block.length - 1), block.length - 1);
    if (start > end) return res.writeHead(416).end();
    if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + block.length);
    res.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start, 'Content-Type': types[key] });
    res.end(req.method === 'HEAD' ? undefined : block.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/source');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, sidecarTitle).click();
  const replacement = stalled && page.waitForRequest(request => request.method() === 'HEAD'
    && new URL(request.url()).searchParams.get('PlaySessionId') === renewed);
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  async function returnToDetails() {
    await videoBack(page).click();
    await page.waitForSelector('button.start:enabled');
  }
  if (split) {
    await tone(page, 880);
    const menu = page.getByRole('group', { name: 'Quality' });
    async function choose(label) {
      await openPanel(page, 'quality');
      await menu.getByRole('button', { expanded: false }).click();
      await menu.getByRole('option', { name: label, exact: true }).click();
    }
    async function picture(width) {
      await page.waitForFunction(expected => {
        const video = document.querySelector('.surface video');
        if (document.querySelectorAll('.surface video').length !== 1 || video?.videoWidth !== expected || video.readyState < 2) return false;
        const ctx = document.createElement('canvas').getContext('2d');
        ctx.drawImage(video, 0, 0, 1, 1);
        const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
        return g > 180 && (expected === 320 ? r > 180 && b < 60 : b > 180 && r < 60);
      }, width);
    }
    await picture(320);
    await page.waitForFunction(() => document.querySelector('.surface video').currentTime > 1);
    const originalTime = await page.evaluate(() => {
      const pcm = window.AVPlayer.Instances.find(p => p.getAudioOutputNode());
      window.firstOutput = pcm.getAudioOutputNode();
      window.audioCommands = [];
      for (const command of ['pause', 'seek', 'destroy']) {
        const original = pcm[command].bind(pcm);
        pcm[command] = (...args) => { window.audioCommands.push(command); return original(...args); };
      }
      return document.querySelector('.surface video').currentTime;
    });
    const reads = () => requests.filter(key => key === 'audio').length;
    const initial = reads();
    assert.ok(initial > 0);
    await choose('low');
    await picture(160);
    await tone(page, 880);
    assert.deepEqual(await page.evaluate(() => window.audioCommands), []);
    const clock = () => page.evaluate(() => document.querySelector('.surface video').currentTime);
    assert.ok(await clock() >= originalTime - 0.1);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    const pausedAt = await clock();
    await choose('high');
    await picture(320);
    assert.ok(Math.abs(await clock() - pausedAt) < 0.03);
    await choose('missing');
    await page.getByRole('alert').filter({ hasText: 'The selected track could not be updated.' }).waitFor();
    await picture(320);
    assert.ok(Math.abs(await clock() - pausedAt) < 0.03);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await tone(page, 880);
    assert.ok(await page.evaluate(() => window.AVPlayer.Instances.some(p => p.getAudioOutputNode() === window.firstOutput)));
    assert.equal(reads(), initial);
    assert.equal(preparations, 1);
    assert.ok(requests.includes('missing'));
    await returnToDetails();
    assert.deepEqual(reports.at(-1), ['Stopped', 21]);
    return;
  }
  if (replacement) await replacement;
  await tone(page, 960);
  if (stalled) {
    await returnToDetails();
    assert.equal(preparations, 2);
    assert.deepEqual(probes, [session, renewed]);
    assert.deepEqual([...readsBySession], [renewed]);
    assert.deepEqual(reports.at(-1), ['Stopped', 11]);
    return;
  }
  const menu = page.getByRole('group', { name: 'Audio tracks' });
  async function select(label, hz) {
    await openPanel(page, 'tracks');
    await menu.getByRole('button', { expanded: false }).click();
    await menu.getByRole('option', { name: label, exact: true }).click();
    await tone(page, hz);
  }
  const initialReads = requests.length;
  await select('Concert', 480);
  assert.equal(requests.length, initialReads, 'Switching within MKA must reuse the demuxer');
  await menu.getByLabel('Audio delay (ms)').fill('125');
  await closePanel(page);
  const seek = page.getByRole('slider', { name: 'Seek', exact: true });
  const bounds = await seek.boundingBox();
  await seek.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 12);
  await tone(page, 480);
  await select('French mix', 660);
  await select('DTS mix', 1200);
  await openPanel(page, 'tracks');
  await menu.getByLabel('Audio delay (ms)').fill('-80');
  await select('Embedded', 330);
  if (mode === 'mkv') assert.deepEqual(probes, [session], 'Embedded audio must reuse the video file already open beside the sidecar');
  await select('Commentary', 960);
  await closePanel(page);
  await returnToDetails();
  assert.equal(preparations, 1);
  assert.deepEqual([...new Set(requests.map(([index]) => index))].sort((a,b) => a-b), [3,4,9]);
  assert.deepEqual(reports.at(-1), ['Stopped', 11]);
  assert.ok(reports.some(([, index]) => index === 3));
});
