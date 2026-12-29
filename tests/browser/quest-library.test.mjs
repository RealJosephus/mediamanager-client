import { libraryCard } from './library-controls.mjs';
import { openPanel, closePanel } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

const scenarios = {
  quest: 'the Quest library negotiates once, reports the immersive clock and restores the selected stream',
  nativeRoute: 'a decoder retry keeps the original address and a later media open failure uses the same session through the server',
  deniedRoute: 'a native authorization denial cannot reopen a movie on a different route',
  revokedRoute: 'a denial reported by a running native playback clock stops once at the last position without renegotiating',
  protectedRoute: 'a protected movie cannot switch delivery routes on a native open failure',
  errors: 'a lost headset display restores flat playback but a denied stream stops at the returned position without retry',
  renewal: 'a source can rotate short-lived URLs without losing the paused clock, captions or playback identity',
  flatExpiry: 'a timed native transcode resumes at the released clock and closes both encoders on expiry and denial',
  cancelExpiry: 'cancelling while the native decoder releases an expired transcode prevents a new grant',
  samiRenewal: 'a paused movie restores the second SAMI channel after opening a renewed stream with new decoder IDs',
  samiSwapped: 'renewal discovers the SAMI file again when its alternate language is already primary',
  immersiveRenewal: 'the active headset renews both addresses without leaving its tracked screen or starting a new session',
  pairedTracks: 'Quest renews two independent subtitle grants, applies an immersive swap and reports only the returned primary index',
  samiTracks: 'Quest restores a swapped SAMI pair from one renewed grant without reporting a local channel as a server index',
  lateTimers: 'an immersive clock sample renews a suspended panel before its timers can run',
  lateReturn: 'when a renewal races leaving the headset the replacement starts at the final decoder clock',
  phone: 'a native phone keeps the episode sheet through opening, scrolling and fullscreen, then closes it on Back',
};
for (const [scenario, title] of Object.entries(scenarios)) test(title, async t => {
  const swapped = scenario === 'samiSwapped';
  const route = scenario.endsWith('Route') ? scenario : undefined;
  const flatExpiry = scenario === 'flatExpiry' || scenario === 'cancelExpiry';
  const renewal = scenario === 'renewal' || scenario === 'samiRenewal' || swapped, phone = scenario === 'phone';
  const sami = scenario === 'samiTracks' || scenario === 'samiRenewal' || swapped, pair = scenario === 'pairedTracks' || sami;
  const lateTimers = scenario === 'lateTimers' || pair && !renewal;
  const renewInHeadset = lateTimers || scenario === 'immersiveRenewal' || scenario === 'lateReturn';
  const server = await createPlayerServer(process.env.QUEST_PLAYER_DIST);
  if (renewal || renewInHeadset || flatExpiry) {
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
          let stream, opened = 0;
          return { ...session,
            async prepare(...args) {
              stream = await session.prepare(...args);
              if (${flatExpiry} && opened++ > 0) return stream;
              return { ...stream, expiresAtMs: Date.now() + ${lateTimers || flatExpiry ? 60000 : renewInHeadset ? 12000 : 8000} };
            },
            async refreshStream(id) {
              if (id !== stream.id) throw Error('Wrong source session');
              const url = new URL(stream.url);
              url.searchParams.set('lease', 'second');
              const externalSubtitles = stream.externalSubtitles.map(track => {
                const caption = new URL(track.url);
                caption.searchParams.set('lease', 'second');
                return { ...track, url: caption.href };
              });
              return { ...stream, externalSubtitles, url: url.href, expiresAtMs: Date.now() + ${lateTimers ? 120000 : 60000} };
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
  const page = await browser.newPage({ locale: 'en-US', ...(phone ? {
    viewport: { width: 382, height: 854 }, isMobile: true, hasTouch: true, deviceScaleFactor: 3,
  } : {}) });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  const font = scenario === 'pairedTracks'
    ? (await readFile((process.env.TTC_FIXTURE ?? '.test-input/caption.ttc') + '.ttf')).toString('base64') : undefined;
  await page.addInitScript(({ phone, pair, sami, font, flatExpiry, renewal, route }) => {
    const user = 'a'.repeat(32), movie = 'b'.repeat(32), session = 'd'.repeat(32);
    const token = 'library-fixture-key', item = { Id: movie, Name: 'Gallery', Type: 'Movie', RunTimeTicks: 600_000_000 };
    const limits = { maxWidth: 8192, maxHeight: 8192, maxFrameRate: 60, maxBitDepth: 10, videoCodecs: ['hevc', 'av1', 'vp9', 'h264'] };
    const idle = () => ({ title: null, paused: true, ended: false, time: 0, duration: 0, videoLimits: flatExpiry ? undefined : limits });
    const fixture = window.fixture = { grants: [], renewals: [], entries: [], profiles: [], reports: [], captions: [], orphanStops: 0, bounds: [],
      state: { ...idle(), title: 'Previous owner', immersiveActive: true, libraryMovieActive: true },
      mode: route === 'protectedRoute' ? 'secure' : 'stereo' };
    const slots = new Map(), kv = new Map(), linked = new Set(), providers = new Map();
    let activeSlot, revision = 0, externalId = 0, secondaryId = 0, loadedRevision = 0;
    const channelId = source => 100 + 10 * loadedRevision + (JSON.parse(source).sami.channel ?? 0);
    fixture.controls = [];
    fixture.fonts = [];
    fixture.released = [];
    const fontReads = new Map();
    const defaultLayout = { mode: 'auto', primaryMargin: 0, secondaryMargin: 0, lock: 'none' };
    let layout = defaultLayout, firstMs = 0, secondMs = 0;
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'library_storage') {
        const r = args.request, key = JSON.stringify([r.pluginId, r.slotId, r.key]);
        switch (r.operation) {
          case 'readPreference': return kv.get('preference.' + r.name) ?? null;
          case 'writePreference': kv.set('preference.' + r.name, r.value); return;
          case 'activeSlot': return activeSlot;
          case 'pluginEnabledStates': return [...providers];
          case 'setPluginEnabled':
            if (!r.onlyIfUnset || !providers.has(r.pluginId)) providers.set(r.pluginId, r.enabled);
            return;
          case 'resetPluginPreference': providers.delete(r.pluginId); return;
          case 'setActiveSlot': activeSlot = r.slotId; return;
          case 'listSlots': return Array.from(slots.values());
          case 'upsertSlot': slots.set(r.slot.slotId, r.slot); return true;
          case 'confirmConnection': {
            const saved = slots.get(r.slotId);
            if (!saved?.enabled || ['pluginId', 'loginRevision', 'serverId', 'userId', 'deviceId', 'address', 'playable', 'isApiKeyAdmin']
              .some(field => saved[field] !== r[field])) return false;
            if (r.capabilities) { saved.capabilities = r.capabilities; saved.username = r.username; }
            if (r.renewal) {
              const { address, username, capabilities, credentials } = r.renewal;
              Object.assign(saved, { address, username, capabilities, loginRevision: (saved.loginRevision ?? 0) + 1 });
              for (const [name, value] of Object.entries(credentials)) kv.set(JSON.stringify([r.pluginId, r.slotId, name]), value);
            }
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
      if (method === 'library_asset_open' && font) {
        const url = new URL(args.url);
        if (url.origin !== location.origin || url.pathname !== '/media/FallbackFont/Fonts/Caption%20Fixture.ttf'
            || url.searchParams.get('ApiKey') !== token || args.image || args.range) throw Error('Wrong font grant');
        fontReads.set(args.id, Uint8Array.from(atob(font), c => c.charCodeAt(0)));
        return { status: 200, headers: [['Content-Length', String(atob(font).length)]] };
      }
      if (method === 'library_asset_read' && font) {
        const bytes = fontReads.get(args.id);
        if (!bytes) throw Error('Stale font reader');
        if (bytes.length) fontReads.set(args.id, bytes.slice(127));
        else fontReads.delete(args.id);
        return bytes.slice(0, 127).buffer;
      }
      if (method === 'library_http') {
        const r = args.request, url = new URL(r.url), path = url.pathname.slice('/media/'.length);
        if (url.origin !== location.origin || !url.pathname.startsWith('/media/')) throw Error('Unowned request');
        const reply = (data, status = 200) => ({ status, body: JSON.stringify(data), headers: [], redirected: false });
        if (path === 'System/Info/Public') return reply({ ProductName: 'MediaManager' });
        if (path === 'Users/AuthenticateByName') return reply({ User: { Id: user, Name: 'Viewer' }, AccessToken: token });
        if (r.method === 'HEAD') return { status: 200, body: null,
          headers: [['x-stream-strip-mode', route ? 'redirect-proxy' : 'server']], redirected: false };
        if (!new Headers(r.headers).get('authorization')?.includes('Token="' + token + '"')) throw Error('Missing source authorization');
        if (font && path === 'System/Configuration/encoding') return reply({ EnableFallbackFont: true });
        if (font && path === 'FallbackFont/Fonts') return reply([{ Name: 'Caption Fixture.ttf', Size: atob(font).length }]);
        if (path === 'Users/' + user + '/Items') return reply({ Items: [item], TotalRecordCount: 1 });
        if (path === 'Users/' + user + '/Items/' + movie) return reply(phone ? {
          ...item, Type: 'Episode', Name: 'A very long episode name that must never push a stop button onto a second line',
          SeriesName: 'Gallery', SeriesId: '4'.repeat(32), SeasonId: '5'.repeat(32),
          ParentIndexNumber: 1, IndexNumber: 1, Overview: 'The episode synopsis stays in the same sheet.',
        } : item);
        if (path === 'Items/' + movie + '/PlaybackInfo') {
          fixture.profiles.push(JSON.parse(r.body).DeviceProfile);
          if (flatExpiry) {
            const id = String(fixture.profiles.length).padStart(32, 'd');
            return reply({ PlaySessionId: id, MediaSources: [{ Id: movie, Container: 'mkv', Bitrate: 5000000,
              SupportsDirectPlay: false, SupportsDirectStream: false, SupportsTranscoding: true,
              TranscodingContainer: 'mp4', TranscodingSubProtocol: 'hls',
              TranscodingUrl: '/videos/' + movie + '/master.m3u8?PlaySessionId=' + id + '&TranscodeReasons=ContainerBitrateExceedsLimit&ApiKey=' + token,
              MediaStreams: [{ Type: 'Video', Codec: 'hevc', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 3 }] }] });
          }
          return reply({ PlaySessionId: session, MediaSources: [{ Id: movie, Container: 'mkv', SupportsDirectPlay: true,
            Path: fixture.mode === 'stereo' ? '/private/movies/Gallery.VR180.HSBS.mkv' : '/private/movies/Gallery.mkv',
            Video3DFormat: fixture.mode === 'stereo' ? 'FullTopAndBottom' : null,
            IsEncrypted: fixture.mode === 'secure',
            MediaStreams: [{ Type: 'Video', Codec: 'hevc', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 3 },
              { Type: 'Subtitle', Codec: sami ? 'sami' : 'srt', Index: 7, IsExternal: true, DeliveryMethod: 'External',
                DeliveryUrl: (sami ? 'captions.smi' : 'captions.srt') + '?ApiKey=' + token, Title: 'Gallery captions' },
              ...(pair && !sami ? [{ Type: 'Subtitle', Codec: 'ass', Index: 19, IsExternal: true, DeliveryMethod: 'External',
                DeliveryUrl: 'captions.ass?ApiKey=' + token, Title: 'Gallery notes' }] : [])] }] });
        }
        if (path.startsWith('Sessions/Playing')) { fixture.reports.push({ path, ...JSON.parse(r.body) }); return reply(null, 204); }
        if (path === 'Videos/ActiveEncodings') {
          fixture.released.push({ method: r.method, id: url.searchParams.get('playSessionId'),
            device: url.searchParams.get('deviceId'), after: fixture.reports.at(-1)?.path, opened: fixture.profiles.length });
          return reply(null, 204);
        }
        return reply({}, 404);
      }
      if (method === 'playback_status') return { ...fixture.state };
      if (phone && method === 'playback_viewport') { fixture.bounds.push(args.bounds); return; }
      if (phone && (method === 'fullscreen' || method === 'host_navigation')) return;
      if (method === 'open_network') {
        if (phone) await new Promise(resolve => { fixture.ready = resolve; });
        fixture.grants.push(args.media);
        if (route === 'nativeRoute' && fixture.grants.length === 1) throw Error('media-decoder');
        if ((route === 'nativeRoute' && fixture.grants.length === 2) || route === 'protectedRoute') throw Error('media-open');
        externalId = 0;
        fixture.state = { ...idle(), title: args.media.title, time: args.media.seconds, duration: 60, seekable: true,
          trackRevision: ++revision, documentRevision: revision, displayAspect: phone ? 4 / 3 : 16 / 9,
          immersiveAvailable: !!args.media.headsetMovie, spatialDepthAvailable: args.media.headsetMovie?.allowsDepth };
        if (route === 'deniedRoute') fixture.state.networkPlaybackError = 'forbidden';
      } else if (method === 'renew_headset_stream') {
        const media = fixture.grants.at(-1), grant = media?.headsetMovie;
        if (!fixture.state.immersiveActive || !grant || args.previous !== media.expiresAtMs ||
            args.sessionId !== grant.sessionId || args.expiresAtMs <= args.previous) throw Error('Stale renewal');
        fixture.renewals.push(args);
        return { renewed: !fixture.returning };
      } else if (method === 'playback_tracks') {
        if (loadedRevision !== fixture.state.trackRevision) {
          loadedRevision = fixture.state.trackRevision;
          externalId = 0; secondaryId = 0; firstMs = 0; secondMs = 0; layout = defaultLayout;
        }
        const group = 100 + 10 * loadedRevision;
        const channels = sami && (externalId || secondaryId) ? ['EnglishVoice', 'FrenchVoice'].map((title, channel) => ({
          id: group + channel, kind: 'subtitle', title, language: channel ? 'fr' : 'en', sami: { group, channel },
          selected: group + channel === externalId, selectedSecondary: group + channel === secondaryId,
        })) : [];
        return { revision: loadedRevision, subtitleDelayMs: firstMs, secondarySubtitleDelayMs: secondMs,
          ...(pair ? { subtitleLayout: layout } : {}), tracks: [{ id: 1, kind: 'audio', sourceIndex: 3, selected: true },
            ...channels,
            ...(!sami && externalId ? [{ id: externalId, kind: 'subtitle', selected: true, selectedSecondary: false }] : []),
            ...(!sami && secondaryId ? [{ id: secondaryId, kind: 'subtitle', selected: false, selectedSecondary: true }] : [])] };
      } else if (method === 'load_remote_subtitle') {
        if (args.subtitle.revision !== loadedRevision) throw Error('Stale subtitle binding');
        fixture.captions.push(args.subtitle);
        fixture.state.hasSubtitles = true;
        return externalId = sami ? channelId(args.subtitle.source) : 100 + args.subtitle.revision;
      } else if (method === 'subtitle_control' && pair) {
        const request = JSON.parse(args.request);
        if (args.revision !== loadedRevision) throw Error('Stale subtitle command');
        if (font && ['fontChunk', 'applyFonts', 'discardFonts'].includes(request.action)) {
          fixture.fonts.push({ ...request, revision: loadedRevision });
          return 0;
        }
        fixture.controls.push({ ...request, revision: loadedRevision });
        if (request.action === 'load') return secondaryId = sami ? channelId(request.source) : 200 + loadedRevision;
        if (request.action === 'layout') layout = request.layout;
        else if (request.action === 'delay') secondMs = request.milliseconds;
        else if (request.action === 'swap') {
          [externalId, secondaryId] = [secondaryId, externalId];
          [firstMs, secondMs] = [secondMs, firstMs];
        } else if (request.action === 'select' && !request.id) secondaryId = 0;
        else throw Error('Unexpected subtitle command');
        return 0;
      } else if (method === 'playback_track_delay' && pair) {
        if (args.revision !== loadedRevision || args.kind !== 'subtitle') throw Error('Stale subtitle delay');
        fixture.controls.push({ action: 'primaryDelay', revision: loadedRevision, milliseconds: args.milliseconds });
        firstMs = args.milliseconds;
      } else if (method === 'save_headset_layout' || method === 'enter_immersive') {
        if (!fixture.state.immersiveAvailable || args.documentRevision !== fixture.state.documentRevision ||
            args.sessionId !== fixture.grants.at(-1).headsetMovie.sessionId) throw Error('Stale entry');
        if (method === 'save_headset_layout') { fixture.state.savedLayout = args.layout; return; }
        fixture.entries.push(args);
        if (fixture.holdEntry) {
          await new Promise(resolve => { fixture.finishInstall = resolve; });
          if (fixture.state.documentRevision !== args.documentRevision) throw Error('Released');
        }
        Object.assign(fixture.state, { trackRevision: 0, immersiveActive: true, immersiveAvailable: false, headsetViewFailed: false });
      } else if (method === 'set_paused') fixture.state.paused = args.paused;
      else if (method === 'stop') {
        if (fixture.state.libraryMovieActive && !fixture.grants.length) fixture.orphanStops++;
        let clock = fixture.state.immersiveActive && !fixture.state.ended
          ? { time: 32.75, duration: 60, ended: false, paused: true } : undefined;
        if ((flatExpiry || renewal && !sami) && fixture.grants.length) {
          // A system seek and pause only reached the decoder. On the second
          // release simulate an old reply tagged with the retired revision.
          clock = { trackRevision: 1, duration: flatExpiry ? null : 60, paused: true, ended: false,
            time: revision === 1 ? (flatExpiry ? 38.875 : 18.625) : 9.875 };
          if (fixture.holdStop) await new Promise(resolve => { fixture.releaseStop = () => { fixture.holdStop = false; resolve(); }; });
        }
        fixture.state = idle(); externalId = 0;
        return clock;
      }
      else if (method === 'playback_statistics') return { output: 'gpu-next' };
      else throw Error('Unexpected playback command ' + method);
    } };
  }, { phone, pair, sami, font, flatExpiry, renewal, route });
  const origin = 'http://127.0.0.1:' + server.address().port;
  await page.goto(origin + (phone ? '/?native&mobile' : '/?native'));
  await page.waitForFunction(() => window.fixture.orphanStops === 1);
  await page.getByRole('button', { name: 'Media library' }).click();
  await page.getByLabel('Server URL').fill(origin + '/media');
  await page.getByLabel('Username').fill('Viewer');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, 'Gallery').click();
  const play = page.locator('.detail-start button.start'), panel = page.locator('[data-panel="headset"]');
  if (phone) {
    const sheet = page.locator('.media-sheet');
    const back = () => page.evaluate(() => dispatchEvent(new Event('host-back')));
    await sheet.locator('.detail-back').waitFor();
    await back();
    await sheet.waitFor({ state: 'detached' });
    await libraryCard(page, 'Gallery').click();
    await play.click();
    const stage = sheet.locator('.stage[data-native-inline]');
    await stage.locator('.playback-opening [role=status]').waitFor();
    await stage.getByRole('button', { name: 'Cancel' }).waitFor();
    assert.equal(await sheet.locator('.native-header').count(), 0);
    assert.equal(await sheet.getByRole('button', { name: 'Settings', exact: true }).count(), 0);
    await page.waitForFunction(() => window.fixture.ready && window.fixture.bounds.at(-1)?.width > 0);
    await page.evaluate(() => window.fixture.ready());
    await page.waitForFunction(() => {
      const box = document.querySelector('.stage[data-native-inline]')?.getBoundingClientRect();
      const bounds = window.fixture.bounds.at(-1);
      return box && Math.abs(box.width / box.height - 4 / 3) < 0.01 && bounds?.height === Math.round(box.height * devicePixelRatio)
        && bounds.width === Math.round(box.width * devicePixelRatio) && bounds.y === Math.round(box.top * devicePixelRatio);
    });
    assert.equal(await sheet.evaluate(node => getComputedStyle(node, '::backdrop').backgroundImage), 'none');
    assert.ok((await stage.boundingBox()).y > (await sheet.boundingBox()).y);
    for (const group of ['comments', 'tracks', 'settings']) {
      const opener = stage.locator('[data-panel="' + group + '"]');
      await opener.tap();
      const drawer = stage.locator('[data-menu="' + group + '"]');
      const anchor = await opener.boundingBox(), box = await drawer.boundingBox();
      assert.ok(Math.abs(box.y - anchor.y - anchor.height - 8) <= 1);
      assert.ok(box.x <= anchor.x + anchor.width / 2 && box.x + box.width >= anchor.x + anchor.width / 2);
      assert.ok(await sheet.locator('.detail-back').evaluate(button => {
        const bounds = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(bounds.left + bounds.width / 2, bounds.top + bounds.height / 2));
      }));
      await back();
      await drawer.waitFor({ state: 'detached' });
    }
    await stage.getByRole('button', { name: 'Enter immersive view' }).tap();
    await page.waitForFunction(() => window.fixture.bounds.at(-1) === null && !!document.querySelector('[data-immersive]'));
    await back();
    await stage.waitFor();
    await sheet.locator('.detail-scroll').evaluate(node => node.scrollBy(0, 340));
    await page.waitForFunction(() => window.fixture.bounds.at(-1)?.y < 0);
    await back();
    await sheet.waitFor({ state: 'detached' });
    await page.waitForFunction(() => window.fixture.bounds.at(-1) === null);
    assert.deepEqual(await page.evaluate(() => [window.fixture.grants.length,
      window.fixture.reports.filter(entry => entry.path === 'Sessions/Playing/Stopped').length]), [1, 1]);
    assert.deepEqual(errors, []);
    return;
  }
  await play.click();
  if (route) {
    const started = route === 'nativeRoute' || route === 'revokedRoute';
    if (started) {
      await page.waitForFunction(() => window.fixture.reports.some(r => r.path === 'Sessions/Playing'));
      if (route === 'revokedRoute') {
        await page.evaluate(() => {
          Object.assign(window.fixture.state, { networkPlaybackError: 'forbidden', time: 12.375, paused: true });
          dispatchEvent(new Event('quest-playback-clock'));
        });
        await page.locator('.mm-player-error-card').getByRole('alert').filter({ hasText: 'This account does not have access.' }).waitFor();
      } else await page.getByRole('button', { name: 'Stop playback' }).click();
      await page.waitForFunction(() => window.fixture.reports.some(r => r.path === 'Sessions/Playing/Stopped'));
    } else await page.locator('.mm-player-error-card').waitFor();
    const { grants, profiles, reports } = await page.evaluate(() => window.fixture);
    assert.equal(profiles.length, 1);
    assert.deepEqual(grants.map(media => new URL(media.url).searchParams.get('streamDelivery')),
      route === 'nativeRoute' ? ['auto', 'auto', 'server'] : ['auto']);
    if (route === 'nativeRoute') {
      assert.deepEqual(grants.map(media => media.localRecovery ?? null), [null, 'software', 'software']);
      assert.ok(grants.every(media => media.headsetMovie.sessionId === grants[0].headsetMovie.sessionId));
    }
    if (started) {
      assert.deepEqual(reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path),
        ['Sessions/Playing', 'Sessions/Playing/Stopped']);
      if (route === 'revokedRoute') {
        assert.equal(reports.at(-1).PositionTicks, 123750000);
        assert.equal(reports.at(-1).IsPaused, true);
      }
    } else {
      assert.ok(!reports.some(r => r.path === 'Sessions/Playing'));
      if (route === 'protectedRoute') assert.equal(grants[0].protectedContent, true);
    }
    assert.deepEqual(errors, []);
    return;
  }
  if (flatExpiry) {
    await page.waitForFunction(() => window.fixture.reports.some(r => r.path === 'Sessions/Playing'));
    const cancel = scenario === 'cancelExpiry';
    await page.evaluate(holdStop => {
      window.fixture.holdStop = holdStop;
      const shift = window.fixture.grants[0].expiresAtMs + 500 - new Date().getTime();
      Date.now = () => new Date().getTime() + shift;
      dispatchEvent(new Event('pageshow'));
    }, cancel);
    if (cancel) {
      await page.waitForFunction(() => !!window.fixture.releaseStop);
      await page.locator('.playback-opening').getByRole('button', { name: 'Cancel' }).click();
      await page.evaluate(() => window.fixture.releaseStop());
      await play.waitFor();
    } else {
      await page.waitForFunction(() => window.fixture.reports.filter(r => r.path === 'Sessions/Playing').length === 2);
      await page.evaluate(() => { window.fixture.state.networkPlaybackError = 'media-http-401'; });
      await page.locator('.mm-player-error-card').getByRole('button', { name: 'Retry' }).waitFor();
    }
    const count = cancel ? 1 : 2;
    await page.waitForFunction(count => window.fixture.released.length === count, count);
    const result = await page.evaluate(() => window.fixture);
    assert.equal(result.profiles.length, count);
    assert.equal(result.grants.length, count);
    assert.ok(Number.isSafeInteger(result.grants[0].expiresAtMs));
    assert.ok(result.grants.every(media => !media.headsetMovie));
    if (!cancel) assert.equal(result.grants[1].seconds, 38.875);
    const stops = result.reports.filter(r => r.path === 'Sessions/Playing/Stopped');
    assert.equal(stops.length, count);
    for (const [index, stop] of stops.entries()) {
      assert.equal(stop.PlayMethod, 'Transcode');
      assert.equal(stop.PlaySessionId, String(index + 1).padStart(32, 'd'));
      assert.equal(stop.PositionTicks, 388750000);
      assert.equal(stop.IsPaused, true);
      const { device, ...release } = result.released[index];
      assert.ok(device);
      assert.deepEqual(release, { method: 'DELETE', id: stop.PlaySessionId, after: stop.path, opened: index + 1 });
    }
    assert.deepEqual(errors, []);
    return;
  }
  await openPanel(page, 'tracks');
  await page.getByRole('button', { name: /^Subtitle track/ }).click();
  await page.getByRole('option', { name: 'Gallery captions' }).click();
  if (pair) {
    await page.waitForFunction(() => window.fixture.captions.length === 1);
    if (sami) await page.getByRole('button', { name: /^Subtitle track.*EnglishVoice/ }).waitFor();
    await page.getByRole('button', { name: /^Secondary subtitles/ }).click();
    await page.getByRole('option', { name: sami ? /FrenchVoice/ : 'Gallery notes' }).click();
    await page.getByRole('button', { name: 'Swap subtitles', exact: true }).waitFor();
    await page.getByRole('button', { name: /^Subtitle layout/ }).click();
    await page.getByRole('option', { name: 'Top and bottom' }).click();
    await page.waitForFunction(() => window.fixture.controls.some(item => item.layout?.mode === 'split'));
    if (swapped) {
      await page.getByRole('button', { name: 'Swap subtitles', exact: true }).click();
      await page.getByRole('button', { name: /^Subtitle track.*FrenchVoice/ }).waitFor();
    }
  }
  await closePanel(page);
  if (renewal) {
    await page.waitForFunction(() => window.fixture.captions.length === 1);
    await page.evaluate(() => {
      Object.assign(window.fixture.state, { time: 12.375, paused: true });
      dispatchEvent(new Event('quest-playback-clock'));
    });
    await page.waitForFunction(count => window.fixture.grants.length === 2 && window.fixture.captions.length === count, swapped ? 3 : 2);
    if (sami) await page.waitForFunction(() => window.fixture.controls.some(item => item.revision === 2 && item.layout?.mode === 'split'));
    await page.getByRole('button', { name: 'Stop playback' }).click();
    await play.waitFor();
    const result = await page.evaluate(() => window.fixture);
    const [first, second] = result.grants;
    assert.equal(result.profiles.length, 1);
    assert.equal(second.headsetMovie.sessionId, first.headsetMovie.sessionId);
    assert.ok(Number.isSafeInteger(first.expiresAtMs));
    assert.ok(second.expiresAtMs > first.expiresAtMs);
    assert.equal('expiresAtMs' in second.headsetMovie, false);
    assert.equal(second.seconds, sami ? 12.375 : 18.625);
    assert.equal(new URL(second.url).searchParams.get('lease'), 'second');
    if (sami) {
      const restored = result.controls.find(item => item.revision === 2 && item.action === 'load');
      const channel = JSON.parse(restored.source);
      const primary = JSON.parse(result.captions.at(-1).source);
      assert.equal(channel.sami.channel ?? 0, swapped ? 0 : 1);
      assert.equal(primary.sami.channel ?? 0, swapped ? 1 : 0);
      assert.equal(channel.url, primary.url);
      assert.equal(new URL(channel.url).searchParams.get('lease'), 'second');
    }
    assert.deepEqual(result.reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path),
      ['Sessions/Playing', 'Sessions/Playing/Stopped']);
    assert.equal(result.reports.at(-1).SubtitleStreamIndex, swapped ? undefined : 7);
    assert.equal(result.reports.at(-1).PositionTicks, sami ? 123750000 : 186250000);
    assert.equal(result.reports.at(-1).IsPaused, true);
    assert.deepEqual(errors, []);
    return;
  }
  await openPanel(page, 'headset');
  assert.equal(await page.getByRole('switch', { name: /ZipDepth/ }).count(), 0);
  const enter = page.getByRole('button', { name: 'Enter headset view' });
  await enter.click();
  await page.waitForFunction(() => window.fixture.state.immersiveActive);
  const fontCommands = revision => [
    { action: 'fontChunk', index: 0, offset: 0, complete: true, data: font, revision },
    { action: 'applyFonts', revision },
  ];
  if (font) assert.deepEqual(await page.evaluate(() => window.fixture.fonts), fontCommands(1));
  await page.evaluate(() => {
    Object.assign(window.fixture.state, { time: 26.5, paused: true });
    dispatchEvent(new Event('quest-playback-clock'));
  });
  await page.waitForFunction(() => window.fixture.reports.some(r => r.path.endsWith('/Progress') && r.PositionTicks === 265_000_000 && r.IsPaused));
  if (renewInHeadset) {
    await page.evaluate(returning => { window.fixture.returning = returning; }, scenario === 'lateReturn');
    if (lateTimers) await page.evaluate(() => {
      // Jump the panel's wall clock into the renewal window. Its original
      // 45-second monotonic timer cannot fire within this assertion's timeout.
      const until = window.fixture.grants[0].expiresAtMs;
      const shift = until - 12000 - new Date().getTime();
      Date.now = () => new Date().getTime() + shift;
      for (let i = 0; i < 3; i++) dispatchEvent(new Event('quest-playback-clock'));
    });
    await page.waitForFunction(() => window.fixture.renewals.length === 1, null, lateTimers ? { timeout: 8000 } : {});
    if (scenario === 'lateReturn') {
      await page.waitForFunction(() => window.fixture.grants.length === 2 && window.fixture.captions.length === 2);
      const current = await page.evaluate(() => window.fixture);
      assert.equal(current.grants[1].seconds, 32.75);
      assert.equal(current.grants[1].paused, true);
      assert.equal(current.grants[1].url, current.renewals[0].url);
    } else {
      if (lateTimers) await page.evaluate(() => {
        const until = window.fixture.grants[0].expiresAtMs;
        const shift = until + 500 - new Date().getTime();
        Date.now = () => new Date().getTime() + shift;
        dispatchEvent(new Event('quest-playback-clock'));
      });
      await page.waitForFunction(() => Date.now() > window.fixture.grants[0].expiresAtMs + 300);
      const current = await page.evaluate(() => window.fixture);
      assert.equal(current.grants.length, 1);
      assert.equal(current.state.immersiveActive, true);
      assert.equal(current.state.time, 26.5);
      assert.equal(current.entries[0].subtitleDistanceMetres, 2);
      assert.doesNotMatch(JSON.stringify(current.entries[0]), /ApiKey|library-fixture-key|https?:/);
      assert.equal(new URL(current.renewals[0].url).searchParams.get('lease'), 'second');
      assert.equal(new URL(JSON.parse(current.renewals[0].subtitleSource).url).searchParams.get('lease'), 'second');
      if (pair) {
        const second = current.controls.filter(item => item.action === 'load');
        assert.deepEqual(second.map(item => item.revision), [1]);
        const newSource = new URL(JSON.parse(current.renewals[0].secondarySubtitleSource).url);
        assert.equal(newSource.searchParams.get('lease'), 'second');
        assert.equal(newSource.pathname, new URL(JSON.parse(second[0].source).url).pathname);
        const first = JSON.parse(current.renewals[0].subtitleSource);
        if (sami) {
          assert.equal(newSource.href, first.url);
          assert.deepEqual([first.sami.channel, JSON.parse(current.renewals[0].secondarySubtitleSource).sami.channel], [0, 1]);
        } else assert.notEqual(newSource.pathname, new URL(first.url).pathname);
      }
      await page.evaluate(pair => {
        if (pair) window.fixture.state.headsetSubtitles = { primary: -3, secondary: -2, primaryDelay: 110, secondaryDelay: -540,
          layout: { mode: 'bar', lock: 'secondary', primaryMargin: 7, secondaryMargin: -3 } };
        Object.assign(window.fixture.state, { immersiveActive: false, immersiveAvailable: true, trackRevision: 2,
          documentRevision: 2, paused: true, time: 32.75 });
        dispatchEvent(new Event('quest-playback-clock'));
      }, pair);
      await page.waitForFunction(() => window.fixture.captions.length === 2);
      if (pair) await page.waitForFunction(() => window.fixture.controls.some(item => item.revision === 2 && item.layout?.mode === 'bar'));
      if (font) {
        await page.waitForFunction(() => window.fixture.fonts.some(item => item.revision === 2 && item.action === 'applyFonts'));
        assert.deepEqual(await page.evaluate(() => window.fixture.fonts), [...fontCommands(1), ...fontCommands(2)]);
      }
    }
    await page.getByRole('button', { name: 'Stop playback' }).click();
    await play.waitFor();
    const result = await page.evaluate(() => window.fixture);
    assert.equal(result.profiles.length, 1);
    assert.equal(result.entries.length, 1);
    assert.equal(result.renewals.length, 1);
    if (pair) {
      const restored = result.controls.filter(command => command.revision === 2);
      assert.equal(result.captions[1].source, result.renewals[0].secondarySubtitleSource);
      assert.equal(restored.find(command => command.action === 'load').source, result.renewals[0].subtitleSource);
      assert.equal(restored.find(command => command.action === 'primaryDelay').milliseconds, 110);
      assert.equal(restored.find(command => command.action === 'delay').milliseconds, -540);
      assert.deepEqual(restored.find(command => command.action === 'layout').layout,
        { mode: 'bar', lock: 'secondary', primaryMargin: 7, secondaryMargin: -3 });
      assert.ok(result.reports.every(entry => !Object.hasOwn(entry, 'SecondarySubtitleStreamIndex')));
    } else assert.equal(result.captions[1].source, result.renewals[0].subtitleSource);
    assert.deepEqual(result.reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path),
      ['Sessions/Playing', 'Sessions/Playing/Stopped']);
    assert.equal(result.reports.at(-1).PositionTicks, 327_500_000);
    assert.equal(result.reports.at(-1).SubtitleStreamIndex, sami ? undefined : pair ? 19 : 7);
    assert.equal(result.reports.at(-1).IsPaused, true);
    assert.deepEqual(errors, []);
    return;
  }
  await page.evaluate(headsetViewFailed => {
    Object.assign(window.fixture.state, { immersiveActive: false, immersiveAvailable: true, headsetViewFailed,
      trackRevision: 2, documentRevision: 2 });
    dispatchEvent(new Event('quest-playback-clock'));
  }, scenario === 'errors');
  await page.waitForFunction(() => window.fixture.captions.length === 2);
  if (scenario === 'errors') {
    await page.getByRole('alert').filter({ hasText: 'Could not play the video in immersive mode.' }).waitFor();
    assert.deepEqual(await page.evaluate(() => [window.fixture.state.time, window.fixture.state.paused,
      window.fixture.reports.filter(entry => entry.path.endsWith('/Stopped')).length]), [26.5, true, 0]);
    await openPanel(page, 'headset');
    await enter.click();
    await page.waitForFunction(() => window.fixture.entries.length === 2 && window.fixture.state.immersiveActive);
    await page.evaluate(() => {
      Object.assign(window.fixture.state, { immersiveActive: false, immersiveAvailable: false,
        networkPlaybackError: 'media-http-403', time: 0, paused: true, documentRevision: 3 });
      dispatchEvent(new Event('quest-playback-clock'));
    });
    const card = page.locator('.mm-player-error-card');
    await card.getByRole('alert').filter({ hasText: 'HTTP 403' }).waitFor();
    await card.getByRole('button', { name: 'Retry' }).waitFor();
    assert.equal(await card.getByRole('button', { name: 'Try server transcode' }).count(), 0);
    await card.getByRole('button', { name: 'Diagnostic details' }).click();
    assert.doesNotMatch(await card.innerText(), /ApiKey|library-fixture-key|\/private\/|https?:/);
    const result = await page.evaluate(() => window.fixture);
    assert.deepEqual([result.profiles.length, result.grants.length, result.entries.length], [1, 1, 2]);
    assert.deepEqual(result.captions.map(c => c.revision), [1, 2]);
    assert.deepEqual(result.reports.filter(r => !r.path.endsWith('/Progress')).map(r => r.path),
      ['Sessions/Playing', 'Sessions/Playing/Stopped']);
    assert.equal(result.reports.at(-1).PositionTicks, 0);
    assert.equal(result.reports.at(-1).IsPaused, true);
    assert.deepEqual(errors, []);
    return;
  }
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
