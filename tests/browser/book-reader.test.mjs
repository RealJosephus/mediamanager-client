import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

const userId = 'a'.repeat(32), token = 'b'.repeat(32);
const samples = [
  ['epub', 'EPUB Text', 'text.epub'],
  ['cbz', 'Ranged Comic', 'pages.cbz'],
  ['cbr', 'RAR Comic', 'pages.cbr'],
  ['cb7', 'Solid Archive Comic', 'pages.cb7'],
  ['pdf', 'Paged PDF', 'layout.pdf'],
  ['pdf', 'Protected PDF', 'password-protected.pdf', true],
];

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
  const server = await createPlayerServer(process.env.MM_WEB_DIST);
  const library = crossOrigin ? createServer() : server;
  let cancelledSizeReads = 0;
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
    if (path === '/media/Users/AuthenticateByName') return json(200, { User: { Id: userId, Name: 'Reader' }, AccessToken: token });
    const fileRoute = /^\/media\/Items\/([0-9]+)\/File$/.exec(path);
    const detailRoute = new RegExp('^/media/Users/' + userId + '/Items/([0-9]+)$').exec(path);
    const progressRoute = /^\/media\/UserItems\/([0-9]+)\/UserData$/.exec(path);
    const book = contents.get((fileRoute ?? detailRoute ?? progressRoute)?.[1]);
    if (book && fileRoute && url.searchParams.get('ApiKey') === token) {
      if (crossOrigin && request.method === 'HEAD') return response.writeHead(405).end();
      const { bytes, format } = book;
      const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? '');
      const start = range ? Number(range[1]) : 0, end = range?.[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (start > end) return response.writeHead(416, { 'Content-Range': 'bytes */' + bytes.length }).end();
      const sizeOnly = crossOrigin && request.headers.range === 'bytes=0-';
      reads.push({ format, method: request.method, range: Boolean(range), sizeOnly, length: end + 1 - start, size: bytes.length });
      if (range) response.setHeader('Content-Range', 'bytes ' + start + '-' + end + '/' + bytes.length);
      response.writeHead(range ? 206 : 200, { 'Content-Length': end + 1 - start, 'Accept-Ranges': 'bytes', ETag: '"book-fixture"',
        'Content-Type': format === 'pdf' ? 'application/pdf' : 'application/octet-stream' });
      if (sizeOnly) {
        response.on('close', () => cancelledSizeReads++);
        return response.flushHeaders();
      }
      return response.end(request.method === 'HEAD' ? undefined : bytes.subarray(start, end + 1));
    }
    if (!request.headers.authorization?.includes('Token="' + token + '"')) return json(401, {});
    if (path === '/media/Users/' + userId + '/Items') {
      const entries = url.searchParams.get('IncludeItemTypes') === 'Book' ? [...contents.values()].map(({ Id, Name }) => ({ Id, Name, Type: 'Book' })) : [];
      return json(200, { Items: entries, TotalRecordCount: entries.length });
    }
    if (book && progressRoute && request.method === 'POST') {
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
  const page = await browser.newPage();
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
  await page.getByRole('button', { name: 'Books', exact: true }).click();
  const open = title => page.getByRole('button', { name: title, exact: true }).click();
  const next = () => page.getByRole('button', { name: 'Next page', exact: true }).click();
  const back = async () => {
    await page.getByRole('button', { name: 'Back to books' }).click();
    await page.getByRole('heading', { name: 'Books', exact: true }).waitFor();
  };
  const content = page.locator('.reader-surface');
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
  assert.match(await first.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /script-src 'none'/u);
  await next();
  await chapter('The second chapter');
  await page.getByText(/^[1-9]\d*% read$/).waitFor();
  await back();
  assert.ok(saves.some(entry => entry.format === 'epub' && entry.body.PlaybackPositionTicks > 0 && entry.body.PlaybackPositionTicks <= 10000000));
  await open('EPUB Text');
  await chapter('The second chapter');
  await back();
  for (const title of ['Ranged Comic', 'RAR Comic', 'Solid Archive Comic']) {
    await open(title);
    await content.getByRole('img', { name: 'Page 1', exact: true }).waitFor();
    await next();
    await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
    await back();
    await open(title);
    await content.getByRole('img', { name: 'Page 2', exact: true }).waitFor();
    await back();
  }
  await open('Paged PDF');
  await content.getByText('The first PDF page', { exact: true }).waitFor();
  await next();
  await content.getByText('The second PDF page', { exact: true }).waitFor();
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
  await unlock();
  await content.getByText('The first protected page', { exact: true }).waitFor();
  await next();
  await content.getByText('The second protected page', { exact: true }).waitFor();
  await back();
  await open('Protected PDF');
  await unlock();
  await content.getByText('The second protected page', { exact: true }).waitFor();
  await back();
  assert.ok(!saves.some(entry => contents.get(entry.id)?.encrypted));
  for (const format of ['epub', 'cbz']) {
    const requests = reads.filter(entry => entry.format === format && entry.method === 'GET' && !entry.sizeOnly);
    assert.ok(requests.length && requests.every(entry => entry.range && entry.length < entry.size), JSON.stringify(requests));
  }
  if (crossOrigin) {
    assert.ok(cancelledSizeReads > 0);
    assert.ok(reads.filter(entry => entry.format === 'pdf').every(entry => entry.range && entry.method === 'GET'));
  }
});
