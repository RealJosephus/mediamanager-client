import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, validateUiSchema, type SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource, restoreSource } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';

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
