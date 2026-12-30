import assert from 'node:assert/strict';
import test from 'node:test';
import { deviceQueue, sendPlaybackRequest, validRemoteText, volumeStep, type PlaybackController } from '../../packages/app-state/src/device-playback.ts';
import type { PlaybackDevice } from '../../packages/app-state/src/library.ts';

const slotId = 'lobby', movie = { slotId, id: 'film', versionId: 'edition' };
const screen: PlaybackDevice = { id: 'receiver', slotId, name: 'Lounge', client: 'Projector' };
const playing = { itemId: 'episode', title: 'The coast', paused: true, position: 15, canSeek: false,
  revision: 'active-edition', queueControls: true, queue: { index: 1, length: 2 } };

test('playlist sends retain the reviewed occurrence and cannot outlive the picker or fall back to a single item', async () => {
  const calls: unknown[] = [];
  const client: PlaybackController = {
    async readDeviceQueue() { assert.fail(); },
    async editDeviceQueue() { assert.fail(); },
    async playbackDevices() { return [screen]; },
    async playOnDevice(...args) { calls.push(args); },
    async previewOnDevice() { assert.fail(); },
    async controlDevice() { assert.fail(); },
    async enqueueOnDevice() { assert.fail(); },
  };
  const order = { slotId, index: 2, entries: [{ id: movie.id }, { id: 'short' }, { id: movie.id, versionId: movie.versionId }] };
  let active = true;
  const entry = { ...movie, async preparePlaylist(current: () => boolean) {
    assert.ok(current());
    return order;
  } };
  await sendPlaybackRequest(client, entry, {}, screen, 'playlist');
  const request = sendPlaybackRequest(client, entry, {}, screen, 'playlist', () => active);
  active = false;
  await request;
  const owner = new AbortController();
  const waiting = Promise.withResolvers<typeof order>();
  const pending = sendPlaybackRequest(client, { ...movie, preparePlaylist: async (_current, signal) => {
    assert.equal(signal, owner.signal);
    return waiting.promise;
  } }, {}, screen, 'playlist', () => true, owner.signal);
  owner.abort();
  waiting.resolve(order);
  await pending;
  await sendPlaybackRequest(client, { ...movie, preparePlaylist: async () => assert.fail() }, {}, screen, 'playlist', () => true, owner.signal);
  await assert.rejects(sendPlaybackRequest(client, movie, {}, screen, 'playlist'), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(client, entry, {}, screen, 0), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(client, entry, {}, { ...screen, canPreview: true }, 'preview'), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(client, entry, {}, { ...screen, slotId: 'private' }, 'playlist'), /forbidden/);
  const first = { ...order, index: 0 };
  await sendPlaybackRequest(client, { slotId, id: movie.id, preparePlaylist: async () => first }, {}, screen, 'playlist');
  assert.deepEqual(calls, [
    [{ slotId, id: screen.id }, movie, 0, {}, order],
    [{ slotId, id: screen.id }, { slotId, id: movie.id, versionId: undefined }, 0, {}, first],
  ]);
});

test('TV and Web route starts with the selected edition and use the receiver revision for active commands', async () => {
  const calls: unknown[] = [];
  const controller: PlaybackController = {
    async readDeviceQueue() { assert.fail(); },
    async editDeviceQueue() { assert.fail(); },
    async playbackDevices() { return [screen]; },
    async playOnDevice(...args) { calls.push(['play', ...args]); },
    async previewOnDevice(...args) { calls.push(['preview', ...args]); },
    async enqueueOnDevice(...args) { calls.push(['queue', ...args]); },
    async controlDevice(...args) { calls.push(['control', ...args]); },
  };
  const tracks = { audio: 4, subtitle: -1 };
  const device = { ...screen, playing };
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, screen, 'preview'), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, { ...device, canPreview: true }, 'preview'), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, { ...screen, slotId: 'private', canPreview: true }, 'preview'), /forbidden/);
  await sendPlaybackRequest(controller, movie, tracks, { ...screen, canPreview: true }, 'preview');
  await sendPlaybackRequest(controller, movie, tracks, screen, 32);
  await sendPlaybackRequest(controller, movie, tracks, device, 'next');
  await sendPlaybackRequest(controller, movie, tracks, device, { type: 'repeat', mode: 'one' });
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, { ...device, slotId: 'other' }, 0), /forbidden/);
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, screen, { type: 'stop' }), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, tracks, { ...screen, playing: { ...playing, revision: undefined } },
    'last'), /configuration-changed/);
  const target = { slotId, id: screen.id };
  assert.deepEqual(calls, [
    ['preview', target, { id: movie.id, slotId }],
    ['play', target, movie, 32, tracks],
    ['queue', { ...target, revision: playing.revision }, { id: movie.id, slotId }, 'next'],
    ['control', { ...target, revision: playing.revision }, { type: 'repeat', mode: 'one' }],
  ]);
});

test('only the selected screen can receive a supported key or explicit single-line text, even when idle', async () => {
  const calls: unknown[] = [];
  const device = { ...screen, remote: { revision: 'display', keys: ['up', 'select'] as const, text: true } };
  const controller: PlaybackController = {
    async readDeviceQueue() { assert.fail(); },
    async editDeviceQueue() { assert.fail(); },
    async playbackDevices() { return [device]; },
    async playOnDevice() { assert.fail(); },
    async previewOnDevice() { assert.fail(); },
    async enqueueOnDevice() { assert.fail(); },
    async controlDevice(...args) { calls.push(args); },
  };
  const key = { type: 'remote-key', key: 'up' } as const;
  const input = { type: 'remote-text', text: ' 文 🎥 ' } as const;
  const send = (target: PlaybackDevice) => sendPlaybackRequest(controller, movie, {}, target, input);
  for (const text of ['', 'a'.repeat(513), '\u0000', 'x\r', '\n', '\u001b[0m', '\u0085', '\u2028', '\u2029', '\ud800', '\udc00']) {
    assert.equal(validRemoteText(text), false);
    await assert.rejects(sendPlaybackRequest(controller, movie, {}, device, { ...input, text }), /configuration-changed/);
  }
  assert.ok(validRemoteText(' '.repeat(512)));
  await assert.rejects(send({ ...device, slotId: 'private' }), /forbidden/);
  await assert.rejects(send({ ...device, remote: { ...device.remote, text: false } }), /configuration-changed/);
  await assert.rejects(send({ ...device, remote: { ...device.remote, revision: '' } }), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, {}, device, key, () => false), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, {}, device, { ...key, key: 'down' }), /configuration-changed/);
  await assert.rejects(sendPlaybackRequest(controller, movie, {}, { ...screen, playing }, key), /configuration-changed/);
  await sendPlaybackRequest(controller, movie, {}, device, key);
  await send({ ...device, playing });
  const target = { slotId, id: screen.id, revision: device.remote.revision };
  assert.deepEqual(calls, [[target, key], [target, input]]);
});

test('receiver options respect queue boundaries, repeat state and the reported sound controls', () => {
  assert.equal(deviceQueue({ ...playing, revision: undefined }), undefined);
  assert.equal(deviceQueue({ ...playing, queueControls: false }), undefined);
  assert.deepEqual(deviceQueue({ ...playing, repeat: 'none' }), { navigate: true, previous: true, next: false, repeat: 'all' });
  assert.deepEqual(deviceQueue({ ...playing, repeat: 'all' }), { navigate: true, previous: true, next: true, repeat: 'one' });
  assert.deepEqual(deviceQueue({ ...playing, repeat: 'one', queue: { index: 0, length: 2 } }),
    { navigate: true, previous: false, next: true, repeat: 'none' });
  const sound = { setVolume: true, up: false, down: false };
  assert.equal(volumeStep(sound, true), undefined);
  assert.equal(volumeStep({ ...sound, volume: 0, down: true }, false), undefined);
  assert.deepEqual(volumeStep({ ...sound, volume: 3 }, false), { type: 'volume', level: 0 });
  assert.deepEqual(volumeStep({ ...sound, volume: 98 }, true), { type: 'volume', level: 100 });
  assert.deepEqual(volumeStep({ ...sound, volume: 98, up: true }, true), { type: 'volume-up' });
});
