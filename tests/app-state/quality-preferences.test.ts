import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { browserQualityNetwork, defaultQualitySettings, matchingTier, playbackTier } from '../../packages/app-state/src/quality-preferences.ts';
import { createMemoryBackend, type QualityOption, type SourcePlugin } from '../../packages/plugin-sdk/src/index.ts';

test('network hints remain local and unavailable hints retain the source default', async () => {
  assert.equal(browserQualityNetwork({ connection: { type: 'wifi' } }), 'standard');
  assert.equal(browserQualityNetwork({ connection: { type: 'cellular', effectiveType: '4g' } }), 'metered');
  assert.equal(browserQualityNetwork({ connection: { type: 'wifi', saveData: true } }), 'metered');
  assert.equal(browserQualityNetwork({ connection: { effectiveType: '4g' } }), undefined);
  const settings = { ...defaultQualitySettings, meteredMusic: 'medium' as const };
  let reads = 0;
  const detect = async () => { reads++; return 'metered' as const; };
  assert.equal(await playbackTier(settings, 'Video', detect), undefined);
  assert.equal(await playbackTier({ ...settings, network: 'standard' }, 'Music', detect), undefined);
  assert.equal(reads, 0);
  assert.equal(await playbackTier(settings, 'Music', detect), 'medium');
  assert.equal(reads, 1);
  assert.equal(await playbackTier(settings, 'Music', async () => { throw Error('unavailable'); }), undefined);
});

test('the device preference survives a restart and does not override a manual source selection', async () => {
  const qualities: QualityOption[] = [
    { id: 'one', tierHint: 'ultra', label: 'UHD', original: false, deliveryKind: 'preencoded' },
    { id: 'two', tierHint: 'low', label: 'SD', original: false, deliveryKind: 'preencoded' },
  ];
  assert.equal(matchingTier(qualities, 'medium')?.id, 'two');
  const storageBackend = createMemoryBackend();
  const saved = createLibraryHub([], '1', { storageBackend });
  const settings = { ...defaultQualitySettings, meteredVideo: 'medium' as const };
  await saved.setQualityDefaults(settings);
  await assert.rejects(saved.setQualityDefaults({ ...settings, network: 'free' as never }), /Invalid/);
  await saved.close();
  const hints: unknown[] = [];
  const expiresAtMs = Date.now() + 120000;
  const stream = { id: 'play', url: 'https://media.example/audio', hasAudio: true, expiresAtMs,
    audioIndices: [0], audioTracks: [{ index: 0 }], subtitleIndices: [], externalSubtitles: [],
    playMethod: 'DirectPlay' as const, isHls: false, selectedQualityId: 'one', qualities,
    separateVideo: qualities.map(({ id }) => ({ qualityId: id, url: 'https://media.example/' + id, extension: 'mp4' })) };
  const plugin: SourcePlugin = {
    manifest: { id: 'video', name: 'Video', version: '1.0.0', slot: 'source', sourceCapabilities: ['playback'] },
    async connect() {
      return { serverId: 's', serverName: 'Media', userId: 'user', playable: true, async signOut() {}, async update() {},
        async prepare(_, __, ___, ____, options) {
          hints.push(options);
          return { ...stream, selectedQualityId: options?.qualityId ?? 'one' };
        },
        async refreshStream() {
          return { ...stream, expiresAtMs: expiresAtMs + 60000,
            qualities: qualities.map<QualityOption>(q => ({ ...q, tierHint: q.id === 'one' ? 'low' : 'ultra' })) };
        } };
    },
  };
  const hub = createLibraryHub([plugin], '1', { storageBackend, qualityNetwork: async () => 'metered' });
  assert.deepEqual(await hub.qualityDefaults(), settings);
  const { slotId } = await hub.connectSlot({ pluginId: 'video', deviceId: 'abc', values: { address: 'https://media.example' } });
  const first = await hub.prepare('film', 0, [], true, { slotId });
  assert.equal(first.selectedQualityId, 'two');
  const refreshed = await hub.refreshStream(first.id, expiresAtMs);
  assert.equal(refreshed.selectedQualityId, 'two');
  assert.equal(refreshed.preferredTier, 'medium');
  await hub.update(first.id, 'stop', 5, true);
  const second = await hub.prepare('film', 5, [], true, { slotId, qualityId: 'one', preferredTier: first.preferredTier });
  assert.equal(second.selectedQualityId, 'one');
  assert.equal(second.preferredTier, undefined);
  assert.equal((await hub.refreshStream(second.id, expiresAtMs)).selectedQualityId, 'one');
  assert.deepEqual(hints, [{ preferredTier: 'medium' }, { qualityId: 'one' }]);
  await hub.close();
});
