import { libraryCard, librarySettings } from '../browser/library-controls.mjs';
import { videoBack } from '../browser/playback-controls.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localize } from '../../packages/plugins/localize.mjs';
import labels from '../../packages/plugins/media-browser-labels.mjs';
import access from '../../packages/plugins/access-labels.mjs';
import migration from '../../packages/plugins/source-mediamanager/migration-labels.mjs';
import arabic from '../../packages/i18n/src/ar-EG/home.json' with { type: 'json' };

const revision = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

// Only capture explicitly selected steps of the disposable server. Keep the
// actual viewport, including the fold, rather than expanding scroll containers.
export async function setupScreen(page, step, adminTitle, surface) {
  const output = process.env.MM_SETUP_SCREENSHOTS;
  if (!output) return;
  const form = page.locator(surface ?? (adminTitle ? '.admin-panel' : '.connection-steps:has(form[aria-busy="false"])'));
  await form.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  assert.equal(await page.locator('input:is([type=password], [autocomplete=new-password], [autocomplete=current-password])')
    .evaluateAll(inputs => inputs.some(input => input.value)), false);
  const locale = await page.locator('html').getAttribute('lang');
  const viewport = page.viewportSize();
  const file = step + '.png';
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: join(output, file), animations: 'disabled', caret: 'hide' });
  // Each job owns a screen directory. Steps within one suite run serially.
  const manifest = join(output, 'screens.json');
  const previous = await readFile(manifest, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const identity = { client: revision(process.cwd()), server: revision(process.env.MEDIAMANAGER_SERVER_ROOT),
    run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT };
  const screens = previous && Object.entries(identity).every(([key, value]) => previous[key] === value)
    ? previous.screens.filter(row => row.file !== file) : [];
  screens.push({ file, locale, viewport, title: adminTitle ?? await form.locator('.library-page-head h2').innerText() });
  await writeFile(manifest, JSON.stringify({ ...identity, screens }, null, 2) + '\n');
}

// Keep the initial folder picker and the expanded review as separate frames.
// On phones the file count can be a full screen below the disclosure.
export async function metadataScreen(page, source, separate = false) {
  await reviewLine(page, source + '-metadata', 'Metadata files · ');
  await reviewLine(page, source + '-storage', 'Storage on this server');
  await reviewLine(page, source + '-volume', 'Size on disk');
  if (separate) await reviewLine(page, source + '-second-volume', 'Storage volume 2');
}

export async function reviewLine(page, name, label) {
  const visible = await page.locator('.connection-details[open] p').evaluate((paragraph, label) => {
    const pane = paragraph.closest('.connection-step-content');
    const text = paragraph.firstChild;
    const start = text?.textContent?.indexOf(label) ?? -1;
    if (!pane || start < 0 || text.nodeType !== Node.TEXT_NODE) return false;
    const range = document.createRange();
    range.setStart(text, start);
    range.setEnd(text, start + label.length);
    const bounds = pane.getBoundingClientRect();
    pane.scrollBy({ top: range.getBoundingClientRect().top - bounds.top - pane.clientHeight / 2, behavior: 'instant' });
    const line = range.getBoundingClientRect();
    return line.top >= Math.max(0, bounds.top) && line.bottom <= Math.min(innerHeight, bounds.bottom)
      && line.width > 0 && pane.scrollWidth <= pane.clientWidth + 1;
  }, label);
  assert.ok(visible, label + ' must be readable in the review pane');
  await setupScreen(page, name);
}

// Visit the unclaimed server before the live import. Looking around, backing
// out or opening a source must never provision a user or change the library.
export async function checkEmptySetup(browser, base) {
  await visitSetup(browser, base, 'zh-CN');
  await visitSetup(browser, base, 'ar-EG');
}

async function visitSetup(browser, base, locale) {
  const rtl = locale === 'ar-EG';
  const tr = localize({ ...labels, ...access, ...migration }, locale);
  const page = await browser.newPage({ locale, viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(15000);
  const form = page.locator('.connection-steps');
  const button = key => form.getByRole('button', { name: tr(key), exact: true });
  const heading = key => form.getByRole('heading', { name: tr(key), exact: true }).first().waitFor();
  const mutations = [];
  page.on('request', request => {
    const { pathname, searchParams } = new URL(request.url());
    if (pathname === '/Startup/Import' && request.method() === 'POST' && request.postDataJSON().action === 'status') return;
    if (pathname === '/Startup/User' && searchParams.get('preview') !== 'true' ||
        request.method() === 'POST' && /^\/(?:Startup|Library|Users|System)\//.test(pathname)) mutations.push(pathname);
  });
  try {
    await page.goto(base);
    await button('Set up a new server').waitFor();
    if (rtl) {
      // Go through the normal settings page and persist the theme across
      // startup. This exercises the same navigation as the setup pages.
      await form.locator('.library-page-head .navigate').click();
      await page.locator('.mm-connect-wizard:not(.connection-steps) .library-page-head .navigate').click();
      await page.locator('.mm-start-hub').getByRole('button', { name: arabic.settings, exact: true }).click();
      const settings = page.locator('.mm-settings-modal');
      await settings.getByRole('button', { name: arabic.display }).click();
      await settings.getByRole('radio', { name: arabic.settingsLight, exact: true }).check();
      await page.locator('html[data-theme=light]').waitFor();
      await page.keyboard.press('Escape');
      await settings.waitFor({ state: 'detached' });
      await page.reload();
      await page.locator('html[lang=ar-EG][dir=rtl][data-theme=light] .connection-steps').waitFor();
      await button('Set up a new server').waitFor();
    }
    for (const product of ['Jellyfin', 'Emby']) await button('Import from ' + product).waitFor();
    for (const [name, width, height] of [['first-run', 1280, 800], ['first-run-phone', 360, 640]]) {
      await page.setViewportSize({ width, height });
      await setupScreen(page, name + (rtl ? '-rtl-light' : ''));
      assert.ok(await form.evaluate(node => {
        const area = node.querySelector('.connection-body').getBoundingClientRect();
        const actions = node.querySelectorAll('.connection-choices .guide-row');
        let last = area.top;
        return node.querySelectorAll('h2, h3').length === 1 && !node.querySelector('[aria-current=step]') &&
          actions.length === 4 && Array.from(actions).every(action => {
            const rect = action.getBoundingClientRect(), start = last;
            last = rect.bottom;
            const arrow = action.lastElementChild;
            const transform = getComputedStyle(arrow).transform;
            const mirror = transform === 'none' ? 1 : new DOMMatrix(transform).a;
            return (getComputedStyle(node).direction === 'rtl' ? mirror < 0 : mirror > 0) &&
              action.scrollWidth <= action.clientWidth + 1 && rect.top >= start - 1 && rect.left >= 0 && rect.right <= innerWidth + 1 &&
              rect.height >= 44 && rect.bottom <= Math.min(area.bottom, innerHeight) + 1;
          });
      }), 'All four actions use the standard single-column guide and fit on the first screen');
    }
    if (rtl) {
      assert.deepEqual(mutations, []);
      return;
    }
    await page.setViewportSize({ width: 1280, height: 800 });
    await button('Set up a new server').click();
    await form.getByLabel(tr('Server name'), { exact: true }).fill('Studio');
    await setupScreen(page, 'server-settings');
    await button('Continue').click();
    await heading('Media libraries');
    await setupScreen(page, 'no-media-mounts');
    assert.equal(await button('Enter a folder path').count(), 0);
    await button('Set up libraries later').click();
    await heading('Set up administrator');
    await form.getByLabel(tr('Username'), { exact: true }).waitFor();
    await setupScreen(page, 'empty-server-review');
    for (const product of ['Jellyfin', 'Emby']) {
      await page.reload();
      await button('Import from ' + product).click();
      await heading('Deployment');
      await setupScreen(page, product.toLowerCase() + '-deployment');
      await button('Continue').click();
      await heading('Folders');
      await setupScreen(page, product.toLowerCase() + '-folders');
    }
    assert.deepEqual(mutations, []);
  } finally {
    await page.close();
  }
}

// A fresh browser must recover the position from the server. No local
// session, previous page state or cached player can supply the answer.
export async function resumeMovie(browser, url, password, user, movie, ticks, step, { play = true, inspectDetails, caption, series } = {}) {
  const page = await browser.newPage({ locale: 'en-US', viewport: { width: 1280, height: 800 } });
  page.setDefaultTimeout(20000);
  const control = name => page.getByRole('button', { name, exact: true });
  const result = path => page.waitForResponse(response => new URL(response.url()).pathname === path
    && response.request().method() === 'POST');
  try {
    await page.goto(url);
    await page.getByLabel('Username', { exact: true }).fill(user.Name);
    await page.getByLabel('Password', { exact: true }).fill(password);
    const [signin] = await Promise.all([result('/Users/AuthenticateByName'), control('Sign in').click()]);
    assert.equal(signin.status(), 200);
    const login = await signin.json();
    assert.equal(login.User.Id, user.Id);
    const headers = { Authorization: 'MediaBrowser Token="' + login.AccessToken + '"' };
    const position = async () => {
      const response = await fetch(url + '/UserItems/' + movie.Id + '/UserData', { headers });
      assert.equal(response.status, 200);
      return (await response.json()).PlaybackPositionTicks;
    };
    assert.equal(await position(), ticks);
    // Keep diagnostic request outcomes, never the URL, headers, body or
    // login token. A finished Home request can race the first Library GET.
    const listings = [];
    function listResult(request, status) {
      const { pathname, searchParams } = new URL(request.url());
      if (request.method() === 'GET' && /\/Items$/.test(pathname) && searchParams.get('IncludeItemTypes') === (series ? 'Series' : 'Movie') &&
        searchParams.get('SortBy') === 'PremiereDate,SortName') listings.push(status);
    }
    page.on('response', response => listResult(response.request(), response.status()));
    page.on('requestfailed', request => listResult(request, 'failed'));
    await librarySettings(page, 1).waitFor();
    await control('Library').click();
    await control(series ? 'TV shows' : 'All movies').click();
    try {
      await libraryCard(page, series ?? movie.Name).click();
      if (series) {
        await page.locator('.season-grid').getByRole('button', { name: /Season 1/ }).click();
        await page.locator('.detail-episode .episode-link').filter({ hasText: movie.Name }).click();
      }
    }
    catch (error) {
      await setupScreen(page, step + '-library-interrupted', 'Locate the imported video', 'body');
      const retryOffered = await control('Retry').count() > 0;
      throw new Error('Unable to open the imported video. ' + JSON.stringify({ step, listings, retryOffered }), { cause: error });
    }
    const resume = control('Resume playback');
    const seconds = ticks / 10_000_000;
    const label = Math.floor(seconds / 60) + ':' + String(Math.floor(seconds) % 60).padStart(2, '0');
    assert.equal(await resume.innerText(), 'Resume at ' + label);
    if (inspectDetails) await inspectDetails(page, async route => {
      const response = await fetch(url + '/' + route, { headers });
      assert.ok(response.ok, 'Media read returned ' + response.status);
      return response;
    });
    if (!series) assert.ok(await resume.evaluate(button => {
      const controls = button.closest('.detail-controls');
      const primary = controls.querySelector('.detail-start').getBoundingClientRect();
      const secondary = controls.querySelector('.detail-icons').getBoundingClientRect();
      const options = controls.querySelector('.detail-options')?.getBoundingClientRect();
      return primary.bottom < secondary.top && secondary.height > 0 && (!options?.height || secondary.bottom < options.top);
    }), 'Restored movies separate playback from secondary actions and track choices');
    await setupScreen(page, step + '-progress', 'Resume restored media', '.detail-sheet[open] .detail-start');
    if (!play) return ticks;
    await resume.click();
    await page.waitForFunction(start => {
      const video = document.querySelector('.surface video');
      return video && !video.seeking && !video.paused && video.videoWidth > 0 && video.readyState >= 2 &&
        video.currentTime > start + 1 && video.currentTime < start + 10;
    }, seconds, { timeout: 30000 });
    await control('Pause').press('Enter');
    await control('Play').waitFor();
    const at = await page.locator('.surface video').evaluate(video => video.currentTime);
    if (caption) {
      // One external SRT on native video is a showing TextTrack. The DOM
      // subtitle scene takes over only when the viewer enables two tracks.
      try {
        await page.waitForFunction(text => {
          const video = document.querySelector('.surface video');
          const visible = Array.from(video.textTracks).filter(track => track.mode === 'showing');
          return visible.length === 1 && Array.from(visible[0].activeCues ?? []).some(cue =>
            cue.startTime <= video.currentTime && video.currentTime < cue.endTime && cue.text.trim() === text);
        }, caption);
      } catch (error) {
        await setupScreen(page, step + '-subtitle-interrupted', 'Check the restored subtitle', '.surface video');
        const tracks = await page.locator('.surface video').evaluate(video => Array.from(video.textTracks,
          track => ({ mode: track.mode, cues: track.cues?.length, active: track.activeCues?.length })));
        throw new Error('Subtitle missing at ' + at + 's with tracks ' + JSON.stringify(tracks), { cause: error });
      }
    }
    await setupScreen(page, step + '-playback', 'Play restored media', '.surface video');
    const [receipt] = await Promise.all([result('/Sessions/Playing/Stopped'), videoBack(page).click()]);
    assert.ok(receipt.ok());
    const report = receipt.request().postDataJSON();
    assert.equal(report.ItemId, movie.Id);
    if (caption) assert.ok(Number.isInteger(report.SubtitleStreamIndex) && report.SubtitleStreamIndex >= 0);
    assert.ok(report.PositionTicks > ticks && Math.abs(report.PositionTicks / 10_000_000 - at) < 1);
    assert.equal(await position(), report.PositionTicks);
    return report.PositionTicks;
  } finally { await page.close(); }
}
