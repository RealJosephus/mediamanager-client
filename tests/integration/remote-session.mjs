import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';

// An independently authenticated receiver. The controller must discover it via the
// source's real grants and deliver each command over the server's own WebSocket.
export async function verifyRemoteSession(t, { root, kind, plugin, username, password, itemId, sourceId, load, perform }) {
  const deviceId = randomUUID(), device = 'Receiver-' + deviceId.slice(0, 8);
  let authenticated;
  const receiver = await plugin.connectSource({ address: root.origin, username, password }, {
    deviceId, appVersion: '1.0', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'receiver'),
    fetch(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, root.origin);
      const headers = new Headers(init.headers);
      // Give this test device a unique display name without changing the source's
      // authentication scheme, endpoint selection or server compatibility logic.
      const key = kind === 'emby' ? 'X-Emby-Authorization' : 'Authorization';
      if (headers.has(key)) headers.set(key, headers.get(key).replace(/Device="[^"]*"/, 'Device="' + device + '"'));
      if (url.pathname.endsWith('/Sessions/Capabilities/Full')) authenticated = headers;
      return fetch(input, { ...init, headers });
    },
  });
  const socket = new WebSocket(receiver.realtime.url);
  const commands = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.MessageType === 'Playstate' || message.MessageType === 'GeneralCommand') commands.push(message);
  });
  const queue = { entries: [0, 1, 2].map(() => ({ itemId, queueId: randomUUID() })), index: 1, repeat: 'none', shuffled: false };
  const playback = { ItemId: itemId, MediaSourceId: sourceId, PlaySessionId: randomUUID().replaceAll('-', ''),
    NowPlayingQueue: queue.entries.map(entry => ({ Id: entry.itemId, PlaylistItemId: entry.queueId })),
    PlaylistItemId: queue.entries[queue.index].queueId, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default',
    PositionTicks: 10000000, CanSeek: true, VolumeLevel: 63, IsMuted: false, IsPaused: true, PlayMethod: 'DirectPlay',
    AudioStreamIndex: 1, SubtitleStreamIndex: -1 };
  let playing = false, stream;
  async function report(event) {
    if (stream) return receiver.update(stream.id, event, 1, true,
      { audio: playback.AudioStreamIndex, subtitle: playback.SubtitleStreamIndex }, false, undefined,
      { volume: playback.VolumeLevel, muted: playback.IsMuted, queue });
    // The SyncPlay database seed has a catalog entry without an on-disk video.
    const path = 'Sessions/Playing' + ({ start: '', progress: '/Progress', stop: '/Stopped' })[event];
    const response = await fetch(new URL(path, root), { method: 'POST', headers: authenticated,
      body: JSON.stringify(playback), signal: AbortSignal.timeout(8000) });
    assert.ok(response.ok, path + ' returned HTTP ' + response.status);
  }
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Receiver did not connect')), 8000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Receiver connection failed')); }, { once: true });
    });
    await receiver.setPlaybackReceiver(true, { volume: true, mute: true, audioTracks: true, subtitleTracks: true, messages: true, queueModes: true });
    if (kind !== 'mediamanager') {
      stream = await receiver.prepare(itemId, 0, plugin.playbackTypes, true, { mediaSourceId: sourceId });
      assert.deepEqual(stream.audioIndices, [1, 2]);
      assert.ok(stream.subtitleIndices.includes(3));
    }
    await report('start');
    playing = true;
    await report('progress');
    async function send(action, ...inputs) {
      let state, index;
      const deadline = Date.now() + 5000;
      do {
        state = await load();
        // Section identities persist across reordering. Commands belong to
        // the freshly authorized row and must come from its actual controls.
        const controls = state.schema.sections.filter(section => section.title.includes(device))
          .flatMap(section => section.fields).filter(field => field.kind === 'danger-action' && field.id.startsWith(action + ':'));
        assert.ok(controls.length <= 1);
        index = controls[0]?.id.split(':')[1];
        if (index) break;
        if (Date.now() >= deadline) {
          t.diagnostic(JSON.stringify(state.schema.sections.filter(section => section.title.includes(device))
            .flatMap(section => section.fields.map(field => field.id))));
          assert.fail('Receiver did not offer ' + action);
        }
        await delay(100);
      } while (true);
      const values = Object.fromEntries(inputs.map(([field, value]) => [field + ':' + index, value]));
      const offset = commands.length;
      const result = await perform(state, action + ':' + index, values);
      assert.equal(result.outcome, 'completed');
      const delivered = Date.now() + 5000;
      while (commands.length === offset && Date.now() < delivered) await delay(15);
      assert.equal(commands.length, offset + 1, 'socket delivery of ' + action);
      return commands[offset];
    }
    const text = 'Screening room <2> & lobby';
    // The form submits all three visible controls, including the default
    // manual dismissal time. Exercise required-field validation in the hub.
    const notice = await send('notify', ['messageTitle', ''], ['message', text], ['messageSeconds', 0]);
    assert.equal(notice.MessageType, 'GeneralCommand');
    assert.equal(notice.Data.Name, 'DisplayMessage');
    assert.equal(notice.Data.Arguments.Text, text);
    const decoded = await receiver.decodeDeviceCommand(notice);
    assert.equal(decoded?.type, 'message');
    assert.equal(decoded.text, text);
    if (kind !== 'emby') assert.equal(decoded.title, 'Message from Server');
    const temporary = await send('notify', ['messageTitle', 'Lobby'], ['message', 'Ready\nfor playback'], ['messageSeconds', 5]);
    assert.deepEqual(await receiver.decodeDeviceCommand(temporary), {
      type: 'message', title: 'Lobby', text: 'Ready\nfor playback', timeoutMs: 5000,
    });
    for (const direction of ['next', 'previous']) {
      const step = await send(direction);
      assert.equal(step.MessageType, 'Playstate');
      assert.deepEqual(await receiver.decodeDeviceCommand(step), { type: direction });
      queue.index += direction === 'next' ? 1 : -1;
      playback.PlaylistItemId = queue.entries[queue.index].queueId;
      await report('progress');
    }
    for (const [mode, wire] of [['all', 'RepeatAll'], ['one', 'RepeatOne'], ['none', 'RepeatNone']]) {
      const result = await send('setRepeat', ['repeatMode', mode]);
      assert.deepEqual(await receiver.decodeDeviceCommand(result), { type: 'repeat', mode });
      queue.repeat = mode;
      playback.RepeatMode = wire;
      await report('progress');
    }
    if (kind !== 'emby') for (const enabled of [true, false]) {
      assert.deepEqual(await receiver.decodeDeviceCommand(await send('shuffle')), { type: 'shuffle', enabled });
      queue.shuffled = enabled;
      queue.entries.reverse();
      playback.NowPlayingQueue.reverse();
      playback.PlaybackOrder = enabled ? 'Shuffle' : 'Default';
      await report('progress');
    }
    const seek = await send('seek', ['position', 2.75]);
    assert.equal(seek.MessageType, 'Playstate');
    assert.equal(seek.Data.Command, 'Seek');
    assert.equal(Number(seek.Data.SeekPositionTicks), 27500000);
    const volume = await send('setVolume', ['volume', 36]);
    assert.equal(volume.MessageType, 'GeneralCommand');
    assert.equal(volume.Data.Name, 'SetVolume');
    assert.equal(String(volume.Data.Arguments.Volume), '36');
    assert.equal((await send('mute')).Data.Name, 'Mute');
    playback.IsMuted = true;
    await report('progress');
    assert.equal((await send('mute')).Data.Name, 'Unmute');
    for (const [kind, index] of [['audio', 2], ['subtitle', 3], ['subtitle', -1]]) {
      const audio = kind === 'audio';
      const message = await send(audio ? 'setAudioTrack' : 'setSubtitleTrack', [kind + 'Track', String(index)]);
      assert.equal(message.MessageType, 'GeneralCommand');
      assert.equal(message.Data.Name, audio ? 'SetAudioStreamIndex' : 'SetSubtitleStreamIndex');
      assert.equal(String(message.Data.Arguments.Index), String(index));
      const command = await receiver.decodeDeviceCommand(message);
      assert.deepEqual(command, { type: kind + '-track', index });
      if (audio) playback.AudioStreamIndex = index;
      else playback.SubtitleStreamIndex = index;
      await report('progress');
    }
    if (kind === 'mediamanager') {
      const state = await load();
      const row = state.schema.sections.find(section => section.id.startsWith('client:') && section.title.includes(device));
      assert.ok(row);
      const stop = row.fields.find(field => field.id.startsWith('stop:'));
      assert.ok(stop);
      const offset = commands.length;
      playback.PlaylistItemId = playback.NowPlayingQueue[0].PlaylistItemId;
      await report('progress');
      await assert.rejects(perform(state, stop.id, {}), /configuration-changed/);
      assert.equal(commands.length, offset);
      assert.equal(Number((await send('seek', ['position', 1])).Data.SeekPositionTicks), 10000000);
    }
  } finally {
    socket.close();
    try { if (playing) await report('stop'); }
    finally { await receiver.signOut(); }
  }
}
