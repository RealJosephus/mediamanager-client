import assert from 'node:assert/strict';
import test from 'node:test';
import { tvCapabilities, tvPlaybackPrograms } from '../../apps/tv/plugin-capabilities.ts';
import { playbackPanelKey, tvPlaybackPolicy, type TVPlaybackPlugin } from '../../apps/tv/playback-policy.ts';
import { playbackPluginPolicy } from '../../packages/app-state/src/playback-plugins.ts';
import { createPlaybackFilterCatalog } from '../../packages/host-core/src/playback-filters.ts';
import type { HostCapability, PluginSlot } from '../../packages/plugin-sdk/src/index.ts';

function program(id: string, slot: PluginSlot, ...requiredHostCapabilities: HostCapability[]) {
  return {
    manifest: { id, slot, name: id, version: '1.0.0', entry: 'index.mjs', requiredHostCapabilities },
    bytecode(): never { throw new Error('Listing plugins must not open a heap'); },
  };
}

test('TV playback panels require a new selection after a reset, including rapid re-enablement', async () => {
  const preferences = new Map<string, boolean>();
  const writes: string[] = [];
  const entries = tvPlaybackPrograms([
    program('subtitles-on-top', 'danmaku', 'tvRemote'),
    program('people', 'video-mask', 'tvRemote', 'tfliteGpu'),
    program('restoration', 'video-shader', 'tvRemote', 'videoShader'),
    program('audio-effects', 'playback-filter', 'tvRemote', 'playbackFilter'),
  ]);
  const policy = tvPlaybackPolicy(Object.values(entries).flat(), async () => ({
    async listPluginEnabledStates() { return new Map(preferences); },
    async setPluginEnabled(id, enabled, onlyIfUnset) {
      if (onlyIfUnset && preferences.has(id)) return;
      writes.push(id);
      preferences.set(id, enabled);
    },
    async resetPluginPreference(id) { preferences.delete(id); },
  }));
  const ready = Promise.withResolvers<void>();
  const player: TVPlaybackPlugin[][] = [], settings: TVPlaybackPlugin[][] = [];
  const closePlayer = policy.subscribe(items => { player.push(items); ready.resolve(); }, ready.reject);
  const closeSettings = policy.subscribe(items => settings.push(items), () => assert.fail('Unexpected settings failure'));
  await ready.promise;
  assert.equal(player[0]!.length, 4);
  for (const { id, slot } of player[0]!) {
    const key = () => playbackPanelKey(player.at(-1)!, slot);
    const original = key();
    await assert.rejects(policy.resume(slot, id), /forbidden/);
    assert.equal(preferences.has(id), false);
    const selected = await policy.activate(slot, id);
    assert.equal(key(), original, 'The package must keep its menu through its first activation');
    assert.equal(settings.at(-1)?.find(p => p.id === id)?.enabled, true);
    assert.equal(await policy.resume(slot, id), selected);
    assert.equal(writes.filter(value => value === id).length, 1);
    await policy.set(id, 'on-demand');
    assert.ok(selected.aborted);
    assert.notEqual(key(), original);
    assert.equal(settings.at(-1)?.find(p => p.id === id)?.onDemand, true);
    await assert.rejects(policy.resume(slot, id), /forbidden/);
    assert.equal(preferences.has(id), false);
    await policy.set(id, true);
    assert.notEqual(key(), original, 'A stale native effect cannot regain the old permission');
    const fresh = await policy.resume(slot, id);
    assert.notEqual(fresh, selected);
    await policy.set(id, false);
    assert.ok(fresh.aborted);
    await assert.rejects(policy.activate(slot, id), /forbidden/);
    assert.equal(preferences.get(id), false);
  }
  closePlayer();
  const last = player.length;
  await policy.set('people', 'on-demand');
  assert.equal(player.length, last);
  assert.equal(settings.at(-1)?.find(p => p.id === 'people')?.onDemand, true);
  closeSettings();
});

test('TV settings and playback share slot capabilities and reject colliding IDs before selection', async () => {
  const entries = tvPlaybackPrograms([
    program('remote-comments', 'danmaku', 'tvRemote', 'rawHttpHeaders'),
    program('remote-mask', 'video-mask', 'tvRemote', 'tfliteGpu'),
    program('remote-filter', 'playback-filter', 'tvRemote', 'playbackFilter'),
    program('remote-shader', 'video-shader', 'tvRemote', 'videoShader'),
    program('wrong-slot', 'playback-filter', 'rawHttpHeaders'),
    program('unsupported', 'video-mask', 'webgpu'),
    program('duplicate', 'danmaku', 'tvRemote'),
    program('duplicate', 'video-shader', 'webgpu'),
    program('duplicate', 'danmaku', 'tvRemote'),
    program('bad id', 'danmaku'),
  ]);
  const preferences = new Map<string, boolean>();
  const policy = playbackPluginPolicy(Object.values(entries).flat(), async () => ({
    async listPluginEnabledStates() { return preferences; },
    async setPluginEnabled(id, enabled) { preferences.set(id, enabled); },
    async resetPluginPreference(id) { preferences.delete(id); },
  }));
  assert.deepEqual((await policy.list()).map(p => [p.slot, p.id, p.onDemand]), [
    ['danmaku', 'remote-comments', true], ['video-mask', 'remote-mask', true],
    ['playback-filter', 'remote-filter', true], ['video-shader', 'remote-shader', true],
  ]);
  await assert.rejects(policy.activate('danmaku', 'duplicate'), /unsupported/);
  await assert.rejects(policy.set('wrong-slot', true), /unsupported/);
  await policy.activate('video-mask', 'remote-mask');
  await policy.set('remote-mask', false);
  await assert.rejects(policy.activate('video-mask', 'remote-mask'), /forbidden/);
  assert.deepEqual([...preferences], [['remote-mask', false]]);
});

test('remote-only filters stay unavailable on hosts that lack remote support', () => {
  const { manifest } = program('only-tv', 'playback-filter', 'tvRemote', 'playbackFilter');
  const entries = [{ manifest, loadModule: async () => { throw Error('Discovery must stay lazy'); } }];
  assert.deepEqual(createPlaybackFilterCatalog(entries).providers, []);
  assert.deepEqual(createPlaybackFilterCatalog(entries, tvCapabilities('playback-filter')).providers.map(p => p.id), ['only-tv']);
});
