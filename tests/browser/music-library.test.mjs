import { videoBack } from './playback-controls.mjs';
import { libraryCard } from './library-controls.mjs';
import { keyboardInset } from './keyboard.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { createMusicFixture } from '../integration/music-source.mjs';

for (const scenario of ['album', 'quality', 'playlist', 'playlist-casting', 'playlist-mix', 'mix', 'genre-mix']) test(scenario === 'playlist-casting'
  ? 'a read-only music playlist casts the selected occurrence to an audio device across page boundaries'
  : scenario === 'genre-mix'
  ? 'music genre search opens matching tracks and plays a mix from the selected genre'
  : scenario === 'playlist-mix'
  ? 'a read-only playlist starts its own mix after cancellation and rechecks just the displayed page'
  : scenario === 'mix'
  ? 'an instant mix preserves the old queue through cancellation, empty results and failures before playing in source order'
  : scenario === 'playlist'
  ? 'playing a repeated playlist member crosses a page boundary and restores the same occurrence and edition'
  : scenario === 'quality'
  ? 'the music quality menu preserves the paused lyric, releases the old encoding and restores the original edition'
  : 'multi-disc playback survives library navigation, seeks to authorized lyrics and restores a paused queue', { timeout: 90_000 }, async t => {
  const quality = scenario === 'quality';
  const user = '1'.repeat(32), token = 'music-test-token', fixture = createMusicFixture(user, token);
  const playlist = { Id: '7'.repeat(32), Name: 'Evening concert', Type: 'Playlist', IsFolder: true, Etag: 'concert-1' };
  const genre = { Id: '8'.repeat(32), Name: 'Chamber music', Type: 'MusicGenre' };
  const pages = [], casts = [];
  let grants = 0;
  const film = { Id: '9'.repeat(32), Type: 'Movie', Name: 'Listening room', RunTimeTicks: 600_000_000 };
  const { intro, main, reports, reads, opened, discReads, lyricReads } = fixture;
  const artistPages = [], firstAppend = Promise.withResolvers();
  const mixRequests = [];
  function unfinishedPage(name) {
    const received = Promise.withResolvers(), closed = Promise.withResolvers();
    return {
      received: received.promise,
      hold(res) {
        res.once('close', () => closed.resolve(res.writableFinished));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.write('{"Items":[');
        received.resolve();
      },
      async verifyClosed() {
        const timeout = new Promise((_, reject) => AbortSignal.timeout(10000).addEventListener('abort',
          () => reject(Error(name + ' response was still open after cancellation')), { once: true }));
        assert.equal(await Promise.race([closed.promise, timeout]), false);
      },
    };
  }
  const mix = unfinishedPage('Instant mix'), review = unfinishedPage('Playlist review');
  const tailRequests = [];
  if (quality) fixture.transcode = (wave, rate, ticks) => execFileSync('ffmpeg', [
    '-v', 'error', '-i', 'pipe:0', '-ss', String(ticks / 1e7), '-vn', '-ar', '44100', '-c:a', 'libmp3lame',
    '-b:a', String(rate), '-f', 'mp3', 'pipe:1'], { input: wave });
  else { fixture.lyrics = 'forbidden'; fixture.elementOnly = true; }
  const server = await createServer({ root: fileURLToPath(new URL('../../apps/web', import.meta.url)), logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, plugins: [{
      name: 'music-source-fixture',
      configureServer(vite) {
        vite.middlewares.use('/music-source', async (req, res) => {
          const url = new URL(req.url, 'http://localhost'), path = url.pathname, params = url.searchParams;
          const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
          if (path === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
          if (path === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Listener' }, AccessToken: token, ServerId: 'music-server' });
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
          if (path === '/Sessions') {
            assert.equal(params.get('controllableByUserId'), user);
            return json(['Audio', 'Video'].map(type => ({ Id: 'receiver-' + type, DeviceId: 'target-' + type,
              UserId: user, Client: 'Stereo', ServerId: 'music-server', DeviceName: type + ' room', PlayableMediaTypes: [type],
              IsActive: true, SupportsRemoteControl: true })));
          }
          if (path === '/Sessions/receiver-Audio/Playing') {
            assert.equal(req.method, 'POST');
            casts.push(Object.fromEntries(params));
            return res.writeHead(204).end();
          }
          if (quality && path === '/Audio/' + main + '/stream.mp3' && params.get('AudioBitrate') === '96000') {
            tailRequests.push(params.get('PlaySessionId'));
            if (tailRequests.length === 1) return json({ message: 'Encoder unavailable' }, 503);
          }
          if (path === '/Artists' && params.get('SearchTerm') === 'Live') {
            const offset = Number(params.get('StartIndex'));
            artistPages.push(offset);
            if (offset === 40 && artistPages.length === 2) {
              await firstAppend.promise;
              return json({}, 503);
            }
            const artists = Array.from({ length: 45 }, (_, i) => ({
              Id: i === 40 ? '2'.repeat(32) : i.toString(16).padStart(32, '0'), Type: 'MusicArtist', Name: 'Live ' + (i + 1),
            }));
            return json({ Items: artists.slice(offset, offset + 40), TotalRecordCount: artists.length });
          }
          if (scenario === 'genre-mix' && (path === '/MusicGenres' || params.has('GenreIds'))) {
            if (!req.headers.authorization?.includes('Token="' + token + '"') || params.get('UserId') !== user) return json({}, 401);
            assert.equal(params.get('IncludeItemTypes'), 'Audio');
            if (path === '/MusicGenres') {
              const items = params.get('SearchTerm') === 'chamber' ? [genre] : [genre, { ...genre, Id: '2'.repeat(32), Name: 'Folk' }];
              return json({ Items: items, TotalRecordCount: items.length });
            }
            assert.equal(params.get('GenreIds'), genre.Id);
            return json({ Items: [{ Id: main, Type: 'Audio', Name: 'Finale', RunTimeTicks: 200000000 }], TotalRecordCount: 1 });
          }
          if (fixture.respond(path.slice(1), params, req, res, body)) return;
          if (!req.headers.authorization?.includes('Token="' + token + '"')) return json({}, 401);
          if (scenario.endsWith('mix') && path.endsWith('/InstantMix')) {
            if (params.get('UserId') !== user || params.get('Limit') !== '200') return json({}, 400);
            mixRequests.push(path.split('/')[2]);
            if (scenario !== 'genre-mix' && mixRequests.length === 1) return json({ Items: [], TotalRecordCount: 0 });
            if (mixRequests.length === 2) return json({}, 503);
            if (mixRequests.length === 3) return mix.hold(res);
            return json({ Items: [
              { Id: main, Type: 'Audio', Name: 'Finale', RunTimeTicks: 200000000, IndexNumber: 2 },
              { Id: intro, Type: 'Audio', Name: 'Prelude', RunTimeTicks: 7000000, IndexNumber: 1 },
            ], TotalRecordCount: 2 });
          }
          if (scenario.startsWith('playlist')) {
            if (path === '/Users/' + user) return json({ Id: user, Configuration: {} });
            if (path === '/UserViews') return json({ Items: [{ Id: '8'.repeat(32), Name: 'Recitals', CollectionType: 'music' }] });
            if (path === '/DisplayPreferences/usersettings') return json({ CustomPrefs: Object.fromEntries(
              Array.from({ length: 10 }, (_, index) => ['homesection' + index, index ? 'none' : 'resume'])) });
            if (path.endsWith('/Items/Resume')) return json({ Items: [], TotalRecordCount: 0 });
            if (path === '/Users/' + user + '/Items' && params.get('IncludeItemTypes') === 'Playlist')
              return json({ Items: [playlist], TotalRecordCount: 1 });
            if (path === '/Users/' + user + '/Items/' + playlist.Id) return json(playlist);
            if (path === '/Playlists/' + playlist.Id + '/Users/' + user) {
              grants++;
              return json({ UserId: user, CanEdit: false });
            }
            if (path === '/emby/Playlists/' + playlist.Id + '/Items') {
              const offset = Number(params.get('StartIndex'));
              pages.push(offset);
              if (scenario === 'playlist-mix' && mixRequests.length === 4) return review.hold(res);
              const tracks = Array.from({ length: 42 }, (_, index) => {
                const Id = index % 5 === 4 ? intro : main;
                return { Id, MediaSourceId: Id, PlaylistItemId: 'p' + String(index).padStart(32, '0'), Type: 'Audio', Name: 'Encore ' + (index + 1),
                  RunTimeTicks: Id === intro ? 7_000_000 : 200_000_000 };
              });
              return json({ Items: tracks.slice(offset, offset + 40), StartIndex: offset, TotalRecordCount: tracks.length });
            }
          }
          if (path === '/Users/' + user + '/Items') {
            const items = params.get('IncludeItemTypes') === 'Movie' ? [film] : [];
            return json({ Items: items, TotalRecordCount: items.length });
          }
          if (path === '/Users/' + user + '/Items/' + film.Id) return json(film);
          if (path === '/Items/' + film.Id + '/PlaybackInfo') return json({}, 403);
          return json({}, 404);
        });
      },
    }] });
  let browser;
  t.after(async () => { await browser?.close(); await server.close(); });
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch();
  const page = await browser.newPage({ locale: 'en-US' });
  const mini = page.locator('.music-player.compact');
  const more = () => mini.getByRole('button', { name: /More actions for/ }).click();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(12_000);
  if (quality) await page.addInitScript(() => {
    window.scheduled = [];
    const play = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when, offset, ...args) {
      window.scheduled.push({ when, offset, context: this.context, duration: this.buffer.duration, scheduled: this.context.currentTime });
      return play.call(this, when, offset, ...args);
    };
  });
  await page.goto(origin);
  const button = name => page.getByRole('button', { name, exact: true });
  const stopped = () => once(fixture.events, 'Sessions/Playing/Stopped', { signal: AbortSignal.timeout(12_000) });
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(origin + '/music-source');
  await page.getByLabel('Username').fill('Listener');
  await button('Sign in').click();
  const bar = page.locator('.home-bar');
  await button('Library').waitFor();
  const scope = await bar.locator('.mm-brand-capsule-peer').innerText();
  const destinations = await bar.locator('nav button').allTextContents();
  await button('Library').click();
  if (scenario.startsWith('playlist')) {
    await button('Your playlists').click();
    await button('Evening concert').click();
    const sheet = page.getByRole('dialog', { name: playlist.Name, exact: true });
    if (scenario === 'playlist-casting') {
      const member = sheet.locator('[data-member="39"]');
      assert.equal(await member.getByRole('button', { name: /Remove|Move up|Move down/ }).count(), 0);
      await member.getByRole('button', { name: 'Play on another device', exact: true }).click();
      const sending = page.getByRole('dialog', { name: 'Play on another device' });
      await sending.getByRole('heading', { name: /Audio room/ }).waitFor();
      assert.equal(await sending.getByText('Video room').count(), 0);
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/Sessions/receiver-Audio/Playing')),
        sending.getByRole('button', { name: 'Play from here' }).click(),
      ]);
      assert.deepEqual(pages, [0, 0, 40]);
      assert.deepEqual(casts, [{ itemIds: Array.from({ length: 42 }, (_, i) => i % 5 === 4 ? intro : main).join(','),
        mediaSourceId: intro, startIndex: '39', startPositionTicks: '0', playCommand: 'PlayNow' }]);
      assert.deepEqual(opened, []);
      assert.deepEqual(errors, []);
      return;
    }
    if (scenario === 'playlist-mix') {
      await page.setViewportSize({ width: 360, height: 640 });
      const start = sheet.getByRole('button', { name: 'Instant mix', exact: true });
      await start.click();
      await sheet.getByText('No songs matched this selection.').waitFor();
      await start.click();
      await sheet.getByText(/Your queue is unchanged/).waitFor();
      await start.click();
      await mix.received;
      await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
      await mix.verifyClosed();
      assert.deepEqual(opened, []);
      await start.click();
      await review.received;
      await sheet.getByRole('button', { name: 'Cancel', exact: true }).click();
      await review.verifyClosed();
      assert.deepEqual(opened, []);
      await start.click();
      await page.waitForFunction(() => document.querySelector('.music-item[aria-current] strong')?.textContent === 'Finale'
        && document.querySelector('audio')?.currentTime > 0);
      await button('Pause').click();
      assert.deepEqual(mixRequests, Array(5).fill(playlist.Id));
      assert.deepEqual(pages, [0, 0, 0]);
      assert.equal(grants, 1);
      assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Finale', 'Prelude']);
      await page.setViewportSize({ width: 1280, height: 720 });
      await Promise.all([stopped(), button('Stop playback').click()]);
      assert.deepEqual(errors, []);
      return;
    }
    await sheet.locator('[data-member="39"] .member').click();
    const current = page.locator('.music-item[aria-current] strong');
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return document.querySelectorAll('.music-item')[40]?.hasAttribute('aria-current') && audio && !audio.paused && audio.currentTime > 0;
    });
    assert.equal(await current.innerText(), 'Encore 41');
    assert.equal(await page.locator('.music-item').count(), 42);
    assert.deepEqual(pages, [0, 0, 40]);
    assert.equal(grants, 1, 'Playback reads must not request write privileges on each page');
    assert.deepEqual(opened.slice(0, 2), [intro, main]);
    assert.deepEqual(fixture.plans.slice(0, 2).map(plan => plan.MediaSourceId), [intro, main]);
    assert.deepEqual(reports.filter(event => event.path === '/Sessions/Playing/Stopped').map(event => event.ItemId), [intro]);
    await button('Pause').click();
    await Promise.all([stopped(), bar.getByRole('button', { name: 'Files', exact: true }).click()]);
    const prior = opened.length;
    await page.reload();
    await mini.waitFor();
    await more();
    await button('Queue (42)').click();
    assert.equal(await current.innerText(), 'Encore 41');
    assert.equal(await page.locator('.music-item').count(), 42);
    assert.equal(opened.length, prior);
    assert.equal(await page.locator('audio').getAttribute('src'), null);
    await button('Play').click();
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return audio && !audio.paused && audio.currentTime > 0;
    });
    assert.equal(fixture.plans[prior]?.MediaSourceId, main);
    assert.equal(await current.innerText(), 'Encore 41');
    await Promise.all([stopped(), button('Stop playback').click()]);
    await page.locator('.music-player').waitFor({ state: 'detached' });
    assert.deepEqual(errors, []);
    return;
  }
  await button('Music').click();
  await page.locator('.music-library').waitFor();
  assert.equal(await bar.locator('.mm-brand-capsule-peer').innerText(), scope);
  assert.deepEqual(await bar.locator('nav button').allTextContents(), destinations);
  assert.deepEqual(await bar.locator('nav [aria-current=page]').allTextContents(), ['Library']);
  await bar.locator('.app-settings').waitFor();
  if (scenario === 'genre-mix') {
    await button('Genres').click();
    await button('Folk').waitFor();
    const search = page.getByRole('searchbox');
    await search.fill('chamber');
    await search.press('Enter');
    await button('Folk').waitFor({ state: 'detached' });
    await button('Chamber music').click();
    await page.locator('.music-item strong', { hasText: 'Finale' }).waitFor();
    await page.keyboard.press('Escape');
    await button('Chamber music').waitFor();
    assert.equal(await search.inputValue(), 'chamber');
    const row = page.locator('.music-row').filter({ hasText: 'Chamber music' });
    await row.getByRole('button', { name: 'Instant mix', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('.music-item[aria-current] strong')?.textContent === 'Finale'
      && document.querySelector('audio')?.currentTime > 0);
    assert.deepEqual(mixRequests, [genre.Id]);
    assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Finale', 'Prelude']);
    await Promise.all([stopped(), button('Stop playback').click()]);
    assert.deepEqual(errors, []);
    return;
  }
  await button('The Quartet').click();
  await button('Two Sides The Quartet').waitFor();
  if (scenario === 'mix') {
    await page.setViewportSize({ width: 360, height: 640 });
    await button('Two Sides The Quartet').click();
    await button('Add album to queue').click();
    await button('Queue (2)').waitFor();
    const row = page.locator('.music-row').filter({ hasText: 'Finale' });
    const run = async () => {
      await row.getByRole('button', { name: /More actions for/ }).click();
      await page.locator('.more-actions').getByRole('button', { name: 'Instant mix' }).click();
    };
    const notice = page.locator('.music-mix-notice');
    await run();
    await notice.getByText('No songs matched this selection.').waitFor();
    await notice.getByRole('button', { name: 'Retry' }).click();
    await notice.getByText(/Your queue is unchanged/).waitFor();
    await notice.getByRole('button', { name: 'Retry' }).click();
    await mix.received;
    await notice.getByRole('button', { name: 'Cancel' }).click();
    await mix.verifyClosed();
    await notice.waitFor({ state: 'detached' });
    assert.deepEqual(opened, []);
    assert.equal(await button('Queue (2)').getAttribute('aria-pressed'), 'false');
    await run();
    await page.waitForFunction(() => document.querySelector('.music-item[aria-current] strong')?.textContent === 'Finale'
      && document.querySelector('audio')?.currentTime > 0);
    await button('Pause').click();
    assert.deepEqual(mixRequests, [main, main, main, main]);
    assert.equal(opened[0], main);
    assert.equal(await button('Queue (2)').getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Finale', 'Prelude']);
    await page.setViewportSize({ width: 1280, height: 720 });
    await Promise.all([stopped(), button('Stop playback').click()]);
    assert.deepEqual(reports.filter(report => report.path === '/Sessions/Playing').map(report => report.ItemId), [main]);
    assert.deepEqual(errors, []);
    return;
  }
  await page.keyboard.press('Escape');
  await button('The Quartet').and(page.locator(':focus')).waitFor();
  if (!quality) {
    const pane = page.locator('.music-library'), focus = page.locator(':focus');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole('searchbox').fill('Live');
    await page.keyboard.press('Enter');
    await button('Live 1').and(focus).waitFor();
    const moreArtists = button('Load more');
    await moreArtists.scrollIntoViewIfNeeded();
    try {
      await moreArtists.press('Enter');
      await pane.locator('.mm-load-button[aria-busy=true]:focus').waitFor();
      await page.keyboard.press('Enter');
    } finally { firstAppend.resolve(); }
    await button('Retry').and(focus).waitFor();
    assert.equal(await moreArtists.count(), 0);
    assert.ok(await pane.evaluate(panel => {
      const notice = panel.querySelector('[role=alert]').getBoundingClientRect();
      return notice.top >= panel.querySelector('.library-navigation').getBoundingClientRect().bottom &&
        notice.bottom <= panel.getBoundingClientRect().bottom + 1;
    }), 'The error and retry control should be visible next to the last artist');
    await page.keyboard.press('Enter');
    const artist = button('Live 41').and(focus);
    await artist.waitFor();
    const top = await pane.evaluate(panel => panel.scrollTop);
    await page.keyboard.press('Enter');
    await button('Two Sides The Quartet').waitFor();
    await page.keyboard.press('Escape');
    await artist.waitFor();
    assert.equal(await pane.evaluate(panel => panel.scrollTop), top);
    assert.equal(await pane.locator('.music-item').count(), 45);
    assert.deepEqual(artistPages, [0, 40, 40]);
    await page.setViewportSize({ width: 1280, height: 720 });
  }
  await page.keyboard.press('Control+k');
  await page.getByRole('searchbox').fill('quart');
  if (!quality) {
    await page.setViewportSize({ width: 568, height: 320 });
    await keyboardInset(page, 152);
  }
  const emptyResults = await page.locator('.music-library').evaluateHandle(pane => {
    let flashed = false;
    const observer = new MutationObserver(records => {
      if (records.some(record => [...record.addedNodes].some(node => node.matches?.('.mm-empty-state')))) flashed = true;
    });
    observer.observe(pane, { childList: true });
    return () => { observer.disconnect(); return flashed; };
  });
  await page.keyboard.press('Enter');
  await button('The Quartet').and(page.locator(':focus')).waitFor();
  if (!quality) {
    assert.ok(await button('The Quartet').evaluate(item => item.getBoundingClientRect().bottom <= 168));
    await keyboardInset(page, 0);
  }
  assert.equal(await emptyResults.evaluate(finish => finish()), false, 'A pending artist search must never flash no results');
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('searchbox').inputValue(), '');
  await page.setViewportSize({ width: 568, height: 320 });
  await button('Tracks').click();
  await page.getByRole('searchbox', { name: 'Search tracks' }).fill('Moonlight');
  if (!quality) await keyboardInset(page, 152);
  await page.keyboard.press('Enter');
  await button('Clear search').waitFor();
  await page.locator('.music-library').getByText('No tracks found.').waitFor();
  assert.ok(await button('Clear search').evaluate(button => {
    const box = button.getBoundingClientRect();
    return button === document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
  }), 'No scrolling should be needed to recover from an empty search');
  if (!quality) {
    assert.ok(await button('Clear search').evaluate(item => item.getBoundingClientRect().bottom <= 168));
    await page.setViewportSize({ width: 320, height: 568 });
    await keyboardInset(page, 318);
    for (const control of [page.getByRole('searchbox'), button('Clear search')]) {
      assert.ok(await control.evaluate(element => {
        const box = element.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= 250 && box.width >= 44 && box.height >= 44;
      }));
    }
  }
  await button('Clear search').click();
  await keyboardInset(page, 0);
  await page.getByRole('searchbox').and(page.locator(':focus')).waitFor();
  assert.equal(await page.getByRole('searchbox').inputValue(), '');
  await page.setViewportSize({ width: 1280, height: 720 });
  await button('Artists').click();
  await button('The Quartet').click();
  await button('Two Sides The Quartet').click();
  await page.getByRole('heading', { name: 'Disc 2', exact: true }).waitFor();
  await page.setViewportSize({ width: 274, height: 488 });
  assert.ok(await page.locator('.music-library .library-detail-actions').evaluate(actions => {
    const buttons = [...actions.querySelectorAll('button')];
    const row = actions.getBoundingClientRect();
    const label = actions.querySelector('.choice-trigger span');
    return label.scrollWidth === label.clientWidth && buttons.length === 3 && buttons.every(button => {
      const box = button.getBoundingClientRect();
      return box.left >= row.left && box.right <= row.right && box.height >= 44 &&
        Math.abs(box.y + box.height / 2 - (row.y + row.height / 2)) <= 1;
    });
  }), 'Disc selection, play and queue stay on one row');
  assert.equal(await page.locator('.music-item .music-time').first().innerText(), '0:01');
  await page.setViewportSize({ width: 1280, height: 720 });
  await button('Discs All discs').click();
  await page.getByRole('option', { name: 'Disc 2' }).click();
  assert.equal(await page.getByText('Prelude', { exact: true }).count(), 0);
  assert.equal(await page.locator('.music-list h2').count(), 0, 'The selected disc is already named by the filter');
  assert.equal(await page.locator('.music-item .music-time').innerText(), '0:20');
  await button('Add disc to queue').click();
  await button('Add disc to queue').click();
  await button('Queue (2)').click();
  assert.equal(await page.getByText('Finale', { exact: true }).count(), 2);
  await page.locator('.music-row').nth(1).getByRole('button', { name: 'Play on another device', exact: true }).click();
  const sending = page.getByRole('dialog', { name: 'Play on another device' });
  await sending.getByRole('heading', { name: /Audio room/ }).waitFor();
  for (const name of ['Start playback', 'Play from here']) {
    await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/Sessions/receiver-Audio/Playing')),
      sending.getByRole('button', { name, exact: true }).click(),
    ]);
    await page.waitForFunction(() => !!document.querySelector('.playback-devices .start[aria-disabled=false]'));
  }
  assert.deepEqual(casts, [
    { itemIds: main, startPositionTicks: '0', playCommand: 'PlayNow' },
    { itemIds: main + ',' + main, startIndex: '1', startPositionTicks: '0', playCommand: 'PlayNow' },
  ]);
  assert.deepEqual(opened, []);
  await page.keyboard.press('Escape');
  await sending.waitFor({ state: 'hidden' });
  assert.equal(await button('Remove from queue').count(), 2, await page.locator('.music-library').innerText());
  const firstCopy = await page.locator('.music-item').first().elementHandle();
  await button('Move item down').first().press('Enter');
  await page.waitForFunction(item => item === document.querySelectorAll('.music-item')[1] && item === document.activeElement, firstCopy);
  await button('Remove from queue').last().press('Enter');
  await page.locator('.music-item:focus').waitFor();
  assert.equal(await firstCopy.evaluate(item => item.isConnected), false, 'Remove only the moved occurrence');
  await button('Remove from queue').press('Enter');
  await button('Queue').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await button('Add disc to queue').waitFor();
  await page.keyboard.press('Escape');
  await button('Two Sides The Quartet').and(page.locator('.music-item:focus')).waitFor();
  await page.keyboard.press('Escape');
  await button('The Quartet').and(page.locator(':focus')).waitFor();
  assert.deepEqual(discReads, ['0'], 'Returning from the queue preserves the album and selected disc');
  await button('Artists').click();
  await button('The Quartet').click();
  await button('Two Sides The Quartet').click();
  await button('Play album').click();
  await page.waitForFunction(() => document.querySelector('.music-player strong')?.textContent === 'Finale'
    && Number(document.querySelector('.music-player input[type=range]')?.value) > 0);
  assert.equal(await page.locator('.music-item[aria-current] strong').innerText(), 'Finale');
  assert.equal(await page.locator('.mm-listening-sub').innerText(), 'The Quartet · Two Sides');
  const original = await page.locator('.music-player audio').elementHandle();
  if (quality) {
    const timing = await page.evaluate(() => {
      const [a, b] = window.scheduled;
      return { sameClock: a?.context === b?.context, starts: window.scheduled.length, state: b?.context.state,
        scheduledBeforeStart: b && b.when > b.scheduled, gapSamples: b && (b.when - a.when - a.duration) * a.context.sampleRate };
    });
    t.diagnostic('Gapless album ' + JSON.stringify(timing));
    assert.ok(timing.sameClock && timing.starts === 2 && timing.state === 'running' && timing.scheduledBeforeStart);
    assert.ok(Math.abs(timing.gapSamples) < 0.5);
    assert.deepEqual(opened, [intro, main]);
    assert.deepEqual(reads, [intro, main]);
    await button('Pause').click();
    await button('Lyrics').click();
    await button('Last verse').click();
    await page.waitForFunction(() => window.scheduled.at(-1)?.offset === 8.25 && window.scheduled[0].context.state === 'suspended');
    async function choose(label) {
      await button('Playback settings').click();
      const field = page.getByRole('group', { name: 'Audio quality' });
      await field.getByRole('button', { expanded: false }).click();
      await field.getByRole('option', { name: label, exact: true }).click();
      await page.keyboard.press('Escape');
    }
    await choose('MP3 · 128 kbps');
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return audio?.currentSrc.includes('stream.mp3') && audio.readyState >= 1 && audio.paused && audio.currentTime === 0;
    });
    await page.waitForFunction(() => window.scheduled[0].context.state === 'closed');
    const locked = fixture.plans.at(-1);
    assert.equal(locked.lastReport.path, '/Sessions/Playing/Stopped');
    assert.equal(locked.lastReport.PositionTicks, 82_500_000);
    assert.equal(locked.StartTimeTicks, locked.lastReport.PositionTicks);
    assert.equal(locked.MaxStreamingBitrate, 128000);
    assert.equal(locked.MediaSourceId, main);
    assert.equal(await page.getByRole('slider', { name: 'Seek', exact: true }).inputValue(), '8.25');
    await button('Play').click();
    await page.locator('.music-lyrics [aria-current="time"]').filter({ hasText: 'Echo' }).waitFor();
    await button('Pause').click();
    await choose('Original');
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return audio?.currentSrc.includes('Static=true') && audio.currentTime >= 9.25 && audio.paused;
    });
    const originalPlan = fixture.plans.at(-1);
    assert.equal(originalPlan.released, 1);
    assert.equal(originalPlan.lastReport.PlaySessionId, locked.PlaySessionId);
    assert.equal(originalPlan.StartTimeTicks, originalPlan.lastReport.PositionTicks);
    assert.equal(originalPlan.MediaSourceId, main);
    assert.ok(fixture.release[0].includes(locked.PlaySessionId));
    await button('Play').click();
    await page.waitForFunction(() => document.querySelector('audio')?.currentTime > 9.75);
    await button('Pause').click();
    await button('Coda').click();
    await page.waitForFunction(() => document.querySelector('audio')?.currentTime === 18.5);
    await choose('MP3 · 96 kbps');
    const seek = page.getByRole('slider', { name: 'Seek', exact: true });
    await page.waitForFunction(() => {
      const audio = document.querySelector('audio');
      return !audio?.currentSrc.includes('Static=true') && audio?.readyState >= 2 && audio.paused && !audio.seeking;
    });
    await button('Playback settings').click();
    await page.getByRole('group', { name: 'Audio quality' }).getByRole('button', { name: /96 kbps/, disabled: false }).waitFor();
    await page.keyboard.press('Escape');
    const tail = fixture.plans.at(-1);
    const interrupted = fixture.plans.at(-2);
    assert.deepEqual(tailRequests, [interrupted.PlaySessionId, tail.PlaySessionId]);
    assert.notEqual(interrupted.PlaySessionId, tail.PlaySessionId);
    assert.equal(interrupted.StartTimeTicks, tail.StartTimeTicks);
    assert.equal(interrupted.MediaSourceId, main);
    assert.equal(tail.MediaSourceId, main);
    assert.equal(interrupted.MaxStreamingBitrate, tail.MaxStreamingBitrate);
    assert.equal(tail.released, interrupted.released + 1);
    assert.ok(fixture.release[interrupted.released].includes(interrupted.PlaySessionId));
    assert.ok(!reports.some(report => report.PlaySessionId === interrupted.PlaySessionId));
    assert.equal(tail.StartTimeTicks, 150_000_000);
    assert.equal(tail.lastReport.PlaySessionId, originalPlan.PlaySessionId);
    assert.equal(tail.lastReport.PositionTicks, 185_000_000);
    assert.equal(tail.MaxStreamingBitrate, 96000);
    const decoder = await page.locator('audio').evaluate(audio => ({
      position: audio.currentTime, seekable: audio.seekable.length, duration: audio.duration,
    }));
    assert.ok(await page.locator('audio').evaluate(audio => audio.currentSrc.startsWith('blob:')));
    assert.ok(Math.abs(decoder.position - 3.5) < 0.05, JSON.stringify(decoder));
    assert.equal(await seek.inputValue(), '18.5');
    const [[started]] = await Promise.all([
      once(fixture.events, 'Sessions/Playing', { signal: AbortSignal.timeout(12_000) }),
      button('Play').click(),
    ]);
    assert.equal(started.PlaySessionId, tail.PlaySessionId);
    assert.ok(started.PositionTicks >= 185_000_000 && started.PositionTicks < 190_000_000, JSON.stringify(started));
    await page.waitForFunction(() => document.querySelector('audio')?.currentTime > 3.75);
    const [[paused]] = await Promise.all([
      once(fixture.events, 'Sessions/Playing/Progress', { signal: AbortSignal.timeout(12_000) }),
      button('Pause').click(),
    ]);
    await button('Play').waitFor();
    assert.equal(paused.PlaySessionId, tail.PlaySessionId);
    assert.ok(paused.IsPaused && paused.PositionTicks >= 187_500_000, JSON.stringify(paused));
    const at = await page.locator('audio').evaluate(audio => 15 + audio.currentTime);
    const displayed = Number(await seek.inputValue());
    t.diagnostic(JSON.stringify({ decoder, at, displayed, reported: paused.PositionTicks / 1e7 }));
    assert.ok(Math.abs(displayed - at) < 0.01 && Math.abs(1e-7 * paused.PositionTicks - at) < 0.01);
    await button('Stop playback').click();
    await page.locator('.music-player').waitFor({ state: 'detached' });
    const levels = await page.evaluate(async () => {
      const { levelNode } = await import('/src/music-levels.ts');
      const context = new OfflineAudioContext(2, 48000, 48000);
      const samples = context.createBuffer(2, 48000, 48000);
      const left = samples.getChannelData(0), right = samples.getChannelData(1);
      left.fill(0.1);
      left.fill(0.92, 1024, 2048);
      for (let i = 0; i < left.length; i++) right[i] = -0.5 * left[i];
      const input = context.createBufferSource();
      input.buffer = samples;
      const limiter = await levelNode(context, 12);
      input.connect(limiter).connect(context.destination);
      input.start();
      const rendered = await context.startRendering();
      const l = rendered.getChannelData(0), r = rendered.getChannelData(1);
      let peak = 0, balance = 0;
      for (let i = 0; i < l.length; i++) {
        peak = Math.max(peak, Math.abs(l[i]));
        balance = Math.max(balance, Math.abs(r[i] + l[i] * 0.5));
      }
      const attach = AudioContext.prototype.createMediaElementSource;
      window.musicOutputs = [];
      AudioContext.prototype.createMediaElementSource = function (element) {
        window.musicOutputs.push(this);
        return attach.call(this, element);
      };
      return { peak, balance, quiet: l[100], recovered: l.at(-1), worklet: limiter instanceof AudioWorkletNode };
    });
    t.diagnostic('Rendered stereo audio ' + JSON.stringify(levels));
    assert.ok(levels.worklet && levels.peak <= 0.98001 && levels.peak > 0.979 && levels.balance < 1e-6);
    assert.ok(Math.abs(levels.quiet - 0.3981) < 0.001 && Math.abs(levels.quiet - levels.recovered) < 0.001);
    await button('Audiobooks').click();
    await page.getByRole('button', { name: /^Tidal Reading/ }).click();
    await button('Pause').click();
    assert.equal(fixture.opened.at(-1), fixture.spoken);
    assert.equal(fixture.plans.at(-1).StartTimeTicks, 70_000_000);
    assert.equal(await button('Lyrics').count(), 0);
    await page.locator('.mm-listening-sub').filter({ hasText: 'Arrival' }).waitFor();
    await button('Skip intro').press('Enter');
    await page.waitForFunction(() => document.querySelector('audio')?.paused && Math.abs(document.querySelector('audio').currentTime - 18) < 0.02);
    assert.ok(await seek.evaluate(input => input === document.activeElement));
    await button('Skip intro').waitFor({ state: 'detached' });
    assert.deepEqual(await page.locator('.music-transport .transport-skip text').allTextContents(), ['15', '30']);
    await page.setViewportSize({ width: 274, height: 488 });
    const bookTitle = page.locator('.mm-listening-meta strong');
    const fits = title => title.scrollWidth <= title.clientWidth && title.scrollHeight <= title.clientHeight + 1;
    assert.ok(await bookTitle.evaluate(fits));
    await page.setViewportSize({ width: 254, height: 488 });
    assert.ok(await bookTitle.evaluate(fits), 'Wrap the title beside Stop and Settings when one line cannot fit');
    await page.setViewportSize({ width: 274, height: 488 });
    await seek.press('PageUp');
    await page.locator('.mm-listening-sub').filter({ hasText: 'Return' }).waitFor();
    assert.equal(await seek.inputValue(), '25');
    await page.waitForFunction(() => {
      const section = document.querySelector('.music-library');
      const tabs = section.querySelector('.catalog-tabs').getBoundingClientRect();
      const field = section.querySelector('.library-search').getBoundingClientRect();
      const playing = section.querySelector('.music-item[aria-current]').getBoundingClientRect();
      return tabs.bottom <= field.top && field.bottom <= playing.top && playing.bottom <= section.getBoundingClientRect().bottom + 1;
    });
    await seek.press('PageDown');
    await page.waitForFunction(() => document.querySelector('audio')?.paused && document.querySelector('audio').currentTime === 0);
    await page.setViewportSize({ width: 790, height: 240 });
    assert.ok(await page.locator('.music-player').evaluate(panel => {
      const bounds = panel.getBoundingClientRect();
      const row = panel.querySelector('.music-transport').getBoundingClientRect();
      return row.height >= 44 && row.bottom <= bounds.bottom && bounds.bottom <= document.querySelector('.home-bar nav').getBoundingClientRect().top;
    }), 'The play button clears the bottom navigation even on short screens');
    await page.setViewportSize({ width: 568, height: 320 });
    await button('Playback settings').click();
    const chapters = page.getByRole('group', { name: 'Chapters' });
    await chapters.getByRole('button', { name: /Arrival/ }).click();
    await chapters.getByRole('option', { name: /Return/ }).click();
    await page.waitForFunction(() => Math.abs(document.querySelector('audio').currentTime - 25) < 0.02);
    await page.locator('.mm-listening-sub').filter({ hasText: 'Return' }).waitFor();
    assert.equal(await page.locator('.music-item[aria-current] .music-time').innerText(), '0:42',
      'The original bookmark must not compete with the live chapter position');
    const sleep = page.getByRole('group', { name: 'Sleep timer' });
    const setSleep = async name => {
      await sleep.getByRole('button', { expanded: false }).click();
      await sleep.getByRole('option', { name, exact: true }).click();
    };
    await setSleep('15 min');
    await sleep.locator('time[datetime]').waitFor();
    assert.ok(await page.locator('.music-listening-options .anchored-popover-body').evaluate(body => {
      const rect = body.getBoundingClientRect();
      return [...body.querySelectorAll('.choice-trigger, time')].every(control => {
        const box = control.getBoundingClientRect();
        return box.top >= rect.top && box.bottom <= rect.bottom && box.left >= rect.left && box.right <= rect.right;
      });
    }), 'Show the chapter, timer and stop time together on a short screen');
    await setSleep('Off');
    assert.equal(await sleep.locator('time').count(), 0);
    await setSleep('End of track');
    await page.locator('.music-listening-options summary').click();
    await page.waitForFunction(() => {
      const filters = document.querySelector('.music-listening-options details[open]');
      const provider = filters?.querySelector('.choice-menu')?.getBoundingClientRect();
      return provider && provider.top >= filters.querySelector('summary').getBoundingClientRect().bottom &&
        provider.bottom <= filters.closest('[data-scroll]').getBoundingClientRect().bottom + 1;
    });
    await page.keyboard.press('Escape');
    await page.setViewportSize({ width: 1280, height: 720 });
    await page.locator('.music-row').first().getByRole('button', { name: /More actions for/ }).click();
    await page.locator('.more-actions').getByRole('button', { name: 'Add to queue', exact: true }).click();
    await button('Queue (2)').click();
    const [closed] = await Promise.all([stopped(), page.locator('audio').evaluate(audio => {
      audio.currentTime = audio.duration - 0.3;
      return audio.play();
    })]);
    await page.locator('.music-player').waitFor({ state: 'detached' });
    assert.equal(closed[0].ItemId, fixture.spoken);
    assert.equal(fixture.opened.filter(id => id === fixture.spoken).length, 1);
    await page.waitForFunction(() => window.musicOutputs.length === 1 && window.musicOutputs[0].state === 'closed');
    assert.deepEqual(errors, []);
    return;
  }
  await page.setViewportSize({ width: 354, height: 780 });
  await page.waitForFunction(() => {
    const rail = document.querySelector('.music-library .catalog-tabs');
    const current = rail.querySelector('[aria-pressed=true]').getBoundingClientRect(), bounds = rail.getBoundingClientRect();
    return current.left >= bounds.left - 1 && current.right <= bounds.right + 1;
  });
  const player = await page.locator('.music-player').boundingBox();
  const bottomNav = await bar.locator('nav').boundingBox();
  assert.ok(player.height <= 180);
  assert.ok(bottomNav.y + bottomNav.height >= 779 && bottomNav.y + bottomNav.height <= 780);
  assert.ok(player.y + player.height >= bottomNav.y - 40 && player.y + player.height <= bottomNav.y,
    'A short album docks controls just above the bottom navigation');
  assert.ok((await page.locator('.mm-music-seek-row input').boundingBox()).height >= 44);
  assert.equal(await page.locator('.music-transport button').evaluateAll(nodes =>
    new Set(nodes.map(button => button.getBoundingClientRect().top)).size), 1);
  await button('Minimize player').click();
  await button('Library').click();
  await button('Photos').click();
  await page.getByRole('heading', { name: 'Photos' }).waitFor();
  assert.deepEqual(await bar.locator('nav button').allTextContents(), destinations);
  assert.equal(await bar.locator('.mm-brand-capsule-peer').innerText(), scope);
  await page.getByRole('searchbox').fill('Studio');
  await page.waitForFunction(audio => audio === document.querySelector('.music-player.compact audio') && !audio.paused && audio.currentTime > 0.3, original);
  await button('Pause').click();
  assert.deepEqual(lyricReads, []);
  const pill = await mini.boundingBox();
  assert.equal(pill.height, 58);
  assert.ok(pill.y + pill.height <= bottomNav.y, 'The mini player leaves the same navigation accessible');
  assert.equal(await mini.locator('.mm-mini-player-controls button:visible').count(), 3);
  assert.ok((await mini.locator('.mm-mini-player-meta').boundingBox()).width >= 110);
  const slider = mini.getByRole('slider', { name: 'Seek' });
  const box = await slider.boundingBox();
  const originalTime = await original.evaluate(audio => audio.currentTime);
  await page.mouse.move(box.x + box.width / 4, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
  await page.waitForFunction(() => document.querySelector('.mm-mini-player-arc-fill')?.getAttribute('stroke-dashoffset') === '50.00');
  assert.equal(await original.evaluate(audio => audio.currentTime), originalTime, 'Drag only previews the new position');
  await page.mouse.up();
  await page.waitForFunction(audio => audio.paused && Math.abs(audio.currentTime - 10) < 0.02, original);
  await more();
  await button('Lyrics').click();
  await page.getByRole('alert').filter({ hasText: 'This account does not have access.' }).waitFor();
  await page.setViewportSize({ width: 480, height: 300 });
  assert.ok(await button('Retry').evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 1));
  }), 'The lyrics retry button must be fully visible');
  await page.setViewportSize({ width: 354, height: 780 });
  fixture.lyrics = 'timed';
  await button('Retry').click();
  await button('Last verse').waitFor();
  const expandedSeek = page.locator('.mm-music-seek-row input');
  const track = await expandedSeek.boundingBox();
  await page.mouse.move(track.x + track.width / 2, track.y + track.height / 2);
  await page.mouse.down();
  await page.mouse.move(track.x + track.width / 4, track.y + track.height / 2, { steps: 6 });
  await page.waitForFunction(() => Math.abs(Number(document.querySelector('.mm-music-seek-row input')?.value) - 5) < 0.02);
  assert.ok(await original.evaluate(audio => audio.paused && Math.abs(audio.currentTime - 10) < 0.02));
  await page.mouse.up();
  await page.waitForFunction(audio => audio.paused && Math.abs(audio.currentTime - 5) < 0.02, original);
  const lyricHeights = () => page.locator('.music-lyrics button').evaluateAll(rows => rows.map(row => row.getBoundingClientRect().height));
  const beforeSeek = await lyricHeights();
  await button('Last verse').click();
  await page.waitForFunction(audio => audio === document.querySelector('audio') && audio.paused && Math.abs(audio.currentTime - 8.25) < 0.01, original);
  assert.equal(await page.locator('.music-lyrics [aria-current="time"] .current-word').innerText(), 'Last');
  assert.deepEqual(await lyricHeights(), beforeSeek, 'Highlighting a lyric must not reflow the other lines');
  for (const viewport of [{ width: 568, height: 320 }, { width: 600, height: 280 }, { width: 480, height: 300 }, { width: 844, height: 390 }]) {
    await page.setViewportSize(viewport);
    await page.waitForFunction(() => {
      const pane = document.querySelector('.music-lyrics').getBoundingClientRect();
      const line = document.querySelector('.music-lyrics [aria-current="time"]').getBoundingClientRect();
      const heading = document.querySelector('.music-library .library-page-head').getBoundingClientRect();
      return line.top >= pane.top && line.bottom <= pane.bottom && pane.height >= 2 * line.height &&
        Math.abs(heading.width - pane.width) < 1;
    });
    assert.ok(await page.locator('.music-transport button, .mm-music-seek-row input').evaluateAll(nodes => {
      const lyrics = document.querySelector('.music-lyrics').getBoundingClientRect();
      const nav = document.querySelector('.home-bar nav').getBoundingClientRect();
      return nodes.every(node => {
        const box = node.getBoundingClientRect();
        return box.top >= 0 && box.bottom <= nav.top && box.left >= lyrics.right && box.right <= innerWidth &&
          node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
    }), 'Lyrics and bottom navigation must leave the transport and seek bar usable');
  }
  await page.setViewportSize({ width: 354, height: 780 });
  await button('Play').click();
  await page.locator('.music-lyrics [aria-current="time"]').filter({ hasText: 'Echo' }).waitFor();
  await button('Pause').click();
  await button('Last verse').click();
  await page.locator('.music-lyrics .current-word').waitFor();
  await button('Minimize player').click();
  await page.getByRole('heading', { name: 'Photos' }).waitFor();
  assert.equal(await page.getByRole('searchbox').inputValue(), 'Studio', 'Minimizing must restore the underlying library view');
  await page.setViewportSize({ width: 274, height: 488 });
  assert.ok((await mini.locator('.mm-mini-player-meta').boundingBox()).width >= 94);
  assert.equal(await slider.inputValue(), '8.25');
  await slider.press('ArrowRight');
  await page.waitForFunction(audio => audio.paused && audio.currentTime === 13.25, original);
  await slider.press('ArrowLeft');
  await page.waitForFunction(audio => audio.paused && audio.currentTime === 8.25, original);
  await page.setViewportSize({ width: 354, height: 780 });
  await more();
  await button('Queue (2)').click();
  assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Prelude', 'Finale']);
  await page.setViewportSize({ width: 480, height: 300 });
  await page.waitForFunction(() => {
    const item = document.querySelector('.music-item[aria-current]').getBoundingClientRect();
    const pane = document.querySelector('.music-library').getBoundingClientRect();
    return item.top >= document.querySelector('.music-library .library-page-head').getBoundingClientRect().bottom && item.bottom <= pane.bottom;
  });
  await page.setViewportSize({ width: 354, height: 780 });
  await page.locator('.music-row:has([aria-current]) .list-more').click();
  await button('Move item up').click();
  assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Finale', 'Prelude']);
  assert.equal(await page.locator('.music-item[aria-current] strong').innerText(), 'Finale');
  assert.equal(await original.evaluate(audio => audio === document.querySelector('audio') && audio.paused && audio.currentTime === 8.25), true);
  assert.deepEqual(opened, [intro, main], 'Opening the mini-player, lyrics and queue must share the same playback session');
  assert.deepEqual(reports.filter(event => event.path === '/Sessions/Playing/Stopped').map(event => event.ItemId), [intro]);

  await Promise.all([stopped(), bar.getByRole('button', { name: 'Files', exact: true }).click()]);
  await page.reload();
  await page.locator('.music-player.compact').waitFor();
  await more();
  await button('Queue (2)').click();
  assert.deepEqual(await page.locator('.music-item strong').allTextContents(), ['Finale', 'Prelude']);
  assert.equal(await page.locator('.music-item[aria-current] strong').innerText(), 'Finale');
  assert.equal(await page.getByRole('slider').inputValue(), '8.25');
  fixture.lyrics = 'plain';
  await button('Lyrics').click();
  await page.getByText('Unmetered verse', { exact: true }).waitFor();
  assert.deepEqual(await page.locator('.music-lyrics p').allTextContents(), ['Unmetered verse', 'Second stanza']);
  assert.equal(await page.locator('.music-lyrics button, .music-lyrics [aria-current]').count(), 0);
  await page.keyboard.press('Escape');
  await page.locator('.music-item[aria-current]:focus').waitFor();
  assert.equal(await page.getByRole('slider').inputValue(), '8.25');
  await button('Lyrics').click();
  await page.getByText('Unmetered verse', { exact: true }).waitFor();
  assert.equal(await page.locator('audio').getAttribute('src'), null);
  assert.deepEqual(opened, [intro, main], 'Viewing the saved queue and plain lyrics must stay paused');
  await button('Play').click();
  await page.waitForFunction(() => {
    const audio = document.querySelector('audio');
    return audio && !audio.paused && audio.currentTime > 8.3;
  });
  await button('Minimize player').click();
  await button('Library').click();
  await button('All movies').click();
  await libraryCard(page, film.Name).click();
  await page.waitForFunction(() => document.querySelector('.music-player.compact audio')?.paused === false);
  await Promise.all([stopped(), page.locator('.detail-start button.start').click()]);
  await page.locator('.detail-sheet [role=alert]').first().waitFor();
  await videoBack(page).click();
  await button('Back to movies').click();
  await mini.getByRole('button', { name: 'Play' }).waitFor();
  assert.equal(await mini.locator('audio').getAttribute('src'), null, 'Foreground playback must release the music decoder');
  await mini.getByRole('button', { name: 'Play' }).click();
  await mini.getByRole('button', { name: 'Pause' }).waitFor();
  await more();
  await mini.getByRole('button', { name: 'Queue (2)' }).click();
  await Promise.all([stopped(), button('Stop playback').click()]);
  await page.locator('.music-player').waitFor({ state: 'detached' });
  assert.deepEqual(opened, [intro, main, main, main]);
  assert.deepEqual(fixture.plans.map(plan => plan.MediaSourceId), [undefined, undefined, main, main],
    'Reload and foreground release must each obtain a new session for the saved edition');
  assert.deepEqual([...new Set(reads)], [intro, main]);
  assert.deepEqual(discReads, ['0', '0']);
  const stops = reports.filter(event => event.path === '/Sessions/Playing/Stopped');
  assert.deepEqual(stops.map(event => event.ItemId), [intro, main, main, main]);
  assert.equal(new Set(stops.map(event => event.PlaySessionId)).size, 4);
  assert.equal(stops[0].PositionTicks, 7_000_000);
  assert.ok(reports.some(event => event.path === '/Sessions/Playing/Progress' && event.ItemId === main && event.IsPaused && event.PositionTicks === 82_500_000));
  assert.deepEqual(errors, []);
});
