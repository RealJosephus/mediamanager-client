import assert from 'node:assert/strict';
import { toggleStats } from './playback-controls.mjs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { WebSocketServer } from 'ws';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { attachController, transportReachable } from './playback-controls.mjs';

test('opens the live guide, schedules a series, plays an event playlist and releases the tuner', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mm-live-guide-'));
  const user = '1'.repeat(32), channel = '2'.repeat(32), program = '3'.repeat(32), play = '4'.repeat(32);
  const other = '5'.repeat(32);
  const account = { Id: user, ServerId: 'live-guide', Name: 'Viewer', Policy: { IsAdministrator: false,
    EnableMediaPlayback: true, EnableLiveTvAccess: true, EnableLiveTvManagement: true } };
  let holdRestore, revokedReads = 0;
  const revokedStop = Promise.withResolvers();
  const sockets = new WebSocketServer({ noServer: true });
  let connections = 0;
  const subscriptions = [];
  let reservation;
  const start = new Date(Date.now() - 1800000).toISOString(), end = new Date(Date.now() + 1800000).toISOString();
  const item = { Id: program, ChannelId: channel, Name: 'Studio broadcast', IsSeries: true, IsNews: true, IsLive: true, IsPremiere: true, StartDate: start, EndDate: end };
  const capture = { Id: '8'.repeat(32), Name: 'Current recording', Type: 'Recording', ChannelName: 'Studio TV',
    TimerId: 'active-slot', Status: 'InProgress', StartDate: start, EndDate: end };
  let followWriter = false, archived = false;
  const requests = [];
  const tagReads = [], filteredReads = [], upcomingReads = [];
  const tagRows = [{ Id: 'coast', Name: 'Coastal' },
    ...Array.from({ length: 19 }, (_, i) => ({ Id: 'market-' + i, Name: 'Market ' + (i + 1) })),
    { Id: 'region', Name: 'Regional' }];
  const failures = new Map();
  const favoritePath = 'UserFavoriteItems/' + channel;
  let favorite = false;
  let rule, refreshRecordings, retryListings, pendingRead, tunerOffer;
  function holdRead(path) {
    const received = Promise.withResolvers(), closed = Promise.withResolvers();
    pendingRead = { path, respond(res) {
      res.once('close', () => closed.resolve(res.writableFinished));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"Items":[');
      received.resolve();
    } };
    return {
      async received() { await within(received.promise, 'was not requested'); },
      async cancelled() { assert.equal(await within(closed.promise, 'remained open'), false); },
    };
    function within(promise, message) {
      return Promise.race([promise, new Promise((_, reject) => AbortSignal.timeout(10000).addEventListener('abort',
        () => reject(new Error(path + ' ' + message)), { once: true }))]);
    }
  }
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=160x90:r=12', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-t', '12', '-threads', '1', '-c:v', 'libx264', '-profile:v', 'baseline', '-preset', 'ultrafast', '-g', '12', '-sc_threshold', '0',
    '-c:a', 'aac', '-f', 'hls', '-hls_time', '1', '-hls_list_size', '0', '-hls_playlist_type', 'event', '-hls_flags', 'omit_endlist',
    '-hls_segment_filename', 'part%02d.ts', 'live.m3u8'], { cwd: directory });
  const server = await createPlayerServer();
  const app = server.listeners('request')[0];
  server.off('request', app);
  server.on('request', async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (!url.pathname.startsWith('/guide-fixture/')) return app(req, res);
    const path = url.pathname.slice('/guide-fixture/'.length);
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    requests.push({ path, method: req.method, body });
    if (holdRestore && path === 'Sessions/Playing/Stopped' && body.ItemId === capture.Id) revokedStop.resolve(body);
    if (path === 'LiveTv/Programs' && retryListings) await retryListings.promise;
    if (req.method === 'GET' && path === pendingRead?.path) {
      const held = pendingRead;
      pendingRead = undefined;
      return held.respond(res);
    }
    const status = failures.get(req.method + ' ' + path);
    if (status) return res.writeHead(status).end();
    const json = value => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (path === 'System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (path === 'Items/' + channel + '/Images/Primary') {
      assert.equal(url.searchParams.has('api_key'), false);
      return res.writeHead(200, { 'Content-Type': 'image/svg+xml' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="72" height="32"><rect width="72" height="32" fill="#28788b"/></svg>');
    }
    if (path === 'Items/' + other + '/Images/Primary') return res.writeHead(404).end();
    if (path === 'Users/AuthenticateByName') return json({ User: account, ServerId: account.ServerId, AccessToken: 'guide-token' });
    if (path === 'Users/Me') {
      if (holdRestore && ++revokedReads > 1) await holdRestore.promise;
      return json(account);
    }
    if (path === 'media/live.m3u8' || /^media\/part\d\d\.ts$/.test(path)) {
      const bytes = await readFile(join(directory, path.slice(6)));
      return res.writeHead(200, { 'Content-Type': path.endsWith('.ts') ? 'video/mp2t' : 'application/vnd.apple.mpegurl',
        'Content-Length': bytes.length }).end(bytes);
    }
    if (!req.headers.authorization?.includes('Token="guide-token"')) return res.writeHead(401).end();
    if (path === 'Users/' + user + '/Items') return json({ Items: [], TotalRecordCount: 0 });
    if (path === 'Users/' + user + '/Items/' + capture.Id) {
      return json(archived ? { Id: capture.Id, Type: 'Episode', Name: capture.Name, RunTimeTicks: 300000000,
        UserData: { PlaybackPositionTicks: 20000000 }, MediaSources: [{ Id: 'capture-Edition-A', ItemId: capture.Id, Container: 'ts' }] }
        : { ...capture, MediaSources: [{ Id: capture.Id, Type: 'Placeholder' }] });
    }
    if (path === favoritePath && ['POST', 'DELETE'].includes(req.method)) {
      favorite = req.method === 'POST';
      return res.writeHead(204).end();
    }
    if (path === 'emby/LiveTv/ChannelTags') {
      const { UserId, StartIndex, Limit, SearchTerm } = Object.fromEntries(url.searchParams);
      assert.equal(UserId, user);
      assert.equal(Limit, '21');
      tagReads.push({ offset: Number(StartIndex), query: SearchTerm });
      const rows = tagRows.filter(tag => !SearchTerm || tag.Name.includes(SearchTerm));
      return json({ Items: rows.slice(+StartIndex, +StartIndex + +Limit), TotalRecordCount: rows.length });
    }
    if (path === 'LiveTv/Channels' || path === 'emby/LiveTv/Channels') {
      const tags = url.searchParams.get('TagIds')?.split(',');
      if (path.startsWith('emby/')) {
        assert.ok(tags?.length);
        filteredReads.push(Object.fromEntries(url.searchParams));
      } else assert.equal(tags, undefined);
      const rows = [
        { Id: channel, Name: 'Studio TV', Number: '7', UserData: { IsFavorite: favorite }, ImageTags: { Primary: 'station' } },
        { Id: other, Name: 'Regional TV', Number: '8', UserData: { IsFavorite: false }, ImageTags: { Primary: 'missing' } },
      ];
      const Items = rows.filter(row => (!tags || tags.includes(row.Id === channel ? 'coast' : 'region')) &&
        (url.searchParams.get('IsFavorite') !== 'true' || row.UserData.IsFavorite));
      return json({ Items, TotalRecordCount: Items.length });
    }
    if (path === 'LiveTv/GuideInfo') return json({
      StartDate: new Date().toISOString(), EndDate: new Date(Date.now() + 3 * 86400000).toISOString(),
    });
    if (path === 'LiveTv/Programs/Recommended' || path === 'LiveTv/Programs' && url.searchParams.has('MinStartDate')) {
      const query = url.searchParams;
      const current = { ...item, Type: 'LiveTvProgram', ChannelName: 'Studio TV', ChannelNumber: '7' };
      if (query.get('IsAiring') === 'true') return json({ Items: [current], TotalRecordCount: 200 });
      if (path !== 'LiveTv/Programs' || query.has('IsAiring') || query.get('HasAired') !== 'false' || query.get('SortBy') !== 'StartDate' ||
        query.get('SortOrder') !== 'Ascending') return res.writeHead(400).end();
      const skip = Number(query.get('StartIndex'));
      const rows = Array.from({ length: 25 }, (_, index) => {
        const time = Date.parse(end) + index * 3600000;
        return { ...current, Id: String(index + 1).padStart(32, '0'), Name: 'Report ' + (index + 1),
          IsLive: false, IsNews: index === 1, IsSeries: false, StartDate: new Date(time).toISOString(),
          EndDate: new Date(time + 3600000).toISOString() };
      }).filter(row => !query.has('IsNews') || row.IsNews);
      assert.equal(query.get('EnableTotalRecordCount'), 'true');
      const requested = Number(query.get('Limit'));
      upcomingReads.push([skip, requested]);
      return json({ Items: rows.slice(skip, skip + Math.min(10, requested)), StartIndex: skip, TotalRecordCount: rows.length });
    }
    if (path === 'LiveTv/Programs/' + program) return json({ ...item, TimerId: reservation?.Id, Status: reservation?.Status,
      SeriesTimerId: rule?.Id, ChannelName: 'Studio TV', ChannelNumber: '7' });
    if (path === 'LiveTv/Programs') {
      const first = Date.parse(url.searchParams.get('MinEndDate'));
      if (!Number.isFinite(first)) return json({ Items: [item], TotalRecordCount: 1 });
      const brief = { ...item, Id: '6'.repeat(32), Name: 'Bulletin', StartDate: new Date(first + 16 * 60000).toISOString(),
        EndDate: new Date(first + 17 * 60000).toISOString() };
      const rows = [brief, { ...item, TimerId: reservation?.Id, Status: reservation?.Status, SeriesTimerId: rule?.Id },
        { ...item, Id: '7'.repeat(32), ChannelId: other, Name: 'Morning show',
        EndDate: new Date(first + 95 * 60000).toISOString() }];
      const items = rows.filter(row => url.searchParams.get('ChannelIds').includes(row.ChannelId));
      return json({ Items: items, TotalRecordCount: items.length });
    }
    if (path === 'LiveTv/Recordings') {
      if (refreshRecordings) await refreshRecordings.promise;
      return json({ Items: url.searchParams.has('IsInProgress') ? (capture.TimerId ? [capture] : []) :
        [capture, { Id: '9'.repeat(32), Name: 'Evening report', Type: 'Episode' }] });
    }
    if (path === 'LiveTv/Recordings/' + capture.Id) return json(capture);
    if (path === 'LiveTv/Timers/active-slot') {
      if (req.method === 'DELETE') {
        if (req.headers['if-match'] !== '"capturing"') return res.writeHead(412).end();
        Object.assign(capture, { Type: 'Video', TimerId: null, Status: null });
        return res.writeHead(204).end();
      }
      res.setHeader('ETag', '"capturing"');
      return json({ ...item, Id: 'active-slot', Name: 'Ongoing broadcast', Status: 'InProgress' });
    }
    if (path === 'Items/' + capture.Id + '/PlaybackInfo') {
      const file = { Id: 'capture-Edition-A', Container: 'ts', SupportsTranscoding: true,
        TranscodingSubProtocol: 'hls', TranscodingUrl: '/media/live.m3u8', DefaultAudioStreamIndex: 1,
        MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true }] };
      return json({ PlaySessionId: (followWriter ? 'c' : 'b').repeat(32),
        MediaSources: followWriter ? [file, { ...file, Id: 'capture-growing', IsInfiniteStream: true }] : [file] });
    }
    if (path === 'LiveTv/Timers/Defaults') return json({ ...item, ProgramId: program, PrePaddingSeconds: -30, PostPaddingSeconds: 90,
      KeepUpTo: 4, RecordNewOnly: true, SkipEpisodesInLibrary: true });
    if (path === 'LiveTv/SeriesTimers' && req.method === 'POST') { rule = { ...body, Id: 'series-rule' }; return res.writeHead(204).end(); }
    if (path === 'LiveTv/SeriesTimers') return json({ Items: rule ? [rule] : [] });
    if (path === 'LiveTv/Timers') return json({ Items: reservation ? [reservation] : [] });
    if (reservation && path === 'LiveTv/Timers/' + reservation.Id) {
      res.setHeader('ETag', '"single-reservation"');
      return json(reservation);
    }
    if (path === 'LiveTv/SeriesTimers/series-rule') {
      const revision = '"series-' + rule.KeepUpTo + '-' + rule.PostPaddingSeconds + '"';
      if (req.method === 'GET') { res.setHeader('ETag', revision); return json(rule); }
      if (req.headers['if-match'] !== revision) return res.writeHead(412).end();
    }
    if (path === 'LiveTv/SeriesTimers/series-rule' && req.method === 'POST') { rule = body; return res.writeHead(204).end(); }
    if (path === 'LiveTv/SeriesTimers/series-rule' && req.method === 'DELETE') { rule = undefined; return res.writeHead(204).end(); }
    if (path === 'Items/' + channel + '/PlaybackInfo') {
      if (tunerOffer) {
        tunerOffer.received.resolve();
        await tunerOffer.release.promise;
      }
      return json({ PlaySessionId: play, MediaSources: [{ Id: 'tuner', RequiresOpening: true, OpenToken: 'opening' }] });
    }
    if (path === 'LiveStreams/Open') return json({ MediaSource: { Id: 'stream', LiveStreamId: 'lease', RequiresClosing: true,
      TranscodingSubProtocol: 'hls', TranscodingUrl: '/media/live.m3u8' } });
    if (path === 'LiveStreams/MediaInfo') return json({ Id: 'stream', LiveStreamId: 'lease', Path: 'sensitive-input',
      MediaStreams: [{ Type: 'Video', Codec: 'hevc', Width: 1920, Height: 1080, Index: 0 },
        { Type: 'Audio', Index: 2, Codec: 'ac3', Channels: 6, Language: 'fra' },
        { Type: 'Subtitle', Index: 6, Codec: 'dvbsub', Language: 'eng' }] });
    if (path.startsWith('Sessions/Playing') || path === 'Videos/ActiveEncodings' || path === 'LiveStreams/Close') return res.writeHead(204).end();
    res.writeHead(404).end();
  });
  let browser;
  const pending = new Map(), errors = [];
  try {
    server.on('upgrade', (request, socket, head) => {
      const { pathname, searchParams } = new URL(request.url, 'http://localhost');
      if (pathname !== '/guide-fixture/socket' || searchParams.get('ApiKey') !== 'guide-token') return socket.destroy();
      sockets.handleUpgrade(request, socket, head, peer => {
        connections++;
        subscriptions.push({ peer, windows: searchParams.get('matroskaWindows') });
        sockets.emit('connection', peer, request);
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const origin = 'http://127.0.0.1:' + server.address().port;
    browser = await chromium.launch({ args: ['--disable-background-networking', '--autoplay-policy=no-user-gesture-required'] });
    const context = await browser.newContext({ locale: 'en-US', timezoneId: 'UTC', serviceWorkers: 'block' });
    await context.route(/^https?:/, route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.on('pageerror', error => errors.push(error.name));
    page.on('request', request => {
      const url = new URL(request.url());
      if (url.origin === origin) pending.set(request, url.pathname);
    });
    page.on('requestfinished', request => pending.delete(request));
    page.on('requestfailed', request => pending.delete(request));
    page.setDefaultTimeout(20000);
    await page.goto(origin);
    const button = name => page.getByRole('button', { name, exact: true });
    await button('Media library').click();
    await page.getByLabel('Server URL').fill(origin + '/guide-fixture');
    await page.getByLabel('Username').fill('Viewer');
    await button('Sign in').click();
    await button('Live TV').click();
    await page.getByRole('heading', { name: 'Live TV', exact: true }).waitFor();
    assert.deepEqual(await page.locator('.home-bar nav [aria-current=page]').allTextContents(), ['Live TV']);
    assert.equal(await button('On now').getAttribute('aria-current'), 'page');
    await page.getByRole('button', { name: /Studio broadcast/ }).waitFor();
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 354, height: 780 });
    const station = page.locator('.live-stations li').first();
    // The one-minute bulletin may be airing concurrently at this wall-clock minute.
    const nowPlaying = station.getByRole('button', { name: /Studio broadcast/ });
    assert.deepEqual(await nowPlaying.locator('.live-tags > span').allTextContents(), ['News', 'LIVE']);
    const elapsed = await nowPlaying.locator('.live-elapsed i').evaluate(node => parseFloat(node.style.width));
    assert.ok(elapsed >= 50 && elapsed < 65, 'The fixture is about halfway through the broadcast');
    assert.ok(await station.locator('.live-tags > span').evaluateAll(tags => tags.every(node => node.scrollWidth <= node.clientWidth)));
    const watch = await station.getByRole('button', { name: 'Watch live' }).boundingBox();
    assert.ok(watch.width >= 44 && watch.height >= 44 && watch.x + watch.width <= 354);
    failures.set('GET LiveTv/Programs', 503);
    await button('Refresh').click();
    await page.getByText('The schedule is unavailable. You can still watch live.').waitFor();
    assert.equal(await page.getByText('No listings for this time.').count(), 0);
    const beforeRetry = requests.length;
    retryListings = Promise.withResolvers();
    try {
      await button('Retry').press('Enter');
      await page.locator('.live-guide [role=alert] button[aria-busy=true]:focus').waitFor();
      await page.keyboard.press('Enter');
      assert.equal(await button('Watch live').count(), 2);
    } finally { retryListings.resolve(); }
    await button('Retry').and(page.locator(':focus')).waitFor();
    assert.deepEqual(requests.slice(beforeRetry).filter(req => req.path.startsWith('LiveTv/')).map(req => req.path), ['LiveTv/Programs']);
    failures.clear();
    await button('Retry').press('Enter');
    await button('7 · Studio TV').and(page.locator(':focus')).waitFor();
    await nowPlaying.waitFor();
    failures.set('GET LiveTv/Channels', 503);
    await button('Refresh').click();
    await page.locator('.live-guide .mm-empty-state[role=alert]').waitFor();
    assert.equal(await button('Watch live').count(), 0);
    failures.clear();
    await button('Retry').press('Enter');
    await button('7 · Studio TV').and(page.locator(':focus')).waitFor();
    await nowPlaying.waitFor();
    const favoritesOnly = page.getByRole('switch', { name: 'Favorite channels only' });
    const channelTags = button('Channel tags');
    const picker = page.getByRole('dialog', { name: 'Channel tags' });
    const pick = name => picker.getByRole('button', { name, exact: true });
    const coastal = picker.getByRole('checkbox', { name: 'Coastal' });
    const regional = picker.getByRole('checkbox', { name: 'Regional' });
    assert.equal(tagReads.length, 0);
    const tagsInFlight = holdRead('emby/LiveTv/ChannelTags');
    await channelTags.click();
    await tagsInFlight.received();
    await page.keyboard.press('Escape');
    await channelTags.and(page.locator(':focus')).waitFor();
    await tagsInFlight.cancelled();
    failures.set('GET emby/LiveTv/ChannelTags', 503);
    await channelTags.click();
    await pick('Retry').waitFor();
    failures.clear();
    await pick('Retry').click();
    await coastal.click();
    assert.equal(await coastal.getAttribute('aria-checked'), 'true');
    await page.keyboard.press('Escape');
    await channelTags.and(page.locator(':focus')).waitFor();
    assert.equal(filteredReads.length, 0);
    await channelTags.click();
    await coastal.waitFor();
    assert.equal(await coastal.getAttribute('aria-checked'), 'false');
    await coastal.click();
    await pick('Next page').click();
    await regional.click();
    assert.equal(tagReads.at(-1).offset, 20);
    await pick('Previous page').click();
    await coastal.waitFor();
    assert.equal(await coastal.getAttribute('aria-checked'), 'true');
    const searchTags = picker.getByRole('searchbox', { name: 'Search' });
    await searchTags.fill('Regional');
    await searchTags.press('Enter');
    await regional.waitFor();
    assert.deepEqual(tagReads.at(-1), { offset: 0, query: 'Regional' });
    assert.equal(await regional.getAttribute('aria-checked'), 'true');
    assert.ok(await picker.evaluate(dialog => dialog.scrollWidth <= dialog.clientWidth &&
      dialog.getBoundingClientRect().right <= innerWidth && dialog.getBoundingClientRect().left >= 0));
    await regional.click();
    await pick('Apply').click();
    await button('8 · Regional TV').waitFor({ state: 'detached' });
    await nowPlaying.waitFor();
    assert.equal(filteredReads.at(-1).TagIds, 'coast');
    assert.equal(await channelTags.getAttribute('aria-pressed'), 'true');
    await favoritesOnly.click();
    await page.getByText('No favorite channels yet.').waitFor();
    assert.equal(filteredReads.at(-1).IsFavorite, 'true');
    assert.equal(filteredReads.at(-1).TagIds, 'coast');
    assert.equal(await button('7 · Studio TV').count(), 0);
    await favoritesOnly.click();
    await nowPlaying.waitFor();
    await channelTags.click();
    await coastal.waitFor();
    assert.equal(await coastal.getAttribute('aria-checked'), 'true');
    await pick('Clear all').click();
    await pick('Apply').click();
    await button('8 · Regional TV').waitFor();
    assert.equal(await channelTags.getAttribute('aria-pressed'), 'false');
    await button('7 · Studio TV').click();
    failures.set('POST ' + favoritePath, 503);
    await button('Favorite').click();
    await page.locator('.live-guide [role=alert]').waitFor();
    assert.equal(await button('Favorite').getAttribute('aria-pressed'), 'false');
    assert.equal(favorite, false);
    failures.clear();
    await button('Favorite').click();
    await button('Remove from favorites').waitFor();
    assert.equal(favorite, true);
    await button('Back').click();
    await favoritesOnly.click();
    await button('7 · Studio TV').waitFor();
    assert.equal(await button('8 · Regional TV').count(), 0);
    await button('7 · Studio TV').click();
    await button('Remove from favorites').click();
    await button('Favorite').waitFor();
    await button('Back').click();
    await page.getByText('No favorite channels yet.').waitFor();
    assert.deepEqual(requests.filter(row => row.path === favoritePath).map(row => row.method), ['POST', 'POST', 'DELETE']);
    await favoritesOnly.click();
    await nowPlaying.waitFor();
    failures.set('GET LiveTv/Programs/Recommended', 503);
    await button('Recommended').click();
    await page.locator('.live-guide [role=alert]').waitFor();
    assert.equal(await button('Watch live').count(), 0);
    failures.clear();
    await button('Retry').click();
    const suggested = page.locator('.live-list button').filter({ hasText: 'Studio broadcast' });
    await suggested.waitFor();
    assert.match(await suggested.innerText(), /7 · Studio TV/);
    assert.equal(await button('Next page').count(), 0);
    await suggested.click();
    await button('Watch live').waitFor();
    await button('Back').click();
    await suggested.and(page.locator(':focus')).waitFor();
    for (const control of await page.locator('.live-filters button').all()) {
      const rect = await control.boundingBox();
      assert.ok(rect && rect.x >= 0 && rect.x + rect.width <= 354 && rect.height >= 44);
    }
    await page.locator('.live-filters').getByRole('button', { name: /Airtime/ }).click();
    await page.getByRole('option', { name: 'Coming up', exact: true }).click();
    await button('Next page').click();
    await page.locator('.live-list button').filter({ hasText: 'Report 25' }).waitFor();
    assert.deepEqual(upcomingReads.slice(-4), [[0, 25], [10, 15], [20, 5], [24, 25]]);
    assert.equal(await page.locator('.live-list button').count(), 1);
    await button('Previous page').waitFor();
    await page.locator('.live-filters').getByRole('button', { name: /Program category/ }).click();
    await page.getByRole('option', { name: 'News', exact: true }).click();
    const news = page.locator('.live-list button').filter({ has: page.getByText('Report 2', { exact: true }) });
    await news.waitFor();
    assert.equal(await button('Previous page').count(), 0);
    assert.equal(await button('Next page').count(), 0);
    await news.click();
    await page.getByRole('heading', { name: 'Report 2', exact: true }).waitFor();
    await button('Record this program').waitFor();
    assert.equal(await button('Watch live').count(), 0);
    await button('Back').click();
    await news.and(page.locator(':focus')).waitFor();
    await button('Back').click();
    await nowPlaying.waitFor();
    await page.setViewportSize({ width: 568, height: 260 });
    await favoritesOnly.waitFor();
    assert.equal(await favoritesOnly.getAttribute('aria-checked'), 'false');
    const aboveNavigation = button => button.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.height >= 44 && box.top >= document.querySelector('.catalog-shell').getBoundingClientRect().bottom &&
        box.bottom <= document.querySelector('.home-bar nav').getBoundingClientRect().top;
    });
    assert.ok(await aboveNavigation(station.getByRole('button', { name: 'Watch live' })));
    assert.ok(await aboveNavigation(station.locator('.live-airing').first()));
    failures.set('GET LiveTv/GuideInfo', 503);
    await button('Program guide').click();
    const broadcast = page.getByRole('button', { name: /Studio broadcast/ }), bulletin = page.getByRole('button', { name: /Bulletin/ });
    const morning = page.getByRole('button', { name: /Morning show/ });
    await page.locator('.live-grid').getByRole('button', { name: /Studio broadcast/ }).waitFor();
    await page.waitForFunction(() => document.querySelector('.live-grid .live-channel img')?.naturalWidth > 0);
    await button('8 · Regional TV').getByText('Regional TV', { exact: true }).waitFor();
    const scroller = page.locator('.live-scroll');
    await button('Retry loading dates').waitFor();
    failures.clear();
    await button('Retry loading dates').click();
    const calendar = page.locator('.live-day').getByRole('button', { name: /Guide date/ });
    await calendar.waitFor();
    assert.ok(await aboveNavigation(broadcast));
    const channelLogo = page.locator('.live-grid .live-channel img').first();
    const imageHeight = (await channelLogo.boundingBox()).height;
    assert.ok(imageHeight > 0 && imageHeight <= (await broadcast.boundingBox()).height);
    await broadcast.focus();
    await page.keyboard.press('ArrowDown');
    await morning.and(page.locator(':focus')).waitFor();
    assert.ok(await aboveNavigation(morning));
    await page.keyboard.press('Enter');
    await page.getByRole('heading', { name: 'Morning show' }).waitFor();
    await page.keyboard.press('Escape');
    await morning.and(page.locator(':focus')).waitFor();
    assert.ok(await aboveNavigation(morning));
    assert.ok(await page.locator('.live-channel span').first().evaluate(node =>
      node.getBoundingClientRect().top >= document.querySelector('.live-axis').getBoundingClientRect().bottom));
    const row = await morning.boundingBox();
    await page.mouse.move(row.x + 180, row.y + 22);
    await page.mouse.down();
    await page.mouse.move(row.x + 55, row.y + 22, { steps: 6 });
    await page.mouse.up();
    assert.ok(await scroller.evaluate(el => el.scrollLeft >= 124));
    assert.equal(await page.locator('.live-detail').count(), 0);
    await page.keyboard.press('Shift');
    await page.setViewportSize({ width: 320, height: 568 });
    await scroller.evaluate(el => { el.scrollLeft = 110; });
    assert.ok(await morning.locator('b').evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.left >= document.querySelector('.live-channel').getBoundingClientRect().right &&
        box.right <= innerWidth && node.contains(document.elementFromPoint(box.left + 2, box.top + box.height / 2));
    }));
    await button('Series timers').press('Enter');
    await page.getByText('No series timers.').waitFor();
    if (!sockets.clients.size) await once(sockets, 'connection', { signal: AbortSignal.timeout(20000) });
    assert.equal(connections, 1);
    async function subscription(index, expected) {
      if (!subscriptions[index]) await once(sockets, 'connection', { signal: AbortSignal.timeout(10000) });
      assert.equal(subscriptions[index].windows, expected);
      const previous = subscriptions[index - 1]?.peer;
      if (previous && previous.readyState !== previous.CLOSED)
        await once(previous, 'close', { signal: AbortSignal.timeout(10000) });
      assert.equal(sockets.clients.size, 1);
      assert.equal(subscriptions[index].peer.readyState, subscriptions[index].peer.OPEN);
    }
    await subscription(0, '1');
    const announce = (MessageType, Data) => subscriptions.at(-1).peer.send(JSON.stringify({ MessageType, Data }));
    const beforeRule = requests.length;
    rule = { ...item, Id: 'remote-series', ProgramId: program, KeepUpTo: 4, PostPaddingSeconds: 30 };
    announce('TimerCreated', { Id: 'private-episode', ProgramId: program });
    announce('SeriesTimerCreated', { Id: rule.Id, ProgramId: program });
    await page.getByRole('button', { name: /Studio broadcast/ }).waitFor();
    assert.equal(requests.slice(beforeRule).filter(row => row.path === 'LiveTv/SeriesTimers').length, 1);
    rule = undefined;
    announce('SeriesTimerCancelled', { Id: 'remote-series' });
    await page.getByText('No series timers.').waitFor();
    await page.keyboard.press('Escape');
    await button('Program guide').and(page.locator(':focus')).waitFor();
    await page.setViewportSize(originalViewport);
    await broadcast.waitFor();
    const firstTick = page.locator('.live-axis time').first();
    const originalTime = await firstTick.getAttribute('datetime');
    await calendar.click();
    const days = page.getByRole('dialog', { name: 'Guide date' }).getByRole('option');
    await days.nth(2).waitFor();
    assert.equal(await days.count(), 4);
    await days.nth(2).click();
    await page.waitForFunction(expected => document.querySelector('.live-axis time')?.dateTime === expected,
      new Date(Date.parse(originalTime) + 2 * 86400000).toISOString());
    // The calendar may have been open across a new half-hour. "Now" must
    // select the current interval, and "Later" advances from that interval.
    const earliest = Date.now();
    await button('Now').click();
    await broadcast.waitFor();
    const currentTime = Date.parse(await firstTick.getAttribute('datetime'));
    assert.ok(currentTime <= Date.now() && currentTime + 1800000 > earliest);
    assert.equal(currentTime % 1800000, 0);
    await button('Later').click();
    await morning.waitFor();
    const later = await firstTick.getAttribute('datetime');
    assert.equal(Date.parse(later) - currentTime, 3 * 3600000);
    await button('7 · Studio TV').click();
    await button('Next day').click();
    await button('Back').click();
    await button('7 · Studio TV').and(page.locator(':focus')).waitFor();
    assert.equal(await firstTick.getAttribute('datetime'), later);
    await button('Recording timers').click();
    await button('Back').click();
    assert.equal(await firstTick.getAttribute('datetime'), later);
    await button('Now').click();
    await broadcast.waitFor();
    assert.ok(await scroller.evaluate(el => { el.scrollLeft = 160; return el.scrollLeft > 0; }));
    await button('Now').click();
    await page.waitForFunction(() => document.querySelector('.live-scroll')?.scrollLeft === 0);
    assert.ok(await page.locator('.live-axis .live-now').evaluate(dot =>
      dot.getBoundingClientRect().bottom <= document.querySelector('.live-programs').getBoundingClientRect().top + 1));
    assert.deepEqual(await broadcast.locator('.live-tags > span').allTextContents(), ['News', 'LIVE']);
    assert.equal(await broadcast.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(26, 26, 28)');
    const firstBox = await broadcast.boundingBox(), tinyBox = await bulletin.boundingBox();
    assert.ok(tinyBox.width >= 44 && tinyBox.height >= 44 && tinyBox.y >= firstBox.y + firstBox.height);
    assert.equal(await bulletin.locator('b').innerText(), 'Bulletin');
    assert.equal(await bulletin.getAttribute('aria-haspopup'), 'dialog');
    await broadcast.focus();
    await page.keyboard.press('ArrowDown');
    assert.equal(await morning.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('ArrowUp');
    assert.equal(await broadcast.evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(255, 255, 255)');
    await broadcast.click();
    await page.getByRole('heading', { name: 'Studio broadcast' }).waitFor();
    await page.keyboard.press('Escape');
    await broadcast.and(page.locator(':focus')).waitFor();
    await bulletin.click();
    const close = page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true });
    assert.ok(await close.evaluate(button => {
      const box = button.getBoundingClientRect();
      return !button.textContent && !!button.querySelector('svg') && box.width >= 44 && box.width === box.height &&
        box.left > button.closest('dialog').querySelector('h2').getBoundingClientRect().right;
    }));
    await close.click();
    await bulletin.and(page.locator(':focus')).waitFor();
    await bulletin.click();
    await page.getByRole('dialog').getByRole('button', { name: /Bulletin/ }).click();
    await page.getByRole('heading', { name: 'Bulletin' }).waitFor();
    await button('Back').click();
    await bulletin.and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: /Studio broadcast/ }).click();
    const expectWriteError = async label => {
      const error = page.locator('.live-detail [role=alert]');
      await error.waitFor();
      await button(label).and(page.locator(':focus')).waitFor();
      assert.equal(await button(label).getAttribute('aria-describedby'), await error.getAttribute('id'));
      assert.equal(await button('Retry').count(), 0);
      assert.ok(await aboveNavigation(button(label)));
      const message = await error.boundingBox();
      assert.ok(message.y >= 48 && message.y + message.height <= (await page.locator('.home-bar nav').boundingBox()).y + 1);
    };
    const beforeRemote = requests.length;
    reservation = { ...item, Id: 'public-timer', ProgramId: program, PrePaddingSeconds: 31, PostPaddingSeconds: 65 };
    announce('TimerCreated', { Id: 'private-id', ProgramId: program });
    await page.locator('[data-live-item=recording-timer]').waitFor();
    assert.equal(await button('Record this program').count(), 0);
    assert.deepEqual(requests.slice(beforeRemote).filter(row => row.path.startsWith('LiveTv/')).map(row => row.path),
      ['LiveTv/Programs/' + program]);
    await button('Program recording options').click();
    const draft = page.getByRole('textbox', { name: 'Start early (seconds)' });
    assert.equal(await draft.inputValue(), '31');
    await draft.fill('47');
    reservation = undefined;
    announce('TimerCancelled', { Id: 'private-id' });
    const draftInput = await draft.elementHandle();
    await button('Back').click();
    await button('Discard changes').waitFor();
    assert.equal(await draftInput.inputValue(), '47');
    await button('Discard changes').click();
    await button('Record this program').waitFor();
    assert.equal(await page.locator('[data-live-item=recording-timer]').count(), 0);
    assert.equal(requests.some(row => row.path.includes('private-id')), false);
    assert.equal(sockets.clients.size, 1);
    assert.equal(connections, 1);
    await page.setViewportSize({ width: 274, height: 488 });
    failures.set('GET LiveTv/Timers/Defaults', 503);
    await button('Program recording options').click();
    await button('Retry').waitFor();
    assert.equal(await button('Record this program').count(), 0);
    failures.clear();
    await button('Retry').click();
    const singleStart = page.getByRole('textbox', { name: 'Start early (seconds)' });
    assert.equal(await singleStart.inputValue(), '-30');
    assert.equal(await page.getByRole('textbox', { name: /Episodes to keep/ }).count(), 0);
    await singleStart.fill('-120');
    assert.ok(await button('Record this program').isDisabled());
    await button('Back').click();
    await button('Discard changes').click();
    await button('Program recording options').and(page.locator(':focus')).waitFor();
    const defaultsInFlight = holdRead('LiveTv/Timers/Defaults');
    await button('Program recording options').click();
    await defaultsInFlight.received();
    await button('Back').click();
    const airtime = page.getByRole('button', { name: /^Series recording / }).and(page.locator('[aria-haspopup]'));
    const writes = () => requests.filter(row => row.path === 'LiveTv/SeriesTimers' && row.method === 'POST').length;
    const beforePreview = writes();
    await airtime.click();
    await page.getByRole('option', { name: 'Original weekday and airtime (UTC)', exact: true }).click();
    const weekly = page.locator('p').filter({ hasText: 'The recorder matches the UTC weekday' });
    const weekday = new Intl.DateTimeFormat('en-US', { weekday: 'long', timeZone: 'UTC' }).format(new Date(start));
    assert.ok((await weekly.locator('strong').innerText()).includes(weekday));
    await airtime.click();
    await page.getByRole('option', { name: 'Any airtime', exact: true }).click();
    await button('Series recording options').click();
    await page.getByRole('textbox', { name: /Episodes to keep/ }).fill('5');
    await airtime.click();
    await page.getByRole('option', { name: 'Original time (UTC)', exact: true }).click();
    const selected = page.locator('p').filter({ hasText: 'On the selected days, start times' });
    const shown = await selected.locator('strong').innerText();
    assert.ok(shown.includes('UTC') && !shown.includes(weekday));
    await airtime.click();
    await page.getByRole('option', { name: 'Any airtime', exact: true }).click();
    assert.equal(writes(), beforePreview);
    await defaultsInFlight.cancelled();
    failures.set('POST LiveTv/SeriesTimers', 503);
    await button('Record series').click();
    await expectWriteError('Record series');
    assert.equal(rule, undefined);
    failures.clear();
    await button('Record series').click();
    await page.getByRole('status').filter({ hasText: 'Recording scheduled' }).waitFor();
    assert.equal(rule?.RecordAnyTime, true);
    assert.equal(rule?.PostPaddingSeconds, 90);
    assert.equal(rule?.KeepUpTo, 5);
    await broadcast.click();
    await page.locator('.live-summary').getByText('Series recording', { exact: true }).waitFor();
    assert.equal(await button('Record series').count(), 0);
    await button('Back').click();
    await button('Series timers').click();
    await page.getByRole('button', { name: /Studio broadcast/ }).click();
    await page.getByText('Series recording · Every day', { exact: true }).waitFor();
    await page.setViewportSize({ width: 274, height: 488 });
    assert.ok(await page.locator('.live-recording .number-stepper').evaluateAll(rows => rows.length === 3 && rows.every(row =>
      row.scrollWidth <= row.clientWidth && [...row.querySelectorAll('button')].every(button => {
        const box = button.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44 && box.left >= 0 && box.right <= innerWidth;
      }))));
    const padding = page.getByRole('textbox', { name: 'Start early (seconds)' });
    assert.equal(await padding.inputValue(), '-30');
    assert.ok(await button('Save timer').isDisabled());
    await padding.fill('-60');
    assert.equal(await button('Save timer').isEnabled(), false);
    assert.equal(await padding.getAttribute('aria-describedby'), await page.getByRole('alert').getAttribute('id'));
    await page.keyboard.press('Escape');
    await button('Continue editing').and(page.locator(':focus')).waitFor();
    await button('Continue editing').click();
    assert.equal(await padding.inputValue(), '-60');
    await button('Restore Start early (seconds) to -30').click();
    assert.equal(await padding.inputValue(), '-30');
    assert.equal(await padding.getAttribute('aria-describedby'), null);
    await button('Increase Finish late (seconds)').click();
    assert.equal(await page.getByRole('textbox', { name: 'Finish late (seconds)' }).inputValue(), '150');
    assert.ok(await button('Save timer').isEnabled());
    await button('Decrease Finish late (seconds)').click();
    assert.ok(await button('Save timer').isDisabled());
    await page.getByRole('textbox', { name: /Episodes to keep/ }).fill('7');
    await button('Back').click();
    await button('Discard changes').click();
    await page.getByRole('button', { name: /Studio broadcast/ }).and(page.locator(':focus')).waitFor();
    await page.getByRole('button', { name: /Studio broadcast/ }).click();
    assert.equal(await page.getByRole('textbox', { name: /Episodes to keep/ }).inputValue(), String(rule.KeepUpTo));
    const changeRule = name => page.getByRole('switch', { name, exact: true });
    const allChannels = changeRule('Record on any channel');
    const newEpisodes = changeRule('Record new episodes only');
    const inLibrary = changeRule('Skip episodes already in the library');
    assert.equal(await allChannels.getAttribute('aria-checked'), 'false');
    assert.equal(await newEpisodes.getAttribute('aria-checked'), 'true');
    assert.equal(await inLibrary.getAttribute('aria-checked'), 'true');
    await allChannels.press('Space');
    assert.ok(await button('Save timer').isEnabled());
    await newEpisodes.click();
    await inLibrary.click();
    await page.getByRole('button', { name: /Recording days/ }).click();
    await page.getByRole('option', { name: 'Sunday', exact: true }).click();
    await page.getByRole('option', { name: 'Saturday', exact: true }).click();
    await button('Apply').click();
    rule.PostPaddingSeconds = 135;
    failures.set('POST LiveTv/SeriesTimers/series-rule', 503);
    await page.getByRole('textbox', { name: /Episodes to keep/ }).fill('11');
    await button('Save timer').click();
    await expectWriteError('Save timer');
    assert.equal(await allChannels.getAttribute('aria-checked'), 'true');
    assert.equal(await newEpisodes.getAttribute('aria-checked'), 'false');
    assert.equal(await inLibrary.getAttribute('aria-checked'), 'false');
    assert.equal(await page.getByRole('textbox', { name: /Episodes to keep/ }).inputValue(), '11');
    assert.equal(rule.KeepUpTo, 5);
    failures.clear();
    await page.getByRole('textbox', { name: /Episodes to keep/ }).fill('12');
    assert.equal(await page.locator('.live-detail [role=alert]').count(), 0);
    await button('Save timer').click();
    await page.getByRole('status').filter({ hasText: 'Recording timer updated' }).waitFor();
    assert.equal(rule.PrePaddingSeconds, -30);
    assert.equal(rule.KeepUpTo, 12);
    assert.equal(rule.PostPaddingSeconds, 135);
    assert.equal(rule.RecordAnyChannel, true);
    assert.equal(rule.RecordNewOnly, false);
    assert.equal(rule.SkipEpisodesInLibrary, false);
    assert.deepEqual(rule.Days, ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday']);
    await page.getByRole('button', { name: /Studio broadcast/ }).click();
    const keepCount = page.getByRole('textbox', { name: /Episodes to keep/ });
    await keepCount.fill('16');
    rule.KeepUpTo = 19;
    const edits = () => requests.filter(req => req.method === 'POST' && req.path === 'LiveTv/SeriesTimers/series-rule').length;
    const beforeConflict = edits();
    await button('Save timer').click();
    await page.getByRole('alert').filter({ hasText: 'This timer changed on the server.' }).waitFor();
    assert.equal(edits(), beforeConflict);
    assert.equal(await keepCount.inputValue(), '16');
    await button('Back').click();
    await button('Discard changes').click();
    await page.getByRole('button', { name: /Studio broadcast/ }).click();
    assert.equal(await keepCount.inputValue(), '19');
    await page.setViewportSize({ width: 320, height: 568 });
    await button('Cancel series recording').press('Enter');
    const keep = page.getByRole('alertdialog').getByRole('button', { name: 'Keep recording', exact: true });
    await keep.and(page.locator(':focus')).waitFor();
    const safe = await keep.boundingBox(), destructive = await button('Confirm cancellation').boundingBox();
    assert.ok(safe.height >= 44 && destructive.height >= 44 && safe.width === destructive.width);
    assert.ok(safe.y + safe.height < destructive.y && destructive.y + destructive.height <= 568);
    await keep.click();
    await button('Cancel series recording').and(page.locator(':focus')).waitFor();
    assert.equal(requests.filter(req => req.method === 'DELETE' && req.path !== favoritePath).length, 0);
    failures.set('DELETE LiveTv/SeriesTimers/series-rule', 403);
    await button('Cancel series recording').click();
    await button('Confirm cancellation').click();
    await expectWriteError('Cancel series recording');
    await page.locator('.live-detail').getByText('This account does not have access.').waitFor();
    failures.clear();
    await button('Cancel series recording').click();
    await keep.and(page.locator(':focus')).waitFor();
    assert.equal(requests.filter(req => req.method === 'DELETE' && req.path !== favoritePath).length, 1);
    await button('Confirm cancellation').click();
    await page.getByText('No series timers.').waitFor();
    await page.setViewportSize(originalViewport);
    await button('Back').click();
    await button('7 · Studio TV').click();
    await page.getByRole('heading', { name: /Channel schedule/ }).waitFor();
    await calendar.waitFor();
    const today = await calendar.innerText();
    await button('Next day').click();
    assert.notEqual(await calendar.innerText(), today);
    await button('Now').click();
    assert.equal(await calendar.innerText(), today);
    await broadcast.click();
    await button('Back').click();
    await broadcast.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(attachController);
    await page.evaluate(() => {
      const register = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
      window.mediaKeys = new Set();
      navigator.mediaSession.setActionHandler = (name, handler) => {
        register(name, handler);
        if (handler) window.mediaKeys.add(name);
        else window.mediaKeys.delete(name);
      };
    });
    tunerOffer = { received: Promise.withResolvers(), release: Promise.withResolvers() };
    try {
      await button('Watch live').click();
      await tunerOffer.received.promise;
      await page.keyboard.press('Escape');
      await button('Watch live').and(page.locator(':focus')).waitFor();
    } finally { tunerOffer.release.resolve(); tunerOffer = undefined; }
    const scheduleInFlight = holdRead('LiveTv/Programs');
    await button('Refresh').click();
    await scheduleInFlight.received();
    assert.equal(await broadcast.count(), 0, 'Unconfirmed listings cannot be selected during a refresh');
    assert.equal(await bulletin.count(), 0);
    assert.equal(await page.locator('.live-guide .live-list button').count(), 0);
    const beforePlayer = requests.length;
    await button('Watch live').click();
    await button('Stop playback').waitFor();
    await scheduleInFlight.cancelled();
    assert.equal(await button('Back').count(), 0);
    await page.locator('.stage').getByText('7 · Studio TV', { exact: true }).first().waitFor();
    await page.locator('.live-summary .live-elapsed').waitFor();
    const playing = await page.locator('.live-summary strong').innerText();
    assert.ok([item.Name, 'Bulletin'].includes(playing));
    const played = await page.locator('.live-summary .live-elapsed i').evaluate(node => parseFloat(node.style.width));
    assert.ok(played >= 0 && played < 100);
    if (playing === item.Name) assert.ok(played >= 50 && played < 65);
    const stage = await page.locator('.live-guide .stage').boundingBox();
    assert.equal(stage.x, 0);
    assert.equal(stage.width, 320);
    await page.setViewportSize({ width: 568, height: 260 });
    await button('Mute').waitFor();
    assert.ok(await transportReachable(page));
    const liveBadge = page.locator('.controls').getByText('LIVE', { exact: true });
    await liveBadge.waitFor();
    assert.equal(await button('Pause').count(), 0);
    assert.equal(requests.filter(row => row.path === 'LiveStreams/MediaInfo').length, 0);
    const metrics = page.locator('.playback-stats');
    await toggleStats(page);
    await metrics.getByText('Channel input · Audio track 2', { exact: true }).waitFor();
    await metrics.getByText('Channel input · Subtitle track 6', { exact: true }).waitFor();
    assert.ok((await metrics.innerText()).includes('HEVC'));
    assert.ok(!(await metrics.innerText()).includes('sensitive-input'));
    await toggleStats(page);
    await toggleStats(page);
    await metrics.getByText('Channel input', { exact: true }).waitFor();
    assert.deepEqual(requests.filter(row => row.path === 'LiveStreams/MediaInfo').map(row => row.body), [{ LiveStreamId: 'lease' }]);
    await toggleStats(page);
    assert.equal(await page.getByRole('slider', { name: 'Seek' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => [...window.mediaKeys].filter(key => /play|pause|seek/.test(key))), []);
    await page.locator('.stage').click({ button: 'right' });
    await page.getByRole('menuitem', { name: 'Mute' }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: 'Pause' }).count(), 0);
    await page.keyboard.press('Escape');
    await page.locator('.stage.inactive').waitFor();
    await page.evaluate(() => window.pressPad(13));
    await button('Mute').and(page.locator(':focus')).waitFor();
    await page.evaluate(() => window.pressPad(0));
    await button('Unmute').waitFor();
    assert.ok(await liveBadge.evaluate(node => {
      const box = node.getBoundingClientRect();
      return node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }));
    await page.keyboard.press('m');
    await page.setViewportSize({ width: 320, height: 568 });
    assert.ok(requests.some(req => req.path === 'Sessions/Playing' && req.body.LiveStreamId === 'lease'));
    assert.ok(requests.some(req => /^media\/part\d\d\.ts$/.test(req.path)));
    const scheduleReads = () => requests.slice(beforePlayer).filter(req => req.path === 'LiveTv/Programs').length;
    assert.equal(scheduleReads(), 0);
    await button('Stop playback').click();
    await button('Watch live').and(page.locator(':focus')).waitFor();
    await broadcast.waitFor();
    await bulletin.waitFor();
    assert.equal(scheduleReads(), 1);
    assert.equal(requests.filter(req => req.path === 'Sessions/Playing/Stopped' && req.body.PlaySessionId === play).length, 1);
    assert.equal(requests.filter(req => req.path === 'LiveStreams/Close').length, 0);
    assert.equal(requests.filter(req => req.path === 'Videos/ActiveEncodings').length, 0);
    await button('Back').click();
    await button('7 · Studio TV').and(page.locator(':focus')).waitFor();
    await button('Recordings').click();
    await page.getByRole('button', { name: /Evening report.*Recorded/ }).waitFor();
    const detailInFlight = holdRead('Users/' + user + '/Items/' + capture.Id);
    await page.getByRole('button', { name: /Current recording.*Recording/ }).click();
    await detailInFlight.received();
    await button('Back').click();
    await detailInFlight.cancelled();
    await page.getByRole('button', { name: /Current recording.*Recording/ }).and(page.locator(':focus')).waitFor();
    assert.equal(requests.some(req => req.path === 'Items/' + capture.Id + '/PlaybackInfo'), false);
    await page.getByRole('button', { name: /Current recording.*Recording/ }).click();
    await button('Stop playback').waitFor();
    assert.equal(await button('Back').count(), 0);
    await page.locator('.live-summary').getByText('Recording · Studio TV', { exact: true }).waitFor();
    await button('Pause').click();
    await button('Play').waitFor();
    assert.ok(await page.evaluate(() => window.mediaKeys.has('pause') && window.mediaKeys.has('seekto')));
    assert.ok(requests.some(req => req.path === 'Sessions/Playing' && req.body.ItemId === capture.Id));
    const playback = requests.filter(req => req.path === 'Items/' + capture.Id + '/PlaybackInfo');
    assert.equal(playback.length, 1);
    assert.equal(playback[0].body.MediaSourceId, undefined);
    assert.equal(requests.find(req => req.path === 'Sessions/Playing' && req.body.ItemId === capture.Id).body.MediaSourceId,
      'capture-Edition-A');
    const recording = page.getByRole('button', { name: /Current recording/ });
    refreshRecordings = Promise.withResolvers();
    try {
      await button('Stop playback').click();
      await page.locator('.live-guide').getByText('Loading…', { exact: true }).waitFor();
      assert.equal(await recording.count(), 0);
    } finally { refreshRecordings.resolve(); }
    await recording.and(page.locator(':focus')).waitFor();
    assert.equal(requests.filter(req => req.path === 'LiveStreams/Open').length, 1);
    assert.equal(requests.filter(req => req.path === 'Sessions/Playing/Stopped' && req.body.ItemId === capture.Id).length, 1);
    assert.equal(requests.find(req => req.path === 'Sessions/Playing/Stopped' && req.body.ItemId === capture.Id).body.MediaSourceId,
      'capture-Edition-A');
    followWriter = true;
    const viewing = requests.length;
    await recording.click();
    await liveBadge.waitFor();
    await button('Stop playback').waitFor();
    assert.equal(await button('Pause').count(), 0);
    assert.equal(await page.getByRole('slider', { name: 'Seek' }).count(), 0);
    assert.deepEqual(await page.evaluate(() => [...window.mediaKeys].filter(key => /play|pause|seek/.test(key))), []);
    await button('Stop playback').click();
    await recording.and(page.locator(':focus')).waitFor();
    const watched = requests.slice(viewing);
    assert.deepEqual(watched.filter(req => req.path === 'Sessions/Playing' || req.path === 'Sessions/Playing/Stopped')
      .map(req => [req.path, req.body.MediaSourceId]), [
      ['Sessions/Playing', 'capture-growing'], ['Sessions/Playing/Stopped', 'capture-growing'],
    ]);
    assert.equal(watched.find(req => req.path === 'Sessions/Playing').body.CanSeek, false);
    assert.equal(watched.filter(req => req.path === 'Videos/ActiveEncodings').length, 1);
    assert.equal(watched.filter(req => req.path.startsWith('LiveStreams/')).length, 0);
    reservation = { ...item, Id: capture.TimerId, ProgramId: program, Status: 'New' };
    await button('On now').click();
    await button('7 · Studio TV').click();
    await button('Watch live').waitFor();
    assert.equal(await button('Play recording').count(), 0);
    reservation.Status = 'InProgress';
    announce('RecordingStarted', { TimerId: capture.TimerId });
    await button('Play recording').waitFor();
    await broadcast.click();
    await button('Watch live').waitFor();
    const fromProgram = requests.length;
    await button('Play recording').click();
    await liveBadge.waitFor();
    await button('Stop playback').click();
    await button('Watch live').waitFor();
    const direct = requests.slice(fromProgram);
    assert.deepEqual(direct.filter(req => req.path === 'Sessions/Playing' || req.path === 'Sessions/Playing/Stopped')
      .map(req => [req.path, req.body.ItemId, req.body.MediaSourceId]), [
      ['Sessions/Playing', capture.Id, 'capture-growing'], ['Sessions/Playing/Stopped', capture.Id, 'capture-growing'],
    ]);
    assert.ok(!direct.some(req => req.path.startsWith('LiveStreams/') || req.path === 'Items/' + channel + '/PlaybackInfo'));
    reservation = undefined;
    announce('RecordingEnded', { TimerId: capture.TimerId });
    await button('Record this program').waitFor();
    assert.equal(await button('Play recording').count(), 0);
    await button('Back').click();
    await broadcast.waitFor();
    await button('Back').click();
    await button('Recordings').click();
    await recording.waitFor();
    followWriter = false;
    // The row is stale. The completed library item now has its own resume
    // position and edition even though the guide still says "Recording".
    archived = true;
    const reopening = requests.length;
    await recording.click();
    await button('Pause').waitFor();
    const reopened = requests.slice(reopening);
    const negotiated = reopened.find(req => req.path === 'Items/' + capture.Id + '/PlaybackInfo');
    assert.ok(reopened.some(req => req.path === 'Users/' + user + '/Items/' + capture.Id));
    assert.equal(negotiated.body.MediaSourceId, 'capture-Edition-A');
    assert.equal(negotiated.body.StartTimeTicks, 20000000);
    await page.locator('.live-summary').getByText('Recorded · Studio TV', { exact: true }).waitFor();
    archived = false;
    const beforeRevocation = requests.length;
    holdRestore = Promise.withResolvers();
    account.Policy.EnableMediaPlayback = false;
    try {
      // The socket payload is deliberately stale. Only the authenticated read
      // can revoke access, even if restoring the replacement session stalls.
      announce('UserUpdated', { Policy: { EnableMediaPlayback: true } });
      await page.getByText('This account does not have access.', { exact: true }).waitFor();
      await button('Stop playback').waitFor({ state: 'detached' });
      await page.waitForFunction(() => !window.mediaKeys.has('pause') && !window.mediaKeys.has('seekto'));
      assert.equal(await page.locator('.stage .surface video, .stage .surface audio').count(), 0);
      assert.ok(revokedReads >= 1);
      // Teardown removes the video immediately. The HTTP report can arrive
      // later and must finish while the replacement session is still held.
      assert.equal((await revokedStop.promise).MediaSourceId, 'capture-Edition-A');
      const after = requests.slice(beforeRevocation);
      assert.equal(after.filter(req => req.path === 'Sessions/Playing/Stopped' && req.body.ItemId === capture.Id).length, 1);
      assert.equal(after.filter(req => req.path.endsWith('/PlaybackInfo')).length, 0);
    } finally { holdRestore.resolve(); }
    await button('Back').click();
    await recording.and(page.locator(':disabled')).waitFor();
    assert.ok(revokedReads >= 2);
    await button('On now').click();
    await nowPlaying.waitFor();
    assert.equal(await button('Watch live').count(), 0);
    assert.ok(await button('Recording timers').isEnabled());
    await button('Recordings').click();
    await recording.and(page.locator(':disabled')).waitFor();
    // A grant change replaces the authenticated socket to remove the
    // playback-only subscription. The replacement carries the next notice.
    await subscription(1, null);
    account.Policy.EnableMediaPlayback = true;
    announce('UserUpdated', { Policy: { EnableMediaPlayback: false } });
    await recording.and(page.locator(':enabled')).waitFor();
    await subscription(2, '1');
    const linkedOptions = button('Program recording options');
    await linkedOptions.click();
    await button('Cancel recording').waitFor();
    assert.equal(await button('Save timer').count(), 0);
    await button('Cancel recording').click();
    await keep.and(page.locator(':focus')).waitFor();
    await keep.click();
    await button('Back').click();
    await linkedOptions.and(page.locator(':focus')).waitFor();
    await linkedOptions.click();
    await button('Cancel recording').click();
    capture.TimerId = 'replacement';
    await button('Confirm cancellation').click();
    await page.getByRole('alert').filter({ hasText: 'This timer changed on the server.' }).waitFor();
    const stops = () => requests.filter(req => req.method === 'DELETE' && req.path === 'LiveTv/Timers/active-slot');
    assert.equal(stops().length, 0);
    capture.TimerId = 'active-slot';
    await button('Back').click();
    await linkedOptions.click();
    await button('Cancel recording').click();
    await button('Confirm cancellation').click();
    await page.getByRole('button', { name: /Current recording.*Recorded/ }).waitFor();
    assert.equal(await linkedOptions.count(), 0);
    assert.equal(stops().length, 1);
    await button('On now').click();
    await station.getByRole('button', { name: 'Watch live' }).waitFor();
    assert.equal(requests.slice(beforeRevocation).filter(req => req.path.endsWith('/PlaybackInfo')).length, 0);
    assert.equal(requests.slice(beforeRevocation).filter(req => req.path === 'Sessions/Playing/Stopped' && req.body.ItemId === capture.Id).length, 1);
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify({ pending: [...pending.values()], errors }));
    t.diagnostic('Fixture requests: ' + requests.map(row => row.path).join(', '));
    throw error;
  } finally {
    await browser?.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await rm(directory, { recursive: true, force: true });
  }
});
