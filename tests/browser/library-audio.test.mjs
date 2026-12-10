import assert from 'node:assert/strict';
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

test('library playback maps HTTP sidecar tracks to audible PCM, seeks and reports the server index', { timeout: 90000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mm-audio-browser-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const files = await makeLibraryAudioFixture(dir);
  const bytes = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, path]) => [name, await readFile(path)])));
  const user = 'a'.repeat(32), id = 'b'.repeat(32), token = 'fixture-token', session = 'f'.repeat(32);
  const movie = { Id: id, Type: 'Movie', Name: sidecarTitle, RunTimeTicks: 300000000 };
  const tracks = [
    { Type: 'Video', Index: 20, Codec: 'h264', SupportsDirectPlay: true },
    { Type: 'Audio', Index: 21, Codec: 'aac', Title: 'Embedded' },
    ...[[11, 'mka', 'Commentary'], [4, 'flac', 'French mix'], [9, 'mka', 'Concert'], [3, 'dts', 'DTS mix']].map(([Index, ext, Title]) =>
      ({ Type: 'Audio', Index, Title, IsExternal: true, Codec: ext === 'dts' ? 'dts' : 'flac', Path: '/private/Recital.' + ext })),
    { Type: 'Audio', Index: 28, IsExternal: true, Codec: 'flac', Path: '/elsewhere/Recital.flac' },
  ];
  const requests = [], reports = [];
  let preparations = 0;
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  const app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (!path.startsWith('/source/')) return app(req, res);
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/source/Users/AuthenticateByName') return json(200, { User: { Id: user, Policy: { EnableMediaPlayback: true } }, AccessToken: token });
    if (!req.headers.authorization?.includes(token) && url.searchParams.get('ApiKey') !== token) return json(403, {});
    if (path === '/source/Users/' + user + '/Items') return json(200, { Items: [movie], TotalRecordCount: 1 });
    if (path === '/source/Users/' + user + '/Items/' + id) return json(200, movie);
    if (path === '/source/Items/' + id + '/PlaybackInfo') {
      preparations++;
      return json(200, { PlaySessionId: session, MediaSources: [{ Id: id, Protocol: 'File', IsRemote: false, Container: 'mp4',
        Path: '/private/Recital.mp4', SupportsDirectPlay: false, SupportsTranscoding: true,
        TranscodingUrl: '/Videos/' + id + '/master.m3u8?TranscodeReasons=AudioIsExternal', DefaultAudioStreamIndex: 11, MediaStreams: tracks }] });
    }
    if (path.startsWith('/source/Sessions/Playing')) {
      const data = [];
      for await (const chunk of req) data.push(chunk);
      reports.push([path.split('/').pop(), JSON.parse(Buffer.concat(data)).AudioStreamIndex]);
      return res.writeHead(204).end();
    }
    const match = /\/Audios\/(\d+)\/Stream\.(mka|flac|dts)$/.exec(path);
    const key = match?.[2] ?? (path === '/source/Videos/' + id + '/stream' ? 'movie' : '');
    if (!bytes[key]) return json(404, {});
    if (match) {
      requests.push([+match[1], key, req.headers.range]);
      if (path !== '/source/Videos/' + id + '/' + id + '/Audios/' + ({ mka: 9, flac: 4, dts: 3 })[key] + '/Stream.' + key)
        return json(403, {});
    }
    const block = bytes[key], range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || block.length - 1), block.length - 1);
    if (start > end) return res.writeHead(416).end();
    if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + block.length);
    res.writeHead(range ? 206 : 200, { 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start,
      'Content-Type': key === 'movie' ? 'video/mp4' : key === 'mka' ? 'audio/x-matroska' : 'audio/' + key });
    res.end(req.method === 'HEAD' ? undefined : block.subarray(start, end + 1));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/source');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: sidecarTitle, exact: true }).click();
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  await tone(page, 960);
  const menu = page.getByRole('group', { name: 'Audio tracks' });
  async function select(label, hz) {
    await menu.getByRole('button', { expanded: false }).click();
    await menu.getByRole('option', { name: label, exact: true }).click();
    await tone(page, hz);
  }
  const initialReads = requests.length;
  await select('Concert', 480);
  assert.equal(requests.length, initialReads, 'Switching within MKA must reuse the demuxer');
  await menu.getByLabel('Audio delay (ms)').fill('125');
  const seek = page.getByRole('slider', { name: 'Seek', exact: true });
  const bounds = await seek.boundingBox();
  await seek.click({ position: { x: bounds.width / 2, y: bounds.height / 2 } });
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 12);
  await tone(page, 480);
  await select('French mix', 660);
  await select('DTS mix', 1200);
  await menu.getByLabel('Audio delay (ms)').fill('-80');
  await select('Embedded', 330);
  await select('Commentary', 960);
  await page.getByRole('button', { name: 'Stop playback', exact: true }).click();
  await page.waitForSelector('button.start:enabled');
  assert.equal(preparations, 1);
  assert.deepEqual([...new Set(requests.map(([index]) => index))].sort((a,b) => a-b), [3,4,9]);
  assert.deepEqual(reports.at(-1), ['Stopped', 11]);
  assert.ok(reports.some(([, index]) => index === 3));
});
