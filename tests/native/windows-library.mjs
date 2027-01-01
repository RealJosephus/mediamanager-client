import { librarySettings } from '../browser/library-controls.mjs';
import { openPanel, closePanel } from '../browser/playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { createMusicFixture } from '../integration/music-source.mjs';
import { playNativeMusic, restoreNativeMusic } from './windows-library-music.mjs';
import { untilClock } from './windows-playback-clock.mjs';
import { playNativePages } from './windows-video-pages.mjs';

const [exe, mediaPath, dataDirectory, extractor] = process.argv.slice(2);
assert.ok(exe && mediaPath && dataDirectory, 'Pass the test app, its media fixture and its isolated data directory');
const movie = await readFile(mediaPath);
const userId = 'a'.repeat(32), movieId = 'b'.repeat(32), token = 'c'.repeat(32), playSessionId = 'd'.repeat(32);
const closeSession = 'f'.repeat(32);
let closingMovie = false, encoder;
const releases = [];
async function endEncoder() {
  const child = encoder;
  if (child && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, 'exit');
    child.kill();
    await exited;
  }
}
const title = 'Network Matroska';
const info = { Id: movieId, Type: 'Movie', Name: title, ProductionYear: 2020, RunTimeTicks: 600_000_000 };
const playing = [], requests = [];
const music = createMusicFixture(userId, token, 3);
music.transcode = (wave, rate, ticks) => {
  const hz = wave.readUInt32LE(24);
  const bytes = wave.readUInt16LE(32);
  const pcm = wave.subarray(44 + Math.round(ticks / 1e7 * hz) * bytes);
  return execFileSync('lame.exe', ['--silent', '-r', '-s', String(hz / 1000), '-m', 'm', '--resample', '44.1',
    '-b', String(rate / 1000), '-', '-'], { input: pcm });
};
const pluginId = 'e'.repeat(32);
const pluginDigest = 'a'.repeat(64);
const dashboardQuery = '?installedDigest=' + pluginDigest + '&enabled=true';
let pluginTitle = 'Native settings';
let savedPosition = 40_000_000;
let transfers = 0, nextOffset, canDownload = true;

const api = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if ([...url.searchParams.values()].some(value => value.includes('screening-queue'))) {
    requests.push({ path: 'unexpected-address-search' });
  }
  const parts = [];
  for await (const part of req) parts.push(part);
  const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
  const path = url.pathname.substring('/library/'.length);
  requests.push({ path, method: req.method, range: req.headers.range, origin: req.headers.origin });
  const json = (status, data) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
  if (!url.pathname.startsWith('/library/')) return json(404, {});
  if (closingMovie && path === `Videos/${movieId}/controlled.ts`
      && url.searchParams.get('ApiKey') === token && url.searchParams.get('PlaySessionId') === closeSession) {
    res.writeHead(200, { 'Content-Type': 'video/MP2T', 'Accept-Ranges': 'none' });
    if (req.method === 'HEAD') return res.end();
    // Keep encoding after the input client disconnects. Only a scoped
    // ActiveEncodings request can reclaim this server-side process.
    encoder ??= spawn('ffmpeg.exe', ['-hide_banner', '-loglevel', 'error', '-re', '-stream_loop', '-1', '-i', resolve(mediaPath),
      '-map', '0:v:0', '-an', '-c:v', 'mpeg2video', '-r', '25', '-g', '12', '-threads', '1', '-muxdelay', '0', '-f', 'mpegts', 'pipe:1'],
    { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
    const output = encoder.stdout;
    const forward = chunk => { if (!res.destroyed && !res.writableEnded) res.write(chunk); };
    output.on('data', forward);
    res.once('close', () => output.off('data', forward));
    return;
  }
  if (path === 'Videos/ActiveEncodings' && url.searchParams.get('playSessionId') === closeSession) {
    if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
    if (req.method !== 'DELETE' || !url.searchParams.get('deviceId')) return json(400, {});
    await sleep(250);
    releases.push({
      stopped: playing.at(-1)?.path === 'Sessions/Playing/Stopped' && playing.at(-1).body.PlaySessionId === closeSession,
      running: app?.exitCode === null && app.signalCode === null && encoder?.exitCode === null && encoder.signalCode === null,
    });
    await endEncoder();
    return res.writeHead(204).end();
  }
  if (music.respond(path, url.searchParams, req, res, body)) return;
  if (path === 'System/Info/Public') return json(200, { ProductName: 'MediaManager' });
  if (path === 'Users/AuthenticateByName' && body?.Username === 'Native tester' && body.Pw === 'test-passphrase') {
    return json(200, { User: { Id: userId, Name: 'Native tester', Policy: { IsAdministrator: true } }, AccessToken: token, ServerId: 'native-fixture' });
  }
  if ((path === `Videos/${movieId}/stream` || path === 'lease.mkv') && url.searchParams.get('ApiKey') === token) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), movie.length - 1) : movie.length - 1;
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${movie.length}` }).end();
    if (range) res.setHeader('Content-Range', `bytes ${start}-${end}/${movie.length}`);
    return res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes',
      'Content-Length': end + 1 - start, 'X-Stream-Strip-Mode': 'server' }).end(req.method === 'HEAD' ? undefined : movie.subarray(start, end + 1));
  }
  if (path === `Videos/${movieId}/native-captions.srt` && url.searchParams.get('ApiKey') === token) {
    return res.writeHead(200, { 'Content-Type': 'application/x-subrip', 'Content-Disposition': 'inline; filename="native-captions.srt"' })
      .end('1\n00:00:04,000 --> 00:01:00,000\nNative remote subtitles\n');
  }
  if (!req.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
  switch (path) {
    case 'MediaSegments/' + movieId:
      return json(200, { Items: [{ Type: 'Intro', StartTicks: 0, EndTicks: 150_000_000 }] });
    case 'Items/' + movieId + '/Download': {
      assert.equal(req.method, 'GET');
      assert.equal(url.search, '');
      const headers = { 'Content-Type': 'video/x-matroska', ETag: '"original-cut"' };
      if (++transfers === 1) {
        res.writeHead(200, { ...headers, 'Content-Length': movie.length });
        return res.write(movie.subarray(0, Math.min(16384, Math.floor(movie.length / 2))));
      }
      const start = Number(/^bytes=(\d+)-$/.exec(req.headers.range)?.[1]);
      assert.ok(start > 0 && start < movie.length);
      assert.equal(req.headers['if-range'], headers.ETag);
      if (transfers === 2) {
        nextOffset = start;
        // A transformed reply must fail without advancing the durable prefix.
        return res.writeHead(206, { ...headers, 'X-Stream-Stripped-Bytes': '21', 'Content-Length': movie.length - start,
          'Content-Range': `bytes ${start}-${movie.length - 1}/${movie.length}` }).end(movie.subarray(start));
      }
      assert.equal(start, nextOffset);
      if (transfers === 3) {
        // A 200 without a declared size or any bytes must preserve the
        // original validator and offset for the next explicit retry.
        return res.writeHead(200, { ...headers, ETag: '"empty"', 'Transfer-Encoding': 'chunked' }).end();
      }
      nextOffset = transfers < 6 ? start + Math.ceil((movie.length - start) / 2) : movie.length;
      return res.writeHead(206, { ...headers, 'X-Stream-Stripped-Bytes': '000',
        ...(transfers === 5 ? {} : { 'Content-Length': nextOffset - start }),
        'Content-Range': `bytes ${start}-${nextOffset - 1}/${movie.length}` }).end(movie.subarray(start, nextOffset));
    }
    case 'Users/Me':
    case 'Users/' + userId: return json(200, {
      Id: userId, ServerId: 'native-fixture', Name: 'Native tester', Configuration: {}, Policy: { IsAdministrator: true },
    });
    case 'UserViews': return json(200, { Items: [] });
    case 'DisplayPreferences/usersettings': return json(200, { CustomPrefs: Object.fromEntries(
      Array.from({ length: 10 }, (_, index) => ['homesection' + index, index ? 'none' : 'resume'])) });
    case 'Users/' + userId + '/Items/Resume':
      assert.equal(url.searchParams.get('MediaTypes'), 'Video');
      return json(200, { Items: [{ ...info, UserData: { PlaybackPositionTicks: savedPosition } }], TotalRecordCount: 1 });
    case 'System/Configuration': return json(200, { ServerName: 'Native fixture' });
    case 'Storage/Status': return json(200, { instances: [], delivery: { revision: 'initial', mounts: [], streamProxy: { selected: 'disabled', profiles: [] } } });
    case 'Backup': res.setHeader('ETag', '"archives"'); return json(200, []);
    case 'Plugins': return json(200, [{ Id: pluginId, Name: 'Native test plugin',
      ...(url.searchParams.has('includeNodeDetails') && { NodePackage: { extensions: ['configurationPage'], id: 'test', version: '1.0.0', enabled: true, digest: pluginDigest } }) }]);
    case 'Plugins/' + pluginId + '/ConfigurationPages':
      assert.equal(url.search, dashboardQuery);
      return json(200, [{ Name: 'Editor', DisplayName: 'Native editor', ContentType: 'text/html', ResourceOnly: false }]);
    case 'Plugins/' + pluginId + '/ConfigurationPage':
      assert.equal(url.search, dashboardQuery + '&name=Editor');
      return res.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<form><label>Title<input disabled></label><button>Submit title</button></form><script>' +
        'const input = document.querySelector("input");' +
        'settingsDocument.read().then(value => { input.value = value.title; input.disabled = false });' +
        'document.querySelector("form").onsubmit = event => { event.preventDefault(); settingsDocument.save({ title: input.value }); };' +
        '</script>');
    case 'Plugins/' + pluginId + '/Configuration':
      if (req.method === 'POST') {
        assert.equal(url.search, '');
        assert.equal(req.headers['if-match'], '"plugin,1"');
        pluginTitle = body.title;
        return res.writeHead(204).end();
      }
      assert.equal(url.search, '');
      res.setHeader('ETag', '"plugin,1"');
      return json(200, { title: pluginTitle });
  }
  if (path === `Users/${userId}/Items`) return json(200, { Items: [info], TotalRecordCount: 1 });
  if (path === `Users/${userId}/Items/${movieId}`) return json(200, { ...info, CanDownload: canDownload, Container: 'mkv', HasSegments: true, UserData: { PlaybackPositionTicks: savedPosition } });
  if (path === `Items/${movieId}/PlaybackInfo`) {
    assert.ok(body.DeviceProfile.DirectPlayProfiles.some(profile => profile.Container.includes('mkv') && profile.VideoCodec.split(',').includes('ffv1')));
    if (closingMovie) return json(200, { PlaySessionId: closeSession, MediaSources: [{
      Id: movieId, Container: 'mkv', Bitrate: 5000000, SupportsDirectPlay: false, SupportsDirectStream: false,
      SupportsTranscoding: true, TranscodingContainer: 'mpegts', TranscodingSubProtocol: 'http',
      TranscodingUrl: `Videos/${movieId}/controlled.ts?PlaySessionId=${closeSession}&TranscodeReasons=ContainerBitrateExceedsLimit&ApiKey=${token}`,
      MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'ffv1' }],
    }] });
    return json(200, { PlaySessionId: playSessionId, MediaSources: [{
      Id: movieId, Container: 'mkv', SupportsDirectPlay: true, MediaStreams: [
        { Type: 'Video', Index: 0, Codec: 'ffv1' },
        { Type: 'Subtitle', Index: 7, IsExternal: true, Codec: 'srt', DisplayTitle: 'Network captions',
          DeliveryMethod: 'External', DeliveryUrl: `Videos/${movieId}/native-captions.srt?ApiKey=${token}` },
      ],
    }] });
  }
  if (path.startsWith('Sessions/Playing')) {
    playing.push({ path, body });
    if (path.endsWith('/Stopped')) savedPosition = body.PositionTicks;
    if (body.PlaySessionId === closeSession && path.endsWith('/Stopped')) await sleep(250);
    return res.writeHead(204).end();
  }
  return json(404, {});
});
// Realtime uses the webview's WebSocket API. Keep its handshake out of the
// HTTP log used to verify native catalogue requests and libmpv media reads.
api.on('upgrade', (_req, socket) => {
  // Node hands the raw connection to this listener. Closing the webview can
  // reset a pending upgrade before the rejection reaches the renderer.
  socket.on('error', error => {
    if (error.code !== 'ECONNRESET' && error.code !== 'EPIPE') throw error;
    socket.destroy();
  });
  socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
});

async function openPort(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server.address().port;
}
const serverPort = await openPort(api);
async function checkBrowsingHeaders(page) {
  const seen = [];
  const server = createServer(async (req, res) => {
    if (req.url === '/favicon.ico') { res.writeHead(204).end(); return; }
    const body = [];
    for await (const part of req) body.push(part);
    seen.push({ path: req.url, headers: req.headers, body: Buffer.concat(body).toString() });
    if (req.url === '/start') {
      res.writeHead(302, { Location: '/page', 'Set-Cookie': 'fixture=yes; Path=/; SameSite=Strict' }).end();
    } else if (req.url === '/other') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end(
        '<!doctype html><script>fetch("/isolated", { method:"POST", body:document.cookie })</script>');
    } else if (req.url === '/page') {
      res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><script src="/probe.js"></script>');
    } else if (req.url === '/probe.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript' }).end(
        "fetch('/echo', { method:'POST', headers:{'X-Requested-With':'XMLHttpRequest'}, body:'browser' })");
    } else res.writeHead(204).end();
  });
  const port = await openPort(server);
  const web = request => page.evaluate(request => window.__TAURI_INTERNALS__.invoke('web_engine', { request }), request);
  try {
    await web({ operation: 'begin', scope: 'test-headers::default' });
    const tabId = 'c'.repeat(32);
    await web({ operation: 'open', tabId, profile: { id: 'e'.repeat(32), ephemeral: true },
      url: 'http://127.0.0.1:' + port + '/start' });
    await web({ operation: 'present', tabId, bounds: { x: 0, y: 0, width: 320, height: 240 } });
    const deadline = Date.now() + 15000;
    while (!seen.some(item => item.path === '/echo') && Date.now() < deadline) await sleep(100);
    for (const path of ['/start', '/page', '/probe.js', '/echo']) {
      const request = seen.find(entry => entry.path === path);
      assert.ok(request, 'No browser request for ' + path);
      assert.ok(request.headers['user-agent']?.includes('Chrome/'));
      for (const name of ['user-agent', 'sec-ch-ua', 'sec-ch-ua-full-version-list', 'x-requested-with']) {
        assert.doesNotMatch(request.headers[name] ?? '', /webview|mediamanager|tauri|\bwry\//i, name);
      }
    }
    const post = seen.find(item => item.path === '/echo');
    assert.equal(post.headers['x-requested-with'], 'XMLHttpRequest');
    assert.match(post.headers.cookie, /fixture=yes/);
    assert.equal(post.body, 'browser');
    // Keep the first view alive. A different private partition must not share
    // its cookies, even when both documents use exactly the same origin.
    const other = 'd'.repeat(32);
    await web({ operation: 'open', tabId: other, profile: { id: 'f'.repeat(32), ephemeral: true },
      url: 'http://127.0.0.1:' + port + '/other' });
    await web({ operation: 'present', tabId: other, bounds: { x: 0, y: 0, width: 320, height: 240 } });
    const isolatedDeadline = Date.now() + 15000;
    while (!seen.some(item => item.path === '/isolated') && Date.now() < isolatedDeadline) await sleep(100);
    for (const path of ['/other', '/isolated']) {
      const request = seen.find(entry => entry.path === path);
      assert.ok(request, 'No request in the second private partition for ' + path);
      assert.equal(request.headers.cookie, undefined);
      assert.equal(request.body, '');
    }
  } finally {
    try { await web({ operation: 'shutdown' }); }
    finally {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  }
}
let app, browser;
async function stop() {
  try { await browser?.close(); }
  finally {
    browser = undefined;
    if (app && app.exitCode === null && app.signalCode === null) {
      const closed = once(app, 'exit');
      app.kill();
      await closed;
    }
    app = undefined;
  }
}

async function connectToPlayer(endpoint) {
  const deadline = Date.now() + 60_000;
  let phase = 'waiting for the WebView2 endpoint', last;
  while (Date.now() < deadline) {
    if (app.exitCode !== null || app.signalCode !== null)
      throw new Error(`Tauri exited with ${app.exitCode ?? app.signalCode} while ${phase}`);
    try {
      // The version endpoint can respond before the shell's page is registered.
      // Only attach to the player, never a blank page from another profile.
      const response = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(1500) });
      if (!response.ok) throw new Error(`WebView2 target list returned HTTP ${response.status}`);
      const targets = await response.json();
      phase = 'waiting for the native player target';
      if (targets.some(target => target.type === 'page' && target.url.includes('?native'))) {
        phase = 'connecting to the player';
        const connection = await chromium.connectOverCDP(endpoint, { timeout: 5000 });
        const page = connection.contexts().flatMap(context => context.pages()).find(page => page.url().includes('?native'));
        if (page) { browser = connection; return page; }
        await connection.close();
        throw new Error('The native player target disappeared before attachment');
      }
      last = undefined;
    } catch (error) { last = error; }
    await sleep(100);
  }
  // Keep the failure tied to the actual startup stage. Do not expose arguments,
  // profile paths, media URLs or credentials from the child processes.
  try {
    console.error(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      `Get-Process -Id ${app.pid} | Select-Object Name,Responding,CPU,WorkingSet64 | ConvertTo-Json -Compress; ` +
      `Get-CimInstance Win32_Process -Filter "ParentProcessId=${app.pid} AND Name='msedgewebview2.exe'" | ` +
      'ForEach-Object { Get-Process -Id $_.ProcessId | Select-Object Name,Version,CPU,WorkingSet64 } | ConvertTo-Json -Compress',
    ], { encoding: 'utf8', windowsHide: true, timeout: 5000 }));
  } catch { /* Report the original launch failure even if the process has since exited. */ }
  throw new Error(`Timed out ${phase} at ${endpoint}`, { cause: last });
}

async function checkNetworkDeadline(page) {
  const url = `http://127.0.0.1:${serverPort}/library/lease.mkv?ApiKey=${token}`;
  const open = (seconds, expiresAtMs) => page.evaluate(media => window.__TAURI_INTERNALS__.invoke('open_network', { media }),
    { title: 'Timed movie', url, seconds, paused: true, expiresAtMs });
  const at = seconds => untilClock(page, state => state.trackRevision > 0 && !state.buffering &&
    state.paused && Math.abs(state.time - seconds) < 0.3);
  const reads = () => requests.filter(entry => entry.path === 'lease.mkv').length;
  await assert.rejects(open(0, Date.now() - 1), /expired/);
  await assert.rejects(open(0, Number.MAX_SAFE_INTEGER + 1), /expired/);
  assert.equal(reads(), 0);
  await open(4, Date.now() + 8000);
  const timed = await at(4);
  const expired = await untilClock(page, state => state.networkPlaybackError === 'expired' && !state.trackRevision);
  assert.ok(expired.paused && Math.abs(expired.time - 4) < 0.3);
  assert.equal(expired.title, null);
  assert.ok(reads() > 0);
  const stop = () => page.evaluate(() => window.__TAURI_INTERNALS__.invoke('stop'));
  const released = await stop();
  assert.equal(released.trackRevision, timed.trackRevision);
  assert.equal(released.time, expired.time);
  assert.equal(released.paused, true);
  assert.equal(await stop(), null);
  const original = Date.now() + 5000;
  await open(1, original);
  const first = await at(1);
  await open(8);
  const second = await at(8);
  assert.notEqual(first.trackRevision, second.trackRevision);
  await sleep(Math.max(0, original - Date.now()) + 300);
  assert.equal((await at(8)).trackRevision, second.trackRevision);
  const final = await stop();
  assert.equal(final.trackRevision, second.trackRevision);
  assert.equal(final.time, second.time);
  await open(6);
  const rewind = await at(6);
  await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('seek', { seconds: 0 }));
  const beginning = await at(0);
  assert.equal(beginning.trackRevision, rewind.trackRevision);
  const rewound = await stop();
  assert.equal(rewound.trackRevision, rewind.trackRevision);
  assert.equal(rewound.time, beginning.time);
  assert.equal(rewound.duration, rewind.duration);
  assert.equal(rewound.paused, true);
  assert.equal(await stop(), null);
  console.log('Native expiry preserved the paused clock, released the decoder and left the next movie alone.');
}

async function checkWindowRelease() {
  closingMovie = true;
  savedPosition = 0;
  try {
    const page = await launch();
    await assert.rejects(page.evaluate(() => window.__TAURI_INTERNALS__.invoke('finish_window_close')), /No pending close/);
    await page.locator('.card-link').filter({ hasText: title }).first().click();
    await page.locator('.detail-start button.start').click();
    await untilClock(page, state => state.trackRevision > 0 && !state.paused && !state.buffering && state.time >= 1);
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('set_paused', { paused: true }));
    const paused = await untilClock(page, state => state.paused && state.trackRevision > 0 && !state.buffering);
    assert.ok(encoder && encoder.exitCode === null && encoder.signalCode === null);
    const exited = once(app, 'exit');
    await page.evaluate(() => {
      for (let i = 0; i < 2; i++) void window.__TAURI_INTERNALS__.invoke('window_caption', { action: 'close' });
    });
    const [code] = await Promise.race([exited,
      sleep(20000, undefined, { ref: false }).then(() => { throw Error('Timed out waiting for desktop shutdown'); })]);
    assert.equal(code, 0);
    const reports = playing.filter(entry => entry.body.PlaySessionId === closeSession && !entry.path.endsWith('/Progress'));
    assert.deepEqual(reports.map(entry => entry.path), ['Sessions/Playing', 'Sessions/Playing/Stopped']);
    const stopped = reports.at(-1).body;
    assert.equal(stopped.PlayMethod, 'Transcode');
    assert.equal(stopped.IsPaused, true);
    assert.ok(Math.abs(stopped.PositionTicks / 1e7 - paused.time) < 0.2, JSON.stringify({ stopped, paused }));
    assert.deepEqual(releases, [{ stopped: true, running: true }]);
    assert.ok(encoder.exitCode !== null || encoder.signalCode !== null);
    console.log('Closing the native window drained the paused clock and reclaimed the running FFmpeg encoder once.');
  } finally {
    await endEncoder();
    closingMovie = false;
    await stop();
  }
}

async function waitForOfflineProgress(page) {
  try {
    await page.waitForFunction(() => document.querySelector('progress[aria-label="Download progress"]')?.value > 0);
  } catch (error) {
    // Keep credentials, paths, validators and the full download manifest out of the report.
    const ui = await page.evaluate(() => ({
      visibility: document.visibilityState,
      alerts: document.querySelectorAll('[role="alert"]').length,
      rows: Array.from(document.querySelectorAll('.download-list [data-state]'), row => row.dataset.state),
      progress: Array.from(document.querySelectorAll('progress[aria-label="Download progress"]'), bar =>
        ({ value: bar.getAttribute('value'), max: bar.getAttribute('max') })),
      actions: ['Save offline', 'Pause', 'Resume download', 'Retry'].filter(name =>
        Array.from(document.querySelectorAll('button')).some(button =>
          button.getAttribute('aria-label') === name || button.innerText?.trim() === name)),
    })).catch(() => 'unavailable');
    let storage = 'unavailable';
    try {
      const database = new DatabaseSync(join(dataDirectory, 'library.sqlite3'), { readOnly: true });
      try {
        const row = database.prepare('SELECT manifest FROM offline_download WHERE item_id = ?').get(movieId);
        if (!row) storage = 'absent';
        else {
          const { phase, bytes, total, owner, error: failure, file } = JSON.parse(row.manifest);
          const disk = await stat(join(dataDirectory, 'offline-media', file)).then(info => info.size, () => null);
          storage = { phase, bytes, total, active: !!owner, failure, disk };
        }
      } finally { database.close(); }
    } catch { /* A busy or unavailable store must not replace the original timeout. */ }
    console.error('First offline progress', JSON.stringify({ transfers, requested: requests.filter(row =>
      row.path === 'Items/' + movieId + '/Download').length, ui, storage }));
    throw error;
  }
}

async function launch(localFile, sources = 1) {
  const reservation = createServer();
  const port = await openPort(reservation);
  await new Promise(resolve => reservation.close(resolve));
  const endpoint = `http://127.0.0.1:${port}`;
  await mkdir(dataDirectory, { recursive: true });
  // appDirectoriesOverride confines both the shell and its WebProfiles to
  // dataDirectory. A process-wide WebView2 override would collapse them into
  // a single environment with conflicting proxy arguments.
  const env = { ...process.env,
    MM_MEDIA_EXTRACTORS: JSON.stringify({ 'source-yt-dlp': resolve(extractor) }),
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port,
  };
  delete env.WEBVIEW2_USER_DATA_FOLDER;
  app = spawn(resolve(exe), localFile ? ['--software-gpu', localFile] : ['--software-gpu'], { stdio: 'inherit', env });
  const page = await connectToPlayer(endpoint);
  page.setDefaultTimeout(25000);
  page.on('pageerror', error => console.error('WebView2 page error:', error.stack ?? error.message));
  if (localFile) {
    const panel = page.locator('.native-stage .danmaku-panel');
    await panel.waitFor({ state: 'attached' });
    const fingerprint = await page.evaluate(async () => {
      const { invoke } = window.__TAURI_INTERNALS__;
      await invoke('set_paused', { paused: true });
      const { trackRevision } = await invoke('playback_status');
      return invoke('playback_fingerprint', { revision: trackRevision });
    });
    assert.deepEqual(fingerprint, { fileSizeBytes: movie.length,
      prefixMd5: createHash('md5').update(movie.subarray(0, 16 * 1024 * 1024)).digest('hex') });
    assert.equal(await page.locator('.danmaku-overlay').count(), 0);
    await openPanel(page, 'comments');
    const toggle = panel.getByRole('switch', { name: 'Show danmaku' });
    await toggle.click();
    await panel.getByText('1 comment', { exact: true }).waitFor();
    const canvas = page.locator('.native-stage .danmaku-overlay canvas');
    await canvas.waitFor();
    await closePanel(page);
    // The local fixture has one red top comment from 0 to 4 s. libmpv remains paused during both seeks.
    for (const [seconds, visible] of [[1, true], [8, false]]) {
      await page.evaluate(seconds => window.__TAURI_INTERNALS__.invoke('seek', { seconds }), seconds);
      let drawn;
      for (let attempt = 0; attempt < 20; attempt++) {
        const { data } = PNG.sync.read(await canvas.screenshot());
        let red = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i] > 170 && data[i + 1] < 60 && data[i + 2] < 60) red++;
        }
        drawn = red > 40;
        if (drawn === visible) break;
        await sleep(50);
      }
      assert.equal(drawn, visible, 'Native overlay at ' + seconds + ' seconds');
    }
    await openPanel(page, 'comments');
    const mask = panel.getByRole('switch', { name: 'Keep comments off people' });
    const accepted = (type, check = () => true) => page.waitForResponse(response => {
      if (!response.url().endsWith('/update_foreground_mask') || response.request().method() !== 'POST') return false;
      const { update } = response.request().postDataJSON();
      const message = JSON.parse(update);
      return message.type === type && check(message) && response.headers()['tauri-response'] === 'ok';
    });
    await Promise.all([
      accepted('configure', message => message.modelAsset.endsWith('.tflite')),
      accepted('scene', message => message.cues.length === 0),
      mask.click(),
    ]);
    await page.locator('.native-stage .danmaku-overlay[data-renderer="libmpv"]').waitFor();
    assert.equal(await canvas.count(), 0);
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('seek', { seconds: 1 }));
    await canvas.waitFor();
    assert.ok(await canvas.evaluate(node => {
      const pixels = node.getContext('2d').getImageData(0, 0, node.width, node.height).data;
      return pixels.some((red, i) => i % 4 === 0 && red > 170 && pixels[i + 1] < 60 && pixels[i + 2] < 60);
    }), 'Paused with controls visible, the unmasked comment is drawn on the canvas');
    const controls = panel.getByRole('switch', { name: 'Suspend masking while controls are visible' });
    const fixed = panel.getByRole('switch', { name: 'Exclude fixed comments from masking' });
    assert.equal(await controls.getAttribute('aria-checked'), 'true');
    assert.equal(await fixed.getAttribute('aria-checked'), 'true');
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('set_paused', { paused: false }));
    await sleep(350);
    assert.ok(await canvas.isVisible(), 'The playing OSD also bypasses masking');
    await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('set_paused', { paused: true }));
    await Promise.all([accepted('scene', message => !message.cues.length), controls.click()]);
    assert.ok(await canvas.isVisible(), 'The fixed comment remains exempt');
    await Promise.all([
      accepted('scene', message => message.cues.some(cue => cue.text === 'Native comment' && cue.color === 0xff0000)),
      fixed.click(),
    ]);
    await canvas.waitFor({ state: 'detached' });
    await Promise.all([accepted('clear'), mask.click()]);
    await canvas.waitFor();
    console.log('The packaged WebView2 player selected the native mask, sent timed comments after a seek and restored its canvas.');
    await toggle.click();
    await page.locator('.danmaku-overlay').waitFor({ state: 'detached' });
    await closePanel(page);
    const failure = Promise.withResolvers();
    page.on('pageerror', failure.reject);
    try {
      await Promise.race([failure.promise, (async () => {
        await page.getByRole('button', { name: 'Media library', exact: true }).click();
        await page.getByLabel('Server URL').waitFor();
      })()]);
    } finally {
      page.off('pageerror', failure.reject);
    }
  } else await librarySettings(page, sources).waitFor();
  return page;
}

try {
  await mkdir(dataDirectory, { recursive: true });
  const local = await mkdtemp(join(dataDirectory, 'local-playback-'));
  const localFile = join(local, 'Native fixture.mkv');
  await writeFile(localFile, movie);
  await writeFile(join(local, 'Native fixture.xml'), '<i><d p="0,5,25,16711680">Native comment</d></i>');
  const page = await launch(localFile);
  const network = await page.evaluate(() => window.__TAURI_INTERNALS__.invoke('quality_network'));
  assert.deepEqual(Object.keys(network), ['network']);
  assert.ok(['standard', 'metered', null].includes(network.network));
  await page.getByLabel('Server URL').fill(`http://127.0.0.1:${serverPort}/library`);
  await page.getByLabel('Username').fill('Native tester');
  await page.getByLabel('Password').fill('test-passphrase');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.locator('.card-link').filter({ hasText: title }).click();
  const resume = page.getByRole('button', { name: /Resume playback/i });
  await resume.click();
  const pause = page.getByRole('button', { name: 'Pause', exact: true });
  await pause.click();
  const speed = page.getByRole('button', { name: /^Playback speed / });
  await speed.click();
  await page.getByRole('option', { name: '1.5x', exact: true }).click();
  await untilClock(page, status => status.paused && status.levels?.rate === 1.5);
  await openPanel(page, 'settings');
  const statistics = page.getByRole('switch', { name: 'Playback statistics' });
  const statsBounds = await statistics.boundingBox();
  assert.ok(statsBounds, 'The statistics control has layout bounds');
  await page.mouse.move(statsBounds.x + statsBounds.width / 2, statsBounds.y + statsBounds.height / 2, { steps: 2 });
  await statistics.click();
  await page.getByText(/libmpv.*gpu-next/).waitFor();
  await openPanel(page, 'tracks');
  await page.getByRole('button', { name: /^Subtitle track/ }).click();
  await page.getByRole('option', { name: 'Network captions', exact: true }).click();
  await page.getByRole('button', { name: 'Subtitle track Network captions', exact: true }).waitFor();
  await closePanel(page);
  await page.locator('.native-library-playback').getByRole('button', { name: 'Stop playback', exact: true }).click();
  await resume.waitFor();
  const started = playing.find(entry => entry.path === 'Sessions/Playing');
  const stopped = playing.find(entry => entry.path === 'Sessions/Playing/Stopped');
  assert.ok(started?.body.PositionTicks >= 39_000_000 && started.body.PositionTicks < 100_000_000, JSON.stringify(started));
  assert.equal(stopped?.body.SubtitleStreamIndex, 7);
  assert.ok(requests.some(entry => entry.path === `Videos/${movieId}/stream` && entry.method === 'GET' && entry.range));
  assert.ok(requests.some(entry => entry.path.endsWith('/native-captions.srt')));
  assert.deepEqual(requests.filter(entry => entry.origin), [], 'API and media requests should be native');
  await page.getByRole('button', { name: 'Save offline', exact: true }).click();
  await waitForOfflineProgress(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  canDownload = false;
  await page.getByRole('button', { name: 'Resume download' }).click();
  const denied = page.getByRole('alert').filter({ hasText: 'This account no longer has permission to download this version.' });
  await denied.waitFor();
  assert.equal(transfers, 1);
  canDownload = true;
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await denied.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  const emptyDeadline = Date.now() + 20000;
  while (transfers < 3 && Date.now() < emptyDeadline) await sleep(50);
  assert.equal(transfers, 3);
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await page.getByRole('button', { name: 'Play offline' }).waitFor();
  assert.equal(transfers, 6);
  assert.equal(nextOffset, movie.length);
  await page.getByRole('button', { name: 'Back', exact: true }).click();
  await playNativeMusic(page, music);
  // Reopening must use native storage even with an empty browser origin.
  const session = await page.context().newCDPSession(page);
  await session.send('Storage.clearDataForOrigin', { origin: new URL(page.url()).origin, storageTypes: 'all' });
  await session.detach();
  await stop();
  const database = new DatabaseSync(join(dataDirectory, 'library.sqlite3'), { readOnly: true });
  try {
    assert.equal(database.prepare('SELECT COUNT(*) AS count FROM connection_slot').get().count, 1);
    const raw = database.prepare('SELECT manifest FROM offline_download').get().manifest;
    assert.ok(!raw.includes(token) && !raw.includes('http:'));
    const record = JSON.parse(raw);
    assert.equal(record.item.segments[0].kind, 'intro');
    assert.equal(record.bytes, movie.length);
    assert.equal(record.phase, 'ready');
    assert.deepEqual(await readFile(join(dataDirectory, 'offline-media', record.file)), movie);
  }
  finally { database.close(); }
  const beforeReopen = requests.length;
  const reopened = await launch();
  await restoreNativeMusic(reopened, music);
  await reopened.locator('.card-link').filter({ hasText: title }).waitFor();
  assert.equal(requests.filter(entry => entry.path === 'Users/AuthenticateByName').length, 1);
  const before = requests.length;
  await reopened.getByRole('button', { name: 'Downloads', exact: true }).click();
  await reopened.getByRole('button', { name: 'Play offline' }).click();
  await reopened.getByRole('button', { name: 'Skip intro' }).click();
  await reopened.waitForFunction(() => Number(document.querySelector('input[aria-label="Seek"]')?.value) >= 14);
  await reopened.getByRole('button', { name: 'Stop playback', exact: true }).click();
  await reopened.getByRole('button', { name: 'Remove download' }).click();
  const confirmation = reopened.getByRole('alertdialog', { name: /Remove this offline copy/ });
  await confirmation.getByRole('button', { name: 'Remove download' }).click();
  await reopened.getByText('No downloads for this account.').waitFor();
  await reopened.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Back');
  assert.deepEqual(requests.slice(before).filter(row => row.path.startsWith('Videos/') || row.path.endsWith('/Download')
    || row.path.endsWith('/PlaybackInfo')), []);
  await reopened.getByRole('button', { name: 'Back', exact: true }).click();
  await librarySettings(reopened).click();
  await reopened.getByRole('button', { name: 'Manage server' }).click();
  assert.ok(requests.slice(beforeReopen).some(row => row.path === 'Users/Me'));
  await reopened.getByRole('button', { name: 'Server plugins' }).click();
  await reopened.getByRole('button', { name: 'Native test plugin' }).click();
  await reopened.getByRole('button', { name: 'Native editor' }).click();
  const editor = reopened.frameLocator('iframe[title="Native editor"]');
  try { await editor.locator('input:enabled').waitFor(); }
  catch (error) {
    const frame = reopened.frames().find(frame => frame.url().includes('settings-frame'));
    const state = frame && await frame.evaluate(() => ({
      origin: self.origin, ready: document.readyState, bridge: '__TAURI_INTERNALS__' in self || 'ipc' in self,
      form: !!document.querySelector('form'), editor: 'settingsDocument' in self,
    }));
    throw new Error('Native settings did not open: ' + JSON.stringify(state ?? 'frame missing'), { cause: error });
  }
  assert.deepEqual(await editor.locator('body').evaluate(() => [self.origin, '__TAURI_INTERNALS__' in self]), ['null', false]);
  assert.equal(await editor.getByLabel('Title').inputValue(), 'Native settings');
  await editor.getByLabel('Title').fill('Revised native settings');
  await editor.getByRole('button', { name: 'Submit title' }).click();
  await reopened.getByRole('alertdialog').getByRole('button', { name: 'Apply changes' }).click();
  await reopened.getByText('Changes saved.', { exact: true }).waitFor();
  assert.equal(pluginTitle, 'Revised native settings');
  await checkBrowsingHeaders(reopened);
  console.log('The Tauri library restored its SQLite account, played a ranged Matroska stream and reported its selected server subtitle.');
  await stop();
  await checkNetworkDeadline(await launch());
  await stop();
  await checkWindowRelease();
  const reports = playing.length;
  await playNativePages(await launch(), local, async () => { await stop(); return launch(undefined, 2); });
  assert.equal(playing.length, reports, 'Playing a video page must not report to the connected library');
  assert.equal(requests.some(entry => entry.path === 'unexpected-address-search'), false);
} finally {
  await stop();
  api.closeAllConnections();
  await new Promise(resolve => api.close(resolve));
}
