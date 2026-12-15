import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { chromium, webkit } from 'playwright';
import { compileViewportPolicy } from '../../packages/host-core/src/web-viewport.ts';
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
