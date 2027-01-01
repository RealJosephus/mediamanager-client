import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { musicProfiles } from '../../packages/app-state/src/music-profiles.ts';
import { changeReceiverQueue } from '../../packages/app-state/src/playback-receiver.ts';
import { connectReceiver, reportsOnlyOccurrence } from './remote-session.mjs';

const digest = data => createHash('sha256').update(data).digest('hex');
async function until(read, reason) {
  const deadline = Date.now() + 10000;
  for (;;) {
    const result = await read();
    if (result) return result;
    if (Date.now() >= deadline) assert.fail(reason);
    await delay(80);
  }
}

export async function verifyAudioReceiver(t, { root, kind, version, plugin, username, password, controller, file }) {
  const { receiver, device, socket, commands } = await connectReceiver({ root, kind, plugin, username, password });
  const lookup = async () => (await controller.listPlaybackDevices('audio')).find(row => row.name === device);
  const options = { volume: true, mute: true, queueModes: true, queueEdits: true };
  try {
    await receiver.setPlaybackReceiver(true, options);
    assert.equal(await lookup(), undefined);
    await receiver.setPlaybackReceiver(true, { ...options, audioPlayback: true, itemPreviews: true });
    const { id, canPreview } = await until(lookup, 'Audio device discovery');
    assert.equal(canPreview, true);
    const songs = await until(async () => {
      const { entries } = await controller.browseTracks('', 0);
      const pair = ['Clock change', 'Clock return'].map(title => entries.find(row => row.title === title));
      if (pair.every(row => row?.duration)) return pair;
    }, 'Both scanned FLAC recordings');
    const [first, second] = songs.map(song => song.id);
    assert.notEqual(first, second);
    await t.test('an idle receiver resolves mirrored music from its own account without starting playback', async () => {
      const offset = commands.length;
      await controller.sendDeviceCommand(id, { type: 'preview', itemId: first, media: 'audio' });
      const frame = await until(() => commands[offset], 'Preview command on the receiver socket');
      assert.equal(frame.MessageType, 'GeneralCommand');
      assert.equal(frame.Data.Name, 'DisplayContent');
      const event = await receiver.decodeDeviceCommand(frame);
      assert.deepEqual(event, { type: 'preview', itemId: first });
      const card = await receiver.receiverPreview(event.itemId);
      assert.equal(card.title, songs[0].title);
      assert.equal(card.kind, 'track');
      assert.equal((await lookup()).playing, undefined);
    });
    async function send(command, revision) {
      const offset = commands.length;
      await controller.sendDeviceCommand(id, { media: 'audio', ...command }, revision);
      const frame = await until(() => commands[offset], 'Signed-in receiver WebSocket command');
      assert.equal(frame.MessageType, 'Play');
      const decoded = await receiver.decodeDeviceCommand(frame);
      if (!decoded) {
        const { ItemIds, PlayCommand, StartIndex, StartPositionTicks, MediaSourceId, ControllingUserId,
          AudioStreamIndex, SubtitleStreamIndex } = frame.Data;
        t.diagnostic(JSON.stringify({ PlayCommand, StartIndex, StartPositionTicks, AudioStreamIndex, SubtitleStreamIndex,
          controllingUser: ControllingUserId === receiver.userId, version: MediaSourceId === command.versionId,
          itemIds: Array.isArray(ItemIds) ? ItemIds.map(id => id === first ? 1 : id === second ? 2 : typeof id) : typeof ItemIds }));
        assert.fail('Unexpected receiver payload');
      }
      return decoded;
    }
    if (kind !== 'emby') await t.test('native remote PlayNow expands a reversed playlist folder by sort name', async () => {
      const { revision } = await controller.presentation({ television: false });
      const { id: folder } = await controller.editPlaylist(revision,
        { type: 'create', name: 'Session cast', itemIds: [second, first, second] });
      const members = await controller.mediaList(revision, folder, 0, { playback: true });
      // The stock 10.x PlaylistManager rejects duplicates on creation.
      // Explicit PlayNow queues below retain occurrences on these releases.
      const deduplicated = kind === 'jellyfin' && /^10\./.test(version);
      assert.deepEqual(members.entries.map(row => row.card.id), deduplicated ? [second, first] : [second, first, second]);
      const command = await send({ type: 'play', itemId: folder, position: 0 });
      assert.equal(command.type, 'play');
      assert.deepEqual(command.queue, { index: 0, itemIds: [first, second] });
    });

    const order = { index: 2, itemIds: [first, second, first] };
    const edition = await receiver.prepareTrack(first, musicProfiles);
    assert.ok(edition.mediaSourceId);
    await receiver.update(edition.id, 'stop', 0, true);
    const command = await send({ type: 'play', itemId: first, versionId: edition.mediaSourceId, queue: order, position: 2.5 });
    assert.equal(command.type, 'play');
    assert.equal(command.itemId, first);
    assert.equal(command.versionId, edition.mediaSourceId);
    assert.deepEqual(command.queue, order);
    assert.equal(command.position, 2.5);
    const { queue } = changeReceiverQueue(command);
    assert.equal(new Set(queue.entries.map(entry => entry.queueId)).size, order.itemIds.length);
    const entry = queue.entries[queue.index];
    const media = await receiver.receiverMedia(entry.itemId, entry.versionId);
    assert.equal(media.kind, 'audio');
    assert.equal(media.track.title, songs[0].title);
    assert.equal(media.versionId, edition.mediaSourceId);
    const stream = await receiver.prepareTrack(media.track.id, musicProfiles,
      { positionMs: command.position * 1000, mediaSourceId: media.versionId, trackDurationMs: media.track.duration * 1000 });
    const report = (event, paused) => receiver.update(stream.id, event, command.position, paused,
      { audio: stream.audioIndex }, false, undefined, { volume: 39, muted: true, queue });
    try {
      assert.equal(stream.mediaSourceId, edition.mediaSourceId);
      assert.equal(stream.playMethod, 'DirectPlay');
      assert.equal(new URL(stream.url).origin, root.origin);
      const response = await fetch(stream.url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
      assert.equal(response.status, 200);
      assert.equal(digest(Buffer.from(await response.arrayBuffer())), digest(await readFile(file)));
      await report('start', false);
      await report('progress', true);
      const playing = await until(async () => {
        const target = await lookup();
        return target?.playing?.paused && target.playing;
      }, 'Paused remote audio');
      assert.equal(playing.itemId, first);
      assert.equal(playing.title, media.track.title);
      if (reportsOnlyOccurrence(kind, version)) assert.equal(playing.queue, undefined);
      else {
        assert.deepEqual(playing.queue, { index: 2, length: 3 });
        const reviewed = await controller.readDeviceQueue(id, playing.revision);
        assert.deepEqual(reviewed.entries.map(row => row.title), [songs[0].title, songs[1].title, songs[0].title]);
        assert.equal(new Set(reviewed.entries.map(row => row.queueId)).size, 3);
      }
      const request = { type: 'enqueue', placement: 'next', itemIds: [second, first] };
      const count = commands.length;
      assert.equal(playing.queueControls, true);
      await assert.rejects(send(request), /configuration-changed/);
      assert.equal(commands.length, count);
      assert.deepEqual(await send(request, playing.revision), request);
    } finally { await report('stop', true); }
    await receiver.setPlaybackReceiver(false);
    await until(async () => !await lookup(), 'Receiver unregistered');
    await assert.rejects(controller.sendDeviceCommand(id, { type: 'play', media: 'audio', itemId: first, position: 0 }), /device/);
  } finally { socket.close(); await receiver.signOut(); }
}
