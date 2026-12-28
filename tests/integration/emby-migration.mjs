import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { createMemoryBackend, createScopedStorage, defaultValuesForSchema, pluginInputValues,
  validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { beginConnectionFlow } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { migrationServer } from './migration-server.mjs';

const image = 'emby/embyserver:latest';
function docker(...args) {
  return execFileSync('docker', args, { timeout: 120000, encoding: 'utf8' }).trim();
}
async function withEmby(folder, run) {
  const name = 'exchange-' + randomUUID();
  docker('run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::8096', '--mount', 'type=bind,source=' + folder + ',target=/config',
    '--env', 'UID=' + process.getuid(), '--env', 'GID=' + process.getgid(), image);
  try {
    const root = 'http://' + docker('port', name, '8096/tcp') + '/emby/';
    let token;
    const client = 'MediaBrowser Client="Migration", Device="CI", DeviceId="' + name + '", Version="1"';
    async function request(route, body) {
      const headers = { 'X-Emby-Authorization': client + (token ? ', Token="' + token + '"' : '') };
      if (token) headers['X-Emby-Token'] = token;
      if (body) headers['Content-Type'] = 'application/json';
      const response = await fetch(root + route, { headers, signal: AbortSignal.timeout(10000),
        method: body === undefined ? 'GET' : 'POST', body: JSON.stringify(body) });
      assert.ok(response.ok, route + ' returned ' + response.status);
      if (route === 'Users/AuthenticateByName') {
        const result = await response.json();
        token = result.AccessToken;
        assert.ok(token);
        return result.User;
      }
      return response;
    }
    for (let attempt = 0; attempt < 90; attempt++) {
      const info = await request('System/Info/Public').catch(() => undefined);
      if (info) return await run(request, await info.json());
      await sleep(500);
    }
    assert.fail('Emby did not open the isolated volume.');
  } finally { docker('stop', '--time', '60', name); }
}

test('the selected server imports stopped Emby data and returns it to a new official container', {
  timeout: 300000,
}, async t => {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const read = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { runEmby } = await read('tools/database/emby.ts');
  const { prepareInstance } = await read('tools/database/prepare-instance.ts');
  const { startProductionInstance } = await read('src/main.js');
  const { PostgresDatabase } = await read('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await read('tests/database/postgres-fixture.ts');
  const { fileHash } = await read('src/migration/emby/files.js');
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'mm-emby-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const original = join(workspace, 'native'), media = join(workspace, 'media'), returned = join(workspace, 'returned');
  await mkdir(original);
  const name = 'Owner', oldPassword = randomUUID(), newPassword = randomUUID(), readerPassword = randomUUID();
  const serverSettings = { ServerName: 'Cinema & TV', UICulture: 'de-DE',
    PreferredMetadataLanguage: 'it', MetadataCountryCode: 'IT' };
  function checkServerSettings(config) {
    for (const [key, value] of Object.entries(serverSettings)) assert.equal(config[key], value, key);
  }
  const choices = { AudioLanguagePreference: 'fr', SubtitleLanguagePreference: 'ja', SubtitleMode: 'Smart',
    PlayDefaultAudioTrack: false, RememberSubtitleSelections: false, EnableNextEpisodeAutoPlay: false };
  function checkPlayback(user) {
    for (const [key, value] of Object.entries(choices)) assert.equal(user.Configuration[key], value, key);
  }
  let originalId, account, readerId;
  await withEmby(original, async (request, info) => {
    originalId = info.Id;
    assert.ok(originalId);
    await request('Startup/User');
    await request('Startup/User', { Name: name, Password: oldPassword });
    await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    await request('Startup/Configuration', { UICulture: serverSettings.UICulture });
    await request('Startup/Complete', {});
    account = await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    assert.ok(account.Policy.IsAdministrator);
    // Startup settings cover only a subset of the full dashboard settings.
    // Read back the source before stopping it so we compare persisted values.
    const config = await (await request('System/Configuration')).json();
    await request('System/Configuration', { ...config, ...serverSettings });
    checkServerSettings(await (await request('System/Configuration')).json());
    const reader = await (await request('Users/New', { Name: 'Reader' })).json();
    readerId = reader.Id;
    await request('Users/' + reader.Id + '/Password', { NewPw: readerPassword });
    const signedIn = await request('Users/AuthenticateByName', { Username: 'Reader', Pw: readerPassword });
    assert.equal(signedIn.Id, reader.Id);
    assert.equal(signedIn.Policy.IsAdministrator, false);
    await request('Users/' + readerId + '/Configuration', { ...signedIn.Configuration, ...choices });
    checkPlayback(await (await request('Users/' + readerId)).json());
  });
  const sourceHashes = () => Promise.all(['library.db', 'users.db'].map(db => fileHash(join(original, 'data', db))));
  const initial = await sourceHashes();
  const environment = { ...process.env, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES,
    MEDIAMANAGER_INSTANCE: media };
  async function perform(direction, folder) {
    const inbound = direction === 'from-emby';
    const selected = { ...environment, MEDIAMANAGER_MIGRATION_WORKSPACE: workspace,
      MEDIAMANAGER_MIGRATION_EMBY: original };
    if (inbound) {
      selected.MEDIAMANAGER_INSTANCE = join(workspace, 'setup');
      selected.MEDIAMANAGER_POSTGRES_SCHEMA = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
      await prepareInstance(['--new', selected.MEDIAMANAGER_INSTANCE, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES',
        '--schema', selected.MEDIAMANAGER_POSTGRES_SCHEMA], selected);
      t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: selected.MEDIAMANAGER_POSTGRES,
        schema: selected.MEDIAMANAGER_POSTGRES_SCHEMA })));
    }
    const server = await migrationServer(t, selected, inbound ? workspace : undefined);
    const deviceId = randomUUID();
    async function performRequest(path, body) {
      const result = await fetch(server.base + '/' + path, { method: body ? 'POST' : 'GET', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="CI", Device="Mobile", DeviceId="' + deviceId + '", Version="1"' },
        body: JSON.stringify(body) });
      assert.ok(result.ok, path + ' ' + result.status);
      return result;
    }
    let flow;
    try {
      const login = !inbound && await (await performRequest('Users/AuthenticateByName', { Username: name, Pw: newPassword })).json();
      const storage = createScopedStorage(createMemoryBackend(), 'source-mediamanager', randomUUID());
      if (login) await storage.set('session', JSON.stringify({ address: server.base, login }));
      flow = await beginConnectionFlow({ address: server.base, ...!inbound && { guideTopic: direction },
        async fetch(url, init) {
          if (inbound && init?.method === 'POST')
            assert.ok(!['/Startup/Configuration', '/Startup/RemoteAccess'].includes(new URL(url).pathname));
          const response = await fetch(url, init);
          if (inbound && new URL(url).pathname === '/System/Migrations' && JSON.parse(init.body).action === 'execute') {
            const body = JSON.parse(init.body);
            assert.equal(body.keepOwner, true);
            assert.ok(!('password' in body) && !('repeat' in body));
          }
          if (inbound && new URL(url).pathname === '/System/Migrations' && JSON.parse(init.body).action === 'review') {
            const { plan } = await response.clone().json();
            if (plan) {
              assert.deepEqual(plan.embyAccounts.map(a => a.name), [name]);
              environment.MEDIAMANAGER_POSTGRES_SCHEMA = plan.schema;
            }
          }
          return response;
        },
        deviceId, appVersion: '1.0', locale: 'en-US', storage });
      let page = flow.page;
      async function submit(input) {
        assert.ok(page.submitLabel);
        if (page.schema) assert.ok(validateUiSchema(page.schema).valid, 'Invalid ' + page.title + ' schema');
        const values = page.schema ? pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...input }) : {};
        page = await flow.submit(values, AbortSignal.timeout(40000));
        const serialized = JSON.stringify(page);
        for (const secret of [newPassword, oldPassword, readerPassword, login?.AccessToken, environment.MEDIAMANAGER_POSTGRES])
          if (secret) assert.ok(!serialized.includes(secret));
      }
      if (inbound) {
        assert.equal(page.title, 'Set up server');
        await submit({ initialLibrary: 'empty', ServerName: 'Draft server', network: true, remote: true });
        await submit({ action: 'manual' });
        await submit({ libraryName: 'Unsubmitted folder', libraryPath: '/private/draft', action: 'add' });
        assert.match(page.description, /Unsubmitted folder/);
        await submit({ action: 'settings' });
        const draft = defaultValuesForSchema(page.schema);
        assert.deepEqual(pluginInputValues(page.schema, { ...draft, initialLibrary: direction }), { initialLibrary: direction });
        await submit({ initialLibrary: direction });
        assert.match(page.description, /Import skips your unsaved folders/);
        assert.doesNotMatch(page.description, /Draft server|Allow remote access/);
        await submit({ action: 'back' });
        assert.equal(defaultValuesForSchema(page.schema).ServerName, 'Draft server');
        await submit({ initialLibrary: 'empty' });
        assert.match(page.description, /Unsubmitted folder/);
        await submit({ action: 'settings' });
        await submit({ initialLibrary: direction });
        assert.equal(page.title, 'Review server setup');
        assert.deepEqual(page.progress, { labels: ['Server settings', 'Set up administrator'], current: 1 });
        await submit({ username: name, password: newPassword, confirm: randomUUID() });
        assert.equal(defaultValuesForSchema(page.schema).username, name);
        assert.equal(defaultValuesForSchema(page.schema).password, '');
        await submit({ password: newPassword, confirm: newPassword });
        assert.equal(page.title, 'Deployment');
        assert.equal(await storage.get('session'), null);
      }
      await submit({ source: inbound ? 'docker' : 'host', target: inbound ? 'host' : 'docker' });
      assert.equal(page.schema.sections[0].fields.some(f => f.id === 'stopped'), inbound);
      await submit({ name: folder, ...inbound && { stopped: true } });
      if (page.title === 'Media folders') await submit({});
      assert.equal(page.title, 'Review migration', page.description);
      if (inbound) {
        const fields = page.schema.sections[0].fields;
        const retain = fields.find(f => f.id === 'ownerLogin');
        assert.equal(retain.defaultValue, 'current');
        assert.ok(retain.options.find(o => o.value === 'current').label.includes(name));
        assert.ok(retain.options.some(o => o.label.includes(name) && o.label.includes('original Emby password')));
        assert.ok(!fields.some(field => field.id === 'owner'));
        for (const id of ['password', 'repeat'])
          assert.deepEqual(fields.find(f => f.id === id).visibleWhen, { fieldId: 'ownerLogin', equals: 'new' });
      }
      await submit({ confirm: true });
      for (let attempt = 0; attempt < 240 && page.title === 'Migration in progress'; attempt++) {
        await sleep(250);
        await submit({});
      }
      assert.ok(page.description.includes(join(workspace, folder)), page.description);
      const report = JSON.parse(await readFile(join(workspace, folder, '.mediamanager-exchange/report.json'), 'utf8'));
      for (const [status, count] of Object.entries(report.issueCounts))
        assert.equal(count, report.issues.filter(row => row.status === status).length);
      if (inbound) {
        assert.equal(report.loginReviews, 0, page.description);
        assert.equal(page.title, 'Verification complete', page.description);
        assert.doesNotMatch(page.description, /Set passwords/);
        await submit({ switchServer: false });
        assert.match(page.description, /current server is unchanged/);
        assert.equal(JSON.parse(await readFile(join(workspace, 'current.json'), 'utf8')).instancePath,
          selected.MEDIAMANAGER_INSTANCE);
      }
      const fields = new Set(['type', 'system root', 'ParentId', 'identity', 'Data', 'Images', 'ProviderIds',
        'LockedFields', 'user/key', 'PhysicalFolders', 'Chapters3.MarkerType', 'Chapters3.MarkerMetadata']);
      const categories = [...new Set(report.issues.map(issue => fields.has(issue.field) ? issue.field : 'other'))];
      t.diagnostic(JSON.stringify({ direction, categories, records: report.sourceRecords, changes: report.changes,
        issueCounts: report.issueCounts, loginReviews: report.loginReviews }));
      if (!inbound) {
        assert.equal(report.issues.length, 0, 'An empty media library must return without manual steps.');
        assert.equal(page.title, 'Verification complete', page.description);
        assert.match(page.description, /keep their Emby passwords and access rules/);
      }
    } finally {
      await flow?.dispose?.();
      await server.close();
    }
  }
  await perform('from-emby', 'media');
  const schema = environment.MEDIAMANAGER_POSTGRES_SCHEMA;
  assert.match(schema, /^media_[a-f0-9]{32}$/);
  t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES, schema })));
  async function startIsolated(selected) {
    const network = join(selected.MEDIAMANAGER_INSTANCE, 'config/network.xml');
    let xml = (await readFile(network, 'utf8')).replace(/<InternalHttpPort>\d+<\/InternalHttpPort>/, '<InternalHttpPort>0</InternalHttpPort>');
    if (!xml.includes('<LocalNetworkAddresses>')) xml = xml.replace('</NetworkConfiguration>',
      '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>');
    await writeFile(network, xml);
    return startProductionInstance({ environment: selected });
  }
  const server = await startIsolated(environment);
  try {
    const url = 'http://127.0.0.1:' + server.networkHost.listeners.find(listener => listener.scheme === 'http').port;
    const login = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1"' },
      body: JSON.stringify({ Username: name, Pw: newPassword }) });
    assert.equal(login.status, 200);
    const auth = await login.json();
    assert.ok(auth.User.Policy.IsAdministrator);
    for (const key of ['EnableAudioPlaybackTranscoding', 'EnableVideoPlaybackTranscoding', 'EnablePlaybackRemuxing'])
      assert.equal(auth.User.Policy[key], account.Policy[key], key);
    const config = await fetch(url + '/Startup/Configuration', { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1", Token="' + auth.AccessToken + '"' } });
    assert.deepEqual(await config.json(), serverSettings);
    const accounts = await fetch(url + '/Users', { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1", Token="' + auth.AccessToken + '"' } });
    assert.equal(accounts.status, 200);
    const reader = (await accounts.json()).find(user => user.Name === 'Reader');
    assert.equal(reader.Policy.IsDisabled, false);
    assert.equal(reader.Policy.IsAdministrator, false);
    const userLogin = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="reader", Version="1"' },
      body: JSON.stringify({ Username: 'Reader', Pw: readerPassword }) });
    assert.equal(userLogin.status, 200);
    const readerSession = await userLogin.json();
    assert.equal(readerSession.User.Id, reader.Id);
    assert.equal(readerSession.User.Policy.IsAdministrator, false);
    checkPlayback(readerSession.User);
  } finally { await server.close(); }
  await perform('to-emby', 'returned');
  await withEmby(returned, async (request, info) => {
    assert.equal(info.Id, originalId);
    const user = await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    checkServerSettings(await (await request('System/Configuration')).json());
    assert.equal(user.Id, account.Id);
    assert.equal(user.Policy.IsAdministrator, true);
    assert.ok((await (await request('Users')).json()).some(row => row.Name === 'Reader' && !row.Policy.IsAdministrator));
    const reader = await request('Users/AuthenticateByName', { Username: 'Reader', Pw: readerPassword });
    assert.equal(reader.Id, readerId);
    assert.equal(reader.Policy.IsAdministrator, false);
    checkPlayback(reader);
  });
  // First import can use Emby's original local login. A later return to
  // MediaManager uses the previous MediaManager password and server ID.
  for (const [source, folder, credential] of [[original, 'direct', oldPassword], [returned, 'again', newPassword]]) {
    const cli = { ...environment, MEDIAMANAGER_INSTANCE: join(workspace, folder),
      MEDIAMANAGER_POSTGRES_SCHEMA: 'direct_' + randomUUID().replaceAll('-', '').slice(0, 20) };
    const accounts = await runEmby('inspect', ['--source', source, '--accounts', 'list'], cli);
    assert.equal(!!accounts.restoredServerId, source === returned);
    const direct = await runEmby('import', ['--source', source, '--output', cli.MEDIAMANAGER_INSTANCE,
      '--schema', cli.MEDIAMANAGER_POSTGRES_SCHEMA, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES',
      ...accounts.restoredServerId ? [] : ['--admin-user', name]], cli);
    t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: cli.MEDIAMANAGER_POSTGRES,
      schema: cli.MEDIAMANAGER_POSTGRES_SCHEMA })));
    assert.equal(direct.loginReviews, 0);
    const fromCli = await startIsolated(cli);
    try {
      const url = 'http://127.0.0.1:' + fromCli.networkHost.listeners.find(listener => listener.scheme === 'http').port;
      const login = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="direct", Version="1"' },
        body: JSON.stringify({ Username: name, Pw: credential }) });
      assert.equal(login.status, 200);
      const { User } = await login.json();
      assert.equal(User.Id, account.Id);
      assert.equal(User.Policy.IsAdministrator, true);
      if (source === returned) assert.equal(User.ServerId, accounts.restoredServerId);
    } finally { await fromCli.close(); }
  }
  assert.deepEqual(await sourceHashes(), initial);
});
