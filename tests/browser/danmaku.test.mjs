import { openPanel, closePanel } from './playback-controls.mjs';
import { keyboardInset } from './keyboard.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { build, preview } from 'vite';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('real playback renders XML at the media clock, matches a file, selects an episode and tears down on disable', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'mediamanager-danmaku-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const movie = join(dir, 'Night Sky.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=8:d=16',
    '-an', '-c:v', 'libvpx', '-threads', '1', movie]);
  const media = await readFile(movie);
  const xml = '<i><d p="0,5,25,16711680,0,0,user,1">FIRST COMMENT</d>'
    + '<d p="8,4,25,65280,0,0,user,2">LATER COMMENT</d></i>';
  const title = 'Night Sky';
  const requests = [], proxyRequests = [];
  let recovered = false;
  const service = await listen(t, createServer(async (req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'content-type,x-appid,x-signature,x-timestamp');
    if (req.method === 'OPTIONS') return res.writeHead(204).end();
    const url = new URL(req.url, 'http://localhost'), body = [];
    for await (const chunk of req) body.push(chunk);
    if (url.pathname.startsWith('/cors/')) {
      proxyRequests.push({ path: url.pathname, headers: req.headers });
      res.setHeader('Content-Type', 'application/json');
      if (url.pathname === '/cors/https://api.dandanplay.net/api/v2/search/episodes') {
        return res.end(JSON.stringify({ animes: [{ animeTitle: title, episodes: [{ episodeId: 31, episodeTitle: 'Pilot' }] }] }));
      }
      if (url.pathname === '/cors/https://api.dandanplay.net/api/v2/comment/31') {
        return res.end(JSON.stringify({ comments: [{ p: '0,5,16711680,[sample]', m: 'Proxy comment' }] }));
      }
      return res.writeHead(404).end();
    }
    requests.push({ path: url.pathname, query: Object.fromEntries(url.searchParams), body: body.length && JSON.parse(Buffer.concat(body)) });
    const root = '/configured/api/v1/local-token/api/v2/';
    res.setHeader('Content-Type', 'application/json');
    if (url.pathname === root + 'match') {
      const { fileName } = requests.at(-1).body;
      if (fileName === 'Broken' && !recovered) return res.writeHead(503).end();
      if (fileName === 'Verified') return res.end(JSON.stringify({ isMatched: true, matches: [
        { episodeId: 32, animeTitle: fileName, episodeTitle: 'Pilot' },
      ] }));
      return res.end(JSON.stringify({ isMatched: false, matches: [] }));
    }
    if (url.pathname === root + 'search/episodes' && url.searchParams.get('anime') === 'Empty') {
      return res.end(JSON.stringify({ animes: [] }));
    }
    if (url.pathname === root + 'search/episodes') return res.end(JSON.stringify({ animes: [
        { animeTitle: title, episodes: Array.from({ length: 13 }, (_, i) => ({ episodeId: i + 31, episodeTitle: 'Episode ' + (i + 1) })) },
    ] }));
    if (url.pathname === root + 'comment/32') return res.end(JSON.stringify({ comments: [{ p: '0,5,16711680,[local]', m: 'Online chorus' }] }));
    res.writeHead(404).end();
  }));
  const config = { root: resolve('apps/web'), build: { outDir: join(dir, 'dist') }, logLevel: 'error' };
  await build(config);
  const app = await preview({ ...config, preview: { host: '127.0.0.1', port: 0, allowedHosts: ['mediamanager-lan.test'] } });
  t.after(() => app.close());
  const origin = 'http://127.0.0.1:' + app.httpServer.address().port;
  const browser = await chromium.launch({ args: ['--no-proxy-server'] });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US', viewport: { width: 1100, height: 800 } });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto(origin);
  await page.getByLabel('Media files').setInputFiles([
    { name: title + '.webm', mimeType: 'video/webm', buffer: media },
    { name: title + '.xml', mimeType: 'text/xml', buffer: Buffer.from(xml) },
  ]);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const stage = page.locator('.stage'), video = stage.locator('video').first();
  const panel = stage.locator('.danmaku-panel');
  const toggle = panel.getByRole('switch', { name: 'Show danmaku' });
  const startupWorkers = page.workers().filter(worker => worker.url().includes('library-worker'));
  await Promise.all(startupWorkers.map(worker => once(worker, 'close', { signal: AbortSignal.timeout(5000) })));
  const workerCount = page.workers().length;
  assert.equal(await stage.locator('.danmaku-overlay').count(), 0);
  assert.deepEqual(requests, []);
  await openPanel(page, 'comments');
  assert.equal(await toggle.getAttribute('aria-checked'), 'false');
  await toggle.click();
  await panel.getByText('2 comments', { exact: true }).waitFor();
  await panel.getByText(title + '.xml', { exact: true }).waitFor();
  const heat = stage.locator('.timeline-heatmap svg');
  await heat.waitFor();
  const curve = await heat.locator('path').last().getAttribute('d');
  assert.ok(curve.startsWith('M0 91Q') && !curve.includes('NaN'), 'A single isolated comment is a small bump');
  assert.equal(await heat.evaluate(node => getComputedStyle(node).pointerEvents), 'none');
  assert.deepEqual(requests, []);
  await closePanel(page);
  async function seek(time) {
    await video.evaluate((v, t) => new Promise(resolve => {
      v.addEventListener('seeked', resolve, { once: true });
      v.currentTime = t;
    }), time);
  }
  async function colorFrame(channel) {
    for (let attempt = 0; attempt < 20; attempt++) {
      const { data } = PNG.sync.read(await stage.screenshot());
      let pixels = 0;
      for (let i = 0; i < data.length; i += 4) {
        // The fixed top/bottom lanes now sit under the translucent transport scrims.
        const ink = data[i + channel];
        if (ink > 36 && ink > 4 * Math.max(data[i + 1 - channel], data[i + 2])) pixels++;
      }
      if (pixels > 40) return;
      await delay(50);
    }
    assert.fail('Missing rendered comment color ' + channel);
  }
  await seek(1); await colorFrame(0);
  const overlay = stage.locator('.danmaku-overlay');
  const bounds = await overlay.boundingBox();
  // Moving a paused player between displays must refresh the raster without changing the layout.
  const display = await page.context().newCDPSession(page);
  try {
    for (const deviceScaleFactor of [1, 1.25, 1.5, 2, 1]) {
      await display.send('Emulation.setDeviceMetricsOverride', { ...page.viewportSize(), mobile: false, deviceScaleFactor });
      await page.waitForFunction(ratio => {
        const canvas = document.querySelector('.danmaku-overlay canvas');
        return canvas && window.devicePixelRatio === ratio && canvas.width === Math.round(canvas.clientWidth * ratio)
          && canvas.height === Math.round(canvas.clientHeight * ratio);
      }, deviceScaleFactor, { timeout: 5000 });
      assert.deepEqual(await overlay.boundingBox(), bounds);
      await colorFrame(0);
    }
  } finally {
    await display.send('Emulation.clearDeviceMetricsOverride');
    await display.detach();
  }
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.mouse.move(0, 0);
  await page.locator('.stage.inactive').waitFor();
  assert.deepEqual(await overlay.boundingBox(), bounds);
  await stage.hover();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  assert.deepEqual(await overlay.boundingBox(), bounds);
  assert.ok(page.workers().some(worker => worker.url().includes('danmaku-render-worker')));
  await seek(8.5); await colorFrame(1);
  await seek(2); await colorFrame(0);
  await openPanel(page, 'comments');
  const appearance = panel.getByText('Comment appearance', { exact: true });
  await appearance.click();
  await page.waitForFunction(() => {
    const options = document.querySelectorAll('.danmaku-panel details[open] .choice-trigger');
    const body = options[0]?.closest('[data-group]')?.getBoundingClientRect();
    return options.length === 4 && options[0].getBoundingClientRect().top >= body.top &&
      options[3].getBoundingClientRect().bottom <= body.bottom;
  });
  async function setAppearance(label, value) {
    await panel.getByRole('button', { name: new RegExp('^' + label + ' ') }).click();
    await panel.getByRole('option', { name: value, exact: true }).click();
  }
  await setAppearance('Comment opacity', '80%');
  await setAppearance('Comment area', '50%');
  await setAppearance('Comment text size', '1.25×');
  await setAppearance('Scrolling speed', '1.5×');
  const layer = stage.locator('.danmaku-overlay');
  assert.equal(await layer.evaluate(el => getComputedStyle(el).opacity), '0.8');
  assert.equal(await video.evaluate(el => getComputedStyle(el).opacity), '1');
  await appearance.click();
  const filters = panel.getByText('Comment filters', { exact: true });
  const offset = panel.getByLabel('Comment delay (seconds)');
  await offset.fill('600.1');
  await panel.getByRole('alert').filter({ hasText: 'Enter a delay' }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await offset.inputValue(), '0');
  assert.ok(await offset.isVisible());
  await offset.fill('600.1');
  await offset.blur();
  assert.equal(await offset.inputValue(), '0');
  await offset.fill('-600');
  await heat.waitFor({ state: 'detached' });
  assert.ok(await panel.getByRole('button', { name: 'Comments earlier' }).isDisabled());
  await offset.fill('-6');
  await panel.getByRole('button', { name: 'Comments earlier' }).click();
  assert.equal(await offset.inputValue(), '-6.5');
  await closePanel(page);
  await colorFrame(1);
  await openPanel(page, 'comments');
  await panel.getByRole('button', { name: 'Reset to zero' }).click();
  assert.equal(await offset.inputValue(), '0');
  await heat.waitFor();
  await panel.getByText('Find comments online', { exact: true }).click();
  const searchTitle = panel.getByLabel('Series or movie title');
  const beforeKeyboard = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 260 });
  await searchTitle.fill(title);
  const closeShort = page.locator('.player-drawer-title').getByRole('button', { name: 'Close' });
  for (const visible of [168, 224]) {
    await keyboardInset(page, 260 - visible);
    await page.waitForFunction(limit => {
      const field = document.activeElement;
      const label = field.closest('label');
      const list = field.closest('[data-group=comments]');
      const close = document.querySelector('.player-drawer-title .close-panel');
      if (!label || !list || !close) return false;
      const area = list.getBoundingClientRect(), box = label.getBoundingClientRect(), button = close.getBoundingClientRect();
      return area.bottom <= limit && box.top >= area.top && box.bottom <= area.bottom &&
        field.getBoundingClientRect().height >= 44 && button.height >= 44 && button.top >= 0 &&
        close.contains(document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2));
    }, visible);
  }
  await closeShort.press('Enter');
  await stage.locator('[data-panel=comments]:focus').waitFor();
  await keyboardInset(page, 0);
  await page.setViewportSize(beforeKeyboard);
  await openPanel(page, 'comments');
  assert.equal(await searchTitle.inputValue(), title);
  await searchTitle.fill('a');
  await panel.getByRole('button', { name: 'Search episodes' }).click();
  await panel.getByRole('alert').waitFor();
  await searchTitle.fill(title);
  assert.equal(await panel.getByRole('alert').count(), 0);
  const proxy = panel.getByLabel('CORS proxy URL', { exact: false });
  assert.match(await proxy.inputValue(), /^https:\/\/.+\/cors\/$/);
  assert.equal(await panel.getByLabel('Application secret').inputValue(), '');
  await proxy.fill(service + '/cors/');
  await panel.getByRole('button', { name: 'Search episodes' }).click();
  const pilot = panel.getByRole('button', { name: title + ' · Pilot', exact: true });
  await pilot.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await pilot.and(page.locator('[aria-current=true]')).waitFor();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  assert.equal(proxyRequests.length, 2);
  for (const { headers } of proxyRequests) {
    for (const key of ['authorization', 'cookie', 'x-appid', 'x-signature', 'x-timestamp']) assert.equal(headers[key], undefined);
  }
  await panel.getByLabel('Approved application ID').fill('proxy-app');
  await panel.getByRole('button', { name: 'Search episodes' }).click();
  await panel.getByRole('alert').waitFor();
  assert.equal(proxyRequests.length, 2);
  await panel.getByLabel('Application secret').fill('fixture-secret');
  await panel.getByRole('button', { name: 'Search episodes' }).click();
  await pilot.and(page.locator(':focus')).waitFor();
  const signed = proxyRequests.at(-1).headers;
  assert.equal(signed['x-appid'], 'proxy-app');
  assert.equal(signed['x-signature'], createHash('sha256')
    .update('proxy-app' + signed['x-timestamp'] + '/api/v2/search/episodes' + 'fixture-secret').digest('base64'));
  assert.ok(!JSON.stringify(signed).includes('fixture-secret'));
  await panel.getByRole('button', { name: /Service DandanPlay/ }).click();
  await panel.getByRole('option', { name: 'Misaka Danmu Server' }).click();
  await panel.getByLabel('Server URL').fill(service + '/configured');
  await panel.getByLabel('Server API token').fill('local-token');
  await panel.getByRole('button', { name: 'Match this file' }).click();
  await panel.getByRole('button', { name: 'More episodes' }).click();
  const episode = n => panel.getByRole('button', { name: title + ' · Episode ' + n, exact: true });
  await episode(13).and(page.locator(':focus')).waitFor();
  await panel.getByRole('button', { name: 'Previous episodes' }).click();
  await episode(1).and(page.locator(':focus')).waitFor();
  assert.equal(requests.length, 2);
  assert.equal(requests[0].body.fileHash, createHash('md5').update(media).digest('hex'));
  assert.equal(requests[0].body.fileSize, media.length);
  assert.deepEqual(requests[1].query, { anime: title });
  await episode(2).click();
  await episode(2).and(page.locator('[aria-current=true]')).waitFor();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  assert.equal(requests[2].path, '/configured/api/v1/local-token/api/v2/comment/32');
  await filters.click();
  const pattern = panel.getByLabel('Filter value');
  await pattern.fill('CHORUS');
  await pattern.press('Enter');
  await panel.getByText('0 comments', { exact: true }).waitFor();
  assert.ok(await pattern.evaluate(node => document.activeElement === node));
  await heat.waitFor({ state: 'detached' });
  assert.equal(await stage.locator('.danmaku-overlay').count(), 0);
  await panel.getByRole('button', { name: 'Remove filter' }).click();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  assert.ok(await pattern.evaluate(node => document.activeElement === node));
  await pattern.fill('A'.repeat(256));
  await panel.getByRole('button', { name: 'Add filter' }).click();
  const remove = panel.getByRole('button', { name: 'Remove filter' });
  await remove.waitFor();
  assert.ok(await remove.evaluate(node => {
    const row = node.closest('li'), rect = node.getBoundingClientRect();
    return row.scrollWidth <= row.clientWidth && rect.width >= 44 && rect.height >= 44;
  }));
  await remove.click();
  await remove.waitFor({ state: 'detached' });
  const rules = [{ id: '0', kind: 'source', pattern: 'LOCAL', enabled: false }];
  const settings = { offset: -0.5, rules };
  const importFile = data => panel.getByLabel('Import filter settings').setInputFiles({
      name: 'filters.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(data)),
  });
  await importFile(settings);
  const accept = panel.getByRole('button', { name: 'Import these rules' });
  await panel.getByText(/1 rule · -0.5 s delay/).waitFor();
  assert.ok(await panel.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).evaluate(node => document.activeElement === node));
  await page.keyboard.press('Escape');
  await accept.waitFor({ state: 'detached' });
  assert.ok(await pattern.isVisible());
  await importFile(settings);
  await panel.getByRole('button', { name: 'Cancel', exact: true }).click();
  await accept.waitFor({ state: 'detached' });
  const sourceRule = panel.getByRole('switch', { name: 'Source name · LOCAL' });
  assert.equal(await sourceRule.count(), 0);
  assert.equal(await offset.inputValue(), '0');
  await importFile(settings);
  await accept.click();
  await sourceRule.waitFor();
  assert.equal(await offset.inputValue(), '-0.5');
  await importFile({ offset: 2, rules: [rules[0], { kind: 'regex', pattern: '[', enabled: true }] });
  await panel.getByText('Check rule 2. The current rules have been kept.').waitFor();
  assert.equal(await offset.inputValue(), '-0.5');
  assert.equal(await sourceRule.getAttribute('aria-checked'), 'false');
  await sourceRule.click();
  await panel.getByText('0 comments', { exact: true }).waitFor();
  await sourceRule.click();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  const downloading = page.waitForEvent('download');
  await panel.getByRole('button', { name: 'Export filter settings' }).click();
  const download = await downloading;
  assert.deepEqual(JSON.parse(await readFile(await download.path(), 'utf8')), settings);
  await toggle.click();
  await stage.locator('.danmaku-overlay').waitFor({ state: 'detached' });
  await heat.waitFor({ state: 'detached' });
  for (let i = 0; i < 30 && page.workers().length > workerCount; i++) await delay(50);
  assert.equal(page.workers().length, workerCount);
  // Reopen the chosen timeline without network or OffscreenCanvas, as on older webviews.
  await page.evaluate(() => { HTMLCanvasElement.prototype.transferControlToOffscreen = undefined; });
  await toggle.click();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  await closePanel(page);
  await colorFrame(0);
  assert.ok(!page.workers().some(worker => worker.url().includes('danmaku-render-worker')));
  assert.equal(requests.length, 3);

  // A new playback has no in-memory selection. A lookup never opens the drawer by itself.
  async function replay(fileName, companions = []) {
    await page.reload();
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Choose files' }).click();
    await (await chooser).setFiles([{ name: fileName + '.webm', mimeType: 'video/webm', buffer: media }, ...companions]);
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
  }
  const pending = panel.locator(':scope > .danmaku-matches');
  const closed = stage.locator('[data-player-drawer=closed]');
  await replay(title);
  await pending.waitFor({ state: 'attached' });
  assert.equal(await pending.isVisible(), false);
  assert.equal(await layer.count(), 0);
  await openPanel(page, 'comments');
  await toggle.and(page.locator('[aria-checked=true]')).waitFor();
  assert.equal(await toggle.getAttribute('aria-checked'), 'true');
  await pending.getByRole('button', { name: 'More episodes' }).click();
  await pending.getByRole('button', { name: title + ' · Episode 13', exact: true }).waitFor();
  await pending.getByRole('button', { name: 'None of these' }).click();
  await closed.waitFor({ state: 'attached' });
  await openPanel(page, 'comments');
  assert.equal(await pending.count(), 0);
  assert.equal(await layer.count(), 0);
  await filters.click();
  await sourceRule.waitFor();
  assert.equal(await sourceRule.getAttribute('aria-checked'), 'false');
  assert.equal(await offset.inputValue(), '-0.5');
  await filters.click();
  await appearance.click();
  for (const name of ['Comment opacity 80%', 'Comment area 50%', 'Comment text size 1.25×', 'Scrolling speed 1.5×']) {
    await panel.getByRole('button', { name, exact: true }).waitFor();
  }
  await appearance.click();
  await panel.getByText('Find comments online', { exact: true }).click();
  assert.equal(await panel.getByLabel('Server URL').inputValue(), service + '/configured');
  await panel.getByRole('button', { name: 'Search episodes' }).click();
  await episode(2).click();
  await panel.getByText('1 comment', { exact: true }).waitFor();
  assert.equal(await layer.evaluate(el => getComputedStyle(el).opacity), '0.8');
  assert.equal(requests.length, 3);

  await replay(title);
  await pending.waitFor({ state: 'attached' });
  await openPanel(page, 'comments');
  await pending.getByRole('button', { name: title + ' · Episode 2', exact: true }).click();
  await closed.waitFor({ state: 'attached' });
  await layer.waitFor();
  assert.equal(requests.length, 3, 'Selecting an episode should reuse the scoped cache');
  await replay('Verified');
  await layer.waitFor();
  assert.equal(await closed.count(), 1);
  assert.equal(await pending.count(), 0);
  const desktop = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 568 });
  const shortcut = stage.locator('[data-panel=comments]');
  await shortcut.waitFor();
  await openPanel(page, 'comments');
  await panel.locator('.danmaku-status').getByText('Verified · Pilot').waitFor();
  assert.equal(await shortcut.getAttribute('aria-expanded'), 'true');
  await page.setViewportSize({ width: 274, height: 488 });
  const settingsButton = stage.locator('[data-panel=settings]');
  await settingsButton.and(page.locator('[aria-expanded=true]')).waitFor();
  await page.waitForFunction(() => {
    const panel = document.querySelector('[data-player-drawer=open]').getBoundingClientRect();
    const opener = document.querySelector('[data-panel=settings]').getBoundingClientRect();
    return Math.abs(panel.top - opener.bottom - 8) <= 1 && panel.bottom <= innerHeight;
  });
  await page.keyboard.press('Escape');
  await settingsButton.and(page.locator(':focus[aria-expanded=false]')).waitFor();
  await page.setViewportSize(desktop);

  await replay('Broken');
  const failed = panel.getByText('Could not load danmaku from this source.');
  await failed.waitFor({ state: 'attached' });
  assert.equal(await failed.isVisible(), false);
  assert.equal(await closed.count(), 1);
  assert.equal(await pending.count(), 0);
  assert.equal(await layer.count(), 0);
  await openPanel(page, 'comments');
  await failed.waitFor();
  const retry = panel.getByRole('button', { name: 'Retry' });
  const attempts = () => requests.filter(request => request.body.fileName === 'Broken').length;
  assert.equal(attempts(), 1);
  await retry.press('Enter');
  await retry.and(page.locator(':focus[aria-disabled=false]')).waitFor();
  await failed.waitFor();
  assert.equal(attempts(), 2);
  recovered = true;
  await page.keyboard.press('Enter');
  await episode(1).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  const alert = pending.getByRole('alert');
  await alert.waitFor();
  assert.equal(await episode(1).getAttribute('aria-describedby'), await alert.getAttribute('id'));
  await episode(1).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('ArrowDown');
  await episode(2).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await closed.waitFor({ state: 'attached' });
  await layer.waitFor();
  await openPanel(page, 'comments');
  await panel.getByText('Find comments online', { exact: true }).click();
  await searchTitle.fill('Empty');
  await searchTitle.press('Enter');
  await panel.locator('details[open]').getByText('No matching episodes. Try another title.').waitFor();
  await panel.getByRole('button', { name: 'Search episodes' }).and(page.locator(':focus')).waitFor();
  await panel.locator('.danmaku-status').getByText(title + ' · Episode 2').waitFor();
  assert.ok(await layer.isVisible());
  const commentFile = (name, value = xml) => ({ name, mimeType: 'text/xml', buffer: Buffer.from(value) });
  await replay('Harbour', [commentFile('Harbour.xml'), commentFile('Harbour.1.xml')]);
  await openPanel(page, 'comments');
  await panel.getByRole('button', { name: /^Comment file/ }).click();
  await panel.getByRole('option', { name: 'Harbour.1.xml' }).click();
  const chosenFile = panel.getByRole('button', { name: 'Comment file Harbour.1.xml', exact: true });
  await chosenFile.waitFor();
  await panel.getByLabel('Open comment XML').setInputFiles(commentFile('Unreadable.xml', 'bad file'));
  await panel.getByText('Choose a comment XML file in the supported format.').waitFor();
  assert.ok(await chosenFile.isVisible());
  await toggle.click();
  await layer.waitFor({ state: 'detached' });
  await toggle.click();
  await chosenFile.waitFor();
  await layer.waitFor();
  await panel.getByLabel('Open comment XML').setInputFiles(commentFile('Extra.xml'));
  await panel.getByRole('button', { name: 'Comment file Extra.xml', exact: true }).waitFor();
  await closePanel(page);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await page.evaluate(() => document.activeElement.blur());
  await page.keyboard.down('Space');
  await page.waitForFunction(() => document.querySelector('.stage video').playbackRate === 2);
  await openPanel(page, 'comments');
  await page.waitForFunction(() => document.querySelector('.stage video').playbackRate === 1);
  await page.keyboard.up('Space');
  assert.equal(await video.evaluate(element => element.paused), false);
  await closePanel(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  assert.deepEqual(errors, []);

  await t.test('reset in another tab stops comments and requires an explicit provider choice on the next file', async () => {
    const before = requests.length;
    await layer.waitFor();
    const settings = await context.newPage();
    await settings.goto(origin);
    await settings.getByRole('button', { name: 'Media library', exact: true }).click();
    await settings.getByRole('button', { name: 'Plugins', exact: true }).click();
    const provider = 'DandanPlay danmaku';
    await settings.getByRole('button', { name: provider + ' On', exact: true }).click();
    await settings.getByRole('listbox', { name: provider, exact: true }).getByRole('option')
      .getByText('On demand', { exact: true }).click();
    await settings.getByRole('button', { name: provider + ' On demand', exact: true }).waitFor();
    await layer.waitFor({ state: 'detached' });
    await settings.close();
    await page.bringToFront();
    await openPanel(page, 'comments');
    const choose = panel.getByRole('button', { name: /^Danmaku plugin/ });
    await choose.waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    assert.equal(await panel.getByLabel('Open comment XML').count(), 0);
    await replay('Screening', [commentFile('Screening.xml')]);
    await openPanel(page, 'comments');
    await choose.click();
    assert.equal(await layer.count(), 0);
    await page.getByRole('option', { name: provider }).click();
    await panel.getByText('Screening.xml', { exact: true }).waitFor();
    await layer.waitFor();
    assert.equal(requests.length, before);
    assert.deepEqual(errors, []);
  });

  await t.test('signs requests, follows HTTPS delivery and reuses the SQLite cache on LAN without SubtleCrypto', async t => {
    const key = join(dir, 'key.pem'), cert = join(dir, 'cert.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
      '-subj', '/CN=api.dandanplay.net', '-keyout', key, '-out', cert], { stdio: 'ignore' });
    const seen = [], delivered = [];
    const server = createHttpsServer({ key: await readFile(key), cert: await readFile(cert) }, (req, res) => {
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Access-Control-Allow-Headers', 'x-appid,x-signature,x-timestamp,content-type');
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST');
      if (req.method === 'OPTIONS') return res.writeHead(204).end();
      const path = new URL(req.url, 'https://localhost').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (req.headers.host === 'delivery.test' && path === '/content/31') {
        delivered.push(req.headers);
        return res.end(JSON.stringify({ comments: [{ p: '0,5,16711680,[sample]', m: 'Test' }] }));
      }
      if (req.headers.host !== 'api.dandanplay.net') return res.writeHead(403).end();
      seen.push({ path, headers: req.headers });
      if (path === '/api/v2/comment/31') return res.writeHead(302, { location: 'https://delivery.test/content/31' }).end();
      if (path !== '/api/v2/search/episodes') return res.writeHead(404).end();
      res.end(JSON.stringify({ animes: [{ animeTitle: title, episodes: [{ episodeId: 31, episodeTitle: 'Episode 1' }] }] }));
    });
    await listen(t, server);
    const loopback = '127.0.0.1:' + server.address().port;
    const client = await chromium.launch({ args: ['--no-proxy-server', '--host-resolver-rules=MAP mediamanager-lan.test 127.0.0.1,'
      + 'MAP api.dandanplay.net ' + loopback + ',MAP delivery.test ' + loopback] });
    t.after(() => client.close());
    const context = await client.newContext({ locale: 'en-US', serviceWorkers: 'block', ignoreHTTPSErrors: true });
    const lan = await context.newPage();
    try {
      await lan.goto(origin.replace('127.0.0.1', 'mediamanager-lan.test'));
      assert.equal(await lan.evaluate(() => !isSecureContext && !crypto.subtle), true);
      for (let run = 0; run < 2; run++) {
        if (run) await lan.reload();
        await lan.getByLabel('Media files').setInputFiles([
          { name: title + '.webm', mimeType: 'video/webm', buffer: media },
          { name: title + '.xml', mimeType: 'text/xml', buffer: Buffer.from(xml) },
        ]);
        await lan.getByRole('button', { name: 'Start playback' }).click();
        await lan.getByRole('button', { name: 'Pause', exact: true }).click();
        const controls = lan.locator('.danmaku-panel');
        await openPanel(lan, 'comments');
        if (!run) await controls.getByRole('switch', { name: 'Show danmaku' }).click();
        await controls.getByText('2 comments', { exact: true }).waitFor();
        await controls.getByText('Find comments online', { exact: true }).click();
        if (!run) {
          await controls.getByRole('button', { name: /Service DandanPlay/ }).click();
          await controls.getByRole('option', { name: 'DandanPlay Open Platform' }).click();
          await controls.getByLabel('Approved application ID').fill('fixture-app');
          await controls.getByLabel('Application secret').fill('fixture-secret');
        }
        await controls.getByRole('button', { name: 'Search episodes' }).click();
        await controls.getByRole('button', { name: title + ' · Episode 1', exact: true }).click();
        await controls.getByText('1 comment', { exact: true }).waitFor();
      }
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].cookie, undefined);
      assert.equal(delivered[0].referer, undefined);
      assert.equal(delivered[0].authorization, undefined);
      assert.ok(!JSON.stringify(delivered).includes('fixture-secret'));
      assert.deepEqual(seen.map(entry => entry.path), ['/api/v2/search/episodes', '/api/v2/comment/31']);
      for (const { path, headers } of seen) {
        assert.equal(headers['x-appid'], 'fixture-app');
        assert.equal(headers['x-signature'], createHash('sha256')
          .update('fixture-app' + headers['x-timestamp'] + path + 'fixture-secret').digest('base64'));
        assert.ok(!JSON.stringify(headers).includes('fixture-secret'));
      }
    } finally { await context.close(); }
  });
});
