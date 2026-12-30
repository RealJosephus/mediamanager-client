import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { localize } from '../../packages/plugins/localize.mjs';
import labels from '../../packages/plugins/media-browser-labels.mjs';
import access from '../../packages/plugins/access-labels.mjs';
import migration from '../../packages/plugins/source-mediamanager/migration-labels.mjs';

const revision = cwd => execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8' }).trim();

// Only capture explicitly selected steps of the disposable server. Keep the
// actual viewport, including the fold, rather than expanding scroll containers.
export async function setupScreen(page, step, adminTitle, surface) {
  const output = process.env.MM_SETUP_SCREENSHOTS;
  if (!output) return;
  const form = page.locator(surface ?? (adminTitle ? '.admin-panel' : '.connection-steps[aria-busy="false"]'));
  await form.waitFor();
  await page.evaluate(() => document.fonts.ready.then(() => undefined));
  assert.equal(await page.locator('input[type=password]').evaluateAll(inputs => inputs.some(input => input.value)), false);
  const locale = await page.locator('html').getAttribute('lang');
  const viewport = page.viewportSize();
  const file = step + '.png';
  await mkdir(output, { recursive: true });
  await page.screenshot({ path: join(output, file), animations: 'disabled', caret: 'hide' });
  // The setup and Emby suites run serially in separate Node processes.
  const manifest = join(output, 'screens.json');
  const previous = await readFile(manifest, 'utf8').then(JSON.parse, error => {
    if (error.code !== 'ENOENT') throw error;
  });
  const identity = { client: revision(process.cwd()), server: revision(process.env.MEDIAMANAGER_SERVER_ROOT),
    run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT };
  const screens = previous && Object.entries(identity).every(([key, value]) => previous[key] === value)
    ? previous.screens.filter(row => row.file !== file) : [];
  screens.push({ file, locale, viewport, title: adminTitle ?? await form.locator('h3').first().innerText() });
  await writeFile(manifest, JSON.stringify({ ...identity, screens }, null, 2) + '\n');
}

// Visit the unclaimed server before the live import. Looking around, backing
// out or opening a source must never provision a user or change the library.
export async function checkEmptySetup(browser, base) {
  const locale = 'zh-CN';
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
    for (const product of ['Jellyfin', 'Emby']) await button('Import from ' + product).waitFor();
    await setupScreen(page, 'first-run');
    await button('Set up a new server').click();
    await form.getByLabel(tr('Server name'), { exact: true }).fill('Studio');
    await setupScreen(page, 'server-settings');
    await button('Continue').click();
    await heading('Media libraries');
    await setupScreen(page, 'no-media-mounts');
    assert.equal(await button('Enter a folder path').count(), 0);
    await button('Set up libraries later').click();
    await heading('Review server setup');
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
