import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { attachLibraryHost, libraryServicesFromPort, type LibraryHost } from '../../apps/web/src/library-host-port.ts';
import { workspaceEffectStorage, workspacePlaybackHost } from '../../apps/web/src/workspace-playback.ts';
import { createWebEngine } from '../../packages/host-core/src/web-engine.ts';
import { ClientMediaStore, initializeSchema, playbackPluginStorage, type SqlRow, type SqlValue } from '../../packages/sqlite-engine/src/index.ts';

test('workspace effects retain settings only for the same plugin, workspace and persistent profile', async t => {
  const root = await mkdtemp(join(tmpdir(), 'workspace-effects-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const schema = await readFile(new URL('../../packages/sqlite-engine/schema/schema.sql', import.meta.url), 'utf8');
  const profileId = 'a'.repeat(32), secret = 'b'.repeat(32);
  let denyCleanup = false;
  async function open(workspaceId = 'browser-one', privateWindow = false) {
    const raw = new DatabaseSync(join(root, 'profiles.sqlite'));
    const db = {
      exec: (sql: string) => raw.exec(sql),
      query: (sql: string, values: readonly SqlValue[] = []) => raw.prepare(sql).all(...values) as SqlRow[],
      run(sql: string, values: readonly SqlValue[] = []) { raw.prepare(sql).run(...values); },
    };
    const controller = new AbortController();
    const stop: (() => void)[] = [];
    let closed = false;
    function close() {
      if (closed) return;
      closed = true;
      controller.abort();
      for (const disconnect of stop) disconnect();
      raw.close();
    }
    t.after(close);
    await initializeSchema(db, schema);
    const store = new ClientMediaStore(db);
    const host: Pick<LibraryHost, 'storage'> = {
      async storage(command) {
        if (command.operation === 'pluginEnabledStates') return [...await store.listPluginEnabledStates()];
        if (command.operation === 'setPluginEnabled') {
          return store.setPluginEnabled(command.pluginId, command.enabled, command.onlyIfUnset);
        }
        if (command.operation === 'clearScope') {
          if (denyCleanup) throw Error('Storage busy');
          return store.clearPluginStorage(command.pluginId, command.slotId);
        }
        if (!('requireConnection' in command)) throw Error('No media accounts are available');
        assert.equal(command.requireConnection, false);
        const scoped = store.scopedPluginStorage(command.pluginId, command.slotId);
        switch (command.operation) {
          case 'get': return scoped.get(command.key);
          case 'set': return scoped.set(command.key, command.value);
          case 'listKeys': return scoped.listKeys();
          case 'delete': return scoped.delete(command.key);
        }
      },
    };
    const engine = await createWebEngine({
      signal: controller.signal,
      namedProfiles: true, privateProfiles: true, privateWindow,
      async request<T>() { return undefined as T; },
      storage: slot => store.scopedPluginStorage(workspaceId, slot),
      clear: slot => store.clearPluginStorage(workspaceId, slot),
      playbackPlugins: workspaceEffectStorage(host, workspaceId),
    });
    function bind(id: string) {
      const owner = workspacePlaybackHost(host, engine.playbackProfile(id), controller.signal);
      const { port1, port2 } = new MessageChannel();
      const disconnect = attachLibraryHost(port1, owner);
      stop.push(() => { disconnect(); port2.close(); });
      const services = libraryServicesFromPort(port2);
      return {
        owner,
        effect: (plugin: string) => playbackPluginStorage(services.store, plugin, id),
      };
    }
    return { close, revoke: () => controller.abort(), bind, engine, api: engine.controller, db, store };
  }
  const first = await open();
  await first.api.ensureProfile(profileId, { label: 'Movies' });
  const regular = first.bind(profileId);
  const shader = regular.effect('independent-shader');
  await shader.set('level', '3');
  await regular.effect('independent-depth').set('level', '4');
  assert.deepEqual(await shader.listKeys(), ['level']);
  await assert.rejects(first.api.getProfileValue(profileId, '@host/playback-plugins/independent-shader'), /Invalid profile key/);
  await assert.rejects(regular.owner.storage({ operation: 'linkPlaybackPlugin', pluginId: 'independent-depth', slotId: 'default' }), /forbidden/);
  await assert.rejects(regular.owner.storage({ operation: 'clearScope', pluginId: 'independent-shader', slotId: profileId }), /forbidden/);
  await first.bind('default').effect('independent-shader').set('level', '2');
  await first.api.ensureProfile(secret, { label: 'Private', ephemeral: true });
  await first.bind(secret).effect('independent-shader').set('level', 'private');
  assert.equal(await first.bind(secret).effect('independent-shader').get('level'), 'private');
  assert.equal(first.db.query("SELECT * FROM plugin_storage WHERE value = 'private'").length, 0);
  // Keep the database and ports live: closing either would hide stale access
  // through handles retained by the reader, effect worker or settings panel.
  const book = first.engine.readerStorage(profileId, 'c'.repeat(32));
  const preferences = first.engine.shaderPreferences(profileId);
  const effect = first.engine.playbackProfile(profileId);
  const privateEffect = first.engine.playbackProfile(secret);
  const settings = effect.storage('independent-shader');
  await book.set('position', '1');
  first.revoke();
  assert.ok(regular.owner.lifetime.aborted);
  assert.ok(effect.signal.aborted);
  assert.ok(privateEffect.signal.aborted);
  assert.throws(() => first.engine.playbackProfile(profileId), /closed/);
  await assert.rejects(shader.get('level'));
  await assert.rejects(settings.set('level', 'stale'), /closed/);
  await assert.rejects(book.set('position', 'stale'), /closed/);
  await assert.rejects(preferences.write({ allowSdr: true, provider: 'color', preset: 'scale', values: {} }), /closed/);
  await assert.rejects(first.api.ensureProfile(secret, { label: 'New', ephemeral: true }), { name: 'AbortError' });
  first.close();

  const other = await open('browser-two');
  await other.api.ensureProfile(profileId, { label: 'Movies' });
  assert.equal(await other.bind(profileId).effect('independent-shader').get('level'), null);
  other.close();
  const hidden = await open('browser-one', true);
  assert.throws(() => hidden.bind('default'), /closed/);
  await hidden.api.ensureProfile(profileId, { label: 'Private', ephemeral: true });
  const privateScope = hidden.bind(profileId);
  const local = privateScope.effect('independent-shader');
  assert.equal(await local.get('level'), null);
  await local.set('level', 'temporary');
  await privateScope.owner.storage({ operation: 'setPluginEnabled', pluginId: 'independent-shader', enabled: true, onlyIfUnset: true });
  assert.deepEqual(await privateScope.owner.storage({ operation: 'pluginEnabledStates' }), [['independent-shader', true]]);
  assert.equal((await hidden.store.listPluginEnabledStates()).size, 0);
  const revoked = new BroadcastChannel('mediamanager.playback.revoked');
  try {
    revoked.postMessage('independent-shader');
    const deadline = AbortSignal.timeout(5000);
    while ((await privateScope.owner.storage({ operation: 'pluginEnabledStates' }) as unknown[]).length) {
      deadline.throwIfAborted();
      await new Promise(resolve => setImmediate(resolve));
    }
  } finally { revoked.close(); }
  await privateScope.owner.storage({ operation: 'setPluginEnabled', pluginId: 'independent-shader', enabled: true, onlyIfUnset: true });
  await hidden.store.setPluginEnabled('independent-shader', false);
  assert.deepEqual(await privateScope.owner.storage({ operation: 'pluginEnabledStates' }), [['independent-shader', false]]);
  await hidden.store.resetPluginPreference('independent-shader');
  assert.deepEqual(await privateScope.owner.storage({ operation: 'pluginEnabledStates' }), []);
  hidden.close();

  const reopened = await open();
  assert.equal(await reopened.bind('default').effect('independent-shader').get('level'), '2');
  assert.equal(await reopened.engine.readerStorage(profileId, 'c'.repeat(32)).get('position'), '1');
  assert.equal((await reopened.engine.shaderPreferences(profileId).read()).allowSdr, false);
  assert.throws(() => reopened.bind(secret), /closed/);
  const saved = reopened.bind(profileId);
  assert.equal(await saved.effect('independent-shader').get('level'), '3');
  // The other package has not been opened since the restart. Its old data must
  // still be removed, including when a failed cleanup needs another startup.
  denyCleanup = true;
  await assert.rejects(reopened.api.deleteProfile(profileId), /Storage busy/);
  assert.ok(saved.owner.lifetime.aborted);
  await assert.rejects(saved.effect('independent-shader').get('level'));
  reopened.close();
  denyCleanup = false;
  const recovered = await open();
  assert.throws(() => recovered.bind(profileId), /closed/);
  await recovered.api.ensureProfile(profileId, { label: 'Replacement' });
  const replacement = recovered.bind(profileId);
  assert.equal(await replacement.effect('independent-shader').get('level'), null);
  assert.equal(await replacement.effect('independent-depth').get('level'), null);
  await replacement.effect('independent-shader').set('level', '9');
  await recovered.api.deleteProfile(profileId);
  assert.ok(replacement.owner.lifetime.aborted);
  assert.equal(recovered.db.query("SELECT * FROM plugin_storage WHERE value = '9'").length, 0);
  recovered.close();
});
