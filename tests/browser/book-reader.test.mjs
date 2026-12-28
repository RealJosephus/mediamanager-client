import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { checkConfirmationActions, checkKeyboardAccess, keyboardInset } from './keyboard.mjs';
import { librarySettings, signOut } from './library-controls.mjs';

const userId = 'a'.repeat(32), token = 'b'.repeat(32);
const samples = [
  ['epub', 'EPUB Text', 'text.epub'],
  ['cbz', 'Ranged Comic', 'pages.cbz'],
  ['cbr', 'RAR Comic', 'pages.cbr'],
  ['cb7', 'Solid Archive Comic', 'pages.cb7'],
  ['cbt', 'TAR Comic', 'pages.cbt'],
  ['pdf', 'Paged PDF', 'layout.pdf'],
  ['pdf', 'Protected PDF', 'password-protected.pdf', true],
];

async function checkPageEntry(page) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 320 });
  const field = page.getByRole('spinbutton');
  await field.focus();
  await keyboardInset(page, 152);
  assert.ok(await field.evaluate(input => {
    const box = input.getBoundingClientRect();
    return box.height >= 44 && box.bottom <= 168 && box.top >= 0 && document.activeElement === input &&
      document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === input;
  }), 'The page field remains focused and usable above the keyboard');
  const original = await field.inputValue();
  const start = await field.boundingBox();
  const range = page.locator('.reader-page [role=alert]');
  for (const invalid of ['0', '1.5', String(Number(await field.getAttribute('max')) + 1)]) {
    await field.fill(invalid);
    await field.press('Enter');
    assert.equal(await field.inputValue(), invalid);
    assert.equal(await field.getAttribute('aria-invalid'), 'true');
    assert.equal(await field.getAttribute('aria-describedby'), await range.getAttribute('id'));
    assert.ok(await field.evaluate((input, start) => {
      const box = input.getBoundingClientRect();
      const error = document.getElementById(input.getAttribute('aria-describedby')).getBoundingClientRect();
      return document.activeElement === input && Math.abs(start.x - box.x) < 1 && error.top >= 0 &&
        error.bottom <= 168 && error.left >= box.right && error.right <= innerWidth;
    }, start));
  }
  await page.keyboard.type('2');
  assert.equal(await field.inputValue(), '2');
  assert.equal(await range.count(), 0);
  await field.press('Escape');
  assert.equal(await field.inputValue(), original);
  await keyboardInset(page, 0);
  await page.setViewportSize(previous);
  await page.locator('.book-reader[aria-busy=false]').waitFor();
}

async function checkRecovery(page, failure) {
  const previous = page.viewportSize();
  await failure.locator('button:focus').waitFor();
  await page.setViewportSize({ width: 568, height: 320 });
  await keyboardInset(page, 152);
  for (const width of [568, 274]) {
    await page.setViewportSize({ width, height: 320 });
    assert.ok(await failure.evaluate(view => {
      const action = view.querySelector('button:focus');
      if (!action) return false;
      const box = action.getBoundingClientRect();
      const message = view.querySelector('strong').getBoundingClientRect();
      return box.height >= 44 && box.width >= 44 && box.top >= 0 && box.bottom <= 168 &&
        message.top >= 0 && message.bottom <= 168 && box.left >= 0 && box.right <= innerWidth &&
        action.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), 'The error and its focused recovery action fit above the keyboard');
  }
  await keyboardInset(page, 0);
  await page.setViewportSize(previous);
}

const cases = [{ engine: chromium }, { engine: webkit }, { engine: chromium, crossOrigin: true }];
for (const { engine, crossOrigin } of cases) test(engine.name() + (crossOrigin ? ' reads a cross-origin Jellyfin library with hidden range headers'
  : ' reads EPUB, ranged CBZ, solid archives and PDF from the source library'), async t => {
  const contents = new Map(await Promise.all(samples.map(async ([format, Name, file, encrypted], index) => {
    const Id = String(index + 1).repeat(32);
    const source = encrypted ? new URL('./fixtures/' + file, import.meta.url)
      : join(process.env.MM_BOOK_FIXTURES ?? '.test-input/books', file);
    return [Id, { format, file, Id, Name, encrypted, bytes: await readFile(source), position: 0 }];
  })));
  const reads = [], saves = [];
  const wholePdfRequests = [];
  let ignorePdfRange = false, changePdfVersion = false, partialArchive = false;
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  const library = crossOrigin ? createServer() : server;
  let cancelledSizeReads = 0, offline = false, fileUnavailable = false;
  const progressBlock = Promise.withResolvers();
  let holdProgress = false;
  const pendingRange = Promise.withResolvers(), cancelledRange = Promise.withResolvers();
  let holdRange = false;
  const attempts = [];
  const serveApp = server.listeners('request')[0];
  if (!crossOrigin) server.off('request', serveApp);
  library.on('request', async (request, response) => {
    const url = new URL(request.url, 'http://localhost'), path = url.pathname;
    if (!path.startsWith('/media/')) return serveApp(request, response);
    if (crossOrigin) {
      response.setHeader('Access-Control-Allow-Origin', '*');
      if (request.method === 'OPTIONS') return response.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST',
        'Access-Control-Allow-Headers': request.headers['access-control-request-headers'] ?? 'Range' }).end();
    }
    const parts = [];
    for await (const part of request) parts.push(part);
    const body = parts.length ? JSON.parse(Buffer.concat(parts)) : undefined;
    const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
    if (path === '/media/System/Info/Public') return json(200, { ProductName: 'MediaManager' });
    if (path === '/media/Users/AuthenticateByName') return json(200, { User: { Id: userId, Name: 'Reader' }, AccessToken: token });
    const fileRoute = /^\/media\/Items\/([0-9]+)\/File$/.exec(path);
    const detailRoute = new RegExp('^/media/Users/' + userId + '/Items/([0-9]+)$').exec(path);
    const progressRoute = /^\/media\/UserItems\/([0-9]+)\/UserData$/.exec(path);
    const book = contents.get((fileRoute ?? detailRoute ?? progressRoute)?.[1]);
    if (book && fileRoute && url.searchParams.get('ApiKey') === token) {
      if (fileUnavailable) return response.writeHead(503).end();
      if (crossOrigin && request.method === 'HEAD') return response.writeHead(405).end();
      const { bytes, format } = book;
      if (partialArchive && format === 'cbr') {
        return response.writeHead(206, { 'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length }).end(bytes);
      }
      if (ignorePdfRange && format === 'pdf') {
        wholePdfRequests.push(request.headers.range);
        return response.writeHead(200, { 'Content-Type': 'application/pdf', 'Content-Length': bytes.length }).end(bytes);
      }
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
      const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (start > end) return response.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end();
      const sizeOnly = crossOrigin && request.headers.range === 'bytes=0-';
      reads.push({ format, method: request.method, range: Boolean(range), sizeOnly, length: end + 1 - start, size: bytes.length });
      if (range) response.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
      const changed = changePdfVersion && format === 'pdf' && request.headers.range !== 'bytes=0-0';
      response.writeHead(range ? 206 : 200, { 'Content-Length': end + 1 - start, 'Accept-Ranges': 'bytes', ETag: changed ? '"new-edition"' : '"book-fixture"',
        'Content-Type': format === 'pdf' ? 'application/pdf' : 'application/octet-stream' });
      if (sizeOnly) {
        response.on('close', () => cancelledSizeReads++);
        return response.flushHeaders();
      }
      if (holdRange && format === 'cbz' && range && end > start) {
        response.once('close', () => cancelledRange.resolve());
        pendingRange.resolve();
        return response.flushHeaders();
      }
      return response.end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    if (!request.headers.authorization?.includes('Token="' + token + '"')) return json(401, {});
    if (path === '/media/Sessions/Logout') return response.writeHead(204).end();
    if (path === '/media/Users/' + userId + '/Items') {
      const entries = url.searchParams.get('IncludeItemTypes') === 'Book' ? [...contents.values()].map(({ Id, Name }) => ({ Id, Name, Type: 'Book' })) : [];
      return json(200, { Items: entries, TotalRecordCount: entries.length });
    }
    if (book && progressRoute && request.method === 'POST') {
      attempts.push(body);
      if (holdProgress) await progressBlock.promise;
      if (offline) return json(503, {});
      book.position = body.PlaybackPositionTicks;
      saves.push({ format: book.format, id: book.Id, body });
      return json(200, { PlaybackPositionTicks: book.position, Played: body.Played === true });
    }
    if (book && detailRoute) return json(200, { Type: 'Book', Id: book.Id, Name: book.Name, Path: '/library/' + book.file,
      RunTimeTicks: book.encrypted ? undefined : book.format === 'epub' ? 10000000 : 20000,
      UserData: { PlaybackPositionTicks: book.position, Played: false } });
    return json(404, {});
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  if (crossOrigin) {
    library.listen(0, '127.0.0.1');
    await once(library, 'listening');
    t.after(() => { library.closeAllConnections(); return new Promise(resolve => library.close(resolve)); });
  }
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await engine.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US' });
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', error => t.diagnostic(error.stack));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  await page.goto(origin);
  await page.getByRole('button', { name: 'Media library' }).click();
  if (crossOrigin) {
    await page.getByRole('button', { name: /^Source plugin/ }).click();
    await page.getByRole('option', { name: 'Jellyfin Server', exact: true }).click();
  }
  await page.getByLabel('Server URL').fill('http://127.0.0.1:' + library.address().port + '/media');
  await page.getByLabel('Username').fill('Reader');
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await page.getByRole('button', { name: 'Library', exact: true }).click();
  await page.getByRole('button', { name: 'Books', exact: true }).click();
  const open = title => page.getByRole('button', { name: title, exact: true }).click();
  const gridErrors = [];
  const reportGridError = error => {
    if (error.message.includes('ResizeObserver loop')) gridErrors.push(error.message);
  };
  page.on('pageerror', reportGridError);
  const grid = page.locator('.catalog-grid').filter({ has: page.getByRole('button', { name: 'Paged PDF', exact: true }) });
  for (const [width, columns] of [[980, 5], [320, 2], [1280, 7]]) {
    await page.setViewportSize({ width, height: 720 });
    await page.waitForFunction(count => {
      const row = [...document.querySelectorAll('.catalog-grid')].find(grid => grid.clientWidth > 0);
      return row && getComputedStyle(row).gridTemplateColumns.split(' ').length === count;
    }, columns);
    assert.ok(await grid.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  }
  page.off('pageerror', reportGridError);
  assert.deepEqual(gridErrors, [], 'Book rows do not feed a layout change back into their own resize observer');
  const next = () => page.getByRole('button', { name: 'Next page', exact: true }).click();
  const back = async () => {
    await page.getByRole('button', { name: 'Back to books' }).click();
    await page.getByRole('heading', { name: 'Books', exact: true }).waitFor();
  };
  const content = page.locator('.reader-surface');
  const volume = page.locator('article.book-reader');
  async function choose(label, name) {
    await page.getByRole('button', { name: 'Reading settings' }).click();
    const panel = page.getByRole('dialog', { name: 'Reading settings' });
    const option = panel.getByRole('group', { name: label }).getByRole('radio', { name, exact: true });
    await option.check();
    assert.ok(await option.isChecked());
    assert.equal(await panel.getByRole('button', { name: 'Close', exact: true }).count(), 0);
    await page.mouse.click(4, 12);
    await panel.waitFor({ state: 'detached' });
    await page.waitForSelector('article.book-reader[aria-busy=false]');
  }
  const layout = name => choose(/^Page layout/, name);
  const appearance = name => choose('Paper', name);
  async function checkPair() {
    // Resizing replaces both leaves together. Measure the settled spread in the same frame as the lookup.
    const pair = await page.waitForFunction(() => {
      const leaves = document.querySelectorAll('.book-reader[aria-busy=false] .reader-surface.paired > .reader-leaf');
      return leaves.length === 2 && Array.from(leaves, leaf => leaf.getBoundingClientRect().toJSON());
    });
    const [left, right] = await pair.jsonValue();
    await pair.dispose();
    assert.ok(left.width > 0 && right.width > 0 && right.x >= left.right - 1 && right.y === left.y);
    assert.equal(await page.getByRole('button', { name: 'Next page', exact: true }).isDisabled(), true);
  }
  async function chapter(text) {
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      for (const frame of page.frames()) {
        if (frame.url().startsWith('blob:') && await frame.getByRole('heading', { name: text }).isVisible().catch(() => false)) return frame;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('EPUB chapter did not render: ' + text);
  }
  await open('EPUB Text');
  const first = await chapter('The first chapter');
  assert.equal(await first.locator('html').getAttribute('lang'), 'en');
  const family = (frame, selector) => frame.locator(selector).evaluate(node => getComputedStyle(node).fontFamily);
  assert.match(await family(first, 'body'), /Source Serif 4/);
  assert.match(await family(first, 'span[lang="ja"]'), /Noto Serif CJK JP/);
  assert.equal(await family(first, 'span[lang="ko"]'), 'monospace');
  assert.match(await first.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /script-src 'none'/u);
  await appearance('Sepia');
  await first.locator('body').evaluate(body => {
    if (getComputedStyle(body).backgroundColor !== 'rgb(246, 244, 238)') throw new Error('Unstyled chapter');
  });
  assert.equal(await volume.locator('header').evaluate(el => el.getBoundingClientRect().height), 52);
  await page.locator('.book-reader.expanded').waitFor();
  assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#ECE8DF');
  assert.equal(await page.locator('.reader-controls').evaluate(el => getComputedStyle(el).backgroundColor), 'rgb(236, 232, 223)');
  await page.waitForFunction(() => ['.reader-controls', '.book-reader > header'].every(name =>
    getComputedStyle(document.querySelector(name)).opacity === '0'));
  assert.equal(await content.evaluate(el => getComputedStyle(el).cursor), 'none');
  const inView = await chapter('The first chapter');
  const paragraph = await inView.getByText('MediaManager reader fixture', { exact: true }).boundingBox();
  assert.ok(paragraph && paragraph.height > 0);
  await page.mouse.move(paragraph.x + paragraph.width / 2, paragraph.y + paragraph.height / 2);
  await page.locator('.book-reader:not(.inactive)').waitFor();
  await page.getByRole('button', { name: 'Exit full screen' }).click();
  await page.locator('.book-reader:not(.expanded)').waitFor();
  assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#0A0A0A');
  await page.getByRole('button', { name: 'Table of contents' }).click();
  const chapters = page.getByRole('dialog', { name: 'Table of contents' });
  await chapters.locator('button[aria-current=page]:focus').filter({ hasText: 'The first chapter' }).waitFor();
  assert.equal(await chapters.getByText(/\.xhtml/).count(), 0, 'Unvisited chapters use a localized number');
  await page.keyboard.press('ArrowDown');
  await chapters.getByRole('button', { name: 'Chapter 2' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  const second = await chapter('The second chapter');
  await content.and(page.locator(':focus')).waitFor();
  await page.getByRole('button', { name: 'Table of contents' }).click();
  await chapters.locator('button[aria-current=page]:focus').filter({ hasText: 'The second chapter' }).waitFor();
  await page.keyboard.press('Escape');
  assert.match(await family(second, 'span[lang="ja"]'), /Noto Serif CJK JP/);
  assert.equal(await second.locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(246, 244, 238)');
  await page.getByText(/^[1-9]\d*% read$/).waitFor();
  await back();
  assert.ok(saves.some(entry => entry.format === 'epub' && entry.body.PlaybackPositionTicks > 0 && entry.body.PlaybackPositionTicks <= 10000000));
  // Hold actual worker calls, keeping the real storage, values and decode path.
  await page.evaluate(() => {
    const send = Worker.prototype.postMessage;
    const pending = window.readerPreferences = new Map();
    Worker.prototype.postMessage = function (...args) {
      const [command] = args;
      if (command?.method === 'readPreference' && ['reader_theme', 'reader_spread'].includes(command.args[0])) {
        pending.set(command.args[0], () => send.apply(this, args));
        if (pending.size === 2) Worker.prototype.postMessage = send;
      } else send.apply(this, args);
    };
  });
  await open('EPUB Text');
  await page.waitForFunction(() => window.readerPreferences.size === 2);
  await page.evaluate(() => window.readerPreferences.get('reader_spread')());
  await volume.locator('.reader-progress').waitFor();
  assert.equal(await volume.getAttribute('data-paper'), null);
  assert.equal(await content.locator('foliate-view').count(), 0);
  await page.evaluate(() => {
    window.readerPreferences.get('reader_theme')();
    delete window.readerPreferences;
  });
  const reopened = await chapter('The second chapter');
  assert.equal(await volume.getAttribute('data-paper'), 'sepia');
  assert.equal(await reopened.locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(246, 244, 238)');
  await back();
  for (const title of ['Ranged Comic', 'RAR Comic', 'Solid Archive Comic', 'TAR Comic']) {
    fileUnavailable = title === 'Ranged Comic' && !crossOrigin;
    partialArchive = title === 'RAR Comic' && !crossOrigin;
    await open(title);
    if (fileUnavailable || partialArchive) {
      const failure = volume.getByRole('alert');
      await failure.getByText(title, { exact: true }).waitFor();
      await checkRecovery(page, failure);
      fileUnavailable = false;
      partialArchive = false;
      await failure.getByRole('button', { name: 'Retry' }).click();
      await failure.waitFor({ state: 'detached' });
    }
    await content.getByRole('img', { name: 'Page 1', exact: true }).waitFor();
    if (title !== 'Ranged Comic') await layout('Two pages');
    await checkPair();
    if (title === 'Ranged Comic') {
      await page.setViewportSize({ width: 720, height: 980 });
      assert.equal(await content.evaluate(el => getComputedStyle(el).paddingLeft), '40px');
      await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor({ state: 'detached' });
      await page.setViewportSize({ width: 980, height: 720 });
      await checkPair();
    }
    await layout('Single page');
    await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor({ state: 'detached' });
    if (title === 'Ranged Comic') {
      await choose(/^Reading direction/, 'Right to left');
      const current = content.getByRole('img', { name: 'Page 1', exact: true });
      const image = await current.getAttribute('src');
      const before = reads.length;
      for (const width of [320, 568, 980]) {
        await page.setViewportSize({ width, height: 720 });
        await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
        await page.locator('.book-reader[aria-busy=false]').waitFor();
        assert.equal(await current.getAttribute('src'), image);
      }
      assert.equal(reads.length, before, 'Resizing a single comic page does not re-read the archive');
      if (!crossOrigin) {
        fileUnavailable = true;
        await next();
        const failure = volume.getByRole('alert');
        await checkRecovery(page, failure);
        fileUnavailable = false;
        await page.keyboard.press('Enter');
        await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
        await content.and(page.locator(':focus')).waitFor();
        await page.keyboard.press('PageUp');
        await current.waitFor();
      }
      await content.click({ position: { x: 90, y: 200 } });
      await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
      await content.focus();
      await page.keyboard.press('ArrowRight');
      await content.getByRole('img', { name: 'Page 1', exact: true }).waitFor();
      await page.keyboard.press('PageDown');
    } else await next();
    await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
    await back();
    await open(title);
    if (title === 'Ranged Comic') {
      await page.locator('.reader-comic[dir=rtl]').waitFor();
      await layout('Automatic');
      const [first, second] = await content.locator('.reader-leaf').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().x));
      assert.ok(first > second);
      await layout('Single page');
    }
    await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
    await back();
  }
  changePdfVersion = !crossOrigin;
  await open('Paged PDF');
  if (changePdfVersion) {
    const failure = volume.getByRole('alert');
    await failure.getByText('Paged PDF', { exact: true }).waitFor();
    assert.equal(await content.getByText('The first PDF page', { exact: true }).count(), 0);
    changePdfVersion = false;
    await failure.getByRole('button', { name: 'Retry' }).click();
    await failure.waitFor({ state: 'detached' });
  }
  await content.getByText('The first PDF page', { exact: true }).waitFor();
  await page.setViewportSize({ width: 354, height: 780 });
  assert.ok((await page.locator('.reader-controls').boundingBox()).height <= 56);
  await volume.getByRole('button', { name: 'Reading settings' }).click();
  const sheet = volume.getByRole('dialog', { name: 'Reading settings' });
  assert.equal((await sheet.boundingBox()).width, 354);
  assert.ok((await sheet.boundingBox()).height < 330);
  assert.equal(await sheet.getByRole('group', { name: 'Paper' }).getByRole('radio').count(), 3);
  assert.deepEqual(await sheet.locator('legend:visible').allInnerTexts(), ['Paper', 'Page layout', 'Reading direction']);
  assert.ok(await sheet.getByRole('radio').evaluateAll(inputs =>
    inputs.length === 9 && inputs.every(input => input.getBoundingClientRect().height >= 44)));
  await sheet.getByRole('slider', { name: 'Zoom' }).press('ArrowRight');
  await sheet.getByText('Zoom 110%').waitFor();
  await sheet.getByRole('slider', { name: 'Zoom' }).press('ArrowLeft');
  await page.keyboard.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  const pageNumber = volume.getByRole('spinbutton');
  await checkPageEntry(page);
  if (crossOrigin) {
    fileUnavailable = true;
    await page.getByRole('button', { name: 'Table of contents' }).click();
    const retry = chapters.getByRole('button', { name: 'Retry' });
    await retry.and(page.locator(':focus')).waitFor();
    await page.setViewportSize({ width: 568, height: 320 });
    await keyboardInset(page, 152);
    await chapters.and(page.locator('[data-short]')).waitFor();
    assert.ok(await retry.evaluate(button => button.getBoundingClientRect().bottom <= 168));
    await retry.press('Enter');
    await retry.and(page.locator(':focus')).waitFor();
    assert.equal(await volume.locator('.reader-failure').count(), 0, 'Outline errors leave the page in place');
    fileUnavailable = false;
    await retry.press('Enter');
    await chapters.locator('button[aria-current=page]:focus').filter({ hasText: 'Green page' }).waitFor();
    await page.keyboard.press('End');
    await chapters.locator('button:focus').filter({ hasText: 'Red page' }).waitFor();
    await page.keyboard.press('Escape');
    await keyboardInset(page, 0);
    await page.setViewportSize({ width: 354, height: 780 });
    await content.getByText('The first PDF page').waitFor();
  }
  await pageNumber.fill('2');
  await pageNumber.press('Escape');
  assert.equal(await pageNumber.inputValue(), '1');
  if (crossOrigin) fileUnavailable = true;
  await pageNumber.fill('2');
  await pageNumber.press('Enter');
  if (crossOrigin) {
    const failure = volume.getByRole('alert');
    await checkRecovery(page, failure);
    fileUnavailable = false;
    await page.keyboard.press('Enter');
  }
  await content.getByText('The second PDF page', { exact: true }).waitFor();
  assert.ok(await content.evaluate(node => node === document.activeElement));
  await page.keyboard.press('PageUp');
  await content.getByText('The first PDF page', { exact: true }).waitFor();
  await pageNumber.click();
  await page.keyboard.type('2');
  assert.equal(await pageNumber.inputValue(), '2');
  await page.keyboard.press('Enter');
  await content.getByText('The second PDF page', { exact: true }).waitFor();
  await page.getByRole('button', { name: 'Previous page', exact: true }).click();
  await content.getByText('The first PDF page', { exact: true }).waitFor();
  await page.keyboard.press('PageDown');
  await content.getByText('The second PDF page', { exact: true }).waitFor();
  await page.keyboard.press('PageUp');
  await content.getByText('The first PDF page', { exact: true }).waitFor();
  await page.setViewportSize({ width: 980, height: 720 });
  await layout('Two pages');
  await checkPair();
  await volume.getByRole('button', { name: 'Reading settings' }).click();
  await page.setViewportSize({ width: 354, height: 780 });
  await sheet.getByText('Two pages need a wide landscape view').waitFor();
  assert.ok(await sheet.getByRole('radio', { name: 'Two pages' }).isChecked());
  await page.setViewportSize({ width: 980, height: 720 });
  await sheet.getByText('Two pages need a wide landscape view').waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await checkPair();
  await appearance('Dark');
  assert.equal(await volume.getAttribute('data-paper'), 'dark');
  assert.equal(await content.locator('.reader-text-layer').count(), 2);
  assert.equal(await content.locator('canvas').first().evaluate(canvas => {
    const data = canvas.getContext('2d').getImageData(5, 5, 1, 1).data;
    return data[0] > 0 && data[1] < 255;
  }), true);
  await page.getByRole('button', { name: 'Exit full screen' }).click();
  await checkPageEntry(page);
  await pageNumber.press('Escape');
  await content.focus();
  await page.keyboard.press('f');
  await page.locator('.book-reader.expanded').waitFor();
  await page.waitForFunction(() => !document.fullscreenEnabled || document.fullscreenElement === document.querySelector('.book-reader'));
  await page.keyboard.press('Escape');
  await page.locator('.book-reader:not(.expanded)').waitFor();
  await page.waitForFunction(() => !document.fullscreenElement);
  await layout('Single page');
  await content.getByText('The second PDF page', { exact: true }).waitFor({ state: 'detached' });
  await next();
  await content.getByText('The second PDF page', { exact: true }).waitFor();
  if (!crossOrigin) {
    offline = true;
    const mark = page.getByRole('button', { name: 'Mark as read', exact: true });
    await mark.click();
    await page.getByText(/^Progress saved on this device/).waitFor();
    assert.ok(await mark.isEnabled());
    await page.getByRole('button', { name: 'Back to books' }).click();
    const guard = page.getByRole('alertdialog', { name: 'Sync reading progress?' });
    const keep = guard.getByRole('button', { name: 'Close book' });
    assert.equal(await keep.getAttribute('data-danger'), null);
    await checkConfirmationActions(page, guard);
    await guard.getByRole('button', { name: 'Continue reading' }).click();
    await content.and(page.locator(':focus')).waitFor();
    await content.getByText('The second PDF page', { exact: true }).waitFor();
    await page.setViewportSize({ width: 568, height: 168 });
    const retry = volume.getByRole('button', { name: 'Retry sync' });
    await retry.waitFor();
    assert.ok(await retry.evaluate(button => {
      const box = button.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight && box.height >= 44 &&
        button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }));
    await page.setViewportSize({ width: 980, height: 720 });
    await page.getByRole('button', { name: 'Back to books' }).click();
    await keep.click();
    const restored = attempts.length;
    await open('Paged PDF');
    await content.getByText('The second PDF page', { exact: true }).waitFor();
    await retry.waitFor();
    assert.equal(attempts.length, restored + 1, 'Only offer Retry after automatic sync fails');
    holdProgress = true;
    const before = attempts.length;
    await retry.press('Enter');
    const saving = volume.locator('.reader-save button[aria-busy=true]');
    await saving.and(page.locator(':focus')).waitFor();
    assert.ok(await saving.isDisabled());
    await page.keyboard.press('Enter');
    offline = false;
    holdProgress = false;
    progressBlock.resolve();
    await volume.locator('.reader-save').waitFor({ state: 'detached' });
    await content.and(page.locator(':focus')).waitFor();
    assert.equal(attempts.length, before + 1);
    assert.equal(saves.at(-1)?.body.PlaybackPositionTicks, 10000);
    offline = true;
    await page.keyboard.press('PageUp');
    await content.getByText('The first PDF page', { exact: true }).waitFor();
    await next();
    await content.getByText('The second PDF page', { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Back to books' }).click();
    await guard.waitFor();
    offline = false;
    await guard.getByRole('button', { name: 'Retry sync' }).click();
    await open('Paged PDF');
    await content.getByText('The second PDF page', { exact: true }).waitFor();
  }
  await page.getByRole('button', { name: 'Mark as read', exact: true }).click();
  await back();
  const saved = saves.filter(entry => entry.format === 'pdf').at(-1)?.body;
  assert.equal(saved?.PlaybackPositionTicks, 10000);
  assert.equal(saved?.Played, true);
  assert.ok(reads.some(entry => entry.format === 'pdf' && entry.range));
  async function unlock() {
    await page.getByLabel('PDF password', { exact: true }).fill('reader-fixture');
    await page.getByRole('button', { name: 'Open PDF', exact: true }).click();
  }
  await open('Protected PDF');
  const password = page.getByLabel('PDF password', { exact: true });
  const submitPassword = page.getByRole('button', { name: 'Open PDF', exact: true });
  assert.ok(await submitPassword.isDisabled());
  await password.fill('incorrect');
  await page.getByRole('button', { name: 'Show password', exact: true }).click();
  assert.equal(await password.getAttribute('type'), 'text');
  await submitPassword.click();
  const warning = page.locator('.reader-password [role=alert]');
  await warning.filter({ hasText: /^Incorrect password/ }).waitFor();
  assert.equal(await password.inputValue(), '');
  assert.equal(await password.getAttribute('type'), 'password');
  assert.equal(await password.getAttribute('aria-describedby'), await warning.getAttribute('id'));
  assert.ok(await submitPassword.isDisabled());
  await checkKeyboardAccess(page, password, { width: 568, visible: 166 });
  assert.ok(await password.evaluate(input => {
    const box = input.getBoundingClientRect();
    return box.height >= 44 && box.top > input.labels[0].getBoundingClientRect().bottom;
  }));
  await password.fill('retry');
  assert.ok(await submitPassword.isEnabled());
  assert.equal(await warning.count(), 0);
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await open('Protected PDF');
  await unlock();
  await content.getByText('The first protected page', { exact: true }).waitFor();
  await next();
  await content.getByText('The second protected page', { exact: true }).waitFor();
  await back();
  ignorePdfRange = true;
  await open('Protected PDF');
  await unlock();
  await content.getByText('The second protected page', { exact: true }).waitFor();
  await back();
  assert.deepEqual(wholePdfRequests, ['bytes=0-0']);
  assert.ok(reads.filter(entry => entry.format === 'pdf').every(entry => entry.range && entry.method === 'GET'));
  assert.ok(!saves.some(entry => contents.get(entry.id)?.encrypted));
  for (const format of ['epub', 'cbz']) {
    const requests = reads.filter(entry => entry.format === format && entry.method === 'GET' && !entry.sizeOnly);
    assert.ok(requests.length && requests.every(entry => entry.range && entry.length < entry.size), JSON.stringify(requests));
  }
  if (crossOrigin) assert.ok(cancelledSizeReads > 0);

  // An account removed from another tab must release an outstanding page
  // immediately, even when the response has headers but no body yet.
  const settings = await context.newPage();
  await settings.goto(origin);
  await librarySettings(settings, 1).click();
  await page.bringToFront();
  const previous = attempts.length;
  holdRange = true;
  await open('Ranged Comic');
  await page.locator('.book-reader').waitFor();
  const within = async (result, message) => {
    let timer;
    try {
      await Promise.race([result, new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), 10000);
      })]);
    } finally { clearTimeout(timer); }
  };
  await within(pendingRange.promise, 'The reopened comic did not request a range');
  await signOut(settings);
  await within(cancelledRange.promise, 'The signed range survived removal of its account');
  await page.locator('.book-reader').waitFor({ state: 'detached' });
  assert.equal(attempts.length, previous);
});

test('local books use the same six decoders and restore a file position after a cold launch', { timeout: 90000 }, async t => {
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 390, height: 844 } });
  page.on('pageerror', error => t.diagnostic(error.stack));
  page.setDefaultTimeout(15000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const open = file => page.getByLabel('Media files').setInputFiles(join(process.env.MM_BOOK_FIXTURES ?? '.test-input/books', file));
  const content = page.locator('.reader-surface');
  for (const [format, , file, encrypted] of samples) {
    if (encrypted) continue;
    await open(file);
    if (format === 'epub') await page.getByRole('button', { name: 'Table of contents' }).waitFor();
    else if (format === 'pdf') await content.getByText('The first PDF page').waitFor();
    else {
      await content.getByRole('img', { name: 'Page 1', exact: true }).waitFor();
      assert.equal(await content.evaluate(el => getComputedStyle(el).paddingLeft), '20px');
      if (format === 'cbz') {
        await page.locator('.book-reader.inactive').waitFor();
        await page.touchscreen.tap(335, 420);
      } else await page.getByRole('button', { name: 'Next page' }).click();
      await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
    }
    if (format === 'cbz' || format === 'epub') {
      if (format === 'cbz') assert.equal(await page.locator('.book-reader.inactive').count(), 1);
      else await page.locator('.book-reader.inactive').waitFor();
      await page.touchscreen.tap(195, 420);
      await page.locator('.book-reader:not(.inactive)').waitFor();
      await page.touchscreen.tap(195, 420);
      await page.locator('.book-reader.inactive').waitFor();
      await page.touchscreen.tap(195, 420);
      await page.locator('.book-reader:not(.inactive)').waitFor();
    }
    if (format === 'epub') {
      const progress = page.getByRole('slider', { name: 'Go to percent' });
      const box = await progress.boundingBox();
      const y = box.y + box.height / 2;
      await page.mouse.move(box.x + 1, y);
      await page.mouse.down();
      await page.mouse.move(box.x + box.width + 2, y, { steps: 8 });
      await page.waitForFunction(() => document.querySelector('.reader-fraction input')?.value === '100');
      assert.ok(await page.getByRole('button', { name: 'Previous page' }).isDisabled(), 'Dragging only previews progress');
      await page.mouse.up();
      await page.getByText('100% read', { exact: true }).waitFor();
      await page.locator('.book-reader[aria-busy=false]').waitFor();
      assert.ok(await page.getByRole('button', { name: 'Next page' }).isDisabled());
      await progress.press('Home');
      await page.getByText('0% read', { exact: true }).waitFor();
      await progress.press('End');
      await page.getByText('100% read', { exact: true }).waitFor();
    }
    await page.getByRole('button', { name: 'Close book' }).click();
    await content.waitFor({ state: 'detached' });
  }
  await page.reload();
  await open('pages.cbz');
  await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await content.waitFor({ state: 'detached' });

  await open('long-index.cbz');
  const number = page.getByRole('spinbutton');
  await checkPageEntry(page);
  await number.fill('217');
  await number.press('Enter');
  await content.getByRole('img', { name: 'Page 217', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Table of contents' }).click();
  const contents = page.getByRole('dialog', { name: 'Table of contents' });
  const current = contents.locator('button[aria-current=page]').filter({ hasText: 'leaf-217.png' });
  await current.and(page.locator(':focus')).waitFor();
  assert.ok(await current.evaluate(row => {
    const rect = row.getBoundingClientRect(), list = row.closest('ol').getBoundingClientRect();
    return Math.abs(rect.top + rect.height / 2 - list.top - list.height / 2) < 2;
  }));
  await page.keyboard.press('Control+k');
  const find = contents.getByRole('searchbox');
  await find.and(page.locator(':focus')).waitFor();
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 320 });
  await keyboardInset(page, 152);
  await contents.and(page.locator('[data-short][data-side=center]')).waitFor();
  const searchTop = (await find.boundingBox()).y;
  await find.fill('absent');
  const empty = contents.getByText('No matching chapters.');
  await empty.waitFor();
  assert.ok(Math.abs((await find.boundingBox()).y - searchTop) < 1);
  assert.ok(await empty.evaluate(message => message.getBoundingClientRect().bottom <= 168));
  await page.keyboard.press('Escape');
  assert.equal(await find.inputValue(), '');
  await current.waitFor();
  await find.fill('leaf-3');
  await find.press('Enter');
  const checkChapter = async name => {
    const chapter = contents.locator('button:focus').filter({ hasText: name });
    await chapter.waitFor();
    assert.ok(await chapter.evaluate(row => {
      const box = row.getBoundingClientRect(), list = row.closest('ol').getBoundingClientRect();
      return box.top >= list.top - 1 && box.bottom <= list.bottom + 1 && box.height >= 44 && box.bottom <= 168 &&
        row.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), name + ' stays visible above the keyboard');
  };
  await checkChapter('leaf-300.png');
  await page.keyboard.press('End');
  await checkChapter('leaf-325.png');
  await page.setViewportSize({ width: 320, height: 320 });
  await checkChapter('leaf-325.png');
  await page.keyboard.press('Control+k');
  await find.fill('leaf-319');
  await find.press('Enter');
  await checkChapter('leaf-319.png');
  await page.keyboard.press('Enter');
  await keyboardInset(page, 0);
  await page.setViewportSize(previous);
  await content.getByRole('img', { name: 'Page 319', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Table of contents' }).click();
  await page.keyboard.press('Escape');
  await page.keyboard.press('PageDown');
  await content.getByRole('img', { name: 'Page 320', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await content.waitFor({ state: 'detached' });

  const choose = page.getByRole('button', { name: 'Choose files', exact: true });
  const [picker] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
  const name = 'Damaged local book with a missing first chapter.epub';
  await picker.setFiles({ name, mimeType: 'application/epub+zip', buffer: Buffer.from('invalid') });
  const failure = page.locator('.local-reader').getByRole('alert');
  await failure.getByText(name, { exact: true }).waitFor();
  await checkRecovery(page, failure);
  await page.keyboard.press('Enter');
  await choose.and(page.locator(':focus')).waitFor();
  const card = page.getByRole('button').filter({ hasText: name });
  await card.click();
  await failure.locator('button:focus').waitFor();
  await page.keyboard.press('Escape');
  await card.and(page.locator(':focus')).waitFor();
});
