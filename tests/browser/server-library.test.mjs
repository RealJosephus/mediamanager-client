import { libraryCard, librarySettings, signOut } from './library-controls.mjs';
import { checkConfirmationActions, checkKeyboardAccess, keyboardInset } from './keyboard.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, firefox, webkit } from 'playwright';
import { PNG } from 'pngjs';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { presentationGraphics } from '../subtitles/bitmap-fixture.mjs';
import { parseMatroskaCues, parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { attachController, chooseTrack, outputTone, openPanel, closePanel, holdSeekToStart, toggleStats, videoBack } from './playback-controls.mjs';

const playbackCultures = [
  { DisplayName: 'English', TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'eng' },
  { DisplayName: 'French', TwoLetterISOLanguageName: 'fr', ThreeLetterISOLanguageName: 'fra', ThreeLetterISOLanguageNames: ['fra', 'fre'] },
  { DisplayName: 'German', TwoLetterISOLanguageName: 'de', ThreeLetterISOLanguageName: 'deu' },
];

async function listen(t, server) {
  // These fixtures serve HTTP only. Keep WebSocket handshakes out of the HTTP request assertions.
  server.on('upgrade', (_request, socket) => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

async function openTrackedPage(t, browser, options = {}) {
  // This suite locates translated controls by their English accessible names.
  const page = await browser.newPage({ locale: 'en-US', ...options });
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error));
  t.after(() => assert.deepEqual(pageErrors, []));
  return page;
}

const webm = { extension: 'webm', container: 'matroska,webm', codec: 'vp8', audio: 'opus', encode: ['-c:v', 'libvpx', '-c:a', 'libopus'] };
const mp4 = { extension: 'mp4', container: 'mov,mp4,m4a,3gp,3g2,mj2', codec: 'h264',
  encode: ['-c:v', 'libx264', '-profile:v', 'baseline', '-movflags', '+faststart'] };
const mkv = { extension: 'mkv', container: 'matroska,webm', codec: 'h264', audio: 'aac', multipleTracks: true,
  encode: ['-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac'] };
const multiMp4 = { ...mp4, audio: 'aac', multipleTracks: true, encode: [...mp4.encode, '-c:a', 'aac'] };
for (const [engine, format] of [[chromium, webm], [firefox, webm], [webkit, mp4]]) {
  test(engine.name() + ' browses, plays and resumes a movie under an authenticated server base path',
    t => playFromLibrary(t, engine, format));
}
test('plays, switches tracks and resumes the original Matroska stream with the bundled decoder', { timeout: 90000 },
  t => playFromLibrary(t, chromium, mkv));
for (const engine of [chromium, webkit]) {
  test(engine.name() + ' plays the account-selected MP4 audio track before switching back to the file default',
    { timeout: 90000 }, t => playFromLibrary(t, engine, multiMp4));
}

test('only an explicit sign-in brings an unknown or corrected address back above the keyboard', { timeout: 60000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const requests = [];
  let release;
  const blocked = new Promise(resolve => { release = resolve; });
  const interrupted = Promise.withResolvers();
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    requests.push([req.method, req.url]);
    if (req.url.startsWith('/slow/')) {
      res.once('close', () => interrupted.resolve());
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"ProductName":"MediaManager",');
      return;
    }
    if (req.url.startsWith('/unknown/')) await blocked;
    if (req.url === '/System/Info/Public') {
      return res.end(JSON.stringify({ ProductName: 'MediaManager', ServerName: 'Screen room' }));
    }
    res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { viewport: { width: 568, height: 240 }, hasTouch: true });
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  const url = page.getByLabel('Server URL'), username = page.getByLabel('Username');
  const submit = page.getByRole('button', { name: 'Sign in', exact: true });
  await url.fill(api + '/unknown');
  await url.press('Enter');
  await username.fill('Ava');
  release();
  const error = page.getByRole('alert').filter({ hasText: 'identify the server' });
  await error.waitFor();
  assert.ok(await username.evaluate(field => field === document.activeElement));
  await submit.click();
  await url.and(page.locator(':enabled:focus[aria-invalid=true]')).waitFor();
  for (const height of [240, 168]) {
    await page.setViewportSize({ width: 568, height });
    await page.waitForFunction(() => {
      const field = document.activeElement;
      const area = field.closest('.connection-body')?.getBoundingClientRect();
      const hint = document.getElementById(field.getAttribute('aria-describedby'))?.getBoundingClientRect();
      return area && hint && field.getBoundingClientRect().top >= area.top && hint.bottom <= area.bottom;
    });
  }
  const count = requests.length;
  await page.getByRole('button', { name: /^Source plugin/ }).click();
  await page.getByRole('option', { name: 'Detect automatically' }).waitFor();
  await page.keyboard.press('Escape');
  await url.fill(api + '/slow');
  const [discovery] = await Promise.all([
    page.waitForResponse(response => response.url().startsWith(api + '/slow/')),
    url.press('Enter'),
  ]);
  assert.equal(discovery.request().frame(), page.mainFrame());
  const headers = await discovery.request().allHeaders();
  for (const header of ['authorization', 'cookie', 'referer']) assert.equal(headers[header], undefined);
  await url.fill(api + '/emby');
  await interrupted.promise;
  await submit.click();
  await page.getByText('Screen room', { exact: true }).waitFor();
  await url.and(page.locator(':enabled:focus')).waitFor();
  assert.equal(await url.inputValue(), api + '/');
  assert.equal(await username.inputValue(), 'Ava');
  assert.equal(await error.count(), 0);
  assert.ok(requests.every(([method]) => method === 'GET'));
  assert.equal(requests.filter(([, path]) => path.startsWith('/slow/')).length, 1);
  assert.ok(requests.slice(count).every(([, path]) => !path.startsWith('/unknown/')));
});

test('previews indexed library video with one bounded Range and leaves the paused movie in place', { timeout: 90000 },
  t => playIndexedMovie(t, 'preview'));
test('preserves actual media denials and refreshes a transient response only once with the bundled decoder', { timeout: 90000 },
  t => playIndexedMovie(t, 'response'));

async function playIndexedMovie(t, scenario) {
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-cues-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, 'colors.mkv'), duration = 180;
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    "color=lime:s=160x90:r=8,drawbox=w=iw:h=ih:color=red:t=fill:enable='gte(t,5)',drawbox=w=iw:h=ih:color=blue:t=fill:enable='gte(t,60)'",
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-c:a', 'flac',
    '-t', String(duration), '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-g', '8', '-sc_threshold', '0',
    '-b:v', '500k', '-minrate', '500k', '-maxrate', '500k', '-bufsize', '500k', '-x264-params', 'nal-hrd=cbr', file]);
  const bytes = await readFile(file);
  const header = parseMatroskaHeaderIndex(bytes);
  const cues = parseMatroskaCues(header.cuesInline, header.segmentDataOffset, header.timestampScaleNs);
  const cueTimes = new Map(cues.map(cue => [cue.clusterOffset, cue.timeSeconds]));
  const user = 'a'.repeat(32), id = 'b'.repeat(32), token = 'c'.repeat(32);
  const movie = { Id: id, Type: 'Movie', Name: 'Cue colors', RunTimeTicks: duration * 1e7 };
  const probes = [], mediaReads = [];
  const reports = [], refusedRoutes = [];
  let refusal = 0;
  let rejectStatus = 0;
  let deliveryMode;
  let stall, changed, sessions = 0, withSheet = false, sheets = 0, missingSheets = 0;
  const redirects = [], atServer = [], atStorage = [];
  let denyCors = false;
  const storage = await listen(t, createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d*)$/u.exec(req.headers.range ?? '');
    const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || bytes.length - 1), bytes.length - 1);
    atStorage.push({ path: req.url, method: req.method, start, end, denied: denyCors,
      leaked: Boolean(req.headers.authorization || req.headers.cookie || req.headers.referer || req.url.includes(token)) });
    if (!denyCors) res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, ETag');
    res.setHeader('Cache-Control', 'no-store');
    if (range) res.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
    res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes',
      'Content-Length': end + 1 - start, ETag: '"original"' });
    res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
  }));
  const png = new PNG({ width: 160, height: 90 });
  png.data.fill(255);
  const sheet = PNG.sync.write(png);
  const server = await createPlayerServer(), app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (!path.startsWith('/media/')) return app(req, res);
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (path === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (path === '/media/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Viewer' }, AccessToken: token, ServerId: 'film-server' });
    if (path === '/media/Videos/' + id + '/stream' && url.searchParams.get('ApiKey') === token) {
      const range = /^bytes=(\d+)-(\d*)$/u.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || bytes.length - 1), bytes.length - 1);
      mediaReads.push([req.method, start, end]);
      if (deliveryMode && url.searchParams.get('streamDelivery') === 'auto') {
        res.setHeader('X-Stream-Strip-Mode', deliveryMode);
      }
      if (rejectStatus && req.method === 'GET') {
        const receipt = String(++refusal);
        res.setHeader('X-Test-Attempt', receipt);
        refusedRoutes.push({ route: url.searchParams.get('streamDelivery'), session: url.searchParams.get('PlaySessionId'),
          receipt, socket: req.socket, range: req.headers.range });
        return res.writeHead(rejectStatus, 'Private upstream reason', { 'Cache-Control': 'no-store' }).end('private response');
      }
      if (withSheet && url.searchParams.get('streamDelivery') === 'auto') {
        const path = '/short-lived/' + (redirects.length + 1);
        redirects.push(path);
        return res.writeHead(302, { Location: storage + path, 'Cache-Control': 'private, no-store' }).end();
      }
      if (withSheet && url.searchParams.get('streamDelivery') === 'server') atServer.push({ start, end });
      const probe = cueTimes.has(start) && range?.[2] && end - start + 1 <= 512 * 1024;
      if (req.method === 'GET') res.setHeader('ETag', probe && changed ? '"replacement"' : '"original"');
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start });
      if (probe) {
        probes.push({ start, end });
        changed?.resolve();
        if (stall) {
          res.once('close', stall.closed.resolve);
          res.write(bytes.subarray(start, start + 1));
          stall.opened.resolve();
          return;
        }
      }
      return res.end(req.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    if (path === '/media/Videos/' + id + '/Trickplay/160/0.jpg' && url.searchParams.get('ApiKey') === token) {
      sheets++;
      return res.writeHead(200, { 'Content-Type': 'image/png' }).end(sheet);
    }
    if (path === '/media/Videos/' + id + '/Trickplay/160/1.jpg' && url.searchParams.get('ApiKey') === token) {
      missingSheets++;
      return res.writeHead(404, { 'Cache-Control': 'no-store' }).end();
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) return res.writeHead(401).end();
    if (path === '/media/Sessions') return json([]);
    if (path === '/media/Users/' + user + '/Items') return json({ Items: [movie], TotalRecordCount: 1 });
    if (path === '/media/Users/' + user + '/Items/' + id) return json({ ...movie, Trickplay: withSheet
      ? { [id]: { 160: { Width: 160, Height: 90, TileWidth: 1, TileHeight: 1, Interval: 140000, ThumbnailCount: 2 } } } : undefined });
    if (path === '/media/Items/' + id + '/PlaybackInfo') return json({ PlaySessionId: String(++sessions).padStart(32, 'f'),
      MediaSources: [{ Id: id, Container: 'mkv', SupportsDirectPlay: true, DefaultAudioStreamIndex: 1,
        ...(scenario === 'response' && { SupportsTranscoding: true }),
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'flac' }] }] });
    if (path.startsWith('/media/Sessions/Playing')) {
      let raw = '';
      req.setEncoding('utf8');
      req.on('data', chunk => { raw += chunk; });
      req.on('end', () => {
        reports.push({ path, ...JSON.parse(raw) });
        res.writeHead(204).end();
      });
      return;
    }
    res.writeHead(404).end();
  });
  const origin = await listen(t, server);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  const title = libraryCard(page, movie.Name);
  await title.click();
  const start = page.getByRole('button', { name: 'Start playback', exact: true });
  const stop = videoBack(page);
  const slider = page.getByRole('slider', { name: 'Seek', exact: true });
  const video = page.locator('.surface video');
  async function playAndPause(bufferUntil = 0) {
    await start.click();
    await page.waitForFunction(end => {
      const v = document.querySelector('.surface video');
      return v?.currentTime > 0 && v.buffered.length && v.buffered.end(0) >= end;
    }, bufferUntil);
    await page.getByRole('button', { name: 'Pause', exact: true }).press('Enter');
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
  }
  if (scenario === 'response') {
    const card = page.locator('.mm-player-error-card');
    const requested = [], received = [];
    page.on('request', request => {
      const { pathname, searchParams } = new URL(request.url());
      if (request.method() === 'GET' && pathname === '/media/Videos/' + id + '/stream') {
        requested.push({ route: searchParams.get('streamDelivery'), session: searchParams.get('PlaySessionId') });
      }
    });
    page.on('response', response => {
      const { pathname, searchParams } = new URL(response.url());
      if (response.request().method() === 'GET' && pathname === '/media/Videos/' + id + '/stream') {
        received.push({ session: searchParams.get('PlaySessionId'), status: response.status(),
          receipt: response.headers()['x-test-attempt'] });
      }
    });
    async function checkStatus(status) {
      await card.getByRole('button', { name: 'Retry' }).waitFor();
      assert.equal(await card.getByRole('alert').innerText(), 'The media request failed (HTTP ' + status + ').');
      assert.equal(await card.getByRole('button', { name: 'Try server transcode' }).count(), 0);
      assert.doesNotMatch(await card.innerText(), /private|ApiKey|https?:/i);
      await stop.click();
      await start.waitFor();
    }
    // An unadvertised server keeps the original URL. A declared mode uses
    // the negotiated route and only the proxy mode offers a server fallback.
    for (const [status, mode, count] of [[408, undefined, 2], [503, 'server', 2], [429, 'proxy-via-server', 1]]) {
      const before = sessions;
      deliveryMode = mode;
      rejectStatus = status;
      await start.click();
      await checkStatus(status);
      assert.equal(sessions, before + count);
      const expected = Array.from({ length: count }, (_, index) => ({
        route: mode ? 'auto' : null, session: String(before + index + 1).padStart(32, 'f'),
      }));
      assert.deepEqual(requested.splice(0), expected, 'Browser requests for HTTP ' + status);
      // Chromium can replay HTTP/1.1 on a different socket after a 408.
      // Match the exact response Chromium exposed to each request, including
      // when the pool had idle sockets with no previous HTTP requests.
      const wire = refusedRoutes.splice(0);
      assert.equal(received.length, count);
      for (const attempt of expected) {
        const response = received.shift();
        assert.equal(response.status, status);
        assert.equal(response.session, attempt.session);
        assert.ok(response.receipt, 'Missing media response receipt');
        const range = wire[0]?.range;
        assert.match(range, /^bytes=0-\d+$/u);
        const sockets = new Set();
        let next;
        do {
          next = wire.shift();
          assert.ok(next, 'Missing media GET for HTTP ' + status);
          assert.deepEqual({ route: next.route, session: next.session, range: next.range }, { ...attempt, range });
          assert.ok(!sockets.has(next.socket), 'Replayed a refused request on the same connection');
          sockets.add(next.socket);
        } while (status === 408 && next.receipt !== response.receipt);
        assert.equal(next.receipt, response.receipt);
      }
      assert.equal(wire.length, 0);
      assert.deepEqual(reports, []);
    }
    rejectStatus = 0;
    deliveryMode = 'proxy-via-server';
    await playAndPause();
    const playing = sessions;
    rejectStatus = 403;
    const bounds = await slider.boundingBox();
    await slider.click({ position: { x: bounds.width * .72, y: bounds.height / 2 } });
    await checkStatus(403);
    assert.equal(sessions, playing);
    assert.ok(refusedRoutes.length && refusedRoutes.every(row => row.route === 'auto' &&
      row.session === String(playing).padStart(32, 'f')));
    const stops = reports.filter(row => row.path.endsWith('/Stopped'));
    assert.equal(stops.length, 1);
    assert.equal(stops[0].PlaySessionId, String(playing).padStart(32, 'f'));
    assert.ok(stops[0].PositionTicks >= 0 && stops[0].PositionTicks < duration * 1e7);
    return;
  }
  async function hover(seconds) {
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + box.width * seconds / duration, box.y + box.height / 2);
  }
  async function color(channel) {
    await page.waitForFunction(channel => {
      const img = document.querySelector('.seek-preview img');
      if (!img?.complete || !img.naturalWidth) return false;
      const ctx = document.createElement('canvas').getContext('2d');
      ctx.drawImage(img, 0, 0, 1, 1);
      const rgb = ctx.getImageData(0, 0, 1, 1).data;
      return rgb[channel] > 175 && rgb[(channel + 1) % 3] < 50 && rgb[(channel + 2) % 3] < 50;
    }, channel, { timeout: 5000 });
  }
  await playAndPause(5.75);
  const pausedAt = await video.evaluate(v => {
    window.previewSeeks = 0;
    v.addEventListener('seeking', () => window.previewSeeks++);
    return v.currentTime;
  });
  const reads = mediaReads.length;
  assert.ok(pausedAt < 5);
  await hover(1);
  await color(1);
  await hover(5.5);
  await color(0);
  await hover(100);
  await page.waitForTimeout(140);
  await page.mouse.move(0, 0);
  await page.waitForTimeout(300);
  assert.equal(mediaReads.length, reads);
  assert.deepEqual(probes, []);

  await hover(110.5);
  await color(2);
  assert.equal(mediaReads.length, reads + 1);
  assert.equal(probes.length, 1);
  assert.ok(Math.abs(cueTimes.get(probes[0].start) - 110) <= 1);
  assert.ok(probes[0].end - probes[0].start + 1 >= 256 * 1024);
  await page.mouse.move(0, 0);
  await hover(110.5);
  await color(2);
  assert.equal(probes.length, 1);

  stall = { opened: Promise.withResolvers(), closed: Promise.withResolvers() };
  await hover(125);
  await stall.opened.promise;
  await hover(1);
  await stall.closed.promise;
  await color(1);
  stall = { opened: Promise.withResolvers(), closed: Promise.withResolvers() };
  await hover(140);
  await stall.opened.promise;
  await stall.closed.promise; // The deadline cancels even a server that never finishes the response.
  stall = undefined;
  await hover(150);
  await page.waitForTimeout(650);
  assert.equal(probes.length, 3);
  assert.equal(await page.locator('.seek-preview img').count(), 0);
  assert.equal(await video.evaluate(v => v.currentTime), pausedAt);
  assert.equal(await page.evaluate(() => window.previewSeeks), 0);
  assert.equal(await page.locator('video').count(), 1);
  await stop.click();
  await playAndPause();
  await hover(150);
  await color(2);
  assert.equal(probes.length, 4);

  stall = { opened: Promise.withResolvers(), closed: Promise.withResolvers() };
  await hover(125);
  await stall.opened.promise;
  await stop.click();
  await stall.closed.promise;
  stall = undefined;

  // The replacement has exactly the same length and decodable bytes.
  // HEAD intentionally omitted the version. Compare the actual movie GET.
  await playAndPause(5.75);
  const beforeReplacement = await video.evaluate(v => v.currentTime);
  changed = Promise.withResolvers();
  await hover(150);
  await changed.promise;
  await page.waitForTimeout(600);
  assert.equal(await page.locator('.seek-preview img').count(), 0);
  changed = undefined;
  await hover(125);
  await page.waitForTimeout(650);
  assert.equal(await page.locator('.seek-preview img').count(), 0);
  assert.equal(probes.length, 6);
  await hover(5.5);
  await color(0);
  assert.equal(await video.evaluate(v => v.currentTime), beforeReplacement);
  withSheet = true;
  await stop.click();
  await page.getByRole('button', { name: 'Back to movies' }).click();
  await title.click();
  await playAndPause();
  await hover(110);
  await page.waitForFunction(() => document.querySelector('.seek-preview-tile img')?.naturalWidth === 160);
  await page.waitForTimeout(600);
  assert.equal(sheets, 1);
  assert.equal(probes.length, 6);
  const redirectedProbes = () => atStorage.filter(row => row.method === 'GET' && cueTimes.has(row.start)
    && row.end - row.start + 1 <= 512 * 1024);
  assert.deepEqual(redirectedProbes(), []);
  const atSheet = await video.evaluate(v => v.currentTime);
  await hover(150);
  await color(2);
  assert.equal(missingSheets, 1);
  const [probe] = redirectedProbes();
  assert.ok(probe && Math.abs(cueTimes.get(probe.start) - 150) <= 1);
  assert.ok(probe.end - probe.start + 1 >= 256 * 1024);
  await hover(110);
  await page.waitForFunction(() => document.querySelector('.seek-preview-tile img')?.naturalWidth === 160);
  await hover(150);
  await color(2);
  assert.equal(missingSheets, 1);
  assert.equal(redirectedProbes().length, 1);
  assert.equal(await video.evaluate(v => v.currentTime), atSheet);
  // The provider independently refreshes each redirect. The new origin stops
  // allowing cross-origin GETs after the first frames and index have arrived.
  assert.ok(atStorage.some(row => row.method === 'HEAD'));
  assert.ok(atStorage.some(row => row.method === 'GET'));
  assert.deepEqual(atServer, []);
  const previousSession = sessions;
  const presenter = await video.elementHandle();
  denyCors = true;
  const bounds = await slider.boundingBox();
  await slider.click({ position: { x: bounds.width * .72, y: bounds.height / 2 } });
  await page.waitForFunction(v => v.currentTime > 120 && v.paused && !v.seeking && v.readyState >= 2, presenter);
  assert.ok(await presenter.evaluate(v => v.isConnected));
  assert.equal(sessions, previousSession);
  assert.ok(atServer.some(row => row.start > 0 && atStorage.some(other =>
    other.denied && other.start === row.start && other.end === row.end)));
  assert.equal(atStorage.some(row => row.leaked), false);
  assert.equal(new Set(atStorage.map(row => row.path)).size, atStorage.length);
  assert.ok(atStorage.every(row => redirects.includes(row.path)));
  await stop.click();

  // A WebView can play native files but have no Web Audio for decoded FLAC.
  // Negotiation must not send it back into the same unplayable MKV.
  await start.waitFor();
  const beforeUnsupported = mediaReads.length;
  await page.evaluate(() => { window.AudioContext = undefined; });
  await start.click();
  const recovery = page.locator('.mm-player-error-card');
  await recovery.getByRole('button', { name: 'Retry' }).waitFor();
  assert.equal(await recovery.getByRole('alert').innerText(), 'There is no supported playback method for this version.');
  assert.equal(mediaReads.length, beforeUnsupported);
  assert.equal(await page.getByRole('button', { name: 'Back to details', exact: true }).count(), 1);
  const cast = recovery.getByRole('button', { name: 'Play on another device' });
  await cast.click();
  await page.getByRole('dialog', { name: 'Play on another device' }).getByText('No receivers available.').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await cast.evaluate(button => button === document.activeElement));
  await page.setViewportSize({ width: 320, height: 568 });
  await recovery.getByRole('button', { name: 'Diagnostic details' }).click();
  await recovery.locator('.mm-player-error-diag').waitFor();
  assert.ok(await recovery.evaluate(card => card.scrollWidth <= card.clientWidth &&
    [...card.querySelectorAll('button')].every(button => button.offsetHeight >= 44)));
  assert.equal(mediaReads.length, beforeUnsupported);
  await stop.click();
  await page.locator('.detail-start .start:enabled:focus').waitFor();
}
test('the offline server guide covers creation and both migration directions without leaving the sign-in form', { timeout: 45000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { viewport: { width: 320, height: 480 } });
  await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: player });
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  const trigger = page.getByRole('button', { name: /Create or migrate a server/ });
  const form = page.locator('.connection-form');
  await trigger.waitFor();
  const requests = [];
  page.on('request', request => {
    if (/^https?:/.test(request.url()) && new URL(request.url()).origin !== new URL(player).origin) requests.push(request.url());
  });
  await page.context().setOffline(true);
  await trigger.click();
  const panel = page.locator('.connection-guide');
  const topics = panel.locator('[data-topic]');
  assert.equal(await topics.count(), 5);
  for (const [index, command] of ['instance:prepare -- --new', 'instance:prepare -- --jellyfin', 'emby:import',
    'db:export', 'emby:export'].entries()) {
    await topics.nth(index).click();
    const manual = panel.locator('details');
    assert.equal(await manual.evaluate(node => node.open), false);
    await manual.getByText('Manual instructions', { exact: true }).click();
    const example = panel.locator('code').filter({ hasText: command }).first();
    await example.waitFor();
    assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(await form.isVisible(), false);
    if (!index) {
      await example.locator('..').getByRole('button', { name: 'Copy' }).click();
      await panel.getByText('Copied', { exact: true }).waitFor();
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), await example.textContent());
    }
    if (index === 3) assert.match(await panel.innerText(), /only the database/);
    if (index === 4) assert.match(await panel.innerText(), /--template .*--identity-map/);
    await page.keyboard.press('Escape');
    await topics.nth(index).and(page.locator(':focus')).waitFor();
  }
  await panel.getByRole('button', { name: 'Done' }).click();
  await trigger.and(page.locator(':focus')).waitFor();
  assert.equal(await page.getByLabel('Server URL').inputValue(), '');
  await page.getByLabel('Username', { exact: true }).fill('Draft');
  await trigger.click();
  await page.keyboard.press('Escape');
  assert.equal(await page.getByLabel('Username', { exact: true }).inputValue(), 'Draft');
  assert.deepEqual(requests, []);
});

test('a small screen can browse long lists of missing mounts and recheck the same import', { timeout: 60000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const roots = Array.from({ length: 60 }, (_, i) => '/library/' + i + '/' + 'release-'.repeat(20));
  const ticket = 'e'.repeat(36), requests = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === '/System/Info/Public' || req.url === '/System/Info/Public?setup=true')
      return json({ ProductName: 'MediaManager', Version: '13.0.0', ServerName: 'Cinema', Id: 'f'.repeat(32), StartupWizardCompleted: false });
    if (req.url !== '/Startup/Import' || req.method !== 'POST') return res.writeHead(404).end();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    if (body.action === 'status') return json({ ticket, state: 'done', id: 'import', direction: 'from-jellyfin',
      resumable: true, receipt: { ready: false, output: '/instance', schema: 'fresh', mediaReview: roots,
        mediaIssues: roots.map((_, index) => ({ index, status: 'missing' })) } });
    return json({ problem: 'mounts', mediaIssues: [{ index: 59, status: 'changed', root: '/unapproved' }] });
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { viewport: { width: 320, height: 480 } });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  const address = page.getByLabel('Server URL');
  await address.fill(api);
  await address.press('Tab');
  await button('Set up server').click();
  await button('Import from Jellyfin').click();
  await button('Continue').click();
  const steps = page.locator('dialog.connection-steps');
  const first = steps.getByText(roots[0], { exact: false });
  const last = steps.getByText(roots.at(-1), { exact: false });
  await first.waitFor();
  await button('Next page').click();
  await last.waitFor();
  assert.equal(await first.count(), 0);
  await page.keyboard.press('Escape');
  await first.waitFor();
  assert.equal(await last.count(), 0);
  await button('Next page').click();
  await last.waitFor();
  assert.equal(requests.length, 1);
  await button('Recheck media folders').click();
  const warning = steps.getByRole('alert').filter({ hasText: 'Folder changed. Reconnect the original mount.' });
  await warning.waitFor();
  assert.ok((await warning.innerText()).includes(roots.at(-1)));
  assert.equal(await first.count(), 0);
  assert.equal(await button('Next page').count(), 0);
  assert.equal(await button('Switch and sign in').count(), 0);
  assert.doesNotMatch(await steps.innerText(), /unapproved|e{36}/);
  assert.ok(await steps.locator('.connection-body').evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  assert.deepEqual(requests, [
    { action: 'status', direction: 'from-jellyfin', startupServerId: 'f'.repeat(32) },
    { action: 'recheck', id: 'import', confirm: true, direction: 'from-jellyfin', startupServerId: 'f'.repeat(32), ticket },
  ]);
});

for (const engine of [chromium, webkit, firefox]) {
  test(engine.name() + ' switches from sign-in to first setup and verifies the server before returning', { timeout: 60000 }, async t => {
    const player = await listen(t, await createPlayerServer());
    const posts = [];
    let completed = false;
    const api = await listen(t, createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', player);
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
      res.setHeader('Access-Control-Expose-Headers', 'etag');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (req.method === 'POST') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        posts.push([req.url, chunks.length ? JSON.parse(Buffer.concat(chunks)) : null, req.headers['if-match']]);
        if (req.url === '/Startup/Complete') completed = true;
        return res.writeHead(204).end();
      }
      if (req.url === '/System/Info/Public' || req.url === '/System/Info/Public?setup=true') return json({
        ProductName: 'MediaManager', Version: '13.0.0', ServerName: 'Cinema', Id: 'f'.repeat(32), StartupWizardCompleted: completed,
      });
      if (req.url === '/Startup/Configuration') { res.setHeader('ETag', '"draft"'); return json({ ServerName: 'Cinema' }); }
      if (req.url === '/Localization/Options') return json([{ Value: 'en-US', Name: 'English' }]);
      if (req.url === '/Localization/Cultures') return json([{ TwoLetterISOLanguageName: 'en', DisplayName: 'English' }]);
      if (req.url === '/Localization/Countries') return json([{ TwoLetterISORegionName: 'US', DisplayName: 'United States' }]);
      if (req.url === '/Library/VirtualFolders') return json([]);
      if (req.url === '/Environment/Drives?purpose=library') return json([]);
      if (req.url === '/Startup/User?preview=true') return json({ Name: '' });
      if (req.url === '/Startup/User') return json({ Name: 'Suggested owner' });
      return res.writeHead(404).end();
    }));
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await openTrackedPage(t, browser, { viewport: { width: 320, height: 480 } });
    const button = name => page.getByRole('button', { name, exact: true });
    const steps = page.locator('.connection-steps');
    const heading = steps.locator(':scope > .library-page-head h2');
    const target = steps.locator(':scope > .library-page-head .connection-target bdi');
    const address = page.getByLabel('Server URL');
    const password = page.getByLabel('Password', { exact: true });
    await page.goto(player);
    await button('Media library').click();
    await password.fill('never-forward');
    await address.fill(api);
    await address.press('Tab');
    await button('Set up server').waitFor();
    assert.equal(await password.count(), 0);
    await button('Set up server').click();
    await steps.getByRole('heading', { name: 'Set up server' }).waitFor();
    assert.equal(await steps.getByRole('heading').count(), 1);
    assert.equal(await steps.locator('[aria-current=step], .connection-progress').count(), 0);
    assert.equal(await steps.locator('.guide-row').count(), 4);
    const choices = steps.locator('.connection-choices button');
    assert.deepEqual(await choices.evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label'))),
      ['Set up a new server', 'Import from Jellyfin', 'Import from Emby', 'Restore from a backup']);
    assert.ok(await choices.evaluateAll(buttons => buttons.every(button => {
      const hint = document.getElementById(button.getAttribute('aria-describedby'));
      return hint && button.contains(hint) && hint.innerText.trim() && button.clientHeight >= 44 &&
        button.scrollWidth <= button.clientWidth + 1;
    })));
    assert.equal(await steps.getByRole('textbox').count(), 0);
    assert.deepEqual(posts, []);
    assert.ok(await steps.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await choices.first().focus();
    await page.keyboard.press('Enter');
    await steps.getByRole('heading', { name: 'Server settings' }).waitFor();
    assert.deepEqual(await target.allTextContents(), ['Cinema', api]);
    assert.ok(await heading.evaluate(title => document.activeElement === title));
    await steps.getByLabel('Server name', { exact: true }).fill('Family');
    await button('Continue').click();
    await steps.getByRole('heading', { name: 'Media libraries' }).waitFor();
    assert.equal(await heading.innerText(), 'Media libraries');
    assert.deepEqual(await target.allTextContents(), ['Family', api]);
    assert.equal(await steps.locator('.connection-choices').getByRole('button', { name: 'Server settings' }).count(), 0);
    await page.keyboard.press('Escape');
    await steps.getByRole('heading', { name: 'Server settings' }).waitFor();
    assert.deepEqual(await target.allTextContents(), ['Cinema', api]);
    assert.equal(await steps.getByLabel('Server name', { exact: true }).inputValue(), 'Family');
    await steps.locator('.library-page-head .navigate').click();
    await button('Set up a new server').click();
    assert.equal(await steps.getByLabel('Server name', { exact: true }).inputValue(), 'Family');
    await button('Continue').click();
    await steps.getByRole('heading', { name: 'Media libraries' }).waitFor();
    assert.match(await steps.innerText(), /No media folders are mounted.*Storage connections/);
    assert.equal(await button('Enter a folder path').count(), 0);
    await button('Set up libraries later').click();
    await steps.getByRole('heading', { name: 'Set up administrator' }).waitFor();
    assert.deepEqual(await target.allTextContents(), ['Family', api]);
    assert.equal(await steps.locator('[aria-current=step], .connection-progress').count(), 0);
    assert.equal(await steps.getByRole('heading').count(), 1);
    await button('Back to libraries').click();
    await steps.getByRole('heading', { name: 'Media libraries' }).waitFor();
    await button('Set up libraries later').click();
    await steps.getByRole('heading', { name: 'Set up administrator' }).waitFor();
    assert.ok(await steps.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.deepEqual(posts, []);
    const owner = steps.getByLabel('Username', { exact: true });
    const first = steps.getByLabel('New password', { exact: true });
    const repeat = steps.getByLabel('Repeat new password', { exact: true });
    await owner.fill('Owner');
    for (const [field, autocomplete, hint] of [[owner, 'username', 'next'], [first, 'new-password', 'next'], [repeat, 'new-password', 'go']]) {
      assert.equal(await field.getAttribute('autocomplete'), autocomplete);
      assert.equal(await field.getAttribute('enterkeyhint'), hint);
    }
    await owner.dispatchEvent('keydown', { key: 'Enter', isComposing: true });
    assert.ok(await owner.evaluate(input => input.matches(':focus')));
    await owner.press('Enter');
    const focusedCredential = () => steps.evaluate(dialog => [...dialog.querySelectorAll('.login-field input')].map(input =>
      input.matches(':focus') && input.ownerDocument.activeElement === input));
    assert.deepEqual(await focusedCredential(), [false, true, false]);
    await first.fill('first-secret');
    await first.press('Enter');
    assert.deepEqual(await focusedCredential(), [false, false, true]);
    assert.deepEqual(posts, []);
    // A narrow Android screen can have only 100 CSS pixels left when
    // Gboard appears. Check the actual hit target, including the header.
    await keyboardInset(page, 380);
    await page.waitForFunction(() => {
      const input = document.activeElement;
      if (!(input instanceof HTMLInputElement)) return false;
      const { x, width, top, bottom } = input.getBoundingClientRect();
      return top >= 0 && bottom <= 100 && [top + 2, bottom - 2].every(y =>
        document.elementFromPoint(x + width / 2, y) === input);
    });
    assert.deepEqual(await focusedCredential(), [false, false, true]);
    await keyboardInset(page, 0);
    await page.waitForFunction(() => {
      const title = document.querySelector('.connection-steps .library-page-head h2');
      if (!title) return false;
      const { x, y, width, height } = title.getBoundingClientRect();
      return title.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    });
    assert.equal(await first.inputValue(), 'first-secret');
    await repeat.fill('wrong');
    await button('Create administrator and finish').click();
    await repeat.evaluate(input => input.ownerDocument.fonts.ready.then(() => undefined));
    await steps.getByText('Passwords do not match.', { exact: true }).waitFor();
    assert.ok(await repeat.evaluate(input => {
      const error = document.getElementById(input.getAttribute('aria-describedby'));
      const footer = input.form.querySelector('.login-actions').getBoundingClientRect();
      return input.matches(':focus') && input.getAttribute('aria-invalid') === 'true' &&
        error?.textContent === 'Passwords do not match.' && error.getBoundingClientRect().bottom <= footer.top + 1;
    }));
    assert.equal(await first.inputValue(), 'first-secret');
    assert.deepEqual(posts, []);
    await repeat.fill('first-secret');
    assert.equal(await steps.locator('[aria-invalid=true]').count(), 0);
    await button('Create administrator and finish').click();
    await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
    assert.deepEqual(await target.allTextContents(), ['Family', api]);
    assert.match(await steps.innerText(), /Manage server → Media libraries/);
    assert.deepEqual(posts.map(row => row[0]), ['/Startup/User', '/Startup/Configuration', '/Startup/Complete']);
    assert.deepEqual(posts[0][1], { Name: 'Owner', Password: 'first-secret' });
    assert.equal(posts[1][1].ServerName, 'Family');
    assert.equal(posts[1][2], '"draft"');
    assert.doesNotMatch(JSON.stringify(posts), /never-forward/);
    await button('Done').click();
    assert.equal(await address.inputValue(), api);
    assert.equal(await password.inputValue(), '');
    await address.focus();
    await address.press('Tab');
    await page.locator('.server-name').getByText('Cinema').waitFor();
    await button('Sign in').waitFor();
  });

  test(engine.name() + ' isolates recovery, clears rejected codes and returns to a blank password', { timeout: 60000 }, async t => {
    const player = await listen(t, await createPlayerServer());
    const posts = [];
    const file = '/var/lib/server/data/passwordreset-' + 'e'.repeat(32) + '.json';
    const serverName = 'Kitchen ' + '北侧放映室'.repeat(12);
    const portal = 'https://directory.example.test/recovery/' + 'a'.repeat(140);
    const api = await listen(t, createServer(async (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', player);
      res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (req.url === '/base/System/Info/Public') return json(200, {
        ProductName: 'MediaManager', Version: '13.0.0', ServerName: serverName, Id: 'e'.repeat(32), StartupWizardCompleted: true,
      });
      if (req.method !== 'POST' || req.url.endsWith('/System/Ping')) return json(404, {});
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : {};
      posts.push([req.url, body, !!req.headers.authorization?.includes('Token=')]);
      if (req.url === '/base/Users/ForgotPassword') return json(200,
        { Action: 'PinCode', PinFile: body.EnteredUsername === 'Directory' ? portal : file });
      if (req.url === '/base/Users/ForgotPassword/Pin') return json(200, body.Pin === 'A8BC-3456'
        ? { Success: true, UsersReset: ['Viewer'] } : { Success: false, UsersReset: [] });
      return json(404, {});
    }));
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await openTrackedPage(t, browser, { viewport: { width: 320, height: 480 } });
    const button = name => page.getByRole('button', { name, exact: true });
    const steps = page.locator('.connection-steps');
    const address = page.getByLabel('Server URL');
    const assist = button('Set up or recover access');
    const password = page.getByLabel('Password', { exact: true });
    const target = steps.locator('.library-page-head .connection-target bdi');
    async function checkRecoveryTarget() {
      assert.deepEqual(await target.allTextContents(), [serverName, api + '/base']);
      assert.ok(await target.first().evaluate(node => node.scrollWidth > node.clientWidth && node.clientHeight < 32),
        'A long alias stays on one line while the recovery form remains reachable');
      assert.ok(await target.last().evaluate(node => {
        const bounds = node.getBoundingClientRect();
        const header = node.closest('header').getBoundingClientRect();
        const alias = node.parentElement.querySelector('bdi').getBoundingClientRect();
        return bounds.width > 0 && node.scrollWidth <= node.clientWidth + 1 &&
          bounds.left >= header.left && bounds.right <= header.right + 1 &&
          bounds.top >= alias.bottom - 1 && bounds.bottom <= header.bottom + 1;
      }), 'The full mounted endpoint stays readable below a long alias in a narrow header');
    }
    await page.goto(player);
    await button('Media library').click();
    await address.fill(api + '/base');
    await password.fill('never-forward');
    await assist.click();
    await steps.getByRole('heading', { name: 'Account recovery' }).waitFor();
    await checkRecoveryTarget();
    await steps.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(await address.inputValue(), api + '/base');
    assert.equal(await password.inputValue(), '');
    assert.deepEqual(posts, []);
    await assist.click();
    const username = steps.getByLabel('Username');
    await username.waitFor();
    await button('Continue').click();
    await steps.locator('input[aria-invalid=true]').waitFor();
    assert.deepEqual(posts, []);
    await username.fill('Viewer');
    await button('Continue').click();
    await steps.getByText(file, { exact: false }).waitFor();
    await checkRecoveryTarget();
    const code = steps.getByLabel('Recovery code', { exact: true });
    assert.equal(await code.getAttribute('type'), 'password');
    assert.ok(await steps.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    await code.fill('wrong');
    await button('Reset password').click();
    await steps.getByText(/rejected or expired/).waitFor();
    await checkRecoveryTarget();
    assert.equal(await code.inputValue(), '');
    await code.fill('A8BC-3456');
    await button('Reset password').click();
    await steps.getByRole('heading', { name: 'Password reset' }).waitFor();
    assert.doesNotMatch(await steps.innerText(), /A8BC-3456|never-forward/);
    await steps.getByRole('button', { name: 'Done' }).click();
    assert.equal(await address.inputValue(), api + '/base');
    assert.equal(await password.inputValue(), '');
    assert.deepEqual(posts, [
      ['/base/Users/ForgotPassword', { EnteredUsername: 'Viewer' }, false],
      ['/base/Users/ForgotPassword/Pin', { Pin: 'wrong' }, false],
      ['/base/Users/ForgotPassword/Pin', { Pin: 'A8BC-3456' }, false],
    ]);
    const visits = [];
    await page.context().route(portal, route => {
      visits.push(route.request().headers());
      return route.fulfill({ contentType: 'text/html', body: '<title>Directory</title>' });
    });
    await assist.click();
    await username.fill('Directory');
    await button('Continue').click();
    const link = steps.getByRole('link', { name: 'Open in browser' });
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), portal);
    assert.ok((await steps.innerText()).includes(portal));
    const qr = steps.getByRole('img', { name: /directory\.example\.test/ });
    await qr.waitFor();
    assert.match(await qr.getAttribute('src'), /^data:image\/png;base64,/);
    assert.ok(await steps.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
    assert.equal(visits.length, 0);
    const [opened] = await Promise.all([page.context().waitForEvent('page'), link.click()]);
    await opened.waitForLoadState('domcontentloaded');
    assert.equal(await opened.title(), 'Directory');
    assert.equal(await opened.evaluate(() => window.opener), null);
    assert.equal(visits.length, 1);
    assert.equal(visits[0].authorization, undefined);
    assert.equal(visits[0].referer, undefined);
    await opened.close();
    await steps.getByRole('button', { name: 'Done' }).click();
    assert.equal(await address.inputValue(), api + '/base');
    assert.equal(await password.inputValue(), '');
    assert.deepEqual(posts.slice(3), [['/base/Users/ForgotPassword', { EnteredUsername: 'Directory' }, false]]);
  });
}

test('cancels a device code and restores the account paired with a new code', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = 'a'.repeat(32);
  const item = 'b'.repeat(32);
  const token = 'paired-browser';
  let issued = 0, approved = false, redeems = 0;
  let denyMovieList = false, interrupted = 0;
  const approvals = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost');
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/base/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/base/QuickConnect/Initiate' && req.method === 'POST'
      && req.headers.authorization?.includes('DeviceId=')) {
      issued++;
      return json(200, { Code: String(100000 + issued), Secret: 'private-' + issued });
    }
    if (url.pathname === '/base/QuickConnect/Connect') {
      return json(200, { Authenticated: approved && url.searchParams.get('secret') === 'private-2' });
    }
    if (url.pathname === '/base/QuickConnect/Authorize' && req.method === 'POST'
        && req.headers.authorization?.includes(`Token="${token}"`)) {
      approvals.push(url.searchParams.get('code'));
      return approvals.at(-1) === '012345' ? json(200, true) : json(404, false);
    }
    if (url.pathname === '/base/Users/AuthenticateWithQuickConnect') {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      if (!approved || JSON.parse(Buffer.concat(body)).Secret !== 'private-2') return json(404, {});
      redeems++;
      return json(200, { User: { Id: user, Name: 'Paired browser' }, AccessToken: token });
    }
    if (url.pathname === `/base/Users/${user}/Items` && req.headers.authorization?.includes(`Token="${token}"`)) {
      if (denyMovieList && url.searchParams.get('IncludeItemTypes') === 'Movie' && url.searchParams.get('SortBy') === 'PremiereDate,SortName') {
        interrupted++;
        return json(503, {});
      }
      return json(200, { Items: [{ Id: item, Name: 'Paired library', Type: 'Movie' }], TotalRecordCount: 1 });
    }
    return json(404, {});
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  const serverUrl = page.getByLabel('Server URL');
  await serverUrl.fill(api + '/base');
  await page.getByRole('button', { name: 'Use a sign-in code' }).click();
  await page.getByText('100001', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await serverUrl.waitFor();
  assert.equal(redeems, 0);
  await page.getByRole('button', { name: 'Use a sign-in code' }).click();
  await page.getByText('100002', { exact: true }).waitFor();
  approved = true;
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  denyMovieList = true;
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  const retry = page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  assert.ok(interrupted > 0);
  denyMovieList = false;
  await retry.click();
  await libraryCard(page, 'Paired library').waitFor();
  assert.equal(await retry.count(), 0);
  await page.reload();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, 'Paired library').waitFor();
  assert.equal(issued, 2);
  assert.equal(redeems, 1);
  await librarySettings(page, 1).click();
  await page.locator('summary').filter({ hasText: 'Approve a sign-in code' }).click();
  const field = page.getByLabel('Sign-in code (6 digits)', { exact: true });
  assert.equal(await field.getAttribute('inputmode'), 'numeric');
  const approve = page.getByRole('button', { name: 'Approve a sign-in code', exact: true });
  for (const value of ['ABCDEF', '900 999']) {
    await field.fill(value);
    await approve.click();
    await page.getByText('The server did not accept this sign-in code.', { exact: true }).waitFor();
  }
  assert.deepEqual(approvals, ['900999']);
  await field.fill('012 345');
  await approve.click();
  await page.getByText('Sign-in approved.', { exact: true }).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(approvals, ['900999', '012345']);
});

for (const engine of [chromium, firefox, webkit]) {
  test(engine.name() + ' admin schema edits structured values, browses server directories and exchanges rule files',
    t => editAdminSchema(t, engine));
}

test('a restored viewer changes their own password and clears account history without opening server administration', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = '3'.repeat(32), id = '7'.repeat(32), token = 'viewer-session', writes = [];
  const owner = { Id: user, ServerId: id, Name: 'Alex', HasConfiguredPassword: true, HasPassword: true,
    Policy: { IsAdministrator: false, EnableUserPreferenceAccess: true }, Configuration: {} };
  const screen = { UserId: '4'.repeat(32), UserName: 'River', DeviceId: 'screen-id', ServerId: id, DeviceName: 'Television',
    Client: 'Screen', Id: 'screen', IsActive: true, SupportsRemoteControl: true, AdditionalUsers: [],
    NowPlayingItem: { Id: 'feature', Name: 'Harbor' } };
  const joins = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const path = new URL(req.url, 'http://localhost').pathname;
    if (path === '/System/Info/Public') return json(200, { ProductName: 'MediaManager', Id: id, ServerName: 'Personal' });
    if (path === '/Users/AuthenticateByName') return json(200, { User: owner, AccessToken: token, ServerId: id });
    if (!req.headers.authorization?.includes('Token="' + token + '"')) return json(401, {});
    assert.notEqual(path, '/Users');
    if (path === '/Sessions') {
      const { searchParams } = new URL(req.url, 'http://localhost');
      if (searchParams.get('deviceId') === screen.DeviceId) return json(200, []);
      assert.equal(searchParams.get('controllableByUserId'), user);
      return json(200, [screen]);
    }
    if (path === '/Sessions/screen/User/' + user) {
      const tag = '"self-' + joins.length + '"';
      if (req.method === 'GET') {
        res.setHeader('ETag', tag);
        return json(200, { User: { Id: user, Name: owner.Name }, Session: screen });
      }
      assert.equal(req.headers['if-match'], tag);
      joins.push(req.method);
      screen.AdditionalUsers = req.method === 'POST' ? [{ UserId: user, UserName: owner.Name }] : [];
      return res.writeHead(204).end();
    }
    if ((path === '/Users/Me' || path === '/Users/' + user) && req.method === 'GET') {
      res.setHeader('ETag', '"profile"');
      return json(200, owner);
    }
    if (req.method === 'POST' && (path.startsWith('/Users/' + user + '/TrackSelections/')
      || path === '/Users/' + user + '/RecentlySearched/Delete')) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push([path, req.headers['if-match'], Buffer.concat(chunks).length]);
      return res.writeHead(204).end();
    }
    if (path === '/Users/' + user + '/Items' || path === '/UserViews') return json(200, { Items: [], TotalRecordCount: 0 });
    if (path === '/Users/' + user + '/Password' && req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      writes.push(JSON.parse(Buffer.concat(chunks).toString()));
      return res.writeHead(204).end();
    }
    return json(404, {});
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Alex');
  await page.getByLabel('Password').fill('login-password');
  await button('Sign in').click();
  await librarySettings(page, 1).waitFor();
  await page.reload();
  await librarySettings(page, 1).click();
  await button('My account').waitFor();
  assert.equal(await button('Manage server').count(), 0);
  assert.equal(await button('Server administration').count(), 0);
  await button('My account').click();
  await page.getByRole('heading', { name: 'My account · Alex' }).waitFor();
  const menu = page.getByRole('navigation', { name: 'My account' });
  await menu.getByRole('button', { name: 'Change password' }).click();
  assert.equal(await menu.getByRole('button', { name: 'Account name' }).count(), 0);
  const fields = page.locator('.admin-fields');
  const passwords = fields.locator('input[type="password"]');
  await passwords.nth(2).waitFor();
  assert.deepEqual(await passwords.evaluateAll(rows => rows.map(row => row.value)), ['', '', '']);
  await passwords.nth(0).fill('login-password');
  await passwords.nth(1).fill('replacement-password');
  await passwords.nth(2).fill('replacement-password');
  const action = fields.getByRole('button', { name: 'Change password' });
  await action.click();
  const dialog = page.getByRole('alertdialog');
  assert.doesNotMatch(await dialog.textContent(), /login-password|replacement-password/);
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(writes, []);
  await action.click();
  await dialog.getByRole('button', { name: 'Change password' }).click();
  await page.getByText('Password changed.', { exact: true }).waitFor();
  await passwords.nth(2).waitFor();
  assert.deepEqual(writes, [{ CurrentPw: 'login-password', NewPw: 'replacement-password' }]);
  assert.deepEqual(await passwords.evaluateAll(rows => rows.map(row => row.value)), ['', '', '']);
  await menu.getByRole('button', { name: 'Account history' }).click();
  for (const [label, path, message] of [
    ['Clear recent searches', 'RecentlySearched', 'Recent searches cleared.'],
    ['Clear audio track choices', 'TrackSelections/audio', 'Saved audio choices cleared.'],
    ['Clear subtitle choices', 'TrackSelections/subtitles', 'Saved subtitle choices cleared.'],
  ]) {
    const before = writes.length;
    const clear = fields.getByRole('button', { name: label });
    await clear.click();
    assert.match(await dialog.textContent(), /Alex/);
    await dialog.getByRole('button', { name: 'Cancel' }).click();
    assert.equal(writes.length, before);
    await clear.click();
    await dialog.getByRole('button', { name: label }).click();
    await page.getByText(message, { exact: true }).waitFor();
    assert.deepEqual(writes.slice(before), [['/Users/' + user + '/' + path + '/Delete', '"profile"', 0]]);
  }
  await menu.getByRole('button', { name: 'Watch together' }).click();
  for (const [label, target] of [['Join this session · Alex', 'Television · River'],
    ['Leave this session · Alex', 'Television · River · Sharing playback history']]) {
    await menu.getByRole('button', { name: target, exact: true }).click();
    await fields.getByText(/Harbor/).waitFor();
    await fields.getByRole('button', { name: label }).click();
    assert.match(await dialog.textContent(), /Television · River.*Alex/);
    await dialog.getByRole('button', { name: label }).click();
  }
  await menu.getByRole('button', { name: 'Television · River', exact: true }).waitFor();
  assert.deepEqual(joins, ['POST', 'DELETE']);
  await button('Back to library').click();
  await button('My account').waitFor();
});

async function editAdminSchema(t, engine) {
  const player = await listen(t, await createPlayerServer());
  const token = 'schema-admin';
  const audience = ['Alex', 'River', 'Disabled'].map((Name, i) => ({
    Id: String(i + 1).repeat(32), Name, ServerId: 'schema-server', Policy: { IsDisabled: i === 2 },
  }));
  const screen = { Id: 'lounge', DeviceName: 'Lounge', Client: 'Screen', DeviceId: 'private-screen', ServerId: 'schema-server',
    UserId: audience[0].Id, UserName: audience[0].Name, IsActive: true, SupportsRemoteControl: true, AdditionalUsers: [],
    NowPlayingItem: { Id: 'film', Name: 'Across the river' } };
  const membershipWrites = [];
  let directoryReads = 0;
  let exposeArchiveTag = false;
  let conflictReads = 0;
  const liveWrites = [];
  let network = { CertificatePassword: 'server-private', InternalHttpPort: 8096 };
  let outboundVersion = 0;
  const outboundWrites = [];
  const certificate = '/media/owner & cinema.pfx';
  const playlist = '/media/Live & news.m3u';
  let playlistPresent = true, playlistChecks = 0;
  let certificatePresent = false;
  const library = { ItemId: '4'.repeat(32), Name: 'Cinema', CollectionType: 'movies', Locations: ['/media'],
    LibraryOptions: { PathInfos: [{ Path: '/media' }], TypeOptions: [{ Type: 'Movie', MetadataFetchers: ['Atlas'] }] } };
  const tuners = ['First', 'Second'].map((FriendlyName, index) => ({
    Id: String(index + 1).repeat(32), Type: 'm3u', FriendlyName, TunerCount: 2,
    Url: 'https://private.example.test/' + index + '?token=private-value',
  }));
  let encoding = { HardwareDecodingCodecs: ['h264'], TranscodingTempPath: '', Aliases: { name: 'first' },
    Filters: [{ enabled: true }], Concurrent: 1 };
  const storage = { revision: 'first', matroskaProxy: { mode: 'disabled' }, streamProxy: { selected: 'disabled', profiles: [
    { id: 'EDGE', url: 'https://proxy.example/', separateKey: true },
    { id: 'LAN', url: 'https://local-proxy.example/', separateKey: false },
  ] }, mounts: [{ path: '/media', instanceId: 'movies', available: true,
    writes: [], caseSensitive: true, streamDelivery: [] }] };
  const connections = {
    revision: 'initial', streamProxy: storage.streamProxy, instances: [], mounts: [], libraryRoots: null,
    types: [{ type: 'webdav', label: 'WebDAV', scope: ['baseUrl', 'username'], required: ['baseUrl'],
      defaults: { baseUrl: '', username: '' }, permissions: ['create', 'replace'],
      fields: [{ id: 'baseUrl', kind: 'text', label: 'Server URL' }, { id: 'username', kind: 'text', label: 'Username' },
        { id: 'password', kind: 'secret', label: 'Password' }] },
    { type: 'http', label: 'HTTP', scope: ['allowedPrivateHosts'], required: [], defaults: { allowedPrivateHosts: [] }, permissions: [],
      fields: [{ id: 'allowedPrivateHosts', kind: 'json', shape: 'array', editor: 'http-hosts', label: 'Allowed private hosts' }] }],
  };
  const browsed = [], validated = [], libraryRefreshes = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === '/System/Ping') return res.end('MediaManager');
    if (req.url === '/System/Info/Public') {
      assert.doesNotMatch(req.headers.authorization ?? '', /Token=/);
      return json(200, { Id: 'schema-server' });
    }
    if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
    const url = new URL(req.url, 'http://localhost');
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
    switch (url.pathname) {
      case '/Auth/Keys': return json(200, { Items: [] });
      case '/Users': directoryReads++; return json(200, audience);
      case '/Sessions': return json(200, [screen]);
      case '/Sessions/lounge/User/' + audience[1].Id: {
        const tag = '"audience-' + membershipWrites.length + '"';
        if (req.method === 'GET') {
          res.setHeader('ETag', tag);
          return json(200, { Session: screen, User: audience[1] });
        }
        assert.equal(req.method, membershipWrites.length ? 'DELETE' : 'POST');
        assert.equal(req.headers['if-match'], tag);
        assert.equal(body, undefined);
        membershipWrites.push(req.method);
        screen.AdditionalUsers = req.method === 'POST' ? [{ UserId: audience[1].Id, UserName: audience[1].Name }] : [];
        return res.writeHead(204).end();
      }
      case '/Backup':
        assert.equal(req.method, 'GET');
        assert.equal(url.search, '');
        if (exposeArchiveTag) res.setHeader('ETag', '"archives,empty"');
        return json(200, []);
      case '/System/Configuration': return json(200, { ServerName: 'Schema server' });
      case '/Library/VirtualFolders':
        res.setHeader('ETag', '"cinema"');
        return json(200, [library]);
      case '/Items/' + library.ItemId + '/MetadataEditor':
        assert.equal(req.method, 'GET');
        res.setHeader('ETag', '"cinema-metadata"');
        return json(200, { Item: { Id: library.ItemId, Name: library.Name, Type: 'CollectionFolder' } });
      case '/Items/' + library.ItemId + '/Refresh':
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], '"cinema-metadata"');
        assert.equal(body, undefined);
        libraryRefreshes.push(Object.fromEntries(url.searchParams));
        return res.writeHead(204).end();
      case '/Libraries/AvailableOptions':
        assert.equal(url.searchParams.get('LibraryContentType'), 'movies');
        return json(200, { TypeOptions: [{ Type: 'Movie', MetadataFetchers: [{ Name: 'Atlas' }, { Name: 'Local' }],
          SupportedImageTypes: ['Backdrop'], DefaultImageOptions: [{ Type: 'Backdrop', Limit: 5, MinWidth: 1280 }] }] });
      case '/Localization/Cultures': return json(200, [{ DisplayName: 'English', TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'eng' }]);
      case '/Localization/Countries': return json(200, [{ DisplayName: 'Canada', TwoLetterISORegionName: 'CA' }]);
      case '/Library/VirtualFolders/LibraryOptions':
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], '"cinema"');
        assert.equal(body.Id, library.ItemId);
        assert.deepEqual(body.LibraryOptions.PathInfos, library.LibraryOptions.PathInfos);
        library.LibraryOptions = body.LibraryOptions;
        return res.writeHead(204).end();
      case '/Storage/Management':
        if (req.method === 'POST') {
          if (body.action === 'create-instance' && body.type === 'http') {
            assert.deepEqual(body, { action: 'create-instance', id: 'Intranet', type: 'http', revision: 'removed',
              values: { allowedPrivateHosts: ['nas.local'] }, permissions: [], secrets: {} });
            connections.instances.push({ id: body.id, type: body.type, assigned: [], values: body.values,
              available: true, editable: true, permissions: [], writes: [] });
            connections.revision = 'hosts';
          } else if (body.action === 'create-instance') {
            assert.deepEqual(body, { action: 'create-instance', id: 'Family', type: 'webdav', revision: 'initial',
              values: { baseUrl: 'https://files.example/', username: 'owner' }, permissions: [], secrets: { password: 'private-test' } });
            connections.instances.push({ id: body.id, type: body.type, assigned: ['password'], values: body.values,
              available: true, editable: true, permissions: [], writes: [] });
            connections.revision = 'added';
          } else {
            assert.deepEqual(body, { action: 'remove-instance', id: 'Family', revision: 'added' });
            connections.instances = [];
            connections.revision = 'removed';
          }
        }
        return json(200, { ...connections, matroskaProxy: storage.matroskaProxy });
      case '/Storage/Status':
        assert.equal(req.method, 'GET');
        if (url.searchParams.has('checkProxy')) {
          assert.equal(url.searchParams.get('checkProxy'), 'EDGE');
          assert.equal(url.searchParams.get('revision'), storage.revision);
          return json(200, { revision: storage.revision, id: 'EDGE', result: 'verified' });
        }
        if (url.searchParams.has('checkMount')) {
          assert.equal(url.searchParams.get('checkMount'), '/media');
          assert.equal(url.searchParams.get('revision'), storage.revision);
          return json(200, { revision: storage.revision, path: '/media', result: 'directory' });
        }
        return json(200, { instances: [{ available: true }], delivery: storage });
      case '/Storage/Configuration':
        assert.equal(req.method, 'PATCH');
        if (storage.revision === 'first') {
          assert.deepEqual(body, { revision: 'first', streamProxy: 'EDGE', matroskaProxy: { mode: 'built-in' },
            mounts: [{ path: '/media', streamDelivery: [{ pathPrefix: '/cinema', mode: 'redirect-proxy' }] }] });
          storage.streamProxy.selected = body.streamProxy;
          storage.mounts[0].streamDelivery = body.mounts[0].streamDelivery;
          storage.revision = 'second';
        } else {
          assert.deepEqual(body, { revision: 'second', matroskaProxy: { mode: 'external', profile: 'LAN' } });
          storage.revision = 'third';
        }
        storage.matroskaProxy = body.matroskaProxy;
        return json(200, storage);
      case '/LiveTv/TunerHosts/Types': return json(200, [{ Id: 'm3u' }]);
      case '/LiveTv/ListingProviders/Available': return json(200, []);
      case '/System/Configuration/livetv':
        res.setHeader('ETag', '"' + String(liveWrites.length + 1).repeat(64) + '"');
        return json(200, { TunerHosts: tuners, ListingProviders: [], GuideDays: 3 });
      case '/LiveTv/TunerHosts': {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], '"' + String(liveWrites.length + 1).repeat(64) + '"');
        assert.equal(body.Url, playlist);
        assert.ok(!Object.hasOwn(body, 'serverFile') && !Object.hasOwn(body, 'useServerFile'));
        liveWrites.push([body.Id, body.TunerCount]);
        if (liveWrites.length === 1) {
          tuners[0].TunerCount = 7;
          tuners.reverse();
          return json(412, {});
        }
        Object.assign(tuners.find(row => row.Id === body.Id), body);
        return json(200, body);
      }
      case '/System/Configuration/encoding': {
        const tag = '"' + String(encoding.Concurrent).repeat(64) + '"';
        if (body) {
          assert.equal(req.headers['if-match'], tag);
          encoding = body;
        }
        // Let the save observe the conflict, then fail the first refresh.
        if (!body && encoding.Concurrent === 7 && ++conflictReads === 2) return json(400, {});
        if (!body) res.setHeader('ETag', tag);
        return json(200, encoding);
      }
      case '/System/Configuration/OutboundProxy': {
        const tag = () => '"gateway-' + outboundVersion + '"';
        if (body) {
          assert.equal(req.headers['if-match'], tag());
          outboundWrites.push(body);
          ++outboundVersion;
          res.setHeader('ETag', tag());
          // A second administrator changes only the password before readback.
          if (outboundWrites.length === 1) ++outboundVersion;
          return res.writeHead(204).end();
        }
        res.setHeader('ETag', tag());
        return json(200, { Mode: 'manual', Url: 'https://proxy.example', Bypass: [], HasCredentials: true });
      }
      case '/System/Configuration/network': {
        const tag = '"' + (network.CertificatePath ? 'c' : 'd').repeat(64) + '"';
        if (body) {
          assert.equal(req.headers['if-match'], tag);
          assert.equal(body.CertificatePassword, 'server-private');
          network = body;
        } else res.setHeader('ETag', tag);
        return json(200, network);
      }
      case '/Environment/Drives': browsed.push('roots'); return json(200, [{ Type: 'Directory', Name: 'Media volume', Path: '/media' }]);
      case '/Environment/ValidatePath':
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], undefined);
        if (body.IsFile) {
          if (body.Path === playlist) {
            assert.deepEqual(body, { Path: playlist, IsFile: true, ValidateWritable: false });
            playlistChecks++;
            return res.writeHead(playlistPresent ? 204 : 404).end();
          }
          assert.deepEqual(body, { Path: certificate, IsFile: true, ValidateWritable: false });
          return res.writeHead(certificatePresent ? 204 : 404).end();
        }
        validated.push(body);
        return res.writeHead(validated.length === 1 ? 500 : 204).end();
      case '/Environment/DirectoryContents':
        if (url.searchParams.get('includeFiles') === 'true') {
          assert.equal(url.searchParams.get('path'), '/media');
          assert.equal(url.searchParams.get('includeDirectories'), 'true');
          return json(200, [{ Type: 'Directory', Name: 'Cache', Path: '/media/cache' },
            { Type: playlistPresent ? 'File' : 'Directory', Name: 'News playlist', Path: playlist },
            { Type: 'File', Name: 'Cinema certificate', Path: certificate }]);
        }
        if (url.searchParams.get('includeFiles') !== 'false') return json(400, {});
        browsed.push(url.searchParams.get('path'));
        return json(200, url.searchParams.get('path') === '/media' ? [
          { Type: 'File', Name: 'Movie file', Path: '/media/movie' }, { Type: 'Directory', Name: 'Cache', Path: '/media/cache' },
        ] : []);
      default: return json(404, {});
    }
  }));
  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const option = name => page.getByRole('option', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.locator('.login-options summary').click();
  await button('Sign-in method Server account').click();
  await option('Administrator API key').click();
  await page.getByLabel('API key', { exact: true }).fill(token);
  await button('Sign in').click();
  // An incomplete snapshot must not expose any editable sections. Recover in
  // the same session when the server supplies the validator on a fresh read.
  const retry = page.getByRole('alert').getByRole('button', { name: 'Retry', exact: true });
  await retry.waitFor();
  const navigation = page.getByRole('navigation', { name: 'Administration pages' });
  assert.equal(await navigation.getByRole('button').count(), 0);
  exposeArchiveTag = true;
  await retry.click();
  await navigation.getByRole('button', { name: 'Media libraries', exact: true }).click();
  await navigation.getByRole('button', { name: 'Cinema', exact: true }).click();
  await button('Providers and images for Movies').click();
  await button('Metadata providers 1. Atlas · Enabled').waitFor();
  assert.equal(await button('Add entry · Metadata providers').count(), 0);
  assert.equal(await button('Remove 1').count(), 0);
  assert.equal(await page.getByRole('textbox', { name: 'Provider' }).count(), 0);
  await button('Move down').click();
  await button('Metadata providers 2. Atlas · Enabled').click();
  await option('1. Local · Disabled').click();
  await button('Status Disabled').click();
  await option('Enabled').click();
  await page.getByLabel('Backdrop minimum width (px)', { exact: true }).fill('1920');
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  const [movie] = library.LibraryOptions.TypeOptions;
  assert.deepEqual(movie.MetadataFetcherOrder, ['Local', 'Atlas']);
  assert.deepEqual(movie.MetadataFetchers, ['Local', 'Atlas']);
  assert.deepEqual(movie.ImageOptions, [{ Type: 'Backdrop', Limit: 5, MinWidth: 1920 }]);
  await button('Back to Cinema').click();
  await navigation.getByRole('button', { name: 'Refresh metadata', exact: true }).click();
  await page.getByText('/media', { exact: true }).waitFor();
  const defaultScan = button('Refresh mode Scan for new and changed files');
  await defaultScan.waitFor();
  const replace = page.getByRole('switch', { name: 'Replace existing images' });
  assert.equal(await replace.count(), 0);
  const review = page.getByRole('alertdialog');
  await button('Queue refresh').click();
  await review.getByText(/Refresh Cinema\?/).waitFor();
  await review.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(libraryRefreshes, []);
  await defaultScan.click();
  await option('Replace all metadata').click();
  await replace.click();
  await page.getByRole('switch', { name: 'Rebuild timeline previews' }).click();
  await button('Queue refresh').click();
  await review.getByRole('button', { name: 'Queue refresh' }).click();
  await page.getByText('Library scan requested.', { exact: true }).waitFor();
  assert.deepEqual(libraryRefreshes, [{ Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh',
    ReplaceAllMetadata: 'true', ReplaceAllImages: 'true', RegenerateTrickplay: 'true' }]);
  await defaultScan.waitFor();
  await button('Back to Cinema').click();
  await button('Back to Media libraries').click();
  await button('Back to server administration').click();
  await navigation.getByRole('button', { name: 'Sessions', exact: true }).click();
  const room = navigation.getByRole('button', { name: 'Watch together · Lounge · Alex' });
  await room.waitFor();
  assert.equal(directoryReads, 0);
  await room.click();
  const member = name => navigation.getByRole('button', { name, exact: true });
  const changeViewer = async label => {
    await member(label).click();
    const form = page.locator('.admin-fields');
    await form.getByText(/Across the river/).waitFor();
    assert.doesNotMatch(await form.innerText(), /private-screen|audience-|schema-admin/);
    await form.getByRole('button', { name: label, exact: true }).click();
    await review.getByText(/Lounge · Alex.*River/).waitFor();
  };
  const add = 'Add viewer · River', remove = 'Remove viewer · River';
  await member(add).waitFor();
  assert.equal(await navigation.getByRole('button', { name: /Add viewer · (Alex|Disabled)/ }).count(), 0);
  await changeViewer(add);
  await review.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(membershipWrites, []);
  await page.locator('.admin-fields').getByRole('button', { name: add }).click();
  await review.getByRole('button', { name: add }).click();
  await member(remove).waitFor();
  await page.locator('.admin-fields').getByText('River', { exact: true }).waitFor();
  assert.deepEqual(membershipWrites, ['POST']);
  await changeViewer(remove);
  await review.getByRole('button', { name: remove }).click();
  await member(add).waitFor();
  await page.locator('.admin-fields').getByText('None', { exact: true }).waitFor();
  assert.deepEqual(membershipWrites, ['POST', 'DELETE']);
  await button('Back to Sessions').click();
  await button('Back to server administration').click();
  await navigation.getByRole('button', { name: 'Storage', exact: true }).click();
  await page.getByText('movies · Read only · Case sensitive', { exact: true }).waitFor();
  await button('Check access to /media').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Check access to /media' }).click();
  await page.getByText('/media · Directory reached.', { exact: true }).waitFor();
  await button('Check proxy EDGE').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Check proxy EDGE' }).click();
  await page.getByText('https://proxy.example/ · Signing and encryption keys verified.', { exact: true }).waitFor();
  await button('MKV track filtering proxy Disabled').click();
  await option('Built-in server proxy').click();
  await button('Streaming proxy Disabled').click();
  await option('EDGE · https://proxy.example/').click();
  await button('Add rule').click();
  await page.getByLabel('Path prefix').fill('/cinema');
  await button('Rule value Stream through server').click();
  await option('Redirect to proxy').click();
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(storage.mounts[0].streamDelivery, [{ pathPrefix: '/cinema', mode: 'redirect-proxy' }]);
  assert.equal(storage.streamProxy.selected, 'EDGE');
  await button('Streaming proxy EDGE · https://proxy.example/').waitFor();
  assert.deepEqual(storage.matroskaProxy, { mode: 'built-in' });
  await button('MKV track filtering proxy Built-in server proxy').click();
  await option('External proxy · LAN · https://local-proxy.example/').click();
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  await button('MKV track filtering proxy External proxy · LAN · https://local-proxy.example/').waitFor();
  assert.deepEqual(storage.matroskaProxy, { mode: 'external', profile: 'LAN' });
  assert.equal(storage.streamProxy.selected, 'EDGE');
  assert.deepEqual(storage.mounts[0].streamDelivery, [{ pathPrefix: '/cinema', mode: 'redirect-proxy' }]);

  await button('Storage connections').click();
  await button('Streaming proxy · LAN · https://local-proxy.example/').click();
  await button('Save proxy').waitFor();
  await navigation.getByRole('button', { name: 'Remove proxy' }).click();
  await page.getByText('Disable this proxy or select another one before removing it.', { exact: true }).waitFor();
  assert.equal(await page.locator('.admin-fields').getByRole('button', { name: 'Remove proxy' }).count(), 0);
  await button('Back to Storage connections').click();
  await button('Add WebDAV').click();
  await page.getByLabel('Connection ID', { exact: true }).fill('Family');
  await page.getByLabel('Server URL', { exact: true }).fill('https://files.example/');
  await page.getByLabel('Username', { exact: true }).fill('owner');
  const credential = page.getByLabel('Password', { exact: true });
  assert.equal(await credential.getAttribute('type'), 'password');
  await credential.fill('private-test');
  await button('Save connection').click();
  const prompt = page.getByRole('alertdialog');
  assert.doesNotMatch(await prompt.innerText(), /private-test/);
  await prompt.getByRole('button', { name: 'Save connection' }).click();
  await button('Family · webdav').click();
  assert.equal(await credential.inputValue(), '');
  await page.getByText('Already set. Leave blank to keep it.').waitFor();
  await navigation.getByRole('button', { name: 'Remove connection' }).click();
  await page.locator('.admin-fields').getByRole('button', { name: 'Remove connection' }).click();
  await prompt.getByRole('button', { name: 'Remove connection' }).click();
  await button('Add WebDAV').waitFor();
  assert.equal(connections.revision, 'removed');
  assert.equal(await button('Family · webdav').count(), 0);
  await button('Add HTTP').click();
  await page.getByLabel('Connection ID', { exact: true }).fill('Intranet');
  const hostInput = page.getByLabel('Host name or IP address', { exact: true });
  for (const host of ['nas.local', '192.168.10.1']) {
    await button('Add entry · Allowed private hosts').click();
    await hostInput.fill(host);
  }
  await button('Remove 2').click();
  assert.equal(await hostInput.inputValue(), 'nas.local');
  await button('Save connection').click();
  await prompt.getByRole('button', { name: 'Save connection' }).click();
  await button('Intranet · http').waitFor();
  assert.equal(connections.revision, 'hosts');
  await button('Back to server administration').click();
  await button('Transcoding').click();
  await button('Hardware Decoding Codecs h264').press('ArrowDown');
  await page.keyboard.press('End');
  await page.keyboard.press('Space');
  assert.equal(await option('av1').getAttribute('aria-selected'), 'true');
  assert.equal(await option('h264').getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await button('Hardware Decoding Codecs h264').evaluate(node => document.activeElement === node), true);
  assert.equal(await button('Apply changes').count(), 0);
  await button('Hardware Decoding Codecs h264').click();
  assert.equal(await option('av1').getAttribute('aria-selected'), 'false');
  await option('av1').click();
  await button('Apply').click();
  assert.equal(await button('Hardware Decoding Codecs h264, av1').evaluate(node => document.activeElement === node), true);
  assert.deepEqual(browsed, []);
  await page.getByRole('group', { name: 'Transcoding Temp Path', exact: true })
    .getByRole('button', { name: 'Browse directories' }).click();
  await page.getByRole('button', { name: /^Open directory/ }).click();
  await option('Media volume').click();
  await page.getByRole('button', { name: /^Open directory/ }).click();
  assert.equal(await option('Movie file').count(), 0);
  await option('Cache').click();
  await button('Use this directory').click();
  assert.deepEqual(browsed, ['roots', '/media', '/media/cache']);

  await button('Edit name').click();
  await page.getByLabel('Key', { exact: true }).fill('alias');
  await page.getByLabel('Value', { exact: true }).fill('updated');
  await button('Keep entry').click();
  const importFile = async content => {
    const chooser = page.waitForEvent('filechooser');
    await button('Import rules').click();
    await (await chooser).setFiles({ name: 'settings.json', mimeType: 'application/json', buffer: Buffer.from(content) });
  };
  await importFile('invalid');
  await page.getByRole('alert').filter({ hasText: 'invalid JSON' }).waitFor();
  assert.deepEqual(JSON.parse(await page.getByLabel('Filters (JSON)', { exact: true }).inputValue()), [{ enabled: true }]);
  const rules = [{ enabled: false, pattern: 'ab+c' }];
  await importFile(JSON.stringify(rules));
  await page.getByText('Rules imported.', { exact: true }).waitFor();
  const downloading = page.waitForEvent('download');
  await button('Export rules').click();
  const file = await downloading;
  assert.equal(file.suggestedFilename(), 'rules.json');
  assert.deepEqual(JSON.parse(await readFile(await file.path(), 'utf8')), rules);
  encoding.Concurrent = 2;
  assert.deepEqual(validated, []);
  await button('Apply changes').click();
  await page.getByRole('alert').filter({ hasText: 'could not verify write access' }).waitFor();
  assert.deepEqual(validated, [{ Path: '/media/cache', ValidateWritable: true }]);
  assert.equal(encoding.TranscodingTempPath, '');
  assert.deepEqual(encoding.HardwareDecodingCodecs, ['h264']);
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(validated, Array(2).fill({ Path: '/media/cache', ValidateWritable: true }));
  assert.deepEqual(encoding, { HardwareDecodingCodecs: ['h264', 'av1'], TranscodingTempPath: '/media/cache',
    Aliases: { alias: 'updated' }, Filters: rules, Concurrent: 2 });

  const concurrent = page.getByRole('spinbutton', { name: 'Concurrent', exact: true });
  await concurrent.fill('4');
  encoding.Concurrent = 7;
  await button('Apply changes').click();
  const diff = page.locator('.admin-compare bdi');
  await page.getByRole('alert').filter({ hasText: 'could not be refreshed' }).waitFor();
  assert.equal(await concurrent.inputValue(), '4');
  assert.equal(await diff.count(), 0);
  assert.equal(await button('Keep my edits').count(), 0);
  assert.equal(await button('Apply changes').count(), 0);
  await button('Retry').click();
  await page.getByRole('alert').filter({ hasText: 'configuration changed' }).waitFor();
  assert.equal(await concurrent.inputValue(), '4');
  assert.deepEqual(await diff.allTextContents(), ['7', '4']);
  assert.equal(encoding.Concurrent, 7);
  await button('Keep my edits').click();
  encoding.Concurrent = 9;
  await button('Apply changes').click();
  await page.getByRole('alert').filter({ hasText: 'configuration changed' }).waitFor();
  assert.deepEqual(await diff.allTextContents(), ['9', '4']);
  assert.equal(encoding.Concurrent, 9);
  await button('Keep my edits').click();
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(encoding.Concurrent, 4);

  await button('Back to server administration').click();
  await button('Network').click();
  await button('Browse files').click();
  await page.getByRole('button', { name: /^Open directory/ }).click();
  await option('Media volume').click();
  await page.getByRole('button', { name: /^Choose file/ }).click();
  assert.equal(await option('Cache').count(), 0);
  assert.equal(await button('Use this directory').count(), 0);
  await option('Cinema certificate').click();
  await page.getByText(certificate, { exact: true }).waitFor();
  assert.doesNotMatch(await page.locator('.admin-fields').innerText(), /server-private/);
  await button('Apply changes').click();
  await page.getByRole('alert').filter({ hasText: 'file is no longer available' }).waitFor();
  assert.equal(network.CertificatePath, undefined);
  certificatePresent = true;
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(network.CertificatePath, certificate);
  await button('Clear file selection').click();
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(network.CertificatePath, '');

  await button('Server outbound proxy').click();
  const outbound = page.locator('.admin-fields');
  const proxyName = outbound.getByLabel('Username', { exact: true });
  const proxyPassword = outbound.getByLabel('Password', { exact: true });
  await proxyName.fill('operator');
  await proxyPassword.fill('private-first');
  await button('Apply changes').click();
  await page.getByRole('alert').filter({ hasText: 'The save could not be verified' }).waitFor();
  assert.equal(await page.getByText('Changes saved.', { exact: true }).count(), 0);
  assert.equal(await proxyName.inputValue(), '');
  assert.equal(await proxyPassword.inputValue(), '');
  assert.equal(outboundWrites.length, 1);
  await proxyName.fill('operator');
  await proxyPassword.fill('private-second');
  await button('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(outboundWrites.map(item => item.Credentials.Password), ['private-first', 'private-second']);
  assert.equal(await proxyPassword.inputValue(), '');
  assert.doesNotMatch(await outbound.innerHTML(), /operator|private-first|private-second/);
  await button('Back to Network').click();

  await button('Back to server administration').click();
  await button('Live TV settings').click();
  await button('Live TV sources').click();
  await button('M3U · First').click();
  const streams = page.locator('.admin-fields').getByRole('spinbutton');
  const useFile = page.getByRole('switch', { name: 'Browse files on the server' });
  await useFile.click();
  await button('Browse files').click();
  await page.getByRole('button', { name: /^Open directory/ }).click();
  await option('Media volume').click();
  await page.getByRole('button', { name: /^Choose file/ }).click();
  await option('News playlist').click();
  await page.getByText(playlist, { exact: true }).waitFor();
  await streams.fill('4');
  const updateTuner = async () => {
    await button('Update source').click();
    await page.getByRole('alertdialog').getByRole('button', { name: 'Update source' }).click();
  };
  await updateTuner();
  await button('Keep my edits').waitFor();
  assert.deepEqual(await diff.allTextContents(), ['Off', 'On', '', playlist, '7', '4']);
  assert.deepEqual(liveWrites, [['1'.repeat(32), 4]]);
  await button('Keep my edits').click();
  assert.equal(await streams.inputValue(), '4');
  await button('M3U · Second').click();
  assert.equal(await streams.inputValue(), '2');
  assert.equal(await useFile.getAttribute('aria-checked'), 'false');
  assert.equal(await page.locator('.admin-fields').getByText(playlist, { exact: true }).count(), 0);
  await button('M3U · First').click();
  await page.locator('.admin-fields').getByText(playlist, { exact: true }).waitFor();
  assert.equal(await streams.inputValue(), '4');
  assert.equal(await button('Apply changes').count(), 0);
  assert.doesNotMatch(await page.locator('.admin-panel').textContent(), /private-value/);
  playlistPresent = false;
  await updateTuner();
  await page.getByRole('alert').filter({ hasText: 'file is no longer available' }).waitFor();
  assert.equal(playlistChecks, 1);
  assert.equal(liveWrites.length, 1);
  playlistPresent = true;
  await updateTuner();
  await page.getByText('Source saved.', { exact: true }).waitFor();
  await page.locator('.admin-save-bar').waitFor({ state: 'detached' });
  assert.deepEqual(liveWrites, [['1'.repeat(32), 4], ['1'.repeat(32), 4]]);
  assert.deepEqual(tuners.map(row => [row.FriendlyName, row.TunerCount]), [['Second', 2], ['First', 4]]);
  assert.equal(playlistChecks, 2);
  assert.equal(tuners[1].Url, playlist);
  assert.match(tuners[0].Url, /private-value/);
  assert.doesNotMatch(await page.locator('.admin-panel').textContent(), /private-value|Live & news/);
}

async function checkProfilePicture(page, current) {
  await page.getByRole('button', { name: 'Profile picture', exact: true }).click();
  await page.getByRole('heading', { name: 'Profile picture', exact: true }).waitFor();
  const picture = new PNG({ width: 48, height: 48 });
  picture.data.fill(255);
  const buffer = PNG.sync.write(picture);
  const upload = page.getByRole('button', { name: /^Upload profile picture$/i });
  const dialog = page.getByRole('alertdialog');
  for (const cancel of [true, false]) {
    await upload.waitFor();
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), upload.click()]);
    await chooser.setFiles({ name: 'sensitive-name.png', mimeType: 'image/png', buffer });
    await dialog.getByText('48 × 48 · PNG', { exact: true }).waitFor();
    assert.doesNotMatch(await dialog.textContent(), /sensitive-name/);
    assert.equal(current(), undefined);
    await dialog.getByRole('button', { name: cancel ? 'Cancel' : /^Upload profile picture$/i }).click();
    await dialog.waitFor({ state: 'detached' });
  }
  const preview = page.getByRole('img', { name: 'Profile picture', exact: true });
  await preview.waitFor();
  assert.deepEqual(current(), buffer);
  assert.equal(await preview.getAttribute('src'), 'data:image/png;base64,' + buffer.toString('base64'));
  await page.getByRole('button', { name: /^Remove profile picture$/i }).click();
  await dialog.getByRole('button', { name: /^Remove profile picture$/i }).click();
  await upload.waitFor();
  assert.equal(current(), undefined);
  assert.equal(await preview.count(), 0);
}

async function createViewerFromTemplate(page, current) {
  const button = name => page.getByRole('button', { name, exact: true });
  const confirm = async name => {
    await button(name).click();
    const dialog = page.getByRole('alertdialog');
    assert.doesNotMatch(await dialog.textContent(), /unused-secret|viewer-secret/);
    await dialog.getByRole('button', { name, exact: true }).click();
  };
  await page.getByRole('button', { name: 'Library viewer' }).click();
  await checkProfilePicture(page, current);
  await button('Create account from template').click();
  const name = page.getByLabel('New username');
  await name.fill('Second viewer');
  await page.getByRole('button', { name: /Data to copy/ }).click();
  const options = page.getByRole('dialog', { name: 'Data to copy' });
  await options.getByRole('option', { name: 'Account settings and preferences' }).click();
  await options.getByRole('button', { name: 'Apply', exact: true }).click();
  await confirm('Review account copy');
  const password = page.locator('.admin-panel input[type=password]');
  await password.fill('unused-secret');
  await confirm('Edit selection');
  await name.waitFor();
  assert.equal(await name.inputValue(), 'Second viewer');
  await confirm('Review account copy');
  await password.waitFor();
  assert.equal(await password.inputValue(), '');
  await password.fill('viewer-secret');
  await confirm('Create account');
  await page.getByText('Account created.', { exact: true }).waitFor();
  await name.waitFor();
  assert.equal(await name.inputValue(), '');
  assert.equal(await password.count(), 0);
  assert.doesNotMatch(await page.locator('.admin-panel').innerHTML(), /unused-secret|viewer-secret/);
  await page.getByRole('button', { name: /Back to Library viewer/ }).click();
  await button('Back to User accounts').click();
  await page.getByRole('button', { name: 'Second viewer' }).waitFor();
}

test('administrator API keys manage backups, viewer templates and plugin releases', async t => {
  const player = await listen(t, await createPlayerServer());
  const token = 'isolated-admin-key';
  const accountId = 'c'.repeat(32);
  const viewerId = 'a'.repeat(32);
  const createdViewers = [];
  let profilePicture;
  const pluginId = 'd'.repeat(32);
  const dashboardPath = '/Plugins/' + pluginId + '/ConfigurationPage';
  const dashboardSelection = '?installedDigest=' + 'a'.repeat(64) + '&enabled=true';
  const declaredId = 'b'.repeat(32);
  let declaredConfiguration = { Access: 'stored-access-code', Retained: 'internal-marker', Fetch: false, Limit: 2 };
  let declaredWrites = 0;
  const signedManifest = name => ({ Name: name, Url: 'https://repo.example/list?token=hidden-' + name, Enabled: false });
  const bundledRepository = { Name: 'MediaManager', Url: 'mediamanager://plugins/bundled', Enabled: true };
  let repositories = [signedManifest('Archive'), bundledRepository, signedManifest('Mirror')], repositoryWrites = 0;
  const installing = Promise.withResolvers(), cancelled = Promise.withResolvers();
  const revealing = Promise.withResolvers(), releaseKey = Promise.withResolvers();
  t.after(() => releaseKey.resolve());
  let delayKey = false;
  let installationId;
  let pluginConfiguration = { title: 'First title', preserve: 1 };
  let configuration = { PlayDefaultAudioTrack: true, AudioLanguagePreference: 'eng' };
  let subtitlePermissions = { EnableEmbySubtitleDownloading: false, EnableEmbySubtitleDeletion: false };
  let viewerPolicy = { IsAdministrator: false, IsDisabled: false, EnableMediaPlayback: true, EnableLyricManagement: false,
    MaxParentalRating: null, MaxParentalSubRating: null, AuthenticationProviderId: 'native.auth', PasswordResetProviderId: 'native.reset',
    EnableAllDevices: true, EnabledDevices: [], EnableContentDeletion: false, EnableContentDeletionFromFolders: [],
    BlockedChannels: [], EnabledChannels: [], BlockedMediaFolders: [], EnabledFolders: [], BlockedTags: [], BlockUnratedItems: [],
    AccessSchedules: [{ DayOfWeek: 'Tuesday', StartHour: 7.5, EndHour: 14, UserId: accountId, Private: 'protected-row' }] };
  let allowed = false, scanning = false, creations = 0;
  const archives = ['new-backup.zip', 'older-backup.zip'].map((name, i) => ({
    Path: '/private/backups/' + name, ServerVersion: i ? '12.3.4' : '13.0.0', BackupEngineVersion: '1.0.0',
    DateCreated: '2026-03-0' + (2 - i) + 'T09:30:00Z',
    Options: { Database: !i, Metadata: !!i, Subtitles: false, Trickplay: !!i },
  }));
  const restoreRequests = [];
  let restoreChecks = 0;
  const requests = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    if (req.url === '/System/Ping') return res.end('MediaManager');
    requests.push(req.url);
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (req.url === '/System/Info/Public') {
      assert.doesNotMatch(req.headers.authorization ?? '', /Token=/);
      return json(200, { Id: 'admin-server' });
    }
    if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
    const url = new URL(req.url, player);
    if (url.pathname === '/Packages/Installed/Fixture') {
      assert.equal(req.method, 'POST');
      assert.equal(url.searchParams.get('assemblyGuid'), pluginId);
      assert.equal(url.searchParams.get('installedDigest'), 'a'.repeat(64));
      assert.equal(url.searchParams.get('installedSource'), 'e'.repeat(64));
      assert.equal(url.searchParams.get('installedAutoUpdate'), 'false');
      assert.equal(url.searchParams.get('enabled'), 'true');
      assert.equal(url.searchParams.get('catalogOwner'), 'Example publisher');
      assert.equal(url.searchParams.has('retained'), false);
      assert.equal(url.searchParams.get('includeNodeDetails'), 'true');
      installationId = url.searchParams.get('installationId');
      assert.match(installationId, /^[0-9a-f]{32}$/);
      installing.resolve();
      await Promise.race([cancelled.promise, new Promise(resolve => AbortSignal.timeout(15_000).addEventListener('abort', resolve))]);
      return json(409, {});
    }
    if (url.pathname === '/Packages/Installing/' + pluginId) {
      assert.equal(req.method, 'DELETE');
      assert.equal(url.searchParams.get('installationId'), installationId);
      cancelled.resolve();
      return res.writeHead(204).end();
    }
    if (req.method === 'GET' && url.pathname === '/Users/' + accountId + '/Images/Primary') {
      assert.ok(profilePicture);
      assert.equal(url.searchParams.size, 5);
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        Format: 'Png', MaxWidth: '640', MaxHeight: '640', EnableImageEnhancers: 'false', Tag: 'current',
      });
      return res.writeHead(200, { 'Content-Type': 'image/png' }).end(profilePicture);
    }
    if (url.pathname === '/Items/Counts') {
      assert.equal(req.method, 'GET');
      if (!url.searchParams.has('UserId')) return json(200, { MovieCount: 12345, EpisodeCount: 513 });
      assert.equal(url.searchParams.get('UserId'), accountId);
      assert.deepEqual([...url.searchParams.keys()], url.searchParams.has('IsFavorite') ? ['UserId', 'IsFavorite'] : ['UserId']);
      if (url.searchParams.has('IsFavorite')) assert.equal(url.searchParams.get('IsFavorite'), 'true');
      return json(200, { MovieCount: url.searchParams.has('IsFavorite') ? 42 : 201, EpisodeCount: 0 });
    }
    switch (req.url) {
      case '/System/Migrations': {
        assert.equal(req.method, 'POST');
        let body = '';
        for await (const chunk of req) body += chunk;
        assert.deepEqual(JSON.parse(body), { action: 'status', direction: 'to-emby' });
        return json(200, { state: 'idle', workspace: '/mnt/television/migration' });
      }
      case '/Repositories?includeNodeDetails=true': {
        const tag = '"' + String(repositoryWrites).padStart(64, '0') + '"';
        if (req.method === 'GET') {
          res.setHeader('ETag', tag);
          return json(200, repositories);
        }
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], tag);
        let body = '';
        for await (const chunk of req) body += chunk;
        repositories = JSON.parse(body);
        repositoryWrites++;
        return res.writeHead(204).end();
      }
      case '/Packages?includeNodeDetails=true': return json(200, [{ name: 'Fixture', guid: pluginId, owner: 'Example publisher',
        NodePackage: { id: 'example', retained: false }, versions: [{
        name: 'Fixture', owner: 'Example publisher', version: '1.0.0', checksum: 'a'.repeat(64), repositoryUrl: 'https://repository.example/index.json',
        source: 'e'.repeat(64),
      }] }]);
      case '/Auth/Keys':
        if (delayKey) {
          delayKey = false;
          revealing.resolve();
          await releaseKey.promise;
        }
        return json(200, { Items: [{ AppName: 'Kitchen receiver', AccessToken: 'receiver-private-key' }] });
      case '/Plugins': return json(200, [{ Id: pluginId, Name: 'Example plugin' }, { Id: declaredId, Name: 'Artwork service' }]);
      case '/Plugins?includeNodeDetails=true': return json(200, [{ Id: pluginId, Name: 'Example plugin', Version: '1.0.0', Status: 'Active',
        NodePackage: { extensions: ['configurationPage'], id: 'example', version: '1.0.0', enabled: true, digest: 'a'.repeat(64),
          updates: { source: 'e'.repeat(64), enabled: false } } },
      { Id: declaredId, Name: 'Artwork service', Version: '1.0.0', Status: 'Active',
        NodePackage: { extensions: ['metadata', 'metadata', 'recordingNfo'], id: 'artwork', version: '1.0.0', enabled: true, digest: 'b'.repeat(64), settings: [
          { id: 'Access', label: 'Access code', kind: 'secret' },
          { id: 'Fetch', label: 'Download missing artwork', kind: 'switch' },
          { id: 'Limit', label: 'Download limit', kind: 'number', integer: true, min: 1, max: 4 },
        ] } }]);
      case '/Plugins/' + declaredId + '/Configuration': {
        const tag = '"artwork,' + declaredWrites + '"';
        if (req.method === 'GET') {
          res.setHeader('ETag', tag);
          return json(200, declaredConfiguration);
        }
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], tag);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        declaredConfiguration = JSON.parse(Buffer.concat(chunks).toString());
        declaredWrites++;
        return res.writeHead(204).end();
      }
      case dashboardPath + 's' + dashboardSelection: return json(200, [
        { Name: 'Example', DisplayName: 'Example editor', ContentType: 'text/html', ResourceOnly: false },
        { Name: 'Internal', DisplayName: 'Private template', ContentType: 'text/html', ResourceOnly: true },
        { Name: 'Example.js', DisplayName: 'Controller', ContentType: 'application/javascript', ResourceOnly: true },
        { Name: 'Form.mjs', DisplayName: 'Module controller', ContentType: 'application/x-javascript', ResourceOnly: true },
      ]);
      case dashboardPath + dashboardSelection + '&name=Example':
        return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<form data-role="page" data-controller="__plugin/Form.mjs"><label>Title<input id="title" disabled></label><button>Submit title</button></form><script src="configurationpage?name=Example.js"></script>');
      case dashboardPath + dashboardSelection + '&name=Form.mjs':
        return res.writeHead(200, { 'Content-Type': 'application/x-javascript' }).end([
          'export default class Controller {',
          '  constructor(view, params) {',
          '    view.addEventListener("viewbeforeshow", async event => {',
          '      const settings = await ApiClient.getPluginConfiguration("' + pluginId + '");',
          '      if (params.name === event.detail.params.name && !event.detail.isRestored) {',
          '        view.dataset.initial = params.name + ": " + settings.title;',
          '      }',
          '    });',
          '  }',
          '}',
        ].join('\n'));
      case dashboardPath + dashboardSelection + '&name=Example.js':
        return res.writeHead(200, { 'Content-Type': 'application/javascript' }).end([
          'let configuration;',
          'document.querySelector("form").addEventListener("pageshow", async () => {',
          '  configuration = await ApiClient.getPluginConfiguration("' + pluginId + '");',
          '  document.querySelector("input").value = configuration.title;',
          '  document.querySelector("input").disabled = false;',
          '});',
          'document.querySelector("form").onsubmit = async event => { event.preventDefault();',
          '  await ApiClient.updatePluginConfiguration("' + pluginId + '", { ...configuration, title: document.querySelector("input").value });',
          '};',
        ].join('\n'));
      case '/Plugins/' + pluginId + '/Configuration': {
        const tag = '"plugin,' + pluginConfiguration.preserve + '"';
        if (req.method === 'GET') {
          res.setHeader('ETag', tag);
          return json(200, pluginConfiguration);
        }
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], tag);
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        pluginConfiguration = JSON.parse(Buffer.concat(chunks).toString());
        return res.writeHead(204).end();
      }
      case '/Users': return json(200, [{ Name: 'Library viewer', Id: accountId }, ...createdViewers]);
      case '/Users/CopyDataOptions':
        return json(200, { DataOptions: [{ Id: 'userpolicy' }, { Id: 'userconfiguration' }, { Id: 'userdata' }] });
      case '/emby/Users/New': {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], '"account"');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString()), { Name: 'Second viewer', Password: 'viewer-secret',
          CopyFromUserId: accountId, UserCopyOptions: ['userconfiguration'] });
        const viewer = { Name: 'Second viewer', Id: viewerId, HasPassword: true };
        createdViewers.push(viewer);
        return json(200, viewer);
      }
      case '/Users/' + viewerId: return json(200, createdViewers[0]);
      case '/Channels': return json(200, { Items: [] });
      case '/Devices': return json(200, { Items: [{ Id: 'private-device-key', Name: 'Lounge', AppName: 'Media viewer' }] });
      case '/Localization/Cultures': return json(200, playbackCultures);
      case '/Library/SelectableMediaFolders': return json(200, [{ Id: 'e'.repeat(32), Name: 'Western movies' }]);
      case '/Users/' + accountId + '/Images/Primary': {
        assert.equal(req.headers['if-match'], profilePicture ? '"account-photo"' : '"account"');
        if (req.method === 'POST') {
          assert.equal(req.headers['content-type'], 'image/png');
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          profilePicture = Buffer.from(Buffer.concat(chunks).toString(), 'base64');
        } else {
          assert.equal(req.method, 'DELETE');
          profilePicture = undefined;
        }
        return res.writeHead(204).end();
      }
      case '/Localization/ParentalRatings': return json(200, [
        { Name: 'PG', RatingScore: { score: 12, subScore: 1 } }, { Name: '12A', RatingScore: { score: 12, subScore: 2 } },
      ]);
      case '/Auth/Providers': return json(200, [{ Name: 'Default', Id: 'native.auth' }, { Name: 'Directory', Id: 'directory.auth' }]);
      case '/Auth/PasswordResetProviders': return json(200, [{ Name: 'Local PIN', Id: 'native.reset' }]);
      case '/Users/' + accountId + '?includeSubtitlePermissions=true':
        res.setHeader('ETag', '"account-permissions"');
        return json(200, {
          Id: accountId, Name: 'Library viewer', Configuration: configuration, PrimaryImageTag: profilePicture ? 'current' : null,
          Policy: { ...viewerPolicy, ...subtitlePermissions },
        });
      case '/Users/' + accountId:
        res.setHeader('ETag', profilePicture ? '"account-photo"' : '"account"');
        return json(200, {
        Id: accountId, Name: 'Library viewer', Configuration: configuration, PrimaryImageTag: profilePicture ? 'current' : null,
        Policy: viewerPolicy });
      case '/Users/' + accountId + '/Policy?includeSubtitlePermissions=true': {
        assert.equal(req.method, 'POST');
        assert.equal(req.headers['if-match'], '"account-permissions"');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { EnableEmbySubtitleDownloading, EnableEmbySubtitleDeletion, ...policy } = JSON.parse(Buffer.concat(chunks).toString());
        subtitlePermissions = { EnableEmbySubtitleDownloading, EnableEmbySubtitleDeletion };
        viewerPolicy = policy;
        return res.writeHead(204).end();
      }
      case '/Users/' + accountId + '/Configuration': {
        assert.equal(req.headers['if-match'], '"account"');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        configuration = JSON.parse(Buffer.concat(chunks).toString());
        return res.writeHead(204).end();
      }
      case '/System/Configuration': return json(200, { ServerName: 'Backup server' });
      case '/Storage/Status': return json(200, { instances: [], delivery: { revision: 'initial', mounts: [], streamProxy: { selected: 'disabled', profiles: [] } },
        portableMountContract: { mounts: [{ mountId: 'movies', accessRoot: '/movies', returnPolicy: 'required' }] } });
      case '/Backup':
        res.setHeader('ETag', '"archives,' + creations + '"');
        return json(200, creations ? archives : []);
      case '/Backup/Create':
        if (!allowed) return json(422, {});
        if (scanning) return res.writeHead(500, { 'Content-Type': 'text/plain',
          'Access-Control-Expose-Headers': 'ETag, X-MediaManager-Backup',
          'X-MediaManager-Backup': 'library-scan' }).end('Error processing request.');
        creations++; return json(200, archives[0]);
      case '/Backup/Manifest?path=new-backup.zip':
        assert.equal(req.method, 'GET');
        return json(200, archives[0]);
      case '/Backup/Restore': {
        assert.equal(req.headers['if-match'], '"archives,' + creations + '"');
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        restoreRequests.push(JSON.parse(Buffer.concat(chunks).toString()));
        return json(restoreRequests.length === 1 ? 409 : 504, {});
      }
      case '/Backup/Restore/Status':
        assert.equal(req.method, 'GET');
        if (++restoreChecks === 1) return json(200, { ServerId: 'admin-server',
          LastCommitted: 'afc63e92-de02-4627-92ec-d02c6500e01e', LastRequestId: restoreRequests[0].MediaManagerRequestId });
        return json(403, {});
      default: return json(404, {});
    }
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.locator('.mm-start-hub').getByRole('button', { name: 'Settings', exact: true }).click();
  const appSettings = page.locator('.mm-settings-modal');
  await appSettings.getByRole('button', { name: 'Display and playback' }).click();
  await appSettings.getByRole('radio', { name: 'Light', exact: true }).check();
  await appSettings.getByRole('button', { name: 'Back', exact: true }).click();
  await appSettings.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(api);
  await page.locator('.login-options summary').click();
  await page.getByRole('button', { name: 'Sign-in method Server account' }).click();
  await page.getByRole('option', { name: 'Administrator API key' }).click();
  await page.getByLabel('API key', { exact: true }).fill(token);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('heading', { name: 'Server administration' }).waitFor();
  assert.equal(await page.locator('.admin-topbar [role=switch]').count(), 0);
  assert.deepEqual(await page.locator('.admin-panel').evaluate(panel => {
    const style = getComputedStyle(panel);
    return [style.colorScheme, style.getPropertyValue('--mm-canvas').trim().toLowerCase()];
  }), ['light', '#f5f5f7']);
  assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#F5F5F7');
  await page.setViewportSize({ width: 354, height: 720 });
  const exportGuide = page.getByRole('button', { name: 'Create or migrate a server', exact: true });
  await exportGuide.click();
  const exportEmby = page.getByRole('button', { name: 'Export to Emby', exact: true });
  await exportEmby.click();
  await page.locator('.connection-guide summary', { hasText: 'Manual instructions' }).click();
  await page.locator('.connection-guide code').filter({ hasText: 'emby:export' }).first().waitFor();
  const launch = page.getByRole('button', { name: 'Review on this server', exact: true });
  await launch.click();
  const migration = page.locator('dialog.connection-steps');
  await migration.getByRole('button', { name: /Destination.*Emby.*Native installation/ }).click();
  await page.getByRole('option', { name: 'Docker container' }).click();
  for (const header of [false, true]) {
    await migration.getByRole('button', { name: 'Continue', exact: true }).click();
    await migration.getByRole('heading', { name: 'Folders', exact: true }).waitFor();
    await migration.getByText('/mnt/television/migration', { exact: true }).waitFor();
    if (header) await migration.getByRole('button', { name: 'Back to deployment' }).click();
    else await page.keyboard.press('Escape');
    await migration.getByRole('heading', { name: 'Deployment', exact: true }).waitFor();
    await migration.getByRole('button', { name: /Destination.*Emby.*Docker container/ }).waitFor();
  }
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Review on this server');
  assert.equal(requests.filter(path => path === '/System/Migrations').length, 2);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Export to Emby');
  await page.locator('.connection-guide').getByRole('button', { name: 'Done' }).click();
  await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Create or migrate a server');
  await page.getByRole('button', { name: 'Settings section Server settings' }).click();
  await page.getByRole('option', { name: 'Storage', exact: true }).click();
  await page.getByText('Portable VFS mount contract', { exact: true }).waitFor();
  await checkAdminWidth(page.locator('.admin-panel'));
  await page.getByRole('button', { name: 'Settings section Storage' }).click();
  await page.getByRole('option', { name: 'Create a backup' }).click();
  await page.setViewportSize({ width: 1280, height: 780 });
  const start = () => page.getByRole('button', { name: 'Create backup', exact: true }).click();
  const confirm = () => page.getByRole('alertdialog').getByRole('button', { name: 'Create backup' }).click();
  await start();
  assert.equal(requests.includes('/Backup/Create'), false);
  assert.equal(await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: 'Create backup', exact: true }).evaluate(node => document.activeElement === node), true);
  assert.equal(requests.includes('/Backup/Create'), false);
  await start();
  await confirm();
  await page.getByRole('alert').filter({ hasText: /server rejected/ }).waitFor();
  assert.equal(creations, 0);
  allowed = true;
  scanning = true;
  await start();
  await confirm();
  await page.getByRole('alert').filter({ hasText: /Wait for the library scan/ }).waitFor();
  assert.equal(creations, 0);
  assert.equal(requests.filter(path => path === '/Backup/Create').length, 2);
  scanning = false;
  await start();
  await confirm();
  await page.getByText('Backup created.', { exact: true }).waitFor();
  assert.equal(creations, 1);
  assert.equal(requests.filter(path => path === '/Backup/Manifest?path=new-backup.zip').length, 1);
  await page.getByRole('button', { name: 'Restore a backup', exact: true }).click();
  const details = page.locator('.schema-status-card').filter({ hasText: 'Archive details' });
  await details.filter({ hasText: 'Server 13.0.0' }).waitFor();
  assert.equal(await details.count(), 1);
  await page.getByRole('button', { name: /Backup archive/ }).click();
  await page.getByRole('option', { name: 'older-backup.zip' }).click();
  await details.filter({ hasText: 'Server 12.3.4' }).waitFor();
  assert.match(await details.textContent(), /Metadata, Timeline previews/);
  assert.doesNotMatch(await page.locator('.admin-panel').textContent(), /private|Server 13\.0\.0/);
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  assert.equal(restoreRequests.length, 0);
  const approval = await page.getByRole('alertdialog').innerText();
  assert.match(approval, /older-backup\.zip/);
  assert.match(approval, /Metadata, Timeline previews/);
  assert.doesNotMatch(approval, /new-backup\.zip|private/);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restore backup' }).click();
  await page.getByRole('alert').filter({ hasText: /backup conflicts/ }).waitFor();
  const correlation = restoreRequests[0]?.MediaManagerRequestId;
  assert.match(correlation, /^[0-9a-f]{32}$/);
  assert.deepEqual(restoreRequests, [{ ArchiveFileName: 'older-backup.zip', MediaManagerRequestId: correlation }]);
  assert.equal(requests.includes('/Backup/Restore/Status'), false);
  // A gateway timeout followed by an unrelated receipt and lost access is
  // ambiguous. Show the warning without silently resubmitting the archive.
  await page.getByRole('button', { name: 'Restore backup', exact: true }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restore backup' }).click();
  await page.getByRole('alert').filter({ hasText: /Restore could not be confirmed/ }).waitFor();
  assert.equal(restoreChecks, 2);
  assert.equal(restoreRequests.length, 2);
  assert.notEqual(restoreRequests[1].MediaManagerRequestId, correlation);
  assert.equal(await page.getByText('Restore complete.', { exact: false }).count(), 0);
  await page.getByRole('button', { name: 'API keys', exact: true }).click();
  await page.getByRole('button', { name: 'Kitchen receiver', exact: true }).click();
  await page.getByRole('button', { name: 'Show API key' }).click();
  assert.equal(await page.getByText('receiver-private-key', { exact: true }).count(), 0);
  delayKey = true;
  await page.getByRole('alertdialog').getByRole('button', { name: 'Show API key' }).click();
  await Promise.race([revealing.promise, new Promise((_, reject) => AbortSignal.timeout(15_000)
    .addEventListener('abort', () => reject(new Error('Key disclosure was never requested'))))]);
  // Headless tabs may all remain visible. Drive the same lifecycle events
  // sent when a page enters and returns from the back/forward cache.
  const leaveAndReturn = () => page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }));
    window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true }));
  });
  await leaveAndReturn();
  releaseKey.resolve();
  await page.getByRole('alert').filter({ hasText: 'Request the secret again to view it.' }).waitFor();
  assert.equal(await page.getByText('receiver-private-key', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Show API key' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Show API key' }).click();
  const disclosure = page.getByRole('dialog', { name: 'API key', exact: true });
  await disclosure.getByText('receiver-private-key', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await disclosure.waitFor({ state: 'detached' });
  assert.equal(await page.getByText('receiver-private-key', { exact: true }).count(), 0);
  await page.getByRole('button', { name: 'Back to server administration' }).click();
  const mediaRequests = () => requests.filter(url => /\/Items|\/Playback(?:Info|\/)|\/Sessions/i.test(new URL(url, player).pathname));
  assert.deepEqual(mediaRequests(), []);
  await page.getByRole('button', { name: 'Library statistics', exact: true }).click();
  await page.locator('.admin-panel').getByText('12,345', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Library viewer', exact: true }).click();
  await page.locator('.admin-panel').getByText('201', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Library viewer · Favorites', exact: true }).click();
  await page.locator('.admin-panel').getByText('42', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Back to Library statistics' }).click();
  await page.locator('.admin-panel').getByText('12,345', { exact: true }).waitFor();
  const statisticsRequests = mediaRequests();
  assert.deepEqual(new Set(statisticsRequests), new Set([
    '/Items/Counts', '/Items/Counts?UserId=' + accountId, '/Items/Counts?UserId=' + accountId + '&IsFavorite=true',
  ]));
  await page.getByRole('button', { name: 'Back to server administration' }).click();
  await page.getByRole('button', { name: 'User accounts', exact: true }).click();
  await page.getByRole('button', { name: 'Library viewer' }).click();
  await page.getByRole('switch', { name: 'Play Default Audio Track' }).click();
  assert.equal(await page.getByRole('region', { name: 'Review changes' }).evaluate(node => getComputedStyle(node).position), 'sticky');
  const guard = page.getByRole('alertdialog', { name: 'Save changes before leaving?' });
  await page.keyboard.press('Escape');
  await checkConfirmationActions(page, guard);
  await guard.getByRole('button', { name: 'Continue editing' }).click();
  assert.equal(configuration.PlayDefaultAudioTrack, true);
  await page.getByRole('button', { name: 'Back to User accounts' }).click();
  await guard.getByRole('button', { name: 'Discard all changes' }).click();
  await page.getByRole('button', { name: 'Library viewer' }).click();
  assert.equal(await page.getByRole('switch', { name: 'Play Default Audio Track' }).getAttribute('aria-checked'), 'true');
  await page.getByRole('switch', { name: 'Play Default Audio Track' }).click();
  await page.goBack();
  await guard.getByRole('button', { name: 'Apply changes' }).click();
  await page.getByRole('button', { name: 'Library viewer' }).waitFor();
  assert.deepEqual(configuration, { PlayDefaultAudioTrack: false, AudioLanguagePreference: 'eng' });
  const accountAction = name => page.getByRole('button', { name, exact: true });
  await accountAction('Library viewer').click();
  await accountAction('Account permissions').click();
  await page.getByRole('switch', { name: 'Allow subtitle downloads through Emby' }).click();
  assert.equal(await page.getByRole('switch', { name: 'Allow subtitle deletion through Emby' }).getAttribute('aria-checked'), 'false');
  await page.getByRole('button', { name: /Maximum parental rating.*No rating limit/ }).click();
  await page.getByRole('option', { name: '12A', exact: true }).click();
  await page.getByRole('button', { name: /Sign-in provider.*Default provider/ }).click();
  await page.getByRole('option', { name: 'Directory', exact: true }).click();
  await page.getByRole('switch', { name: 'Enable All Devices' }).click();
  for (const [field, selection] of [[/^Enabled Devices/, 'Lounge · Media viewer'], [/^Enable Content Deletion From Folders/, 'Western movies']]) {
    await page.getByRole('button', { name: field }).click();
    await page.getByRole('option', { name: selection, exact: true }).click();
    await page.getByRole('button', { name: 'Apply', exact: true }).click();
  }
  await accountAction('Day of week Tuesday').click();
  await page.getByRole('option', { name: 'Friday', exact: true }).click();
  await accountAction('Add entry · Access Schedules').click();
  await accountAction('Day of week Every day').click();
  await page.getByRole('option', { name: 'Weekends', exact: true }).click();
  await accountAction('Move up').click();
  await accountAction('Add entry · Blocked Tags').click();
  await page.getByLabel('Tag', { exact: true }).fill('Restricted');
  const policyReview = page.getByRole('region', { name: 'Review changes' });
  await policyReview.getByText('Access Schedules', { exact: true }).waitFor();
  await policyReview.getByText('Maximum parental rating', { exact: true }).waitFor();
  assert.doesNotMatch(await policyReview.innerText(), /native\.auth|directory\.auth|provider\.1|rating\.12|entry\.0|private-device-key/);
  assert.match(await policyReview.innerText(), /Lounge · Media viewer/);
  for (const label of ['12A', 'Directory', 'Western movies']) {
    await policyReview.getByText(label, { exact: true }).waitFor();
  }
  assert.doesNotMatch(await policyReview.innerText(), /Restricted|e{32}/);
  await accountAction('Day of week Weekends').waitFor();
  assert.ok(await accountAction('Move up').isDisabled());
  assert.doesNotMatch(await policyReview.innerText(), /protected-row|row\.0/);
  await accountAction('Apply changes').click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(viewerPolicy.AccessSchedules, [
    { DayOfWeek: 'Weekend', StartHour: 0, EndHour: 24 },
    { DayOfWeek: 'Friday', StartHour: 7.5, EndHour: 14, UserId: accountId, Private: 'protected-row' },
  ]);
  assert.deepEqual(viewerPolicy.BlockedTags, ['Restricted']);
  assert.deepEqual(subtitlePermissions, { EnableEmbySubtitleDownloading: true, EnableEmbySubtitleDeletion: false });
  assert.equal(viewerPolicy.MaxParentalRating, 12);
  assert.equal(viewerPolicy.MaxParentalSubRating, 2);
  assert.equal(viewerPolicy.AuthenticationProviderId, 'directory.auth');
  assert.equal(viewerPolicy.PasswordResetProviderId, 'native.reset');
  assert.deepEqual(viewerPolicy.EnabledDevices, ['private-device-key']);
  assert.equal(viewerPolicy.EnableAllDevices, false);
  assert.deepEqual(viewerPolicy.EnableContentDeletionFromFolders, ['e'.repeat(32)]);
  await accountAction('Back to User accounts').click();
  await createViewerFromTemplate(page, () => profilePicture);
  assert.equal(createdViewers.length, 1);
  await page.getByRole('button', { name: 'Back to server administration' }).click();
  await page.getByRole('button', { name: 'Server plugins' }).click();
  const adminButton = name => page.getByRole('button', { name, exact: true });
  await adminButton('Plugin repositories').click();
  const rank = page.getByRole('spinbutton', { name: 'Position in repository list' });
  await page.getByRole('heading', { name: '1 · Archive' }).waitFor();
  await rank.fill('2');
  await adminButton('Update repository').click();
  const confirmOrder = page.getByRole('alertdialog');
  await confirmOrder.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(repositoryWrites, 0);
  assert.equal(await rank.inputValue(), '2');
  await adminButton('Update repository').click();
  await confirmOrder.getByRole('button', { name: 'Update repository' }).click();
  await page.getByRole('heading', { name: '2 · Archive' }).waitFor();
  assert.equal(await rank.inputValue(), '2');
  assert.equal(repositoryWrites, 1);
  assert.deepEqual(repositories, [bundledRepository, signedManifest('Archive'), signedManifest('Mirror')]);
  assert.doesNotMatch(await page.locator('.admin-panel').innerText(), /hidden-Archive|hidden-Mirror/);
  await adminButton('Back to Server plugins').click();
  await adminButton('Manage installed versions').click();
  await page.locator('.admin-panel').getByText('Configuration page', { exact: true }).waitFor();
  await adminButton('Artwork service 1.0.0').click();
  await page.locator('.admin-panel').getByText(/Metadata provider × 2.*Recording metadata/).waitFor();
  await adminButton('Disable').click();
  await page.getByRole('alertdialog').filter({ hasText: /Metadata provider × 2.*Recording metadata/ })
    .getByRole('button', { name: 'Cancel' }).click();
  await adminButton('Back to Server plugins').click();
  await adminButton('Install or update plugins').click();
  await adminButton('Fixture · Example publisher').click();
  await adminButton('Fixture 1.0.0').click();
  await adminButton('Install 1.0.0').click();
  assert.match(await page.getByRole('alertdialog').innerText(), /example · Example publisher/);
  await page.getByRole('alertdialog').getByRole('button', { name: 'Install 1.0.0' }).click();
  await Promise.race([installing.promise, new Promise((_, reject) => AbortSignal.timeout(15_000)
    .addEventListener('abort', () => reject(new Error('Installation was never submitted'))))]);
  await adminButton('Cancel').click();
  await page.getByRole('alert').filter({ hasText: 'Installation cancelled.' }).waitFor();
  await adminButton('Back to Install or update plugins').click();
  await adminButton('Back to Server plugins').click();
  await adminButton('Artwork service').click();
  const download = page.getByRole('switch', { name: 'Download missing artwork' });
  await download.waitFor();
  const code = page.locator('.admin-panel input[type=password]');
  assert.equal(await code.inputValue(), '');
  assert.equal(await adminButton('Legacy artwork form').count(), 0);
  assert.equal(await page.locator('.admin-panel iframe').count(), 0);
  assert.doesNotMatch(await page.locator('.admin-panel').innerHTML(), /stored-access-code|internal-marker/);
  await download.click();
  await code.fill('discard-this-on-suspension');
  await leaveAndReturn();
  await page.waitForFunction(() => {
    const input = document.querySelector('.admin-panel input[type=password]');
    return input instanceof HTMLInputElement && input.value === '';
  });
  assert.equal(await download.getAttribute('aria-checked'), 'true');
  await code.fill('new-access-code');
  await adminButton('Back to Server plugins').click();
  await guard.waitFor();
  assert.doesNotMatch(await guard.textContent(), /new-access-code|stored-access-code/);
  await guard.getByRole('button', { name: 'Apply changes' }).click();
  await adminButton('Artwork service').waitFor();
  assert.equal(declaredWrites, 1);
  assert.deepEqual(declaredConfiguration, { Access: 'new-access-code', Retained: 'internal-marker', Fetch: true, Limit: 2 });
  await adminButton('Artwork service').click();
  await download.waitFor();
  assert.equal(await download.getAttribute('aria-checked'), 'true');
  assert.equal(await code.inputValue(), '');
  await adminButton('Back to Server plugins').click();
  await page.getByRole('button', { name: 'Example plugin' }).click();
  await adminButton('Example editor').waitFor();
  assert.equal(await adminButton('Private template').count(), 0);
  await page.getByRole('button', { name: 'Example editor' }).click();
  const editor = page.frameLocator('iframe[title="Example editor"]');
  await editor.locator('form[data-initial="Example: First title"]').waitFor();
  await editor.locator('input:enabled').waitFor();
  assert.equal(await editor.getByLabel('Title').inputValue(), 'First title');
  assert.equal(await page.locator('iframe').getAttribute('sandbox'), 'allow-scripts allow-forms');
  assert.equal(await editor.locator('body').evaluate(() => self.origin), 'null');
  assert.equal(await editor.locator('body').evaluate(async () => {
    try { await window.settingsDocument.loadModule('configurationpage?name=Unknown.js'); return 'accepted'; }
    catch { return 'refused'; }
  }), 'refused');
  assert.equal(requests.some(url => url.includes('Unknown.js')), false);
  await editor.getByLabel('Title').fill('Revised title');
  pluginConfiguration.preserve = 2;
  await editor.getByRole('button', { name: 'Submit title' }).click();
  const review = page.getByRole('alertdialog', { name: 'Review plugin changes' });
  await review.waitFor();
  assert.equal(pluginConfiguration.title, 'First title');
  await review.getByRole('button', { name: 'Apply changes' }).click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(pluginConfiguration, { title: 'Revised title', preserve: 2 });
  await editor.getByLabel('Title').fill('Second edit');
  await editor.getByRole('button', { name: 'Submit title' }).click();
  await review.getByRole('button', { name: 'Apply changes' }).click();
  await review.waitFor({ state: 'detached' });
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(pluginConfiguration, { title: 'Second edit', preserve: 2 });
  await editor.getByLabel('Title').fill('Conflicting title');
  pluginConfiguration.title = 'Changed by another administrator';
  await editor.getByRole('button', { name: 'Submit title' }).click();
  await review.getByRole('button', { name: 'Apply changes' }).click();
  await page.getByRole('alert').filter({ hasText: 'configuration changed' }).waitFor();
  await editor.locator('input:enabled').waitFor();
  assert.equal(await editor.getByLabel('Title').inputValue(), 'Changed by another administrator');
  const pending = page.getByRole('region', { name: 'Review changes' });
  assert.equal(await pending.getByRole('button', { name: 'Apply changes' }).count(), 0);
  assert.equal(pluginConfiguration.title, 'Changed by another administrator');
  await pending.getByRole('button', { name: 'Keep my edits' }).click();
  assert.equal(pluginConfiguration.title, 'Changed by another administrator');
  await pending.getByRole('button', { name: 'Apply changes' }).click();
  await page.getByText('Changes saved.', { exact: true }).waitFor();
  assert.deepEqual(pluginConfiguration, { title: 'Conflicting title', preserve: 2 });
  assert.deepEqual(mediaRequests(), statisticsRequests);
});

test('a remote controls only its current receiver and never keeps or retries submitted text', { timeout: 60000 }, async t => {
  const server = await createPlayerServer(), app = server.listeners('request')[0];
  const user = 'a'.repeat(32), token = 'b'.repeat(32);
  const movie = { Id: 'c'.repeat(32), Type: 'Movie', Name: 'Midnight', RunTimeTicks: 600000000 };
  const screen = { Id: 'screen', DeviceId: 'tv', DeviceName: 'Lounge', UserId: user, ServerId: 'film-server',
    SupportsRemoteControl: true, PlayableMediaTypes: ['Video'],
    SupportedCommands: ['MoveUp', 'MoveLeft', 'MoveRight', 'MoveDown', 'Select', 'Back', 'ToggleFullscreen', 'SendString', 'MoveUp', 'Unknown'] };
  const receivers = [screen,
    { ...screen, Id: 'study', DeviceId: 'desk', DeviceName: 'Study', SupportedCommands: ['SendString'] },
    { ...screen, Id: 'kitchen', DeviceId: 'hub', DeviceName: 'Kitchen', SupportedCommands: ['Mute', 'ToggleFullscreen'] },
    { ...screen, Id: 'visitor', DeviceId: 'guest', DeviceName: 'Visitor', UserId: 'd'.repeat(32) }];
  const commands = [];
  const received = Promise.withResolvers(), refuse = Promise.withResolvers();
  t.after(() => refuse.resolve());
  server.off('request', app);
  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    if (!path.startsWith('/media/')) return app(req, res);
    const json = body => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (path === '/media/System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (path === '/media/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Viewer' }, AccessToken: token, ServerId: screen.ServerId });
    if (!req.headers.authorization?.includes('Token="' + token + '"')) return res.writeHead(401).end();
    if (path === '/media/Users/' + user + '/Items') return json({ Items: [movie], TotalRecordCount: 1 });
    if (path === '/media/Users/' + user + '/Items/' + movie.Id) return json(movie);
    if (path === '/media/Sessions' && url.searchParams.get('controllableByUserId') === user) return json(receivers);
    if (path.startsWith('/media/Sessions/') && path.endsWith('/Command')) {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      commands.push([req.method, req.url, body]);
      if (body.Name === 'SendString' && path.includes('/screen/')) {
        received.resolve();
        await refuse.promise;
        return res.writeHead(500).end();
      }
      return res.writeHead(204).end();
    }
    res.writeHead(404).end();
  });
  const origin = await listen(t, server);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = (root, name) => root.getByRole('button', { name, exact: true });
  await page.goto(origin);
  await button(page, 'Media library').click();
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  await button(page, 'Sign in').click();
  await button(page, 'Library').click();
  await button(page, 'All movies').click();
  await libraryCard(page, movie.Name).click();
  await page.setViewportSize({ width: 320, height: 480 });
  await button(page, 'Play on another device').click();
  const panel = page.getByRole('dialog', { name: 'Play on another device' });
  const lounge = panel.getByRole('region', { name: 'Lounge' }), study = panel.getByRole('region', { name: 'Study' });
  const toggle = button(lounge, 'Remote control'), other = button(study, 'Remote control');
  const controls = panel.getByRole('group', { name: 'Remote control' });
  const field = controls.getByRole('textbox', { name: 'Text to send' }), sendText = button(controls, 'Send text');
  const ready = () => panel.locator('.mm-load-button:enabled:not([aria-busy=true])').waitFor();
  const refresh = button(panel, 'Refresh devices');
  const update = async () => {
    // Keep focus on the active control during a refresh, as in a timed poll.
    await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/media/Sessions'),
      refresh.evaluate(node => node.click())]);
    await ready();
  };
  const sent = name => page.waitForResponse(response => response.url().endsWith('/Command') &&
    response.request().postDataJSON().Name === name && response.status() === 204);
  await toggle.waitFor();
  assert.equal(await button(panel, 'Remote control').count(), 2);
  assert.equal(await panel.getByRole('region', { name: 'Visitor' }).count(), 0);
  assert.equal(await controls.count(), 0);
  await toggle.press('Enter');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  const labels = () => controls.getByRole('button').evaluateAll(nodes =>
    nodes.map(node => node.getAttribute('aria-label') ?? node.textContent).sort());
  const idle = ['Back', 'Down', 'Left', 'Right', 'Select', 'Send text', 'Up'];
  assert.deepEqual(await labels(), idle);
  for (const dir of ['rtl', 'ltr']) {
    await panel.evaluate((node, value) => { node.dir = value; }, dir);
    assert.ok(await panel.evaluate(node => {
      const key = name => node.querySelector('.receiver-pad button[aria-label="' + name + '"]');
      const box = name => key(name).getBoundingClientRect();
      const center = box('Select');
      return node.scrollWidth <= node.clientWidth + 1 && center.width >= 44 && center.height >= 44 &&
        box('Up').bottom <= center.top && box('Down').top >= center.bottom &&
        box('Left').right <= center.left && box('Right').left >= center.right &&
        getComputedStyle(key('Left').querySelector('svg')).transform === 'none';
    }));
  }
  for (const [label, command] of [['Up', 'MoveUp'], ['Select', 'Select']]) {
    const key = button(controls, label);
    await Promise.all([sent(command), key.press('Enter')]);
    await ready();
    assert.ok(await key.evaluate(node => node === document.activeElement));
  }
  assert.ok(await field.evaluate(node => node.autocomplete === 'off' && node.form.autocomplete === 'off' && !node.name && !node.spellcheck));
  for (const invalid of ['a\u2028b', 'あ'.repeat(511) + '🎬']) {
    await field.fill(invalid);
    await controls.getByRole('alert').waitFor();
    assert.equal(await sendText.getAttribute('aria-disabled'), 'true');
    await field.press('Enter');
  }
  const rejected = '  Après le film 🎬  ';
  await field.fill(rejected);
  await field.press('Enter');
  await received.promise;
  assert.equal(await field.inputValue(), '');
  assert.ok(await field.evaluate(node => node.readOnly));
  assert.equal(await button(controls, 'Up').getAttribute('aria-disabled'), 'true');
  await button(controls, 'Up').press('Enter');
  refuse.resolve();
  await panel.getByText('Could not send this request.', { exact: false }).waitFor();
  await update();
  assert.equal(await field.inputValue(), '');
  await field.fill('only for the lounge');
  await other.click();
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await controls.getByRole('button').count(), 1);
  assert.equal(await field.inputValue(), '');
  const accepted = '映'.repeat(510) + '🎬';
  await field.fill(accepted);
  await Promise.all([sent('SendString'), sendText.click()]);
  await ready();
  assert.equal(await field.inputValue(), '');
  await field.fill('discard on collapse');
  await other.click();
  await other.click();
  assert.equal(await field.inputValue(), '');
  await toggle.click();
  await field.fill('discard on playback change');
  screen.NowPlayingItem = { ...movie, MediaType: 'Video' };
  screen.PlayState = { IsPaused: true, PositionTicks: 10000000 };
  screen.SupportedCommands.push('GoHome', 'GoToSettings', 'GoToSearch', 'PageUp', 'PageDown', 'PreviousLetter', 'NextLetter',
    'ToggleContextMenu', 'ToggleOsd', 'ToggleOsdMenu', 'ToggleStats', 'Guide', 'ChannelUp', 'ChannelDown');
  await update();
  await controls.waitFor({ state: 'detached' });
  assert.ok(await toggle.evaluate(node => node === document.activeElement));
  await toggle.click();
  assert.equal(await field.inputValue(), '');
  assert.deepEqual(await labels(), [...idle, 'Toggle fullscreen', 'Home', 'Settings', 'Search', 'Page up', 'Page down',
    'Previous letter', 'Next letter', 'Context menu', 'Toggle playback controls', 'Toggle playback menu', 'Toggle playback stats',
    'TV guide', 'Channel up', 'Channel down'].sort());
  assert.ok(await panel.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  await Promise.all([sent('ToggleFullscreen'), button(controls, 'Toggle fullscreen').click()]);
  await ready();
  await field.fill('keep this edit');
  await field.evaluate(node => node.setSelectionRange(2, 6));
  screen.PlayState.PositionTicks = 50000000;
  await lounge.locator('.receiver-playing').getByText(/0:05/).waitFor();
  assert.deepEqual(await field.evaluate(node => [node === document.activeElement, node.value, node.selectionStart, node.selectionEnd]),
    [true, 'keep this edit', 2, 6]);
  const previous = await field.elementHandle();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await controls.waitFor({ state: 'detached' });
  assert.equal(await previous.evaluate(node => node.value), '');
  await page.evaluate(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
  await ready();
  await toggle.click();
  assert.equal(await field.inputValue(), '');
  await field.fill('do not pass to another user');
  screen.UserId = 'd'.repeat(32);
  await update();
  await lounge.waitFor({ state: 'detached' });
  assert.ok(await refresh.evaluate(node => node === document.activeElement));
  await other.click();
  await field.fill('discard on exit');
  const last = await field.elementHandle();
  await button(panel, 'Close').click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await last.evaluate(node => node.value), '');
  assert.deepEqual(commands, [
    ['POST', '/media/Sessions/screen/Command', { Name: 'MoveUp' }],
    ['POST', '/media/Sessions/screen/Command', { Name: 'Select' }],
    ['POST', '/media/Sessions/screen/Command', { Name: 'SendString', Arguments: { String: rejected } }],
    ['POST', '/media/Sessions/study/Command', { Name: 'SendString', Arguments: { String: accepted } }],
    ['POST', '/media/Sessions/screen/Command', { Name: 'ToggleFullscreen' }],
  ]);
});

test('switches between movie versions with independent resume positions and chapters', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-versions-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const encodeVersion = (name, frequency, duration) => {
    const file = join(directory, name);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=4',
      '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000`,
      '-t', String(duration), '-c:v', 'libvpx', '-c:a', 'libopus', '-threads', '1', '-g', '4', file]);
    return readFile(file);
  };
  const [theatricalBytes, extendedBytes] = await Promise.all([
    encodeVersion('theatrical.webm', 480, 25),
    encodeVersion('extended.webm', 960, 35),
  ]);
  const user = 'a'.repeat(32), token = 'b'.repeat(32);
  const primaryId = '1'.repeat(32), extendedId = '2'.repeat(32);
  const grid = new PNG({ width: 320, height: 180 });
  for (let y = 0; y < grid.height; y++) for (let x = 0; x < grid.width; x++) {
    grid.data.set(y >= 90 ? [0, 0, 255, 255] : [255, 0, 0, 255], (y * grid.width + x) * 4);
  }
  const sheet = PNG.sync.write(grid);
  const saved = new Map([[primaryId, 0], [extendedId, 150000000]]);
  const livingRoom = { Id: 'receiver', DeviceId: 'tv', DeviceName: 'Living room', UserId: user, ServerId: 'film-server',
    NowPlayingQueue: ['first', 'second'].map(PlaylistItemId => ({ Id: primaryId, PlaylistItemId })), PlaylistItemId: 'first',
    SupportsRemoteControl: true, PlayableMediaTypes: ['Video'], NowPlayingItem: { Id: primaryId, Name: 'Dual Cut', RunTimeTicks: 350000000,
      MediaStreams: [{ Type: 'Audio', Index: 1, Title: 'Original mix' }, { Type: 'Audio', Index: 7, Title: 'Commentary' },
        { Type: 'Subtitle', Index: 11, Title: 'Captions', IsExternal: true }] },
    SupportedCommands: ['DisplayContent', 'SetVolume', 'Mute', 'Unmute', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'SetRepeatMode', 'SetShuffleQueue',
      'SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist'],
    PlayState: { IsPaused: false, CanSeek: true, PositionTicks: 200000000, VolumeLevel: 63, IsMuted: false,
      AudioStreamIndex: 1, SubtitleStreamIndex: -1, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' } };
  let receivers = [], scan;
  const requests = [];
  let unavailableCut;
  let negotiations = 0;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, body });
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/media/Videos/' + primaryId + '/stream' && url.searchParams.get('ApiKey') === token) {
      const media = url.searchParams.get('MediaSourceId') === extendedId ? extendedBytes : theatricalBytes;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || media.length - 1), media.length - 1);
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${media.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
        .end(req.method === 'HEAD' ? undefined : media.subarray(start, end + 1));
      return;
    }
    if (url.pathname === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      json(200, { User: { Id: user, Name: 'Version viewer' }, AccessToken: token, ServerId: 'film-server' });
      return;
    }
    if (url.pathname === `/media/Videos/${primaryId}/Trickplay/160/0.jpg`
      && url.searchParams.get('ApiKey') === token && url.searchParams.get('MediaSourceId') === extendedId) {
      return res.writeHead(200, { 'Content-Type': 'image/png' }).end(sheet);
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === '/media/Users/' + user + '/Items') {
      json(200, { Items: [{ Id: primaryId, Type: 'Movie', Name: 'Dual Cut', ProductionYear: 2026 }], TotalRecordCount: 1, StartIndex: 0 });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + primaryId) {
      json(200, {
        Id: primaryId, Type: 'Movie', Name: 'Dual Cut', ProductionYear: 2026, Overview: 'Two cuts.',
        RunTimeTicks: 250000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Prologue' }, { StartPositionTicks: 150000000, Name: 'Intermission' }],
        UserData: { PlaybackPositionTicks: saved.get(primaryId) ?? 0 },
        Trickplay: { [extendedId]: { 160: { Width: 160, Height: 90, TileWidth: 2, TileHeight: 2,
          Interval: 8000, ThumbnailCount: 4 } } },
        MediaSources: [
          { Id: extendedId, Name: 'Extended Cut', RunTimeTicks: 350000000, Container: 'webm', HasSegments: true },
          { Id: primaryId, Name: 'Theatrical', RunTimeTicks: 250000000, Container: 'webm' },
        ],
      });
    } else if (url.pathname === '/media/MediaSegments/' + extendedId) {
      json(200, { Items: [{ Type: 'Intro', StartTicks: 150000000, EndTicks: 210000000 },
        { Type: 'Outro', StartTicks: 150000000, EndTicks: 200000000 }] });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + extendedId) {
      json(200, {
        Id: extendedId, Type: 'Movie', Name: 'Dual Cut', RunTimeTicks: 350000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Arrival' }, { StartPositionTicks: 30000000, Name: 'Daybreak' },
          { StartPositionTicks: 70000000, Name: 'Overlook' }, { StartPositionTicks: 100000000, Name: 'Departure' },
          { StartPositionTicks: 150000000, Name: 'Overture' }, { StartPositionTicks: 250000000, Name: 'Epilogue' }],
        UserData: { PlaybackPositionTicks: saved.get(extendedId) ?? 0 },
      });
    } else if (url.pathname === '/media/Items/' + primaryId + '/PlaybackInfo') {
      const requested = body.MediaSourceId;
      if (requested === unavailableCut) return json(200, { MediaSources: [] });
      json(200, {
        PlaySessionId: String(++negotiations).padStart(32, 'f'),
        MediaSources: [{
          Id: requested, Container: 'webm', SupportsDirectPlay: true,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'vp8' }, { Type: 'Audio', Index: 1, Codec: 'opus', IsDefault: true }],
        }],
      });
    } else if (url.pathname === '/media/Sessions') {
      assert.equal(url.searchParams.get('controllableByUserId'), user);
      if (scan) {
        scan.reads++;
        await scan.promise;
        return json(503, {});
      }
      json(200, receivers);
    } else if (url.pathname === '/media/emby/Sessions/PlayQueue') {
      assert.equal(req.method, 'GET');
      assert.equal(url.searchParams.get('Id'), livingRoom.Id);
      json(200, { TotalRecordCount: livingRoom.NowPlayingQueue.length, Items: livingRoom.NowPlayingQueue.map(entry =>
        ({ ...entry, Name: 'Dual Cut', Path: 'private-storage-path' })) });
    } else if (url.pathname === '/media/emby/Sessions/receiver/Command') {
      assert.equal(req.method, 'POST');
      const entries = livingRoom.NowPlayingQueue;
      const index = entries.findIndex(entry => entry.PlaylistItemId === body.Arguments.PlaylistItemId);
      if (body.Name === 'SetCurrentPlaylistItem') livingRoom.PlaylistItemId = entries[index].PlaylistItemId;
      else if (body.Name === 'MovePlaylistItem') entries.splice(Number(body.Arguments.NewIndex), 0, ...entries.splice(index, 1));
      else if (body.Name === 'RemoveFromPlaylist') {
        livingRoom.NowPlayingQueue = entries.filter(row => !body.Arguments.PlaylistItemIds.split(',').includes(row.PlaylistItemId));
      } else assert.fail('Unexpected queue command');
      res.writeHead(204).end();
    } else if (url.pathname === '/media/Sessions/receiver/Command') {
      assert.equal(req.method, 'POST');
      if (body.Name === 'SetVolume') livingRoom.PlayState.VolumeLevel = Number(body.Arguments.Volume);
      else if (body.Name === 'Mute' || body.Name === 'Unmute') livingRoom.PlayState.IsMuted = body.Name === 'Mute';
      else if (body.Name === 'SetAudioStreamIndex') livingRoom.PlayState.AudioStreamIndex = Number(body.Arguments.Index);
      else if (body.Name === 'SetSubtitleStreamIndex') livingRoom.PlayState.SubtitleStreamIndex = Number(body.Arguments.Index);
      else if (body.Name === 'SetRepeatMode') livingRoom.PlayState.RepeatMode = body.Arguments.RepeatMode;
      else if (body.Name === 'SetShuffleQueue') livingRoom.PlayState.PlaybackOrder = body.Arguments.ShuffleMode === 'Shuffle' ? 'Shuffle' : 'Default';
      else if (body.Name === 'DisplayContent') {
        assert.equal(receivers[0].NowPlayingItem, undefined);
        assert.deepEqual(body.Arguments, { ItemId: primaryId, ItemType: 'Movie', ItemName: 'Dual Cut' });
      }
      else assert.fail('Unexpected receiver command');
      res.writeHead(204).end();
    } else if (url.pathname.startsWith('/media/Sessions/receiver/Playing')) {
      assert.equal(req.method, 'POST');
      if (url.pathname.endsWith('/NextTrack')) livingRoom.PlaylistItemId = 'second';
      if (url.pathname.endsWith('/PreviousTrack')) livingRoom.PlaylistItemId = 'first';
      if (url.pathname.endsWith('/Stop')) receivers = [{ ...livingRoom, NowPlayingItem: undefined, NowPlayingQueue: [] }];
      res.writeHead(204).end();
    } else if (url.pathname.startsWith('/media/Sessions/Playing')) {
      if (url.pathname.endsWith('/Stopped')) saved.set(body.MediaSourceId, body.PositionTicks);
      res.writeHead(204).end();
    } else if (url.pathname === '/media/Sessions/Logout') res.writeHead(204).end();
    else json(404, {});
  }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Username').fill('Version viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await page.getByRole('button', { name: 'Dual Cut 2026', exact: true }).click();
  await page.getByText('Two cuts.').waitFor();
  assert.equal(await page.locator('select').count(), 0);
  const versionGroup = page.getByRole('group', { name: 'Version' });
  await versionGroup.getByRole('button', { name: 'Version Extended Cut · 0:15' }).waitFor();
  await page.locator('.detail-facts').getByText('0:35', { exact: true }).waitFor();
  await page.locator('.detail-progress').getByText('0:20 remaining', { exact: true }).waitFor();
  assert.equal(await page.locator('.detail-start .start').innerText(), 'Resume at 0:15');
  assert.equal(await page.locator('.chapter-row [aria-current=true] span').innerText(), 'Overture');

  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 568 });
  const chapters = page.locator('.chapter-row [role=toolbar]');
  const savedChapter = chapters.getByRole('button', { name: 'Overture · Start from 0:15' });
  await page.waitForFunction(() => {
    const rail = document.querySelector('.chapter-row .rail-track');
    const box = rail.getBoundingClientRect(), current = rail.querySelector('[aria-current=true]').getBoundingClientRect();
    return Math.abs(current.left + current.right - box.left - box.right) < 3;
  });
  assert.equal(await chapters.locator('button[tabindex="0"]').count(), 1);
  await savedChapter.press('ArrowLeft');
  assert.equal(await chapters.locator('button:focus span').innerText(), 'Departure');
  await page.keyboard.press('Tab');
  assert.equal(await chapters.locator('button:focus').count(), 0);
  await page.keyboard.press('Shift+Tab');
  assert.ok(await savedChapter.evaluate(button => button === document.activeElement));
  await page.setViewportSize(viewport);

  await page.getByRole('button', { name: 'Play on another device' }).click();
  const receiver = page.getByRole('dialog', { name: 'Play on another device' });
  await receiver.getByText('No receivers available.').waitFor();
  const refresh = receiver.getByRole('button', { name: 'Refresh devices' });
  scan = { ...Promise.withResolvers(), reads: 0 };
  await refresh.press('Enter');
  await receiver.getByText('Looking for devices…').waitFor();
  assert.equal(await receiver.locator('button[aria-busy=true]:focus').isDisabled(), true);
  await page.keyboard.press('Enter');
  scan.resolve();
  await receiver.getByText('Could not refresh devices.').waitFor();
  assert.equal(scan.reads, 1);
  scan = undefined;

  await page.setViewportSize({ width: 320, height: 460 });
  receivers = [livingRoom, ...['Upstairs', 'Study'].map(name =>
    ({ ...livingRoom, Id: name, DeviceId: name, DeviceName: name }))];
  await receiver.getByRole('button', { name: 'Retry' }).press('Enter');
  const study = receiver.getByRole('region', { name: 'Study' });
  await study.waitFor();
  // The target drops off the server between the last scan and the command's session check.
  receivers.pop();
  await study.getByRole('button', { name: 'Pause' }).press('Enter');
  await study.waitFor({ state: 'detached' });
  await receiver.getByText('Could not send this request.', { exact: false }).waitFor();
  assert.ok(await refresh.evaluate(button => {
    const box = button.getBoundingClientRect();
    return button === document.activeElement && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  receivers = [livingRoom];
  await refresh.press('Enter');
  await receiver.getByRole('region', { name: 'Upstairs' }).waitFor({ state: 'detached' });
  const sound = receiver.getByRole('form', { name: 'Player volume' });
  assert.ok(await sound.evaluate(node => node.scrollWidth <= node.clientWidth));
  const gain = sound.getByRole('spinbutton', { name: 'Player volume' });
  assert.equal(await gain.inputValue(), '63');
  await gain.fill('101');
  const applyGain = sound.getByRole('button', { name: 'Apply' });
  assert.equal(await applyGain.getAttribute('aria-disabled'), 'true');
  await gain.fill('29');
  await applyGain.click();
  await sound.getByRole('button', { name: 'Mute', exact: true }).click();
  await sound.getByRole('button', { name: 'Unmute', exact: true }).click();
  await sound.getByRole('button', { name: 'Mute', exact: true }).waitFor();
  await sound.getByRole('button', { name: 'Increase Player volume' }).click();
  await page.waitForFunction(() => document.querySelector('.receiver-sound input')?.value === '34');
  const tracks = receiver.locator('.receiver-tracks');
  assert.ok(await tracks.evaluate(node => node.scrollWidth <= node.clientWidth));
  await tracks.getByRole('button', { name: /Audio track.*Original mix/ }).click();
  assert.equal(await receiver.getByRole('option', { name: /Automatic/ }).count(), 0);
  await receiver.getByRole('option', { name: /Commentary/ }).click();
  await tracks.getByRole('button', { name: /Audio track.*Commentary/ }).waitFor();
  await tracks.getByRole('button', { name: /Subtitles.*Off/ }).click();
  await receiver.getByRole('option', { name: /Captions/ }).click();
  await tracks.getByRole('button', { name: /Subtitles.*Captions/ }).click();
  await receiver.getByRole('option', { name: 'Off', exact: true }).click();
  await tracks.getByRole('button', { name: /Subtitles.*Off/ }).waitFor();
  const queue = receiver.getByRole('group', { name: 'Play queue' });
  const nextItem = queue.getByRole('button', { name: 'Next item' });
  const previousItem = queue.getByRole('button', { name: 'Previous item' });
  await queue.getByText('1 / 2').waitFor();
  assert.equal(await previousItem.getAttribute('aria-disabled'), 'true');
  assert.ok(await receiver.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  await receiver.getByText('For queued items, the receiver chooses the version and tracks.').waitFor();
  for (const name of ['Play next', 'Add to end']) {
    const sent = page.waitForResponse(response => response.url().includes('/receiver/Playing?') && response.status() === 204);
    await receiver.getByRole('button', { name, exact: true }).click();
    await sent;
  }
  await nextItem.click();
  await queue.getByText('2 / 2').waitFor();
  assert.equal(await nextItem.getAttribute('aria-disabled'), 'true');
  await receiver.getByRole('button', { name: 'Repeat off' }).click();
  await receiver.getByRole('button', { name: 'Repeat all' }).waitFor();
  assert.notEqual(await nextItem.getAttribute('aria-disabled'), 'true');
  await receiver.getByRole('switch', { name: 'Shuffle queue', checked: false }).click();
  await receiver.getByRole('switch', { name: 'Shuffle queue', checked: true }).click();
  await receiver.getByRole('switch', { name: 'Shuffle queue', checked: false }).waitFor();
  await receiver.getByRole('button', { name: 'Repeat all' }).click();
  await receiver.getByRole('button', { name: 'Repeat one' }).click();
  await receiver.getByRole('button', { name: 'Repeat off' }).waitFor();
  assert.equal(await nextItem.getAttribute('aria-disabled'), 'true');
  await previousItem.click();
  await queue.getByText('1 / 2').waitFor();
  const openQueue = receiver.getByRole('button', { name: 'Play queue', exact: true });
  const list = receiver.getByRole('list', { name: 'Play queue' });
  const entries = list.getByRole('listitem');
  const edits = () => requests.filter(row => row.url.pathname === '/media/emby/Sessions/receiver/Command').map(row => row.body);
  assert.ok(!requests.some(row => row.url.pathname.endsWith('/Sessions/PlayQueue')));
  await openQueue.press('Enter');
  await entries.nth(1).getByText('Dual Cut', { exact: true }).waitFor();
  assert.equal(await entries.count(), 2);
  assert.ok(await receiver.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  assert.doesNotMatch(await list.textContent(), /private-storage-path/);
  await entries.nth(1).getByRole('button', { name: 'Play', exact: true }).press('Enter');
  await entries.nth(1).getByText(/Now playing/).waitFor();
  await entries.nth(1).getByRole('button', { name: 'Move up' }).click();
  await entries.first().getByText(/Now playing/).waitFor();
  await entries.first().getByRole('button', { name: 'Remove from queue' }).click();
  await list.getByRole('alert').filter({ hasText: /first remaining item/ }).waitFor();
  await list.getByRole('button', { name: 'Cancel' }).press('Enter');
  assert.equal(edits().length, 2);
  await entries.nth(1).getByRole('button', { name: 'Remove from queue' }).click();
  await entries.nth(1).waitFor({ state: 'detached' });
  await entries.first().getByRole('button', { name: 'Remove from queue' }).click();
  await list.getByRole('alert').filter({ hasText: /stop playback/ }).waitFor();
  await list.getByRole('button', { name: 'Cancel' }).click();
  await openQueue.click();
  await list.waitFor({ state: 'detached' });
  assert.deepEqual(edits(), [
    { Name: 'SetCurrentPlaylistItem', Arguments: { PlaylistItemId: 'second' } },
    { Name: 'MovePlaylistItem', Arguments: { PlaylistItemId: 'second', NewIndex: '0' } },
    { Name: 'RemoveFromPlaylist', Arguments: { PlaylistItemIds: 'first' } },
  ]);
  assert.deepEqual(requests.filter(r => r.url.pathname === '/media/Sessions/receiver/Command').map(r => r.body), [
    { Name: 'SetVolume', Arguments: { Volume: '29' } }, { Name: 'Mute' }, { Name: 'Unmute' },
    { Name: 'SetVolume', Arguments: { Volume: '34' } },
    { Name: 'SetAudioStreamIndex', Arguments: { Index: '7' } },
    { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '11' } },
    { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } },
    { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatAll' } },
    { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Shuffle' } },
    { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' } },
    { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatOne' } },
    { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatNone' } },
  ]);
  await page.setViewportSize(viewport);
  await receiver.getByRole('heading', { name: 'Living room' }).waitFor();
  const transport = receiver.locator('.inline-transport');
  const geometry = () => transport.locator('button').evaluateAll(nodes => nodes.map(button => {
    const { width, height, top } = button.getBoundingClientRect();
    return [button.getAttribute('aria-label'), width, height, top, button.querySelector('svg') !== null];
  }));
  const buttons = await geometry();
  assert.deepEqual(buttons.map(([label]) => label), ['Back 5 s', 'Pause', 'Forward 5 s', 'Stop']);
  assert.ok(buttons.every(([, width, height, top, icon]) => width === height && height >= 44 && top === buttons[0][3] && icon));
  await receiver.getByRole('button', { name: 'Resume at 0:15' }).click();
  await receiver.getByText('Request sent to Living room.').waitFor();
  assert.deepEqual(await geometry(), buttons);
  const backward = receiver.getByRole('button', { name: 'Back 5 s' });
  await backward.press('Enter');
  await page.waitForFunction(() => document.activeElement?.matches('.playback-devices .transport-skip:not([aria-disabled=true])'));
  await receiver.getByRole('button', { name: 'Pause' }).click();
  const stopped = page.waitForResponse(response => response.url().endsWith('/receiver/Playing/Stop') && response.status() === 204);
  const mirror = receiver.getByRole('button', { name: 'Show details on device' });
  assert.equal(await mirror.count(), 0);
  await receiver.getByRole('button', { name: 'Stop' }).click();
  await stopped;
  await mirror.waitFor();
  await Promise.all([
    page.waitForResponse(response => response.url().endsWith('/receiver/Command') &&
      response.request().postDataJSON().Name === 'DisplayContent' && response.status() === 204),
    mirror.press('Enter'),
  ]);
  await receiver.getByText('Request sent to Living room.').waitFor();
  await receiver.getByRole('button', { name: 'Close' }).click();
  const playingRequests = requests.filter(r => r.url.pathname.startsWith('/media/Sessions/receiver/Playing'));
  assert.deepEqual(playingRequests.slice(0, 2).map(r => Object.fromEntries(r.url.searchParams)),
    ['PlayNext', 'PlayLast'].map(playCommand => ({ playCommand, itemIds: primaryId })));
  assert.deepEqual(playingRequests.slice(2, 4).map(r => r.url.pathname.split('/').at(-1)), ['NextTrack', 'PreviousTrack']);
  const remote = playingRequests.slice(4);
  assert.deepEqual(remote.map(r => r.url.pathname.split('/').at(-1)), ['Playing', 'Seek', 'Pause', 'Stop']);
  const sent = remote[0].url.searchParams;
  assert.deepEqual([sent.get('itemIds'), sent.get('mediaSourceId'), sent.get('startPositionTicks')], [primaryId, extendedId, '150000000']);
  assert.equal(remote[1].url.searchParams.get('seekPositionTicks'), '150000000');
  assert.ok(remote.every(r => !r.url.href.includes(token) && r.body === undefined));
  assert.equal(negotiations, 0);

  // Both the local player and the receiver are mounted during an idle edition change.
  await chooseTrack(versionGroup, 'Theatrical');
  await page.getByRole('button', { name: 'Start playback', exact: true }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Resume playback' }).count(), 0);
  await chooseTrack(versionGroup, 'Extended Cut · 0:15');
  await page.getByRole('button', { name: 'Resume playback' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Start playback', exact: true }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Play on another device' }).count(), 1);
  assert.equal(negotiations, 0);

  await page.getByRole('button', { name: 'Resume playback' }).click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await pause.waitFor();
  await outputTone(page, 960);
  const slider = page.getByRole('slider', { name: 'Seek' });
  assert.equal(requests.some(({ url }) => url.pathname.includes('/Trickplay/')), false);
  await page.getByRole('button', { name: 'Skip credits' }).waitFor();
  await page.getByRole('button', { name: 'Dismiss skip prompt' }).press('Enter');
  assert.equal(await slider.evaluate(input => input === document.activeElement), true);
  assert.equal(await page.locator('.seek-preview').count(), 0);
  await page.getByRole('button', { name: 'Skip intro' }).press('Enter');
  assert.equal(await slider.evaluate(input => input === document.activeElement), true);
  await page.waitForFunction(() => Number(document.querySelector('input[type=range]')?.value) >= 21);
  await slider.press('PageUp');
  await page.waitForFunction(() => document.querySelector('input[type=range]')?.getAttribute('aria-valuetext')?.includes('Epilogue'));
  const preview = page.locator('.seek-preview-tile');
  await page.waitForFunction(() => document.querySelector('.seek-preview-tile img')?.naturalWidth === 320);
  const rendered = PNG.sync.read(await preview.screenshot());
  const pixel = (Math.floor(rendered.height / 2) * rendered.width + Math.floor(rendered.width / 2)) * 4;
  assert.ok(rendered.data[pixel + 2] > 230 && rendered.data[pixel] < 30);
  await pause.click();
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();

  await chooseTrack(versionGroup, 'Theatrical');
  await page.getByRole('button', { name: 'Start playback', exact: true }).waitFor();
  assert.match(await page.locator('.detail-title').innerText(), /0:25/);
  assert.doesNotMatch(await page.locator('.detail-title').innerText(), /remaining/);
  assert.equal(await page.locator('.detail-start .start').innerText(), 'Start playback');
  assert.equal(await page.locator('.chapter-row [aria-current=true]').count(), 0);
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  await pause.waitFor();
  assert.equal(await page.getByRole('button', { name: 'Skip intro' }).count(), 0);
  assert.equal(requests.some(({ url }) => url.pathname === '/media/MediaSegments/' + primaryId), false);
  await outputTone(page, 480);
  await slider.press('PageUp');
  await page.waitForFunction(() => document.querySelector('input[type=range]')?.getAttribute('aria-valuetext')?.includes('Intermission'));
  await videoBack(page).click();
  await page.getByRole('button', { name: 'Resume playback' }).waitFor();

  await versionGroup.getByRole('button', { expanded: false }).click();
  const options = await versionGroup.getByRole('option').allTextContents();
  assert.match(options[0], /^Extended Cut · 0:2[567]$/);
  assert.match(options[1], /^Theatrical · 0:1[567]$/);
  await page.keyboard.press('Escape');
  assert.equal(await versionGroup.getByRole('button', { expanded: false }).evaluate(node => document.activeElement === node), true);
  const stops = requests.filter(({ url }) => url.pathname.endsWith('/Stopped'));
  assert.deepEqual(stops.map(({ body }) => [body.ItemId, body.MediaSourceId]), [
    [primaryId, extendedId],
    [primaryId, primaryId],
  ]);
  unavailableCut = primaryId;
  await page.getByRole('button', { name: 'Resume playback' }).click();
  const recovery = page.locator('.mm-player-error-card');
  await recovery.getByRole('button', { name: /Switch version/ }).click();
  await recovery.getByRole('option', { name: /^Extended Cut/ }).click();
  await pause.waitFor();
  await outputTone(page, 960);
  const lastPlan = requests.filter(r => r.url.pathname.endsWith('/PlaybackInfo')).at(-1).body;
  assert.equal(lastPlan.MediaSourceId, extendedId);
  assert.equal(lastPlan.StartTimeTicks, saved.get(extendedId));
  await videoBack(page).click();
  await page.getByRole('button', { name: 'Resume playback' }).waitFor();
  assert.equal(requests.filter(r => r.url.pathname.endsWith('/Stopped')).length, 3);
  await page.getByRole('button', { name: 'Back to movies', exact: true }).click();
  await librarySettings(page).click();
  await signOut(page);
  await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();
});

async function openAdaptiveFilm(t, protocol, source, captions = false) {
  const dash = protocol === 'DASH';
  const player = await listen(t, await createPlayerServer());
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-manifest-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const directFile = join(directory, 'original.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-t', '24',
    '-c:v', 'libvpx', '-c:a', 'libopus', '-threads', '1', '-g', '8', directFile]);
  const directBytes = await readFile(directFile);
  const renditions = new Map();
  if (dash) {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8:duration=24',
      '-f', 'lavfi', '-i', 'testsrc2=size=96x54:rate=8:duration=24',
      '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000:duration=24',
      '-map', '0:v', '-map', '1:v', '-map', '2:a', '-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac',
      '-b:v:0', '720k', '-b:v:1', '200k', '-threads', '1', '-g', '8', '-keyint_min', '8', '-sc_threshold', '0', '-bf', '0',
      '-f', 'dash', '-seg_duration', '3', '-adaptation_sets', 'id=0,streams=v id=1,streams=a',
      '-init_seg_name', 'init-$RepresentationID$.mp4', '-media_seg_name', 'part-$RepresentationID$-$Number$.m4s',
      'master.mpd'], { cwd: directory });
  } else for (const [name, size] of [['main', '128x72'], ['low', '96x54']]) {
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=' + size + ':rate=8',
      '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000', '-t', '24',
      '-c:v', 'libx264', '-profile:v', 'baseline', '-c:a', 'aac', '-threads', '1',
      '-g', '8', '-keyint_min', '8', '-sc_threshold', '0', '-bf', '0',
      '-f', 'hls', '-hls_time', '3', '-hls_playlist_type', 'vod', '-hls_segment_type', 'fmp4',
      '-hls_fmp4_init_filename', name + '.mp4', '-hls_segment_filename', name + '%d.m4s', name + '.m3u8'], { cwd: directory });
    renditions.set(name, { init: await readFile(join(directory, name + '.mp4')),
      segments: await Promise.all(Array.from({ length: 8 }, (_, i) => readFile(join(directory, name + i + '.m4s')))) });
  }

  const user = 'a'.repeat(32), token = 'b'.repeat(32), itemId = '7'.repeat(32);
  const requests = [];
  const fixture = { negotiations: 0, emptyLow: false, stoppedAt: 0, returnedAt: 0 };
  const languages = () => fixture.negotiations > 2 ? ['fr', 'en'] : ['en', 'fr'];
  const ticket = lang => lang + '-' + fixture.negotiations;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, body });
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (['/stream', '/stream.webm'].some(suffix => url.pathname === '/media/Videos/' + itemId + suffix) && url.searchParams.get('ApiKey') === token) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || directBytes.length - 1), directBytes.length - 1);
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${directBytes.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
        .end(req.method === 'HEAD' ? undefined : directBytes.subarray(start, end + 1));
      return;
    }
    const sub = /^\/media\/videos\/[^/]+\/captions\/(en|fr)\/(subtitles\.m3u8|[1-8]\.vtt)$/.exec(url.pathname);
    if (captions && sub) {
      const [, lang, part] = sub;
      if (url.searchParams.get('ticket') !== ticket(lang)) { res.writeHead(403).end(); return; }
      if (part === 'subtitles.m3u8') {
        const lines = ['#EXTM3U', '#EXT-X-TARGETDURATION:3', '#EXT-X-VERSION:3', '#EXT-X-MEDIA-SEQUENCE:0', '#EXT-X-PLAYLIST-TYPE:VOD'];
        for (let i = 1; i <= 8; i++) {
          if (lang === 'fr' && i === 5) lines.push('#EXT-X-DISCONTINUITY');
          lines.push('#EXTINF:3,', i + '.vtt?ticket=' + ticket(lang));
        }
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
          .end([...lines, '#EXT-X-ENDLIST', ''].join('\r\n'));
        return;
      }
      const n = Number.parseInt(part, 10) - 1;
      const stamp = second => '00:00:' + String(second).padStart(2, '0') + '.000';
      // The English clock is absolute. Only the French HLS clock restarts
      // at the discontinuity, with segment-local cue times.
      const relative = !dash && lang === 'fr';
      const start = relative ? 0 : n * 3;
      const mapping = relative ? '\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:' + (n % 4) * 270000 : '';
      res.writeHead(200, { 'Content-Type': 'text/vtt' }).end('WEBVTT' + mapping + '\n\n' +
        stamp(start) + ' --> ' + stamp(start + 3) + '\n' + lang + ' cue ' + n + '\n\n');
      return;
    }
    if (dash && url.pathname === `/media/videos/${itemId}/master.mpd` && url.searchParams.get('ApiKey') === token) {
      let xml = await readFile(join(directory, 'master.mpd'), 'utf8');
      if (captions) {
        const tracks = languages().map((lang, i) =>
          `<AdaptationSet contentType="text" mimeType="text/vtt" lang="${lang}"><Representation id="${i + 5}" bandwidth="200">` +
          `<SegmentTemplate startNumber="1" timescale="1" duration="3" media="captions/${lang}/$Number$.vtt?ticket=${ticket(lang)}"/>` +
          '</Representation></AdaptationSet>').join('\n');
        xml = xml.replace('</Period>', tracks + '</Period>');
      }
      res.writeHead(200, { 'Content-Type': 'application/dash+xml' }).end(xml);
      return;
    }
    const fragment = /^\/media\/videos\/[^/]+\/(init-[012]\.mp4|part-[012]-\d+\.m4s)$/.exec(url.pathname)?.[1];
    if (dash && fragment) {
      const data = await readFile(join(directory, fragment)).catch(() => undefined);
      if (!data) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': data.length }).end(data);
      return;
    }
    if (!dash && url.pathname === `/media/videos/${itemId}/master.m3u8` && url.searchParams.get('ApiKey') === token) {
      const group = captions ? ',SUBTITLES="subs"' : '';
      const playlist = ['#EXTM3U', '#EXT-X-VERSION:7',
        ...captions ? languages().map((lang, i) =>
          `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${lang === 'en' ? 'English' : 'French'}",LANGUAGE="${lang}",` +
          `DEFAULT=${i ? 'NO' : 'YES'},AUTOSELECT=YES,URI="captions/${lang}/subtitles.m3u8?ticket=${ticket(lang)}"`) : [],
        '#EXT-X-STREAM-INF:BANDWIDTH=720000,RESOLUTION=128x72,CODECS="avc1.42e01e,mp4a.40.2"' + group,
        `main.m3u8?ApiKey=${token}`,
        '#EXT-X-STREAM-INF:BANDWIDTH=200000,RESOLUTION=96x54,CODECS="avc1.42e01e,mp4a.40.2"' + group,
        `low.m3u8?ApiKey=${token}`].join('\r\n') + '\r\n';
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(playlist);
      return;
    }
    const name = /^\/media\/videos\/[^/]+\/(main|low)\.m3u8$/.exec(url.pathname)?.[1];
    if (name && url.searchParams.get('ApiKey') === token) {
      if (name === 'low' && fixture.emptyLow) {
        res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' })
          .end('#EXTM3U\n#EXT-X-VERSION:7\n#EXT-X-TARGETDURATION:3\n#EXT-X-ENDLIST\n');
        return;
      }
      const lines = ['#EXTM3U', '#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-VERSION:7', '#EXT-X-TARGETDURATION:3', '#EXT-X-MEDIA-SEQUENCE:0',
        `#EXT-X-MAP:URI="hls1/${name}/-1.mp4?ApiKey=${token}"`];
      for (let i = 0; i < renditions.get(name).segments.length; i++) {
        lines.push('#EXTINF:3.000000, nodesc', `hls1/${name}/${i}.mp4?ApiKey=${token}`);
      }
      lines.push('#EXT-X-ENDLIST', '');
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' }).end(lines.join('\r\n'));
      return;
    }
    const segMatch = /^\/media\/videos\/[^/]+\/hls1\/(main|low)\/(-?\d+)\.mp4$/.exec(url.pathname);
    if (segMatch && url.searchParams.get('ApiKey') === token) {
      const { init, segments } = renditions.get(segMatch[1]);
      const index = Number(segMatch[2]);
      const payload = index === -1 ? init : segments[index];
      if (!payload) { json(404, {}); return; }
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Content-Length': payload.length }).end(payload);
      return;
    }
    if (url.pathname === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      json(200, { User: { Id: user, Name: 'HLS viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === '/media/Users/' + user + '/Items') {
      json(200, { Items: [{ Id: itemId, Type: 'Movie', Name: 'Adaptive Film', ProductionYear: 2026 }], TotalRecordCount: 1, StartIndex: 0 });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + itemId) {
      fixture.returnedAt = fixture.stoppedAt;
      json(200, { Id: itemId, Type: 'Movie', Name: 'Adaptive Film', ProductionYear: 2026, RunTimeTicks: 240000000,
        UserData: { PlaybackPositionTicks: fixture.returnedAt } });
    } else if (url.pathname === '/media/Items/' + itemId + '/PlaybackInfo') {
      const sessionId = String(++fixture.negotiations).padStart(32, 'c');
      const allowDirect = body.EnableDirectPlay !== false;
      json(200, {
        PlaySessionId: sessionId,
        MediaSources: [{
          Id: itemId, Container: 'webm', Bitrate: 5000000,
          SupportsDirectPlay: allowDirect, SupportsDirectStream: body.EnableDirectStream, SupportsTranscoding: true,
          TranscodingSubProtocol: protocol.toLowerCase(), TranscodingContainer: 'mp4',
          TranscodingUrl: `/videos/${itemId}/master.${dash ? 'mpd' : 'm3u8'}?PlaySessionId=${sessionId}&TranscodeReasons=ContainerBitrateExceedsLimit&ApiKey=${token}`,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'vp8' }, { Type: 'Audio', Index: 1, Codec: 'opus', IsDefault: true }],
        }],
      });
    } else if (url.pathname.startsWith('/media/Sessions/Playing') || url.pathname === '/media/Videos/ActiveEncodings' || url.pathname === '/media/Sessions/Logout') {
      if (url.pathname === '/media/Sessions/Playing/Stopped') fixture.stoppedAt = body.PositionTicks;
      res.writeHead(204).end();
    } else json(404, {});
  }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  if (source) {
    await page.getByRole('button', { name: /^Source plugin/ }).click();
    await page.getByRole('option', { name: source + ' Server', exact: true }).click();
  }
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Username').fill('HLS viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await page.getByRole('button', { name: 'Adaptive Film 2026', exact: true }).click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  const play = page.getByRole('button', { name: 'Play', exact: true });
  const quality = page.getByRole('group', { name: 'Quality' });
  return { player, page, pause, play, quality, api, itemId, token, requests, fixture };
}

async function closeAdaptiveFilm(page, fixture, cancelSeek) {
  await page.waitForFunction(() => Number(window.AVPlayer?.Instances[0]?.currentTime) >= 1000);
  const before = await page.evaluate(() => Number(window.AVPlayer.Instances[0].currentTime));
  await videoBack(page).click();
  await cancelSeek?.();
  try {
    await page.getByRole('button', { name: 'Resume playback', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Start over', exact: true }).waitFor();
    await page.waitForFunction(() => !window.AVPlayer || window.AVPlayer.Instances.length === 0);
  } catch (error) {
    const state = await page.evaluate(() => ({
      actions: [...document.querySelectorAll('.detail-start button')].map(button => button.textContent),
      instances: window.AVPlayer?.Instances.length,
      stopping: document.querySelector('.stage')?.getAttribute('aria-busy'),
      error: !!document.querySelector('[role=alert]'),
    }));
    throw new Error(JSON.stringify({ before, ...fixture, ...state }), { cause: error });
  }
  assert.ok(fixture.stoppedAt >= (before - 400) * 10000 && fixture.stoppedAt < 240000000,
    JSON.stringify({ before, ...fixture }));
  assert.equal(fixture.returnedAt, fixture.stoppedAt);
  const seconds = Math.floor(fixture.returnedAt / 1e7);
  assert.equal(await page.locator('.detail-start .start').innerText(), 'Resume at 0:' + String(seconds).padStart(2, '0'));
}

for (const protocol of ['HLS', 'DASH']) test(`two authorized ${protocol} subtitles follow the paused frame across a reordered quality switch`,
  { timeout: 90000 }, async t => {
    const { page, pause, play, quality, requests, fixture } = await openAdaptiveFilm(t, protocol, undefined, true);
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await pause.waitFor();
    await openPanel(page, 'quality');
    await chooseTrack(quality, '360p · 720 kbps');
    await pause.waitFor();
    await outputTone(page, 960);
    await pause.click();
    await play.waitFor();
    const languages = () => page.evaluate(() => AVPlayer.Instances[0].getSubtitleStreams().map(track => track.language));
    assert.deepEqual(await languages(), ['en', 'fr']);
    await openPanel(page, 'tracks');
    const group = page.getByRole('group', { name: 'Subtitles' });
    await chooseTrack(group, /English/);
    await group.getByRole('button', { name: /^Subtitle track.*English/ }).waitFor();
    await chooseTrack(group, /French|Français/, /^Secondary subtitles/);
    const offset = group.getByRole('spinbutton', { name: 'Secondary delay (ms)' });
    await offset.fill('250');
    await group.locator('.track-delay[aria-busy="true"]').first().waitFor({ state: 'detached' });
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), box = await seek.boundingBox();
    await seek.click({ position: { x: box.width * 13.5 / 24, y: box.height / 2 } });
    const pair = () => page.waitForFunction(() => {
      const current = AVPlayer.Instances[0];
      if (!current || Number(current.currentTime) < 12500 || Number(current.currentTime) >= 15000) return false;
      const lines = [0, 1].map(slot => document.querySelector(
        '.subtitle-text-plane[data-subtitle-slot="' + slot + '"] .subtitle-lines:not(.preview) .subtitle-line'));
      if (lines[0]?.textContent.trim() !== 'en cue 4' || lines[1]?.textContent.trim() !== 'fr cue 4') return false;
      const [a, b] = lines.map(line => line.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return a.width > 0 && b.width > 0 && a.bottom <= b.top && current.getSubtitleDelay(1) === 250;
    });
    await pair();
    assert.equal(fixture.negotiations, 2);
    const before = await page.evaluate(() => Number(AVPlayer.Instances[0].currentTime));
    await openPanel(page, 'quality');
    await chooseTrack(quality, '480p · 1.5 Mbps');
    await page.waitForFunction(() => window.AVPlayer?.Instances[0]?.getSubtitleStreams()?.[0]?.language === 'fr');
    await play.waitFor();
    await pair();
    assert.deepEqual(await languages(), ['fr', 'en']);
    assert.ok(Math.abs(await page.evaluate(() => Number(AVPlayer.Instances[0].currentTime)) - before) < 500);
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
    assert.equal(fixture.negotiations, 3);
    for (const n of [2, 3]) for (const lang of ['en', 'fr']) {
      const ticket = lang + '-' + n;
      const fetched = file => requests.some(({ url }) => url.pathname.endsWith('/captions/' + lang + '/' + file)
        && url.searchParams.get('ticket') === ticket);
      if (protocol === 'HLS') assert.ok(fetched('subtitles.m3u8'));
      assert.ok(fetched('5.vtt'));
    }
    const pending = requests.length;
    const cancelSeek = await holdSeekToStart(page);
    await closeAdaptiveFilm(page, fixture, cancelSeek);
    for (const { url, body } of requests.slice(pending)) {
      if (url.pathname.startsWith('/media/Sessions/Playing/')) assert.ok(body.PositionTicks >= 120000000);
    }
    const reports = requests.filter(({ url }) => url.pathname.startsWith('/media/Sessions/Playing'));
    assert.equal(reports.filter(({ url }) => url.pathname.endsWith('/Stopped')).length, 3);
    assert.ok(reports.every(({ body }) => body.SubtitleStreamIndex == null || body.SubtitleStreamIndex === -1));
  });

for (const protocol of ['HLS', 'DASH']) test(`switches server quality and locks a local ${protocol} rendition without opening another encoding`, { timeout: 90000 }, async t => {
  const dash = protocol === 'DASH';
  const { player, page, pause, play, quality, api, itemId, token, requests, fixture } = await openAdaptiveFilm(t, protocol);
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  await pause.waitFor();
  await outputTone(page, 480);

  const comments = page.locator('.stage .danmaku-panel');
  if (!dash) {
    // Keep automatic matching offline. This choice belongs to the film, not its first decoder.
    await page.context().route('https://**/*', route => route.abort());
    await openPanel(page, 'comments');
    await comments.getByRole('switch', { name: 'Show danmaku' }).click();
    const xml = comments.getByLabel('Open comment XML').and(page.locator(':enabled'));
    await xml.waitFor({ state: 'attached' });
    assert.ok(await xml.evaluate(input => {
      const label = input.parentElement.getBoundingClientRect();
      const icon = input.parentElement.querySelector('svg').getBoundingClientRect();
      return Math.abs(icon.y + icon.height / 2 - label.y - label.height / 2) < 1;
    }), 'The library form must not stack the folder icon above its text');
    await xml.setInputFiles({ name: 'Manual.xml', mimeType: 'text/xml',
      buffer: Buffer.from('<i><d p="1,5,25,16711680,0,0,user,1">Comment</d></i>') });
    await comments.getByText('1 comment', { exact: true }).waitFor();
    await closePanel(page);
  }
  await openPanel(page, 'quality');
  await chooseTrack(quality, '360p · 720 kbps');
  await pause.waitFor();
  await outputTone(page, 960);
  if (!dash) {
    await openPanel(page, 'comments');
    await comments.getByText('Manual.xml', { exact: true }).waitFor();
    await comments.getByText('1 comment', { exact: true }).waitFor();
    await comments.getByRole('switch', { name: 'Show danmaku' }).click();
    await closePanel(page);
  }
  const waitWidth = width => page.waitForFunction(expected => document.querySelector('.surface video')?.videoWidth === expected
    || window.AVPlayer?.Instances.some(instance => !instance.isMSE() && instance.getStats().width === expected
      && Number(instance.getStats().videoFrameRenderCount) > 0), width);
  // The DASH loader orders representations by bandwidth. HLS keeps master playlist order.
  await waitWidth(dash ? 96 : 128);
  const stats = page.locator('.playback-stats');
  await toggleStats(page);
  await stats.getByText(`Server transcode (${protocol})`, { exact: true }).waitFor();
  await stats.getByText(itemId, { exact: true }).waitFor();
  await toggleStats(page);

  await pause.click();
  await play.waitFor();
  assert.equal(await page.evaluate(() => window.AVPlayer?.Instances.length), 1, 'Expected one active manifest loader');
  const clock = () => page.evaluate(() => Number(window.AVPlayer.Instances[0].currentTime));
  const before = await clock();
  const target = dash ? /\b72p(?:8)? · 720 kbps/ : /\b54p · 200 kbps/;
  if (!dash) {
    fixture.emptyLow = true;
    await openPanel(page, 'quality');
    await chooseTrack(quality, target);
    await page.getByRole('alert').filter({ hasText: 'The selected track could not be updated.' }).waitFor();
    assert.equal(await page.evaluate(async () => (await window.AVPlayer.Instances[0].getVideoList()).selectedIndex), 0);
    assert.ok(Math.abs((await clock()) - before) < 400);
    assert.equal(await play.isVisible(), true);
    assert.ok(!requests.some(({ url }) => url.pathname.includes('/hls1/low/')));
    fixture.emptyLow = false;
  }
  await openPanel(page, 'quality');
  await chooseTrack(quality, target);
  await quality.getByRole('button', { name: target }).waitFor();
  assert.ok(Math.abs((await clock()) - before) < 400);
  await play.click();
  await waitWidth(dash ? 128 : 96);
  await outputTone(page, 960);
  assert.ok(requests.some(({ url }) => url.pathname.endsWith(dash ? '/init-0.mp4' : '/low/-1.mp4')));
  assert.ok(requests.some(({ url }) => (dash ? /\/part-0-\d+\.m4s$/ : /\/low\/\d+\.mp4$/).test(url.pathname)));
  await openPanel(page, 'quality');
  await chooseTrack(quality, 'Auto (ABR)');
  await quality.getByRole('button', { name: /Auto \(ABR\)/ }).waitFor();
  assert.equal(fixture.negotiations, 2);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/Stopped')).length, 1);

  await closePanel(page);
  await closeAdaptiveFilm(page, fixture);

  const plans = requests.filter(({ url }) => url.pathname.endsWith('/PlaybackInfo'));
  assert.equal(plans.length, 2);
  assert.equal(plans[1].body.EnableDirectPlay, false);
  assert.equal(plans[1].body.MaxStreamingBitrate, 720000);
  const stops = requests.filter(({ url }) => url.pathname.endsWith('/Stopped'));
  assert.deepEqual(stops.map(({ body }) => body.PlayMethod), ['DirectPlay', 'Transcode']);
  const deletes = requests.filter(({ method, url }) => method === 'DELETE' && url.pathname === '/media/Videos/ActiveEncodings');
  assert.equal(deletes.length, 1);
  assert.equal(deletes[0].url.searchParams.get('playSessionId'), stops[1].body.PlaySessionId);
  await page.getByRole('button', { name: 'Back to movies', exact: true }).click();
  await librarySettings(page).click();
  await signOut(page);
  await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();

  // The same manifest can be opened without any library session. Select the
  // second rendition through the direct URL flow and check decoded audio and video.
  await page.goto(player);
  await page.locator('.mm-start-hub').getByRole('button', { name: 'Open stream URL' }).click();
  await page.getByLabel('HTTP or HTTPS stream URL').fill(api + '/media/videos/' + itemId + '/master.' +
    (dash ? 'mpd' : 'm3u8') + '?ApiKey=' + token);
  await page.getByRole('button', { name: 'Play stream' }).click();
  await pause.waitFor();
  await waitWidth(dash ? 96 : 128);
  await openPanel(page, 'quality');
  await chooseTrack(quality, target);
  await quality.getByRole('button', { name: target }).waitFor();
  await waitWidth(dash ? 128 : 96);
  await outputTone(page, 960);
  assert.equal(await page.evaluate(() => window.AVPlayer.Instances.length), 1);
  assert.equal(fixture.negotiations, 2);
  await closePanel(page);
  await page.getByRole('button', { name: 'Stop playback' }).click();
});

for (const protocol of ['HLS', 'DASH']) for (const source of ['MediaManager', 'Jellyfin']) {
  test(`${source} resumes the paused original before remux and ${protocol} fallback`, { timeout: 90000 }, async t => {
    const { player, page, pause, play, quality, api, itemId, token, requests, fixture } = await openAdaptiveFilm(t, protocol, source);
    // Force a transport failure after real audio has rendered. Wait for the
    // replacement decoder rather than sampling sound from the previous element.
    async function interruptOriginal() {
      const video = await page.locator('.surface video').elementHandle();
      await video.evaluate(element => {
        Object.defineProperty(element, 'error', { value: { code: MediaError.MEDIA_ERR_NETWORK }, configurable: true });
        element.dispatchEvent(new Event('error'));
      });
      await page.waitForFunction(element => !element.isConnected, video);
      await video.dispose();
    }
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await pause.waitFor();
    await outputTone(page, 480);
    await pause.click();
    await play.waitFor();
    const saved = await page.locator('.surface video').evaluate(video => video.currentTime);
    await interruptOriginal();
    await play.waitFor();
    assert.ok(Math.abs((await page.locator('.surface video').evaluate(video => video.currentTime)) - saved) < 0.4);
    await play.click();
    await outputTone(page, 480);
    await interruptOriginal();
    await pause.waitFor();
    await outputTone(page, 480);
    const copies = requests.filter(r => r.url.pathname.endsWith('/stream.webm'));
    assert.ok(copies.some(r => r.method === 'GET'));
    assert.ok(copies.every(r => r.method !== 'HEAD' && !r.url.searchParams.has('Static')
      && r.url.searchParams.get('MediaSourceId') === itemId && r.url.searchParams.get('AudioStreamIndex') === '1'));
    await interruptOriginal();
    await pause.waitFor();
    await outputTone(page, 960);
    const automatic = requests.filter(r => r.url.pathname.endsWith('/PlaybackInfo')).slice(1);
    assert.deepEqual(automatic.map(r => [r.body.EnableDirectPlay, r.body.EnableDirectStream]), [[true, true], [false, true], [false, false]]);
    assert.ok(automatic.every(r => r.body.MediaSourceId === itemId && r.body.AudioStreamIndex === 1));
    assert.ok(Math.abs(automatic[0].body.StartTimeTicks / 1e7 - saved) < 0.4);
    // An explicit Original selection only permits a fresh original. After that
    // fails the viewer can still choose a transcode and inspect redacted diagnostics.
    await openPanel(page, 'quality');
    await chooseTrack(quality, 'Original');
    await pause.waitFor();
    await outputTone(page, 480);
    await interruptOriginal();
    await pause.waitFor();
    await outputTone(page, 480);
    await page.locator('.surface video').evaluate(video => {
      video.src = 'data:video/webm;base64,GkXfow==';
      video.load();
    });
    const recovery = page.locator('.mm-player-error-card');
    const transcode = recovery.getByRole('button', { name: 'Try server transcode' });
    await transcode.waitFor();
    assert.equal(fixture.negotiations, 6);
    assert.equal(requests.filter(r => r.url.pathname.endsWith('/Stopped')).length, 6);
    await recovery.getByRole('button', { name: 'Diagnostic details' }).click();
    await recovery.getByText('DirectPlay', { exact: true }).waitFor();
    await page.context().grantPermissions(['clipboard-write', 'clipboard-read'], { origin: player });
    await recovery.getByRole('button', { name: 'Copy diagnostics' }).click();
    await recovery.getByText('Copied', { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.ok(copied.includes(itemId) && copied.includes('DirectPlay'));
    assert.ok(!copied.includes(token) && !copied.includes(api) && !copied.includes('data:'));
    await transcode.click();
    await pause.waitFor();
    await outputTone(page, 960);
    assert.equal(await recovery.count(), 0);
    assert.equal(requests.filter(r => r.url.pathname.endsWith('/PlaybackInfo')).at(-1).body.EnableDirectPlay, false);
    await closeAdaptiveFilm(page, fixture);
    const allStops = requests.filter(r => r.url.pathname.endsWith('/Stopped'));
    assert.deepEqual(allStops.map(r => r.body.PlayMethod), [
      'DirectPlay', 'DirectPlay', 'DirectStream', 'Transcode', 'DirectPlay', 'DirectPlay', 'Transcode',
    ]);
    assert.equal(new Set(allStops.map(r => r.body.PlaySessionId)).size, 7);
    const releases = requests.filter(r => r.method === 'DELETE' && r.url.pathname === '/media/Videos/ActiveEncodings');
    assert.deepEqual(releases.map(r => r.url.searchParams.get('playSessionId')), [2, 3, 6].map(i => allStops[i].body.PlaySessionId));
  });
}

test('loads SRT and ASS on demand and shows PGS before its final window arrives', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-subs-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const videoFile = join(directory, 'movie.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=128x72:r=8',
    '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-t', '10',
    '-c:v', 'libvpx', '-c:a', 'libopus', '-threads', '1', '-g', '8', videoFile]);
  const videoBytes = await readFile(videoFile);
  const fallbackBytes = await readFile((process.env.TTC_FIXTURE ?? '.test-input/caption.ttc') + '.ttf');
  const editionBytes = await readFile((process.env.TTC_FIXTURE ?? '.test-input/caption.ttc') + '.bold.ttf');
  const fontRequests = () => requests.map(entry => entry.url.pathname)
    .filter(path => path.includes('FallbackFont') || path.includes('/Attachments/') || path.endsWith('/Configuration/encoding'));
  const fontPath = '/media/FallbackFont/Fonts/Caption%20Fixture.ttf';
  const srtBody = '1\n00:00:00,000 --> 00:00:10,000\nExternal SRT line\n';
  const assBody = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 128', 'PlayResY: 72', '',
    '[V4+ Styles]', 'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Default,Caption Fixture,28,&H0000FF00,&H000000FF,&H00000000,&H00000000,-1,-1,0,0,100,100,0,0,1,0,0,5,0,0,0,1', '',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.00,0:00:10.00,Default,,0,0,0,,AAAA',
  ].join('\n');

  const user = 'a'.repeat(32), token = 'b'.repeat(32), itemId = '8'.repeat(32);
  const editionPath = '/Videos/' + itemId + '/' + itemId + '/Attachments/12';
  const requests = [], subtitleFetches = [];
  let savedSubtitle = -1;
  const resumedStart = Promise.withResolvers();
  const graphics = presentationGraphics({ cycles: 96 }), tail = Promise.withResolvers();
  const rangeHeaders = [];
  t.after(() => tail.resolve());
  const stopping = Promise.withResolvers(), allowStop = Promise.withResolvers();
  t.after(() => allowStop.resolve());
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range, ETag');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, body });
    if (url.pathname.endsWith('/Sessions/Playing') && savedSubtitle === 4) resumedStart.resolve(body);
    if (url.pathname.endsWith('/Stopped')) {
      stopping.resolve();
      await allowStop.promise;
    }
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/media' + editionPath && url.searchParams.get('ApiKey') === token) {
      res.writeHead(200, { 'Content-Type': 'font/ttf' });
      res.write(editionBytes.subarray(0, 100));
      res.end(editionBytes.subarray(100));
      return;
    }
    if (url.pathname === fontPath && url.searchParams.get('ApiKey') === token) {
      res.writeHead(200, { 'Content-Type': 'font/ttf', 'Content-Length': fallbackBytes.length }).end(fallbackBytes);
      return;
    }
    if (url.pathname === '/media/Videos/' + itemId + '/stream' && url.searchParams.get('ApiKey') === token) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || videoBytes.length - 1), videoBytes.length - 1);
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${videoBytes.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
        .end(req.method === 'HEAD' ? undefined : videoBytes.subarray(start, end + 1));
      return;
    }
    if (url.pathname === `/media/Videos/${itemId}/${itemId}/Subtitles/4/0/Stream.srt` && url.searchParams.get('ApiKey') === token) {
      subtitleFetches.push('srt');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(srtBody);
      return;
    }
    if (url.pathname === `/media/Videos/${itemId}/${itemId}/Subtitles/5/0/Stream.ass` && url.searchParams.get('ApiKey') === token) {
      subtitleFetches.push('ass');
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }).end(assBody);
      return;
    }
    if (url.pathname === '/media/Videos/' + itemId + '/' + itemId + '/Subtitles/6/0/Stream.pgssub' && url.searchParams.get('ApiKey') === token) {
      rangeHeaders.push(req.headers.range);
      const request = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? '');
      if (!request) return res.writeHead(416).end();
      const start = Number(request[1]), end = Math.min(Number(request[2]), graphics.length - 1);
      if (!start) subtitleFetches.push('pgs');
      else await tail.promise;
      res.writeHead(206, { 'Content-Type': 'application/octet-stream', 'Content-Length': end - start + 1,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + graphics.length, ETag: '"current"' })
        .end(graphics.subarray(start, end + 1));
      return;
    }
    if (url.pathname === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      json(200, { User: { Id: user, Name: 'Caption viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === '/media/System/Configuration/encoding') return json(200, { EnableFallbackFont: true });
    if (url.pathname === '/media/FallbackFont/Fonts') return json(200, [
      { Name: '../Outside.otf', Size: 1 }, { Name: 'bad.woff2', Size: 20 * 1024 * 1024 },
      { Name: 'Caption Fixture.ttf', Size: fallbackBytes.length }, { Name: 'Caption Fixture.ttf', Size: fallbackBytes.length },
      { Name: 'Not a font.png', Size: 28 },
    ]);
    if (url.pathname === '/media/Users/' + user + '/Items') {
      json(200, { Items: [{ Id: itemId, Type: 'Movie', Name: 'Captioned Film', ProductionYear: 2026 }], TotalRecordCount: 1, StartIndex: 0 });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + itemId) {
      json(200, { Id: itemId, Type: 'Movie', Name: 'Captioned Film', ProductionYear: 2026, RunTimeTicks: 100000000, UserData: { PlaybackPositionTicks: 0 },
        MediaSources: [{ Id: itemId, MediaStreams: [
          { Type: 'Subtitle', Index: 4, Codec: 'srt', IsExternal: true, Language: 'eng', Title: 'Team North', IsHearingImpaired: true },
          { Type: 'Subtitle', Index: 5, Codec: 'ass', IsExternal: true, Language: 'eng', DisplayTitle: 'Team South · Restored translation' },
          { Type: 'Subtitle', Index: 6, Codec: 'pgssub', IsExternal: true, Language: 'eng', Title: 'Team East' },
        ] }] });
    } else if (url.pathname === '/media/Items/' + itemId + '/PlaybackInfo') {
      json(200, {
        PlaySessionId: 'd'.repeat(32),
        MediaSources: [{
          Id: itemId, Container: 'webm', SupportsDirectPlay: true, DefaultSubtitleStreamIndex: savedSubtitle,
          MediaAttachments: [{ Index: 12, FileName: 'Bold.ttf', MimeType: 'font/ttf', DeliveryUrl: editionPath }],
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'vp8' },
            { Type: 'Audio', Index: 1, Codec: 'opus', IsDefault: true },
            { Type: 'Subtitle', Index: 4, Codec: 'srt', IsExternal: true, Language: 'eng', Title: 'Team North', DeliveryMethod: 'External',
              DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/4/0/Stream.srt?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 5, Codec: 'ass', IsExternal: true, Language: 'eng', DeliveryMethod: 'External',
              DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/5/0/Stream.ass?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 6, Codec: 'pgssub', IsExternal: true, Language: 'eng', Title: 'Team East', DeliveryMethod: 'External',
              DeliveryUrl: '/Videos/' + itemId + '/' + itemId + '/Subtitles/6/0/Stream.pgssub?ApiKey=' + token },
          ],
        }],
      });
    } else if (url.pathname.startsWith('/media/Sessions/')) res.writeHead(204).end();
    else json(404, {});
  }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Username').fill('Caption viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await page.getByRole('button', { name: 'Captioned Film 2026', exact: true }).click();
  await page.locator('.media-info li').first().waitFor();
  const names = ['Team North · SDH', 'Team South · Restored translation', 'Team East'];
  assert.deepEqual(await page.locator('.media-info li bdi').allTextContents(), names);
  await page.locator('.detail-tracks .choice-trigger').click();
  for (const title of names) {
    await page.getByRole('option').getByText(title, { exact: true }).waitFor();
  }
  const choices = await page.getByRole('option').allTextContents();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  assert.deepEqual(subtitleFetches, []);

  await openPanel(page, 'tracks');
  const subtitles = page.getByRole('group', { name: 'Subtitles' });
  await subtitles.getByRole('button', { expanded: false, name: /^Subtitle track/ }).click();
  assert.deepEqual(await page.getByRole('option').allTextContents(), choices.slice(1));
  await page.getByRole('option', { name: /Team North · SDH/ }).click();
  await page.waitForFunction(() => Array.from(document.querySelector('.surface video')?.textTracks ?? [])
    .some(track => track.mode === 'showing' && Array.from(track.activeCues ?? []).some(cue => cue.text === 'External SRT line')));
  assert.deepEqual(subtitleFetches, ['srt']);
  assert.deepEqual(fontRequests(), []);

  await chooseTrack(subtitles, /Team South · Restored translation/);
  let greenPixels = 0;
  const deadline = Date.now() + 10000;
  while (greenPixels < 20 && Date.now() < deadline) {
    const { data } = PNG.sync.read(await page.locator('.surface').screenshot());
    greenPixels = 0;
    for (let i = 0; i < data.length; i += 4) {
      if (data[i] < 60 && data[i + 1] > 180 && data[i + 2] < 60) greenPixels++;
    }
    if (greenPixels < 20) await new Promise(resolve => setTimeout(resolve, 120));
  }
  assert.ok(greenPixels >= 20, 'External ASS subtitle should render visible green glyphs over the black video');
  assert.deepEqual(subtitleFetches, ['srt', 'ass']);
  assert.deepEqual(fontRequests(), ['/media/System/Configuration/encoding', '/media/FallbackFont/Fonts', '/media' + editionPath, fontPath]);
  const activeFaces = () => page.evaluate(() => [...document.fonts].filter(font => font.family.includes('Caption'))
    .map(font => [font.status, font.weight]));
  assert.deepEqual(await activeFaces(), [['loaded', '700'], ['loaded', '400']]);

  await page.locator('.surface video').evaluate(video => { video.pause(); video.currentTime = 1; });
  const next = page.waitForRequest(request => request.url().includes('/Subtitles/6/') &&
    request.headers().range?.startsWith('bytes=1048576-'));
  const received = page.waitForResponse(response => response.url().includes('/Subtitles/6/') &&
    response.headers()['content-range']?.startsWith('bytes 1048576-'));
  try {
    await Promise.all([next, chooseTrack(subtitles, /Team East/)]);
    await page.locator('.bitmap-subtitles canvas').waitFor();
    const pixel = await page.locator('.bitmap-subtitles canvas').evaluate(canvas =>
      [...canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data]);
    assert.ok(pixel.every(value => value >= 220), 'A PGS rectangle must be visible while the second response is stalled');
    const painting = await page.locator('.bitmap-subtitles canvas').elementHandle();
    await chooseTrack(subtitles, /Team East/);
    assert.ok(await painting.evaluate(canvas => canvas.isConnected && !canvas.hidden));
    await painting.dispose();
    assert.equal(rangeHeaders.length, 2, 'Reselecting an active track must preserve its in-flight download');
  } finally { tail.resolve(); }
  assert.equal((await received).status(), 206);
  assert.deepEqual(rangeHeaders, ['bytes=0-1048575', 'bytes=1048576-' + (graphics.length - 1)]);
  assert.deepEqual(subtitleFetches, ['srt', 'ass', 'pgs']);
  assert.deepEqual(await activeFaces(), []);
  assert.equal(fontRequests().length, 4);
  await chooseTrack(subtitles, 'Off');
  await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
  await closePanel(page);
  await videoBack(page).click();
  const restart = page.getByRole('button', { name: /^(Start|Resume) playback$/ });
  try {
    await stopping.promise;
    assert.equal(await page.locator('.stage[aria-busy="true"]').count(), 1);
    assert.equal(await restart.count(), 0, 'No new session until the final track selection is acknowledged');
  } finally { allowStop.resolve(); }
  await restart.first().waitFor();
  const progress = requests.filter(({ url }) => url.pathname.endsWith('/Progress'));
  assert.ok(progress.some(({ body }) => body.SubtitleStreamIndex === 4));
  assert.ok(progress.some(({ body }) => body.SubtitleStreamIndex === 5));
  assert.ok(progress.some(({ body }) => body.SubtitleStreamIndex === 6));
  const stopped = requests.find(({ url }) => url.pathname.endsWith('/Stopped'));
  assert.equal(stopped.body.SubtitleStreamIndex, -1);
  // A different device selected a subtitle. The fresh playback decision wins
  // over the cached detail, without a local override or a second menu click.
  savedSubtitle = 4;
  await restart.first().click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await page.waitForFunction(() => Array.from(document.querySelector('.surface video')?.textTracks ?? [])
    .some(track => track.mode === 'showing' && Array.from(track.activeCues ?? []).some(cue => cue.text === 'External SRT line')));
  assert.equal((await resumedStart.promise).SubtitleStreamIndex, 4);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/Sessions/Playing')).length, 2);
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/PlaybackInfo')).at(-1).body.SubtitleStreamIndex, undefined);
  await videoBack(page).click();
  await restart.first().waitFor();
  await page.getByRole('button', { name: 'Back to movies', exact: true }).click();
  await librarySettings(page).click();
  await signOut(page);
  await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();
});

test('movie suggestions retry the source and navigate overlapping reasons without reloading the library', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = 'a'.repeat(32), library = 'b'.repeat(32);
  const movie = (key, Name) => ({ Id: key.repeat(32), Type: 'Movie', Name });
  const first = movie('c', 'West pier'), second = movie('d', 'East pier'), third = movie('e', 'Ferry home');
  const calls = [];
  const api = await listen(t, createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (pathname === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (pathname === '/Users/AuthenticateByName') return json({
      User: { Id: user, Name: 'Viewer' }, ServerId: 'film-server', AccessToken: 'movie-viewer' });
    if (!req.headers.authorization?.includes('Token="movie-viewer"')) return res.writeHead(401).end();
    if (pathname === '/Users/' + user || pathname === '/Users/Me') return json({ Id: user, Name: 'Viewer', Configuration: {} });
    if (pathname === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => ['homesection' + index, index ? 'none' : 'smalllibrarytiles'])) });
    if (pathname === '/UserViews') return json({ Items: [{ Id: library, Name: 'Cinema room', CollectionType: 'movies' }] });
    if (pathname === '/UserItems/Resume' && searchParams.get('ParentId') === library) return json({ Items: [{
      ...first, RunTimeTicks: 600000000, UserData: { PlaybackPositionTicks: 210000000 },
    }] });
    if (pathname.startsWith('/emby/') || pathname.endsWith('/Resume')) return json({ Items: [], TotalRecordCount: 0 });
    if (pathname === '/Items/Latest' && searchParams.get('ParentId') === library)
      return json([second, third, first]);
    if (pathname === '/Users/' + user + '/Items' && searchParams.get('ParentId') === library) {
      return json({ Items: [third], TotalRecordCount: 1 });
    }
    if (pathname === '/Movies/Recommendations') {
      calls.push(searchParams.get('ParentId'));
      if (calls.length === 1) return res.writeHead(503).end();
      const person = { CategoryId: 'same', BaselineItemName: 'Lee Kim' };
      return json([
        { ...person, RecommendationType: 'HasDirectorFromRecentlyPlayed', Items: [first, second] },
        { ...person, RecommendationType: 'HasActorFromRecentlyPlayed', Items: [second, first] },
        { RecommendationType: 'SimilarToRecentlyPlayed', BaselineItemName: 'Winter by the sea', Items: [third] },
      ]);
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { viewport: { width: 320, height: 480 } });
  const button = name => page.getByRole('button', { name, exact: true });
  const reasons = page.locator('.suggestion-groups');
  const cards = page.locator('.catalog-grid .card-link .card-caption > bdi');
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Viewer');
  await button('Sign in').click();
  await button('Cinema room').click();
  await cards.filter({ hasText: 'Ferry home' }).waitFor();
  const tab = name => page.locator('.catalog-navigation').getByRole('button', { name, exact: true });
  await tab('Suggestions').click();
  await button('Retry').click();
  await reasons.getByRole('button', { name: 'All', pressed: true }).waitFor();
  assert.deepEqual(await cards.allTextContents(), ['West pier', 'East pier', 'Ferry home']);
  await reasons.getByRole('button', { name: 'Continue watching', exact: true }).click();
  assert.deepEqual(await cards.allTextContents(), ['West pier']);
  await reasons.getByRole('button', { name: 'Recently added', exact: true }).click();
  assert.deepEqual(await cards.allTextContents(), ['East pier', 'Ferry home', 'West pier']);
  await button('Directed by Lee Kim').click();
  assert.deepEqual(await cards.allTextContents(), ['West pier', 'East pier']);
  await page.keyboard.press('ArrowRight');
  await button('Starring Lee Kim').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  assert.deepEqual(await cards.allTextContents(), ['East pier', 'West pier']);
  await button('Because you watched Winter by the sea').click();
  assert.deepEqual(await cards.allTextContents(), ['Ferry home']);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await reasons.getByRole('button', { name: 'All', exact: true }).click();
  assert.deepEqual(await cards.allTextContents(), ['West pier', 'East pier', 'Ferry home']);
  assert.deepEqual(calls, [library, library]);
  await tab('Movies').click();
  await reasons.waitFor({ state: 'hidden' });
  await cards.filter({ hasText: 'Ferry home' }).waitFor();
  assert.equal(await cards.count(), 1);
});

test('TV library filters switch between series and matching episodes, then restore the series grid', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = 'a'.repeat(32), library = 'b'.repeat(32), show = 'c'.repeat(32), calls = [];
  const menuReads = [];
  const api = await listen(t, createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (pathname === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (pathname === '/Users/AuthenticateByName') return json({
      User: { Id: user, Name: 'Viewer' }, ServerId: 'film-server', AccessToken: 'series-viewer' });
    if (!req.headers.authorization?.includes('Token="series-viewer"')) return res.writeHead(401).end();
    if (pathname === '/Users/' + user || pathname === '/Users/Me')
      return json({ Id: user, Name: 'Viewer', Configuration: { DisplayMissingEpisodes: true } });
    if (pathname === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => ['homesection' + index, index ? 'none' : 'smalllibrarytiles'])) });
    if (pathname === '/UserViews') return json({ Items: [{ Id: library, Name: 'Broadcasts', CollectionType: 'tvshows' }] });
    if (pathname === '/Items/Filters2') {
      const type = searchParams.get('IncludeItemTypes');
      menuReads.push(type);
      return json({ Genres: [], Years: [type === 'Episode' ? 2026 : 1997], Tags: [], OfficialRatings: [] });
    }
    if (pathname === '/Studios') {
      assert.equal(searchParams.get('IncludeItemTypes'), menuReads.at(-1));
      return json({ Items: [], TotalRecordCount: 0 });
    }
    if (pathname.startsWith('/emby/') || pathname.endsWith('/Resume')) return json({ Items: [], TotalRecordCount: 0 });
    if (pathname === '/Users/' + user + '/Items' && searchParams.get('ParentId') === library) {
      calls.push(searchParams);
      const item = searchParams.get('IncludeItemTypes') === 'Episode'
        ? { Id: 'd'.repeat(32), Type: 'Episode', Name: 'Polar night', SeriesId: show, ParentIndexNumber: 0, IndexNumber: 1 }
        : { Id: show, Type: 'Series', Name: searchParams.has('SeriesStatus') ? 'Finished show' : 'Northern lights' };
      return json({ Items: [item], TotalRecordCount: 1 });
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Viewer');
  await button('Sign in').click();
  await button('Broadcasts').click();
  const grid = page.locator('.catalog-grid');
  await grid.getByText('Northern lights', { exact: true }).waitFor();
  const choose = async (label, values) => {
    await button('Filters').click();
    const filters = page.getByRole('dialog', { name: 'Filters' });
    await filters.getByRole('button', { name: label + ' Any', exact: true }).click();
    const dialog = page.locator('.choice-panel[open]');
    for (const name of values) await dialog.getByRole('option', { name, exact: true }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await filters.getByRole('button', { name: 'Apply' }).click();
    await filters.waitFor({ state: 'hidden' });
  };
  await choose('Series status', ['Ended']);
  await grid.getByText('Finished show', { exact: true }).waitFor();
  assert.equal(calls.at(-1).get('SeriesStatus'), 'Ended');
  assert.equal(calls.at(-1).has('MaxPremiereDate'), false);
  await choose('Show matching episodes', ['Special episodes', 'Unaired episodes']);
  await grid.getByText(/Polar night/).first().waitFor();
  const query = calls.at(-1);
  assert.deepEqual(['IncludeItemTypes', 'ParentIndexNumber', 'IsUnaired', 'SeriesStatus', 'MaxPremiereDate'].map(key => query.get(key)),
    ['Episode', '0', 'true', null, null]);
  await page.locator('[data-condition="episodeFilters"]').click();
  await grid.getByText('Northern lights', { exact: true }).waitFor();
  assert.equal(calls.at(-1).get('IncludeItemTypes'), 'Series');
  const filters = page.getByRole('dialog', { name: 'Filters' });
  const select = async (label, current, choice) => {
    await filters.getByRole('button', { name: label + ' ' + current, exact: true }).click();
    await page.getByRole('listbox', { name: label }).getByRole('option', { name: choice, exact: true }).click();
  };
  const before = calls.length;
  await button('Filters').click();
  await select('Series view', 'TV shows', 'Episodes');
  await filters.getByRole('button', { name: 'Resolution Any' }).waitFor();
  await filters.getByRole('button', { name: 'Cancel' }).click();
  assert.ok(await button('Filters').evaluate(node => node.matches(':focus')));
  assert.equal(calls.length, before, 'a draft may load episode choices but must not change the grid');
  await button('Filters').click();
  await select('Series view', 'TV shows', 'Episodes');
  await select('Resolution', 'Any', '4K');
  await filters.getByRole('button', { name: 'Year Any', exact: true }).click();
  const years = page.locator('.choice-panel[open]');
  await years.getByRole('option', { name: '2026', exact: true }).click();
  assert.equal(await years.getByRole('option', { name: '1997', exact: true }).count(), 0);
  await years.getByRole('button', { name: 'Apply' }).click();
  await filters.getByRole('button', { name: 'Apply' }).click();
  await grid.getByText(/Polar night/).first().waitFor();
  assert.deepEqual(['IncludeItemTypes', 'ParentIndexNumber', 'IsUnaired', 'SeriesStatus', 'Is4K', 'Years'].map(key => calls.at(-1).get(key)),
    ['Episode', null, null, null, 'true', '2026']);
  assert.deepEqual(menuReads, ['Series', 'Episode']);
  await page.locator('[data-condition="allEpisodes"]').click();
  await grid.getByText('Northern lights', { exact: true }).waitFor();
  assert.deepEqual(['IncludeItemTypes', 'Is4K', 'Years'].map(key => calls.at(-1).get(key)), ['Series', null, null]);
  assert.equal(await page.locator('[data-condition]').count(), 0);
});

for (const fromPlaylist of [false, true]) test(fromPlaylist
  ? 'video playlists play repeated episodes in saved order and stop before the series can take over'
  : 'browses TV shows, seasons, episodes and next up and plays through to the next episode', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-shows-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const encodeEpisode = (name, frequency) => {
    const file = join(directory, name);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=4',
      '-f', 'lavfi', '-i', `sine=frequency=${frequency}:sample_rate=48000`, '-t', '10',
      '-c:v', 'libvpx', '-c:a', 'libopus', '-threads', '1', '-g', '4', file]);
    return readFile(file);
  };
  const [ep1Bytes, ep2Bytes] = await Promise.all([encodeEpisode('ep1.webm', 480), encodeEpisode('ep2.webm', 960)]);
  const longOverview = 'The surprise arrival. ' + 'The crew returns to the station. '.repeat(24) + 'End of synopsis.';
  const user = 'a'.repeat(32), token = 'b'.repeat(32);
  const seriesId = '1'.repeat(32), s1Id = '2'.repeat(32), s2Id = '3'.repeat(32), ep1Id = '4'.repeat(32), ep2Id = '5'.repeat(32), ep3Id = '6'.repeat(32);
  const playlist = { Id: 'c'.repeat(32), Type: 'Playlist', Name: 'Screening order', IsFolder: true, Etag: 'festival-2026' };
  const screeningOrder = [ep2Id, ep1Id, ep1Id, ep3Id, ep2Id];
  let reportAttempts = 0;
  const reportStarted = Promise.withResolvers(), reportClosed = Promise.withResolvers();
  const finalStop = Promise.withResolvers(), refreshing = Promise.withResolvers();
  const releaseStop = Promise.withResolvers(), releaseViews = Promise.withResolvers();
  t.after(() => { releaseStop.resolve(); releaseViews.resolve(); });
  let interruptRefresh = false;
  let playlistChanged = false;
  const personId = '7'.repeat(32), filmId = '8'.repeat(32);
  const genreId = '9'.repeat(32), studioId = 'b'.repeat(32);
  let creditKinds = ['Movie', 'Series', 'Episode'];
  const saved = new Map([[ep1Id, 0], [ep2Id, 40000000], [ep3Id, 0]]);
  const requests = [];
  let sessions = 0, holdPlayback;
  let episodeRetry, pendingSeason, seasonPlayed = true;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, body });
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    const streamMatch = /^\/media\/Videos\/([^/]+)\/stream$/.exec(url.pathname);
    if (streamMatch && url.searchParams.get('ApiKey') === token) {
      const media = streamMatch[1] === ep2Id ? ep2Bytes : ep1Bytes;
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || media.length - 1), media.length - 1);
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${media.length}`);
      res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 })
        .end(req.method === 'HEAD' ? undefined : media.subarray(start, end + 1));
      return;
    }
    if (url.pathname === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      json(200, { User: { Id: user, Name: 'Series viewer', Policy: { SyncPlayAccess: 'CreateAndJoinGroups' } },
        AccessToken: token, ServerId: 'film-server' });
      return;
    }
    if (url.pathname === '/media/emby/Shows/Missing') {
      if (++reportAttempts === 1) {
        res.once('close', () => reportClosed.resolve(res.writableFinished));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"Items":[');
        reportStarted.resolve();
        return;
      }
      if (reportAttempts === 2) return json(503, {});
      const start = Number(url.searchParams.get('StartIndex'));
      const next = url.searchParams.get('IncludeUnaired') === 'true';
      const gap = { ParentIndexNumber: 1, IndexNumber: 4, Name: 'The lost shuttle', Overview: 'The voyage continues.' };
      return json(200, { Items: start ? [{ ...gap, IndexNumber: 5, Name: 'The return journey' }] : [gap],
        TotalRecordCount: next ? 2 : 1 });
    }
    if (url.pathname === '/media/Items/' + ep1Id + '/Images/Backdrop/0') return res.writeHead(404).end();
    if (url.pathname.endsWith('/Images/Backdrop/0') || url.pathname === '/media/Items/' + ep1Id + '/Images/Primary') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="90"><rect width="160" height="90" fill="teal"/></svg>');
      return;
    }
    if (url.pathname === '/media/Items/' + s2Id + '/Images/Primary') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="120"><rect width="80" height="120" fill="teal"/></svg>');
      return;
    }
    if (url.pathname === '/media/Items/' + seriesId + '/Images/Logo') {
      res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="160" height="32"><text x="0" y="24" font-family="sans-serif" font-size="24" fill="white">STARLIGHT</text></svg>');
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (fromPlaylist) {
      if (url.pathname === '/media/Sessions' && url.searchParams.get('controllableByUserId') === user) {
        return json(200, [{ Id: 'lounge', DeviceName: 'Lounge screen', DeviceId: 'lounge-player', Client: 'Projector',
          ServerId: 'film-server', UserId: user, SupportsRemoteControl: true, IsActive: true, PlayableMediaTypes: ['Video'] }]);
      }
      if (url.pathname === '/media/Sessions/lounge/Playing' && req.method === 'POST') return res.writeHead(204).end();
      if (url.pathname === '/media/Users/' + user) return json(200, { Id: user, Configuration: { EnableNextEpisodeAutoPlay: true } });
      if (url.pathname === '/media/UserViews' && interruptRefresh) {
        refreshing.resolve();
        await releaseViews.promise;
        return json(503, {});
      }
      if (url.pathname === '/media/UserViews') return json(200, { Items: [{ Id: 'd'.repeat(32), Name: 'Drama', CollectionType: 'tvshows' }] });
      if (url.pathname === '/media/DisplayPreferences/usersettings') return json(200, { CustomPrefs: Object.fromEntries(
        Array.from({ length: 10 }, (_, index) => ['homesection' + index, index ? 'none' : 'resume'])) });
      if (url.pathname.endsWith('/Items/Resume')) return json(200, { Items: [], TotalRecordCount: 0 });
      if (url.pathname === '/media/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Playlist')
        return json(200, { Items: [playlist], TotalRecordCount: 1 });
      if (url.pathname === '/media/Users/' + user + '/Items/' + playlist.Id) return json(200, playlist);
      if (url.pathname === '/media/Playlists/' + playlist.Id + '/Users/' + user) return json(200, { UserId: user, CanEdit: false });
      if (url.pathname === '/media/emby/Playlists/' + playlist.Id + '/Items') {
        const Items = (playlistChanged ? screeningOrder.toReversed() : screeningOrder).map((Id, index) => ({
          Id, PlaylistItemId: 'p' + String(index).padStart(32, '0'), SeriesId: seriesId, SeriesName: 'Starlight', Type: 'Episode', RunTimeTicks: 100000000,
          Name: Id === ep2Id ? 'Drift' : Id === ep1Id ? 'Launch' : 'Orbit',
        }));
        return json(200, { Items, TotalRecordCount: Items.length });
      }
    }
    if (url.pathname === '/media/Users/' + user + '/Items') {
      if (url.searchParams.get('GenreIds') === genreId || url.searchParams.get('Genres') === 'Space & Time') {
        const type = url.searchParams.get('IncludeItemTypes');
        const works = type === 'Series' ? [{ Id: seriesId, Type: type, Name: 'Genre series' }] :
          Array.from({ length: url.searchParams.has('Genres') ? 3 : 7 }, (_, index) =>
            ({ Id: (120 + index).toString().padStart(32, '0'), Type: type, Name: 'Film ' + index }));
        json(200, { Items: works, TotalRecordCount: works.length });
      } else if (url.searchParams.get('StudioIds') === studioId || url.searchParams.get('Studios') === 'A & B') {
        const works = url.searchParams.get('IncludeItemTypes') === 'Movie' ? [{ Id: filmId, Type: 'Movie', Name: 'Studio film' }] : [];
        json(200, { Items: works, TotalRecordCount: works.length });
      } else if (url.searchParams.get('PersonIds') === personId) {
        const type = url.searchParams.get('IncludeItemTypes');
        const works = !creditKinds.includes(type) ? [] : type === 'Series' ? [{ Id: seriesId, Type: 'Series', Name: 'Starlight', ProductionYear: 2026 },
          ...Array.from({ length: 6 }, (_, index) => ({ Id: (100 + index).toString().padStart(32, '0'), Type: 'Series', Name: 'Other ' + index }))]
          : type === 'Movie' ? [{ Id: filmId, Type: 'Movie', Name: 'Moonlight', ProductionYear: 2025 }]
          : type === 'Episode' && url.searchParams.get('ParentId') === seriesId ?
            [{ Id: ep2Id, Type: 'Episode', Name: 'Drift', SeriesId: seriesId, ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 100000000 }] : [];
        json(200, { Items: works, TotalRecordCount: works.length });
      } else if (url.searchParams.get('IncludeItemTypes') === 'Series') {
        json(200, { Items: [{ Id: seriesId, Type: 'Series', Name: 'Starlight', ProductionYear: 2026 }], TotalRecordCount: 1, StartIndex: 0 });
      } else json(200, { Items: [], TotalRecordCount: 0, StartIndex: 0 });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + personId) {
      json(200, { Id: personId, Type: 'Person', Name: 'Taylor', Overview: 'Voice actor.' });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + seriesId) {
      json(200, { Id: seriesId, Type: 'Series', Name: 'Starlight', ProductionYear: 2026, Overview: 'Orbital chronicle.',
        BackdropImageTags: ['series-art'],
        Genres: ['Adventure', 'Space & Time'], GenreItems: [{ Id: genreId, Name: 'Adventure' }],
        Studios: [{ Id: studioId, Name: 'Blue Planet' }, 'A & B', { Name: 'Blue Planet' }],
        People: [{ Id: personId, Type: 'Actor', Name: 'Taylor', Role: 'Guide' },
          ...Array.from({ length: 5 }, (_, i) => ({ Id: String(i + 1).repeat(32), Type: 'Actor', Name: 'Cast ' + i }))] });
    } else if (url.pathname === '/media/Users/' + user + '/PlayedItems/' + s2Id) {
      seasonPlayed = req.method === 'POST';
      json(200, { ItemId: s2Id, Played: seasonPlayed });
    } else if (url.pathname === '/media/Shows/' + seriesId + '/Seasons') {
      json(200, { Items: [
        { Id: s1Id, Type: 'Season', Name: 'Season 1', IndexNumber: 1, BackdropImageTags: ['season-art'], UserData: { UnplayedItemCount: 1 } },
        { Id: s2Id, Type: 'Season', Name: '第 2 季（Orbit）', IndexNumber: 2, ChildCount: 1, ProductionYear: 2026, Overview: 'New orbit.',
          ImageTags: { Primary: 'c'.repeat(32) }, UserData: { Played: seasonPlayed, UnplayedItemCount: seasonPlayed ? 0 : 1 } },
      ] });
    } else if (url.pathname === '/media/Shows/' + seriesId + '/Episodes') {
      const season = url.searchParams.get('SeasonId');
      if (pendingSeason && season === s1Id) {
        const request = pendingSeason;
        pendingSeason = undefined;
        res.once('close', () => request.closed.resolve(res.writableFinished));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"Items":[');
        request.started.resolve();
        return;
      }
      if (episodeRetry && season === s1Id) {
        if (++episodeRetry.reads === 1) return json(503, {});
        await episodeRetry.promise;
      }
      json(200, { Items: season === s2Id ? [
        { Id: ep3Id, Type: 'Episode', Name: 'Orbit', SeriesId: seriesId, SeriesName: 'Starlight', SeasonId: s2Id,
          ParentIndexNumber: 2, IndexNumber: 1, Overview: longOverview, RunTimeTicks: 100000000, UserData: { Played: seasonPlayed, PlaybackPositionTicks: saved.get(ep3Id) } },
      ] : [
        { Id: ep1Id, Type: 'Episode', Name: 'Launch', SeriesId: seriesId, SeriesName: 'Starlight', SeasonId: s1Id,
          ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, RunTimeTicks: 100000000, UserData: { Played: true, PlaybackPositionTicks: saved.get(ep1Id) } },
        { Id: ep2Id, Type: 'Episode', Name: 'Drift', SeriesId: seriesId, SeriesName: 'Starlight', SeasonId: s1Id,
          ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 100000000, UserData: { PlaybackPositionTicks: saved.get(ep2Id) } },
      ] });
    } else if (url.pathname === '/media/Shows/NextUp') {
      json(200, { Items: [
        { Id: ep2Id, Type: 'Episode', Name: 'Drift', SeriesId: seriesId, SeriesName: 'Starlight', SeasonId: s1Id,
          ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 100000000, UserData: { PlaybackPositionTicks: saved.get(ep2Id) } },
      ], TotalRecordCount: 1 });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + ep1Id) {
      json(200, { Id: ep1Id, Type: 'Episode', Name: 'Launch', SeriesId: seriesId, SeriesName: 'Starlight',
        ImageTags: { Primary: 'launch-still' }, SeriesPrimaryImageTag: 'series-poster',
        MediaSources: [{ Id: ep1Id, MediaStreams: [
          { Type: 'Audio', Index: 1, Codec: 'opus', Language: 'jpn', IsDefault: true },
          { Type: 'Subtitle', Index: 2, Codec: 'srt', Language: 'eng' },
        ] }],
        ParentLogoItemId: seriesId, ParentLogoImageTag: 'show-logo', BackdropImageTags: ['missing-art'],
        ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, Overview: 'Double premiere.', RunTimeTicks: 100000000,
        UserData: { PlaybackPositionTicks: saved.get(ep1Id) } });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + ep2Id) {
      json(200, { Id: ep2Id, Type: 'Episode', Name: 'Drift', SeriesId: seriesId, SeriesName: 'Starlight',
        ParentIndexNumber: 1, IndexNumber: 3, Overview: 'Mid-season.', RunTimeTicks: 100000000,
        UserData: { PlaybackPositionTicks: saved.get(ep2Id) } });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + ep3Id) {
      json(200, { Id: ep3Id, Type: 'Episode', Name: 'Orbit', SeriesId: seriesId, SeriesName: 'Starlight',
        BackdropImageTags: ['episode-art'],
        ParentIndexNumber: 2, IndexNumber: 1, Overview: longOverview, RunTimeTicks: 100000000 });
    } else if (/^\/media\/Items\/[^/]+\/PlaybackInfo$/.test(url.pathname)) {
      const id = url.pathname.split('/')[3];
      if (holdPlayback) await holdPlayback;
      json(200, { PlaySessionId: String(++sessions).padStart(32, 'e'), MediaSources: [{
        Id: id, Container: 'webm', SupportsDirectPlay: true,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'vp8' }, { Type: 'Audio', Index: 1, Codec: 'opus', IsDefault: true }],
      }] });
    } else if (url.pathname.startsWith('/media/Sessions/Playing')) {
      if (url.pathname.endsWith('/Stopped')) {
        saved.set(body.ItemId, body.PositionTicks);
        if (fromPlaylist && body.ItemId === ep2Id) {
          finalStop.resolve();
          await releaseStop.promise;
          interruptRefresh = true;
        }
      }
      res.writeHead(204).end();
    } else if (url.pathname === '/media/Sessions/Logout') res.writeHead(204).end();
    else json(404, {});
  }));

  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { hasTouch: true });
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Username').fill('Series viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  if (fromPlaylist) {
    const button = name => page.getByRole('button', { name, exact: true });
    const event = (id, suffix = '') => page.waitForResponse(response => {
      const request = response.request();
      return new URL(response.url()).pathname === '/media/Sessions/Playing' + suffix &&
        request.method() === 'POST' && request.postDataJSON().ItemId === id;
    }, { timeout: 25000 });
    const next = page.locator('.transport-row').getByRole('button', { name: 'Next video in playlist' });
    await button('Your playlists').click();
    await button(playlist.Name).click();
    const occurrence = page.locator('.media-list [data-member="2"]');
    await occurrence.getByRole('button', { name: 'Play on another device' }).click();
    const picker = page.locator('.playback-devices');
    const cast = picker.getByRole('button', { name: 'Play from here' });
    await cast.waitFor();
    const sent = () => requests.filter(row => row.url.pathname === '/media/Sessions/lounge/Playing');
    playlistChanged = true;
    await cast.click();
    await picker.getByText(/The playlist has changed/).waitFor();
    assert.equal(sent().length, 0);
    playlistChanged = false;
    await cast.click();
    await picker.getByText('Request sent to Lounge screen.').waitFor();
    assert.equal(sent().length, 1);
    const query = sent()[0].url.searchParams;
    assert.equal(query.get('playCommand'), 'PlayNow');
    assert.equal(query.get('itemIds'), screeningOrder.join(','));
    assert.equal(query.get('startIndex'), '2');
    assert.equal(query.get('startPositionTicks'), '0');
    assert.equal(requests.filter(row => row.url.pathname.endsWith('/PlaybackInfo')).length, 0);
    await page.keyboard.press('Escape');
    await picker.waitFor({ state: 'hidden' });
    const selected = page.locator('.media-list [data-member="1"]');
    await Promise.all([event(ep1Id), selected.getByRole('button', { name: 'Play from here' }).click()]);
    await button('Pause').waitFor();
    await outputTone(page, 480);
    await Promise.all([event(ep1Id, '/Stopped'), event(ep1Id), next.tap()]);
    await button('Pause').waitFor();
    await outputTone(page, 480);
    await Promise.all([event(ep1Id, '/Stopped'), event(ep3Id)]);
    await page.locator('.osd-title').filter({ hasText: 'Orbit' }).waitFor();
    assert.equal(await button('Next episode').count(), 0);
    await Promise.all([event(ep3Id, '/Stopped'), event(ep2Id), next.tap()]);
    await button('Pause').waitFor();
    await outputTone(page, 960);
    assert.equal(await next.count(), 0);
    const stopped = event(ep2Id, '/Stopped');
    await finalStop.promise;
    await page.locator('.detail-sheet[aria-busy=true] .detail-back:disabled').waitFor();
    releaseStop.resolve();
    await Promise.all([stopped, refreshing.promise]);
    await page.locator('.detail-title h1').filter({ hasText: 'Drift' }).waitFor();
    const starts = requests.filter(row => row.url.pathname === '/media/Sessions/Playing').map(row => row.body);
    const stops = requests.filter(row => row.url.pathname === '/media/Sessions/Playing/Stopped').map(row => row.body);
    assert.deepEqual(starts.map(body => body.ItemId), [ep1Id, ep1Id, ep3Id, ep2Id]);
    assert.equal(new Set(starts.map(body => body.PlaySessionId)).size, 4);
    assert.deepEqual(stops.map(body => body.PlaySessionId), starts.map(body => body.PlaySessionId));
    assert.equal(requests.filter(row => row.url.pathname.endsWith('/PlaybackInfo')).length, 4);
    const reads = () => requests.filter(row => row.url.pathname.endsWith('/Playlists/' + playlist.Id + '/Items')).length;
    const previous = reads();
    await page.locator('.detail-back').click();
    const panel = page.locator('.media-list-detail');
    await panel.getByRole('status').waitFor();
    assert.equal(reads(), previous);
    releaseViews.resolve();
    await panel.getByRole('alert').locator('button:focus').waitFor();
    assert.equal(reads(), previous);
    interruptRefresh = false;
    await page.keyboard.press('Enter');
    await selected.locator('.member:focus').waitFor();
    assert.equal(reads(), previous + 1);
    await selected.locator('.member').press('Enter');
    await page.locator('.detail-title h1').filter({ hasText: 'Launch' }).waitFor();
    await page.locator('.detail-back').click();
    await selected.locator('.member:focus').waitFor();
    assert.equal(reads(), previous + 2);
    assert.equal(requests.filter(row => row.url.pathname.endsWith('/PlaybackInfo')).length, 4);
    return;
  }
  await page.getByRole('button', { name: 'TV shows' }).click();
  const showCard = page.getByRole('button', { name: 'Starlight 2026', exact: true });
  const cardMenu = page.locator('.card-menu[open]');
  await showCard.press('Shift+F10');
  await cardMenu.getByRole('button', { name: 'Mark as played' }).waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await showCard.evaluate(button => button === document.activeElement));
  await showCard.click();
  assert.equal(requests.find(({ url }) => url.pathname === '/media/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Series')?.url.searchParams.get('Limit'), '40');
  await page.getByText('Orbital chronicle.').waitFor();
  assert.equal(await page.locator('select').count(), 0);
  const detailSheet = await page.locator('.detail-sheet[open]').elementHandle();
  const seasonGrid = page.locator('.season-grid');
  const seasonTwo = seasonGrid.getByRole('button', { name: /Season 2/ });
  assert.equal(await page.locator('.episode-list').count(), 0);
  assert.equal(requests.some(({ url }) => url.pathname.endsWith('/Episodes')), false);
  const missing = page.locator('.missing-episodes');
  const report = name => missing.getByRole('button', { name, exact: true });
  assert.equal(reportAttempts, 0);
  const waitForEpisodeRead = promise => Promise.race([promise, new Promise((_, reject) => AbortSignal.timeout(10000)
    .addEventListener('abort', () => reject(Error('Episode cancellation timeout'))))]);
  await report('Missing episodes').press('Enter');
  await waitForEpisodeRead(reportStarted.promise);
  await missing.locator('[aria-busy=true]').waitFor();
  await report('Missing episodes').press('Enter');
  assert.equal(await waitForEpisodeRead(reportClosed.promise), false);
  assert.equal(await missing.getByRole('alert').count(), 0);
  await report('Missing episodes').press('Enter');
  await report('Retry').click();
  await missing.getByText('The voyage continues.').waitFor();
  assert.equal(await missing.locator('li button:visible').count(), 0);
  await report('Include unaired episodes').press('Space');
  await report('Next').click();
  await missing.getByText(/The return journey/).waitFor();
  const lastReport = requests.filter(row => row.url.pathname.endsWith('/Shows/Missing')).at(-1).url;
  assert.equal(lastReport.searchParams.get('ParentId'), seriesId);
  assert.equal(lastReport.searchParams.get('UserId'), user);
  assert.equal(lastReport.searchParams.get('StartIndex'), '1');
  await report('Previous').click();
  await missing.getByText(/The lost shuttle/).waitFor();
  await report('Missing episodes').click();
  assert.equal(await missing.locator('li').count(), 0);
  assert.equal(requests.some(({ url }) => url.pathname.endsWith('/Episodes')), false);
  assert.ok(await seasonTwo.getByText('New orbit.').isVisible());
  assert.ok(await seasonTwo.evaluate(card => card.querySelector('.season-label').getBoundingClientRect().left >
    card.querySelector('.season-art').getBoundingClientRect().right));
  const terms = page.locator('.detail-summary .detail-credits');
  assert.deepEqual(await terms.locator('.detail-genres button').allTextContents(), ['Adventure', 'Space & Time']);
  assert.deepEqual(await terms.locator('.detail-studios button').allTextContents(), ['Blue Planet', 'A & B']);
  assert.ok(await terms.evaluate(node => node.getBoundingClientRect().top >=
    node.parentElement.querySelector('.detail-synopsis').getBoundingClientRect().bottom));
  const initialViewport = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 740 });
  const castTrack = page.locator('.cast .rail-track[data-feather=end]');
  await castTrack.locator('.cast-avatar').last().waitFor();
  assert.ok(await castTrack.evaluate(track => track.scrollWidth > track.clientWidth && track.scrollLeft === 0));
  assert.ok(await terms.evaluate(node => {
    const buttons = Array.from(node.querySelectorAll('button'), button => button.getBoundingClientRect());
    return buttons.every((box, i) => box.height >= 44 && box.left >= 0 && box.right <= innerWidth &&
      buttons.slice(i + 1).every(other => box.right <= other.left || box.bottom <= other.top));
  }));
  await page.setViewportSize(initialViewport);
  for (const name of ['Adventure', 'Space & Time', 'Blue Planet', 'A & B']) {
    const button = terms.getByRole('button', { name, exact: true });
    assert.notEqual(await button.evaluate(node => getComputedStyle(node).backgroundColor), 'rgba(0, 0, 0, 0)');
    await button.click();
    const modal = page.getByRole('dialog', { name, exact: true });
    const category = modal.locator('.credit-all:visible');
    const studio = name === 'Blue Planet' || name === 'A & B';
    const back = modal.getByRole('button', { name: 'Back' });
    await modal.getByText(studio ? 'Studio film' : 'Genre series').waitFor();
    await modal.locator('[role=status]:visible').first().waitFor({ state: 'hidden' });
    assert.deepEqual(await category.evaluateAll(buttons => buttons.map(item => item.firstChild.textContent)),
      name === 'Adventure' ? ['Movies'] : []);
    assert.equal(await modal.locator('.card-link:visible').count(), studio ? 1 : name === 'Adventure' ? 7 : 4);
    if (name === 'Adventure') {
      await category.click();
      await modal.getByText('Film 6').waitFor();
      const cards = modal.locator('.credit-grid:not([data-preview]) .card-link');
      assert.equal(await cards.count(), 7);
      await cards.first().press('End');
      for (const viewport of [{ width: 480, height: 320 }, { width: 375, height: 780 }]) {
        await page.setViewportSize(viewport);
        await page.waitForFunction(() => {
          const dialog = document.querySelector('.term-modal'), focused = document.activeElement;
          if (!dialog || focused !== [...dialog.querySelectorAll('.credit-grid:not([data-preview]) .card-link')].at(-1)) return false;
          const bounds = focused.getBoundingClientRect();
          return bounds.top > dialog.querySelector('header').getBoundingClientRect().bottom &&
            bounds.bottom < dialog.getBoundingClientRect().bottom && dialog.scrollWidth <= dialog.clientWidth;
        });
      }
      await page.setViewportSize(initialViewport);
      await back.click();
      assert.ok(await category.evaluate(node => node === document.activeElement));
    } else if (!studio) {
      await page.setViewportSize({ width: 320, height: 568 });
      await category.waitFor();
      const preview = modal.locator('.credit-grid[data-preview]').first().locator('.card-link');
      assert.equal(await preview.count(), 2);
      const width = (await preview.first().boundingBox()).width;
      await category.click();
      const all = modal.locator('.credit-grid:not([data-preview]) .card-link');
      assert.equal(await all.count(), 3);
      assert.equal((await all.first().boundingBox()).width, width);
      await page.setViewportSize(initialViewport);
      await back.click();
      await category.waitFor({ state: 'hidden' });
      assert.ok(await preview.first().evaluate(node => node === document.activeElement));
    }
    await back.click();
    assert.ok(await button.evaluate(node => node === document.activeElement));
  }
  await page.locator('.cast button').filter({ hasText: 'Taylor' }).click();
  const actor = page.locator('.person-modal');
  await actor.getByText('Voice actor.').waitFor();
  const categories = actor.locator('.credit-all:visible');
  await categories.waitFor();
  await actor.getByText('Moonlight').waitFor();
  assert.deepEqual(await categories.evaluateAll(buttons => buttons.map(button => button.firstChild.textContent)), ['TV shows']);
  const actorBack = actor.getByRole('button', { name: 'Back', exact: true });
  assert.equal(await actor.getByRole('button', { name: 'Close' }).count(), 0);
  assert.equal(await actor.locator('.credit-grid[data-preview] .card-link:visible').count(), 7);
  await categories.click();
  assert.equal(await actor.locator('.credit-grid:not([data-preview]) .card-link').count(), 7);
  const credit = actor.getByRole('button', { name: /Starlight/ });
  await credit.click();
  const episodeCredit = actor.getByRole('button', { name: 'E3 Drift 0:10', exact: true });
  await episodeCredit.waitFor();
  assert.equal(await actor.locator('.episode-link').count(), 1);
  assert.equal(await episodeCredit.locator('.episode-image').innerText(), '0:10');
  assert.equal(await episodeCredit.locator('.episode-body strong').innerText(), 'E3 Drift');
  assert.ok(await actor.getByRole('button', { name: /View full series/ }).isVisible());
  await episodeCredit.click();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E3$/ }).waitFor();
  assert.equal(await page.locator('.detail-back').getAttribute('aria-label'), 'Back');
  await page.keyboard.press('Escape');
  await episodeCredit.waitFor();
  assert.ok(await episodeCredit.evaluate(button => button === document.activeElement));
  await episodeCredit.click();
  await page.locator('.detail-next').click();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E1$/ }).waitFor();
  await page.locator('.detail-back').click();
  await episodeCredit.waitFor();
  assert.ok(await episodeCredit.evaluate(button => button === document.activeElement));
  await actorBack.click();
  await credit.waitFor();
  assert.ok(await credit.evaluate(button => button === document.activeElement));
  await page.keyboard.press('Escape');
  assert.ok(await actor.getByText('Moonlight').isVisible());
  await actorBack.click();
  await actor.waitFor({ state: 'detached' });
  for (const [kinds, labels] of [[['Series'], ['TV shows']], [['Movie'], []], [[], []]]) {
    creditKinds = kinds;
    await page.locator('.cast button').filter({ hasText: 'Taylor' }).click();
    await actor.getByText('Voice actor.').waitFor();
    await actor.locator('[role=status]').waitFor({ state: 'hidden' });
    assert.deepEqual(await categories.evaluateAll(buttons => buttons.map(button => button.firstChild.textContent)), labels);
    if (!kinds.length) assert.equal(await actor.locator('.filmography').count(), 0);
    else assert.ok(await actor.getByText(kinds[0] === 'Movie' ? 'Moonlight' : 'Starlight', { exact: true }).isVisible());
    await actorBack.click();
  }
  // The cast list above can scroll the show. Compare the same scroll position on all three levels.
  await page.locator('.detail-scroll').evaluate(scroller => { scroller.scrollTop = 0; });
  // The gutter-spanning backdrop follows the scroller when the browser dispatches its scroll event.
  await page.waitForFunction(() => {
    const sheet = document.querySelector('.detail-sheet');
    const art = sheet?.querySelector('.detail-backdrop');
    return art && Math.abs(art.getBoundingClientRect().top - sheet.getBoundingClientRect().top - sheet.clientTop) < 1;
  });
  const seriesArt = await page.locator('.detail-backdrop').elementHandle();
  const artBounds = await seriesArt.boundingBox();
  assert.ok(await seriesArt.evaluate(image => {
    const art = image.getBoundingClientRect();
    const sheet = image.closest('.detail-sheet');
    const left = sheet.getBoundingClientRect().left + sheet.clientLeft;
    return Math.abs(art.left - left) < 1 && Math.abs(art.right - left - sheet.clientWidth) < 1;
  }), 'The backdrop spans the entire sheet, including the reserved scrollbar gutter');
  await seasonTwo.click();
  await page.getByRole('heading', { name: 'Season 2' }).waitFor();
  assert.equal(await seasonGrid.count(), 0);
  assert.equal(await page.locator('.detail-season-picker').innerText(), 'Starlight');
  assert.ok(!(await page.locator('.season-heading').innerText()).includes('Starlight'));
  const backdrop = tag => page.waitForFunction(tag => {
    const image = document.querySelector('.detail-backdrop');
    return image?.naturalWidth && new URL(image.src).searchParams.get('tag') === tag;
  }, tag);
  await backdrop('series-art');
  assert.deepEqual(await seriesArt.boundingBox(), artBounds, 'Inherited season artwork stays mounted and fixed');
  const hidePlayed = page.getByRole('button', { name: 'Hide played', exact: true });
  assert.equal(await hidePlayed.getAttribute('aria-pressed'), 'false');
  await hidePlayed.click();
  await page.getByText('All episodes in this season have been played.').waitFor();
  assert.equal(await page.locator('.episode-link').count(), 0);
  const markSeason = played => page.getByRole('button', { name: 'Season 2 · Mark as ' + (played ? 'played' : 'unplayed'), exact: true });
  assert.equal(await markSeason(false).getAttribute('aria-pressed'), 'true');
  await markSeason(false).click();
  await markSeason(true).waitFor();
  await page.locator('.episode-link').waitFor();
  assert.equal(await hidePlayed.getAttribute('aria-pressed'), 'true');
  await markSeason(true).click();
  await page.getByText('All episodes in this season have been played.').waitFor();
  assert.deepEqual(requests.filter(row => row.url.pathname.includes('/PlayedItems/')).map(row => [row.method, row.url.pathname]),
    ['DELETE', 'POST'].map(method => [method, '/media/Users/' + user + '/PlayedItems/' + s2Id]));
  await hidePlayed.click();
  assert.equal(await page.getByText('Orbital chronicle.').count(), 0);
  await page.getByRole('button', { name: 'E1 Orbit 0:10', exact: true }).waitFor();
  const synopsis = page.locator('.episode-synopsis');
  await synopsis.waitFor();
  assert.equal(await synopsis.evaluate(node => getComputedStyle(node).filter), 'none');
  await synopsis.click();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E1$/ }).waitFor();
  await backdrop('episode-art');
  assert.deepEqual(await page.locator('.detail-backdrop').boundingBox(), artBounds, 'New artwork uses the same crop');
  await page.keyboard.press('Escape');
  await synopsis.waitFor();
  assert.equal(await synopsis.evaluate(node => getComputedStyle(node).filter), 'none');
  await page.keyboard.press('Escape');
  await seasonTwo.waitFor();
  assert.ok(await seasonTwo.evaluate(button => button === document.activeElement));
  await seasonGrid.getByRole('button', { name: /Season 1/ }).click();
  await backdrop('season-art');
  assert.deepEqual(await page.locator('.detail-backdrop').boundingBox(), artBounds);
  const playedRow = page.locator('.detail-episode[data-played]');
  assert.equal(await playedRow.locator('.episode-body svg').count(), 1);
  assert.notEqual(await playedRow.evaluate(row => getComputedStyle(row).backgroundColor),
    await page.locator('.detail-episode:not([data-played])').evaluate(row => getComputedStyle(row).backgroundColor));
  await hidePlayed.click();
  assert.equal(await page.locator('.detail-episode').count(), 1);
  assert.equal(await playedRow.count(), 0);
  await page.locator('.detail-back').click();
  await seasonGrid.getByRole('button', { name: /Season 1/ }).click();
  assert.equal(await hidePlayed.getAttribute('aria-pressed'), 'false');
  const partial = page.getByRole('button', { name: 'E3 Drift 0:10', exact: true });
  assert.ok(await partial.evaluate(button => {
    const row = button.closest('.detail-episode');
    const pixel = document.createElement('canvas').getContext('2d');
    pixel.fillStyle = getComputedStyle(row).backgroundColor;
    pixel.fillRect(0, 0, 1, 1);
    const alpha = pixel.getImageData(0, 0, 1, 1).data[3];
    return alpha > 0 && alpha < 128;
  }), 'Unplayed rows mute the backdrop with a translucent sheet surface');
  assert.equal(await partial.locator('.episode-image').innerText(), '0:10');
  assert.equal(await partial.locator('.episode-body strong').innerText(), 'E3 Drift');
  assert.equal(await playedRow.locator('.episode-body strong').innerText(), 'E1–2 Launch');
  assert.equal(await partial.locator('.card-progress').evaluate(node => node.style.width), '40%');
  await page.getByRole('button', { name: 'E1–2 Launch 0:10', exact: true }).click();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E1–2$/ }).waitFor();
  await backdrop('season-art');
  await page.waitForFunction(() => {
    const still = document.querySelector('.detail-poster');
    return still?.naturalWidth && new URL(still.src).searchParams.get('tag') === 'launch-still';
  });
  for (const width of [initialViewport.width, 900, 899, 828, 713, 640]) {
    await page.setViewportSize({ width, height: 641 });
    assert.ok(await page.locator('.detail-summary').evaluate(summary => {
      const image = summary.querySelector('.detail-poster');
      const art = image.getBoundingClientRect();
      const play = summary.querySelector('.detail-start').getBoundingClientRect();
      const title = summary.querySelector('.detail-title').getBoundingClientRect();
      const facts = summary.querySelector('.detail-facts').getBoundingClientRect();
      const badges = summary.querySelector('.technical-badges').getBoundingClientRect();
      const controls = summary.querySelector('.detail-controls').getBoundingClientRect();
      const synopsis = summary.querySelector('.detail-synopsis').getBoundingClientRect();
      return Math.abs(art.width / art.height - image.naturalWidth / image.naturalHeight) < 0.02 &&
        play.top > art.bottom && Math.abs(play.left - art.left) <= 2 && Math.abs(play.right - art.right) <= 2 &&
        Math.abs(summary.querySelector('.detail-start .primary').getBoundingClientRect().width - art.width) <= 2 &&
        Math.abs(title.top - art.top) <= 2 && badges.top >= facts.bottom &&
        controls.left > art.right && controls.top >= title.bottom && synopsis.top >= Math.max(controls.bottom, play.bottom) &&
        Math.abs(synopsis.left - art.left) <= 2 && summary.scrollWidth <= summary.clientWidth;
    }), 'Episode playback stays under the still while track controls follow the title and separate format row at ' + width);
  }
  const episodeNav = page.locator('.library-detail-actions[data-episode]');
  await episodeNav.locator('.detail-next').waitFor();
  assert.equal(await episodeNav.locator(':is(.detail-season-picker, .detail-episode-picker) svg').count(), 0);
  assert.deepEqual(await episodeNav.locator('button').allTextContents(), ['Season 1', 'Season 1', 'Starlight', 'E1–2', '']);
  for (const width of [616, 440, 375, 360]) {
    await page.setViewportSize({ width, height: width === 616 ? 641 : width === 375 ? 667 : 780 });
    assert.ok(await page.locator('.detail-summary').evaluate(summary => {
      const play = summary.querySelector('.detail-start').getBoundingClientRect();
      const controls = summary.querySelector('.detail-controls').getBoundingClientRect();
      const synopsis = summary.querySelector('.detail-synopsis').getBoundingClientRect();
      return Math.abs(play.left - synopsis.left) < 2 && Math.abs(play.right - synopsis.right) < 2 &&
        Math.abs(summary.querySelector('.detail-start .primary').getBoundingClientRect().width - synopsis.width) <= 2 &&
        play.top >= controls.bottom && play.bottom <= synopsis.top;
    }), 'A single phone play button fills the row after the episode actions at ' + width);
  }
  assert.ok(await page.locator('.detail-tracks').evaluate(tracks => {
    const audio = tracks.querySelector('.choice-static');
    const subtitles = tracks.querySelector('.choice-trigger');
    if (!audio || !subtitles || audio.closest('button') || audio.tabIndex >= 0) return false;
    const value = getComputedStyle(audio), picker = getComputedStyle(subtitles);
    return value.backgroundColor !== 'rgba(0, 0, 0, 0)' && value.backgroundColor === picker.backgroundColor &&
      value.color === picker.color && value.borderRadius === picker.borderRadius && audio.offsetHeight === subtitles.offsetHeight;
  }), 'Single audio track shares the subtitle surface without a false selection affordance');
  await page.setViewportSize({ width: 616, height: 641 });
  const episodePicker = episodeNav.locator('.detail-episode-picker');
  await episodePicker.tap();
  const episodeMenu = page.locator('.season-episode-popover');
  const checkedEpisode = episodeMenu.locator('button[aria-current=true]');
  assert.match(await checkedEpisode.innerText(), /Launch/);
  assert.ok(await checkedEpisode.evaluate(node => node === document.activeElement && !!node.querySelector('svg')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await episodeMenu.getByRole('button', { name: /Drift/ }).evaluate(node => node === document.activeElement));
  assert.match(await checkedEpisode.innerText(), /Launch/);
  await page.keyboard.press('Escape');
  await episodeMenu.waitFor({ state: 'detached' });
  assert.ok(await episodePicker.evaluate(node => node === document.activeElement));
  for (const [picker, fallback] of [['.detail-episode-picker', '.detail-next'], ['.detail-season-picker', '.detail-back']]) {
    await episodeNav.locator(picker).press('ArrowDown');
    await episodeMenu.locator('button[aria-current]:focus').waitFor();
    await page.setViewportSize({ width: 390, height: 844 });
    await episodeMenu.waitFor({ state: 'detached' });
    await episodeNav.locator(fallback + ':focus').waitFor();
    await page.setViewportSize({ width: 616, height: 641 });
    await episodePicker.waitFor();
    await episodeNav.locator(fallback + ':focus').waitFor();
  }
  for (const width of [320, 360, 440, 519, 520, 640, initialViewport.width]) {
    await page.setViewportSize({ width, height: 780 });
    await episodeNav.locator(width < 520 ? '.detail-next svg:not(.directional)' : '.detail-next svg.directional').waitFor();
    assert.equal(await episodePicker.count(), width < 520 ? 0 : 1, 'Episode picker visibility at ' + width);
    assert.ok(await episodeNav.evaluate(bar => {
      const buttons = Array.from(bar.querySelectorAll('button'));
      const rects = buttons.map(button => button.getBoundingClientRect());
      return rects.every((rect, i) => rect.y === rects[0].y && rect.width >= 40 &&
        buttons[i].contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))) &&
        bar.scrollWidth <= bar.clientWidth;
    }), 'Episode navigation fits at ' + width);
  }
  await page.setViewportSize(initialViewport);
  assert.ok(await detailSheet.evaluate(sheet => sheet.isConnected && sheet.open && document.querySelectorAll('dialog[open]').length === 1));
  let startStream;
  holdPlayback = new Promise(resolve => { startStream = resolve; });
  try {
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    const opening = page.locator('.detail-playing .playback-opening');
    await opening.waitFor();
    await backdrop('season-art');
    assert.equal(await page.locator('.playback-backdrop > .detail-backdrop:visible').count(), 1);
    assert.ok(await opening.evaluate(node => node.offsetHeight === node.querySelector('button').offsetHeight &&
      node.offsetHeight === 44 && getComputedStyle(node.querySelector('[role=status]')).marginBlock === '0px'));
  } finally { startStream(); }
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await pause.waitFor();
  assert.equal(await page.locator('.playback-backdrop').count(), 0);
  await outputTone(page, 480);
  const playerEdge = edge => page.locator('.detail-scroll').evaluate((node, edge) => {
    const toolbar = node.querySelector('.library-detail-actions').getBoundingClientRect();
    return node.querySelector('.detail-playing .stage').getBoundingClientRect()[edge] - toolbar.bottom;
  }, edge);
  assert.ok(Math.abs((await playerEdge('top')) - 8) <= 1);
  assert.equal(await episodeNav.locator('.detail-next').isVisible(), false);
  assert.equal(await page.getByRole('button', { name: 'Next episode', exact: true }).count(), 1);
  assert.deepEqual(await episodeNav.locator('button').allTextContents(), ['Season 1', 'Season 1', 'Starlight', 'E1–2', '']);
  await backdrop('season-art');
  const stageHeight = (await page.locator('.detail-playing .stage').boundingBox()).height;
  const move = delta => page.locator('.detail-scroll').evaluate((node, delta) => node.scrollBy(0, delta), delta);
  await move(stageHeight / 2);
  await page.waitForTimeout(200);
  assert.ok(Math.abs((await playerEdge('top')) - 8 + stageHeight / 2) <= 2);
  await move(stageHeight / 2);
  await page.waitForFunction(() => document.querySelector('.detail-playing .stage').getBoundingClientRect().bottom <=
    document.querySelector('.library-detail-actions').getBoundingClientRect().bottom + 1);
  assert.ok(Math.abs(await playerEdge('bottom')) <= 1);
  await episodeNav.locator('.detail-next').waitFor();
  await move(-stageHeight);
  await page.waitForFunction(() => Math.abs(document.querySelector('.detail-playing .stage').getBoundingClientRect().top -
    document.querySelector('.library-detail-actions').getBoundingClientRect().bottom - 8) <= 1);

  await page.getByRole('button', { name: 'Enter immersive view' }).tap();
  await page.waitForFunction(() => document.fullscreenElement?.contains(document.querySelector('.stage')));
  await page.waitForFunction(() => document.querySelector('.osd-brand img')?.naturalWidth === 160, null, { timeout: 3500 });
  const toolbar = page.locator('.player-strip');
  assert.ok(await toolbar.evaluate(node => {
    const logo = node.querySelector('.osd-brand img').getBoundingClientRect();
    const stage = node.closest('.stage');
    const title = stage.querySelector('.osd-title').getBoundingClientRect();
    const clock = stage.querySelector('.timeline-row > .time').getBoundingClientRect();
    const buttons = Array.from(node.querySelectorAll('button'), button => button.getBoundingClientRect()).filter(box => box.width);
    return logo.width > 0 && logo.left < innerWidth / 4 && logo.top < innerHeight / 4 &&
      buttons.length >= 2 && buttons.every(box => Math.abs(box.top + box.height / 2 - logo.top - logo.height / 2) <= 1 &&
        logo.height <= box.height && box.height >= 44) &&
      title.top > innerHeight / 2 && title.bottom <= clock.top + 1 && Math.abs(title.left - clock.left) <= 1;
  }), 'Keep the logo at the top left and the title immediately above the clock');
  await toolbar.getByRole('button', { name: 'Play on another device' }).waitFor({ timeout: 3500 });
  await toolbar.getByRole('button', { name: 'Watch together' }).waitFor({ timeout: 3500 });
  assert.equal(await toolbar.locator('.player-tools > button:visible').first().getAttribute('data-panel'), 'comments');
  await pause.tap();
  const timeLabel = page.locator('.timeline-row > .time');
  const pausedTime = await timeLabel.innerText();
  const lowerTitle = page.locator('.controls > .osd-title');
  await lowerTitle.waitFor();
  await page.locator('.timeline-scrubber input').hover();
  await page.locator('.seek-preview').waitFor();
  await lowerTitle.waitFor({ state: 'hidden' });
  await page.mouse.move(0, 0);
  await lowerTitle.waitFor();
  assert.equal(await toolbar.locator('[aria-keyshortcuts=MediaStop]').count(), 1);
  for (const selector of ['.osd-brand img', '.osd-title h1', '.osd-title bdi']) {
    const target = page.locator(selector);
    assert.ok(await target.evaluate(node => !node.closest('button, a')));
    const box = await target.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    assert.equal(await timeLabel.innerText(), pausedTime);
    assert.ok(await page.evaluate(() => document.fullscreenElement?.contains(document.querySelector('.stage'))));
  }
  const picker = page.locator('[data-panel=episodes]');
  await picker.tap();
  const rows = page.locator('.episode-options');
  await rows.locator('[aria-current=true]').filter({ hasText: 'Launch' }).waitFor();
  assert.equal(await rows.locator('[aria-current=true]').getAttribute('aria-description'), 'Now playing');
  const drawer = page.locator('.player-drawer[data-menu=episodes]');
  const originalFrame = await drawer.boundingBox();
  assert.equal(await rows.locator('li').count(), 2);
  assert.equal(await rows.locator('.episode-still .episode-play').count(), 2);
  const playDisc = rows.locator('.episode-play').first();
  assert.deepEqual(await playDisc.evaluate(node => {
    const style = getComputedStyle(node);
    return [style.backgroundColor, style.color];
  }), ['rgb(255, 255, 255)', 'rgb(10, 10, 10)']);
  const info = rows.locator('.episode-text');
  assert.equal(await info.first().locator('small').innerText(), 'E1–2');
  assert.equal(await info.first().locator('strong').innerText(), 'Launch');
  assert.ok(await info.first().evaluate(node =>
    node.querySelector('small').getBoundingClientRect().bottom <= node.querySelector('strong').getBoundingClientRect().top));
  await rows.evaluate(list => { list.style.maxHeight = '116px'; });
  const height = await rows.evaluate(list => list.scrollHeight);
  await info.first().hover();
  const box = await info.first().boundingBox();
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + 4, { steps: 4 });
  await page.mouse.up();
  assert.ok(await rows.evaluate((list, height) => list.scrollTop > 0 && list.scrollHeight === height, height));
  assert.equal(await page.locator('.episode-details').count(), 0);
  await rows.evaluate(list => list.style.removeProperty('max-height'));
  const heading = drawer.locator('.episode-heading');
  await heading.getByRole('heading', { name: 'Season 1' }).waitFor();
  await heading.getByRole('button', { name: 'Back' }).tap();
  const seasons = drawer.getByRole('list', { name: 'Seasons' });
  await seasons.waitFor();
  assert.deepEqual(await drawer.boundingBox(), originalFrame);
  assert.equal(await heading.getByRole('button').count(), 0);
  assert.equal(await seasons.getByRole('button', { name: /Season 1/ }).locator('img').count(), 0);
  const second = seasons.getByRole('button', { name: /Season 2/ });
  assert.equal(await second.locator('strong').innerText(), 'Season 2 · Orbit');
  assert.equal(await second.locator('small').textContent(), '2026 · 1 episode');
  assert.equal(await seasons.getByRole('button', { name: /Season 1/ }).locator('.card-flag.count').innerText(), '1');
  assert.equal(await second.locator('.card-flag svg').count(), 1);
  await second.locator('img').evaluate(image => image.decode());
  await second.tap();
  await heading.getByRole('heading', { name: 'Season 2', exact: true }).waitFor();
  const overview = rows.getByText('The surprise arrival.');
  await overview.waitFor();
  assert.deepEqual(await drawer.boundingBox(), originalFrame);
  assert.equal(await info.first().locator('small').innerText(), 'E1');
  assert.equal(await info.first().locator('strong').innerText(), 'Orbit');
  assert.equal(await info.first().getAttribute('aria-label'), 'Details · E1 Orbit');
  const drawerTitle = info.first().locator('.hover-title');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await drawerTitle.hover();
  assert.equal(await drawerTitle.locator('[data-repeat]').count(), 0);
  await overview.hover();
  await drawerTitle.evaluate(node => { node.style.maxWidth = '24px'; });
  assert.equal(await drawerTitle.locator('[data-repeat]').count(), 0);
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-reduced-motion'));
  await drawerTitle.hover();
  assert.equal(await drawerTitle.getAttribute('title'), 'Orbit');
  assert.equal(await drawerTitle.locator('[data-repeat]').count(), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.waitForFunction(() => !document.documentElement.hasAttribute('data-reduced-motion'));
  await drawerTitle.hover();
  assert.ok(await drawerTitle.evaluate(node => {
    const motion = node.getAnimations({ subtree: true })[0];
    if (!motion || node.title || motion.effect.getTiming().iterations !== Infinity) return false;
    motion.currentTime = 1200;
    return node.firstElementChild.getBoundingClientRect().left < node.getBoundingClientRect().left;
  }));
  await overview.hover();
  assert.equal(await drawerTitle.locator('[data-repeat]').count(), 0);
  await drawerTitle.evaluate(node => node.style.removeProperty('max-width'));
  assert.equal(await overview.evaluate(node => getComputedStyle(node).webkitLineClamp), '2');
  assert.equal(await rows.locator('li').count(), 1);
  assert.equal(await rows.locator('[aria-current=true]').count(), 0);
  await info.first().tap();
  const details = page.locator('.episode-details');
  await details.getByText(longOverview).waitFor();
  await details.getByRole('heading', { name: 'Orbit' }).waitFor();
  const checkEpisodeSpacing = async () => {
    const gap = await details.evaluate(node => {
      const art = node.querySelector('.episode-still').getBoundingClientRect();
      const meta = node.querySelector('h2').getBoundingClientRect();
      return (meta.top - art.bottom) / art.width;
    });
    assert.ok(gap >= .04 && gap <= .05, 'Keep the metadata clear of the progress bar at every drawer scale');
  };
  await checkEpisodeSpacing();
  assert.deepEqual(await drawer.boundingBox(), originalFrame);
  // Change device metrics in place. Chromium cannot resize the host window in fullscreen.
  const cdp = await page.context().newCDPSession(page);
  const rotate = async size => {
    await cdp.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false });
    await page.waitForFunction(({ width, height }) => innerWidth === width && innerHeight === height, size);
  };
  let portrait;
  for (const screen of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    await rotate(screen);
    await page.waitForFunction(() => {
      const rect = document.querySelector('.player-drawer[data-menu=episodes]')?.getBoundingClientRect();
      return rect?.width > 0 && rect.width < 320 && rect.right <= innerWidth && rect.bottom <= innerHeight;
    });
    const frame = await drawer.boundingBox();
    assert.ok(Math.abs(frame.width / frame.height - 362 / 384) < .01);
    if (portrait) assert.equal(frame.width, portrait.width);
    else portrait = frame;
    await checkEpisodeSpacing();
    const still = await details.locator('.episode-still').boundingBox();
    assert.ok(Math.abs(still.width / still.height - 16 / 9) < .01);
  }
  const back = page.locator('.episode-back button');
  const fixed = await back.boundingBox();
  await details.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert.deepEqual(await back.boundingBox(), fixed);
  assert.ok(await details.evaluate(node =>
    node.querySelector('.episode-still').getBoundingClientRect().bottom < node.getBoundingClientRect().top &&
    node.querySelector('p').getBoundingClientRect().bottom <= node.getBoundingClientRect().bottom));
  await rotate(page.viewportSize());
  await cdp.detach();
  assert.equal(await pause.isVisible(), false);
  await page.locator('.episode-back').getByRole('button', { name: 'Back to episodes' }).tap();
  await overview.waitFor();
  assert.equal(await info.count(), 1);
  await info.first().click();
  await details.waitFor();
  await page.keyboard.press('Escape');
  await overview.waitFor();
  assert.equal(await info.first().evaluate(button => document.activeElement === button), true);
  assert.equal(await page.locator('.osd-title bdi').textContent(), 'S1E1–2 Launch');
  await page.keyboard.press('Escape');
  await seasons.waitFor();
  assert.equal(await second.evaluate(button => document.activeElement === button), true);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'detached' });
  await page.locator('[data-panel=settings]').tap();
  assert.deepEqual(await page.locator('[data-go]').evaluateAll(items => items.filter(item =>
    document.querySelector('[data-panel="' + item.dataset.go + '"]')?.getClientRects().length).map(item => item.dataset.go)), []);
  await picker.tap();
  await rows.locator('[aria-current=true] .episode-still').tap();
  await rows.waitFor({ state: 'detached' });
  await pause.waitFor();
  assert.equal(requests.filter(({ url }) => url.pathname.endsWith('/Stopped')).length, 0);
  await page.locator('.transport-row').getByRole('button', { name: 'Next episode' }).tap();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E3$/ }).waitFor({ state: 'attached' });
  await page.locator('.osd-title').getByText('S1E3 Drift').waitFor();
  await pause.waitFor();
  await outputTone(page, 960);
  assert.ok(await page.evaluate(() => document.fullscreenElement?.contains(document.querySelector('.stage[data-immersive]'))));
  await page.getByRole('button', { name: 'Exit immersive view' }).tap();
  await page.waitForFunction(() => !document.fullscreenElement && !document.querySelector('.stage[data-immersive]'));
  await pause.tap();
  const desktop = page.viewportSize();
  const playbackTitle = page.locator('.detail-playing .osd-title');
  assert.equal(await playbackTitle.count(), 1);
  assert.equal(await playbackTitle.getByRole('button').count(), 0);
  assert.equal(await toolbar.locator('[aria-keyshortcuts=MediaStop]').count(), 0);
  assert.equal(await toolbar.locator('.osd-title').count(), 1);
  assert.equal(await page.locator('.detail-playing .controls > .timeline-row').count(), 1);
  assert.ok(await playbackTitle.locator('h1').evaluate(title => {
    const style = getComputedStyle(title);
    return style.backgroundColor === 'rgba(0, 0, 0, 0)' && parseFloat(style.fontSize) <= 28 &&
      style.marginBlockStart === '0px' && style.marginBlockEnd === '0px';
  }), 'Inline playback uses the player title scale and spacing inside a library page');
  const lock = page.getByRole('button', { name: 'Lock controls' });
  for (const width of [320, 360, 390, 430]) {
    await page.setViewportSize({ width, height: 780 });
    await page.waitForFunction(() => document.querySelector('.detail-playing .stage[data-short-picture]'));
    assert.ok(await playbackTitle.evaluate(title => {
      const strip = title.closest('.player-strip');
      const tools = strip.querySelector('.player-tools').getBoundingClientRect();
      const bounds = title.getBoundingClientRect();
      return bounds.height > 0 && bounds.right <= tools.left + 1 && title.querySelector('.hover-title').clientWidth > 0;
    }), 'Without a logo the title fits beside the toolbar at ' + width);
    await page.waitForFunction(() => {
      const stage = document.querySelector('.detail-playing .stage');
      const picture = stage.getBoundingClientRect();
      const center = document.elementFromPoint(picture.x + picture.width / 2, picture.y + picture.height / 2);
      return center === stage || center?.closest('.surface')?.parentElement === stage;
    });
    assert.ok(await page.locator('.detail-summary').evaluate(summary => {
      const title = summary.querySelector('.detail-title').getBoundingClientRect();
      const stage = summary.querySelector('.stage').getBoundingClientRect();
      return title.top - summary.getBoundingClientRect().top <= 76 && stage.top - title.bottom > 8;
    }), 'Inline playback drops the empty backdrop and clears the title at ' + width);
    assert.ok(await lock.evaluate(button => {
      const bounds = button.getBoundingClientRect();
      const stage = button.closest('.stage');
      if (!button.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2))) return false;
      const timeline = stage.querySelector('.timeline-row').getBoundingClientRect();
      if (stage.hasAttribute('data-short-picture')) {
        const play = stage.querySelector('.transport-play').getBoundingClientRect();
        return bounds.top >= timeline.bottom && Math.abs(bounds.top - play.top) < 1 &&
          (bounds.right <= play.left || bounds.left >= play.right) && bounds.right <= stage.getBoundingClientRect().right;
      }
      return bounds.top >= stage.querySelector('.player-strip').getBoundingClientRect().bottom && bounds.bottom <= timeline.top;
    }), 'Lock is reachable above the timeline or docked beside playback on short pictures at ' + width);
    await lock.tap();
    await page.getByRole('button', { name: 'Unlock controls' }).tap();
    if (width === 390) {
      await page.locator('.player-strip [data-panel=settings]').tap();
      await page.locator('.player-drawer[data-menu=settings]').waitFor();
      await page.locator('.player-strip [data-panel=settings]').tap();
      await page.locator('.player-drawer[data-player-drawer=closed]').waitFor({ state: 'attached' });
      assert.equal(await toolbar.locator('[aria-keyshortcuts=MediaStop]').count(), 0);
    }
  }
  await page.setViewportSize(desktop);
  await videoBack(page).click();
  await page.locator('.stage').waitFor({ state: 'detached' });
  await page.locator('.detail-start .start:enabled:focus').waitFor();
  assert.equal(await page.locator('.detail-title h1').innerText(), 'Drift');
  assert.equal(await page.locator('.detail-scroll').evaluate(scroll => scroll.scrollTop), 0);
  const seasonReads = () => requests.filter(({ url }) => url.pathname.endsWith('/Episodes') && url.searchParams.get('SeasonId') === s1Id).length;
  const beforeBack = seasonReads();
  await page.locator('.detail-back').filter({ hasText: 'Season 1' }).click();
  await page.locator('.season-heading').waitFor();
  assert.equal(seasonReads(), beforeBack, 'Back reuses the loaded queue even after switching episodes');
  assert.ok(await partial.evaluate(button => button === document.activeElement), 'Return follows the most recent episode');
  await page.locator('.detail-back').click();
  await seasonGrid.waitFor();
  await page.getByRole('button', { name: 'Back to TV shows' }).click();
  await page.locator('.catalog-tabs').getByRole('button', { name: 'Next up', exact: true }).click();
  const nextCard = libraryCard(page, 'Drift');
  await nextCard.waitFor();
  assert.match(await nextCard.innerText(), /Starlight\s+S1E3\s+Drift/);
  await nextCard.focus();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 720 });
    await nextCard.locator('.queue-meta').waitFor();
    assert.ok(await nextCard.evaluate(link => {
      const card = link.closest('.media-card');
      const box = selector => card.querySelector(selector).getBoundingClientRect();
      const art = box('.card-art'), title = box('.card-caption > bdi'), episode = box('.queue-context');
      const meta = box('.queue-meta'), menu = box('.card-actions'), play = box('.queue-play');
      return document.activeElement === link && play.width >= 44 && play.height >= 44 &&
        play.right < title.left && art.right < title.left && title.bottom <= episode.top &&
        episode.bottom <= meta.top && menu.width >= 44 && menu.height >= 44 && menu.right <= innerWidth &&
        link.getBoundingClientRect().right <= menu.left + 1 && meta.right <= menu.left + 1 && card.scrollWidth <= innerWidth;
    }), 'Next up preserves focus and separates the series, episode and time at ' + width);
    assert.match(await nextCard.locator('.queue-meta').innerText(), /S1E3/);
  }
  await nextCard.press('ArrowLeft');
  assert.match(await page.locator('.queue-play:focus').getAttribute('aria-label'), /Starlight.*Drift/);
  await page.keyboard.press('ArrowRight');
  assert.ok(await nextCard.evaluate(link => link === document.activeElement));
  await nextCard.press('ArrowLeft');
  await page.setViewportSize(desktop);
  await nextCard.locator('.episode-caption').waitFor();
  assert.ok(await nextCard.evaluate(link => link === document.activeElement), 'Rotation keeps focus on the same episode');
  await nextCard.locator('.card-art').click({ button: 'right', position: { x: 18, y: 22 } });
  await cardMenu.getByRole('button', { name: 'Play', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await nextCard.evaluate(button => button === document.activeElement));
  // Next Up opens the episode directly, without a prior visit to the season.
  const abandoned = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
  pendingSeason = abandoned;
  await nextCard.click();
  await waitForEpisodeRead(abandoned.started.promise);
  await page.mouse.click(4, 4);
  await page.locator('.detail-sheet').waitFor({ state: 'detached' });
  assert.equal(await waitForEpisodeRead(abandoned.closed.promise), false);
  episodeRetry = { ...Promise.withResolvers(), reads: 0 };
  await nextCard.click();
  await episodePicker.click();
  const retryEpisodes = episodeMenu.locator('.mm-load-button:focus');
  await retryEpisodes.waitFor();
  const retryPosition = await retryEpisodes.boundingBox();
  try {
    await page.keyboard.press('Enter');
    await retryEpisodes.and(page.locator('[aria-busy=true]')).waitFor();
    assert.deepEqual(await retryEpisodes.boundingBox(), retryPosition);
    await page.keyboard.press('Enter');
  } finally { episodeRetry.resolve(); }
  await checkedEpisode.filter({ hasText: 'Drift' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await episodeNav.locator('.detail-season-picker').click();
  await checkedEpisode.filter({ hasText: 'Season 1' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(episodeRetry.reads, 2);
  episodeRetry = undefined;
  await page.locator('.detail-next').click();
  await page.locator('.detail-back').filter({ hasText: 'Season 2' }).waitFor();
  assert.equal(await page.locator('.detail-episode-picker').innerText(), 'E1');
  assert.equal(await page.locator('.stage:visible').count(), 0);
  await page.mouse.click(4, 4);
  await page.locator('.detail-sheet').waitFor({ state: 'detached' });
  await nextCard.click();
  await episodePicker.click();
  await checkedEpisode.filter({ hasText: 'Drift' }).waitFor();
  await page.keyboard.press('Escape');
  const directReads = seasonReads();
  await page.locator('.detail-back').filter({ hasText: 'Season 1' }).click();
  await page.locator('.season-heading').waitFor();
  assert.equal(seasonReads(), directReads, 'Direct episode navigation shares the picker queue with Back');
  assert.ok(await partial.evaluate(button => button === document.activeElement));
  await page.locator('.detail-back').filter({ hasText: 'Starlight' }).click();
  await seasonTwo.click();
  await page.locator('.episode-link').first().click();
  await page.locator('.detail-series').filter({ hasText: 'Starlight' }).click();
  await seasonTwo.click();
  await page.locator('.episode-link').first().click();
  await page.locator('.detail-episode-picker').filter({ hasText: /^E1$/ }).waitFor();
  await page.locator('.detail-season-picker').click();
  await page.locator('.season-episode-popover').getByRole('button', { name: /Season 2/ }).click();
  await page.getByRole('heading', { name: 'Season 2' }).waitFor();
  await page.setViewportSize({ width: 844, height: 390 });
  episodeRetry = { ...Promise.withResolvers(), reads: 0 };
  await page.locator('.detail-season-picker').filter({ hasText: 'Starlight' }).click();
  await page.locator('.season-episode-popover').getByRole('button', { name: /Season 1/ }).click();
  const retrySeason = page.locator('.detail-scroll > .catalog-notice .mm-load-button:focus');
  await retrySeason.waitFor();
  const retryBounds = await retrySeason.boundingBox();
  assert.ok(retryBounds.y >= 0 && retryBounds.y + retryBounds.height <= 390);
  try {
    await page.keyboard.press('Enter');
    await retrySeason.and(page.locator('[aria-busy=true]')).waitFor();
    assert.deepEqual(await retrySeason.boundingBox(), retryBounds);
    await page.keyboard.press('Enter');
  } finally { episodeRetry.resolve(); }
  await page.getByRole('heading', { name: 'Season 1' }).waitFor();
  assert.equal(episodeRetry.reads, 2);
  episodeRetry = undefined;
  await page.setViewportSize(desktop);
  await page.locator('.detail-back').click();
  await seasonGrid.getByRole('button', { name: /Season 1/ }).and(page.locator(':focus')).waitFor();
  // An explicit season navigation can be cancelled without closing the
  // series. Dismissing the whole sheet also retires a replacement request.
  for (const leave of ['escape', 'backdrop']) {
    const navigation = { started: Promise.withResolvers(), closed: Promise.withResolvers() };
    pendingSeason = navigation;
    const trigger = seasonGrid.getByRole('button', { name: /Season 1/ });
    await trigger.press('Enter');
    await waitForEpisodeRead(navigation.started.promise);
    await page.locator('.detail-sheet[aria-busy=true]').waitFor();
    if (leave === 'escape') await page.keyboard.press('Escape');
    else await page.mouse.click(4, 4);
    assert.equal(await waitForEpisodeRead(navigation.closed.promise), false);
    if (leave === 'escape') {
      await page.locator('.detail-sheet[aria-busy=false] .season-grid').waitFor();
      await trigger.and(page.locator(':focus')).waitFor();
      assert.equal(await page.locator('.detail-sheet .catalog-notice').count(), 0);
    }
  }
  await page.locator('.detail-sheet').waitFor({ state: 'detached' });
  await nextCard.waitFor();
  assert.ok(await nextCard.evaluate(button => button === document.activeElement));
  const stops = requests.filter(({ url }) => url.pathname.endsWith('/Stopped'));
  assert.deepEqual(stops.map(({ body }) => body.ItemId), [ep1Id, ep2Id]);
  await librarySettings(page).click();
  await signOut(page);
  await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();
});

async function playFromLibrary(t, engine, format) {
  const player = await listen(t, await createPlayerServer());
  const directory = await mkdtemp(join(tmpdir(), 'mm-library-playback-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filename = join(directory, 'film.' + format.extension);
  const caption = join(directory, 'dialogue.srt');
  if (format.multipleTracks) {
    const time = seconds => '00:00:' + String(seconds).padStart(2, '0') + ',000';
    await writeFile(caption, Array.from({ length: 15 }, (_, i) =>
      (i + 1) + '\n' + time(i * 2) + ' --> ' + time(i * 2 + 2) + '\nLibrary dialogue\n').join('\n'));
  }
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=4',
    ...(format.multipleTracks ? ['-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000',
      '-i', caption, '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s', '-c:s', format === mkv ? 'srt' : 'mov_text',
      '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=Main', '-disposition:a:0', 'default',
      '-metadata:s:a:1', 'language=fra', '-metadata:s:a:1', 'title=Commentary', '-disposition:a:1', '0',
      '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=Dialogue']
      : format.audio ? ['-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000'] : ['-an']),
    '-t', '30', ...format.encode, '-threads', '1', '-g', '4', filename]);
  const media = await readFile(filename);
  const user = 'a'.repeat(32), token = 'b'.repeat(32);
  const movies = Array.from({ length: 41 }, (_, index) => ({
    Id: (index + 1).toString(16).padStart(32, '0'), Type: 'Movie', Name: 'Film ' + (index + 1), ProductionYear: 2026,
  }));
  const requests = [];
  let saved = 125000000, negotiations = 0, allowOriginal = true, stalledRead;
  const resumedStop = Promise.withResolvers();
  const nextPage = Promise.withResolvers();
  const trailers = Promise.withResolvers();
  let failNextPage = format === mkv;
  const itemId = movies[40].Id;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, range');
    res.setHeader('Access-Control-Allow-Methods', 'GET, HEAD, POST, OPTIONS');
    res.setHeader('Access-Control-Expose-Headers', 'Accept-Ranges, Content-Range');
    if (req.method === 'OPTIONS') { res.writeHead(204).end(); return; }
    const url = new URL(req.url, 'http://localhost');
    const parts = [];
    for await (const part of req) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    requests.push({ url, method: req.method, range: req.headers.range, auth: req.headers.authorization, body });
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/media/Videos/' + itemId + '/stream' && url.searchParams.get('ApiKey') === token &&
        url.searchParams.get('Static') === 'true' && url.searchParams.get('MediaSourceId') === itemId) {
      const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
      const start = Number(range?.[1] ?? 0), end = Math.min(Number(range?.[2] || media.length - 1), media.length - 1);
      if (start > end) { res.writeHead(416, { 'Content-Range': 'bytes */' + media.length }).end(); return; }
      if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${media.length}`);
      if (stalledRead?.method === req.method) {
        res.once('close', stalledRead.closed.resolve);
        if (stalledRead.sendHeaders) {
          res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Length': end - start + 1 });
          res.write(media.subarray(start, start + 1));
        }
        stalledRead.opened.resolve();
        return;
      }
      res.writeHead(range ? 206 : 200, { 'Content-Type': format === mkv ? 'video/x-matroska' : 'video/' + format.extension,
        'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1 }).end(req.method === 'HEAD' ? undefined : media.subarray(start, end + 1));
      return;
    }
    if (url.pathname === '/media/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager', ServerName: 'Screen room' }));
    if (url.pathname === '/media/Users/AuthenticateByName') {
      if (body.Pw || body.Username !== 'Movie viewer') { json(401, {}); return; }
      json(200, { User: { Id: user, Name: 'Movie viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === '/media/Users/' + user + '/Items') {
      const start = Number(url.searchParams.get('StartIndex')), limit = Number(url.searchParams.get('Limit'));
      if (start === 40 && failNextPage) {
        await nextPage.promise;
        failNextPage = false;
        json(503, {});
        return;
      }
      const titles = url.searchParams.has('SearchTerm') ? [] : movies;
      json(200, { Items: titles.slice(start, start + limit), TotalRecordCount: titles.length, StartIndex: start });
    } else if (url.pathname === '/media/Users/' + user + '/Items/Resume') {
      const entries = saved ? [{ ...movies[40], UserData: { PlaybackPositionTicks: saved } }] : [];
      json(200, { Items: entries, TotalRecordCount: entries.length });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + itemId) {
      json(200, { ...movies[40], Overview: 'The final film in the library.', RunTimeTicks: 300000000,
        LocalTrailerCount: 1, RemoteTrailers: [{ Url: 'https://example.invalid/preview', Name: 'Festival preview' }],
        Chapters: [{ StartPositionTicks: '200000000', Name: 'Finale' }, { StartPositionTicks: 0, Name: 'Opening' },
          { Name: 'No start' }, { StartPositionTicks: -1 }, { StartPositionTicks: 310000000 }],
        UserData: { PlaybackPositionTicks: saved } });
    } else if (url.pathname === '/media/Users/' + user + '/Items/' + itemId + '/LocalTrailers') {
      await trailers.promise;
      json(200, []);
    } else if (url.pathname === '/media/Items/' + itemId + '/PlaybackInfo') {
      negotiations++;
      json(200, { PlaySessionId: negotiations.toString().padStart(32, 'f'), MediaSources: [{
        Id: itemId, Container: format.container, SupportsDirectPlay: allowOriginal,
        DefaultAudioStreamIndex: format.audio ? (format.multipleTracks && (format === multiMp4 || negotiations === 2) ? 2 : 1) : undefined,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: format.codec }, ...(format.multipleTracks ? [
          { Type: 'Audio', Index: 2, Codec: format.audio, Language: format === multiMp4 ? 'jpn' : undefined },
          { Type: 'Audio', Index: 1, IsDefault: true, Codec: format.audio, Language: format === multiMp4 ? 'jpn' : undefined },
          { Type: 'Subtitle', Index: 4, IsExternal: true }, { Type: 'Subtitle', Index: 3, Codec: format === mkv ? 'subrip' : 'mov_text' },
        ] : format.audio ? [{ Type: 'Audio', Index: 1, Codec: format.audio }] : [])],
      }] });
    } else if (url.pathname.startsWith('/media/Sessions/Playing')) {
      if (url.pathname.endsWith('/Stopped')) {
        saved = body.PositionTicks >= 290000000 ? 0 : body.PositionTicks;
        if (negotiations === 2) resumedStop.resolve();
      }
      res.writeHead(204).end();
    } else if (url.pathname === '/media/Sessions/Logout') res.writeHead(204).end();
    else json(404, {});
  }));

  const browser = await engine.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  await page.goto(player);
  await page.getByRole('button', { name: 'Media library' }).click();
  assert.equal(requests.length, 0);
  await page.getByLabel('Server URL').fill(api + '/media');
  await page.getByLabel('Server URL').press('Enter');
  const usernameInput = page.getByLabel('Username');
  assert.ok(await usernameInput.evaluate(field => field.matches(':focus')));
  assert.equal(await usernameInput.getAttribute('enterkeyhint'), 'next');
  await page.locator('.server-name').getByText('Screen room', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('.login-field [role=alert]').waitFor();
  assert.ok(await usernameInput.evaluate(field => field.matches(':focus') && field.getAttribute('aria-invalid') === 'true'
    && field.closest('.login-field').querySelector('[role=alert]').id === field.getAttribute('aria-describedby')));
  await page.getByLabel('Username').fill('Movie viewer');
  await usernameInput.press('Enter');
  assert.ok(await page.getByLabel('Password').evaluate(field => field.matches(':focus')));
  assert.equal(await page.getByLabel('Password').getAttribute('enterkeyhint'), 'go');
  assert.equal(await page.locator('.login-field [role=alert]').count(), 0);
  await page.getByLabel('Password').fill('incorrect');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByText('The server did not accept the username or password.').waitFor();
  await page.waitForFunction(() => {
    const input = document.activeElement;
    return input.matches('input[type=password][aria-invalid=true]') && input.selectionStart === 0 &&
      input.selectionEnd === input.value.length;
  });
  await page.getByLabel('Password').fill('');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await page.getByRole('button', { name: 'Film 40 2026', exact: true }).waitFor();
  const probe = requests.shift();
  assert.equal(probe.url.pathname, '/media/System/Info/Public');
  assert.equal(probe.method, 'GET');
  assert.equal(probe.auth, undefined);
  await page.locator('.home-bar .mm-brand-capsule-peer').getByText('Screen room', { exact: true }).waitFor();
  assert.deepEqual(requests.map(r => r.url.pathname).sort(), ['/media/Users/AuthenticateByName', '/media/Users/AuthenticateByName', '/media/Users/' + user, '/media/UserViews', '/media/Users/' + user + '/Items'].sort());
  assert.equal(requests[0].method, 'POST');
  assert.match(requests[0].auth, /^MediaBrowser .*DeviceId="[0-9a-f]{32}"/);
  assert.equal(requests[0].auth, requests[1].auth);
  assert.deepEqual(requests[1].body, { Username: 'Movie viewer', Pw: '' });
  const query = requests.find(r => r.url.pathname.endsWith('/Items')).url.searchParams;
  assert.equal(query.get('Limit'), '40');
  assert.equal(query.get('IncludeItemTypes'), 'Movie');
  assert.equal(query.get('SortBy'), 'PremiereDate,SortName');

  const more = page.getByRole('button', { name: 'Load more movies' });
  const focused = page.locator(':focus');
  const last = page.getByRole('button', { name: 'Film 41 2026', exact: true });
  const viewport = page.viewportSize();
  if (format === mkv) {
    await page.setViewportSize({ width: 320, height: 568 });
    try {
      await more.press('Enter');
      await page.locator('.discovery-view .mm-load-button[aria-busy=true]').and(focused).waitFor();
      await page.keyboard.press('Enter');
    } finally { nextPage.resolve(); }
    const retry = page.locator('.discovery-view .catalog-notice').getByRole('button', { name: 'Retry' });
    await retry.and(focused).waitFor();
    assert.equal(await retry.evaluate(button => document.getElementById(button.getAttribute('aria-describedby'))?.textContent),
      'Couldn’t load more items.');
    assert.ok(await retry.evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.height >= 44 && box.bottom < document.querySelector('.home-bar nav').getBoundingClientRect().top;
    }));
    await page.keyboard.press('Enter');
  } else await more.click();
  await last.and(focused).waitFor();
  if (format === mkv) {
    assert.equal(requests.filter(r => r.url.searchParams.get('StartIndex') === '40').length, 2);
    for (const [width, height] of [[568, 260], [320, 568]]) {
      await page.setViewportSize({ width, height });
      await page.waitForFunction(() => {
        const card = document.querySelector('.discovery-view .card-link:focus');
        const box = card?.getBoundingClientRect();
        return box && box.top > document.querySelector('.home-bar').getBoundingClientRect().bottom &&
          box.bottom < document.querySelector('.home-bar nav').getBoundingClientRect().top;
      });
      await last.and(focused).waitFor();
    }
    await page.setViewportSize(viewport);
  }
  await last.click();
  await page.getByText('The final film in the library.').waitFor();
  const preview = page.getByRole('link', { name: 'Festival preview' });
  await page.locator('[data-detail-row="trailers"] [role="status"]').waitFor();
  assert.equal(await preview.count(), 0);
  trailers.resolve();
  await preview.waitFor();
  assert.equal(await preview.getAttribute('href'), 'https://example.invalid/preview');
  assert.equal(await preview.getAttribute('rel'), 'noopener noreferrer');
  assert.equal(requests.filter(r => r.url.pathname.endsWith('/Items'))[1].url.searchParams.get('StartIndex'), '40');
  await page.locator('.detail-facts').getByText('0:30', { exact: true }).waitFor();
  await page.locator('.detail-progress').getByText('0:18 remaining', { exact: true }).waitFor();
  assert.equal(await page.locator('.detail-start .start').innerText(), 'Resume at 0:12');
  assert.equal(negotiations, 0);
  assert.equal(await page.evaluate(() => typeof window.AVPlayer), 'undefined');
  const resume = page.getByRole('button', { name: 'Resume playback' });
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  async function leaveMovie() {
    await videoBack(page).click();
    await page.getByRole('button', { name: 'Back to movies' }).click();
  }
  async function resumeMovie(button = resume) {
    await button.click();
    const gesture = page.getByText('Press play to start the movie.');
    await pause.or(gesture).first().waitFor();
    if (await gesture.isVisible()) await resume.click();
    await pause.waitFor();
  }
  await resumeMovie();
  const byPath = suffix => requests.filter(({ url }) => url.pathname.endsWith(suffix));
  if (format === multiMp4) {
    await openPanel(page, 'tracks');
    const audio = page.getByRole('group', { name: 'Audio tracks' });
    await audio.waitFor();
    await outputTone(page, 960);
    await audio.getByRole('button', { expanded: false }).click();
    const tracks = audio.getByRole('option');
    assert.equal(await tracks.count(), 2);
    assert.deepEqual(await tracks.allInnerTexts(), ['Japanese · Track 1', 'Japanese · Track 2']);
    assert.equal(await tracks.nth(1).getAttribute('aria-selected'), 'true');
    await tracks.first().click();
    await outputTone(page, 480);
    await audio.getByRole('button', { expanded: false }).click();
    assert.equal(await tracks.first().getAttribute('aria-selected'), 'true');
    await tracks.nth(1).click();
    await outputTone(page, 960);
    await audio.getByRole('button', { expanded: false }).click();
    await tracks.first().click();
    await outputTone(page, 480);
    await closePanel(page);
    await leaveMovie();
    await last.waitFor();
    await librarySettings(page).click();
    await signOut(page);
    await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();
    assert.equal(byPath('/Sessions/Playing')[0].body.AudioStreamIndex, 2);
    assert.equal(byPath('/Stopped')[0].body.AudioStreamIndex, 1);
    assert.equal(negotiations, 1);
    return;
  }
  if (format === mkv) {
    await openPanel(page, 'settings');
    assert.equal(await page.getByRole('button', { name: 'System fullscreen' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'Picture in picture' }).count(), 0);
    await page.waitForFunction(() => window.AVPlayer?.Instances.some(player => Number(player.currentTime) >= 12500 &&
      (Number(player.getStats().videoFrameRenderCount) > 0 || document.querySelector('.surface video')?.videoWidth === 128)));
    assert.ok(await page.evaluate(() => AVPlayer.Instances.some(player => player.isMSE() &&
      player.getPlaybackPaths().videoRenderer === 'HTMLVideoElement')), 'H.264 + AAC MKV resumes through MSE');
    const slider = page.getByRole('slider', { name: 'Seek' });
    await closePanel(page);
    await slider.press('Home');
    await page.waitForFunction(() => AVPlayer.Instances.some(player => Number(player.currentTime) < 2000));
    await openPanel(page, 'tracks');
    const audio = page.getByRole('group', { name: 'Audio tracks' });
    const subtitles = page.getByRole('group', { name: 'Subtitles' });
    await subtitles.getByRole('button', { name: 'Subtitle track Off' }).waitFor();
    await outputTone(page, 480);
    await chooseTrack(audio, 'Commentary · French');
    await outputTone(page, 960);
    assert.ok(await page.locator('.surface video').evaluate(video => {
      return !video.seeking && !video.paused && video.readyState >= video.HAVE_CURRENT_DATA && !video.testLoads;
    }), 'The new audio and video play together without reloading the movie');
    await chooseTrack(subtitles, 'Dialogue');
    await page.locator('.ASS-dialogue').filter({ hasText: 'Library dialogue' }).first().waitFor();
    await chooseTrack(subtitles, 'Off');
    await page.locator('.ASS-dialogue').filter({ hasText: 'Library dialogue' }).first().waitFor({ state: 'hidden' });
    await page.locator('.stage').hover();
    await pause.click();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    const stats = page.locator('.playback-stats');
    await toggleStats(page);
    await stats.getByText('Media library', { exact: true }).waitFor();
    await stats.getByText('Browser playback (MSE)', { exact: true }).waitFor();
    assert.match(await stats.getByText('Video codec', { exact: true }).locator('+ dd').innerText(), /^avc[13]/i);
    assert.match(await stats.getByText('Audio codec', { exact: true }).locator('+ dd').innerText(), /^mp4a/i);
    await stats.getByText('Commentary · French', { exact: true }).waitFor();
    await stats.getByText('128 × 72', { exact: true }).waitFor();
    assert.ok(!(await stats.innerText()).includes(token));
    await page.locator('.mm-vol-group button').hover();
    const level = page.locator('.level-volume');
    await level.waitFor();
    assert.ok(await level.evaluate(node => {
      const box = node.getBoundingClientRect();
      return [0.1, 0.5, 0.9].every(y => document.elementFromPoint(box.x + box.width / 2, box.y + box.height * y) === node);
    }), 'The entire volume slider remains usable with statistics open');
    await page.mouse.move(0, 0);
    await page.setViewportSize({ width: 320, height: 568 });
    await stats.and(page.locator('[data-docked]')).waitFor();
    const readings = stats.locator('.stats-body[tabindex="0"]');
    const at = await slider.getAttribute('aria-valuetext');
    await readings.press('End');
    await page.waitForFunction(() => {
      const body = document.querySelector('.stats-body');
      return body?.scrollTop > 0 && body.scrollTop + body.clientHeight >= body.scrollHeight - 1;
    });
    assert.equal(await slider.getAttribute('aria-valuetext'), at);
    assert.ok(await stats.evaluate(node => node.getBoundingClientRect().top >= node.closest('.stage').getBoundingClientRect().bottom));
    await readings.press('Escape');
    await stats.waitFor({ state: 'detached' });
    await page.locator('[data-panel="settings"]:focus').waitFor();
    await toggleStats(page);
    await stats.getByRole('button', { name: 'Close playback panel' }).click();
    await stats.waitFor({ state: 'detached' });
    await page.setViewportSize(viewport);
    await slider.press('Home');
    await slider.press('PageUp');
    await page.waitForFunction(() => AVPlayer.Instances.some(player => Math.abs(Number(player.currentTime) - 20000) < 300));
    await videoBack(page).click();
    await resume.waitFor();
    await page.waitForFunction(() => AVPlayer.Instances.length === 0);
    assert.ok(Math.abs(saved / 10000000 - 20) < 0.3);
    assert.equal(byPath('/Sessions/Playing')[0].body.AudioStreamIndex, 1);
    assert.equal(byPath('/Sessions/Playing')[0].body.SubtitleStreamIndex, -1);
    assert.ok(byPath('/Progress').some(({ body }) => body.AudioStreamIndex === 2 && body.SubtitleStreamIndex === 3));
    assert.equal(byPath('/Stopped')[0].body.AudioStreamIndex, 2);
    assert.equal(byPath('/Stopped')[0].body.SubtitleStreamIndex, -1);
    const savedAfterSeek = saved;
    await resumeMovie();
    await outputTone(page, 960);
    await leaveMovie();
    await page.waitForFunction(() => AVPlayer.Instances.length === 0);
    const plans = byPath('/PlaybackInfo');
    assert.equal(plans[1].body.StartTimeTicks, savedAfterSeek);
    assert.ok(plans[0].body.DeviceProfile.DirectPlayProfiles.some(profile => profile.Container.split(',').includes('mkv')
      && profile.VideoCodec.split(',').includes('h264') && profile.AudioCodec.split(',').includes('aac')));
    assert.ok(plans.every(({ body }) => body.DeviceProfile.TranscodingProfiles.some(profile =>
      profile.Protocol === 'hls' && profile.Container === 'mp4' && profile.VideoCodec === 'h264' && profile.AudioCodec === 'aac')));
    assert.ok(byPath('/stream').some(request => request.range?.startsWith('bytes=')));
    assert.deepEqual(byPath('/Sessions/Playing').map(request => request.body.PlayMethod), ['DirectPlay', 'DirectPlay']);
    assert.equal(byPath('/Sessions/Playing')[1].body.AudioStreamIndex, 2);
    // Decoder teardown and the final HTTP report complete independently.
    await Promise.race([resumedStop.promise, new Promise((_, reject) =>
      setTimeout(() => reject(Error('Missing stop report for the resumed session')), 5000).unref())]);
    assert.equal(byPath('/Stopped').length, 2);
    const reads = byPath('/stream').length;
    allowOriginal = false;
    await last.click();
    await resume.click();
    await page.getByRole('alert').filter({ hasText: 'no supported playback method' }).waitFor();
    assert.equal(byPath('/stream').length, reads);
    assert.equal(byPath('/Sessions/Playing').length, 2);
    await leaveMovie();
    allowOriginal = true;
    for (const [method, sendHeaders] of [['GET', true], ['GET', false], ['HEAD', false]]) {
      stalledRead = { method, sendHeaders, opened: Promise.withResolvers(), closed: Promise.withResolvers() };
      await last.click();
      await resume.click();
      await stalledRead.opened.promise;
      await leaveMovie();
      await last.waitFor();
      const closed = await Promise.race([stalledRead.closed.promise.then(() => true),
        new Promise(resolve => setTimeout(() => resolve(false), 5000).unref())]);
      assert.ok(closed, 'Cancelled ' + method + (sendHeaders ? ' during the body' : ' before headers'));
      await page.waitForFunction(() => AVPlayer.Instances.length === 0);
    }
    assert.equal(byPath('/Sessions/Playing').length, 2);
    assert.equal(byPath('/Stopped').length, 2);
    return;
  }
  assert.equal(await page.evaluate(() => typeof window.AVPlayer), 'undefined');
  await pause.click();
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return video?.paused && video.videoWidth === 128 && video.currentTime >= 12.5;
  });
  if (engine === chromium && format === webm) {
    await openPanel(page, 'settings');
    await page.getByRole('button', { name: 'System fullscreen' }).click();
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('.surface video'));
    await page.evaluate(() => document.exitFullscreen());
    await closePanel(page);
    const pip = page.locator('.controls').getByRole('button', { name: 'Picture in picture' });
    if (await page.evaluate(() => document.pictureInPictureEnabled && !!HTMLVideoElement.prototype.requestPictureInPicture)) {
      await pip.click();
      await page.waitForFunction(() => document.pictureInPictureElement === document.querySelector('.surface video'));
      await page.evaluate(() => document.exitPictureInPicture());
    } else assert.equal(await pip.count(), 0);
    assert.equal(negotiations, 1);
  }
  const slider = page.getByRole('slider', { name: 'Seek' });
  assert.match(await slider.getAttribute('aria-valuetext'), /Opening/);
  await slider.press('PageUp');
  await page.waitForFunction(() => document.querySelector('input[type=range]')?.getAttribute('aria-valuetext')?.includes('Finale'));
  assert.ok(Math.abs(await page.locator('video').evaluate(video => video.currentTime) - 20) < 0.15);
  await slider.press('PageDown');
  await page.waitForFunction(() => document.querySelector('video')?.currentTime < 0.15);
  const box = await slider.boundingBox();
  await slider.click({ position: { x: box.width * .65, y: box.height / 2 } });
  await page.waitForFunction(() => document.querySelector('video')?.currentTime > 18);
  await videoBack(page).click();
  await resume.waitFor();
  await resumeMovie();
  await leaveMovie();
  assert.equal(await last.evaluate(button => button === document.activeElement), true);
  await page.getByRole('searchbox').fill('no match & more');
  await page.getByRole('search').getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByText('No movies found.').waitFor();
  const searches = byPath('/Items');
  assert.equal(searches.at(-1).url.searchParams.get('SearchTerm'), 'no match & more');
  assert.equal(searches.at(-1).url.searchParams.get('StartIndex'), '0');
  await page.getByRole('button', { name: 'Continue watching' }).click();
  await page.getByRole('heading', { name: 'Continue watching' }).waitFor();
  const continuing = libraryCard(page, 'Film 41');
  assert.match(await continuing.locator('.resume-caption').innerText(), /Resume at 0:/);
  if (engine === chromium && format === webm) {
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    await resumeMovie(page.getByRole('button', { name: 'Resume playback · Film 41', exact: true }));
    await page.setViewportSize(viewport);
  } else {
    await continuing.click();
    await resumeMovie();
  }
  await slider.press('End');
  await page.getByRole('button', { name: 'Start playback', exact: true }).waitFor();
  assert.deepEqual(await page.getByRole('alert').allTextContents(), []);
  await page.locator('.detail-sheet').getByRole('button', { name: 'Continue watching', exact: true }).click();
  await page.getByText('No videos to resume.').waitFor();
  assert.equal(await page.getByRole('heading', { name: 'Continue watching' }).evaluate(node => node === document.activeElement), true);
  assert.equal(byPath('/Items/Resume').length, 2);
  assert.ok(byPath('/Items/Resume').every(({ url }) =>
    url.searchParams.get('MediaTypes') === 'Video' && !url.searchParams.has('IncludeItemTypes') &&
    url.searchParams.get('EnableImageTypes').includes('Thumb') && !url.searchParams.has('SearchTerm')));
  await page.getByRole('button', { name: 'All movies' }).click();
  await page.getByText('No movies found.').waitFor();
  assert.equal(await page.getByRole('searchbox').inputValue(), 'no match & more');
  const info = byPath('/PlaybackInfo'), starts = byPath('/Sessions/Playing'), stops = byPath('/Stopped');
  assert.equal(info.length, 3);
  assert.ok(info[0].body.DeviceProfile.DirectPlayProfiles.some(profile =>
    profile.Container.split(',').includes(format.extension) && profile.VideoCodec === format.codec));
  assert.equal(info[0].body.StartTimeTicks, 125000000);
  assert.equal(starts.length, 3); assert.equal(stops.length, 3);
  assert.ok(stops[0].body.PositionTicks > 180000000 && stops[0].body.IsPaused);
  assert.equal(info[1].body.StartTimeTicks, stops[0].body.PositionTicks);
  assert.equal(info[2].body.StartTimeTicks, stops[1].body.PositionTicks);
  assert.ok(stops[2].body.PositionTicks >= 290000000, 'Reported completion at ' + stops[2].body.PositionTicks + ' ticks');
  for (const [i, start] of starts.entries()) {
    const sessionId = (i + 1).toString().padStart(32, 'f');
    assert.equal(start.body.PlaySessionId, sessionId);
    assert.equal(stops[i].body.PlaySessionId, sessionId);
    assert.equal(start.body.MediaSourceId, itemId);
    assert.equal(start.body.ItemId, itemId);
    assert.equal(start.body.PlayMethod, 'DirectPlay');
    assert.ok(byPath('/stream').some(({ url }) => url.searchParams.get('PlaySessionId') === sessionId));
    assert.ok(requests.indexOf(start) < requests.indexOf(stops[i]));
  }
  assert.ok(byPath('/Progress').some(({ body }) => body.PlaySessionId === starts[0].body.PlaySessionId && body.IsPaused));
  await librarySettings(page).click();
  await signOut(page);
  await page.getByRole('button', { name: 'Media library', exact: true }).waitFor();
  assert.equal(requests.at(-1).url.pathname, '/media/Sessions/Logout');
  assert.equal(requests.at(-1).method, 'POST');
  assert.ok(requests.filter(({ url }) => !url.pathname.endsWith('/stream')).every(({ url }) => !url.search.includes(token)));
  await page.getByRole('button', { name: 'Media library', exact: true }).click();
  assert.equal(await page.getByLabel('Password').inputValue(), '');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('button', { name: 'Local playback' }).count(), 0);
  await page.getByRole('button', { name: 'Choose files' }).waitFor();
}

function pendingItemPage() {
  let ended = false;
  const started = Promise.withResolvers(), closed = Promise.withResolvers();
  return {
    started: started.promise,
    get disconnected() { return ended; },
    respond(res) {
      res.once('close', () => { ended = true; closed.resolve(res.writableFinished); });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"Items":[');
      started.resolve();
    },
    async verifyCancelled() {
      assert.equal(await Promise.race([closed.promise, new Promise((_, reject) =>
        AbortSignal.timeout(10000).addEventListener('abort', () => reject(Error('Item page did not disconnect'))))]), false);
    },
  };
}

async function openSearchCatalog(t, { readSearch, saveConfiguration, splitLibraries = false, emby = false, editor, dynamic, guide, delayed } = {}) {
  const player = await listen(t, await createPlayerServer());
  const [user, library, series, episode, season] = ['1', '2', '3', '4', '5'].map(n => n.repeat(32));
  const viewId = emby ? '7' : library;
  const film = { Id: '7'.repeat(32), Type: 'Movie', Name: 'Harbor', RunTimeTicks: 900000000 };
  if (editor?.removal) film.CanDelete = true;
  if (editor) Object.assign(film, { Path: '/private/movie.mkv', Overview: 'A seaside journey',
    ProviderIds: { Imdb: 'tt0011223' }, Genres: ['Travel'], People: [{ Name: 'Avery Day', Type: 'Actor', Role: 'Host' }] });
  if (editor?.subtitles) film.MediaSources = [{ Id: film.Id, MediaStreams: editor.subtitles.tracks }];
  if (editor?.gallery) Object.assign(film, { Type: 'Photo', MediaType: 'Photo', Path: '/private/harbor.jpg' });
  if (editor?.shelf) Object.assign(film, { Type: 'Book', MediaType: 'Book', Path: '/private/harbor.pdf',
    RunTimeTicks: 20000, UserData: { PlaybackPositionTicks: 10000, IsFavorite: true } });
  let version = 1;
  const person = { Id: '8'.repeat(32), Name: 'Avery Day', Type: 'Person' };
  const studio = { Id: 'b'.repeat(32), Name: 'North Studios', Type: 'Studio' };
  const mutations = [], searches = [], titlePages = [], indexes = [];
  const groups = [{ Id: 'c'.repeat(32), Name: 'Drama East' }, { Id: 'd'.repeat(32), Name: 'Drama West' }];
  let holdViews, configuration = splitLibraries ? { GroupedFolders: [] } : {}, accountVersion = 1;
  let favorite = false, played = false;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, x-emby-authorization, x-emby-token, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname.replace(/^\/emby\//, '/');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (emby && path === '/System/Ping') return res.end('Emby Server');
    if (emby && path === '/System/Info/Public') return json({ Version: dynamic ? '4.10.1.0' : '4.8.1.0', Id: 'tv' });
    if (dynamic) {
      if (dynamic.recent && path === '/Users/' + user + '/Items' && url.searchParams.get('WasSearched') === 'true') {
        dynamic.reads++;
        const Items = dynamic.recent.slice(0, Number(url.searchParams.get('Limit')));
        return json({ Items, TotalRecordCount: dynamic.recent.length });
      }
      if (dynamic.recent && req.method === 'POST' && ['/Users/' + user + '/SearchedItems', '/Users/' + user + '/RecentlySearched/Delete'].includes(path)) {
        let body = '';
        for await (const chunk of req) body += chunk;
        dynamic.writes.push({ path, body });
        if (path.endsWith('/RecentlySearched/Delete')) {
          dynamic.recent.length = 0;
          if (dynamic.lostReceipt) return res.writeHead(502).end();
        }
        return res.writeHead(204).end();
      }
      if (path === '/usersettings/' + user) return json({});
      if (path === '/Users/' + user + '/HomeSections') {
        if (req.method === 'GET') return json(dynamic.rows);
        let body = '';
        for await (const chunk of req) body += chunk;
        const row = JSON.parse(body);
        dynamic.writes.push(row);
        if (row.Id) Object.assign(dynamic.rows.find(item => item.Id === row.Id), row);
        else dynamic.rows.push({ ...row, Id: 'new-' + dynamic.rows.length });
        return res.writeHead(204).end();
      }
      if (path === '/Users/' + user + '/Sections/views/Items') {
        return json({ Items: [{ Id: viewId, Name: 'Drama', Type: 'CollectionFolder' }], TotalRecordCount: 1 });
      }
      if (path.includes('/Sections/')) return json({ Items: [film], TotalRecordCount: 1 });
      if (path === '/Tags') {
        const needle = url.searchParams.get('SearchTerm');
        const selected = url.searchParams.get('OuterIds');
        if (url.searchParams.has('Ids') || selected && url.searchParams.get('IncludeItemTypes') !== 'Movie')
          return json({ Items: [], TotalRecordCount: 0 });
        dynamic.searches.push(needle);
        const Items = [{ Id: '101', Name: 'Alpine' }, { Id: '102', Name: 'Quiet' }]
          .filter(row => !selected || selected.split(',').includes(row.Id))
          .filter(row => !needle || row.Name.toLowerCase().includes(needle));
        return json({ Items, TotalRecordCount: Items.length });
      }
      if (path === '/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Playlist') {
        if (url.searchParams.get('Ids') === '702') return json({ Items: [{ Id: '702', Type: 'Playlist', Name: 'Weekend' }], TotalRecordCount: 1 });
        const offset = Number(url.searchParams.get('StartIndex'));
        dynamic.offsets.push(offset);
        return json({ Items: [{ Id: String(701 + offset), Type: 'Playlist', Name: offset ? 'Weekend' : 'Commuting' }],
          TotalRecordCount: 2, StartIndex: offset });
      }
    }
    if (path === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    const Policy = dynamic?.recent ? { IsAdministrator: false, EnableMediaPlayback: true, EnableUserPreferenceAccess: true }
      : guide ? { EnableLiveTvAccess: true, EnableLiveTvManagement: true }
      : editor ? { IsAdministrator: editor.allowed } : undefined;
    if (guide && (path.startsWith('/LiveTv/') || path.endsWith('/PlaybackInfo'))) {
      guide.paths.push(path);
      if (path === '/LiveTv/Programs/' + guide.row.Id && url.searchParams.get('UserId') === user) return json(guide.row);
      if (path === '/LiveTv/Timers/Defaults' && url.searchParams.get('ProgramId') === guide.row.Id) {
        return json({ ...guide.row, ProgramId: guide.row.Id, PrePaddingSeconds: 60, PostPaddingSeconds: 90 });
      }
      if (path === '/LiveTv/Timers' && req.method === 'POST') {
        let body = '';
        for await (const chunk of req) body += chunk;
        guide.saved.push(JSON.parse(body));
        guide.row.TimerId = 'c'.repeat(32);
        return res.writeHead(204).end();
      }
      if (guide.row.TimerId && path === '/LiveTv/Timers/' + guide.row.TimerId) {
        const tag = '"timer-' + guide.saved.length + '"';
        if (req.method === 'GET') {
          res.setHeader('ETag', tag);
          return json({ ...guide.saved.at(-1), Id: guide.row.TimerId, Status: 'New' });
        }
        if (req.headers['if-match'] !== tag) return res.writeHead(412).end();
        if (req.method === 'DELETE') {
          delete guide.row.TimerId;
          return res.writeHead(204).end();
        }
        if (req.method === 'POST') {
          let body = '';
          for await (const chunk of req) body += chunk;
          guide.saved.push(JSON.parse(body));
          return res.writeHead(204).end();
        }
      }
      return res.writeHead(404).end();
    }
    if (path === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Ava', Policy }, ServerId: 'tv', AccessToken: 'login' });
    if (path === '/Users/' + user) {
      res.setHeader('ETag', '"account-' + accountVersion + '"');
      return json({ Id: user, Configuration: configuration, Policy, ...(dynamic?.recent && { ServerId: 'tv', Name: 'Ava' }) });
    }
    if (!emby && path === '/Users/' + user + '/GroupingOptions') return json(groups);
    if (!emby && path === '/Items/Filters2') {
      if (delayed?.filters) return delayed.filters.respond(res);
      return json({ Genres: [], Tags: [], Years: [2025], OfficialRatings: [] });
    }
    if (path === '/Studios') return json({ Items: [], TotalRecordCount: 0 });
    if (path === '/Localization/Cultures') return json(playbackCultures);
    if (editor?.shelf && path === '/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Book') {
      const offset = Number(url.searchParams.get('StartIndex'));
      editor.shelf.push([url.searchParams.get('SearchTerm'), offset]);
      if (editor.pendingShelf && url.searchParams.get('SearchTerm') === 'Unfinished') return editor.pendingShelf.respond(res);
      if (!url.searchParams.get('SearchTerm')) return json({ Items: [{ Id: person.Id, Name: 'Atlas', Type: 'Book' }], TotalRecordCount: 1 });
      const first = [{ Id: series, Name: 'Harbor Guide', Type: 'Book' }];
      if (version > 1) first.push({ Id: episode, Name: 'Harbor Maps', Type: 'Book' });
      return json({ Items: offset === 0 ? first : offset === first.length ? [film] : [], TotalRecordCount: first.length + 1 });
    }
    if (editor?.gallery && path === '/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Photo,PhotoAlbum') {
      const offset = Number(url.searchParams.get('StartIndex'));
      const parent = url.searchParams.get('ParentId');
      editor.gallery.push([parent, offset]);
      if (parent === library && offset && editor.pendingGallery) return editor.pendingGallery.respond(res);
      if (!parent) return json({ Items: [{ Id: library, Name: 'Coast', Type: 'PhotoAlbum' }, film], TotalRecordCount: 2 });
      if (parent !== library) return res.writeHead(404).end();
      const first = [{ Id: series, Name: 'Lighthouse', Type: 'Photo' }];
      if (version > 1) first.push({ Id: episode, Name: 'Breakwater', Type: 'Photo' });
      return json({ Items: offset === 0 ? first : offset === first.length ? [film] : [], TotalRecordCount: first.length + 1 });
    }
    if (editor?.artwork && path.startsWith('/Items/' + film.Id + '/Images')) {
      if (!editor.allowed || !req.headers.authorization?.includes('Token="login"')) return res.writeHead(403).end();
      const image = editor.artwork, etag = '"art-' + image.writes.length + '"';
      if (req.headers['if-match'] && req.headers['if-match'] !== etag) return res.writeHead(412).end();
      if (path.endsWith('/Images')) {
        if (url.searchParams.get('EnableImageRevision') === 'true') res.setHeader('ETag', etag);
        return json(image.bytes ? [{ ImageType: 'Primary', Path: '/private/poster.png', Width: 96, Height: 64 }] : []);
      }
      if (!path.endsWith('/Primary')) return res.writeHead(404).end();
      if (req.method === 'GET') return image.bytes ? res.writeHead(200, { 'Content-Type': 'image/png' }).end(image.bytes)
        : res.writeHead(404).end();
      if (req.headers['if-match'] !== etag) return res.writeHead(412).end();
      image.writes.push({ method: req.method, tag: etag });
      if (req.method === 'POST') {
        if (req.headers['content-type'] !== 'image/png') return res.writeHead(415).end();
        let data = '';
        for await (const chunk of req) data += chunk;
        image.bytes = Buffer.from(data, 'base64');
      } else if (req.method === 'DELETE') image.bytes = undefined;
      else return res.writeHead(405).end();
      return res.writeHead(204).end();
    }
    if (editor?.subtitles?.provider && (path.includes('/RemoteSearch/Subtitles/') || path.startsWith('/Providers/Subtitles/'))) {
      if (!editor.allowed || !req.headers.authorization?.includes('Token="login"')) return res.writeHead(403).end();
      const { provider, tracks, writes } = editor.subtitles;
      const remote = '/Items/' + film.Id + '/RemoteSearch/Subtitles/';
      if (path === remote + 'eng' && req.method === 'GET') return json([
        { Id: 'unmarked', Name: 'Unknown status', Format: 'srt' },
        { Id: 'dialogue', Name: 'Dialogue only', Format: 'srt', HearingImpaired: false },
        { Id: 'private-provider-id', Name: 'Harbor SDH', Format: 'srt', HearingImpaired: true },
      ]);
      if (path === '/Providers/Subtitles/Subtitles/private-provider-id' && req.method === 'GET') {
        provider.previews++;
        return res.writeHead(200, { 'Content-Type': 'application/x-subrip' }).end(provider.text);
      }
      if (path === remote + 'private-provider-id' && req.method === 'POST' && req.headers['if-match'] === '"edit-' + version + '"') {
        writes.push({ tag: req.headers['if-match'], download: true });
        tracks.push({ Type: 'Subtitle', Index: 3, IsExternal: true, Path: '/private/movie.eng.sdh.srt',
          Language: 'eng', Codec: 'srt', IsHearingImpaired: true });
        version++;
        return res.writeHead(204).end();
      }
      return res.writeHead(404).end();
    }
    if (editor?.subtitles && path.startsWith('/Videos/' + film.Id + '/Subtitles')) {
      if (!editor.allowed || !req.headers.authorization?.includes('Token="login"')) return res.writeHead(403).end();
      const tag = req.headers['if-match'];
      if (tag !== '"edit-' + version + '"') return res.writeHead(412).end();
      const { writes, tracks } = editor.subtitles;
      if (req.method === 'POST' && path.endsWith('/Subtitles')) {
        let data = '';
        for await (const chunk of req) data += chunk;
        const body = JSON.parse(data);
        writes.push({ tag, body });
        tracks.push({ Type: 'Subtitle', Index: 3, IsExternal: true, Path: '/private/movie.eng.srt',
          Language: body.Language, Codec: body.Format, IsForced: body.IsForced });
      } else if (req.method === 'DELETE' && path.endsWith('/Subtitles/3') && tracks.at(-1)?.Index === 3) {
        tracks.pop();
        writes.push({ tag, removed: 3 });
      } else return res.writeHead(404).end();
      version++;
      return res.writeHead(204).end();
    }
    if (editor?.removal) {
      const item = '/Items/' + film.Id, removal = editor.removal;
      if (path === item + '/DeleteInfo') {
        removal.reads++;
        res.setHeader('ETag', '"delete-' + version + '"');
        return json({ Paths: [film.Path] });
      }
      if (path === item && req.method === 'DELETE') {
        if (!editor.allowed || !req.headers.authorization?.includes('Token="login"')) return res.writeHead(403).end();
        if (req.headers['if-match'] !== '"delete-' + version + '"') return res.writeHead(412).end();
        removal.writes++;
        return res.writeHead(204).end();
      }
      if (removal.writes && path === '/Users/' + user + item) {
        removal.checked++;
        return res.writeHead(404).end();
      }
    }
    if (editor && path === '/Items/' + film.Id + '/MetadataEditor') {
      if (!editor.allowed) return res.writeHead(403).end();
      const current = '"edit-' + version + '"';
      if (req.headers['if-match'] && req.headers['if-match'] !== current) return res.writeHead(412).end();
      res.setHeader('ETag', current);
      const Cultures = editor.subtitles ? [{ DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' }] : [];
      return json({ ExternalIdInfos: [{ Key: 'Imdb', Name: 'IMDb' }], Countries: [], Cultures, ParentalRatingOptions: [],
        ...editor.classification && { ContentType: editor.classification.current, ContentTypeOptions: [
          { Name: 'Inherit', Value: '' }, { Name: 'Movies', Value: 'movies' }, { Name: 'Shows', Value: 'tvshows' },
        ] } });
    }
    if (editor?.classification && req.method === 'POST' && path === '/Items/' + film.Id + '/ContentType') {
      if (!editor.allowed) return res.writeHead(403).end();
      const tag = req.headers['if-match'];
      if (tag !== '"edit-' + version + '"') return res.writeHead(412).end();
      let raw = '';
      for await (const chunk of req) raw += chunk;
      editor.classification.writes.push({ tag, raw, query: [...url.searchParams] });
      editor.classification.current = url.searchParams.get('ContentType');
      version++;
      return res.writeHead(204).end();
    }
    if (editor && req.method === 'POST' && path === '/Items/' + film.Id + '/Refresh') {
      if (!editor.allowed) return res.writeHead(403).end();
      if (req.headers['if-match'] !== '"edit-' + version + '"') return res.writeHead(412).end();
      editor.refreshes.push(Object.fromEntries(url.searchParams));
      film.Overview = 'Imported by the library';
      version++;
      return res.writeHead(204).end();
    }
    if (editor && req.method === 'POST' && path === '/Items/' + film.Id) {
      let raw = '';
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw), tag = req.headers['if-match'];
      editor.attempts.push({ tag, body });
      if (!editor.allowed) return res.writeHead(403).end();
      if (editor.race) {
        editor.race = false;
        film.Name = 'Another title';
        film.Overview = 'Updated in another session';
        version++;
      }
      if (tag !== '"edit-' + version + '"') return res.writeHead(412).end();
      Object.assign(film, body);
      version++;
      return res.writeHead(204).end();
    }
    if (saveConfiguration && req.method === 'POST' && path === '/Users/' + user + '/Configuration') {
      if (!emby && req.headers['if-match'] !== '"account-' + accountVersion + '"') return res.writeHead(412).end();
      let body = '';
      for await (const chunk of req) body += chunk;
      const patch = JSON.parse(body);
      const status = await saveConfiguration(patch);
      if (status === 204) { configuration = patch; accountVersion++; }
      return res.writeHead(status).end();
    }
    if (path === (emby ? '/Users/' + user + '/Views' : '/UserViews')) {
      if (holdViews) await holdViews.promise;
      if (guide) return json({ Items: [{ Id: viewId, Name: 'Television', CollectionType: 'livetv' }] });
      if (!emby && configuration.GroupedFolders && configuration.GroupedFolders.length < 2) {
        return json({ Items: groups.map(row => ({ ...row, CollectionType: 'tvshows' })) });
      }
      return json({ Items: [{ Id: viewId, Guid: library, Name: 'Drama', CollectionType: 'tvshows' }] });
    }
    if (path === '/DisplayPreferences/usersettings') return json({ CustomPrefs: { homesection0: 'smalllibrarytiles', homesection1: 'latestmedia' } });
    if (path === '/UserFavoriteItems/' + episode || path === '/Users/' + user + '/PlayedItems/' + episode) {
      mutations.push([req.method, path]);
      if (path.includes('FavoriteItems')) favorite = true;
      else played = true;
      return res.writeHead(204).end();
    }
    if (path === '/Users/' + user + '/Items/' + film.Id) return json(film);
    if (path === '/Items/' + film.Id + '/PlaybackInfo') return json({ MediaSources: [] });
    if (path === '/Users/' + user + '/Items/' + person.Id) return json({ ...person, Overview: 'Voice actor and narrator. '.repeat(24) });
    if (!url.searchParams.has('ParentId') && (url.searchParams.get('PersonIds') === person.Id || url.searchParams.get('StudioIds') === studio.Id)) {
      const items = [film, { Id: series, Name: 'Northbound', Type: 'Series' }]
        .filter(row => row.Type === url.searchParams.get('IncludeItemTypes'));
      return json({ Items: items, TotalRecordCount: items.length });
    }
    if (readSearch && url.searchParams.has('SearchTerm')) {
      const page = await readSearch(url.searchParams.get('SearchTerm'), Number(url.searchParams.get('StartIndex')), res);
      if (res.headersSent || res.destroyed) return;
      return page ? json(page) : res.writeHead(503).end();
    }
    if (url.searchParams.get('SearchTerm') === studio.Name) return json({ Items: [studio], TotalRecordCount: 1 });
    // The server caps each response, including a refresh of both results.
    if (url.searchParams.get('SearchTerm') === film.Name) {
      const first = { Id: 'c'.repeat(32), Name: 'First result', Type: 'Movie' };
      return json({ Items: [Number(url.searchParams.get('StartIndex')) === 0 ? first : film], TotalRecordCount: 2 });
    }
    if (url.searchParams.get('SearchTerm') === 'Avery') {
      const items = [film, person,
        { Id: '9'.repeat(32), Name: 'Avery Moss', Type: 'Person', ProductionYear: 1985 },
        { Id: 'a'.repeat(32), Name: 'Avery May', Type: 'Person' }]
        .filter(row => !url.searchParams.has('IncludeItemTypes') || row.Type === url.searchParams.get('IncludeItemTypes'));
      return json({ Items: items, TotalRecordCount: items.length });
    }
    if (url.searchParams.has('SearchTerm')) {
      const include = url.searchParams.get('IncludeItemTypes');
      searches.push([include, url.searchParams.get('ExcludeItemTypes')]);
      const items = [{ Id: series, Name: 'Northbound', Type: 'Series' },
        { Id: season, Type: 'Season', Name: 'Northbound', IndexNumber: 1, SeriesId: series, SeriesName: 'Northbound' },
        { Id: '6'.repeat(32), Type: 'Season', Name: 'Northbound (Winter)', IndexNumber: 2, SeriesId: series, SeriesName: 'Northbound' },
        { Id: episode, Type: 'Episode', Name: 'The Crossing', SeriesId: series,
          SeriesName: 'Northbound', ParentIndexNumber: 2, IndexNumber: 22 }].filter(item => !include || include === item.Type);
      return json({ Items: items, TotalRecordCount: items.length });
    }
    if (emby && path === '/Items/Prefixes' && url.searchParams.get('ParentId') === viewId) {
      indexes.push(url.searchParams);
      return json([{ Name: 'A' }, { Name: 'D' }]);
    }
    if (path.endsWith('/Items') && url.searchParams.get('SortBy') === 'SortName' && url.searchParams.get('ParentId') === viewId) {
      // Saving the order also refreshes the 12-card home rail.
      if (url.searchParams.get('Limit') === '48') titlePages.push(url.searchParams);
      if (delayed?.home && url.searchParams.get('Limit') === '12') return delayed.home.respond(res);
      if (delayed?.grid && url.searchParams.get('NameStartsWith') === 'D') return delayed.grid.respond(res);
      if (emby) {
        const start = Number(url.searchParams.get('StartIndex')), limit = Number(url.searchParams.get('Limit'));
        const items = Array.from({ length: 59 }, (_, i) => ({ Id: String(i + 100), Guid: String(i + 100).padStart(32, '0'),
          Type: 'Series', Name: (i < 11 ? 'Archive ' : 'Drama ') + i }));
        return json({ Items: items.slice(start, start + limit), TotalRecordCount: url.searchParams.get('NameStartsWithOrGreater') === 'D' ? 48 : items.length });
      }
      const items = Array.from({ length: 36 }, (_, i) => ({ Id: String(i + 100).padStart(32, '0'), Type: 'Series',
        Name: i === 1 ? 'Drama 1: Across the mountains' : 'Drama ' + i, ProductionYear: 2025, UserData: { IsFavorite: false } }));
      return json({ Items: items, TotalRecordCount: items.length });
    }
    if (path === '/Shows/Upcoming') {
      return json({ Items: [{ Id: episode, Type: 'Episode', Name: 'The Crossing', SeriesId: series,
        SeriesName: 'Northbound', ParentIndexNumber: 2, IndexNumber: 22, UserData: { IsFavorite: favorite, Played: played } }], TotalRecordCount: 1 });
    }
    return json({ Items: [], TotalRecordCount: 0 });
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.setViewportSize({ width: 354, height: 760 });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(player);
  await button('Media library').click();
  if (emby) {
    await page.getByRole('button', { name: /^Source plugin/ }).click();
    await page.getByRole('option', { name: 'Emby Server', exact: true }).click();
  }
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await button('Sign in').click();
  async function browseByLetter(letter) {
    await button('Drama').click();
    await button('Sort by Air date').click();
    await page.getByRole('option', { name: 'Title', exact: true }).click();
    await button('A–Z').click();
    await page.locator('.alphabet-grid').getByRole('button', { name: letter, exact: true }).click();
  }
  return { page, button, mutations, searches, titlePages, indexes, browseByLetter, film, user, episode,
    changeConfiguration(value) { configuration = value; accountVersion++; }, delayViews() {
    holdViews = Promise.withResolvers();
    return holdViews;
  } };
}

async function checkAdminWidth(panel) {
  const overflow = await panel.evaluate(node => {
    const width = document.documentElement.clientWidth;
    return [node, ...node.querySelectorAll('.admin-topbar, .admin-container, .admin-fields, .schema-section, .admin-save-bar, .choice-menu')]
      .filter(el => el.getClientRects().length)
      .map(el => {
        const { left, right } = el.getBoundingClientRect();
        return { name: el.className, left, right, width, extra: el.scrollWidth - el.clientWidth };
      })
      .filter(row => row.left < -1 || row.right > row.width + 1 || row.extra > 1);
  });
  assert.deepEqual(overflow, []);
}

test('clearing a pending book search cancels its body and replaces the previous filtered shelf', { timeout: 60000 }, async t => {
  const pendingShelf = pendingItemPage();
  const editor = { allowed: true, attempts: [], shelf: [], pendingShelf };
  const { page, button } = await openSearchCatalog(t, { editor });
  await page.setViewportSize({ width: 900, height: 700 });
  await button('Library').click();
  await button('Books').click();
  await page.setViewportSize({ width: 360, height: 640 });
  await button('Atlas').waitFor();
  const search = page.getByLabel('Search books', { exact: true });
  await search.fill('Harbor');
  await search.press('Enter');
  await button('Harbor Guide').waitFor();
  await search.fill('Unfinished');
  await search.press('Enter');
  await pendingShelf.started;
  await page.locator('form').filter({ has: search }).locator('.search-clear').click();
  await pendingShelf.verifyCancelled();
  await button('Atlas').waitFor();
  assert.equal(await button('Harbor Guide').count(), 0);
  assert.ok(await search.evaluate(node => node.matches(':focus') && !node.value));
  assert.deepEqual(editor.shelf.slice(-3), [['Harbor', 0], ['Unfinished', 0], [null, 0]]);
});

test('editing a book from a paged shelf keeps the search and leaves reading state out of the update', { timeout: 90000 }, async t => {
  const editor = { allowed: true, attempts: [], shelf: [] };
  const { page, button, film } = await openSearchCatalog(t, { editor });
  await page.setViewportSize({ width: 900, height: 700 });
  await button('Library').click();
  await button('Books').click();
  await page.setViewportSize({ width: 360, height: 640 });
  const search = page.getByLabel('Search books', { exact: true });
  await search.fill('Harbor');
  await search.press('Enter');
  await button('Harbor Guide').waitFor();
  await button('Load more books').click();
  await page.locator('.catalog-grid:visible article[data-kind=book]').filter({ has: button('Harbor') }).locator('.card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel');
  await panel.getByLabel('Title', { exact: true }).fill('Harbor Stories');
  await checkAdminWidth(panel);
  await panel.locator('.mm-topbar-end').getByRole('button', { name: 'Back to library' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes' }).click();
  await button('Harbor Stories').waitFor();
  await button('Harbor Maps').waitFor();
  assert.equal(await search.inputValue(), 'Harbor');
  assert.deepEqual(editor.shelf.slice(-2), [['Harbor', 0], ['Harbor', 2]]);
  assert.equal(editor.attempts.length, 1);
  const [{ tag, body }] = editor.attempts;
  assert.equal(tag, '"edit-1"');
  assert.equal(body.Id, film.Id);
  for (const key of ['UserData', 'RunTimeTicks', 'Path']) assert.ok(!Object.hasOwn(body, key));
  assert.equal(film.RunTimeTicks, 20000);
  assert.deepEqual(film.UserData, { PlaybackPositionTicks: 10000, IsFavorite: true });
});

test('leaving a paged album interrupts its pending response and restores the original thumbnail', { timeout: 60000 }, async t => {
  const pendingGallery = pendingItemPage();
  const editor = { allowed: true, attempts: [], gallery: [], pendingGallery };
  const { page, button } = await openSearchCatalog(t, { editor });
  await page.setViewportSize({ width: 900, height: 700 });
  await button('Library').click();
  await button('Photos').click();
  const album = button('Coast Album');
  await album.click();
  await button('Load more').click();
  await pendingGallery.started;
  await button('Back to albums').click();
  await album.and(page.locator(':focus')).waitFor();
  await pendingGallery.verifyCancelled();
  assert.deepEqual(editor.gallery.map(([, offset]) => offset), [0, 0, 1]);
  assert.equal(await page.locator('.photo-library [role=alert]').count(), 0);
});

test('photo edits revalidate the paged album and its recursive parent without losing focus', { timeout: 90000 }, async t => {
  const editor = { allowed: true, attempts: [], gallery: [] };
  const { page, button, film } = await openSearchCatalog(t, { editor });
  await page.setViewportSize({ width: 900, height: 700 });
  await button('Library').click();
  await button('Photos').click();
  await page.setViewportSize({ width: 360, height: 640 });
  const grid = page.locator('.library-photo-grid:visible');
  const album = button('Coast Album');
  await grid.locator('li').filter({ has: album }).getByRole('button', { name: 'Edit metadata' }).waitFor();
  await album.click();
  await button('Load more').click();
  await grid.locator('li').filter({ has: button('Harbor') }).getByRole('button', { name: 'Edit metadata' }).click();
  const panel = page.locator('.admin-panel');
  await panel.getByLabel('Title', { exact: true }).fill('Harbor at dawn');
  await checkAdminWidth(panel);
  await panel.locator('.mm-topbar-end').getByRole('button', { name: 'Back to library' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Apply changes' }).click();
  await button('Harbor at dawn').and(page.locator(':focus')).waitFor();
  assert.equal(film.Name, 'Harbor at dawn');
  assert.equal(editor.attempts.length, 1);
  assert.equal(editor.attempts[0].tag, '"edit-1"');
  await button('Breakwater').waitFor();
  assert.deepEqual(editor.gallery.slice(-2).map(([, offset]) => offset), [0, 2]);
  await button('Back to albums').click();
  await album.and(page.locator(':focus')).waitFor();
  await grid.getByRole('button', { name: 'Harbor at dawn' }).waitFor();
  assert.deepEqual(editor.gallery.at(-1), [null, 0]);
});

test('a narrow metadata editor confirms the entire folder and preserves unrelated drafts', { timeout: 90000 }, async t => {
  const classification = { current: '', writes: [] };
  const { page, button, film } = await openSearchCatalog(t, { editor: { allowed: true, classification } });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Avery');
  await search.press('Enter');
  await page.locator('.catalog-grid:visible article[data-kind=movie] .card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel'), dialog = page.getByRole('alertdialog');
  const title = panel.getByLabel('Title', { exact: true });
  await title.fill('Harbor draft');
  const section = async name => {
    await panel.locator('.admin-picker button').click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  await section('Folder content type');
  const apply = panel.getByRole('button', { name: 'Apply folder type', exact: true });
  assert.ok(await apply.isDisabled());
  const inherit = button('Content type Inherit from parent'), movies = button('Content type Movies');
  await inherit.click();
  await page.getByRole('option', { name: 'Movies', exact: true }).click();
  await checkAdminWidth(panel);
  await apply.click();
  await dialog.getByText(/This affects every item in that folder/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(classification.writes, []);
  const commit = async () => {
    await apply.click();
    await dialog.getByRole('button', { name: 'Apply folder type' }).click();
    await panel.getByText('Folder type saved. Scan the library to apply it.', { exact: true }).waitFor();
  };
  await commit();
  await movies.click();
  await page.getByRole('option', { name: 'Inherit from parent', exact: true }).click();
  await commit();
  await inherit.waitFor();
  await section('Title and description');
  assert.equal(await title.inputValue(), 'Harbor draft');
  assert.equal(film.Name, 'Harbor');
  assert.deepEqual(classification.writes, [
    { tag: '"edit-1"', raw: '', query: [['ContentType', 'movies']] },
    { tag: '"edit-2"', raw: '', query: [['ContentType', '']] },
  ]);
});

test('a narrow image editor only sends the file after the decoded preview is confirmed', { timeout: 90000 }, async t => {
  const artwork = { writes: [] };
  const { page, button } = await openSearchCatalog(t, { editor: { allowed: true, artwork } });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Avery');
  await search.press('Enter');
  await page.locator('.catalog-grid:visible article[data-kind=movie] .card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel'), dialog = page.getByRole('alertdialog');
  await panel.getByRole('button', { name: 'Edit images', exact: true }).click();
  const picture = new PNG({ width: 96, height: 64 });
  picture.data.fill(255);
  const bytes = PNG.sync.write(picture);
  const choose = async buffer => {
    const chooser = page.waitForEvent('filechooser');
    await panel.getByRole('button', { name: 'Upload Poster', exact: true }).click();
    await (await chooser).setFiles({ name: 'private-original.png', mimeType: 'image/png', buffer });
  };
  await choose(Buffer.from('invalid'));
  await panel.getByText('Choose a JPEG or PNG up to 22.5 MB and 67 megapixels.').waitFor();
  await choose(bytes);
  await dialog.getByText('96 × 64 · PNG').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(artwork.writes, []);
  await choose(bytes);
  await dialog.getByRole('button', { name: 'Upload Poster' }).click();
  await button('Replace Poster').waitFor();
  const preview = panel.getByRole('img', { name: 'Poster · 96 × 64' });
  await preview.waitFor();
  await preview.evaluate(img => img.decode());
  assert.deepEqual(artwork.bytes, bytes);
  assert.doesNotMatch(await panel.innerHTML(), /private-original|\/private\/poster|Token=|api_key=/i);
  await checkAdminWidth(panel);
  await button('Remove Poster').click();
  await dialog.getByRole('button', { name: 'Remove Poster' }).click();
  await button('Upload Poster').waitFor();
  assert.equal(artwork.bytes, undefined);
  assert.deepEqual(artwork.writes, [{ method: 'POST', tag: '"art-0"' }, { method: 'DELETE', tag: '"art-1"' }]);
  assert.equal(await panel.locator('.schema-picture').count(), 0);
  assert.ok(!(await panel.innerHTML()).includes(bytes.toString('base64')));
});

test('a narrow item editor confirms the path before removing media and retires the deleted view', { timeout: 90000 }, async t => {
  const removal = { reads: 0, writes: 0, checked: 0 };
  const { page, button } = await openSearchCatalog(t, { editor: { allowed: true, removal } });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Avery');
  await search.press('Enter');
  await page.locator('.catalog-grid:visible article[data-kind=movie] .card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel'), dialog = page.getByRole('alertdialog');
  const remove = panel.getByRole('button', { name: 'Delete media', exact: true });
  await remove.click();
  await panel.getByText('/private/movie.mkv', { exact: true }).waitFor();
  await checkAdminWidth(panel);
  await remove.click();
  await dialog.getByText(/Permanently delete Harbor/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(removal.writes, 0);
  await remove.click();
  await dialog.getByRole('button', { name: 'Delete media', exact: true }).click();
  await panel.waitFor({ state: 'hidden' });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).waitFor();
  assert.deepEqual(removal, { reads: 2, writes: 1, checked: 1 });
});

test('a narrow provider editor filters SDH tracks and pages through inert subtitle text before confirming a download', { timeout: 90000 }, async t => {
  const provider = { previews: 0, text: Array.from({ length: 9 }, (_, i) =>
    [i + 1, '00:00:0' + i + ',000 --> 00:00:0' + (i + 1) + ',000', '<i>Harbor bell ' + i + '</i>', ''].join('\n')).join('\n') };
  const subtitles = { writes: [], tracks: [], provider };
  const { page, button } = await openSearchCatalog(t, { editor: { allowed: true, subtitles } });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('Avery');
  await page.getByRole('searchbox').press('Enter');
  await page.locator('.catalog-grid:visible article[data-kind=movie] .card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel'), dialog = page.getByRole('alertdialog');
  await panel.getByRole('button', { name: 'Manage subtitles', exact: true }).click();
  await panel.getByText('No subtitles found.').waitFor();
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Search subtitles', exact: true }).click();
  await button('Hearing impaired Any status').click();
  await page.getByRole('option', { name: 'Yes', exact: true }).click();
  const perform = async (label, confirm = true) => {
    await panel.locator('.admin-fields').getByRole('button', { name: label, exact: true }).click();
    await dialog.getByRole('button', { name: confirm ? label : 'Cancel', exact: true }).click();
  };
  await perform('Search subtitles');
  await panel.getByText(/Harbor SDH/).first().waitFor();
  assert.doesNotMatch(await panel.innerText(), /Unknown status|Dialogue only/);
  await perform('Preview subtitle 1');
  await panel.getByText('<i>Harbor bell 0</i>', { exact: true }).waitFor();
  assert.equal(await panel.locator('i').filter({ hasText: 'Harbor bell' }).count(), 0);
  await checkAdminWidth(panel);
  await perform('Next page');
  await panel.getByText('<i>Harbor bell 8</i>', { exact: true }).waitFor();
  assert.doesNotMatch(await panel.innerHTML(), /private-provider-id/);
  await checkAdminWidth(panel);
  assert.equal(provider.previews, 1);
  await perform('Download subtitle 1', false);
  assert.deepEqual(subtitles.writes, []);
  await perform('Download subtitle 1');
  await panel.getByText(/Download requested/).waitFor();
  assert.deepEqual(subtitles.writes, [{ tag: '"edit-1"', download: true }]);
  assert.equal(provider.previews, 1);
});

test('a narrow subtitle editor confirms file bytes and deletes only the reviewed external track', { timeout: 90000 }, async t => {
  const subtitles = { writes: [], tracks: [{ Type: 'Subtitle', Index: 2, IsExternal: false, Codec: 'ass', Language: 'jpn' }] };
  const { page, button } = await openSearchCatalog(t, { editor: { allowed: true, subtitles } });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Avery');
  await search.press('Enter');
  await page.locator('.catalog-grid:visible article[data-kind=movie] .card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel'), dialog = page.getByRole('alertdialog');
  await panel.getByRole('button', { name: 'Manage subtitles', exact: true }).click();
  await panel.getByText('Embedded track').waitFor();
  assert.equal(await panel.getByRole('button', { name: /Remove subtitle/ }).count(), 0);
  const section = async name => {
    await panel.locator('.admin-picker button').click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  await section('Upload subtitles');
  const buffer = Buffer.from('1\n00:00:00,000 --> 00:00:01,000\nWhere is the ferry?\n');
  const choose = async suffix => {
    const chooser = page.waitForEvent('filechooser');
    await panel.getByRole('button', { name: 'Choose subtitle file', exact: true }).click();
    await (await chooser).setFiles({ name: 'private-original.' + suffix, mimeType: 'text/plain', buffer });
  };
  await choose('txt');
  await panel.getByRole('alert').filter({ hasText: 'Choose a non-empty file' }).waitFor();
  await choose('srt');
  await dialog.getByText('SRT · ' + buffer.length + ' B').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(subtitles.writes, []);
  await checkAdminWidth(panel);
  await choose('SRT');
  await dialog.getByRole('button', { name: 'Choose subtitle file' }).click();
  await panel.getByText(/Subtitle uploaded/).waitFor();
  await section('Harbor');
  await panel.getByText('External file').waitFor();
  assert.doesNotMatch(await panel.innerHTML(), /private-original|\/private\/movie|Where is the ferry/);
  assert.ok(!(await panel.innerHTML()).includes(buffer.toString('base64')));
  await checkAdminWidth(panel);
  await button('Remove subtitle 3').click();
  await dialog.getByRole('button', { name: 'Remove subtitle 3' }).click();
  await panel.getByText('Subtitle removed.').waitFor();
  await panel.getByText('External file').waitFor({ state: 'detached' });
  await panel.getByText('Embedded track').waitFor();
  assert.deepEqual(subtitles.writes, [{ tag: '"edit-1"', body: {
    Language: 'eng', Format: 'srt', IsForced: false, IsHearingImpaired: false, Data: buffer.toString('base64'),
  } }, { tag: '"edit-2"', removed: 3 }]);
});

test('a narrow catalog edits the selected item, merges conflicts and protects unsaved credits on Back', { timeout: 90000 }, async t => {
  const editor = { allowed: true, attempts: [], refreshes: [], race: true };
  const { page, button, film } = await openSearchCatalog(t, { editor });
  await page.setViewportSize({ width: 360, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const search = page.getByRole('searchbox');
  await search.fill('Avery');
  await search.press('Enter');
  const movie = page.locator('.catalog-grid:visible article[data-kind=movie]');
  await movie.locator('.card-actions').click();
  await button('Edit metadata').click();
  const panel = page.locator('.admin-panel');
  const title = panel.getByLabel('Title', { exact: true });
  const leave = panel.locator('.mm-topbar-end').getByRole('button', { name: 'Back to library' });
  assert.equal(await title.inputValue(), 'Harbor');
  assert.doesNotMatch(await panel.innerHTML(), /private\/movie\.mkv|tt0011223/);
  await title.fill('Harbor at dawn');
  await button('Apply changes').click();
  await button('Keep my edits').waitFor();
  assert.equal(await title.inputValue(), 'Harbor at dawn');
  assert.equal(await panel.getByLabel('Overview', { exact: true }).inputValue(), 'Updated in another session');
  assert.equal(film.Name, 'Another title');
  assert.deepEqual(editor.attempts.map(row => row.tag), ['"edit-1"']);
  await button('Keep my edits').click();
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Cast and crew', exact: true }).click();
  await button('Add entry · Credits').click();
  const name = panel.getByLabel('Person name', { exact: true });
  await name.fill('Kai Moss');
  await panel.getByLabel('Character or role', { exact: true }).fill('Pilot');
  await button('Move up').click();
  assert.equal(await name.inputValue(), 'Kai Moss');
  assert.ok(await button('Move up').isDisabled());
  await button('Add entry · Credits').click();
  await button('Remove 3').click();
  await checkAdminWidth(panel);
  await page.keyboard.press('Escape');
  const dialog = page.getByRole('alertdialog');
  await dialog.getByRole('button', { name: 'Continue editing' }).click();
  assert.equal(editor.attempts.length, 1);
  await leave.click();
  await dialog.getByRole('button', { name: 'Apply changes' }).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(await search.inputValue(), 'Avery');
  assert.deepEqual(editor.attempts.map(row => row.tag), ['"edit-1"', '"edit-2"', '"edit-3"']);
  assert.ok(editor.attempts.every(({ body }) => !Object.hasOwn(body, 'Path')));
  assert.equal(film.Name, 'Harbor at dawn');
  assert.equal(film.Overview, 'Updated in another session');
  assert.deepEqual(film.People.map(row => [row.Name, row.Role]), [['Kai Moss', 'Pilot'], ['Avery Day', 'Host']]);
  assert.deepEqual(film.ProviderIds, { Imdb: 'tt0011223' });
  const card = movie.locator('.card-link');
  await card.filter({ hasText: 'Harbor at dawn' }).click();
  await page.locator('.detail-sheet').getByRole('button', { name: 'Edit metadata', exact: true }).click();
  assert.equal(await title.inputValue(), 'Harbor at dawn');
  await title.fill('Evening');
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Cast and crew', exact: true }).click();
  await panel.getByLabel('Character or role', { exact: true }).first().fill('Captain');
  await button('Apply to this section').click();
  const remaining = panel.getByRole('region', { name: 'Review changes' });
  await remaining.getByRole('status').filter({ hasText: 'Section saved. Other changes are still pending.' }).waitFor();
  assert.equal(film.Name, 'Harbor at dawn');
  assert.equal(film.People[0].Role, 'Captain');
  assert.equal(await remaining.getByRole('button', { name: /^Apply/ }).count(), 0);
  assert.equal(await panel.getByText('Changes saved.', { exact: true }).count(), 0);
  await checkAdminWidth(panel);
  await remaining.getByRole('button', { name: 'Title', exact: true }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  assert.equal(await title.inputValue(), 'Evening');
  await title.fill('Evening harbor');
  assert.equal(await remaining.getByRole('status').count(), 0);
  await button('Apply changes').click();
  await panel.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(await remaining.count(), 0);
  assert.equal(film.People[0].Role, 'Captain');
  assert.deepEqual(editor.attempts.slice(-2).map(row => row.tag), ['"edit-4"', '"edit-5"']);
  await leave.click();
  await page.locator('.detail-title h1').filter({ hasText: 'Evening harbor' }).waitFor();
  await button('Edit metadata').click();
  await title.fill('Discard me');
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Refresh metadata', exact: true }).click();
  const images = panel.getByRole('switch', { name: 'Replace existing images' });
  assert.equal(await images.count(), 0);
  const scan = button('Refresh mode Scan for new and changed files');
  await scan.click();
  await page.getByRole('option', { name: 'Find missing metadata', exact: true }).click();
  await images.click();
  await panel.getByRole('switch', { name: 'Rebuild timeline previews' }).click();
  await checkAdminWidth(panel);
  await button('Queue refresh').click();
  await dialog.getByText(/Refresh Evening harbor\?/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(editor.refreshes.length, 0);
  await button('Queue refresh').click();
  await dialog.getByRole('button', { name: 'Queue refresh' }).click();
  await panel.getByText('Refresh queued. Reload the item after the server finishes.', { exact: true }).waitFor();
  assert.deepEqual(editor.refreshes, [{ Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh',
    ReplaceAllMetadata: 'false', ReplaceAllImages: 'true', RegenerateTrickplay: 'true' }]);
  await scan.waitFor();
  assert.equal(film.Name, 'Evening harbor');
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Title and description', exact: true }).click();
  assert.equal(await title.inputValue(), 'Discard me');
  assert.equal(await panel.getByLabel('Overview', { exact: true }).inputValue(), 'Imported by the library');
  editor.allowed = false;
  await button('Apply changes').click();
  await panel.getByRole('alert').getByText('This connection does not have administrator access.').waitFor();
  await leave.click();
  await dialog.getByRole('button', { name: 'Discard all changes' }).click();
  await panel.waitFor({ state: 'detached' });
  assert.equal(film.Name, 'Evening harbor');
  assert.equal(editor.attempts.length, 5);
  await page.locator('.detail-sheet .detail-back').click();
  await card.filter({ hasText: 'Evening harbor' }).waitFor();
  assert.equal(await movie.locator('.card-actions').count(), 1);
  await movie.locator('.card-actions').click();
  await button('Details').waitFor();
  assert.equal(await button('Edit metadata').count(), 0);
});

test('returning from details restores a cancelled page cursor even if revalidation fails', { timeout: 60000 }, async t => {
  const reads = [], more = pendingItemPage(), refresh = Promise.withResolvers();
  const items = Array.from({ length: 42 }, (_, i) => ({
    Id: i ? String(i + 100).padStart(32, '0') : '7'.repeat(32), Type: 'Movie', Name: i ? 'Harbor ' + (i + 1) : 'Harbor',
  }));
  const { page } = await openSearchCatalog(t, { async readSearch(term, offset, res) {
    reads.push([term, offset]);
    if (offset && !more.disconnected) return more.respond(res);
    if (!offset && more.disconnected) {
      res.once('finish', () => refresh.resolve());
      return;
    }
    return { Items: items.slice(offset, offset + 36), TotalRecordCount: items.length };
  } });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox'), grid = page.locator('.catalog-view .catalog-grid');
  await input.fill('Harbor');
  await input.press('Enter');
  const first = grid.locator('.card-link').first();
  await first.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('End');
  await more.started;
  await first.click();
  await page.locator('.detail-sheet .detail-back').waitFor();
  await more.verifyCancelled();
  await page.locator('.detail-sheet .detail-back').click();
  await refresh.promise;
  await grid.and(page.locator('[aria-busy=false]')).waitFor();
  assert.equal(await grid.locator('.card-link').count(), 36);
  assert.deepEqual(reads, [['Harbor', 0], ['Harbor', 36], ['Harbor', 0]]);
  await first.focus();
  await page.keyboard.press('End');
  await grid.locator('.card-link').filter({ hasText: 'Harbor 42' }).waitFor();
  assert.equal(await grid.locator('.card-link').count(), 42);
  assert.deepEqual(reads.slice(3), [['Harbor', 36]]);
});

test('retrying a catalog page retains focus until new results arrive or the user moves on', async t => {
  const reads = [], gates = [Promise.withResolvers(), Promise.withResolvers()];
  const { page, button } = await openSearchCatalog(t, { async readSearch(term, offset) {
    const index = term === 'Journey' ? 0 : 1;
    reads.push([term, offset]);
    if (offset) {
      if (reads.filter(([value]) => value === term).length === 2) return;
      await gates[index].promise;
    }
    const entries = Array.from({ length: 42 }, (_, i) => ({
      Id: String(i + 100).padStart(32, '0'), Type: 'Movie', Name: term + ' ' + (i + 1), ProductionYear: 2020,
    }));
    return { Items: entries.slice(offset, offset + 36), TotalRecordCount: entries.length };
  } });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox'), grid = page.locator('.catalog-view .catalog-grid');
  const retry = page.locator('.catalog-view .catalog-notice button');
  for (const [index, term] of ['Journey', 'Clouds'].entries()) {
    // On a rapid End jump Chromium can deliver the initial offscreen record together
    // with the visible one. Exercise both delivery patterns without changing scroll timing.
    if (index) await page.evaluate(() => {
      window.IntersectionObserver = class extends IntersectionObserver {
        constructor(report, options) {
          super((records, observer) => {
            const first = records[0];
            if (first?.isIntersecting && first.target.matches('.catalog-view .mm-load-button')) {
              records.unshift({ target: first.target, isIntersecting: false });
            }
            report(records, observer);
          }, options);
        }
      };
    });
    await input.fill(term);
    await input.press('Enter');
    await grid.locator('.card-link:focus').filter({ hasText: term + ' 1' }).waitFor();
    await page.keyboard.press('End');
    await retry.and(button('Retry')).waitFor();
    await retry.focus();
    assert.ok(await retry.evaluate(node => node.closest('.catalog-notice').getBoundingClientRect().bottom <=
      document.querySelector('.home-bar nav').getBoundingClientRect().top), 'The entire notice clears the bottom navigation');
    const bounds = await retry.boundingBox();
    try {
      await page.keyboard.press('Enter');
      await retry.and(page.locator('[aria-busy=true]:focus')).waitFor();
      assert.deepEqual(await retry.boundingBox(), bounds);
      assert.equal(await grid.locator('.card-link').count(), 36);
      await page.keyboard.press('Enter');
      if (index) await page.keyboard.press('Control+k');
    } finally { gates[index].resolve(); }
    const firstNew = grid.locator('.card-link').filter({ hasText: term + ' 37' });
    await firstNew.waitFor();
    await (index ? input : firstNew).and(page.locator(':focus')).waitFor();
    if (index) await page.waitForFunction(() => {
      const field = document.activeElement;
      return field.getBoundingClientRect().top >= document.querySelector('.home-bar').getBoundingClientRect().bottom;
    });
    assert.deepEqual(reads.filter(([value]) => value === term).map(([, offset]) => offset), [0, 36, 36]);
  }
});

test('changing search text closes unfinished HTTP responses before the source timeout', async t => {
  const started = Promise.withResolvers(), stopped = Promise.withResolvers();
  const { page } = await openSearchCatalog(t, { async readSearch(term, _offset, res) {
    if (term === 'Dawn') {
      res.once('close', () => stopped.resolve(res.writableFinished));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"Items":[');
      started.resolve();
      return;
    }
    return { Items: [{ Id: 'c'.repeat(32), Name: term + ' feature', Type: 'Movie' }], TotalRecordCount: 1 };
  } });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox');
  await input.fill('Dawn');
  const within = promise => Promise.race([promise, new Promise((_, reject) =>
    AbortSignal.timeout(10000).addEventListener('abort', () => reject(Error('Search transport timeout'))))]);
  await within(started.promise);
  await input.fill('Dusk');
  assert.equal(await within(stopped.promise), false);
  await page.locator('.catalog-view .card-link').filter({ hasText: 'Dusk feature' }).waitFor();
  assert.equal(await page.locator('.catalog-view .catalog-notice').count(), 0);
});

test('a filtered search page keeps the next cursor available without crawling for a visible match', async t => {
  const reads = [];
  const { page } = await openSearchCatalog(t, { async readSearch(term, offset) {
    reads.push([term, offset]);
    return { Items: [{ Id: String(offset + 2).repeat(32), Name: term + ' feature',
      Type: offset ? 'Movie' : 'Episode' }], TotalRecordCount: 2 };
  } });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('Orbit');
  const more = page.locator('.catalog-view .mm-load-button');
  await more.waitFor();
  await more.scrollIntoViewIfNeeded();
  // Wait for delivery of a real intersection, then let React commit the resulting state.
  await more.evaluate(button => new Promise(resolve => {
    const observer = new IntersectionObserver(records => {
      if (!records.some(entry => entry.isIntersecting)) return;
      observer.disconnect();
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
    observer.observe(button);
  }));
  assert.deepEqual(reads, [['Orbit', 0]]);
  await more.click();
  await page.locator('.catalog-view .card-link').filter({ hasText: 'Orbit feature' }).waitFor();
  assert.deepEqual(reads, [['Orbit', 0], ['Orbit', 1]]);
  assert.equal(await more.count(), 0);
});

test('search distinguishes folders and collections from films with the same title', async t => {
  const { page } = await openSearchCatalog(t, { async readSearch(term) {
    const items = ['Folder', 'Movie', 'BoxSet'].map((Type, index) => ({
      Id: String(index + 5).repeat(32), Name: term, Type, IsFolder: Type !== 'Movie',
      ProductionYear: Type === 'Movie' ? 2025 : undefined, UserData: { IsFavorite: false },
    }));
    return { Items: items, TotalRecordCount: items.length };
  } });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  await page.getByRole('searchbox').fill('Voyage');
  // Loading placeholders share the dimensions and class of a real card.
  const cards = page.locator('.catalog-grid:visible').getByRole('article');
  await cards.nth(2).waitFor();
  assert.equal(await cards.getByText('Voyage', { exact: true }).count(), 3);
  assert.deepEqual(await cards.locator('.card-caption small').allTextContents(), ['Folder', '2025', 'Collection']);
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await cards.evaluateAll(cards => {
      const top = (card, selector) => card.querySelector(selector).getBoundingClientRect().top;
      return cards.length === 3 && cards.every(card => card.dataset.shape === 'poster' &&
        ['.card-art', '.card-caption', '.card-actions'].every(selector => Math.abs(top(card, selector) - top(cards[0], selector)) <= 1));
    }), 'Same-title cards share the same cover and caption baselines at ' + width);
  }
});

test('a search result opens the exact airing, rejects a changed time and schedules without tuning', async t => {
  const next = { Id: '3'.repeat(32), Type: 'Program', Name: 'Harbor bulletin', ChannelId: '4'.repeat(32),
    StartDate: new Date(Date.now() + 7200000).toISOString(), EndDate: new Date(Date.now() + 9000000).toISOString() };
  const guide = { row: { ...next, ChannelName: 'City station', ChannelNumber: '46', Overview: 'Local sailing conditions.' },
    saved: [], paths: [] };
  const { page, button } = await openSearchCatalog(t, { guide,
    readSearch: () => ({ Items: [next], TotalRecordCount: 1 }) });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox');
  await input.fill('Harbor');
  await input.press('Enter');
  const result = page.locator('.catalog-grid:visible article[data-kind=program] .card-link');
  await result.waitFor();
  guide.paths.length = 0;
  guide.row.StartDate = new Date(Date.now() + 3600000).toISOString();
  await result.click();
  await page.getByText(/The schedule or recording defaults changed/).waitFor();
  assert.equal(await button('Watch live').count(), 0);
  assert.equal(await button('Record this program').count(), 0);
  guide.row.StartDate = next.StartDate;
  await button('Retry').click();
  await page.getByText(guide.row.Overview).waitFor();
  assert.equal(await button('Watch live').count(), 0);
  await button('Record this program').click();
  await page.getByRole('status').filter({ hasText: 'Recording scheduled' }).waitFor();
  await page.getByText(guide.row.Overview).waitFor();
  assert.equal(await button('Record this program').count(), 0);
  assert.deepEqual(guide.saved.map(row => [row.ProgramId, row.ChannelId, row.StartDate]), [[next.Id, next.ChannelId, next.StartDate]]);
  const detail = '/LiveTv/Programs/' + next.Id;
  assert.deepEqual(guide.paths, [detail, detail, '/LiveTv/Timers/Defaults', '/LiveTv/Timers', detail]);
  const options = button('Program recording options');
  await options.click();
  const early = page.getByRole('textbox', { name: 'Start early (seconds)' });
  assert.equal(await early.inputValue(), '60');
  await button('Back').click();
  await options.and(page.locator(':focus')).waitFor();
  await options.click();
  await early.fill('42');
  await button('Save timer').click();
  await page.getByRole('status').filter({ hasText: 'Recording timer updated' }).waitFor();
  assert.equal(guide.saved.at(-1).PrePaddingSeconds, 42);
  await options.click();
  assert.equal(await early.inputValue(), '42');
  await button('Cancel recording').click();
  await button('Keep recording').click();
  assert.ok(guide.row.TimerId);
  await button('Cancel recording').click();
  await button('Confirm cancellation').click();
  await page.getByRole('status').filter({ hasText: 'Recording timer cancelled' }).waitFor();
  await button('Record this program').waitFor();
  assert.ok(!guide.row.TimerId);
  assert.ok(guide.paths.every(path => path === detail || path.startsWith('/LiveTv/Timers')));
  await button('Back').click();
  await result.waitFor();
  assert.equal(await input.inputValue(), 'Harbor');
});

test('search keeps profile tiles aligned and offers a way out of empty filters', async t => {
  const { page, button } = await openSearchCatalog(t);
  await page.setViewportSize({ width: 320, height: 640 });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox');
  await input.fill('Avery');
  await input.press('Enter');
  const results = page.locator('.catalog-grid:visible');
  const portraits = results.locator('article[data-kind=person][data-tile] .card-art');
  await portraits.nth(2).waitFor();
  assert.equal(await results.locator('.card-backdrop').count(), 0);
  const positions = await portraits.evaluateAll(tiles => tiles.map(tile => tile.getBoundingClientRect().top));
  assert.equal(positions[1], positions[2]);
  const types = page.getByRole('button', { name: /^Media type / });
  await types.click();
  await button('Clear all').click();
  await page.getByRole('checkbox', { name: 'TV shows', exact: true }).click();
  await button('Apply').click();
  await types.getByText('TV shows').waitFor();
  await input.focus();
  await keyboardInset(page, 320);
  await page.waitForFunction(() => {
    const empty = document.querySelector('.catalog-view .mm-empty-state');
    return empty?.getBoundingClientRect().bottom <= 320 && document.activeElement?.type === 'search';
  });
  await keyboardInset(page, 0);
  await button('Clear filters').click();
  await portraits.first().waitFor();
  assert.ok(await types.evaluate(node => node.matches(':focus')));
  await button('All libraries').click();
  await button('Local media').click();
  await page.locator('.mm-empty-state').getByRole('button', { name: 'Select all' }).click();
  await portraits.first().waitFor();
  assert.ok(await page.locator('.scope-adjust').evaluate(node => node.matches(':focus')));
  assert.equal(await input.inputValue(), 'Avery');
});

test('switching to local photos reveals matches and returning restores the library type filter', async t => {
  const { page, button } = await openSearchCatalog(t);
  await page.setViewportSize({ width: 320, height: 568 });
  await button('Files').click();
  const choose = page.waitForEvent('filechooser');
  await button('Choose files').click();
  const image = new PNG({ width: 16, height: 9 });
  image.data.fill(255);
  await (await choose).setFiles({
    name: 'North shore.png', mimeType: 'image/png', buffer: PNG.sync.write(image),
  });
  await button('Back to photos').click();
  await button('Media library').click();
  await button('Search').click();
  const input = page.getByRole('searchbox');
  await input.fill('North');
  const local = page.locator('.local-search-results').getByRole('button', { name: 'North shore.png' });
  await local.waitFor();
  const types = page.getByRole('button', { name: /^Media type / });
  await types.click();
  await button('Clear all').click();
  await page.getByRole('checkbox', { name: 'TV shows', exact: true }).click();
  await button('Apply').click();
  await local.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1024, height: 720 });
  await button('All libraries').click();
  await local.waitFor();
  await page.setViewportSize({ width: 280, height: 568 });
  await page.waitForFunction(() => {
    const chips = document.querySelector('.scope-chips');
    const active = chips.querySelector('button[aria-pressed=true]');
    const row = chips.getBoundingClientRect(), selected = active.getBoundingClientRect();
    return selected.left >= row.left - 1 && selected.right <= row.right + 1;
  });
  await page.setViewportSize({ width: 320, height: 568 });
  await types.click();
  assert.ok(await page.getByRole('checkbox', { name: 'Photos' }).isChecked());
  await button('Apply').click();
  await button('All libraries').click();
  await types.getByText('TV shows').waitFor();
  await local.waitFor({ state: 'hidden' });
  assert.equal(await input.inputValue(), 'North');
});

test('search opens credits across libraries and returns to the selected work and profile', async t => {
  const { page } = await openSearchCatalog(t);
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const input = page.getByRole('searchbox');
  await input.fill('Avery');
  await input.press('Enter');
  const results = page.locator('.catalog-grid:visible');
  const profile = results.locator('[data-kind=person] .card-link').filter({ hasText: 'Avery Day' });
  const credits = page.locator('.person-modal[open]');
  const movie = credits.locator('.card-link').filter({ hasText: 'Harbor' });
  await profile.click();
  const biography = credits.locator('.detail-synopsis button');
  await biography.click();
  await credits.getByText('Northbound').waitFor();
  await movie.click();
  await page.locator('.detail-sheet .detail-back').click();
  await credits.locator('.card-link:focus').filter({ hasText: 'Harbor' }).waitFor();
  assert.equal(await biography.getAttribute('aria-expanded'), 'true');
  await page.keyboard.press('Escape');
  await results.locator('.card-link:focus').filter({ hasText: 'Avery Day' }).waitFor();
  assert.equal(await input.inputValue(), 'Avery');
  await results.getByText('Avery Moss').click();
  await credits.getByText('No matches').waitFor();
  await page.keyboard.press('Escape');
  await input.fill('North Studios');
  await input.press('Enter');
  await results.locator('[data-shape=list]').getByText('North Studios').click();
  await credits.getByText('Northbound').waitFor();
  await movie.waitFor();
});

function audioPreference(dialog) {
  const control = dialog.getByRole('button', { name: /^Preferred audio language/ });
  return {
    control,
    async select(label) {
      await control.click();
      await dialog.page().getByRole('option', { name: label, exact: true }).click();
      assert.equal((await control.innerText()).trim(), label);
    },
  };
}

for (const lostReceipt of [false, true]) test(lostReceipt
  ? 'a gateway failure after clearing recent searches refreshes the account without replaying the write'
  : 'recent searches require account confirmation and clear the entire server history without marking items again', async t => {
  const dynamic = { rows: [{ Id: 'views', SectionType: 'userviews', Name: 'My Media' }], reads: 0, writes: [], lostReceipt,
    recent: Array.from({ length: 24 }, (_, i) => ({ Id: String(i + 100), Name: 'Recent film ' + i, Type: 'Movie' })) };
  const { page, user } = await openSearchCatalog(t, { emby: true, dynamic });
  await page.locator('.home-bar nav').getByRole('button', { name: 'Search' }).click();
  const catalog = page.locator('.catalog-view');
  const clear = catalog.getByRole('button', { name: 'Clear recent searches', exact: true });
  await clear.click();
  const dialog = page.getByRole('alertdialog');
  await dialog.getByText(/Clear all recent searches for .*Ava.*including items not shown here/).waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.deepEqual(dynamic.writes, []);
  assert.equal(await catalog.locator('.card-link').count(), 20);
  const reads = dynamic.reads;
  await clear.click();
  const refreshed = page.waitForResponse(response => new URL(response.url()).searchParams.get('WasSearched') === 'true');
  await dialog.getByRole('button', { name: 'Clear recent searches' }).click();
  assert.equal((await refreshed).status(), 200);
  await clear.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => !document.querySelector('.catalog-view .card-link'));
  if (lostReceipt) await catalog.getByRole('alert').waitFor();
  assert.ok(dynamic.reads > reads);
  assert.deepEqual(dynamic.writes, [{ path: '/Users/' + user + '/RecentlySearched/Delete', body: '' }]);
  assert.equal(dynamic.recent.length, 0);
});

test('dynamic home sections search scoped tags, save filters and choose playlists without entering identifiers', async t => {
  const dynamic = { rows: [{ Id: 'views', SectionType: 'userviews', Name: 'My Media' }],
    writes: [], searches: [], offsets: [] };
  const { page, button } = await openSearchCatalog(t, { emby: true, dynamic });
  await button('Customize home').click();
  const dialog = page.locator('.home-settings'), block = dialog.locator('.block-settings');
  const add = dialog.getByRole('button', { name: 'Add section', exact: true });
  async function choose(label, option, multiple = false) {
    await block.locator('.choice-menu').filter({ has: page.getByText(label, { exact: true }) }).locator('.choice-trigger').click();
    const menu = page.getByRole('dialog', { name: label, exact: true });
    await menu.getByRole('option', { name: option, exact: true }).click();
    if (multiple) await menu.getByRole('button', { name: 'Apply' }).click();
  }
  await add.click();
  await block.locator('.choice-trigger:focus').waitFor();
  await choose('Section', 'Items');
  await block.getByLabel('Name', { exact: true }).fill('High country');
  await choose('Media types', 'Movies', true);
  await choose('Library types', 'Movies', true);
  await choose('Watch status', 'Unplayed');
  await choose('Sort by', 'Release date');
  await block.getByRole('button', { name: /^Tags/ }).click();
  const tags = block.locator('.section-candidates').filter({ has: page.getByRole('searchbox') });
  await tags.getByRole('button', { name: 'Quiet' }).waitFor();
  await tags.getByRole('searchbox').fill('alp');
  await tags.getByRole('button', { name: 'Quiet' }).waitFor({ state: 'hidden' });
  await tags.getByRole('button', { name: 'Alpine' }).click();
  assert.ok(dynamic.searches.includes('alp'));
  await tags.getByRole('button', { name: 'Done' }).click();
  assert.ok(await block.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  const save = block.getByRole('button', { name: 'Save', exact: true });
  await save.click();
  const row = dialog.locator('.editor-row').filter({ hasText: 'High country' });
  await row.waitFor();
  await row.getByRole('button', { name: 'Edit section' }).and(page.locator(':focus')).waitFor();
  const [write] = dynamic.writes;
  assert.deepEqual(write.ItemTypes, ['Movie']);
  assert.deepEqual(write.Query, { CollectionTypes: ['movies'], IsPlayed: false, TagIds: ['101'] });
  assert.equal(write.SortBy, 'PremiereDate');
  await row.getByRole('button', { name: 'Edit section' }).click();
  await block.getByRole('button', { name: 'Watch status Unplayed' }).waitFor();
  await block.getByRole('button', { name: 'Tags · Alpine' }).waitFor();
  await block.getByRole('button', { name: 'Cancel' }).click();
  await row.getByRole('button', { name: 'Edit section' }).and(page.locator(':focus')).waitFor();
  await add.click();
  await choose('Section', 'Playlist');
  assert.ok(await save.isDisabled());
  await block.getByRole('button', { name: /^Playlist ·/ }).click();
  await block.getByRole('button', { name: 'Load more' }).click();
  await block.getByRole('button', { name: 'Weekend' }).click();
  assert.deepEqual(dynamic.offsets, [0, 1]);
  await save.click();
  await dialog.locator('.editor-row').nth(2).waitFor();
  assert.equal(dynamic.writes[1].ParentId, '702');
  assert.equal(dynamic.writes[1].SectionType, 'playlist');
  await dialog.locator('.editor-row').nth(2).getByRole('button', { name: 'Edit section' }).click();
  await block.getByRole('button', { name: 'Playlist · Weekend' }).waitFor();
  assert.deepEqual(dynamic.offsets, [0, 1]);
});

test('ranked source languages can be searched, reordered, read back and cleared with a keyboard', async t => {
  const writes = [];
  const { page, button } = await openSearchCatalog(t, {
    emby: true, dynamic: { rows: [{ Id: 'views', SectionType: 'userviews', Name: 'My Media' }], reads: 0, writes: [] },
    saveConfiguration: patch => { writes.push(patch); return 204; },
  });
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  await dialog.getByRole('button', { name: 'Display and playback' }).click();
  const audio = dialog.getByRole('group', { name: 'Preferred audio language', exact: true });
  const subtitles = dialog.getByRole('group', { name: 'Preferred subtitle language', exact: true });
  async function toggle(group, label, values) {
    await group.getByRole('button', { name: new RegExp('^' + label) }).press('Enter');
    const menu = page.getByRole('dialog', { name: label, exact: true });
    for (const value of values) {
      await menu.getByRole('searchbox').fill(value === 'French' ? 'fre' : value);
      await menu.getByRole('option', { name: value, exact: true }).press('Enter');
    }
    await menu.getByRole('button', { name: 'Apply' }).press('Enter');
    await menu.waitFor({ state: 'hidden' });
  }
  await toggle(audio, 'Preferred audio language', ['French', 'German', 'English']);
  await toggle(subtitles, 'Preferred subtitle language', ['English', 'French']);
  const order = group => group.locator('li bdi').allTextContents();
  assert.deepEqual(await order(audio), ['French', 'German', 'English']);
  const move = audio.getByRole('group', { name: 'German', exact: true }).getByRole('button', { name: 'Move up' });
  await move.press('Enter');
  assert.deepEqual(await order(audio), ['German', 'French', 'English']);
  assert.deepEqual(await order(subtitles), ['English', 'French']);
  await dialog.getByRole('button', { name: /^Subtitles /u }).click();
  await page.getByRole('option', { name: 'Prefer subtitles for deaf and hard-of-hearing viewers' }).click();
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  const saved = dialog.locator('footer').getByText('Saved', { exact: true });
  await save.click();
  await saved.waitFor();
  assert.equal(writes.length, 1);
  assert.equal(writes[0].AudioLanguagePreference, 'de,fr,en');
  assert.equal(writes[0].SubtitleLanguagePreference, 'en,fr');
  assert.equal(writes[0].SubtitleMode, 'HearingImpaired');
  assert.deepEqual(await order(audio), ['German', 'French', 'English']);
  await audio.getByRole('group', { name: 'French' }).getByRole('button', { name: 'Move up' }).press('Enter');
  await move.press('Enter');
  assert.equal(await save.isEnabled(), false);
  await toggle(audio, 'Preferred audio language', ['English', 'French', 'German']);
  await save.click();
  await saved.waitFor();
  assert.equal(writes.length, 2);
  assert.equal(writes[1].AudioLanguagePreference, '');
  assert.equal(writes[1].SubtitleLanguagePreference, 'en,fr');
  assert.deepEqual(await order(audio), []);
  assert.deepEqual(await order(subtitles), ['English', 'French']);
});

test('home settings keep language search and its result above the keyboard and restore focus to the selected language', async t => {
  const { page, button } = await openSearchCatalog(t);
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  await dialog.getByRole('button', { name: 'Display and playback' }).click();
  const { control } = audioPreference(dialog);
  await control.click();
  const menu = page.getByRole('dialog', { name: 'Preferred audio language', exact: true });
  const language = menu.getByRole('searchbox');
  await language.fill('fre');
  await menu.getByRole('option', { name: 'French' }).waitFor();
  const save = dialog.getByRole('button', { name: 'Save', exact: true });
  for (const [width, height] of [[568, 320], [274, 168], [354, 780]]) {
    await page.setViewportSize({ width, height });
    const inset = height === 320 ? 152 : 0;
    await keyboardInset(page, inset);
    await page.waitForFunction(limit => {
      const dialog = document.querySelector('.choice-panel[open][data-searchable]');
      const field = dialog.querySelector('input');
      return field === document.activeElement && dialog.scrollHeight <= dialog.clientHeight + 1 &&
        dialog.scrollWidth <= dialog.clientWidth + 1 &&
        [field, dialog.querySelector('[role=option]')].every(node => {
          const box = node.getBoundingClientRect();
          return box.top >= 0 && box.bottom <= limit && [box.top + 2, box.bottom - 2].every(y =>
            node.contains(document.elementFromPoint(box.x + box.width / 2, y)));
        });
    }, height - inset);
    assert.equal(await language.inputValue(), 'fre');
  }
  await language.press('Enter');
  await control.and(page.locator(':focus')).waitFor();
  assert.equal((await control.innerText()).trim(), 'French');
  assert.ok(await save.isEnabled());
  for (const selector of ['.navigate', 'footer button']) {
    assert.ok(await dialog.locator(selector).evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }));
  }
});

test('home settings only warn when leaving real changes behind', async t => {
  const { page, button } = await openSearchCatalog(t);
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  const save = dialog.locator('footer button');
  const sections = dialog.locator('.editor-row');
  await sections.nth(1).waitFor();
  const original = await sections.allInnerTexts();
  await sections.nth(0).getByRole('button', { name: 'Move down' }).press('Enter');
  assert.ok(await save.isEnabled());
  await sections.nth(1).getByRole('button', { name: 'Move up' }).press('Enter');
  assert.ok(await save.isDisabled());
  assert.deepEqual(await sections.allInnerTexts(), original);
  await dialog.getByRole('button', { name: 'My media', exact: true }).click();
  const library = dialog.locator('.home-library-row').first();
  await library.locator('summary').click();
  const exclude = library.locator('.setting-switch').last();
  await exclude.click();
  assert.ok(await save.isEnabled());
  await exclude.click();
  assert.ok(await save.isDisabled());
  await dialog.getByRole('button', { name: 'Display and playback' }).click();
  const language = audioPreference(dialog);
  const autoplay = dialog.locator('.home-editor .setting-switch').first();
  await language.select('German');
  await autoplay.click();
  await language.select('Any language');
  assert.ok(await save.isEnabled());
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Continue editing' }).click();
  await autoplay.click();
  assert.ok(await save.isDisabled());
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('alertdialog').count(), 0);
  await button('Customize home').and(page.locator(':focus')).waitFor();
});

test('Next Up validates the home history window and saves device preferences without an account write', async t => {
  const writes = [];
  const { page, button } = await openSearchCatalog(t, { saveConfiguration(value) { writes.push(value); return 204; } });
  const dialog = page.locator('.home-settings');
  const edit = async () => {
    await button('Customize home').click();
    await dialog.getByRole('button', { name: 'Display and playback' }).click();
  };
  await edit();
  const days = dialog.getByRole('spinbutton', { name: 'Days of watch history to use on Home' });
  const rewatch = dialog.getByRole('switch', { name: 'Include series you are watching again' });
  const save = dialog.locator('footer button');
  assert.equal(await days.inputValue(), '365');
  await rewatch.click();
  for (const value of ['', '1.5', '-1', '1001']) {
    await days.fill(value);
    await dialog.getByRole('alert').getByText('Enter a whole number from 0 to 1000.').waitFor();
    assert.ok(await save.isDisabled());
  }
  await days.fill('0');
  assert.ok(await save.isEnabled());
  await save.click();
  await dialog.locator('footer').getByText('Saved', { exact: true }).waitFor();
  await page.reload();
  await edit();
  assert.equal(await days.inputValue(), '0');
  assert.equal(await rewatch.getAttribute('aria-checked'), 'true');
  assert.ok(await save.isDisabled());
  assert.deepEqual(writes, []);
});

test('home settings and app settings share live device switches without a server draft', async t => {
  const { page, button } = await openSearchCatalog(t);
  await page.setViewportSize({ width: 1100, height: 780 });
  const settings = page.locator('.mm-settings-modal');
  const application = async () => {
    await page.locator('.home-bar .app-settings').click();
    await settings.getByRole('button', { name: 'Display and playback' }).click();
  };
  const spotlight = page.getByRole('switch', { name: 'Show a spotlight on Home' });
  const blur = page.getByRole('switch', { name: 'Blur unplayed episode synopses' });
  await application();
  await spotlight.click();
  assert.equal(await spotlight.getAttribute('aria-checked'), 'true');
  await page.keyboard.press('Escape');
  await settings.waitFor({ state: 'hidden' });
  await button('Customize home').click();
  const editor = page.locator('.home-settings');
  await editor.getByRole('button', { name: 'Display and playback' }).click();
  await editor.getByRole('heading', { name: 'This device · Saves automatically' }).waitFor();
  assert.equal(await spotlight.getAttribute('aria-checked'), 'true');
  await blur.click();
  assert.ok(await editor.locator('footer button').isDisabled());
  const switches = await editor.locator('.home-local-settings [role=switch]').allInnerTexts();
  await page.keyboard.press('Escape');
  await editor.waitFor({ state: 'hidden' });
  await application();
  assert.equal(await blur.getAttribute('aria-checked'), 'true');
  const appSwitches = await settings.locator('[role=switch]').allInnerTexts();
  assert.deepEqual(appSwitches.slice(0, switches.length), switches);
  await page.keyboard.press('Escape');
  await page.reload();
  await application();
  assert.equal(await spotlight.getAttribute('aria-checked'), 'true');
  assert.equal(await blur.getAttribute('aria-checked'), 'true');
});

test('home settings can merge and split two underlying libraries while a combined view is active', async t => {
  const writes = [];
  const { page, button } = await openSearchCatalog(t, { splitLibraries: true, saveConfiguration(value) {
    writes.push(value.GroupedFolders);
    return 204;
  } });
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  await dialog.getByRole('button', { name: 'My media', exact: true }).click();
  const group = dialog.getByRole('group', { name: 'Group libraries by media type' });
  const east = group.getByRole('switch', { name: 'Drama East' });
  const west = group.getByRole('switch', { name: 'Drama West' });
  const save = dialog.locator('footer button');
  await dialog.locator('.home-library-summary').getByText('Drama East', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.home-library-row').count(), 2);
  await east.click();
  await east.click();
  assert.ok(await save.isDisabled());
  await east.press('Space');
  await west.click();
  await save.click();
  await dialog.getByText('Saved', { exact: true }).waitFor();
  await dialog.locator('.home-library-summary').getByText('Drama', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.home-library-row').count(), 1);
  assert.equal(await east.getAttribute('aria-checked'), 'true');
  assert.equal(await west.getAttribute('aria-checked'), 'true');
  await west.click();
  await save.click();
  await dialog.locator('.home-library-summary').getByText('Drama East', { exact: true }).waitFor();
  assert.equal(await dialog.locator('.home-library-row').count(), 2);
  assert.equal(await west.getAttribute('aria-checked'), 'false');
  assert.deepEqual(writes, [['c'.repeat(32), 'd'.repeat(32)], ['c'.repeat(32)]]);
});

test('home settings reveal conflicts without overwriting newer preferences', async t => {
  const writes = [];
  const { page, button, changeConfiguration } = await openSearchCatalog(t, { saveConfiguration(value) {
    writes.push(value);
    return 204;
  } });
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  const display = dialog.getByRole('button', { name: 'Display and playback' });
  await display.click();
  const language = audioPreference(dialog);
  await language.select('English');
  changeConfiguration({ AudioLanguagePreference: 'fra' });
  await page.setViewportSize({ width: 274, height: 168 });
  await dialog.locator('footer button').press('Enter');
  const alert = dialog.getByRole('alert');
  const refresh = alert.getByRole('button', { name: 'Reload' });
  await refresh.and(page.locator(':focus')).waitFor();
  assert.ok(await dialog.locator('footer button').isDisabled());
  assert.ok(await alert.evaluate(node => {
    const box = node.getBoundingClientRect(), view = node.parentElement.getBoundingClientRect();
    return box.top >= view.top - 1 && box.bottom <= view.bottom + 1;
  }));
  await page.keyboard.press('Enter');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Continue editing' }).click();
  assert.equal((await language.control.innerText()).trim(), 'English');
  await refresh.press('Enter');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard changes' }).click();
  await display.and(page.locator(':focus')).waitFor();
  assert.equal((await language.control.innerText()).trim(), 'French');
  assert.equal(await alert.count(), 0);
  assert.equal(writes.length, 0);
});

test('home settings retry failed saves in place and preserve the reading position', async t => {
  const writes = [], first = Promise.withResolvers();
  const { page, button } = await openSearchCatalog(t, { saveConfiguration(value) {
    writes.push(value);
    return writes.length === 1 ? first.promise : 204;
  } });
  await page.setViewportSize({ width: 354, height: 566 });
  await button('Customize home').click();
  const dialog = page.locator('.home-settings');
  const display = dialog.getByRole('button', { name: 'Display and playback' });
  await display.click();
  const language = audioPreference(dialog);
  await language.select('German');
  const body = dialog.locator('.home-settings-body');
  const position = await body.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop; });
  assert.ok(position > 0);
  const save = dialog.locator('footer button');
  try {
    await save.press('Enter');
    await dialog.locator('footer button[aria-busy=true]:focus').waitFor();
    await page.keyboard.press('Enter');
  } finally { first.resolve(503); }
  const retry = dialog.getByRole('button', { name: 'Retry' });
  await retry.and(page.locator(':focus')).waitFor();
  assert.equal((await language.control.innerText()).trim(), 'German');
  assert.equal(await body.evaluate(node => node.scrollTop), position);
  assert.equal(await retry.getAttribute('aria-describedby'), await dialog.getByRole('alert').getAttribute('id'));
  for (const [width, height] of [[274, 168], [354, 566]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const dialog = document.querySelector('.home-settings');
      return dialog.scrollWidth <= dialog.clientWidth + 1 && dialog.scrollHeight <= dialog.clientHeight + 1 &&
        ['footer button', 'footer [role=alert]', '.navigate'].every(selector => {
          const node = dialog.querySelector(selector), box = node.getBoundingClientRect();
          return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
        });
    });
  }
  const beforeRetry = await body.evaluate(node => node.scrollTop);
  await page.keyboard.press('Enter');
  const saved = dialog.locator('footer').getByText('Saved', { exact: true });
  await saved.waitFor();
  await display.and(page.locator(':focus')).waitFor();
  assert.equal((await language.control.innerText()).trim(), 'German');
  assert.equal(await body.evaluate(node => node.scrollTop), beforeRetry);
  assert.equal(await save.count(), 0);
  assert.equal(await dialog.getByRole('alert').count(), 0);
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[1], writes[0]);
  assert.equal(writes[1].AudioLanguagePreference, 'deu');
  await language.select('English');
  assert.equal(await saved.count(), 0);
  assert.ok(await save.isEnabled());
  await language.select('German');
  assert.ok(await save.isDisabled());
  await page.keyboard.press('Escape');
  await button('Customize home').and(page.locator(':focus')).waitFor();
});

test('changing a grid, closing its filters and reordering its home shelf close only their own response bodies', { timeout: 60000 }, async t => {
  const home = pendingItemPage(), grid = pendingItemPage(), filters = pendingItemPage();
  const delayed = { home, grid, filters };
  const { page, button, browseByLetter, titlePages } = await openSearchCatalog(t, { delayed });
  await browseByLetter('D');
  await Promise.all([home.started, grid.started]);
  await page.locator('.catalog-applied [data-condition=letter]').press('Enter');
  await grid.verifyCancelled();
  const first = page.locator('.catalog-grid[aria-busy=false] .card-link').first();
  await first.waitFor();
  assert.equal(titlePages.at(-1).has('NameStartsWith'), false);
  await button('Filters').click();
  await filters.started;
  await page.keyboard.press('Escape');
  await filters.verifyCancelled();
  delayed.filters = undefined;
  await button('Filters').click();
  await page.locator('.catalog-filter-modal').getByRole('button', { name: 'Year Any' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(home.disconnected, false);
  delayed.home = undefined;
  await button('Descending').click();
  await home.verifyCancelled();
  await first.waitFor();
  assert.equal(titlePages.at(-1).get('SortOrder'), 'Descending');
});

test('a letter filter survives other filter changes and reversing title order', async t => {
  const { page, button, titlePages, browseByLetter } = await openSearchCatalog(t);
  await page.setViewportSize({ width: 320, height: 568 });
  await browseByLetter('D');
  const grid = page.locator('.catalog-grid[aria-busy=false] .card-link').first();
  const chips = page.locator('.catalog-applied');
  const letter = chips.locator('[data-condition=letter]');
  await grid.waitFor();
  assert.equal(await letter.innerText(), 'D');
  assert.ok(await page.locator('.catalog-summary span').evaluate(node => node.scrollWidth <= node.clientWidth));
  await button('Filters').click();
  const dialog = page.locator('.catalog-filter-modal');
  await dialog.getByRole('button', { name: 'Year Any' }).click();
  const menu = page.locator('.choice-panel[open]');
  await menu.getByRole('option', { name: '2025' }).press('Enter');
  await menu.getByRole('button', { name: 'Apply' }).press('Enter');
  await dialog.getByRole('button', { name: 'Apply' }).click();
  await grid.waitFor();
  assert.deepEqual(await chips.locator('bdi').allTextContents(), ['D', 'Year 2025']);
  assert.equal(titlePages.at(-1).get('NameStartsWith'), 'D');
  assert.equal(titlePages.at(-1).get('Years'), '2025');
  await chips.locator('[data-condition=years]').press('Enter');
  await letter.and(page.locator(':focus')).waitFor();
  await grid.waitFor();
  assert.equal(titlePages.at(-1).has('Years'), false);
  await button('Descending').click();
  await grid.waitFor();
  assert.equal(titlePages.at(-1).get('SortOrder'), 'Descending');
  assert.equal(titlePages.at(-1).get('NameStartsWith'), 'D');
  await letter.press('Enter');
  await button('A–Z').and(page.locator(':focus')).waitFor();
  await grid.waitFor();
  assert.equal(titlePages.at(-1).has('NameStartsWith'), false);
  assert.equal(await chips.count(), 0);
});

test('alphabet jumps and previous pages can be retried without losing the current position', async t => {
  const { page, button, browseByLetter, indexes, user } = await openSearchCatalog(t, { emby: true });
  await browseByLetter('D');
  const catalog = page.locator('.catalog-view'), grid = catalog.locator('.catalog-grid');
  await grid.getByText('Drama 11', { exact: true }).waitFor();
  assert.ok(indexes.length > 0);
  for (const query of indexes) {
    assert.equal(query.get('UserId'), user);
    assert.equal(query.get('IncludeItemTypes'), 'Series');
    for (const field of ['SortBy', 'Limit', 'StartIndex', 'NameStartsWithOrGreater', 'Fields', 'EnableImageTypes', 'ImageTypeLimit'])
      assert.equal(query.has(field), false);
  }
  const previous = button('Previous page');
  await previous.waitFor();
  const top = node => node.getBoundingClientRect().top;
  assert.ok(await grid.evaluate(top) - await previous.evaluate(node => node.getBoundingClientRect().bottom) >= 8);
  const failOnce = match => page.route(url => url.pathname.endsWith('/Items') && match(url.searchParams),
    route => route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' } }), { times: 1 });
  await failOnce(query => query.get('Limit') === '11');
  await previous.press('Enter');
  const retry = catalog.locator('.catalog-notice button:focus');
  await retry.waitFor();
  assert.ok(await retry.evaluate(top) < await grid.evaluate(top));
  assert.ok(await grid.evaluate(top) < page.viewportSize().height / 2);
  await retry.press('Enter');
  await grid.locator('.card-link:focus').getByText('Archive 0', { exact: true }).waitFor();
  assert.equal(await grid.locator('.card-link').count(), 59);
  assert.equal(await previous.count(), 0);
  assert.equal(await catalog.locator('.catalog-notice').count(), 0);
  // Repeat the jump after prepending the eleven earlier series. Keep both pages.
  await button('A–Z').press('Enter');
  await page.locator('.alphabet-grid button:focus').filter({ hasText: /^D$/ }).press('Enter');
  const destination = grid.locator('.card-link').filter({ hasText: 'Drama 11' });
  await destination.and(page.locator(':focus')).waitFor();
  const atTop = node => {
    const y = node.getBoundingClientRect().top;
    return y >= document.querySelector('.home-bar').getBoundingClientRect().bottom && y < innerHeight / 3;
  };
  assert.ok(await destination.evaluate(atTop));
  await page.setViewportSize({ width: 1200, height: 820 });
  await destination.press('Home');
  await grid.locator('.card-link:focus').getByText('Archive 0', { exact: true }).waitFor();
  const jump = name => page.locator('.catalog-alphabet').getByRole('button', { name, exact: true });
  assert.deepEqual(await page.locator('.catalog-alphabet button').allTextContents(), ['A', 'D']);
  await jump('D').click();
  assert.ok(await destination.evaluate(atTop));
  assert.equal(await grid.locator('.card-link').count(), 59);
  await failOnce(query => query.get('NameStartsWithOrGreater') === 'A');
  await jump('A').press('Enter');
  await catalog.locator('.catalog-notice').waitFor();
  await jump('A').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await grid.getByText('Archive 0', { exact: true }).waitFor();
  assert.equal(await catalog.locator('.catalog-notice').count(), 0);
  assert.equal(await jump('A').and(page.locator(':focus')).count(), 1);
});

test('narrow episode cards preserve titles, actions and mixed search filters across sizes', async t => {
  const { page, button, mutations, searches, film, user, episode, delayViews } = await openSearchCatalog(t);
  await button('Drama').click();
  const tabs = page.locator('.catalog-view .catalog-tabs');
  await tabs.getByRole('button', { name: 'TV shows', exact: true }).waitFor();
  assert.equal(await tabs.getByRole('button', { name: 'Episodes', exact: true }).count(), 0);
  await page.locator('.catalog-tools .choice-trigger').filter({ hasText: 'Air date' }).waitFor();
  assert.equal(await page.locator('.catalog-tools button[aria-pressed]').first().getAttribute('aria-pressed'), 'true');
  await button('Sort by Air date').click();
  await page.getByRole('option', { name: 'Title', exact: true }).click();
  await page.locator('.catalog-grid .card-link').first().waitFor();
  const posters = page.locator('.catalog-grid .media-card');
  await posters.nth(1).getByText('Drama 1: Across the mountains', { exact: true }).waitFor();
  const visibleCard = (index, shape, control = '.card-link') => page.waitForFunction(([index, shape, control]) => {
    const card = document.querySelectorAll('.catalog-grid .media-card')[index];
    if (card?.dataset.shape !== shape || !card.querySelector(control + ':focus')) return false;
    const art = card.querySelector('.card-art').getBoundingClientRect();
    const menu = card.querySelector('.card-actions');
    const box = menu.getBoundingClientRect();
    return Math.abs(art.height / art.width - 1.5) < .02 &&
      [art.top + 2, art.bottom - 2].every(y => card.contains(document.elementFromPoint(art.left + art.width / 2, y))) &&
      menu.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }, [index, shape, control]);
  await posters.nth(1).locator('.card-link').focus();
  await page.setViewportSize({ width: 568, height: 320 });
  await visibleCard(1, 'list');
  await page.setViewportSize({ width: 844, height: 390 });
  await posters.nth(19).locator('.card-link').focus();
  await visibleCard(19, 'list');
  await posters.nth(19).locator('.card-actions').click();
  const actions = page.locator('.card-menu[open] [data-scroll]');
  await actions.locator('button:focus').waitFor();
  const menuThumb = page.locator('.card-menu[open] .card-menu-thumb');
  assert.ok(await menuThumb.evaluate(node => node.offsetWidth < node.offsetHeight), 'A compact poster retains its portrait cover');
  assert.ok(await actions.evaluate(list => list.scrollHeight <= list.clientHeight + 1));
  await page.keyboard.press('End');
  await actions.getByRole('button', { name: 'Add to playlist' }).and(page.locator(':focus')).waitFor();
  await page.setViewportSize({ width: 274, height: 168 });
  await page.waitForFunction(() => {
    const body = document.querySelector('.card-menu[open] [data-above]');
    const row = body?.querySelector('button:focus')?.getBoundingClientRect();
    return row && row.top >= body.getBoundingClientRect().top - 1 && row.bottom <= body.getBoundingClientRect().bottom + 1;
  });
  await page.keyboard.press('Escape');
  await visibleCard(19, 'list', '.card-actions');
  await posters.nth(19).locator('.card-link').focus();
  await page.keyboard.press('End');
  await visibleCard(35, 'list');
  for (const [width, height, shape] of [[354, 760, 'poster'], [274, 168, 'list'], [354, 760, 'poster']]) {
    await page.setViewportSize({ width, height });
    await visibleCard(35, shape);
  }
  await page.keyboard.press('Home');
  await visibleCard(0, 'poster');
  const switchLayout = async (before, after) => {
    await button('View').click();
    await button('View ' + before).click();
    await page.getByRole('option', { name: after, exact: true }).click();
  };
  for (const [before, after] of [['Posters', 'Square'], ['Square', 'Landscape'], ['Landscape', 'Banners']]) {
    assert.ok(await posters.evaluateAll(items => {
      const [short, long] = items;
      const rect = (node, selector) => node.querySelector(selector).getBoundingClientRect();
      const title = rect(long, '.card-caption > bdi');
      const menu = rect(long, '.card-actions');
      const line = parseFloat(getComputedStyle(long.querySelector('.card-caption > bdi')).lineHeight);
      return Math.abs(title.height - 2 * line) < 1 && title.bottom <= rect(long, 'small').top &&
        Math.abs(rect(short, '.card-caption > bdi').height - line) < 1 &&
        Math.abs(rect(short, 'small').top - rect(long, 'small').top) < 1 &&
        long.querySelector('.card-link').contains(document.elementFromPoint(title.right - 12, title.bottom - 3)) &&
        long.querySelector('.card-actions').contains(document.elementFromPoint(menu.right - 12, menu.bottom - 4));
    }), before + ' wrap titles without covering the year or handing title taps to the menu');
    await switchLayout(before, after);
    await page.keyboard.press('Escape');
    await page.locator('.catalog-view-popover').waitFor({ state: 'hidden' });
  }
  assert.equal(await page.locator('.catalog-grid').evaluate(grid => grid.style.getPropertyValue('--columns')), '1');
  await switchLayout('Banners', 'List');
  const checkListHeight = () => page.waitForFunction(() => {
    const grid = document.querySelector('.catalog-grid:has([data-shape=list])');
    if (grid?.childElementCount !== 36) return false;
    const row = grid.firstElementChild.getBoundingClientRect().height;
    const gap = parseFloat(getComputedStyle(grid).rowGap);
    const long = grid.children[1].getBoundingClientRect().height;
    return Math.abs(grid.getBoundingClientRect().height - (row + gap) * (grid.childElementCount - 1) - long) < 1;
  });
  await checkListHeight();
  await button('Card size Medium').click();
  await page.getByRole('option', { name: 'Small', exact: true }).click();
  await checkListHeight();
  await page.keyboard.press('Escape');
  await posters.first().locator('.card-actions').click();
  assert.ok(await menuThumb.evaluate(node => node.offsetWidth > node.offsetHeight), 'A list row retains its wide thumbnail');
  await page.keyboard.press('Escape');
  await tabs.getByRole('button', { name: 'Upcoming', exact: true }).click();
  await page.locator('.catalog-grid [data-shape=landscape] .episode-caption').waitFor();
  assert.equal(await page.locator('.catalog-summary').innerText(), 'Showing 1 item');
  assert.ok(await tabs.evaluate(nav => {
    const active = nav.querySelector('[aria-pressed=true]').getBoundingClientRect();
    const view = nav.parentElement.querySelector('.catalog-tools button').getBoundingClientRect();
    const rail = nav.getBoundingClientRect();
    return active.right <= rail.right - parseFloat(getComputedStyle(nav).scrollPaddingInlineEnd) + 1 &&
      rail.right <= view.left && Math.abs(view.top + view.height / 2 - active.top - active.height / 2) < 1;
  }), 'The selected tab stays clear of the fade and shares the row with the view button');
  await tabs.getByRole('button', { name: 'TV shows', exact: true }).click();
  await checkListHeight();
  assert.equal(await page.locator('.catalog-grid').evaluate(grid => grid.style.getPropertyValue('--user-cards-size-adjust')), '1');
  await button('Home').click();
  const seriesShelf = page.locator('.home-row[data-shelf=series] .card-link').first();
  await seriesShelf.getByText('Drama 0', { exact: true }).waitFor();
  await page.reload();
  await seriesShelf.getByText('Drama 0', { exact: true }).waitFor();
  await button('Drama').click();
  await button('Sort by Title').waitFor();
  const indexPicker = button('A–Z');
  await indexPicker.waitFor();
  for (const width of [320, 390, 910]) {
    await page.setViewportSize({ width, height: 844 });
    assert.ok(await page.locator('.catalog-tools').evaluate(node => {
      const sort = node.querySelector('.choice-trigger span');
      return sort.scrollWidth <= sort.clientWidth && [...node.querySelectorAll('button')].every(button => {
        const rect = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(rect.right - 6, rect.top + rect.height / 2));
      });
    }));
  }
  await indexPicker.click();
  const letterFocus = value => page.locator('.alphabet-grid button:focus, .catalog-alphabet button:focus')
    .filter({ hasText: new RegExp('^' + value + '$') }).waitFor();
  await letterFocus('#');
  await page.keyboard.press('ArrowRight');
  await letterFocus('A');
  await page.locator('.alphabet-grid').getByRole('button', { name: 'D', exact: true }).click();
  await page.locator('.catalog-grid[aria-busy=false]').waitFor();
  assert.ok(await indexPicker.evaluate(node => node.matches(':focus')));
  await indexPicker.press('Enter');
  await letterFocus('D');
  await page.setViewportSize({ width: 1280, height: 844 });
  await page.keyboard.press('Escape');
  await page.locator('.catalog-alphabet button[aria-pressed=true]:focus').waitFor();
  await page.keyboard.press('ArrowDown');
  await letterFocus('E');
  await page.keyboard.press('End');
  await letterFocus('Z');
  await page.setViewportSize({ width: 354, height: 760 });
  await indexPicker.and(page.locator(':focus')).waitFor();
  const upcoming = tabs.getByRole('button', { name: 'Upcoming', exact: true });
  const firstTab = tabs.getByRole('button').first();
  await firstTab.press('End');
  assert.ok(await tabs.evaluate(node => {
    const last = node.lastElementChild;
    return last.matches(':focus-visible') && last.getBoundingClientRect().right <= node.getBoundingClientRect().right + 1 &&
      getComputedStyle(last, '::before').backgroundColor !== getComputedStyle(node.firstElementChild, '::before').backgroundColor;
  }));
  await page.keyboard.press('Home');
  assert.equal(await firstTab.getAttribute('aria-pressed'), 'true');
  assert.ok(await firstTab.evaluate(node => node.matches(':focus-visible')));
  await upcoming.click();
  const caption = page.locator('.catalog-grid .episode-caption');
  await caption.waitFor();
  const line = index => caption.locator('bdi').nth(index).boundingBox();
  assert.deepEqual(await caption.locator('bdi').allTextContents(), ['S2E22', 'The Crossing']);
  assert.ok((await line(1)).y < (await line(0)).y);
  assert.ok(await caption.locator('bdi').last().evaluate(node => node.clientWidth >= node.scrollWidth));
  const box = await tabs.boundingBox();
  await page.mouse.move(box.x + box.width - 30, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + 30, box.y + box.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.ok(await tabs.evaluate(node => node.scrollLeft > 0));
  assert.equal(await upcoming.getAttribute('aria-pressed'), 'true');
  await page.setViewportSize({ width: 1280, height: 820 });
  await page.waitForFunction(() => {
    const [code, title] = document.querySelectorAll('.catalog-grid .episode-caption bdi');
    return title && code.getBoundingClientRect().top === title.getBoundingClientRect().top;
  });
  const card = page.locator('.catalog-grid .media-card').first();
  const art = card.locator('.card-art');
  const episodeTitle = caption.locator('bdi').last();
  const animations = () => episodeTitle.evaluate(node => node.getAnimations({ subtree: true }).length);
  await episodeTitle.evaluate(node => { node.style.maxWidth = '52px'; });
  await episodeTitle.hover();
  assert.equal(await animations(), 0, 'Reduced motion keeps a truncated title still');
  assert.equal(await episodeTitle.getAttribute('title'), 'The Crossing');
  await page.mouse.move(0, 0);
  const initial = await art.boundingBox();
  const titleY = (await caption.boundingBox()).y;
  await art.hover({ position: { x: 20, y: 30 } });
  await card.locator('.card-play').waitFor();
  assert.deepEqual(await art.boundingBox(), initial, 'Reduced motion keeps the poster still');
  await page.mouse.move(0, 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await episodeTitle.hover();
  assert.ok(await episodeTitle.evaluate(node => {
    const animation = node.getAnimations({ subtree: true })[0];
    if (!animation || animation.effect.getTiming().iterations !== Infinity) return false;
    animation.currentTime = 1200;
    return node.firstElementChild.getBoundingClientRect().left < node.getBoundingClientRect().left;
  }));
  await episodeTitle.evaluate(node => node.style.removeProperty('max-width'));
  await page.waitForFunction(() => !document.querySelector('.episode-caption [data-repeat]'));
  assert.equal(await animations(), 0, 'A complete title stays still after resizing');
  await art.hover({ position: { x: 20, y: 30 } });
  await card.locator('.card-play').waitFor();
  await card.evaluate(async node => { await Promise.all(node.getAnimations({ subtree: true }).filter(a => a.transitionProperty === 'scale').map(a => a.finished)); });
  const bounds = await art.boundingBox();
  assert.ok(bounds.width > initial.width && bounds.height > initial.height);
  assert.equal((await caption.boundingBox()).y, titleY);
  const shortcuts = await card.locator('.card-shortcuts').boundingBox();
  for (const prop of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(shortcuts[prop] - bounds[prop]) < 1);
  assert.ok(await art.evaluate((node, left) => node.contains(document.elementFromPoint(left - 1, node.getBoundingClientRect().top + 20)), initial.x));
  await art.click({ button: 'right', position: { x: 20, y: 30 } });
  const menu = page.locator('.card-menu');
  const location = await menu.boundingBox();
  assert.ok(Math.abs(location.x - bounds.x - 20) <= 8 && Math.abs(location.y - bounds.y - 30) <= 8);
  await page.keyboard.press('End');
  assert.ok(await menu.locator('.mm-scope-item').last().evaluate(node => document.activeElement === node));
  await page.keyboard.press('Escape');
  await card.locator('.card-link').press('Shift+F10');
  await menu.waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(mutations, []);
  await art.hover({ position: { x: 24, y: 24 } });
  const existingCard = await card.elementHandle();
  await card.locator('.card-shortcuts [title="Favorite"]').click();
  await card.locator('.card-shortcuts [aria-pressed=true]').waitFor({ state: 'attached' });
  assert.ok(await card.evaluate((node, previous) => node === previous, existingCard));
  await card.locator('.card-actions').click();
  await menu.getByRole('button', { name: 'Mark as played' }).click();
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await card.locator('.card-actions').evaluate(node => node.matches(':focus')));
  assert.deepEqual(mutations, [['POST', '/UserFavoriteItems/' + episode], ['POST', '/Users/' + user + '/PlayedItems/' + episode]]);
  await page.keyboard.press('Control+k');
  await page.getByRole('searchbox').fill('North');
  const results = page.locator('.catalog-grid:visible');
  await results.locator('.card-link').filter({ hasText: 'Northbound' }).waitFor();
  assert.ok(await page.getByRole('searchbox').evaluate(node => node.matches(':focus')));
  await page.keyboard.press('Enter');
  await results.locator('.card-link:focus').filter({ hasText: 'Northbound' }).waitFor();
  assert.deepEqual(searches.at(-1), [null, 'Season,Episode']);
  assert.equal(await results.locator('.episode-caption').count(), 0);
  const types = page.getByRole('button', { name: /^Media type / });
  const seasonCard = results.locator('.card-link').filter({ hasText: 'Winter' });
  assert.equal(await seasonCard.count(), 0);
  await types.click();
  const episodesFilter = page.getByRole('checkbox', { name: 'Episodes', exact: true });
  const seasonsFilter = page.getByRole('checkbox', { name: 'Seasons', exact: true });
  assert.equal(await episodesFilter.isChecked(), false);
  assert.equal(await seasonsFilter.isChecked(), false);
  await episodesFilter.click();
  await button('Apply').click();
  await results.locator('.episode-caption').waitFor();
  assert.deepEqual(searches.at(-1), [null, 'Season']);
  await page.setViewportSize({ width: 320, height: 640 });
  await types.click();
  const filter = page.getByRole('dialog', { name: /^Media type/ });
  const aligned = await filter.evaluate(node => {
    const rect = selector => node.querySelector(selector).getBoundingClientRect();
    const left = rect('header span').left;
    return [rect('.scope-filter-actions').left, rect('.search-check').left, rect('footer button').left].every(x => Math.abs(x - left) < 1)
      && Math.abs(rect('.search-filter-options button:nth-child(2) .search-check').left - rect('footer .primary').left) < 1
      && [...node.querySelectorAll('.scope-filter-actions button + button')].every(button => getComputedStyle(button, '::before').width === '1px');
  });
  assert.ok(aligned);
  const typeChoices = filter.getByRole('checkbox');
  const selectTypes = filter.getByRole('button', { name: 'Select all' });
  await page.setViewportSize({ width: 568, height: 224 });
  await filter.locator('[data-choice-grid][data-below]').waitFor();
  await selectTypes.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('ArrowDown');
  await typeChoices.first().and(page.locator(':focus')).waitFor();
  await page.keyboard.press('ArrowRight');
  await typeChoices.nth(1).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('End');
  await typeChoices.last().and(page.locator(':focus')).waitFor();
  await filter.locator('[data-choice-grid][data-above]:not([data-below])').waitFor();
  assert.ok(await typeChoices.last().evaluate(node => {
    const box = node.getBoundingClientRect();
    return node.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 3));
  }));
  await page.keyboard.press('Home');
  await selectTypes.and(page.locator(':focus')).waitFor();
  await filter.locator('[data-choice-grid][data-below]:not([data-above])').waitFor();
  await page.setViewportSize({ width: 320, height: 640 });
  await button('Clear all').click();
  assert.ok(await button('Apply').isDisabled());
  await seasonsFilter.press('Space');
  await button('Apply').click();
  await seasonCard.waitFor();
  assert.deepEqual(searches.at(-1), ['Season', null]);
  assert.deepEqual(await results.locator('.card-caption small').allTextContents(), ['Season 1', 'Winter']);
  await types.click();
  await button('Select all').click();
  await button('Cancel').click();
  await types.click();
  assert.ok(await seasonsFilter.isChecked());
  assert.equal(await episodesFilter.isChecked(), false);
  await button('Default').click();
  await button('Apply').click();
  await results.locator('.card-link').filter({ hasText: 'Northbound' }).waitFor();
  assert.equal(await seasonCard.count(), 0);
  assert.deepEqual(searches.at(-1), [null, 'Season,Episode']);
  await button('Back').click();
  await caption.waitFor();
  assert.equal(await upcoming.getAttribute('aria-pressed'), 'true');
  await page.keyboard.press('Control+k');
  assert.ok(await page.getByRole('searchbox').evaluate(node => node.matches(':focus') &&
    node.selectionStart === 0 && node.selectionEnd === node.value.length && node.value === 'North'));
  assert.deepEqual(await page.locator('.home-bar nav [aria-current=page]').allTextContents(), ['Search']);
  const query = page.getByRole('searchbox');
  await query.press('Escape');
  assert.equal(await query.inputValue(), '');
  assert.ok(await query.evaluate(node => node.matches(':focus')));
  const width = (await query.boundingBox()).width;
  await query.fill('North');
  assert.equal((await query.boundingBox()).width, width);
  await query.press('Control+k');
  assert.ok(await query.evaluate(node => node.selectionStart === 0 && node.selectionEnd === node.value.length));
  await query.press('Enter');
  await results.locator('.card-link:focus').filter({ hasText: 'Northbound' }).waitFor();
  await page.locator('.catalog-search .search-clear').click();
  assert.ok(await query.evaluate(node => node.matches(':focus') && !node.value));

  // Return to the still-mounted result before the playback refresh completes.
  await query.fill(film.Name);
  await query.press('Enter');
  const result = results.locator('.card-link').filter({ hasText: film.Name });
  await result.press('Enter');
  await button('Start playback').click();
  await page.locator('.mm-player-error-card .primary').waitFor();
  const holdViews = delayViews();
  await videoBack(page).click();
  await page.locator('.detail-start .start:enabled').waitFor();
  await page.keyboard.press('Escape');
  await results.locator('.card-link:focus').filter({ hasText: film.Name }).waitFor();
  const original = await result.elementHandle();
  try {
    assert.equal(await results.getAttribute('aria-busy'), 'true');
    assert.ok(await original.evaluate(node => node === document.activeElement));
    film.ProductionYear = 2021;
  } finally { holdViews.resolve(); }
  await result.getByText('2021').waitFor();
  assert.equal(await results.getAttribute('aria-busy'), 'false');
  assert.ok(await original.evaluate(node => node === document.activeElement));
  assert.equal(await query.inputValue(), film.Name);
});

test('a folder breadcrumb returns to the selected ancestor and removes deeper pages from Back', { timeout: 60000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const [user, root, year, trip, film] = ['1', '2', '3', '4', '5'].map(n => n.repeat(32));
  const requests = [];
  const children = new Map([
    [root, { Id: year, Name: '2025', Type: 'Folder', IsFolder: true }],
    [year, { Id: trip, Name: 'Trip', Type: 'Folder', IsFolder: true }],
    [trip, { Id: film, Name: 'Waterfall', Type: 'Video' }],
  ]);
  const api = await listen(t, createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (path === '/Users/AuthenticateByName') return json({
      User: { Id: user, Name: 'Ava' }, ServerId: 'film-server', AccessToken: 'login',
    });
    if (path === '/Users/' + user) return json({ Id: user, Configuration: {} });
    if (path === '/UserViews') return json({ Items: [{ Id: root, Name: 'Archive', CollectionType: 'homevideos' }] });
    if (path === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(Array.from({ length: 10 },
      (_, i) => ['homesection' + i, i ? 'none' : 'smalllibrarytiles'])) });
    if (path.endsWith('/Items')) {
      const id = url.searchParams.get('ParentId');
      requests.push([id, url.searchParams.has('Recursive')]);
      return json({ Items: [children.get(id)], TotalRecordCount: 1 });
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const entry = name => page.locator('.catalog-grid .card-link:visible').filter({ hasText: name });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await button('Sign in').click();
  await button('Archive').click();
  await entry('2025').click();
  await entry('Trip').click();
  await entry('Waterfall').waitFor();
  assert.deepEqual(requests, [[root, false], [year, false], [trip, false]]);
  await page.keyboard.press('Alt+ArrowLeft');
  await entry('Trip').waitFor();
  await page.waitForFunction(() => document.activeElement?.textContent?.includes('Trip'));
  await page.keyboard.press('Alt+ArrowLeft');
  await entry('2025').waitFor();
  await page.keyboard.press('Alt+ArrowRight');
  await entry('Trip').waitFor();
  await page.keyboard.press('Alt+ArrowRight');
  await entry('Waterfall').waitFor();
  assert.deepEqual(requests, [[root, false], [year, false], [trip, false]]);
  assert.equal(JSON.stringify(await page.evaluate(() => history.state)).includes('Trip'), false);
  const path = page.getByRole('navigation', { name: 'Folder path' });
  assert.deepEqual(await path.getByRole('button').allTextContents(), ['Archive', '2025']);
  await path.getByRole('button', { name: 'Archive' }).click();
  await entry('2025').waitFor();
  assert.equal(await path.count(), 0);
  await page.keyboard.press('Alt+ArrowRight');
  assert.equal(await entry('Waterfall').count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await button('Archive').waitFor();
  assert.equal(await entry('2025').count(), 0);
});

test('a standalone discovery source has a searchable home, real details and seasons without playback', async t => {
  const player = await listen(t, await createPlayerServer());
  const film = { id: 21, title: 'The lagoon', release_date: '2021-01-02', overview: 'A marine expedition.', poster_path: '/poster.jpg' };
  const series = { id: 88, name: 'The coast', first_air_date: '2022-01-02', overview: 'A journey along the coast.' };
  const failures = new Set(['offline/search/movie', 'offline/search/tv', 'partial/search/movie']);
  const interrupted = ['/search/movie', '/search/tv'].map(path => ({
    path, started: Promise.withResolvers(), stopped: Promise.withResolvers(),
  }));
  const slowSeason = { started: Promise.withResolvers(), stopped: Promise.withResolvers() };
  let pendingMovieSearch;
  const partialResponse = (res, request) => {
    res.once('close', () => request.stopped.resolve(res.writableFinished));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"results":[');
    request.started.resolve();
  };
  let frenchRequests = 0;
  const termReads = [];
  const languages = new Set();
  let failGenre = true, failWork = false, nextRankAttempt = 0;
  const releaseStalePage = Promise.withResolvers();
  const reads = [], ranks = [];
  const api = await listen(t, createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost');
    reads.push(url.pathname);
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname.startsWith('/discover/') && (url.searchParams.has('with_genres') || url.searchParams.has('with_companies'))) {
      languages.add(url.searchParams.get('language'));
      const { with_genres, with_companies, page } = Object.fromEntries(url.searchParams);
      termReads.push([url.pathname, with_genres, with_companies, page]);
      if (url.pathname === '/discover/tv') return json({ total_pages: 1, results: with_genres === '99' ? [series] : [] });
      if (with_companies === '45') return json({ total_pages: 1, results: [film] });
      if (failGenre) { failGenre = false; return res.writeHead(503).end(); }
      return json({ total_pages: 2, total_results: 21, results: page === '2' ? [film] :
        Array.from({ length: 20 }, (_, i) => ({ id: i + 1, title: 'Expedition ' + i })) });
    }
    if (url.pathname === '/discover/movie') return json({ total_pages: 1, results: [film] });
    if (url.pathname === '/trending/all/day') return json({ total_pages: 1, results: [
      { media_type: 'tv', id: 125, name: 'Daily show', first_air_date: '2021-02-02' },
      { media_type: 'person', id: 12, name: 'Somebody' },
      { media_type: 'movie', id: 125, title: 'Daily film', release_date: '2025-03-05' },
    ] });
    if (url.pathname === '/trending/all/week') {
      const french = url.searchParams.get('language') === 'fr-FR';
      if (french && ++frenchRequests === 1) return res.writeHead(503).end();
      return json({ total_pages: 1, results: [
        { media_type: 'movie', id: 126, title: french ? 'Film de la semaine' : 'Weekly film', release_date: '2025-04-03' },
      ] });
    }
    if (url.pathname === '/trending/movie/day') return json({ total_pages: 1, results: [
      film, { id: 22, title: 'Recent but second', release_date: '2024-01-01' },
    ] });
    if (url.pathname === '/movie/popular') {
      const current = Number(url.searchParams.get('page') ?? 1);
      ranks.push(current);
      if (current === 2) {
        nextRankAttempt++;
        if (nextRankAttempt === 1) return res.writeHead(503).end();
        if (nextRankAttempt === 2) return void releaseStalePage.promise.then(() =>
          json({ page: 1, total_pages: 2, total_results: 21, results: [{ ...film, id: 402, title: 'Stale ranking' }] }));
      }
      return json({ page: current, total_pages: 2, total_results: 21, results: current === 2
        ? [{ ...film, id: 401, title: 'Island lights' }]
        : Array.from({ length: 20 }, (_, i) => ({ id: i + 101, title: i ? 'Reef ' + i : 'Audience favorite', release_date: '2021-01-02' })) });
    }
    if (url.pathname === '/tv/popular' || url.pathname === '/trending/tv/day') return json({ total_pages: 1, results: [series] });
    if (url.pathname.startsWith('/search/')) {
      const term = url.searchParams.get('query');
      if (term === 'unfinished') return partialResponse(res, interrupted.find(item => item.path === url.pathname));
      const movie = url.pathname === '/search/movie';
      if (movie && term === 'coast' && pendingMovieSearch) {
        const request = pendingMovieSearch;
        pendingMovieSearch = undefined;
        return partialResponse(res, request);
      }
      if (failures.delete(term + url.pathname)) return res.writeHead(503).end();
      return json({ total_pages: 1, results: movie ? term === 'partial' ? [film] : [] : term === 'nowhere' ? [] : [series] });
    }
    if (url.pathname === '/movie/21') return json({ ...film, runtime: 95, vote_average: 8.3, backdrop_path: '/view.jpg',
      genres: [{ name: 'Documentary', id: 99 }, { name: 'Other' }],
      production_companies: [{ name: 'Ocean Film', id: 45 },
        ...Array.from({ length: 22 }, (_, i) => ({ id: i + 101, name: 'Production company ' + i }))],
      credits: { cast: [{ id: 1, name: 'Anna', character: 'Guide' },
        ...Array.from({ length: 10 }, (_, i) => ({ id: i + 2, name: 'Diver ' + i }))] },
      videos: { results: [{ type: 'Trailer', site: 'YouTube', key: 'ABcdef12345', name: 'Trailer' }] } });
    if (url.pathname === '/person/1' || url.pathname === '/person/11') return json({ id: Number(url.pathname.split('/').pop()), biography: 'A deep sea diver.',
      combined_credits: { cast: [{ ...film, media_type: 'movie' }, { ...series, media_type: 'tv' }],
        crew: [{ ...film, media_type: 'movie' }] } });
    if (url.pathname === '/tv/88' && failWork) return res.writeHead(503).end();
    if (url.pathname === '/tv/88') return json({ ...series, number_of_episodes: 12, seasons: [
      { season_number: 0, name: 'Specials' }, { season_number: 1, name: 'The coast' }, { season_number: 2, name: 'Season 2' },
    ] });
    if (url.pathname.startsWith('/tv/88/season/')) {
      const number = Number(url.pathname.split('/').pop());
      if (number === 1 && reads.filter(path => path === url.pathname).length === 1) return partialResponse(res, slowSeason);
      return json({ season_number: number, episodes: [{ id: 200 + number, name: 'Arrival ' + number,
        overview: 'At the shore. '.repeat(number === 1 ? 1 : 24), episode_number: 1, runtime: 22, still_path: '/still.jpg' }] });
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const card = name => page.locator('.card-link:visible').filter({ hasText: name });
  await page.route('https://image.tmdb.org/**', route => route.fulfill({ contentType: 'image/png',
    headers: { 'Cross-Origin-Resource-Policy': 'cross-origin' }, body: PNG.sync.write(new PNG({ width: 2, height: 3 })) }));
  await page.goto(player);
  await page.getByRole('region', { name: 'Discover' }).getByRole('button', { name: /TMDB/ }).waitFor();
  await button('Media library').click();
  await page.getByRole('button', { name: /^Source plugin/ }).click();
  assert.equal(await page.getByRole('option', { name: /TMDB/ }).count(), 0);
  await page.keyboard.press('Escape');
  await button('Back').click();
  await button('Plugins').click();
  await button('TMDB · Settings').click();
  assert.equal(await button('Sign in').count(), 0);
  const catalogDialog = page.getByRole('dialog', { name: 'TMDB settings' });
  const apiAddress = catalogDialog.getByLabel('API base URL (optional)');
  const catalogSize = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 240 });
  await apiAddress.fill('example.invalid/screen');
  assert.equal(await catalogDialog.getByRole('alert').count(), 0);
  await apiAddress.press('Enter');
  await catalogDialog.getByRole('alert').waitFor();
  assert.ok(await apiAddress.evaluate(field => {
    const message = document.getElementById(field.getAttribute('aria-describedby'))?.getBoundingClientRect();
    const body = field.closest('.connection-body').getBoundingClientRect();
    return field.matches(':focus[aria-invalid=true]') && field.getBoundingClientRect().top >= body.top &&
      message && message.bottom <= body.bottom;
  }));
  await page.keyboard.press('Escape');
  const discardCatalog = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
  await discardCatalog.getByRole('button', { name: 'Continue editing' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await apiAddress.and(page.locator(':focus')).waitFor();
  assert.equal(await apiAddress.inputValue(), 'example.invalid/screen');
  await apiAddress.fill(api);
  assert.equal(await catalogDialog.getByRole('alert').count(), 0);
  const override = catalogDialog.getByLabel(/Override metadata language/);
  await override.fill('bad language');
  await page.getByLabel(/TMDB API key/).fill('catalog-key');
  await button('Apply').click();
  await override.and(page.locator(':focus[aria-invalid=true]')).waitFor();
  await catalogDialog.getByRole('alert').filter({ hasText: 'language code' }).waitFor();
  await override.fill('');
  await page.setViewportSize(catalogSize);
  await button('Apply').click();
  await card(series.name).waitFor();
  await card('Daily show').waitFor();
  const trending = page.locator('[data-discovery=trending]');
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 768, height: 455 });
  const caption = platform => page.evaluate(value => {
    if (value) document.documentElement.dataset.windowCaption = value;
    else delete document.documentElement.dataset.windowCaption;
    window.dispatchEvent(new Event('caption-change'));
  }, platform);
  for (const platform of ['macos', 'linux', 'windows']) {
    await caption(platform);
    await page.locator('.home-bar[data-inline-nav]').waitFor();
    assert.ok(await page.locator('.home-bar nav').evaluate(nav =>
      nav.getBoundingClientRect().top < 48 && nav.scrollWidth <= nav.clientWidth));
  }
  await page.setViewportSize({ width: 375, height: 700 });
  await page.waitForFunction(() => document.querySelector('.home-bar nav').getBoundingClientRect().top > 600);
  await caption(null);
  await page.setViewportSize({ width: 274, height: 488 });
  const switchLanguage = async (label, locale) => {
    await page.locator('.home-bar .app-settings').click();
    await page.locator('.mm-settings-section:visible').click();
    await page.locator('.mm-settings-tab:visible').filter({ hasText: label }).click();
    await page.locator('dialog[open] .choice-trigger:visible').first().click();
    await page.getByRole('option').filter({ hasText: locale }).click();
    await page.waitForFunction(value => document.documentElement.lang === value, locale);
    await page.keyboard.press('Escape');
    await page.locator('dialog[open]').waitFor({ state: 'hidden' });
  };
  await switchLanguage('Language and region', 'es-ES');
  await trending.locator('.trend-window').waitFor();
  await page.waitForFunction(() => {
    const nav = document.querySelector('.home-bar nav');
    const heading = document.querySelector('[data-discovery=trending] h2');
    const period = document.querySelector('.trend-window');
    return nav && !nav.hasAttribute('data-icons') && heading && period && period.scrollWidth <= period.clientWidth &&
      heading.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(heading).lineHeight)) &&
      [...nav.querySelectorAll('button')].every(button => {
        const bounds = button.getBoundingClientRect();
        const text = document.createRange();
        text.selectNodeContents(button.lastChild);
        const label = text.getBoundingClientRect();
        return bounds.width >= 44 && bounds.left >= 0 && bounds.right <= innerWidth && label.width > 0 &&
          label.left >= bounds.left + 3 && label.right <= bounds.right - 3;
      });
  });
  await page.setViewportSize({ width: 218, height: 488 });
  const icons = page.locator('.home-bar nav[data-icons]');
  await icons.waitFor();
  assert.ok(await icons.locator('button').evaluateAll(nodes => nodes.every(node => node.title)));
  await page.setViewportSize({ width: 375, height: 700 });
  await icons.waitFor({ state: 'detached' });
  await switchLanguage('Idioma y región', 'en-US');
  await card('Daily show').waitFor();
  await page.setViewportSize(originalViewport);
  assert.deepEqual(await trending.locator('.card-caption bdi').allTextContents(), ['Daily show', 'Daily film']);
  assert.equal(await trending.locator('.card-caption small').first().textContent(), '2021');
  await trending.getByRole('button', { name: 'This week', exact: true }).click();
  await card('Weekly film').waitFor();
  await card('Audience favorite').waitFor();
  await page.reload();
  await card('Audience favorite').waitFor();
  await card('Weekly film').waitFor();
  assert.equal(await page.locator('[data-discovery] .choice-trigger').count(), 0);
  await librarySettings(page, 1).click();
  await button('TMDB · Settings').click();
  await page.getByLabel(/Override metadata language/).fill('fr-FR');
  await button('Apply').click();
  await trending.getByRole('alert').waitFor();
  assert.ok(await card('Weekly film').isVisible());
  await trending.getByRole('button', { name: 'Retry' }).click();
  await card('Film de la semaine').waitFor();
  assert.equal(frenchRequests, 2);
  await page.locator('[data-discovery=movie] .home-row-all').click();
  const ranking = page.locator('.discovery-order');
  assert.equal(await ranking.locator('[aria-pressed=true]').innerText(), 'Popular');
  const beforePaging = ranks.length;
  await button('Load more movies').click();
  const recovery = page.locator('.discovery-view .catalog-notice').getByRole('button', { name: 'Retry' });
  await recovery.and(page.locator(':focus')).waitFor();
  assert.equal(await page.locator('.discovery-view .catalog-grid .card-link').count(), 20);
  // A 200 response for the previous page must keep both the retry cursor
  // and keyboard focus. Release it only after observing the pending action.
  try {
    await page.keyboard.press('Enter');
    await page.locator('.discovery-view .catalog-notice button[aria-busy=true]').waitFor();
  } finally { releaseStalePage.resolve(); }
  await recovery.and(page.locator(':focus')).waitFor();
  assert.equal(await card('Stale ranking').count(), 0);
  assert.equal(await page.locator('.discovery-view .catalog-grid .card-link').count(), 20);
  await page.keyboard.press('Enter');
  await card('Island lights').and(page.locator(':focus')).waitFor();
  assert.deepEqual(ranks.slice(beforePaging), [2, 2, 2]);
  assert.equal(await page.locator('.discovery-view .catalog-grid .card-link').count(), 21);
  await ranking.getByRole('button', { name: 'Trending today' }).click();
  await page.locator('.discovery-view .catalog-grid .card-link').filter({ hasText: 'Recent but second' }).waitFor();
  await button('Home').click();
  await page.locator('[data-discovery=series] .home-row-all').click();
  assert.equal(await ranking.locator('[aria-pressed=true]').innerText(), 'Popular');
  await page.waitForFunction(() => window.scrollY === 0);
  await page.locator('.discovery-view .catalog-heading button').click();
  assert.ok(await page.locator('[data-discovery=series] .home-row-all').evaluate(node => node.matches(':focus')));
  await card('Recent but second').waitFor();
  assert.equal(await page.locator('[data-discovery=movie] .card-caption bdi').first().textContent(), film.title);
  await card(film.title).click();
  const sheet = page.locator('.detail-sheet');
  await sheet.getByText('Documentary').waitFor();
  assert.match(await sheet.locator('.detail-facts').innerText(), /1:35:00/);
  assert.match(await sheet.locator('.cast').innerText(), /Anna/);
  const cast = sheet.locator('.cast');
  const person = page.locator('.person-modal');
  const genre = sheet.getByRole('button', { name: 'Documentary', exact: true });
  assert.equal(await sheet.locator('.detail-genres button').count(), 1);
  const studios = sheet.locator('.detail-studios');
  const moreStudios = studios.locator('.term-toggle');
  await moreStudios.waitFor();
  const compact = await studios.locator('.detail-term:visible').count();
  assert.ok(compact > 0 && compact < 23);
  assert.equal(await moreStudios.innerText(), '+' + (23 - compact));
  assert.equal(await moreStudios.getAttribute('aria-expanded'), 'false');
  await moreStudios.click();
  assert.equal(await studios.locator('.detail-term:visible').count(), 23);
  assert.equal(await moreStudios.getAttribute('aria-expanded'), 'true');
  await moreStudios.press('Enter');
  assert.equal(await studios.locator('.detail-term:visible').count(), compact);
  assert.equal(await sheet.locator('.detail-genres .term-toggle').count(), 0);
  await genre.click();
  await person.getByText(series.name).waitFor();
  await person.getByRole('alert').waitFor();
  assert.equal(await person.locator('.credit-all').count(), 0);
  await person.getByRole('button', { name: 'Retry' }).click();
  const firstWork = person.locator('.card-link').filter({ hasText: 'Expedition 0' });
  await firstWork.waitFor();
  assert.ok(await firstWork.evaluate(node => node === document.activeElement));
  await page.keyboard.press('ArrowRight');
  assert.ok(await person.locator('.card-link:focus').getByText('Expedition 1', { exact: true }).isVisible());
  await page.keyboard.press('Home');
  assert.ok(await firstWork.evaluate(node => node === document.activeElement));
  assert.equal(await person.locator('.credit-all small').first().textContent(), '21');
  await person.locator('.credit-all').first().click();
  await person.locator('.credits-more:visible').click();
  await person.getByText(film.title).waitFor();
  assert.equal(await person.locator('.credit-grid:not([data-preview]) .card-link').count(), 21);
  await page.keyboard.press('Escape');
  const linked = person.locator('.card-link').filter({ hasText: series.name });
  failWork = true;
  await linked.click();
  const failure = person.locator('.catalog-notice[role=alert]');
  await failure.waitFor();
  assert.ok(await linked.evaluate(node => node === document.activeElement));
  assert.ok(await failure.evaluate(node => node.getBoundingClientRect().bottom <= node.closest('dialog').getBoundingClientRect().bottom));
  failWork = false;
  await failure.getByRole('button', { name: 'Retry' }).click();
  await sheet.locator('.season-grid').waitFor();
  await page.keyboard.press('Escape');
  await linked.waitFor();
  assert.equal(await failure.count(), 0);
  assert.ok(await linked.evaluate(node => node === document.activeElement));
  await person.locator('.credit-all').first().click();
  assert.equal(await person.locator('.credit-grid:not([data-preview]) .card-link').count(), 21);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  assert.ok(await genre.evaluate(node => node === document.activeElement));
  const studio = sheet.getByRole('button', { name: 'Ocean Film' });
  await studio.click();
  await person.getByText(film.title).waitFor();
  assert.equal(await person.locator('.credit-all').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await studio.evaluate(node => node === document.activeElement));
  assert.deepEqual(termReads.sort(), [
    ['/discover/movie', '99', undefined, '1'], ['/discover/movie', '99', undefined, '1'], ['/discover/movie', '99', undefined, '2'],
    ['/discover/movie', undefined, '45', '1'], ['/discover/tv', '99', undefined, '1'], ['/discover/tv', undefined, '45', '1'],
  ].sort());
  assert.deepEqual([...languages], ['fr-FR']);
  const anna = cast.getByRole('button', { name: /Anna/ });
  await anna.click();
  await person.getByText('A deep sea diver.').waitFor();
  await person.locator('.credit-grid button').nth(1).waitFor();
  assert.equal(await person.locator('.credit-grid button').count(), 2);
  await person.locator('.credit-grid button').filter({ hasText: series.name }).click();
  await sheet.locator('.season-grid').waitFor();
  await page.keyboard.press('Escape');
  await person.locator('.credit-grid').first().waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await anna.evaluate(node => node === document.activeElement));
  await page.keyboard.press('ArrowRight');
  assert.ok(await cast.locator('.rail-track > button').nth(1).evaluate(node => node === document.activeElement));
  await page.keyboard.press('Home');
  assert.ok(await anna.evaluate(node => node === document.activeElement));
  const nextPerson = cast.getByRole('button', { name: 'Next', exact: true });
  await cast.hover();
  const portrait = await cast.locator('.rail-track .icon').first().boundingBox(), arrow = await nextPerson.boundingBox();
  assert.ok(Math.abs(arrow.y + arrow.height / 2 - portrait.y - portrait.height / 2) <= 1);
  await nextPerson.click();
  await nextPerson.waitFor({ state: 'hidden' });
  assert.ok(await cast.locator('.rail-track').evaluate(node => node.scrollLeft > 0));
  assert.ok(await cast.getByRole('button', { name: 'Previous', exact: true }).isVisible());
  const lastActor = cast.locator('.rail-track > button').last();
  await lastActor.click();
  const castOffset = await cast.locator('.rail-track').evaluate(node => node.scrollLeft);
  await person.locator('.credit-grid button').filter({ hasText: series.name }).click();
  await sheet.locator('.season-grid').waitFor();
  await page.keyboard.press('Escape');
  await person.locator('.credit-grid').first().waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await lastActor.evaluate(node => node === document.activeElement));
  assert.equal(await cast.locator('.rail-track').evaluate(node => node.scrollLeft), castOffset);
  assert.equal(await sheet.locator('.trailer-links a').getAttribute('href'), 'https://www.youtube.com/watch?v=ABcdef12345');
  await page.waitForFunction(() => document.querySelector('.detail-backdrop')?.naturalWidth > 0);
  assert.equal(await sheet.locator('.detail-start, .detail-controls').count(), 0);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 354, height: 760 });
  await page.keyboard.press('Control+k');
  const search = page.getByRole('searchbox');
  assert.equal(await search.evaluate(node => node === document.activeElement), true);
  const searchResults = page.locator('.discovery-view:visible');
  const empty = searchResults.locator('.mm-empty-state');
  const within = (phase, promise) => Promise.race([promise, new Promise((_, reject) =>
    AbortSignal.timeout(10000).addEventListener('abort', () => reject(Error('Discovery cancellation timeout during ' + phase))))]);
  await search.fill('unfinished');
  await search.press('Enter');
  await within('home search', Promise.all(interrupted.map(item => item.started.promise)));
  const pendingShows = Promise.withResolvers();
  await page.route('**/search/tv?**', async route => {
    await pendingShows.promise;
    await route.continue();
  }, { times: 1 });
  await page.setViewportSize({ width: 568, height: 260 });
  await search.fill('nowhere');
  await search.press('Enter');
  assert.deepEqual(await within('home search replacement', Promise.all(interrupted.map(item => item.stopped.promise))), [false, false]);
  await searchResults.locator('[data-discovery=series][aria-busy=true]').waitFor();
  await searchResults.locator('[data-discovery=movie]').waitFor({ state: 'detached' });
  assert.equal(await empty.count(), 0);
  pendingShows.resolve();
  await empty.getByText('No matches').waitFor();
  assert.equal(await searchResults.locator('[data-discovery]').count(), 0);
  const clearResults = empty.getByRole('button', { name: 'Clear search' });
  assert.ok(await clearResults.evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  await clearResults.press('Enter');
  await trending.waitFor();
  assert.ok(await search.evaluate(node => node === document.activeElement && !node.value));
  await page.setViewportSize({ width: 354, height: 760 });

  const searchFailure = searchResults.getByRole('alert');
  const retryResult = searchFailure.getByRole('button', { name: 'Retry' });
  await search.fill('offline');
  await search.press('Enter');
  await searchResults.locator('[data-discovery]').first().waitFor({ state: 'detached' });
  await retryResult.waitFor();
  assert.equal(await searchFailure.count(), 1);
  assert.equal(await empty.count(), 0);
  await retryResult.press('Enter');
  await card(series.name).and(page.locator(':focus')).waitFor();
  assert.equal(await searchFailure.count(), 0);

  await search.fill('partial');
  await search.press('Enter');
  await card(series.name).and(page.locator(':focus')).waitFor();
  await retryResult.waitFor();
  assert.equal(await searchResults.locator('[data-discovery]').first().getAttribute('data-discovery'), 'series');
  await retryResult.press('Enter');
  await card(film.title).and(page.locator(':focus')).waitFor();
  assert.equal(await searchFailure.count(), 0);
  await page.keyboard.press('Control+k');
  await search.fill('coast');
  await search.press('Enter');
  await card(film.title).waitFor({ state: 'detached' });
  await card(series.name).and(page.locator(':focus')).waitFor();
  assert.equal(await searchResults.locator('[data-discovery=movie]').count(), 0);
  await page.keyboard.press('Enter');
  await sheet.locator('.season-grid').waitFor();
  assert.match(await sheet.locator('.detail-facts').innerText(), /2 seasons/);
  assert.match(await sheet.locator('.detail-facts').innerText(), /12 episodes/);
  await sheet.getByRole('button', { name: /Season 1/ }).click();
  await within('season selection', slowSeason.started.promise);
  await page.keyboard.press('Escape');
  await sheet.locator('.season-grid').waitFor();
  assert.equal(await within('season dismissal', slowSeason.stopped.promise), false);
  await sheet.getByRole('button', { name: /Season 1/ }).click();
  await sheet.getByText(/Arrival 1/).waitFor();
  assert.equal(await sheet.locator('button.episode-link').count(), 0);
  assert.equal(await sheet.locator('.episode-synopsis').getAttribute('data-spoiler-blurred'), null);
  await page.keyboard.press('Escape');
  await sheet.getByRole('button', { name: /Season 2/ }).click();
  const thumbnail = () => sheet.locator('.episode-image').evaluate(node => [node.offsetWidth, node.offsetHeight]);
  await sheet.getByText(/Arrival 2/).waitFor();
  const smallImage = await thumbnail();
  await sheet.getByText(/Arrival 2/).click();
  assert.deepEqual(await thumbnail(), smallImage);
  assert.equal(await sheet.locator('.episode-link').getAttribute('aria-expanded'), 'true');
  assert.equal(await sheet.locator('.episode-synopsis').getAttribute('data-spoiler-blurred'), null);
  assert.ok(await sheet.evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.deepEqual(reads.filter(path => path.includes('/season/')), ['/tv/88/season/1', '/tv/88/season/1', '/tv/88/season/2']);
  await page.keyboard.press('Escape');
  await sheet.locator('.season-grid').waitFor();
  await sheet.getByRole('button', { name: /Season 1/ }).click();
  await sheet.getByText(/Arrival 1/).waitFor();
  // Pull the content itself. A short pull springs back, a deliberate one
  // closes the whole dialog instead of stepping up through its internal pages.
  const session = await page.context().newCDPSession(page);
  const pull = async distance => {
    const touch = (type, y) => session.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x: 165, y }] : [] });
    await touch('touchStart', 170);
    await touch('touchMove', 170 + distance);
    assert.ok(await sheet.evaluate(node => node.getBoundingClientRect().top) > distance);
    await touch('touchEnd');
  };
  await pull(78);
  await page.waitForFunction(() => document.querySelector('.detail-sheet[open]')?.style.translate === '');
  await sheet.getByText(/Arrival 1/).waitFor();
  await pull(260);
  await sheet.waitFor({ state: 'hidden' });
  assert.ok(await card(series.name).evaluate(node => node === document.activeElement));
  await session.detach();
  await button('All movies').click();
  await page.locator('.discovery-view .catalog-grid .card-link').filter({ hasText: 'Recent but second' }).waitFor();
  assert.deepEqual(await page.locator('.discovery-view .catalog-grid .card-link .card-caption > bdi').allTextContents(), [film.title, 'Recent but second']);
  await search.fill('coast');
  await search.press('Enter');
  await page.locator('.discovery-view .mm-empty-state').waitFor();
  assert.ok(await search.evaluate(node => node.matches(':focus')));
  await empty.getByRole('button', { name: 'Clear search' }).click();
  await page.locator('.discovery-view .catalog-grid .card-link').filter({ hasText: 'Recent but second' }).waitFor();
  assert.ok(await search.evaluate(node => node.matches(':focus') && !node.value));
  assert.equal(await ranking.locator('[aria-pressed=true]').innerText(), 'Trending today');
  const pendingSearch = { started: Promise.withResolvers(), stopped: Promise.withResolvers() };
  pendingMovieSearch = pendingSearch;
  await search.fill('coast');
  await search.press('Enter');
  await within('movie search', pendingSearch.started.promise);
  await search.press('Escape');
  await page.locator('.discovery-view .catalog-grid .card-link').filter({ hasText: 'Recent but second' }).waitFor();
  assert.equal(await within('movie search dismissal', pendingSearch.stopped.promise), false);
  assert.ok(await search.evaluate(node => node.matches(':focus') && !node.value));
  await page.keyboard.press('Escape');
  await card(series.name).waitFor();
  assert.equal(await page.locator('.catalog-pending').count(), 0);
  await page.locator('.catalog-pending').waitFor({ state: 'hidden' });
  assert.equal(await search.inputValue(), 'coast');
  assert.equal(await searchFailure.count(), 0);
  assert.equal(await searchResults.locator('[data-discovery=movie]').count(), 0);
  await page.reload();
  await card(film.title).waitFor();
  await card(series.name).waitFor();
  await page.setViewportSize({ width: 1280, height: 760 });
  await librarySettings(page, 1).click();
  assert.equal(await button('Sign out').count(), 0);
  assert.equal(await page.locator('.mm-source-more').count(), 0);
  await page.getByRole('switch', { name: 'TMDB', exact: true }).click();
  const disable = page.getByRole('alertdialog', { name: 'Disable TMDB?' });
  await disable.getByRole('button', { name: 'Cancel' }).click();
  await button('Display and playback').click();
  const blur = page.getByRole('switch', { name: 'Blur unplayed episode synopses' });
  assert.equal(await blur.getAttribute('aria-checked'), 'false');
  await blur.click();
  await page.keyboard.press('Escape');
  await page.reload();
  await card(series.name).click();
  await sheet.getByRole('button', { name: /Season 1/ }).click();
  const synopsis = sheet.locator('.episode-synopsis');
  await synopsis.waitFor();
  assert.ok(await synopsis.evaluate(node => {
    const style = getComputedStyle(node);
    const strength = Number(style.filter.match(/blur\(([\d.]+)px\)/)?.[1]);
    return strength > 0 && strength < parseFloat(style.fontSize) / 4;
  }));
  await synopsis.click();
  assert.equal(await synopsis.evaluate(node => getComputedStyle(node).filter), 'none');
});

test('one personal account can combine a discovery catalog or browse it in isolation across reloads', async t => {
  const player = await listen(t, await createPlayerServer());
  const user = 'a'.repeat(32), reads = [], catalogChecks = [];
  const discovery = { id: 88, title: 'The lagoon', release_date: '2021-01-02', overview: 'A marine expedition.' };
  const found = { Id: 'c'.repeat(32), Name: 'Restored library edition', Type: 'Movie', ProviderIds: { Tmdb: '88' },
    RunTimeTicks: 3800000000, UserData: { PlaybackPositionTicks: 1400000000 }, Overview: 'The library synopsis.' };
  let lookup = 'empty', metadataReads = 0;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Ava' }, AccessToken: 'account' });
    if (url.pathname.endsWith('/discover/movie')) catalogChecks.push([url.pathname, req.headers.authorization]);
    if (url.pathname.startsWith('/mirror/')) {
      assert.equal(req.headers.authorization, 'Bearer alternate-key');
      url.pathname = '/metadata/' + url.pathname.slice('/mirror/'.length);
    } else if (url.pathname.startsWith('/metadata/')) assert.equal(req.headers.authorization, 'Bearer catalog-key');
    if (url.pathname === '/metadata/discover/movie' || url.pathname === '/metadata/movie/popular')
      return json({ total_pages: 1, results: [discovery] });
    if (url.pathname === '/metadata/trending/all/day' || url.pathname === '/metadata/tv/popular')
      return json({ total_pages: 1, results: [] });
    if (url.pathname === '/metadata/movie/88') {
      assert.ok(req.url.startsWith('/mirror/'));
      metadataReads++;
      return json(discovery);
    }
    if (url.pathname === '/Users/' + user + '/Items/' + found.Id) return json(found);
    if (url.pathname === '/Users/Me/Items/ByProviderIds') {
      reads.push([url.searchParams.get('Domain'), url.searchParams.get('tmdb'), url.searchParams.has('SearchTerm')]);
      if (lookup === 'offline') return res.writeHead(503).end();
      const Items = lookup === 'restored' ? [found] : [];
      return json({ Items, TotalRecordCount: Items.length, StartIndex: 0 });
    }
    if (url.pathname === '/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Movie') {
      reads.push(url.searchParams.get('SearchTerm'));
      return json({ Items: [{ Id: 'b'.repeat(32), Name: 'Family album', Type: 'Movie', ProviderIds: { Tmdb: '731' } }], TotalRecordCount: 1 });
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const cards = page.locator('.discovery-view .catalog-grid .card-link');
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await button('Sign in').click();
  await librarySettings(page, 1).click();
  await button('TMDB · Settings').click();
  const options = page.getByRole('dialog', { name: /TMDB/ });
  await options.getByLabel(/TMDB API key/).fill('catalog-key');
  await options.getByLabel('API base URL (optional)').fill(api + '/metadata');
  await options.getByRole('button', { name: 'Apply' }).click();
  await librarySettings(page, 2).click();
  await button('TMDB · Settings').click();
  const address = options.getByLabel('API base URL (optional)');
  assert.ok(await options.getByRole('button', { name: 'Apply' }).isDisabled());
  assert.equal(await options.getByLabel(/TMDB API key/).inputValue(), '');
  assert.equal(await address.inputValue(), api + '/metadata');
  await address.fill(api + '/other');
  await options.getByRole('button', { name: 'Apply' }).click();
  await options.getByRole('alert').filter({ hasText: 'API key or access token' }).waitFor();
  await options.getByLabel(/TMDB API key/).and(page.locator(':focus[aria-invalid=true]')).waitFor();
  await address.fill(api + '/metadata/');
  assert.equal(await options.getByRole('spinbutton').count(), 0);
  const language = options.getByLabel(/Override metadata language/);
  await language.fill('fr-FR');
  await options.getByRole('button', { name: 'Apply' }).click();
  await options.waitFor({ state: 'hidden' });
  assert.deepEqual(catalogChecks, Array(2).fill(['/metadata/discover/movie', 'Bearer catalog-key']));
  await librarySettings(page, 2).click();
  await button('TMDB · Settings').click();
  assert.equal(await language.inputValue(), 'fr-FR');
  await address.fill(api + '/mirror');
  await options.getByLabel(/TMDB API key/).fill('alternate-key');
  await options.getByRole('button', { name: 'Apply' }).click();
  await options.waitFor({ state: 'hidden' });
  assert.deepEqual(catalogChecks.at(-1), ['/mirror/discover/movie', 'Bearer alternate-key']);
  await librarySettings(page, 2).click();
  await button('TMDB · Settings').click();
  assert.equal(await address.inputValue(), api + '/mirror');
  assert.equal(await options.getByLabel(/TMDB API key/).inputValue(), '');
  assert.equal(await language.inputValue(), 'fr-FR');
  await options.getByRole('button', { name: 'Restore defaults' }).click();
  assert.equal(await address.inputValue(), '');
  assert.equal(await language.inputValue(), '');
  await page.keyboard.press('Escape');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Discard changes' }).click();
  await options.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await button('Library').click();
  await button('All movies').click();
  await cards.filter({ hasText: discovery.title }).waitFor();
  await cards.filter({ hasText: 'Family album' }).waitFor();
  for (const [width, columns] of [[354, 2], [390, 3], [820, 5]]) {
    await page.setViewportSize({ width, height: 740 });
    await page.waitForFunction(count => {
      const grid = document.querySelector('.discovery-view .catalog-grid');
      return grid && getComputedStyle(grid).gridTemplateColumns.split(' ').length === count &&
        grid.scrollWidth <= grid.clientWidth;
    }, columns);
  }
  await page.setViewportSize({ width: 1280, height: 720 });
  const before = reads.length;
  await librarySettings(page, 2).click();
  await button('Active source All sources').click();
  await page.getByRole('option', { name: 'TMDB', exact: true }).click();
  await page.locator('[data-discovery=movie] .home-row-all').click();
  await cards.filter({ hasText: 'Family album' }).waitFor({ state: 'detached' });
  await cards.filter({ hasText: discovery.title }).waitFor();
  await page.reload();
  await page.locator('[data-discovery=movie] .home-row-all').click();
  await cards.filter({ hasText: discovery.title }).waitFor();
  assert.equal(await cards.count(), 1);
  assert.equal(reads.length, before);
  await cards.first().click();
  await page.getByText(discovery.overview, { exact: true }).waitFor();
  assert.deepEqual(reads.slice(before), [['movie', '88', false]]);
  const sheet = page.locator('.detail-sheet');
  const warning = sheet.getByRole('alert').filter({ hasText: 'Some sources did not respond' });
  assert.equal(await warning.count(), 0);
  await sheet.locator('.detail-back').click();
  lookup = 'offline';
  await Promise.all([page.waitForResponse(response => new URL(response.url()).pathname === '/mirror/movie/88'), cards.first().click()]);
  await page.getByText(discovery.overview, { exact: true }).waitFor();
  const retry = warning.getByRole('button', { name: 'Retry' });
  await retry.waitFor();
  assert.equal(metadataReads, 2);
  lookup = 'restored';
  await retry.press('Enter');
  await sheet.getByText(found.Overview, { exact: true }).waitFor();
  assert.equal(await warning.count(), 0);
  assert.equal(metadataReads, 2, 'retrying a missing account does not refetch discovery metadata');
  assert.deepEqual(reads.slice(before), Array(3).fill(['movie', '88', false]));
  await sheet.locator('.detail-back').click();
  await sheet.waitFor({ state: 'hidden' });
  await cards.first().and(page.locator(':focus')).waitFor();
});

test('changes the server for a merged series before selecting an episode', async t => {
  const player = await listen(t, await createPlayerServer());
  const series = '1'.repeat(32);
  const accounts = [
    { user: 'a'.repeat(32), name: 'Archive', season: '3'.repeat(32), number: 1, title: 'Festival cut', end: 2 },
    { user: 'b'.repeat(32), name: 'Broadcast', season: '4'.repeat(32), number: 5, title: 'Daily edition', end: undefined },
    { user: 'c'.repeat(32), name: 'Studio', season: '5'.repeat(32), number: 8, title: 'International cut', end: undefined },
    ...Array.from({ length: 7 }, (_, i) => ({ user: String(i + 1).repeat(32), name: 'Region ' + (i + 1),
      season: '6'.repeat(32), number: 9 + i, title: 'Regional edition ' + (i + 1) })),
  ];
  const reads = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (url.pathname === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (url.pathname === '/Users/AuthenticateByName') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const account = accounts.find(row => row.name === JSON.parse(body).Username);
      if (!account) return res.writeHead(401).end();
      return json({ User: { Id: account.user, Name: account.name }, AccessToken: account.user, ServerId: 'studio' });
    }
    const account = accounts.find(row => req.headers.authorization?.includes('Token="' + row.user + '"'));
    if (!account) return res.writeHead(401).end();
    const { user, name, season, number, title, end } = account;
    const items = '/Users/' + user + '/Items';
    const show = { Id: series, Name: 'Studio ' + name, Type: 'Series', Overview: name + ' schedule.',
      DisplayOrder: number === 1 ? 'originalAirDate' : 'dvd',
      ProviderIds: { Tvdb: '123', ...number === 5 && { TmdbEpisodeGroup: 'arc-five' } } };
    if (url.pathname === items && url.searchParams.get('IncludeItemTypes') === 'Series') return json({ Items: [show], TotalRecordCount: 1 });
    if (url.pathname === items + '/' + series) return json(show);
    if (url.pathname === '/Shows/' + series + '/Seasons') return json({ Items: [
      { Id: season, Name: 'Season ' + number, IndexNumber: number, Type: 'Season' },
    ] });
    if (url.pathname === '/Shows/' + series + '/Episodes') {
      reads.push([name, url.searchParams.get('UserId'), url.searchParams.get('SeasonId')]);
      return json({ Items: [{ Id: '7'.repeat(32), Type: 'Episode', Name: title, SeriesId: series, SeriesName: show.Name,
        SeasonId: season, ParentIndexNumber: number, IndexNumber: 1, IndexNumberEnd: end, RunTimeTicks: 100000000 }] });
    }
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  const login = page.locator('.server-login');
  for (const [index, account] of accounts.entries()) {
    if (index) {
      await librarySettings(page, index).click();
      await button('Add source').click();
    }
    await login.getByLabel('Server URL').fill(api);
    await login.getByLabel('Username').fill(account.name);
    await login.getByRole('button', { name: index ? 'Add source' : 'Sign in', exact: true }).click();
  }
  const label = name => 'MediaManager (' + new URL(api).host + ') · ' + name;
  await librarySettings(page, accounts.length).waitFor();
  await page.getByRole('dialog', { name: 'Settings', exact: true }).waitFor({ state: 'hidden' });
  await button('Switch source or view').click();
  await button('Reorder sources').click();
  const priorities = page.getByRole('dialog', { name: 'Reorder sources' });
  const rows = priorities.locator('li');
  await rows.nth(accounts.length - 1).waitFor();
  // The automatic preferred-server label follows the first account.
  const accountAt = (index, account) => rows.nth(index).locator('small').filter({ hasText: account.name }).waitFor();
  await accountAt(0, accounts[0]);
  const originalOrder = await rows.locator('small').allInnerTexts();
  assert.equal(originalOrder.length, accounts.length);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 375, height: 455 });
  const done = priorities.getByRole('button', { name: 'Done' });
  await rows.last().scrollIntoViewIfNeeded();
  assert.ok(await done.evaluate(button => button.getBoundingClientRect().bottom <= innerHeight));
  assert.ok(await priorities.locator('ol').evaluate(list => list.scrollTop > 0 && list.closest('dialog').scrollTop === 0));
  await page.setViewportSize(viewport);
  await rows.first().getByRole('button', { name: 'Move down' }).click();
  await accountAt(1, accounts[0]);
  await done.click();
  await button('Switch source or view').click();
  await button('Reorder sources').click();
  await accountAt(0, accounts[1]);
  await rows.nth(1).getByRole('button', { name: 'Move up' }).press('Alt+ArrowUp');
  await accountAt(0, accounts[0]);
  assert.ok(await rows.first().getByRole('button', { name: 'Move up' }).evaluate(node => document.activeElement === node));
  assert.deepEqual(await rows.locator('small').allInnerTexts(), originalOrder);
  await page.keyboard.press('Escape');
  await librarySettings(page, accounts.length).click();
  const orderFromSettings = button('Reorder sources');
  await orderFromSettings.press('Enter');
  await rows.first().getByRole('button', { name: 'Move down' }).and(page.locator(':focus')).waitFor();
  const handles = rows.locator('[data-reorder-handle]');
  await handles.nth(2).dragTo(handles.first());
  await accountAt(0, accounts[2]);
  await handles.first().dragTo(handles.nth(2));
  await accountAt(0, accounts[0]);
  assert.deepEqual(await rows.locator('small').allInnerTexts(), originalOrder);
  await page.setViewportSize({ width: 568, height: 274 });
  await rows.last().scrollIntoViewIfNeeded();
  assert.ok(await priorities.locator('ol').evaluate(list => list.scrollTop > 0 && list.closest('dialog').scrollTop === 0));
  assert.ok(await done.evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.bottom <= innerHeight && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
  await done.click();
  await orderFromSettings.and(page.locator(':focus')).waitFor();
  await page.setViewportSize(viewport);
  const secondSource = page.locator('.mm-source-more').nth(1);
  await secondSource.press('Enter');
  await button('Disconnect').click();
  const removal = page.getByRole('alertdialog', { name: 'Disconnect this source?' });
  await removal.getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
  assert.equal(await removal.locator('li').count(), 1);
  await removal.getByText(accounts[1].name, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await secondSource.and(page.locator(':focus')).waitFor();
  assert.equal(await page.locator('.mm-source-item').count(), accounts.length);
  // The account list must already overflow at open, before switching to the compact layout.
  await page.setViewportSize({ width: 1024, height: 485 });
  await button('Sign out').press('Enter');
  const signOutPrompt = page.getByRole('alertdialog', { name: 'Sign out of all sources?' });
  const cancelAll = signOutPrompt.getByRole('button', { name: 'Cancel' });
  await signOutPrompt.locator('.confirmation-body[data-below]').waitFor();
  await cancelAll.and(page.locator(':focus')).waitFor();
  await page.setViewportSize({ width: 568, height: 248 });
  await signOutPrompt.locator('.confirmation-body[data-below]').waitFor();
  assert.equal(await signOutPrompt.locator('li').count(), accounts.length);
  await page.keyboard.press('End');
  await signOutPrompt.locator('.confirmation-body[data-above]:not([data-below])').waitFor();
  assert.ok(await signOutPrompt.locator('li').last().evaluate(node =>
    node.getBoundingClientRect().bottom <= node.closest('.confirmation-body').getBoundingClientRect().bottom + 1));
  await cancelAll.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.mm-settings-section:focus').waitFor();
  await page.setViewportSize(viewport);
  await button('Active source All sources').click();
  for (const { name } of accounts) await page.getByRole('option', { name: label(name), exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await button('Library').click();
  await button('TV shows').click();
  const cards = page.locator('.discovery-view .catalog-grid .card-link');
  await cards.filter({ hasText: 'Studio Archive' }).waitFor();
  assert.equal(await cards.count(), 1);
  const badge = cards.locator('.server-badge[data-stacked]'), marks = badge.locator('.server-mark:visible');
  await page.mouse.move(1, 1);
  await badge.waitFor({ state: 'attached' });
  assert.equal(await badge.isVisible(), false);
  await cards.hover();
  assert.deepEqual(await marks.allTextContents(), ['1']);
  await marks.first().hover();
  assert.deepEqual(await marks.allTextContents(), ['1', '2', '3', '4', '5', '6', '7', '8', '']);
  await badge.evaluate(async node => {
    await Promise.all(node.getAnimations({ subtree: true }).map(animation => animation.finished));
  });
  await marks.last().hover();
  assert.equal(await marks.locator('svg').count(), 9);
  assert.equal((await badge.getAttribute('title')).split('\n').length, accounts.length);
  assert.ok(await badge.evaluate(node => {
    const cells = [...node.children].map(item => item.getBoundingClientRect());
    const [bottom, up, right] = cells, more = cells.at(-1);
    const art = node.parentElement.getBoundingClientRect();
    return up.bottom < bottom.top && up.left === bottom.left && right.left > bottom.right && right.top === bottom.top &&
      bottom.left - art.left < 10 && art.bottom - bottom.bottom < 10 && node.lastElementChild.hasAttribute('data-more') &&
      cells.every(r => r.left <= more.left && r.top >= more.top && r.right <= art.right && r.top >= art.top) &&
      new Set(cells.map(r => r.left)).size === 3 && new Set(cells.map(r => r.top)).size === 3;
  }));
  await cards.hover({ position: { x: 10, y: 10 } });
  assert.equal(await marks.count(), 1);
  await page.mouse.move(1, 1);
  assert.equal(await badge.isVisible(), false);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await cards.focus();
  await page.keyboard.press('Shift+Tab');
  await page.keyboard.press('Tab');
  assert.equal(await marks.count(), 9);
  assert.equal(await marks.last().evaluate(node => node.getAnimations().length), 0);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await page.keyboard.press('Enter');
  const source = page.getByRole('group', { name: 'Playback source', exact: true });
  for (const [step, account] of [accounts[0], accounts[1], accounts.at(-1), accounts[0]].entries()) {
    const order = account.number === 1 ? 'Air date order' : account.number === 5 ? 'Episode group · arc-five' : 'DVD order';
    if (step) await chooseTrack(source, label(account.name) + ' · ' + order);
    await page.getByText(account.name + ' schedule.', { exact: true }).waitFor();
    assert.equal(await page.locator('.season-card').count(), 1);
    assert.equal(await page.locator('.episode-list').count(), 0);
    await page.locator('.season-card').click();
    await page.locator('.episode-list').getByRole('button', { name: new RegExp('^E1' +
      (account.end ? '–2' : '') + ' ' + account.title) }).waitFor();
    assert.equal(await page.locator('.episode-list button').filter({ hasText: account === accounts[0] ? accounts[1].title : accounts[0].title }).count(), 0);
    assert.deepEqual(reads.at(-1), [account.name, account.user, account.season]);
    await page.locator('.detail-back').click();
    assert.equal(await page.locator('.episode-list').count(), 0);
    await page.locator('.season-card').waitFor();
  }
});

test('a merged music card opens the selected release and rebinds its tracks when switching accounts', async t => {
  const player = await listen(t, await createPlayerServer());
  const accounts = [
    { name: 'Archive', user: 'a'.repeat(32), album: '3'.repeat(32), track: '5'.repeat(32), administrator: true },
    { name: 'Broadcast', user: 'b'.repeat(32), album: '4'.repeat(32), track: '6'.repeat(32) },
  ];
  const library = '7'.repeat(32), reads = [];
  const uploads = [];
  const song = owner => ({ Id: owner.track, Name: 'Solo ' + owner.name + (uploads.length ? ' (updated)' : ''), Type: 'Audio', RunTimeTicks: 1e9 });
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (pathname === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (pathname === '/Users/AuthenticateByName') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const owner = accounts.find(row => row.name === JSON.parse(body).Username);
      if (!owner) return res.writeHead(401).end();
      return json({ User: { Id: owner.user, Name: owner.name, Policy: { IsAdministrator: !!owner.administrator } },
        AccessToken: owner.user, ServerId: 'record-store' });
    }
    const owner = accounts.find(row => req.headers.authorization?.includes('Token="' + row.user + '"'));
    if (!owner) return res.writeHead(401).end();
    const { name, user, album, track } = owner;
    if (pathname === '/Users/Me' || pathname === '/Users/' + user) return json({
      Id: user, ServerId: 'record-store', Name: name, Configuration: {}, Policy: { IsAdministrator: !!owner.administrator },
    });
    if (owner.administrator && pathname === '/Items/' + track + '/MetadataEditor') {
      res.setHeader('ETag', '"song-' + uploads.length + '"');
      return json({ ExternalIdInfos: [], Countries: [], Cultures: [], ParentalRatingOptions: [] });
    }
    if (owner.administrator && pathname === '/Users/' + user + '/Items/' + track) return json(song(owner));
    if (owner.administrator && pathname === '/Audio/' + track + '/Lyrics') {
      if (req.method === 'POST') {
        const parts = [];
        for await (const part of req) parts.push(part);
        uploads.push([user, track, req.headers['if-match'], req.headers['content-type'], searchParams.get('fileName'), Buffer.concat(parts)]);
      }
      if (!uploads.length) return res.writeHead(404).end();
      return json({ Metadata: { IsSynced: true }, Lyrics: [{ Text: 'A new morning', Start: 5500000 }] });
    }
    if (pathname === '/UserViews') return json({ Items: [{ Id: library, Name: 'Records', CollectionType: 'music' }] });
    if (pathname === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(
      Array.from({ length: 10 }, (_, i) => ['homesection' + i, ['smalllibrarytiles', 'latestmedia'][i] ?? 'none'])) });
    if (pathname === '/Users/' + user + '/Items' && searchParams.get('ParentId') === library) {
      return json({ Items: [{ Id: album, Name: 'Selection ' + name, Type: 'MusicAlbum' }], TotalRecordCount: 1 });
    }
    if (pathname === '/Users/' + user + '/Items/Latest') return json([
      { Id: album, Name: 'Overture ' + name, Type: 'MusicAlbum', ProviderIds: { MusicBrainzAlbum: 'same-release' } },
      { Id: '9'.repeat(32), Name: 'Exclusive ' + name, Type: 'MusicAlbum' },
    ]);
    if (pathname === '/Users/' + user + '/Items' && searchParams.get('IncludeItemTypes') === 'Audio') {
      reads.push([user, searchParams.get('UserId'), searchParams.get('ParentId')]);
      if (searchParams.get('ParentId') !== album) return res.writeHead(403).end();
      return json({ Items: [song(owner)], TotalRecordCount: 1 });
    }
    if (pathname === '/Artists' || pathname === '/Users/' + user + '/Items') return json({ Items: [], TotalRecordCount: 0 });
    return res.writeHead(404).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const label = name => 'MediaManager (' + new URL(api).host + ') · ' + name;
  await page.goto(player);
  await button('Media library').click();
  const login = page.locator('.server-login');
  for (const [index, account] of accounts.entries()) {
    if (index) {
      await librarySettings(page, 1).click();
      await button('Add source').click();
    }
    await login.getByLabel('Server URL').fill(api);
    await login.getByLabel('Username').fill(account.name);
    await login.getByRole('button', { name: index ? 'Add source' : 'Sign in', exact: true }).click();
    await page.locator('.card-link').filter({ hasText: 'Exclusive ' + account.name }).waitFor();
  }
  const category = page.locator('.category-tile');
  const badges = page.locator('.home-row .server-badge');
  await badges.first().waitFor({ state: 'attached' });
  const visibility = page.getByRole('switch', { name: 'Show source badges on hover or focus' });
  for (const enabled of [true, false]) {
    await librarySettings(page, 2).click();
    await button('Display and playback').click();
    assert.equal(await visibility.getAttribute('aria-checked'), String(enabled));
    await visibility.click();
    await page.keyboard.press('Escape');
    if (enabled) {
      assert.equal(await badges.count(), 0);
      await page.reload();
      await category.waitFor();
      await page.getByText('Overture Archive', { exact: true }).waitFor();
      assert.equal(await badges.count(), 0);
    } else await badges.first().waitFor({ state: 'attached' });
  }
  for (const width of [274, 320, 354]) {
    await page.setViewportSize({ width, height: 760 });
    assert.ok(await page.locator('.home-title').evaluate(header => {
      const label = header.querySelector('.media-scope .choice-trigger > span');
      const title = header.querySelector('h1');
      const action = header.querySelector('.home-customize').getBoundingClientRect();
      return label.scrollWidth <= label.clientWidth && title.scrollWidth <= title.clientWidth &&
        action.height >= 44 && action.width >= 44 && action.right <= innerWidth;
    }), 'The library scope and the heading remain readable together at ' + width);
  }
  assert.deepEqual(await category.allTextContents(), ['Music']);
  await category.click();
  const sheet = page.locator('.category-sheet[open]');
  for (const { name } of accounts) await sheet.getByText('Selection ' + name, { exact: true }).waitFor();
  assert.ok(await sheet.evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.top > 12 && box.top < innerHeight * .1 && box.bottom === innerHeight && node.scrollWidth <= node.clientWidth;
  }));
  await sheet.locator('.media-scope .choice-trigger').click();
  await sheet.getByRole('option').filter({ hasText: 'Broadcast' }).click();
  await sheet.getByText('Selection Broadcast', { exact: true }).waitFor();
  assert.equal(await sheet.getByText('Selection Archive', { exact: true }).count(), 0);
  assert.equal(await sheet.locator('.card-source').count(), 0);
  await page.keyboard.press('Escape');
  assert.ok(await category.evaluate(button => button === document.activeElement));
  const homeScope = page.locator('.home-row header .media-scope .choice-trigger');
  await homeScope.getByText('All libraries', { exact: true }).waitFor();
  await homeScope.click();
  await page.getByRole('option').filter({ hasText: 'Archive' }).click();
  await button('Records').waitFor();
  await page.setViewportSize({ width: 1280, height: 720 });
  const cards = page.locator('.media-card').filter({ hasText: 'Overture' });
  assert.equal(await cards.count(), 1);
  assert.equal(await cards.locator('.card-source').getAttribute('title'), '1 · ' + label('Archive') + '\n2 · ' + label('Broadcast'));
  await cards.hover();
  assert.deepEqual(await cards.locator('.server-mark:visible').allTextContents(), ['1', '2']);
  assert.ok(await cards.locator('.server-badge').evaluate(stack => {
    const [first, second] = [...stack.children].map(item => item.getBoundingClientRect());
    const mark = stack.firstElementChild;
    const probe = mark.cloneNode(true);
    probe.lastElementChild.textContent = '12';
    stack.append(probe);
    // Hover scales the artwork. Measure layout before the transform rounds each row at a different y.
    const sameSize = mark.offsetWidth === probe.offsetWidth && mark.offsetHeight === probe.offsetHeight;
    probe.remove();
    return first.top > second.bottom && first.left === second.left && sameSize && getComputedStyle(mark).borderWidth === '0px';
  }));
  await button('More actions for Overture Archive').click();
  await button('Playback source ' + label('Archive')).click();
  assert.deepEqual(await page.getByRole('option').locator('.source-number').allTextContents(), ['1', '2']);
  await page.getByRole('option', { name: label('Broadcast'), exact: true }).click();
  for (const [step, { user, name, album }] of [accounts[1], accounts[0]].entries()) {
    if (step) {
      await button('Active source ' + label('Broadcast')).click();
      await page.getByRole('option', { name: label(name), exact: true }).click();
    }
    await page.getByRole('heading', { name: 'Overture ' + name, exact: true }).waitFor();
    await page.locator('.music-item').filter({ hasText: 'Solo ' + name }).waitFor();
    assert.equal(await page.locator('.music-item').count(), 1);
    assert.deepEqual(reads.at(-1), [user, user, album]);
    await page.locator('.music-row [aria-haspopup="dialog"]').click();
    const edit = page.locator('.more-actions').getByRole('button', { name: 'Edit metadata', exact: true });
    await page.locator('.more-actions').waitFor();
    if (!step) {
      assert.equal(await edit.count(), 0);
      await page.keyboard.press('Escape');
    } else await edit.click();
  }
  assert.deepEqual(reads.map(row => row[0]), [accounts[1].user, accounts[0].user]);
  const panel = page.locator('.admin-panel');
  await panel.getByRole('button', { name: 'Manage lyrics', exact: true }).click();
  await page.setViewportSize({ width: 360, height: 640 });
  const choosing = page.waitForEvent('filechooser');
  await panel.getByRole('button', { name: 'Choose lyrics file' }).click();
  const bytes = Buffer.from('\uFEFF[00:00.55]A new morning\r\n');
  await (await choosing).setFiles({ name: 'private-song.LRC', mimeType: 'text/plain', buffer: bytes });
  await page.getByRole('alertdialog').getByRole('button', { name: 'Choose lyrics file' }).click();
  await panel.getByText('00:00.550', { exact: true }).waitFor();
  await panel.getByText('A new morning', { exact: true }).waitFor();
  assert.deepEqual(uploads, [[accounts[0].user, accounts[0].track, '"song-0"', 'text/plain', 'lyrics.lrc', bytes]]);
  await checkAdminWidth(panel);
  await panel.locator('.mm-topbar-end').getByRole('button', { name: 'Back to library' }).click();
  await page.locator('.music-item').filter({ hasText: 'Solo Archive (updated)' }).waitFor();
  assert.equal(reads.length, 3);
  assert.deepEqual(reads.at(-1), [accounts[0].user, accounts[0].user, accounts[0].album]);
});

test('protects a signed-in profile on return and recovers it with a password', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const user = '1'.repeat(32), other = '2'.repeat(32), library = '3'.repeat(32);
  let logins = 0, views = 0, familyOffline = false, familyViews = 0;
  let administrator = true;
  const collectionWrites = [];
  const familyBox = { Id: '10', Name: 'Family viewing', Type: 'BoxSet', CanEditItems: true };
  const submissions = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, x-emby-authorization, x-emby-token, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const path = new URL(req.url, 'http://localhost').pathname.replace(/^\/emby\//, '/');
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    let body = '';
    for await (const part of req) body += part;
    submissions.push([req.url, req.headers, body]);
    if (path === '/System/Ping') return res.end('Emby Server');
    if (path === '/Users/AuthenticateByName') {
      if (JSON.parse(body).Pw !== 'server-password') return res.writeHead(401).end();
      const account = JSON.parse(body).Username === 'Bob' ? { Id: other, Name: 'Bob' }
        : { Id: user, Name: 'Ava', Policy: { IsAdministrator: administrator } };
      return json({ User: account, ServerId: 'film-server', AccessToken: 'login-' + ++logins });
    }
    if (path === '/System/Info/Public') return json({ Version: '4.8.1.0', Id: 'film-server' });
    if (path === '/Users/' + user) return json({ Id: user, ServerId: 'film-server', Name: 'Ava',
      Policy: { IsAdministrator: administrator }, HasConfiguredPassword: true, Configuration: { ProfilePin: '016819' } });
    if (path === '/Users/' + other) return json({ Id: other, HasConfiguredPassword: true, Configuration: {},
      Policy: { EnableCollectionManagement: true } });
    if (path === '/Users/' + other + '/Items' && new URL(req.url, 'http://localhost').searchParams.get('IncludeItemTypes') === 'BoxSet') {
      return json({ Items: [familyBox], TotalRecordCount: 1 });
    }
    if (path === '/Users/' + other + '/Items/' + familyBox.Id) return json(familyBox);
    if (path === '/Collections/' + familyBox.Id + '/Items' && req.method === 'POST') {
      collectionWrites.push({ body: JSON.parse(body), authorized: JSON.stringify(req.headers).includes('login-3') });
      return json({ ItemAddedCount: 1 });
    }
    if (path === '/Users/' + user + '/Views') {
      views++;
      return json({ Items: [{ Id: '7', Guid: library, Name: 'Private cinema', CollectionType: 'movies' }] });
    }
    if (path === '/Users/' + other + '/Views') {
      familyViews++;
      if (familyOffline) return res.writeHead(503).end();
      return json({ Items: [{ Id: '8', Guid: '4'.repeat(32), Name: 'Family cinema', CollectionType: 'movies' }] });
    }
    if (path.endsWith('/Items') && path.includes('/Users/')) return json({ Items: [{
      Id: '9', Guid: '5'.repeat(32), Type: 'Movie', Name: path.includes(other) ? 'Family show' : 'Private show',
    }], TotalRecordCount: 1 });
    if (path === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(Array.from({ length: 7 },
      (_, i) => ['homesection' + i, i ? 'none' : 'smalllibrarytiles'])) });
    return json({ Items: [], TotalRecordCount: 0 });
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  const panel = name => page.getByRole('dialog', { name, exact: true });
  const enable = 'Require profile PIN', unlock = 'Unlock profile', disable = 'Turn off profile lock';
  const forget = button('Forgot PIN? Sign in with password');
  const login = page.locator('.mm-connect-wizard .server-login');
  const password = login.getByLabel('Password', { exact: true });
  async function recover() {
    await forget.click();
    assert.equal(await button('Use a sign-in code').count(), 0);
    await page.waitForFunction(() => document.activeElement?.matches('dialog[open] .server-login input[type=password]'));
    assert.equal(await password.inputValue(), '');
    await password.fill('server-password');
    await login.getByRole('button', { name: 'Sign in again' }).click();
    try {
      await login.waitFor({ state: 'hidden' });
      await button('Private cinema').waitFor();
    } catch (error) {
      t.diagnostic(JSON.stringify({ logins, views, invalid: await login.locator('input:invalid').count(),
        alerts: await login.getByRole('alert').allTextContents() }));
      throw error;
    }
  }
  async function confirm(title, pin) {
    if (pin) await panel(title).getByLabel('Profile PIN', { exact: true }).fill(pin);
    await panel(title).getByRole('button', { name: title, exact: true }).click();
  }
  await page.goto(player);
  await button('Media library').click();
  await page.getByRole('button', { name: /^Source plugin/ }).click();
  await page.getByRole('option', { name: 'Emby Server', exact: true }).click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await page.getByLabel('Password', { exact: true }).fill('server-password');
  await button('Sign in').click();
  await button('Private cinema').waitFor();
  const count = views;
  await librarySettings(page, 1).click();
  await button('Manage server').waitFor();
  await button(enable).click();
  await confirm(enable, '016819');
  await button(disable).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(views, count, 'Setting a PIN must not reload the visible library');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await button(unlock).waitFor();
  assert.equal(await button('Reconnect').count(), 0);
  assert.equal(views, count);
  assert.equal(await button('Private cinema').count(), 0);
  administrator = false;
  await button(unlock).click();
  await confirm(unlock, '16819');
  await panel(unlock).getByRole('alert').filter({ hasText: /PIN did not match/ }).waitFor();
  await confirm(unlock, '016819');
  await button('Private cinema').waitFor();
  await librarySettings(page, 1).click();
  await button(disable).waitFor();
  assert.equal(await button('Manage server').count(), 0);
  await page.keyboard.press('Escape');
  assert.equal(logins, 1);
  assert.doesNotMatch(JSON.stringify(submissions), /016819/);
  await page.reload();
  await button(unlock).click();
  await forget.click();
  await password.fill('incomplete');
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })));
  await button(unlock).click();
  await recover();
  assert.equal(logins, 2);
  await librarySettings(page, 1).click();
  await button('Add source').click();
  await login.getByLabel('Server URL').fill(api);
  await login.getByLabel('Username').fill('Bob');
  await password.fill('server-password');
  await login.locator('.login-options summary').click();
  await login.getByLabel('Server alias (optional)').fill('Family');
  await login.getByRole('button', { name: 'Add source' }).click();
  await librarySettings(page, 2).click();
  await button('Active source All sources').click();
  await page.getByRole('option', { name: 'Family', exact: true }).click();
  await button('Family cinema').waitFor();
  assert.equal(await button('Private cinema').count(), 0);
  await librarySettings(page, 2).click();
  await button('Active source Family').click();
  await page.getByRole('option', { name: 'Emby (' + new URL(api).host + ')', exact: true }).click();
  await recover();
  assert.equal(logins, 4);
  assert.equal(await button('Family cinema').count(), 0);
  await librarySettings(page, 2).click();
  await button(disable).click();
  await confirm(disable);
  await button(enable).nth(1).waitFor();
  assert.equal(await button(disable).count(), 0);
  await page.reload();
  await button('Private cinema').waitFor();
  assert.equal(await button('Family cinema').count(), 0);
  familyOffline = true;
  await button('Search').click();
  const search = page.locator('.catalog-search input');
  await search.fill('show');
  await search.press('Enter');
  const grid = page.locator('.catalog-view .catalog-grid');
  await grid.getByText('Private show', { exact: true }).waitFor();
  const warning = page.locator('.source-notice');
  await warning.getByText(/Family/).waitFor();
  assert.equal(await grid.getByText('Family show', { exact: true }).count(), 0);
  const attempts = familyViews;
  familyOffline = false;
  await warning.getByRole('button', { name: 'Reconnect' }).press('Enter');
  await grid.getByText('Family show', { exact: true }).waitFor();
  await warning.waitFor({ state: 'detached' });
  assert.ok(familyViews > attempts);
  assert.equal(await search.inputValue(), 'show');
  await grid.getByText('Private show', { exact: true }).waitFor();
  // Both accounts returned the same item ID. Only the search-only account
  // can edit collections. Its directory and credentials must stay paired.
  await grid.getByRole('button', { name: 'More actions for Family show' }).click();
  await button('Add to collection').click();
  await button(familyBox.Name).click();
  await page.getByText('Added to collection.', { exact: true }).waitFor();
  await button('Done').click();
  assert.deepEqual(collectionWrites, [{ body: { Ids: '9', userId: other, SkipDuplicates: null }, authorized: true }]);
  assert.equal(await search.inputValue(), 'show');
  await grid.getByRole('button', { name: 'More actions for Private show' }).click();
  await button('Add to playlist').waitFor();
  assert.equal(await button('Add to collection').count(), 0);
  await page.keyboard.press('Escape');
  await button('Home').click();
  await librarySettings(page, 2).click();
  const source = panel('Settings').getByRole('switch', { name: 'Emby Server', exact: true });
  await source.click();
  const review = page.getByRole('alertdialog', { name: 'Disable this source plugin?' });
  await review.getByText(/Ava/).waitFor();
  await review.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await source.getAttribute('aria-checked'), 'true');
  await source.click();
  await review.getByRole('button', { name: 'Stop and disconnect' }).click();
  await panel('Settings').waitFor({ state: 'hidden' });
  assert.equal(await button('Private cinema').count(), 0);
});

test('the installed plugin panel persists explicit choices for every playback category without activating effects', async t => {
  const player = await listen(t, await createPlayerServer());
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const open = async () => {
    await page.goto(player);
    await page.getByRole('button', { name: 'Media library', exact: true }).click();
    await page.getByRole('button', { name: 'Plugins', exact: true }).click();
  };
  await open();
  const panel = page.getByRole('region', { name: 'Installed plugins' });
  const names = ['DandanPlay danmaku', 'Standard video shaders', 'MediaPipe Selfie Segmentation',
    'Standard playback filters', 'ZipDepth Spatial Depth'];
  const control = (name, value) => panel.getByRole('button', { name: name + ' ' + value, exact: true });
  const choose = async (name, from, to) => {
    await control(name, from).click();
    const list = page.getByRole('listbox', { name, exact: true });
    await list.getByRole('option').getByText(to, { exact: true }).click();
    await control(name, to).waitFor();
  };
  await page.setViewportSize({ width: 354, height: 760 });
  await control(names[0], 'On demand').waitFor();
  assert.equal(await panel.locator('.choice-trigger').count(), names.length);
  assert.equal(await panel.getByRole('button', { name: /^Disable / }).count(), 0);
  assert.ok(await panel.locator('.choice-menu').evaluateAll(rows => rows.every(row =>
    row.scrollWidth <= row.clientWidth && row.querySelector('button').getBoundingClientRect().height >= 44)));
  for (const name of names) await choose(name, 'On demand', 'On');
  await open();
  for (const name of names) await choose(name, 'On', 'Off');
  await open();
  for (const name of names) await control(name, 'Off').waitFor();
  await choose(names[0], 'Off', 'On demand');
  await open();
  await control(names[0], 'On demand').waitFor();
  await control(names[1], 'Off').waitFor();
  assert.equal(await page.getByLabel('Server URL', { exact: true }).isVisible(), false);
  await page.getByRole('dialog').getByRole('button', { name: 'Back', exact: true }).click();
  await page.getByLabel('Server URL', { exact: true }).waitFor();
  assert.ok(await page.getByRole('button', { name: 'Plugins', exact: true }).evaluate(button => button.matches(':focus')));
});

test('restores a filtered home, browses the selected library and renews an expired identity without deleting it', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const user = '1'.repeat(32), movie = '2'.repeat(32), library = '3'.repeat(32), hidden = '4'.repeat(32);
  const prefs = Object.fromEntries(Array.from({ length: 10 }, (_, index) => ['homesection' + index, ['smalllibrarytiles', 'resume', 'latestmedia'][index] ?? 'none']));
  const views = [{ Id: library, Name: 'Cinema', CollectionType: 'movies' }, { Id: hidden, Name: 'Archive', CollectionType: 'movies' }];
  const item = { Id: movie, Name: 'A rainy afternoon', Type: 'Movie', RunTimeTicks: 1e9, UserData: { PlaybackPositionTicks: 4e8 } };
  const resumeItems = [{ ...item, Id: '9'.repeat(32), Name: 'Excluded title', ParentId: hidden, ImageTags: { Primary: 'excluded' } },
    { ...item, Id: '8'.repeat(32), Name: 'Excluded nested title', ParentId: '5'.repeat(32), ImageTags: { Primary: 'nested' } },
    item, ...Array.from({ length: 8 }, (_, index) => ({
    Id: String(100 + index).padStart(32, '0'), Name: 'Feature ' + (index + 1), Type: 'Movie', ParentId: library,
  }))];
  const reads = [], devices = [], imageRequests = [], scans = [];
  let filterRequests = 0;
  let login = 0, expired = false, logouts = 0, holdDetail, offline = false, holdRecovery;
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (path === '/Users/AuthenticateByName') {
      devices.push(/DeviceId="([^"]+)"/.exec(req.headers.authorization)?.[1]);
      expired = false;
      return json(200, { User: { Id: user, Name: 'Ava' }, ServerId: 'film-server', AccessToken: 'login-' + ++login });
    }
    if (path.includes('/Images/')) imageRequests.push(url);
    if (path === '/Items/' + movie + '/Images/Primary') {
      return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="120"><rect width="80" height="120" fill="teal"/></svg>');
    }
    if (path === '/Sessions/Logout') { ++logouts; return res.writeHead(204).end(); }
    if (holdRecovery) await holdRecovery;
    if (offline) return json(503, {});
    if (expired || !req.headers.authorization?.includes('Token="login-' + login + '"')) return json(401, {});
    reads.push(url);
    if (path === '/Users/Me' || path === '/Users/' + user) return json(200, {
      Id: user, ServerId: 'film-server', Name: 'Ava', Policy: { IsAdministrator: true }, Configuration: { LatestItemsExcludes: [hidden] },
    });
    if (path === '/Items/' + library + '/MetadataEditor') {
      res.setHeader('ETag', '"home-folder"');
      return json(200, { Item: views[0] });
    }
    if (path === '/Items/' + library + '/Refresh') {
      assert.equal(req.method, 'POST');
      assert.equal(req.headers['if-match'], '"home-folder"');
      scans.push(Object.fromEntries(url.searchParams));
      return res.writeHead(204).end();
    }
    if (path === '/Items/' + '8'.repeat(32) + '/Ancestors') return json(200, [{ Id: '5'.repeat(32) }, { Id: hidden }]);
    if (path === '/Items/' + movie + '/Ancestors') return json(200, [{ Id: library }]);
    if (path === '/UserViews') return json(200, { Items: views });
    if (path === '/Items/Filters2') {
      if (++filterRequests === 1) return json(503, {});
      if (url.searchParams.get('IncludeItemTypes') === 'Playlist') {
        return json(200, { Genres: [], Tags: ['Evening'], Years: [], OfficialRatings: [] });
      }
      return json(200, { Genres: [{ Id: '7'.repeat(32), Name: 'Drama' }, { Id: '6'.repeat(32), Name: 'History' }],
        Tags: ['Alpine', 'Tour', ...Array.from({ length: 10 }, (_, n) => 'Series ' + n)],
        Years: [1901, 2023, 2024], OfficialRatings: ['PG', 'PG-13'],
        AudioLanguages: [{ Name: 'English (eng)', Value: 'eng' }], SubtitleLanguages: [{ Name: 'Japanese (jpn)', Value: 'jpn' }] });
    }
    if (path === '/Studios') {
      const Items = url.searchParams.get('IncludeItemTypes') === 'Movie'
        ? [{ Id: '3'.repeat(32), Name: 'A & B' }, { Id: '4'.repeat(32), Name: 'Ocean Films' }] : [];
      return json(200, { Items, TotalRecordCount: Items.length });
    }
    if (path.startsWith('/emby/') && !path.endsWith('/Items')) {
      const formats = { Containers: ['mkv', 'Matroska'], AudioCodecs: ['aac', 'AAC'], AudioLayouts: ['stereo', 'Stereo'],
        VideoCodecs: ['hevc', 'HEVC'], ExtendedVideoTypes: ['Hdr10', 'HDR10'], SubtitleCodecs: ['subrip', 'SRT'] };
      const [Id, Name] = formats[path.slice(6)];
      assert.equal(url.searchParams.get('IncludeItemTypes'), 'Movie');
      return json(200, { Items: [{ Id, Name }], TotalRecordCount: 1 });
    }
    if (path === '/Localization/Cultures') return json(200, playbackCultures);
    if (path === '/Users/' + user + '/GroupingOptions') return json(200,
      views.filter(view => view.CollectionType === 'movies' || view.CollectionType === 'tvshows'));
    if (path === '/DisplayPreferences/usersettings') {
      if (req.method === 'POST') {
        const parts = [];
        for await (const part of req) parts.push(part);
        Object.assign(prefs, JSON.parse(Buffer.concat(parts)).CustomPrefs);
        return res.writeHead(204).end();
      }
      return json(200, { CustomPrefs: prefs, Client: 'emby' });
    }
    if (path.endsWith('/Items') && url.searchParams.get('Limit') === '12') {
      if (url.searchParams.get('SortBy') === 'DateCreated,SortName') return json(200, { Items: [{
        Id: '7'.repeat(32), Name: 'Older addition', Type: 'Movie', DateCreated: '2025-03-10T12:00:00Z',
      }], TotalRecordCount: 1 });
      return json(200, { Items: [{ Id: '6'.repeat(32), Name: 'New release', Type: 'Movie',
        PremiereDate: '2025-01-21T00:00:00Z' }], TotalRecordCount: 1 });
    }
    if (holdDetail && path === '/Users/' + user + '/Items/' + movie) await holdDetail;
    if (path === '/Users/' + user + '/Items/' + movie) return json(200, { ...item, PartCount: 2,
      ImageTags: { Primary: 'c'.repeat(32) }, Overview: 'The cinema on the hill overlooks the town. '.repeat(11),
      MediaStreams: [{ Type: 'Audio', Index: 3, DisplayTitle: 'French', Codec: 'aac', IsDefault: true },
        { Type: 'Audio', Index: 6, DisplayTitle: 'English', Codec: 'ac3', Language: 'eng' },
        ...Array.from({ length: 8 }, (_, i) => ({ Type: 'Audio', Index: i + 10, DisplayTitle: 'Commentary ' + (i + 1), Codec: 'aac' })),
        ...Array.from({ length: 10 }, (_, i) => ({ Type: 'Subtitle', Index: i + 30, DisplayTitle: 'Translation ' + (i + 1),
          Codec: 'subrip', IsDefault: i === 1 }))] });
    if (path.endsWith('/AdditionalParts')) return json(200, { Items: [] });
    if (path.endsWith('/Items/Resume')) return json(200, { Items: resumeItems, TotalRecordCount: resumeItems.length });
    if (path.endsWith('/Items') && url.searchParams.get('Years') === '1901') return json(200, { Items: [], TotalRecordCount: 0 });
    if (path.endsWith('/Items') && url.searchParams.get('IncludeItemTypes') === 'Playlist') {
      const lists = [{ Id: 'b'.repeat(32), Type: 'Playlist', Name: 'Late screening' },
        { Id: 'd'.repeat(32), Type: 'Playlist', Name: 'Weekend shorts' }];
      const Items = url.searchParams.get('Tags') === 'Evening' ? lists.slice(0, 1) : lists;
      return json(200, { Items, TotalRecordCount: Items.length });
    }
    if (path.endsWith('/Items')) return json(200, { Items: [item], TotalRecordCount: 1 });
    return json(404, {});
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await page.locator('.login-options summary').click();
  await page.getByLabel('Server alias (optional)').fill('  Living room  ');
  await button('Sign-in method Server account').waitFor();
  await checkKeyboardAccess(page, page.getByLabel('Server alias (optional)'));
  await button('Sign in').click();
  await page.getByRole('heading', { name: 'Continue watching' }).waitFor();
  const capsule = page.locator('.home-bar .mm-brand-capsule-peer');
  await capsule.getByText('Living room', { exact: true }).waitFor();
  await button('Cinema').waitFor();
  const cinemaMenu = page.locator('.library-tiles').getByRole('button', { name: 'More actions for Cinema', exact: true });
  await cinemaMenu.click();
  await button('Scan library files').click();
  await page.locator('.card-menu[open]').waitFor({ state: 'hidden' });
  await cinemaMenu.click();
  await button('Refresh metadata').click();
  await button('Refresh mode Search for missing metadata').click();
  await page.getByRole('option', { name: 'Replace all metadata' }).click();
  await page.getByRole('switch', { name: 'Replace existing images' }).click();
  await button('Refresh metadata').click();
  await page.getByRole('dialog', { name: 'Refresh metadata' }).waitFor({ state: 'hidden' });
  assert.deepEqual(scans, [
    { Recursive: 'true', MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default', ReplaceAllImages: 'false', ReplaceAllMetadata: 'false' },
    { Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh', ReplaceAllImages: 'true', ReplaceAllMetadata: 'true' },
  ]);
  assert.equal(await page.locator('.home-spotlight').count(), 0);
  assert.equal(await page.locator('.home-title h1').innerText(), 'My media');
  assert.equal(await button('Customize home').count(), 1);
  assert.equal(await page.locator('.resume-caption').innerText(), '1:00 remaining');
  assert.equal(await page.locator('.card-progress').evaluate(node => node.style.width), '40%');
  assert.equal(await page.getByText('Excluded title').count(), 0);
  assert.equal(await page.getByText('Excluded nested title').count(), 0);
  assert.ok(reads.some(url => url.pathname === '/Items/' + '8'.repeat(32) + '/Ancestors'));
  assert.equal(imageRequests.some(url => url.pathname.includes('9'.repeat(32)) || url.pathname.includes('8'.repeat(32))), false);
  const rail = page.locator('.catalog-rail').filter({ hasText: item.Name });
  const art = rail.locator('.card-art').first();
  const track = rail.locator('.home-strip');
  assert.ok(await rail.getByRole('button', { name: item.Name + ' 1:00 remaining', exact: true }).isVisible());
  assert.ok(await art.evaluate(node => {
    const time = node.querySelector('.resume-caption').getBoundingClientRect();
    const progress = node.querySelector('.card-progress').getBoundingClientRect();
    return time.width > 0 && time.right < node.getBoundingClientRect().right && time.bottom < progress.top;
  }));
  await track.locator('.card-link').first().hover();
  assert.ok(await track.evaluate(node =>
    getComputedStyle(node).overflowY === 'hidden' && node.scrollHeight === node.clientHeight));
  const desktop = page.viewportSize();
  await page.evaluate(attachController);
  const pressPad = key => page.evaluate(key => window.pressPad(key), key);
  for (const width of [274, 320, 390, 1024]) {
    await page.setViewportSize({ width, height: 660 });
    assert.ok(await page.locator('.library-tiles .media-card').evaluateAll(cards => cards.length === 2 && cards.every(card => {
      const title = card.querySelector('.card-caption > bdi');
      const action = card.querySelector('.card-actions').getBoundingClientRect();
      return title.scrollHeight <= Math.ceil(parseFloat(getComputedStyle(title).lineHeight)) &&
        title.getBoundingClientRect().right <= action.left && action.width >= 44 && action.height >= 44;
    })), 'A short library name fits beside the actions at ' + width);
  }
  await page.setViewportSize({ width: 390, height: 660 });
  await librarySettings(page, 1).waitFor();
  assert.equal(await page.locator('.home-bar .mm-topbar-end button.app-settings').count(), 1);
  assert.equal(await button('Customize home').innerText(), 'Customize home');
  assert.ok(await capsule.locator('.mm-brand-capsule-label').evaluate(label => label.scrollWidth <= label.clientWidth));
  await page.locator('[data-shelf=movies] .card-link').first().waitFor();
  await track.locator('.card-link').first().focus();
  await pressPad(15);
  await pressPad(13);
  assert.ok(await page.locator('[data-shelf=movies] .card-link:focus').evaluate(link =>
    link.getBoundingClientRect().bottom < document.querySelector('.home-bar nav').getBoundingClientRect().top));
  await pressPad(12);
  assert.ok(await track.evaluate(strip => {
    const card = strip.querySelector('.card-link:focus'), art = card.querySelector('.card-art');
    const style = getComputedStyle(art), inset = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
    const box = art.getBoundingClientRect(), bounds = strip.getBoundingClientRect();
    return getComputedStyle(card).outlineStyle === 'none' && style.outlineStyle === 'solid' &&
      box.left - inset >= bounds.left - 1 && box.right + inset <= bounds.right + 1 &&
      box.top - inset >= Math.max(bounds.top, document.querySelector('.home-bar').getBoundingClientRect().bottom) - 1 &&
      box.bottom + inset < card.querySelector('.card-caption').getBoundingClientRect().top;
  }), 'One unclipped focus ring surrounds the artwork above its caption');
  await pressPad(2);
  const menuItem = page.locator('.card-menu[open] .mm-scope-item:focus');
  await menuItem.waitFor();
  assert.ok(await page.locator('.card-menu-thumb').evaluate(thumb => {
    const box = thumb.getBoundingClientRect(), head = thumb.parentElement.getBoundingClientRect();
    const text = thumb.nextElementSibling.getBoundingClientRect();
    const first = thumb.closest('dialog').querySelector('.mm-scope-item').getBoundingClientRect();
    return box.top === head.top && box.left === head.left && head.bottom - box.bottom <= 1 &&
      text.left - box.right >= 12 && first.top - head.bottom >= 12;
  }), 'The thumbnail fills the leading edge and leaves space for the title');
  assert.ok(await menuItem.evaluate(node => {
    const style = getComputedStyle(node);
    return style.outlineStyle === 'solid' && style.color !== getComputedStyle(node.parentElement).color &&
      parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth) <= 0;
  }), 'The focused action inverts inside the scrolling body');
  await pressPad(1);
  assert.equal(await track.locator('.card-link:focus').count(), 1);
  await page.mouse.move(10, 10);
  await track.evaluate(strip => { strip.scrollLeft = 0; });
  await page.emulateMedia({ reducedMotion: 'reduce' });
  const resumeCard = track.locator('.card-link').first();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => window.scrollTo(0, 0));
  await resumeCard.focus();
  const portraitTop = (await resumeCard.boundingBox()).y;
  for (const rotate of [false, true]) {
    await page.keyboard.press('Enter');
    await page.locator('.detail-sheet[open]').waitFor();
    if (rotate) await page.setViewportSize({ width: 844, height: 390 });
    await page.keyboard.press('Escape');
    await page.locator('.detail-sheet[open]').waitFor({ state: 'detached' });
    assert.ok(await resumeCard.evaluate(card => {
      const { x, top, bottom, width } = card.getBoundingClientRect();
      return card.matches(':focus') && top >= document.querySelector('.home-bar').getBoundingClientRect().bottom &&
        bottom < document.querySelector('.home-bar nav').getBoundingClientRect().top &&
        card.contains(document.elementFromPoint(x + width / 2, bottom - 4));
    }), 'The original Continue Watching card clears both bars and remains tappable after returning');
    if (!rotate) assert.ok(Math.abs((await resumeCard.boundingBox()).y - portraitTop) <= 1);
  }
  for (const dir of ['ltr', 'rtl']) {
    await page.setViewportSize({ width: 354, height: 760 });
    await rail.evaluate((node, dir) => node.dir = dir, dir);
    const first = await art.boundingBox(), second = await rail.locator('.card-art').nth(1).boundingBox();
    assert.ok(first.width > 230 && first.width < 294);
    assert.ok(dir === 'ltr' ? second.x < 330 : second.x + second.width > 24);
    await rail.getByRole('button', { name: 'Next', exact: true }).click();
    const after = await rail.locator('.card-art').nth(1).boundingBox();
    assert.ok(Math.abs(first.x - after.x) <= 1);
    await rail.getByRole('button', { name: 'Previous', exact: true }).click();
    assert.equal(await track.evaluate(node => node.scrollLeft), 0);
  }
  await rail.evaluate(node => node.removeAttribute('dir'));
  await page.setViewportSize(desktop);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await rail.hover();
  const frame = await art.boundingBox(), paddle = await rail.getByRole('button', { name: 'Next', exact: true }).boundingBox();
  assert.ok(Math.abs((paddle.y + paddle.height / 2) - (frame.y + frame.height / 2)) <= 1);
  assert.equal(await rail.locator('.rail-paddle').first().isVisible(), false);
  await page.mouse.move(frame.x + frame.width - 12, frame.y + frame.height / 2);
  await page.mouse.down();
  await page.mouse.move(frame.x + 12, frame.y + frame.height / 2, { steps: 8 });
  await page.mouse.up();
  assert.ok(await track.evaluate(node => node.scrollLeft > 6));
  assert.equal(await page.getByRole('dialog').count(), 0);
  const releases = page.locator('[data-shelf=movies]');
  await releases.getByText('New release', { exact: true }).waitFor();
  assert.equal(await releases.locator('h2').innerText(), 'Cinema');
  assert.equal(await releases.locator('h2 svg').count(), 0);
  assert.equal(await releases.locator('.home-row-all svg').count(), 1);
  assert.equal(await releases.locator('.card-caption small').innerText(), '2025');
  assert.equal(await releases.locator('.choice-trigger').count(), 0);
  const initialFilms = reads.filter(url => url.pathname.endsWith('/Items')).map(url => url.searchParams);
  assert.deepEqual(initialFilms.map(query => query.get('ParentId')), [library]);
  assert.equal(initialFilms[0].get('SortBy'), 'PremiereDate,SortName');
  assert.equal(initialFilms[0].get('SortOrder'), 'Descending,Ascending');
  assert.ok(initialFilms[0].has('MaxPremiereDate'));
  assert.equal(reads.some(url => url.pathname.endsWith('/Latest')), false);
  await button('More actions for A rainy afternoon').click();
  assert.equal(await button('Remove from Continue Watching').count(), 0);
  const menuRows = page.locator('.card-menu[open] .mm-scope-item');
  await menuRows.nth(1).hover();
  assert.ok(await menuRows.nth(1).evaluate(node => node.matches(':focus')));
  await page.keyboard.press('ArrowUp');
  assert.ok(await menuRows.first().evaluate(node => node.matches(':focus-visible')));
  assert.notEqual(await menuRows.first().evaluate(node => getComputedStyle(node).backgroundColor),
    await menuRows.nth(1).evaluate(node => getComputedStyle(node).backgroundColor));
  await page.keyboard.press('Escape');
  assert.ok(await button('More actions for A rainy afternoon').evaluate(node => node.matches(':focus')));
  await button('Cinema').click();
  const gridCard = page.locator('.catalog-grid .card-link');
  await gridCard.waitFor();
  assert.equal(reads.at(-1).searchParams.get('ParentId'), library);
  assert.equal(reads.at(-1).searchParams.get('SortBy'), 'PremiereDate,SortName');
  assert.equal(reads.at(-1).searchParams.get('SortOrder'), 'Descending,Ascending');
  const loaded = reads.filter(url => url.pathname.endsWith('/Items')).length;
  const catalogViewport = page.viewportSize();
  const countLabel = page.locator('.catalog-heading .catalog-summary');
  await countLabel.waitFor();
  const originalCount = await countLabel.elementHandle();
  await page.setViewportSize({ width: 1320, height: 820 });
  const libraryNav = page.locator('.home-bar nav').getByRole('button', { name: 'Library', exact: true });
  await libraryNav.press('Enter');
  const currentShelf = page.locator('.library-drawer [aria-current=page]');
  assert.ok(await currentShelf.evaluate(node => node.matches(':focus') && node.textContent === 'Cinema'));
  const pin = button('Pin library drawer');
  assert.ok(await pin.evaluate(node => node.closest('header') && !node.textContent));
  await pin.click();
  const unpin = button('Unpin library drawer');
  await unpin.waitFor();
  await libraryNav.press('Enter');
  assert.ok(await currentShelf.evaluate(node => node.matches(':focus') && !!node.closest('aside')));
  await page.keyboard.press('ArrowDown');
  assert.ok(await page.locator('aside .library-drawer :focus').evaluate(node => !node.matches('[aria-current=page]')));
  await page.keyboard.press('Escape');
  assert.ok(await libraryNav.evaluate(node => node.matches(':focus')));
  await page.setViewportSize({ width: 320, height: 600 });
  await unpin.waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 1320, height: 820 });
  await unpin.click();
  assert.ok(await libraryNav.evaluate(node => node.matches(':focus')));
  await page.setViewportSize({ width: 320, height: 600 });
  assert.ok(await countLabel.evaluate((node, previous) => node === previous, originalCount));
  assert.ok(await page.locator('.catalog-sort .choice-trigger span').evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.locator('.catalog-sort .choice-trigger').press('Tab');
  assert.ok(await button('Descending').evaluate(node => {
    const style = getComputedStyle(node);
    return node.matches(':focus-visible') && parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth) <= 0;
  }));
  const filters = page.getByRole('dialog', { name: 'Filters' });
  assert.equal(filterRequests, 0, 'facet requests are deferred until the filter panel opens');
  await button('Filters').click();
  await filters.getByRole('button', { name: 'Retry' }).click();
  const year = filters.getByRole('button', { name: 'Year Any', exact: true });
  await year.waitFor();
  assert.equal(filterRequests, 2);
  const requested = reads.find(url => url.pathname === '/Items/Filters2').searchParams;
  assert.deepEqual([requested.get('UserId'), requested.get('ParentId'), requested.get('IncludeItemTypes')], [user, library, 'Movie']);
  const chooseFilter = async (label, values, search) => {
    await filters.getByRole('button', { name: label + ' Any', exact: true }).click();
    const dialog = page.locator('.choice-panel[open]');
    if (search) await dialog.locator('input').fill(search);
    for (const name of values) await dialog.getByRole('option', { name, exact: true }).click();
    await dialog.getByRole('button', { name: 'Apply' }).click();
    await dialog.waitFor({ state: 'hidden' });
  };
  const filterBack = filters.getByRole('button', { name: 'Back' });
  assert.ok(await filterBack.evaluate(node => node.getBoundingClientRect().right <=
    node.closest('header').querySelector('h2').getBoundingClientRect().left));
  assert.ok(await filters.evaluate(node => {
    const fields = [...node.querySelectorAll('.choice-trigger, input')];
    const first = fields[0].getBoundingClientRect();
    const buttons = [...node.querySelectorAll('footer button')].map(button => button.getBoundingClientRect());
    return fields.length === 21 && fields.every(field => {
      const rect = field.getBoundingClientRect();
      return rect.left === first.left && rect.right === first.right && rect.height === first.height &&
        getComputedStyle(field).borderTopWidth === getComputedStyle(fields[0]).borderTopWidth;
    }) && node.scrollWidth <= node.clientWidth &&
      buttons.length === 3 && buttons.every(button => button.top === buttons[0].top && button.height >= 44);
  }));
  const grouping = filters.getByRole('button', { name: 'Group movies into collections Automatic' });
  await grouping.click();
  await page.getByRole('listbox', { name: 'Group movies into collections' }).getByRole('option', { name: 'Off', exact: true }).click();
  await filters.getByRole('button', { name: 'Group movies into collections Off' }).waitFor();
  const watchStatus = filters.getByRole('button', { name: 'Watch status All' });
  await watchStatus.press('Enter');
  const statuses = page.getByRole('listbox', { name: 'Watch status' });
  await statuses.getByRole('option', { name: 'All', exact: true }).press('ArrowDown');
  assert.equal(await statuses.getByRole('option', { selected: true }).innerText(), 'All');
  assert.ok(await statuses.getByRole('option', { name: 'Played', exact: true }).evaluate(node => {
    const style = getComputedStyle(node);
    const primary = getComputedStyle(document.querySelector('.catalog-filter-footer .primary'));
    return node.matches(':focus-visible') && style.color === primary.color && style.backgroundColor === primary.backgroundColor;
  }), 'Keyboard focus follows the highlighted row without changing the saved selection');
  await page.keyboard.press('Escape');
  await watchStatus.press('Tab');
  const favorite = filters.getByRole('switch', { name: 'Favorites', exact: true });
  assert.ok(await favorite.evaluate(node => node.matches(':focus-visible') && getComputedStyle(node).outlineStyle === 'none' &&
    getComputedStyle(node.querySelector('.switch-track')).outlineStyle === 'solid'));
  await favorite.press('Space');
  await favorite.hover();
  assert.ok(await favorite.evaluate(async node => {
    await Promise.all(node.getAnimations({ subtree: true }).map(animation => animation.finished));
    const track = node.querySelector('.switch-track');
    return node.ariaChecked === 'true' && getComputedStyle(track).backgroundColor !== getComputedStyle(track, '::before').backgroundColor;
  }));
  await chooseFilter('Year', ['2024', '2023']);
  await filters.getByRole('button', { name: 'Clear filters' }).press('Enter');
  await year.waitFor();
  await grouping.waitFor();
  assert.equal(await favorite.getAttribute('aria-checked'), 'false');
  assert.ok(await filters.getByRole('button', { name: 'Apply' }).evaluate(node => node.matches(':focus')));
  await chooseFilter('Year', ['2023']);
  await filterBack.click();
  assert.ok(await button('Filters').evaluate(node => node.matches(':focus')));
  await button('Filters').click();
  await year.waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize(catalogViewport);
  const view = page.locator('.catalog-tools > button[aria-haspopup=dialog]').first();
  await view.click();
  const viewPanel = page.locator('.anchored-popover');
  assert.equal(await viewPanel.locator('.choice-trigger').count(), 2);
  assert.equal(await viewPanel.getByRole('button', { name: 'Close' }).count(), 0);
  await viewPanel.locator('.choice-trigger').first().click();
  await page.keyboard.press('Escape');
  await viewPanel.waitFor();
  await page.keyboard.press('Escape');
  await viewPanel.waitFor({ state: 'detached' });
  assert.ok(await view.evaluate(node => node === document.activeElement));
  await gridCard.click();
  const gridDetails = page.getByRole('dialog', { name: item.Name, exact: true });
  await gridDetails.waitFor();
  await page.goBack();
  await gridDetails.waitFor({ state: 'hidden' });
  assert.equal(await gridCard.evaluate(node => document.activeElement === node), true);
  await button('Files').click();
  await button('Media library').waitFor();
  await page.keyboard.press('Escape');
  await gridCard.waitFor();
  assert.equal(reads.filter(url => url.pathname.endsWith('/Items')).length, loaded, 'returning from Files keeps the same catalog window');
  await page.setViewportSize({ width: 320, height: 600 });
  await button('Filters').click();
  await favorite.click();
  await filters.getByRole('switch', { name: 'Duplicates in each library' }).click();
  await chooseFilter('Genres', ['Drama', 'History']);
  await chooseFilter('Tags', ['Alpine'], 'alp');
  await chooseFilter('Studios', ['A & B', 'Ocean Films']);
  await chooseFilter('Year', ['1901']);
  await chooseFilter('Parental rating', ['PG', 'PG-13']);
  await chooseFilter('Audio language', ['English (eng)']);
  await chooseFilter('Subtitle language', ['Japanese (jpn)']);
  await chooseFilter('Disc format', ['Blu-ray', 'ISO']);
  await chooseFilter('Container', ['Matroska']);
  await chooseFilter('Audio codec', ['AAC']);
  await chooseFilter('Audio channel layout', ['Stereo']);
  await chooseFilter('Video codec', ['HEVC']);
  await chooseFilter('Dynamic range', ['HDR10']);
  await chooseFilter('Subtitle codec', ['SRT']);
  await filters.getByRole('button', { name: 'Resolution Any', exact: true }).click();
  await page.getByRole('listbox', { name: 'Resolution' }).getByRole('option', { name: '4K', exact: true }).click();
  await chooseFilter('Must include', ['Subtitles', 'Special features']);
  await chooseFilter('Has fields', ['Overview', 'IMDb']);
  await chooseFilter('Missing fields', ['IMDb', 'TMDB']);
  await filters.getByRole('button', { name: 'Has fields Overview', exact: true }).waitFor();
  await filters.getByRole('button', { name: 'Metadata lock Any', exact: true }).click();
  await page.getByRole('listbox', { name: 'Metadata lock' }).getByRole('option', { name: 'Unlocked', exact: true }).click();
  await filters.getByRole('button', { name: 'Apply' }).click();
  const chips = page.locator('.catalog-applied');
  await page.locator('.mm-empty-state').waitFor();
  assert.deepEqual(await chips.locator('bdi').allTextContents(), ['Favorites', 'Duplicates in each library',
    'Metadata lock · Unlocked', 'Has fields · Overview', 'Missing fields · IMDb · TMDB', 'Genres Drama, History', 'Tags Alpine',
    'Studios A & B, Ocean Films', 'Year 1901', 'Parental rating PG, PG-13', 'Audio language English (eng)', 'Subtitle language Japanese (jpn)',
    'Disc format Blu-ray, ISO', 'Container Matroska', 'Audio codec AAC', 'Audio channel layout Stereo', 'Video codec HEVC', 'Dynamic range HDR10', 'Subtitle codec SRT',
    '4K', 'Must include Subtitles, Special features']);
  const combined = reads.find(url => url.pathname === '/emby/Items' && url.searchParams.get('Years') === '1901').searchParams;
  assert.equal(combined.get('IsDuplicate'), 'true');
  assert.equal(combined.get('StudioIds'), '3'.repeat(32) + ',' + '4'.repeat(32));
  assert.equal(combined.get('VideoTypes'), 'BluRay,Iso');
  assert.deepEqual(['HasOverview', 'HasImdbId', 'HasTmdbId', 'HasOfficialRating', 'IsLocked'].map(key => combined.get(key)),
    ['true', 'false', 'false', null, 'false']);
  assert.equal(combined.get('GroupItemsIntoCollections'), 'false');
  assert.deepEqual(['Is4K', 'HasSubtitles', 'HasSpecialFeature', 'HasTrailer'].map(key => combined.get(key)), ['true', 'true', 'true', null]);
  assert.deepEqual(['Containers', 'AudioCodecs', 'AudioLayouts', 'VideoCodecs', 'ExtendedVideoTypes', 'SubtitleCodecs']
    .map(key => combined.get(key)), ['mkv', 'aac', 'stereo', 'hevc', 'Hdr10', 'subrip']);
  assert.deepEqual(['GenreIds', 'Tags', 'OfficialRatings', 'AudioLanguages', 'SubtitleLanguages', 'IsFavorite'].map(key => combined.get(key)),
    ['7'.repeat(32) + ',' + '6'.repeat(32), 'Alpine', 'PG|PG-13', 'eng', 'jpn', 'true']);
  assert.ok(await chips.evaluate(node => node.scrollWidth <= node.clientWidth));
  await chips.locator('[data-condition=favorite]').press('Enter');
  assert.ok(await chips.locator('[data-condition=duplicates]').evaluate(node => node.matches(':focus')));
  await chips.locator('[data-condition=duplicates]').press('Enter');
  assert.ok(await chips.locator('[data-condition=metadataLocked]').evaluate(node => node.matches(':focus')));
  await chips.locator('[data-condition=metadataLocked]').press('Enter');
  await chips.locator('[data-condition=hasMetadata]').press('Enter');
  await chips.locator('[data-condition=missingMetadata]').press('Enter');
  assert.ok(await chips.locator('[data-condition=genres]').evaluate(node => node.matches(':focus')));
  await chips.locator('[data-condition=genres]').press('Enter');
  await chips.locator('[data-condition=tags]').press('Enter');
  assert.ok(await chips.locator('[data-condition=studios]').evaluate(node => node.matches(':focus')));
  await chips.locator('[data-condition=studios]').press('Enter');
  assert.ok(await chips.locator('[data-condition=years]').evaluate(node => node.matches(':focus')));
  await page.locator('.mm-empty-state button').click();
  await gridCard.waitFor();
  assert.equal(await chips.count(), 0);
  assert.ok(await button('Filters').evaluate(node => node.matches(':focus')));
  await page.setViewportSize(catalogViewport);
  const catalogTabs = page.locator('.catalog-view .catalog-tabs');
  await catalogTabs.getByRole('button', { name: 'Playlists', exact: true }).click();
  await gridCard.filter({ hasText: 'Weekend shorts' }).waitFor();
  await button('Filters').click();
  await filters.getByRole('button', { name: 'Tags Any', exact: true }).waitFor();
  assert.equal(await filters.getByRole('button', { name: /Audio language|Subtitle language|Year Any/ }).count(), 0);
  await chooseFilter('Tags', ['Evening']);
  await filters.getByRole('button', { name: 'Apply' }).click();
  await gridCard.filter({ hasText: 'Weekend shorts' }).waitFor({ state: 'detached' });
  await gridCard.filter({ hasText: 'Late screening' }).waitFor();
  assert.equal(await gridCard.count(), 1);
  const listRequest = reads.find(url => url.searchParams.get('Tags') === 'Evening').searchParams;
  assert.deepEqual([listRequest.get('ParentId'), listRequest.get('IncludeItemTypes')], [library, 'Playlist']);
  await catalogTabs.getByRole('button', { name: 'Movies', exact: true }).click();
  await gridCard.filter({ hasText: 'A rainy afternoon' }).waitFor();
  assert.equal(await chips.count(), 0);
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await button('Cinema').waitFor();
  assert.equal(await button('Cinema').evaluate(node => document.activeElement === node), true);
  const shelfLink = releases.getByRole('link', { name: 'Cinema' });
  await shelfLink.click();
  await gridCard.waitFor();
  await page.keyboard.press('Escape');
  await shelfLink.waitFor();
  assert.ok(await shelfLink.evaluate(node => node.matches(':focus')));
  await button('Home').click();
  const originalViewport = page.viewportSize();
  await page.setViewportSize({ width: 354, height: 780 });
  await button('Customize home').click();
  const dialog = page.getByRole('dialog', { name: 'Customize home' });
  await dialog.locator('.editor-row').last().waitFor();
  assert.ok(await dialog.locator('.editor-row').evaluateAll(rows => rows.every(row => {
    const [current, up, down] = [...row.querySelectorAll('button')].map(button => button.getBoundingClientRect());
    return current.right <= up.left && up.right <= down.left && up.width >= 44 && down.height >= 44 &&
      Math.abs(current.top - up.top) <= 1 && up.top === down.top;
  })));
  const lastSection = await dialog.locator('.editor-row').last().boundingBox();
  const save = await dialog.getByRole('button', { name: 'Save', exact: true }).boundingBox();
  assert.ok(lastSection.y + lastSection.height <= save.y && save.y + save.height <= 780);
  const tabs = dialog.locator('.catalog-tabs');
  const tabPosition = await tabs.boundingBox();
  const editorRow = i => dialog.locator('.editor-row').nth(i);
  const moveDown = i => editorRow(i).getByRole('button', { name: 'Move down' });
  await editorRow(0).locator('button').first().click();
  const firstSlot = page.getByRole('dialog', { name: '1', exact: true });
  await firstSlot.getByRole('option', { name: 'Default · My media', selected: true }).waitFor();
  assert.equal(await firstSlot.getByRole('option', { name: 'My media', exact: true }).count(), 0);
  await page.keyboard.press('Escape');
  await moveDown(1).press('Enter');
  assert.ok(await moveDown(2).evaluate(button => button === document.activeElement));
  await page.keyboard.press('Enter');
  assert.ok(await moveDown(3).evaluate(button => button === document.activeElement));
  await editorRow(3).getByRole('button', { name: 'Move up' }).press('Enter');
  const editorBack = dialog.getByRole('button', { name: 'Back', exact: true });
  await editorBack.press('Enter');
  const discardChanges = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
  const stay = discardChanges.getByRole('button', { name: 'Continue editing' });
  await stay.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Shift+Tab');
  await discardChanges.getByRole('button', { name: 'Discard changes' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await editorBack.and(page.locator(':focus')).waitFor();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await dialog.getByText('Saved', { exact: true }).waitFor();
  assert.equal(prefs.homesection2, 'resume');
  assert.equal(prefs.homesection0, '');
  await dialog.getByRole('button', { name: 'My media', exact: true }).click();
  const firstView = dialog.locator('.home-library-row').first();
  await firstView.locator('summary').click();
  assert.deepEqual(await tabs.boundingBox(), tabPosition);
  assert.ok(await firstView.locator('.editor-order button').last().isVisible());
  await firstView.locator('summary').click();
  assert.ok(await firstView.locator('.editor-order button').last().isVisible());
  await dialog.getByRole('button', { name: 'Display and playback' }).click();
  const order = dialog.locator('.home-local-settings .choice-trigger');
  assert.equal(await order.innerText(), 'Release date');
  const homeBody = dialog.locator('.home-settings-body');
  await homeBody.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert.deepEqual(await tabs.boundingBox(), tabPosition);
  const saveBar = await dialog.locator('footer').boundingBox();
  const bodyBounds = await homeBody.boundingBox();
  assert.ok(bodyBounds.y + bodyBounds.height <= saveBar.y + 1);
  assert.ok(saveBar.y + saveBar.height <= 780);
  await order.click();
  await page.getByRole('option', { name: 'Date added' }).click();
  await dialog.getByRole('button', { name: 'Back', exact: true }).click();
  await releases.getByText('Older addition', { exact: true }).waitFor();
  const added = reads.filter(url => url.pathname.endsWith('/Items') && url.searchParams.get('SortBy') === 'DateCreated,SortName');
  assert.deepEqual(added.map(url => [url.searchParams.get('ParentId'), url.searchParams.get('SortOrder'),
    url.searchParams.get('IncludeItemTypes')]), [[library, 'Descending,Ascending', 'Movie']]);
  assert.equal(reads.some(url => url.pathname.endsWith('/Latest')), false);
  await page.setViewportSize(originalViewport);
  const editAlias = async () => {
    await librarySettings(page, 1).click();
    await page.locator('.mm-source-more').click();
    await button('Edit server alias').click();
    const alias = page.getByRole('dialog', { name: 'Edit server alias' }).getByRole('textbox');
    await alias.waitFor();
    return alias;
  };
  const draft = await editAlias();
  assert.equal(await draft.inputValue(), 'Living room');
  const original = await draft.getAttribute('placeholder');
  assert.ok(original && original !== 'Living room');
  const aliasSave = page.locator('.mm-alias-editor button.primary');
  assert.ok(await aliasSave.isDisabled());
  await draft.fill('  Living room  ');
  assert.ok(await aliasSave.isDisabled());
  await draft.fill('  Family room  ');
  assert.ok(await aliasSave.isEnabled());
  await checkKeyboardAccess(page, draft, { width: 844, visible: 166 });
  await draft.press('Enter');
  await page.locator('.mm-source-meta').getByText('Family room', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await capsule.getByText('Family room', { exact: true }).waitFor();
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (document.querySelector('.mm-start-hub')) window.sawWelcome = true;
    });
    observer.observe(document, { childList: true, subtree: true });
    window.stopBootCheck = () => observer.disconnect();
  });
  await page.reload();
  await button('Cinema').waitFor();
  assert.equal(await page.evaluate(() => { window.stopBootCheck(); return !!window.sawWelcome; }), false);
  await capsule.getByText('Family room', { exact: true }).waitFor();
  assert.equal(login, 1);
  await releases.getByText('Older addition', { exact: true }).waitFor();
  await page.setViewportSize({ width: 360, height: 760 });
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
  const card = page.locator('.card-link').filter({ hasText: item.Name });
  let release;
  holdDetail = new Promise(resolve => { release = resolve; });
  try {
    await card.click();
    const pending = card.locator('.card-art .catalog-pending');
    await pending.waitFor();
    assert.ok(await pending.evaluate(node => {
      const art = node.parentElement.getBoundingClientRect(), box = node.getBoundingClientRect();
      return Math.abs(art.left + art.right - box.left - box.right) <= 2 &&
        Math.abs(art.top + art.bottom - box.top - box.bottom) <= 2;
    }), 'The loading indicator stays centered on the selected artwork');
  } finally { release(); }
  const sheet = page.getByRole('dialog', { name: item.Name });
  await sheet.waitFor();
  assert.equal(await sheet.evaluate(node => node.offsetWidth === innerWidth && node.scrollWidth <= node.clientWidth), true);
  const playback = sheet.locator('.detail-start button');
  assert.equal(await playback.count(), 2);
  const resume = await playback.first().boundingBox(), restart = await playback.last().boundingBox();
  assert.ok(resume.y === restart.y && resume.height === restart.height && resume.height >= 44 && resume.height <= 48);
  assert.ok(restart.x >= resume.x + resume.width && restart.x + restart.width <= 360);
  assert.equal(await playback.last().innerText(), 'Start over');
  assert.match(await playback.first().innerText(), /0:40/);
  assert.match(await sheet.locator('.detail-title').innerText(), /1:00 remaining/);
  assert.ok(await playback.evaluateAll(buttons => buttons.every(button => {
    const style = getComputedStyle(button);
    // Equal horizontal and vertical radii serialize as a single length.
    const [x, y = x] = style.borderTopLeftRadius.split(' ').map(parseFloat);
    const edge = parseFloat(style.borderBlockStartWidth);
    return x === y - edge && x > 0 && x <= 10 && button.offsetHeight - 2 * edge >= 34 &&
      style.backgroundClip === 'padding-box' && button.scrollWidth <= button.clientWidth;
  })));
  const quickActions = sheet.locator('.detail-controls .detail-action');
  assert.ok(await quickActions.count());
  assert.ok(await sheet.evaluate(node => {
    const buttons = node.querySelectorAll('.detail-start button, .detail-icons .detail-action');
    return Array.from(buttons).every(button => button.clientHeight === buttons[0].clientHeight);
  }), 'Playback buttons and secondary actions have matching visible heights');
  assert.ok(await quickActions.evaluateAll(buttons => buttons.every(button => {
    const box = button.getBoundingClientRect();
    return button.title && button.getAttribute('aria-label') && !button.innerText.trim() && button.offsetWidth >= 44 && button.offsetHeight >= 44 &&
      box.left >= 0 && box.right <= innerWidth;
  })));
  await page.setViewportSize({ width: 320, height: 640 });
  assert.ok(await sheet.locator('.detail-progress').evaluate(row => {
    const track = row.querySelector('progress').getBoundingClientRect();
    const poster = row.closest('.detail-summary').querySelector('.detail-poster-frame').getBoundingClientRect();
    const [remaining, ends] = Array.from(row.querySelectorAll(':scope > span'), span => span.getBoundingClientRect());
    return Math.abs(track.left - poster.left) <= 1 && track.top >= poster.bottom &&
      Math.abs(track.width - row.clientWidth) <= 1 && track.bottom <= remaining.top &&
      Math.abs(remaining.top - ends.top) <= 1 && remaining.right <= ends.left;
  }), 'The timeline spans the phone detail above the remaining time and estimated finish');
  assert.ok(await playback.evaluateAll(([resume, restart]) => {
    const text = resume.querySelector('span');
    return text.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(text).lineHeight)) &&
      resume.offsetWidth > restart.offsetWidth && resume.offsetTop === restart.offsetTop &&
      restart.getBoundingClientRect().right <= innerWidth;
  }), 'Resume and restart share one row without wrapping the timestamp on narrow phones');
  for (const width of [640, 780, 899]) {
    await page.setViewportSize({ width, height: 760 });
    await sheet.locator('.detail-poster-frame').waitFor();
    assert.ok(await sheet.evaluate(node => {
      const poster = node.querySelector('.detail-poster-frame').getBoundingClientRect();
      const start = node.querySelector('.detail-start').getBoundingClientRect();
      const synopsis = node.querySelector('.detail-synopsis').getBoundingClientRect();
      const icons = Array.from(node.querySelectorAll('.detail-icons > button'), button => button.getBoundingClientRect());
      return start.left > poster.right && synopsis.top >= poster.bottom && Math.abs(synopsis.left - poster.left) <= 1 &&
        icons.length > 0 && icons.every(box => box.top >= start.bottom && box.top === icons[0].top && box.right <= synopsis.right + 1);
    }), 'Poster, actions and full-width synopsis at ' + width);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  assert.ok(await sheet.locator('.detail-controls').evaluate(node => {
    const [play, restart] = [...node.querySelectorAll('.detail-start button')].map(button => button.getBoundingClientRect());
    const icons = [...node.querySelectorAll('.detail-icons button')].map(button => button.getBoundingClientRect());
    const tracks = node.querySelector('.detail-options')?.getBoundingClientRect();
    return play.top === restart.top && play.right <= restart.left && icons.length &&
      icons.every(box => box.top === icons[0].top && box.top > play.bottom && box.right <= node.getBoundingClientRect().right + 1) &&
      (!tracks?.height || tracks.top > icons[0].bottom);
  }), 'Desktop playback, quick actions and track choices occupy separate rows');
  await page.setViewportSize({ width: 899, height: 760 });
  assert.equal(await sheet.locator('.app-settings').count(), 0);
  for (const visible of [false, true]) {
    await sheet.locator('.detail-back').click();
    await sheet.waitFor({ state: 'hidden' });
    await page.locator('.home-bar .app-settings').click();
    const settings = page.locator('.mm-settings-modal');
    await settings.getByRole('button', { name: 'Display and playback' }).click();
    for (const name of ['Show posters in details', 'Show the estimated end time', 'Show media information in details']) {
      await settings.getByRole('switch', { name }).click();
    }
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'hidden' });
    await card.click();
    await sheet.waitFor();
    for (const selector of ['.detail-poster-frame', '.detail-end-time', '.media-info']) {
      assert.equal(await sheet.locator(selector).count(), visible ? 1 : 0, selector + ' reflects the new preference on reopening the movie');
    }
    assert.match(await playback.first().innerText(), /0:40/);
  }
  await page.setViewportSize({ width: 360, height: 760 });
  assert.equal(await sheet.getByRole('button', { name: /Preferred audio|Preferred subtitle/ }).count(), 0);
  assert.ok(await sheet.locator('.edition-label').evaluateAll(nodes => nodes.length > 0 &&
    nodes.every(node => getComputedStyle(node).backgroundColor === 'rgba(0, 0, 0, 0)' && !node.closest('button'))));
  assert.ok(await sheet.locator('.detail-back').evaluate(node => node.title && node.offsetWidth >= 44 && node.offsetWidth < 52));
  const audioFormat = sheet.locator('.technical-badges .mm-spec-tag').last();
  assert.equal(await audioFormat.innerText(), 'AAC');
  await sheet.getByRole('button', { name: /^Audio track/ }).click();
  const trackSearch = sheet.getByRole('searchbox');
  assert.equal(await trackSearch.evaluate(node => node === document.activeElement), false);
  await trackSearch.fill('AC3 english');
  assert.equal(await sheet.getByRole('option').count(), 1);
  await trackSearch.press('Enter');
  await button('Audio track English').waitFor();
  assert.equal(await audioFormat.innerText(), 'AC3');
  await sheet.getByRole('button', { name: /^Subtitles / }).click();
  const captions = sheet.getByRole('dialog', { name: 'Subtitles' });
  assert.equal(await captions.locator('.choice-heading bdi').innerText(), 'SRT');
  await captions.getByRole('searchbox').fill('SRT 2');
  assert.equal(await captions.getByRole('option').count(), 1);
  assert.equal(await captions.locator('.choice-option-sub').innerText(), 'Default');
  await captions.getByRole('button', { name: 'Clear' }).click();
  await page.keyboard.press('Escape');
  await captions.waitFor({ state: 'detached' });
  await button('Read more').click();
  await button('Show less').click();
  await button('Resume playback').click();
  const unavailable = page.getByRole('alertdialog');
  await unavailable.getByRole('button', { name: 'Play this part only' }).waitFor();
  await checkConfirmationActions(page, unavailable);
  const before = reads.filter(url => url.pathname.endsWith('/AdditionalParts')).length;
  await unavailable.getByRole('button', { name: 'Retry' }).click();
  await unavailable.getByRole('button', { name: 'Cancel' }).click();
  assert.ok(reads.filter(url => url.pathname.endsWith('/AdditionalParts')).length > before);
  assert.equal(reads.some(url => url.pathname.endsWith('/PlaybackInfo')), false);
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  assert.equal(await card.evaluate(node => document.activeElement === node), true);
  offline = true;
  await page.reload();
  const reconnect = button('Reconnect');
  await reconnect.waitFor();
  const pendingChanges = await reconnect.evaluateHandle(node => {
    const changes = [];
    const observer = new MutationObserver(records => changes.push(...records.map(change => change.oldValue)));
    observer.observe(node, { attributes: true, attributeFilter: ['aria-disabled'], attributeOldValue: true });
    return () => { observer.disconnect(); return changes; };
  });
  const hold = Promise.withResolvers();
  holdRecovery = hold.promise;
  try {
    await reconnect.press('Enter');
    await page.locator('.source-actions [aria-disabled=true]:focus').waitFor();
  } finally { hold.resolve(); holdRecovery = undefined; }
  await reconnect.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await pendingChanges.evaluate(finish => finish()), [null, 'true'],
    'Reconnect stays disabled from restoring the session through loading the library');
  await pendingChanges.dispose();
  offline = false;
  await reconnect.press('Enter');
  await button('Cinema').waitFor();
  await page.locator('.home-bar nav [aria-current=page]:focus').waitFor();
  assert.equal(login, 1);
  expired = true;
  await page.reload();
  await button('Sign in again').waitFor();
  assert.equal(await reconnect.count(), 0);
  await button('Search').click();
  await page.locator('.catalog-search input:focus').waitFor();
  assert.equal(await page.locator('.source-actions:visible').count(), 1);
  assert.equal(await page.locator('.catalog-view .mm-empty-state').count(), 0);
  await button('Sign in again').press('Enter');
  const panel = page.getByRole('dialog', { name: 'Sign in again' });
  await panel.waitFor();
  await page.keyboard.press('Escape');
  await button('Sign in again').and(page.locator(':focus')).waitFor();
  await button('Home').click();
  await button('Sign in again').click();
  await panel.locator('.server-login').getByRole('button', { name: 'Sign in again' }).click();
  await button('Cinema').waitFor();
  const renamed = await editAlias();
  assert.equal(await renamed.inputValue(), 'Family room');
  assert.ok(await page.locator('.mm-source-menu').evaluate(node => node.dataset.sheet === 'true' && node.scrollWidth <= node.clientWidth));
  await renamed.fill('Discard me');
  await page.locator('.mm-source-menu').getByRole('button', { name: 'Close' }).click();
  await page.locator('.mm-source-more:focus').waitFor();
  await page.locator('.mm-source-more').click();
  await button('Edit server alias').click();
  assert.equal(await renamed.inputValue(), 'Family room');
  await renamed.fill('Discard by keyboard');
  await page.keyboard.press('Escape');
  await page.locator('.mm-source-more:focus').waitFor();
  await page.locator('.mm-source-more').click();
  await button('Edit server alias').click();
  assert.equal(await renamed.inputValue(), 'Family room');
  await button('Use original name').click();
  await page.locator('.mm-source-meta').getByText(original, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await capsule.getByText(original, { exact: true }).waitFor();
  assert.equal(logouts, 0);
  assert.equal(login, 2);
  assert.ok(devices[0] && devices[0] === devices[1]);
  await librarySettings(page, 1).waitFor();
  await button('Search').click();
  const adjust = page.locator('.scope-adjust');
  await adjust.waitFor();
  assert.ok(await page.locator('.scope-row').evaluate(node => node.scrollWidth <= node.clientWidth && node.offsetHeight <= 48));
  await adjust.click();
  const scope = page.getByRole('dialog', { name: /^Search scope/ });
  await scope.getByRole('button', { name: 'Clear all' }).click();
  const choices = scope.getByRole('checkbox');
  await choices.first().locator('.mm-source-meta').getByText('Ava', { exact: true }).waitFor();
  assert.ok(await choices.evaluateAll(rows => rows.length > 0 && rows.every(node => node.getAttribute('aria-checked') === 'false')));
  await scope.getByRole('button', { name: 'Select all' }).click();
  await choices.first().click();
  assert.equal(await choices.first().getAttribute('aria-checked'), 'false');
  await scope.getByRole('button', { name: 'Default' }).click();
  assert.equal(await choices.first().getAttribute('aria-checked'), 'true');
  await scope.getByRole('checkbox', { name: 'Local media' }).click();
  await scope.getByRole('button', { name: 'Apply' }).click();
  assert.equal(await adjust.textContent(), '1/2');
  const local = page.locator('.scope-chips').getByRole('button', { name: 'Local media' });
  assert.equal(await local.getAttribute('aria-pressed'), 'false');
  await local.click();
  assert.equal(await adjust.textContent(), '2/2');
  await adjust.click();
  await scope.getByRole('checkbox', { name: 'Local media' }).click();
  const createGroup = scope.getByRole('button', { name: 'Create group' });
  await createGroup.click();
  const group = page.getByRole('dialog', { name: 'Create group' });
  await group.getByRole('button', { name: 'Back' }).click();
  assert.ok(await createGroup.evaluate(node => node.matches(':focus')));
  assert.equal(await scope.getByRole('checkbox', { name: 'Local media' }).isChecked(), false);
  await createGroup.click();
  const groupName = group.getByRole('textbox', { name: 'Name', exact: true });
  await groupName.fill('Weekend picks');
  await page.setViewportSize({ width: 320, height: 242 });
  await page.locator('.search-group-modal[data-short]').waitFor();
  assert.ok(await group.locator('.catalog-filter-fields').evaluate(node => node.scrollHeight <= node.clientHeight &&
    node.scrollWidth <= node.clientWidth), 'Both fields fit above the software keyboard');
  await page.mouse.click(4, 80);
  assert.equal(await groupName.inputValue(), 'Weekend picks');
  await page.setViewportSize({ width: 360, height: 760 });
  await group.getByRole('button', { name: 'Sources Choose' }).click();
  const memberPicker = page.getByRole('dialog', { name: 'Sources', exact: true });
  const applyMembers = memberPicker.getByRole('button', { name: 'Apply' });
  assert.ok(await applyMembers.isDisabled());
  await memberPicker.getByRole('button', { name: 'Select all' }).click();
  assert.ok(await memberPicker.getByRole('checkbox', { name: 'Local media' }).isChecked());
  await applyMembers.click();
  const membersField = group.locator('.choice-trigger');
  await membersField.and(page.locator(':focus')).waitFor();
  assert.equal(await membersField.locator('.choice-count').innerText(), '2/2');
  await membersField.press('Enter');
  await memberPicker.getByRole('button', { name: 'Clear all' }).click();
  await memberPicker.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await membersField.locator('.choice-count').innerText(), '2/2');
  await membersField.click();
  await memberPicker.getByRole('checkbox').first().click();
  await applyMembers.click();
  assert.equal(await membersField.locator('.choice-count').count(), 0);
  assert.match(await membersField.innerText(), /Local media/);
  await group.getByRole('button', { name: 'Save' }).click();
  await scope.getByRole('button', { name: 'Manage groups' }).click();
  const editGroup = page.getByRole('dialog', { name: 'Manage groups' }).getByRole('button', { name: 'Weekend picks', exact: true });
  await editGroup.press('Enter');
  const editor = page.getByRole('dialog', { name: 'Edit Weekend picks' });
  const editName = editor.getByRole('textbox');
  const saveGroup = editor.getByRole('button', { name: 'Save' });
  assert.ok(await saveGroup.isDisabled());
  await editName.fill('  Weekend picks  ');
  assert.ok(await saveGroup.isDisabled());
  await editName.fill('Saturday films');
  assert.ok(await saveGroup.isEnabled());
  await page.keyboard.press('Escape');
  const discardGroup = page.getByRole('alertdialog', { name: 'Discard unsaved changes?' });
  await discardGroup.getByRole('button', { name: 'Continue editing' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await editName.and(page.locator(':focus')).waitFor();
  assert.equal(await editName.inputValue(), 'Saturday films');
  await editor.getByRole('button', { name: 'Back' }).click();
  await discardGroup.getByRole('button', { name: 'Discard changes' }).click();
  await editGroup.and(page.locator(':focus')).waitFor();
  const removeGroup = page.getByRole('button', { name: 'Remove group · Weekend picks' });
  await removeGroup.click();
  const confirmation = page.getByRole('alertdialog', { name: 'Remove group' });
  assert.ok(await confirmation.getByRole('button', { name: 'Cancel' }).evaluate(node => node.matches(':focus')));
  await confirmation.getByRole('button', { name: 'Remove group' }).click();
  await createGroup.waitFor();
  assert.equal(await scope.getByRole('checkbox', { name: 'Local media' }).isChecked(), false);
  await page.keyboard.press('Escape');
  await page.getByRole('searchbox').waitFor();
  assert.equal(await adjust.textContent(), '2/2');
  const libraries = page.locator('.scope-chips').getByRole('button', { name: 'All libraries' });
  await libraries.click();
  await local.click();
  assert.equal(await adjust.textContent(), '0/2');
  await adjust.click();
  await scope.getByRole('button', { name: 'Default' }).click();
  await scope.getByRole('checkbox', { name: 'Local media' }).click();
  await scope.getByRole('button', { name: 'Apply' }).click();
  assert.equal(await libraries.getAttribute('aria-pressed'), 'true');
  await libraries.click();
  assert.equal(await adjust.textContent(), '0/2');
});

test('nested folders distinguish direct counts and keep the path clear of Back on touch screens', async t => {
  const player = await listen(t, await createPlayerServer());
  const [user, root, empty, films, year, clip] = ['1', '2', '3', '4', '5', '6'].map(n => n.repeat(32));
  const folder = (Id, Name, ChildCount) => ({ Id, Name, Type: 'Folder', IsFolder: true, ChildCount, UserData: { IsFavorite: false } });
  const children = new Map([
    [root, [folder(empty, 'Recordings', 0), folder(films, 'Recordings', 1)]],
    [films, [folder(year, 'Autumn screening collection', 1)]],
    [year, [{ Id: clip, Name: 'Across the mountains at dawn', Type: 'Movie', ProductionYear: 2025 }]],
  ]);
  const api = await listen(t, createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (path === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Ava' }, ServerId: 'folders', AccessToken: 'login' });
    if (path === '/Users/' + user) return json({ Id: user, Configuration: {} });
    if (path === '/UserViews') return json({ Items: [{ Id: root, Name: 'Family archive', CollectionType: 'folders' }] });
    if (path === '/DisplayPreferences/usersettings') return json({ CustomPrefs: { homesection0: 'smalllibrarytiles' } });
    const items = children.get(url.searchParams.get('ParentId')) ?? [];
    return json({ Items: items, TotalRecordCount: items.length });
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { hasTouch: true, viewport: { width: 320, height: 568 } });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Ava');
  await button('Sign in').click();
  await button('Family archive').click();
  const grid = page.locator('.catalog-grid:visible');
  await grid.getByText('Empty folder', { exact: true }).waitFor();
  await grid.getByText('1 item', { exact: true }).click();
  await libraryCard(page, 'Autumn screening collection').click();
  const link = libraryCard(page, 'Across the mountains at dawn');
  await link.waitFor();
  const path = page.locator('.folder-path:visible');
  assert.ok(await path.evaluate(nav => {
    const rect = nav.getBoundingClientRect(), current = nav.querySelector('[aria-current]').getBoundingClientRect();
    const back = nav.closest('.catalog-view').querySelector('.catalog-heading button').getBoundingClientRect();
    return nav.scrollWidth > nav.clientWidth && rect.top >= back.bottom && rect.height <= back.height &&
      current.left >= rect.left - 1 && current.right <= rect.right + 1;
  }));
  assert.ok(await link.evaluate(node => {
    const title = node.querySelector('.card-caption > bdi').getBoundingClientRect();
    const menu = node.closest('.media-card').querySelector('.card-actions').getBoundingClientRect();
    return title.height > 30 && title.right <= menu.left && menu.width >= 44 &&
      node.contains(document.elementFromPoint(title.right - 4, title.bottom - 4));
  }));
  const back = await page.locator('.catalog-heading:visible > button').first().boundingBox();
  await page.touchscreen.tap(back.x + back.width / 2, back.y + back.height - 2);
  await libraryCard(page, 'Autumn screening collection').waitFor();
  assert.ok(await libraryCard(page, 'Autumn screening collection').evaluate(node => node.matches(':focus')));
  await path.getByRole('button', { name: 'Family archive' }).click();
  await grid.getByText('Empty folder', { exact: true }).waitFor();
  assert.equal(await path.count(), 0);
});

test('persistent playlists preserve duplicate rows, recheck permissions and remove just the chosen copy', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const user = '1'.repeat(32), library = '2'.repeat(32), id = '3'.repeat(32);
  const feature = { Id: '4'.repeat(32), Name: 'A feature', Type: 'Movie' };
  const short = { Id: '5'.repeat(32), Name: 'A short', Type: 'Episode', SeriesName: 'Horizon', ParentIndexNumber: 1, IndexNumber: 2,
    ImageTags: { Thumb: 'unavailable' }, RunTimeTicks: 900000000, UserData: { PlaybackPositionTicks: 200000000 } };
  const episodeLabel = 'Horizon · S1E2 A short';
  const playlist = { Id: id, Name: 'Weekend', Type: 'Playlist', IsFolder: true };
  const other = { Id: '6'.repeat(32), Name: 'Another film', Type: 'Movie' };
  const favorites = [feature, other];
  const items = [], writes = [];
  const additions = [];
  const occurrence = index => 'p' + String(writes.length * 100 + index).padStart(32, '0');
  const additionTag = adding => '"add-' + writes.length + '-' + adding + '"';
  const guest = '8'.repeat(32), former = '9'.repeat(32), settingsWrites = [];
  let shares = [{ UserId: former, CanEdit: false }], published = false, settingsVersion = 0, conflict = true;
  let editable = true, created = false, paged = false, denyDirectory = false;
  const pages = [], firstAppend = Promise.withResolvers();
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/System/Info/Public') return res.end(JSON.stringify({ ProductName: 'MediaManager' }));
    if (path === '/Users/AuthenticateByName') return json(200, {
      User: { Id: user, Name: 'Dana' }, ServerId: 'film-server', AccessToken: 'playlist-session',
    });
    if (!req.headers.authorization?.includes('Token="playlist-session"')) return json(401, {});
    if (path === '/Users/' + user) return json(200, { Id: user, Configuration: {} });
    if (path === '/UserViews') return json(200, { Items: [{ Id: library, Name: 'Cinema', CollectionType: 'movies' }] });
    if (path === '/DisplayPreferences/usersettings') return json(200, { CustomPrefs: Object.fromEntries(Array.from({ length: 10 },
      (_, i) => ['homesection' + i, i ? 'none' : 'resume'])) });
    if (path.endsWith('/Items/Resume')) return json(200, { Items: [feature, short] });
    if (path === '/Users/' + user + '/Items' && url.searchParams.get('IsFavorite') === 'true') {
      return json(200, { Items: favorites.map(item => ({ ...item, UserData: { IsFavorite: true } })), TotalRecordCount: favorites.length });
    }
    if (req.method === 'DELETE' && path.startsWith('/UserFavoriteItems/')) {
      const index = favorites.findIndex(item => path.endsWith('/' + item.Id));
      if (index < 0) return json(404, {});
      favorites.splice(index, 1);
      return res.writeHead(204).end();
    }
    if (path === '/Users/' + user + '/Items') {
      if (denyDirectory) return json(403, {});
      if (paged) {
        pages.push(Number(url.searchParams.get('StartIndex')));
        if (pages.length === 2) {
          await firstAppend.promise;
          return json(503, {});
        }
      }
      if (paged && url.searchParams.get('StartIndex') === '0') {
        return json(200, { Items: [{ ...playlist, Name: 'Archive', Id: '7'.repeat(32) }], TotalRecordCount: 2 });
      }
      return json(200, { Items: created ? [playlist] : [] });
    }
    if (path === '/Users/' + user + '/Items/' + id) return json(200, playlist);
    if (path === '/Playlists/' + id + '/Users/' + user) return json(200, { UserId: user, CanEdit: editable });
    if (path === '/Users') return json(200, [{ Id: user, Name: 'Dana' }, { Id: guest, Name: 'Sofía' },
      ...Array.from({ length: 10 }, (_, index) => ({ Id: 'b'.repeat(31) + index, Name: 'Member ' + index }))]);
    if (path === '/Playlists/' + id + '/Users') return json(200, shares);
    if (path === '/Playlists/' + id) {
      const current = '"v' + settingsVersion + '"';
      if (req.method === 'GET') {
        res.setHeader('ETag', current);
        return json(200, { ItemIds: items.map(row => row.Id), Shares: shares, OpenAccess: published });
      }
      if (!editable) return json(403, {});
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      settingsWrites.push({ tag: req.headers['if-match'], body });
      if (conflict || req.headers['if-match'] !== current) {
        conflict = false; ++settingsVersion; return json(412, {});
      }
      playlist.Name = body.Name ?? playlist.Name;
      published = body.IsPublic ?? published;
      shares = body.Users ?? shares;
      ++settingsVersion;
      return res.writeHead(204).end();
    }
    if (path === '/emby/Playlists/' + id + '/Items' && req.method === 'GET') return json(200, {
      Items: items.map((row, i) => ({ ...row, PlaylistItemId: occurrence(i) })), TotalRecordCount: items.length,
    });
    if (req.method === 'POST' && path === '/Playlists') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      writes.push(body);
      created = true; items.push(feature);
      return json(200, { Id: id });
    }
    if (!editable) return json(403, {});
    if (path === '/emby/Playlists/' + id + '/AddToPlaylistInfo' && req.method === 'GET') {
      if (url.searchParams.get('userId') !== user) return json(403, {});
      res.setHeader('ETag', additionTag(url.searchParams.get('Ids')));
      return json(200, { ItemCount: 1, ContainsDuplicates: items.some(row => row.Id === url.searchParams.get('Ids')) });
    }
    if (path === '/emby/Playlists/' + id + '/Items' && req.method === 'POST') {
      const parts = [];
      for await (const part of req) parts.push(part);
      const body = JSON.parse(Buffer.concat(parts));
      additions.push(body);
      const adding = body.Ids;
      if (req.headers['if-match'] !== additionTag(adding)) return json(412, {});
      if (body.SkipDuplicates && items.some(row => row.Id === adding)) return json(200, { ItemAddedCount: 0 });
      writes.push('add-' + adding); items.push(adding === short.Id ? short : feature);
      return json(200, { ItemAddedCount: 1 });
    } else if (path === '/emby/Playlists/' + id + '/Items' && req.method === 'DELETE') {
      const index = items.findIndex((_, i) => occurrence(i) === url.searchParams.get('EntryIds'));
      if (index < 0) return json(409, {});
      writes.push('remove-' + index); items.splice(index, 1);
    } else if (path === '/emby/Playlists/' + id + '/Items/' + occurrence(1) + '/Move/0' && req.method === 'POST') {
      writes.push('move'); items.unshift(items.splice(1, 1)[0]);
    } else return json(404, {});
    return res.writeHead(204).end();
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { hasTouch: true });
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Dana');
  await button('Sign in').click();
  await button('Library').click();
  await button('Your playlists').click();
  const hint = /Add to playlist.*More actions/;
  await page.locator('.media-list .mm-empty-state').getByText(hint).waitFor();
  await page.keyboard.press('Escape');
  await button('Library').click();
  await button('Cinema').click();
  const tabs = page.locator('.catalog-view .catalog-tabs');
  await tabs.getByRole('button', { name: 'Favorites' }).click();
  const grid = page.locator('.catalog-view .catalog-grid');
  for (const [index, item] of [feature, other].entries()) {
    await grid.getByRole('button', { name: 'More actions for ' + item.Name }).click();
    await page.locator('.card-menu').getByRole('button', { name: 'Remove from favorites' }).click();
    if (!index) await grid.locator('.card-link:focus').filter({ hasText: other.Name }).waitFor();
  }
  const browse = button('Browse Movies');
  await browse.waitFor();
  assert.ok(await browse.evaluate(node => node.matches(':focus')));
  await tabs.getByRole('button', { name: 'Playlists' }).click();
  await page.locator('.catalog-view .mm-empty-state').getByText(hint).waitFor();
  await browse.click();
  assert.ok(await tabs.getByRole('button', { name: 'Movies', exact: true })
    .evaluate(node => node.matches(':focus[aria-pressed=true]')));
  await button('Home').click();
  async function add(title, create = false, skip = false) {
    denyDirectory = create;
    await button('More actions for ' + title).click();
    await button('Add to playlist').click();
    const picker = page.getByRole('dialog', { name: 'Add to playlist', exact: true });
    await picker.getByText(title, { exact: true }).waitFor();
    if (create) {
      const alert = picker.getByRole('alert');
      await alert.getByText('This account does not have access.').waitFor();
      assert.equal(await picker.getByRole('textbox').count(), 0, 'A failed directory read is not an empty playlist collection');
      assert.ok(await alert.locator('button').evaluate(node => node.matches(':focus')));
      denyDirectory = false;
      await alert.getByRole('button', { name: 'Reload' }).press('Enter');
      await picker.getByRole('textbox').waitFor();
      assert.ok(await picker.getByRole('textbox').evaluate(node => node.matches(':focus')));
      assert.equal(writes.length, 0);
      const viewport = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 260 });
      await picker.locator('.library-page-head').waitFor();
      assert.equal(await button('Create and add').isDisabled(), true);
      await picker.getByLabel('New playlist name').fill('Weekend');
      await picker.locator('button.primary:enabled').waitFor();
      assert.ok(await picker.evaluate(dialog => {
        const bounds = dialog.getBoundingClientRect();
        const button = dialog.querySelector('button.primary').getBoundingClientRect();
        return button.height >= 44 && button.bottom <= bounds.bottom && dialog.scrollWidth <= dialog.clientWidth;
      }), 'The playlist action fits above a software keyboard');
      await page.mouse.click(2, 2);
      assert.equal(await picker.getByLabel('New playlist name').inputValue(), 'Weekend');
      await button('Create and add').click();
      await page.setViewportSize(viewport);
    } else {
      const start = picker.getByRole('button', { name: 'Create playlist', exact: true });
      await start.waitFor();
      assert.equal(await picker.getByRole('textbox').count(), 0);
      if (title === episodeLabel) {
        await start.press('Enter');
        const draft = page.getByLabel('New playlist name');
        await draft.waitFor();
        assert.ok(await draft.evaluate(node => node.matches(':focus')));
        await draft.fill('Draft');
        await page.keyboard.press('Escape');
        await start.waitFor();
        assert.ok(await start.evaluate(node => node.matches(':focus')));
        await start.press('Enter');
        assert.equal(await draft.inputValue(), 'Draft');
        await button('Back').click();
      }
      await picker.getByRole('button', { name: 'Weekend' }).click();
      if (title === feature.Name) {
        const prompt = page.getByRole('alertdialog', { name: 'This item is already in the playlist.', exact: true });
        await prompt.getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
        await prompt.getByText('Weekend', { exact: true }).waitFor();
        await prompt.getByText(title, { exact: true }).waitFor();
        const previous = additions.length;
        await page.keyboard.press('Escape');
        await prompt.waitFor({ state: 'detached' });
        assert.equal(additions.length, previous);
        await picker.getByRole('button', { name: 'Weekend' }).click();
        await prompt.getByRole('button', { name: skip ? 'Skip duplicates' : 'Add again' }).click();
      }
    }
    await picker.getByText(skip ? 'Everything was already in the playlist.' : 'Added to playlist.').waitFor();
    await picker.getByText('Weekend', { exact: true }).waitFor();
    assert.ok(await picker.getByRole('button', { name: 'Done' }).evaluate(node => node.matches(':focus')));
    await picker.getByRole('button', { name: create ? 'Done' : 'Back', exact: true }).click();
    await picker.waitFor({ state: 'detached' });
    assert.ok(await button('More actions for ' + title).evaluate(node => node.matches(':focus')));
  }
  await add(feature.Name, true);
  await add(episodeLabel);
  await add(feature.Name, false, true);
  assert.deepEqual(items.map(row => row.Id), [feature.Id, short.Id]);
  await add(feature.Name);
  assert.deepEqual(additions, [short.Id, feature.Id, feature.Id].map((Ids, index) => ({ Ids, userId: user, SkipDuplicates: index < 2 })));
  paged = true;
  await button('Library').click();
  await button('Your playlists').click();
  try {
    await button('Load more').press('Enter');
    await page.locator('.media-list .mm-load-button[aria-busy=true]:focus').waitFor();
    assert.ok(await button('Archive').isEnabled(), 'Earlier playlists remain available while reading another page');
    await page.keyboard.press('Enter');
  } finally { firstAppend.resolve(); }
  await button('Retry').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await button('Weekend').waitFor();
  assert.deepEqual(pages, [0, 1, 1], 'A failed append should not refetch the first page');
  assert.ok(await button('Weekend').evaluate(node => node.matches(':focus')));
  await button('Weekend').click();
  const panel = page.getByRole('dialog', { name: 'Weekend', exact: true });
  assert.equal(await panel.locator('.library-page-head').evaluate(node => getComputedStyle(node).position), 'sticky');
  const row = i => panel.locator('[data-member]').nth(i);
  await row(2).getByRole('button', { name: 'Move item up' }).waitFor();
  assert.equal(await row(2).getByText('Only the first copy can be moved.').count(), 0);
  await row(1).getByRole('button', { name: 'Move item up' }).waitFor();
  const desktop = page.viewportSize();
  const settings = page.getByRole('dialog', { name: 'Playlist settings', exact: true });
  const titleField = settings.getByRole('textbox', { name: 'Name', exact: true });
  const save = () => settings.getByRole('button', { name: 'Save', exact: true }).click();
  const review = page.getByRole('alertdialog', { name: 'Review sharing changes' });
  await panel.getByRole('button', { name: 'Playlist settings' }).click();
  await titleField.fill('My draft');
  await page.keyboard.press('Escape');
  const discard = page.getByRole('alertdialog', { name: 'Discard your changes?' });
  await discard.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await titleField.inputValue(), 'My draft');
  await save();
  await settings.getByRole('alert').getByText(/playlist has changed/).waitFor();
  assert.equal(await titleField.inputValue(), 'My draft');
  assert.equal(await titleField.isDisabled(), true);
  assert.deepEqual(settingsWrites, [{ tag: '"v0"', body: { Name: 'My draft' } }]);
  await settings.getByRole('button', { name: 'Reload' }).click();
  await discard.getByRole('button', { name: 'Reload' }).click();
  await settings.getByRole('button', { name: /Sofía Default/ }).waitFor();
  assert.equal(await titleField.inputValue(), 'Weekend');
  await page.setViewportSize({ width: 360, height: 640 });
  await titleField.fill('Friday matinee');
  await settings.getByRole('switch', { name: 'Everyone on this server can view' }).tap();
  const search = settings.getByRole('searchbox', { name: 'Search', exact: true });
  await search.fill('sofia');
  assert.equal(await settings.locator('.playlist-recipient').count(), 1);
  await settings.getByRole('button', { name: /Sofía Default/ }).tap();
  await page.getByRole('option', { name: 'Can edit', exact: true }).tap();
  await search.fill('Member 4');
  await save();
  await review.getByText('Everyone on this server can view').waitFor();
  await review.getByText(/Sofía .*Default .*Can edit/).waitFor();
  await review.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(settingsWrites.length, 1);
  await save();
  await review.getByRole('button', { name: 'Save' }).click();
  const renamed = page.getByRole('dialog', { name: 'Friday matinee', exact: true });
  await renamed.getByText('Playlist settings saved.').waitFor();
  assert.deepEqual(settingsWrites[1], { tag: '"v1"', body: { Name: 'Friday matinee', IsPublic: true,
    Users: [{ UserId: former, CanEdit: false }, { UserId: guest, CanEdit: true }] } });
  assert.deepEqual(items.map(row => row.Id), [feature.Id, short.Id, feature.Id]);
  await renamed.getByRole('button', { name: 'Playlist settings' }).tap();
  await settings.getByRole('button', { name: /Sofía Can edit/ }).waitFor();
  assert.equal(await settings.getByRole('switch').getAttribute('aria-checked'), 'true');
  await titleField.fill('Weekend');
  await settings.getByRole('switch').click();
  await settings.getByRole('button', { name: /Sofía Can edit/ }).press('Enter');
  await page.getByRole('option', { name: 'Default', exact: true }).click();
  await save();
  await review.getByRole('button', { name: 'Save' }).click();
  await panel.getByText('Playlist settings saved.').waitFor();
  assert.deepEqual(settingsWrites[2], { tag: '"v2"', body: { Name: 'Weekend', IsPublic: false,
    Users: [{ UserId: former, CanEdit: false }] } });
  assert.equal(settingsWrites.length, 3);
  assert.equal(await panel.locator('[data-member]').count(), 3);
  await page.setViewportSize({ width: 390, height: 700 });
  const more = i => row(i).getByRole('button', { name: /More actions for/ });
  await more(0).waitFor();
  await row(1).getByRole('group', { name: episodeLabel, exact: true }).waitFor();
  await row(1).locator('.card-progress').waitFor();
  const headings = await panel.locator('[data-member] .member bdi').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().left));
  assert.equal(new Set(headings).size, 1, 'Rows without artwork keep the same text column as episodes');
  const handle = await row(0).locator('[data-reorder-handle]').boundingBox();
  const trigger = await more(0).boundingBox(), bottom = await row(2).boundingBox();
  assert.ok(handle.width >= 44 && trigger.width >= 44 && handle.x + handle.width <= trigger.x &&
    Math.abs(handle.y - trigger.y) < 1 && (await row(0).boundingBox()).height < 80);
  const session = await page.context().newCDPSession(page);
  const touch = (type, y) => session.send('Input.dispatchTouchEvent', {
    type, touchPoints: y == null ? [] : [{ x: handle.x + handle.width / 2, y }],
  });
  await touch('touchStart', handle.y + handle.height / 2);
  await touch('touchMove', bottom.y + bottom.height / 2);
  await panel.locator('[data-member="2"][data-drop=after]').waitFor();
  assert.equal(await panel.evaluate(node => node.style.translate), '', 'Reordering must not pull down the sheet');
  await touch('touchCancel');
  await panel.locator('[data-drop]').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 390, height: 260 });
  const first = await row(0).locator('[data-reorder-handle]').boundingBox();
  await touch('touchStart', first.y + first.height / 2);
  await touch('touchMove', 242);
  await page.waitForFunction(() => document.querySelector('.media-list-detail')?.scrollTop > 30);
  await panel.locator('[data-member="2"][data-drop=after]').waitFor();
  await touch('touchCancel');
  await panel.locator('[data-dragging], [data-drop]').waitFor({ state: 'detached' });
  assert.equal(writes.length, 3, 'Holding the edge scrolls the list without committing a cancelled drag');
  await page.setViewportSize({ width: 390, height: 700 });
  await session.detach();
  await more(1).click();
  await page.getByRole('dialog', { name: episodeLabel, exact: true }).getByRole('button', { name: 'Move item up' }).click();
  await row(0).getByText(short.Name).waitFor();
  await more(2).click();
  const duplicate = page.getByRole('dialog', { name: feature.Name, exact: true });
  await duplicate.getByRole('button', { name: 'Play from here' }).waitFor();
  await duplicate.getByRole('button', { name: 'Move item up' }).waitFor();
  await duplicate.getByRole('button', { name: 'Remove from playlist' }).click();
  const confirm = page.getByRole('alertdialog');
  await confirm.getByText('Remove this item from the playlist?').waitFor();
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  assert.ok(await more(2).evaluate(node => node.matches(':focus')));
  await page.setViewportSize(desktop);
  assert.equal(writes.length, 4);
  await row(2).getByRole('button', { name: 'Remove from playlist' }).click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await panel.getByText('Showing 2 items', { exact: true }).waitFor();
  assert.deepEqual(items.map(row => row.Id), [short.Id, feature.Id]);
  await row(1).getByRole('button', { name: 'Remove from playlist' }).click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await panel.getByText('Showing 1 item', { exact: true }).waitFor();
  assert.ok(await row(0).locator('.member').evaluate(node => node.matches(':focus')));
  assert.equal(await row(0).locator('[data-reorder-handle]').count(), 0);
  editable = false;
  await row(0).getByRole('button', { name: 'Remove from playlist' }).click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await panel.getByRole('alert').getByText('You do not have permission to change this playlist.').waitFor();
  assert.ok(await panel.getByRole('alert').locator('button').evaluate(node => node.matches(':focus')));
  await panel.getByRole('button', { name: 'Reload' }).press('Enter');
  await panel.getByText('This playlist is read-only.').waitFor();
  assert.equal(await panel.getByRole('button', { name: 'Playlist settings' }).count(), 0);
  assert.ok(await row(0).locator('.member').evaluate(node => node.matches(':focus')));
  assert.deepEqual(writes, [{ Name: 'Weekend', Ids: [feature.Id], UserId: user, IsPublic: false },
    'add-' + short.Id, 'add-' + feature.Id, 'move', 'remove-2', 'remove-1']);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog', { name: 'Your playlists' }).waitFor();
  await button('Weekend').waitFor();
  assert.ok(await button('Weekend').evaluate(node => node.matches(':focus')), 'Returning restores the playlist on page two');
});

test('collection editing respects metadata opt-in, refreshed views, changed membership and revoked permission', { timeout: 90000 }, async t => {
  const player = await listen(t, await createPlayerServer());
  const user = '1'.repeat(32), library = '2'.repeat(32), id = '3'.repeat(32);
  const films = ['Low tide', 'High tide'].map((Name, index) => ({ Id: String(index + 4).repeat(32), Name, Type: 'Movie' }));
  const box = { Id: id, Name: 'Sea & sky', Type: 'BoxSet', IsFolder: true };
  const uncertain = { ...box, Id: '8'.repeat(32), Name: 'Fog bank' };
  let unconfirmedWrites = 0;
  const writes = [], members = [], refreshed = Promise.withResolvers();
  let permitted = true, created = false, deleted = false;
  const deletions = [];
  const api = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', player);
    res.setHeader('Access-Control-Allow-Headers', 'authorization, content-type, if-match');
    res.setHeader('Access-Control-Expose-Headers', 'ETag');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
    if (path === '/Users/AuthenticateByName') return json(200, { User: { Id: user, Name: 'Dana' },
      ServerId: 'film-server', AccessToken: 'collections-session' });
    if (!req.headers.authorization?.includes('Token="collections-session"')) return json(401, {});
    if (path === '/Users/' + user) return json(200, { Id: user, Configuration: {}, Policy: { EnableCollectionManagement: permitted } });
    if (path === '/UserViews') {
      if (created) refreshed.resolve();
      return json(200, { Items: [{ Id: library, Name: 'Cinema', CollectionType: 'movies' },
        ...created ? [{ Id: '7'.repeat(32), Name: 'Film sets', CollectionType: 'boxsets' }] : []] });
    }
    if (path === '/DisplayPreferences/usersettings') return json(200, { CustomPrefs: Object.fromEntries(Array.from({ length: 10 },
      (_, i) => ['homesection' + i, i ? 'none' : 'resume'])) });
    if (path.endsWith('/Items/Resume')) return json(200, { Items: films });
    if (path === '/Users/' + user + '/Items/' + id) return deleted ? json(404, {}) : json(200, { ...box, CanDelete: permitted });
    if (path === '/Items/' + id + '/DeleteInfo') {
      res.setHeader('ETag', '"sea"');
      return json(200, { Paths: [] });
    }
    if (path === '/Items/' + id && req.method === 'DELETE') {
      deletions.push(req.headers['if-match']);
      if (!permitted || deleted || req.headers['if-match'] !== '"sea"') return json(412, {});
      deleted = true;
      return res.writeHead(204).end();
    }
    if (path === '/Users/' + user + '/Items') {
      const items = url.searchParams.get('IncludeItemTypes') === 'BoxSet' ? created ? [...deleted ? [] : [box], ...unconfirmedWrites ? [uncertain] : []] : []
        : url.searchParams.get('ParentId') === id ? members : films.filter(row => row.Id === url.searchParams.get('Ids'));
      return json(200, { Items: items, TotalRecordCount: items.length });
    }
    if (path === '/Collections' || path === '/Collections/' + id + '/Items') {
      if (path === '/Collections' && url.searchParams.get('Name') === uncertain.Name) {
        unconfirmedWrites++;
        return json(502, {});
      }
      const film = films.find(row => row.Id === url.searchParams.get('Ids'));
      writes.push([req.method, path, film?.Name, url.searchParams.get('Name'), url.searchParams.get('IsLocked')]);
      if (!film || !permitted) return json(403, {});
      if (req.method === 'POST') members.push(film);
      else if (req.method === 'DELETE') members.splice(members.indexOf(film), 1);
      if (path === '/Collections') { created = true; return json(200, { Id: id }); }
      return res.writeHead(204).end();
    }
    return json(404, {});
  }));
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await openTrackedPage(t, browser, { hasTouch: true });
  const button = name => page.getByRole('button', { name, exact: true });
  const dialog = name => page.getByRole('dialog', { name, exact: true });
  await page.goto(player);
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(api);
  await page.getByLabel('Username').fill('Dana');
  await button('Sign in').click();
  const picker = dialog('Add to collection');
  for (const [index, film] of films.entries()) {
    await button('More actions for ' + film.Name).click();
    await button('Add to collection').click();
    await picker.getByText(film.Name, { exact: true }).waitFor();
    if (!index) {
      const desktop = page.viewportSize();
      await page.setViewportSize({ width: 390, height: 600 });
      await picker.getByLabel('New collection name').fill(box.Name);
      const toggle = picker.getByRole('switch', { name: 'Look up collection metadata online' });
      assert.equal(await toggle.getAttribute('aria-checked'), 'false');
      await toggle.press('Space');
      assert.equal(await toggle.getAttribute('aria-checked'), 'true');
      await button('Create and add').click();
      await page.setViewportSize(desktop);
    } else await picker.getByRole('button', { name: box.Name }).press('Enter');
    await picker.getByText('Added to collection.').waitFor();
    await picker.getByRole('button', { name: 'Done' }).press('Enter');
    await picker.waitFor({ state: 'detached' });
    if (!index) await refreshed.promise;
  }
  await button('More actions for ' + films[0].Name).click();
  await button('Add to collection').click();
  await picker.getByRole('button', { name: 'Create collection' }).click();
  const form = dialog('Create collection');
  await form.getByLabel('New collection name').fill(uncertain.Name);
  await form.getByRole('button', { name: 'Create and add' }).click();
  await picker.getByRole('alert').getByText(/Could not confirm the items/).waitFor();
  assert.equal(await picker.getByRole('textbox').count(), 0);
  await picker.getByRole('button', { name: 'Reload' }).click();
  await picker.getByRole('button', { name: uncertain.Name }).waitFor();
  assert.equal(unconfirmedWrites, 1);
  await page.keyboard.press('Escape');
  await picker.waitFor({ state: 'detached' });
  await button('Library').click();
  await page.locator('.library-nav').getByRole('button', { name: 'Collections', exact: true }).click();
  await dialog('Collections').getByRole('button', { name: box.Name }).click();
  const panel = dialog(box.Name);
  const first = panel.locator('[data-member]').first();
  const remove = first.getByRole('button', { name: 'Remove from collection' });
  await first.getByText(films[0].Name).waitFor();
  assert.equal(await panel.locator('[data-reorder-handle]').count(), 0);
  const confirm = page.getByRole('alertdialog');
  await remove.click();
  await confirm.getByText(/stay in the library/).waitFor();
  members.reverse();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await panel.getByRole('alert').getByText(/collection has changed/).waitFor();
  assert.equal(writes.length, 2);
  await panel.getByRole('button', { name: 'Reload' }).click();
  await first.getByText(films[1].Name).waitFor();
  await remove.click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await first.getByText(films[0].Name).waitFor();
  await first.locator('.member:focus').waitFor();
  permitted = false;
  await remove.click();
  await confirm.getByRole('button', { name: 'Remove', exact: true }).click();
  await panel.getByRole('alert').getByText('This account does not have access.').waitFor();
  await panel.getByRole('button', { name: 'Reload' }).click();
  await first.locator('.member:focus').waitFor();
  assert.equal(await remove.count(), 0);
  const discard = panel.getByRole('button', { name: 'Delete collection', exact: true });
  assert.equal(await discard.count(), 0);
  permitted = true;
  await page.keyboard.press('Escape');
  await dialog('Collections').getByRole('button', { name: box.Name }).click();
  await discard.click();
  await confirm.getByText(box.Name, { exact: true }).waitFor();
  await confirm.getByText(/permanently delete the collection for everyone/).waitFor();
  assert.ok(await confirm.getByRole('button', { name: 'Cancel' }).evaluate(node => node.matches(':focus')));
  await page.keyboard.press('Escape');
  await confirm.waitFor({ state: 'detached' });
  assert.deepEqual(deletions, []);
  await discard.click();
  await confirm.getByRole('button', { name: 'Delete', exact: true }).click();
  await dialog('Collections').getByRole('button', { name: uncertain.Name }).waitFor();
  assert.equal(await dialog('Collections').getByRole('button', { name: box.Name }).count(), 0);
  assert.deepEqual(deletions, ['"sea"']);
  assert.deepEqual(writes, [
    ['POST', '/Collections', films[0].Name, box.Name, 'false'],
    ['POST', '/Collections/' + id + '/Items', films[1].Name, null, null],
    ['DELETE', '/Collections/' + id + '/Items', films[1].Name, null, null],
  ]);
  assert.deepEqual(members, [films[0]]);
});
