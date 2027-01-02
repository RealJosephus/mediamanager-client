import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { librarySettings } from '../browser/library-controls.mjs';
import { migrationServer } from '../integration/migration-server.mjs';
import { adb } from './android-launcher.mjs';

const output = resolve('.test-output/android-setup');

// Open the server in the actual Android Chrome activity. The installed playback
// fixture can have its own renderer and service worker on another loopback port.
async function openServer(browserPort, base) {
  await adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', base + '/', 'com.android.chrome');
  const endpoint = 'http://127.0.0.1:' + browserPort;
  const end = Date.now() + 40000;
  while (Date.now() < end) {
    const targets = await fetch(endpoint + '/json/list', { signal: AbortSignal.timeout(2000) })
      .then(response => response.json()).catch(() => []);
    if (Array.isArray(targets) && targets.some(tab => tab.type === 'page' && tab.url.startsWith(base + '/'))) {
      const browser = await chromium.connectOverCDP(endpoint);
      const page = browser.contexts().flatMap(context => context.pages()).find(item => item.url().startsWith(base + '/'));
      if (page) return { browser, page };
      await browser.close();
    }
    await sleep(250);
  }
  assert.fail('Android Chrome did not open the production server');
}

async function editWithKeyboard(page, touch, field, label, value, observations) {
  await field.waitFor();
  await field.scrollIntoViewIfNeeded();
  const before = await field.evaluate(input => {
    const { left, top, width, height } = input.getBoundingClientRect();
    const x = left + width / 2, y = top + height / 2;
    return { x, y, height: visualViewport.height, exposed: document.elementFromPoint(x, y) === input };
  });
  assert.ok(before.exposed, label + ' must be tappable before editing');
  // A DOM focus or fill alone does not bring up the Android input method.
  await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: before.x, y: before.y }] });
  await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await page.waitForFunction(height => visualViewport.height < height - 90, before.height, { timeout: 10000 });
  await page.waitForFunction(input => {
    if (document.activeElement !== input) return false;
    const rect = input.getBoundingClientRect();
    return rect.top >= visualViewport.offsetTop - 1 &&
      rect.bottom <= visualViewport.offsetTop + visualViewport.height + 1 &&
      [rect.top + 2, rect.bottom - 2].every(y => document.elementFromPoint(rect.x + rect.width / 2, y) === input);
  }, await field.elementHandle());
  const state = await field.evaluate(input => {
    const bounds = input.getBoundingClientRect();
    return { focused: document.activeElement === input, fullHeight: innerHeight, height: visualViewport.height,
      offset: visualViewport.offsetTop, top: bounds.top, bottom: bounds.bottom, scale: visualViewport.scale };
  });
  assert.ok(state.focused, label + ' lost focus while showing the keyboard');
  assert.ok(state.top >= state.offset - 1 && state.bottom <= state.height + state.offset + 1,
    label + ' was obscured by the keyboard');
  observations.push({ label, before: before.height, ...state });
  await page.screenshot({ path: join(output, label + '.png'), mask: [page.locator('input[type=password]')] });
  await field.fill(value);
  // A hardware Back must dismiss the keyboard without leaving this form.
  await adb('shell', 'input', 'keyevent', 'KEYCODE_BACK');
  await page.waitForFunction(height => visualViewport.height >= height - 60, before.height);
  assert.ok(await field.evaluate(input => document.activeElement === input));
  assert.ok(await field.inputValue() === value, label + ' lost its draft after Back');
}

test('Android Chrome sets up a real server and signs in after recovery and a cold restart', { timeout: 210000 }, async t => {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const server = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { prepareInstance } = await server('tools/database/prepare-instance.ts');
  const { PostgresDatabase } = await server('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await server('tests/database/postgres-fixture.ts');
  const root = await realpath(await mkdtemp(join(tmpdir(), 'mm-phone-')));
  const instance = join(root, 'instance'), schema = 'phone_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const env = { ...process.env, MEDIAMANAGER_INSTANCE: instance, MEDIAMANAGER_POSTGRES_SCHEMA: schema,
    MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES };
  const observations = [], requests = [], errors = [];
  await mkdir(output, { recursive: true });
  const oldKeyboard = await adb('shell', 'settings', 'get', 'secure', 'show_ime_with_hard_keyboard');
  let running, browser, page, port, forward, prepared;
  t.after(async () => {
    if (page && !page.isClosed()) await page.screenshot({ path: join(output, 'last.png'),
      mask: [page.locator('input[type=password]')] }).catch(() => undefined);
    await writeFile(join(output, 'observations.json'), JSON.stringify({ chrome: browser?.version(),
      server: running?.info.Version, observations, requests, errors }, null, 2));
  });
  t.after(() => browser?.close());
  t.after(() => forward && adb('forward', '--remove', 'tcp:' + forward));
  t.after(() => port && adb('reverse', '--remove', 'tcp:' + port));
  t.after(() => oldKeyboard === 'null' ? adb('shell', 'settings', 'delete', 'secure', 'show_ime_with_hard_keyboard')
    : adb('shell', 'settings', 'put', 'secure', 'show_ime_with_hard_keyboard', oldKeyboard));
  t.after(async () => {
    await running?.close();
    if (prepared) await dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: env.MEDIAMANAGER_POSTGRES, schema }));
    await rm(root, { force: true, recursive: true });
  });
  await prepareInstance(['--new', instance, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', schema], env);
  prepared = true;
  running = await migrationServer(t, env);
  const { base } = running;
  assert.equal(running.info.StartupWizardCompleted, false);
  port = new URL(base).port;
  await adb('reverse', 'tcp:' + port, 'tcp:' + port);
  forward = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote');
  await adb('shell', 'settings', 'put', 'secure', 'show_ime_with_hard_keyboard', '1');
  ({ browser, page } = await openServer(forward, base));
  page.setDefaultTimeout(20000);
  await page.bringToFront();
  const touch = await page.context().newCDPSession(page);
  assert.ok(await page.evaluate(() => navigator.maxTouchPoints > 0 && navigator.userAgent.includes('Android')));
  page.on('pageerror', error => errors.push(error.name));
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.origin === base && request.method() === 'POST' && /^\/(Startup|Users)\//.test(url.pathname))
      requests.push({ path: url.pathname, signed: /Token="/i.test(request.headers().authorization ?? '') });
  });
  const steps = page.locator('.connection-steps');
  const button = name => steps.getByRole('button', { name, exact: true });
  const control = name => page.getByRole('button', { name, exact: true });
  const field = name => steps.getByLabel(name, { exact: true });
  const password = randomUUID();
  const endpoint = steps.locator('.connection-target bdi').last();
  async function checkEndpoint() {
    await endpoint.waitFor();
    assert.equal(new URL(await endpoint.innerText()).origin, base);
    assert.ok(await endpoint.evaluate(node => node.scrollWidth <= node.clientWidth + 1));
  }
  await button('Set up a new server').waitFor();
  await checkEndpoint();
  await button('Set up a new server').click();
  await button('Continue').click();
  await button('Set up libraries later').click();
  // Filling a previous field can already open the keyboard on Chrome.
  // Exercise each tap and Back from the unobstructed viewport.
  await editWithKeyboard(page, touch, field('Username'), 'setup-username', 'Owner', observations);
  await editWithKeyboard(page, touch, field('New password'), 'setup-password', password, observations);
  await editWithKeyboard(page, touch, field('Repeat new password'), 'setup-keyboard', password, observations);
  await button('Create administrator and finish').click();
  await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
  for (const path of ['/Startup/User', '/Startup/Configuration', '/Startup/Complete'])
    assert.equal(requests.filter(row => row.path === path).length, 1, path);
  await button('Done').click();

  const unlock = control('Set up or recover access');
  await unlock.click();
  await steps.getByRole('heading', { name: 'Account recovery' }).waitFor();
  await checkEndpoint();
  await editWithKeyboard(page, touch, field('Username'), 'recovery-username', 'Owner', observations);
  await button('Continue').click();
  const code = field('Recovery code');
  await code.waitFor();
  assert.equal(await code.getAttribute('type'), 'password');
  const files = (await readdir(instance, { recursive: true }))
    .filter(name => /^passwordreset[-a-f0-9]+\.json$/i.test(basename(name)));
  assert.equal(files.length, 1);
  const filename = join(instance, files[0]);
  const reset = JSON.parse(await readFile(filename, 'utf8'));
  assert.ok(reset.UserName === 'Owner' && reset.PinFile === filename && typeof reset.Pin === 'string' && reset.Pin.length > 0);
  assert.ok((await steps.innerText()).includes(filename));
  await editWithKeyboard(page, touch, code, 'recovery-keyboard', 'invalid', observations);
  await button('Reset password').click();
  await steps.getByText(/rejected or expired/).waitFor();
  assert.equal((await code.inputValue()).length, 0);
  await checkEndpoint();
  await code.fill(reset.Pin);
  await button('Reset password').click();
  await steps.getByRole('heading', { name: 'Password reset' }).waitFor();
  assert.ok(!(await steps.innerText()).includes(reset.Pin));
  await assert.rejects(readFile(filename), { code: 'ENOENT' });
  assert.deepEqual(requests.filter(row => row.path.startsWith('/Users/ForgotPassword')), [
    { path: '/Users/ForgotPassword', signed: false },
    { path: '/Users/ForgotPassword/Pin', signed: false },
    { path: '/Users/ForgotPassword/Pin', signed: false },
  ]);
  await button('Done').click();
  const loginPassword = page.getByLabel('Password', { exact: true });
  assert.equal((await loginPassword.inputValue()).length, 0);
  await page.goto('about:blank');
  const serverId = running.info.Id;
  await running.close();
  running = undefined;
  running = await migrationServer(t, env, undefined, Number(port));
  assert.equal(running.info.Id, serverId);
  assert.equal(running.info.StartupWizardCompleted, true);
  await page.goto(base);
  await page.getByLabel('Username', { exact: true }).fill('Owner');
  assert.equal((await loginPassword.inputValue()).length, 0);
  await loginPassword.fill(reset.Pin);
  const [login] = await Promise.all([
    page.waitForResponse(response => response.url() === base + '/Users/AuthenticateByName' && response.request().method() === 'POST'),
    control('Sign in').click(),
  ]);
  assert.equal(login.status(), 200);
  await librarySettings(page, 1).waitFor();
  assert.equal(requests.filter(row => row.path === '/Users/AuthenticateByName').length, 1);
  assert.deepEqual(errors, []);
  t.diagnostic('Android Chrome ' + browser.version() + ', server ' + running.info.Version + ', ' + JSON.stringify(observations));
});
