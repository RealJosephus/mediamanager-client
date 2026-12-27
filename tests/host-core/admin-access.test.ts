import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import type { SourceAdminState, SourcePlugin, SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { libraryDatabase } from '../sqlite/library-database.ts';

async function fixture(t: test.TestContext, mode: 'key' | 'user' | 'item' = 'user') {
  const db = await libraryDatabase(t);
  const mediaStore = new ClientMediaStore(db), other = new ClientMediaStore(db);
  const invoked: string[] = [];
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const state = (account = false, html = false): SourceAdminState => ({
    schema: { version: 1, sections: [
      { id: 'preferences', title: 'Preferences', fields: [
        { id: 'name', kind: 'text', label: 'Name' },
        { id: 'cover', kind: 'image-preview', label: 'Cover' },
        ...account ? [] : [{ id: 'path', kind: 'directory-picker' as const, label: 'Path' }],
      ] },
      { id: 'actions', title: 'Actions', fields: [
        { id: 'show', kind: 'danger-action', label: 'Show', confirmMessage: 'Show secret?', cancellable: true },
      ] },
    ] }, values: { name: 'Current' }, editableFields: account ? ['name'] : ['name', 'path'], baselineSnapshot: {},
    ...html && { document: { origin: 'https://server.example', html: '<div></div>', title: 'Settings', adapterScript: '', valueField: 'name' } },
  });
  const secret = async () => {
    invoked.push('secret');
    started.resolve();
    await finish.promise;
    return { outcome: 'completed' as const, message: 'Key', secret: 'private' };
  };
  const plugin: SourcePlugin = {
    manifest: { id: 'settings', name: 'Settings', version: '1', slot: 'source',
      sourceCapabilities: ['declarativeAdmin', 'declarativeItemAdmin', 'declarativeAccount'] },
    async connect(): Promise<SourceSession> {
      return {
        address: 'https://server.example/', serverId: 'home', serverName: 'Server', playable: mode !== 'key',
        ...mode === 'key' ? { accountKind: 'admin-api-key' as const, isApiKeyAdmin: true }
          : { accountKind: 'user' as const, userId: 'viewer' },
        async signOut() {},
        ...mode !== 'item' && { async loadAdminState(page?: string) { invoked.push('admin'); return state(false, page === 'html'); } },
        async loadAccountState() { invoked.push('account'); return state(true); },
        async loadItemAdminState() { invoked.push('item'); return state(); },
        async saveAdminState() { invoked.push('save'); return state(); },
        async saveAccountState() { invoked.push('personal-save'); return state(true); },
        async readAdminResource() { invoked.push('resource'); return 'script'; },
        async browseAdminDirectory() { invoked.push('paths'); return [{ value: '/library', label: 'Library' }]; },
        async readAdminImage() { invoked.push('photo'); return 'https://server.example/photo'; },
        async readAccountImage() { invoked.push('avatar'); return 'https://server.example/avatar'; },
        performAdminAction: secret, performAccountAction: secret,
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { mediaStore });
  t.after(() => hub.close());
  const slot = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'desktop', values: {} });
  return { hub, slot, other, invoked, started, finish };
}

test('another window can withdraw only the dashboard while leaving the personal profile usable', async t => {
  const { hub, slot, other, invoked } = await fixture(t);
  const { slotId } = slot;
  const view = await hub.loadAdminView(slotId);
  assert.deepEqual(await hub.browseAdminDirectory(slotId, view.revision, 'path'), [{ value: '/library', label: 'Library' }]);
  assert.equal(await hub.readAdminImage(slotId, view.revision, 'cover'), 'https://server.example/photo');
  assert.ok(await other.confirmConnection({ ...slot, capabilities: ['declarativeAccount', 'declarativeItemAdmin'] }, true));
  await assert.rejects(hub.saveAdminView(slotId, view.revision, { path: '/library' }), /admin-session-changed/);
  await assert.rejects(hub.performAdminAction(slotId, view.revision, 'show', {}), /configuration-changed/);
  await assert.rejects(hub.loadAdminView(slotId), /admin-session-changed/);
  const personal = await hub.loadAdminView(slotId, undefined, 'form', undefined, 'account');
  assert.equal(await hub.readAdminImage(slotId, personal.revision, 'cover'), 'https://server.example/avatar');
  await other.setPluginEnabled(slot.pluginId, false);
  await assert.rejects(hub.saveAdminView(slotId, personal.revision, { name: 'Other' }), /admin-session-changed/);
  assert.deepEqual(invoked, ['admin', 'paths', 'photo', 'account', 'avatar']);
});

test('renaming preserves an item-only editor but a new login cannot reuse its path picker', async t => {
  const { hub, slot, other, invoked } = await fixture(t, 'item');
  const { slotId } = slot;
  const view = await hub.loadAdminView(slotId, 'edit');
  assert.ok(await other.confirmConnection({ ...slot, username: 'Renamed' }, true));
  const saved = await hub.saveAdminView(slotId, view.revision, { name: 'Revised' });
  assert.ok(await other.confirmConnection(slot, { ...slot, credentials: { token: 'new' } }));
  await assert.rejects(hub.browseAdminDirectory(slotId, saved.revision, 'path'), /admin-session-changed/);
  assert.deepEqual(invoked, ['item', 'save']);
});

test('an API key editor verifies the login before loading resources and before returning a secret', async t => {
  const { hub, slot, other, invoked, started, finish } = await fixture(t, 'key');
  const { slotId } = slot;
  const html = await hub.loadAdminView(slotId, 'html');
  assert.equal(await hub.readAdminResource(slotId, html.revision, 'script.js', 'script'), 'script');
  const pending = hub.performAdminAction(slotId, html.revision, 'show', {});
  await Promise.race([started.promise, pending.then(() => assert.fail('Expected a pending action'))]);
  const queued = hub.loadAdminView(slotId, 'later');
  assert.ok(await other.confirmConnection(slot, { ...slot, credentials: { key: 'replacement' } }));
  finish.resolve();
  await Promise.all([assert.rejects(pending, /admin-session-changed/), assert.rejects(queued, /forbidden/)]);
  await assert.rejects(hub.readAdminResource(slotId, html.revision, 'script.js', 'script'), /configuration-changed/);
  assert.deepEqual(invoked, ['admin', 'resource', 'secret']);
});

test('cancellation while SQLite checks a form prevents dispatch to the source', async t => {
  const { hub, slot: { slotId }, invoked } = await fixture(t);
  const { revision } = await hub.loadAdminView(slotId);
  const pending = hub.performAdminAction(slotId, revision, 'show', {});
  await hub.cancelAdminAction(slotId, revision, 'show');
  const result = await pending;
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.messageCode, 'operation.cancelled');
  assert.deepEqual(invoked, ['admin']);
});
