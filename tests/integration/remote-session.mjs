import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';

// In the pinned upstream builds SessionManager stores the full reported
// queue on stop, but only PlaylistItemId during active playback.
export function reportsOnlyOccurrence(kind, version) {
  return kind === 'jellyfin' && /^(?:12\.4|13\.0\.0)(?:\.|$)/.test(version);
}

export async function connectReceiver({ root, kind, plugin, username, password }) {
  const deviceId = randomUUID(), device = 'Receiver-' + deviceId.slice(0, 8);
  let authenticated, capabilities;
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
      if (url.pathname.endsWith('/Sessions/Capabilities/Full')) {
        authenticated = headers;
        capabilities = { url, body: JSON.parse(init.body) };
      }
      return fetch(input, { ...init, headers });
    },
  });
  const socket = new WebSocket(receiver.realtime.url);
  const commands = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (['Playstate', 'GeneralCommand', 'Play'].includes(message.MessageType)) commands.push(message);
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Receiver did not connect')), 8000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Receiver connection failed')); }, { once: true });
    });
    // This isolated screen can offer navigation in addition to the controls
    // advertised by a production player. Keep production input disabled.
    async function enableScreen() {
      const { url, body } = capabilities;
      const supported = ['MoveUp', 'Select', 'SendString', 'ToggleFullscreen'];
      assert.ok(supported.every(command => !body.SupportedCommands.includes(command)));
      const response = await fetch(url, { method: 'POST', headers: authenticated, signal: AbortSignal.timeout(8000),
        body: JSON.stringify({ ...body, SupportedCommands: [...body.SupportedCommands, ...supported] }) });
      assert.ok(response.ok, 'Screen registration returned HTTP ' + response.status);
    }
    return { receiver, deviceId, device, socket, commands, headers: () => authenticated, enableScreen };
  } catch (error) {
    socket.close();
    await receiver.signOut();
    throw error;
  }
}

// An independently authenticated receiver. The controller must discover it via the
// source's real grants and deliver each command over the server's own WebSocket.
export async function verifyRemoteSession(t, { root, kind, version, plugin, username, password, itemId, sourceId, load, perform,
  controller, titles, remoteController = controller }) {
  const { receiver, deviceId, device, socket, commands, headers, enableScreen } = await connectReceiver({ root, kind, plugin, username, password });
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
    const response = await fetch(new URL(path, root), { method: 'POST', headers: headers(),
      body: JSON.stringify(playback), signal: AbortSignal.timeout(8000) });
    assert.ok(response.ok, path + ' returned HTTP ' + response.status);
  }
  try {
    const controls = { volume: true, mute: true, audioTracks: true, subtitleTracks: true, messages: true,
      queueModes: true, queueEdits: true };
    await receiver.setPlaybackReceiver(true, controls);
    await enableScreen();
    const screen = async (active, enabled = true) => {
      const deadline = AbortSignal.timeout(8000);
      for (;;) {
        const row = (await remoteController.listPlaybackDevices()).find(entry => entry.name === device);
        if (row && !!row.playing === active && !!row.remote === enabled) return row;
        await delay(50, undefined, { signal: deadline });
      }
    };
    const input = { type: 'remote-text', text: ' 日本語 + 🎥 & <1> ' };
    const key = value => ({ type: 'remote-key', key: value });
    async function deliver(screen, command, name, expected) {
      const offset = commands.length;
      await remoteController.sendDeviceCommand(screen.id, command, screen.remote.revision);
      const deadline = AbortSignal.timeout(8000);
      while (commands.length === offset) await delay(15, undefined, { signal: deadline });
      assert.equal(commands.length, offset + 1);
      const message = commands[offset];
      assert.equal(message.MessageType, 'GeneralCommand');
      assert.equal(message.Data.Name, name);
      if (command.type === 'remote-text') assert.equal(message.Data.Arguments.String, command.text);
      assert.deepEqual(await receiver.decodeDeviceCommand(message), expected);
    }
    const idle = await screen(false);
    assert.deepEqual(idle.remote.keys, ['up', 'select']);
    assert.equal(idle.remote.text, true);
    await deliver(idle, key('up'), 'MoveUp');
    await deliver(idle, key('select'), 'Select');
    await deliver(idle, input, 'SendString');
    if (kind !== 'mediamanager') {
      stream = await receiver.prepare(itemId, 0, plugin.playbackTypes, true, { mediaSourceId: sourceId });
      assert.deepEqual(stream.audioIndices, [1, 2]);
      assert.ok(stream.subtitleIndices.includes(3));
    }
    await report('start');
    playing = true;
    await report('progress');
    const video = await screen(true);
    assert.equal(video.id, idle.id);
    assert.deepEqual(video.remote.keys, ['up', 'select', 'fullscreen']);
    const offset = commands.length;
    await assert.rejects(remoteController.sendDeviceCommand(idle.id, input, idle.remote.revision), /configuration-changed/);
    await deliver(video, key('fullscreen'), 'ToggleFullscreen', { type: 'toggle-fullscreen' });
    await receiver.setPlaybackReceiver(true, controls);
    await screen(true, false);
    await assert.rejects(remoteController.sendDeviceCommand(video.id, input, video.remote.revision), /configuration-changed/);
    assert.equal(commands.length, offset + 1);
    await receiver.setPlaybackReceiver(true, { ...controls, statistics: true, onScreenDisplay: true, fullscreen: true });
    const overlays = await screen(true);
    assert.deepEqual(overlays.remote.keys, ['osd', 'stats', 'fullscreen']);
    await deliver(overlays, key('stats'), 'ToggleStats', { type: 'toggle-stats' });
    await deliver(overlays, key('osd'), 'ToggleOsd', { type: 'toggle-osd' });
    assert.deepEqual(await receiver.decodeDeviceCommand(await send('stats')), { type: 'toggle-stats' });
    assert.deepEqual(await receiver.decodeDeviceCommand(await send('osd')), { type: 'toggle-osd' });
    assert.deepEqual(await receiver.decodeDeviceCommand(await send('fullscreen')), { type: 'toggle-fullscreen' });
    await receiver.setPlaybackReceiver(true, controls);
    await screen(true, false);
    await assert.rejects(remoteController.sendDeviceCommand(overlays.id, key('stats'), overlays.remote.revision), /configuration-changed/);
    assert.equal(commands.length, offset + 6);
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
    if (controller && reportsOnlyOccurrence(kind, version)) {
      await t.test('Jellyfin ' + version + ' retains occurrence checks without exposing an active queue', async () => {
        const remote = async () => {
          const response = await fetch(new URL('Sessions', root), { headers: headers(), signal: AbortSignal.timeout(8000) });
          assert.ok(response.ok);
          const row = (await response.json()).find(value => value.DeviceId === deviceId);
          assert.equal(row.PlaylistItemId, queue.entries[queue.index].queueId);
          assert.deepEqual(row.NowPlayingQueue, []);
          const target = (await controller.listPlaybackDevices()).find(value => value.id === row.Id);
          assert.ok(target?.playing?.revision);
          assert.equal(target.playing.queue, undefined);
          assert.equal(target.playing.queueControls, true);
          await assert.rejects(controller.readDeviceQueue(target.id, target.playing.revision), /configuration-changed/);
          return target;
        };
        const initial = await remote();
        const offset = commands.length;
        queue.index = 2;
        await report('progress');
        const target = await remote();
        assert.notEqual(initial.playing.revision, target.playing.revision);
        await assert.rejects(controller.sendDeviceCommand(target.id, { type: 'next' }, initial.playing.revision), /configuration-changed/);
        assert.equal(commands.length, offset);
        const other = [...titles.keys()].find(id => id !== itemId);
        assert.ok(other);
        const order = { itemIds: [other, itemId], index: 1 };
        await controller.sendDeviceCommand(target.id, { type: 'play', itemId, position: 0, queue: order }, target.playing.revision);
        const deadline = Date.now() + 5000;
        while (commands.length === offset && Date.now() < deadline) await delay(15);
        assert.equal(commands.length, offset + 1);
        const selected = await receiver.decodeDeviceCommand(commands[offset]);
        assert.equal(selected.type, 'play');
        assert.equal(selected.itemId, itemId);
        assert.deepEqual(selected.queue, order);
      });
    } else if (controller) await t.test('a second login reviews the reported order and addresses individual occurrences', async () => {
      await verifyQueue({ kind, controller, receiver, device, titles, itemId, sourceId, queue, report, commands });
    });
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

async function verifyQueue({ kind, controller, receiver, device, titles, itemId, sourceId, queue, report, commands }) {
  const [other] = [...titles.keys()].filter(id => id !== itemId);
  assert.ok(other);
  const review = async () => {
    const target = (await controller.listPlaybackDevices()).find(row => row.name === device);
    assert.ok(target?.playing?.revision);
    const { id, playing: { revision } } = target;
    assert.deepEqual(target.playing.queue, { index: queue.index, length: queue.entries.length });
    const data = await controller.readDeviceQueue(id, revision);
    assert.equal(data.index, queue.index);
    assert.deepEqual(data.entries.map(row => row.title), queue.entries.map(row => titles.get(row.itemId)));
    assert.equal(new Set(data.entries.map(row => row.queueId)).size, queue.entries.length);
    for (const entry of queue.entries) assert.ok(!JSON.stringify(data).includes(entry.queueId));
    const edit = command => controller.editDeviceQueue(id, revision, data.revision, command);
    async function send(command) {
      const offset = commands.length;
      await edit(command);
      await assert.rejects(edit(command), /configuration-changed/);
      const deadline = Date.now() + 5000;
      while (commands.length === offset && Date.now() < deadline) await delay(15);
      assert.equal(commands.length, offset + 1);
      return receiver.decodeDeviceCommand(commands[offset]);
    }
    return { data, edit, send };
  };
  const copies = await review();
  const controls = ({ data }) => [data.select, data.move, data.remove];
  if (kind === 'emby') {
    assert.deepEqual(controls(copies), ['direct', 'direct', true]);
    const selected = queue.entries[2];
    assert.deepEqual(await copies.send({ type: 'select-entry', queueId: copies.data.entries[2].queueId }),
      { type: 'select-entry', queueId: selected.queueId });
    queue.index = 2;
    await report('progress');
    const move = await review();
    assert.deepEqual(await move.send({ type: 'move-entry', queueId: move.data.entries[2].queueId, index: 0 }),
      { type: 'move-entry', queueId: selected.queueId, index: 0 });
    queue.entries.unshift(queue.entries.pop());
    queue.index = 0;
    await report('progress');
    const remove = await review();
    assert.deepEqual(await remove.send({ type: 'remove-entries', queueIds: remove.data.entries.slice(1).map(row => row.queueId) }),
      { type: 'remove-entries', queueIds: queue.entries.slice(1).map(row => row.queueId) });
    queue.entries.splice(1);
    await report('progress');
    await review();
  } else {
    assert.deepEqual(controls(copies), [undefined, undefined, false]);
    await assert.rejects(copies.edit({ type: 'select-entry', queueId: copies.data.entries[0].queueId }), /forbidden/);
    queue.entries.splice(0, 3, { itemId: other, queueId: randomUUID() }, queue.entries[1]);
    await report('progress');
    const move = await review();
    assert.deepEqual(controls(move), ['restart', 'restart', false]);
    const reordered = await move.send({ type: 'move-entry', queueId: move.data.entries[1].queueId, index: 0 });
    assert.equal(reordered.type, 'play');
    assert.equal(reordered.itemId, itemId);
    assert.deepEqual([reordered.versionId, reordered.audio, reordered.subtitle, reordered.position], [sourceId, 2, -1, 0]);
    assert.deepEqual(reordered.queue, { itemIds: [itemId, other], index: 0 });
    queue.entries.reverse();
    queue.index = 0;
    await report('progress');
    const switchItem = await review();
    const requested = await switchItem.send({ type: 'select-entry', queueId: switchItem.data.entries[1].queueId });
    assert.equal(requested.type, 'play');
    assert.equal(requested.itemId, other);
    assert.deepEqual([requested.versionId, requested.audio, requested.subtitle], [undefined, undefined, undefined]);
    assert.deepEqual(requested.queue, { itemIds: [itemId, other], index: 1 });
  }
}
