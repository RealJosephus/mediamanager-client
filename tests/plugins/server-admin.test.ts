import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, validateUiSchema, type SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource, restoreSource } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';

const address = 'https://library.example/subpath';
const id = 'a'.repeat(32);

test('Jellyfin key login stays management-only and preserves unrelated changes without probing custom storage', async () => {
  const paths: string[] = [];
  let configuration = { ServerName: 'Home', QuickConnectAvailable: true, Other: { version: 1 } };
  const context: SourcePluginConnectContext = {
    deviceId: 'desk', appVersion: '1.0.0', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-jellyfin', 'admin'),
    async fetch(input, init) {
      assert.match(new Headers(init?.headers).get('Authorization') ?? '', /Token="admin-key"/);
      const url = new URL(String(input));
      assert.equal(url.origin, new URL(address).origin);
      paths.push(url.pathname);
      switch (url.pathname) {
        case '/subpath/Auth/Keys': return Response.json({ Items: [], TotalRecordCount: 0 });
        case '/subpath/System/Info/Public': return Response.json({ Id: 'home' });
        case '/subpath/System/Configuration':
          if (init?.method !== 'POST') return Response.json(configuration);
          configuration = JSON.parse(String(init.body));
          return new Response(null, { status: 204 });
        case '/subpath/Backup': return new Response(null, { status: 404 });
        default: throw new Error('Unrequested endpoint');
      }
    },
  };
  const first = await connectSource({ address, loginMethod: 'api-key', apiKey: 'admin-key' }, context);
  assert.equal(first.playable, false);
  const restored = await restoreSource(context);
  assert.equal(restored.accountKind, 'admin-api-key');
  assert.equal(restored.serverId, 'home');
  assert.deepEqual(paths, ['/subpath/Auth/Keys', '/subpath/System/Info/Public']);
  const view = await restored.loadAdminState!();
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(view.schema.sections.map(section => section.id), ['configuration']);
  assert.ok(view.pages?.some(page => page.value === 'plugins'));
  configuration.Other.version++;
  const saved = await restored.saveAdminState!({ ServerName: 'Family' }, view.baselineSnapshot);
  assert.equal(saved.values.ServerName, 'Family');
  assert.equal(configuration.Other.version, 2);
  await assert.rejects(restored.saveAdminState!({ ServerName: 'Race' }, view.baselineSnapshot), /configuration-changed/);
  await assert.rejects(restored.saveAdminState!({ 'streamDelivery./': [] }, saved.baselineSnapshot), /forbidden/);
  assert.equal(paths.some(path => path.includes('/Storage/')), false);
});

test('Emby shared forms require a current administrator, the current revision and a directory granted on that page', async () => {
  let authorized = true;
  const stored = { CachePath: '', ServerName: 'Library', Other: 7 };
  let writes = 0;
  const session = embyAdmin(async (path, options) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: authorized } });
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/data', Name: 'Data' }]);
    if (path === 'System/Configuration') {
      if (options?.method === 'POST') {
        Object.assign(stored, JSON.parse(String(options.body)));
        writes++;
      }
      return Response.json(stored);
    }
    throw new Error('Unexpected request');
  }, id, 'server', 'en-US', address + '/emby/');
  const view = await session.loadAdminState('server');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  await assert.rejects(session.saveAdminState({ CachePath: '/private' }, view.baselineSnapshot), /forbidden/);
  const [drive] = await session.browseAdminDirectory(view.baselineSnapshot, 'CachePath');
  const saved = await session.saveAdminState({ CachePath: drive!.value }, view.baselineSnapshot);
  assert.deepEqual(stored, { CachePath: '/data', ServerName: 'Library', Other: 7 });
  await assert.rejects(session.saveAdminState({ ServerName: 'Old' }, view.baselineSnapshot), /configuration-changed/);
  authorized = false;
  await assert.rejects(session.saveAdminState({ ServerName: 'New' }, saved.baselineSnapshot), /forbidden/);
  assert.equal(writes, 1);
});

test('plugin actions bind to the installed version, its latest status and the uninstall grant', async () => {
  const rows = [
    { Id: id, Name: 'Extensions', Version: '2.0.0.0', CanUninstall: false, Status: 'Active' },
    { Id: id, Name: 'Extensions', Version: '1.0.0.0', CanUninstall: true, Status: 'Superseded' },
  ];
  const writes: string[] = [];
  const admin = adminOperations(async (path, init) => {
    if (path === 'Plugins') return Response.json(rows);
    writes.push(init?.method + ' ' + path);
    return new Response(null, { status: 204 });
  }, address);
  const menu = await admin.loadAdminState('plugins');
  assert.equal(menu.pages?.filter(row => row.value === 'plugin:' + id).length, 1);
  const view = await admin.loadAdminState('installed');
  assert.ok(validateUiSchema(view.schema).valid);
  const act = (verb: string) => admin.performAdminAction('plugin:' + verb, {}, view.baselineSnapshot);
  await assert.rejects(act('Uninstall:0'), /forbidden/);
  await assert.rejects(act('Disable:1'), /forbidden/);
  rows[0]!.Status = 'Disabled';
  await assert.rejects(act('Disable:0'), /configuration-changed/);
  rows[0]!.Status = 'Active';
  rows.reverse();
  await act('Disable:0');
  await act('Uninstall:1');
  rows[0]!.CanUninstall = false;
  await assert.rejects(act('Uninstall:1'), /configuration-changed/);
  assert.deepEqual(writes, ['POST Plugins/' + id + '/2.0.0.0/Disable', 'DELETE Plugins/' + id + '/1.0.0.0']);
});

test('a selected plugin release cannot change its checksum or silently cross repositories', async () => {
  const release = { version: '1.2.3', checksum: 'a', sourceUrl: 'https://downloads.example/test.zip',
    repositoryUrl: 'https://repository.example/index.json?flavor=stable&v=1', repositoryName: 'Stable' };
  const pkg = { name: 'Plugin & Tools', guid: id, owner: 'Example', versions: [release] };
  const calls: string[] = [];
  const request = async (path: string) => {
    if (path === 'Packages') return Response.json([pkg]);
    calls.push(path);
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address);
  const page = 'package:' + id;
  const view = await admin.loadAdminState(page);
  assert.ok(validateUiSchema(view.schema).valid);
  const apply = () => admin.performAdminAction('install:0', {}, view.baselineSnapshot);
  release.checksum = 'b';
  await assert.rejects(apply(), /configuration-changed/);
  release.checksum = 'a';
  pkg.versions.push({ ...release, repositoryUrl: 'https://alternative.example/index.json' });
  await assert.rejects(apply(), /configuration-changed/);
  const ambiguous = await admin.loadAdminState(page);
  assert.ok(!ambiguous.schema.sections.some(section => section.fields.some(field => field.kind === 'danger-action')));
  const pinned = adminOperations(request, address, { packages: { pinRepository: true } });
  const selected = await pinned.loadAdminState(page);
  pkg.versions.reverse();
  await pinned.performAdminAction('install:0', {}, selected.baselineSnapshot);
  assert.deepEqual(calls, ['Packages/Installed/Plugin%20%26%20Tools?' + new URLSearchParams({
    assemblyGuid: id, version: release.version, repositoryUrl: release.repositoryUrl,
  })]);
});

test('repository edits preserve server fields and never overwrite a newer list or post a local path to a remote-only host', async () => {
  let rows = [{ Name: 'Original', Url: 'https://one.example/index.json', Enabled: true, Extension: 42 }];
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'Repositories');
    if (init?.method === 'POST') {
      writes++;
      rows = JSON.parse(String(init.body));
    }
    return Response.json(rows);
  }, address);
  const view = await session.loadAdminState('repositories');
  assert.ok(validateUiSchema(view.schema).valid);
  for (const newUrl of ['file:///private', 'https://user:password@one.example/', rows[0]!.Url]) {
    await assert.rejects(session.performAdminAction('repository:add', {
      newName: 'Extra', newEnabled: true, newUrl,
    }, view.baselineSnapshot), /invalid-setting/);
  }
  await session.performAdminAction('repository:update:0', { 'name:0': 'Renamed', 'enabled:0': false }, view.baselineSnapshot);
  await assert.rejects(session.performAdminAction('repository:remove:0', {}, view.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 1);
  assert.deepEqual(rows, [{ Name: 'Renamed', Url: 'https://one.example/index.json', Enabled: false, Extension: 42 }]);
});
