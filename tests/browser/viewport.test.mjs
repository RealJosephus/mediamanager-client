import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { compileViewportPolicy } from '../../packages/host-core/src/web-viewport.ts';
import { viewportPlayback } from '../../apps/web/src/viewport-playback.ts';
import { portablePlugin } from '../../tools/portable-plugin.mjs';
import { sitePlayerSource } from '../../tools/viewport-player.mjs';

const program = await portablePlugin('packages/plugins/source-bilibili/manifest.json');
const policy = await compileViewportPolicy(program.manifest.webMatches, async path => {
  const { file, source } = program.pageAssets.get(path);
  const bytes = await readFile('apps/web/dist/' + file, 'utf8');
  assert.equal(bytes, source);
  return bytes;
}, undefined, 'en-US', sitePlayerSource);
const video = '<div id="bilibili-player"><div class="bpx-player-container"><video muted></video></div></div>';
const watch = 'https://www.bilibili.com/video/av123/';
const button = '[data-mm-theater-toggle]';

async function inlinePage(t) {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 900, height: 640 } });
  const native = await compileViewportPolicy(program.manifest.webMatches,
    async path => program.pageAssets.get(path).source, undefined, 'en-US', sitePlayerSource, true);
  const { binding, mediaHosts } = native.playback;
  assert.ok(mediaHosts(new URL(watch)).includes('bilivideo.com'));
  assert.deepEqual(mediaHosts(new URL('https://www.bilibili.com.invalid/video/av123/')), []);
  await page.addInitScript({ content: native.initialization });
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><body><header>Navigation</header></body>' }));
  await page.goto(watch);
  const id = await page.evaluate(binding => {
    window.__INITIAL_STATE__ = { videoData: { aid: 123, pages: [{ cid: 42, duration: 40 }] } };
    const url = 'https://media.bilivideo.com/42/';
    window.__playinfo__ = { data: { timelength: 40000, quality: 80, dash: {
      audio: [{ bandwidth: 128000, codecs: 'mp4a', baseUrl: url + 'audio' }],
      video: [{ id: 80, codecid: 7, height: 1080, bandwidth: 800000, baseUrl: url + 'video' }],
    } } };
    const offer = JSON.parse(window[binding](null));
    if (offer.stream.variants[0].url !== url + 'video' || document.querySelector('video')) return;
    document.body.insertAdjacentHTML('beforeend', '<div class="bpx-player-container">' +
      '<div class="bpx-player-video-area" style="width:640px;height:360px"><video width="640" height="360"></video></div>' +
      '<div class="bpx-player-sending-area"><input aria-label="Comment"></div></div>');
    return offer.id;
  }, binding);
  assert.ok(id);
  return { page, native, binding, id };
}

test('revocation joins an in-flight tab switch and releases the real page despite missing renderer replies', { timeout: 20000 }, async t => {
  const { page, native, binding } = await inlinePage(t);
  const owner = new AbortController();
  const stale = Promise.withResolvers(), detached = Promise.withResolvers();
  const updating = Promise.withResolvers(), finish = Promise.withResolvers();
  const opened = [], unexpected = [], layout = [], visibility = [], actions = [];
  let decoder;
  await page.waitForFunction(binding => {
    window[binding](null);
    return Object.hasOwn(document.querySelector('video'), 'play');
  }, binding);
  const delayedOffer = await page.evaluate(binding => window[binding](null), binding);
  assert.ok(delayedOffer);
  await page.locator('video').evaluate(node => node.play());
  const present = viewportPlayback({
    async exchange(tab, script) {
      if (tab === 'stalled') return stale.promise;
      if (tab !== 'movie') { unexpected.push(tab); return; }
      const reply = await page.evaluate(script);
      // The WebView runs the script and loses the callback during teardown.
      if (script.includes('"release":true')) return detached.promise;
      return reply;
    },
    async request({ tabId, bounds }) { layout.push([tabId, bounds?.height ?? null]); },
  }, native.playback, {
    signal: owner.signal,
    visible(active) { visibility.push(active); },
    async open(movie, signal, _failed, _track, site) {
      decoder = signal;
      opened.push([site.tabId, site.url, movie.url, movie.startPaused]);
      return {
        state: () => ({ duration: 40, time: 0, paused: true }),
        levels: { async update() { updating.resolve(); await finish.promise; } },
        async play() { actions.push('play'); },
        async seek() { actions.push('seek'); },
        async destroy() { actions.push('destroy'); },
      };
    },
  });
  t.after(async () => { owner.abort(); finish.resolve(); stale.resolve(); detached.resolve(); await present(); });
  await present('stalled');
  await present('movie');
  await updating.promise;
  stale.resolve(delayedOffer);
  assert.equal(await page.locator('html[data-mm-inline]').count(), 1);
  const switching = present('next');
  owner.abort();
  let returned = false;
  const closing = present().then(() => { returned = true; });
  await Promise.resolve();
  assert.equal(returned, false);
  assert.ok(decoder.aborted);
  finish.resolve();
  await Promise.all([switching, closing]);
  // Neither a late menu reveal nor a completed switch can resurrect the owner.
  await present('movie');
  assert.deepEqual(opened, [['movie', watch, 'https://media.bilivideo.com/42/audio', true]]);
  assert.deepEqual(actions, ['destroy']);
  assert.deepEqual(layout, [['movie', 360], ['movie', null]]);
  assert.deepEqual(visibility.slice(-2), [true, false]);
  assert.deepEqual(unexpected, []);
  await page.locator('html[data-mm-inline]').waitFor({ state: 'detached' });
  assert.ok(await page.locator('video').evaluate(node => !Object.hasOwn(node, 'play') && !node.hasAttribute('data-mm-inline-video')));
});

test('a native video handoff reserves the matching stream before the first frame and keeps page controls usable', async t => {
  const { page, binding, id } = await inlinePage(t);
  await page.waitForFunction(({ binding, id }) => {
    const response = window[binding]({ id, take: true });
    return response && JSON.parse(response).bounds?.height === 360;
  }, { binding, id });
  const target = page.locator('video');
  await target.evaluate(node => node.play());
  assert.ok(await target.evaluate(node => node.paused && node.readyState === 0 && node.hasAttribute('data-mm-inline-video')));
  const comment = page.getByLabel('Comment');
  await comment.pressSequentially('f i');
  assert.equal(await comment.inputValue(), 'f i');
  assert.equal(await page.locator('[data-mm-osd]').count(), 1);
  await page.locator('[data-mm-osd] .surface').click({ button: 'right', position: { x: 120, y: 120 } });
  await page.locator('[data-mm-osd] .playback-context').waitFor();
  await page.keyboard.press('Escape');
  await page.locator('[data-mm-osd] .playback-context').waitFor({ state: 'detached' });
  await page.locator('[data-mm-osd] .theater').click();
  await page.getByText('Navigation', { exact: true }).waitFor({ state: 'hidden' });
  await comment.waitFor({ state: 'hidden' });
  await page.keyboard.press('Escape');
  await comment.waitFor();
  await page.getByText('Navigation', { exact: true }).waitFor();
  // Fullscreen is a separate top layer. The page must not bleed through
  // the transparent WebView, even while the native player is being resized.
  const fullscreen = page.locator('[data-mm-osd] button[aria-keyshortcuts="F"]');
  await fullscreen.click();
  await page.waitForFunction(() => document.fullscreenElement?.hasAttribute('data-mm-inline-player'));
  await page.getByText('Navigation', { exact: true }).waitFor({ state: 'hidden' });
  await comment.waitFor({ state: 'hidden' });
  const placement = () => page.evaluate(({ binding, id }) => JSON.parse(window[binding]({ id, state: {} })).bounds, { binding, id });
  assert.deepEqual(await placement(), { x: 0, y: 0, width: 900, height: 640, viewport: 900 });
  // Chromium rejects Browser.setWindowBounds on a fullscreen window. Resize
  // the viewport itself without taking the player out of the top layer.
  const session = await page.context().newCDPSession(page);
  await session.send('Emulation.setDeviceMetricsOverride', {
    width: 1152, height: 720, deviceScaleFactor: 1, mobile: false,
  });
  assert.ok(await page.evaluate(() => document.fullscreenElement?.hasAttribute('data-mm-inline-player')));
  assert.deepEqual(await placement(), { x: 0, y: 0, width: 1152, height: 720, viewport: 1152 });
  await fullscreen.click();
  await page.waitForFunction(() => !document.fullscreenElement);
  await comment.waitFor();
  await page.getByText('Navigation', { exact: true }).waitFor();
  assert.equal((await placement()).height, 360);
  assert.equal(await comment.inputValue(), 'f i');
  await page.evaluate(({ binding, id }) => window[binding]({ id, release: true, failed: true, resume: false }), { binding, id });
  assert.ok(await target.evaluate(node => !Object.hasOwn(node, 'play') && !node.hasAttribute('data-mm-inline-video')));
  assert.equal(await page.locator('html[data-mm-inline]').count(), 0);
  assert.equal(await page.evaluate(binding => window[binding](null), binding), undefined);
});

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' localizes site controls without modifying the page language or exposing a host binding', async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage();
    const localized = await compileViewportPolicy(program.manifest.webMatches,
      async path => program.pageAssets.get(path).source, undefined, 'de-DE', sitePlayerSource);
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><html lang="fr"><body>' + video + '</body></html>' }));
    await page.addInitScript({ content: localized.initialization });
    await page.goto(watch);
    await page.locator(button).waitFor();
    assert.equal(await page.locator(button).textContent(), 'Kinomodus');
    assert.equal(await page.locator('html').getAttribute('lang'), 'fr');
    assert.equal(await page.evaluate(() => 'pluginLocale' in window), false);
    assert.equal(await page.evaluate(() => 'pluginPlayerMessages' in window), false);
    assert.equal(await page.evaluate(() => 'pluginPlayer' in window || 'CorePlayer' in window), false);
  });

  test(engine.name() + ' keeps the original player and limits styling to matching top-level documents', { timeout: 45000 }, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 850, height: 490 } });
    page.setDefaultTimeout(5000);
    const errors = [], requests = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = route.request().url();
      requests.push(url);
      const body = url === watch ? '<main></main><iframe src="/video/av456/"></iframe>' : video;
      return route.fulfill({ contentType: 'text/html', body: '<!doctype html><body>' + body + '</body>' });
    });
    await page.addInitScript({ content: policy.initialization });
    await page.goto(watch);
    assert.equal(await page.locator(button).count(), 0);
    assert.equal(await page.frameLocator('iframe').locator(button).count(), 0);
    await page.evaluate(html => {
      document.querySelector('main').insertAdjacentHTML('beforeend', html);
      window.original = document.querySelector('video');
    }, video);
    const toggle = page.locator(button);
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    const target = page.locator('.bpx-player-container');
    assert.equal(await target.evaluate(node => getComputedStyle(node).position), 'static');
    await toggle.click();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await target.boundingBox(), { x: 0, y: 0, width: 850, height: 490 });
    await page.keyboard.press('Escape');
    assert.equal(await target.evaluate(node => getComputedStyle(node).position), 'static');
    await toggle.click();
    assert.equal(await target.evaluate(node => getComputedStyle(node).position), 'fixed');
    await page.evaluate(() => history.pushState(null, '', '/history'));
    await toggle.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => document.documentElement.hasAttribute('data-mm-theater-page')), false);
    await page.evaluate(() => history.replaceState(null, '', '/bangumi/play/ep1'));
    await toggle.waitFor();
    assert.equal(await toggle.getAttribute('aria-pressed'), 'false');
    assert.ok(await page.evaluate(() => window.original === document.querySelector('video')));
    assert.deepEqual(requests.filter(url => !url.endsWith('favicon.ico')), [watch, 'https://www.bilibili.com/video/av456/']);
    for (const url of ['https://passport.bilibili.com/video/av1/', 'https://notbilibili.com/video/av1/',
      'https://www.bilibili.com:8443/video/av1/', 'http://www.bilibili.com/video/av1/']) {
      await page.goto(url);
      assert.equal(await page.locator(button + ', style').count(), 0);
    }
    assert.deepEqual(errors, []);
  });
}

for (const engine of [chromium, webkit]) {
  test(engine.name() + ' keeps the hybrid feed touch sized and restores the page on watch routes', async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 390, height: 800 } });
    const main = '<main class="feed-card-list"><a href="bilibili://video/123?p=4" class="feed-card">Video</a>' +
      '<a class="feed-card" href="bilibili://unknown/2">Community</a></main>';
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
      body: '<!doctype html><meta name="viewport" content="width=1000"><div class="open-app">Banner</div>' + main }));
    await page.addInitScript({ content: policy.program('hybrid-watch') });
    await page.goto('https://www.bilibili.com/');
    const link = page.locator('.feed-card').first();
    await page.waitForFunction(() => document.querySelector('.feed-card')?.href.startsWith('https:'));
    assert.equal(await link.getAttribute('href'), 'https://www.bilibili.com/video/av123/?p=4');
    assert.equal(await page.locator('.feed-card').last().getAttribute('href'), 'bilibili://unknown/2');
    assert.equal(await page.locator('.open-app').isVisible(), false);
    assert.equal((await link.boundingBox()).width, (await page.locator('main').boundingBox()).width - 28);
    await page.setViewportSize({ width: 560, height: 800 });
    assert.equal((await link.boundingBox()).y, (await page.locator('.feed-card').last().boundingBox()).y);
    await page.evaluate(() => history.pushState({}, '', '/video/av123/'));
    await page.waitForFunction(() => !document.documentElement.hasAttribute('data-mm-browse'));
    assert.equal(await link.getAttribute('href'), 'bilibili://video/123?p=4');
    assert.equal(await page.locator('meta[name=viewport]').getAttribute('content'), 'width=1000');
    assert.equal(await page.locator('.open-app').isVisible(), true);
  });
}
