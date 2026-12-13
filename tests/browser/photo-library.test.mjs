import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';

const png = await readFile(new URL('../../apps/web/public/app-icon-512.png', import.meta.url));
const ids = Object.fromEntries(['user', 'album', 'sunrise', 'yard', 'live', 'mislabelled'].map((name, index) => [name, String(index + 1).repeat(32)]));
const photo = (name, title) => ({ Id: ids[name], Type: 'Photo', MediaType: 'Photo', Name: title });
const token = 'photo-test-token';

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} browses authenticated albums and pages through still images`, async t => {
    const app = await createPlayerServer();
    const serve = app.listeners('request')[0];
    app.off('request', serve);
    const queries = [], fullSize = [];
    app.on('request', (request, response) => {
      const url = new URL(request.url, 'http://localhost');
      if (!url.pathname.startsWith('/photo-server/')) return serve(request, response);
      const path = url.pathname.substring('/photo-server/'.length);
      const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (path === 'Users/AuthenticateByName') return json(200, { User: { Id: ids.user, Name: 'Gallery viewer' }, AccessToken: token, ServerId: 'photo-fixture' });
      const image = /^Items\/([0-9]+)\/Images\/Primary$/.exec(path);
      if (image && url.searchParams.get('ApiKey') === token && [ids.album, ids.sunrise, ids.yard].includes(image[1])) {
        if (url.searchParams.get('MaxWidth') === '4096') fullSize.push(image[1]);
        return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length }).end(png);
      }
      if (!request.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
      if (path !== `Users/${ids.user}/Items`) return json(404, {});
      if (url.searchParams.get('IncludeItemTypes') !== 'Photo,PhotoAlbum') {
        return json(200, { Items: [], TotalRecordCount: 0 });
      }
      queries.push(url.searchParams);
      if (!url.searchParams.has('ParentId')) {
        return json(200, { Items: [{ Id: ids.album, Type: 'PhotoAlbum', Name: 'Spring album', ImageTags: { Primary: 'cover' } }], TotalRecordCount: 1 });
      }
      if (url.searchParams.get('ParentId') !== ids.album) return json(404, {});
      if (url.searchParams.get('StartIndex') === '3') return json(200, { Items: [photo('yard', 'Green yard')], TotalRecordCount: 4 });
      return json(200, { Items: [photo('sunrise', 'Sunrise'), { Id: ids.live, Type: 'Video', Name: 'Motion companion' },
        { ...photo('mislabelled', 'Motion marked as photo'), MediaType: 'Video' }], TotalRecordCount: 4 });
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(() => { app.closeAllConnections(); return new Promise(resolve => app.close(resolve)); });
    const origin = `http://127.0.0.1:${app.address().port}`;
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    await page.goto(origin);
    await page.getByRole('button', { name: 'Media library' }).click();
    await page.getByLabel('Server URL').fill(`${origin}/photo-server`);
    await page.getByLabel('Username').fill('Gallery viewer');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.getByRole('button', { name: 'Photos', exact: true }).click();
    await page.getByRole('button', { name: 'Spring album Album' }).click();
    await page.getByRole('heading', { name: 'Spring album' }).waitFor();
    assert.equal(await page.getByText('Motion companion', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Motion marked as photo', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Sunrise', exact: true }).click();
    const sunlight = page.getByRole('dialog', { name: 'Sunrise' });
    await sunlight.getByRole('img', { name: 'Sunrise' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth === 512);
    await page.keyboard.press('ArrowRight');
    await page.getByRole('dialog', { name: 'Green yard' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth === 512);
    await page.keyboard.press('ArrowLeft');
    await sunlight.waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Sunrise');
    assert.equal(await page.getByRole('button', { name: 'Sunrise', exact: true }).evaluate(button => document.activeElement === button), true);
    assert.deepEqual(queries.map(query => [query.get('ParentId'), query.get('StartIndex')]), [[null, '0'], [ids.album, '0'], [ids.album, '3']]);
    assert.deepEqual(new Set(fullSize), new Set([ids.sunrise, ids.yard]));
  });
}
