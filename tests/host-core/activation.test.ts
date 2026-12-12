import test from 'node:test';
import assert from 'node:assert/strict';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import type { SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';

test('disabling a provider retires outstanding calls and revokes their storage even after reactivation', async () => {
  const started = Promise.withResolvers<SourcePluginConnectContext>();
  const delayed = Promise.withResolvers<never[]>();
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'notes', name: 'Notes', slot: 'danmaku', version: '1.0.0', entry: 'index.mjs' },
    async loadModule(signal) {
      return {
        async fetchDanmakuComments(fp, context) {
          assert.equal(context.signal, signal);
          if (fp.title === 'first') {
            await context.storage.set('value', 'before');
            started.resolve(context);
            return delayed.promise;
          }
          assert.equal(await context.storage.get('value'), 'before');
          return [];
        },
      };
    },
  }]);
  const pending = registry.fetchDanmaku('notes', { title: 'first' });
  const previous = await started.promise;
  const rejected = assert.rejects(pending, /forbidden/);
  await registry.setPluginEnabled('notes', false);
  await registry.setPluginEnabled('notes', true);
  assert.equal(previous.signal?.aborted, true);
  await rejected;
  await assert.rejects(previous.storage.set('value', 'stale'), /forbidden/);
  delayed.resolve([]);
  assert.deepEqual(await registry.fetchDanmaku('notes', { title: 'next' }), []);
});

test('workspace opening is shared per slot and a retired session cannot replace its successor', async () => {
  const first = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>(), retired = Promise.withResolvers<void>();
  let opened = 0;
  const closed: number[] = [];
  const snapshot = { activeProfileId: 'default', profiles: [], tabs: [], bookmarks: [], history: [], downloads: [] };
  const registry = createPluginRuntimeRegistry([{
    manifest: { id: 'workspace', name: 'Workspace', slot: 'workspace', version: '1.0.0',
      requiredHostCapabilities: ['webEngine'], entry: 'index.mjs' },
    async loadModule() {
      return {
        async openWorkspace() {
          const id = ++opened;
          if (id === 1) { first.resolve(); await finish.promise; }
          return {
            async getSnapshot() { return snapshot; },
            async executeAction() { return snapshot; },
            async dispose() { closed.push(id); if (id === 1) retired.resolve(); },
          };
        },
      };
    },
  }], { availableHostCapabilities: new Set(['webEngine']) });
  const open = (slot = 'one') => registry.openWorkspace('workspace', {}, slot);
  const old = [open(), open()].map(p => assert.rejects(p, /forbidden/));
  await first.promise;
  assert.equal(opened, 1);
  await registry.setPluginEnabled('workspace', false);
  await Promise.all(old);
  await registry.setPluginEnabled('workspace', true);
  const [successor, duplicate, other] = await Promise.all([open(), open(), open('two')]);
  assert.equal(successor, duplicate);
  assert.notEqual(successor, other);
  finish.resolve();
  await retired.promise;
  assert.deepEqual(closed, [1]);
  assert.equal(await open(), successor);
  await registry.disposeAll();
  await assert.rejects(open(), /forbidden/);
  assert.deepEqual(closed.sort(), [1, 2, 3]);
});
