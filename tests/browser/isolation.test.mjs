import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { observeStep } from './observe-step.mjs';
import { createPlayerServer } from '../../apps/web/serve.mjs';

async function listen(t, server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return 'http://127.0.0.1:' + server.address().port;
}

test('isolated decoder workers can use shared memory and cross-origin covers load without cookies', { timeout: 30000 }, async t => {
  const dist = await mkdtemp(join(tmpdir(), 'mm-isolation-'));
  t.after(() => rm(dist, { recursive: true, force: true }));
  await writeFile(join(dist, 'index.html'), '<!doctype html><title>Media library</title>');
  const app = await listen(t, await createPlayerServer(dist));
  const cookies = [];
  const media = await listen(t, createServer((request, response) => {
    if (request.url === '/cover.svg') {
      cookies.push(request.headers.cookie ?? '');
      response.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store' }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="8"><rect width="12" height="8" fill="green"/></svg>');
    } else response.writeHead(200, { 'Content-Type': 'text/html', 'Set-Cookie': 'session=cover-test; Path=/; HttpOnly' }).end();
  }));
  for (const [agent, policy] of [
    ['Mozilla/5.0 AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', 'require-corp'],
    ['Mozilla/5.0 (Android 13) Gecko/119.0 Firefox/119.0', 'require-corp'],
    ['Mozilla/5.0 (X11) Gecko/20100101 Firefox/119.0', 'credentialless'],
    ['Mozilla/5.0 Chrome/95.0.0.0 Safari/537.36', 'require-corp'],
  ]) {
    const response = await fetch(app, { method: 'HEAD', headers: { 'User-Agent': agent } });
    assert.equal(response.headers.get('cross-origin-embedder-policy'), policy);
    assert.match(response.headers.get('vary'), /\bUser-Agent\b/i);
  }
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage();
  const loadCover = () => page.evaluate(async url => {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image.naturalWidth;
  }, media + '/cover.svg');
  await page.goto(media);
  assert.equal(await loadCover(), 12);
  const response = await page.goto(app);
  assert.equal(await response.headerValue('cross-origin-embedder-policy'), 'credentialless');
  const shared = await page.evaluate(async () => {
    const url = URL.createObjectURL(new Blob(['onmessage = ({ data }) => postMessage(crossOriginIsolated && Atomics.add(new Int32Array(data), 0, 1))']));
    const buffer = new SharedArrayBuffer(4);
    const worker = new Worker(url);
    try {
      return await new Promise((resolve, reject) => {
        worker.onerror = event => reject(new Error(event.message));
        worker.onmessage = event => resolve(event.data === 0 && Atomics.load(new Int32Array(buffer), 0) === 1);
        worker.postMessage(buffer);
      });
    } finally { worker.terminate(); URL.revokeObjectURL(url); }
  });
  assert.equal(shared, true);
  assert.equal(await loadCover(), 12);
  assert.deepEqual(cookies, ['session=cover-test', '']);
});

test('WebKit displays cross-origin artwork even when the image variant has stale CORS headers', async t => {
  const app = await listen(t, await createPlayerServer());
  const png = await readFile(new URL('../../apps/web/public/app-icon-512.png', import.meta.url));
  const user = '1'.repeat(32);
  const albums = ['Direct', 'Recovered', 'Public'].map((Name, index) => ({
    Id: String(index + 2).repeat(32), Name, Type: 'PhotoAlbum', ImageTags: { Primary: 'cover' },
  }));
  const reads = [];
  const media = await listen(t, createServer((request, response) => {
    const { pathname: path, searchParams } = new URL(request.url, 'http://localhost');
    const album = albums.find(item => path === '/Items/' + item.Id + '/Images/Primary');
    if (album) {
      const image = request.headers.accept?.includes('image/');
      reads.push([album.Name, image, request.headers.origin]);
      if (album.Name === 'Public') response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
      else if (album.Name === 'Direct' || !image) response.setHeader('Access-Control-Allow-Origin', app);
      return response.writeHead(200, { 'Content-Type': 'image/png', Vary: 'Accept' }).end(png);
    }
    response.setHeader('Access-Control-Allow-Origin', app);
    response.setHeader('Access-Control-Allow-Headers', 'authorization, content-type');
    if (request.method === 'OPTIONS') return response.writeHead(204).end();
    const json = body => response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    if (path === '/System/Info/Public') return json({ ProductName: 'MediaManager' });
    if (path === '/Users/AuthenticateByName') return json({ User: { Id: user, Name: 'Viewer' }, AccessToken: 'login' });
    if (path === '/Users/' + user + '/Items') {
      const items = searchParams.get('IncludeItemTypes') === 'Photo,PhotoAlbum' ? albums : [];
      return json({ Items: items, TotalRecordCount: items.length });
    }
    response.writeHead(404).end();
  }));
  const browser = await webkit.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const button = name => page.getByRole('button', { name, exact: true });
  await observeStep(t, 'open artwork library', [page], () => page.goto(app));
  await button('Media library').click();
  await page.getByLabel('Server URL').fill(media);
  await page.getByLabel('Username').fill('Viewer');
  await button('Sign in').click();
  await button('Library').click();
  await button('Photos').click();
  await page.waitForFunction(() => {
    const images = [...document.querySelectorAll('.library-photo-thumbnail img')];
    return images.length === 3 && images.every(image => image.naturalWidth === 512);
  });
  assert.deepEqual(reads.filter(([name]) => name === 'Direct'), [['Direct', true, app]]);
  assert.ok(reads.some(([name, image, origin]) => name === 'Recovered' && !image && origin === app));
});
