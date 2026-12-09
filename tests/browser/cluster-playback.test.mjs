import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { chooseTrack, outputTone } from './playback-controls.mjs';

test('plays filtered Matroska Clusters, seeks in raw coordinates and replaces the retained audio on track change', { timeout: 90000 }, async t => {
  const { stripMatroskaClusterBuffer } = await import(pathToFileURL(resolve(
    process.env.MM_PROXY_TEST_SOURCE ?? '.test-input/proxy/src/ebml-strip.mjs',
  )).href);
  const work = await mkdtemp(join(tmpdir(), 'mm-cluster-playback-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const media = join(work, 'multi-audio.mkv');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000',
    '-t', '24', '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-c:v', 'libx264', '-g', '8', '-profile:v', 'baseline',
    '-c:a', 'pcm_s16le', '-metadata:s:a:0', 'title=Main soundtrack', '-metadata:s:a:1', 'title=Commentary soundtrack', media]);
  const bytes = await readFile(media);
  const user = 'a'.repeat(32), id = 'b'.repeat(32), token = 'c'.repeat(32);
  const movie = { Id: id, Type: 'Movie', Name: 'Filtered Original', RunTimeTicks: 240_000_000 };
  const reads = [], reports = [];
  let sessions = 0;
  const server = await createPlayerServer();
  const app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname;
    if (!path.startsWith('/media/')) return app(request, response);
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/media/Users/AuthenticateByName') return json(200, { User: { Id: user, Name: 'Viewer' }, AccessToken: token });
    if (path === '/media/Videos/' + id + '/stream' && url.searchParams.get('ApiKey') === token) {
      const filtered = /^(\d+)-(\d+)$/u.exec(url.searchParams.get('mkvWindow') ?? '');
      const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? '');
      const start = Number(filtered?.[1] ?? range?.[1] ?? 0);
      const end = Math.min(Number(filtered?.[2] ?? (range?.[2] || bytes.length - 1)), bytes.length - 1);
      const extent = 'bytes ' + start + '-' + end + '/' + bytes.length;
      const type = 'video/x-matroska';
      if (filtered) {
        const keep = url.searchParams.get('mkvTracks');
        const output = stripMatroskaClusterBuffer(bytes.subarray(start, end + 1), keep.split(',').map(Number)).output;
        reads.push({ keep, start, end, size: output.length });
        return response.writeHead(200, { 'Content-Type': type, 'X-Stream-Strip-Mode': 'server', 'X-Stream-Window-Range': extent,
          'X-Stream-Keep-Tracks': keep, 'Content-Length': output.length }).end(output);
      }
      if (range) response.setHeader('Content-Range', extent);
      return response.writeHead(range ? 206 : 200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: '"mkv-fixture"',
        'X-Stream-Strip-Mode': 'server', 'Content-Length': end + 1 - start })
        .end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    if (!request.headers.authorization?.includes('Token="' + token + '"')) return json(401, {});
    if (path === '/media/Users/' + user + '/Items') return json(200, { Items: [movie], TotalRecordCount: 1 });
    if (path === '/media/Users/' + user + '/Items/' + id) return json(200, movie);
    if (path === '/media/Items/' + id + '/PlaybackInfo') {
      return json(200, { MediaManagerStreamDeliveryVersion: 1, PlaySessionId: (++sessions).toString().padStart(32, 'f'),
        MediaSources: [{ Id: id, Container: 'mkv', DefaultAudioStreamIndex: 1, SupportsDirectPlay: true, MediaStreams: [
          { Type: 'Video', Index: 0, Codec: 'h264' },
          { Type: 'Audio', Index: 1, Codec: 'pcm_s16le', Title: 'Main soundtrack', IsDefault: true },
          { Type: 'Audio', Index: 2, Codec: 'pcm_s16le', Title: 'Commentary soundtrack' },
        ] }] });
    }
    if (path.startsWith('/media/Sessions/Playing')) {
      reports.push({ path, body });
      return response.writeHead(204).end();
    }
    return json(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  page.on('pageerror', error => t.diagnostic(error.stack));
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Filtered Original', exact: true }).click();
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await outputTone(page, 480);
  assert.ok(reads.some(entry => entry.keep === '1,2' && entry.size < (entry.end + 1 - entry.start) * 0.6));
  const seek = page.getByRole('slider', { name: 'Seek', exact: true });
  const bounds = await seek.boundingBox();
  await seek.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(player => Math.abs(Number(player.currentTime) - 12000) < 1500));
  await seek.press('Home');
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(player => Number(player.currentTime) < 2000));
  await chooseTrack(page.getByRole('group', { name: 'Audio tracks' }), 'Commentary soundtrack');
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await outputTone(page, 960);
  assert.ok(reads.some(entry => entry.keep === '1,3'));
  assert.equal(sessions, 2);
  await page.locator('.playback-stats summary').click();
  const metric = page.locator('.playback-stats dt').filter({ hasText: 'Bytes saved by track stripping' }).locator('+ dd');
  await metric.waitFor();
  assert.ok(Number(await metric.textContent()) > 0);
  await page.getByRole('button', { name: 'Stop playback', exact: true }).click();
  await page.getByRole('button', { name: 'Start playback', exact: true }).waitFor();
  assert.deepEqual(reports.filter(report => report.path.endsWith('/Stopped')).map(report => report.body.AudioStreamIndex), [1, 2]);
});
