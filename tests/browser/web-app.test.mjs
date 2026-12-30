import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { checkKeyboardAccess, keyboardInset } from './keyboard.mjs';
import { viewportMedia } from '../../apps/web/src/viewport-media.ts';
import { enginePath } from '../../apps/web/engine-assets.mjs';
import chinese from '../../packages/i18n/src/zh-CN/home.json' with { type: 'json' };
import arabic from '../../packages/i18n/src/ar-EG/home.json' with { type: 'json' };
import arabicPlayer from '../../packages/i18n/src/ar-EG/player.json' with { type: 'json' };
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';
import { dvdPalette, presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';
import { aribProgram, closedCaptionProgram, teletextProgram } from '../subtitles/transport-fixture.mjs';
import { attachController, chooseTrack, outputTone, openPanel, closePanel, toggleStats } from './playback-controls.mjs';

test('changes interface language offline, mirrors the live settings panel and restores the selection', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  await page.locator('.mm-start-hub').getByRole('button', { name: 'Settings', exact: true }).click();
  await page.locator('.mm-settings-tab').filter({ hasText: 'Language and region' }).click();
  const picker = page.locator('.mm-i18n-dimension .choice-trigger').first();
  await picker.waitFor();
  await page.context().setOffline(true);
  for (const [tag, dir, labels] of [['zh-CN', 'ltr', chinese], ['ar-EG', 'rtl', arabic]]) {
    await picker.click();
    await page.getByRole('option').filter({ hasText: tag }).click();
    await page.locator('html[lang="' + tag + '"][dir="' + dir + '"]').waitFor();
    await page.locator('.mm-settings-tab').filter({ hasText: labels.languageAndRegion }).waitFor();
    assert.equal(await picker.evaluate(node => getComputedStyle(node).direction), dir);
    assert.equal(await page.locator('html').getAttribute('data-cjk'), 'zh-CN');
    assert.match(await page.locator('html').evaluate(node => getComputedStyle(node).fontFamily), /PingFang SC/);
  }
  await page.locator('.mm-i18n-dimension .choice-trigger').last().click();
  await page.getByRole('option').filter({ hasText: arabic.cjkJp }).click();
  await page.locator('html[lang="ar-EG"][dir="rtl"][data-cjk="ja-JP"]').waitFor();
  assert.match(await page.locator('html').evaluate(node => getComputedStyle(node).fontFamily), /Hiragino Sans/);
  await page.reload();
  await page.locator('html[lang="ar-EG"][dir="rtl"] .mm-start-hub h1').filter({ hasText: arabic.welcome }).waitFor();
  assert.match(await page.locator('.mm-start-hub h1').evaluate(node => getComputedStyle(node).fontFamily), /Hiragino Sans/);
});

test('gamepad wakes before activation, previews mirrored seeks, and keeps focus inside the player drawer', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.addInitScript(attachController);
  await page.addInitScript(() => {
    const state = { title: 'Focus.mp4', time: 12, duration: 96, paused: false, ended: false };
    window.seeks = [];
    window.pauseChanges = [];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'set_paused') { window.pauseChanges.push(args.paused); state.paused = args.paused; }
      else if (name === 'seek') window.seeks.push(args.seconds);
      else if (name !== 'playback_status') throw Error('Unexpected native command ' + name);
      // Native IPC serializes each response. Never mutate the last React state snapshot.
      return { ...state };
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const press = key => page.evaluate(key => window.pressPad(key), key);
  const focused = selector => page.waitForFunction(selector => document.activeElement?.matches(selector), selector);
  await page.locator('.native-stage.inactive').waitFor();
  await press(0);
  await focused('.transport-play');
  assert.equal(await page.locator('.native-stage .player-strip > .osd-title').count(), 1);
  assert.equal(await page.locator('.native-stage .controls').count(), 1);
  assert.equal(await page.locator('.native-stage .controls > .timeline-row:has(> .time) + .transport-row').count(), 1);
  assert.equal(await page.locator('.native-stage .transport-play').count(), 1);
  assert.equal(await page.locator('.native-stage .transport-skip').count(), 2);
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.pauseChanges), []);
  await press(0);
  assert.deepEqual(await page.evaluate(() => window.pauseChanges), [true]);
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
  await press([0, -0.9]);
  await focused('.timeline-scrubber input');
  await press(13);
  await focused('.transport-play');
  await press(12);
  await focused('.timeline-scrubber input');
  const value = () => page.getByRole('slider', { name: 'Seek' }).inputValue();
  await press(15);
  assert.equal(await value(), '17');
  await press(14);
  assert.equal(await value(), '12');
  await press(1);
  assert.equal(await value(), '12');
  assert.deepEqual(await page.evaluate(() => window.seeks), []);
  await page.evaluate(() => { document.documentElement.dir = 'rtl'; });
  await press(14);
  await press(0);
  assert.deepEqual(await page.evaluate(() => window.seeks), [17]);
  await press(12);
  await focused('[data-panel=settings]');
  await press(0);
  await page.locator('[data-player-drawer=open]').waitFor();
  for (const key of [13, 14, 12, 15]) {
    await press(key);
    assert.ok(await page.evaluate(() => !!document.activeElement?.closest('[data-player-drawer=open]')));
  }
  await press(1);
  await focused('[data-panel=settings]');
  await page.keyboard.press('Tab');
  assert.equal(await page.locator('html[data-gamepad]').count(), 0);
});

test('phone settings center over the start screen and dismiss only the active menu on Back', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 354, height: 740 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const start = page.locator('.mm-start-hub');
  const opener = start.getByRole('button', { name: 'Settings', exact: true });
  await opener.waitFor();
  await opener.tap();
  const settings = page.locator('.mm-settings-modal');
  const phone = await settings.boundingBox();
  assert.ok(phone.x > 0 && phone.y > 0 && Math.abs(phone.x * 2 + phone.width - 354) < 1 && Math.abs(phone.y * 2 + phone.height - 740) < 1);
  await settings.locator('.mm-brand-capsule').waitFor();
  assert.equal(await settings.getByRole('button', { name: 'Close', exact: true }).count(), 0);
  const back = settings.getByRole('button', { name: 'Back', exact: true });
  await back.tap();
  await settings.waitFor({ state: 'detached' });
  await opener.tap();
  const switches = settings.getByRole('switch');
  await switches.nth(1).waitFor();
  const first = await switches.first().boundingBox(), second = await switches.nth(1).boundingBox();
  assert.ok(first.height >= 44 && second.y - first.y <= 48);
  const track = await switches.first().locator('.switch-track').boundingBox();
  assert.ok(track.width <= 38 && track.height <= 22);
  const add = settings.getByRole('button', { name: 'Add source', exact: true });
  assert.ok(await add.evaluate(button => {
    const style = getComputedStyle(button);
    const [rx, ry] = style.borderTopLeftRadius.split(' ').map(parseFloat);
    const edge = parseFloat(style.borderBlockStartWidth);
    return button.offsetHeight >= 44 && button.offsetHeight - 2 * edge === 36 && rx === ry - edge &&
      style.backgroundClip === 'padding-box' && parseFloat(style.paddingInlineStart) >= parseFloat(style.fontSize);
  }));
  const checkChevron = async (trigger, expanded) => {
    assert.equal(await trigger.getAttribute('aria-expanded'), String(expanded));
    assert.ok(await trigger.evaluate(node => {
      const arrow = node.querySelector('svg:last-child');
      return getComputedStyle(arrow).transform === 'none' && getComputedStyle(arrow.parentElement).transform === 'none';
    }));
  };
  const checkDropdown = async (trigger, anchor = trigger) => {
    await checkChevron(trigger, false);
    await trigger.tap();
    const panel = settings.locator('.anchored-popover');
    assert.equal(await panel.getAttribute('data-side'), 'below');
    const box = await anchor.boundingBox();
    assert.ok(Math.abs((await panel.boundingBox()).y - box.y - box.height - 8) <= 1);
    await checkChevron(trigger, true);
  };
  const scope = settings.locator('.mm-brand-capsule-peer');
  await checkDropdown(scope, settings.locator('.mm-brand-capsule'));
  await page.goBack();
  await settings.locator('.mm-scope-menu').waitFor({ state: 'hidden' });
  await checkChevron(scope, false);
  const section = settings.locator('.mm-settings-section');
  await page.setViewportSize({ width: 320, height: 740 });
  const backAt = await back.boundingBox();
  await checkDropdown(section);
  await settings.getByRole('button', { name: 'Display and playback' }).tap();
  assert.ok(await section.locator('span').evaluate(node => node.scrollWidth <= node.clientWidth &&
    node.getBoundingClientRect().top >= document.querySelector('.mm-settings-bar').getBoundingClientRect().bottom));
  assert.deepEqual(await back.boundingBox(), backAt);
  await page.setViewportSize({ width: 354, height: 740 });
  await section.tap();
  const menu = settings.locator('.mm-settings-sidebar');
  assert.equal(await menu.getByRole('button').count(), 4);
  assert.ok(await menu.locator('[aria-current=page]').evaluate(node => node.matches(':focus')));
  await menu.getByRole('button', { name: 'Language and region' }).tap();
  const body = settings.locator('.mm-settings-body');
  await body.locator('.choice-trigger').first().waitFor();
  assert.ok(await body.evaluate(node => node.scrollWidth <= node.clientWidth && !node.scrollTop));
  assert.equal(await body.locator('.mm-settings-note:visible').count(), 0);
  assert.ok(await body.locator('.mm-i18n-dimension').evaluateAll(groups =>
    groups.length === 3 && groups.every(row => getComputedStyle(row).borderTopWidth === '0px')));
  assert.ok(await body.locator('.mm-i18n-dimension .choice-menu').evaluateAll(rows =>
    rows.length > 0 && rows.every(row => {
      const value = row.querySelector('.choice-trigger span');
      return row.scrollWidth <= row.clientWidth && value.scrollWidth <= value.clientWidth + 1 &&
        value.scrollHeight <= value.clientHeight + 1 && row.getBoundingClientRect().height >= 44;
    })), 'A narrow settings panel must show the entire selected value');
  const language = await body.locator('.mm-i18n-dimension .choice-menu').first().boundingBox();
  await page.touchscreen.tap(language.x + 18, language.y + language.height / 2);
  await page.getByRole('listbox').waitFor();
  const languageButton = body.locator('.mm-i18n-dimension .choice-trigger').first();
  await checkChevron(languageButton, true);
  await page.keyboard.press('Escape');
  await checkChevron(languageButton, false);
  await section.tap();
  await menu.getByRole('button', { name: 'Network and quality' }).tap();
  await page.getByRole('dialog', { name: 'Settings', exact: true }).getByRole('button', { name: 'Network and quality', exact: true }).waitFor();
  const quality = body.locator('.mm-settings-subcard');
  await quality.nth(1).waitFor();
  assert.deepEqual(await quality.locator('.choice-menu > span:visible:not(.sr-only)').allTextContents(), ['Videos', 'Music', 'Videos', 'Music']);
  await quality.getByRole('button', { name: 'Video on cellular or metered networks Source default', exact: true }).tap();
  await page.getByRole('listbox', { name: 'Video on cellular or metered networks' }).waitFor();
  await page.keyboard.press('Escape');
  await section.tap();
  await menu.getByRole('button', { name: 'Language and region' }).tap();
  await section.tap();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'hidden' });
  assert.ok(await section.evaluate(node => node === document.activeElement));
  await section.tap();
  await page.setViewportSize({ width: 980, height: 600 });
  await settings.locator('.anchored-popover').waitFor({ state: 'detached' });
  await menu.locator('[aria-current=page]').filter({ hasText: 'Language and region' }).waitFor();
  const bounds = await settings.boundingBox();
  assert.ok(bounds.x > 0 && bounds.y > 0 && bounds.width < 980 && bounds.height < 600);
  await menu.getByRole('button', { name: 'Display and playback' }).click();
  const appearance = settings.getByRole('radiogroup', { name: 'Appearance' });
  const light = appearance.getByRole('radio', { name: 'Light' });
  const dark = appearance.getByRole('radio', { name: 'Dark' });
  assert.equal(await dark.isChecked(), true);
  const automatic = settings.getByRole('switch', { name: 'Start playback in fullscreen' });
  assert.equal(await automatic.getAttribute('aria-checked'), 'false');
  await automatic.click();
  const motion = settings.getByRole('button', { name: /^Reduce motion / });
  const expectReduced = expected => page.waitForFunction(value =>
    document.documentElement.hasAttribute('data-reduced-motion') === value &&
    (getComputedStyle(document.documentElement).getPropertyValue('--mm-motion-card').trim() === '80ms linear') === value, expected);
  const setMotion = async name => {
    await motion.click();
    await page.getByRole('option', { name, exact: true }).click();
  };
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expectReduced(true);
  await setMotion('Off');
  await expectReduced(false);
  assert.ok(await page.evaluate(() => matchMedia('(prefers-reduced-motion: reduce)').matches));
  await light.check();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'light');
  await back.click();
  await settings.waitFor({ state: 'detached' });
  await opener.waitFor();
  const palette = () => page.evaluate(() => {
    const style = getComputedStyle(document.documentElement);
    return [style.colorScheme, style.getPropertyValue('--mm-btn-primary-bg').trim().toLowerCase(),
      document.querySelector('meta[name=theme-color]').content.toLowerCase()];
  });
  assert.deepEqual(await palette(), ['light', '#1d1d1f', '#f5f5f7']);
  await page.reload();
  await opener.click();
  await menu.getByRole('button', { name: 'Display and playback' }).click();
  await appearance.getByRole('radio', { name: 'Light', checked: true }).waitFor();
  assert.equal(await automatic.getAttribute('aria-checked'), 'true');
  assert.match(await motion.innerText(), /Off/);
  await expectReduced(false);
  await page.emulateMedia({ reducedMotion: 'no-preference' });
  await setMotion('On');
  await expectReduced(true);
  await setMotion('Follow system');
  await expectReduced(false);
  assert.deepEqual(await palette(), ['light', '#1d1d1f', '#f5f5f7']);
  await light.press('ArrowLeft');
  await appearance.getByRole('radio', { name: 'Dark', checked: true }).waitFor();
  await page.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
  assert.deepEqual(await palette(), ['dark', '#ffffff', '#0a0a0a']);
});

test('the start bar keeps page width stable when menus lock a classic scrollbar', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1250, height: 800 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const start = page.locator('.mm-start-hub');
  await start.waitFor();
  await start.locator('.home-skeleton').waitFor({ state: 'hidden' });
  const layout = () => start.evaluate(node => [document.body.clientWidth, node.getBoundingClientRect().x,
    node.querySelector('.mm-start-actions').getBoundingClientRect().right]);
  for (const long of [false, true]) {
    if (long) await page.addStyleTag({ content: 'body { min-height: 180vh }' });
    const initial = await layout();
    if (long) assert.ok(initial[0] < 1250);
    else assert.equal(initial[0], 1250);
    for (const opener of [page.locator('.mm-brand-capsule-peer:visible'),
      start.getByRole('button', { name: 'Settings', exact: true }), start.getByRole('button', { name: 'Media library' })]) {
      await opener.click();
      await page.locator('dialog[open]').first().waitFor();
      assert.deepEqual(await layout(), initial);
      await page.keyboard.press('Escape');
      await page.locator('dialog[open]').first().waitFor({ state: 'detached' });
      assert.deepEqual(await layout(), initial);
    }
  }
});

test('compact sign-in keeps long plugin names beside aligned, independent switches', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'de-DE', hasTouch: true, viewport: { width: 274, height: 488 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const plugins = page.getByRole('button', { name: 'Plugins', exact: true });
  const manager = page.getByRole('region', { name: 'Installierte Plugins', exact: true });
  const toggle = manager.getByRole('switch', { name: 'TMDB', exact: true });
  const settings = manager.getByRole('button', { name: 'TMDB · Einstellungen', exact: true });
  for (const wizard of [false, true]) {
    if (wizard) {
      await page.locator('.mm-connect-hero-card').tap();
      const dialog = page.getByRole('dialog', { name: 'Quelle hinzufügen' });
      await dialog.getByRole('button', { name: 'Anmelden', exact: true }).waitFor();
      assert.ok(await dialog.evaluate(node => {
        const title = node.querySelector('h2'), body = node.querySelector('.connection-body').getBoundingClientRect();
        const submit = node.querySelector('.login-actions .primary').getBoundingClientRect();
        const pill = node.querySelector('.server-detection').getBoundingClientRect();
        return title.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(title).lineHeight) * 2) &&
          pill.bottom < node.querySelector('.server-address input').getBoundingClientRect().top && submit.bottom <= body.bottom;
      }));
    }
    await plugins.tap();
    await settings.waitFor();
    assert.ok(await manager.evaluate(node => {
      const button = node.querySelector('.catalog-settings'), toggle = node.querySelector('.catalog-plugin [role=switch]');
      const edges = [...node.querySelectorAll('.switch-track')].map(e => e.getBoundingClientRect().right);
      return button.offsetHeight >= 44 && button.scrollWidth <= button.clientWidth &&
        button.querySelector('bdi').offsetHeight <= 30 && toggle.offsetWidth >= 44 && toggle.offsetHeight >= 44 &&
        button.getBoundingClientRect().right < toggle.getBoundingClientRect().left &&
        Math.max(...edges) - Math.min(...edges) <= 1;
    }));
    await settings.press('Enter');
    await page.getByRole('dialog', { name: /TMDB/ }).waitFor();
    await page.keyboard.press('Escape');
    await settings.and(page.locator(':focus')).waitFor();
    assert.equal(await toggle.getAttribute('aria-checked'), 'true');
    await page.keyboard.press('Escape');
    await manager.waitFor({ state: 'hidden' });
  }
});

test('the start bar keeps the source control still and reopens real local files from the correct shelf', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const start = page.locator('.mm-start-hub');
  const brand = page.locator('.mm-topbar:visible .mm-brand-capsule');
  await start.getByRole('button', { name: 'Media library' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Open stream URL' }).count(), 1);
  assert.equal(await start.getByRole('button', { name: 'Local playback' }).count(), 0);
  assert.equal(await start.getByRole('region', { name: 'Local media' }).getByRole('button').count(), 3);
  assert.equal(await start.locator('.local-shelf').count(), 0);
  for (const width of [320, 354, 820, 1280]) {
    await page.setViewportSize({ width, height: 760 });
    const box = await brand.boundingBox();
    assert.deepEqual(box, { x: width < 640 ? 12 : 20, y: 7, width: width < 640 ? 139 : 171, height: 34 });
    assert.ok(await start.locator('.mm-bento-title').evaluateAll(nodes =>
      nodes.every(node => node.scrollWidth <= node.clientWidth && node.scrollHeight <= node.clientHeight)));
    if (width <= 354) {
      const actions = await start.locator('.mm-local-hub-actions button').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect()));
      assert.equal(actions.length, 3);
      assert.ok(actions.every(box => box.height >= 44 && box.right <= width));
      const icons = await start.locator('.mm-local-hub-actions button svg').evaluateAll(nodes =>
        nodes.map(node => node.getBoundingClientRect()));
      assert.equal(icons.length, actions.length);
      assert.ok(icons.every(icon => icon.width >= 15));
      const tile = start.getByRole('button', { name: 'Media library' });
      const connectBox = await tile.boundingBox();
      const localBox = await start.locator('.mm-local-hub-card').boundingBox();
      assert.equal(actions[0].y, actions[1].y);
      assert.equal(actions[2].x, actions[0].x);
      assert.equal(actions[2].width, localBox.width);
      assert.ok(actions.every(box => box.x >= localBox.x && box.right <= localBox.x + localBox.width));
      assert.ok(connectBox.height >= 64);
      assert.ok(connectBox.y + connectBox.height <= localBox.y);
      assert.equal((await tile.locator('.tile-icon-box').boundingBox()).height, 40);
    }
    await start.getByRole('button', { name: 'Media library' }).click();
    await page.locator('.mm-connect-wizard').waitFor();
    assert.deepEqual(await brand.boundingBox(), box);
    assert.equal(await page.locator('.mm-connect-wizard').getByRole('button', { name: 'Home', exact: true }).count(), 0);
    await page.locator('.mm-connect-wizard').getByRole('button', { name: 'Back', exact: true }).click();
    await page.locator('.mm-connect-wizard').waitFor({ state: 'detached' });
    await start.waitFor();
    assert.deepEqual(await brand.boundingBox(), box);
  }
  await page.getByLabel('Media files').setInputFiles(['First.mp4', 'Second.mp4', 'Third.mp4', 'Fourth.mp4', 'Fifth.mp4']
    .map(name => ({ name, mimeType: 'video/mp4', buffer: Buffer.from('unsupported') })));
  await page.locator('.top:visible .mm-brand-capsule-home').click();
  const shelf = start.locator('.local-shelf');
  await shelf.getByRole('button', { name: /Second.mp4/ }).waitFor();
  assert.equal(await shelf.locator('.card-link').count(), 5);
  const next = shelf.locator('.rail-paddle').last();
  await next.click();
  await next.waitFor({ state: 'hidden' });
  await shelf.getByRole('button', { name: /Fifth.mp4/ }).click();
  await page.locator('.osd-title h1').filter({ hasText: 'Fifth.mp4' }).waitFor();
});

test('local file controls stay on one row with distinct touch targets in both directions', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.locator('.mm-start-hub').waitFor();
  await page.getByLabel('Media files').setInputFiles({ name: 'Local.mp4', mimeType: 'video/mp4', buffer: Buffer.from('local') });
  const bar = page.locator('.top .file-actions');
  await bar.getByRole('button', { name: 'Open files' }).waitFor();
  assert.deepEqual(await bar.locator('button').evaluateAll(nodes => nodes.map(node => node.ariaLabel)),
    ['Open stream URL', 'Media library', 'Open folder', 'Open files']);
  assert.ok(await page.locator('.now > .stage').evaluate(stage => {
    // Measure the first narrow layout before ResizeObserver can reclassify the picture.
    const strip = stage.querySelector('.player-strip'), width = stage.style.width;
    stage.style.width = '274px';
    const fits = strip.scrollWidth === strip.clientWidth;
    stage.style.width = width;
    return fits;
  }), 'The initial title fits alongside settings while the window shrinks');
  for (const [width, dir] of [[274, 'ltr'], [274, 'rtl'], [320, 'ltr'], [354, 'rtl'], [640, 'ltr'], [1024, 'rtl'], [1280, 'ltr']]) {
    await page.setViewportSize({ width, height: 720 });
    await page.evaluate(dir => {
      document.documentElement.dir = dir;
      document.documentElement.style.fontSize = '200%';
    }, dir);
    const result = await bar.evaluate(actions => {
      const top = actions.closest('header'), brand = top.querySelector('.mm-brand-capsule').getBoundingClientRect();
      const touches = Array.from(actions.children).every(button => {
        const rect = button.getBoundingClientRect(), x = rect.x + rect.width / 2, y = rect.y + rect.height / 2;
        return (rect.left >= brand.right || rect.right <= brand.left) &&
          [[0, 0], [21, 0], [-21, 0], [0, -21], [0, 21]].every(([dx, dy]) =>
            document.elementFromPoint(x + dx, y + dy)?.closest('button') === button);
      });
      const peer = top.querySelector('.mm-brand-capsule-peer'), label = peer.querySelector('bdi');
      return { height: top.offsetHeight, fits: top.scrollWidth <= top.clientWidth && label.scrollWidth <= label.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth,
        touches, label: label.clientWidth ? label.innerText : '', description: peer.getAttribute('aria-description') };
    });
    assert.deepEqual(result, { height: 48, fits: true, touches: true,
      label: width < 300 ? '' : width < 640 ? 'Files' : 'Local media', description: 'Local media' }, width + ' ' + dir);
  }
  await page.setViewportSize({ width: 1440, height: 670 });
  assert.ok(await page.locator('.now > .stage').evaluate(stage => {
    const box = stage.getBoundingClientRect();
    return box.bottom <= innerHeight && Math.abs(box.left + box.right - innerWidth) < 2;
  }));
  await bar.getByRole('button', { name: 'Open stream URL' }).click();
  await page.getByLabel('HTTP or HTTPS stream URL').waitFor();
});

test('mixed local selections keep the player first and return to the visible book across columns', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 320, height: 568 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const buffer = await readFile(new URL('./fixtures/password-protected.pdf', import.meta.url));
  const books = Array.from({ length: 5 }, (_, i) => ({
    name: 'Field notes from the coast ' + (i + 1) + '.pdf', mimeType: 'application/pdf', buffer,
  }));
  const choose = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Choose files' }).click();
  await (await choose).setFiles([...books, { name: 'Local.mp4', mimeType: 'video/mp4', buffer: Buffer.from('local') }]);
  const stage = page.locator('.now > .stage');
  const files = page.locator('.content .local-shelf .media-file-open');
  await files.first().waitFor();
  assert.equal(await files.count(), books.length);
  const player = await stage.boundingBox(), first = await files.first().boundingBox();
  assert.ok(player.y + player.height <= first.y && first.y + first.height <= 568);
  await files.first().focus();
  await page.keyboard.press('ArrowDown');
  await files.nth(1).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('ArrowRight');
  await files.last().and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await page.getByLabel('PDF password', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await files.last().and(page.locator(':focus')).waitFor();
  assert.ok(await files.last().evaluate(node => {
    const box = node.getBoundingClientRect();
    return box.left >= 0 && box.right <= innerWidth && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }));
});

test('a failed local file leaves its queue and recovery actions in reach', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 568, height: 260 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const movie = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=green:s=160x90:r=8:d=8',
    '-an', '-c:v', 'libvpx', '-threads', '1', '-f', 'webm', '-']);
  await page.getByLabel('Media files').setInputFiles([
    { name: 'Broken.mkv', mimeType: 'video/x-matroska', buffer: Buffer.from('not a movie') },
    { name: 'Harbour.webm', mimeType: 'video/webm', buffer: movie },
  ]);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('alert').filter({ hasText: 'The decoder could not play this file.' }).waitFor();
  const queue = page.getByRole('button', { name: 'Play queue', exact: true });
  for (const action of [queue, page.getByRole('button', { name: 'Retry' })]) {
    assert.ok(await action.evaluate(node => {
      const box = node.getBoundingClientRect();
      return box.bottom <= innerHeight && node.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }));
  }
  await queue.click();
  await page.getByRole('button', { name: 'Harbour.webm' }).click();
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 0);
  assert.equal(await page.locator('.mm-player-error-card').count(), 0);
  for (const [width, height] of [[568, 260], [274, 420]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const stage = document.querySelector('.now > .stage'), controls = stage?.querySelector('.controls');
      return stage?.clientWidth === innerWidth && document.documentElement.scrollHeight <= innerHeight &&
        controls?.getBoundingClientRect().bottom <= innerHeight;
    });
  }
});

test('walks dropped directories across batches and preserves the queue after rejected selections', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.locator('.mm-start-hub').waitFor();
  await page.evaluate(() => {
    const entry = name => ({ isFile: true, name, file: read => read(new File(['fixture'], name)) });
    const folder = (name, ...pages) => ({ name, isDirectory: true, createReader() {
      return { readEntries(receive, reject) {
        const batch = pages.shift() ?? [];
        if (batch === 'block') window.finishDrop = () => receive([entry('Interrupted.mkv')]);
        else if (batch === 'error') reject(Error('Unavailable folder'));
        else receive(batch);
      } };
    } });
    window.dropFixtures = (...entries) => {
      const event = new Event('drop', { bubbles: true, cancelable: true });
      Object.defineProperty(event, 'dataTransfer', { value: { files: [],
        items: entries.map(value => ({ kind: 'file', webkitGetAsEntry: () => value })) } });
      document.querySelector('.app').dispatchEvent(event);
    };
    window.folderFixture = folder;
    window.dropFixtures(folder('Films', [entry('Movie.mkv')], [entry('Movie.en.mka'), entry('Movie.en.vtt')],
      [folder('Extras', [entry('Movie.srt')])]), folder('Films', [entry('Movie.mp4'), entry('Movie.xml')]));
  });
  await page.getByText('Films/Extras/Movie.srt', { exact: true }).waitFor();
  const verify = async () => {
    await openPanel(page, 'queue');
    const queue = page.getByRole('complementary', { name: 'Play queue' });
    assert.equal(await queue.getByRole('button').count(), 2);
    const first = queue.getByRole('button', { name: 'Movie.mkv' });
    const second = queue.getByRole('button', { name: 'Movie.mp4' });
    assert.equal(await first.getAttribute('title'), 'Films/Movie.mkv');
    assert.equal(await second.getAttribute('title'), 'Films (2)/Movie.mp4');
    assert.deepEqual(await first.locator('small').allTextContents(), ['Films', '+1 Audio tracks', '+1 Subtitles']);
    assert.deepEqual(await second.locator('small').allTextContents(), ['Films (2)', '+1 Comment files']);
    await closePanel(page);
  };
  await verify();
  await page.evaluate(() => window.dropFixtures(window.folderFixture('Empty')));
  await page.getByText('This folder contains no supported media files.').waitFor();
  await page.evaluate(() => window.dropFixtures(window.folderFixture('Locked', 'error')));
  await page.getByText(/Could not read the entire folder/).waitFor();
  await page.evaluate(() => window.dropFixtures(window.folderFixture('Slow', 'block')));
  await page.locator('.file-notice').getByRole('button', { name: 'Cancel' }).click();
  await page.evaluate(() => window.finishDrop());
  await page.getByLabel('Media files').setInputFiles({ name: 'Orphan.en.srt', mimeType: 'text/plain', buffer: Buffer.from('subtitle') });
  await page.getByText('Orphan.en.srt', { exact: true }).waitFor();
  await verify();
});

test('opens local albums, releases object URLs and finds individual photos without connecting a server', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 720 } });
  await page.addInitScript(attachController);
  await page.addInitScript(() => {
    const active = window.photoUrls = new Set();
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob instanceof File && blob.type === 'image/png') active.add(url);
      return url;
    };
    URL.revokeObjectURL = url => { active.delete(url); revoke(url); };
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const choose = page.getByRole('button', { name: 'Choose files' });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
  const formats = (await chooser.element().getAttribute('accept')).split(',');
  for (const type of ['audio/*', '.flac', '.epub', 'video/*', 'image/jpeg', '.srt']) assert.ok(formats.includes(type));
  await chooser.setFiles([]);
  const [pictures] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
  assert.ok(pictures.isMultiple());
  const image = new PNG({ width: 17, height: 11 });
  image.data.fill(255);
  const buffer = PNG.sync.write(image);
  await pictures.setFiles(['Garden.png', 'Harbour.png'].map(name => ({ name, buffer, mimeType: 'image/png' })));
  const album = page.getByRole('dialog', { name: 'Local photos' });
  const visible = name => page.waitForFunction(title => {
    const img = document.querySelector('.photo-scene img');
    return img?.alt === title && img.naturalWidth === 17;
  }, name);
  await album.getByRole('button', { name: 'Garden.png' }).click();
  await visible('Garden.png');
  await page.setViewportSize({ width: 320, height: 568 });
  assert.ok(await page.locator('.photo-lightbox footer').evaluate(el => el.scrollWidth <= el.clientWidth &&
    [...el.querySelectorAll('button')].every(button => button.offsetWidth >= 44 && button.offsetHeight >= 44)));
  const scene = page.locator('.photo-scene');
  const viewer = page.locator('.photo-lightbox');
  await viewer.evaluate(el => {
    el.style.setProperty('--host-left', '19px');
    el.style.setProperty('--host-right', '19px');
  });
  assert.ok(await viewer.locator('footer button').evaluateAll(nodes => nodes.every(node => {
    const box = node.getBoundingClientRect();
    return box.left >= 19 && box.right <= innerWidth - 19 && box.width >= 44 && box.height >= 44;
  })));
  await viewer.evaluate(el => {
    el.style.removeProperty('--host-left');
    el.style.removeProperty('--host-right');
  });
  const photoHeader = await viewer.locator('header').elementHandle();
  await scene.dblclick({ position: { x: 90, y: 240 } });
  await page.locator('.photo-scale', { hasText: '200%' }).waitFor();
  assert.ok(await photoHeader.evaluate(el => el.isConnected), 'Double tap keeps the toolbar mounted');
  await page.keyboard.press('-');
  await page.locator('.photo-scale', { hasText: '100%' }).waitFor();
  await scene.click();
  await viewer.locator('header').waitFor({ state: 'hidden' });
  await scene.click();
  await viewer.locator('header').waitFor();
  const touch = await page.context().newCDPSession(page);
  const pinch = (type, ...xs) => touch.send('Input.dispatchTouchEvent', {
    type, touchPoints: xs.map((x, id) => ({ id, x, y: 284 })),
  });
  await pinch('touchStart', 120, 200);
  await pinch('touchMove', 40, 280);
  await pinch('touchEnd');
  await viewer.getByText('300%', { exact: true }).waitFor();
  await touch.detach();
  await page.keyboard.press('0');
  await viewer.getByText('100%', { exact: true }).waitFor();
  await page.keyboard.press('+');
  await page.locator('.photo-scale', { hasText: '200%' }).waitFor();
  await page.keyboard.press('End');
  await visible('Harbour.png');
  assert.equal(await page.locator('.photo-scale').innerText(), '100%');
  await page.keyboard.press('Home');
  await visible('Garden.png');
  await page.setViewportSize({ width: 360, height: 720 });
  await page.locator('.photo-scene').focus();
  await page.keyboard.press('Space');
  await viewer.locator('header').waitFor({ state: 'hidden' });
  await page.keyboard.press('ArrowRight');
  await visible('Harbour.png');
  await viewer.locator('header').waitFor();
  await page.keyboard.press('ArrowLeft');
  await visible('Garden.png');
  await page.evaluate(() => window.pressPad(15));
  await visible('Harbour.png');
  await page.evaluate(() => window.pressPad(14));
  await visible('Garden.png');
  await page.keyboard.press('ArrowRight');
  await visible('Harbour.png');
  await page.keyboard.press('ArrowLeft');
  await visible('Garden.png');
  await page.evaluate(() => window.pressPad(15));
  await visible('Harbour.png');
  await page.getByRole('button', { name: 'Photo information' }).click();
  await page.getByText('17 × 11', { exact: true }).waitFor();
  const information = page.locator('.photo-lightbox aside');
  await information.getByText('Harbour.png', { exact: true }).waitFor();
  await information.getByText('File size', { exact: true }).waitFor();
  await information.getByText('Modified', { exact: true }).waitFor();
  assert.ok(await page.locator('.photo-lightbox aside').evaluate(node => node.getBoundingClientRect().right > innerWidth / 2));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Harbour.png');
  const photoSearch = album.getByRole('searchbox', { name: 'Search photos' });
  await page.setViewportSize({ width: 667, height: 300 });
  const insideResults = element => {
    const pane = element.closest('.photo-results').getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return box.top >= pane.top && box.bottom <= pane.bottom;
  };
  assert.ok(await album.getByRole('button', { name: 'Harbour.png' }).evaluate(insideResults));
  const searchTop = (await photoSearch.boundingBox()).y;
  assert.ok(searchTop >= 0 && searchTop < 300, 'The search field must stay on screen from the first landscape frame');
  await photoSearch.fill('not in this album');
  const noMatch = album.getByRole('status');
  await noMatch.getByText('No photos or albums found.').waitFor();
  assert.equal((await photoSearch.boundingBox()).y, searchTop);
  const resetPhotos = noMatch.getByRole('button', { name: 'Clear search' });
  assert.ok(await resetPhotos.evaluate(insideResults));
  await resetPhotos.click();
  assert.equal(await photoSearch.inputValue(), '');
  assert.ok(await photoSearch.evaluate(el => document.activeElement === el));
  await page.setViewportSize({ width: 360, height: 720 });
  await photoSearch.fill('garden');
  assert.equal(await album.locator('[data-slide]').count(), 1);
  await page.keyboard.press('Escape');
  assert.equal(await album.locator('[data-slide]').count(), 2);
  await photoSearch.fill('harbour');
  await page.keyboard.press('Enter');
  await album.locator('[data-slide]:focus').getByText('Harbour.png').waitFor();
  await album.getByRole('button', { name: 'Back', exact: true }).click();
  await page.locator('.local-shelf canvas:visible').first().waitFor();
  assert.equal(await page.locator('.local-shelf canvas').first().evaluate(canvas => canvas.width), 17);
  await page.waitForFunction(() => !window.photoUrls.size);
  await page.locator('.mm-start-hub').getByRole('button', { name: 'Search', exact: true }).click();
  await page.getByRole('searchbox', { name: 'Search your library' }).fill('Harbour');
  await page.getByRole('button', { name: /^Media type / }).click();
  await page.getByRole('button', { name: 'Clear all', exact: true }).click();
  await page.getByRole('checkbox', { name: 'Photos', exact: true }).check();
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await page.locator('.local-search-results').getByRole('button', { name: 'Harbour.png' }).waitFor();
  await page.locator('.local-search-results canvas:visible').first().waitFor();
  await page.waitForFunction(() => !window.photoUrls.size);
  await page.getByRole('searchbox', { name: 'Search your library' }).press('Enter');
  await page.locator('.local-search-results button:focus').filter({ hasText: 'Harbour.png' }).waitFor();
  await page.keyboard.press('Enter');
  await visible('Harbour.png');
  assert.equal(await page.evaluate(() => window.photoUrls.size), 1);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !window.photoUrls.size);
  assert.equal(await page.getByRole('searchbox').inputValue(), 'Harbour');
  await page.locator('.local-search-results button:focus').filter({ hasText: 'Harbour.png' }).waitFor();
  const root = await mkdtemp(join(tmpdir(), 'mediamanager-album-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const folder of ['East', 'West']) {
    await mkdir(join(root, folder));
    await writeFile(join(root, folder, 'Sea.png'), buffer);
  }
  await Promise.all(Array.from({ length: 24 }, (_, i) => writeFile(join(root, 'West', 'Coast' + (24 - i) + '.png'), buffer)));
  await page.getByLabel('Media folder').setInputFiles(root);
  const results = album.locator('.photo-results');
  await album.getByRole('button', { name: 'Sea.png East' }).waitFor();
  await album.getByRole('button', { name: 'Sea.png West' }).waitFor();
  await results.evaluate(node => { node.scrollTop = node.scrollHeight; });
  assert.ok(await results.evaluate(node => node.scrollTop > 0));
  await photoSearch.fill('Coast');
  assert.equal(await results.evaluate(node => node.scrollTop), 0);
  assert.deepEqual((await album.locator('.photo-caption').allTextContents()).slice(0, 3), ['Coast1.png', 'Coast2.png', 'Coast3.png']);
  await photoSearch.press('Enter');
  await album.locator('[data-slide]:focus').getByText('Coast1.png').waitFor();
  await page.keyboard.press('Enter');
  await visible('Coast1.png');
  await page.keyboard.press('End');
  await visible('Coast24.png');
  await page.keyboard.press('Escape');
  await album.locator('[data-slide]:focus').getByText('Coast24.png').waitFor();
  assert.ok(await results.evaluate(node => node.scrollTop > 0));
  await page.keyboard.press('ArrowLeft');
  await album.locator('[data-slide]:focus').getByText('Coast23.png').waitFor();
  await page.keyboard.press('Home');
  await album.locator('[data-slide]:focus').getByText('Coast1.png').waitFor();
  await photoSearch.fill('');
  await album.getByRole('button', { name: 'Photo folders All', exact: true }).click();
  await page.getByRole('option', { name: /East$/ }).click();
  assert.equal(await album.locator('[data-slide]').count(), 1);
  const portrait = page.viewportSize();
  await page.setViewportSize({ width: 568, height: 568 });
  await photoSearch.fill('Coast');
  await keyboardInset(page, 400);
  assert.ok(await resetPhotos.evaluate(insideResults));
  assert.ok(await resetPhotos.evaluate(node => node.getBoundingClientRect().bottom <= 168));
  await resetPhotos.click();
  assert.ok(await photoSearch.evaluate(el => document.activeElement === el));
  assert.equal(await album.locator('[data-slide]').count(), 1, 'Clearing search keeps the current folder');
  await photoSearch.press('Enter');
  assert.ok(await album.locator('[data-slide]:focus').evaluate(insideResults));
  await keyboardInset(page, 0);
  await page.setViewportSize(portrait);
  await album.getByRole('button', { name: 'Sea.png' }).click();
  await visible('Sea.png');
  await viewer.getByRole('button', { name: 'Photo information' }).click();
  await viewer.locator('.photo-info dd').filter({ hasText: /\/East$/ }).waitFor();
  await page.keyboard.press('Escape');
  assert.equal(await viewer.getByRole('button', { name: 'Next photo' }).count(), 0);
  assert.equal(await viewer.getByRole('button', { name: 'Start slideshow' }).count(), 0);
  await page.keyboard.press('ArrowRight');
  await visible('Sea.png');
  await viewer.getByRole('button', { name: 'Zoom in' }).click();
  await viewer.getByText('200%').waitFor();
});

test('Arabic albums mirror keys, gamepad, swipes and the photo information panel', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  // The host applies saved preferences asynchronously. Exercise the real
  // locale instead of racing that update by mutating the root direction.
  const page = await browser.newPage({ locale: 'ar-EG', viewport: { width: 900, height: 720 } });
  await page.addInitScript(attachController);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const choose = page.locator('html[lang="ar-EG"][dir="rtl"] .mm-start-hub').getByRole('button', { name: arabicPlayer.chooseFiles });
  const [pictures] = await Promise.all([page.waitForEvent('filechooser'), choose.click()]);
  const image = new PNG({ width: 17, height: 11 });
  image.data.fill(255);
  const buffer = PNG.sync.write(image);
  await pictures.setFiles(['Garden.png', 'Harbour.png', 'Lake.png'].map(name => ({ name, buffer, mimeType: 'image/png' })));
  const album = page.getByRole('dialog', { name: arabicPlayer.localPhotos });
  await album.getByRole('button', { name: 'Harbour.png' }).click();
  const visible = name => page.waitForFunction(title => {
    const img = document.querySelector('.photo-scene img');
    return img?.alt === title && img.naturalWidth === 17;
  }, name);
  await visible('Harbour.png');
  await page.locator('.photo-scene').focus();
  await page.keyboard.press('ArrowRight');
  await visible('Garden.png');
  await page.evaluate(() => window.pressPad(14));
  await visible('Harbour.png');
  await page.mouse.move(350, 360);
  await page.mouse.down();
  await page.mouse.move(550, 360, { steps: 4 });
  await page.mouse.up();
  await visible('Lake.png');
  await page.evaluate(() => window.pressPad(15));
  await visible('Harbour.png');
  await page.getByRole('button', { name: arabicPlayer.photoDetails }).click();
  const panel = page.locator('.photo-lightbox aside');
  await panel.getByText(arabicPlayer.photoDimensions, { exact: true }).waitFor();
  for (const pair of [panel.locator('dd bdi').first(), page.locator('.photo-lightbox > header span')]) {
    assert.ok(await pair.evaluate(el => {
      const range = document.createRange();
      range.setStart(el.firstChild, 0);
      range.setEnd(el.firstChild, 1);
      const start = range.getBoundingClientRect().left;
      range.setStart(el.lastChild, el.lastChild.length - 1);
      range.setEnd(el.lastChild, el.lastChild.length);
      return start < range.getBoundingClientRect().left;
    }), 'The width and current slide must precede the height and total');
  }
  assert.ok(await panel.evaluate(node => node.getBoundingClientRect().right < innerWidth / 2));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.activeElement?.textContent === 'Harbour.png');
});

test('plays an extensionless stream from the start hub while keeping its query out of the title', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', serviceWorkers: 'block' });
  const media = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=8:d=16',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=16', '-c:v', 'libvpx', '-threads', '1', '-c:a', 'libopus', '-f', 'webm', '-']);
  const origin = 'http://127.0.0.1:' + server.address().port;
  const address = origin + '/screening?token=sample-access';
  const ranges = [];
  await page.route(address, route => {
    const request = route.request(), range = request.headers().range;
    ranges.push(range);
    if (ranges.length === 1) return route.fulfill({ status: 403, body: 'Private error' });
    const match = /^bytes=(\d+)-(\d*)$/.exec(range ?? '');
    const start = Number(match?.[1] ?? 0), end = match?.[2] ? Math.min(Number(match[2]), media.length - 1) : media.length - 1;
    return route.fulfill({ status: match ? 206 : 200, contentType: 'video/webm', body: media.subarray(start, end + 1),
      headers: { 'Accept-Ranges': 'bytes', ...(match && { 'Content-Range': 'bytes ' + start + '-' + end + '/' + media.length }) } });
  });
  await page.goto(origin);
  const open = page.locator('.mm-start-hub').getByRole('button', { name: 'Open stream URL' });
  await open.click();
  const input = page.getByLabel('HTTP or HTTPS stream URL');
  const hint = page.locator('.input-prompt .field-hint');
  const submitStream = page.getByRole('button', { name: 'Play stream' });
  assert.ok(await submitStream.isDisabled());
  await input.press('Enter');
  assert.equal(await page.locator('.input-prompt [role=alert]').count(), 0);
  await hint.filter({ hasText: 'HLS/DASH' }).waitFor();
  const promptViewport = page.viewportSize();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.locator('.input-prompt[data-short]').waitFor();
  assert.ok(await hint.evaluate(node => {
    const dialog = node.closest('dialog');
    return dialog.querySelector('.primary').getBoundingClientRect().bottom <= dialog.getBoundingClientRect().bottom;
  }));
  await page.setViewportSize(promptViewport);
  assert.equal(await input.getAttribute('aria-describedby'), await hint.getAttribute('id'));
  await input.fill('not a URL');
  await submitStream.click();
  await page.getByRole('alert').filter({ hasText: 'complete media address' }).waitFor();
  assert.equal(await hint.count(), 0);
  assert.equal(await input.getAttribute('aria-describedby'), await page.getByRole('alert').getAttribute('id'));
  assert.ok(await input.evaluate(node => node.matches(':focus[aria-invalid=true]')));
  await input.fill('https://user:pass@example.org/stream');
  assert.equal(await hint.count(), 1);
  assert.equal(await input.getAttribute('aria-invalid'), null);
  await submitStream.click();
  await page.getByRole('alert').filter({ hasText: 'username' }).waitFor();
  await checkKeyboardAccess(page, input, { width: 568, visible: 166 });
  await page.keyboard.press('Escape');
  assert.ok(await open.evaluate(node => node === document.activeElement));
  await open.click();
  assert.equal(await input.inputValue(), '');
  await input.fill(address);
  await page.setViewportSize({ width: 568, height: 260 });
  await submitStream.click();
  const recovery = page.locator('.mm-player-error-card');
  const retry = recovery.getByRole('button', { name: 'Retry' });
  await recovery.getByRole('alert').filter({ hasText: 'HTTP 403' }).waitFor();
  assert.ok(await retry.evaluate(node => node.matches(':focus') && node.getBoundingClientRect().bottom <= innerHeight));
  assert.equal(await page.locator('.stage:visible').count(), 0);
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {
    configurable: true, value: { writeText: async text => { window.copied = text; } },
  }));
  await recovery.getByRole('button', { name: 'Diagnostic details' }).click();
  await recovery.getByRole('button', { name: 'Copy diagnostics' }).click();
  const copied = await page.evaluate(() => window.copied);
  assert.ok(copied.includes('HTTP 403') && copied.includes('DirectPlay'));
  assert.doesNotMatch(copied, /sample-access|screening|Private error|127\.0\.0\.1/);
  const change = recovery.getByRole('button', { name: 'Open stream URL' });
  await change.click();
  assert.equal(await input.inputValue(), '');
  await page.keyboard.press('Escape');
  assert.ok(await change.evaluate(node => node.matches(':focus')));
  await retry.click();
  await page.getByRole('heading', { name: 'screening', exact: true }).waitFor();
  await page.waitForFunction(() => {
    const video = document.querySelector('.surface video');
    return video?.videoWidth === 160 && video.currentTime > 0;
  });
  assert.deepEqual(ranges.slice(0, 2), ['bytes=0-4095', 'bytes=0-4095']);
  assert.ok(ranges.length >= 3);
  assert.equal(await recovery.count(), 0);
  await page.setViewportSize(promptViewport);
  assert.equal(await page.getByText(/sample-access/).count(), 0);
  await page.getByRole('button', { name: 'Stop playback' }).click();

  // Replay the same signed link through the decoder without a Web Audio device.
  await page.evaluate(() => {
    HTMLMediaElement.prototype.canPlayType = () => '';
    window.AudioContext = undefined;
  });
  const replay = page.getByRole('button', { name: 'Start playback' });
  await replay.click();
  assert.equal(await page.getByRole('alert').innerText(), 'Could not initialize audio output.');
  assert.ok(await retry.isEnabled());
  assert.equal(await recovery.locator('.mm-player-error-diag').count(), 0);
  assert.equal(await page.getByText(/sample-access/).count(), 0);
});

test('previews played video frames without seeking or opening another media source', async t => {
  const work = await mkdtemp(join(tmpdir(), 'mediamanager-preview-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const movie = join(work, 'Colors.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    "color=lime:s=192x108:r=4:d=16,drawbox=w=iw:h=ih:color=blue:t=fill:enable='gte(t,10)'",
    '-an', '-c:v', 'libvpx', '-threads', '1', '-g', '4', movie]);
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const requests = [];
  page.on('request', r => {
    if (r.resourceType() === 'media' || new URL(r.url()).pathname.startsWith('/engine/')) requests.push(r.url());
  });
  await page.addInitScript(() => {
    window.previewUrls = new Set();
    const publish = navigator.mediaSession.setPositionState.bind(navigator.mediaSession);
    navigator.mediaSession.setPositionState = state => { publish(state); window.systemPosition = state ?? null; };
    const create = URL.createObjectURL.bind(URL), revoke = URL.revokeObjectURL.bind(URL);
    URL.createObjectURL = blob => {
      const url = create(blob);
      if (blob.type === 'image/jpeg') window.previewUrls.add(url);
      return url;
    };
    URL.revokeObjectURL = url => { window.previewUrls.delete(url); revoke(url); };
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media files').setInputFiles(movie);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const video = page.locator('.surface > video');
  const pausedAt = await video.evaluate(v => {
    window.previewSeeks = 0;
    v.addEventListener('seeking', () => window.previewSeeks++);
    return v.currentTime;
  });
  const originalRequests = [...requests];
  const slider = page.getByRole('slider', { name: 'Seek' });
  const box = await slider.boundingBox();
  const x = fraction => box.x + box.width * fraction, y = box.y + box.height / 2;
  const image = page.locator('.seek-preview img');
  async function checkFrame(channel) {
    await page.waitForFunction(channel => {
      const img = document.querySelector('.seek-preview img');
      if (!img?.complete || !img.naturalWidth) return false;
      const canvas = document.createElement('canvas');
      const ctx = canvas.getContext('2d');
      ctx.drawImage(img, 0, 0, 1, 1);
      const rgb = [...ctx.getImageData(0, 0, 1, 1).data].slice(0, 3);
      return rgb[channel] > 220 && rgb.every((value, i) => i === channel || value < 30);
    }, channel);
  }
  await page.mouse.move(x(0.1), y);
  await checkFrame(1);
  await page.mouse.move(x(0.8), y);
  await image.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.seek-preview .time').innerText(), '0:12');
  assert.equal(await video.evaluate(v => v.currentTime), pausedAt);
  assert.equal(await page.evaluate(() => window.previewSeeks), 0);
  assert.deepEqual(requests, originalRequests);
  assert.equal(await page.locator('video').count(), 1);

  await page.mouse.click(x(0.8), y);
  await checkFrame(2);
  await page.mouse.move(x(0.1), y);
  await checkFrame(1);
  await page.getByRole('button', { name: 'Stop playback' }).click();
  await page.waitForFunction(() => window.previewUrls.size === 0);
  assert.equal(await image.count(), 0);

  const metadata = join(work, 'chapters.ffmeta');
  await writeFile(metadata, [';FFMETADATA1', '[CHAPTER]', 'TIMEBASE=1/1000', 'START=0', 'END=8000', 'title=Opening',
    '[CHAPTER]', 'TIMEBASE=1/1000', 'START=8000', 'END=16000', 'title=Après la pluie'].join('\n'));
  const chapterTags = ['-metadata', 'CHAPTER001=00:00:00.000', '-metadata', 'CHAPTER001NAME=Opening',
    '-metadata', 'CHAPTER002=00:00:08.000', '-metadata', 'CHAPTER002NAME=Après la pluie'];
  const audioOptions = {
    m4b: ['-c:a', 'aac', '-movflags', 'disable_chpl'],
    mp3: ['-c:a', 'libmp3lame', '-id3v2_version', '3'],
    flac: ['-c:a', 'flac', ...chapterTags],
    ogg: ['-c:a', 'libvorbis', ...chapterTags],
    opus: ['-c:a', 'libopus'],
  };
  for (const extension of ['mp4', 'webm', ...Object.keys(audioOptions), 'mkv']) {
    const chaptered = join(work, 'Chapters.' + extension);
    if (audioOptions[extension]) {
      execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=d=16',
        '-f', 'ffmetadata', '-i', metadata, '-map', '0:a', '-map_chapters', '1', ...audioOptions[extension], chaptered]);
    } else execFileSync('ffmpeg', ['-loglevel', 'error', '-i', movie, '-f', 'ffmetadata', '-i', metadata,
      '-map', '0:v:0', '-map_chapters', '1', '-c:v', extension === 'mp4' ? 'libvpx-vp9' : 'copy', '-threads', '1', chaptered]);
    await page.getByLabel('Media files').setInputFiles(chaptered);
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    assert.equal(await page.locator('.audio-backdrop').count(), Number(!!audioOptions[extension]), extension);
    if (extension === 'mkv') assert.equal(await page.evaluate(() => window.AVPlayer?.Instances.length), 1);
    else {
      assert.equal(await video.count(), 1);
      assert.equal(await page.evaluate(() => window.AVPlayer?.Instances.length ?? 0), 0);
    }
    const bounds = await slider.boundingBox();
    await page.mouse.move(bounds.x + bounds.width * 0.8, bounds.y + bounds.height / 2);
    const title = page.locator('.seek-preview .chapter');
    await title.filter({ hasText: 'Après la pluie' }).waitFor();
    assert.match(await slider.getAttribute('aria-valuetext'), /Opening$/);
    await page.mouse.click(bounds.x + bounds.width * 0.8, bounds.y + bounds.height / 2);
    await page.waitForFunction(() => window.systemPosition?.position > 11.5 && window.systemPosition.position < 13.5
      && Math.abs(window.systemPosition.duration - 16) < 0.25 && navigator.mediaSession.playbackState === 'paused');
    await slider.press('Home');
    await title.filter({ hasText: 'Opening' }).waitFor();
    await page.waitForFunction(() => window.systemPosition?.position < 0.5);
    if (extension === 'mp3' || extension === 'mkv') {
      await slider.press('PageUp');
      await title.filter({ hasText: 'Après la pluie' }).waitFor();
      await page.waitForFunction(() => Math.abs(window.systemPosition?.position - 8) < 0.15);
      await slider.press('PageDown');
      await title.filter({ hasText: 'Opening' }).waitFor();
      await page.waitForFunction(() => window.systemPosition?.position < 0.5);
    }
    await slider.press('End');
    await page.getByRole('button', { name: 'Stop playback' }).click();
    await page.waitForFunction(() => window.systemPosition === null);
    await title.waitFor({ state: 'detached' });
  }
  const song = join(work, 'Chapters.mp3'), second = join(work, 'Second song.mp3');
  await copyFile(song, second);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByLabel('Media files').setInputFiles([song, second]);
  const queue = page.getByRole('button', { name: 'Play queue', exact: true });
  await queue.waitFor();
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Next track', exact: true }).click();
  await page.getByRole('heading', { name: 'Second song.mp3' }).waitFor();
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 4);
  assert.ok(await page.locator('.stage').evaluate(stage => {
    const disc = stage.querySelector('.audio-record').getBoundingClientRect();
    const controls = stage.querySelector('.controls');
    return !stage.classList.contains('inactive') && getComputedStyle(controls).opacity === '1' &&
      disc.height > 100 && disc.bottom < controls.getBoundingClientRect().top;
  }), 'Audio keeps the shared controls visible after the video idle timeout');
  await queue.click();
  assert.equal(await page.locator('.player-drawer aside [aria-current=true]').getAttribute('aria-label'), 'Second song.mp3');
});

test('native direct playback switches only confirmed manifest tracks and retains a manual choice across polls', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.addInitScript(() => {
    let selectedIndex = 0;
    window.commands = [];
    const variants = [{ id: 21, height: 720, bandwidth: 2400000 }, { id: 43, height: 360, bandwidth: 500000 }];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'playback_status') return { title: 'Direct', time: 12, duration: 96, trackRevision: 75, paused: true, ended: false };
      if (name === 'playback_tracks') return { revision: 75, chapters: [], tracks: [
        { kind: 'audio', id: selectedIndex ? 5 : 1, title: selectedIndex ? 'Low program' : 'Main program', selected: true },
        { kind: 'audio', id: 8, title: 'Alternative', selected: false },
      ],
        manifest: { variants, selectedIndex, bitsPerSecond: 10000000, bufferedSeconds: 30, stalled: false } };
      if (name === 'select_rendition') {
        window.commands.push(args);
        if (window.commands.length > 1) selectedIndex = variants.findIndex(variant => variant.id === args.id);
        return;
      }
      throw Error('Unexpected native command ' + name);
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  await openPanel(page, 'quality');
  const group = page.getByRole('group', { name: 'Quality' });
  await page.getByRole('heading', { name: 'Quality', exact: true }).waitFor();
  assert.equal(await group.locator('legend:visible').count(), 0);
  await chooseTrack(group, '360p · 500 kbps');
  await page.getByRole('alert').filter({ hasText: 'The selected track could not be updated.' }).waitFor();
  await group.getByRole('button', { name: /Auto \(ABR\)/ }).waitFor();
  await chooseTrack(group, '360p · 500 kbps');
  await group.getByRole('button', { name: /360p/ }).waitFor();
  await closePanel(page);
  await openPanel(page, 'quality');
  await group.getByRole('button', { name: /360p/ }).waitFor();
  await chooseTrack(group, 'Auto (ABR)');
  await group.getByRole('button', { name: /Auto \(ABR\)/ }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.commands), [{ revision: 75, id: 43 }, { revision: 75, id: 43 }]);
  await closePanel(page);
  await openPanel(page, 'tracks');
  await page.getByRole('button', { name: /Audio track Low program/ }).waitFor();
  assert.equal(await page.getByRole('button', { name: /Audio track Main program/ }).count(), 0);
});

test('a playing native startup file can wake and pause after delayed workspace discovery', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 960, height: 540 } });
  await page.clock.install();
  await page.addInitScript(() => {
    const movie = { title: 'Color change.mkv', time: 1, duration: 60, trackRevision: 7,
      displayAspect: 16 / 9, paused: false, ended: false };
    const catalog = new Promise(resolve => { window.releaseCatalog = () => resolve({ namedProfiles: true }); });
    window.samples = 0;
    window.pauses = [];
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'web_engine' && args?.request?.operation === 'capabilities') {
        window.discovering = true;
        return catalog;
      }
      if (method === 'library_storage') return ['get', 'readPreference', 'activeSlot'].includes(args.request.operation) ? null : [];
      if (method === 'playback_tracks') return { revision: 7, tracks: [], chapters: [] };
      if (method === 'playback_status') { window.samples++; return { ...movie }; }
      if (method === 'set_paused') { window.pauses.push(args.paused); movie.paused = args.paused; return; }
      throw Error('Unexpected native command ' + method);
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  await page.waitForFunction(() => window.discovering && window.samples >= 3);
  // Keep the splash visible beyond a full idle period while the decoder runs.
  await page.clock.fastForward(6000);
  await page.locator('.native-stage[aria-busy=true]').waitFor();
  await page.evaluate(() => window.releaseCatalog());
  const stage = page.locator('.native-stage:has(.transport-play)');
  await stage.waitFor();
  assert.equal(await stage.evaluate(node => node.classList.contains('inactive')), false);
  await page.clock.fastForward(6000);
  await page.waitForFunction(() => {
    const panel = document.querySelector('.native-stage.inactive .controls');
    return panel && getComputedStyle(panel).opacity === '0';
  });
  await page.mouse.move(80, 504);
  await page.waitForFunction(() => {
    const panel = document.querySelector('.native-stage:not(.inactive) .controls');
    return panel && getComputedStyle(panel).opacity === '1';
  });
  assert.deepEqual(await page.evaluate(() => window.pauses), []);
  await stage.getByRole('button', { name: 'Pause', exact: true }).click();
  await stage.getByRole('button', { name: 'Play', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.pauses), [true]);
});

test('a restored player acknowledges only the mounted transport of the current document', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 402, height: 874 } });
  await page.addInitScript(() => {
    window.samples = 0;
    window.mounted = [];
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'playback_tracks') return { revision: 75, tracks: [], chapters: [] };
      if (method !== 'playback_status') throw Error('Unexpected native command ' + method);
      window.samples++;
      if (args?.mountedControls !== undefined) {
        const bounds = selector => document.querySelector('.native-stage ' + selector)?.getBoundingClientRect();
        const header = document.querySelector('.native-stage .native-header');
        window.mounted.push([args.mountedControls, bounds('.transport-play')?.width > 0,
          bounds('.timeline-scrubber input')?.width > 0, header?.getAttribute('role'),
          header?.hasAttribute('tabindex'), header?.hasAttribute('aria-label'),
          ...['Stop playback', 'Open file', 'Playback settings'].map(name =>
            bounds('.native-header button[aria-label="' + name + '"]')?.width > 0)]);
      } else if (window.mounted.length) window.acknowledged = true;
      return { title: 'Movie.mkv', time: 12, duration: 96, paused: true, ended: false,
        restoredDocument: window.mounted.length ? undefined : 31, separateHeaderControls: true, trackRevision: window.loaded ? 75 : 0 };
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
  await page.waitForFunction(() => window.samples >= 4);
  assert.deepEqual(await page.evaluate(() => window.mounted), []);
  await page.evaluate(() => { window.loaded = true; });
  await page.waitForFunction(() => window.acknowledged);
  assert.deepEqual(await page.evaluate(() => window.mounted), [[31, true, true, 'presentation', false, false, true, true, true]]);
  const strip = page.locator('.native-stage header[role=presentation]');
  await strip.getByRole('heading', { name: 'Movie.mkv' }).waitFor();
  for (const name of ['Stop playback', 'Open file', 'Playback settings']) {
    await strip.getByRole('button', { name, exact: true }).waitFor();
  }
  const transport = page.locator('.native-stage .controls[role=presentation]');
  const seek = transport.locator('.timeline-row[role=presentation]').getByRole('slider', { name: 'Seek', exact: true });
  const play = transport.locator('.transport-row[role=presentation]').getByRole('button', { name: 'Play', exact: true });
  await seek.waitFor();
  await play.waitFor();
  assert.ok(await seek.isEnabled() && await play.isEnabled());
  await seek.focus();
  assert.ok(await seek.evaluate(node => node === document.activeElement));
  // The compact layout may omit the skip-back button between Seek and Play.
  await page.keyboard.press('Tab');
  if (!await play.evaluate(node => node === document.activeElement)) await page.keyboard.press('Tab');
  assert.ok(await play.evaluate(node => node === document.activeElement));
});

test('native seek previews stay on the current video and abort a pending read when leaving the rail', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const png = new PNG({ width: 17, height: 11 });
  png.data.fill(255);
  await page.addInitScript(image => {
    window.previews = [];
    window.seeks = [];
    window.revision = 8;
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'playback_status') return { title: 'Movie.mkv', trackRevision: window.revision,
        time: 12, duration: 96, displayAspect: 16 / 9, paused: true, ended: false };
      if (name === 'playback_tracks') return { revision: window.revision, tracks: [], chapters: [] };
      if (name === 'timeline_preview') {
        const request = JSON.parse(args.request);
        window.previews.push({ ...request, revision: args.revision });
        if (request.action === 'cancel') return 'empty';
        if (request.seconds < 30) return 'pending';
        return request.action === 'cache' ? 'probe' : image;
      }
      if (name === 'seek') { window.seeks.push(args.seconds); return; }
      throw Error('Unexpected native command ' + name);
    } };
  }, 'data:image/png;base64,' + PNG.sync.write(png).toString('base64'));
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const slider = page.getByRole('slider', { name: 'Seek' });
  const bounds = await slider.boundingBox();
  const hover = fraction => page.mouse.move(bounds.x + bounds.width * fraction, bounds.y + bounds.height / 2);
  const image = page.locator('.seek-preview img');
  await hover(0.75);
  await image.waitFor();
  assert.equal(await image.evaluate(async el => { await el.decode(); return el.naturalWidth; }), 17);
  const reads = await page.evaluate(() => window.previews);
  assert.deepEqual(reads.map(row => row.action), ['cache', 'probe']);
  assert.ok(reads.every(row => row.revision === 8 && row.id === reads[0].id && Math.abs(row.seconds - 72) < 1));
  await hover(0.2);
  await image.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.previews.some(row => row.seconds < 30));
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => window.previews.some(row => row.action === 'cancel' && row.seconds < 30));
  await hover(0.75);
  await image.waitFor();
  assert.equal(await page.evaluate(() => window.previews.filter(row => row.action === 'probe').length), 1);
  await page.evaluate(() => { window.revision++; });
  await page.locator('.seek-preview').waitFor({ state: 'detached' });
  await page.mouse.move(0, 0);
  await hover(0.75);
  await image.waitFor();
  assert.equal(await page.evaluate(() => window.previews.at(-1).revision), 9);
  assert.deepEqual(await page.evaluate(() => window.seeks), []);
  assert.equal(await slider.inputValue(), '12');
});

test('navigates chapters and unchaptered recordings from the native seek bar', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true });
  await page.addInitScript(() => {
    window.clockState = { time: 12, duration: 96, trackRevision: 1 };
    window.seeks = [];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      const { trackRevision } = window.clockState;
      if (name === 'playback_status') return { title: 'Book.mka', paused: true, ended: false, ...window.clockState };
      if (name === 'playback_tracks') return { revision: trackRevision, tracks: [], chapters: trackRevision === 2
        ? [{ start: 0, title: 'Introduction' }, { start: 30.125, title: 'Part One' }, { start: 66.25, title: 'Part Two' }]
        : trackRevision === 3 ? [0, 300, 600].map((start, i) => ({ start, title: 'Kapitel ' + (i + 1) })) : [] };
      // The decoder retains its previous time while consecutive seek commands are in flight.
      if (name === 'seek') { window.seeks.push(args.seconds); return; }
      throw Error('Unexpected native command ' + name);
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const slider = page.getByRole('slider', { name: 'Seek' });
  const elapsed = page.locator('.timeline-row > button.time');
  await elapsed.waitFor();
  assert.equal(await elapsed.innerText(), '0:12');
  await elapsed.hover();
  assert.equal(await elapsed.innerText(), '0:12 / 1:36');
  const hoverTime = await elapsed.boundingBox();
  await page.mouse.move(0, 0);
  assert.equal(await elapsed.innerText(), '0:12');
  await elapsed.click();
  await page.mouse.move(0, 0);
  assert.equal(await elapsed.innerText(), '0:12 / 1:36');
  assert.deepEqual(await elapsed.boundingBox(), hoverTime);
  await elapsed.click();
  assert.equal(await elapsed.innerText(), '0:12');
  await elapsed.tap();
  assert.equal(await elapsed.getAttribute('aria-pressed'), 'true');
  await elapsed.tap();
  assert.equal(await elapsed.getAttribute('aria-pressed'), 'false');
  await slider.press('PageUp');
  await slider.press('PageUp');
  await slider.press('PageUp');
  await slider.press('PageDown');
  await slider.press('Home');
  await slider.press('PageDown');
  assert.deepEqual(await page.evaluate(() => window.seeks), [42, 72, 96, 66, 0, 0]);
  await page.evaluate(() => {
    window.clockState = { time: 40, duration: 96, trackRevision: 2 };
    document.documentElement.dir = 'rtl';
  });
  await page.waitForFunction(() => document.querySelector('input[type=range]')?.getAttribute('aria-valuetext')?.endsWith('Part One'));
  await slider.press('PageUp');
  await page.locator('.seek-preview .chapter').filter({ hasText: 'Part Two' }).waitFor();
  const rail = page.locator('.timeline-rail');
  assert.match(await rail.evaluate(node => getComputedStyle(node).maskImage), /linear-gradient/);
  await slider.press('PageDown');
  await slider.press('PageDown');
  assert.deepEqual(await page.evaluate(() => window.seeks.slice(-3)), [66.25, 30.125, 0]);
  const sent = await page.evaluate(() => window.seeks.length);
  for (const [duration, seekable] of [[96, false], [0, true]]) {
    await page.evaluate(([duration, seekable]) => Object.assign(window.clockState, { duration, seekable }), [duration, seekable]);
    await page.waitForFunction(duration => {
      const input = document.querySelector('input[type=range]');
      return input?.disabled && input.max === String(duration);
    }, duration);
    await page.locator('.seek-preview').waitFor({ state: 'detached' });
    const box = await slider.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.keyboard.press('PageUp');
    assert.equal(await page.evaluate(() => window.seeks.length), sent);
  }
  await page.evaluate(() => Object.assign(window.clockState, { duration: 96, seekable: true }));
  await page.waitForFunction(() => !document.querySelector('input[type=range]').disabled);
  await slider.press('PageUp');
  assert.equal(await page.evaluate(() => window.seeks.at(-1)), 66.25);
  await slider.press('ArrowLeft');
  await slider.press('Shift+ArrowRight');
  assert.deepEqual(await page.evaluate(() => window.seeks.slice(-2)), [71.25, 68.25]);

  const box = await slider.boundingBox();
  assert.ok(box.height >= 44 && box.width >= 44);
  const x = fraction => box.x + fraction * box.width, y = box.y + box.height / 2;
  const before = await page.evaluate(() => window.seeks.length);
  await page.mouse.move(x(.1), y);
  await page.mouse.down();
  await page.mouse.move(x(.75), y, { steps: 12 });
  assert.equal(await page.evaluate(() => window.seeks.length), before);
  assert.match(await slider.getAttribute('aria-valuetext'), /0:2[34]/);
  await page.mouse.up();
  await page.waitForFunction(count => window.seeks.length > count, before);
  assert.equal(await page.evaluate(() => window.seeks.length), before + 1);
  assert.ok(Math.abs((await page.evaluate(() => window.seeks.at(-1))) - 24) < .2);
  await page.mouse.down();
  await page.mouse.move(x(.2), 0);
  await page.mouse.up();
  await page.locator('.seek-preview').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.seeks.length), before + 1);

  const cdp = await page.context().newCDPSession(page);
  const touch = (type, ...xs) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: xs.map((point, id) => ({ id, x: x(point), y })) });
  await touch('touchStart', .15);
  await touch('touchMove', .6);
  await page.locator('.seek-preview[data-touch]').waitFor();
  const bubble = await page.locator('.seek-preview[data-touch]').boundingBox();
  assert.ok(bubble.y + bubble.height <= y - 47);
  await touch('touchStart', .6, .7);
  await touch('touchEnd');
  await page.locator('.seek-preview').waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.seeks.length), before + 1);
  await touch('touchStart', .2);
  await touch('touchMove', .5);
  await touch('touchEnd');
  await page.waitForFunction(count => window.seeks.length > count + 1, before);
  assert.equal(await page.evaluate(() => window.seeks.length), before + 2);
  assert.ok(Math.abs((await page.evaluate(() => window.seeks.at(-1))) - 48) < .2);

  await page.evaluate(() => { window.clockState = { time: 40, duration: 875, trackRevision: 3 }; });
  await page.waitForFunction(() => document.querySelector('.timeline-scrubber input')?.getAttribute('aria-valuetext') === '0:40 of 14:35');
  await slider.press('PageUp');
  await page.locator('.seek-preview .time').filter({ hasText: '5:00' }).waitFor();
  assert.equal(await page.locator('.seek-preview .chapter').count(), 0);
  assert.equal(await rail.evaluate(node => getComputedStyle(node).maskImage), 'none');
  assert.equal(await page.evaluate(() => window.seeks.at(-1)), 300);
});

test('desktop transport keys respect editing, focus, delayed clocks, live media and command ownership', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.addInitScript(() => {
    window.transport = { title: 'Steps.mp4', time: 12, duration: 96, paused: true, ended: false, trackRevision: 7 };
    window.keys = [];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'playback_status') return { ...window.transport };
      if (name === 'playback_tracks') return { revision: 7, tracks: [], chapters: [{ start: 0, title: 'Intro' }, { start: 30.125, title: 'First' }, { start: 66.25, title: 'Second' }] };
      if (name === 'set_paused') window.transport.paused = args.paused;
      else if (name === 'stop') window.transport.title = null;
      else if (!['fullscreen', 'seek'].includes(name)) throw Error('Unexpected command ' + name);
      window.keys.push([name, args?.seconds ?? args?.paused ?? args?.enabled]);
      if (name === 'fullscreen' && args.enabled && !window.confirmEntry)
        await new Promise(resolve => { window.confirmEntry = resolve; });
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const control = name => page.getByRole('button', { name, exact: true });
  const press = key => page.keyboard.press(key);
  await control('Play').waitFor();
  assert.equal(await page.locator('.playback-flash').count(), 0);
  await press('Space');
  await control('Pause').waitFor();
  await page.locator('.playback-flash[data-action=play]').waitFor();
  await press('k');
  await control('Play').waitFor();
  await page.locator('.playback-flash[data-action=pause]').waitFor();
  assert.equal(await page.locator('.playback-flash').count(), 1);
  await page.locator('.playback-flash').waitFor({ state: 'detached' });
  await press('f');
  await page.waitForFunction(() => !!window.confirmEntry);
  await press('Escape');
  await page.evaluate(() => window.confirmEntry());
  await page.waitForFunction(() => window.keys.length >= 4);
  await control('Enter immersive view').waitFor();
  assert.deepEqual(await page.evaluate(() => window.keys), [
    ['set_paused', false], ['set_paused', true], ['fullscreen', true], ['fullscreen', false],
  ]);
  await page.waitForFunction(() => document.querySelector('.controls input')?.getAttribute('aria-valuetext')?.includes('Intro'));
  assert.equal(await page.locator('[data-panel=queue],[data-panel=episodes]').count(), 0);
  const settings = page.locator('.transport-menus [data-panel=settings]');
  await settings.click();
  await page.locator('[data-go=chapterList]').click();
  const panel = page.getByRole('dialog', { name: 'Chapters', exact: true });
  const [triggerBox, panelBox] = await Promise.all([settings.boundingBox(), panel.boundingBox()]);
  assert.equal(await panel.getAttribute('data-side'), 'above');
  assert.ok(Math.abs(triggerBox.y - panelBox.y - panelBox.height - 8) <= 1);
  const focusedChapter = panel.locator('.panel-chapters button:focus bdi');
  assert.equal(await focusedChapter.innerText(), 'Intro');
  await press('ArrowDown');
  assert.equal(await focusedChapter.innerText(), 'First');
  await press('End');
  assert.equal(await focusedChapter.innerText(), 'Second');
  await press('Home');
  assert.equal(await focusedChapter.innerText(), 'Intro');
  await press('Escape');
  await page.locator('[data-go=chapterList]').waitFor();
  await press('Escape');
  assert.equal(await settings.evaluate(node => document.activeElement === node), true);
  await page.evaluate(() => document.activeElement.blur());
  for (const key of ['Home', 'ArrowRight', 'Shift+ArrowRight', 'PageUp', 'j', 'l', '5', 'End']) await press(key);
  await page.waitForFunction(() => window.keys.length >= 12);
  assert.deepEqual(await page.evaluate(() => window.keys.slice(4).map(entry => entry[1])), [0, 5, 8, 30.125, 25.125, 30.125, 48, 96]);
  await page.evaluate(() => {
    const field = document.createElement('input');
    field.type = 'text';
    document.querySelector('.native-stage').append(field);
    field.focus();
  });
  await page.keyboard.type('f klj012');
  assert.equal(await page.evaluate(() => document.activeElement.value), 'f klj012');
  await control('Play').focus();
  await press('Space');
  await control('Pause').waitFor();
  await page.evaluate(() => { document.activeElement.blur(); window.transport.seekable = false; });
  await page.waitForFunction(() => document.querySelector('.controls input')?.disabled);
  await press('l');
  await press('ArrowRight');
  await press('Control+k');
  assert.deepEqual(await page.evaluate(() => window.keys.slice(12)), [['set_paused', false]]);
  await press('f');
  await control('Exit immersive view').waitFor();
  await page.locator('body').dispatchEvent('keydown', { key: 'MediaStop', bubbles: true, cancelable: true });
  await control('Pause').waitFor({ state: 'detached' });
  await press('k');
  assert.deepEqual(await page.evaluate(() => window.keys.slice(-3).map(([name]) => name)), ['fullscreen', 'fullscreen', 'stop']);
  assert.equal(await page.evaluate(() => window.keys.at(-2)[1]), false);
});

test('a system fullscreen exit restores the window controls and stops on the first click', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 810, height: 460 } });
  await page.addInitScript(() => {
    const status = { title: 'Window.mkv', time: 12, duration: 96, paused: true, ended: false, trackRevision: 1 };
    window.calls = [];
    window.__TAURI_INTERNALS__ = { invoke: async (method, args) => {
      if (method === 'window_caption') return args.action === 'attach' ? { platform: 'macos', maximized: false } : false;
      if (method === 'playback_tracks') return { revision: 1, tracks: [1, 2].map(id => ({
        kind: 'audio', id, title: 'Commentary ' + id, language: null, selected: id === 1,
      })) };
      if (method === 'playback_status') {
        if (window.nativeFull) window.fullscreenReads = (window.fullscreenReads ?? 0) + 1;
        return { ...status, windowFullscreen: !!window.nativeFull };
      }
      if (method === 'fullscreen') window.nativeFull = args.enabled;
      else if (method === 'stop') status.title = null;
      else throw Error('Unexpected native command ' + method);
      window.calls.push(method);
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const caption = page.locator('.window-caption');
  await caption.waitFor();
  const back = page.getByRole('button', { name: 'Stop playback' });
  for (const width of [320, 810]) {
    await page.setViewportSize({ width, height: 460 });
    await page.waitForFunction(compact =>
      document.querySelector('.native-stage .player-strip')?.hasAttribute('data-compact') === compact, width === 320);
    const aligned = await page.locator('.native-stage .player-strip').evaluate(strip => {
      const root = document.documentElement;
      const original = root.dataset.windowCaption;
      try {
        return ['macos', 'windows'].every(platform => {
          root.dataset.windowCaption = platform;
          const system = document.querySelector('.window-caption').getBoundingClientRect();
          const back = strip.querySelector('[aria-keyshortcuts=MediaStop]').getBoundingClientRect();
          const tools = strip.querySelector('.player-tools').getBoundingClientRect();
          const gap = platform === 'macos' ? back.left - system.right : system.left - tools.right;
          return Math.abs(gap - parseFloat(getComputedStyle(strip).columnGap)) < 1 &&
            Math.abs(tools.y - back.y) < 1 &&
            system.y + system.height / 2 === back.y + back.height / 2 && strip.querySelector('h1').clientWidth > 0;
        });
      } finally { root.dataset.windowCaption = original; }
    });
    assert.ok(aligned, 'Caption controls share the player spacing at ' + width);
  }
  await page.getByRole('button', { name: 'Enter immersive view' }).click();
  await caption.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.fullscreenReads >= 3);
  // AppKit can leave the fullscreen Space without forwarding Escape to the webview.
  await page.evaluate(() => { window.nativeFull = false; });
  await caption.waitFor();
  await back.click();
  await page.locator('.native-stage[data-empty]').waitFor();
  assert.deepEqual(await page.evaluate(() => window.calls), ['fullscreen', 'stop']);
});

test('touching hidden web and native controls reveals them before a second tap pauses the movie', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 402, height: 874 }, hasTouch: true });
  await page.addInitScript(() => {
    let paused = false;
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === 'playback_status') return { title: 'Movie.mkv', time: 4, duration: 60, paused, ended: false,
        keepControlsVisible: window.keepControlsVisible };
      if (command === 'set_paused') { paused = args.paused; return; }
      throw Error('Unexpected native command ' + command);
    } };
  });
  for (const mode of ['web', 'native']) {
    const native = mode === 'native';
    if (native) await page.clock.install();
    await page.goto(`http://127.0.0.1:${server.address().port}/${native ? '?native' : ''}`);
    const video = page.locator('.surface > video');
    if (!native) {
      await page.getByLabel('Media files').setInputFiles(process.env.VP8_FIXTURE ?? '.test-input/sample.webm');
      await page.getByRole('button', { name: 'Start playback' }).tap();
      await video.evaluate(element => { element.loop = true; });
    }
    const stage = native ? '.native-stage' : '.stage';
    const pause = page.getByRole('button', { name: 'Pause', exact: true });
    await page.locator(stage + '.inactive').waitFor();
    const box = await pause.boundingBox();
    await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
    await page.locator(stage + ':not(.inactive)').waitFor();
    assert.equal(await pause.count(), 1, mode + ' wake-up tap paused the movie');
    if (!native) assert.equal(await video.evaluate(element => element.paused), false);
    await pause.tap();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    if (!native) assert.equal(await video.evaluate(element => element.paused), true);
    if (native) {
      await page.evaluate(() => { window.keepControlsVisible = true; });
      await page.getByRole('button', { name: 'Play', exact: true }).tap();
      await pause.waitFor();
      await page.clock.fastForward(6000);
      assert.equal(await page.locator(stage + '.inactive').count(), 0);
      assert.equal(await pause.evaluate(button => {
        const { x, y, width, height } = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      }), true);
      await page.evaluate(() => { window.keepControlsVisible = false; });
      await page.locator(stage + '.inactive').waitFor();
      await page.touchscreen.tap(200, 320);
      const settings = page.locator('[data-panel=settings]');
      await settings.tap();
      await page.locator('[data-player-drawer=open]').waitFor();
      await page.clock.fastForward(4800);
      assert.equal(await page.locator(stage + '.inactive').count(), 0);
      await page.keyboard.press('Escape');
      await page.locator('[data-player-drawer=open]').waitFor({ state: 'detached' });
      assert.ok(await settings.evaluate(node => document.activeElement === node));
      await page.clock.fastForward(3200);
      await page.locator(stage + '.inactive').waitFor({ timeout: 2500 });
      await page.waitForFunction(() => getComputedStyle(document.querySelector('.controls')).opacity === '0' &&
        getComputedStyle(document.querySelector('.player-strip')).opacity === '0', null, { timeout: 2500 });
    }
  }
});

test('native web video orientation follows the active video even before a DOM fullscreen event', async t => {
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 354, height: 780 } });
  const media = viewportMedia((tab, script) => page.evaluate(script));
  await page.addScriptTag({ content: media.initialization });
  await page.setContent('<video></video><video></video>');
  await page.evaluate(() => {
    for (const [i, video] of [...document.querySelectorAll('video')].entries()) Object.defineProperties(video, {
      paused: { value: i === 0 }, videoWidth: { get: () => i ? window.w : 240 },
      videoHeight: { get: () => i ? window.h : 480 },
    });
    window.w = 1920;
    window.h = 1080;
  });
  await media.present({ tabId: 'film', occluded: false }, async () => {});
  assert.equal((await media.inspect('film')).orientation, undefined);
  media.native('film', true);
  assert.equal((await media.inspect('film')).orientation, 'landscape');
  await page.evaluate(() => { window.w = 720; window.h = 1280; });
  assert.equal((await media.inspect('film')).orientation, 'portrait');
  media.native('film', false);
  assert.equal((await media.inspect('film')).orientation, undefined);
});

test('previews distant local Matroska keyframes offline without moving the paused movie', { timeout: 60000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const directory = await mkdtemp(join(tmpdir(), 'mm-local-cues-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const movie = join(directory, 'Rehearsal.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
    "color=red:s=160x90:r=8,drawbox=w=iw:h=ih:color=blue:t=fill:enable='gte(t,90)'",
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono', '-c:a', 'flac',
    '-t', '180', '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-g', '8', '-sc_threshold', '0',
    '-b:v', '500k', '-minrate', '500k', '-maxrate', '500k', '-bufsize', '500k', '-x264-params', 'nal-hrd=cbr', movie]);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.getByLabel('Media files').setInputFiles(movie);
  await button('Start playback').click();
  await page.waitForFunction(() => document.querySelector('.surface video')?.currentTime > 0);
  await button('Pause').press('Enter');
  await button('Play').waitFor();
  const video = page.locator('.surface video');
  const paused = await video.evaluate(video => {
    window.seeks = 0;
    video.addEventListener('seeking', () => ++window.seeks);
    window.localSlices = [];
    const slice = File.prototype.slice;
    File.prototype.slice = function (start, end, ...args) {
      if (this.name === 'Rehearsal.mkv') window.localSlices.push([start, end]);
      return slice.call(this, start, end, ...args);
    };
    return video.currentTime;
  });
  const probes = [];
  page.on('request', request => { if (request.headers().range) probes.push(request.url()); });
  await page.context().setOffline(true);
  const box = await page.getByRole('slider', { name: 'Seek', exact: true }).boundingBox();
  async function hover() {
    await page.mouse.move(box.x + box.width * 0.8, box.y + box.height / 2);
    await page.waitForFunction(() => {
      const image = document.querySelector('.seek-preview img');
      if (!image?.complete || image.naturalWidth !== 160) return false;
      const context = document.createElement('canvas').getContext('2d');
      context.drawImage(image, 0, 0, 1, 1);
      const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
      return b > 175 && r < 50 && g < 50;
    });
  }
  await hover();
  const slices = await page.evaluate(() => window.localSlices.filter(([start]) => start > 8 * 1024 * 1024));
  assert.equal(slices.length, 1);
  assert.ok(slices[0][1] - slices[0][0] <= 512 * 1024);
  await page.mouse.move(0, 0);
  await page.locator('.seek-preview').waitFor({ state: 'detached' });
  await hover();
  assert.equal(await page.evaluate(() => window.localSlices.filter(([start]) => start > 8 * 1024 * 1024).length), 1);
  assert.deepEqual(probes, []);
  assert.equal(await video.evaluate(v => v.currentTime), paused);
  assert.equal(await page.evaluate(() => window.seeks), 0);
});

test('touch fullscreen on an Apple tablet adjusts the decoded audio behind MSE video', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 1080, height: 830 },
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Safari/605.1.15' });
  const directory = await mkdtemp(join(tmpdir(), 'mm-touch-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const movie = join(directory, 'tone.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=15:d=25',
    '-f', 'lavfi', '-i', 'sine=frequency=480:duration=25', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', movie]);
  await page.goto('http://127.0.0.1:' + server.address().port);
  const control = name => page.getByRole('button', { name, exact: true });
  await page.getByLabel('Media files').setInputFiles(movie);
  await control('Start playback').tap();
  await control('Enter immersive view').tap();
  await page.waitForFunction(() => document.fullscreenElement && window.AVPlayer?.Instances.some(p => p.getAudioOutputNode()));
  assert.ok(await page.evaluate(() => window.AVPlayer.Instances.some(p => p.getPlaybackPaths().videoDecoder === 'MSE')));
  const amplitude = () => page.evaluate(async () => {
    const output = window.AVPlayer.Instances.map(p => p.getAudioOutputNode()).find(Boolean);
    const meter = output.context.createAnalyser();
    meter.fftSize = 4096;
    output.connect(meter);
    try {
      await new Promise(resolve => setTimeout(resolve, 200));
      const samples = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(samples);
      return Math.sqrt(samples.reduce((sum, value) => sum + value * value, 0) / samples.length);
    } finally { output.disconnect(meter); }
  });
  await outputTone(page, 480);
  const before = await amplitude();
  assert.ok(before > .01);
  await page.locator('.mm-vol-group button').tap();
  const volume = page.locator('.mm-vol-group[data-volume-open] .mm-vol-pct');
  assert.equal(await volume.innerText(), '100');
  assert.ok(await volume.evaluate(label => label.getBoundingClientRect().height <= parseFloat(getComputedStyle(label).lineHeight) + 1));
  const session = await page.context().newCDPSession(page);
  const drag = async x => {
    for (const [type, y] of [['touchStart', 270], ['touchMove', 446], ['touchEnd', 0]]) {
      await session.send('Input.dispatchTouchEvent', { type, touchPoints: y ? [{ x, y }] : [] });
    }
  };
  await drag(810);
  await page.waitForFunction(() => document.querySelector('.level-volume').value === '58');
  await outputTone(page, 480);
  const ratio = await amplitude() / before;
  assert.ok(Math.abs(ratio - .58) < .08, 'Measured audio amplitude ratio ' + ratio);
  await drag(210);
  await page.locator('.stage .picture-dimmer').waitFor();
  assert.ok(await page.evaluate(() => document.fullscreenElement?.contains(document.querySelector('.stage .controls'))));
});

test('touch fullscreen follows video dimensions and releases orientation on system and player exits', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 390, height: 800 } });
  await page.addInitScript(() => {
    window.rotations = [];
    Object.defineProperties(screen.orientation, {
      lock: { value: async value => { window.rotations.push(value); } },
      unlock: { value: () => { window.rotations.push('release'); } },
    });
  });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const control = name => page.getByRole('button', { name, exact: true });
  for (const [size, direction] of [['160x90', 'landscape'], ['90x160', 'portrait']]) {
    const buffer = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=' + size + ':r=8:d=16',
      '-c:v', 'libvpx', '-f', 'webm', '-']);
    await page.getByLabel('Media files').setInputFiles({ name: direction + '.webm', mimeType: 'video/webm', buffer });
    await control('Start playback').tap();
    await control('Enter immersive view').tap();
    await page.waitForFunction(mode => document.fullscreenElement === document.querySelector('.stage') &&
      window.rotations.at(-1) === mode, direction);
    if (direction === 'portrait') await control('Exit immersive view').tap();
    else await page.evaluate(() => document.exitFullscreen());
    await page.waitForFunction(() => !document.fullscreenElement && window.rotations.at(-1) === 'release');
    await control('Enter immersive view').waitFor();
    if (direction === 'portrait') {
      await control('Enter immersive view').tap();
      await page.waitForFunction(() => document.fullscreenElement && window.rotations.at(-1) === 'portrait');
      await control('Back').tap();
      await page.waitForFunction(() => !document.fullscreenElement && window.rotations.at(-1) === 'release');
      await control('Enter immersive view').waitFor();
      assert.equal(await page.locator('.surface video').count(), 1);
    }
    await control('Stop playback').tap();
  }
  assert.deepEqual(await page.evaluate(() => window.rotations), ['landscape', 'release', 'portrait', 'release', 'portrait', 'release']);
  await page.evaluate(() => localStorage.setItem('mediamanager.autoFullscreen', 'true'));
  await page.reload();
  const buffer = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x90:r=8:d=16',
    '-c:v', 'libvpx', '-f', 'webm', '-']);
  await page.getByLabel('Media files').setInputFiles({ name: 'automatic.webm', mimeType: 'video/webm', buffer });
  await control('Start playback').tap();
  await page.waitForFunction(() => document.fullscreenElement === document.querySelector('.stage') && window.rotations.at(-1) === 'landscape');
  await control('Pause').tap();
  await openPanel(page, 'settings');
  for (const [label, expected] of [['Portrait', 'portrait'], ['Landscape', 'landscape'], ['Automatic', 'auto']]) {
    await page.getByRole('button', { name: /Fullscreen orientation/ }).tap();
    await page.getByRole('option', { name: label, exact: true }).tap();
    await page.waitForFunction(mode => localStorage.getItem('mediamanager.fullscreenOrientation') === mode &&
      window.rotations.at(-1) === (mode === 'auto' ? 'landscape' : mode), expected);
  }
  await closePanel(page);
  await control('Exit immersive view').tap();
  await page.waitForFunction(() => !document.fullscreenElement && window.rotations.at(-1) === 'release');
  await control('Stop playback').tap();
});

test('browser WebVTT clears the visible controls and preserves positioned cues', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 390, height: 844 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const control = name => page.getByRole('button', { name, exact: true });
  const movie = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=180x320:r=8:d=18',
    '-an', '-c:v', 'libvpx', '-threads', '1', '-g', '8', '-f', 'webm', '-']);
  const subtitles = 'WEBVTT\n\n00:00:00.000 --> 00:00:10.000\nOpening caption\n\n' +
    '00:00:10.000 --> 00:00:17.900 line:15%\nLabel at the top\n';
  await page.getByLabel('Media files').setInputFiles([
    { name: 'Coast.webm', mimeType: 'video/webm', buffer: movie },
    { name: 'Coast.en.vtt', mimeType: 'text/vtt', buffer: Buffer.from(subtitles) },
  ]);
  await control('Start playback').tap();
  await control('Pause').tap();
  await openPanel(page, 'tracks');
  await chooseTrack(page.getByRole('group', { name: 'Subtitles' }), 'Coast.en.vtt');
  await closePanel(page);
  await page.locator('video[data-plain-captions]').waitFor();
  for (const [width, height] of [[390, 844], [568, 260], [844, 390]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => document.querySelector('.stage').hasAttribute('data-short-picture') === (innerHeight < 300));
    const controls = await page.locator('.controls').boundingBox();
    // Platform captions live in a closed shadow tree. Look for actual lettering on the blue frame.
    const strip = PNG.sync.read(await page.screenshot({ clip: {
      x: Math.floor(width / 4), y: Math.floor(controls.y - 56), width: Math.floor(width / 2), height: 56,
    } }));
    let bright = 0;
    for (let i = 0; i < strip.data.length; i += 4) {
      if (strip.data[i] > 170 && strip.data[i + 1] > 170 && strip.data[i + 2] > 170) bright++;
    }
    assert.ok(bright > 20, 'Expected visible text above the playback controls at ' + width);
  }
  await page.locator('.surface video').evaluate(video => { video.currentTime = 12; });
  await page.waitForFunction(() => {
    const video = document.querySelector('.surface video');
    return video.textTracks[0].activeCues?.[0]?.line === 15 && !video.hasAttribute('data-plain-captions');
  });
});

test('a paused software picture follows rotation and keeps plain captions above the controls', { timeout: 60000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 390, height: 844 } });
  // Keep the software rotation test on the fallback path even when Chromium supports AVC in MSE.
  await page.addInitScript(() => {
    Reflect.deleteProperty(window, 'MediaSource');
    Reflect.deleteProperty(window, 'ManagedMediaSource');
  });
  const errors = [];
  page.on('pageerror', error => errors.push(error));
  await page.goto('http://127.0.0.1:' + server.address().port);
  const control = name => page.getByRole('button', { name, exact: true });
  const buffer = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=blue:s=180x320:r=8:d=20',
    '-f', 'srt', '-i', 'pipe:0', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:s', 'srt', '-disposition:s:0', 'default',
    '-f', 'matroska', '-'], { input: '1\n00:00:00,000 --> 00:00:19,000\nA long line of dialogue beside the shoreline.\n\n' });
  await page.getByLabel('Media files').setInputFiles({ name: 'Coast.mkv', mimeType: 'video/x-matroska', buffer });
  await control('Start playback').tap();
  const cue = page.locator('.ASS-dialogue').first();
  await cue.waitFor();
  await page.waitForFunction(() => document.querySelector('.stage').clientHeight > 500);
  await control('Pause').tap();
  await control('Play').waitFor();
  for (const [width, height] of [[390, 844], [844, 390], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const canvas = document.querySelector('.avplayer-canvas'), stage = document.querySelector('.stage');
      return canvas.width === stage.clientWidth && canvas.height === stage.clientHeight &&
        (innerWidth > innerHeight ? stage.clientHeight < 390 : stage.clientHeight > 500);
    });
    const controls = await page.locator('.controls').boundingBox(), subtitle = await cue.boundingBox();
    assert.ok(controls.y + controls.height <= height);
    assert.ok(subtitle.x >= 0 && subtitle.x + subtitle.width <= width && subtitle.y + subtitle.height <= controls.y);
    assert.ok(await control('Play').isVisible());
    await page.getByRole('button', { name: /^Playback speed / }).tap();
    const speeds = page.getByRole('listbox', { name: 'Playback speed' });
    const speedBox = await speeds.locator('..').boundingBox();
    assert.ok(speedBox.width === 172 && speedBox.height <= 368 && speedBox.x >= 14 && speedBox.x + speedBox.width <= width - 14);
    assert.equal(await speeds.getByRole('option').count(), 8);
    assert.equal(await speeds.getByRole('option', { selected: true }).textContent(), '1.0x');
    await page.keyboard.press('End');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '0.5x');
    await page.keyboard.press('Home');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '4.0x');
    const positions = await speeds.getByRole('option').evaluateAll(rows => rows.map(row => [row.offsetLeft, row.offsetTop]));
    assert.ok(positions.every(([x, y], i) => x === positions[0][0] && (!i || y > positions[i - 1][1])));
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.evaluate(() => document.activeElement.textContent), '3.5x');
    assert.ok(await speeds.getByRole('option', { name: '3.5x' }).evaluate(node =>
      getComputedStyle(node).outlineOffset === '-2px' && getComputedStyle(node).outlineColor === 'rgba(0, 0, 0, 0)'));
    await page.keyboard.press('Escape');
    await speeds.waitFor({ state: 'detached' });
  }
  assert.deepEqual(errors, []);
});

test('switches subtitles without jumping to the next keyframe in a Matroska file without cues', { timeout: 45000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', hasTouch: true, viewport: { width: 390, height: 844 } });
  await page.goto('http://127.0.0.1:' + server.address().port);
  const buffer = execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=320x180:r=12:d=24',
    '-f', 'srt', '-i', 'pipe:0', '-map', '0:v', '-map', '1:s', '-map', '1:s',
    '-c:v', 'libx264', '-g', '120', '-preset', 'ultrafast', '-c:s', 'srt', '-disposition:s:0', 'default',
    '-metadata:s:s:0', 'title=Main', '-metadata:s:s:1', 'title=Translation', '-cluster_time_limit', '350',
    '-f', 'matroska', '-'], { maxBuffer: 8 * 1024 * 1024, input: '1\n00:00:00,000 --> 00:00:23,000\nNightfall\n\n' });
  await page.getByLabel('Media files').setInputFiles({ name: 'Evening.mkv', mimeType: 'video/x-matroska', buffer });
  const control = name => page.getByRole('button', { name, exact: true });
  await control('Start playback').tap();
  // The pipe muxer has neither a final duration nor a seekable UI range.
  const position = () => page.evaluate(() => Number(AVPlayer.Instances[0].currentTime));
  await page.waitForFunction(() => Number(window.AVPlayer?.Instances[0]?.currentTime) >= 1500);
  await control('Pause').tap();
  await control('Play').waitFor();
  const before = await position();
  await control('Audio and subtitles').tap();
  const drawer = page.locator('[data-player-drawer=open]');
  const anchor = await control('Audio and subtitles').boundingBox();
  assert.ok(Math.abs((await drawer.boundingBox()).y - anchor.y - anchor.height - 8) <= 1);
  await control('Subtitle track Main').tap();
  assert.ok(Math.abs((await page.getByRole('dialog', { name: 'Subtitle track' }).boundingBox()).y - anchor.y - anchor.height - 8) <= 1);
  await page.getByRole('option', { name: 'Translation', exact: true }).tap();
  await control('Subtitle track Translation').waitFor();
  await control('Play').waitFor();
  const after = await position();
  assert.ok(Math.abs(after - before) < 250, 'Paused time moved from ' + before + ' to ' + after);
  await page.locator('.ASS-dialogue').filter({ hasText: 'Nightfall' }).first().waitFor();
});

test('disambiguates touch playback, lock, immersion and window gestures on a phone', { timeout: 60000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 400, height: 800 }, hasTouch: true });
  await page.addInitScript(() => {
    window.movie = { title: 'Panorama.mkv', trackRevision: 1, duration: 900, time: 120, paused: false, ended: false,
      displayAspect: 1.7778, levels: { rate: 1.25, volume: 20, muted: false } };
    window.seeks = [];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'host_navigation') { window.navigationState = args; return { brightness: args.brightness ?? 35 }; }
      if (name === 'playback_status') return structuredClone(window.movie);
      if (name === 'playback_tracks') return { revision: 1, tracks: [] };
      if (name === 'fullscreen') { window.full = args.enabled; return; }
      if (name === 'seek') { window.seeks.push(args.seconds); return; }
      if (name === 'set_paused') { window.movie.paused = args.paused; return; }
      if (name === 'playback_level') { window.movie.levels[args.key] = args.value; return; }
      if (name === 'stop') { window.movie = { title: null, paused: true, ended: false, time: 0, duration: 0 }; return; }
      throw Error('Unexpected native command ' + name);
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native&mobile');
  const control = name => page.getByRole('button', { name, exact: true });
  await control('Pause').waitFor();
  await control('Enter immersive view').tap();
  await page.waitForFunction(() => window.full && window.navigationState?.orientation === 'landscape');
  await page.evaluate(() => { window.movie.displayAspect = 1; });
  await page.waitForFunction(() => window.full && !window.navigationState.orientation);
  await page.evaluate(() => { window.movie.displayAspect = .75; });
  await page.waitForFunction(() => window.navigationState.orientation === 'portrait');
  const session = await page.context().newCDPSession(page);
  const input = (type, ...points) => session.send('Input.dispatchTouchEvent', {
    type, touchPoints: points.map(([x, y], id) => ({ id, x, y })),
  });
  const start = (x, y = 300) => input('touchStart', [x, y]);
  const drag = (x, y = 300) => input('touchMove', [x, y]);
  const up = () => input('touchEnd');
  const tap = async x => { await start(x); await up(); };
  await start(200);
  await page.waitForFunction(() => window.movie.levels.rate === 2.5);
  const boost = page.locator('.playback-boost');
  assert.equal(await boost.evaluate(node => getComputedStyle(node).animationName), 'none');
  assert.equal(await boost.locator('span').evaluate(node => getComputedStyle(node).animationDuration), '0.8s');
  await drag(305);
  await up();
  await boost.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.movie.levels.rate === 1.25);
  assert.equal(await page.evaluate(() => window.movie.paused), false);
  await start(200);
  await page.waitForFunction(() => window.movie.levels.rate === 2.5);
  await page.evaluate(() => window.dispatchEvent(new Event('blur')));
  await up();
  await page.waitForFunction(() => window.movie.levels.rate === 1.25);
  await tap(200);
  await page.locator('.native-stage.inactive').waitFor();
  await start(80);
  await drag(280);
  await page.locator('.transport-feedback').waitFor();
  const slider = page.locator('.timeline-scrubber input');
  await page.locator('.native-stage:not(.inactive) .timeline-scrubber[data-dragging]').waitFor();
  assert.equal(await slider.inputValue(), '165');
  assert.equal(await page.locator('.timeline-row .time').innerText(), '2:45');
  await drag(280, 96);
  await page.locator('.seek-cancel[data-active]').waitFor();
  assert.equal(await slider.inputValue(), '120');
  await up();
  await page.locator('.seek-cancel').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.seeks), []);
  await start(80);
  await drag(280);
  await input('touchStart', [280, 300], [300, 310]);
  await up();
  await page.locator('.seek-cancel').waitFor({ state: 'detached' });
  assert.deepEqual(await page.evaluate(() => window.seeks), []);
  await start(80);
  await drag(280);
  await drag(280, 96);
  await page.locator('.seek-cancel[data-active]').waitFor();
  await drag(280);
  await page.locator('.seek-cancel:not([data-active])').waitFor();
  assert.equal(await slider.inputValue(), '165');
  assert.deepEqual(await page.evaluate(() => window.seeks), []);
  await up();
  await page.waitForFunction(() => window.seeks.length === 1);
  assert.deepEqual(await page.evaluate(() => window.seeks), [165]);
  await start(300); await drag(300, 100);
  const level = page.locator('.gesture-level[data-active]');
  assert.equal(await level.getAttribute('aria-valuenow'), '70');
  assert.ok((await level.boundingBox()).x > 320);
  await up();
  await page.waitForFunction(() => window.movie.levels.volume === 70);
  await start(80); await drag(80, 100);
  assert.equal(await level.getAttribute('aria-valuenow'), '85');
  assert.ok((await level.boundingBox()).x < 60);
  assert.equal(await page.locator('.transport-feedback').count(), 0);
  await up();
  await level.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.navigationState.brightness === 85);
  await tap(80); await tap(81); await tap(82);
  await page.waitForFunction(() => window.seeks.length === 3);
  assert.deepEqual(await page.evaluate(() => window.seeks), [165, 115, 110]);
  await control('Forward 5 s').tap();
  await control('Forward 5 s').tap();
  await control('Back 5 s').tap();
  await page.waitForFunction(() => window.seeks.length === 6);
  assert.deepEqual(await page.evaluate(() => window.seeks.slice(-3)), [115, 120, 115]);
  // The first and last 8% are enough to land on an opening without touching system edges.
  await start(32); await drag(368);
  assert.match(await page.locator('.transport-feedback').innerText(), /^\+1:30/);
  await drag(380);
  await up();
  await start(367); await drag(27); await up();
  await start(32); await drag(370); await drag(232); await up();
  await page.waitForFunction(() => window.seeks.length === 9);
  assert.deepEqual(await page.evaluate(() => window.seeks.slice(-3)), [210, 30, 165]);
  await start(3); await drag(370); await up();
  await start(80); await drag(150, 230); await up();
  assert.equal(await page.evaluate(() => window.seeks.length), 9);
  await tap(200); await tap(200);
  await control('Play').waitFor();
  await page.locator('.playback-flash[data-action=pause]').waitFor();
  assert.equal(await page.locator('.playback-flash').evaluate(node => {
    return node.offsetWidth >= 48 && node.offsetWidth === node.offsetHeight && getComputedStyle(node).pointerEvents === 'none';
  }), true);
  assert.equal(await page.evaluate(() => window.full), true, 'Touch double tap must only toggle playback');
  await tap(210);
  await page.locator('.native-stage.inactive').waitFor();
  await tap(220);
  await page.locator('.native-stage:not(.inactive)').waitFor();
  await control('Lock controls').tap();
  await control('Unlock controls').waitFor();
  assert.equal(await page.evaluate(() => window.full), true, 'Lock should preserve immersion');
  assert.equal(await page.locator('.native-stage button:visible').count(), 1);
  await tap(200); await tap(200);
  assert.equal(await page.evaluate(() => window.full), true, 'Locked touches should leave window geometry unchanged');
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await control('Play').waitFor();
  assert.equal(await page.evaluate(() => window.full), true);
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await page.waitForFunction(() => !window.full && !window.navigationState.hidden && !window.navigationState.orientation);
  await control('Stop playback').tap();
  await page.waitForFunction(() => window.navigationState.brightness === undefined);
});

test('switches native tracks by kind and discards late results after reopening the same title', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 720 } });
  await page.addInitScript(() => {
    window.trackRevision = 1;
    window.trackRequests = [];
    window.trackReads = 0;
    const tracks = [
      { kind: 'audio', id: 1, title: 'Main', language: 'eng', selected: true },
      { kind: 'audio', id: 2, title: 'Commentary', language: 'fra', selected: false },
      ...['ara', 'ces', 'dan', 'deu', 'ell', 'fra', 'por', 'kor'].map((language, index) =>
        ({ kind: 'subtitle', id: index + 10, title: language, language, selected: false })),
      { kind: 'subtitle', id: 1, title: null, language: 'eng', selected: true },
    ];
    const chapters = [[{ start: 0, title: 'Opening' }, { start: 8, title: 'Finale' }], [{ start: 0, title: 'New chapter' }]];
    window.__TAURI_INTERNALS__ = { invoke: async (name, args) => {
      if (name === 'playback_status') return { title: 'Movie.mkv', trackRevision: window.trackRevision,
        paused: true, ended: false, time: 4, duration: 12 };
      if (name === 'playback_tracks') {
        window.trackReads++;
        const revision = window.trackRevision;
        const result = { revision, chapters: chapters[revision - 1] ?? [], tracks: revision === 1 ? structuredClone(tracks)
          : [{ kind: 'audio', id: 1, title: 'Original', language: 'eng', selected: true },
            { kind: 'subtitle', id: 1, title: 'Replacement', language: null, selected: true }] };
        if (window.delayTracks && revision === 1) await new Promise(resolve => { window.releaseTracks = resolve; });
        return result;
      }
      if (name === 'playback_track_delay') {
        (window.delayRequests ??= []).push(args);
        if (args.revision !== window.trackRevision || args.milliseconds === 91) throw Error('Rejected');
        return;
      }
      if (name === 'select_playback_track') {
        window.trackRequests.push(args);
        if (args.revision !== window.trackRevision) throw Error('Stale movie');
        for (const track of tracks) if (track.kind === args.kind) track.selected = track.id === args.id;
        return;
      }
      throw Error('Unexpected native command ' + name);
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?native`);
  const slider = page.getByRole('slider', { name: 'Seek' });
  const bounds = await slider.boundingBox();
  await page.mouse.move(bounds.x + bounds.width * 0.9, bounds.y + bounds.height / 2);
  await page.locator('.seek-preview .chapter').filter({ hasText: 'Finale' }).waitFor();
  assert.equal(await slider.getAttribute('aria-valuetext'), '0:04 of 0:12, Opening');
  await openPanel(page, 'tracks');
  const audio = page.getByRole('button', { name: /Audio track Main · English/ });
  await audio.press('ArrowDown');
  await page.getByRole('option', { name: 'Commentary · French' }).press('Enter');
  await page.getByRole('button', { name: /Audio track Commentary · French/ }).waitFor();
  await page.getByRole('button', { name: /Subtitle track Track 1 · English/ }).click();
  assert.deepEqual((await page.getByRole('option').allTextContents()).slice(0, 3), ['Off', 'Track 1 · English', 'Arabic']);
  assert.equal(await page.getByRole('option', { selected: true }).innerText(), 'Track 1 · English');
  await page.getByRole('option', { name: 'Off', exact: true }).click();
  await page.getByRole('button', { name: 'Subtitle track Off' }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.trackRequests), [
    { revision: 1, kind: 'audio', id: 2 }, { revision: 1, kind: 'subtitle', id: 0 },
  ]);
  assert.equal(await page.evaluate(() => window.trackReads), 3);
  const audioDelay = page.getByRole('spinbutton', { name: 'Audio delay (ms)' });
  const captionDelay = page.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
  await audioDelay.fill('41');
  await audioDelay.locator('xpath=../..').getByRole('button', { name: 'Increase by 50 ms' }).click();
  await page.getByRole('alert').filter({ hasText: 'Could not apply the delay' }).waitFor();
  assert.equal(await audioDelay.inputValue(), '41');
  await captionDelay.fill('-100001');
  await page.getByRole('alert').filter({ hasText: 'whole number' }).waitFor();
  await captionDelay.fill('-99999');
  const controls = captionDelay.locator('xpath=../..');
  await controls.getByRole('button', { name: 'Decrease by 50 ms' }).click();
  assert.equal(await captionDelay.inputValue(), '-100000');
  assert.ok(await captionDelay.evaluate(input => input.scrollWidth <= input.clientWidth), 'Show the sign and every digit at the delay limit');
  assert.equal(await controls.getByRole('button', { name: 'Decrease by 50 ms' }).isDisabled(), true);
  await controls.getByRole('button', { name: 'Reset to zero' }).click();
  assert.deepEqual(await page.evaluate(() => window.delayRequests), [
    { revision: 1, kind: 'audio', milliseconds: 41 }, { revision: 1, kind: 'audio', milliseconds: 91 },
    { revision: 1, kind: 'subtitle', milliseconds: -99999 }, { revision: 1, kind: 'subtitle', milliseconds: -100000 },
    { revision: 1, kind: 'subtitle', milliseconds: 0 },
  ]);
  await page.evaluate(() => { window.delayTracks = true; });
  await page.getByRole('button', { name: 'Subtitle track Off' }).click();
  const off = page.getByRole('option', { name: 'Off', exact: true });
  const box = await off.boundingBox();
  const pointer = { pointerType: 'mouse', clientX: Math.round(box.x + box.width / 2), clientY: Math.round(box.y + box.height / 2) };
  await page.mouse.move(pointer.clientX, pointer.clientY);
  await page.keyboard.press('ArrowDown');
  await off.dispatchEvent('pointermove', pointer);
  assert.equal(await page.locator('[role=option]:focus').innerText(), 'Track 1 · English',
    'A stationary cursor cannot change the pending keyboard selection');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => !!window.releaseTracks);
  assert.deepEqual(await page.evaluate(() => window.trackRequests.at(-1)), { revision: 1, kind: 'subtitle', id: 1 });
  const pending = page.getByRole('button', { name: 'Subtitle track Off' });
  assert.equal(await pending.evaluate(button => button === document.activeElement), true);
  assert.equal(await pending.getAttribute('aria-disabled'), 'true');
  await page.keyboard.press('ArrowDown');
  assert.equal(await page.getByRole('listbox').count(), 0);
  await closePanel(page);
  await page.mouse.move(bounds.x + bounds.width * 0.9, bounds.y + bounds.height / 2);
  await page.locator('.seek-preview .chapter').filter({ hasText: 'Finale' }).waitFor();
  await page.evaluate(() => { window.trackRevision = 2; });
  await page.waitForFunction(() => window.trackReads === 5);
  await page.locator('.seek-preview').waitFor({ state: 'detached' });
  await openPanel(page, 'tracks');
  await page.getByRole('button', { name: 'Subtitle track Replacement' }).waitFor();
  await page.evaluate(() => window.releaseTracks());
  assert.equal(await page.getByRole('button', { name: /Audio track/ }).count(), 0);
  assert.equal(await page.locator('.static-track bdi').innerText(), 'Original · English');
  const starts = await page.locator('.native-tracks').evaluate(panel =>
    [...panel.querySelectorAll('.static-track span, .static-track bdi, .choice-kind, .choice-trigger span[dir]')]
      .map(label => label.getBoundingClientRect().left));
  assert.equal(starts.length, 4);
  assert.ok(Math.max(...starts) - Math.min(...starts) < 1, 'Fixed and selectable tracks share a text column on narrow screens');
  assert.equal(await slider.getAttribute('aria-valuetext'), '0:04 of 0:12, New chapter');
  await closePanel(page);
  await page.evaluate(() => { window.trackRevision = 3; });
  await page.waitForFunction(() => window.trackReads === 6);
  await page.mouse.move(bounds.x + bounds.width * 0.9, bounds.y + bounds.height / 2);
  await page.locator('.seek-preview .time').filter({ hasText: '0:10' }).waitFor();
  assert.equal(await page.locator('.seek-preview img, .seek-preview .chapter').count(), 0);
  assert.equal(await slider.getAttribute('aria-valuetext'), '0:04 of 0:12');
  assert.equal(await page.getByRole('alert').count(), 0);
});

test('keeps native controls reachable with a long title and a track list on a narrow phone', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 274, height: 488 }, deviceScaleFactor: 2.625, hasTouch: true });
  const title = 'MediaManager Colors with multiple commentary recordings.mkv';
  const pageErrors = [];
  page.on('pageerror', error => pageErrors.push(error));
  await page.addInitScript(title => {
    let subtitle = 0;
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === 'host_navigation') { window.navigationState = args; return; }
      if (command === 'playback_status') return { title, trackRevision: 1, time: 4, duration: 60, paused: true,
        safeAreaPixels: { top: 128, right: 0, bottom: 63, left: 0 } };
      if (command === 'choose_file') throw Error('The selected document is unavailable.');
      if (command === 'select_playback_track' && args.kind === 'subtitle') { subtitle = args.id; return; }
      if (command === 'playback_tracks') return { revision: 1, tracks: [
        ...Array.from({ length: 20 }, (_, i) => ({
          kind: 'audio', id: i + 1, title: 'Commentary recording ' + (i + 1), language: null, selected: i === 0,
        })),
        ...['Left', 'Right'].map((title, i) => ({ kind: 'subtitle', id: i + 1, title, language: null, selected: subtitle === i + 1 })),
      ] };
      throw Error('Unexpected native command ' + command);
    } };
  }, title);
  await page.goto(`http://127.0.0.1:${server.address().port}/?native&mobile`);
  await page.waitForFunction(() => window.navigationState?.enabled);
  assert.deepEqual(await page.evaluate(() => window.navigationState), {
    enabled: true, light: false, hidden: false, rtl: false, locale: await page.locator('html').getAttribute('lang'),
  });
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('host-insets-changed', {
      detail: { top: 63, right: 0, bottom: 42, left: 21, keyboard: 0 },
    }));
    window.dispatchEvent(new CompositionEvent('compositionstart'));
  });
  await page.waitForFunction(() => window.navigationState?.enabled === false);
  await page.evaluate(() => window.dispatchEvent(new CompositionEvent('compositionend')));
  await page.waitForFunction(() => window.navigationState?.enabled);
  const strip = page.getByRole('group', { name: title, exact: true });
  const heading = page.getByRole('heading', { name: title, exact: true });
  await heading.waitFor();
  for (const width of [320, 274]) {
    await page.setViewportSize({ width, height: 488 });
    await page.waitForFunction(() => {
      const strip = document.querySelector('.native-header');
      const title = strip.querySelector('h1').getBoundingClientRect();
      const tools = strip.querySelector('.player-tools').getBoundingClientRect();
      return title.top >= tools.bottom && title.width >= strip.clientWidth - 24;
    });
  }
  await strip.focus();
  assert.ok(await strip.evaluate(node => node.matches(':focus') && node.tabIndex === -1));
  await page.keyboard.press('Tab');
  assert.ok(await strip.getByRole('button', { name: 'Stop playback' }).evaluate(node => node.matches(':focus')));
  await strip.getByRole('button', { name: 'Open file', exact: true }).waitFor();
  await strip.getByRole('button', { name: 'Playback settings', exact: true }).waitFor();
  assert.equal(await page.locator('[data-player-drawer="open"]').count(), 0);
  assert.equal(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight / 2)?.tagName), 'MAIN');
  assert.equal(await page.evaluate(() => document.elementFromPoint(innerWidth / 2, innerHeight * .35)?.tagName), 'MAIN');
  for (const control of await page.locator('.native-header button:visible').all()) {
    const box = await control.boundingBox();
    assert.ok(box.width >= 44 && box.x >= 0 && box.x + box.width <= 274);
  }
  const settingsButton = page.getByRole('button', { name: 'Playback settings' });
  const anchorBox = await settingsButton.boundingBox();
  const headingBox = await heading.boundingBox();
  assert.ok(headingBox.y >= anchorBox.y + anchorBox.height);
  await settingsButton.tap();
  const drawer = page.locator('[data-player-drawer="open"]');
  const compact = await drawer.boundingBox();
  assert.equal(await drawer.getByRole('button', { name: 'Close playback panel' }).count(), 0);
  assert.ok(await drawer.evaluate(panel => {
    const title = panel.querySelector('h2').getBoundingClientRect();
    const icon = panel.querySelector('.player-directory button svg').getBoundingClientRect();
    return Math.abs(title.left - icon.left) <= 1;
  }));
  assert.equal(await drawer.getAttribute('data-side'), 'below');
  assert.deepEqual(await heading.boundingBox(), headingBox);
  assert.ok(Math.abs(compact.y - headingBox.y - headingBox.height - 8) <= 1);
  assert.ok(compact.x >= 0 && compact.x + compact.width <= 274 && compact.y + compact.height <= 488);
  const tracks = drawer.getByRole('button', { name: 'Audio and subtitles' });
  await tracks.locator('bdi').waitFor();
  assert.ok(await tracks.evaluate(row => {
    const label = row.querySelector('span'), value = row.querySelector('bdi');
    return label.offsetHeight <= Math.ceil(parseFloat(getComputedStyle(label).lineHeight)) &&
      label.scrollWidth === label.clientWidth && label.getBoundingClientRect().bottom <= value.getBoundingClientRect().top;
  }), 'The track name fits on one line above the current selection');
  await tracks.tap();
  const folded = await drawer.boundingBox();
  const transportEdge = await page.locator('.controls').evaluate(node => node.getBoundingClientRect().bottom);
  const before = await drawer.evaluate(node => {
    const pane = node.querySelector('[data-group=tracks]');
    pane.scrollTop = 24;
    return pane.scrollTop;
  });
  assert.ok(before > 0);
  await page.getByRole('button', { name: 'Expand panel' }).tap();
  const expanded = await drawer.boundingBox();
  const after = await drawer.evaluate(node => {
    const pane = node.querySelector('[data-group=tracks]');
    const button = node.querySelector('.resize-panel');
    const face = getComputedStyle(button);
    return { top: pane.scrollTop, end: pane.scrollHeight - pane.clientHeight, width: button.offsetWidth,
      height: button.offsetHeight, clip: face.backgroundClip, image: face.backgroundImage };
  });
  assert.ok(Math.abs(after.top - Math.min(after.end, before)) <= 1, JSON.stringify(after));
  assert.ok(after.width >= 44 && after.height >= 44);
  assert.equal(after.image, 'none');
  assert.equal(after.clip, 'padding-box');
  await drawer.evaluate(node => { node.querySelector('[data-group=tracks]').scrollTop = 0; });
  const nativePanel = node => {
    const style = getComputedStyle(node);
    const color = document.createElement('canvas').getContext('2d');
    color.fillStyle = style.backgroundColor;
    color.fillRect(0, 0, 1, 1);
    return { blur: style.backdropFilter || style.webkitBackdropFilter || 'none',
      boundedEdge: style.boxShadow === 'none' && style.outlineStyle === 'solid' && parseFloat(style.outlineWidth) > 0,
      opaque: color.getImageData(0, 0, 1, 1).data[3] === 255 };
  };
  assert.deepEqual(await drawer.evaluate(nativePanel), { blur: 'none', boundedEdge: true, opaque: true });
  assert.ok(Math.abs(expanded.y - compact.y) <= 1 && expanded.y + expanded.height <= 488);
  assert.ok(expanded.height > folded.height && expanded.y + expanded.height <= transportEdge);
  assert.ok(await page.locator('.controls').isHidden());
  assert.equal(await page.getByRole('button', { name: 'Subtitle track Off' }).evaluate(element => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
  }), true);
  await drawer.locator('.resize-panel').tap();
  assert.ok(await page.locator('.controls').isVisible());
  assert.deepEqual(await drawer.boundingBox(), folded);
  await closePanel(page);
  await page.getByRole('button', { name: 'Open file' }).tap();
  await page.getByRole('alert').waitFor();
  for (const dir of ['ltr', 'rtl']) {
    await page.evaluate(dir => { document.documentElement.dir = dir; }, dir);
    const [header, alert, transport] = await Promise.all(['.native-header', '.native-error', '.controls']
      .map(selector => page.locator(selector).boundingBox()));
    assert.equal(header.y, 36);
    assert.equal(header.x, 20);
    const titleBox = await heading.boundingBox();
    assert.ok(titleBox.y + titleBox.height <= alert.y);
    assert.ok(header.y + header.height <= alert.y && alert.y + alert.height <= transport.y);
    await openPanel(page, 'tracks');
    assert.equal(await page.locator('[data-player-drawer=open]').count(), 1);
    const track = page.getByRole('button', { name: 'Audio track Commentary recording 1', exact: true });
    await track.press('ArrowDown');
    await page.keyboard.press('End');
    const sheet = page.getByRole('dialog', { name: 'Audio track' });
    assert.equal(await sheet.getAttribute('data-side'), 'below');
    assert.deepEqual(await sheet.evaluate(nativePanel), { blur: 'none', boundedEdge: true, opaque: true });
    const box = await sheet.boundingBox();
    assert.ok(box.width <= 274 - 28 && box.height <= 368 && box.y + box.height < 488);
    const last = page.getByRole('option', { name: 'Commentary recording 20', exact: true });
    assert.equal(await last.getAttribute('aria-selected'), 'false');
    assert.ok((await last.boundingBox()).height >= 48);
    assert.equal(await last.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return document.activeElement === element && element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), true);
    const filter = sheet.getByRole('searchbox', { name: 'Search' });
    const height = await sheet.evaluate(node => node.offsetHeight);
    await page.keyboard.press('/');
    await filter.and(page.locator(':focus')).waitFor();
    await filter.fill('RECORDING 2');
    assert.deepEqual(await sheet.getByRole('option').allTextContents(), ['Commentary recording 2', 'Commentary recording 20']);
    await filter.press('ArrowUp');
    await last.and(page.locator(':focus')).waitFor();
    await page.keyboard.press('Control+k');
    await filter.and(page.locator(':focus')).waitFor();
    await filter.fill('missing');
    await filter.press('Enter');
    assert.equal(await sheet.getByRole('status').innerText(), 'No matches');
    assert.equal(await sheet.evaluate(node => node.offsetHeight), height);
    await filter.press('Escape');
    assert.equal(await filter.inputValue(), '');
    assert.equal(await sheet.getByRole('option').count(), 20);
    await page.waitForFunction(rtl => window.navigationState?.rtl === rtl, dir === 'rtl');
    await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
    await sheet.waitFor({ state: 'detached' });
    assert.equal(await track.evaluate(element => document.activeElement === element), true);
    assert.equal(await drawer.count(), 1);
  }
  await page.getByRole('button', { name: 'Expand panel' }).tap();
  await page.setViewportSize({ width: 820, height: 900 });
  const button = page.getByRole('button', { name: 'Subtitle track Off' });
  // The list replaces the drawer and stays anchored to the visible transport control after rotation.
  const tabletTrigger = page.locator('.transport-menus [data-panel=tracks]');
  await tabletTrigger.waitFor();
  const anchor = await tabletTrigger.boundingBox();
  await button.press('ArrowDown');
  const popup = page.getByRole('dialog', { name: 'Subtitle track' });
  assert.equal(await popup.getByRole('searchbox').count(), 0);
  assert.equal(await popup.getAttribute('data-side'), 'above');
  const box = await popup.boundingBox();
  assert.ok(Math.abs(box.y + box.height + 8 - anchor.y) <= 1);
  assert.equal(await drawer.evaluate(panel => getComputedStyle(panel).opacity), '0');
  await page.keyboard.press('Escape');
  await button.and(page.locator(':focus')).waitFor();
  await button.tap();
  assert.equal(await popup.getAttribute('data-side'), 'above');
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 274, height: 488 });
  await button.tap();
  const right = page.getByRole('option', { name: 'Right', exact: true });
  const { x, y, width, height } = await right.boundingBox();
  // Use the physical hit point without Playwright scrolling the option first.
  await page.touchscreen.tap(x + width / 2, y + height / 2);
  await page.getByRole('button', { name: 'Subtitle track Right' }).waitFor();
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  const directoryTrack = drawer.locator('[data-go=tracks]');
  await directoryTrack.waitFor();
  assert.ok(await directoryTrack.evaluate(node => document.activeElement === node));
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await drawer.waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('button', { name: 'Playback settings' }).evaluate(node => node === document.activeElement), true);

  // The replacement document receives an already-paused playback session.
  await page.reload();
  await heading.waitFor();
  await strip.getByRole('button', { name: 'Open file', exact: true }).waitFor();
  await strip.getByRole('button', { name: 'Playback settings', exact: true }).tap();
  await page.locator('[data-player-drawer="open"]').waitFor();
  await strip.getByRole('button', { name: 'Playback settings', exact: true }).tap();
  await drawer.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 780, height: 354 });
  await page.locator('.transport-menus').getByRole('button', { name: 'Audio and subtitles' }).tap();
  await drawer.waitFor();
  assert.equal(await drawer.getByRole('button', { name: 'All playback controls' }).count(), 0);
  const groups = drawer.locator('.track-group');
  await groups.nth(1).waitFor();
  const [audioGroup, subtitleGroup] = await groups.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect()));
  assert.equal(audioGroup.x, subtitleGroup.x);
  assert.ok(audioGroup.bottom <= subtitleGroup.top);
  assert.ok(await groups.locator('.number-stepper').evaluateAll(rows => rows.length === 2 && rows.every(row =>
    row.scrollWidth <= row.clientWidth && [...row.children].every(control => control.getBoundingClientRect().height >= 44))));
  const landscapeTrack = drawer.getByRole('button', { name: 'Audio track Commentary recording 1', exact: true });
  await landscapeTrack.tap();
  const picker = page.getByRole('dialog', { name: 'Audio track' });
  assert.equal(await picker.getAttribute('data-side'), 'above');
  const side = await picker.boundingBox();
  const trigger = await page.locator('.transport-menus [data-panel=tracks]').boundingBox();
  assert.ok(side.width === 328 && side.x + side.width <= 780 - 14 && Math.abs(side.y + side.height + 8 - trigger.y) <= 1);
  for (let i = 0; i < 9; i++) await page.keyboard.press('ArrowDown');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.waitForFunction(() => document.querySelector('.choice-panel[data-side=below]')?.getBoundingClientRect().width === 328);
  await page.waitForFunction(() => {
    const active = document.activeElement;
    const list = active?.closest('[role=listbox]');
    if (!list || !active.textContent.includes('recording 10')) return false;
    const view = list.getBoundingClientRect(), row = active.getBoundingClientRect();
    return Math.abs(row.top + row.bottom - view.top - view.bottom) <= 2;
  });
  await page.keyboard.press('End');
  await page.setViewportSize({ width: 274, height: 488 });
  await page.waitForFunction(() => {
    const active = document.activeElement;
    if (!active?.closest('.choice-panel[data-side=below]') || !active.textContent.includes('recording 20')) return false;
    if (!document.querySelector('[data-panel=settings][aria-expanded=true]')?.getClientRects().length) return false;
    const box = active.getBoundingClientRect();
    return active.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  });
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await picker.waitFor({ state: 'detached' });
  assert.ok(await landscapeTrack.evaluate(node => document.activeElement === node));
  await page.waitForFunction(() => {
    const box = document.querySelector('[data-player-drawer="open"]').getBoundingClientRect();
    const title = document.querySelector('.native-header h1').getBoundingClientRect();
    return title.height > 0 && title.top >= document.querySelector('[data-panel=settings]').getBoundingClientRect().bottom &&
      Math.abs(box.top - title.bottom - 8) <= 1;
  });
  await page.touchscreen.tap(6, 250);
  await drawer.waitFor({ state: 'detached' });
  assert.deepEqual(pageErrors, []);
});

test('offers system Picture in Picture only when the current native movie supports it', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.addInitScript(() => {
    window.pipAvailable = false;
    window.pipActions = [];
    window.pipActive = false;
    window.hardwareVolume = 45;
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === 'playback_status') {
        if (window.offline) throw Error('Bridge temporarily unavailable');
        if (window.brokenOutput) throw Error('media-video-output');
        return { title: 'Movie.mkv', time: 3, duration: 14, paused: true, ended: false, trackRevision: 1,
          levels: { volume: window.hardwareVolume }, pictureInPictureAvailable: window.pipAvailable, pictureInPictureActive: window.pipActive };
      }
      if (command === 'playback_tracks') return { revision: 1, tracks: [] };
      if (command === 'picture_in_picture') {
        window.pipActions.push(args);
        window.pipActive = !args.exit;
        return;
      }
      throw Error('Unexpected native command ' + command);
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?native`);
  await page.getByText('Movie.mkv', { exact: true }).waitFor();
  const pip = page.getByRole('button', { name: 'Picture in Picture' });
  assert.equal(await pip.count(), 0);
  const alert = page.locator('.native-error');
  await page.waitForFunction(() => document.querySelector('.native-stage .level-volume')?.value === '45');
  await page.evaluate(() => { window.offline = true; });
  await alert.filter({ hasText: 'Cannot read playback state.' }).waitFor();
  await page.evaluate(() => { window.offline = false; window.hardwareVolume = 0; });
  await alert.waitFor({ state: 'detached' });
  await page.getByRole('button', { name: 'Unmute', exact: true }).waitFor();
  await page.evaluate(() => { window.pipAvailable = true; });
  await pip.waitFor();
  const full = page.getByRole('button', { name: 'Enter immersive view' });
  assert.equal(await pip.evaluate(node => node.nextElementSibling?.getAttribute('aria-label')), await full.getAttribute('aria-label'));
  await pip.click();
  await page.getByRole('button', { name: 'Picture in picture', pressed: true }).waitFor();
  await page.keyboard.press('p');
  await page.getByRole('button', { name: 'Picture in picture', pressed: false }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.pipActions), [
    { revision: 1, exit: false, live: false }, { revision: 1, exit: true, live: false },
  ]);
  const timeline = page.locator('.native-stage .timeline-scrubber input');
  await timeline.focus();
  await page.keyboard.press('Alt+p');
  assert.equal(await page.evaluate(() => window.pipActions.length), 2);
  await page.keyboard.press('p');
  await page.getByRole('button', { name: 'Picture in picture', pressed: true }).waitFor();
  assert.equal(await timeline.evaluate(node => node === document.activeElement), true);
  await page.keyboard.press('p');
  await page.getByRole('button', { name: 'Picture in picture', pressed: false }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.pipActions.slice(2)), [
    { revision: 1, exit: false, live: false }, { revision: 1, exit: true, live: false },
  ]);
  await page.evaluate(() => { window.brokenOutput = true; });
  await alert.filter({ hasText: 'Could not initialize video output.' }).waitFor();
  await page.evaluate(() => { window.pipAvailable = false; window.brokenOutput = false; });
  await alert.waitFor({ state: 'detached' });
  await pip.waitFor({ state: 'detached' });
});

test('operates the headset panel with keyboard and touch and sends the selected projection to the host', async t => {
  const server = await createPlayerServer(process.env.QUEST_PLAYER_DIST);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 720 }, hasTouch: true, deviceScaleFactor: 2 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 54, left: 8, right: 12, bottom: 30 } });
  await page.addInitScript(attachController);
  await page.addInitScript(() => {
    window.nativeMovie = { title: 'Movie.mkv', documentRevision: 1, displayAspect: 16 / 9, hasSubtitles: true, spatialDepthAvailable: true };
    window.statsReads = 0;
    window.providers = new Map();
    const saved = new Map();
    window.__TAURI_INTERNALS__ = { invoke: async (command, args) => {
      if (command === 'library_storage') {
        const request = args.request;
        if (request.operation === 'pluginEnabledStates') return [...window.providers];
        if (request.operation === 'setPluginEnabled') {
          if (!request.onlyIfUnset || !window.providers.has(request.pluginId)) window.providers.set(request.pluginId, request.enabled);
          return;
        }
      }
      if (command === 'playback_status') return { ...window.nativeMovie, savedLayout: saved.get(window.nativeMovie.title),
        time: 12, duration: 60, paused: true, ended: false, headsetPanel: true, immersiveAvailable: true, safeAreaPixels: window.hostInsets };
      if (command === 'playback_statistics') {
        window.statsReads++;
        if (window.holdStats) await new Promise(resolve => { window.releaseStats = resolve; });
        return { output: 'gpu-next', headsetCompute: window.statsReads > 1 ? 'Example GPU, FP16 arithmetic yes' : undefined };
      }
      if (command === 'save_headset_layout') {
        if (args.documentRevision !== window.nativeMovie.documentRevision) throw Error('A different movie is open');
        if (args.layout) saved.set(window.nativeMovie.title, args.layout); else saved.delete(window.nativeMovie.title);
        return;
      }
      if (command === 'enter_immersive') {
        if (!window.headsetRequest) window.nativeMovie.immersiveActive = true;
        window.headsetRequest = args;
        return;
      }
      throw Error('Unexpected native command ' + command);
    } };
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/?native`);
  const openButton = page.getByRole('button', { name: 'Open file' });
  const openBounds = await openButton.boundingBox();
  assert.ok(openBounds.height >= 48 && openBounds.width >= 48, JSON.stringify(openBounds));
  assert.ok(openBounds.y >= 54 && openBounds.x + openBounds.width <= 390 - 12, JSON.stringify(openBounds));
  // Older WebViews can omit an edge, while newer ones may already expose it through CSS.
  await page.evaluate(() => { window.hostInsets = { top: 108, left: 36, right: 12, bottom: 76 }; });
  await page.waitForFunction(() => {
    const header = document.querySelector('.native-header').getBoundingClientRect();
    const controls = document.querySelector('.controls')?.getBoundingClientRect();
    return header.top === 66 && header.left === 30 && header.right === innerWidth - 24
      && controls?.left === 18 && controls.right === innerWidth - 12 && controls.bottom === innerHeight - 38;
  });
  assert.ok(await page.locator('.native-header.player-strip').evaluate(strip => {
    const rect = strip.getBoundingClientRect(), shade = getComputedStyle(strip, '::before');
    return shade.pointerEvents === 'none' && shade.backgroundImage.includes('linear-gradient') &&
      rect.top + parseFloat(shade.top) === 0 && rect.left + parseFloat(shade.left) === 0 &&
      rect.right - parseFloat(shade.right) === innerWidth;
  }), 'The top gradient must extend past the safe controls to all three screen edges');
  for (const button of [openButton, page.getByRole('button', { name: 'Stop playback' })]) {
    assert.equal(await button.evaluate(element => {
      const { x, y, width, height } = element.getBoundingClientRect();
      return element.contains(document.elementFromPoint(x + width / 2, y + height / 2));
    }), true);
  }
  const statistics = page.getByRole('switch', { name: 'Playback statistics' });
  assert.equal(await page.evaluate(() => window.statsReads), 0);
  await page.getByRole('button', { name: 'Playback settings' }).tap();
  await statistics.tap();
  await page.getByText('Headset compute', { exact: true }).waitFor();
  await page.getByText('Example GPU, FP16 arithmetic yes', { exact: true }).waitFor();
  await statistics.tap();
  // Reopening must not show the last sample while a fresh reading is in flight.
  await page.evaluate(() => { window.holdStats = true; });
  await statistics.tap();
  await page.waitForFunction(() => !!window.releaseStats);
  assert.equal(await page.locator('.playback-stats dd').count(), 0);
  await statistics.tap();
  const readsAtClose = await page.evaluate(() => { window.holdStats = false; window.releaseStats(); return window.statsReads; });
  await openPanel(page, 'headset');
  const conversion = page.getByRole('switch', { name: 'Convert 2D to 3D with ZipDepth Spatial Depth' });
  assert.equal(await conversion.getAttribute('aria-checked'), 'false');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal(await page.evaluate(() => window.headsetRequest.depth), undefined);
  assert.equal(await page.evaluate(() => window.providers.has('zipdepth')), false);
  await page.waitForFunction(() => document.querySelector('.native-stage')?.inert);
  assert.equal(await page.locator('.native-header button').last().evaluate(button => {
    button.focus();
    return button === document.activeElement;
  }), false);
  await page.evaluate(() => { window.nativeMovie.immersiveActive = false; });
  await page.waitForFunction(() => !document.querySelector('.native-stage')?.inert);
  await conversion.tap();
  await page.getByRole('slider', { name: /Depth strength/ }).press('End');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  await page.waitForFunction(() => window.headsetRequest?.depth?.pluginId === 'zipdepth');
  const profile = await page.evaluate(() => window.headsetRequest.depth);
  assert.equal(await page.evaluate(() => window.providers.get('zipdepth')), true);
  assert.equal(profile.strength, 1);
  assert.equal(profile.modelMetadataAsset, 'model.json');
  assert.equal(profile.outputLayout, 'nchw-direct');
  assert.equal(profile.targetDelayFrames, 1);
  const screen = page.getByRole('button', { name: /^Screen / });
  await screen.focus();
  await page.evaluate(() => window.pressPad(0));
  await page.getByRole('listbox', { name: 'Screen', exact: true }).waitFor();
  await page.evaluate(() => window.pressPad(13));
  assert.ok(await page.evaluate(() => document.activeElement.matches('[role=option][aria-selected=false]')));
  await page.evaluate(() => window.pressPad(1));
  await page.waitForFunction(() => document.activeElement?.matches('[aria-haspopup=listbox][aria-expanded=false]'));
  assert.equal(await screen.evaluate(button => button === document.activeElement), true);
  await screen.press('ArrowDown');
  const list = page.getByRole('listbox', { name: 'Screen', exact: true });
  assert.equal(await list.getByRole('option', { selected: true }).textContent(), 'Automatic · Flat');
  await page.keyboard.press('End');
  assert.equal(await page.locator(':focus').textContent(), 'Equi-angular cubemap');
  await page.keyboard.press('Escape');
  assert.equal(await screen.getAttribute('aria-expanded'), 'false');
  assert.equal(await screen.evaluate(e => e === document.activeElement), true);
  await screen.press('Enter');
  await page.keyboard.press('c');
  await page.keyboard.press('Enter');
  assert.equal(await screen.textContent(), 'Curved');
  const stereo = page.getByRole('button', { name: /^Stereo layout / });
  await stereo.tap();
  await page.getByRole('option', { name: 'Half side by side' }).tap();
  const swap = page.getByRole('switch', { name: 'Swap eyes' });
  await swap.press('Space');
  assert.equal(await swap.getAttribute('aria-checked'), 'true');
  const alignment = page.getByRole('slider', { name: /Stereo convergence/ });
  await alignment.press('Home');
  await alignment.press('ArrowRight');
  assert.equal(await alignment.getAttribute('aria-valuetext'), '-1.9 degrees');
  const captions = page.getByRole('switch', { name: 'Show subtitles' });
  const depth = page.getByRole('slider', { name: /Subtitle distance/ });
  await captions.tap();
  assert.equal(await depth.count(), 0);
  await captions.tap();
  await depth.press('End');
  await depth.press('ArrowLeft');
  assert.equal(await depth.getAttribute('aria-valuetext'), '5.9 metres');
  await page.getByRole('switch', { name: 'Show surroundings' }).tap();
  await screen.tap();
  const titleBox = await page.locator('.native-header').boundingBox();
  const sheetTop = (await page.getByRole('dialog', { name: 'Screen' }).boundingBox()).y;
  const tapY = titleBox.y + titleBox.height / 2;
  assert.ok(tapY < sheetTop);
  // Tap the backdrop at the title, which is inert while the modal is open.
  await page.touchscreen.tap(titleBox.x + titleBox.width / 2, tapY);
  await list.waitFor({ state: 'detached' });
  assert.deepEqual(await page.locator('.headset-review dd').allTextContents(), ['Curved', 'Half side by side', 'Reversed', '-1.9°']);
  await page.getByRole('button', { name: 'Save layout for this movie' }).tap();
  await page.getByRole('button', { name: 'Forget saved layout' }).waitFor();
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  const args = await page.evaluate(() => window.headsetRequest);
  assert.equal(args.controlLabels.recenter, 'Recenter');
  assert.equal(args.controlLabels.externalSubtitles, 'External subtitles');
  assert.equal(args.controlLabels.backTen, '−10 s');
  assert.equal(await page.evaluate(() => window.statsReads), readsAtClose);
  assert.equal(await conversion.count(), 0);
  assert.equal(args.depth, undefined);
  assert.equal(args.projection, 'cylinder'); assert.equal(args.packing, 'half-sbs');
  assert.equal(args.swapEyes, true); assert.equal(args.surroundings, true);
  assert.equal(args.convergenceDegrees, -1.9);
  assert.equal(args.subtitleDistanceMetres, 5.9);
  assert.equal(args.widthMetres, 2.4); assert.equal(args.arcDegrees, 70);
  await page.evaluate(() => { window.nativeMovie = { title: 'Ocean.VR180.HSBS.mkv', documentRevision: 2, stereoMode: 'ab2r', projectionMode: 'equirectangular' }; });
  await page.getByRole('heading', { name: 'Ocean.VR180.HSBS.mkv' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · 360° panorama');
  assert.equal(await stereo.textContent(), 'Automatic · Full top and bottom');
  assert.equal(await swap.getAttribute('aria-checked'), 'true');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  const automatic = await page.evaluate(() => window.headsetRequest);
  assert.equal(automatic.projection, '360'); assert.equal(automatic.packing, 'full-tab');
  assert.equal(automatic.convergenceDegrees, 0); assert.equal(automatic.swapEyes, true);
  assert.equal(automatic.subtitleDistanceMetres, null); assert.equal(await captions.count(), 0);
  await page.evaluate(() => { window.nativeMovie = { title: 'Lens.VR180.mp4', documentRevision: 3, projectionMode: 'fisheye' }; });
  await page.getByRole('heading', { name: 'Lens.VR180.mp4' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · Circular fisheye');
  const field = page.getByRole('slider', { name: /Lens field of view/ });
  assert.equal(await field.getAttribute('aria-valuetext'), '180 degrees');
  await field.press('End');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  const lens = await page.evaluate(() => window.headsetRequest);
  assert.equal(lens.projection, 'fisheye'); assert.equal(lens.lensDegrees, 220);
  assert.equal(lens.lensModel, 'equidistant');
  await page.evaluate(() => { window.nativeMovie = { title: 'Reef.MKX220.mp4', documentRevision: 103, displayAspect: 2 }; });
  await page.getByRole('heading', { name: 'Reef.MKX220.mp4' }).waitFor();
  await openPanel(page, 'headset');
  const model = page.getByRole('button', { name: /^Lens model / });
  assert.equal(await model.textContent(), 'iZugar MKX22 / MKX220');
  assert.equal(await field.getAttribute('aria-valuetext'), '220 degrees');
  await model.tap();
  await page.getByRole('option', { name: 'DZO VRCA220' }).tap();
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  const calibrated = await page.evaluate(() => window.headsetRequest);
  assert.deepEqual([calibrated.lensModel, calibrated.lensDegrees, calibrated.packing], ['vrca220', 220, 'full-sbs']);
  await model.tap();
  await page.getByRole('option', { name: 'Canon RF 5.2 mm' }).tap();
  assert.equal(await field.getAttribute('max'), '190');
  assert.equal(await field.getAttribute('aria-valuetext'), '190 degrees');
  await page.evaluate(() => { window.nativeMovie = { title: 'Faces.mp4', documentRevision: 4, projectionMode: 'cubemap' }; });
  await page.getByRole('heading', { name: 'Faces.mp4' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · Cubemap (3 × 2)');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal(await page.evaluate(() => window.headsetRequest.projection), 'cubemap');
  await screen.tap();
  await page.getByRole('option', { name: 'Cubemap (1 × 6)', exact: true }).tap();
  await page.getByRole('button', { name: 'Save layout for this movie' }).tap();
  await page.getByRole('button', { name: 'Forget saved layout' }).waitFor();
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal(await page.evaluate(() => window.headsetRequest.projection), 'cubemap-1x6');
  await page.evaluate(() => { window.nativeMovie = { title: 'Faces.EAC360.BT.mp4', documentRevision: 5, displayAspect: 1.5 }; });
  await page.getByRole('heading', { name: 'Faces.EAC360.BT.mp4' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · Equi-angular cubemap');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal(await stereo.textContent(), 'Automatic · Half top and bottom');
  const cube = await page.evaluate(() => window.headsetRequest);
  assert.deepEqual([cube.projection, cube.packing, cube.swapEyes], ['eac', 'half-tab', true]);
  await page.evaluate(() => { window.nativeMovie = { title: 'Custom.mp4', documentRevision: 6, projectionMode: 'mesh' }; });
  await page.getByRole('heading', { name: 'Custom.mp4' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · Unsupported mesh');
  assert.equal(await page.getByRole('button', { name: 'Enter headset view' }).isDisabled(), true);
  await screen.tap();
  await page.getByRole('option', { name: 'Flat', exact: true }).tap();
  assert.equal(await page.getByRole('button', { name: 'Enter headset view' }).isEnabled(), true);
  await page.evaluate(() => { window.nativeMovie = { title: 'Movie.mkv', documentRevision: 7 }; });
  await page.getByRole('heading', { name: 'Movie.mkv' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await screen.textContent(), 'Automatic · Curved');
  assert.equal(await stereo.textContent(), 'Automatic · Half side by side');
  assert.equal(await swap.getAttribute('aria-checked'), 'true');
  assert.equal(await alignment.getAttribute('aria-valuetext'), '-1.9 degrees');
  await page.getByRole('button', { name: 'Forget saved layout' }).tap();
  await page.getByRole('button', { name: 'Forget saved layout' }).waitFor({ state: 'detached' });
  assert.equal(await screen.textContent(), 'Automatic · Flat');
  assert.equal(await stereo.textContent(), 'Automatic · Mono');
  await page.evaluate(() => { window.nativeMovie = { title: 'Spatial holiday.mov', documentRevision: 8, stereoMode: 'mv-hevc-right-left' }; });
  await page.getByRole('heading', { name: 'Spatial holiday.mov' }).waitFor();
  await openPanel(page, 'headset');
  assert.equal(await stereo.textContent(), 'Automatic · MV-HEVC');
  assert.equal(await swap.getAttribute('aria-checked'), 'true');
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal((await page.evaluate(() => window.headsetRequest)).packing, 'full-sbs');
  await stereo.tap();
  const views = page.getByRole('listbox', { name: 'Stereo layout', exact: true });
  assert.deepEqual(await views.getByRole('option').allTextContents(), ['Automatic · MV-HEVC', 'Primary eye', 'Both eyes']);
  await views.getByRole('option', { name: 'Primary eye' }).tap();
  await page.getByRole('button', { name: 'Enter headset view' }).tap();
  assert.equal((await page.evaluate(() => window.headsetRequest)).packing, 'mono');
});

test('probes real Main 10, VP9 and AV1 files and plays 10-bit HDR MP4 through the browser route', { timeout: 90000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mediamanager-hdr-probe-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const fixtures = [
    { entry: 'hvc1', encoder: ['-c:v', 'libx265', '-x265-params', 'pools=1:frame-threads=1:log-level=error'],
      type: /hvc1\.2\.[0-9A-F]+\.L\d+/ },
    { entry: 'vp09', encoder: ['-c:v', 'libvpx-vp9', '-cpu-used', '8', '-level', '1.0'],
      type: /vp09\.02\.10\.10\.0[01]\.09\.16\.09\.00/ },
    { entry: 'av01', encoder: ['-c:v', 'libaom-av1', '-cpu-used', '8'],
      type: /av01\.0\.\d\dM\.10\.0\.11\d\.09\.16\.09\.0/ },
  ];
  for (const { entry, encoder, type } of fixtures) {
    const directory = join(root, entry);
    await mkdir(directory);
    const file = join(directory, 'Movie.mp4');
    const source = 'testsrc2=size=128x72:rate=8,format=yuv420p10le,' +
      'setparams=range=limited:color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc';
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', source,
      '-t', '2', ...encoder, '-threads', '1', '-pix_fmt', 'yuv420p10le', '-color_range', 'tv',
      '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
      '-tag:v', entry, '-movflags', '+faststart+write_colr', '-an', '-map_metadata', '-1', file]);
    const bytes = await readFile(file);
    const probe = await inspectLocalMedia(new Blob([bytes]));
    assert.match(probe.contentType, type);
    t.diagnostic(JSON.stringify({ entry, contentType: probe.contentType, sha256: createHash('sha256').update(bytes).digest('hex') }));
    if (entry === 'hvc1') continue; // HEVC rendering uses the separate hardware runner.
    await page.goto(`http://127.0.0.1:${server.address().port}`);
    await page.getByLabel('Media folder').setInputFiles(directory);
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return video?.videoWidth === 128 && video.currentTime > 0;
    });
    const color = await page.evaluate(() => {
      const frame = new VideoFrame(document.querySelector('video'));
      try { return frame.colorSpace.toJSON(); } finally { frame.close(); }
    });
    assert.deepEqual([color.primaries, color.transfer, color.matrix, color.fullRange], ['bt2020', 'pq', 'bt2020-ncl', false]);
    await toggleStats(page);
    await page.getByText('Direct browser playback', { exact: true }).waitFor();
    await page.getByText(probe.contentType, { exact: true }).waitFor();
    await page.getByRole('button', { name: 'Stop playback' }).click();
    assert.equal(await page.locator('video').count(), 0);
    t.diagnostic(JSON.stringify({ entry, chromium: browser.version(), color }));
  }
  assert.deepEqual(errors, []);
});

test('positions external and embedded bitmap and styled subtitles inside an anamorphic software picture', { timeout: 120000 }, async t => {
  const directory = await mkdtemp(join(tmpdir(), 'mediamanager-anamorphic-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=160x120:r=8:d=18,setsar=2/1',
    '-an', '-c:v', 'mpeg4', '-threads', '1', '-movflags', '+faststart', join(directory, 'Film.mp4')]);
  await writeFile(join(directory, 'Film.en.sup'), presentationGraphics({ y: 96 }));
  await writeFile(join(directory, 'Film.en.ass'), [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 720', 'PlayResY: 480', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Box,Liberation Sans,20,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,8,0,0,0,1',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    String.raw`Dialogue: 0,0:00:00.00,0:00:18.00,Box,,0,0,0,,{\an8\pos(360,96)\p1}m 0 0 l 120 0 120 48 0 48`, '',
  ].join('\n'));
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media folder').setInputFiles(directory);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  assert.equal(await page.evaluate(() => AVPlayer.Instances[0].isMSE()), false);
  await openPanel(page, 'tracks');
  const group = page.getByRole('group', { name: 'Subtitles' });
  for (const track of ['Film.en.sup', 'Film.en.ass']) {
    await chooseTrack(group, track);
    for (const viewport of [1120, 800]) {
      await page.setViewportSize({ width: viewport, height: 800 });
      const deadline = Date.now() + 7000;
      let geometry;
      do {
        const { data, width, height } = PNG.sync.read(await page.locator('.surface').screenshot({
          style: '.stage > :is(.player-strip, .player-drawer, .controls) { visibility: hidden !important }',
        }));
        const blue = [], white = [];
        for (let y = 0; y < height; y++) {
          const edge = (y * width + 2) * 4;
          if (data[edge + 2] > 170 && data[edge] < 70 && data[edge + 1] < 70) blue.push(y);
          const center = (y * width + Math.floor(width / 2)) * 4;
          if (y < height * 0.45 && Math.min(data[center], data[center + 1], data[center + 2]) > 220) white.push(y);
        }
        const top = blue[0], pictureHeight = blue.at(-1) - top + 1;
        geometry = { track, width, height, top, pictureHeight, firstWhite: white[0], lastWhite: white.at(-1) };
        if (Math.abs(pictureHeight - width * 3 / 8) <= 3 && Math.abs(white[0] - (top + pictureHeight * 0.2)) <= 3
          && Math.abs(white.at(-1) + 1 - (top + pictureHeight * 0.3)) <= 3) break;
        assert.ok(Date.now() < deadline, JSON.stringify(geometry));
        await new Promise(resolve => setTimeout(resolve, 75));
      } while (true);
      t.diagnostic(JSON.stringify(geometry));
    }
  }
  await closePanel(page);
  await page.getByRole('button', { name: 'Stop playback' }).click();

  // Use different authored locations to detect a stale frame after switching.
  const embedded = join(directory, 'Embedded.mkv'), dvd = join(directory, 'disc.mks');
  const second = join(directory, 'disc.sup');
  await writeFile(second, presentationGraphics({ x: 120, y: 300 }));
  execFileSync('ffmpeg', ['-v', 'error', '-fix_sub_duration', '-i', second, '-map', '0:s:0', '-c:s', 'dvdsub',
    '-palette', dvdPalette, '-f', 'matroska', dvd]);
  execFileSync('ffmpeg', ['-v', 'error', '-i', join(directory, 'Film.mp4'), '-i', join(directory, 'Film.en.sup'),
    '-i', dvd, '-map', '0:v:0', '-map', '1:s:0', '-map', '2:s:0', '-map', '1:s:0', '-c', 'copy',
    '-metadata:s:s:2', 'title=Twin graphics', '-disposition:s:2', '0',
    '-metadata:s:s:0', 'title=Blu-ray graphics', '-metadata:s:s:1', 'title=DVD graphics',
    '-disposition:s:0', 'default', '-disposition:s:1', '0', '-cluster_time_limit', '1000', embedded]);
  await page.getByLabel('Media files').setInputFiles(embedded);
  await page.locator('.osd-title').getByRole('heading', { name: 'Embedded.mkv', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await openPanel(page, 'tracks');
  const canvas = page.locator('.bitmap-subtitles canvas');
  const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
  const seek = page.getByRole('slider', { name: 'Seek' });
  async function shown(left, top) {
    await canvas.waitFor();
    await page.waitForFunction(([x, y]) => {
      const image = document.querySelector('.bitmap-subtitles canvas');
      if (!image || image.hidden || Math.abs(parseFloat(image.style.left) - x * 100 / 720) > 1 ||
          Math.abs(parseFloat(image.style.top) - y * 100 / 480) > 1) return false;
      const pixel = image.getContext('2d').getImageData(image.width / 2, image.height / 2, 1, 1).data;
      return [...pixel].every(channel => channel > 210);
    }, [left, top], { timeout: 10000 });
    assert.equal(await canvas.count(), 1);
  }
  await shown(300, 96);
  for (const [title, x, y] of [['DVD graphics', 120, 300], ['Blu-ray graphics', 300, 96]]) {
    await chooseTrack(group, new RegExp(title));
    await shown(x, y);
    await delay.fill('20000');
    await canvas.waitFor({ state: 'hidden' });
    await delay.fill('0');
    await shown(x, y);
    await closePanel(page);
    const box = await seek.boundingBox();
    await seek.click({ position: { x: box.width * 0.41, y: box.height / 2 } });
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    await canvas.waitFor({ state: 'hidden' });
    await seek.click({ position: { x: box.width * 0.68, y: box.height / 2 } });
    await shown(x, y);
    await seek.press('Home');
    await page.waitForFunction(() => window.AVPlayer.Instances[0].currentTime < 1000n);
    await shown(x, y);
    await openPanel(page, 'tracks');
  }
  // Two independent embedded streams occupy exactly the same authored rectangle.
  // Read actual worker pixels, compare final CSS coordinates and verify the
  // composited video frame has two separate white bands.
  await chooseTrack(group, /Twin graphics/, /^Secondary subtitles/);
  const secondaryDelay = group.getByRole('spinbutton', { name: 'Secondary delay (ms)' });
  async function separated() {
    await page.waitForFunction(() => {
      const layers = [...document.querySelectorAll('.bitmap-subtitles canvas[data-subtitle-slot]')];
      if (layers.length !== 2 || !layers.every(c => !c.hidden && c.getContext('2d')
        .getImageData(c.width >> 1, c.height >> 1, 1, 1).data.every(n => n > 210))) return false;
      const [a, b] = layers.map(c => c.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return a.height > 4 && b.height > 4 && a.bottom <= b.top && Math.abs(a.left - b.left) < 1;
    });
  }
  await separated();
  assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
  await closePanel(page);
  const frame = PNG.sync.read(await page.locator('.surface').screenshot());
  let bands = 0, lit = false;
  for (let y = 0; y < frame.height; y++) {
    const at = (y * frame.width + Math.floor(frame.width / 2)) * 4;
    const white = Math.min(...frame.data.subarray(at, at + 3)) > 200;
    if (white && !lit) bands++;
    lit = white;
  }
  assert.ok(bands >= 2, 'Expected two independently placed bitmap subtitle bands');
  const box = await seek.boundingBox();
  await seek.click({ position: { x: box.width * 0.41, y: box.height / 2 } });
  await page.waitForFunction(() => [...document.querySelectorAll('.bitmap-subtitles canvas')].every(c => c.hidden));
  await seek.click({ position: { x: box.width * 0.68, y: box.height / 2 } });
  await separated();
  await seek.press('Home');
  await page.waitForFunction(() => window.AVPlayer.Instances[0].currentTime < 1000n);
  await separated();
  await openPanel(page, 'tracks');
  await secondaryDelay.fill('20000');
  await page.waitForFunction(() => document.querySelectorAll('.bitmap-subtitles canvas:not([hidden])').length === 1);
  await group.getByRole('button', { name: 'Swap subtitles' }).click();
  await group.getByRole('button', { name: /^Subtitle track .*Twin graphics/ }).waitFor();
  assert.equal(await delay.inputValue(), '20000');
  assert.equal(await secondaryDelay.inputValue(), '0');
  await delay.fill('0');
  await separated();
  await chooseTrack(group, 'Original positions', /^Subtitle layout/);
  await page.waitForFunction(() => document.querySelector('.surface[data-subtitle-collision]'));
  await chooseTrack(group, 'Subtitle band', /^Subtitle layout/);
  await page.locator('.surface[data-subtitle-band]').waitFor();
  await separated();
  await chooseTrack(group, 'Avoid overlaps', /^Subtitle layout/);
  await separated();
  await chooseTrack(group, 'Off', /^Secondary subtitles/);
  await shown(300, 96);
  await chooseTrack(group, 'Off');
  await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
  await closePanel(page);
  await page.getByRole('button', { name: 'Stop playback' }).click();
});

// The first epoch has exactly one object and one window. At 2 s and 4 s
// the disc changes only palette entry 1. The ordinary empty PCS at 6 s
// must still erase the display, and the next epoch at 9 s starts white.
function changingPgsPalette(y) {
  const stream = presentationGraphics({ y }), parts = [];
  function segment(ms, type, body) {
    const header = Buffer.alloc(13);
    header.write('PG');
    header.writeUInt32BE(ms * 90, 2);
    header.writeUInt32BE(ms * 90, 6);
    header[10] = type;
    header.writeUInt16BE(body.length, 11);
    parts.push(header, body);
  }
  for (let at = 0; at < stream.length;) {
    const end = at + 13 + stream.readUInt16BE(at + 11);
    const packet = stream.subarray(at, end);
    if (packet[10] === 0x16 && at) packet.writeUInt16BE(packet.readUInt16BE(18) + 2, 18);
    parts.push(packet);
    if (packet[10] === 0x80 && packet.readUInt32BE(2) === 0) {
      for (const [version, luma, cr, cb, alpha] of [[1, 81, 240, 90, 255], [2, 145, 34, 54, 128]]) {
        const pcs = Buffer.from(stream.subarray(13, 24));
        pcs.writeUInt16BE(version, 5);
        pcs[7] = 0;
        pcs[8] = 0x80;
        pcs[10] = 0;
        segment(version * 2000, 0x16, pcs);
        segment(version * 2000, 0x14, Buffer.from([0, version, 1, luma, cr, cb, alpha]));
        segment(version * 2000, 0x80, Buffer.alloc(0));
      }
    }
    at = end;
  }
  return Buffer.concat(parts);
}

async function openBroadcast(t, source, initialTracks = true) {
  const directory = await mkdtemp(join(tmpdir(), 'mediamanager-broadcast-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const input = join(directory, 'Broadcast.ts');
  await writeFile(input, source);
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', deviceScaleFactor: 1 }), errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media files').setInputFiles(input);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.waitForFunction(() => Number(window.AVPlayer?.Instances[0]?.currentTime) > 400);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  if (initialTracks) await openPanel(page, 'tracks');
  const group = page.getByRole('group', { name: 'Subtitles' });
  const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
  const secondary = group.getByRole('spinbutton', { name: 'Secondary delay (ms)' });
  const visible = '.surface .bitmap-subtitles canvas[data-subtitle-slot]:not([hidden])';
  return { page, group, delay, secondary, errors, visible };
}

test('video SEI paints independent CC1 and extended DTVCC services and restores both before a keyframe',
  { timeout: 90000 }, async t => {
    const { page, group, secondary, errors, visible } = await openBroadcast(t, closedCaptionProgram());
    const tracks = await page.evaluate(() => AVPlayer.Instances[0].getSubtitleStreams());
    assert.deepEqual(tracks.map(track => track.captionService).sort(), ['CC1', 'SERVICE9']);
    assert.ok(tracks.every(track => track.hearingImpaired && track.bitmapSubtitle));
    await chooseTrack(group, /CC1 · SDH/);
    await chooseTrack(group, /SERVICE9 · SDH/, /^Secondary subtitles/);
    async function check(analog, digital) {
      const match = await page.waitForFunction(({ visible, analog, digital }) => {
        const list = [...document.querySelectorAll(visible)];
        if (list.length !== Number(analog) + Number(digital)) return;
        const counts = list.map(canvas => {
          const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
          let red = 0, cyan = 0, box = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 200) continue;
            if (data[i] === 255 && !data[i + 1] && !data[i + 2]) red++;
            if (!data[i] && data[i + 1] > 220 && data[i + 2] > 220) cyan++;
            if (!data[i] && !data[i + 1] && !data[i + 2]) box++;
          }
          return { red, cyan, box };
        });
        if (analog && !counts.some(c => c.red === 396 && c.box === 2516 && !c.cyan)) return;
        if (digital && !counts.some(c => !c.red && c.cyan > 80)) return;
        return counts;
      }, { visible, analog, digital });
      const values = await match.jsonValue();
      await match.dispose();
      return values.sort((a, b) => a.red - b.red);
    }
    const first = await check(true, true);
    await secondary.fill('-3000');
    await check(true, false);
    await secondary.fill('0');
    await group.getByRole('button', { name: 'Swap subtitles' }).click();
    assert.deepEqual(await check(true, true), first);
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), box = await seek.boundingBox();
    for (const [seconds, analog, digital] of [[5, false, false], [7.6, true, true], [3.4, true, false], [1.5, true, true]]) {
      await seek.click({ position: { x: box.width * seconds / 12, y: box.height / 2 } });
      await page.waitForFunction(s => Math.abs(Number(AVPlayer.Instances[0].currentTime) - s * 1000) < 280, seconds);
      const current = await check(analog, digital);
      if (digital) assert.deepEqual(current, first);
    }
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
    assert.deepEqual(errors, []);
  });

test('an undeclared DTVCC service appearing during playback updates the menu and wipes on the media clock',
  { timeout: 60000 }, async t => {
    const { page, group, delay, errors } = await openBroadcast(t, closedCaptionProgram(true), false);
    // The slot marker belongs to the dual-subtitle layout. A lone service
    // draws directly into its own overlay without entering that layout.
    const visible = '.surface .bitmap-subtitles canvas:not([hidden])';
    assert.deepEqual(await page.evaluate(() => AVPlayer.Instances[0].getSubtitleStreams()), []);
    assert.equal(await page.locator(':is(.player-strip, .transport-menus) [data-panel="tracks"]').count(), 0);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    // Wake the auto-hidden controls before the final two seconds. A click
    // that only becomes actionable at EOF would start a second playback.
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) > 9100);
    await page.mouse.move(350, 290);
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) > 10100);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
    await openPanel(page, 'tracks');
    await chooseTrack(group, /SERVICE21 · SDH/);
    await page.locator(visible).waitFor();
    const clock = await page.evaluate(() => Number(AVPlayer.Instances[0].currentTime));
    assert.ok(clock > 10100 && clock < 12000);
    async function widthAt(time, min, max) {
      await delay.fill(String(clock - time));
      const handle = await page.waitForFunction(({ visible, min, max }) => {
        const canvas = document.querySelector(visible);
        return canvas && canvas.width >= min && canvas.width <= max && canvas.width;
      }, { visible, min, max });
      const width = await handle.jsonValue();
      await handle.dispose();
      return width;
    }
    const full = await widthAt(10400, 240, 250);
    const half = await widthAt(9750, 105, 130);
    assert.ok(Math.abs(full - half * 2) <= 16);
    await delay.fill(String(clock - 9150));
    await page.waitForFunction(selector => !document.querySelector(selector), visible);
    assert.equal(await widthAt(10400, 240, 250), full);
    assert.deepEqual(errors, []);
  });

test('DVB Teletext maintains two boxed subtitle pages and ignores the programme guide',
  { timeout: 90000 }, async t => {
    const { page, group, delay, secondary, errors, visible } = await openBroadcast(t, teletextProgram());
    const tracks = await page.evaluate(() => AVPlayer.Instances[0].getSubtitleStreams());
    assert.deepEqual(tracks.map(track => track.teletextPage), [888, 234]);
    await chooseTrack(group, /English · 888/);
    await chooseTrack(group, /French · 234 · SDH/, /^Secondary subtitles/);
    const expectPages = async count => {
      await page.waitForFunction(({ visible, count }) => {
        const list = [...document.querySelectorAll(visible)];
        if (list.length !== count) return false;
        const boxes = list.map(c => c.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        return count !== 2 || boxes[0].bottom <= boxes[1].top;
      }, { visible, count });
      const colors = await page.locator(visible).evaluateAll(list => list.map(canvas => {
        const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
        let red = 0, cyan = 0, box = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] === 128 && !data[i] && !data[i + 1] && !data[i + 2]) box++;
          else if (data[i] === 255 && !data[i + 1] && !data[i + 2]) red++;
          else if (!data[i] && data[i + 1] === 255 && data[i + 2] === 255) cyan++;
          else throw Error('Unexpected colour on Teletext page');
        }
        return { red, cyan, box, height: canvas.height };
      }));
      if (count) {
        const double = colors.find(c => c.red);
        assert.equal(double?.red, 206);
        assert.equal(double.height, 20);
        assert.equal(double.cyan, 0);
        assert.ok(double.box > 500);
      }
      if (count === 2) assert.ok(colors.some(c => c.height === 10 && c.cyan > 100 && !c.red && c.box > 100));
    };
    await expectPages(2);
    await secondary.fill('3000');
    await expectPages(1);
    await group.getByRole('button', { name: 'Swap subtitles' }).click();
    assert.equal(await delay.inputValue(), '3000');
    await delay.fill('0');
    await expectPages(2);
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), box = await seek.boundingBox();
    for (const [seconds, count] of [[5, 0], [8, 2], [3.8, 1], [1.5, 2]]) {
      await seek.click({ position: { x: box.width * seconds / 12, y: box.height / 2 } });
      await page.waitForFunction(seconds => Math.abs(Number(AVPlayer.Instances[0].currentTime) - seconds * 1000) < 280, seconds);
      await expectPages(count);
    }
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
    assert.deepEqual(errors, []);
  });

test('one television PID paints two B24 languages, a downloaded glyph and an indexed PNG through the real player',
  { timeout: 90000 }, async t => {
    const { page, group, delay, secondary, errors, visible } = await openBroadcast(t, aribProgram());
    // Keep a bounded record of the real demux epochs and canvas changes.
    // The independently clocked languages can drain in either order.
    const trace = await page.evaluateHandle(() => {
      const player = AVPlayer.Instances[0], read = player.readBitmapSubtitles;
      const log = [];
      function record(entry) {
        log.push([Number(player.currentTime), player.getSubtitleDelay(0), player.getSubtitleDelay(1), ...entry]);
        if (log.length > 40) log.shift();
      }
      player.readBitmapSubtitles = function (generation, slot) {
        const batch = read.call(this, generation, slot);
        if (batch) record(['packets', slot, batch.generation, batch.preroll, batch.ended, batch.packets.map(row => row.time)]);
        return batch;
      };
      const observer = new MutationObserver(changes => {
        for (const change of changes) {
          const node = change.target;
          if (node.parentElement?.classList.contains('bitmap-subtitles')) {
            record([change.attributeName, node.lang, node.dataset.subtitleSlot, node.hidden, node.width, node.height]);
          }
        }
      });
      observer.observe(document.querySelector('.surface'), { attributes: true, subtree: true,
        attributeFilter: ['hidden', 'data-subtitle-slot'] });
      return { log, close() { observer.disconnect(); player.readBitmapSubtitles = read; } };
    });
    const report = async error => {
      if (!page.isClosed()) t.diagnostic(JSON.stringify({ replay: await trace.evaluate(state => state.log) }));
      throw error;
    };
    await chooseTrack(group, /Japanese/);
    await chooseTrack(group, /Portuguese/, /^Secondary subtitles/);
    // Both delay controls accept new input while their previous generation
    // is still retiring. The hidden canvases during a hold do not mean a
    // timed clear or a completed replay.
    const settled = async () => {
      await group.locator('.track-delay[aria-busy="true"]').first().waitFor({ state: 'detached' });
      assert.equal(await group.getByRole('alert').count(), 0);
    };
    const inspectPair = async () => {
      await settled();
      await page.waitForFunction(selector => {
        const canvases = [...document.querySelectorAll(selector)];
        if (canvases.length !== 2) return false;
        const [a, b] = canvases.map(c => c.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        return a.height > 4 && b.height > 4 && a.bottom <= b.top;
      }, visible);
      const colours = await page.evaluate(async selector => {
        const canvases = [...document.querySelectorAll(selector)];
        for (let frame = 0; frame < 3; frame++) {
          await new Promise(resolve => requestAnimationFrame(resolve));
          const current = [...document.querySelectorAll(selector)];
          if (current.length !== 2 || current.some((canvas, index) => canvas !== canvases[index]))
            throw Error('A settled language plane disappeared while the player was paused');
        }
        return canvases.map(canvas => {
          const { data } = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height);
          let red = 0, cyan = 0, green = 0, gap = 0;
          for (let i = 0; i < data.length; i += 4) {
            if (data[i + 3] < 200) continue;
            if (data[i] > 220 && data[i + 1] < 32 && data[i + 2] < 32) red++;
            if (data[i] < 32 && data[i + 1] > 220) {
              if (data[i + 2] > 220) cyan++;
              if (data[i + 2] < 32) green++;
            }
          }
          // The graphic is the rightmost mark. Its four-column transparent
          // centre must not turn black or be filled by the palette decoder.
          if (red) {
            for (let y = 0; y < canvas.height; y++) {
              const x = canvas.width - 16, at = (y * canvas.width + x) * 4;
              if (data[at - 4] === 255 && data[at + 16] === 255 && !data[at + 3] && !data[at + 15]) gap++;
            }
          }
          return { red, green, cyan, gap };
        });
      }, visible);
      assert.equal(colours.length, 2);
      const graphic = colours.find(c => c.red);
      assert.equal(graphic?.red, 24 * 16);
      assert.equal(graphic.gap, 16);
      assert.ok(graphic.green > 60 && graphic.cyan === 0);
      assert.ok(colours.some(c => c.cyan > 80 && c.green === 0 && c.red === 0));
      return colours;
    };
    const expectPair = () => inspectPair().catch(report);
    const first = await expectPair();
    const pair = await page.evaluateHandle(selector => [...document.querySelectorAll(selector)], visible);
    await chooseTrack(group, /Japanese/);
    await chooseTrack(group, /Portuguese/, /^Secondary subtitles/);
    assert.deepEqual(await expectPair(), first);
    assert.ok(await pair.evaluate(canvases => canvases.length === 2 && canvases.every(canvas => canvas.isConnected && !canvas.hidden)));
    await pair.dispose();
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
    // Advance the UCS track through its scheduled clear while the JIS
    // picture stays active. Swap the slots with their different offsets.
    await secondary.fill('-3000');
    await settled();
    await page.waitForFunction(selector => document.querySelectorAll(selector).length === 1, visible);
    await group.getByRole('button', { name: 'Swap subtitles' }).click();
    assert.equal(await delay.inputValue(), '-3000');
    await delay.fill('0');
    const swapped = await expectPair();
    assert.deepEqual(swapped.sort((a, b) => a.red - b.red), first.sort((a, b) => a.red - b.red));
    // Pausing is asynchronous. Anchor the Japanese clear in the middle
    // of [4100, 6100), even when the first play advanced past 1500 ms.
    const paused = await page.evaluate(() => Number(AVPlayer.Instances[0].currentTime));
    assert.ok(paused >= 200 && paused < 2200, 'Both scripts must cover the paused frame at ' + paused);
    const clearDelay = Math.round(paused - 5000);
    await delay.fill('-3000');
    await secondary.fill(String(clearDelay));
    await settled();
    assert.equal(await delay.inputValue(), '-3000');
    assert.equal(await secondary.inputValue(), String(clearDelay));
    assert.equal(await page.evaluate(() => Number(AVPlayer.Instances[0].currentTime)), paused);
    await page.waitForFunction(selector => !document.querySelector(selector), visible);
    await delay.fill('0');
    await secondary.fill('0');
    await expectPair();
    // Both delays now point before the first statement. No retained image
    // may reappear, even while the replay queue is still arriving.
    await delay.fill('5000');
    await secondary.fill('5000');
    await settled();
    await page.evaluate(async () => {
      for (let frame = 0; frame < 5; frame++) {
        await new Promise(resolve => requestAnimationFrame(resolve));
        if (document.querySelector('.surface .bitmap-subtitles canvas:not([hidden])')) {
          throw Error('A previous B24 display was painted before its start');
        }
      }
    }).catch(report);
    await delay.fill('0');
    await secondary.fill('0');
    await expectPair();
    const flashed = await page.evaluateHandle(() => {
      const shown = [];
      const observer = new MutationObserver(() => {
        const time = Number(AVPlayer.Instances[0].currentTime);
        if (time >= 4400 && time < 5650 && document.querySelector('.surface .bitmap-subtitles canvas:not([hidden])')) shown.push(time);
      });
      observer.observe(document.querySelector('.surface'), { attributes: true, attributeFilter: ['width', 'height', 'hidden'], subtree: true });
      return { shown, observer };
    });
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), box = await seek.boundingBox();
    await seek.click({ position: { x: box.width * 5 / 12, y: box.height / 2 } });
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) >= 4400);
    await page.waitForFunction(selector => !document.querySelector(selector), visible).catch(report);
    assert.deepEqual(await flashed.evaluate(({ shown, observer }) => { observer.disconnect(); return shown; }), []);
    await seek.press('Home');
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) < 400);
    await page.getByRole('button', { name: 'Play', exact: true }).click();
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) >= 400);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await expectPair();
    await trace.evaluate(state => state.close());
    await trace.dispose();
    assert.deepEqual(errors, []);
  });

test('embedded PGS and external SUP recolor the same object, clear it and restore its previous palette on seek',
  { timeout: 90000 }, async t => {
    const root = await mkdtemp(join(tmpdir(), 'mediamanager-pgs-palette-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const folder = join(root, 'media'), input = join(root, 'embedded.sup');
    await mkdir(folder);
    // Distinct positions prove that the external overlay did not retain the embedded track's canvas.
    await writeFile(input, changingPgsPalette(144));
    await writeFile(join(folder, 'Film.en.sup'), changingPgsPalette(288));
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=8:d=18',
      '-i', input, '-map', '0:v:0', '-map', '1:s:0', '-c:v', 'mpeg4', '-threads', '1', '-g', '8', '-c:s', 'copy',
      '-metadata:s:s:0', 'title=Palette graphics', '-disposition:s:0', 'default', '-cluster_time_limit', '1000',
      join(folder, 'Film.mkv')]);
    const server = await createPlayerServer();
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    const browser = await chromium.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ locale: 'en-US', deviceScaleFactor: 1 }), errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto('http://127.0.0.1:' + server.address().port);
    await page.getByLabel('Media folder').setInputFiles(folder);
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    assert.equal(await page.evaluate(() => AVPlayer.Instances[0].isMSE()), false);
    const group = page.getByRole('group', { name: 'Subtitles' });
    const seek = page.getByRole('slider', { name: 'Seek' });
    for (const [label, y] of [[/Palette graphics/, 144], ['Film.en.sup', 288]]) {
      await openPanel(page, 'tracks');
      await chooseTrack(group, label);
      await closePanel(page);
      const box = await seek.boundingBox();
      const canvas = page.locator('.surface .bitmap-subtitles canvas');
      await canvas.waitFor({ state: 'attached' });
      // The canvas can go blank at the start of a seek, then briefly show a
      // past palette while the worker is still reconstructing the clear.
      // Observe all paints through the next seek as well as the final pixels.
      const replay = await canvas.evaluateHandle(element => {
        const flashes = [];
        const observer = new MutationObserver(() => {
          const time = Number(AVPlayer.Instances[0]?.currentTime);
          if (!element.hidden && time >= 6000 && time < 9000) {
            flashes.push({ time, pixel: [...element.getContext('2d').getImageData(60, 24, 1, 1).data] });
          }
        });
        observer.observe(element, { attributes: true, attributeFilter: ['hidden', 'width', 'height'] });
        return { flashes, observer };
      });
      for (const [seconds, color] of [[1, 'white'], [3, 'red'], [5, 'green'], [7, 'clear'], [10, 'white'],
        [5, 'green'], [3, 'red'], [1, 'white']]) {
        await seek.click({ position: { x: box.width * seconds / 18, y: box.height / 2 } });
        await page.waitForFunction(time => Math.abs(Number(AVPlayer.Instances[0].currentTime) - time) < 750, seconds * 1000);
        await page.waitForFunction(({ y, color }) => {
          const image = document.querySelector('.surface .bitmap-subtitles canvas');
          if (!image) return false;
          if (color === 'clear') return image.hidden;
          if (image.hidden || image.width !== 120 || image.height !== 48 ||
            Math.abs(parseFloat(image.style.top) - y * 100 / 480) > 0.1) return false;
          const [r, g, b, a] = image.getContext('2d').getImageData(60, 24, 1, 1).data;
          return color === 'white' ? Math.min(r, g, b) > 220 && a === 255
            : color === 'red' ? r > 210 && Math.max(g, b) < 60 && a === 255
              : g > 185 && Math.max(r, b) < 60 && Math.abs(a - 128) < 2;
        }, { color, y }, { timeout: 8000 });
        assert.equal(await canvas.count(), 1);
        const plane = await page.locator('.surface .bitmap-subtitles').boundingBox();
        const clip = { x: Math.round(plane.x + plane.width / 2) - 2,
          y: Math.round(plane.y + plane.height * (y + 24) / 480) - 2, width: 4, height: 4 };
        const { data } = PNG.sync.read(await page.screenshot({ clip,
          style: '.stage > :is(.player-strip, .player-drawer, .controls) { visibility: hidden !important }' }));
        const [r, g, b] = data;
        t.diagnostic(JSON.stringify({ track: String(label), seconds, color, pixel: [r, g, b] }));
        if (color === 'clear') assert.ok(Math.max(r, g, b) < 20);
        if (color === 'white') assert.ok(Math.min(r, g, b) > 220);
        if (color === 'red') assert.ok(r > 200 && Math.max(g, b) < 60);
        if (color === 'green') assert.ok(g > 85 && g < 145 && Math.max(r, b) < 40);
      }
      assert.deepEqual(await replay.evaluate(({ flashes, observer }) => {
        observer.disconnect();
        return flashes;
      }), [], 'a previous PGS composition appeared during the clear interval');
      await replay.dispose();
      await openPanel(page, 'tracks');
      await chooseTrack(group, 'Off');
      await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
      await closePanel(page);
    }
    await page.getByRole('button', { name: 'Stop playback' }).click();
    assert.deepEqual(errors, []);
  });

test('MP4 text samples use both track descriptions, style runs, seek clocks and individual delays', { timeout: 80000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mediamanager-tx3g-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const first = join(root, 'first.srt'), second = join(root, 'second.srt'), movie = join(root, 'Words.mp4');
  const script = lines => '1\n00:00:00,000 --> 00:00:04,000\n' + lines[0] +
    '\n\n2\n00:00:06,000 --> 00:00:11,000\n' + lines[1] + '\n\n';
  await writeFile(first, script(['Here <b>NOW</b>', 'Forward']));
  await writeFile(second, script(['<i>Ici</i>', 'Encore']));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=12:d=12',
    '-i', first, '-i', second, '-map', '0:v', '-map', '1:s', '-map', '2:s', '-c:v', 'libx264', '-g', '12',
    '-threads', '1', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:1', 'language=fra', '-c:s', 'mov_text', movie]);
  assert.equal((await inspectLocalMedia(new Blob([await readFile(movie)]))).subtitleDecoder, true);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', deviceScaleFactor: 1 });
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  page.setDefaultTimeout(11000);
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media files').setInputFiles(movie);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.waitForFunction(() => Number(window.AVPlayer?.Instances[0]?.currentTime) > 400);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const selector = '.document-subtitles[data-format="tx3g"]';
  async function check(values) {
    await page.waitForFunction(([selector, values]) => {
      const nodes = [...document.querySelectorAll(selector)];
      const visible = nodes.filter(node => !node.hidden && node.textContent);
      if (visible.length !== values.length || values.some(text => !visible.some(node => node.textContent === text))) return false;
      if (visible.length < 2) return true;
      const boxes = visible.map(node => {
        const range = document.createRange();
        range.selectNodeContents(node.querySelector('span'));
        return range.getBoundingClientRect();
      }).sort((a, b) => a.top - b.top);
      return boxes[0].height && boxes[1].height && boxes[0].bottom <= boxes[1].top;
    }, [selector, values]);
  }
  try {
    await openPanel(page, 'tracks');
    const group = page.getByRole('group', { name: 'Subtitles' });
    const tracks = await page.evaluate(() => AVPlayer.Instances[0].getSubtitleStreams());
    assert.deepEqual(tracks.map(track => track.documentSubtitle), ['tx3g', 'tx3g']);
    const choose = async (position, slot) => {
      await group.getByRole('button', { expanded: false, name: slot ? /^Secondary subtitles/ : /^Subtitle track/ }).click();
      const options = group.getByRole('option');
      assert.equal(await options.count(), 3);
      await options.nth(1 + position).click();
    };
    await choose(0, 0);
    await choose(1, 1);
    await check(['Here NOW', 'Ici']);
    assert.equal(await page.locator(selector + ' span').filter({ hasText: 'NOW' }).evaluate(n => getComputedStyle(n).fontWeight), '700');
    assert.equal(await page.locator(selector + ' span').filter({ hasText: 'Ici' }).evaluate(n => getComputedStyle(n).fontStyle), 'italic');
    await group.getByRole('button', { name: 'Swap subtitles' }).click();
    await group.getByRole('spinbutton', { name: 'Secondary delay (ms)' }).fill('4500');
    await check(['Ici']);
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), box = await seek.boundingBox();
    for (const [seconds, values] of [[5, ['Here NOW']], [7.6, ['Here NOW', 'Encore']], [9.4, ['Encore']], [1.5, ['Ici']]]) {
      await seek.click({ position: { x: box.width * seconds / 12, y: box.height / 2 } });
      await check(values);
    }
    await openPanel(page, 'tracks');
    await group.getByRole('spinbutton', { name: 'Secondary delay (ms)' }).fill('0');
    await check(['Here NOW', 'Ici']);
    await closePanel(page);
    await seek.click({ position: { x: box.width * 7.6 / 12, y: box.height / 2 } });
    await check(['Forward', 'Encore']);
    await openPanel(page, 'tracks');
    await group.getByRole('spinbutton', { name: 'Secondary delay (ms)' }).fill('4500');
    await check(['Here NOW', 'Encore']);
    await group.getByRole('spinbutton', { name: 'Secondary delay (ms)' }).fill('0');
    await check(['Forward', 'Encore']);
    await chooseTrack(group, 'Off');
    await check(['Forward']);
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
    assert.deepEqual(errors, []);
  } catch (error) {
    t.diagnostic(JSON.stringify(await page.evaluate(() => ({
      elements: [...document.querySelectorAll('.document-subtitles')].map(e => e.outerHTML.slice(0, 900)),
      menu: document.querySelector('[data-group="tracks"]')?.innerText,
      error: document.querySelector('[role=alert]')?.textContent,
      time: Number(window.AVPlayer?.Instances[0]?.currentTime),
    }))));
    throw error;
  }
});

test('timed documents preserve vertical regions, alpha images and independent SAMI languages across seeks', { timeout: 95000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mediamanager-documents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', deviceScaleFactor: 1, viewport: { width: 1100, height: 720 } });
  page.setDefaultTimeout(9500);
  const errors = [], leaks = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('request', request => { if (request.url().includes('test.invalid')) leaks.push(request.url()); });
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  const marker = new PNG({ width: 16, height: 16 });
  marker.data.fill(0);
  for (let y = 0; y < 16; y++) for (let x = 0; x < 5; x++) marker.data.set([0, 255, 0, 255], 4 * (y * 16 + x));
  const xml = [
    '<tt xmlns="http://www.w3.org/ns/ttml" xmlns:tts="http://www.w3.org/ns/ttml#styling"',
    ' xmlns:ttp="http://www.w3.org/ns/ttml#parameter" ttp:frameRate="25" ttp:tickRate="10" xml:lang="en"',
    ' xmlns:smpte="http://www.smpte-ra.org/schemas/2052-1/2010/smpte-tt">',
    '<head><metadata><smpte:image xml:id="icon" imagetype="PNG" encoding="Base64">',
    PNG.sync.write(marker).toString('base64'), '</smpte:image></metadata>',
    '<styling><style xml:id="ink" tts:color="yellow" tts:fontSize="110%"/></styling><layout>',
    '<region xml:id="vertical" tts:origin="70% 8%" tts:extent="20% 70%" tts:writingMode="tbrl"/>',
    '<region xml:id="logo" tts:origin="20% 20%" tts:extent="40% 40%"/></layout></head>',
    '<body><div region="vertical"><p begin="00:00:01:00" dur="75f" style="ink"><span>VERT</span></p></div>',
    '<div begin="55t" end="85t" region="logo" smpte:backgroundImage="#icon"/></body></tt>',
  ].join('');
  const sami = '<SAMI><HEAD><STYLE><!-- .ENCC {Name: EnglishVoice; lang:en; color:red}' +
    '.FRCC {Name: FrenchVoice; lang:fr; color:cyan} #Source {font-size:12pt} --></STYLE></HEAD><BODY>' +
    '<SYNC Start=0><P Class=ENCC ID=Source>Host<P Class=ENCC>North &amp; South<P Class=FRCC><b>Nord</b>' +
    '<script>throw Error("subtitle script")</script><img src="https://test.invalid/leak">' +
    '<SYNC Start=4200><P Class=ENCC>&nbsp;<P Class=FRCC>&nbsp;' +
    '<SYNC Start=5000><P Class=ENCC>Reprise<P Class=FRCC>Suite</BODY></SAMI>';
  const names = ['Show.mp4', 'Show.ttml', 'Show.smi', 'Show.bad.dfxp'].map(name => join(root, name));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=640x360:r=12:d=12',
    '-an', '-c:v', 'libx264', '-g', '12', '-threads', '1', names[0]]);
  await writeFile(names[1], Buffer.from('\ufeff' + xml, 'utf16le').swap16());
  await writeFile(names[2], sami);
  await writeFile(names[3], xml.replace('smpte:backgroundImage="#icon"', 'smpte:backgroundImage="https://test.invalid/leak"'));
  await page.goto('http://127.0.0.1:' + server.address().port);
  const input = page.getByLabel('Media files');
  for (const ext of ['.smi', '.sami', '.ttml', '.dfxp']) assert.ok((await input.getAttribute('accept')).split(',').includes(ext));
  await input.setInputFiles(names);
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  async function seek(time) {
    await page.locator('.surface video').evaluate((video, value) => {
      if (!video.paused) throw Error('Expected pause');
      video.currentTime = value;
    }, time);
    await page.waitForFunction(value => {
      const video = document.querySelector('.surface video');
      return !video.seeking && Math.abs(video.currentTime - value) < 0.02;
    }, time);
  }
  async function colors() {
    const box = await page.locator('.surface').boundingBox();
    const { data } = PNG.sync.read(await page.screenshot({ clip: box,
      style: '.stage > :is(.player-drawer, .controls) { visibility: hidden !important }' }));
    let red = 0, cyan = 0, green = 0, yellow = 0;
    for (let p = 0; p < data.length; p += 4) {
      const r = data[p], g = data[p + 1], b = data[p + 2];
      if (r > 170 && g < 55 && b < 55) red++;
      if (r < 55 && g > 170 && b > 170) cyan++;
      if (r < 55 && g > 170 && b < 55) green++;
      if (r > 170 && g > 170 && b < 55) yellow++;
    }
    return { red, cyan, green, yellow };
  }
  const group = page.getByRole('group', { name: 'Subtitles' });
  const second = /^Secondary subtitles/;
  const en = /Show\.smi .*EnglishVoice/, fr = /Show\.smi .*FrenchVoice/;
  const overlay = '.document-subtitles';
  const inspect = async () => t.diagnostic(JSON.stringify(await page.evaluate(() => ({
    overlays: [...document.querySelectorAll('.document-subtitles')].map(e => e.outerHTML.slice(0, 1100)),
    error: document.querySelector('[role=alert]')?.textContent,
  }))));
  try {
    await seek(2);
    await openPanel(page, 'tracks');
    await chooseTrack(group, en);
    await chooseTrack(group, fr, second);
    await page.waitForFunction(selector => {
      const spans = [...document.querySelectorAll(selector + ' .sami-lines > div:last-child > span')];
      const boxes = spans.map(el => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return spans.length === 2 && boxes[0].height && boxes[0].bottom <= boxes[1].top;
    }, overlay);
    assert.deepEqual((await page.locator(overlay).allTextContents()).sort(), ['HostNorth & South', 'Nord']);
    const pair = await colors();
    assert.ok(pair.red > 75 && pair.cyan > 75, JSON.stringify(pair));
    await group.getByRole('button', { name: 'Swap subtitles' }).click();
    await page.locator(overlay + '[data-subtitle-slot="0"]').filter({ hasText: 'Nord' }).waitFor();
    await chooseTrack(group, 'Show.ttml');
    await page.waitForFunction(() => {
      const node = document.querySelector('.document-subtitles[data-format=ttml] p');
      if (!node || node.textContent !== 'VERT' || getComputedStyle(node).writingMode !== 'vertical-rl') return false;
      const rect = node.getBoundingClientRect(), parent = node.closest('.document-subtitles').getBoundingClientRect();
      return rect.left >= parent.left + parent.width * 0.69 && rect.height > rect.width;
    });
    const text = await colors();
    assert.ok(text.red > 75 && text.yellow > 75 && !text.cyan, JSON.stringify(text));
    const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
    await delay.fill('3000');
    await page.locator(overlay + '[data-format=ttml] p').waitFor({ state: 'detached' });
    assert.ok((await colors()).red > 75);
    await delay.fill('0');
    await page.locator(overlay + '[data-format=ttml] p').waitFor();
    await seek(4.5);
    await page.waitForFunction(selector => [...document.querySelectorAll(selector)].every(e => !e.textContent && !e.querySelector('img')), overlay);
    await seek(6);
    await page.waitForFunction(() => document.querySelector('.document-subtitles img')?.naturalWidth === 16);
    assert.ok(await page.locator(overlay).filter({ hasText: 'HostReprise' }).isVisible());
    const bitmap = await colors();
    assert.ok(bitmap.green > 1000 && !bitmap.yellow && bitmap.red > 75, JSON.stringify(bitmap));
    const { extent, ratio } = await page.locator(overlay + ' img').evaluate(img => {
      const bounds = img.getBoundingClientRect(), block = img.closest('.document-subtitles').getBoundingClientRect();
      return { extent: bounds.width / block.width, ratio: bounds.height / block.height };
    });
    assert.ok(Math.abs(extent - 0.4) < 0.005 && Math.abs(ratio - 0.4) < 0.005);
    await chooseTrack(group, 'Show.bad.dfxp');
    await page.getByRole('alert').filter({ hasText: 'Show.bad.dfxp' }).waitFor();
    assert.equal(await page.locator(overlay).count(), 1);
    await seek(1.5);
    await page.locator(overlay).filter({ hasText: 'HostNorth & South' }).waitFor();
    assert.deepEqual(errors, []);
    assert.deepEqual(leaks, []);
  } catch (error) { await inspect(); throw error; }
});

test('renders text, styled and bitmap captions on native, hybrid and software video', { timeout: 180000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'mediamanager-ass-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US' }), page = await context.newPage();
  const errors = [], fetched = new Set();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => { if (['error', 'warning'].includes(message.type())) t.diagnostic(message.text()); });
  page.on('response', r => fetched.add(new URL(r.url()).pathname));
  const script = [
    '[Script Info]', 'ScriptType: v4.00+', 'PlayResX: 320', 'PlayResY: 180', '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    'Style: Text,Liberation Sans,30,&H00FFFFFF,&H00FFFFFF,&H00000000,&H00000000,0,0,0,0,100,100,0,0,1,0,0,5,0,0,0,1',
    '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: 0,0:00:00.00,0:00:15.00,Text,,0,0,0,,Playback', '',
  ].join('\n');
  const sup = join(root, 'sample.sup'), mks = join(root, 'sample.mks');
  await writeFile(sup, presentationGraphics());
  execFileSync('ffmpeg', ['-v', 'error', '-fix_sub_duration', '-i', sup, '-map', '0:s:0', '-c:s', 'dvdsub',
    '-palette', dvdPalette, '-f', 'matroska', mks]);
  const idx = join(root, 'sample.idx'), sub = join(root, 'sample.sub'), french = join(root, 'french.sup');
  await writeFile(french, presentationGraphics({ x: 120 }));
  await writeBilingualVobSub(sup, french, idx, sub);
  const opening = 'Ouverture \u00e0 Tokyo';
  const vtt = 'WEBVTT\n\n00:00:00.000 --> 00:00:15.000\n' + opening + '\n';
  for (const route of ['direct', 'hybrid', 'software']) {
    const folder = join(root, route);
    await mkdir(folder);
    const movie = join(folder, route === 'software' ? 'Film.mkv' : 'Film.mp4');
    const attachment = route === 'software' ? ['-attach', process.env.TTC_FIXTURE ?? '.test-input/caption.ttc',
      '-metadata:s:t:0', 'mimetype=font/collection'] : [];
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'color=black:s=320x180:r=12:d=20',
      '-an', '-c:v', route === 'software' ? 'libvpx' : 'libx264', '-g', '12', '-threads', '1', '-fflags', '+bitexact', ...attachment, movie]);
    if (route === 'hybrid') execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=d=20', '-c:a', 'flac', join(folder, 'Film.en.mka')]);
    const styled = route === 'software' ? script.replace('Liberation Sans', 'Caption Fixture').replace(',,Playback', ',,AAAAA') : script;
    const encode = text => {
      if (route === 'hybrid') return Buffer.from(text);
      const bytes = Buffer.from('\ufeff' + text, 'utf16le');
      return route === 'software' ? bytes.swap16() : bytes;
    };
    await writeFile(join(folder, 'Film.en.ass'), encode(styled));
    await copyFile(sup, join(folder, 'Film.en.sup'));
    await copyFile(mks, join(folder, 'Film.ja.mks'));
    await copyFile(idx, join(folder, 'Film.dvd.idx'));
    await copyFile(sub, join(folder, 'Film.dvd.sub'));
    await writeFile(join(folder, 'Film.fr.vtt'), encode(vtt));
    await writeFile(join(folder, 'Film.it.SRT'), Buffer.from('\ufeff1\r\n00:00:00,000 --> 00:00:15,125\r\nSubRip opening', 'utf16le'));
    if (route === 'direct') {
      execFileSync('ffmpeg', ['-v', 'error', '-i', sup, '-i', mks, '-map', '0:s', '-map', '1:s', '-c', 'copy',
        '-metadata:s:s:0', 'title=BD overlay', '-metadata:s:s:1', 'title=DVD overlay', '-f', 'matroska', join(folder, 'Film.both.mks')]);
      await writeFile(join(folder, 'Film.de.srt'), '1\n00:00:05,000 --> 00:00:02,000\nReversed timestamps\n');
      for (const name of ['Film.bad.sup', 'Film.bad.mks']) await writeFile(join(folder, name), Buffer.from([1, 2, 3]));
      await writeFile(join(folder, 'Film.bad.idx'), 'size: 720x480\nid: en, index: 0\ntimestamp: 00:00:00:000, filepos: 00000000\n');
      await writeFile(join(folder, 'Film.bad.sub'), Buffer.from([1, 2, 3]));
    }
    t.diagnostic(route + ' ' + createHash('sha256').update(await readFile(movie)).digest('hex'));
  }
  const url = 'http://127.0.0.1:' + server.address().port;
  await page.goto(url);
  await page.waitForFunction(() => navigator.serviceWorker.controller);
  const cached = () => page.evaluate(async () => {
    const cache = await caches.open((await caches.keys()).find(key => key.startsWith('mediamanager-shell:')));
    return (await cache.keys()).map(request => new URL(request.url).pathname);
  });
  assert.ok(!(await cached()).some(path => /bitmap-subtitle-worker|libbitsub|jassub|\.wasm$/.test(path)));
  async function pixels(visible) {
    const box = await page.locator('.surface').boundingBox();
    const clip = { x: box.x + box.width * 0.25, y: box.y + box.height * 0.4, width: box.width * 0.5, height: box.height * 0.2 };
    const deadline = Date.now() + 7000;
    let white = 0;
    do {
      // The paused transport is centered over the authored bitmap. Sample the composed video and captions alone.
      const { data } = PNG.sync.read(await page.screenshot({ clip,
        style: '.stage > :is(.player-drawer, .controls) { visibility: hidden !important }' }));
      white = 0;
      for (let i = 0; i < data.length; i += 4) if (Math.min(data[i], data[i + 1], data[i + 2]) > 220) white++;
      if (visible ? white > 80 : white === 0) return white;
      await new Promise(resolve => setTimeout(resolve, 75));
    } while (Date.now() < deadline);
    t.diagnostic(JSON.stringify(await page.evaluate(() => ({
      video: document.querySelector('video')?.currentTime,
      seek: document.querySelector('input[aria-label="Seek"]')?.value,
      engines: (globalThis.AVPlayer?.Instances ?? []).map(player => {
        const cues = player.readAssDialogues(-1, 0);
        return { time: String(player.currentTime), status: player.getStatus(), stream: player.getSelectedSubtitleStreamId(),
          generation: cues?.generation, count: cues?.count, dialogues: cues?.dialogues };
      }),
      canvases: [...document.querySelectorAll('canvas')].map(c => [c.className, c.getBoundingClientRect().toJSON()]),
      alert: document.querySelector('[role=alert]')?.textContent,
    }))));
    t.diagnostic(JSON.stringify([...fetched]));
    assert.fail('Unexpected white pixel count ' + white + ' for subtitle visibility ' + visible);
  }
  for (const route of ['direct', 'offline', 'hybrid', 'software']) {
    if (route === 'offline') { await context.setOffline(true); await page.reload(); }
    if (route === 'direct') {
      const files = page.getByLabel('Media files');
      await files.setInputFiles(join(root, 'direct', 'Film.it.SRT'));
      await page.getByRole('alert').filter({ hasText: 'Choose a video together with its matching subtitle files.' }).waitFor();
      assert.equal(await page.getByRole('button', { name: 'Choose files' }).count(), 1);
      assert.equal(await page.getByRole('button', { name: 'Open folder' }).count(), 1);
      const opening = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Choose files' }).click();
      const chooser = await opening;
      const accepted = (await chooser.element().getAttribute('accept')).split(',');
      for (const extension of ['.srt', '.vtt', '.ass', '.ssa', '.sup', '.mks', '.idx', '.sub']) assert.ok(accepted.includes(extension));
      const names = ['Film.mp4', 'Film.it.SRT', 'Film.fr.vtt', 'Film.en.ass', 'Film.de.srt', 'Film.en.sup', 'Film.ja.mks', 'Film.both.mks', 'Film.bad.sup', 'Film.bad.mks'];
      await chooser.setFiles([...names, 'Film.dvd.idx', 'Film.dvd.sub', 'Film.bad.idx', 'Film.bad.sub'].map(name => join(root, 'direct', name)));
      await page.locator('.osd-title').getByRole('heading', { name: 'Film.mp4', exact: true }).waitFor();
      assert.equal(await page.locator('[data-panel=queue]').count(), 0, 'Subtitle companions are not separate movies');
    } else {
      await page.getByLabel('Media folder').setInputFiles(join(root, route === 'offline' ? 'direct' : route));
    }
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await openPanel(page, 'tracks');
    const group = page.getByRole('group', { name: 'Subtitles' });
    await chooseTrack(group, 'Off');
    const bitmapWorker = worker => worker.url().includes('bitmap-subtitle-worker');
    if (route === 'direct') {
      for (const name of ['Film.bad.sup', 'Film.bad.mks', 'Film.bad.idx']) {
        const closed = page.waitForEvent('worker', bitmapWorker).then(worker => worker.waitForEvent('close'));
        await Promise.all([closed, chooseTrack(group, name)]);
        await page.getByRole('alert').filter({ hasText: 'Could not read subtitles from ' + name + '.' }).waitFor();
        await group.getByRole('button', { name: 'Subtitle track Off', exact: true }).waitFor();
        assert.equal(await page.locator('.bitmap-subtitles').count(), 0);
      }
      await chooseTrack(group, 'Film.de.srt');
      const error = page.getByRole('alert').filter({ hasText: 'Could not read subtitles from Film.de.srt.' });
      await error.waitFor();
      await group.getByRole('button', { name: 'Subtitle track Off', exact: true }).waitFor();
      await chooseTrack(group, 'Film.fr.vtt');
      await page.waitForFunction(text => document.querySelector('track[label="Film.fr.vtt"]').track.activeCues?.[0]?.text === text, opening);
      await error.waitFor({ state: 'detached' });
      await chooseTrack(group, 'Off');
    }
    if (route === 'software') {
      const deferred = await page.evaluate(() => {
        const font = AVPlayer.Instances[0].getStreams().find(s => s.metadata.mime === 'font/collection');
        return { bytes: font.codecparProxy.extradataSize, range: [font.metadata.attachmentOffset, font.metadata.attachmentLength],
          loaded: [...document.fonts].filter(f => f.family.includes('Caption')).length };
      });
      assert.equal(deferred.bytes, 0); assert.equal(deferred.loaded, 0);
      assert.ok(Number(deferred.range[0]) > 0);
      assert.equal(Number(deferred.range[1]), (await readFile(process.env.TTC_FIXTURE ?? '.test-input/caption.ttc')).length);
      t.diagnostic(JSON.stringify(deferred));
    }
    const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
    const seek = page.getByRole('slider', { name: 'Seek' });
    const seekBox = await seek.boundingBox();
    for (const label of ['Film.en.sup', 'Film.ja.mks', 'Film.dvd.idx · Track 1 · English']) {
      await chooseTrack(group, label);
      await page.locator('.bitmap-subtitles canvas').waitFor();
      await pixels(true);
      await delay.fill('20000'); await pixels(false);
      await delay.fill('0'); await pixels(true);
      // Seek into the authored 6–9 s gap, then into the second cue, while playback is paused.
      await closePanel(page);
      await seek.click({ position: { x: seekBox.width * 0.375, y: seekBox.height / 2 } });
      await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
      await pixels(false);
      await seek.click({ position: { x: seekBox.width * 0.55, y: seekBox.height / 2 } });
      await pixels(true);
      await seek.press('Home');
      const workers = page.workers().filter(bitmapWorker);
      assert.equal(workers.length, 1);
      await openPanel(page, 'tracks');
      await Promise.all([workers[0].waitForEvent('close'), chooseTrack(group, 'Off')]);
      await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
      await pixels(false);
    }
    // Select both independent tracks of one Matroska sidecar, or the
    // same formats from standalone companion files on the other routes.
    await chooseTrack(group, route === 'direct' ? /Film\.both\.mks .*BD overlay/ : 'Film.en.sup');
    await chooseTrack(group, route === 'direct' ? /Film\.both\.mks .*DVD overlay/ : 'Film.ja.mks', /^Secondary subtitles/);
    await page.waitForFunction(() => {
      const items = [...document.querySelectorAll('.surface .bitmap-subtitles canvas[data-subtitle-slot]')];
      if (items.length !== 2 || items.some(item => item.hidden)) return false;
      const [a, b] = items.map(c => c.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return a.height > 0 && b.height > 0 && a.bottom <= b.top && a.left < b.right && b.left < a.right;
    });
    assert.equal(page.workers().filter(bitmapWorker).length, 2);
    if (route === 'direct' && await page.evaluate(() => !!window.documentPictureInPicture?.requestWindow)) {
      await closePanel(page);
      assert.deepEqual(await page.evaluate(() => {
        window.inlineSurface = document.querySelector('.surface');
        const video = window.inlineSurface.querySelector('video');
        window.inlineVideo = video;
        return [video.videoWidth, video.videoHeight, video.disablePictureInPicture];
      }), [320, 180, false]);
      await page.locator('.stage').hover();
      await page.locator('.stage button.picture-in-picture').click();
      await page.waitForFunction(() => {
        const child = window.documentPictureInPicture.window;
        if (!child || child.document.querySelector('.surface') !== window.inlineSurface ||
            child.document.querySelector('.surface video') !== window.inlineVideo) return false;
        const images = [...child.document.querySelectorAll('.bitmap-subtitles canvas[data-subtitle-slot]')];
        if (images.length !== 2 || images.some(image => image.hidden)) return false;
        const [a, b] = images.map(image => image.getBoundingClientRect()).sort((a, b) => a.top - b.top);
        return a.height > 0 && b.height > 0 && a.bottom <= b.top;
      });
      await page.evaluate(() => window.documentPictureInPicture.window.close());
      await page.waitForFunction(() => window.inlineSurface === document.querySelector('.stage > .surface')
        && window.inlineVideo === document.querySelector('.stage > .surface video')
        && document.querySelectorAll('.bitmap-subtitles canvas[data-subtitle-slot]').length === 2);
      assert.equal(page.workers().filter(bitmapWorker).length, 2);
      await openPanel(page, 'tracks');
    }
    await chooseTrack(group, 'Off', /^Secondary subtitles/);
    await page.waitForFunction(() => document.querySelectorAll('.bitmap-subtitles').length === 1);
    await chooseTrack(group, 'Off');
    await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
    const frenchDvd = 'Film.dvd.idx · Commentaire du r\u00e9alisateur · French';
    await chooseTrack(group, frenchDvd);
    await group.getByRole('button', { name: 'Subtitle track ' + frenchDvd, exact: true }).waitFor();
    await pixels(false);
    await closePanel(page);
    await seek.click({ position: { x: seekBox.width * 0.2, y: seekBox.height / 2 } });
    await pixels(true);
    const frenchLeft = await page.locator('.bitmap-subtitles canvas').evaluate(canvas => parseFloat(canvas.style.left));
    assert.ok(Math.abs(frenchLeft - 100 * 120 / 720) < 1, 'Expected the authored French bitmap position, got ' + frenchLeft);
    await seek.click({ position: { x: seekBox.width * 0.55, y: seekBox.height / 2 } }); await pixels(false);
    await seek.click({ position: { x: seekBox.width * 0.65, y: seekBox.height / 2 } }); await pixels(true);
    await seek.press('Home');
    await page.waitForFunction(() => {
      const video = document.querySelector('.surface video');
      return (video?.currentTime ?? Number(AVPlayer.Instances[0].currentTime) / 1000) < 0.25;
    });
    await pixels(false);
    await openPanel(page, 'tracks');
    await chooseTrack(group, 'Off');
    if (route === 'direct') {
      const assets = await cached();
      assert.ok(assets.some(path => path.includes('bitmap-subtitle-worker')));
      assert.ok(assets.some(path => /libbitsub.*\.wasm$/.test(path)));
    }
    await chooseTrack(group, 'Film.en.ass');
    await page.waitForFunction(() => document.querySelector('canvas.JASSUB'));
    const white = await pixels(true);
    if (route === 'software') {
      const faces = await page.evaluate(() => [...document.fonts].map(f => [f.weight, f.style, f.status]));
      assert.ok(faces.some(([w, s, status]) => w === '700' && s === 'italic' && status === 'loaded'));
      assert.ok(faces.some(([w, s, status]) => w === '400' && s === 'normal' && status === 'loaded'));
    }
    await delay.fill('20000'); await pixels(false);
    await delay.fill('-20000'); await pixels(false);
    await delay.fill('0'); await pixels(true);
    assert.equal(await page.locator('canvas.ass-surface').count(), route === 'software' ? 1 : 0);
    await chooseTrack(group, 'Film.fr.vtt');
    await page.locator('canvas.JASSUB').waitFor({ state: 'detached' });
    if (route === 'software') await page.locator('.ASS-dialogue').filter({ hasText: opening }).first().waitFor();
    else await page.waitForFunction(text => document.querySelector('track[label="Film.fr.vtt"]').track.activeCues?.[0]?.text === text, opening);
    assert.equal(await page.evaluate(() => [...document.fonts].filter(f => f.family.includes('Caption')).length), 0);
    const subRip = page.locator('track[label="Film.it.SRT"]');
    if (route !== 'software') assert.equal(await subRip.getAttribute('src'), null);
    await chooseTrack(group, 'Film.it.SRT', /^Secondary subtitles/);
    await page.waitForFunction(opening => {
      const lines = [...document.querySelectorAll('.subtitle-lines:not(.preview) .subtitle-line')];
      if (lines.length !== 2 || !lines.some(el => el.textContent.includes(opening)) ||
          !lines.some(el => el.textContent.includes('SubRip opening'))) return false;
      const [a, b] = lines.map(el => el.getBoundingClientRect()).sort((a, b) => a.top - b.top);
      return a.bottom <= b.top && a.width > 0 && b.width > 0;
    }, opening);
    await chooseTrack(group, 'Off', /^Secondary subtitles/);
    await page.locator('.subtitle-text-plane').waitFor({ state: 'detached' });
    if (route !== 'software') assert.equal(await subRip.evaluate(node => node.track.mode), 'disabled');
    await chooseTrack(group, 'Film.it.SRT');
    let subtitleUrl;
    if (route === 'software') {
      await page.locator('.ASS-dialogue').filter({ hasText: 'SubRip opening' }).first().waitFor();
    } else {
      await page.waitForFunction(() => {
        const cue = document.querySelector('track[label="Film.it.SRT"]').track.activeCues?.[0];
        return cue?.text === 'SubRip opening' && cue.startTime === 0 && cue.endTime === 15.125;
      });
      subtitleUrl = await subRip.getAttribute('src');
      assert.match(subtitleUrl, /^blob:/);
    }
    if (route === 'hybrid') {
      const source = page.getByRole('group', { name: 'Audio source' });
      await delay.fill('-300');
      const pausedAt = await page.locator('video').evaluate(video => video.currentTime);
      await chooseTrack(source, 'Original audio');
      await page.waitForFunction(time => {
        const video = document.querySelector('video');
        const cue = video?.querySelector('track[label="Film.it.SRT"]')?.track.activeCues?.[0];
        return !AVPlayer.Instances.length && video?.paused && Math.abs(video.currentTime - time) < 0.1
          && cue?.text === 'SubRip opening' && cue.startTime === -0.3;
      }, pausedAt);
      await chooseTrack(group, 'Off');
      await group.getByRole('button', { name: 'Subtitle track Off', exact: true }).waitFor();
      await chooseTrack(source, 'Film.en.mka');
      await page.waitForFunction(time => {
        const video = document.querySelector('video');
        return AVPlayer.Instances.length === 2 && video?.paused && Math.abs(video.currentTime - time) < 0.1
          && [...video.textTracks].every(track => track.mode === 'disabled');
      }, pausedAt);
      await delay.fill('0');
    }
    await chooseTrack(group, 'Film.en.ass'); await pixels(true);
    const stop = page.getByRole('button', { name: 'Stop playback' });
    if (route === 'direct') {
      await chooseTrack(group, 'Film.ja.mks');
      await page.locator('.bitmap-subtitles canvas').waitFor();
      await pixels(true);
      const workers = page.workers().filter(bitmapWorker);
      assert.equal(workers.length, 1);
      await closePanel(page);
      await Promise.all([workers[0].waitForEvent('close'), stop.click()]);
      await page.locator('.bitmap-subtitles').waitFor({ state: 'detached' });
    } else { await closePanel(page); await stop.click(); }
    await page.locator('canvas.JASSUB').waitFor({ state: 'detached' });
    if (subtitleUrl) assert.equal(await page.evaluate(url => fetch(url).then(() => true, () => false), subtitleUrl), false);
    if (route === 'offline') await context.setOffline(false);
    t.diagnostic(JSON.stringify({ route, white }));
  }
  const ass = join(root, 'embedded.ass'), ssa = join(root, 'embedded.ssa');
  await writeFile(ass, script.replace('Liberation Sans', 'Caption Fixture').replace('15.00', '06.00').replace(',,Playback', ',,AAAAA'));
  await writeFile(ssa, ['[Script Info]', 'ScriptType: v4.00', 'PlayResX: 320', 'PlayResY: 180', '[V4 Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, TertiaryColour, BackColour, Bold, Italic, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, AlphaLevel, Encoding',
    'Style: Text,Caption Fixture,30,16777215,16777215,0,0,-1,-1,1,0,0,10,0,0,0,0,1',
    '[Events]', 'Format: Marked, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
    'Dialogue: Marked=0,0:00:00.00,0:00:06.00,Text,,0,0,0,,AAAAA', ''].join('\n'));
  for (const route of ['embedded-software', 'embedded-audio', 'companion-audio']) {
    const folder = join(root, route); await mkdir(folder);
    const software = route === 'embedded-software', movie = join(folder, 'Film.mkv');
    const source = software ? join(root, 'software', 'Film.mkv') : join(root, 'direct', 'Film.mp4');
    const audio = join(root, 'hybrid', 'Film.en.mka');
    const inputs = route === 'embedded-audio' ? ['-i', audio] : [];
    const subtitleName = software ? 'French' : 'Opening titles';
    execFileSync('ffmpeg', ['-v', 'error', '-i', source, '-i', route === 'companion-audio' ? ssa : ass, ...inputs,
      '-map', '0:v:0', '-map', '1:s:0', ...(inputs.length ? ['-map', '2:a:0'] : []), '-c', 'copy',
      '-metadata:s:s:0', software ? 'title=' : 'title=Opening titles', '-metadata:s:s:0', 'language=fre',
      '-disposition:s:0', 'default', '-attach', process.env.TTC_FIXTURE ?? '.test-input/caption.ttc',
      '-metadata:s:t:0', 'mimetype=font/collection', '-fflags', '+bitexact', movie]);
    if (route === 'companion-audio') await copyFile(audio, join(folder, 'Film.en.mka'));
    await page.getByLabel('Media folder').setInputFiles(folder);
    await page.getByRole('button', { name: 'Start playback' }).click();
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await openPanel(page, 'tracks');
    const group = page.getByRole('group', { name: 'Subtitles' });
    await group.getByRole('button', { name: 'Subtitle track ' + subtitleName, exact: true }).waitFor();
    await page.locator('canvas.JASSUB').waitFor();
    const white = await pixels(true);
    assert.equal(await page.locator('.ASS-dialogue').count(), 0);
    assert.equal(await page.evaluate(() => AVPlayer.Instances.length), software ? 1 : 2);
    await closePanel(page);
    const seek = page.getByRole('slider', { name: 'Seek' }), bounds = await seek.boundingBox();
    assert.ok(Math.abs(Number(await seek.getAttribute('max')) - 20) < 0.1);
    await seek.click({ position: { x: bounds.width * 0.6, y: bounds.height / 2 } });
    await pixels(false);
    await seek.press('End');
    await seek.press('Home'); await pixels(true);
    await openPanel(page, 'tracks');
    await chooseTrack(group, 'Off'); await pixels(false);
    await closePanel(page);
    await seek.click({ position: { x: bounds.width * 0.1, y: bounds.height / 2 } });
    await page.waitForFunction(() => Number(AVPlayer.Instances[0].currentTime) > 1000 && Number(AVPlayer.Instances[0].currentTime) < 3000);
    await pixels(false);
    assert.equal(await page.locator('.ASS-dialogue').count(), 0);
    await openPanel(page, 'tracks');
    await chooseTrack(group, subtitleName); await pixels(true);
    await closePanel(page);
    await page.getByRole('button', { name: 'Stop playback' }).click();
    await page.waitForFunction(() => !AVPlayer.Instances.length && !document.querySelector('canvas.JASSUB'));
    assert.equal(await page.evaluate(() => [...document.fonts].filter(f => f.family.includes('Caption')).length), 0);
    t.diagnostic(JSON.stringify({ route, white, fixtureSha256: createHash('sha256').update(await readFile(movie)).digest('hex') }));
  }
  assert.ok((await cached()).some(path => /jassub.*\.wasm$/.test(path)));
  assert.ok([...fetched].some(path => /\.woff2$/.test(path)));
  assert.deepEqual(errors, []);
});

test('preserves direct playback while opening companion audio and unlisted tracks on demand', { timeout: 60000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const work = await mkdtemp(join(tmpdir(), 'mediamanager-audio-tracks-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const movie = join(work, 'Languages.mp4'), caption = join(work, 'Languages.en.vtt');
  await writeFile(caption, 'WEBVTT\n\n00:00:00.000 --> 00:00:18.000\nOpening caption\n');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24',
    '-f', 'lavfi', '-i', 'sine=frequency=480', '-f', 'lavfi', '-i', 'sine=frequency=960',
    '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-threads', '1', '-g', '24',
    '-c:a', 'aac', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn',
    '-disposition:a:0', 'default', '-disposition:a:1', '0', '-t', '18', '-movflags', '+faststart', movie]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', movie, '-map', '0:a:1', '-c:a', 'flac', join(work, 'Languages.ja.flac')]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', movie, '-map', '0:v:0', '-c', 'copy', '-f', 'matroska', join(work, 'Languages.silent.mka')]);
  const browser = await chromium.launch(); t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US', serviceWorkers: 'block' });
  const page = await context.newPage();
  await page.addInitScript(() => {
    // Exercise browsers that can play the container but do not expose its audio track list.
    Object.defineProperty(HTMLMediaElement.prototype, 'audioTracks', { configurable: true, get: () => undefined });
  });
  const requests = [];
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/engine/')) requests.push(request.url()); });
  await page.goto('http://127.0.0.1:' + server.address().port);
  await page.getByLabel('Media folder').setInputFiles(work);
  await openPanel(page, 'tracks');
  const source = page.getByRole('group', { name: 'Audio source' });
  await chooseTrack(source, 'Original audio');
  await closePanel(page);
  await page.getByRole('button', { name: 'Start playback' }).click();
  // The playing state adds buttons to the tool strip and moves the audio control.
  await page.getByRole('button', { name: 'Pause', exact: true }).waitFor();
  await openPanel(page, 'tracks');
  const allTracks = page.getByRole('button', { name: 'Show all audio tracks' });
  await allTracks.waitFor();
  const captions = page.getByRole('group', { name: 'Subtitles' });
  await chooseTrack(captions, 'Languages.en.vtt');
  await page.waitForFunction(() => document.querySelector('.surface > video')?.currentTime > 1);
  const originalVideo = await page.locator('.surface > video').elementHandle();
  assert.deepEqual(requests, []);
  const intercepted = Promise.withResolvers();
  await page.route('**/avplayer/avplayer.js', route => intercepted.resolve(route), { times: 1 });
  await chooseTrack(source, 'Languages.ja.flac');
  const download = await intercepted.promise;
  const before = await originalVideo.evaluate(video => video.currentTime);
  await page.waitForFunction(time => document.querySelector('.surface > video')?.currentTime > time + 0.1, before);
  await download.abort();
  await page.getByRole('alert').filter({ hasText: 'The decoder package could not be loaded.' }).waitFor();
  await source.getByRole('button', { name: 'Audio source Original audio', exact: true }).waitFor();
  assert.equal(await originalVideo.evaluate(video => video.isConnected && !video.paused && video.textTracks[0].mode === 'showing'), true);
  await closePanel(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const at = await page.locator('.surface > video').evaluate(video => video.currentTime);
  await page.route('**/avplayer/avplayer.js', route => route.abort(), { times: 1 });
  await openPanel(page, 'tracks');
  await allTracks.click();
  await page.getByRole('alert').filter({ hasText: 'The decoder package could not be loaded.' }).waitFor();
  assert.equal(await originalVideo.evaluate(video => video === document.querySelector('.surface > video')), true);
  await page.waitForFunction(at => {
    const video = document.querySelector('.surface > video');
    return video?.paused && Math.abs(video.currentTime - at) < 0.15 && video.textTracks[0]?.mode === 'showing';
  }, at);
  await allTracks.click();
  const audio = page.getByRole('group', { name: 'Audio tracks' });
  await audio.getByRole('button', { name: /English/ }).waitFor();
  await page.getByRole('button', { name: 'Play', exact: true }).waitFor();
  await page.waitForFunction(at => Math.abs(Number(AVPlayer.Instances[0]?.currentTime) / 1000 - at) < 0.2, at);
  await captions.getByRole('button', { name: /Languages\.en\.vtt/ }).waitFor();
  await chooseTrack(audio, /Japanese/);
  await chooseTrack(source, 'Languages.silent.mka');
  await page.getByRole('alert').filter({ hasText: 'Could not open the audio source Languages.silent.mka.' }).waitFor();
  await source.getByRole('button', { name: 'Audio source Original audio', exact: true }).waitFor();
  await audio.getByRole('button', { name: /Japanese/ }).waitFor();
  await captions.getByRole('button', { name: /Languages\.en\.vtt/ }).waitFor();
  await page.waitForFunction(at => AVPlayer.Instances.length === 1 && Math.abs(Number(AVPlayer.Instances[0].currentTime) / 1000 - at) < 0.2, at);
  await closePanel(page);
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await outputTone(page, 960);
  await page.getByRole('button', { name: 'Stop playback' }).click();
  await page.waitForFunction(() => AVPlayer.Instances.length === 0);

  await page.evaluate(() => {
    const load = AVPlayer.prototype.load;
    AVPlayer.prototype.load = async function () {
      AVPlayer.prototype.load = load;
      throw Error('Simulated decoder failure opening the file');
    };
  });
  await page.getByRole('button', { name: 'Start playback' }).click();
  await page.waitForFunction(() => document.querySelector('.surface > video')?.currentTime > 0.3);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  const retryAt = await page.locator('.surface > video').evaluate(video => video.currentTime);
  await openPanel(page, 'tracks');
  await allTracks.click();
  await page.getByRole('alert').filter({ hasText: 'Simulated decoder failure opening the file' }).waitFor();
  await page.waitForFunction(at => {
    const video = document.querySelector('.surface > video');
    return video?.paused && Math.abs(video.currentTime - at) < 0.15 && AVPlayer.Instances.length === 0;
  }, retryAt);
  await closePanel(page);
  await page.getByRole('button', { name: 'Stop playback' }).click();
});

test('opens local media online and offline and loads the prepared engine only for an unsupported container', { timeout: 90000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const url = 'http://127.0.0.1:' + server.address().port;
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(head.headers.get('cross-origin-embedder-policy'), 'require-corp');
  assert.equal((await fetch(url + '/sw.js', { method: 'POST' })).status, 405);
  assert.equal((await fetch(url + '/missing.js')).status, 404);
  const work = await mkdtemp(join(tmpdir(), 'mediamanager-web-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const direct = join(work, 'Opening.webm'), remux = join(work, 'Closing.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=12', '-f', 'lavfi', '-i', 'sine=frequency=480',
    '-t', '6', '-c:v', 'libvpx', '-threads', '1', '-g', '12', '-c:a', 'libopus', '-flags:v', '+bitexact', '-fflags', '+bitexact', direct]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', direct, '-map', '0:v', '-an', '-c', 'copy', '-fflags', '+bitexact', remux]);
  const browser = await chromium.launch(); t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'en-US' }), page = await context.newPage();
  const errors = [], engineAssets = [];
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', message => { if (message.type() === 'error') t.diagnostic(message.text()); });
  page.on('request', request => { if (new URL(request.url()).pathname.startsWith('/engine/')) engineAssets.push(request.url()); });
  await page.addInitScript(() => {
    window.heapCount = 0;
    WebAssembly.Memory = new Proxy(WebAssembly.Memory, { construct(target, args) { heapCount++; return Reflect.construct(target, args); } });
  });
  await page.goto(url);
  assert.equal(await page.evaluate(() => crossOriginIsolated), true);
  const receipt = await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) await new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }));
    const manifest = await (await fetch(document.querySelector('link[rel=manifest]').href)).json();
    const cache = await caches.open((await caches.keys()).find(name => name.startsWith('mediamanager-shell:')));
    return { scope: registration.scope, manifest, cached: (await cache.keys()).map(request => new URL(request.url).pathname) };
  });
  assert.equal(receipt.scope, url + '/'); assert.equal(receipt.manifest.display, 'standalone');
  for (const size of [192, 512]) assert.ok(receipt.cached.includes('/app-icon-' + size + '.png'));
  assert.ok(receipt.cached.includes('/index.html') && receipt.cached.some(path => path.endsWith('.js')));
  assert.ok(receipt.cached.every(path => !path.includes('native-player')));
  const select = (...files) => page.getByLabel('Media files').setInputFiles(files);
  const start = async () => { await closePanel(page); await page.getByRole('button', { name: 'Start playback' }).click(); };
  const stop = async () => { await closePanel(page); await page.getByRole('button', { name: 'Stop playback' }).click(); };
  async function checkStats(pipeline, audioTrack) {
    // The decoder can render before source setup finishes and publishes transport controls.
    await page.getByRole('button', { name: 'Stop playback' }).waitFor();
    await closePanel(page);
    const panel = page.locator('.playback-stats');
    assert.equal(await panel.count(), 0);
    await page.getByRole('button', { name: 'Playback settings' }).focus();
    await page.keyboard.press('i');
    await panel.getByText(pipeline, { exact: true }).waitFor();
    if (pipeline === 'libmedia decoder') {
      await panel.locator('dt').filter({ hasText: 'Video decoder' }).locator('+ dd').filter({ hasText: /^(WebCodecs|WASM)$/ }).waitFor();
      await panel.locator('dt').filter({ hasText: 'Video renderer' }).locator('+ dd').filter({ hasText: /^(WebGPU|WebGL|Canvas2D)$/ }).waitFor();
    }
    await panel.getByText('128 × 72', { exact: true }).waitFor();
    assert.equal(await panel.getByText('Local file', { exact: true }).count(), 1);
    assert.ok(Number(await panel.locator('dt').filter({ hasText: 'Rendered frames' }).locator('..').locator('dd').innerText()) > 0);
    if (audioTrack) {
      await panel.getByText(audioTrack, { exact: true }).waitFor();
      const syncError = panel.locator('dd').filter({ hasText: /^[+-]?\d+\.\d{2} ms$/ });
      if (pipeline === 'MSE video + separate audio') await syncError.waitFor();
      else assert.equal(await syncError.count(), 0);
    }
    await page.keyboard.press('i');
    await panel.locator('dl').waitFor({ state: 'detached' });
  }
  async function checkDirect() {
    await start();
    await page.waitForFunction(() => document.querySelector('video')?.currentTime > 0.1);
    await checkStats('Direct browser playback');
    await page.evaluate(() => document.activeElement.blur());
    await page.keyboard.press(']');
    await page.waitForFunction(() => document.querySelector('video').playbackRate === 1.5);
    await page.keyboard.down('Space');
    await page.waitForFunction(() => document.querySelector('video').playbackRate === 3);
    await page.keyboard.up('Space');
    await page.waitForFunction(() => document.querySelector('video').playbackRate === 1.5 && !document.querySelector('video').paused);
    await page.keyboard.press('ArrowDown');
    await page.keyboard.press('m');
    await page.waitForFunction(() => document.querySelector('video').muted && document.querySelector('video').volume === 0.95);
    await page.getByRole('button', { name: 'Unmute' }).click();
    await page.getByRole('button', { name: 'Mute', exact: true }).hover();
    await page.getByRole('slider', { name: 'Player volume' }).press('ArrowDown');
    await page.waitForFunction(() => !document.querySelector('video').muted && document.querySelector('video').volume === 0.9);
    const speed = page.getByRole('button', { name: /^Playback speed / });
    await speed.click();
    await page.getByRole('option', { name: '4.0x', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('video').playbackRate === 4);
    await page.getByRole('button', { name: 'Pause', exact: true }).click();
    await page.waitForFunction(() => document.querySelector('video').paused);
    await page.getByRole('slider', { name: 'Seek' }).press('End');
    await page.getByRole('slider', { name: 'Seek' }).press('Shift+ArrowLeft');
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return Math.abs(video.currentTime - Math.max(0, video.duration - 3)) < 0.2 && video.paused;
    });
    await page.getByRole('button', { name: 'Enter immersive view' }).click();
    const bounds = await page.locator('.stage').boundingBox();
    assert.equal(bounds.width, page.viewportSize().width); assert.equal(bounds.height, page.viewportSize().height);
    await page.keyboard.press('Escape');
    await openPanel(page, 'settings');
    await page.getByRole('button', { name: 'System fullscreen' }).click();
    await page.waitForFunction(() => document.fullscreenElement === document.querySelector('video'));
    await page.evaluate(() => document.exitFullscreen());
    assert.equal(await page.evaluate(() => window.heapCount), 0);
    await closePanel(page);
    await stop();
    assert.equal(await page.locator('video').count(), 0);
  }
  for (const [name, codec, tone, options = []] of [['Tagged.mp3', 'libmp3lame', 720], ['Lossless.flac', 'flac', 960],
    ['Recording.wav', 'pcm_s24le', 840], ['Mix.wav', 'pcm_f32le', 640], ['Broadcast.wav', 'pcm_s16le', 920, ['-rf64', 'always']],
    ['Production.wav', 'pcm_s16le', 760, ['-rf64', 'always']], ['Album.mp4', 'flac', 880, ['-strict', 'experimental']],
    ['Voice.opus', 'libopus', 720], ['Album.oga', 'libvorbis', 960], ['Recording.aac', 'aac', 800, ['-write_id3v2', '1']]]) {
    const sound = join(work, name);
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=' + tone + ':duration=6',
      '-metadata', 'title=Sound fixture', '-c:a', codec, ...options, sound]);
    const bytes = await readFile(sound);
    if (options.includes('-rf64')) {
      assert.equal(bytes.toString('ascii', 0, 4), 'RF64');
      if (name === 'Production.wav') {
        bytes.write('BW64', 0);
        bytes.writeBigUInt64LE(0n, 36); // BW64 reserves the RF64 sample-count field.
      }
    }
    await select({ name, mimeType: 'application/octet-stream', buffer: bytes });
    await start();
    await page.waitForFunction(() => document.querySelector('.surface > video')?.currentTime > 0.1);
    await outputTone(page, tone);
    await openPanel(page, 'settings');
    assert.equal(await page.getByRole('button', { name: 'Picture in picture' }).count(), 0);
    assert.equal(await page.getByRole('button', { name: 'System fullscreen' }).count(), 0);
    await closePanel(page);
    if (name === 'Recording.wav') {
      await page.getByRole('button', { name: 'Pause', exact: true }).click();
      const video = page.locator('.surface > video');
      const time = await video.evaluate(v => v.currentTime);
      const slider = page.getByRole('slider', { name: 'Seek' }), bounds = await slider.boundingBox();
      await page.mouse.move(bounds.x + bounds.width * 0.8, bounds.y + bounds.height / 2);
      await page.locator('.seek-preview .time').filter({ hasText: '0:04' }).waitFor();
      assert.equal(await page.locator('.seek-preview img').count(), 0);
      assert.equal(await video.evaluate(v => v.currentTime), time);
      await slider.press('Home');
      await page.locator('.seek-preview .time').filter({ hasText: '0:00' }).waitFor();
    }
    await stop();
    assert.equal(await page.locator('video').count(), 0);
  }
  assert.deepEqual(engineAssets, []);
  assert.equal(await page.evaluate(() => window.heapCount), 0);
  await select(direct, remux); await checkDirect();
  assert.deepEqual(engineAssets, []);
  await context.setOffline(true); await page.reload(); await select(direct, remux); await checkDirect();
  assert.deepEqual(engineAssets, []);
  await context.setOffline(false);
  // Withhold both browser signals of a presented picture on the first direct element.
  await page.evaluate(() => {
    const prototype = HTMLVideoElement.prototype;
    const request = prototype.requestVideoFrameCallback;
    prototype.requestVideoFrameCallback = function (callback) {
      if (!this.matches('.surface > video')) return request.call(this, callback);
      prototype.requestVideoFrameCallback = request;
      window.stalledVideo = this;
      this.getVideoPlaybackQuality = () => ({ totalVideoFrames: 0, droppedVideoFrames: 0 });
      window.startupWatch = { started: performance.now(), cancelled: 0 };
      this.cancelVideoFrameCallback = () => { startupWatch.cancelled++; };
      return 1;
    };
  });
  await start();
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(p => Number(p.getStats().videoFrameRenderCount) > 0));
  await checkStats('libmedia decoder');
  const statistics = page.locator('.playback-stats');
  await toggleStats(page);
  await statistics.getByText('The browser did not display the first video frame in time.').waitFor();
  assert.ok(await page.evaluate(() => performance.now() - startupWatch.started >= 1500 && startupWatch.cancelled === 1
    && !stalledVideo.isConnected && !stalledVideo.hasAttribute('src') && AVPlayer.Instances.length === 1));
  await stop();
  await page.waitForFunction(() => !AVPlayer.Instances.length);
  await openPanel(page, 'queue');
  await page.getByRole('button', { name: 'Closing.mkv' }).click();
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(p => Number(p.getStats().videoFrameRenderCount) > 0), null, { timeout: 24000 });
  await checkStats('libmedia decoder');
  await stop();
  await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.ok(engineAssets.some(asset => asset.endsWith('/avplayer/avplayer.js')));
  const pinned = await page.evaluate(async () => {
    const names = await caches.keys();
    const cache = await caches.open(names.find(name => name.startsWith('mediamanager-engine:')));
    return (await cache.keys()).map(request => new URL(request.url).pathname);
  });
  const prefix = '/' + enginePath;
  assert.match(prefix, /^\/engine\/(?:[a-f0-9]{40}|[a-f0-9]{64})\/$/);
  assert.ok(pinned.includes(prefix + 'avplayer/avplayer.js'));
  assert.ok(pinned.every(path => path.startsWith(prefix)));
  await context.setOffline(true); await page.reload(); await select(remux); await start();
  await page.waitForFunction(() => window.AVPlayer?.Instances.some(p => Number(p.getStats().videoFrameRenderCount) > 0));
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  await context.setOffline(false);
  const folder = join(work, 'Movie folder');
  await mkdir(folder);
  const movie = join(folder, 'Movie.mp4'), audio = join(folder, 'Movie.en.mka');
  const cue = 'WEBVTT\n\n00:00:00.000 --> 00:00:18.000\nOpening caption\n';
  await writeFile(join(folder, 'Movie.en.vtt'), cue);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=24', '-t', '18',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-g', '24', '-threads', '1', '-an', '-movflags', '+faststart', movie]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000',
    '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000', '-map', '0:a', '-map', '1:a',
    '-metadata:s:a:0', 'title=Main', '-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'title=Commentary',
    '-metadata:s:a:1', 'language=jpn', '-c:a', 'flac', '-t', '18', audio]);
  await page.getByLabel('Media folder').setInputFiles(folder);
  assert.equal(await page.getByRole('region', { name: 'Media player' }).count(), 1);
  assert.equal(await page.locator('[data-panel=queue]').count(), 0, 'Audio companions are not separate movies');
  await start();
  await openPanel(page, 'tracks');
  const tracks = page.getByRole('group', { name: 'Audio tracks' });
  await tracks.getByRole('button', { name: 'Audio track Main · English', exact: true }).waitFor();
  await openPanel(page, 'settings');
  assert.equal(await page.getByRole('button', { name: 'System fullscreen' }).count(), 0);
  assert.equal(await page.getByRole('button', { name: 'Picture in picture' }).count(), 0);
  async function checkCaption() {
    await openPanel(page, 'tracks');
    const group = page.getByRole('group', { name: 'Subtitles' });
    await chooseTrack(group, 'Movie.en.vtt');
    await page.waitForFunction(() => document.querySelector('video').textTracks[0]?.activeCues?.[0]?.text === 'Opening caption');
    const delay = group.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
    await delay.fill('16000');
    await page.waitForFunction(() => document.querySelector('video').textTracks[0].cues[0].startTime === 16);
    await page.waitForFunction(() => {
      const video = document.querySelector('video');
      return video.currentTime < 16 && !video.textTracks[0].activeCues.length;
    });
    await delay.fill('-800');
    await page.waitForFunction(() => {
      const track = document.querySelector('video').textTracks[0];
      return track.cues[0].startTime === -0.8 && track.activeCues[0]?.text === 'Opening caption';
    });
    await group.getByRole('button', { name: 'Increase by 50 ms' }).click();
    await page.waitForFunction(() => document.querySelector('video').textTracks[0].cues[0].startTime === -0.75);
    await group.getByRole('button', { name: 'Reset to zero' }).click();
    await page.waitForFunction(() => document.querySelector('video').textTracks[0].cues[0].endTime === 18);
    const blob = await page.locator('track').getAttribute('src');
    await chooseTrack(group, 'Off');
    assert.equal(await page.evaluate(() => document.querySelector('video').textTracks[0].mode), 'disabled');
    return blob;
  }
  const captionBlob = await checkCaption();
  await closePanel(page);
  const firstTone = await outputTone(page, 480);
  const hybridSpeed = page.getByRole('button', { name: /^Playback speed / });
  await hybridSpeed.click();
  await page.getByRole('option', { name: '4.0x', exact: true }).click();
  await page.waitForFunction(() => AVPlayer.Instances.length === 2 && AVPlayer.Instances.every(player => player.getPlaybackRate() === 4));
  await hybridSpeed.click();
  await page.getByRole('option', { name: '1.5x', exact: true }).click();
  await page.waitForFunction(() => AVPlayer.Instances.length === 2 && AVPlayer.Instances.every(player => player.getPlaybackRate() === 1.5));
  await page.getByRole('button', { name: 'Mute', exact: true }).hover();
  await page.getByRole('slider', { name: 'Player volume' }).press('ArrowDown');
  await page.waitForFunction(() => AVPlayer.Instances.find(p => p.getAudioOutputNode()).getVolume() === 0.95);
  await page.getByRole('button', { name: 'Mute', exact: true }).click();
  await page.waitForFunction(() => AVPlayer.Instances.find(p => p.getAudioOutputNode()).getVolume() === 0);
  await page.getByRole('button', { name: 'Unmute' }).click();
  await hybridSpeed.click();
  await page.getByRole('option', { name: '1.0x', exact: true }).click();
  await page.waitForFunction(() => AVPlayer.Instances.every(player => player.getPlaybackRate() === 1));
  await openPanel(page, 'tracks');
  await chooseTrack(tracks, 'Commentary · Japanese');
  const secondTone = await outputTone(page, 960);
  await tracks.getByRole('button', { name: 'Audio track Commentary · Japanese', exact: true }).waitFor();
  await page.getByRole('spinbutton', { name: 'Audio delay (ms)' }).fill('125');
  assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 2);
  await closePanel(page);
  await page.getByRole('button', { name: 'Enter immersive view' }).click();
  assert.equal((await page.locator('.stage').boundingBox()).height, page.viewportSize().height);
  await page.keyboard.press('Escape');
  await stop();
  await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.equal(await page.evaluate(url => fetch(url).then(() => true, () => false), captionBlob), false);
  await openPanel(page, 'tracks');
  await chooseTrack(page.getByRole('group', { name: 'Audio source' }), 'Original audio');
  await start();
  // The original audio may resume near the end of the 18-second sample.
  // Also exercise retiming on a paused frame, with no timeupdates to help.
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await page.getByRole('slider', { name: 'Seek' }).press('Home');
  await page.waitForFunction(() => {
    const video = document.querySelector('video');
    return video.paused && !video.seeking && video.currentTime < 0.1;
  });
  await checkCaption(); await stop();
  const secondFolder = join(work, 'Software folder');
  await mkdir(secondFolder);
  await copyFile(remux, join(secondFolder, 'Closing.mkv'));
  await writeFile(join(secondFolder, 'Closing.en.vtt'), cue.trimEnd());
  await page.getByLabel('Media folder').setInputFiles(secondFolder);
  await start();
  await openPanel(page, 'tracks');
  const options = page.getByRole('group', { name: 'Subtitles' });
  try {
    await options.or(page.getByRole('alert')).first().waitFor({ timeout: 15000 });
    assert.equal(await page.getByRole('alert').count(), 0, await page.locator('main').innerText());
  } catch (error) {
    const snapshot = await page.evaluate(() => ({ screen: document.querySelector('main').innerText,
      players: window.AVPlayer?.Instances.map(p => ({ status: p.status,
        streams: p.getStreams().map(({ mediaType, id, metadata }) => ({ mediaType, id, title: metadata.title })) })) }));
    t.diagnostic(JSON.stringify(snapshot));
    throw error;
  }
  const visibleCaption = page.locator('.ASS-dialogue').filter({ hasText: 'Opening caption' }).first();
  await visibleCaption.waitFor({ timeout: 5000 });
  await closePanel(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await openPanel(page, 'tracks');
  await options.getByRole('button', { expanded: false }).click();
  const off = options.getByRole('option', { name: 'Off', exact: true });
  await off.scrollIntoViewIfNeeded();
  assert.equal(await off.evaluate(button => {
    const box = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), true, 'Rendered subtitles must keep the controls clickable');
  await off.click();
  await visibleCaption.waitFor({ state: 'hidden', timeout: 5000 });
  await chooseTrack(options, 'Closing.en.vtt');
  await page.waitForFunction(() => AVPlayer.Instances[0]?.getSelectedSubtitleStreamId() >= 0);
  await visibleCaption.waitFor({ timeout: 5000 });
  const subtitleDelay = options.getByRole('spinbutton', { name: 'Subtitle delay (ms)' });
  await subtitleDelay.fill('16000');
  await visibleCaption.waitFor({ state: 'hidden', timeout: 5000 });
  await subtitleDelay.fill('-800');
  await visibleCaption.waitFor({ timeout: 5000 });
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  const embedded = join(work, 'Embedded tracks.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', movie, '-i', audio, '-map', '0:v:0', '-map', '1:a',
    '-c', 'copy', '-disposition:a:0', '0', '-disposition:a:1', 'default', '-fflags', '+bitexact', embedded]);
  await select(embedded); await start();
  await openPanel(page, 'tracks');
  const embeddedTracks = page.getByRole('group', { name: 'Audio tracks' });
  try { await embeddedTracks.or(page.getByRole('alert')).first().waitFor({ timeout: 15000 }); }
  catch (error) {
    await toggleStats(page);
    await page.locator('.playback-stats dl').waitFor({ timeout: 1500 }).catch(() => {});
    const snapshot = await page.evaluate(() => ({ screen: document.querySelector('main').innerText,
      players: AVPlayer.Instances.map(p => ({ hybrid: p.getHybridAudioStreamId(), mse: p.isMSE(), status: p.status,
        video: p.getSelectedVideoStreamId(), audio: p.getSelectedAudioStreamId(), streams: p.getStreams().map(s => ({
          id: s.id, type: s.mediaType, codec: s.codecparProxy.codecId, profile: s.codecparProxy.profile, disposition: s.disposition,
          title: s.metadata.title, language: s.metadata.language })) })) }));
    t.diagnostic(JSON.stringify(snapshot));
    throw error;
  }
  assert.equal(await page.getByRole('alert').count(), 0, await page.locator('main').innerText());
  await embeddedTracks.getByRole('button', { name: 'Audio track Commentary · Japanese', exact: true }).waitFor();
  const embeddedVideo = await page.evaluate(async () => {
    const video = document.querySelector('video');
    const frame = await new Promise(resolve => video.requestVideoFrameCallback((_, frame) => resolve(frame)));
    const native = AVPlayer.Instances.find(p => p.isMSE()), software = AVPlayer.Instances.find(p => !p.isMSE());
    return { count: AVPlayer.Instances.length, videoWidth: frame.width, videoHeight: frame.height,
      videoAudio: native.getSelectedAudioStreamId(), audioVideo: software.getSelectedVideoStreamId(),
      preferredIndex: native.getStreams().find(stream => stream.id === native.getHybridAudioStreamId())?.index,
      selectedIndex: software.getStreams().find(stream => stream.id === software.getSelectedAudioStreamId())?.index,
      separateOutput: Boolean(software.getAudioOutputNode()) };
  });
  assert.deepEqual([embeddedVideo.count, embeddedVideo.videoWidth, embeddedVideo.videoHeight, embeddedVideo.videoAudio,
    embeddedVideo.audioVideo, embeddedVideo.separateOutput], [2, 128, 72, -1, -1, true]);
  assert.equal(embeddedVideo.preferredIndex, 2);
  assert.equal(embeddedVideo.selectedIndex, embeddedVideo.preferredIndex);
  const embeddedCommentary = await outputTone(page, 960);
  await checkStats('MSE video + separate audio', 'Commentary · Japanese');
  await openPanel(page, 'tracks');
  await chooseTrack(embeddedTracks, 'Main · English');
  const embeddedMain = await outputTone(page, 480);
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  await page.evaluate(() => {
    const play = AVPlayer.prototype.play;
    AVPlayer.prototype.play = function (options) {
      if (options?.preferMSE && !options.audio) {
        AVPlayer.prototype.play = play;
        throw Error('Simulated native surface initialization failure');
      }
      return play.call(this, options);
    };
  });
  await start();
  await page.waitForFunction(() => AVPlayer.Instances.length === 1 && !AVPlayer.Instances[0].isMSE()
    && Number(AVPlayer.Instances[0].getStats().videoFrameRenderCount) > 0);
  await outputTone(page, 960);
  await openPanel(page, 'tracks');
  await embeddedTracks.getByRole('button', { name: 'Audio track Commentary · Japanese', exact: true }).waitFor();
  assert.equal(await embeddedTracks.getByRole('spinbutton').count(), 0);
  await closePanel(page);
  await page.getByRole('button', { name: 'Pause', exact: true }).click();
  await openPanel(page, 'tracks');
  await chooseTrack(embeddedTracks, 'Main · English');
  await embeddedTracks.getByRole('button', { name: 'Audio track Main · English', exact: true }).waitFor();
  await page.getByRole('button', { name: 'Play', exact: true }).click();
  await outputTone(page, 480);
  await checkStats('libmedia decoder', 'Main · English');
  assert.equal(await page.evaluate(() => AVPlayer.Instances.length), 1);
  await stop(); await page.waitForFunction(() => !window.AVPlayer.Instances.length);
  assert.deepEqual(errors, []);
  t.diagnostic(JSON.stringify({ browser: browser.version(), direct: createHash('sha256').update(await readFile(direct)).digest('hex'),
    matroska: createHash('sha256').update(await readFile(remux)).digest('hex'), sidecar: createHash('sha256').update(await readFile(audio)).digest('hex'),
    firstTone, secondTone, embedded: createHash('sha256').update(await readFile(embedded)).digest('hex'),
    embeddedVideo, embeddedCommentary, embeddedMain, cached: receipt.cached, offlineDecoder: pinned, engineRequests: engineAssets.length }));
});

function childShortcut(page, tabId, key, modifiers = {}) {
  return page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent('host-web-shortcut', { detail }));
  }, { tabId, key, ...modifiers });
}

async function openNativeWorkspace(t, visits = 0, { hasTouch = false, transfers, downloadFolder = false } = {}) {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 800 }, deviceScaleFactor: 1.5, hasTouch });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const protectedPdf = await readFile(new URL('./fixtures/password-protected.pdf', import.meta.url));
  await page.addInitScript(({ encoded, visits, transfers, downloadFolder }) => {
    window.transfers = transfers;
    const pdf = atob(encoded);
    const book = { id: '2'.repeat(32), profileId: 'default', fileName: 'Sample.pdf', receivedBytes: pdf.length,
      status: 'completed', playableInClient: false, readableInClient: true, url: 'https://downloads.test/Sample.pdf' };
    const values = new Map(), pages = new Map(), entries = window.operations = [];
    const history = Array.isArray(visits) ? JSON.stringify(visits) : visits ? JSON.stringify(Array.from({ length: visits }, (_, i) => ({
      id: String(i + 1).padStart(32, '0'), profileId: 'default', title: 'Clip ' + (i + 1),
      url: 'https://film.example/clip/' + (i + 1), visitedAt: Date.now() - i * 60000,
    }))) : null;
    let title = null;
    const shader = window.shader = { document: '4-3-2-1', media: 1, video: 'available', tier: 'fast', starts: 0 };
    window.saved = values;
    const providers = window.providers = new Map();
    window.__TAURI_INTERNALS__ = { invoke: async (method, { request: r } = {}) => {
      if (method === 'playback_status') return { title, time: 0, duration: 60, ended: false, paused: true };
      if (method === 'stop') { entries.push({ operation: 'stop' }); title = null; return; }
      if (method === 'library_storage') {
        if (r.operation === 'pluginEnabledStates') return [...providers];
        if (r.operation === 'setPluginEnabled') {
          if (!r.onlyIfUnset || !providers.has(r.pluginId)) providers.set(r.pluginId, r.enabled);
          return;
        }
        if (r.operation === 'resetPluginPreference') { providers.delete(r.pluginId); return; }
        if (r.operation === 'readPreference' && r.name === 'settings_theme' && window.holdTheme) {
          window.readingTheme = true;
          await window.holdTheme;
        }
        const key = JSON.stringify([r.pluginId, r.slotId, r.key]);
        if (r.operation === 'get') return values.get(key) ?? (r.key === 'history' ? history : null);
        if (r.operation === 'set') { values.set(key, r.value); return; }
        if (r.operation === 'delete') { values.delete(key); return; }
        if (['readPreference', 'activeSlot'].includes(r.operation)) return null;
        return [];
      }
      if (method !== 'web_engine') throw Error('Unsupported ' + method);
      entries.push(r);
      switch (r.operation) {
        case 'capabilities': return { namedProfiles: true, privateProfiles: false, documentScripts: true, downloadTargets: 'http', webHeadset: true, menuClip: true,
          downloadFolder, pageTools: ['print', 'screenshot', 'devtools'] };
        case 'menuClip':
          if (!window.liveMenus) throw Error('Clipping unavailable');
          return;
        case 'pageTool': return r.tool === 'screenshot' ? {
          png: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
        } : {};
        case 'webHeadset': return;
        case 'downloadFiles': {
          const files = window.transfers
            ? window.transfers.filter(file => r.ids.includes(file.id) && file.status === 'completed')
            : r.ids.map(id => id === book.id ? book : { id, fileName: 'Sample.mp4', receivedBytes: 1200, playableInClient: true });
          return { items: files.map(file => ({ ...file, revision: window.downloadRevision ?? '1'.repeat(64) })) };
        }
        case 'readBookRange': {
          if (r.id !== book.id || r.profileId !== book.profileId || r.fileName !== book.fileName ||
              r.expectedBytes !== pdf.length || r.offset < 0 || r.length > 262144 || r.revision !== '1'.repeat(64) ||
              !entries.filter(call => call.operation === 'present').at(-1).pauseMedia) throw Error('Invalid read');
          return { data: btoa(pdf.slice(r.offset, r.offset + r.length)) };
        }
        case 'scriptExchange': {
          if (!r.text.startsWith('typeof _video')) return {};
          const input = r.text.match(/\((\{.*\})\):null$/)?.[1];
          if (input) {
            const command = JSON.parse(input);
            if (command.action === 'prepare') shader.job = command.job;
            if (command.action === 'start') { shader.state = 'ready'; shader.starts++; }
            if (command.action === 'stop' && command.job === shader.job) delete shader.job;
          }
          return { message: JSON.stringify(shader) };
        }
        case 'open': pages.set(r.tabId, { urls: [r.url], index: 0 }); return;
        case 'navigate': {
          const tab = pages.get(r.tabId);
          tab.urls.splice(++tab.index, Infinity, r.url);
          return;
        }
        case 'back': pages.get(r.tabId).index--; return;
        case 'forward': pages.get(r.tabId).index++; return;
        case 'find': {
          const result = window.findResult ?? (r.backwards ? { found: true } : { total: 3, current: 1 });
          pages.get(r.tabId).matches = { query: r.text, ...result };
          return;
        }
        case 'clearMatches': pages.get(r.tabId).matches = undefined; return;
        case 'read': {
          const { urls, index, matches } = pages.get(r.tabId);
          return { url: urls[index], title: 'The current page', loading: false, matches,
            contextMenu: window.menu?.shift(), canGoBack: index > 0, canGoForward: index + 1 < urls.length, popups: [] };
        }
        case 'close': pages.delete(r.tabId); return;
        case 'playDownload':
          if (r.revision !== (window.downloadRevision ?? '1'.repeat(64))) throw Error('Download changed');
          title = 'Sample.mp4'; return;
        case 'deleteDownload':
          if (r.revision !== (window.downloadRevision ?? '1'.repeat(64))) throw Error('Download changed');
          window.transfers = window.transfers.filter(item => item.id !== r.id || item.profileId !== r.profileId);
          return;
        case 'openDownloadFolder':
          if (!downloadFolder || window.folderUnavailable) throw Error('Folder unavailable');
          return;
        case 'downloads': return window.transfers ?? [{ id: '1'.repeat(32), profileId: 'default', fileName: 'Sample.mp4', receivedBytes: 1200,
          status: 'completed', playableInClient: true, url: 'https://downloads.test/Sample.mp4' }, book];
        case 'shutdown': pages.clear(); return;
      }
    } };
  }, { encoded: protectedPdf.toString('base64'), visits, transfers, downloadFolder });
  // Tauri adds a nonce to the static styles before the native WebView loads the app.
  await page.route(/\/\?native$/, async route => {
    const response = await route.fetch();
    const html = (await response.text()).replace(/<style\b/g, '<style nonce="d29ya3NwYWNl"')
      .replace('<head>', `<head><meta http-equiv="Content-Security-Policy" content="style-src 'self' 'nonce-d29ya3NwYWNl' blob:">`);
    await route.fulfill({ response, body: html });
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  const button = name => page.getByRole('button', { name, exact: true });
  await button('Switch source or view').click();
  await page.locator('.mm-scope-menu').getByRole('button', { name: 'Browser', exact: true }).click();
  const address = page.getByRole('textbox', { name: 'Search or enter an address' });
  await address.waitFor();
  return { page, button, address, errors };
}

test('history and address suggestions restore the deleted visit without obscuring the current one', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 16);
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const focused = page.locator(':focus');
  const records = page.locator('.browser-records');
  const visit = n => records.locator('.record-open').filter({ hasText: 'Clip ' + n });
  await button('History').click();
  await visit(10).waitFor();
  await page.setViewportSize({ width: 568, height: 168 });
  await visit(10).press('Delete');
  await visit(11).and(focused).waitFor();
  const reachable = el => {
    const box = el.getBoundingClientRect();
    return box.width >= 44 && box.height >= 44 && box.top >= 0 && box.bottom <= 168 &&
      el.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
  };
  assert.ok(await undo.evaluate(reachable));
  assert.ok(await visit(11).evaluate(reachable));
  await page.keyboard.press('Control+z');
  await visit(10).and(focused).waitFor();
  const filter = page.locator('.browser-filter input');
  await filter.fill('Clip 13');
  await filter.press('ArrowDown');
  await visit(13).and(focused).waitFor();
  await page.keyboard.press('Delete');
  await undo.and(focused).waitFor();
  await page.keyboard.press('Enter');
  await visit(13).and(focused).waitFor();
  assert.equal(await filter.inputValue(), 'Clip 13');
  await page.keyboard.press('Escape');
  await records.waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 568, height: 488 });
  await address.fill('clip');
  await keyboardInset(page, 320);
  for (let i = 0; i < 10; ++i) await address.press('ArrowDown');
  await address.press('Shift+Delete');
  await undo.waitFor();
  const selected = page.getByRole('option', { selected: true });
  await selected.filter({ hasText: 'Clip 11' }).waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('.address-result [aria-selected=true]');
    const box = row.getBoundingClientRect();
    return box.top >= document.querySelector('.address-field').getBoundingClientRect().bottom && box.bottom <= 168;
  });
  assert.ok(await address.evaluate(reachable));
  assert.ok(await selected.evaluate(reachable));
  assert.ok(await undo.evaluate(reachable));
  await undo.click();
  await page.getByRole('option', { name: /Clip 10/ }).and(focused).waitFor();
  assert.equal(await address.inputValue(), 'clip');
  assert.deepEqual(errors, []);
});

test('browser paths support local script searches while copying the original URL', async t => {
  const url = new URL('https://video.example:8443/海底世界/第03集?from=TV%2FHD%3F').href;
  const visits = [url, 'https://video.example:8443/other'].map((url, i) => ({
    id: String(i + 1).padStart(32, '0'), profileId: 'default', title: 'Ocean', url, visitedAt: Date.now() - i * 60000,
  }));
  const { page, address, errors } = await openNativeWorkspace(t, visits, { hasTouch: true });
  const path = '/海底世界/第03集?from=TV%2FHD%3F';
  const options = page.locator('.address-result');
  for (const term of ['第03集', url]) {
    await address.fill(term);
    await options.locator('.address-path').getByText(path, { exact: true }).waitFor();
    assert.equal(await options.count(), 1);
  }
  await address.fill('');
  await page.keyboard.press('Control+h');
  await page.locator('.browser-filter input').fill('海底世界');
  const record = page.locator('.browser-records .browser-record');
  await record.nth(1).waitFor({ state: 'detached' });
  await record.locator('.address-path').getByText(path, { exact: true }).waitFor();
  await record.locator('.record-more').click();
  const menu = page.locator('dialog.record-actions');
  await menu.locator('.address-path').getByText(path, { exact: true }).waitFor();
  await menu.getByRole('button', { name: 'Copy address' }).click();
  await page.getByRole('alertdialog').getByText(url, { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await record.locator('.record-open').click();
  const bar = page.locator('.address-capsule');
  await page.setViewportSize({ width: 1160, height: 714 });
  await bar.getByText('https://video.example:8443' + path, { exact: true }).waitFor();
  assert.equal(await bar.getAttribute('aria-description'), url);
  await page.setViewportSize({ width: 320, height: 568 });
  await bar.getByText('video.example:8443', { exact: true }).waitFor();
  assert.ok(await bar.locator('.address-port').evaluate(port =>
    port.getBoundingClientRect().right <= port.closest('button').getBoundingClientRect().right));
  await page.keyboard.press('Control+h');
  await page.locator('.browser-filter input').waitFor();
  await page.keyboard.press('F6');
  await address.and(page.locator(':focus')).waitFor();
  assert.equal(await address.inputValue(), url);
  assert.ok(await address.evaluate(async input => {
    // Let the browser finish scrolling its newly focused selection into view.
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    return input.scrollLeft === 0 && input.selectionStart === 0 && input.selectionEnd === input.value.length;
  }));
  assert.deepEqual(errors, []);
});

test('browser results and their menus identify same-title episodes at phone widths', async t => {
  const visits = [11, 12].map(id => ({
    id: String(id).padStart(32, '0'), profileId: 'default', title: 'Arctic Ocean', visitedAt: Date.now() - id * 60000,
    url: 'https://video.example:8443/tv/library/arctic-ocean/season-01/episode-' + id,
  }));
  const { page, button, address, errors } = await openNativeWorkspace(t, visits, { hasTouch: true });
  const check = async row => {
    const path = row.locator('.address-path');
    await path.waitFor();
    assert.equal(await row.locator('.address-port').textContent(), ':8443');
    assert.ok(await path.evaluate(node => {
      const source = node.textContent;
      if (!source.endsWith('episode-12')) return false;
      const end = document.createRange();
      end.setStart(node.firstChild, source.length - 2);
      end.setEnd(node.firstChild, source.length);
      const digits = end.getBoundingClientRect(), box = node.getBoundingClientRect();
      return digits.width > 0 && digits.left >= box.left - 1 && digits.right <= box.right + 1;
    }), 'The distinguishing episode number stays visible at the end of the URL');
  };
  const option = page.locator('.address-result').last();
  await check(option);
  await address.fill('episode-1');
  await check(option);
  await option.locator('.record-more').tap();
  const menu = page.locator('dialog.record-actions');
  await check(menu);
  await page.keyboard.press('Escape');
  await address.fill('');
  await page.setViewportSize({ width: 320, height: 568 });
  await page.keyboard.press('Control+h');
  const record = page.locator('.browser-records .browser-record').last();
  await check(record);
  assert.equal(await record.locator('.record-more').getAttribute('aria-description'), visits[1].url);
  await record.locator('.record-more').tap();
  await check(menu);
  await menu.getByRole('button', { name: 'Bookmark', exact: true }).tap();
  const editor = page.locator('form.bookmark-editor');
  await editor.locator('input[name=folder]').fill('Watch later');
  await button('Save').tap();
  await editor.waitFor({ state: 'detached' });
  await page.keyboard.press('Escape');
  await page.locator('dialog.space-sheet').waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+o');
  await record.locator('.record-folder').getByText('Watch later').waitFor();
  await check(record);
  await record.locator('.record-more').tap();
  await check(menu);
  await menu.getByRole('button', { name: 'Copy address' }).tap();
  await page.getByRole('alertdialog').getByText(visits[1].url, { exact: true }).waitFor();
  assert.deepEqual(errors, []);
});

test('browser links open in the background without losing filters, folders or address drafts', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 6);
  await page.setViewportSize({ width: 1160, height: 660 });
  const tabs = page.locator('.browser-tabs [role=tab]');
  const focused = page.locator(':focus');
  await page.keyboard.press('Control+h');
  const filter = page.locator('.browser-filter input');
  await filter.fill('Clip 2');
  const row = page.locator('.browser-records .record-open');
  await page.waitForFunction(() => document.querySelectorAll('.browser-records .record-open').length === 1);
  await row.click({ button: 'middle' });
  await tabs.nth(1).waitFor();
  await row.click({ modifiers: ['Control'] });
  await tabs.nth(2).waitFor();
  assert.equal(await filter.inputValue(), 'Clip 2');
  assert.equal(await row.getAttribute('aria-description'), 'https://film.example/clip/2');
  await filter.fill('');
  await page.keyboard.press('Escape');
  await filter.waitFor({ state: 'detached' });

  await address.fill('https://radio.example/listen');
  await address.press('Enter');
  await page.locator('.space-bar [data-symbol=reload]:enabled').waitFor();
  await page.keyboard.press('Control+d');
  const editor = page.locator('.bookmark-editor');
  await editor.locator('input').first().fill('Radio Archive');
  await editor.locator('input').last().fill('Weekend');
  await editor.locator('button[type=submit]').click();
  await editor.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+b');
  const bookmark = page.locator('.bookmark-bar .record-menu > button').filter({ hasText: 'Radio Archive' });
  await bookmark.click({ button: 'middle' });
  await button('Tabs (4)').waitFor();
  const menu = page.locator('.record-actions');
  await bookmark.click({ button: 'right' });
  await menu.getByRole('button', { name: 'Edit bookmark', exact: true }).click();
  await editor.locator('input').first().and(focused).waitFor();
  assert.ok((await editor.boundingBox()).x < (await bookmark.boundingBox()).x + 60);
  await page.keyboard.press('Escape');
  await bookmark.and(focused).waitFor();
  await bookmark.press('Shift+F10');
  await menu.waitFor();
  await page.keyboard.press('Escape');
  await menu.waitFor({ state: 'detached' });

  await page.keyboard.press('Control+t');
  const folders = page.locator('.space-start .record-folders .choice-trigger');
  await folders.click();
  await page.getByRole('option', { name: 'Weekend', exact: true }).click();
  await folders.filter({ hasText: 'Weekend' }).waitFor();
  const clip = page.getByRole('option', { name: 'Clip 1', exact: true });
  assert.equal(await clip.count(), 0);
  await address.fill('clip');
  await clip.click({ modifiers: ['Control'] });
  await button('Tabs (6)').waitFor();
  await address.and(focused).waitFor();
  await page.mouse.click(48, 390);
  await folders.filter({ hasText: 'Weekend' }).waitFor();
  assert.equal(await address.inputValue(), 'clip');
  await page.keyboard.press('Control+l');
  await clip.waitFor();
  await address.press('Escape');
  assert.equal(await address.inputValue(), '');
  await folders.filter({ hasText: 'Weekend' }).waitFor();
  assert.deepEqual(errors, []);
});

test('browser menus distinguish pointer opening from keyboard selection and restore the address draft', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 3, { hasTouch: true });
  await page.setViewportSize({ width: 320, height: 568 });
  const more = button('More'), tabs = button('Tabs (1)'), focused = page.locator(':focus');
  await address.fill('clip');
  await tabs.tap();
  await page.locator('.space-tab-list button[aria-current=true]').filter({ hasText: 'clip' }).waitFor();
  await page.locator('dialog.space-sheet[open] header button').first().tap();
  await tabs.and(focused).waitFor();
  await more.waitFor();
  const fill = button => button.evaluate(node => getComputedStyle(node).backgroundColor);
  assert.equal(await fill(tabs), await fill(more));
  assert.equal(await address.inputValue(), 'clip');
  await address.tap();
  await page.getByRole('option', { name: 'Clip 1', exact: true }).waitFor();
  await page.touchscreen.tap(6, 140);
  await more.tap();
  const menu = page.locator('dialog.space-sheet[open]');
  await menu.and(focused).waitFor();
  for (const width of [820, 1180]) {
    await page.setViewportSize({ width, height: 660 });
    await page.waitForFunction(desktop => {
      const trigger = document.querySelector('.space-more');
      const button = trigger.getBoundingClientRect();
      const dialog = document.querySelector('.space-sheet[open]').getBoundingClientRect();
      return !!trigger.closest('.browser-tab-bar') === desktop &&
        Math.abs(button.right - dialog.right) < 2 && dialog.top >= button.bottom && dialog.bottom <= innerHeight;
    }, width >= 1024);
  }
  await page.keyboard.press('Escape');
  await more.and(focused).waitFor();
  assert.notEqual(await fill(more), await fill(tabs));
  const current = name => menu.getByRole('button', { name, exact: true }).and(focused).waitFor();
  await more.press('ArrowDown');
  await current('New tab');
  await page.keyboard.press('ArrowDown');
  await current('Bookmarks');
  await page.keyboard.press('End');
  await current('Settings');
  await page.keyboard.press('ArrowDown');
  await current('New tab');
  await page.keyboard.press('Escape');
  await more.and(focused).waitFor();
  await page.keyboard.press('ArrowUp');
  await current('Settings');
  await page.keyboard.press('Home');
  await current('New tab');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+l');
  assert.deepEqual(await address.evaluate(field => [field.value, field.selectionStart, field.selectionEnd]), ['clip', 0, 4]);
  assert.deepEqual(errors, []);
});

test('browser list shortcuts preserve address drafts and stay out of editors', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 3);
  await page.setViewportSize({ width: 1160, height: 714 });
  const sheets = page.locator('dialog.space-sheet');
  const filter = sheets.locator('.browser-filter input');
  const open = async (shortcut, title) => {
    await page.keyboard.press(shortcut);
    await page.getByRole('dialog', { name: title, exact: true }).waitFor();
  };
  const selected = field => field.evaluate(node => node.value.slice(node.selectionStart, node.selectionEnd));
  await address.fill('unfinished draft');
  await address.evaluate(node => node.setSelectionRange(3, 8));
  await open('Control+h', 'History');
  await filter.fill('clip');
  await page.keyboard.press('Control+h');
  assert.equal(await selected(filter), 'clip');
  await open('Control+j', 'Downloads');
  assert.equal(await filter.inputValue(), '');
  await open('Control+Shift+o', 'Bookmarks');
  await page.keyboard.press('Control+t');
  await button('Tabs (2)').waitFor();
  await sheets.waitFor({ state: 'detached' });
  assert.equal(await address.inputValue(), '');
  await open('Control+j', 'Downloads');
  await page.keyboard.press('Control+1');
  await sheets.waitFor({ state: 'detached' });
  await address.and(page.locator(':focus')).waitFor();
  assert.equal(await selected(address), 'inish');
  await open('Control+h', 'History');
  await page.keyboard.press('Control+l');
  await sheets.waitFor({ state: 'detached' });
  assert.equal(await selected(address), 'unfinished draft');
  await button('More').click();
  await page.keyboard.press('Alt+d');
  await sheets.waitFor({ state: 'detached' });
  await address.and(page.locator(':focus')).waitFor();
  await open('Control+h', 'History');
  await sheets.locator('.browser-record .record-more').first().click();
  await page.locator('.record-actions').getByRole('button', { name: 'Bookmark', exact: true }).click();
  const folder = page.locator('form.bookmark-editor input[name=folder]');
  await folder.fill('Watch later');
  for (const key of ['Control+j', 'Control+t', 'Control+l']) await page.keyboard.press(key);
  assert.equal(await folder.inputValue(), 'Watch later');
  assert.deepEqual(errors, []);
});

test('new tabs and settings share the navigation toolbar with web pages', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 3);
  const toolbar = page.getByRole('toolbar', { name: 'Browser' });
  const field = toolbar.locator('.address-field');
  for (const width of [250, 274, 320, 390]) {
    await page.setViewportSize({ width, height: 568 });
    await address.fill('film.example/clip/2');
    await page.waitForFunction(() => {
      const input = document.querySelector('.space-bar input');
      return input?.offsetWidth >= 64 && input.offsetHeight >= 44;
    });
    assert.ok(await toolbar.evaluate(bar => bar.scrollWidth <= bar.clientWidth));
    await toolbar.getByRole('button', { name: 'Clear' }).click();
    assert.equal(await address.inputValue(), '');
    await button('More').waitFor();
    await page.waitForFunction(hint => document.querySelector('.space-bar input')?.placeholder === hint,
      width === 390 ? 'Search or type URL' : 'Search');
    assert.equal(await address.getAttribute('aria-label'), 'Search or enter an address');
    assert.ok(await page.locator('.address-shortcuts button').evaluateAll((buttons, stacked) => {
      const rows = buttons.map(button => button.getBoundingClientRect());
      return rows.length === 3 && rows.every(row => row.height >= 44 && row.left >= 0 && row.right <= innerWidth) &&
        rows.slice(1).every((row, i) => stacked ? row.top >= rows[i].bottom : row.left >= rows[i].right);
    }, width < 300));
  }
  await page.setViewportSize({ width: 654, height: 500 });
  await address.fill('film.example');
  await toolbar.getByRole('option', { name: 'Clip 1', exact: true }).waitFor();
  await page.waitForFunction(() => {
    const path = document.querySelector('.space-bar .address-path');
    const panel = path?.closest('.address-suggestions').getBoundingClientRect();
    return panel && panel.left >= 0 && panel.right <= innerWidth && path.clientWidth >= path.scrollWidth;
  });
  await page.setViewportSize({ width: 1180, height: 168 });
  await address.press('ArrowDown');
  await address.press('Shift+Delete');
  await button('Undo').waitFor();
  await page.waitForFunction(() => {
    const row = document.querySelector('.address-result [aria-selected=true]')?.getBoundingClientRect();
    const undo = document.querySelector('.history-undo button')?.getBoundingClientRect();
    return row && undo && row.bottom <= innerHeight && row.right <= undo.left && undo.bottom <= innerHeight;
  });
  await button('Undo').click();
  await toolbar.getByRole('option', { name: 'Clip 1', exact: true }).waitFor();
  await page.setViewportSize({ width: 1180, height: 740 });
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  assert.equal(await page.getByRole('textbox').count(), 1);
  assert.equal(await page.locator('.space-start input').count(), 0);
  await toolbar.locator('[data-symbol=reload]:disabled').waitFor();
  const origin = async node => {
    const { x, y, height } = await node.boundingBox();
    return { x, y, height };
  };
  const initial = await origin(field);
  await address.fill('https://user@film.example');
  await address.press('Enter');
  await page.getByRole('alert').waitFor();
  assert.equal(await page.getByRole('alert').count(), 1);
  assert.ok(await address.evaluate(input => document.activeElement === input));
  await address.fill('clip');
  await page.getByRole('alert').waitFor({ state: 'detached' });
  await address.press('ArrowDown');
  await toolbar.getByRole('option', { selected: true, name: /Clip 1/ }).waitFor();
  await address.press('Enter');
  await button('Edit address').waitFor();
  assert.deepEqual(await origin(button('Edit address')), initial);
  await page.keyboard.press('Control+,');
  await page.getByRole('navigation', { name: 'Settings' }).waitFor();
  await page.keyboard.press('Control+l');
  assert.deepEqual(await origin(field), initial);
  await address.press('Escape');
  await page.keyboard.press('Control+t');
  await address.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await origin(field), initial);
  assert.equal(await address.inputValue(), '');
  assert.deepEqual(errors, []);
});

test('reopening a page leaves an unfinished address in memory and Alt+Enter follows the selected suggestion', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 3);
  await page.setViewportSize({ width: 1240, height: 680 });
  const primary = 'https://radio.example/today';
  const location = url => page.locator('.address-capsule').getByText(url, { exact: true });
  await address.fill(primary);
  await address.press('Enter');
  await location(primary).waitFor();
  await page.keyboard.press('Control+w');
  await address.fill('unsubmitted concert');
  await address.evaluate(field => field.setSelectionRange(3, 9));
  await page.keyboard.press('Control+Shift+t');
  await location(primary).waitFor();
  await button('Tabs (2)').waitFor();
  assert.ok(await page.evaluate(() => !JSON.stringify([...window.saved.values()]).includes('unsubmitted concert')));
  await page.keyboard.press('Control+Tab');
  await address.and(page.locator(':focus')).waitFor();
  assert.equal(await address.inputValue(), 'unsubmitted concert');
  assert.ok(await address.evaluate(field => field.selectionStart === 3 && field.selectionEnd === 9));
  await address.fill('clip');
  await address.press('ArrowDown');
  await address.press('Alt+Enter');
  await location('https://film.example/clip/1').waitFor();
  await button('Tabs (3)').waitFor();
  await page.keyboard.press('Control+w');
  await address.waitFor();
  assert.equal(await address.inputValue(), 'clip');
  await address.fill('https://user@film.example');
  await address.press('Alt+Enter');
  await page.getByRole('alert').waitFor();
  await button('Tabs (2)').waitFor();
  assert.equal(await address.inputValue(), 'https://user@film.example');
  assert.deepEqual(errors, []);
});

test('opening links follows click modifiers and tab commands respect the opener', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 4);
  await page.setViewportSize({ width: 1260, height: 700 });
  const clip = n => page.getByRole('option', { name: 'Clip ' + n, exact: true });
  const tabs = page.locator('.browser-tabs [role=tab]');
  const active = page.locator('.browser-tabs [role=tab][aria-selected=true]');
  for (let i = 1; i <= 3; i++) {
    await clip(i).click({ button: 'middle' });
    const linked = tabs.nth(i).filter({ hasText: 'Clip ' + i });
    await linked.waitFor();
    assert.equal(await linked.getAttribute('aria-description'), 'https://film.example/clip/' + i);
  }
  await page.keyboard.press('Control+t');
  await tabs.nth(4).and(active).waitFor();
  await page.keyboard.press('Control+w');
  await tabs.first().and(active).waitFor();
  await tabs.nth(1).click({ button: 'right' });
  const menu = page.locator('.tab-actions');
  await menu.waitFor();
  assert.ok(await menu.evaluate(panel => [...panel.querySelectorAll('button')].every(item =>
    item.clientWidth >= panel.clientWidth * .85 && item.scrollWidth <= item.clientWidth + 1 &&
    item.scrollHeight <= item.clientHeight + 1)));
  await menu.getByRole('button', { name: 'New tab', exact: true }).click();
  await tabs.nth(2).and(active).waitFor();
  await address.and(page.locator(':focus')).waitFor();
  await clip(4).click({ modifiers: ['Control', 'Shift'] });
  const current = page.locator('.address-capsule');
  await current.getByText('https://film.example/clip/4', { exact: true }).waitFor();
  await button('Tabs (6)').waitFor();
  await page.keyboard.press('Control+h');
  await page.locator('.browser-records .record-open').filter({ hasText: 'Clip 2' }).click();
  await current.getByText('https://film.example/clip/2', { exact: true }).waitFor();
  await button('Tabs (6)').waitFor();
  assert.deepEqual(errors, []);
});

test('the tab switcher reveals the current page and keeps keyboard focus and the filter across closes', async t => {
  const { page, button, errors } = await openNativeWorkspace(t, 7, { hasTouch: true });
  await page.setViewportSize({ width: 1180, height: 660 });
  for (let i = 1; i <= 7; i++) {
    await page.getByRole('option', { name: 'Clip ' + i, exact: true }).click({ button: 'middle' });
    await button('Tabs (' + (i + 1) + ')').waitFor();
  }
  await page.getByRole('tab', { name: 'Clip 7' }).click();
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  await page.setViewportSize({ width: 320, height: 568 });
  await button('Tabs (8)').click();
  const sheet = page.getByRole('dialog', { name: 'Open tabs' });
  const filter = sheet.getByRole('textbox', { name: 'Search open tabs' });
  const list = sheet.getByRole('list');
  await list.locator('[aria-current=true] .address-path').filter({ hasText: '/clip/7' }).waitFor();
  const visible = () => page.waitForFunction(() => {
    const list = document.querySelector('.space-tab-list');
    const box = list.getBoundingClientRect();
    const row = list.querySelector('[aria-current=true]').closest('li').getBoundingClientRect();
    return box.height >= row.height && row.top >= box.top - 1 && row.bottom <= box.bottom + 1 && box.bottom <= innerHeight;
  });
  await visible();
  await page.setViewportSize({ width: 568, height: 168 });
  await visible();
  await filter.fill('film');
  await filter.press('ArrowUp');
  const focused = list.locator('button:focus');
  await focused.and(list.locator('[aria-current=true]')).waitFor();
  for (const name of ['Clip 6', 'Clip 5']) {
    await page.keyboard.press('Delete');
    await focused.filter({ hasText: name }).waitFor();
    assert.equal(await filter.inputValue(), 'film');
    assert.ok(await list.evaluate(node => node.scrollTop > 0));
  }
  await filter.fill('/clip/5');
  await filter.press('ArrowDown');
  await page.keyboard.press('Delete');
  await sheet.getByRole('status').getByText('No matches').waitFor();
  await filter.and(page.locator(':focus')).waitFor();
  await filter.press('Escape');
  await visible();
  assert.equal(await filter.inputValue(), '');
  await filter.press('Escape');
  await sheet.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('record and tab menus distinguish touch dismissal from keyboard navigation', async t => {
  const { page, button, errors } = await openNativeWorkspace(t, 3, { hasTouch: true });
  await page.setViewportSize({ width: 375, height: 740 });
  const rows = page.locator('.address-result');
  const menu = page.locator('dialog.record-actions[open]');
  const focused = page.locator(':focus');
  for (const index of [0, 1]) {
    const trigger = rows.nth(index).locator('.record-more');
    await trigger.tap();
    await menu.and(focused).waitFor();
    await menu.getByRole('button').first().tap();
    await button('Tabs (' + (index + 2) + ')').waitFor();
    await trigger.and(focused).waitFor();
  }
  assert.equal(await rows.evaluateAll(items => new Set(items.map(item => getComputedStyle(item).backgroundColor)).size), 1);
  const checkKeys = async trigger => {
    await trigger.press('ArrowUp');
    const choices = menu.getByRole('button', { disabled: false });
    await choices.last().and(focused).waitFor();
    await page.keyboard.press('ArrowDown');
    await choices.first().and(focused).waitFor();
    await page.keyboard.press('Escape');
    await trigger.and(focused).waitFor();
  };
  await checkKeys(rows.nth(1).locator('.record-more'));
  await button('Tabs (3)').tap();
  const tabs = page.locator('.space-tab-list');
  const more = tabs.locator('.tab-more').nth(1);
  await more.tap();
  await menu.and(focused).waitFor();
  await page.setViewportSize({ width: 568, height: 168 });
  await page.waitForFunction(() => {
    const buttons = document.querySelectorAll('.tab-actions .anchored-popover-item');
    const second = buttons[1].getBoundingClientRect();
    const box = buttons[1].closest('[data-scroll]').getBoundingClientRect();
    return second.height >= 44 && second.top >= box.top && second.bottom <= box.bottom && box.bottom <= innerHeight;
  });
  await page.touchscreen.tap(24, 16);
  await more.and(focused).waitFor();
  assert.equal(await more.evaluate(node => getComputedStyle(node).backgroundColor),
    await tabs.locator('.tab-more').first().evaluate(node => getComputedStyle(node).backgroundColor));
  await checkKeys(more);
  await page.keyboard.press('Escape');
  await tabs.waitFor({ state: 'detached' });
  assert.deepEqual(errors, []);
});

test('address selection cancels a stale suggestion and native Alt shortcuts stay in the active tab', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t, 3);
  await page.setViewportSize({ width: 1180, height: 680 });
  const selected = page.getByRole('option', { selected: true });
  const location = url => page.locator('.address-capsule').getByText(url, { exact: true });
  await address.fill('clip');
  for (const key of ['Home', 'Control+a', 'Alt+d', 'F6', 'Control+l']) {
    await address.press('ArrowDown');
    await selected.waitFor();
    await address.press(key);
    await selected.waitFor({ state: 'detached' });
    assert.equal(await address.getAttribute('aria-activedescendant'), null);
  }
  assert.ok(await address.evaluate(field => field.selectionStart === 0 && field.selectionEnd === 4));
  await address.press('Enter');
  const first = 'https://duckduckgo.com/?q=clip', next = 'https://film.example/clip/2';
  await location(first).waitFor();
  const id = await page.evaluate(() => window.operations.find(item => item.operation === 'open').tabId);
  const alt = (key, tabId = id) => childShortcut(page, tabId, key, { altKey: true });
  await alt('d', 'stale');
  assert.equal(await address.count(), 0);
  await alt('d');
  await address.and(page.locator(':focus')).waitFor();
  assert.ok(await address.evaluate(field => field.selectionStart === 0 && field.selectionEnd === field.value.length));
  await address.fill('clip');
  await address.press('ArrowDown');
  await selected.waitFor();
  await address.click();
  await selected.waitFor({ state: 'detached' });
  await address.fill(next);
  await address.press('Enter');
  await location(next).waitFor();
  await page.locator('.space-bar [data-symbol=back]:enabled').waitFor();
  await alt('ArrowLeft');
  await location(first).waitFor();
  await alt('ArrowRight');
  await location(next).waitFor();
  await button('Tabs (1)').waitFor();
  await alt('Home');
  await address.and(page.locator(':focus')).waitFor();
  await button('Tabs (2)').waitFor();
  assert.deepEqual(errors, []);
});

test('browser bookmarks reuse visit titles and folders with the keyboard open', async t => {
  const { page, errors } = await openNativeWorkspace(t, 6, { hasTouch: true });
  const editor = page.locator('.bookmark-editor');
  const folder = editor.locator('input[name=folder]');
  const save = editor.locator('button[type=submit]');
  const add = async n => {
    const row = page.locator('.address-result').filter({ has: page.getByRole('option', { name: 'Clip ' + n, exact: true }) });
    await row.locator('.record-more').click();
    await page.locator('.record-actions').getByRole('button', { name: 'Bookmark', exact: true }).click();
    assert.equal(await editor.locator('input[name=title]').inputValue(), 'Clip ' + n);
    assert.equal(await editor.locator('input[name=url]').inputValue(), 'https://film.example/clip/' + n);
  };
  await add(3);
  assert.equal(await editor.locator('.choice-trigger').count(), 0);
  await folder.fill('Watch later');
  await save.click();
  await editor.waitFor({ state: 'detached' });
  await add(2);
  await folder.press('ArrowDown');
  await page.getByRole('option', { name: 'Watch later', exact: true }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.choice-panel').waitFor({ state: 'detached' });
  assert.equal(await folder.inputValue(), 'Watch later');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Continue editing' }).click();
  await checkKeyboardAccess(page, folder, { width: 568, visible: 168 });
  await save.click();
  await editor.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+o');
  await page.locator('.browser-records .record-folder').nth(1).waitFor();
  assert.ok(await page.locator('.browser-records .record-folder').evaluateAll(nodes =>
    nodes.length === 2 && nodes.every(node => node.textContent.trim() === 'Watch later')));
  assert.deepEqual(errors, []);
});

test('browser bookmark removal keeps undo reachable from the list, page and bookmarks bar', async t => {
  const { page, address, errors } = await openNativeWorkspace(t);
  await page.setViewportSize({ width: 1160, height: 660 });
  const editor = page.locator('.bookmark-editor');
  const save = editor.locator('button[type=submit]');
  const undo = page.getByRole('button', { name: 'Undo', exact: true });
  const focused = page.locator(':focus');
  const rows = page.locator('.browser-records .record-open');
  const bar = page.locator('.bookmark-bar .record-menu > button');
  for (const n of [1, 2, 3]) {
    await page.keyboard.press('Control+l');
    await address.fill('https://festival.example/film/' + n);
    await address.press('Enter');
    await page.locator('.space-bar [data-symbol=reload]:enabled').waitFor();
    await page.keyboard.press('Control+d');
    assert.equal(await editor.locator('input[name=url]').inputValue(), 'https://festival.example/film/' + n);
    await editor.locator('input[name=title]').fill('Film ' + n);
    await editor.locator('input[name=folder]').fill('Festival');
    await save.click();
    await editor.waitFor({ state: 'detached' });
  }
  await page.keyboard.press('Control+d');
  const url = editor.locator('input[name=url]');
  const saved = await url.inputValue();
  await page.setViewportSize({ width: 1160, height: 168 });
  await url.fill('file:///movie');
  await url.press('Enter');
  await editor.getByRole('alert').waitFor();
  await page.waitForFunction(() => {
    const form = document.querySelector('.bookmark-editor');
    const controls = form.querySelectorAll('input[aria-invalid=true], [role=alert], .dialog-actions > button');
    return controls.length === 4 && [...controls].every(node => {
      const box = node.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight &&
        node.contains(document.elementFromPoint(box.x + box.width / 2, box.bottom - 3));
    });
  });
  await page.setViewportSize({ width: 844, height: 320 });
  await page.locator('.space-sheet:not([data-anchored])').waitFor();
  assert.equal(await url.inputValue(), 'file:///movie');
  await url.fill(saved);
  await page.setViewportSize({ width: 1160, height: 660 });
  await editor.getByRole('button', { name: 'Remove', exact: true }).click();
  await undo.waitFor();
  await page.keyboard.press('Control+z');
  await undo.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+Shift+b');
  await bar.nth(2).waitFor();
  await bar.first().press('Delete');
  await bar.filter({ hasText: 'Film 2' }).and(focused).waitFor();
  await undo.click();
  await bar.filter({ hasText: 'Film 3' }).and(focused).waitFor();
  await page.keyboard.press('Control+Shift+o');
  await rows.nth(2).waitFor();
  await page.setViewportSize({ width: 568, height: 168 });
  await rows.first().press('Delete');
  await rows.filter({ hasText: 'Film 2' }).and(focused).waitFor();
  assert.ok(await undo.evaluate(button => {
    const box = button.getBoundingClientRect();
    return box.bottom <= innerHeight && box.height >= 44 && button.contains(document.elementFromPoint(box.x + 8, box.y + 8));
  }));
  await page.keyboard.press('Delete');
  await rows.filter({ hasText: 'Film 1' }).and(focused).waitFor();
  await page.keyboard.press('Control+z');
  await rows.filter({ hasText: 'Film 2' }).and(focused).waitFor();
  assert.equal(await rows.evaluateAll(nodes => nodes.map(node => node.querySelector('.record-label > bdi').textContent).join(',')),
    'Film 3,Film 2,Film 1');
  assert.deepEqual(errors, []);
});

test('browser surfaces live downloads and keeps the selected record as progress changes', async t => {
  const file = { profileId: 'default', receivedBytes: 512, playableInClient: false, url: 'https://media.test:8443/get' };
  const transfers = [
    { ...file, id: 'a'.repeat(32), fileName: 'Concert.flac', status: 'downloading' },
    { ...file, id: 'b'.repeat(32), fileName: 'Trailer.mp4', status: 'downloading', totalBytes: 1024 },
    { ...file, id: 'c'.repeat(32), fileName: 'Lost.mp4', status: 'failed', url: 'https://media.test:9443/get' },
  ];
  const { page, button, address, errors } = await openNativeWorkspace(t, 0, { transfers });
  const shortcut = page.locator('.address-shortcuts [data-symbol=download]');
  await shortcut.locator('.space-badge').getByText('2', { exact: true }).waitFor();
  await address.fill('https://media.test/');
  await address.press('Enter');
  await page.locator('.space-more[data-downloading]').waitFor();
  await page.setViewportSize({ width: 1180, height: 720 });
  const toolbar = page.locator('.space-bar [data-symbol=download]');
  await toolbar.click();
  const panel = page.getByRole('dialog', { name: 'Downloads', exact: true });
  const rows = panel.locator('.browser-record');
  assert.ok((await rows.first().textContent()).includes('Trailer.mp4'));
  const unknown = panel.getByRole('progressbar', { name: 'Concert.flac' });
  assert.equal(await unknown.getAttribute('value'), null);
  assert.equal(await panel.getByRole('progressbar', { name: 'Trailer.mp4' }).getAttribute('aria-valuetext'), '50%');
  const lost = rows.filter({ hasText: 'Lost.mp4' });
  assert.ok((await lost.textContent()).includes('media.test:9443'));
  await lost.getByRole('button').focus();
  await page.evaluate(() => { window.transfers[0].totalBytes = 2048; });
  await panel.locator('progress[aria-valuetext="25%"]').waitFor();
  await page.evaluate(() => { window.transfers[1].status = 'completed'; });
  await panel.getByRole('progressbar', { name: 'Trailer.mp4' }).waitFor({ state: 'detached' });
  assert.ok(await lost.getByRole('button').evaluate(node => node.matches(':focus')));
  assert.ok((await rows.first().textContent()).includes('Concert.flac'));
  await page.keyboard.press('Escape');
  assert.equal(await toolbar.locator('.space-badge').textContent(), '1');
  await page.evaluate(() => { window.transfers[0].status = 'cancelled'; });
  await toolbar.waitFor({ state: 'detached' });
  await button('More').click();
  await button('Downloads (3)').waitFor();
  assert.deepEqual(errors, []);
});

test('desktop browser opens only completed download folders by profile and handle', async t => {
  const file = { profileId: 'default', status: 'completed', receivedBytes: 1200, playableInClient: false, url: 'https://media.test/files' };
  const archive = '电影节'.repeat(75) + '-v03.zip';
  const transfers = [
    { ...file, id: 'a'.repeat(32), fileName: archive },
    { ...file, id: 'b'.repeat(32), fileName: 'Movie.mp4', playableInClient: true },
    { ...file, id: 'c'.repeat(32), fileName: 'Gone.zip', status: 'missing' },
  ];
  const { page, button, errors } = await openNativeWorkspace(t, 0, { transfers, downloadFolder: true });
  await page.setViewportSize({ width: 1200, height: 720 });
  await page.keyboard.press('Control+j');
  const folder = button('Open folder');
  await folder.waitFor();
  assert.ok((await folder.textContent()).includes(archive));
  await page.setViewportSize({ width: 274, height: 488 });
  assert.ok(await folder.locator('.media-file-name').evaluate(node => {
    const tail = node.lastElementChild.getBoundingClientRect(), box = node.getBoundingClientRect();
    return node.lastElementChild.textContent === 'v03.zip' && tail.left > box.left && tail.right <= box.right + 1;
  }));
  await folder.press('Shift+F10');
  const menu = page.getByRole('dialog', { name: archive, exact: true });
  await menu.getByRole('button', { name: 'Delete file' }).waitFor();
  assert.ok(await menu.evaluate(panel => [...panel.querySelectorAll('button')].every(button => {
    const box = button.getBoundingClientRect();
    return box.top >= 0 && box.bottom <= innerHeight && button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  })));
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 1200, height: 720 });
  await folder.press('Enter');
  await page.waitForFunction(() => window.operations.some(op => op.operation === 'openDownloadFolder'));
  const play = button('Play in player');
  await play.press('Shift+F10');
  const movie = page.getByRole('dialog', { name: 'Movie.mp4', exact: true });
  await movie.getByRole('button', { name: 'Open folder' }).click();
  await page.waitForFunction(() => window.operations.filter(op => op.operation === 'openDownloadFolder').length === 2);
  const requests = await page.evaluate(() => window.operations.filter(op =>
    ['openDownloadFolder', 'playDownload', 'deleteDownload', 'forgetDownload'].includes(op.operation)));
  assert.deepEqual(requests, transfers.slice(0, 2).map(({ id, profileId }) => ({ operation: 'openDownloadFolder', id, profileId })));
  await page.locator('.browser-record').filter({ hasText: 'Gone.zip' }).getByRole('button').click();
  const missing = page.getByRole('dialog', { name: 'Gone.zip', exact: true });
  await missing.getByRole('button', { name: 'Remove from list' }).waitFor();
  assert.equal(await missing.getByRole('button').count(), 1);
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.folderUnavailable = true; });
  await folder.click();
  await page.getByRole('alert').getByText('The download could not be opened or updated.').waitFor();
  await play.click();
  await page.getByRole('alertdialog').getByText('Movie.mp4', { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await play.and(page.locator(':focus')).waitFor();
  assert.equal(await page.getByRole('alert').count(), 0);
  assert.deepEqual(errors, []);
});

test('a replaced browser download needs a fresh confirmation even at the same name and size', async t => {
  const file = { id: 'a'.repeat(32), profileId: 'default', fileName: 'Movie.mp4', status: 'completed',
    receivedBytes: 1200, playableInClient: true, url: 'https://files.test/movie' };
  const { page, button, errors } = await openNativeWorkspace(t, 0, { transfers: [file], downloadFolder: true });
  await page.keyboard.press('Control+j');
  const entry = button('Play in player');
  const confirm = page.getByRole('alertdialog');
  const choose = async () => {
    await entry.press('Shift+F10');
    await page.getByRole('dialog', { name: file.fileName, exact: true }).getByRole('button', { name: 'Delete file' }).click();
    await confirm.getByText(file.fileName, { exact: true }).waitFor();
    assert.ok(!(await confirm.innerText()).includes('1'.repeat(64)));
  };
  await choose();
  await page.evaluate(() => { window.downloadRevision = '2'.repeat(64); });
  await confirm.getByRole('button', { name: 'Delete file' }).click();
  await page.getByRole('alert').getByText('The download could not be opened or updated.').waitFor();
  assert.equal(await page.evaluate(() => window.operations.some(op => op.operation === 'forgetDownload')), false);
  assert.equal(await page.evaluate(() => window.transfers.length), 1);
  await choose();
  await confirm.getByRole('button', { name: 'Delete file' }).click();
  await entry.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.operations.some(op => op.operation === 'forgetDownload'));
  const changes = await page.evaluate(() => window.operations.filter(op => op.operation === 'deleteDownload'));
  assert.deepEqual(changes.map(op => op.revision), ['1'.repeat(64), '2'.repeat(64)]);
  assert.ok(changes.every(op => op.id === file.id && op.profileId === file.profileId));
  assert.equal(await page.evaluate(() => window.transfers.length), 0);
  assert.deepEqual(errors, []);
});

async function openClosedEpisodes(t) {
  const workspace = await openNativeWorkspace(t);
  const { page, address } = workspace;
  await page.setViewportSize({ width: 1180, height: 720 });
  const urls = ['01', '02', '03'].map(id => 'https://video.example:8443/show/season-01/episode-' + id);
  for (const url of urls) {
    await address.fill(url);
    await address.press('Enter');
    await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
    await page.keyboard.press('Control+w');
    await address.waitFor();
  }
  return { ...workspace, urls };
}

test('browser recently closed keeps same-title tabs distinct and focus follows removal and undo', async t => {
  const { page, button, urls, errors } = await openClosedEpisodes(t);
  const trigger = page.locator('.browser-reopen');
  const rows = page.locator('.recent-restore');
  const focused = page.locator('.recent-restore:focus');
  const undo = page.locator('.space-footer .history-undo button');
  await trigger.click({ button: 'right' });
  await page.locator('dialog.space-sheet:focus').waitFor();
  assert.equal(await rows.count(), 3);
  assert.equal(await rows.first().locator('.address-port').textContent(), ':8443');
  assert.equal(await rows.first().locator('.address-path').textContent(), '/show/season-01/episode-03');
  await page.keyboard.press('Escape');
  await trigger.press('ArrowDown');
  await rows.first().and(focused).waitFor();
  await page.keyboard.press('ArrowDown');
  assert.equal(await focused.getAttribute('aria-description'), urls[1]);
  const visible = () => page.waitForFunction(() => {
    const item = document.querySelector('.recent-restore:focus');
    const bounds = item?.closest('[data-scroll]').getBoundingClientRect();
    const box = item?.getBoundingClientRect();
    return box && box.top >= bounds.top - 1 && box.bottom <= bounds.bottom + 1 && bounds.bottom <= innerHeight;
  });
  await page.setViewportSize({ width: 720, height: 168 });
  await visible();
  await page.setViewportSize({ width: 1150, height: 168 });
  await visible();
  await page.setViewportSize({ width: 568, height: 168 });
  await visible();
  await page.keyboard.press('Delete');
  await undo.waitFor();
  assert.equal(await focused.getAttribute('aria-description'), urls[0]);
  await visible();
  await page.keyboard.press('Control+z');
  await undo.waitFor({ state: 'detached' });
  assert.equal(await focused.getAttribute('aria-description'), urls[1]);
  await visible();
  await page.setViewportSize({ width: 1180, height: 720 });
  for (let count = 3; count; count--) {
    await page.keyboard.press('Delete');
    await rows.nth(count - 1).waitFor({ state: 'detached' });
  }
  await undo.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await rows.nth(2).waitFor();
  assert.equal(await focused.getAttribute('aria-description'), urls[2]);
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 320, height: 568 });
  await button('More').click();
  const recent = button('Recently closed');
  await recent.press('Enter');
  await rows.first().and(focused).waitFor();
  await page.keyboard.press('Shift+F10');
  const menu = page.locator('dialog.record-actions');
  await menu.locator('.address-path').getByText('episode-03').waitFor();
  await menu.getByRole('button', { name: 'Copy address' }).click();
  await page.getByRole('alertdialog').getByText(urls[2], { exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.recent-item .record-more').first().click();
  await menu.getByRole('button', { name: 'Remove from list' }).click();
  await undo.click();
  await rows.nth(2).waitFor();
  await page.keyboard.press('Escape');
  await recent.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  assert.deepEqual(errors, []);
});

test('browser background restores keep the draft, remaining choices and episode details', async t => {
  const { page, address, urls, errors } = await openClosedEpisodes(t);
  const draft = 'science fiction trailers';
  await address.fill(draft);
  await page.locator('.browser-reopen').click({ button: 'right' });
  const rows = page.locator('.recent-restore');
  await rows.first().click({ modifiers: ['Control'] });
  await rows.nth(2).waitFor({ state: 'detached' });
  await rows.last().click({ button: 'middle' });
  await rows.nth(1).waitFor({ state: 'detached' });
  assert.equal(await rows.first().getAttribute('aria-description'), urls[1]);
  const tabs = page.locator('.browser-tabs [role=tab]');
  assert.equal(await tabs.count(), 3);
  assert.equal(await tabs.last().getAttribute('aria-selected'), 'true');
  await page.keyboard.press('Escape');
  assert.equal(await address.inputValue(), draft);
  await page.locator('.browser-reopen').press('ArrowDown');
  await rows.first().click({ modifiers: ['Control', 'Shift'] });
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  assert.ok((await tabs.first().getAttribute('aria-description')).includes(urls[1]));
  assert.equal(await tabs.count(), 4);
  await tabs.last().click();
  await address.waitFor();
  assert.equal(await address.inputValue(), draft);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole('button', { name: 'Tabs (4)', exact: true }).click();
  const sleeping = page.locator('.space-tab-list [data-state=sleeping] .record-location').first();
  await sleeping.waitFor();
  assert.ok(await sleeping.evaluate(row => {
    const host = row.querySelector('.address-host'), path = row.querySelector('.address-path');
    return host.scrollWidth <= host.clientWidth + 1 && path.clientWidth >= 80 &&
      path.getBoundingClientRect().bottom <= row.getBoundingClientRect().bottom + 1;
  }), 'The address and episode number have room below the tab title');
  assert.deepEqual(errors, []);
});

test('find in page keeps the native position and unfinished query with each live tab', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t);
  await page.setViewportSize({ width: 1140, height: 700 });
  const field = page.getByRole('textbox', { name: 'Find in page' });
  const status = page.locator('.space-find [role=status]');
  const tabs = page.locator('.browser-tabs [role=tab]');
  const calls = () => page.evaluate(() => window.operations.filter(item => item.operation === 'find'));
  async function search(id, term, current) {
    await address.fill('https://film.example/clip/' + id);
    await address.press('Enter');
    await page.locator('.space-bar [data-symbol=reload]:enabled').waitFor();
    await page.evaluate(current => { window.findResult = { current, total: 14 }; }, current);
    await page.keyboard.press('Control+f');
    await field.and(page.locator(':focus')).waitFor();
    assert.equal(await field.inputValue(), '');
    await field.fill(term);
    await status.getByText(current + ' / 14').waitFor();
  }
  await search(1, 'Blue Planet', 8);
  await page.keyboard.press('Control+t');
  await button('Tabs (2)').waitFor();
  await field.waitFor({ state: 'detached' });
  await search(2, 'Ocean', 2);
  await tabs.nth(1).press('ArrowLeft');
  await status.getByText('8 / 14').waitFor();
  assert.equal(await field.inputValue(), 'Blue Planet');
  await tabs.first().and(page.locator(':focus')).waitFor();
  await page.keyboard.press('ArrowRight');
  await status.getByText('2 / 14').waitFor();
  assert.equal(await field.inputValue(), 'Ocean');
  const first = await calls();
  assert.equal(first.length, 2);
  assert.notEqual(first[0].tabId, first[1].tabId);
  await field.fill('uncut edition');
  await page.keyboard.press('Control+1');
  await status.getByText('8 / 14').waitFor();
  await page.keyboard.press('Control+h');
  await page.locator('.space-sheet .browser-filter input').waitFor();
  await page.keyboard.press('Escape');
  await status.getByText('8 / 14').waitFor();
  await page.keyboard.press('Control+2');
  await status.getByText('2 / 14').waitFor();
  assert.equal(await field.inputValue(), 'uncut edition');
  const latest = await calls();
  assert.equal(latest.length, 3);
  assert.equal(latest[2].tabId, first[1].tabId);
  assert.equal(latest[2].text, 'uncut edition');
  assert.ok(await page.evaluate(() => !JSON.stringify([...window.saved.values()]).includes('uncut edition')));
  await page.keyboard.press('Escape');
  await field.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+1');
  await status.getByText('8 / 14').waitFor();
  await page.keyboard.press('Control+2');
  await page.locator('.address-capsule').getByText('https://film.example/clip/2').waitFor();
  assert.equal(await field.count(), 0);
  assert.deepEqual(errors, []);
});

test('find in page keeps long results readable and separates clearing from closing', async t => {
  const { page, address, errors } = await openNativeWorkspace(t, 0, { hasTouch: true });
  await address.fill('https://film.example/clip/2');
  await address.press('Enter');
  const toolbar = page.locator('.space-bar');
  await toolbar.locator('[data-symbol=reload]:enabled').waitFor();
  await page.setViewportSize({ width: 274, height: 488 });
  await page.keyboard.press('Control+f');
  const bar = page.locator('.space-find');
  const field = bar.getByRole('textbox', { name: 'Find in page' });
  const status = bar.getByRole('status');
  const clear = bar.getByRole('button', { name: 'Clear', exact: true });
  const moves = bar.getByRole('button', { name: /Previous match|Next/ });
  const calls = () => page.evaluate(() => window.operations.filter(item => item.operation === 'find').length);
  await field.press('Enter');
  assert.ok(await field.evaluate(node => node.validity.valid));
  assert.equal(await calls(), 0);
  await page.evaluate(() => { window.findResult = { total: 0, found: false }; });
  await field.fill('Arctic Ocean');
  await status.getByText('No matches').waitFor();
  assert.equal(await moves.count(), 2);
  assert.ok(await moves.evaluateAll(nodes => nodes.every(node => node.disabled)));
  for (const key of ['Enter', 'Shift+Enter', 'F3', 'Control+g']) await page.keyboard.press(key);
  assert.equal(await calls(), 1);
  await clear.tap();
  await field.and(page.locator(':focus')).waitFor();
  assert.equal(await field.inputValue(), '');
  assert.equal(await status.textContent(), '');
  await page.waitForFunction(() => window.operations.some(item => item.operation === 'clearMatches'));
  await page.evaluate(() => { window.findResult = { current: 126500, total: 127896 }; });
  await field.fill('Episode');
  await status.getByText('126500 / 127896').waitFor();
  assert.ok(await moves.evaluateAll(nodes => nodes.every(node => !node.disabled)));
  for (const width of [250, 320, 390, 568]) {
    await page.setViewportSize({ width, height: 168 });
    await page.waitForFunction(() => {
      const bar = document.querySelector('.space-find');
      const status = bar.querySelector('[role=status]');
      const buttons = [...bar.querySelectorAll(':scope > button')];
      return bar.scrollWidth <= bar.clientWidth && status.offsetHeight <= 21 && bar.querySelector('input').clientWidth >= 120 &&
        buttons.every(node => node.offsetTop === buttons[0].offsetTop) &&
        [...bar.querySelectorAll('button')].every(node => node.clientWidth >= 44 && node.clientHeight >= 44) &&
        document.querySelector('.workspace-surface').clientHeight >= 70;
    });
  }
  await page.keyboard.press('Escape');
  await bar.waitFor({ state: 'detached' });
  await toolbar.getByRole('button', { name: 'Edit address' }).waitFor();
  assert.deepEqual(errors, []);
});

test('browser history shortcuts stay within the tab and Find takes focus back from suggestions', async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t);
  await page.setViewportSize({ width: 1160, height: 660 });
  const toolbar = page.getByRole('toolbar', { name: 'Browser' });
  const navigate = async url => {
    await page.keyboard.press('Control+l');
    await address.fill(url);
    await address.press('Enter');
    await toolbar.getByText(url, { exact: true }).waitFor();
    await toolbar.locator('[data-symbol=reload]:enabled').waitFor();
  };
  await navigate('https://film.example/first');
  await page.keyboard.press('Alt+ArrowLeft');
  await page.keyboard.press('Control+t');
  await address.and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await button('Tabs (2)').waitFor();
  const first = 'https://radio.example/listen', next = 'https://radio.example/next';
  await navigate(first);
  const back = toolbar.locator('[data-symbol=back]');
  assert.ok(await back.isDisabled());
  await page.keyboard.press('Alt+ArrowLeft');
  await page.keyboard.press('Escape');
  await navigate(next);
  await toolbar.locator('[data-symbol=back]:enabled').waitFor();
  await page.keyboard.press('Alt+ArrowLeft');
  await toolbar.getByText(first, { exact: true }).waitFor();
  await page.keyboard.press('Alt+ArrowRight');
  await toolbar.getByText(next, { exact: true }).waitFor();
  await page.keyboard.press('Control+f');
  const find = page.getByRole('textbox', { name: 'Find in page' });
  await find.fill('concert');
  await page.locator('.space-find').getByText('1 / 3').waitFor();
  await page.keyboard.press('Control+l');
  await address.fill('radio');
  await toolbar.getByRole('option').first().waitFor();
  await page.keyboard.press('Control+f');
  await find.and(page.locator(':focus')).waitFor();
  assert.deepEqual(await find.evaluate(field => [field.value, field.selectionStart, field.selectionEnd]), ['concert', 0, 7]);
  assert.equal(await page.locator('.address-suggestions').count(), 0);
  await page.keyboard.press('Escape');
  await find.waitFor({ state: 'detached' });
  await button('Tabs (2)').waitFor();
  assert.equal(await page.evaluate(() => window.operations.some(r => r.operation === 'close' || r.operation === 'shutdown')), false);
  assert.deepEqual(errors, []);
});

test('native workspace covers a playing tab and restores its downloads after an exclusive handoff', { timeout: 60000 }, async t => {
  const { page, button, address, errors } = await openNativeWorkspace(t);
  assert.equal(await page.locator('.space-bar .workspace-submit').count(), 0);
  assert.equal(await page.locator('.space-start h1 svg, .address-options').count(), 0);
  const engine = name => button('Search engine ' + name);
  const newTabEngine = engine('DuckDuckGo');
  const shortcutPosition = await page.locator('.address-shortcuts').boundingBox();
  await button('Bookmarks').click();
  const transfer = page.locator('.bookmark-transfer');
  await transfer.waitFor();
  assert.deepEqual(await page.locator('.address-shortcuts').boundingBox(), shortcutPosition);
  assert.equal(await page.locator('.space-bar .address-back').count(), 0);
  const upload = buffer => transfer.locator('input').setInputFiles({ name: 'browser.html', mimeType: 'text/html', buffer });
  await upload(Buffer.from(`<!DOCTYPE NETSCAPE-Bookmark-file-1>
    <H1>Bookmarks</H1><DL><p>
    <DT><H3 PERSONAL_TOOLBAR_FOLDER="true" ADD_DATE="1500000000">Toolbar</H3><DL><p>
    <DT><H3>电影 &amp; 剧集</H3><DL><p>
    <DT><A HREF="https://film.example/?a=1&amp;b=2" ADD_DATE="1700123456">A &lt; B</A>
    <DT><A HREF="https://film.example/?a=1&amp;b=2">Duplicate</A>
    <DT><A HREF="javascript:void(0)">Unsupported</A>
    </DL><p>
    <DT><A HREF="https://film.example/?a=1&amp;b=2">Second folder</A>
    <DT><H3>Empty</H3><DL><p></DL><p></DL><p></DL><p>`));
  const bookmarkPreview = transfer.getByRole('dialog', { name: 'Import bookmarks' });
  const importButton = bookmarkPreview.getByRole('button', { name: 'Import bookmarks' });
  await bookmarkPreview.waitFor();
  assert.deepEqual(await transfer.locator('dd').allTextContents(), ['2', '3', '2']);
  assert.ok(await bookmarkPreview.getByRole('button', { name: 'Cancel' }).evaluate(node => document.activeElement === node));
  await page.setViewportSize({ width: 844, height: 320 });
  await bookmarkPreview.locator('.bookmark-summary[data-below]').waitFor();
  await importButton.hover();
  assert.ok(await importButton.evaluate(async node => {
    await Promise.all(node.getAnimations().map(animation => animation.finished));
    const { color, backgroundColor } = getComputedStyle(node);
    const rgb = value => value.match(/\d+/g).slice(0, 3).map(Number);
    return Math.min(...rgb(backgroundColor)) - Math.max(...rgb(color)) > 150;
  }), 'the dark theme must retain a light primary action on hover');
  assert.ok(await importButton.evaluate(node => {
    const rect = node.getBoundingClientRect();
    return rect.height >= 44 && rect.bottom <= innerHeight && rect.top >= 0;
  }));
  await page.setViewportSize({ width: 390, height: 800 });
  await importButton.click();
  await transfer.getByRole('status').waitFor();
  const chooseBookmarks = transfer.getByRole('button', { name: 'Import bookmarks' });
  assert.ok(await chooseBookmarks.evaluate(node => document.activeElement === node));
  const records = page.locator('.browser-records');
  const recordSheet = page.locator('dialog.space-sheet[open]').filter({ has: records });
  const filter = recordSheet.getByRole('textbox');
  await records.evaluate(list => {
    list.addEventListener('focusin', event => {
      if (event.target.matches('.record-open')) list.dataset.firstFocused ??= event.target.textContent;
    });
  });
  await filter.fill('second folder');
  await filter.press('ArrowDown');
  await page.waitForFunction(() => document.activeElement?.matches('.browser-records .record-open'));
  assert.match(await records.getAttribute('data-first-focused'), /Second folder/);
  assert.ok(await records.locator('.record-open').evaluate(node => node === document.activeElement && node.textContent.includes('Second folder')));
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => document.querySelectorAll('.browser-records .record-open').length === 2);
  assert.equal(await filter.inputValue(), '');
  await records.locator('.record-more').first().click();
  await page.locator('.record-actions').getByRole('button', { name: 'Edit', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await page.locator('.record-actions').waitFor({ state: 'detached' });
  const lastBookmark = records.locator('.record-more').last();
  await lastBookmark.press('Enter');
  await page.locator('.record-actions').getByRole('button', { name: 'Edit', exact: true }).click();
  const bookmarkAddress = page.locator('.bookmark-editor input[name=url]');
  const originalAddress = await bookmarkAddress.inputValue();
  await bookmarkAddress.fill('file:///movie');
  await bookmarkAddress.press('Enter');
  await page.locator('.bookmark-editor [role=alert]').waitFor();
  assert.equal(await bookmarkAddress.getAttribute('aria-invalid'), 'true');
  await bookmarkAddress.fill(originalAddress);
  await page.keyboard.press('Escape');
  await lastBookmark.and(page.locator(':focus')).waitFor();
  const folderPicker = page.locator('.space-sheet > header .record-folders .choice-trigger');
  await folderPicker.click();
  await page.getByRole('option', { name: /电影 & 剧集/ }).click();
  await records.getByRole('button', { name: /Second folder/ }).first().waitFor({ state: 'detached' });
  assert.equal(await records.locator('.record-open').count(), 1);
  assert.match(await records.locator('.record-open').innerText(), /A < B/);
  assert.equal(await records.locator('.record-open').getAttribute('aria-description'), 'https://film.example/?a=1&b=2');
  await folderPicker.click();
  await page.getByRole('option', { name: 'All folders', exact: true }).click();
  await records.locator('.record-open').nth(1).waitFor();
  const [bookmarksFile] = await Promise.all([page.waitForEvent('download'),
    transfer.getByRole('button', { name: 'Export bookmarks' }).click()]);
  const archive = await readFile(await bookmarksFile.path());
  const html = archive.toString();
  assert.match(html, /PERSONAL_TOOLBAR_FOLDER="true"/);
  assert.match(html, /电影 &amp; 剧集/);
  assert.match(html, /ADD_DATE="1700123456">A &lt; B/);
  assert.ok(html.indexOf('Second folder') < html.indexOf('Empty'));
  assert.doesNotMatch(html, /javascript:|Duplicate/);
  await upload(archive);
  await transfer.locator('.bookmark-preview').waitFor();
  assert.deepEqual(await transfer.locator('dd').allTextContents(), ['0', '0', '2']);
  assert.ok(await importButton.isDisabled());
  await page.keyboard.press('Escape');
  await bookmarkPreview.waitFor({ state: 'detached' });
  assert.ok(await chooseBookmarks.evaluate(node => document.activeElement === node));
  await page.keyboard.press('Escape');
  await transfer.waitFor({ state: 'detached' });
  const matchMenu = page.locator('.address-result .record-more').first();
  assert.ok(await matchMenu.evaluate(button => {
    const b = button.getBoundingClientRect(), icon = button.querySelector('svg').getBoundingClientRect();
    return Math.abs(b.left + b.width / 2 - icon.left - icon.width / 2) < 1 &&
      Math.abs(b.top + b.height / 2 - icon.top - icon.height / 2) < 1;
  }));
  await page.locator('.address-result [role=option]').first().click({ button: 'right' });
  await page.locator('.record-actions').getByRole('button', { name: 'Copy address' }).waitFor();
  await page.keyboard.press('Escape');
  await newTabEngine.locator('img').evaluate(image => image.decode());
  assert.ok(await newTabEngine.evaluate(button => !!button.closest('.address-field')?.querySelector('input')));
  await address.fill('live concert');
  await address.evaluate(input => input.setSelectionRange(2, 4));
  await newTabEngine.click();
  const engines = page.getByRole('listbox', { name: 'Search engine' });
  assert.deepEqual(await engines.getByRole('option').allInnerTexts(), ['DuckDuckGo', 'Google', 'Bing']);
  await engines.locator('img').evaluateAll(images => Promise.all(images.map(image => image.decode())));
  await engines.getByRole('option', { name: 'Google' }).click();
  await engine('Google').waitFor();
  await page.waitForFunction(() => document.activeElement?.matches('.address-field input'));
  assert.deepEqual(await address.evaluate(input => [input.value, input.selectionStart, input.selectionEnd]), ['live concert', 2, 4]);
  assert.equal(await page.evaluate(() => window.operations.some(call => call.operation === 'open')), false);
  assert.equal(await page.locator('.space-bar .workspace-submit').evaluate(button =>
    getComputedStyle(button).backgroundColor), 'rgb(255, 255, 255)');
  assert.equal(await button('Edit address').count(), 0);
  assert.equal(await button('Tabs (1)').count(), 1);
  await address.fill('https://video.example/watch');
  await address.press('Enter');
  const presentation = async () => page.evaluate(() => window.operations.filter(call => call.operation === 'present').at(-1));
  await page.waitForFunction(() => window.operations.some(call => call.operation === 'present' && call.bounds));
  const open = await presentation();
  assert.ok(open.tabId && !open.occluded && !open.pauseMedia);
  assert.equal(open.bounds.width, 585);
  assert.equal(open.bounds.height, 1128);
  assert.equal((await page.locator('.space-bar').boundingBox()).y, 0);
  assert.equal(await button('Edit address').innerText(), 'video.example');
  assert.equal(await page.locator('.space-bar [data-symbol="forward"]').count(), 0);
  assert.ok((await button('Edit address').boundingBox()).width >= 180);
  await button('Return to media center').waitFor();
  await page.keyboard.press('Control+d');
  await checkKeyboardAccess(page, page.locator('.bookmark-editor input').last());
  await page.keyboard.press('Escape');
  await page.locator('.bookmark-editor').waitFor({ state: 'detached' });
  await page.keyboard.press('Control+,');
  const settings = page.getByRole('navigation', { name: 'Settings' });
  await settings.waitFor();
  assert.ok(await settings.evaluate(nav => nav.children[1].getBoundingClientRect().left < nav.clientWidth));
  await page.locator('.space-bar').getByRole('button', { name: 'Return to media center' }).waitFor();
  await button('More').click();
  const settingsMenu = page.locator('.space-sheet');
  await settingsMenu.waitFor();
  assert.equal(await settingsMenu.getByRole('button', { name: 'Return to media center' }).count(), 0);
  await page.keyboard.press('Escape');
  await settingsMenu.waitFor({ state: 'detached' });
  const generalLinks = page.locator('.browser-settings-list .browser-setting-link');
  const homeAddress = page.getByRole('textbox', { name: 'Home page', exact: true });
  await homeAddress.fill('cinema.example/watch');
  await homeAddress.press('Enter');
  await page.waitForFunction(() => document.querySelector('.browser-home-field input')?.value === 'https://cinema.example/watch');
  await homeAddress.fill('file:///movie');
  await homeAddress.press('Enter');
  await page.locator('.browser-home-field [role=alert]').waitFor();
  assert.equal(await homeAddress.getAttribute('aria-invalid'), 'true');
  await homeAddress.press('Escape');
  assert.equal(await homeAddress.inputValue(), 'https://cinema.example/watch');
  assert.ok(await homeAddress.evaluate(node => node.matches(':focus')));
  await homeAddress.fill('');
  await homeAddress.press('Enter');
  await page.locator('.browser-home-field button').first().waitFor({ state: 'detached' });
  for (const label of ['Profiles', 'Downloads']) {
    const link = generalLinks.filter({ hasText: label });
    if (!await link.count() && label === 'Profiles') continue;
    await link.click();
    const detail = page.locator('.browser-setting-detail');
    await detail.getByRole('heading', { name: new RegExp(label) }).waitFor();
    assert.equal(await page.locator('.space-sheet').count(), 0);
    await page.keyboard.press('Escape');
    await detail.waitFor({ state: 'detached' });
    assert.ok(await link.evaluate(node => document.activeElement === node));
  }
  const settingsSize = page.viewportSize();
  const performanceTab = settings.getByRole('button', { name: 'Performance' });
  await performanceTab.click();
  for (const [width, height] of [[780, 334], [274, 488]]) {
    await page.setViewportSize({ width, height });
    await page.waitForFunction(() => {
      const nav = document.querySelector('.browser-settings nav');
      const bounds = nav.getBoundingClientRect(), current = nav.querySelector('[aria-current=page]').getBoundingClientRect();
      const css = getComputedStyle(nav), x = parseFloat(css.scrollPaddingInlineStart), y = parseFloat(css.scrollPaddingBlockStart);
      return current.left >= bounds.left + x - 1 && current.right <= bounds.right - x + 1 &&
        current.top >= bounds.top + y - 1 && current.bottom <= bounds.bottom - y + 1;
    });
    await performanceTab.press(width > height ? 'ArrowDown' : 'ArrowRight');
    await settings.getByRole('button', { name: 'Languages' }).and(page.locator(':focus')).waitFor();
    assert.equal(await performanceTab.getAttribute('aria-current'), 'page');
    await performanceTab.focus();
  }
  await settings.getByRole('button', { name: 'Languages' }).click();
  const languageList = page.getByRole('list', { name: 'Website languages' });
  const languageRows = languageList.getByRole('listitem');
  const languageSearch = page.getByRole('searchbox', { name: 'Search by name or language tag' });
  for (const tag of ['de-DE', 'zh-Hant-HK']) {
    await button('Add a language').click();
    await languageSearch.fill(tag);
    await languageSearch.press('Enter');
    await languageRows.filter({ hasText: '[' + tag + ']' }).waitFor();
  }
  assert.equal(await languageList.locator('.list-action:visible').count(), 0);
  assert.ok(await languageRows.first().evaluate(row => {
    const name = row.querySelector('.website-language-name').getBoundingClientRect();
    const more = row.querySelector('.list-more').getBoundingClientRect();
    return name.width >= 100 && name.right <= more.left && more.width >= 44 && more.height >= 44;
  }));
  await button('Add a language').click();
  const candidates = page.locator('.language-chooser ul');
  await candidates.evaluate(list => { list.scrollTop = list.scrollHeight; });
  await languageSearch.fill('fr');
  await page.waitForFunction(() => {
    const list = document.querySelector('.language-chooser ul');
    const first = list.querySelector('button').getBoundingClientRect();
    const search = document.querySelector('.language-chooser input').getBoundingClientRect();
    return !list.scrollTop && first.bottom <= innerHeight && search.top >= list.closest('.browser-setting-page').getBoundingClientRect().top;
  });
  assert.match(await candidates.getByRole('button').first().innerText(), /\[fr\]/);
  // A keyboard user can focus the row as soon as the chooser closes, before the next paint.
  const languageMenu = languageRows.nth(1).locator('.list-more');
  await languageMenu.evaluate(button => {
    const section = button.closest('.website-languages');
    const observer = new MutationObserver(() => {
      if (!section.querySelector('.language-add:enabled')) return;
      observer.disconnect();
      button.focus();
    });
    observer.observe(section, { childList: true, subtree: true });
  });
  await languageSearch.press('Escape');
  await languageSearch.waitFor({ state: 'detached' });
  assert.ok(await languageMenu.evaluate(async button => {
    await new Promise(resolve => requestAnimationFrame(resolve));
    return document.activeElement === button;
  }));
  await page.keyboard.press('Enter');
  await button('Move up').click();
  await languageRows.first().filter({ hasText: '[de-DE]' }).locator('.list-more:focus').waitFor();
  await page.keyboard.press('Enter');
  await button('Remove language').click();
  await languageRows.first().filter({ hasText: '[en-US]' }).locator('.list-more:focus').waitFor();
  await languageRows.last().locator('.list-more').click();
  await button('Remove language').click();
  await button('Add a language').and(page.locator(':focus')).waitFor();
  assert.equal(await languageList.locator('.list-tools, [data-reorder-handle]').count(), 0);
  await page.getByRole('switch', { name: 'Follow the interface language', checked: false }).press('Enter');
  await page.getByRole('switch', { name: 'Follow the interface language', checked: true }).and(page.locator(':focus')).waitFor();
  await page.setViewportSize(settingsSize);
  await settings.getByRole('button', { name: 'On startup' }).click();
  const startup = page.getByRole('radiogroup', { name: 'On startup' });
  await startup.getByRole('radio', { name: 'Continue where you left off', checked: true }).press('ArrowDown');
  await button('Use current pages').click();
  const startupRows = page.locator('.start-page-link');
  await startupRows.first().waitFor();
  assert.deepEqual(await startupRows.allTextContents(), ['https://video.example/watch']);
  await button('Add a page').click();
  const editor = page.getByRole('textbox', { name: 'Web address' });
  await editor.fill('video.example/watch');
  await editor.press('Enter');
  await page.getByText('This page is already in the list.').waitFor();
  await page.setViewportSize({ width: 390, height: 260 });
  await page.waitForFunction(() => {
    const form = document.querySelector('.start-page-editor');
    const page = form.closest('.browser-setting-page').getBoundingClientRect();
    const input = form.querySelector('input').getBoundingClientRect();
    const save = form.querySelector('button.primary').getBoundingClientRect();
    return input.top >= page.top - 1 && save.height >= 44 && save.bottom <= page.bottom + 1;
  });
  assert.equal(await editor.getAttribute('aria-invalid'), 'true');
  await page.setViewportSize(settingsSize);
  await editor.fill('cinema.example/watch');
  await editor.press('Enter');
  await button('More actions for https://cinema.example/watch').click();
  await button('Move up').click();
  await page.waitForFunction(() => document.querySelector('.start-page-link')?.textContent === 'https://cinema.example/watch');
  await startupRows.first().and(page.locator(':focus')).waitFor();
  await button('More actions for https://cinema.example/watch').press('Enter');
  await button('Edit').click();
  await editor.fill('cinema.example/series');
  await editor.press('Enter');
  await startupRows.first().and(page.locator(':focus')).waitFor();
  assert.equal(await startupRows.first().getAttribute('title'), 'https://cinema.example/series');
  await button('Add a page').click();
  const filmAddress = 'http://archive.cinema.example:8096/films';
  await editor.fill(filmAddress);
  await editor.press('Enter');
  await startupRows.nth(2).waitFor();
  await page.setViewportSize({ width: 320, height: 568 });
  assert.ok(await startupRows.nth(2).locator('.address-port').evaluate(port => {
    const box = port.getBoundingClientRect(), row = port.closest('button').getBoundingClientRect();
    return port.textContent === ':8096' && box.width > 0 && box.right <= row.right && box.left >= row.left;
  }));
  await page.setViewportSize(settingsSize);
  const handles = page.locator('.start-pages [data-reorder-handle]');
  await handles.last().dragTo(handles.first());
  await page.waitForFunction(url => document.querySelector('.start-page-link')?.title === url, filmAddress);
  assert.deepEqual(await startupRows.allTextContents(), [filmAddress, 'https://cinema.example/series', 'https://video.example/watch']);
  await startupRows.first().click();
  await editor.press('Escape');
  await page.waitForFunction(() => document.activeElement === document.querySelector('.start-page-link'));
  await button('More actions for ' + filmAddress).click();
  await button('Remove').click();
  await startupRows.first().and(page.locator(':focus')).waitFor();
  assert.equal(await startupRows.first().getAttribute('title'), 'https://cinema.example/series');
  await startup.getByRole('radio', { name: 'Continue where you left off' }).click();
  await settings.getByRole('button', { name: 'Appearance' }).click();
  await page.keyboard.press('Control+Shift+b');
  await page.getByRole('navigation', { name: 'Bookmarks bar' }).waitFor();
  await page.getByRole('switch', { name: 'Bookmarks bar', checked: true }).click();
  await page.getByRole('navigation', { name: 'Bookmarks bar' }).waitFor({ state: 'hidden' });
  await page.keyboard.press('Control+,');
  await button('Tabs (2)').waitFor();
  await page.getByRole('heading', { name: 'Appearance' }).waitFor();
  await page.keyboard.press('Control+w');
  await button('Edit address').waitFor();
  await button('More').click();
  const menuSheet = page.locator('.space-sheet');
  await menuSheet.getByRole('button', { name: 'Recently closed' }).click();
  await page.locator('.recent-tabs').getByRole('button', { name: 'Settings', exact: true }).click();
  await settings.waitFor();
  await page.keyboard.press('Control+w');
  await button('Edit address').waitFor();
  await button('More').click();
  assert.equal(await menuSheet.getByRole('button', { name: 'Return to media center' }).count(), 0);
  assert.ok(await menuSheet.evaluate(panel => {
    const label = panel.querySelector('header h2').getBoundingClientRect();
    const icon = panel.querySelector('.space-grid button svg').getBoundingClientRect();
    return Math.abs(label.left - icon.left) <= 1;
  }));
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+l');
  const omnibox = page.getByRole('dialog', { name: 'Address and search' });
  await omnibox.waitFor();
  assert.equal(await address.evaluate(node => document.activeElement === node), true);
  assert.equal(await address.inputValue(), 'https://video.example/watch');
  await address.fill('https://user:password@wrong.example');
  await address.press('Enter');
  await omnibox.getByRole('alert').waitFor();
  assert.equal(await omnibox.getByRole('alert').innerText(), 'Use an HTTP or HTTPS address without credentials');
  await button('Clear').click();
  await engine('Google').click();
  await engines.getByRole('option', { name: 'Bing' }).click();
  await engine('Bing').waitFor();
  assert.equal(await omnibox.getByRole('status').textContent(), 'Search with Bing');
  assert.equal(await omnibox.getByRole('heading', { name: 'Address and search' }).count(), 0);
  await omnibox.getByText('The current page').first().waitFor();
  const swipe = page.locator('.history-swipe:has(.address-result)').first();
  await swipe.scrollIntoViewIfNeeded();
  const rowBox = await swipe.boundingBox();
  const rowY = rowBox.y + rowBox.height / 2;
  await page.mouse.move(rowBox.x + rowBox.width - 80, rowY);
  await page.mouse.down();
  await page.mouse.move(rowBox.x, rowY, { steps: 6 });
  assert.ok(await swipe.evaluate(row =>
    Math.abs(row.lastElementChild.getBoundingClientRect().left - row.getBoundingClientRect().left +
      row.querySelector('.swipe-delete').getBoundingClientRect().width) < 1));
  await page.mouse.up();
  await swipe.locator('.swipe-delete:enabled').waitFor();
  assert.ok(await swipe.evaluate(row => {
    const title = row.querySelector('[role=option] bdi').getBoundingClientRect();
    const remove = row.querySelector('.swipe-delete').getBoundingClientRect();
    return title.left >= row.getBoundingClientRect().left && title.right <= remove.left;
  }), 'The title stays visible while confirming which link to remove');
  await page.keyboard.press('Escape');
  await swipe.locator('.swipe-delete:disabled').waitFor({ state: 'attached' });
  await page.keyboard.press('Escape');
  await omnibox.waitFor({ state: 'detached' });
  await page.keyboard.press('Control+f');
  const find = page.getByRole('textbox', { name: 'Find in page' });
  await find.fill('news');
  await page.locator('.space-find').getByText('1 / 3').waitFor();
  const beforeFind = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 568 });
  assert.ok(await page.locator('.space-find').evaluate(row => {
    const status = row.querySelector('[role=status]');
    const host = document.querySelector('.address-capsule bdi');
    return status.offsetHeight < 20 && host.scrollWidth <= host.clientWidth &&
      [...row.querySelectorAll('button')].every(button => button.offsetWidth >= 44);
  }), 'The hostname and match count fit without shrinking the three touch targets');
  await page.setViewportSize(beforeFind);
  await find.press('Shift+Enter');
  await page.locator('.space-find').getByText('Match found').waitFor();
  await page.keyboard.press('Escape');
  await find.waitFor({ state: 'detached' });
  assert.equal(await page.evaluate(() => window.operations.filter(call => call.operation === 'clearMatches').length), 1);
  await childShortcut(page, 'inactive-tab', 'F12');
  await childShortcut(page, open.tabId, 'F6');
  await omnibox.waitFor();
  assert.equal(await page.evaluate(() => window.operations.some(r => r.operation === 'pageTool')), false);
  await page.keyboard.press('Escape');
  await omnibox.waitFor({ state: 'detached' });
  await page.keyboard.press('F12');
  await page.waitForFunction(() => window.operations.some(call => call.operation === 'pageTool' && call.tool === 'devtools'));
  await page.keyboard.press('Control+p');
  await page.waitForFunction(() => window.operations.some(call => call.operation === 'pageTool' && call.tool === 'print'));
  await page.keyboard.press('Control+Shift+Delete');
  await button('Time range Last hour').click();
  await page.getByRole('option', { name: 'Last 4 weeks' }).click();
  await page.getByRole('checkbox', { name: 'Browsing history', checked: true }).waitFor();
  await button('Clear').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).click();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await button('More').click();
  await button('Take screenshot').click();
  await page.locator('.page-capture img').evaluate(image => image.decode());
  await page.keyboard.press('Escape');
  await page.locator('.page-capture').waitFor({ state: 'detached' });
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.getByRole('tab', { name: 'The current page' }).waitFor();
  await page.waitForFunction(() => window.operations.filter(call => call.operation === 'present').at(-1)?.bounds?.width === 1536);
  const marker = await page.evaluate(() => { window.liveMenus = true; return window.operations.length; });
  await button('More').click();
  await page.locator('html[data-mm-menu]').waitFor({ state: 'attached' });
  await page.waitForFunction(() => window.operations.some(call => call.operation === 'menuClip' && call.clip));
  const firstClip = await page.evaluate(() => window.operations.filter(call => call.operation === 'menuClip').at(-1).clip);
  assert.ok(firstClip[0] > 0 && firstClip[2] <= 1536 && firstClip[4] > 0);
  await page.setViewportSize({ width: 960, height: 800 });
  await page.waitForFunction(() => window.operations.filter(call => call.operation === 'present').at(-1)?.bounds?.width === 1440 &&
    window.operations.filter(call => call.operation === 'menuClip').at(-1)?.clip?.[2] <= 1440);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => window.operations.filter(call => call.operation === 'menuClip').at(-1)?.clip === null);
  assert.equal(await page.evaluate(start => window.operations.slice(start).some(call =>
    call.operation === 'present' && (call.occluded || call.pauseMedia)), marker), false);
  await page.evaluate(() => { window.liveMenus = false; });
  await page.setViewportSize({ width: 1024, height: 800 });
  await page.keyboard.press('Control+h');
  await records.locator('time').first().waitFor();
  assert.ok(await filter.evaluate(input => input === document.activeElement));
  assert.equal(await records.locator('.record-open').first().evaluate(button => button.scrollWidth <= button.clientWidth), true);
  await filter.fill('no-such-visit.example');
  await records.getByRole('status').waitFor();
  await filter.press('Escape');
  await records.locator('time').first().waitFor();
  await page.keyboard.press('Escape');
  await records.waitFor({ state: 'detached' });
  assert.equal(await page.locator('.browser-profile button').innerText(), '');
  assert.ok(await page.locator('.browser-profile button').getAttribute('aria-label'));
  assert.deepEqual(await page.locator('.browser-tab-bar .space-home--capsule').boundingBox(),
    { x: 20, y: 7, width: 171, height: 34 });
  const sourcePicker = page.locator('.browser-tab-bar .space-home-scope');
  assert.equal(await sourcePicker.getAttribute('aria-label'), 'Switch source or view');
  await sourcePicker.click();
  await page.locator('.mm-scope-menu').getByRole('button', { name: 'Local media' }).waitFor();
  await page.locator('.mm-scope-menu [aria-current=page]').filter({ hasText: 'Browser' }).click();
  await page.locator('.mm-scope-menu').waitFor({ state: 'detached' });
  assert.equal(await page.getByRole('tab', { name: 'The current page', selected: true }).count(), 1);
  await page.keyboard.press('Control+l');
  await page.locator('.space-bar').getByRole('textbox').waitFor();
  await address.fill('video.ex');
  await address.press('ArrowDown');
  await page.getByRole('option', { selected: true, name: /The current page/ }).waitFor();
  assert.equal(await address.evaluate(node => document.activeElement === node), true);
  await page.keyboard.press('Escape');
  assert.equal(await address.inputValue(), 'video.ex');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Control+t');
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  await engine('Bing').waitFor();
  await address.fill('unfinished search');
  await address.evaluate(input => input.setSelectionRange(2, 8));
  const firstTab = page.getByRole('tab', { name: 'The current page' });
  const blankTab = page.getByRole('tab', { name: 'New tab' });
  const morePosition = await button('More').boundingBox();
  await firstTab.click({ button: 'right' });
  await page.locator('.tab-actions').getByRole('button', { name: 'Move tab later' }).click();
  const stripOrder = () => page.getByRole('tab').allInnerTexts();
  await page.locator('.browser-tabs > [data-selected=true]:first-child').waitFor();
  assert.deepEqual(await stripOrder(), ['New tab', 'The current page']);
  const sourceTab = await firstTab.boundingBox(), targetTab = await blankTab.boundingBox();
  await page.mouse.move(sourceTab.x + 30, sourceTab.y + 12);
  await page.mouse.down();
  await page.mouse.move(targetTab.x + 30, targetTab.y + 12, { steps: 4 });
  await page.locator('.browser-tabs [data-drop]').waitFor();
  await page.keyboard.press('Escape');
  await page.mouse.up();
  await page.locator('.browser-tabs [data-drop]').waitFor({ state: 'detached' });
  assert.deepEqual(await stripOrder(), ['New tab', 'The current page']);
  await firstTab.dragTo(blankTab);
  await page.locator('.browser-tabs > [data-selected=true]:last-child').waitFor();
  assert.deepEqual(await stripOrder(), ['The current page', 'New tab']);
  assert.equal(await address.inputValue(), 'unfinished search');
  const switcherButton = await button('Tabs (2)').boundingBox();
  await button('Tabs (2)').click();
  const switcher = page.getByRole('dialog', { name: 'Open tabs' });
  await switcher.locator('button[aria-current=true]').filter({ hasText: 'New tab' }).waitFor();
  const tabMenuBox = await switcher.boundingBox();
  assert.ok(Math.abs(tabMenuBox.y - switcherButton.y - switcherButton.height - 8) <= 1 &&
    tabMenuBox.height < 400, JSON.stringify(tabMenuBox));
  await switcher.getByRole('button', { name: /The current page/ }).filter({ hasText: 'The current page' }).click();
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  assert.deepEqual(await button('More').boundingBox(), morePosition);
  await page.keyboard.press('Control+9');
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  assert.deepEqual(await address.evaluate(input => [input.value, input.selectionStart, input.selectionEnd]), ['unfinished search', 2, 8]);
  await page.keyboard.press('Escape');
  assert.equal(await address.inputValue(), '');
  await address.fill('discard on close');
  await page.keyboard.press('Control+1');
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  await page.keyboard.press('Control+9');
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  const activeStripTab = page.locator('.browser-tabs [role=tab][aria-selected=true]');
  await activeStripTab.focus();
  await page.keyboard.press('ArrowLeft');
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  await page.keyboard.press('ArrowRight');
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  assert.ok(await activeStripTab.evaluate(tab => document.activeElement === tab));
  await page.keyboard.press('Escape');
  assert.ok(await address.evaluate(input => document.activeElement === input));
  assert.equal(await address.inputValue(), 'discard on close');
  await page.keyboard.press('Control+w');
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  await page.keyboard.press('Control+Shift+t');
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  assert.equal(await address.inputValue(), '');
  await page.keyboard.press('Control+w');
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  const reopen = page.locator('.browser-reopen');
  await reopen.click({ button: 'right' });
  await page.locator('.recent-tabs').getByRole('button', { name: 'New tab', exact: true }).waitFor();
  await page.keyboard.press('Escape');
  await reopen.click();
  await page.getByRole('tab', { name: 'New tab', selected: true }).waitFor();
  await page.keyboard.press('Control+w');
  await page.getByRole('tab', { name: 'The current page', selected: true }).waitFor();
  const openVideoTools = async name => {
    assert.equal(await page.locator('.space-bar [data-symbol="shader"]').count(), 0);
    await button('More').click();
    const tools = page.getByRole('dialog').getByRole('button', { name, exact: true });
    await tools.waitFor();
    return tools;
  };
  await button('More').click();
  assert.equal(await button('Video shaders').count(), 0);
  await button('Settings').click();
  const pictureSettings = settings.getByRole('button', { name: 'Video enhancement' });
  await pictureSettings.click();
  const consent = page.getByRole('switch', { name: 'Allow HDR to SDR conversion' });
  await consent.waitFor();
  assert.equal(await consent.getAttribute('aria-checked'), 'false');
  assert.equal(await page.evaluate(() => window.operations.some(call => call.text?.includes('"action":"probe"'))), false);
  await consent.click();
  await button('Shader pack Off').click();
  const standardShaders = page.getByRole('option', { name: 'Standard video shaders' });
  await standardShaders.waitFor();
  assert.equal(await page.evaluate(() => window.providers.has('shader-pack')), false);
  await standardShaders.click();
  await button('Video shader Off').click();
  assert.equal(await page.evaluate(() => window.providers.get('shader-pack')), true);
  await page.getByRole('option', { name: 'AMD FSR 1.0' }).click();
  await button('Video shader AMD FSR 1.0').waitFor();
  assert.equal(await page.evaluate(() => window.shader.starts), 0);
  await page.keyboard.press('Control+w');
  await consent.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.shader.starts === 1);
  await page.evaluate(() => { delete window.shader.job; window.shader.media++; });
  await page.waitForFunction(() => window.shader.starts === 2);
  assert.equal(await page.evaluate(() => JSON.parse(window.saved.get(JSON.stringify([
    'web-browser', 'web-default', '@host/video-shaders',
  ]))).preset), 'fsr1');
  // Another window resets the package while the profile still has its saved
  // preset. Neither a media refresh nor opening Settings may grant it again.
  await page.evaluate(() => {
    window.providers.delete('shader-pack');
    for (const [channel, message] of [['revoked', 'shader-pack'], ['plugins', 'video-shader']]) {
      const signal = new BroadcastChannel('mediamanager.playback.' + channel);
      signal.postMessage(message);
      signal.close();
    }
  });
  await page.waitForFunction(() => !window.shader.job);
  await page.keyboard.press('Control+,');
  await pictureSettings.click();
  await button('Shader pack Off').click();
  await standardShaders.waitFor();
  assert.equal(await page.evaluate(() => window.providers.has('shader-pack')), false);
  assert.equal(await page.evaluate(() => window.shader.starts), 2);
  await standardShaders.click();
  await button('Video shader Off').click();
  await page.getByRole('option', { name: 'AMD FSR 1.0' }).click();
  await button('Video shader AMD FSR 1.0').waitFor();
  await page.keyboard.press('Control+w');
  await consent.waitFor({ state: 'detached' });
  await page.waitForFunction(() => window.shader.starts === 3);
  await page.keyboard.press('Control+,');
  await pictureSettings.click();
  await button('Video shader AMD FSR 1.0').waitFor();
  await consent.click();
  await page.getByRole('switch', { name: 'Allow HDR to SDR conversion', checked: false }).waitFor();
  await button('Video shader AMD FSR 1.0').waitFor();
  await button('Shader pack Standard video shaders').click();
  await page.getByRole('option', { name: 'Off', exact: true }).click();
  await page.waitForFunction(() => !window.shader.job);
  await page.waitForFunction(() => !window.saved.has(JSON.stringify([
    'web-browser', 'web-default', '@host/video-shaders',
  ])));
  await page.keyboard.press('Control+w');
  await consent.waitFor({ state: 'detached' });
  await page.evaluate(() => { window.shader.spatial = { width: 7680, height: 4320 }; window.shader.video = 'unavailable'; });
  await (await openVideoTools('Video shaders and headset')).click();
  assert.equal(await button('Enter headset view').count(), 0);
  await consent.click();
  await button('Enter headset view').click();
  await page.waitForFunction(() => window.operations.some(r => r.operation === 'webHeadset'));
  const view = await page.evaluate(() => window.operations.find(r => r.operation === 'webHeadset'));
  assert.deepEqual([view.width, view.height, view.document, view.media, view.profileId], [3840, 2160, '4-3-2-1', 2, 'default']);
  assert.match(view.binding, /^_video[0-9a-f]{32}$/);
  assert.equal(view.layout.subtitleDistanceMetres, 2);
  assert.equal(view.layout.projection, 'flat');
  assert.equal(view.layout.packing, 'mono');
  assert.equal(view.layout.controlLabels.exit, 'Exit to 2D');
  assert.equal(view.url, undefined);
  await consent.click();
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.shader.video = 'protected'; });
  assert.equal(await (await openVideoTools('Protected video')).isDisabled(), true);
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await page.waitForFunction(() => document.querySelector('.workspace-surface').getBoundingClientRect().y === 92);
  await page.setViewportSize({ width: 250, height: 800 });
  await page.getByRole('tablist', { name: 'Open tabs' }).waitFor({ state: 'detached' });
  await button('Tabs (1)').waitFor({ state: 'detached' });
  const addressBox = await button('Edit address').boundingBox();
  assert.ok(addressBox.width >= 120 && addressBox.x >= 0 && addressBox.x + addressBox.width <= 250, JSON.stringify(addressBox));
  assert.ok(await page.locator('.space-bar').evaluate(bar => bar.scrollWidth <= bar.clientWidth));
  await button('More').click();
  assert.equal(await button('New incognito window').count(), 0);
  const more = page.getByRole('dialog');
  await more.getByRole('button', { name: 'Ad blocking' }).waitFor();
  assert.equal(await more.getByRole('switch', { name: 'Block ads on this site' }).count(), 0);
  assert.ok(await more.evaluate(node => [...node.querySelectorAll('.space-grid button')].every(button =>
    button.clientWidth >= button.scrollWidth && button.getBoundingClientRect().height >= 44)));
  await page.getByRole('dialog').getByRole('button', { name: 'Tabs (1)', exact: true }).click();
  await page.getByRole('dialog', { name: 'Open tabs' }).waitFor();
  await page.keyboard.press('Escape');
  await page.setViewportSize({ width: 390, height: 800 });
  await page.waitForFunction(() => window.operations.filter(call => call.operation === 'present').at(-1)?.bounds?.height === 1128);
  await page.evaluate(() => document.querySelector('.workspace-surface').style.transform = 'translateY(12px)');
  await page.waitForFunction(y => window.operations.filter(call => call.operation === 'present').at(-1)?.bounds?.y === y, open.bounds.y + 18);
  await page.evaluate(() => document.querySelector('.workspace-surface').style.removeProperty('transform'));
  const albumURL = 'https://downloads.test/album/' + 'long-path-example-'.repeat(38) + 'video.webm?part=4';
  await page.setViewportSize({ width: 568, height: 206 });
  await page.evaluate(link => { window.menu = [{ link, media: 'https://downloads.test/Sample.mp4' }]; }, albumURL);
  const copyLink = page.getByRole('button', { name: 'Copy address', exact: true }).first();
  await copyLink.click();
  const copyPrompt = page.getByRole('alertdialog', { name: 'Copy this address to the clipboard?', exact: true });
  await copyPrompt.getByText(albumURL, { exact: true }).waitFor();
  await copyPrompt.locator('.confirmation-body[data-below]').waitFor();
  await page.keyboard.press('End');
  await copyPrompt.locator('.confirmation-body[data-above]:not([data-below])').waitFor();
  await copyPrompt.getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await copyLink.and(page.locator(':focus')).waitFor();
  await page.setViewportSize({ width: 390, height: 800 });
  await button('Download media').click();
  await button('Cancel').click();
  assert.equal(await page.evaluate(() => window.operations.some(call => call.operation === 'downloadTarget')), false);
  await button('Download media').click();
  await page.getByRole('alertdialog').getByText('https://downloads.test/Sample.mp4', { exact: true }).waitFor();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Download', exact: true }).click();
  await page.getByRole('dialog', { name: 'Downloads' }).waitFor();
  assert.equal(await page.evaluate(() => window.operations.find(call => call.operation === 'downloadTarget')?.url),
    'https://downloads.test/Sample.mp4');
  await page.keyboard.press('Escape');
  await button('More').click();
  await button('Downloads (2)').click();
  const play = button('Play in player');
  await play.waitFor();
  const fileFilter = recordSheet.getByRole('textbox');
  const listViewport = page.viewportSize();
  await page.setViewportSize({ width: 274, height: 488 });
  assert.ok(await recordSheet.evaluate(sheet => {
    const header = sheet.querySelector('header'), title = header.querySelector('h2');
    const label = sheet.querySelector('.media-file-label');
    return header.scrollWidth <= header.clientWidth && title.scrollWidth <= title.clientWidth &&
      [...label.children].every(node => node.scrollWidth <= node.clientWidth + 1);
  }));
  await button('Clear list').waitFor();
  await fileFilter.fill('unknown');
  await records.getByRole('status').filter({ hasText: 'No matching downloads' }).waitFor();
  await fileFilter.fill('.MP4');
  await play.waitFor();
  assert.equal(await records.locator('.record-open').count(), 1);
  assert.ok((await play.textContent()).includes('downloads.test'));
  await page.setViewportSize({ width: 568, height: 320 });
  await keyboardInset(page, 152);
  await page.waitForFunction(() => {
    const input = document.activeElement;
    if (!input.matches('.browser-filter input')) return false;
    return [input, document.querySelector('.browser-records .record-open')].every(node => {
      const box = node.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= 168 && box.height >= 44 &&
        node.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    });
  });
  await fileFilter.press('ArrowDown');
  assert.ok(await play.evaluate(node => node.matches(':focus')));
  await page.keyboard.press('ArrowUp');
  assert.ok(await fileFilter.evaluate(node => node.matches(':focus')));
  await fileFilter.press('ArrowDown');
  await keyboardInset(page, 0);
  await page.setViewportSize(listViewport);
  await page.keyboard.press('Control+f');
  assert.ok(await fileFilter.evaluate(node => node.matches(':focus') &&
    node.selectionStart === 0 && node.selectionEnd === node.value.length));
  await fileFilter.press('Escape');
  await button('Open in reader').waitFor();
  assert.equal(await fileFilter.inputValue(), '');
  await page.waitForFunction(() => window.operations.filter(call => call.operation === 'present').at(-1)?.occluded);
  const covered = await presentation();
  assert.equal(covered.tabId, open.tabId);
  assert.equal(covered.pauseMedia, false);
  assert.equal(covered.bounds, undefined);
  const fileActions = play.locator('..').locator('.record-more');
  await fileActions.click();
  const fileMenu = page.getByRole('dialog', { name: 'Sample.mp4', exact: true });
  await fileMenu.locator('.anchored-popover-head').getByText('Sample.mp4', { exact: true }).waitFor();
  assert.equal(await fileMenu.getByRole('button', { name: 'Open folder' }).count(), 0);
  await fileMenu.locator('button[data-danger]').waitFor();
  await page.keyboard.press('Escape');
  assert.ok(await fileActions.evaluate(node => node.matches(':focus')));
  await fileActions.click();
  await fileMenu.getByRole('button', { name: 'Remove from list' }).and(page.locator(':not([data-danger])')).waitFor();
  await fileMenu.getByRole('button', { name: 'Delete file' }).click();
  const confirmFile = page.getByRole('alertdialog');
  await confirmFile.getByText('Sample.mp4', { exact: true }).waitFor();
  await page.setViewportSize({ width: 568, height: 168 });
  await confirmFile.locator('button[data-danger]').getByText('Delete file', { exact: true }).waitFor();
  await confirmFile.getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
  assert.ok(await confirmFile.evaluate(node => node.scrollHeight <= node.clientHeight + 1 &&
    [...node.querySelectorAll('button')].every(button => {
      const box = button.getBoundingClientRect();
      return box.top >= 0 && box.bottom <= innerHeight && box.height >= 44 &&
        button.contains(document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2));
    })));
  await page.keyboard.press('Enter');
  await fileActions.and(page.locator(':focus')).waitFor();
  await page.setViewportSize(listViewport);
  await play.getByText('Sample.mp4', { exact: true }).click();
  await page.getByRole('alertdialog').getByText('Sample.mp4', { exact: true }).waitFor();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Cancel' }).and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Escape');
  await play.and(page.locator(':focus')).waitFor();
  await play.click();
  await confirmFile.getByRole('button', { name: 'Play in player' }).click();
  await page.locator('.osd-title').getByText('Sample.mp4').waitFor();
  assert.equal(await button('Stop playback').count(), 1);
  assert.equal(await button('Back to downloads').count(), 0);
  assert.equal((await presentation()).pauseMedia, true);
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await play.waitFor();
  assert.equal(await play.evaluate(node => document.activeElement === node), true);
  const read = button('Open in reader');
  async function openDownloadedBook() {
    await read.click();
    await confirmFile.getByRole('button', { name: 'Open in reader' }).click();
    await page.getByLabel('PDF password', { exact: true }).fill('reader-fixture');
    await button('Open PDF').click();
  }
  await openDownloadedBook();
  await page.getByText('The first protected page').waitFor();
  await button('Next page').click();
  await page.getByText('The second protected page').waitFor();
  await button('Mark as read').click();
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await read.waitFor();
  assert.equal(await read.evaluate(node => document.activeElement === node), true);
  await openDownloadedBook();
  await button('Marked as read').waitFor();
  await page.keyboard.press('Escape');
  await read.waitFor();
  assert.equal(await page.getByRole('dialog', { name: 'Downloads' }).getByRole('button', { name: 'Return to page' }).count(), 0);
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => {
    const last = window.operations.filter(call => call.operation === 'present').at(-1);
    return last?.bounds && !last.occluded;
  });
  assert.equal((await presentation()).tabId, open.tabId);
  const lifecycle = () => page.evaluate(() => window.operations.map(call => call.operation)
    .filter(name => ['begin', 'open', 'playDownload', 'stop', 'shutdown'].includes(name)));
  assert.deepEqual(await lifecycle(), ['begin', 'open', 'playDownload', 'stop']);
  await page.evaluate(() => window.dispatchEvent(new Event('host-back')));
  await button('Switch source or view').waitFor();
  assert.deepEqual(await lifecycle(), ['begin', 'open', 'playDownload', 'stop', 'shutdown']);
  await page.setViewportSize({ width: 660, height: 425 });
  await button('Switch source or view').click();
  const acceptsContextMenu = node => node.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
  assert.equal(await button('Local media').evaluate(acceptsContextMenu), false);
  await button('Local media').click();
  const shortcut = page.locator('.native-header').getByRole('button', { name: 'Browser', exact: true });
  await shortcut.waitFor();
  assert.equal(await shortcut.evaluate(node => node === document.activeElement), true);
  assert.ok(await page.locator('.native-stage[data-empty]').evaluate(element =>
    !['transparent', 'rgba(0, 0, 0, 0)'].includes(getComputedStyle(element).backgroundColor)));
  await page.evaluate(() => {
    window.holdTheme = new Promise(resolve => { window.releaseTheme = resolve; });
  });
  await page.locator('.native-header .mm-brand-capsule-home').click();
  await page.waitForFunction(() => window.readingTheme);
  await page.locator('.native-library .mm-launch').waitFor();
  assert.equal(await button('Switch source or view').count(), 0);
  await page.evaluate(() => { window.releaseTheme(); delete window.holdTheme; });
  await page.locator('.native-library .start-bar').getByRole('button', { name: 'Switch source or view', exact: true }).click();
  await button('Local media').click();
  await shortcut.waitFor();
  await page.keyboard.press('Enter');
  await page.locator('.space-bar').waitFor();
  await page.setViewportSize({ width: 1080, height: 610 });
  const tabStrip = page.locator('.browser-tabs');
  await tabStrip.waitFor();
  const previousTabs = await tabStrip.locator('[role=tab]').count();
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Control+t');
    await tabStrip.locator('[role=tab]').nth(previousTabs + i).waitFor();
    await address.fill('Unsubmitted query ' + i);
  }
  await page.waitForFunction(() => {
    const strip = document.querySelector('.browser-tabs');
    const box = strip.getBoundingClientRect();
    return strip.scrollWidth > strip.clientWidth && [...strip.children].every(tab => {
      const { left, right } = tab.getBoundingClientRect();
      return right <= box.left + 1 || left >= box.right - 1 || left >= box.left - 1 && right <= box.right + 1;
    });
  });
  await tabStrip.locator('..').locator('[data-symbol=tabs]').click();
  const searchTabs = switcher.getByRole('textbox', { name: 'Search open tabs' });
  await searchTabs.fill('nothing matches');
  await switcher.getByRole('status').getByText('No matches').waitFor();
  await searchTabs.press('Escape');
  assert.equal(await searchTabs.inputValue(), '');
  await searchTabs.fill('QUERY 2');
  assert.equal(await switcher.getByRole('listitem').count(), 1);
  await searchTabs.press('ArrowDown');
  await page.keyboard.press('Enter');
  await switcher.waitFor({ state: 'detached' });
  assert.equal(await address.inputValue(), 'Unsubmitted query 2');
  await address.evaluate(input => input.closest('.address-editor').dir = 'rtl');
  for (const [value, direction] of [['', 'rtl'], ['\u0623\u0641\u0644\u0627\u0645', 'rtl'], ['https://video.example/', 'ltr']]) {
    await address.fill(value);
    assert.equal(await address.evaluate(input => getComputedStyle(input).direction), direction);
  }
  assert.deepEqual(errors, []);
});

test('a private window uses the app palette without loading the account library', async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US' });
  await page.addInitScript(() => {
    window.appTheme = 'light';
    window.adapterRevision = 0;
    window.__TAURI_INTERNALS__ = { invoke: async (method, { request, action } = {}) => {
      if (method === 'window_caption') return action === 'attach' ? { platform: 'windows', maximized: false } : false;
      if (method === 'playback_status') return { title: null, paused: true, ended: false, time: 0, duration: 0 };
      if (method === 'library_storage') {
        if (request.operation === 'readPreference') return request.name === 'settings_theme' ? window.appTheme : null;
        if (request.operation === 'pluginEnabledStates') return [['source-bilibili', true]];
        if (request.operation === 'pluginGrantStates') {
          window.adapterOwners = request.pluginIds;
          return request.pluginIds.map(id => id === 'source-bilibili' ? [id, true, window.adapterRevision] : [id, null, 0]);
        }
        if (request.operation === 'get' || request.operation === 'activeSlot') return null;
        return [];
      }
      if (method !== 'web_engine') throw Error('Unsupported ' + method);
      if (request.operation === 'capabilities') return { privateWindow: true, privateProfiles: true, namedProfiles: true, documentScripts: true };
      if (request.operation === 'closePrivateWindow') window.privateClosed = true;
      if (request.operation === 'downloads') return [];
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native');
  await page.locator('.workspace .private-notice').waitFor();
  assert.equal(await page.locator('.native-library').count(), 0);
  assert.equal(await page.locator('button.space-home-scope').count(), 0);
  await page.locator('.window-caption').waitFor();
  const strip = page.locator('.browser-tab-bar');
  for (const width of [320, 459, 460, 639, 640, 1024]) {
    await page.setViewportSize({ width, height: 455 });
    await strip.locator('[data-symbol=tabs]').waitFor();
    if (width < 640) await strip.locator('.space-home-scope svg').waitFor();
    const overlaps = await strip.evaluate(bar => {
      const root = document.documentElement, original = [root.dir, root.dataset.windowCaption];
      const errors = [];
      try {
        for (const platform of ['macos', 'windows', 'linux']) for (const dir of ['ltr', 'rtl']) {
          root.dataset.windowCaption = platform;
          root.dir = dir;
          const caption = document.querySelector('.window-caption').getBoundingClientRect();
          for (const child of bar.children) {
            const box = child.getBoundingClientRect();
            if (box.width && Math.min(caption.right, box.right) > Math.max(caption.left, box.left) + .5)
              errors.push([platform, dir, child.className]);
          }
          if (bar.scrollWidth > bar.clientWidth) errors.push([platform, dir, 'overflow']);
        }
      } finally { [root.dir, root.dataset.windowCaption] = original; }
      return errors;
    });
    assert.deepEqual(overlaps, [], 'Private tab bar at ' + width + 'px: ' + JSON.stringify(overlaps));
  }
  const expectTheme = theme => page.waitForFunction(value =>
    getComputedStyle(document.querySelector('.workspace')).colorScheme === value, theme);
  await expectTheme('light');
  await page.evaluate(() => { window.appTheme = 'dark'; window.dispatchEvent(new Event('focus')); });
  await expectTheme('dark');
  await page.evaluate(() => window.dispatchEvent(new StorageEvent('storage', { key: 'mediamanager.theme', newValue: 'light' })));
  await expectTheme('light');
  assert.deepEqual(await page.evaluate(() => window.adapterOwners), ['web-browser', 'source-bilibili']);
  await page.evaluate(() => { window.adapterRevision++; });
  await page.waitForFunction(() => window.privateClosed === true);
});

test('phone site toolbar hosts a single account-aware page without an address bar', { timeout: 50000 }, async t => {
  const server = await createPlayerServer();
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 390, height: 800 }, deviceScaleFactor: 2, isMobile: true });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => {
    const values = new Map(), pages = new Map();
    const operations = window.operations = [];
    window.__TAURI_INTERNALS__ = { invoke: async (method, args = {}) => {
      if (method === 'host_navigation') { window.navigationState = args; return; }
      if (method === 'choose_file') {
        window.nativePicker = args;
        if (!args.audioOnly) window.localTitle = 'Harbour.webm';
        return;
      }
      if (method === 'stop') { window.localTitle = null; return; }
      if (method === 'open_network') {
        window.streamOpened = args.media;
        window.localTitle = args.media.title;
        return;
      }
      const r = args.request;
      if (method === 'playback_status') {
        const title = window.localTitle ?? null;
        if (window.holdStatus) {
          window.holdStatus = false;
          await new Promise(resolve => { window.releaseStatus = resolve; });
        }
        return { title, paused: true, ended: false, time: 0, duration: 20 };
      }
      if (method === 'library_storage') {
        const key = JSON.stringify([r.pluginId, r.slotId, r.key]);
        if (r.operation === 'get') return values.get(key) ?? null;
        if (r.operation === 'set') { values.set(key, r.value); return; }
        if (r.operation === 'delete') { values.delete(key); return; }
        if (['readPreference', 'activeSlot'].includes(r.operation)) return null;
        return [];
      }
      if (method !== 'web_engine') throw Error('Unsupported ' + method);
      operations.push(r);
      switch (r.operation) {
        case 'capabilities': return { namedProfiles: true, privateProfiles: false, documentScripts: true };
        case 'open': case 'navigate': pages.set(r.tabId, r.url); return;
        case 'downloads': return [];
        case 'authentication': return { authenticated: window.authenticated };
        case 'scriptExchange': {
          if (!r.text.startsWith('typeof _visual')) return {};
          if (r.text.includes('("back","1-2-3-4",')) {
            if (window.drawer) window.drawer = false;
            else if (window.full) return { message: 'native' };
            else window.theater = false;
            return { message: 'handled' };
          }
          return { message: JSON.stringify({ document: '1-2-3-4', fullscreen: window.full, orientation: window.aspect,
            theater: window.theater, controls: window.drawer }) };
        }
        case 'exitFullscreen': window.full = false; return;
        case 'read': return { url: pages.get(r.tabId), title: 'Current page', loading: false, nativeFullscreen: !!window.full,
          canGoBack: false, canGoForward: false, popups: [] };
        case 'close': pages.delete(r.tabId); return;
        case 'shutdown': pages.clear(); return;
      }
    } };
  });
  await page.goto('http://127.0.0.1:' + server.address().port + '/?native&mobile');
  const button = name => page.getByRole('button', { name, exact: true });
  // Match the usable area of the small Android emulator after system insets.
  await page.setViewportSize({ width: 274, height: 420 });
  const hub = page.locator('.mm-start-hub');
  await hub.getByRole('button', { name: 'Browser', exact: true }).waitFor();
  for (const name of ['Media library', 'Browser', 'Open file', 'Open by media type']) {
    const box = await hub.getByRole('button', { name, exact: true }).boundingBox();
    assert.ok(box && box.y >= 0 && box.height >= 44 && box.y + box.height <= 420, name + ' should be reachable on first launch');
  }
  await page.setViewportSize({ width: 390, height: 800 });
  const pick = async title => {
    await button('Open by media type').click();
    await page.getByRole('dialog', { name: 'Open by media type' }).getByRole('button', { name: title }).click();
  };
  await pick('Music and audiobooks');
  await page.waitForFunction(() => window.nativePicker?.audioOnly === true);
  for (const [title, type] of [['Books and comics', '.epub'], ['Photos', 'image/jpeg']]) {
    const [chooser] = await Promise.all([page.waitForEvent('filechooser'), pick(title)]);
    assert.ok((await chooser.element().getAttribute('accept')).includes(type));
    await chooser.setFiles([]);
  }
  await button('Switch source or view').click();
  await button('Local media').click();
  await page.setViewportSize({ width: 568, height: 260 });
  const stage = page.locator('.native-stage[data-empty]');
  await stage.getByRole('button', { name: 'Open by media type' }).waitFor();
  await stage.getByRole('button', { name: 'Browser', exact: true }).and(page.locator(':focus')).waitFor();
  assert.ok(await stage.evaluate(node => [...node.querySelectorAll('.mm-local-hub-actions button')].every(button => {
    const box = button.getBoundingClientRect();
    return box.height >= 44 && box.bottom <= innerHeight;
  })));
  const [pictures] = await Promise.all([page.waitForEvent('filechooser'), pick('Photos')]);
  assert.match(await pictures.element().getAttribute('accept'), /image\/jpeg/);
  await pictures.setFiles([]);
  await button('Open by media type').and(page.locator(':focus')).waitFor();
  const [book] = await Promise.all([page.waitForEvent('filechooser'), pick('Books and comics')]);
  await book.setFiles({ name: 'Private.pdf', mimeType: 'application/pdf',
    buffer: await readFile(new URL('./fixtures/password-protected.pdf', import.meta.url)) });
  await page.locator('.input-prompt').waitFor();
  await page.keyboard.press('Escape');
  await button('Open by media type').and(page.locator(':focus')).waitFor();
  await button('Open file').click();
  await button('Stop playback').click();
  await button('Browser').and(page.locator(':focus')).waitFor();
  await stage.getByRole('button', { name: 'Open stream URL' }).click();
  const streamUrl = 'https://example.test/Canal.mkv?ticket=private';
  await page.getByLabel('HTTP or HTTPS stream URL').fill(streamUrl);
  await page.evaluate(() => { window.holdStatus = true; });
  await page.waitForFunction(() => !!window.releaseStatus);
  await button('Play stream').click();
  assert.equal(await page.evaluate(() => window.streamOpened), undefined);
  await page.evaluate(() => window.releaseStatus());
  await page.getByRole('heading', { name: 'Canal.mkv', exact: true }).waitFor();
  assert.deepEqual(await page.evaluate(() => window.streamOpened), { url: streamUrl, title: 'Canal.mkv', seconds: 0, paused: false });
  assert.equal(await page.getByText('ticket=private', { exact: false }).count(), 0);
  await button('Stop playback').click();
  await button('Browser').and(page.locator(':focus')).waitFor();
  await page.keyboard.press('Enter');
  await page.getByRole('textbox', { name: 'Search or enter an address' }).waitFor();
  await button('Return to media center').click();
  await button('Browser').and(page.locator(':focus')).waitFor();
  await button('Back').click();
  await page.setViewportSize({ width: 390, height: 800 });
  await hub.waitFor();
  assert.equal(await button('Spaces').count(), 0);
  const plugins = hub.getByRole('button', { name: 'Plugins', exact: true });
  await plugins.click();
  const manager = hub.getByRole('region', { name: 'Installed plugins', exact: true });
  const enable = manager.getByRole('switch', { name: /YouTube/ });
  assert.equal(await enable.getAttribute('aria-checked'), 'false');
  const browserToggle = manager.getByRole('switch', { name: /Browser/ });
  await browserToggle.click();
  await manager.getByRole('switch', { name: /Browser/, checked: false }).waitFor();
  await enable.click();
  await page.locator('[role="switch"][aria-checked=true]').filter({ hasText: 'YouTube' }).waitFor();
  await plugins.click();
  await manager.waitFor({ state: 'hidden' });
  const tiles = page.locator('.mm-start-hub .mm-bento-tile');
  assert.equal(await tiles.filter({ hasText: /browser/i }).count(), 0);
  await button('Switch source or view').click();
  const menu = page.locator('.mm-scope-menu');
  await menu.getByRole('button', { name: 'YouTube' }).waitFor();
  assert.equal(await menu.getByRole('button', { name: /browser/i }).count(), 0);
  await page.keyboard.press('Escape');
  await tiles.filter({ hasText: 'YouTube' }).click();
  const bar = page.getByRole('toolbar', { name: 'YouTube' });
  const failure = page.locator('.workspace > [role=alert]');
  await bar.or(failure).first().waitFor();
  assert.deepEqual(await failure.allTextContents(), []);
  await page.waitForFunction(() => window.operations.some(r => r.operation === 'authentication'));
  const box = await bar.boundingBox();
  assert.equal(box.height, 48);
  assert.equal(box.y, 0);
  assert.ok((800 - box.height) / 800 > .92);
  assert.equal(await button('Edit address').count(), 0);
  assert.equal(await bar.getByRole('button').count(), 3);
  assert.equal(await bar.locator('[data-symbol="shader"]').count(), 0);
  const last = op => page.evaluate(op => window.operations.filter(r => r.operation === op).at(-1), op);
  assert.equal((await last('open')).url, 'https://m.youtube.com/');
  await button('More').click();
  await button('Account').waitFor();
  await page.keyboard.press('Escape');
  await page.evaluate(() => { window.authenticated = false; });
  const search = 'Search YouTube or paste a video link';
  await button(search).click();
  const field = page.getByRole('textbox', { name: search });
  await field.fill('concert & jazz');
  await field.press('Enter');
  await page.waitForFunction(() => window.operations.filter(r => r.operation === 'authentication').length >= 2);
  assert.equal((await last('navigate')).url, 'https://m.youtube.com/results?search_query=concert%20%26%20jazz');
  await button('More').click();
  await page.getByRole('button', { name: /^Sign in for watch history/ }).waitFor();
  await page.evaluate(() => { window.authenticated = true; });
  await button('Request desktop site').click();
  await page.waitForFunction(() => window.operations.some(r => r.operation === 'open' && r.contentMode === 'desktop'));
  const desktop = await last('open');
  assert.equal(desktop.url, 'https://www.youtube.com/results?search_query=concert%20%26%20jazz');
  await page.waitForFunction(id => window.operations.some(r => r.operation === 'authentication' && r.tabId === id), desktop.tabId);
  await button('More').click();
  await button('Signed in · Switch profile').click();
  await page.getByRole('dialog', { name: 'YouTube profiles' }).waitFor();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').waitFor({ state: 'detached' });
  await page.evaluate(() => {
    window.full = window.theater = window.drawer = true;
    window.aspect = 'portrait';
    dispatchEvent(new Event('host-web-display'));
  });
  await page.locator('.workspace[data-page-fullscreen]').waitFor();
  await bar.waitFor({ state: 'hidden' });
  await page.waitForFunction(() => window.navigationState?.hidden && window.navigationState?.orientation === 'portrait'
    && window.navigationState.edgeLocked);
  await page.waitForFunction(() => window.operations.some(r => r.operation === 'present' && r.bounds?.height === 1600));
  await page.evaluate(() => { window.aspect = 'landscape'; });
  await page.waitForFunction(() => window.navigationState?.orientation === 'landscape');
  const back = () => page.evaluate(() => { dispatchEvent(new Event('host-back')); });
  await back();
  await page.waitForFunction(() => !window.drawer);
  assert.equal(await page.evaluate(() => window.full), true);
  await back();
  await bar.waitFor();
  await page.waitForFunction(() => !window.navigationState?.hidden && !window.navigationState?.orientation
    && window.navigationState.edgeLocked);
  assert.equal((await last('exitFullscreen')).tabId, desktop.tabId);
  await back();
  await page.waitForFunction(() => !window.navigationState.edgeLocked && !window.theater);
  assert.equal(await page.evaluate(() => window.operations.filter(r => r.operation === 'open').length), 2);
  await page.keyboard.press('Escape');
  await button('Switch source or view').waitFor();
  await page.keyboard.press('Control+k');
  const query = page.getByRole('searchbox', { name: 'Search your library' });
  await query.fill('https://www.youtube.com.invalid/watch?v=XYZ01234567');
  await query.press('Enter');
  await page.getByText('This link cannot be opened by an enabled source.').waitFor();
  const link = 'https://youtu.be/XYZ01234567?t=42';
  await query.fill(link);
  await query.press('Enter');
  const openVideo = page.getByRole('button', { name: /Open in YouTube/ });
  await openVideo.waitFor();
  const online = page.getByRole('button', { name: /Online video/ });
  await online.click();
  await openVideo.waitFor({ state: 'detached' });
  await online.click();
  assert.equal(await page.evaluate(() => window.operations.filter(r => r.operation === 'open').length), 2);
  await openVideo.click();
  await bar.waitFor();
  assert.equal((await last('open')).url, 'https://www.youtube.com/watch?t=42&v=XYZ01234567');
  await page.keyboard.press('Escape');
  await openVideo.waitFor();
  assert.equal(await query.inputValue(), link);
  assert.deepEqual(errors, []);
});

test('site controls keep the player, yield to an ad and perform a single seek on release under Trusted Types', { timeout: 50000 }, async t => {
  const { compileViewportPolicy } = await import('../../packages/host-core/src/web-viewport.ts');
  const { sitePlayerSource } = await import('../../tools/viewport-player.mjs');
  const { portablePlugin } = await import('../../tools/portable-plugin.mjs');
  const work = await mkdtemp(join(tmpdir(), 'site-video-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  const movie = join(work, 'site.webm');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:r=6:d=60',
    '-an', '-c:v', 'libvpx', '-threads', '1', '-g', '6', movie]);
  const video = await readFile(movie, 'base64');
  const browser = await chromium.launch();
  t.after(() => browser.close());
  for (const [site, url, player] of [
    ['source-bilibili', 'https://www.bilibili.com/video/av123/', 'bilibili-player'],
    ['source-bilibili', 'https://www.bilibili.com/zh-Hans/video/BV1xx411c7mD/', 'bilibili-player'],
    ['source-youtube', 'https://www.youtube.com/watch?v=XYZ01234567', 'movie_player'],
    ['source-youtube', 'https://m.youtube.com/shorts/XYZ01234567', 'player-container-id'],
  ]) {
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 720, height: 480 }, hasTouch: true });
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(4500);
    const program = await portablePlugin('packages/plugins/' + site + '/manifest.json');
    const policy = await compileViewportPolicy(program.manifest.webMatches, async path => program.pageAssets.get(path).source,
      undefined, 'en-US', sitePlayerSource);
    await page.addInitScript({ content: policy.initialization });
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html',
      headers: { 'Content-Security-Policy': "require-trusted-types-for 'script'" },
      body: '<!doctype html><style>body{margin:0}video,.player{display:block;width:640px;height:360px}.player{position:relative}</style>' +
        '<div id="' + player + '" class="player"><video muted playsinline preload="auto" src="data:video/webm;base64,' + video + '"></video>' +
        '<button class="bpx-player-ctrl-quality-menu-item">720p</button><div class="bpx-player-sending-area">Send</div>' +
        '<div class="bpx-player-dialog-wrap"><div class="bpx-player-dm-tip" style="position:absolute;visibility:hidden"></div></div>' +
        '<div class="bpx-player-dm-wrap"></div><button class="bpx-player-dm-switch" aria-checked="true">Comments</button></div>' +
        '<div id="multi_page"><div class="list-box"><li><a href="?p=2">Second part</a></li></div></div>' }));
    await page.goto(url);
    const layer = page.locator('[data-mm-osd]');
    const button = name => layer.getByRole('button', { name, exact: true });
    await button('Play').waitFor();
    await page.evaluate(() => {
      window.movie = document.querySelector('video');
      window.seekCount = 0;
      movie.addEventListener('seeking', () => window.seekCount++);
      document.querySelector('.bpx-player-ctrl-quality-menu-item').onclick = () => window.selected = true;
    });
    const slider = layer.getByRole('slider', { name: 'Playback position' });
    await slider.waitFor();
    const heatmap = layer.locator('.timeline-scrubber .timeline-heatmap');
    assert.equal(await heatmap.locator('svg,canvas').count(), 0);
    // Both sites can attach a graph after the controls have been mounted.
    await page.evaluate(bili => {
      const wrapper = document.createElement('div');
      wrapper.className = bili ? 'bpx-player-pbp' : 'ytp-heat-map-container';
      wrapper.hidden = true;
      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('class', bili ? 'pbp-svg' : 'ytp-heat-map-svg');
      svg.setAttribute('viewBox', '0 0 1000 100');
      const path = document.createElementNS(svg.namespaceURI, 'path');
      path.setAttribute('class', bili ? 'pbp' : 'ytp-modern-heat-map');
      path.setAttribute('d', 'M0 100Q500 0 1000 100Z');
      path.setAttribute('data-source-only', 'true');
      svg.append(path);
      wrapper.append(svg);
      document.querySelector('.player').append(wrapper);
      window.graph = wrapper;
      window.curve = path;
    }, site === 'source-bilibili');
    const graph = heatmap.locator('svg');
    await graph.waitFor();
    assert.equal(await graph.getAttribute('viewBox'), '0 0 1000 100');
    assert.equal(await graph.locator('path').getAttribute('d'), 'M0 100Q500 0 1000 100Z');
    assert.equal(await graph.locator('path').getAttribute('data-source-only'), null);
    await page.evaluate(() => curve.setAttribute('d', 'M0 100L700 0 1000 100Z'));
    await graph.locator('path[d*="700"]').waitFor();
    if (site === 'source-youtube') {
      await page.evaluate(() => {
        graph.hidden = false;
        graph.style.cssText = 'position:absolute;top:0;width:500px;visibility:hidden';
        const svg = curve.ownerSVGElement;
        for (const [left, width] of [[0, 100], [104, 396]]) {
          const chapter = document.createElement('div');
          chapter.className = 'ytp-heat-map-chapter';
          chapter.style.cssText = 'position:absolute;left:' + left + 'px;width:' + width + 'px';
          chapter.append(left ? svg.cloneNode(true) : svg);
          graph.append(chapter);
        }
      });
      await graph.nth(1).waitFor();
      const positions = await graph.evaluateAll(nodes => nodes.map(n => [parseFloat(n.style.left), parseFloat(n.style.width)]));
      assert.deepEqual(positions, [[0, 20], [20.8, 79.2]]);
    }
    const box = await slider.boundingBox();
    await page.mouse.move(box.x + 5, box.y + 20);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width / 2, box.y + 20);
    assert.equal(await page.evaluate(() => movie.currentTime), 0);
    await layer.locator('.seek-preview').waitFor();
    await page.mouse.up();
    await page.waitForFunction(() => window.seekCount === 1 && !movie.seeking);
    assert.equal(await page.evaluate(() => movie.paused), true);
    await page.touchscreen.tap(540, 165);
    await page.touchscreen.tap(540, 165);
    await page.waitForFunction(() => window.seekCount === 2 && !movie.seeking);
    assert.ok(Math.abs(await page.evaluate(() => movie.currentTime) - 35) < 0.3);
    await page.mouse.move(260, 188);
    await page.mouse.down();
    await page.mouse.move(410, 178);
    await page.mouse.move(425, 40);
    const cancel = layer.locator('.seek-cancel[data-active]');
    await cancel.waitFor();
    assert.equal(await cancel.textContent(), 'Release to cancel');
    await page.mouse.up();
    await cancel.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.seekCount), 2);
    await slider.press('5');
    await page.waitForFunction(() => Math.abs(movie.currentTime - 30) < .3 && !movie.seeking);
    await slider.press('Shift+ArrowLeft');
    await page.waitForFunction(() => Math.abs(movie.currentTime - 27) < .3 && !movie.seeking);
    await slider.press('Shift+ArrowRight');
    await slider.press('ArrowRight');
    await page.waitForFunction(() => Math.abs(movie.currentTime - 35) < .3 && !movie.seeking);
    await button('Unmute').hover();
    const level = layer.getByRole('slider', { name: 'Volume' });
    assert.equal(await level.getAttribute('aria-orientation'), 'vertical');
    await level.press('End');
    await level.press('ArrowDown');
    assert.equal(await page.evaluate(() => movie.volume), .95);
    const speed = layer.getByRole('button', { name: /^Playback speed / });
    const speeds = layer.getByRole('listbox', { name: 'Playback speed' });
    await speed.click();
    const rates = speeds.getByRole('option');
    assert.equal(await rates.count(), 8);
    assert.equal(await rates.first().textContent(), '4.0x');
    assert.equal(await rates.last().textContent(), '0.5x');
    await speeds.getByRole('option', { name: '1.5x' }).click();
    await button('Play').click();
    await layer.locator('.playback-flash').waitFor();
    await page.mouse.move(330, 160);
    await page.mouse.down();
    await page.waitForFunction(() => movie.playbackRate === 3);
    assert.equal(await layer.locator('.playback-boost > span').innerText(), 'Speed boost');
    await page.mouse.up();
    assert.equal(await page.evaluate(() => movie.playbackRate === 1.5 && !movie.paused), true);
    await button('Pause').click();
    await layer.locator('.playback-flash').waitFor();
    await layer.locator('.playback-flash').waitFor({ state: 'detached' });
    await speed.click();
    await speeds.getByRole('option', { name: '4.0x' }).click();
    assert.equal(await page.evaluate(() => movie.playbackRate), 4);
    await page.evaluate(() => graph.remove());
    await graph.first().waitFor({ state: 'detached' });
    if (site === 'source-bilibili') {
      await page.evaluate(() => { document.querySelector('.bpx-player-dm-tip').style.visibility = 'visible'; });
      await layer.waitFor({ state: 'detached' });
      await page.evaluate(() => { document.querySelector('.bpx-player-dm-tip').style.visibility = 'hidden'; });
      await button('Play').waitFor();
      await button('Video options').click();
      assert.deepEqual(await layer.locator('.items button').allInnerTexts(), ['Quality', 'Playback statistics', 'Original controls']);
      const statistics = layer.getByRole('switch', { name: 'Playback statistics' });
      await statistics.click();
      await layer.locator('.player-diagnostics').waitFor();
      assert.equal(await statistics.getAttribute('aria-checked'), 'true');
      await statistics.click();
      await layer.locator('.player-diagnostics').waitFor({ state: 'hidden' });
      await button('Quality').click();
      await button('720p').waitFor();
      await layer.getByRole('dialog').getByRole('button', { name: 'Back' }).click();
      assert.ok(await button('Quality').evaluate(row => row.matches(':focus')));
      await button('Quality').click();
      await button('720p').click();
      assert.equal(await page.evaluate(() => window.selected), true);
      await button('Episodes and chapters').click();
      await button('Second part').waitFor();
      await page.keyboard.press('Escape');
      await layer.getByRole('dialog').waitFor({ state: 'hidden' });
      await button('Danmaku').click();
      await layer.getByLabel('Opacity').press('Home');
      assert.equal(await page.locator('.bpx-player-dm-wrap').evaluate(node => node.style.opacity), '0');
      assert.equal(await button('Close').count(), 0);
      await page.keyboard.press('Escape');
      await layer.getByRole('dialog').waitFor({ state: 'hidden' });
    }
    const resizeVideo = (width, height) => page.evaluate(([w, h]) => {
      for (const node of document.querySelectorAll('.player, .player video')) {
        node.style.width = w + 'px';
        node.style.height = h + 'px';
      }
    }, [width, height]);
    assert.equal(await button('Original controls').count(), 0);
    assert.equal(await button('Back').count(), 0);
    const elapsed = layer.locator('.timeline-row > .time');
    assert.match(await elapsed.innerText(), /^0:3[45]$/);
    await elapsed.tap();
    assert.match(await elapsed.innerText(), /^0:3[45] \/ 1:00$/);
    await button('Forward 5 s').tap();
    await page.waitForFunction(() => movie.currentTime >= 39 && !movie.seeking);
    await button('Back 5 s').tap();
    await page.waitForFunction(() => movie.currentTime < 39 && !movie.seeking);
    const checkShortcuts = async position => {
      await layer.locator(position + ' [data-panel=episodes]').waitFor();
      assert.equal(await layer.locator('.player-strip').count(), 1);
      assert.equal(await layer.locator('.player-strip > .osd-title').count(), 1);
      assert.equal(await layer.locator('.controls > .timeline-row').count(), 1);
      assert.equal(await layer.locator('.transport-row').count(), 1);
      const keys = await layer.locator('[data-panel]').evaluateAll(nodes => nodes.map(node => node.dataset.panel).sort());
      assert.deepEqual(keys, [site === 'source-bilibili' ? 'comments' : 'tracks', 'episodes', 'settings'].sort());
    };
    await checkShortcuts('.transport-menus');
    await resizeVideo(320, 180);
    await layer.locator('[data-short-picture]').waitFor();
    await checkShortcuts('.player-tools');
    await button('Video options').press('i');
    const metrics = layer.locator('.playback-stats');
    await metrics.getByText('320 × 180', { exact: true }).waitFor();
    assert.ok(await metrics.evaluate(node => {
      const box = node.getBoundingClientRect(), stage = node.closest('.stage');
      return box.bottom <= stage.querySelector('.timeline-row').getBoundingClientRect().top &&
        box.right <= stage.querySelector('.player-tools').getBoundingClientRect().left;
    }), 'Statistics fit beside the header tools and above the clock');
    const readings = metrics.locator('.stats-body');
    const position = await slider.getAttribute('aria-valuetext');
    await readings.press('End');
    assert.equal(await slider.getAttribute('aria-valuetext'), position);
    await readings.press('Escape');
    await metrics.waitFor({ state: 'detached' });
    assert.ok(await button('Video options').evaluate(node => node.matches(':focus')));
    const lock = await button('Lock controls').boundingBox();
    const play = await button('Play').boundingBox();
    assert.equal(lock.y, play.y);
    assert.ok(play.x + play.width <= lock.x && lock.x + lock.width <= 320);
    assert.equal(await button('Forward 5 s').count(), 0);
    await button('Video options').press('Enter');
    await button('Playback speed').press('Enter');
    await layer.getByRole('dialog', { name: 'Playback speed' }).waitFor();
    assert.ok(await speeds.getByRole('option', { name: '4.0x', selected: true }).evaluate(row => row.matches(':focus')));
    await page.keyboard.press('Escape');
    assert.ok(await button('Playback speed').evaluate(row => row.matches(':focus')));
    await page.keyboard.press('Escape');
    assert.ok(await button('Video options').evaluate(row => row.matches(':focus')));
    await resizeVideo(640, 360);
    await checkShortcuts('.transport-menus');
    await button('Lock controls').click();
    await button('Unlock controls').waitFor();
    assert.equal(await button('Play').isVisible(), false);
    await page.keyboard.press('Escape');
    await button('Play').waitFor();
    await button('Video options').click();
    await button('Original controls').click();
    await layer.waitFor({ state: 'detached' });
    assert.equal(await page.evaluate(() => movie === document.querySelector('video') && Math.floor(movie.currentTime) >= 34), true);
    await page.getByRole('button', { name: 'Use player controls' }).click();
    await button('Fullscreen').click();
    await button('Exit fullscreen').waitFor();
    assert.equal(await page.evaluate(() => document.fullscreenElement.id), player);
    await button('Exit fullscreen').click();
    await button('Fullscreen').waitFor();
    await page.evaluate(() => document.querySelector('.player').classList.add('ad-showing', 'bpx-state-ad'));
    await layer.waitFor({ state: 'detached' });
    assert.equal(await page.locator('html[data-mm-skip-frames]').count(), 1);
    await page.evaluate(() => document.querySelector('.player').classList.remove('ad-showing', 'bpx-state-ad'));
    await button('Play').waitFor();
    await page.evaluate(() => {
      const replacement = movie.cloneNode(true);
      movie.replaceWith(replacement);
      window.replacement = replacement;
    });
    await page.waitForFunction(() => replacement.readyState >= 2 && document.querySelectorAll('[data-mm-osd]').length === 1);
    await page.evaluate(() => replacement.dispatchEvent(new Event('encrypted')));
    await layer.waitFor({ state: 'detached' });
    assert.equal(await page.locator('video').count(), 1);
    assert.deepEqual(errors, []);
    await page.close();
  }
});
