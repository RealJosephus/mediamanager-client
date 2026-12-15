import { openPanel, closePanel } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

for (const renewal of [false, true]) test(renewal
  ? 'a source can rotate short-lived URLs without losing the paused clock, captions or playback identity'
  : 'the Quest library negotiates once, reports the immersive clock and restores the selected stream', async t => {
  const server = await createPlayerServer(process.env.QUEST_PLAYER_DIST);
  if (renewal) {
    // Give the packaged source a short-lived URL using the standard source
    // callbacks. The library worker and native stage use their normal ports.
    const serve = server.listeners('request')[0];
    server.off('request', serve);
    server.on('request', (req, res) => {
      if (!/^\/assets\/provider-[a-f0-9]{64}\.js$/.test(req.url)) return serve(req, res);
      const original = JSON.stringify(req.url + '?original');
      res.writeHead(200, { 'Content-Type': 'text/javascript', 'Cache-Control': 'no-store' }).end(`
        import * as original from ${original};
        export * from ${original};
        export async function connectSource(...args) {
          const session = await original.connectSource(...args);
          let stream;
          return { ...session,
            async prepare(...args) {
              stream = await session.prepare(...args);
              return { ...stream, expiresAtMs: Date.now() + 8000 };
            },
            async refreshStream(id) {
              if (id !== stream.id) throw Error('Wrong source session');
              const url = new URL(stream.url);
              url.searchParams.set('lease', 'second');
              return { ...stream, url: url.href, expiresAtMs: Date.now() + 60000 };
            }
          };
        }`);
    });
  }
  server.on('upgrade', (_req, socket) => socket.destroy());
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  await page.addInitScript(() => {
    const user = 'a'.repeat(32), movie = 'b'.repeat(32), session = 'd'.repeat(32);
    const token = 'library-fixture-key', item = { Id: movie, Name: 'Gallery', Type: 'Movie', RunTimeTicks: 600_000_000 };
    const limits = { maxWidth: 8192, maxHeight: 8192, maxFrameRate: 60, maxBitDepth: 10, videoCodecs: ['hevc', 'av1', 'vp9', 'h264'] };
    const idle = () => ({ title: null, paused: true, ended: false, time: 0, duration: 0, videoLimits: limits });
    const fixture = window.fixture = { grants: [], entries: [], profiles: [], reports: [], captions: [], orphanStops: 0,
      state: { ...idle(), title: 'Previous owner', immersiveActive: true, libraryMovieActive: true }, mode: 'stereo' };
    const slots = new Map(), kv = new Map(), linked = new Set();
    let activeSlot, revision = 0, externalId = 0;
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'library_storage') {
        const r = args.request, key = JSON.stringify([r.pluginId, r.slotId, r.key]);
        switch (r.operation) {
          case 'readPreference': return kv.get('preference.' + r.name) ?? null;
          case 'writePreference': kv.set('preference.' + r.name, r.value); return;
          case 'activeSlot': return activeSlot;
          case 'setActiveSlot': activeSlot = r.slotId; return;
          case 'listSlots': return Array.from(slots.values());
          case 'upsertSlot': slots.set(r.slot.slotId, r.slot); return;
          case 'confirmConnection': {
            const saved = slots.get(r.slotId);
            if (!saved?.enabled || ['pluginId', 'serverId', 'userId', 'deviceId', 'address', 'playable', 'isApiKeyAdmin']
              .some(field => saved[field] !== r[field])) return false;
            if (r.capabilities) saved.capabilities = r.capabilities;
            return true;
          }
          case 'linkPlaybackPlugin':
            if (!slots.get(r.slotId)?.enabled) return false;
            linked.add(JSON.stringify([r.slotId, r.pluginId]));
            return true;
          case 'set':
            if (!r.requireConnection || slots.get(r.slotId)?.pluginId === r.pluginId ||
                slots.get(r.slotId)?.enabled && linked.has(JSON.stringify([r.slotId, r.pluginId]))) kv.set(key, r.value);
            return;
          case 'get': return kv.get(key);
          case 'getWatchProgress': return null;
          default: return [];
        }
      }
      if (method === 'library_http') {
        const r = args.request, url = new URL(r.url), path = url.pathname.slice('/media/'.length);
        if (url.origin !== location.origin || !url.pathname.startsWith('/media/')) throw Error('Unowned request');
        const reply = (data, status = 200) => ({ status, body: JSON.stringify(data), headers: [], redirected: false });
        if (path === 'System/Info/Public') return reply({ ProductName: 'MediaManager' });
        if (path === 'Users/AuthenticateByName') return reply({ User: { Id: user, Name: 'Viewer' }, AccessToken: token });
        if (r.method === 'HEAD') return { status: 200, body: null, headers: [['x-stream-strip-mode', 'server']], redirected: false };
        if (!new Headers(r.headers).get('authorization')?.includes('Token="' + token + '"')) throw Error('Missing source authorization');
        if (path === 'Users/' + user + '/Items') return reply({ Items: [item], TotalRecordCount: 1 });
        if (path === 'Users/' + user + '/Items/' + movie) return reply(item);
        if (path === 'Items/' + movie + '/PlaybackInfo') {
          fixture.profiles.push(JSON.parse(r.body).DeviceProfile);
          return reply({ PlaySessionId: session, MediaSources: [{ Id: movie, Container: 'mkv', SupportsDirectPlay: true,
            Path: fixture.mode === 'stereo' ? '/private/movies/Gallery.VR180.HSBS.mkv' : '/private/movies/Gallery.mkv',
            Video3DFormat: fixture.mode === 'stereo' ? 'FullTopAndBottom' : null,
            IsEncrypted: fixture.mode === 'secure',
            MediaStreams: [{ Type: 'Video', Codec: 'hevc', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 3 },
              { Type: 'Subtitle', Codec: 'srt', Index: 7, IsExternal: true, DeliveryMethod: 'External',
                DeliveryUrl: 'captions.srt?ApiKey=' + token, Title: 'Gallery captions' }] }] });
        }
        if (path.startsWith('Sessions/Playing')) { fixture.reports.push({ path, ...JSON.parse(r.body) }); return reply(null, 204); }
        return reply({}, 404);
      }
      if (method === 'playback_status') return { ...fixture.state };
      if (method === 'open_network') {
        fixture.grants.push(args.media);
        externalId = 0;
        fixture.state = { ...idle(), title: args.media.title, time: args.media.seconds, duration: 60, seekable: true,
          trackRevision: ++revision, documentRevision: revision, displayAspect: 16 / 9,
          immersiveAvailable: !!args.media.headsetMovie, spatialDepthAvailable: args.media.headsetMovie?.allowsDepth };
      } else if (method === 'playback_tracks') {
        return { revision: fixture.state.trackRevision, tracks: [{ id: 1, kind: 'audio', sourceIndex: 3, selected: true },
          ...(externalId ? [{ id: externalId, kind: 'subtitle', selected: true }] : [])] };
      } else if (method === 'load_remote_subtitle') {
        fixture.captions.push(args.subtitle);
        fixture.state.hasSubtitles = true;
        return externalId = 100 + args.subtitle.revision;
      } else if (method === 'save_headset_layout' || method === 'enter_immersive') {
        if (!fixture.state.immersiveAvailable || args.documentRevision !== fixture.state.documentRevision ||
            args.sessionId !== fixture.grants.at(-1).headsetMovie.sessionId) throw Error('Stale entry');
        if (method === 'save_headset_layout') { fixture.state.savedLayout = args.layout; return; }
        fixture.entries.push(args);
        if (fixture.holdEntry) {
          await new Promise(resolve => { fixture.finishInstall = resolve; });
          if (fixture.state.documentRevision !== args.documentRevision) throw Error('Released');
        }
        Object.assign(fixture.state, { trackRevision: 0, immersiveActive: true, immersiveAvailable: false });
      } else if (method === 'set_paused') fixture.state.paused = args.paused;
      else if (method === 'stop') {
        if (fixture.state.libraryMovieActive && !fixture.grants.length) fixture.orphanStops++;
        const clock = fixture.state.immersiveActive && !fixture.state.ended
          ? { time: 32.75, duration: 60, ended: false, paused: true } : undefined;
        fixture.state = idle(); externalId = 0;
        return clock;
      }
      else if (method === 'playback_statistics') return { output: 'gpu-next' };
      else throw Error('Unexpected playback command ' + method);
    } };
  });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin + '/?native');
  await page.waitForFunction(() => window.fixture.orphanStops === 1);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await page.getByRole('button', { name: 'Gallery', exact: true }).click();
  const play = page.locator('.detail-start button.start'), panel = page.locator('[data-panel="headset"]');
  await play.click();
  await openPanel(page, 'tracks');
  await page.getByRole('button', { name: /^Subtitle track/ }).click();
  await page.getByRole('option', { name: 'Gallery captions' }).click();
  await closePanel(page);
  if (renewal) {
    await page.waitForFunction(() => window.fixture.captions.length === 1);
    await page.evaluate(() => {
      Object.assign(window.fixture.state, { time: 12.375, paused: true });
      dispatchEvent(new Event('quest-playback-clock'));
    });
    await page.waitForFunction(() => window.fixture.grants.length === 2 && window.fixture.captions.length === 2);
    await page.getByRole('button', { name: 'Stop playback' }).click();
    await play.waitFor();
    const result = await page.evaluate(() => window.fixture);
    const [first, second] = result.grants;
    assert.equal(result.profiles.length, 1);
    assert.equal(second.headsetMovie.sessionId, first.headsetMovie.sessionId);
    assert.ok(second.headsetMovie.expiresAtMs > first.headsetMovie.expiresAtMs);
    assert.equal(second.seconds, 12.375);
    assert.equal(new URL(second.url).searchParams.get('lease'), 'second');
    assert.deepEqual(result.reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path),
      ['Sessions/Playing', 'Sessions/Playing/Stopped']);
    assert.equal(result.reports.at(-1).SubtitleStreamIndex, 7);
    assert.equal(result.reports.at(-1).PositionTicks, 123750000);
    assert.equal(result.reports.at(-1).IsPaused, true);
    assert.deepEqual(errors, []);
    return;
  }
  await openPanel(page, 'headset');
  assert.equal(await page.getByRole('switch', { name: /ZipDepth/ }).count(), 0);
  const enter = page.getByRole('button', { name: 'Enter headset view' });
  await enter.click();
  await page.waitForFunction(() => window.fixture.state.immersiveActive);
  await page.evaluate(() => {
    Object.assign(window.fixture.state, { time: 26.5, paused: true });
    dispatchEvent(new Event('quest-playback-clock'));
  });
  await page.waitForFunction(() => window.fixture.reports.some(r => r.path.endsWith('/Progress') && r.PositionTicks === 265_000_000 && r.IsPaused));
  await page.evaluate(() => {
    Object.assign(window.fixture.state, { immersiveActive: false, immersiveAvailable: true, trackRevision: 2, documentRevision: 2 });
    dispatchEvent(new Event('quest-playback-clock'));
  });
  await page.waitForFunction(() => window.fixture.captions.length === 2);
  await openPanel(page, 'headset');
  await page.getByRole('button', { name: /^Screen / }).click();
  await page.getByRole('option', { name: 'Curved', exact: true }).click();
  await page.getByRole('button', { name: 'Save layout for this movie' }).click();
  await page.waitForFunction(() => window.fixture.state.savedLayout?.projection === 'cylinder');
  await enter.click();
  await page.waitForFunction(() => window.fixture.entries.length === 2);
  await page.evaluate(() => {
    Object.assign(window.fixture.state, { time: 59.8, ended: true, paused: true });
    dispatchEvent(new Event('quest-playback-clock'));
  });
  await play.waitFor();
  const result = await page.evaluate(() => window.fixture);
  assert.equal(result.profiles.length, 1);
  const [profile] = result.profiles, [limit] = profile.CodecProfiles;
  assert.ok(profile.DirectPlayProfiles.some(p => p.Container.includes('mkv') && p.VideoCodec.split(',').length === 4));
  assert.deepEqual(limit.Codec.split(',').sort(), ['av1', 'h264', 'hevc', 'vp9']);
  assert.deepEqual(Object.fromEntries(limit.Conditions.map(c => [c.Property, c.Value])),
    { Width: '8192', Height: '8192', VideoFramerate: '60', VideoBitDepth: '10' });
  assert.equal(result.grants.length, 1);
  assert.equal(new URL(result.grants[0].url).searchParams.get('PlaySessionId'), 'd'.repeat(32));
  assert.deepEqual(result.entries.map(entry => entry.projection), ['180', 'cylinder']);
  for (const entry of result.entries) {
    assert.equal(entry.sessionId, result.grants[0].headsetMovie.sessionId);
    assert.equal(entry.packing, 'full-tab');
    assert.equal(entry.depth, undefined);
    assert.doesNotMatch(JSON.stringify(entry), /ApiKey|library-fixture-key|\/private\/|https?:/);
  }
  assert.deepEqual(result.captions.map(c => c.revision), [1, 2]);
  assert.deepEqual(result.reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path), ['Sessions/Playing', 'Sessions/Playing/Stopped']);
  assert.ok(result.reports.every(r => r.PlaySessionId === 'd'.repeat(32) && r.MediaSourceId === 'b'.repeat(32)));
  assert.equal(result.reports.at(-1).PositionTicks, 600_000_000);
  assert.equal(result.reports.at(-1).SubtitleStreamIndex, 7);
  assert.equal(result.reports.at(-1).AudioStreamIndex, 3);

  await page.evaluate(() => { window.fixture.mode = 'mono'; });
  await play.click();
  await openPanel(page, 'headset');
  const depth = page.getByRole('switch', { name: /ZipDepth/ });
  assert.equal(await depth.getAttribute('aria-checked'), 'false');
  await depth.click();
  await enter.click();
  await page.waitForFunction(() => window.fixture.entries.at(-1)?.depth?.pluginId === 'zipdepth');
  await page.locator('.native-header').getByRole('button', { name: 'Stop playback' }).click();
  await play.waitFor();
  const stopped = await page.evaluate(() => window.fixture.reports.filter(r => r.path.endsWith('/Stopped')));
  assert.equal(stopped.length, 2);
  assert.equal(stopped[1].PositionTicks, 327_500_000);
  assert.equal(stopped[1].IsPaused, true);

  await page.evaluate(() => { window.fixture.holdEntry = true; });
  await play.click();
  await openPanel(page, 'headset');
  assert.equal(await depth.getAttribute('aria-checked'), 'false');
  await depth.click();
  await enter.click();
  await page.waitForFunction(() => !!window.fixture.finishInstall);
  await closePanel(page);
  await page.getByRole('button', { name: 'Stop playback' }).click();
  await play.waitFor();
  await page.evaluate(() => { window.fixture.mode = 'secure'; });
  await play.click();
  await page.getByRole('button', { name: 'Stop playback' }).waitFor();
  await page.waitForFunction(() => window.fixture.reports.filter(r => r.path === 'Sessions/Playing').length === 4);
  await page.evaluate(() => window.fixture.finishInstall());
  assert.equal(await panel.count(), 0);
  const secure = await page.evaluate(() => window.fixture.grants.at(-1));
  assert.equal(secure.protectedContent, true);
  assert.equal(secure.headsetMovie, undefined);
  await page.getByRole('button', { name: 'Stop playback' }).click();
  await play.waitFor();
  assert.deepEqual(errors, []);
});
