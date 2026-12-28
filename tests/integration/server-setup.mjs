import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { createPlayerServer } from '../../apps/web/serve.mjs';
import { localizeConnectionGuide, validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';

const manifest = JSON.parse(await readFile('packages/plugins/source-mediamanager/manifest.json', 'utf8'));
const guide = manifest.connectionGuide;

test('all guide translations cover the same offline instructions and command examples', () => {
  const parsed = validatePluginManifest(manifest);
  assert.ok(parsed.valid, JSON.stringify(parsed.errors));
  assert.deepEqual(guide.topics.map(topic => topic.id), ['create', 'from-jellyfin', 'from-emby', 'to-jellyfin', 'to-emby']);
  const original = localizeConnectionGuide(guide, 'en-US');
  for (const locale of Object.keys(manifest.localizedNames)) {
    const translated = localizeConnectionGuide(guide, locale);
    assert.notEqual(translated.title, original.title);
    for (const [i, topic] of translated.topics.entries()) {
      assert.notEqual(topic.title, original.topics[i].title);
      for (const [j, step] of topic.steps.entries()) {
        assert.notEqual(step.text, original.topics[i].steps[j].text);
        assert.equal(step.example, original.topics[i].steps[j].example);
      }
    }
  }
  assert.deepEqual(JSON.parse(guide.steps.map.example), { users: { sourceGUID: 'targetGUID' } });
  assert.match(guide.steps['import-em'].example, /--admin-password-env MM_NEW_PASSWORD$/);
  assert.match(guide.steps['export-em'].example, /--template .* --identity-map /);
});

test('production setup from the client survives a stopped database export and a second verified import', {
  timeout: 180000,
}, async t => {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const server = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { startProductionInstance } = await server('src/main.js');
  const { PostgresDatabase } = await server('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await server('tests/database/postgres-fixture.ts');
  const work = await realpath(await mkdtemp(join(tmpdir(), 'mm setup-')));
  const root = join(work, 'media'), movies = join(work, 'Movies'), storage = join(work, 'storage.json');
  const database = join(root, 'data/data/jellyfin.db'), returned = join(work, 'returned.db');
  const environment = { ...process.env, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES,
    MEDIAMANAGER_STORAGE: storage, MEDIAMANAGER_INSTANCE: root };
  delete environment.MEDIAMANAGER_TARGET;
  const schemas = [];
  t.after(async () => {
    for (const schema of schemas) {
      const owner = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES, schema });
      await dropPostgresTestDatabase(owner);
    }
    await rm(work, { recursive: true, force: true });
  });
  const storagePlan = JSON.parse(guide.steps.storage.example);
  await mkdir(movies);
  storagePlan.instances[0].config.root = movies;
  Object.assign(storagePlan.prefixes[0], { identityRoot: movies, style: 'posix', caseSensitive: true });
  await writeFile(storage, JSON.stringify(storagePlan), { flag: 'wx' });
  const schema = () => 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
  const first = schema(), second = schema();
  // Match examples against an allowlist, then run fixed npm tasks without a shell.
  function transfer(id, task, args, name) {
    const pg = ['--postgres-url-env', 'MEDIAMANAGER_POSTGRES', '--schema', 'media'];
    assert.equal(guide.steps[id].example, ['npm', 'run', task, '--', ...args, ...pg].join(' '));
    const paths = new Map([['D:/exchange/media', root], ['D:/exchange/returned.db', returned]]);
    const use = args.map(value => paths.get(value) ?? value);
    pg[3] = name;
    const result = JSON.parse(execFileSync('npm', ['--silent', 'run', task, '--', ...use, ...pg],
      { cwd, env: environment, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }));
    assert.equal(result.verified, true);
    assert.equal(result.schema, name);
    if (task === 'instance:prepare') {
      schemas.push(name);
      assert.equal(result.instancePath, root);
    }
    return result;
  }
  const seed = transfer('create', 'instance:prepare', ['--new', 'D:/exchange/media', '--port', '8096'], first);
  // Limit the ephemeral test listener to the runner, leaving all storage and setup state intact.
  const network = join(root, 'config/network.xml');
  const xml = await readFile(network, 'utf8');
  assert.match(xml, /<EnableRemoteAccess>false<\/EnableRemoteAccess>/);
  await writeFile(network, xml.replace('8096', '0').replace('</NetworkConfiguration>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>'));
  const web = await createPlayerServer();
  web.listen(0, '127.0.0.1');
  await once(web, 'listening');
  t.after(() => { web.closeAllConnections(); return new Promise(resolve => web.close(resolve)); });
  const player = 'http://127.0.0.1:' + web.address().port;
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const owner = 'Operator', password = randomUUID();
  let userId;
  async function visit(name, setup) {
    const runtime = await startProductionInstance({ environment: { ...environment, MEDIAMANAGER_POSTGRES_SCHEMA: name,
      MEDIAMANAGER_WEB_CLIENT_URL: setup ? player + '/#add-source' : undefined } });
    const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
    const errors = [], writes = [];
    page.on('pageerror', value => errors.push(value.name));
    page.on('request', request => {
      if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
    });
    page.setDefaultTimeout(15000);
    try {
      const base = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(row => row.scheme === 'http').port;
      await page.goto(base + (setup ? '/web/?unused=discard#ignore' : '/'));
      const url = await page.locator('#server').inputValue();
      assert.equal(url, base);
      assert.equal(await page.locator('main').getAttribute('data-state'), setup ? 'setup' : 'ready');
      const button = name => page.getByRole('button', { name, exact: true });
      const field = name => page.getByLabel(name, { exact: true });
      if (setup) {
        const probes = [];
        page.on('request', request => {
          const target = new URL(request.url());
          if (target.origin === base && target.pathname !== '/favicon.ico') probes.push(target.pathname);
        });
        await page.getByRole('link', { name: 'Open web client' }).click();
        await page.locator('.server-invitation').getByText(base, { exact: true }).waitFor();
        assert.equal(page.url(), player + '/');
        assert.equal(await page.evaluate(() => document.referrer), '');
        assert.equal(await page.locator('input[type=password]').count(), 0);
        assert.deepEqual(probes, []);
        await button('Check server').click();
      } else {
        await page.goto(player);
        await button('Media library').click();
        await field('Server URL').fill(url);
        await field('Server URL').press('Tab');
      }
      if (setup) {
        await button('Set up server').click();
        await field('Server name').fill('Studio');
        await button('Continue').click();
        const steps = page.locator('.connection-steps');
        await steps.getByRole('button', { name: /Action.*Set up administrator/ }).click();
        await page.getByRole('option', { name: 'Browse server folders' }).click();
        await button('Continue').click();
        await steps.getByText(movies, { exact: true }).waitFor();
        await button('Continue').click();
        await steps.getByText('Use this folder', { exact: true }).waitFor();
        await button('Continue').click();
        await field('Library name').fill('Archive');
        await button('Continue').click();
        await steps.getByRole('heading', { name: 'Media libraries' }).waitFor();
        await button('Continue').click();
        await steps.getByRole('heading', { name: 'Review server setup' }).waitFor();
        assert.ok((await steps.innerText()).includes(movies));
        assert.deepEqual(writes.filter(path => path.startsWith('/Startup/') || path.startsWith('/Library/')), []);
        await field('Username').fill(owner);
        await field('New password').fill(password);
        await field('Repeat new password').fill(password);
        await button('Continue').click();
        await steps.getByRole('heading', { name: 'Server setup complete' }).waitFor();
        await button('Done').click();
        assert.equal(await field('Server URL').inputValue(), url);
        assert.equal(await field('Password').inputValue(), '');
      } else {
        await page.locator('.server-name').getByText('Studio').waitFor();
        assert.equal(await button('Set up server').count(), 0);
      }
      await field('Username').fill(owner);
      await field('Password').fill(password);
      const [login] = await Promise.all([page.waitForResponse(response =>
        new URL(response.url()).pathname === '/Users/AuthenticateByName' && response.request().method() === 'POST'), button('Sign in').click()]);
      assert.equal(login.status(), 200);
      const session = await login.json();
      assert.equal(session.User.Policy.IsAdministrator, true);
      if (setup) userId = session.User.Id;
      else assert.equal(session.User.Id, userId);
      const folders = await fetch(url + '/Library/VirtualFolders', { headers: { Authorization: 'MediaBrowser Token="' + session.AccessToken + '"' } });
      assert.equal(folders.status, 200);
      assert.deepEqual((await folders.json()).find(row => row.Name === 'Archive')?.Locations, [movies]);
      assert.deepEqual(errors, []);
    } finally {
      t.diagnostic(JSON.stringify({ setup, writes, errors }));
      await page.close();
      await runtime.close();
    }
  }
  await visit(first, true);
  transfer('export-jf', 'db:export', ['--output', 'D:/exchange/returned.db'], first);
  await rename(database, join(work, 'offline-seed.db'));
  await copyFile(returned, database);
  const restored = transfer('import-jf', 'instance:prepare', ['--jellyfin', 'D:/exchange/media', '--paths', 'unchanged'], second);
  assert.equal(restored.serverId, seed.serverId);
  await visit(second, false);
});
