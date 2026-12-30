import { libraryCard, librarySettings, signOut } from './library-controls.mjs';
import { holdSeekToStart, transportReachable } from './playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { preview } from 'vite';

for (const [decoder, stack] of [[false, false], [true, false], [false, true]]) test(stack
  ? 'repair and play the selected multi-file edition after a cold offline launch'
  : (decoder ? 'close the writing tab' : 'pause in a second tab')
  + ', resume and play a ' + (decoder ? 'decoder-backed Matroska' : 'native WebM')
  + ' edition from OPFS on a cold offline launch', { timeout: 60000 }, async t => {
  const tmp = await mkdtemp(join(tmpdir(), 'mm-offline-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const extension = decoder ? 'mkv' : 'webm', contentType = decoder ? 'video/x-matroska' : 'video/webm';
  const file = join(tmp, 'sample.' + extension);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8', '-t', '6',
    '-an', '-c:v', decoder ? 'libx264' : 'libvpx', '-threads', '1', '-pix_fmt', 'yuv420p', file]);
  const bytes = await readFile(file), split = 2048;
  const tailId = '4'.repeat(32);
  let tailBytes;
  if (stack) {
    const tail = join(tmp, 'second.webm');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=8', '-t', '9',
      '-an', '-c:v', 'libvpx', '-threads', '1', '-pix_fmt', 'yuv420p', tail]);
    tailBytes = await readFile(tail);
  }
  assert.ok(bytes.length > split);
  const secondSplit = Math.floor((bytes.length + split) / 2);
  const installing = Promise.withResolvers(), installStopped = Promise.withResolvers();
  const app = await preview({ root: fileURLToPath(new URL('../../apps/web', import.meta.url)), logLevel: 'error',
    plugins: decoder ? [{ name: 'pause-offline-decoder-install', enforce: 'pre', configurePreviewServer(server) {
      let held = false;
      server.middlewares.use((req, res, next) => {
        if (held || !req.url?.endsWith('/avplayer/avplayer.js')) return next();
        held = true;
        res.on('close', installStopped.resolve);
        installing.resolve();
      });
    } }] : [],
    build: { outDir: process.env.MM_OFFLINE_TEST_DIST || 'dist' }, preview: { host: '127.0.0.1', port: 0 } });
  t.after(() => { app.httpServer.closeAllConnections(); return app.close(); });
  const origin = 'http://127.0.0.1:' + app.httpServer.address().port;
  const user = '1'.repeat(32), movie = '2'.repeat(32), edition = '3'.repeat(32);
  const viewer = { Id: user, ServerId: 'offline-fixture', Name: 'Viewer', Configuration: {},
    Policy: { IsAdministrator: false, EnableContentDownloading: true, SyncPlayAccess: 'None' } };
  let liveChecks = 0, canSaveEdition = true;
  const item = { Id: movie, Type: 'Movie', Name: 'Offline.fixture.' + 'LongUnbrokenFilename'.repeat(3), RunTimeTicks: 60000000 };
  const downloads = [], unexpected = [];
  const closed = Promise.withResolvers();
  const server = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost'), path = url.pathname;
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, ETag');
    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ?? 'Authorization');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      return res.writeHead(204).end();
    }
    const json = data => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/sub/System/Ping') return json('MediaManager');
    if (path === '/sub/Users/AuthenticateByName') return json({ AccessToken: 'offline-fixture-token',
      User: viewer, ServerId: viewer.ServerId });
    if (!req.headers.authorization?.includes('Token="offline-fixture-token"')) return res.writeHead(401).end();
    if (path === '/sub/Users/Me' && req.method === 'GET') { liveChecks++; return json(viewer); }
    if (path === '/sub/Users/' + user) return json(viewer);
    if (path === '/sub/UserViews') return json({ Items: [] });
    if (path === '/sub/System/Info/Public') return json({ Version: '10.11.0' });
    if (path === '/sub/DisplayPreferences/usersettings') return json({
      CustomPrefs: Object.fromEntries(Array.from({ length: 10 }, (_, index) => ['homesection' + index, 'none'])),
    });
    if (path === '/sub/Items/' + movie + '/ThemeMedia') return json({ ThemeVideosResult: { Items: [] }, ThemeSongsResult: { Items: [] } });
    if (path === '/sub/Items/' + movie + '/Similar') return json({ Items: [], TotalRecordCount: 0 });
    if (path === '/sub/Users/' + user + '/Items') return json({ Items: [{ ...item, CanDownload: true }], TotalRecordCount: 1 });
    if (path === '/sub/Users/' + user + '/Items/' + movie) return json({ ...item, CanDownload: false,
      MediaSources: [{ Id: edition, Name: 'Extended', Container: extension }, { Id: movie, Name: 'Original', Container: extension }] });
    if (path === '/sub/Users/' + user + '/Items/' + edition) return json({ ...item, Id: edition, CanDownload: canSaveEdition,
      HasSegments: true, PartCount: stack ? 2 : 1 });
    if (stack) {
      const tail = { Id: tailId, Name: 'Final reel', Type: 'Video', RunTimeTicks: 90000000 };
      if (path === '/sub/Videos/' + edition + '/AdditionalParts') return json({ Items: [tail], StartIndex: 0, TotalRecordCount: 1 });
      if (path === '/sub/Users/' + user + '/Items/' + tailId) return json({ ...tail, CanDownload: true,
        MediaSources: [{ Id: tailId, Name: 'Reel two', Container: extension }] });
      if (path === '/sub/Items/' + edition + '/Download' || path === '/sub/Items/' + tailId + '/Download') {
        const id = path.split('/')[3];
        downloads.push(id);
        const payload = id === edition ? bytes : tailBytes;
        return res.writeHead(200, { 'Content-Type': contentType, ETag: '"' + id + '"', 'Content-Length': payload.length }).end(payload);
      }
    }
    if (path === '/sub/MediaSegments/' + edition) return json({ Items: [{ Type: 'Intro', StartTicks: 0, EndTicks: 26000000 }] });
    if (path === '/sub/Items/' + edition + '/Download') {
      downloads.push({ range: req.headers.range, validator: req.headers['if-range'], search: url.search });
      if (downloads.length === 1) {
        res.writeHead(200, { 'Content-Type': contentType, ETag: '"cut-1"', 'Content-Length': bytes.length });
        res.on('close', closed.resolve);
        return res.write(bytes.subarray(0, split));
      }
      if (!decoder && downloads.length === 2) return res.writeHead(503).end();
      const start = req.headers.range === 'bytes=' + split + '-' ? split
        : req.headers.range === 'bytes=' + secondSplit + '-' ? secondSplit : undefined;
      if (start === undefined || req.headers['if-range'] !== '"cut-1"') return res.writeHead(412).end();
      const end = !decoder && start === split ? secondSplit : bytes.length;
      res.writeHead(206, { 'Content-Type': contentType, ETag: '"cut-1"', 'Content-Length': end - start,
        'Content-Range': `bytes ${start}-${end - 1}/${bytes.length}` });
      return res.end(bytes.subarray(start, end));
    }
    if (path === '/sub/Sessions/Logout') return res.writeHead(204).end();
    unexpected.push(path);
    return res.writeHead(404).end();
  });
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US' });
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:)/, route => route.abort());
  const button = (page, name) => page.getByRole('button', { name, exact: true });
  async function library() {
    const page = await context.newPage();
    await page.goto(origin);
    return page;
  }
  const page = await library();
  await page.getByRole('button', { name: 'Media library', exact: true }).click();
  await page.getByLabel('Server URL').fill('http://127.0.0.1:' + server.address().port + '/sub');
  await page.getByLabel('Username').fill('Viewer');
  await button(page, 'Sign in').click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'All movies', exact: true }).click();
  await libraryCard(page, item.Name).click();
  const versions = page.getByRole('group', { name: 'Version' });
  await versions.getByRole('button').click();
  await versions.getByRole('option', { name: 'Original' }).click();
  await versions.getByRole('button', { name: 'Version Original' }).waitFor();
  assert.equal(await button(page, 'Save offline').count(), 0);
  await versions.getByRole('button').click();
  await versions.getByRole('option', { name: 'Extended' }).click();
  await versions.getByRole('button', { name: 'Version Extended', exact: true }).waitFor();
  await page.locator('.detail-progress').getByText('Progress unknown', { exact: true }).waitFor();
  await button(page, 'Save offline').click();
  if (stack) {
    const part = (tab, number) => tab.getByRole('listitem').filter({ hasText: 'Part ' + number + ' of 2' });
    for (const index of [1, 2]) await button(part(page, index), 'Play offline').waitFor();
    assert.deepEqual(downloads.slice().sort(), [edition, tailId]);
    await button(part(page, 2), 'Remove download').click();
    const confirmation = page.getByRole('alertdialog');
    await confirmation.getByText(/Part 2 of 2/).waitFor();
    await button(confirmation, 'Remove download').click();
    await button(page, 'Retry').click();
    await button(part(page, 2), 'Play offline').waitFor();
    assert.deepEqual(downloads.slice().sort(), [edition, tailId, tailId]);
    // Drop the head too, then reopen the list without a saved detail page.
    await button(part(page, 1), 'Remove download').click();
    await confirmation.getByText(/Part 1 of 2/).waitFor();
    await button(confirmation, 'Remove download').click();
    await part(page, 1).waitFor({ state: 'detached' });
    await page.reload();
    await button(page, 'Downloads').click();
    await button(part(page, 2), 'Play offline').waitFor();
    await page.getByText('Some parts of this video are missing from your downloads.', { exact: true }).waitFor();
    await button(page, 'Retry').click();
    await button(part(page, 1), 'Play offline').waitFor();
    assert.deepEqual(downloads.slice().sort(), [edition, edition, tailId, tailId]);
    // Evict the second original behind SQLite's back. Opening Downloads
    // must find the damage without a failed attempt to start the decoder.
    assert.notEqual(tailBytes.length, bytes.length);
    await page.evaluate(async size => {
      const root = await navigator.storage.getDirectory();
      const media = await root.getDirectoryHandle('offline-media');
      for await (const slot of media.values()) {
        for await (const folder of slot.values()) {
          const part = await (await folder.getFileHandle('0')).getFile();
          if (part.size === size) return folder.removeEntry('0');
        }
      }
      throw Error('Second original not found');
    }, tailBytes.length);
    await page.reload();
    await button(page, 'Downloads').click();
    await part(page, 2).getByText('The file is incomplete. Retry to download it again.', { exact: true }).waitFor();
    await button(part(page, 1), 'Play offline').waitFor();
    assert.equal(await button(part(page, 2), 'Play offline').count(), 0);
    await button(part(page, 2), 'Retry').click();
    await button(part(page, 2), 'Play offline').waitFor();
    assert.deepEqual(downloads.slice().sort(), [edition, edition, tailId, tailId, tailId]);
    await page.close();
    await context.setOffline(true);
    const offline = await library();
    const controls = await library();
    await button(part(controls, 1), 'Play offline').waitFor();
    await button(part(offline, 1), 'Play offline').click();
    const decoded = width => offline.waitForFunction(width => {
      const video = document.querySelector('video');
      return video?.videoWidth === width && video.currentTime > .1 && !video.paused && !video.error;
    }, width);
    await decoded(128);
    await offline.locator('input[aria-label="Seek"]').press('End');
    await decoded(160);
    assert.equal(await offline.locator('video').count(), 1);
    assert.equal(await offline.getByRole('alert').count(), 0);
    await button(offline, 'Pause').click();
    const removePart = async number => {
      await button(part(controls, number), 'Remove download').click();
      const dialog = controls.getByRole('alertdialog');
      await dialog.getByText('Part ' + number + ' of 2', { exact: false }).waitFor();
      await button(dialog, 'Remove download').click();
      await part(controls, number).waitFor({ state: 'detached' });
    };
    await removePart(1);
    const at = await offline.locator('video').evaluate(video => video.currentTime);
    await button(offline, 'Play').click();
    await offline.waitForFunction(at => {
      const video = document.querySelector('video');
      return video?.videoWidth === 160 && video.currentTime > at + 1 && !video.error;
    }, at);
    await removePart(2);
    await offline.locator('video').waitFor({ state: 'detached' });
    await offline.getByText('No downloads for this account.', { exact: true }).waitFor();
    assert.deepEqual(downloads.slice().sort(), [edition, edition, tailId, tailId, tailId]);
    assert.deepEqual(unexpected, []);
    return;
  }
  await page.waitForFunction(n => document.querySelector('progress')?.value === n, split);
  await button(page, 'Downloads').and(page.locator('[aria-current=page]')).waitFor();

  const second = await library();
  await second.setViewportSize({ width: 320, height: 568 });
  await button(second, 'Downloads').click();
  if (decoder) await page.close();
  else await button(second, 'Pause').press('Enter');
  await closed.promise;
  await button(second, 'Resume download').waitFor();
  if (!decoder) {
    assert.ok(await button(second, 'Resume download').evaluate(node => node === document.activeElement));
    await button(page, 'Resume download').waitFor();
    await page.keyboard.press('Escape');
    const paused = button(page, 'Downloads · Paused');
    await paused.and(page.locator(':focus')).waitFor();
    await paused.press('Enter');
    await button(page, 'Resume download').and(page.locator(':focus')).waitFor();
    await button(page, 'Back').click();
    await paused.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Escape');
    await libraryCard(page, item.Name).and(page.locator(':focus')).waitFor();
    await button(page, 'More actions for ' + item.Name).click();
    await paused.click();
    await button(page, 'Resume download').and(page.locator(':focus')).waitFor();
    assert.equal(downloads.length, 1, 'Opening a paused transfer cannot implicitly start another request');
  }
  assert.ok(await second.getByRole('listitem').filter({ hasText: item.Name }).evaluate(row =>
    document.documentElement.scrollWidth <= innerWidth && [...row.querySelectorAll('button')].every(button => {
      const { left, right, width, height } = button.getBoundingClientRect();
      return left >= 0 && right <= innerWidth && width >= 44 && height >= 44;
    })));
  assert.equal(await second.getByRole('progressbar', { name: 'Download progress' }).evaluate(node => node.value), split);
  await second.setViewportSize({ width: 568, height: 260 });
  assert.ok(await second.locator('.download-list .media-file-row').evaluate(row => {
    const box = row.getBoundingClientRect();
    return box.top >= document.querySelector('.catalog-shell').getBoundingClientRect().bottom &&
      box.bottom <= document.querySelector('.home-bar nav').getBoundingClientRect().top;
  }));
  await second.setViewportSize({ width: 320, height: 568 });
  await button(second, 'Cancel download').click();
  const cancel = second.getByRole('alertdialog', { name: /Cancel this download/ });
  await cancel.getByText(item.Name, { exact: true }).waitFor();
  await cancel.getByRole('button', { name: 'Keep download', exact: true }).click();
  await cancel.waitFor({ state: 'detached' });
  await second.keyboard.press('End');
  assert.ok(await button(second, 'Resume download').evaluate(node => node === document.activeElement));
  await second.keyboard.press('ArrowRight');
  assert.ok(await button(second, 'Cancel download').evaluate(node => node === document.activeElement));
  if (!page.isClosed()) await page.close();
  await second.reload();
  await button(second, 'Downloads').click();
  if (decoder) {
    await button(second, 'Resume download').click();
    await installing.promise;
    await button(second, 'Pause').click();
    await installStopped.promise;
    await button(second, 'Resume download').click();
  } else {
    canSaveEdition = false;
    await button(second, 'Resume download').click();
    const denied = second.getByRole('status').filter({ hasText: 'This account no longer has permission to download this version.' });
    await denied.waitFor();
    assert.equal(downloads.length, 1, 'A denied edition must not start a range transfer');
    assert.equal(await second.getByRole('progressbar', { name: 'Download progress' }).evaluate(node => node.value), split);
    canSaveEdition = true;
    const retry = button(second, 'Retry');
    await retry.and(second.locator(':focus')).waitFor();
    await retry.press('Enter');
    await denied.waitFor({ state: 'detached' });
    const failure = second.getByRole('status').filter({ hasText: 'Check your connection and try again.' });
    await failure.waitFor();
    await retry.and(second.locator(':focus')).waitFor();
    assert.equal(await second.getByRole('progressbar', { name: 'Download progress' }).evaluate(node => node.value), split);
    for (const action of [retry, button(second, 'Cancel download')]) {
      const description = await action.evaluate(node => node.getAttribute('aria-describedby').split(' ')
        .map(id => document.getElementById(id)?.textContent).join(' '));
      assert.ok(description.includes(item.Name) && description.includes('Extended') && description.includes(await failure.textContent()));
    }
    for (const viewport of [{ width: 274, height: 488 }, { width: 568, height: 260 }]) {
      await second.setViewportSize(viewport);
      assert.ok(await failure.evaluate(node => {
        const box = node.getBoundingClientRect();
        return box.width > innerWidth * .72 && box.bottom <= document.querySelector('.home-bar nav').getBoundingClientRect().top;
      }));
    }
    await retry.press('Enter');
    await second.setViewportSize({ width: 320, height: 568 });
  }
  await button(second, 'Play offline').waitFor();
  assert.equal(await second.getByRole('progressbar', { name: 'Download progress' }).count(), 0);
  assert.doesNotMatch(await second.getByRole('listitem').filter({ hasText: item.Name }).innerText(), / \/ /);
  await button(second, 'Remove download').click();
  const remove = second.getByRole('alertdialog', { name: /Remove this offline copy/ });
  await remove.getByText('Extended', { exact: true }).waitFor();
  await second.keyboard.press('Escape');
  await remove.waitFor({ state: 'detached' });
  await button(second, 'Play offline').waitFor();
  assert.ok(await second.evaluate(async () => (await caches.keys()).some(name => name.startsWith('mediamanager-download-player:'))));
  assert.equal(await second.evaluate(async () => (await caches.keys()).some(name => name.startsWith('mediamanager-download-decoder:'))), decoder);
  const cachedPlayers = await second.evaluate(async () => {
    const name = (await caches.keys()).find(key => key.startsWith('mediamanager-engine:'));
    return name ? (await (await caches.open(name)).keys()).map(key => new URL(key.url).pathname) : [];
  });
  assert.ok(cachedPlayers.some(path => path.endsWith('/avplayer/pgs.js')), 'PGS sidecars must also work with direct offline video');
  assert.equal(cachedPlayers.some(path => path.endsWith('/avplayer/avplayer.js')), decoder);
  const first = { range: undefined, validator: undefined, search: '' };
  const resume = { range: 'bytes=' + split + '-', validator: '"cut-1"', search: '' };
  const remainder = { ...resume, range: 'bytes=' + secondSplit + '-' };
  assert.deepEqual(downloads, decoder ? [first, resume] : [first, resume, resume, remainder]);
  await button(second, 'Search').click();
  const search = second.getByRole('searchbox', { name: 'Search your library' });
  await search.fill('extended');
  await search.press('Enter');
  const result = second.locator('.local-search-results button:focus').filter({ hasText: item.Name });
  await result.getByText('Extended', { exact: true }).waitFor();
  assert.ok(await result.evaluate(node => node.getBoundingClientRect().right <= innerWidth));
  if (!decoder) {
    await result.press('Enter');
    await button(second, 'Stop playback').waitFor();
    await second.setViewportSize({ width: 568, height: 260 });
    await second.keyboard.press('Escape');
    await result.waitFor();
    assert.equal(await search.inputValue(), 'extended');
    assert.ok(await result.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.bottom <= document.querySelector('.home-bar nav').getBoundingClientRect().top &&
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }));
  }
  await second.close();

  await context.setOffline(true);
  const beforeOffline = liveChecks;
  assert.ok(beforeOffline > 0, 'Reopening online must check the current grant before resuming the download');
  const offline = await library();
  await offline.setViewportSize({ width: 568, height: 320 });
  if (decoder) {
    // Simulate eviction of one decoder asset while keeping the actual movie offline.
    await button(offline, 'Play offline').waitFor();
    await offline.evaluate(async () => {
      const cache = await caches.open((await caches.keys()).find(name => name.startsWith('mediamanager-engine:')));
      const script = (await cache.keys()).find(key => key.url.endsWith('/avplayer/avplayer.js'));
      const saved = await cache.match(script);
      await cache.delete(script);
      window.restoreDecoder = () => cache.put(script, saved);
    });
    await button(offline, 'Play offline').press('Enter');
    await offline.getByRole('alert').filter({ hasText: 'The decoder package could not be loaded.' }).waitFor();
    const retry = button(offline, 'Retry');
    await retry.and(offline.locator(':focus')).waitFor();
    await offline.evaluate(() => window.restoreDecoder());
    await retry.press('Enter');
  } else await button(offline, 'Play offline').click();
  await button(offline, 'Skip intro').waitFor();
  assert.equal(await offline.getByRole('alert').count(), 0);
  assert.ok(await button(offline, 'Skip intro').locator('span').evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.ok(await transportReachable(offline));
  await offline.setViewportSize({ width: 568, height: 260 });
  assert.ok(await transportReachable(offline));
  // Observe successful SQLite writes without leaving the paused player.
  await offline.evaluate(() => {
    const send = Worker.prototype.postMessage;
    window.bookmarks = [];
    Worker.prototype.postMessage = function (...args) {
      const [command] = args;
      if (command?.method === 'saveOfflinePosition') {
        const saved = ({ data }) => {
          if (data?.id !== command.id) return;
          this.removeEventListener('message', saved);
          if (!data.error) window.bookmarks.push(command.args[1]);
        };
        this.addEventListener('message', saved);
      }
      return send.apply(this, args);
    };
  });
  await button(offline, 'Pause').click();
  await button(offline, 'Play').waitFor();
  await offline.waitForFunction(() => window.bookmarks.length > 0);
  if (decoder) await offline.evaluate(() => {
    const engine = window.AVPlayer.Instances[0], { seek } = engine;
    window.seekAttempts = [];
    engine.seek = async function (...args) {
      const attempt = { targetMs: Number(args[0]), startMs: Number(this.currentTime) };
      window.seekAttempts.push(attempt);
      const result = await seek.apply(this, args);
      attempt.result = Number(result);
      attempt.endMs = Number(this.currentTime);
      return result;
    };
  });
  await button(offline, 'Skip intro').click();
  try {
    await offline.waitForFunction(() => window.bookmarks.at(-1) >= 2.5);
  } catch (error) {
    t.diagnostic(JSON.stringify(await offline.evaluate(() => {
      const video = document.querySelector('.stage video'), engine = window.AVPlayer?.Instances[0];
      return { bookmarks: window.bookmarks, attempts: window.seekAttempts, engineMs: Number(engine?.currentTime),
        mse: engine?.isMSE(), seek: document.querySelector('input[aria-label="Seek"]')?.value,
        video: video && { current: video.currentTime, seeking: video.seeking, paused: video.paused, ready: video.readyState,
          error: video.error?.code, buffered: Array.from({ length: video.buffered.length },
            (_, i) => [video.buffered.start(i), video.buffered.end(i)]) } };
    })));
    throw error;
  }
  const cancelSeek = decoder && await holdSeekToStart(offline);
  const savedBeforeClosing = await offline.evaluate(() => window.bookmarks.length);
  await button(offline, 'Stop playback').click();
  if (cancelSeek) await cancelSeek();
  await offline.waitForFunction(count => window.bookmarks.length > count, savedBeforeClosing);
  assert.ok(await offline.evaluate(() => window.bookmarks.at(-1) >= 2.5));
  await offline.waitForFunction(() => document.activeElement?.getAttribute('aria-label') === 'Play offline');
  if (decoder) await offline.evaluate(() => {
    // Clearing newly attached MSE buffers with a second seek can stall the first resumed frame.
    const engine = window.AVPlayer.prototype, { seek, play } = engine;
    const starts = new WeakMap();
    engine.seek = function (time, ...args) {
      starts.set(this, Number(time));
      return seek.call(this, time, ...args);
    };
    engine.play = function (...args) {
      window.resumeAtMs = starts.get(this) ?? 0;
      engine.seek = seek;
      engine.play = play;
      return play.apply(this, args);
    };
  });
  await button(offline, 'Play offline').click();
  await button(offline, 'Stop playback').waitFor();
  await offline.waitForFunction(() => Number(document.querySelector('input[aria-label="Seek"]')?.value) >= 2.5);
  if (decoder) assert.ok(await offline.evaluate(() => window.resumeAtMs >= 2500), 'The MKV must open at its bookmark before playback begins');
  if (!decoder) {
    await offline.locator('input[aria-label="Seek"]').press('End');
    await offline.getByText('Watched', { exact: true }).waitFor();
    const replay = button(offline, 'Replay');
    await replay.and(offline.locator(':focus')).waitFor();
    await replay.press('Enter');
    await button(offline, 'Skip intro').waitFor();
  }
  assert.equal(liveChecks, beforeOffline, 'Cached playback must work without an online identity response');
  await context.setOffline(false);
  const account = await library();
  await librarySettings(account).click();
  assert.ok(liveChecks > beforeOffline, 'An online cold start must review the account again');
  await signOut(account);
  await button(offline, 'Media library').click();
  await button(offline, 'Sign in').waitFor();
  assert.equal(await offline.locator('video').count(), 0);
  assert.deepEqual(await offline.evaluate(async () => {
    const root = await navigator.storage.getDirectory();
    return Array.fromAsync((await root.getDirectoryHandle('offline-media')).keys());
  }), []);
  assert.deepEqual(unexpected, []);
});
