import { libraryCard, librarySettings } from './library-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { matroskaElementHeader, parseMatroskaCues, parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { dvdPalette, presentationGraphics } from '../subtitles/bitmap-fixture.mjs';
import { compareEmbeddedPair } from './embedded-pair.mjs';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { chooseTrack, outputTone, openPanel, closePanel, toggleStats, videoBack } from './playback-controls.mjs';

for (const provider of ['MediaManager', 'Jellyfin', 'Emby']) test(provider + ' plays filtered Clusters, seeks and replaces retained audio', { timeout: 90000 }, async t => {
  const external = provider !== 'MediaManager';
  const proxyRoot = process.env.MEDIAMANAGER_PROXY_ROOT ?? '.test-input/proxy';
  const { stripMatroskaClusterBuffer } = await import(pathToFileURL(resolve(
    process.env.MM_PROXY_TEST_SOURCE ?? join(proxyRoot, 'src/ebml-strip.mjs'),
  )).href);
  const work = await mkdtemp(join(tmpdir(), 'mm-cluster-playback-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const media = join(work, 'multi-audio.mkv');
  const graphics = join(work, 'graphics.sup');
  await writeFile(graphics, presentationGraphics({ cycles: 3 }));
  const frame = join(work, 'frame.sup');
  await writeFile(frame, presentationGraphics({ cycles: 3, x: 60, y: 112, frame: true }));
  const dvd = join(work, 'disc.mks');
  execFileSync('ffmpeg', ['-v', 'error', '-fix_sub_duration', '-i', graphics, '-map', '0:s:0', '-c:s', 'dvdsub',
    '-palette', dvdPalette, '-f', 'matroska', dvd]);
  const styled = join(work, 'styled.ass'), padding = join(work, 'padding.bin');
  const fontPath = process.env.TTC_FIXTURE ?? '.test-input/caption.ttc';
  const font = await readFile(fontPath);
  // Place the subset outside the cached MKV prefix so selection needs a real raw range.
  await writeFile(padding, Buffer.alloc(70 * 1024));
  await writeFile(styled, [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 128', 'PlayResY: 72', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Fixture,Caption Fixture,18,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,-1,-1,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    ...Array.from({ length: 24 }, (_, i) =>
      `Dialogue: 0,0:00:${String(i).padStart(2, '0')}.00,0:00:${String(i + 1).padStart(2, '0')}.00,Fixture,,0,0,0,,AAAAA`), '',
  ].join('\n'));
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000',
    '-f', 'srt', '-i', 'pipe:0', '-i', styled, '-i', graphics, '-i', dvd, '-i', frame, '-t', '24',
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0', '-map', '3:s:0', '-map', '4:s:0', '-map', '5:s:0', '-map', '4:s:0', '-map', '6:s:0',
    '-map', '7:s:0', '-c:v', 'libx264', '-g', '8', '-profile:v', 'baseline', '-c:a', 'pcm_s16le', '-c:s', 'copy', '-metadata:s:s:0', 'title=Dialogue',
    '-metadata:s:s:1', 'title=Styled', '-metadata:s:s:2', 'title=Graphics', '-metadata:s:s:3', 'title=Second script',
    '-metadata:s:s:4', 'title=Disc captions', '-metadata:s:s:5', 'title=Hollow frame',
    '-attach', padding, '-metadata:s:t:0', 'mimetype=application/octet-stream',
    '-attach', fontPath, '-metadata:s:t:1', 'mimetype=font/collection',
    '-metadata:s:a:0', 'title=Main soundtrack', '-metadata:s:a:1', 'title=Commentary soundtrack', media],
    { input: '1\n00:00:00,000 --> 00:00:10,000\nOpening line\n\n2\n00:00:10,000 --> 00:00:16,000\nMiddle line\n\n3\n00:00:16,000 --> 00:00:24,000\nClosing line\n' });
  const bytes = await readFile(media);
  const fontOffset = bytes.indexOf(font);
  assert.ok(fontOffset > 65536);
  const fontRange = 'bytes=' + fontOffset + '-' + (fontOffset + font.length - 1);
  const fontReads = [];
  // Change only the size VINT, keeping the FFmpeg cue addresses, frames and subtitles intact.
  const header = parseMatroskaHeaderIndex(bytes);
  const offsets = [...new Set(parseMatroskaCues(header.cuesInline, header.segmentDataOffset).map(cue => cue.clusterOffset))].sort((a, b) => a - b);
  const unknownStart = offsets.find((start, index) => {
    const cluster = matroskaElementHeader(bytes.subarray(start));
    return start + cluster.headerLength + cluster.payloadLength === offsets[index + 1];
  });
  assert.ok(unknownStart > 0);
  const width = matroskaElementHeader(bytes.subarray(unknownStart)).headerLength - 4;
  bytes.fill(255, unknownStart + 4, unknownStart + 4 + width);
  bytes[unknownStart + 4] = 255 >>> (width - 1);
  const user = 'a'.repeat(32), id = 'b'.repeat(32), token = 'c'.repeat(32);
  const movie = { Id: id, Type: 'Movie', Name: 'Filtered Original', RunTimeTicks: 240_000_000 };
  const reads = [], reports = [];
  let playbackDecisions = 0;
  let denyPlayback = provider === 'Emby';
  let forbidden = false;
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  let windowMode = 'Disabled';
  const policy = () => ({ Mode: windowMode, ...windowMode === 'External' && { ProxyUrl: new URL(restrictedLocation).origin } });
  const pushPolicy = async mode => {
    const updated = once(server, 'policy-read', { signal: t.signal });
    windowMode = mode;
    for (const socket of sockets.clients) socket.send(JSON.stringify({ MessageType: 'MatroskaProxyChanged', Data: policy() }));
    assert.deepEqual(await updated, [mode]);
  };
  const builtInRoutes = new Set();
  const sockets = new WebSocketServer({ noServer: true });
  server.on('upgrade', (request, socket, head) => {
    const url = new URL(request.url, 'http://localhost');
    if (external || url.pathname !== '/media/socket' || url.searchParams.get('ApiKey') !== token
      || url.searchParams.get('matroskaWindows') !== '1') return socket.destroy();
    sockets.handleUpgrade(request, socket, head, client => {
      client.send(JSON.stringify({ MessageType: 'MatroskaProxyChanged', Data: policy() }));
    });
  });
  t.after(() => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
  });
  let proxy, proxyBase, proxyEnv;
  let restrictedLocation;
  const deliveryProbes = [], denied = [], preflights = [];
  let issuerRequests = 0, streamRequests = 0;
  const profileChecks = [], tickets = new Set();
  const app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', async (request, response) => {
    const url = new URL(request.url, 'http://localhost');
    const path = url.pathname.replace(/^\/media\/emby\//, '/media/');
    if (!path.startsWith('/media/')) return app(request, response);
    if (path === '/media/mediamanager-proxy/tickets' && proxy) {
      issuerRequests++;
      return proxy.emit('request', request, response);
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/media/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
    if (path === '/media/Users/AuthenticateByName') return json(200, { User: { Id: user, Name: 'Viewer' }, AccessToken: token });
    if (!external && path === '/media/Playback/MatroskaProxy' && request.headers.authorization?.includes(token)) {
      const result = json(200, policy());
      server.emit('policy-read', windowMode);
      return result;
    }
    const tokenHeader = request.headers['x-emby-token'] === token;
    if (path === '/media/Users/Me' && tokenHeader) return json(200, { Id: user, Policy: { EnableMediaPlayback: true } });
    const streamKey = provider === 'Emby' ? 'api_key' : 'ApiKey';
    if (path === '/media/Videos/' + id + '/stream' && (tokenHeader || url.searchParams.get(streamKey) === token)) {
      if (windowMode === 'BuiltIn') builtInRoutes.add(url.searchParams.get('streamDelivery'));
      if (restrictedLocation && request.method === 'HEAD') {
        const mode = url.searchParams.get('streamDelivery');
        deliveryProbes.push(mode);
        if (mode === 'auto' || mode === 'proxy') return response.writeHead(302, { Location: restrictedLocation }).end();
      }
      const filtered = /^(\d+)-(\d+)$/u.exec(url.searchParams.get('mkvWindow') ?? '');
      const range = /^bytes=(\d+)-(\d*)$/u.exec(request.headers.range ?? '');
      const start = Number(filtered?.[1] ?? range?.[1] ?? 0);
      const end = Math.min(Number(filtered?.[2] ?? (range?.[2] || bytes.length - 1)), bytes.length - 1);
      const extent = 'bytes ' + start + '-' + end + '/' + bytes.length;
      const type = 'video/x-matroska';
      if (filtered) {
        if (windowMode === 'Disabled') return response.writeHead(409).end();
        const keep = url.searchParams.get('mkvTracks');
        const sparse = url.searchParams.get('mkvLayout') === 'sparse';
        const output = stripMatroskaClusterBuffer(bytes.subarray(start, end + 1), keep.split(',').map(Number), { preserveOffsets: sparse }).output;
        reads.push({ keep, start, end, sparse, size: output.length });
        if (sparse) response.setHeader('X-Stream-Window-Layout', 'sparse');
        return response.writeHead(200, { 'Content-Type': type, 'X-Stream-Strip-Mode': 'server', 'X-Stream-Window-Range': extent,
          'X-Stream-Source-ETag': '"mkv-fixture"', 'X-Stream-Raw-Bytes': String(end - start + 1),
          'X-Stream-Keep-Tracks': keep, 'Content-Length': output.length }).end(output);
      }
      if (range) response.setHeader('Content-Range', extent);
      return response.writeHead(range ? 206 : 200, { 'Content-Type': type, 'Accept-Ranges': 'bytes', ETag: '"mkv-fixture"',
        'X-Stream-Strip-Mode': 'server', 'Content-Length': end + 1 - start })
        .end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    if (!tokenHeader && !request.headers.authorization?.includes('Token="' + token + '"')) return json(401, {});
    if (path === '/media/Users/' + user + '/Items') return json(200, { Items: [movie], TotalRecordCount: 1 });
    if (path === '/media/Users/' + user + '/Items/' + id) return json(200, movie);
    if (path === '/media/Items/' + id + '/PlaybackInfo') {
      if (forbidden) return json(403, { Message: 'private upstream reason' });
      if (denyPlayback) return json(200, { ErrorCode: 'PlanLimitExceeded', MediaSources: [] });
      return json(200, { PlaySessionId: (++playbackDecisions).toString().padStart(32, 'f'),
        MediaSources: [{ Id: id, Container: 'mkv', DefaultAudioStreamIndex: 1, SupportsDirectPlay: true, MediaStreams: [
          { Type: 'Video', Index: 0, Codec: 'h264' },
          { Type: 'Audio', Index: 1, Codec: 'pcm_s16le', Title: 'Main soundtrack', IsDefault: true },
          { Type: 'Audio', Index: 2, Codec: 'pcm_s16le', Title: 'Commentary soundtrack' },
          { Type: 'Subtitle', Index: 3, Codec: 'subrip', Title: 'Dialogue' },
          { Type: 'Subtitle', Index: 4, Codec: 'ass', Title: 'Styled' },
          { Type: 'Subtitle', Index: 5, Codec: 'pgssub', Title: 'Graphics' },
          { Type: 'Subtitle', Index: 6, Codec: 'ass', Title: 'Second script' },
          { Type: 'Subtitle', Index: 7, Codec: 'dvdsub', Title: 'Disc captions' },
          { Type: 'Subtitle', Index: 8, Codec: 'pgssub', Title: 'Hollow frame' },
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
  const page = await browser.newPage({ locale: 'en-US' });
  let probes = 0;
  page.on('request', request => {
    if (request.method() === 'HEAD' && new URL(request.url()).pathname.endsWith('/Videos/' + id + '/stream')) probes++;
    if (request.headers().range === fontRange) {
      const url = new URL(request.url());
      fontReads.push([url.origin, request.headers()['if-range'], url.searchParams.has('window')]);
    }
  });
  const errors = new Set();
  const externalReads = [];
  page.on('request', request => {
    const path = new URL(request.url()).pathname;
    if (/\/(?:Subtitles|Attachments)\//i.test(path)) externalReads.push(path);
  });
  page.on('console', message => {
    const text = message.text().split('?')[0];
    if (message.type() === 'error' && !errors.has(text) && errors.size < 8) { errors.add(text); t.diagnostic(text); }
  });
  page.on('pageerror', error => t.diagnostic(error.stack));
  const origin = 'http://127.0.0.1:' + server.address().port;
  if (external) {
    const { createNodeProxyServer } = await import(pathToFileURL(resolve(proxyRoot, 'src/node-server.mjs')).href);
    const source = origin + (provider === 'Emby' ? '/media/emby/' : '/media/');
    proxyEnv = { PROXY_SIGNING_SECRET: randomUUID(), PROXY_SEALING_SECRET: randomUUID(), ALLOW_PRIVATE_UPSTREAM: true,
      CLIENT_PROXY_PROFILES: JSON.stringify([{ source, userId: user, revision: randomUUID() }]), ALLOWED_ORIGINS: origin,
      upstreamFetch(input, init) {
        const url = new URL(input);
        assert.equal(url.origin, origin);
        if (url.pathname.endsWith('/PlaybackInfo')) {
          assert.equal(url.searchParams.get('EnableTranscoding'), 'false');
          profileChecks.push(JSON.parse(init.body).DeviceProfile.DirectPlayProfiles);
        }
        return fetch(input, init);
      } };
    proxy = createNodeProxyServer({ env: proxyEnv });
    proxy.prependListener('request', (req, res) => {
      const url = new URL(req.url, origin);
      if (url.pathname !== '/stream') return;
      if (req.method === 'OPTIONS') {
        res.once('finish', () => preflights.push({ status: res.statusCode, method: req.headers['access-control-request-method'],
          requested: req.headers['access-control-request-headers'], allowed: res.getHeader('Access-Control-Allow-Headers'),
          origin: res.getHeader('Access-Control-Allow-Origin') }));
        return;
      }
      streamRequests++;
      assert.equal(req.headers.origin, origin);
      assert.ok(!req.headers.authorization && !req.headers['x-emby-token'] && !req.headers.cookie);
      const ticket = url.searchParams.get('ticket');
      assert.ok(ticket && !Buffer.from(ticket.split('.')[0], 'base64url').toString().includes(token));
      tickets.add(ticket);
      const window = url.searchParams.get('window');
      if (!window) return;
      const [start, end] = window.split('-').map(Number);
      let size = 0;
      const write = res.write;
      res.write = function(chunk, ...rest) { size += chunk.length; return write.call(this, chunk, ...rest); };
      res.on('finish', () => reads.push({ keep: url.searchParams.get('keepTracks'), start, end, size,
        sparse: url.searchParams.get('layout') === 'sparse' && res.getHeader('X-Stream-Window-Layout') === 'sparse' }));
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    proxyBase = proxyEnv.CLIENT_PROXY_PUBLIC_URL = 'http://127.0.0.1:' + proxy.address().port;
    t.after(() => { proxy.closeAllConnections(); return new Promise(resolve => proxy.close(resolve)); });
  }
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  if (external) {
    await page.getByRole('button', { name: /^Source plugin/ }).click();
    await page.getByRole('option', { name: provider + ' Server', exact: true }).click();
    await page.locator('.login-options summary').click();
    const consent = page.getByRole('switch', { name: /operator-approved MKV proxy/ });
    assert.equal(await consent.getAttribute('aria-checked'), 'false');
    await consent.click();
    await page.getByLabel('Proxy stream base URL').fill(proxyBase);
  }
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  const initialPolicy = external ? undefined : once(server, 'policy-read', { signal: t.signal });
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, movie.Name).click();
  if (initialPolicy) {
    assert.deepEqual(await initialPolicy, ['Disabled']);
    await pushPolicy('BuiltIn');
    assert.equal(probes, 0);
  }
  if (denyPlayback) {
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'The server reported a playback limit.' }).waitFor();
    assert.deepEqual([issuerRequests, streamRequests, reports.length], [0, 0, 0]);
    denyPlayback = false;
    forbidden = true;
    const retry = page.getByRole('button', { name: 'Retry', exact: true });
    await retry.waitFor();
    assert.ok(await retry.evaluate(node => node === document.activeElement && node.offsetHeight >= 44));
    assert.equal(await page.locator('.detail-playing .stage:visible, .detail-playing .play-disc').count(), 0);
    await retry.press('Enter');
    await page.getByRole('alert').filter({ hasText: 'This account does not have access.' }).waitFor();
    await page.getByRole('button', { name: 'Diagnostic details' }).click();
    const details = page.locator('.mm-player-error-diag');
    await details.getByText('forbidden', { exact: true }).waitFor();
    assert.ok(!(await details.innerText()).includes(token));
    assert.equal(await page.getByRole('button', { name: 'Try server transcode' }).count(), 0);
    assert.equal(await page.getByText('private upstream reason').count(), 0);
    assert.deepEqual([issuerRequests, streamRequests, reports.length], [0, 0, 0]);
    forbidden = false;
    await retry.click();
  } else {
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
  }
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  assert.equal(await page.locator('.mm-player-error-card').count(), 0);
  await outputTone(page, 480);
  // Keep the first presentation timestamp while the font and two independent
  // renderers are starting. Slower runners must still observe the first cue.
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
  assert.ok(reads.some(entry => entry.sparse && entry.keep === '1,2,4,5,6,7,8,9' && entry.size < (entry.end + 1 - entry.start) * 0.6));
  assert.ok(reads.some(entry => entry.sparse && entry.start === unknownStart && entry.size > 0));
  await openPanel(page, 'tracks');
  assert.deepEqual(fontReads, []);
  await chooseTrack(page.getByRole('group', { name: 'Subtitles' }), 'Styled');
  await page.waitForFunction(() => document.querySelector('canvas.JASSUB') &&
    [...document.fonts].some(face => face.family.includes('Caption') && face.weight === '700' && face.status === 'loaded'),
    undefined, { timeout: 8500 });
  const subtitleControls = page.getByRole('group', { name: 'Subtitles' });
  async function rememberPlayers() {
    await page.evaluate(() => {
      window.videoEngines = new WeakSet(AVPlayer.Instances);
      window.engineCount = AVPlayer.Instances.length;
    });
  }
  async function verifyPair(path, primary, secondary, inside = false) {
    await compareEmbeddedPair(t, page, path, [primary, secondary], inside);
    assert.ok(await page.evaluate(() => window.engineCount > 0 && AVPlayer.Instances.length === window.engineCount
      && AVPlayer.Instances.every(player => window.videoEngines.has(player))), 'Track changes must reuse the audio and video players');
    assert.deepEqual(externalReads, []);
  }
  await rememberPlayers();
  if (!external) {
    await chooseTrack(subtitleControls, 'Hollow frame', /^Secondary subtitles/);
    await verifyPair('filtered', 'ASS', 'PGS', true);
  }
  // Both active ASS canvases come from the same authorized attachment range.
  // Switching only the second slot must keep the original renderer and clock.
  await chooseTrack(subtitleControls, 'Second script', /^Secondary subtitles/);
  await page.waitForFunction(() => {
    const canvases = [...document.querySelectorAll('canvas.JASSUB[data-subtitle-slot]')];
    if (canvases.length !== 2) return false;
    const offsets = canvases.map(node => parseFloat(node.style.translate.split(' ')[1] ?? '0'));
    if (!(Math.abs(offsets[0] - offsets[1]) > 1)) return false;
    window.firstSubCanvas = document.querySelector('canvas.JASSUB[data-subtitle-slot="0"]');
    return true;
  });
  if (!external) await verifyPair('filtered', 'ASS', 'ASS');
  await chooseTrack(subtitleControls, 'Graphics', /^Secondary subtitles/);
  await page.waitForFunction(() => {
    const graphic = document.querySelector('.bitmap-subtitles canvas[data-subtitle-slot="1"]');
    return graphic && !graphic.hidden && graphic.getContext('2d').getImageData(5, 5, 1, 1).data[3] > 220;
  }, undefined, { timeout: 12500 });
  assert.equal(await page.evaluate(() => window.firstSubCanvas === document.querySelector('canvas.JASSUB[data-subtitle-slot="0"]')), true);
  assert.equal(await page.locator('.surface video').count(), 1);
  if (!external) {
    await verifyPair('filtered', 'ASS', 'PGS');
    await chooseTrack(subtitleControls, 'Disc captions', /^Secondary subtitles/);
    await chooseTrack(subtitleControls, 'Graphics');
    await verifyPair('filtered', 'PGS', 'VobSub');
    await chooseTrack(subtitleControls, 'Styled');
  }
  await chooseTrack(subtitleControls, 'Off', /^Secondary subtitles/);
  await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
  assert.deepEqual(fontReads, [[external ? proxyBase : origin, '"mkv-fixture"', false]]);
  await chooseTrack(page.getByRole('group', { name: 'Subtitles' }), 'Dialogue');
  await page.locator('canvas.JASSUB').waitFor({ state: 'detached' });
  await closePanel(page);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  const caption = text => page.locator('.ASS-dialogue').filter({ hasText: text }).first().waitFor({ timeout: 5000 });
  await caption('Opening line');
  const seek = page.getByRole('slider', { name: 'Seek', exact: true });
  await page.evaluate(() => {
    const video = document.querySelector('.surface video');
    window.clusterEvents = [];
    for (const event of ['seeking', 'seeked', 'waiting', 'playing', 'pause', 'ended', 'error', 'timeupdate']) {
      video.addEventListener(event, () => {
        const attempt = window.clusterSeek;
        if (event !== 'timeupdate') {
          window.clusterEvents.push([event, video.currentTime, video.readyState, video.paused, video.error?.code]);
          if (window.clusterEvents.length > 32) window.clusterEvents.shift();
        }
        if (!attempt?.released) return;
        // Observe an actual seek and the resumption of decoded playback even if the runner
        // does not get a chance to poll the page until the playhead has moved on.
        if (event === 'seeked') attempt.seeked = true;
        if (attempt.seeked && !video.seeking && !video.paused && video.readyState >= 2
          && Math.abs(video.currentTime - attempt.target) < 1.5) attempt.resumed ??= video.currentTime;
      });
    }
  });
  async function reportSeek(error) {
    t.diagnostic(JSON.stringify({ ...await page.evaluate(() => ({
      events: window.clusterEvents, attempt: window.clusterSeek,
    })), slider: await seek.evaluateAll(elements => elements.map(input => [input.value, input.max])),
      reads: reads.slice(-6),
      buffered: await page.locator('.surface video').evaluateAll(videos => videos.map(v => ({
        time: v.currentTime, ready: v.readyState, ranges: Array.from({ length: v.buffered.length },
          (_, i) => [v.buffered.start(i), v.buffered.end(i)]) }))),
      alerts: await page.getByRole('alert').allTextContents() }));
    throw error;
  }
  for (const target of [12, 6, 18, 6, 12, 6, 18, 6]) {
    const bounds = await seek.boundingBox();
    await seek.evaluate((slider, target) => {
      window.clusterSeek = { target };
      slider.addEventListener('pointerup', event => {
        const bounds = slider.getBoundingClientRect();
        const releaseTime = (event.clientX - bounds.left) * Number(slider.max) / bounds.width;
        window.clusterSeek.released = Math.abs(releaseTime - target) < 0.1;
      }, { capture: true, once: true });
    }, target);
    await seek.click({ position: { x: bounds.width * target / 24, y: bounds.height / 2 } }).catch(reportSeek);
    await page.waitForFunction(() => Number.isFinite(window.clusterSeek.resumed),
      undefined, { polling: 50, timeout: 12000 }).catch(reportSeek);
    await caption(target === 6 ? 'Opening line' : target === 12 ? 'Middle line' : 'Closing line').catch(reportSeek);
  }
  if (!external) {
    // Both redirected probes are denied by an independently configured
    // relay. The new soundtrack still needs windows from the library server.
    const { createNodeProxyServer } = await import(pathToFileURL(resolve(proxyRoot, 'src/node-server.mjs')).href);
    const { buildSignedProxyUrl } = await import(pathToFileURL(resolve(proxyRoot, 'src/crypto-ticket.mjs')).href);
    const signingSecret = randomUUID();
    const restricted = createNodeProxyServer({ env: { PROXY_SIGNING_SECRET: signingSecret,
      ALLOW_PRIVATE_UPSTREAM: true, ALLOWED_ORIGINS: 'https://other.invalid' } });
    restricted.prependListener('request', (req, res) => {
      if (req.method === 'HEAD') res.once('finish', () => denied.push([res.statusCode, res.hasHeader('Access-Control-Allow-Origin')]));
    });
    restricted.listen(0, '127.0.0.1');
    await once(restricted, 'listening');
    t.after(() => { restricted.closeAllConnections(); return new Promise(resolve => restricted.close(resolve)); });
    restrictedLocation = await buildSignedProxyUrl({ proxyBaseUrl: 'http://127.0.0.1:' + restricted.address().port,
      upstreamUrl: origin + '/storage/movie.mkv', sealUpstreamUrl: true, signingSecret, mode: 'redirect-proxy' });
    assert.deepEqual([...builtInRoutes], ['server']);
    await pushPolicy('External');
  }
  await openPanel(page, 'tracks');
  await chooseTrack(page.getByRole('group', { name: 'Audio tracks' }), 'Commentary soundtrack');
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor({ timeout: 15000 }).catch(async error => {
    t.diagnostic(JSON.stringify({ playbackDecisions, hits: [...new Set(reads.map(read => read.keep))],
      reports: reports.map(({ path, body }) => [path, body.PositionTicks, body.IsPaused, body.AudioStreamIndex]),
      playback: await page.locator('.surface video').evaluateAll(videos => videos.map(v => [v.currentTime, v.paused, v.ended, v.error?.code])),
      alerts: await page.getByRole('alert').allTextContents() }));
    throw error;
  });
  const stoppedAt = reports.find(report => report.path.endsWith('/Stopped'))?.body.PositionTicks / 10_000_000;
  assert.ok(Number.isFinite(stoppedAt) && stoppedAt > 0);
  await page.waitForFunction(position => {
    const video = document.querySelector('.surface video');
    return video && !video.seeking && video.currentTime >= position - 0.3 && video.currentTime < position + 2;
  }, stoppedAt);
  async function returnToDetails(stage) {
    try {
      await videoBack(page).click();
      await page.locator('button.start:enabled').waitFor();
      assert.deepEqual(await page.evaluate(() => ({
        decoders: AVPlayer.Instances.length, captions: document.querySelectorAll('canvas.JASSUB').length,
        fonts: [...document.fonts].filter(face => face.family.includes('Caption')).length,
      })), { decoders: 0, captions: 0, fonts: 0 });
    } catch (error) {
      const state = await page.evaluate(() => ({
        active: !!document.querySelector('.detail-playing'), busy: !!document.querySelector('.stage[aria-busy=true]'),
        start: [...document.querySelectorAll('button.start')].map(button => [button.disabled, !!button.getClientRects().length]),
        decoders: window.AVPlayer?.Instances.map(player => player.getStatus?.()),
        video: [...document.querySelectorAll('.surface video')].map(el => [el.readyState, el.paused, el.ended]),
        captions: document.querySelectorAll('canvas.JASSUB').length,
        alerts: document.querySelectorAll('[role=alert]').length,
      })).catch(() => undefined);
      t.diagnostic(JSON.stringify({ stage, state, workers: page.workers().length,
        stopped: reports.filter(report => report.path.endsWith('/Stopped')).length }));
      throw error;
    }
  }
  await outputTone(page, 960);
  // The replacement demuxer can reach EOF while restoring the first cue.
  // Check its actual output before stopping, even if the media clock has advanced.
  await page.waitForFunction(() => {
    const time = document.querySelector('.surface video')?.currentTime;
    if (time === undefined) return false;
    const expected = time < 10 ? 'Opening line' : time < 16 ? 'Middle line' : 'Closing line';
    return [...document.querySelectorAll('.ASS-dialogue')].some(line => line.textContent.includes(expected));
  }, undefined, { timeout: 5000 }).catch(reportSeek);
  assert.ok(reads.some(entry => entry.sparse && entry.keep === '1,3,4,5,6,7,8,9'));
  assert.equal(playbackDecisions - profileChecks.length, 2, JSON.stringify({ issuerRequests, profileChecks: profileChecks.length,
    reports: reports.map(({ path, body }) => [path, body.PlaySessionId, body.AudioStreamIndex]) }));
  await toggleStats(page);
  const metric = page.locator('.playback-stats dt').filter({ hasText: 'Bytes saved by track stripping' }).locator('+ dd');
  await metric.waitFor();
  assert.ok(Number(await metric.textContent()) > 0);
  if (external) {
    assert.equal(await page.locator('.playback-stats dt').filter({ hasText: 'Stream delivery' }).locator('+ dd').textContent(), 'External proxy · client-proxy');
    assert.equal(tickets.size, 2);
    assert.equal(profileChecks.length, 2);
    assert.ok(preflights.some(row => row.status === 204 && row.origin === origin && row.method === 'GET'
      && /\bif-range\b/iu.test(row.requested) && /\bif-range\b/iu.test(row.allowed)));
  } else {
    assert.deepEqual(deliveryProbes, ['auto', 'proxy', 'server']);
    assert.deepEqual(denied, [[403, false], [403, false]]);
    assert.equal(await page.locator('.playback-stats dt').filter({ hasText: 'Stream delivery' }).locator('+ dd').textContent(), 'Stream through server · server');
  }
  await toggleStats(page);
  await returnToDetails('filtered commentary');
  assert.deepEqual(reports.filter(report => report.path.endsWith('/Stopped')).map(report => report.body.AudioStreamIndex), [1, 2]);
  if (external) {
    const previousReads = streamRequests;
    proxyEnv.CLIENT_PROXY_PROFILES = '[]';
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    await outputTone(page, 480);
    await toggleStats(page);
    assert.equal(await page.locator('.playback-stats dt').filter({ hasText: 'Stream fallback' }).locator('+ dd').textContent(), 'External proxy authorization unavailable');
    assert.equal(await page.locator('.playback-stats dt').filter({ hasText: 'Stream delivery' }).locator('+ dd').textContent(), 'Stream through server · server');
    assert.equal(issuerRequests, 3);
    assert.equal(streamRequests, previousReads);
    await toggleStats(page);
    await returnToDetails('external proxy fallback');
    await page.locator('.detail-back').click();
    const sources = librarySettings(page, 1);
    await sources.click();
    await page.getByText('Web MKV proxy', { exact: true }).click();
    await page.getByRole('button', { name: 'Turn off proxy' }).click();
    await page.getByRole('button', { name: 'Enable for this account' }).waitFor();
    await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Back', exact: true }).click();
    await libraryCard(page, movie.Name).click();
    fontReads.length = 0;
    probes = 0;
    // Cover a successful hybrid start as well as a real software decoder
    // reopening the same direct file after its MSE surface fails.
    if (provider === 'Emby') await page.evaluate(() => {
      const play = AVPlayer.prototype.play;
      AVPlayer.prototype.play = function (options) {
        if (options?.preferMSE && !options.audio) {
          AVPlayer.prototype.play = play;
          window.failedHybrid = true;
          throw Error('Simulated native surface initialization failure');
        }
        return play.call(this, options);
      };
    });
    await page.getByRole('button', { name: 'Start playback', exact: true }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
    if (provider === 'Emby') await page.waitForFunction(() => window.failedHybrid && AVPlayer.Instances.length === 1 &&
      !AVPlayer.Instances[0].isMSE() && Number(AVPlayer.Instances[0].getStats().videoFrameRenderCount) > 0);
    await outputTone(page, 480);
    assert.equal(probes, 1, 'Every decoder must use the direct session opened by the first size probe');
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    const path = provider === 'Emby' ? 'software' : 'MSE';
    assert.equal(await page.evaluate(() => AVPlayer.Instances.some(player => player.isMSE())), path === 'MSE');
    await rememberPlayers();
    // The direct reader already loaded the attached face on its way to
    // the first frame. Selecting ASS must use those same original bytes.
    await openPanel(page, 'tracks');
    await chooseTrack(page.getByRole('group', { name: 'Subtitles' }), 'Styled');
    await page.waitForFunction(() => document.querySelector('canvas.JASSUB') &&
      [...document.fonts].some(face => face.family.includes('Caption') && face.weight === '700' && face.status === 'loaded'),
      undefined, { timeout: 8500 });
    await chooseTrack(subtitleControls, 'Hollow frame', /^Secondary subtitles/);
    await verifyPair(path, 'ASS', 'PGS', true);
    await chooseTrack(subtitleControls, 'Second script', /^Secondary subtitles/);
    await verifyPair(path, 'ASS', 'ASS');
    await chooseTrack(subtitleControls, 'Graphics', /^Secondary subtitles/);
    await verifyPair(path, 'ASS', 'PGS');
    await chooseTrack(subtitleControls, 'Disc captions', /^Secondary subtitles/);
    await chooseTrack(subtitleControls, 'Graphics');
    await verifyPair(path, 'PGS', 'VobSub');
    await chooseTrack(subtitleControls, 'Off', /^Secondary subtitles/);
    await chooseTrack(subtitleControls, 'Styled');
    assert.deepEqual(fontReads, []);
    await closePanel(page);
    assert.equal(issuerRequests, 3);
    assert.equal(profileChecks.length, 2);
    assert.equal(streamRequests, previousReads);
    await returnToDetails('direct styled subtitles');
  }
});
