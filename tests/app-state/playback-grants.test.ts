import assert from 'node:assert/strict';
import test from 'node:test';
import { workerPlaybackPolicy } from '../../apps/web/src/playback-plugin-policy.ts';
import { playbackPluginPolicy } from '../../packages/app-state/src/playback-plugins.ts';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { createPlaybackFilterCatalog } from '../../packages/host-core/src/playback-filters.ts';
import { createVideoShaderCatalog } from '../../packages/host-core/src/video-shaders.ts';
import type { SourcePluginConnectContext } from '../../packages/plugin-sdk/src/index.ts';

const entries = ['danmaku', 'video-mask', 'video-shader', 'playback-filter'].map(slot => ({
  manifest: { id: slot, slot, name: slot, version: '1.0.0', entry: 'index.mjs' },
}));

function preferences() {
  const saved = new Map<string, boolean>();
  return {
    async listPluginEnabledStates() { return new Map(saved); },
    async setPluginEnabled(id: string, value: boolean, onlyIfUnset?: boolean) {
      if (!onlyIfUnset || !saved.has(id)) saved.set(id, value);
    },
    async resetPluginPreference(id: string) { saved.delete(id); },
  };
}

test('a different window can retire an active plugin without replacing other playback grants', { timeout: 10000 }, async t => {
  const store = preferences();
  const settings = workerPlaybackPolicy(entries, async () => store);
  const player = workerPlaybackPolicy(entries, async () => store);
  t.after(() => { settings.close(); player.close(); });
  const started = Promise.withResolvers<SourcePluginConnectContext>();
  const delayed = Promise.withResolvers<never[]>();
  const registry = createPluginRuntimeRegistry([{
    ...entries[0]!,
    async loadModule() {
      return { async fetchDanmakuComments(fp, context) {
        if (fp.title === 'first') { started.resolve(context); return delayed.promise; }
        return [];
      } };
    },
  }], { playbackGrant: player.grant });
  await assert.rejects(registry.setPluginEnabled('danmaku', true), /forbidden/);
  const first = await player.activate('danmaku', 'danmaku');
  const mask = await player.activate('video-mask', 'video-mask');
  await registry.setPluginEnabled('danmaku', true);
  const pending = assert.rejects(registry.fetchDanmaku('danmaku', { title: 'first' }), /forbidden/);
  const context = await started.promise;
  await settings.set('danmaku', false);
  await pending;
  assert.ok(first.aborted && context.signal?.aborted);
  assert.equal(player.grant('video-mask'), mask);
  await assert.rejects(player.activate('danmaku', 'danmaku'), /forbidden/);
  await settings.set('danmaku', true);
  await assert.rejects(registry.setPluginEnabled('danmaku', true), /forbidden/);
  assert.notEqual(await player.activate('danmaku', 'danmaku'), first);
  await registry.setPluginEnabled('danmaku', true);
  await assert.rejects(context.storage.set('connection', 'stale'), /forbidden/);
  delayed.resolve([]);
  assert.deepEqual(await registry.fetchDanmaku('danmaku', { title: 'second' }), []);
  player.close();
  assert.ok(mask.aborted);
});

test('a delayed preference read cannot reuse a replacement grant after disable and re-enable', async () => {
  const start = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const store = preferences();
  await store.setPluginEnabled('video-mask', true);
  let first = true;
  const policy = playbackPluginPolicy(entries, async () => ({ ...store, async listPluginEnabledStates() {
    const snapshot = await store.listPluginEnabledStates();
    if (first) { first = false; start.resolve(); await finish.promise; }
    return snapshot;
  } }));
  const stale = assert.rejects(policy.activate('video-mask', 'video-mask'), /forbidden/);
  await start.promise;
  assert.throws(() => policy.grant('video-mask'), /forbidden/);
  await policy.set('video-mask', false);
  await policy.set('video-mask', true);
  const current = await policy.activate('video-mask', 'video-mask');
  finish.resolve();
  await stale;
  assert.equal(policy.grant('video-mask'), current);
});

for (const state of ['on-demand', 'disabled']) test('a late ' + state + ' restore cannot cancel a new selection', async () => {
  const store = preferences(), read = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  if (state === 'disabled') await store.setPluginEnabled('video-shader', false);
  let delayed = true;
  const policy = playbackPluginPolicy(entries, async () => ({ ...store, async listPluginEnabledStates() {
    const snapshot = await store.listPluginEnabledStates();
    if (delayed) { delayed = false; read.resolve(); await finish.promise; }
    return snapshot;
  } }));
  const restore = assert.rejects(policy.resume('video-shader', 'video-shader'), /forbidden/);
  await read.promise;
  if (state === 'disabled') await policy.set('video-shader', true);
  const active = await policy.activate('video-shader', 'video-shader');
  finish.resolve();
  await restore;
  assert.equal(policy.grant('video-shader'), active);
  assert.equal(active.aborted, false);
  // Losing a pre-existing permission must still retire the effect if the
  // persistent change was observed before the broadcast arrived.
  await store.resetPluginPreference('video-shader');
  await assert.rejects(policy.resume('video-shader', 'video-shader'), /forbidden/);
  assert.ok(active.aborted);
  policy.close();
});

test('retiring a worker blocks late activation, reentrant abort callbacks and queued preference changes', async () => {
  const store = preferences(), waiting = Promise.withResolvers<void>(), ready = Promise.withResolvers<void>();
  let blocked = false, opens = 0;
  const policy = workerPlaybackPolicy(entries, async () => {
    opens++;
    if (blocked) { waiting.resolve(); await ready.promise; }
    return store;
  });
  const active = await policy.activate('danmaku', 'danmaku');
  let reentrant: Promise<void> | undefined;
  active.addEventListener('abort', () => {
    reentrant = assert.rejects(policy.activate('danmaku', 'danmaku'), /forbidden/);
  }, { once: true });
  blocked = true;
  const write = assert.rejects(policy.set('video-mask', true), /forbidden/);
  const starting = assert.rejects(policy.activate('playback-filter', 'playback-filter'), /forbidden/);
  await waiting.promise;
  const before = opens;
  policy.close();
  ready.resolve();
  assert.ok(active.aborted && reentrant);
  await Promise.all([write, starting, reentrant]);
  await assert.rejects(policy.resume('danmaku', 'danmaku'), /forbidden/);
  await assert.rejects(policy.list(), /forbidden/);
  assert.throws(() => policy.grant('danmaku'), /forbidden/);
  assert.equal(opens, before);
  assert.deepEqual([...await store.listPluginEnabledStates()], [['danmaku', true]]);
});

test('listing playback providers uses current grants and excludes disabled, unknown and mismatched entries', async () => {
  const store = preferences(), policy = playbackPluginPolicy(entries, async () => store);
  const list = () => policy.preferences('danmaku', [{ id: 'danmaku', enabled: true }, { id: 'other', enabled: true },
    { id: 'video-mask', enabled: true }]);
  assert.deepEqual(await list(), [{ id: 'danmaku', enabled: false }]);
  assert.throws(() => policy.grant('danmaku'), /forbidden/);
  await policy.activate('danmaku', 'danmaku');
  assert.deepEqual(await list(), [{ id: 'danmaku', enabled: true }]);
  await policy.set('danmaku', false);
  assert.deepEqual(await list(), []);
  await policy.set('danmaku', 'on-demand');
  assert.deepEqual(await list(), [{ id: 'danmaku', enabled: false }]);
  await assert.rejects(policy.resume('danmaku', 'danmaku'), /forbidden/);
});

test('a saved shader never opts in at startup or after resetting an active profile', async () => {
  const store = preferences(), policy = playbackPluginPolicy(entries, async () => store);
  const restore = () => policy.resume('video-shader', 'video-shader');
  await assert.rejects(restore(), /forbidden/);
  assert.equal((await store.listPluginEnabledStates()).size, 0);
  const first = await policy.activate('video-shader', 'video-shader');
  assert.equal(await restore(), first);
  await policy.set('video-shader', 'on-demand');
  assert.ok(first.aborted);
  await assert.rejects(restore(), /forbidden/);
  assert.equal((await store.listPluginEnabledStates()).size, 0);
  await policy.set('video-shader', true);
  const replacement = await restore();
  assert.notEqual(first, replacement);
  await policy.set('video-shader', false);
  await assert.rejects(restore(), /forbidden/);
  assert.ok(replacement.aborted);
  assert.equal((await store.listPluginEnabledStates()).get('video-shader'), false);
});

test('on-demand reset releases retained crop detectors and rejects stale shader requests', async () => {
  const store = preferences(), policy = playbackPluginPolicy(entries, async () => store);
  const shaders = Promise.withResolvers<never[]>(), started = Promise.withResolvers<void>();
  let filterLifetime: AbortSignal | undefined;
  const filters = createPlaybackFilterCatalog([{
    ...entries[3]!,
    async loadModule(signal) { filterLifetime = signal; return { listPlaybackFilters: () => [] }; },
  }], undefined, policy.grant);
  const effects = createVideoShaderCatalog([{
    ...entries[2]!,
    async loadModule() { return { listVideoShaderPasses() { started.resolve(); return shaders.promise; } }; },
  }], 'mpv', new Set(), { playbackGrant: policy.grant });
  await policy.activate('playback-filter', 'playback-filter');
  await filters.plans('playback-filter', ['crop']);
  await policy.activate('video-shader', 'video-shader');
  const stale = assert.rejects(effects.passes('video-shader', 'fast'), /forbidden/);
  await started.promise;
  await policy.set('playback-filter', 'on-demand');
  assert.ok(filterLifetime?.aborted);
  await assert.rejects(filters.detect('playback-filter', 'crop', {
    width: 1, height: 1, rows: [0], columns: [0], pts: 0, epoch: 0,
  }), /forbidden/);
  await policy.set('video-shader', 'on-demand');
  await stale;
  shaders.resolve([]);
  await Promise.all([filters.close(), effects.close()]);
});
