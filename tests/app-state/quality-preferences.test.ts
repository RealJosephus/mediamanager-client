import assert from 'node:assert/strict';
import test from 'node:test';
import { transferSampler } from '../../packages/plugins/library-quality.mjs';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { browserQualityNetwork, defaultQualitySettings, matchingTier, measureTransfer, playbackTier } from '../../packages/app-state/src/quality-preferences.ts';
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

test('transfer timing accounts for warm-up data, slow links and the actual source budgets', async () => {
  const signal = new AbortController().signal;
  const sizes: number[] = [];
  let elapsed = 0, duration = 1000;
  const sample = transferSampler(async (path, init) => {
    const size = Number(new URL(path, 'https://media.example/').searchParams.get('Size'));
    assert.equal(path, 'Playback/BitrateTest?Size=' + size);
    assert.equal(init?.bufferResponseBytes, size);
    assert.equal(init?.cache, 'no-store');
    assert.equal(init?.signal, signal);
    sizes.push(size);
    elapsed += duration;
    return new Response(new Uint8Array(size), { headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': String(size) } });
  }, { EnableVideoPlaybackTranscoding: true })!;
  const run = () => measureTransfer(sample, signal, () => elapsed);
  assert.deepEqual(await run(), { bytes: 131072, bitsPerSecond: 1048576, videoTier: 'low' });
  assert.deepEqual(sizes.splice(0), [131072]);
  duration = 600;
  assert.deepEqual(await run(), { bytes: 1703936, bitsPerSecond: 10485760, videoTier: 'medium' });
  assert.deepEqual(sizes.splice(0), [131072, 524288, 1048576]);
  duration = 100;
  assert.deepEqual(await run(), { bytes: 5898240, bitsPerSecond: 115343360, videoTier: 'ultra' });
  assert.deepEqual(sizes.splice(0), [131072, 524288, 1048576, 2097152, 2097152]);
  duration = 2000;
  assert.equal((await run()).videoTier, undefined);
  duration = 0;
  await assert.rejects(run(), /response/);
  await assert.rejects(measureTransfer(async size => ({ bytes: size - 1 }), signal), /response/);
  await assert.rejects(measureTransfer(sample, AbortSignal.abort()), /aborted/);
});

test('transfer samples reject non-binary, partial or compressed responses and cancel outstanding reads', async () => {
  const controller = new AbortController();
  const size = 131072, headers = { 'Content-Type': 'application/octet-stream' };
  const make = (response: Response) => transferSampler(async () => response, { EnableVideoPlaybackTranscoding: false })!;
  const exact = new Uint8Array(size);
  const sample = make(new Response(exact, { headers }));
  await assert.rejects(sample(size + 1, controller.signal), /request/);
  assert.deepEqual(await sample(size, controller.signal), { bytes: size });
  assert.equal(transferSampler(async () => new Response(), { EnableMediaPlayback: false }), undefined);
  for (const response of [
    new Response(exact, { headers: { 'Content-Type': 'text/html' } }),
    new Response(exact, { headers: { ...headers, 'Content-Length': '8' } }),
    new Response(exact, { headers: { ...headers, 'Content-Encoding': 'gzip' } }),
    new Response(exact, { headers: { ...headers, 'Content-Range': 'bytes 0-131071/262144' } }),
    new Response(exact, { headers, status: 206 }),
    new Response(exact.subarray(1), { headers }),
    new Response(new Uint8Array(size + 1), { headers }),
    new Response(null, { headers }),
  ]) await assert.rejects(make(response)(size, controller.signal), /response/);
  const reading = Promise.withResolvers<void>();
  let cancelled = false;
  const active = make(new Response(new ReadableStream<Uint8Array>({
    start(target) { target.enqueue(exact.subarray(0, 100)); },
    pull() { reading.resolve(); },
    cancel() { cancelled = true; },
  }), { headers }))(size, controller.signal);
  await reading.promise;
  controller.abort();
  await assert.rejects(active, /response/);
  assert.equal(cancelled, true);
});

test('a speed test belongs to its initiating account and ends on lock, cancellation or release', async t => {
  const probes: AbortSignal[] = [];
  let started = Promise.withResolvers<void>();
  const plugin: SourcePlugin = {
    manifest: { id: 'media', name: 'Media', version: '1.0.0', slot: 'source',
      sourceCapabilities: ['playback', 'profileLock', 'transferTest'] },
    async connect() {
      return {
        serverId: 's', serverName: 'Media', userId: 'user', accountKind: 'user', playable: true,
        async signOut() {}, async profileLockEnabled() { return true; }, async setProfileLock() {},
        async verifyProfilePin(pin) { return pin === '7412' ? 'accepted' : 'rejected'; },
        async sampleTransfer(bytes, signal) {
          probes.push(signal);
          started.resolve();
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
          return { bytes };
        },
      };
    },
  };
  const hub = createLibraryHub([plugin], '1', { storageBackend: createMemoryBackend() });
  t.after(() => hub.close());
  const { slotId } = await hub.connectSlot({ pluginId: plugin.manifest.id, deviceId: 'abc', values: { address: 'https://media.example' } });
  assert.equal(await hub.setProfileLock(slotId, '7412'), 'accepted');
  for (const operation of ['cancel', 'lock', 'release']) {
    started = Promise.withResolvers<void>();
    const pending = assert.rejects(hub.testTransfer(slotId, operation), /aborted/);
    await started.promise;
    await assert.rejects(hub.testTransfer(slotId, 'concurrent'), /request/);
    await hub.cancelTransferTest(slotId, 'old');
    await hub.cancelTransferTest('other', operation);
    assert.equal(probes.at(-1)?.aborted, false);
    if (operation === 'cancel') await hub.cancelTransferTest(slotId, operation);
    if (operation === 'lock') await hub.lockProfiles();
    if (operation === 'release') await hub.release();
    await pending;
    assert.equal(probes.at(-1)?.aborted, true);
    if (operation === 'lock') {
      await assert.rejects(hub.testTransfer(slotId, 'locked'), /unauthorized|forbidden/);
      assert.equal(await hub.unlockProfile(slotId, '7412'), 'accepted');
    }
  }
  assert.equal(probes.length, 3);
  assert.deepEqual(await hub.qualityDefaults(), defaultQualitySettings);
});
