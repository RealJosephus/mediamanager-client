import { libraryCard, librarySettings } from './library-controls.mjs';
import { checkKeyboardAccess, keyboardInset } from './keyboard.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { createServer } from 'vite';
import { WebSocketServer } from 'ws';
import { createMusicFixture } from '../integration/music-source.mjs';

async function until(check) {
  const end = Date.now() + 8000;
  while (Date.now() < end) { if (check()) return; await delay(20); }
  assert.fail('Expected group request did not arrive');
}

test('a silent SharedWorker port releases its group lease and recovers one live connection', { timeout: 65000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mm-realtime-'));
  const sockets = new WebSocketServer({ noServer: true });
  let browser, server, peak = 0, opened = 0;
  t.after(async () => {
    await browser?.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });
  server = await createServer({ root: fileURLToPath(new URL('../../apps/web', import.meta.url)), logLevel: 'error',
    cacheDir: join(directory, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, plugins: [{
      name: 'realtime-handoff', configureServer(vite) {
        vite.middlewares.use('/transport', (_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Transport</title>'));
        vite.httpServer.on('upgrade', (req, stream, head) => {
          if (req.url !== '/events') return;
          sockets.handleUpgrade(req, stream, head, () => { opened++; peak = Math.max(peak, sockets.clients.size); });
        });
      },
    }] });
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch();
  const page = await browser.newPage();
  await page.goto(origin + '/transport');
  await page.evaluate(async () => {
    const { openLibraryRealtime } = await import('/src/library-realtime.ts');
    window.slot = { slotId: 'live', url: location.origin.replace('http:', 'ws:') + '/events',
      messageTypeField: 'type', invalidationTypes: { change: 'catalog' }, syncMessageTypes: ['group'] };
    // Keep the worker, browser locks and server real. Lose only the selected
    // reply, as on a frozen page whose owner was evicted by the worker.
    window.SharedWorker = class extends SharedWorker {
      constructor(...args) {
        super(...args);
        this.port.addEventListener('message', event => {
          window.replies.push(event.data.type);
          if (event.data.type === window.drop) event.stopImmediatePropagation();
        });
      }
    };
    window.mount = () => {
      window.replies = [];
      window.events = [];
      window.drop = undefined;
      window.owner = openLibraryRealtime(notice => window.events.push(notice.type));
      window.owner.replace([window.slot]);
    };
    window.mount();
  });
  await page.waitForFunction(() => window.owner.isConnected('live') && window.replies.includes('ready'));
  await page.evaluate(async () => {
    window.release = await window.owner.claim('live');
    window.dispatchEvent(new Event('pageshow'));
  });
  await page.waitForFunction(() => window.replies.includes('pong'));
  await page.evaluate(() => {
    window.drop = 'pong';
    window.dispatchEvent(new Event('pageshow'));
  });
  await page.waitForFunction(() => window.replies.filter(type => type === 'pong').length >= 2);
  await page.waitForFunction(() => window.events.includes('disconnected') && window.owner.isConnected('live'));
  await until(() => opened === 2 && sockets.clients.size === 1);
  assert.equal(await page.evaluate(async () => {
    const unlock = await window.owner.claim('live');
    window.release();
    const code = await window.owner.claim('live').then(() => 'duplicate', error => error.message);
    unlock();
    return code;
  }), 'group-in-use');
  const active = [...sockets.clients][0];
  active.send(JSON.stringify({ type: 'group' }));
  await page.waitForFunction(() => window.events.includes('group-frame'));
  await page.evaluate(() => window.owner.replace([{ ...window.slot, syncMessageTypes: [] }]));
  active.send(JSON.stringify({ type: 'group' }));
  active.send(JSON.stringify({ type: 'change' }));
  await page.waitForFunction(() => window.events.includes('catalog'));
  assert.equal(await page.evaluate(() => window.events.filter(value => value === 'group-frame').length), 1);
  assert.equal(await page.evaluate(() => window.owner.claim('live').then(() => 'granted', error => error.message)), 'forbidden');
  assert.equal(await page.evaluate(() => {
    window.owner.close();
    window.owner.replace([window.slot]);
    return window.owner.isConnected('live');
  }), false);
  await until(() => sockets.clients.size === 0);
  await page.evaluate(() => window.mount());
  await page.waitForFunction(() => window.owner.isConnected('live') && window.replies.includes('ready'));
  assert.equal(await page.evaluate(async () => {
    window.drop = 'claim';
    return window.owner.claim('live').then(() => 'granted', error => error.message);
  }), 'disconnected');
  await page.waitForFunction(() => window.replies.includes('claim') && window.owner.isConnected('live'));
  await until(() => opened === 4 && sockets.clients.size === 1);
  await page.evaluate(async () => { (await window.owner.claim('live'))(); window.owner.close(); });
  await until(() => sockets.clients.size === 0);
  await page.evaluate(async () => {
    const { createRealtimeSockets } = await import('/src/library-realtime-sockets.ts');
    window.delivered = [];
    window.receiver = createRealtimeSockets(notice => window.delivered.push(notice.type), undefined,
      (_slot, command) => window.delivered.push(command.type));
    window.receiver.replace([{ ...window.slot, deviceMessageTypes: ['play'] }]);
  });
  await page.waitForFunction(() => window.receiver.isConnected('live'));
  const receiver = [...sockets.clients][0];
  for (const type of ['play', 'group', 'change']) receiver.send(JSON.stringify({ type }));
  await page.waitForFunction(() => window.delivered.includes('catalog'));
  await page.evaluate(() => window.receiver.replace([{ ...window.slot, deviceMessageTypes: [], syncMessageTypes: [],
    invalidationTypes: { updated: 'user-state' } }]));
  for (const type of ['play', 'group', 'change', 'updated']) receiver.send(JSON.stringify({ type }));
  await page.waitForFunction(() => window.delivered.includes('user-state'));
  assert.deepEqual(await page.evaluate(() => window.delivered), ['connected', 'play', 'group-frame', 'catalog', 'user-state']);
  await page.evaluate(() => window.receiver.close());
  await until(() => sockets.clients.size === 0);
  assert.equal(opened, 5);
  assert.equal(peak, 1, 'Worker and page may never overlap connections to the same slot');
});

test('the movie player waits for scheduled socket commands, owns one tab and explicitly rejoins', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mm-group-video-'));
  let browser, server;
  const sockets = new WebSocketServer({ noServer: true });
  t.after(async () => {
    await browser?.close();
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await server?.close();
    await rm(directory, { recursive: true, force: true });
  });
  const path = join(directory, 'film.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:size=128x72:rate=4',
    '-t', '40', '-threads', '1', '-an', '-c:v', 'libvpx', path]);
  const video = await readFile(path);
  const [user, item, groupId, occurrence, token] = ['a', 'b', 'c', 'd', 'e'].map(c => c.repeat(32));
  const movie = { Id: item, Name: 'The group film', Type: 'Movie', RunTimeTicks: 400000000 };
  const stacked = { ...movie, Id: '1c'.repeat(16), Name: 'Two reels', PartCount: 2 };
  const continuation = { ...movie, Id: '1d'.repeat(16), Name: 'Second reel', Type: 'Video', MediaType: 'Video' };
  const films = [movie, stacked, continuation];
  let partsAvailable = true;
  const music = createMusicFixture(user, token);
  const song = { Id: music.main, Name: 'Finale', Type: 'Audio', Artists: ['The Quartet'], RunTimeTicks: 200000000 };
  const show = { Id: '7'.repeat(32), Name: 'Film school', Type: 'Series' };
  const episode = { Id: '8'.repeat(32), Name: 'Framing', Type: 'Episode', SeriesId: show.Id, SeriesName: show.Name,
    ParentIndexNumber: 2, IndexNumber: 4 };
  const earlier = { ...episode, Id: '6'.repeat(32), ParentIndexNumber: 1, IndexNumber: 2 };
  const queued = [{ ItemId: item, PlaylistItemId: occurrence }];
  let canCreate = false;
  let searchAttempts = 0, episodeAttempts = 0;
  let listOffline = false, extraGroups = [], unavailable = false;
  const group = { GroupId: groupId, GroupName: 'Screening', State: 'Idle', Participants: ['Alice', 'Bob'] };
  const requests = [];
  let serial = 0, connections = 0, peak = 0, created = false;
  let repeat = 'RepeatNone', shuffle = 'Sorted';
  const publish = (MessageType, Data) => { for (const socket of sockets.clients) socket.send(JSON.stringify({ MessageType, Data })); };
  const update = (Type, Data) => publish('SyncPlayGroupUpdate', { Type, Data, GroupId: groupId });
  const queue = (reason = 'NewPlaylist') => update('PlayQueue', { Reason: reason, Playlist: queued,
    PlayingItemIndex: 0, StartPositionTicks: 30000000, IsPlaying: false, ShuffleMode: shuffle, RepeatMode: repeat });
  const command = (Command, position, when = Date.now()) => publish('SyncPlayCommand', { Command, GroupId: groupId,
    PlaylistItemId: occurrence, PositionTicks: Math.round(position * 1e7), EmittedAt: new Date().toISOString(), When: new Date(when).toISOString() });
  server = await createServer({ root: fileURLToPath(new URL('../../apps/web', import.meta.url)), logLevel: 'error',
    cacheDir: join(directory, 'vite'), server: { host: '127.0.0.1', port: 0, hmr: false, watch: null }, plugins: [{
      name: 'sync-play-source-fixture', configureServer(vite) {
        vite.middlewares.use('/native-transport-test', (_req, res) => res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><title>Transport test</title>'));
        vite.httpServer.on('upgrade', (req, socket, head) => {
          const url = new URL(req.url, 'http://localhost');
          if (url.pathname !== '/films/socket' || url.searchParams.get('ApiKey') !== token) return;
          sockets.handleUpgrade(req, socket, head, client => {
            connections++; peak = Math.max(peak, sockets.clients.size);
            client.send(JSON.stringify({ MessageType: 'ForceKeepAlive', Data: 60 }));
          });
        });
        vite.middlewares.use('/films', async (req, res) => {
          const url = new URL(req.url, 'http://localhost'), route = url.pathname;
          const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
          const empty = () => res.writeHead(204).end();
          if (route === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
          if (route === '/Users/AuthenticateByName') return json({ ServerId: 'film-server', AccessToken: token,
            User: { Id: user, Name: 'Alice', Policy: { SyncPlayAccess: 'CreateAndJoinGroups' } } });
          if (route === '/Audio/' + music.main + '/stream') return music.respond(route.slice(1), url.searchParams, req, res);
          if (films.some(film => route === '/Videos/' + film.Id + '/stream') && url.searchParams.get('ApiKey') === token) {
            const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
            const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), video.length - 1) : video.length - 1;
            return res.writeHead(range ? 206 : 200, { 'Content-Type': 'video/webm', 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start,
              ...(range && { 'Content-Range': `bytes ${start}-${end}/${video.length}` }) }).end(req.method === 'HEAD' ? undefined : video.subarray(start, end + 1));
          }
          if (!req.headers.authorization?.includes('Token="' + token + '"')) return json({}, 401);
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined;
          requests.push({ route, body });
          if (route === '/Users/' + user + '/Items/' + music.main) return json(song);
          if (music.respond(route.slice(1), url.searchParams, req, res, body)) return;
          if (route === '/Users/Me') return json({ Id: user, ServerId: 'film-server',
            Policy: { IsAdministrator: false, SyncPlayAccess: canCreate ? 'CreateAndJoinGroups' : 'JoinGroups' } });
          if (route === '/Users/' + user + '/Items' && url.searchParams.get('IncludeItemTypes') === 'Movie,Series,Episode') {
            if (url.searchParams.get('SearchTerm') === 'empty') return json({ Items: [], TotalRecordCount: 0 });
            if (++searchAttempts === 1) return json({}, 503);
            return json({ Items: [movie, show, earlier, episode], TotalRecordCount: 4 });
          }
          if (route === '/Shows/' + show.Id + '/Episodes') {
            if (++episodeAttempts === 1) return json({}, 503);
            return json({ Items: [earlier, episode], TotalRecordCount: 2 });
          }
          if (route === '/Users/' + user + '/Items/' + episode.Id) return json(episode);
          if (route === '/Users/' + user + '/Items') return json({ Items: [movie], TotalRecordCount: 1 });
          const detail = films.find(film => route === '/Users/' + user + '/Items/' + film.Id);
          if (detail) return json(detail);
          if (route === '/Videos/' + stacked.Id + '/AdditionalParts') return json({
            Items: partsAvailable ? [continuation] : [], TotalRecordCount: 1, StartIndex: 0 });
          const selected = films.find(film => route === '/Items/' + film.Id + '/PlaybackInfo');
          if (selected) return json(unavailable ? { MediaSources: [] } : {
            PlaySessionId: (++serial).toString().padStart(32, 'a'),
            MediaSources: [{ Id: selected.Id, Container: 'webm', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Codec: 'vp8', Index: 0 }] }] });
          if (route === '/GetUtcTime') {
            const now = new Date().toISOString();
            return json({ RequestReceptionTime: now, ResponseTransmissionTime: now });
          }
          if (route === '/SyncPlay/List') return listOffline ? json({}, 503) : json(created ? [group, ...extraGroups] : []);
          if (route === '/SyncPlay/' + groupId) return json({ ...group, State: 'Paused' });
          if (route === '/SyncPlay/New') {
            if (body.GroupName === 'Restricted') return json({}, 403);
            if (body.GroupName === 'Interrupted') return json({}, 503);
            created = true; update('GroupJoined', group); return json(group);
          }
          if (route === '/SyncPlay/Join') {
            if (body.GroupId !== groupId) return json({}, 503);
            update('GroupJoined', group); queue(); return empty();
          }
          if (route === '/SyncPlay/SetNewQueue') { queue(); return empty(); }
          if (route === '/SyncPlay/Queue' && requests.filter(row => row.route === route).length === 2) return json({}, 503);
          if (route === '/SyncPlay/SetRepeatMode') { repeat = body.Mode; queue('RepeatMode'); return empty(); }
          if (route === '/SyncPlay/SetShuffleMode') { shuffle = body.Mode; queue('ShuffleMode'); return empty(); }
          if (route === '/SyncPlay/Leave') { update('GroupLeft', groupId); return empty(); }
          if (route.startsWith('/SyncPlay/') || route.startsWith('/Sessions/Playing') ||
              route === '/Sessions/Capabilities/Full' || route === '/emby/Sessions/Capabilities/Full') return empty();
          return json({}, 404);
        });
      },
    }] });
  await server.listen();
  const origin = 'http://127.0.0.1:' + server.httpServer.address().port;
  browser = await chromium.launch();
  const context = await browser.newContext({ locale: 'en-US' });
  const open = async () => {
    const page = await context.newPage();
    page.on('pageerror', reason => t.diagnostic(reason.message));
    await page.goto(origin);
    return page;
  };
  const page = await open(), button = name => page.getByRole('button', { name, exact: true });
  await page.getByRole('button', { name: 'Media library', exact: true }).click();
  await page.getByLabel('Server URL').fill(origin + '/films');
  await page.getByLabel('Username').fill('Alice');
  await button('Sign in').click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, movie.Name).click();
  await page.getByRole('heading', { name: movie.Name, exact: true }).waitFor({ timeout: 8000 }).catch(async error => {
    t.diagnostic(await page.locator('body').innerText()); throw error;
  });
  await button('Watch together').click();
  const drawer = page.getByRole('dialog', { name: 'Watch together' });
  await drawer.getByText('No groups are available.').waitFor();
  assert.equal(await drawer.getByText('Watch together', { exact: true }).count(), 1);
  assert.equal(await drawer.getByLabel('Group name').count(), 0);
  canCreate = true;
  await button('Refresh groups').click();
  await drawer.getByLabel('Group name').fill('   ');
  assert.ok(await button('Create group').isDisabled());
  const groupName = drawer.getByLabel('Group name'), original = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 488 });
  await keyboardInset(page, 320);
  await groupName.fill('Restricted');
  await groupName.press('Enter');
  await drawer.getByRole('alert').filter({ hasText: 'This account can’t create groups.' }).waitFor();
  await groupName.and(page.locator(':focus')).waitFor();
  assert.equal(await groupName.inputValue(), 'Restricted');
  await page.waitForFunction(() => {
    const form = document.querySelector('.room-lobby form');
    const box = form.getBoundingClientRect();
    return box.top >= form.closest('dialog').querySelector('header').getBoundingClientRect().bottom && box.bottom <= 168;
  });
  await groupName.fill('Interrupted');
  assert.equal(await drawer.getByRole('alert').count(), 0);
  await groupName.press('Enter');
  await drawer.getByRole('alert').filter({ hasText: 'The server didn’t confirm creation.' }).waitFor();
  await groupName.and(page.locator(':focus')).waitFor();
  await drawer.locator('.room-lobby[aria-busy="false"]').waitFor();
  assert.equal(await groupName.inputValue(), 'Interrupted');
  assert.equal(await drawer.getByRole('alert').count(), 1);
  const count = route => requests.filter(entry => entry.route === '/SyncPlay/' + route).length;
  assert.equal(count('Leave'), 1, 'release unconfirmed membership before creating another group');
  await groupName.fill('Screening');
  assert.equal(await drawer.getByRole('alert').count(), 0);
  await keyboardInset(page, 0);
  await page.setViewportSize(original);
  await checkKeyboardAccess(page, groupName);
  await button('Create group').click();
  await drawer.getByRole('button', { name: 'Leave group' }).waitFor();
  const suggestion = drawer.getByRole('button', { name: 'Add The group film to the group queue', exact: true });
  await suggestion.waitFor();
  await drawer.getByRole('button', { name: 'Close', exact: true }).click();
  await drawer.waitFor({ state: 'hidden' });
  const status = 'Screening · 2 watching';
  await button(status).waitFor();
  await button('Back to movies').click();
  await page.getByRole('dialog', { name: movie.Name }).waitFor({ state: 'hidden' });
  await button(status).waitFor();
  await libraryCard(page, movie.Name).click();
  await page.getByRole('dialog', { name: movie.Name }).getByRole('button', { name: 'Add The group film to the group queue' }).click();
  await until(() => count('Ready') === 1);
  assert.equal(await suggestion.count(), 0, 'Do not suggest adding the film that just started');
  const element = page.locator('.surface video');
  assert.deepEqual(await element.evaluate(v => [v.paused, v.currentTime]), [true, 3]);
  await page.keyboard.press('Escape');
  await drawer.waitFor({ state: 'hidden' });
  assert.equal(count('Leave'), 1, 'minimizing the player keeps the confirmed membership');
  await button(status).click();
  await page.setViewportSize({ width: 568, height: 488 });
  await keyboardInset(page, 320);
  const search = drawer.getByLabel('Search movies, shows and episodes');
  const checkFeedback = selector => page.waitForFunction(selector => {
    const root = document.querySelector('.room-drawer');
    const input = root.querySelector('input[type=search]');
    const notice = root.querySelector('.room-queue ' + selector);
    return input === document.activeElement && input.getBoundingClientRect().top >= root.querySelector('header').getBoundingClientRect().bottom
      && notice?.getBoundingClientRect().bottom <= 168;
  }, selector);
  await search.fill('empty');
  await search.press('Enter');
  const clear = drawer.getByRole('button', { name: 'Clear search', exact: true });
  await clear.waitFor();
  await checkFeedback('.mm-empty-state');
  await clear.click();
  await search.and(page.locator(':focus')).waitFor();
  assert.equal(await search.inputValue(), '');
  await search.fill('film');
  await search.press('Enter');
  const queueError = drawer.locator('.room-queue').getByRole('alert');
  const retry = queueError.getByRole('button', { name: 'Retry' });
  await retry.waitFor();
  assert.equal(await search.inputValue(), 'film');
  await checkFeedback('[role=alert]');
  await retry.press('Enter');
  const series = drawer.getByRole('button', { name: 'Choose episodes of Film school' });
  const addEpisode = code => drawer.getByRole('button', { name: 'Add Film school · ' + code + ' Framing to the group queue', exact: true });
  await addEpisode('S1E2').waitFor();
  await addEpisode('S2E4').waitFor();
  const film = drawer.getByRole('button', { name: 'Add The group film to the group queue', exact: true });
  await film.and(page.locator(':focus')).waitFor();
  assert.equal(await film.count(), 1);
  assert.equal(searchAttempts, 2);
  await film.press('ArrowDown');
  await series.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('End');
  await addEpisode('S2E4').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Home');
  await film.and(page.locator(':focus')).waitFor();
  await keyboardInset(page, 0);
  await page.setViewportSize(original);
  await series.click();
  const back = drawer.getByRole('button', { name: 'Back to search results' });
  await back.waitFor();
  assert.ok(await back.evaluate(node => node.matches(':focus')));
  await retry.press('Enter');
  await addEpisode('S1E2').and(page.locator(':focus')).waitFor();
  assert.equal(episodeAttempts, 2);
  assert.equal(searchAttempts, 2);
  await page.keyboard.press('Escape');
  assert.ok(await series.evaluate(node => node.matches(':focus')));
  await series.press('Enter');
  await back.press('Enter');
  await series.press('Enter');
  await addEpisode('S2E4').click();
  await until(() => count('Queue') === 1);
  assert.deepEqual(requests.find(row => row.route === '/SyncPlay/Queue').body.ItemIds, [episode.Id]);
  await drawer.getByText(/Waiting for the server to confirm/).waitFor();
  assert.equal(await drawer.locator('ol li').count(), 1);
  queued.push({ ItemId: episode.Id, PlaylistItemId: '9'.repeat(32) });
  for (let i = 0; i < 12; i++) queued.push({ ItemId: item, PlaylistItemId: (i + 1).toString(16).padStart(32, 'f') });
  queue('Queue');
  await drawer.getByRole('button', { name: 'Show more queue items', exact: true }).click();
  assert.equal(await drawer.locator('ol li').count(), 14);
  assert.equal(await drawer.locator('ol button[aria-current="true"]').count(), 1);
  const roomSize = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 568 });
  const rows = drawer.locator('ol li'), current = rows.first().locator('.member');
  await rows.nth(1).getByRole('button', { name: 'Queue item 2 · Film school · S2E4 Framing', exact: true }).waitFor();
  await rows.nth(2).locator('.list-more').waitFor();
  const colors = node => [getComputedStyle(node).color, getComputedStyle(node).backgroundColor];
  const selectedColors = await current.evaluate(colors);
  await current.press('ArrowDown');
  await rows.nth(1).locator('.member:focus').waitFor();
  await page.keyboard.press('Home');
  await current.and(page.locator(':focus')).waitFor();
  await current.press('Tab');
  await page.keyboard.press('Shift+Tab');
  await current.and(page.locator(':focus-visible')).waitFor();
  assert.deepEqual(await current.evaluate(colors), selectedColors);
  // The playing film occurs several times. Only edit the copy in the third row.
  const copy = queued[2].PlaylistItemId;
  await rows.nth(2).getByRole('button', { name: /More actions for Queue item 3 · The group film/ }).press('Enter');
  await button('Move item up').click();
  await until(() => count('MovePlaylistItem') === 1);
  assert.deepEqual(requests.find(row => row.route === '/SyncPlay/MovePlaylistItem').body, { PlaylistItemId: copy, NewIndex: 1 });
  queued.splice(1, 0, ...queued.splice(2, 1));
  queue('MoveItem');
  await rows.nth(1).locator('.member:focus').waitFor();
  await rows.nth(1).getByRole('button', { name: /More actions for Queue item 2 · The group film/ }).click();
  await button('Remove').click();
  await until(() => count('RemoveFromPlaylist') === 1);
  assert.deepEqual(requests.find(row => row.route === '/SyncPlay/RemoveFromPlaylist').body.PlaylistItemIds, [copy]);
  queued.splice(1, 1);
  queue('RemoveItems');
  await rows.nth(1).locator('.member:focus').filter({ hasText: 'Framing' }).waitFor();
  assert.equal(await rows.count(), 13);
  assert.equal(await current.getAttribute('aria-current'), 'true');
  assert.equal(await element.evaluate(v => v.currentTime), 3);
  await page.setViewportSize(roomSize);
  await button('Repeat off').click();
  await button('Repeat one').waitFor();
  await page.getByRole('switch', { name: 'Shuffle queue' }).click();
  await page.getByRole('switch', { name: 'Shuffle queue', checked: true }).waitFor();
  await page.getByRole('switch', { name: 'Wait for this player' }).click();
  await page.getByRole('switch', { name: 'Wait for this player', checked: false }).waitFor();
  assert.equal(count('Ready'), 1, 'queue modes do not restart the decoder');
  command('Unpause', 3, Date.now() + 700);
  await delay(120);
  assert.ok(await element.evaluate(v => v.paused));
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 3.2);
  await button('Pause').click();
  await until(() => count('Pause') === 1);
  assert.equal(await element.evaluate(v => v.paused), false);
  command('Pause', 4);
  await button('Play').waitFor();
  await page.getByRole('slider', { name: 'Seek', exact: true }).press('ArrowRight');
  await until(() => count('Seek') === 1);
  command('Seek', 12);
  await until(() => requests.some(({ route, body }) => route === '/SyncPlay/Ready' && body.PositionTicks === 120000000));
  assert.equal(await element.evaluate(v => v.currentTime), 12);

  const other = await open();
  await librarySettings(other).click();
  await other.getByRole('button', { name: 'Watch together' }).click();
  await other.getByRole('button', { name: 'Join Screening' }).click();
  await other.getByText('Another tab is using group playback for this account.').waitFor();
  assert.equal(count('Join'), 0);
  await other.close();
  await page.bringToFront();
  for (const socket of sockets.clients) socket.terminate();
  await drawer.getByRole('button', { name: 'Rejoin group', exact: true }).waitFor();
  await until(() => connections === 2);
  assert.equal(await element.count(), 0);
  assert.equal(count('Join'), 0);
  await drawer.getByRole('button', { name: 'Rejoin group', exact: true }).click();
  await until(() => count('Join') === 1 && count('Ready') >= 3);
  // Another member can change playback while the local user is editing the search.
  await page.setViewportSize({ width: 568, height: 260 });
  await search.fill('film');
  await search.press('Shift+ArrowLeft');
  const readyBefore = count('Ready');
  queue();
  await until(() => count('Ready') > readyBefore);
  assert.deepEqual(await search.evaluate(node => [node.matches(':focus'), node.selectionStart, node.selectionEnd]), [true, 3, 4]);
  await search.press('Enter');
  await addEpisode('S2E4').press('Enter');
  const failure = drawer.getByRole('alert').filter({ hasText: 'The room couldn’t be updated.' });
  await failure.waitFor();
  await addEpisode('S2E4').and(page.locator(':focus')).waitFor();
  const reachable = el => {
    const box = el.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= innerHeight && el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  };
  assert.ok(await failure.evaluate(reachable));
  assert.ok(await addEpisode('S2E4').evaluate(reachable));
  await drawer.evaluate(node => node.scrollTop = 0);
  await button('Enter immersive view').click();
  const roomButton = page.locator('.stage button[data-panel="room"]');
  await roomButton.click();
  const panel = page.locator('[data-player-drawer="open"][data-menu="room"]');
  await panel.getByRole('button', { name: 'Refresh room' }).waitFor();
  await panel.getByRole('heading', { name: 'Screening' }).waitFor();
  assert.ok(await panel.getByRole('alert').evaluate(reachable));
  assert.ok(await panel.locator('.room-occurrence[aria-current]').evaluate(reachable));
  await page.keyboard.press('Escape');
  await button('Enter immersive view').waitFor();
  await page.locator('[data-player-drawer="open"]').waitFor({ state: 'hidden' });
  await drawer.getByRole('button', { name: 'Refresh room' }).press('Enter');
  await until(() => count('Join') === 2 && count('Ready') > readyBefore + 1);
  await drawer.locator('.room-occurrence[aria-current]:focus').waitFor();
  assert.equal(await failure.count(), 0);
  assert.equal(count('Queue'), 2, 'refresh resubscribes without replaying the rejected append');
  await page.setViewportSize(original);
  await button('Leave group').click();
  await until(() => count('Leave') === 2);
  await button('Join Screening').waitFor();
  await page.setViewportSize({ width: 320, height: 568 });
  listOffline = true;
  await button('Refresh groups').click();
  const retryList = drawer.getByRole('button', { name: 'Retry' });
  await retryList.and(page.locator(':focus')).waitFor();
  assert.equal(await drawer.getByText('No groups are available.').count(), 0);
  listOffline = false;
  extraGroups = Array.from({ length: 18 }, (_, i) => ({ ...group,
    GroupId: (i + 1).toString(16).padStart(32, '9'), GroupName: 'Lobby ' + (i + 1) }));
  await retryList.press('Enter');
  const last = button('Join Lobby 18');
  await button('Join Screening').press('End');
  await last.and(page.locator(':focus')).waitFor();
  assert.ok(await last.evaluate(reachable));
  await last.press('Enter');
  const unconfirmed = drawer.getByRole('alert').filter({ hasText: 'The server didn’t confirm that you joined.' });
  await unconfirmed.waitFor();
  await last.and(page.locator(':focus')).waitFor();
  await drawer.locator('.room-lobby[aria-busy="false"]').waitFor();
  assert.ok(await last.evaluate(reachable));
  assert.ok(await unconfirmed.evaluate(reachable));
  extraGroups = [];
  await last.press('Enter');
  await drawer.getByRole('alert').filter({ hasText: 'This group no longer exists.' }).waitFor();
  await button('Refresh groups').and(page.locator(':focus')).waitFor();
  await page.setViewportSize(original);
  const reader = await open();
  await librarySettings(reader).click();
  await reader.getByRole('button', { name: 'Watch together' }).click();
  await reader.getByRole('button', { name: 'Join Screening' }).waitFor();
  await page.bringToFront();
  await button('Join Screening').click();
  await button('Leave group').waitFor();
  const previousConnections = connections;
  await page.close();
  await until(() => connections === previousConnections + 1 && sockets.clients.size === 1);
  await reader.bringToFront();
  await reader.setViewportSize({ width: 320, height: 568 });
  unavailable = true;
  await reader.getByRole('button', { name: 'Join Screening' }).click();
  const recovery = reader.locator('.room-recovery');
  await recovery.getByRole('alert').filter({ hasText: 'There is no supported playback method for this version.' }).waitFor();
  const waitSwitch = reader.getByRole('switch', { name: 'Wait for this player', exact: true });
  assert.equal(await waitSwitch.count(), 1);
  assert.ok(await recovery.evaluate(reachable));
  const waits = count('SetIgnoreWait'), ready = count('Ready');
  await waitSwitch.click();
  await reader.getByRole('switch', { name: 'Wait for this player', checked: false }).waitFor();
  unavailable = false;
  await recovery.getByRole('button', { name: 'Retry' }).press('Enter');
  await until(() => count('SetIgnoreWait') === waits + 2 && count('Ready') > ready);
  await recovery.waitFor({ state: 'detached' });
  await reader.locator('.room-roster').getByRole('status').filter({ hasText: 'Paused' }).waitFor();
  assert.equal(await waitSwitch.getAttribute('aria-checked'), 'false');
  assert.ok(await reader.locator('.room-drawer .stage').evaluate(reachable));
  await reader.getByRole('button', { name: 'Leave group' }).click();
  await reader.close();
  await until(() => sockets.clients.size === 0);

  await t.test('a web receiver decodes the selected occurrence and reports queue edits, seeks, automatic advance and stop', async () => {
    const surface = await open();
    try {
      await surface.setViewportSize({ width: 375, height: 640 });
      await librarySettings(surface).click();
      await surface.getByRole('button', { name: 'Receive on this device', exact: true }).click();
      await surface.getByText('On the same account, choose Play on another device.').waitFor();
      const offset = requests.length;
      const reports = event => requests.slice(offset).filter(row => row.route === '/Sessions/Playing' + event).map(row => row.body);
      const started = () => reports(''), ended = () => reports('/Stopped');
      const last = () => reports('/Progress').at(-1);
      const play = (PlayCommand, extra = {}) => publish('Play', { PlayCommand, ControllingUserId: user, ItemIds: [item], ...extra });
      const send = (Command, extra = {}) => publish('Playstate', { Command, ControllingUserId: user, ...extra });
      assert.deepEqual(requests.filter(row => row.route === '/emby/Sessions/Capabilities/Full').at(-1).body.SupportedCommands,
        ['DisplayMessage', 'DisplayContent', 'SetRepeatMode', 'SetShuffleQueue', 'SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist']);
      const mode = (Name, args) => publish('GeneralCommand', { Name, Arguments: args, ControllingUserId: user });
      const notice = (Text, extra = {}) => publish('GeneralCommand', {
        Name: 'DisplayMessage', Arguments: { Text, Header: 'Screening room', ...extra },
      });
      const button = surface.getByRole('alertdialog', { name: 'Server message', exact: true });
      const preview = surface.locator('.receiver-preview');
      const mirror = ItemId => mode('DisplayContent', { ItemId, ItemName: 'Untrusted', ItemType: 'Book' });
      mirror(item);
      await preview.getByRole('heading', { name: movie.Name }).waitFor();
      assert.equal(await preview.getByText('Untrusted').count(), 0);
      assert.ok(await surface.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      mirror(episode.Id);
      await preview.getByRole('heading', { name: show.Name }).waitFor();
      await preview.getByText('S2E4 Framing').waitFor();
      assert.equal(started().length, 0);
      assert.equal(requests.slice(offset).some(row => row.route.endsWith('/PlaybackInfo')), false);
      await surface.keyboard.press('Escape');
      await preview.waitFor({ state: 'detached' });
      await surface.getByText('On the same account, choose Play on another device.').waitFor();
      mirror(item);
      await preview.getByRole('heading', { name: movie.Name }).waitFor();
      notice('<img src="local"> & no markup');
      await button.getByText('<img src="local"> & no markup', { exact: true }).waitFor();
      assert.equal(await button.locator('img').count(), 0);
      await button.getByRole('button', { name: 'Close' }).last().click();
      await button.waitFor({ state: 'detached' });
      play('PlayNow', { ItemIds: [item, item], StartIndex: 1, StartPositionTicks: 30000000 });
      await until(() => started().length === 1);
      await preview.waitFor({ state: 'detached' });
      await surface.waitForFunction(() => {
        const video = document.querySelector('.receiver-page .surface video');
        return video?.readyState >= 2 && video.videoWidth === 128 && video.currentTime > 3.2;
      });
      mirror(episode.Id);
      notice('Five minutes remaining', { TimeoutMs: '1800' });
      const temporary = surface.getByRole('status').filter({ hasText: 'Five minutes remaining' });
      await temporary.waitFor();
      assert.equal(await preview.count(), 0);
      send('Pause');
      await until(() => last()?.IsPaused === true);
      await temporary.waitFor({ state: 'detached' });
      const offered = () => requests.slice(offset).filter(row => row.route === '/emby/Sessions/Capabilities/Full')
        .at(-1)?.body.SupportedCommands ?? [];
      const displays = ['ToggleStats', 'ToggleOsd', 'ToggleFullscreen'];
      await until(() => displays.every(name => offered().includes(name)));
      const stats = surface.getByRole('region', { name: 'Playback statistics' });
      assert.equal(await stats.count(), 0);
      await surface.evaluate(() => {
        window.unrelatedInput = [];
        for (const type of ['keydown', 'keyup', 'player-action']) {
          document.addEventListener(type, () => window.unrelatedInput.push(type), { capture: true, once: true });
        }
      });
      mode('ToggleStats', {});
      await stats.locator('dl').waitFor();
      mode('ToggleStats', {});
      await stats.waitFor({ state: 'detached' });
      const stage = surface.locator('.receiver-page .stage');
      await stage.locator('video').waitFor();
      mode('ToggleOsd', {});
      await surface.locator('.receiver-page .stage.inactive').waitFor();
      mode('ToggleOsd', {});
      await surface.locator('.receiver-page .stage:not(.inactive)').waitFor();
      const fullscreen = surface.locator('.receiver-page .stage[data-immersive]');
      assert.equal(await fullscreen.count(), 0);
      mode('ToggleFullscreen', {});
      await fullscreen.waitFor();
      assert.equal(await surface.evaluate(() => document.fullscreenElement === null), true);
      mode('ToggleFullscreen', {});
      await fullscreen.waitFor({ state: 'detached' });
      if (await stage.locator('video').evaluate(video => document.pictureInPictureEnabled &&
        !!video.requestPictureInPicture && !video.disablePictureInPicture)) {
        await stage.locator('video').evaluate(async video => { await video.requestPictureInPicture(); });
        await until(() => !displays.some(name => offered().includes(name)));
        for (const name of displays) mode(name, {});
        send('Seek', { SeekPositionTicks: 55000000 });
        await until(() => Math.abs(last()?.PositionTicks - 55000000) < 1000000);
        assert.equal(await surface.evaluate(() => !!document.pictureInPictureElement), true);
        await surface.evaluate(() => document.exitPictureInPicture());
        await until(() => displays.every(name => offered().includes(name)));
        assert.equal(await stats.count(), 0);
        assert.equal(await fullscreen.count(), 0);
        await surface.locator('.receiver-page .stage:not(.inactive)').waitFor();
      }
      assert.equal(await stage.locator('video').evaluate(video => video.paused), true);
      assert.deepEqual(await surface.evaluate(() => window.unrelatedInput), []);
      assert.equal(started().length, 1);
      assert.equal(ended().length, 0);
      const first = started()[0];
      assert.equal(first.PlaylistItemId, first.NowPlayingQueue[1].PlaylistItemId);
      assert.equal(first.NowPlayingQueue.length, 2);
      notice('Check the playlist');
      await button.getByText('Check the playlist').waitFor();
      play('PlayNext');
      play('PlayLast');
      await until(() => last()?.NowPlayingQueue?.length === 4);
      await surface.keyboard.press('Escape');
      await button.waitFor({ state: 'detached' });
      const queue = last().NowPlayingQueue;
      assert.deepEqual(queue.slice(0, 2), first.NowPlayingQueue);
      assert.equal(new Set(queue.map(row => row.PlaylistItemId)).size, 4);
      assert.ok(queue.every(row => row.Id === item));
      mode('MovePlaylistItem', { PlaylistItemId: first.PlaylistItemId, NewIndex: '3' });
      await until(() => last()?.NowPlayingQueue?.[3]?.PlaylistItemId === first.PlaylistItemId);
      assert.deepEqual(last().NowPlayingQueue, [queue[0], queue[2], queue[3], queue[1]]);
      assert.equal(last().PlaySessionId, first.PlaySessionId);
      assert.equal(last().IsPaused, true);
      assert.equal(ended().length, 0);
      mode('MovePlaylistItem', { PlaylistItemId: first.PlaylistItemId, NewIndex: '1' });
      await until(() => last()?.NowPlayingQueue?.[1]?.PlaylistItemId === first.PlaylistItemId);
      assert.deepEqual(last().NowPlayingQueue, queue);
      mode('SetShuffleQueue', { ShuffleMode: 'Shuffle' });
      await until(() => last()?.PlaybackOrder === 'Shuffle');
      assert.equal(last().NowPlayingQueue[0].PlaylistItemId, first.PlaylistItemId);
      assert.deepEqual(new Set(last().NowPlayingQueue.map(row => row.PlaylistItemId)), new Set(queue.map(row => row.PlaylistItemId)));
      mode('SetShuffleQueue', { ShuffleMode: 'Sorted' });
      await until(() => last()?.PlaybackOrder === 'Default');
      assert.deepEqual(last().NowPlayingQueue, queue);
      send('Seek', { SeekPositionTicks: 140000000 });
      await until(() => last()?.IsPaused && Math.abs(last().PositionTicks / 1e7 - 14) < 0.4);
      send('NextTrack');
      await until(() => started().length === 2);
      assert.equal(ended()[0].PlaylistItemId, first.PlaylistItemId);
      assert.equal(started()[1].PlaylistItemId, queue[2].PlaylistItemId);
      send('PreviousTrack');
      await until(() => started().length === 3);
      assert.equal(started()[2].PlaylistItemId, first.PlaylistItemId);
      mode('SetRepeatMode', { RepeatMode: 'RepeatOne' });
      await until(() => last()?.RepeatMode === 'RepeatOne');
      send('Seek', { SeekPositionTicks: 390000000 });
      await until(() => started().length === 4);
      assert.equal(started()[3].PlaylistItemId, first.PlaylistItemId);
      assert.equal(started()[3].RepeatMode, 'RepeatOne');
      assert.ok(started()[3].PositionTicks < 10000000);
      mode('SetRepeatMode', { RepeatMode: 'RepeatNone' });
      await until(() => last()?.PlaySessionId === started()[3].PlaySessionId && last()?.RepeatMode === 'RepeatNone');
      send('Seek', { SeekPositionTicks: 390000000 });
      await until(() => started().length === 5);
      assert.equal(started()[4].PlaylistItemId, queue[2].PlaylistItemId);
      send('Stop');
      await until(() => ended().length === 5);
      assert.equal(new Set(started().map(row => row.PlaySessionId)).size, 5);
      assert.deepEqual(ended().map(row => row.PlaySessionId), started().map(row => row.PlaySessionId));
      assert.ok(ended().every(row => JSON.stringify(row.NowPlayingQueue) === JSON.stringify(queue)));
      await surface.locator('.receiver-page .stage').waitFor({ state: 'detached' });
      await until(() => !displays.some(name => offered().includes(name)));
      play('PlayNow', { ItemIds: [item, item, item] });
      await until(() => started().length === 6);
      const [a, b, c] = started()[5].NowPlayingQueue.map(entry => entry.PlaylistItemId);
      mode('SetCurrentPlaylistItem', { PlaylistItemId: c });
      await until(() => started().length === 7);
      assert.equal(started()[6].PlaylistItemId, c);
      mode('RemoveFromPlaylist', { PlaylistItemIds: a + ',' + first.PlaylistItemId });
      mode('RemoveFromPlaylist', { PlaylistItemIds: b });
      await until(() => last()?.PlaySessionId === started()[6].PlaySessionId && last()?.NowPlayingQueue?.length === 2);
      assert.deepEqual(last().NowPlayingQueue.map(entry => entry.PlaylistItemId), [a, c]);
      mode('RemoveFromPlaylist', { PlaylistItemIds: c });
      await until(() => started().length === 8);
      assert.equal(started()[7].PlaylistItemId, a);
      assert.equal(started()[7].NowPlayingQueue.length, 1);
      mode('RemoveFromPlaylist', { PlaylistItemIds: a });
      await until(() => ended().length === 8);
      assert.deepEqual(ended().map(row => row.PlaySessionId), started().map(row => row.PlaySessionId));
      await surface.locator('.receiver-page .stage').waitFor({ state: 'detached' });
      play('PlayNow', { ItemIds: [music.main, item, music.main], StartIndex: 2,
        MediaSourceId: music.main, StartPositionTicks: 30000000 });
      await until(() => started().length === 9);
      const audioQueue = started()[8].NowPlayingQueue;
      assert.deepEqual(audioQueue.map(row => row.Id), [music.main, item, music.main]);
      assert.equal(started()[8].PlaylistItemId, audioQueue[2].PlaylistItemId);
      const audio = surface.locator('.receiver-page .music-player');
      await audio.getByText('Finale', { exact: true }).waitFor();
      await surface.waitForFunction(() => document.querySelector('.receiver-page audio')?.currentTime > 3.1);
      assert.ok(music.reads.includes(music.main));
      send('Pause');
      await until(() => last()?.PlaySessionId === started()[8].PlaySessionId && last()?.IsPaused);
      send('Seek', { SeekPositionTicks: 82500000 });
      await until(() => last()?.IsPaused && Math.abs(last().PositionTicks - 82500000) < 100000);
      await audio.getByRole('button', { name: 'Lyrics', exact: true }).click();
      await audio.getByText('First light', { exact: true }).waitFor();
      await audio.getByRole('button', { name: 'Close', exact: true }).click();
      mode('SetVolume', { Volume: '32' });
      await until(() => last()?.VolumeLevel === 32);
      mode('Mute', {});
      await until(() => last()?.IsMuted && last()?.IsPaused);
      assert.deepEqual(await audio.locator('audio').evaluate(el => [el.paused, el.muted, el.volume]), [true, true, 0.32]);
      mode('RemoveFromPlaylist', { PlaylistItemIds: audioQueue[0].PlaylistItemId });
      await until(() => last()?.NowPlayingQueue?.length === 2);
      assert.deepEqual(last().NowPlayingQueue, audioQueue.slice(1));
      assert.equal(last().PlaylistItemId, audioQueue[2].PlaylistItemId);
      assert.equal(last().IsPaused, true);
      send('PreviousTrack');
      await until(() => started().length === 10);
      assert.equal(started()[9].ItemId, item);
      assert.equal(started()[9].PlaylistItemId, audioQueue[1].PlaylistItemId);
      assert.equal(ended()[8].PlaySessionId, started()[8].PlaySessionId);
      await audio.waitFor({ state: 'detached' });
      send('NextTrack');
      await until(() => started().length === 11);
      assert.equal(started()[10].PlaylistItemId, audioQueue[2].PlaylistItemId);
      assert.notEqual(started()[10].PlaySessionId, started()[8].PlaySessionId);
      assert.equal(started()[10].VolumeLevel, 32);
      assert.equal(started()[10].IsMuted, true);
      assert.deepEqual(await audio.locator('audio').evaluate(el => [el.muted, el.volume]), [true, 0.32]);
      mode('Unmute', {});
      await until(() => last()?.IsMuted === false && last()?.VolumeLevel === 32);
      send('Seek', { SeekPositionTicks: 195000000 });
      await until(() => ended().length === 11);
      assert.deepEqual(ended().map(row => row.PlaySessionId), started().map(row => row.PlaySessionId));
      await audio.waitFor({ state: 'detached' });
      await surface.getByText('On the same account, choose Play on another device.').waitFor();
      assert.equal(await surface.locator('.music-player.compact').count(), 0);
      // The selected occurrence comprises both files. EOF advances within
      // the movie before RepeatOne, while NextTrack skips the whole movie.
      play('PlayNow', { ItemIds: [stacked.Id, item] });
      await until(() => started().length === 12);
      const reel = started()[11];
      assert.equal(reel.ItemId, stacked.Id);
      assert.deepEqual(reel.NowPlayingQueue.map(row => row.Id), [stacked.Id, item]);
      assert.ok(!requests.some(row => row.route === '/Users/' + user + '/Items/' + continuation.Id));
      mode('SetRepeatMode', { RepeatMode: 'RepeatOne' });
      await until(() => last()?.PlaySessionId === reel.PlaySessionId && last()?.RepeatMode === 'RepeatOne');
      send('Seek', { SeekPositionTicks: 390000000 });
      await until(() => started().length === 13);
      const second = started()[12];
      assert.equal(second.ItemId, continuation.Id);
      assert.equal(second.PlaylistItemId, reel.PlaylistItemId);
      assert.equal(second.RepeatMode, 'RepeatOne');
      assert.deepEqual(second.NowPlayingQueue, [{ ...reel.NowPlayingQueue[0], Id: continuation.Id }, reel.NowPlayingQueue[1]]);
      assert.ok(requests.findIndex(row => row.route === '/Users/' + user + '/Items/' + continuation.Id)
        > requests.findIndex(row => row.route === '/Sessions/Playing/Stopped' && row.body.PlaySessionId === reel.PlaySessionId));
      await surface.waitForFunction(() => {
        const video = document.querySelector('.receiver-page .surface video');
        return video?.readyState >= 2 && video.videoWidth === 128 && video.currentTime > 0;
      });
      send('Seek', { SeekPositionTicks: 390000000 });
      await until(() => started().length === 14);
      const repeated = started()[13];
      assert.equal(repeated.ItemId, stacked.Id);
      assert.equal(repeated.PlaylistItemId, reel.PlaylistItemId);
      assert.deepEqual(repeated.NowPlayingQueue, reel.NowPlayingQueue);
      mode('SetRepeatMode', { RepeatMode: 'RepeatNone' });
      await until(() => last()?.PlaySessionId === repeated.PlaySessionId && last()?.RepeatMode === 'RepeatNone');
      send('NextTrack');
      await until(() => started().length === 15);
      assert.equal(started()[14].ItemId, item);
      assert.equal(started()[14].PlaylistItemId, reel.NowPlayingQueue[1].PlaylistItemId);
      partsAvailable = false;
      play('PlayNow', { ItemIds: [stacked.Id] });
      await until(() => requests.filter(row => row.route === '/Videos/' + stacked.Id + '/AdditionalParts').length === 3);
      send('Pause');
      await until(() => last()?.PlaySessionId === started()[14].PlaySessionId && last()?.IsPaused);
      assert.equal(ended().length, 14);
      send('Stop');
      await until(() => ended().length === 15);
      assert.deepEqual(ended().map(row => row.PlaySessionId), started().map(row => row.PlaySessionId));
      await surface.locator('.receiver-page .stage').waitFor({ state: 'detached' });
      await surface.getByRole('button', { name: 'Stop receiving', exact: true }).click();
      await until(() => requests.slice(offset).some(row => row.route === '/Sessions/Capabilities/Full' && !row.body.SupportsMediaControl));
    } finally { await surface.close(); }
    await until(() => sockets.clients.size === 0);
  });

  await t.test('LAN group ownership rejects contenders and follows the lifetime of the owning tab', async () => {
    const contenders = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
    try {
      await Promise.all(contenders.map(async surface => {
        await surface.goto(origin + '/native-transport-test');
        await surface.evaluate(async () => {
          Object.defineProperty(navigator, 'locks', { value: undefined });
          const { claimGroup } = await import('/src/realtime-locks.ts');
          window.claim = async name => {
            try {
              window.release = await claimGroup(name, () => { throw Error('Lost live group lock'); });
              return true;
            } catch (reason) {
              if (reason.message !== 'group-in-use') throw reason;
              return false;
            }
          };
        });
      }));
      const results = await Promise.all(contenders.map(page => page.evaluate(() => window.claim('same-account'))));
      assert.equal(results.filter(Boolean).length, 1);
      const owner = contenders[results.indexOf(true)];
      const [next, last] = contenders.filter(page => page !== owner);
      assert.equal(await next.evaluate(() => window.claim('different-account')), true);
      await next.evaluate(() => window.release());
      await owner.close();
      assert.equal(await next.evaluate(() => window.claim('same-account')), true);
      await next.evaluate(() => window.release());
      assert.equal(await last.evaluate(() => window.claim('same-account')), true);
      await last.evaluate(() => window.release());
    } finally { await Promise.all(contenders.map(surface => surface.close())); }
  });

  await t.test('a single-WebView host without shared workers or locks reuses its socket across library mounts', async () => {
    const surface = await context.newPage();
    await surface.goto(origin + '/native-transport-test');
    await surface.bringToFront();
    const before = connections;
    await surface.evaluate(async url => {
      Object.defineProperty(window, 'SharedWorker', { value: undefined });
      Object.defineProperty(navigator, 'locks', { value: undefined });
      const { openLibraryRealtime } = await import('/src/library-realtime.ts');
      const slot = { slotId: 'native', url, messageTypeField: 'MessageType', invalidationTypes: {},
        syncMessageTypes: ['GroupUpdate'], deviceMessageTypes: ['Play'] };
      async function mount(name) {
        const ready = Promise.withResolvers();
        const timer = setTimeout(() => ready.reject(Error(name + ' mount timed out while ' + document.visibilityState)), 5000);
        try {
          const owner = openLibraryRealtime(notice => { if (notice.type === 'connected') ready.resolve(); }, true);
          owner.replace([slot]);
          await ready.promise;
          return owner;
        } finally { clearTimeout(timer); }
      }
      const first = await mount('first'), second = await mount('second');
      const release = await first.claim(slot.slotId);
      const denied = await second.claim(slot.slotId).then(() => false, reason => reason.message === 'group-in-use');
      if (!denied) throw Error('Two library mounts claimed the same account');
      const deviceDenied = await second.claim(slot.slotId, () => {}).then(() => false, reason => reason.message === 'group-in-use');
      if (!deviceDenied) throw Error('A receiver took over an active group');
      release();
      const events = [];
      const end = await first.claim(slot.slotId, signal => events.push(signal.event));
      const groupDenied = await second.claim(slot.slotId).then(() => false, reason => reason.message === 'group-in-use');
      if (!groupDenied) throw Error('A group took over an active receiver');
      first.replace([{ ...slot, deviceMessageTypes: [] }]);
      if (events.join(',') !== 'connected,revoked') throw Error('Receiver survived a permission change');
      end(); first.close();
      const secondRelease = await second.claim(slot.slotId);
      secondRelease(); second.close();
      const third = await mount('remounted');
      third.close();
    }, origin.replace('http:', 'ws:') + '/films/socket?ApiKey=' + token);
    await until(() => sockets.clients.size === 0);
    assert.equal(connections - before, 2);
    await surface.close();
  });
  assert.equal(peak, 1);
});
