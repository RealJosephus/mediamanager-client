import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { keyboardInset } from './keyboard.mjs';

const png = await readFile(new URL('../../apps/web/public/app-icon-512.png', import.meta.url));
const ids = Object.fromEntries(['user', 'album', 'sunrise', 'yard', 'live', 'mislabelled', 'lost', 'lake', 'park'].map((name, index) => [name, String(index + 1).repeat(32)]));
const photo = (name, title) => ({ Id: ids[name], Type: 'Photo', MediaType: 'Photo', Name: title });
const token = 'photo-test-token';

for (const engine of [chromium, webkit]) {
  test(`${engine.name()} browses authenticated albums and pages through still images`, async t => {
    const app = await createPlayerServer();
    const serve = app.listeners('request')[0];
    app.off('request', serve);
    const queries = [], fullSize = [];
    const wrongIdentity = Promise.withResolvers();
    const freshTag = 'sun after rain';
    const versions = [];
    let details = 0;
    const recovery = [Promise.withResolvers(), Promise.withResolvers()];
    const attempts = [0, 0];
    let prefetch = 0;
    app.on('request', (request, response) => {
      const url = new URL(request.url, 'http://localhost');
      if (!url.pathname.startsWith('/photo-server/')) return serve(request, response);
      const path = url.pathname.substring('/photo-server/'.length);
      const json = (status, data) => response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(data));
      if (path === 'System/Info/Public') return json(200, { ProductName: 'MediaManager' });
      if (path === 'Users/AuthenticateByName') return json(200, { User: { Id: ids.user, Name: 'Gallery viewer' }, AccessToken: token, ServerId: 'photo-fixture' });
      const image = /^Items\/([0-9]+)\/Images\/Primary$/.exec(path);
      if (image && url.searchParams.get('ApiKey') === token && [ids.album, ids.sunrise, ids.yard, ids.lake, ids.park].includes(image[1])) {
        if (url.searchParams.get('MaxWidth') === '4096') {
          fullSize.push(image[1]);
          if (image[1] === ids.park) {
            versions.push(url.searchParams.get('tag'));
            if (versions.at(-1) !== freshTag) return json(503, {});
          }
        }
        return response.writeHead(200, { 'Content-Type': 'image/png', 'Content-Length': png.length }).end(png);
      }
      if (!request.headers.authorization?.includes(`Token="${token}"`)) return json(401, {});
      if (path === `Users/${ids.user}/Items/${ids.park}`) {
        if (++details === 1) return wrongIdentity.promise.then(() => json(200, photo('lake', 'Wrong photo')));
        return json(200, { ...photo('park', 'Green yard'), ImageTags: { Primary: freshTag }, CameraModel: 'Model V' });
      }
      if (path !== `Users/${ids.user}/Items`) return json(404, {});
      if (url.searchParams.get('IncludeItemTypes') !== 'Photo,PhotoAlbum') {
        return json(200, { Items: [], TotalRecordCount: 0 });
      }
      queries.push(url.searchParams);
      if (!url.searchParams.has('ParentId')) {
        if (url.searchParams.get('SearchTerm') === 'travel') {
          const offset = Number(url.searchParams.get('StartIndex'));
          if (!offset) return json(200, { Items: [{ Id: ids.live, Type: 'Video', Name: 'Companion' }], TotalRecordCount: 41 });
          if (queries.filter(query => query.get('SearchTerm') === 'travel').length === 2) return json(503, {});
          return json(200, { Items: Array.from({ length: 40 }, (_, index) => index === 19
            ? { Id: ids.album, Type: 'PhotoAlbum', Name: 'Spring album' }
            : { Id: String(100 + index).padStart(32, '0'), Type: 'PhotoAlbum', Name: 'Trip ' + index }), TotalRecordCount: 41 });
        }
        return json(200, { Items: [{ Id: ids.album, Type: 'PhotoAlbum', Name: 'Spring album', ImageTags: { Primary: 'cover' } }], TotalRecordCount: 1 });
      }
      if (url.searchParams.get('ParentId') !== ids.album) return json(404, {});
      if (url.searchParams.get('SearchTerm') === 'empty') return json(200, { Items: [], TotalRecordCount: 0 });
      if (url.searchParams.get('SearchTerm') === 'winter') {
        const index = Number(url.searchParams.get('StartIndex'));
        if (!recovery[index] || ++attempts[index] === 1) return json(503, {});
        const item = index ? photo('lake', 'Frozen lake') : photo('sunrise', 'Winter sunrise');
        return recovery[index].promise.then(() => json(200, { Items: [item], TotalRecordCount: 2 }));
      }
      if (url.searchParams.get('SearchTerm') === 'lake') {
        if (url.searchParams.get('StartIndex') === '3') {
          if (++prefetch === 1) return json(503, {});
          return json(200, { Items: [photo('lake', 'Blue lake')], TotalRecordCount: 4 });
        }
        return json(200, { Items: [photo('sunrise', 'Sunrise'), photo('lost', 'Missing'), photo('park', 'Green yard')], TotalRecordCount: 4 });
      }
      if (url.searchParams.get('StartIndex') === '3') return json(200, { Items: [photo('yard', 'Green yard')], TotalRecordCount: 4 });
      return json(200, { Items: [{ ...photo('sunrise', 'Sunrise'), CameraModel: 'Model B', ExposureTime: 0.008, IsoSpeedRating: 125 },
        { Id: ids.live, Type: 'Video', Name: 'Motion companion' },
        { ...photo('mislabelled', 'Motion marked as photo'), MediaType: 'Video' }], TotalRecordCount: 4 });
    });
    app.listen(0, '127.0.0.1');
    await once(app, 'listening');
    t.after(() => { app.closeAllConnections(); return new Promise(resolve => app.close(resolve)); });
    const origin = `http://127.0.0.1:${app.address().port}`;
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'en-US' });
    await page.goto(origin);
    await page.getByRole('button', { name: 'Media library' }).click();
    await page.getByLabel('Server URL').fill(`${origin}/photo-server`);
    await page.getByLabel('Username').fill('Gallery viewer');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await page.getByRole('button', { name: 'Library', exact: true }).click();
    await page.getByRole('button', { name: 'Photos', exact: true }).click();
    const originalViewport = page.viewportSize();
    await page.setViewportSize({ width: 354, height: 780 });
    await page.getByRole('button', { name: 'Spring album Album' }).click();
    await page.getByRole('heading', { name: 'Spring album' }).waitFor();
    await page.getByRole('button', { name: 'Load more', exact: true }).waitFor();
    const thumbnail = await page.locator('.library-photo-thumbnail').first().boundingBox();
    assert.ok(thumbnail.width <= 110 && Math.abs(thumbnail.width - thumbnail.height) <= 1);
    await page.setViewportSize(originalViewport);
    assert.equal(await page.getByText('Motion companion', { exact: true }).count(), 0);
    assert.equal(await page.getByText('Motion marked as photo', { exact: true }).count(), 0);
    await page.getByRole('button', { name: 'Sunrise', exact: true }).click();
    const sunlight = page.getByRole('dialog', { name: 'Sunrise' });
    await sunlight.getByRole('img', { name: 'Sunrise' }).waitFor();
    assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#000000');
    await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth === 512);
    await page.locator('.library-photo-grid button', { hasText: 'Green yard' }).waitFor({ state: 'attached' });
    assert.equal(queries.length, 3);
    const info = sunlight.getByRole('button', { name: 'Photo information' });
    await info.click();
    await sunlight.getByText('Model B').waitFor();
    await sunlight.getByText('1/125 s').waitFor();
    await page.keyboard.press('Tab');
    await page.keyboard.press('ArrowRight');
    await page.keyboard.press('+');
    await page.getByRole('dialog', { name: 'Photo information' }).getByRole('button', { name: 'Close' })
      .and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Escape');
    await info.and(page.locator(':focus')).waitFor();
    assert.equal(await sunlight.locator('.photo-scale').innerText(), '100%');
    await sunlight.getByRole('button', { name: 'Zoom in' }).click();
    await page.keyboard.press('ArrowRight');
    assert.deepEqual(await sunlight.locator('img').evaluate(image => {
      const matrix = new DOMMatrix(getComputedStyle(image).transform);
      return [matrix.a, matrix.d, matrix.e, matrix.f];
    }), [2, 2, -80, 0]); // 720 px square at 2× leaves 80 px per side in the 1280 px viewport.
    await page.setViewportSize({ width: 640, height: 360 });
    await page.waitForFunction(() => {
      const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.photo-scene img')).transform);
      return matrix.a === 2 && matrix.e === -40;
    });
    await page.setViewportSize(originalViewport);
    await page.waitForFunction(() => {
      const matrix = new DOMMatrix(getComputedStyle(document.querySelector('.photo-scene img')).transform);
      return matrix.a === 2 && matrix.e === -80;
    });
    await page.keyboard.press('Escape');
    await sunlight.getByText('100%').waitFor();
    await page.keyboard.press('ArrowRight');
    await page.getByRole('dialog', { name: 'Green yard' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth === 512);
    await page.keyboard.press('ArrowLeft');
    await sunlight.waitFor();
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Sunrise');
    assert.equal(await page.getByRole('button', { name: 'Sunrise', exact: true }).evaluate(button => document.activeElement === button), true);
    assert.equal(await page.locator('meta[name=theme-color]').getAttribute('content'), '#0A0A0A');
    assert.deepEqual(queries.map(query => [query.get('ParentId'), query.get('StartIndex')]), [[null, '0'], [ids.album, '0'], [ids.album, '3']]);
    assert.deepEqual(new Set(fullSize), new Set([ids.sunrise, ids.yard]));
    const search = page.getByRole('searchbox');
    const submit = page.getByRole('search').getByRole('button', { name: 'Search', exact: true });
    assert.equal(await submit.getAttribute('title'), 'Search');
    assert.equal(await submit.innerText(), '');
    assert.equal(await search.getAttribute('enterkeyhint'), 'search');
    // A user can move on to the search field before the next animation frame.
    await page.getByRole('button', { name: 'Sunrise', exact: true }).click();
    await sunlight.waitFor();
    await sunlight.evaluate(dialog => {
      const observer = new MutationObserver(() => {
        if (dialog.isConnected) return;
        observer.disconnect();
        document.querySelector('.library-search input[type=search]').focus();
      });
      observer.observe(dialog.parentElement, { childList: true });
    });
    await page.keyboard.press('Escape');
    await sunlight.waitFor({ state: 'detached' });
    assert.ok(await search.evaluate(async input => {
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return input === document.activeElement;
    }));
    await page.setViewportSize({ width: 568, height: 568 });
    await search.fill('lake');
    await keyboardInset(page, 400);
    const submitted = page.waitForRequest(request => {
      const params = new URL(request.url()).searchParams;
      return params.get('SearchTerm') === 'lake' && params.get('ParentId') === ids.album && params.get('StartIndex') === '0';
    });
    await page.keyboard.press('Enter');
    await submitted;
    await page.getByRole('button', { name: 'Missing', exact: true }).waitFor();
    await page.getByRole('button', { name: 'Sunrise', exact: true }).and(page.locator(':focus')).waitFor();
    const visiblePhoto = title => page.waitForFunction(title => {
      const active = document.activeElement;
      if (active.textContent.trim() !== title) return false;
      const row = active.getBoundingClientRect();
      const list = active.closest('.photo-results').getBoundingClientRect();
      return row.height >= 44 && row.top >= list.top && row.bottom <= Math.min(list.bottom, 168) &&
        active.contains(document.elementFromPoint(row.x + row.width / 2, row.y + row.height / 2));
    }, title);
    await visiblePhoto('Sunrise');
    await page.keyboard.press('End');
    await page.setViewportSize({ width: 274, height: 568 });
    await visiblePhoto('Green yard');
    await keyboardInset(page, 0);
    await page.setViewportSize({ width: 568, height: 168 });
    await page.locator('.home-bar[data-inline-nav=icons]').waitFor();
    await visiblePhoto('Green yard');
    await page.keyboard.press('Home');
    await visiblePhoto('Sunrise');
    await page.setViewportSize({ width: 320, height: 568 });
    await page.locator('.home-bar:not([data-inline-nav])').waitFor();
    const row = await page.locator('.library-photo-grid button').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top));
    assert.equal(row.length, 3);
    assert.equal(new Set(row).size, 1, 'All three photos fit across a narrow phone');
    await page.setViewportSize(originalViewport);
    const failed = page.waitForResponse(response => response.status() === 503 && response.url().includes('StartIndex=3'));
    await page.getByRole('button', { name: 'Sunrise', exact: true }).click();
    await sunlight.waitFor();
    await failed;
    assert.equal(await sunlight.getByRole('button', { name: 'Retry' }).count(), 0);
    await page.mouse.move(900, 340);
    await page.mouse.down();
    await page.mouse.move(450, 340, { steps: 6 });
    await page.mouse.up();
    const missing = page.getByRole('dialog', { name: 'Missing' });
    await missing.getByText('This photo could not be displayed.').waitFor();
    assert.equal(await missing.getByRole('button', { name: 'Retry' }).count(), 0);
    await page.keyboard.press('ArrowRight');
    const green = page.getByRole('dialog', { name: 'Green yard' });
    const reload = green.getByRole('button', { name: 'Reload photo' });
    await reload.waitFor();
    await green.getByRole('button', { name: 'Retry' }).waitFor();
    await page.setViewportSize({ width: 274, height: 168 });
    assert.ok(await green.evaluate(dialog => {
      for (const [edge, pixels] of [['top', 20], ['bottom', 12], ['left', 19], ['right', 19]]) {
        dialog.style.setProperty('--host-' + edge, pixels + 'px');
      }
      const buttons = [...dialog.querySelectorAll('button')].filter(button => button.getClientRects().length);
      return buttons.length >= 4 && buttons.every(button => {
        const box = button.getBoundingClientRect();
        return box.width >= 44 && box.height >= 44 && box.left >= 19 && box.top >= 20 &&
          box.right <= innerWidth - 19 && box.bottom <= innerHeight - 12 &&
          button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      });
    }), 'Failure to load one photo and failure to fetch the next page have separate, reachable actions');
    const requested = page.waitForRequest(request => new URL(request.url()).pathname.endsWith('/Items/' + ids.park));
    await reload.press('Enter');
    await requested;
    await reload.waitFor({ state: 'hidden' });
    wrongIdentity.resolve();
    await reload.waitFor();
    assert.deepEqual(versions, [null], 'An unrelated detail response never retries the obsolete image');
    await reload.press('Enter');
    await green.getByRole('img', { name: 'Green yard' }).waitFor();
    await page.waitForFunction(() => document.querySelector('[role=dialog] img')?.naturalWidth === 512);
    assert.equal(details, 2);
    assert.deepEqual(versions, [null, freshTag]);
    const infoBox = await green.getByRole('button', { name: 'Photo information' }).boundingBox();
    const pageRetry = await green.getByRole('button', { name: 'Retry' }).boundingBox();
    assert.ok(infoBox.y + infoBox.height <= pageRetry.y, 'Paging recovery stays clear of the restored image controls');
    await green.evaluate(dialog => {
      for (const edge of ['top', 'bottom', 'left', 'right']) dialog.style.removeProperty('--host-' + edge);
    });
    assert.equal(prefetch, 1, 'Reloading the failed photo does not request the next page');
    await page.setViewportSize({ width: 320, height: 568 });
    const message = green.getByRole('alert');
    await message.waitFor();
    assert.ok(await message.evaluate(node => {
      const box = node.getBoundingClientRect();
      const tools = node.closest('footer').querySelector('.photo-tools').getBoundingClientRect();
      return box.left >= 0 && box.right <= innerWidth && box.height < 100 && box.bottom < tools.top;
    }), 'A paging error leaves the photo and controls accessible');
    await green.getByRole('button', { name: 'Retry' }).click();
    await green.getByRole('button', { name: 'Next photo' }).and(page.locator(':enabled')).waitFor();
    await page.setViewportSize(originalViewport);
    await green.getByRole('button', { name: 'Photo information' }).click();
    await green.getByText('Model V', { exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await green.getByRole('button', { name: 'Photo information' }).and(page.locator(':focus')).waitFor();
    await green.getByRole('button', { name: 'Start slideshow' }).click();
    await green.locator('header').waitFor({ state: 'hidden' });
    await page.getByRole('dialog', { name: 'Blue lake' }).waitFor({ timeout: 10000 });
    assert.equal(prefetch, 2);
    await page.keyboard.press('Escape');
    await page.waitForFunction(() => document.activeElement?.textContent?.trim() === 'Blue lake');
    await page.keyboard.press('ArrowLeft');
    await page.getByRole('button', { name: 'Green yard' }).and(page.locator(':focus')).waitFor();
    await page.waitForFunction(tag => [...document.querySelectorAll('.library-photo-grid button')].some(button =>
      button.textContent.trim() === 'Green yard' && button.querySelector('img') &&
        new URL(button.querySelector('img').src).searchParams.get('tag') === tag), freshTag);
    await page.keyboard.press('Home');
    await page.getByRole('button', { name: 'Sunrise', exact: true }).and(page.locator(':focus')).waitFor();
    await page.keyboard.press('End');
    await page.getByRole('button', { name: 'Blue lake' }).and(page.locator(':focus')).waitFor();
    const back = page.getByRole('button', { name: 'Back to albums' });
    const parent = page.getByRole('button', { name: 'Spring album Album' });
    await back.click();
    await parent.and(page.locator(':focus')).waitFor();
    assert.equal(await search.inputValue(), '');
    await page.keyboard.press('Control+k');
    await search.and(page.locator(':focus')).waitFor();
    await search.fill('spring');
    await page.keyboard.press('Enter');
    await parent.and(page.locator(':focus')).waitFor();
    assert.equal(queries.at(-1).get('SearchTerm'), 'spring');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Sunrise', exact: true }).waitFor();
    const count = queries.length;
    await page.keyboard.press('Escape');
    await parent.and(page.locator(':focus')).waitFor();
    assert.equal(await search.inputValue(), 'spring');
    assert.equal(queries.length, count, 'Returning reuses the filtered parent listing');
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Sunrise', exact: true }).waitFor();
    await page.setViewportSize({ width: 274, height: 568 });
    await search.fill('empty');
    await keyboardInset(page, 400);
    await search.press('Enter');
    await page.getByRole('status').getByRole('button', { name: 'Clear search' }).click();
    assert.ok(await search.evaluate(el => document.activeElement === el && !el.value));
    await page.getByRole('button', { name: 'Sunrise', exact: true }).waitFor();
    await search.fill('winter');
    await search.press('Enter');
    const retry = page.getByRole('alert').getByRole('button', { name: 'Retry' });
    const loading = page.getByRole('alert').getByRole('button', { name: 'Loading…' });
    const focused = page.locator(':focus');
    for (const [index, title] of ['Winter sunrise', 'Frozen lake'].entries()) {
      if (index) {
        await page.getByRole('button', { name: 'Load more' }).press('Enter');
        await retry.and(focused).waitFor();
        await search.press('Enter');
        await page.getByRole('button', { name: 'Winter sunrise' }).and(focused).waitFor();
        assert.equal(attempts[index], 1, 'Submitting the current search enters existing results, even after an append failed');
      }
      await page.getByRole('alert').getByText(index ? 'Couldn’t load more photos.' : 'Couldn’t load photos.').waitFor();
      await retry.focus();
      const bounds = await retry.boundingBox();
      assert.ok(bounds.y + bounds.height <= 168);
      try {
        await retry.press('Enter');
        await loading.and(focused).waitFor();
        assert.deepEqual(await loading.boundingBox(), bounds);
        assert.equal(await loading.getAttribute('aria-disabled'), 'true');
        await page.keyboard.press('Enter');
      } finally { recovery[index].resolve(); }
      await visiblePhoto(title);
    }
    assert.deepEqual(attempts, [2, 2]);
    await keyboardInset(page, 0);
    await page.setViewportSize({ width: 390, height: 844 });
    await back.click();
    await search.fill('travel');
    await search.press('Enter');
    await retry.click();
    await page.getByRole('button', { name: 'Trip 0 Album', exact: true }).and(focused).waitFor();
    assert.deepEqual(queries.slice(-3).map(query => query.get('StartIndex')), ['0', '1', '1'],
      'Skip a companion-only page and retry at the first unread cursor');
    const position = () => parent.evaluate(button => [button.closest('.photo-results').scrollTop, button.getBoundingClientRect().top]);
    // Let WebKit finish focusing the result of Retry before moving to another row.
    await parent.focus();
    await parent.evaluate(button => {
      const pane = button.closest('.photo-results');
      pane.scrollTop += button.getBoundingClientRect().top - pane.getBoundingClientRect().top - 180;
    });
    const start = await position();
    assert.ok(start[0] > 0);
    await page.keyboard.press('Enter');
    await page.getByRole('button', { name: 'Sunrise', exact: true }).waitFor();
    const reads = queries.length;
    await page.keyboard.press('Escape');
    await parent.and(focused).waitFor();
    assert.equal(await search.inputValue(), 'travel');
    assert.deepEqual(await position(), start, 'The same row returns at the same height, not at the bottom of the grid');
    assert.equal(queries.length, reads);
  });
}
