import assert from 'node:assert/strict';
import test from 'node:test';
import { devicePlayback, playbackOutput } from '../../packages/plugins/device-playback.mjs';
import { connectSource as manager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as emby } from '../../packages/plugins/source-emby/catalog.mjs';
import { createMemoryBackend, createScopedStorage, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';

const user = '1'.repeat(32), movie = '2'.repeat(32), version = '3'.repeat(32);
const target = { Id: 'receiver', DeviceName: 'Living room', Client: 'TV', DeviceId: 'target', ServerId: 'server',
  UserId: user, PlayableMediaTypes: ['Video'], SupportsRemoteControl: true, IsActive: true,
  NowPlayingItem: { Id: movie, Name: 'Film', RunTimeTicks: 900000000, Path: 'private' },
  PlayState: { IsPaused: true, CanSeek: true, PositionTicks: 10000000 } };

test('a receiver exposes only the active video overlays and decodes commands from the owning account', async () => {
  const advertised: string[][] = [];
  const receiver = devicePlayback(async (path, init) => {
    assert.equal(path, 'Sessions/Capabilities/Full');
    advertised.push(JSON.parse(String(init?.body)).SupportedCommands);
    return new Response(null, { status: 204 });
  }, 'server', user, 'here')!;
  const controls = { volume: false, mute: false, statistics: true, onScreenDisplay: true, fullscreen: true };
  await receiver.setPlaybackReceiver(true, controls);
  await receiver.setPlaybackReceiver(true, { ...controls, onScreenDisplay: false, fullscreen: false });
  await receiver.setPlaybackReceiver(false, controls);
  assert.deepEqual(advertised, [['ToggleOsd', 'ToggleStats', 'ToggleFullscreen'], ['ToggleStats'], []]);
  const decode = (Name: string, ControllingUserId = user, ServerId = 'server') =>
    receiver.decodeDeviceCommand({ MessageType: 'GeneralCommand', ServerId, Data: { Name, ControllingUserId } });
  assert.deepEqual(decode('ToggleOsd'), { type: 'toggle-osd' });
  assert.deepEqual(decode('ToggleStats'), { type: 'toggle-stats' });
  assert.deepEqual(decode('ToggleFullscreen'), { type: 'toggle-fullscreen' });
  for (const name of ['ToggleOsd', 'ToggleStats', 'ToggleFullscreen']) {
    assert.equal(decode(name, 'another'), undefined);
    assert.equal(decode(name, ''), undefined);
    assert.equal(decode(name, user, 'other'), undefined);
  }
  for (const name of ['ToggleOsdMenu', 'TakeScreenshot', 'SendKey', 'GoHome']) assert.equal(decode(name), undefined);
});

test('screen input follows fresh account, receiver, item and capability checks without a keyboard grant', async () => {
  const advertised = ['SendString', 'MoveUp', 'Select', 'MoveUp', 'ToggleFullscreen', 'SendKey', 'TakeScreenshot'];
  const idle = { ...target, NowPlayingItem: undefined, PlayState: undefined, SupportedCommands: advertised };
  let rows: unknown[] = [idle];
  const writes: unknown[] = [];
  const open = () => devicePlayback(async (path, init) => {
    if (path === 'Sessions?controllableByUserId=' + user) {
      assert.equal(init?.cache, 'no-store');
      return Response.json(rows);
    }
    assert.equal(path, 'Sessions/receiver/Command');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  }, 'server', user, 'here')!;
  const controller = open();
  const read = async () => (await controller.listPlaybackDevices())[0]!.remote;
  const remote = (await read())!;
  assert.ok(remote.revision);
  assert.deepEqual(remote.keys, ['up', 'select']);
  assert.equal(remote.text, true);
  const input = { type: 'remote-text', text: ' 日本語 + film 🎥 & <1> ' } as const;
  const key = { type: 'remote-key', key: 'up' } as const;
  const send = (revision: string) => controller.sendDeviceCommand(target.Id, input, revision);
  await assert.rejects(controller.sendDeviceCommand(target.Id, key), /configuration-changed/);
  await assert.rejects(open().sendDeviceCommand(target.Id, input, remote.revision), /configuration-changed/);
  for (const bad of ['fullscreen', 'SendKey', 'TakeScreenshot', 'constructor', '__proto__']) {
    await assert.rejects(controller.sendDeviceCommand(target.Id, { ...key, key: bad as 'up' }, remote.revision), /configuration-changed/);
  }
  for (const text of ['', '\n', '\ud800', 'a'.repeat(513)]) {
    await assert.rejects(controller.sendDeviceCommand(target.Id, { ...input, text }, remote.revision), /configuration-changed/);
  }
  rows = [{ ...idle, SupportedCommands: [...advertised].reverse() }];
  await controller.sendDeviceCommand(target.Id, key, remote.revision);
  await send(remote.revision);
  const video = { ...target, SupportedCommands: advertised, NowPlayingItem: { ...target.NowPlayingItem, MediaType: 'Video' } };
  rows = [video];
  await assert.rejects(send(remote.revision), /configuration-changed/);
  const active = (await read())!;
  assert.deepEqual(active.keys, ['up', 'select', 'fullscreen']);
  rows = [{ ...video, PlayState: { ...target.PlayState, PositionTicks: 15000000 } }];
  await controller.sendDeviceCommand(target.Id, { ...key, key: 'fullscreen' }, active.revision);
  rows = [{ ...video, NowPlayingItem: { ...video.NowPlayingItem, MediaType: 'Audio' } }];
  assert.deepEqual((await read())!.keys, ['up', 'select']);
  for (const changes of [[{ ...idle, UserId: 'other' }], [{ ...idle, ServerId: 'other' }], [idle, idle],
    [{ ...idle, IsActive: false }], [{ ...idle, SupportsRemoteControl: false }], [{ ...idle, DeviceId: 'here' }],
    [{ ...idle, DeviceId: 'swapped' }], [{ ...idle, DeviceName: 'Another room' }],
    [{ ...idle, SupportedCommands: ['MoveUp'] }], [{ ...idle, SupportedCommands: ['SendKey'] }],
    [{ ...idle, SupportedCommands: ['SendString'] }], [{ ...idle, NowPlayingItem: { Name: 'Unknown' } }], []]) {
    rows = [idle];
    const revision = (await read())!.revision;
    rows = changes;
    await assert.rejects(send(revision), /configuration-changed|device/);
    rows = [idle];
    await assert.rejects(send(revision), /configuration-changed/);
  }
  assert.deepEqual(writes, [{ Name: 'MoveUp' }, { Name: 'SendString', Arguments: { String: input.text } }, { Name: 'ToggleFullscreen' }]);
  for (const data of writes.slice(0, 2)) assert.equal(controller.decodeDeviceCommand({
    MessageType: 'GeneralCommand', Data: { ControllingUserId: user, ...data as object },
  }), undefined);
  assert.deepEqual(controller.decodeDeviceCommand({ MessageType: 'GeneralCommand',
    Data: { ControllingUserId: user, ...writes[2] as object } }), { type: 'toggle-fullscreen' });
});

test('displaying details reads the current catalog and rechecks the idle session and account before sending', async () => {
  const idle = { ...target, SupportedCommands: ['DisplayContent'], NowPlayingItem: undefined };
  let rows: unknown[] = [idle], item = movie;
  const log: string[] = [], writes: unknown[] = [];
  const api = devicePlayback(async (path, init) => {
    log.push(path.split('?')[0]!);
    if (path === 'Users/' + user + '/Items/' + movie) {
      assert.equal(init?.cache, 'no-store');
      return Response.json({ Id: item, Name: 'Current title', Type: 'Movie', Path: 'private', ImageUrl: 'ignored' });
    }
    if (path.startsWith('Sessions?')) return Response.json(rows);
    assert.equal(path, 'Sessions/receiver/Command');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller')!;
  const send = (itemId = movie) => api.sendDeviceCommand(target.Id, { type: 'preview', itemId });
  assert.ok((await api.listPlaybackDevices())[0]?.canPreview);
  log.length = 0;
  await send();
  assert.deepEqual(log, ['Users/' + user + '/Items/' + movie, 'Sessions', 'Sessions/receiver/Command']);
  await assert.rejects(send('../private'), /item/);
  item = version;
  await assert.rejects(send(), /item/);
  item = movie;
  for (const changed of [{ ...idle, SupportedCommands: [] }, { ...target, SupportedCommands: idle.SupportedCommands },
    { ...idle, UserId: version }, { ...idle, ServerId: 'elsewhere' }, { ...idle, IsActive: false }]) {
    rows = [changed];
    assert.equal((await api.listPlaybackDevices())[0]?.canPreview, undefined);
    await assert.rejects(send(), /configuration-changed|device/);
  }
  assert.deepEqual(writes, [{ Name: 'DisplayContent', Arguments: { ItemId: movie, ItemName: 'Current title', ItemType: 'Movie' } }]);
});

test('receiver reviews expire across repeated queue entries, live leases, reordered reads and reconnects', async () => {
  const receiver = { ...target, PlaylistItemId: 'first-private',
    PlayState: { ...target.PlayState, MediaSourceId: movie, PlaySessionId: '', LiveStreamId: '' } };
  const delayed = Promise.withResolvers<Response>();
  const writes: string[] = [];
  let blocked = false;
  const open = () => devicePlayback(async (path, init) => {
    if (init?.method === 'POST') {
      writes.push(path);
      return new Response(null, { status: 204 });
    }
    assert.equal(init?.cache, 'no-store');
    return blocked ? delayed.promise : Response.json([receiver]);
  }, 'server', user, 'controller')!;
  const controller = open();
  const review = async () => {
    const [row] = await controller.listPlaybackDevices();
    assert.doesNotMatch(JSON.stringify(row), /private/);
    return row!.playing!.revision!;
  };
  const stop = (revision: string) => controller.sendDeviceCommand(target.Id, { type: 'stop' }, revision);
  const first = await review();
  receiver.PlayState.PositionTicks += 1000000;
  assert.equal(await review(), first);
  await assert.rejects(open().sendDeviceCommand(target.Id, { type: 'stop' }, first), /configuration-changed/);
  receiver.PlaylistItemId = 'second-private';
  await assert.rejects(stop(first), /configuration-changed/);
  const second = await review();
  receiver.PlayState.LiveStreamId = 'live-private';
  await assert.rejects(stop(second), /configuration-changed/);
  const live = await review();
  const old = Response.json([receiver]);
  blocked = true;
  const sending = stop(live);
  blocked = false;
  receiver.PlayState.LiveStreamId = 'next-private';
  const next = await review();
  delayed.resolve(old);
  await assert.rejects(sending, /configuration-changed/);
  assert.deepEqual(writes, []);
  await stop(next);
  assert.deepEqual(writes, ['Sessions/receiver/Playing/Stop']);
});

for (const [name, connect] of [['MediaManager', manager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(name + ' announces and drives only same-account receivers under the original mount', async () => {
    const calls: { url: URL; body?: string }[] = [];
    const song = { Id: movie, Name: 'Sonata', Artists: ['Luna'], Type: 'Audio', MediaType: 'Audio', RunTimeTicks: 150000000,
      MediaSources: [{ Id: version }], Path: 'private-file', NormalizationGain: -4, PlayAccess: 'Full' };
    let devices = [target, { ...target, Id: 'sender', DeviceId: 'phone' }, { ...target, Id: 'other', UserId: '4'.repeat(32) },
      { ...target, Id: 'inactive', IsActive: false }, { ...target, Id: 'audio', PlayableMediaTypes: ['Audio'] },
      { ...target, Id: 'elsewhere', ServerId: 'other' }, { ...target, Id: 'unavailable', SupportsRemoteControl: false }];
    const session: SourceSession = await connect({ address: 'https://movie.test/mount', username: 'Alice', password: 'pass' }, {
      appVersion: '1', deviceId: 'phone', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source', 'slot'),
      async fetch(input, init) {
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://movie.test');
        assert.ok(url.pathname.startsWith('/mount/'));
        assert.ok(!url.href.includes('private-token'));
        if (url.pathname.endsWith('/Users/AuthenticateByName'))
          return Response.json({ AccessToken: 'private-token', ServerId: 'server', User: { Id: user, Name: 'Alice' } });
        if (url.pathname.endsWith('/Users/' + user + '/Items/' + movie)) return Response.json(song);
        if (url.pathname.endsWith('/Sessions')) {
          assert.equal(url.searchParams.get('controllableByUserId'), user);
          return Response.json(devices);
        }
        if (url.pathname.includes('/Sessions/')) {
          assert.equal(init?.method, 'POST');
          calls.push({ url, body: init?.body == null ? undefined : String(init.body) });
          return new Response(null, { status: 204 });
        }
        return Response.json({});
      },
    });
    const socket = new URL(session.realtime!.url);
    const media = await session.receiverMedia!(movie, version);
    assert.equal(media.kind, 'audio');
    assert.equal(media.track.title, song.Name);
    assert.equal(media.track.replayGainDb, -4);
    assert.equal(media.track.duration, 15);
    assert.equal(media.track.artist, 'Luna');
    assert.equal(media.versionId, version);
    assert.doesNotMatch(JSON.stringify(media), /private/);
    const preview = await session.receiverPreview!(movie, AbortSignal.timeout(2000));
    assert.equal(preview.kind, 'track');
    assert.equal(preview.title, song.Name);
    assert.doesNotMatch(JSON.stringify(preview), /private/);
    await assert.rejects(session.receiverPreview!(movie, AbortSignal.abort()), /forbidden/);
    song.Id = version;
    await assert.rejects(session.receiverPreview!(movie), /forbidden/);
    song.Id = movie;
    await assert.rejects(session.receiverMedia!(movie, user), /version-unavailable/);
    song.PlayAccess = 'None';
    await assert.rejects(session.receiverMedia!(movie, version), /forbidden/);
    assert.equal(socket.searchParams.get(name === 'Emby' ? 'api_key' : 'ApiKey'), 'private-token');
    assert.equal(socket.searchParams.has(name === 'Emby' ? 'ApiKey' : 'api_key'), false);
    const [device] = await session.listPlaybackDevices!();
    assert.equal((await session.listPlaybackDevices!()).length, 1);
    const [audioReceiver] = await session.listPlaybackDevices!('audio');
    assert.equal(audioReceiver?.id, 'audio');
    assert.ok(audioReceiver.playing?.revision);
    await assert.rejects(session.sendDeviceCommand!('audio', { type: 'play', itemId: movie, position: 0 }), /device/);
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'play', media: 'audio', itemId: movie, position: 0 }), /device/);
    await assert.rejects(session.sendDeviceCommand!('audio', { type: 'play', media: 'audio', itemId: movie, position: 0, subtitle: 1 }), /track/);
    await session.sendDeviceCommand!('audio', { type: 'play', media: 'audio', itemId: version, position: 14.5,
      queue: { itemIds: [movie, version, movie], index: 1 } });
    assert.deepEqual(Object.fromEntries(calls.at(-1)!.url.searchParams), {
      playCommand: 'PlayNow', itemIds: [movie, version, movie].join(','), startIndex: '1', startPositionTicks: '145000000',
    });
    await session.sendDeviceCommand!('audio', { type: 'enqueue', media: 'audio', itemIds: [movie], placement: 'next' }, audioReceiver.playing.revision);
    assert.equal(calls.at(-1)!.url.searchParams.get('playCommand'), 'PlayNext');
    await session.sendDeviceCommand!('audio', { type: 'pause' }, audioReceiver.playing.revision);
    assert.ok(calls.at(-1)!.url.pathname.endsWith('/Sessions/audio/Playing/Pause'));
    const total = calls.length;
    assert.equal(total, 3);
    devices.find(entry => entry.Id === 'audio')!.PlayableMediaTypes = ['Video'];
    await assert.rejects(session.sendDeviceCommand!('audio', { type: 'play', media: 'audio', itemId: movie, position: 0 }), /device/);
    await assert.rejects(session.sendDeviceCommand!('audio', { type: 'stop' }, audioReceiver.playing.revision), /configuration-changed/);
    assert.equal(calls.length, total);
    devices = devices.filter(entry => entry.Id !== 'audio');
    assert.ok(device?.playing?.revision);
    assert.deepEqual(device.playing, { itemId: movie, title: 'Film', paused: true, position: 1, duration: 90, canSeek: true,
      revision: device.playing.revision, queueControls: true });
    assert.equal(JSON.stringify(device).includes('private'), false);
    await session.setPlaybackReceiver!(true, { audioPlayback: true, volume: false, mute: false });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).PlayableMediaTypes, ['Video', 'Audio']);
    assert.equal(JSON.parse(calls.at(-1)!.body!).SupportsMediaControl, true);
    await session.sendDeviceCommand!('receiver', { type: 'play', itemId: movie, versionId: version, position: 3.125, audio: 2, subtitle: -1 });
    const sent = calls.at(-1)!;
    assert.ok(sent.url.pathname.endsWith('/Sessions/receiver/Playing'));
    assert.equal(sent.body, undefined);
    assert.deepEqual(Object.fromEntries(sent.url.searchParams), { itemIds: movie, playCommand: 'PlayNow', startPositionTicks: '31250000',
      mediaSourceId: version, audioStreamIndex: '2', subtitleStreamIndex: '-1' });
    await session.sendDeviceCommand!('receiver', { type: 'seek', position: 4.5 });
    assert.equal(calls.at(-1)!.url.searchParams.get('seekPositionTicks'), '45000000');
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'seek', position: 99 }), /position/);
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'play', itemId: 'https://other.example/private', position: 0 }), /item/);
    devices = [];
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'stop' }), /device/);
    await session.setPlaybackReceiver!(false);
    assert.equal(JSON.parse(calls.at(-1)!.body!).SupportsMediaControl, false);
    assert.equal(calls.length, total + 4);
    await session.setPlaybackReceiver!(true, { volume: false, mute: false, itemPreviews: true });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).SupportedCommands, ['DisplayContent']);
    const mirror = (ItemId: unknown, ControllingUserId = user, ServerId = 'server') =>
      session.decodeDeviceCommand!({ MessageType: 'GeneralCommand', ServerId, Data: { Name: 'DisplayContent', ControllingUserId,
        Arguments: { ItemId, ItemName: 'Untrusted', Url: 'https://other.invalid/private', ItemType: 'Movie' } } });
    assert.deepEqual(await mirror(movie), { type: 'preview', itemId: movie });
    assert.deepEqual(await mirror(42), name === 'Emby' ? { type: 'preview', itemId: '42' } : undefined);
    assert.equal(await mirror(movie, 'other'), undefined);
    assert.equal(await mirror(movie, user, 'other'), undefined);
    for (const id of [null, 0, '0'.repeat(32), 'a/b', 'https://other.invalid/movie', [movie]]) assert.equal(await mirror(id), undefined);
    await session.setPlaybackReceiver!(true, { volume: false, mute: false, queueModes: true });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).SupportedCommands,
      ['SetRepeatMode', name === 'Emby' ? 'SetShuffle' : 'SetShuffleQueue']);
    await session.setPlaybackReceiver!(true, { volume: false, mute: false, queueEdits: true });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).SupportedCommands,
      name !== 'Jellyfin' ? ['SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist'] : []);
    assert.equal(calls.at(-1)!.url.pathname.includes('/emby/Sessions/'), name !== 'Jellyfin');
    const playItems = (ItemIds: unknown, PlayCommand = 'PlayNow', ControllingUserId = user) =>
      session.decodeDeviceCommand!({ MessageType: 'Play', Data: { ControllingUserId, ItemIds, PlayCommand,
        MediaSourceId: '6', StartPositionTicks: 25000000, StartIndex: 2 } });
    const itemIds = ['6', '7', '6'];
    assert.deepEqual(await playItems([6, 7, 6]), name === 'Emby' ?
      { type: 'play', itemId: '6', position: 2.5, versionId: '6', audio: undefined, subtitle: undefined,
        queue: { itemIds, index: 2 } } : undefined);
    for (const [command, placement] of [['PlayLast', 'last'], ['PlayNext', 'next']] as const) {
      assert.deepEqual(await playItems([6, 7, 6], command), name === 'Emby' ? { type: 'enqueue', placement, itemIds } : undefined);
      assert.deepEqual(await playItems(itemIds, command), { type: 'enqueue', placement, itemIds });
      assert.equal(await playItems([6, 7, 6], command, 'other'), undefined);
      for (const invalid of [-1, 0, 0.1, null, {}, '7', Number.MAX_SAFE_INTEGER + 1, NaN, Infinity]) {
        assert.equal(await playItems([6, invalid, 6], command), undefined);
      }
    }
    const edit = (Name: string, args: object, controller = user, ServerId = 'server') =>
      session.decodeDeviceCommand!({ MessageType: 'GeneralCommand', ServerId, Data: { ControllingUserId: controller, Name, Arguments: args } });
    const queueId = 'entry-2', select = { PlaylistItemId: queueId };
    assert.deepEqual(await edit('SetCurrentPlaylistItem', select), name === 'Jellyfin' ? undefined : { type: 'select-entry', queueId });
    for (const NewIndex of ['2', 2]) assert.deepEqual(await edit('MovePlaylistItem', { ...select, NewIndex }),
      name === 'Jellyfin' ? undefined : { type: 'move-entry', queueId, index: 2 });
    assert.deepEqual(await edit('RemoveFromPlaylist', { PlaylistItemIds: 'entry-2,entry-1' }),
      name === 'Jellyfin' ? undefined : { type: 'remove-entries', queueIds: ['entry-2', 'entry-1'] });
    assert.equal(await edit('SetCurrentPlaylistItem', select, 'other'), undefined);
    assert.equal(await edit('SetCurrentPlaylistItem', select, user, 'other'), undefined);
    for (const NewIndex of [2.4, '2e3', '-1', null, [], ' 1', 2147483648]) {
      assert.equal(await edit('MovePlaylistItem', { ...select, NewIndex }), undefined);
    }
    for (const PlaylistItemIds of ['entry,entry', 'entry,', 'a, b', ['a'], 1, '']) {
      assert.equal(await edit('RemoveFromPlaylist', { PlaylistItemIds }), undefined);
    }
    const shuffle = await session.decodeDeviceCommand!({ MessageType: 'GeneralCommand', Data: {
      ControllingUserId: user, Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' },
    } });
    assert.deepEqual(shuffle, name === 'Emby' ? undefined : { type: 'shuffle', enabled: false });
    const relative = (SeekPositionTicks: unknown) => session.decodeDeviceCommand!({ MessageType: 'Playstate',
      Data: { ControllingUserId: user, Command: 'SeekRelative', SeekPositionTicks } });
    assert.deepEqual(await relative('-12500000'), name === 'Emby' ? { type: 'seek-relative', offset: -1.25 } : undefined);
    assert.deepEqual(await relative(12500000), name === 'Emby' ? { type: 'seek-relative', offset: 1.25 } : undefined);
    for (const invalid of ['-2e5', '-0.125', ' -2', 0.1, null, {}, 2 ** 53]) assert.equal(await relative(invalid), undefined);
    for (const value of [true, false, 'True', 'false', 1, 'Shuffle', null]) {
      const received = await session.decodeDeviceCommand!({ MessageType: 'GeneralCommand', Data: {
        ControllingUserId: user, Name: 'SetShuffle', Arguments: { Shuffle: value },
      } });
      assert.deepEqual(received, name === 'Emby' && typeof value !== 'number' && value !== 'Shuffle' && value !== null
        ? { type: 'shuffle', enabled: value === true || value === 'True' } : undefined);
    }
    await session.setPlaybackReceiver!(true, { volume: true, mute: true });
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!).SupportedCommands,
      ['SetVolume', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute']);
    assert.ok(session.realtime?.deviceMessageTypes?.includes('GeneralCommand'));
    const speaker = { ...target, SupportedCommands: ['SetVolume', 'Mute', 'Unmute'],
      PlayState: { ...target.PlayState, MediaSourceId: version, IsMuted: false, VolumeLevel: 37 } };
    devices = [speaker];
    const playing = (await session.listPlaybackDevices!())[0]!.playing!;
    const sound = playing.sound!;
    assert.equal(sound.volume, 37);
    assert.equal(sound.mute, 'mute');
    assert.equal(sound.setVolume, true);
    await session.sendDeviceCommand!('receiver', { type: 'volume', level: 71 }, playing.revision);
    assert.ok(calls.at(-1)!.url.pathname.endsWith('/Sessions/receiver/Command'));
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!), { Name: 'SetVolume', Arguments: { Volume: '71' } });
    await session.sendDeviceCommand!('receiver', { type: 'mute' }, playing.revision);
    assert.deepEqual(JSON.parse(calls.at(-1)!.body!), { Name: 'Mute' });
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'unmute' }), /forbidden/);
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'volume-up' }), /forbidden/);
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'volume', level: -1 }), /invalid-setting/);
    speaker.PlayState.MediaSourceId = movie;
    await assert.rejects(session.sendDeviceCommand!('receiver', { type: 'stop' }, playing.revision), /configuration-changed/);
    devices = [speaker, speaker];
    assert.deepEqual(await session.listPlaybackDevices!(), []);
    // Four capability updates, then only the authorized volume and mute commands.
    assert.deepEqual(calls.slice(total + 4).map(call => call.url.pathname.split('/').at(-1)),
      ['Full', 'Full', 'Full', 'Full', 'Command', 'Command']);
  });
}

test('Emby negotiates signed seeks once per server and refreshes the target before each skip', async () => {
  for (const [Version, supported] of [['4.8.0.34', false], ['4.8.0.35', true], ['4.9.1.0', true]] as const) {
    let queries = 0, canSeek = true;
    const sent: URL[] = [];
    const session: SourceSession = await emby({ address: 'https://movie.test/mount', username: 'Alice', password: 'pass' }, {
      appVersion: '1', deviceId: 'phone', locale: 'en-US', storage: createScopedStorage(createMemoryBackend(), 'source', 'slot'),
      async fetch(input, init) {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/Users/AuthenticateByName'))
          return Response.json({ AccessToken: 'private-token', ServerId: 'server', User: { Id: user, Name: 'Alice' } });
        if (url.pathname.endsWith('/System/Info/Public')) {
          ++queries;
          return Response.json({ Id: 'server', Version });
        }
        if (url.pathname.endsWith('/Sessions')) return Response.json([{ ...target, PlayState: { ...target.PlayState, CanSeek: canSeek } }]);
        if (url.pathname.includes('/Sessions/')) {
          assert.equal(init?.method, 'POST');
          sent.push(url);
          return new Response(null, { status: 204 });
        }
        return Response.json({});
      },
    });
    const playing = (await session.listPlaybackDevices!())[0]!.playing!;
    assert.equal(!!playing.relativeSeek, supported);
    const skip = (offset: number) => session.sendDeviceCommand!('receiver', { type: 'seek-relative', offset }, playing.revision);
    if (supported) {
      await skip(-7.25);
      await skip(1.5);
      assert.deepEqual(sent.map(url => [url.pathname.split('/').at(-1), url.searchParams.get('seekPositionTicks')]),
        [['SeekRelative', '-72500000'], ['SeekRelative', '15000000']]);
      await assert.rejects(skip(Number.POSITIVE_INFINITY), /position/);
      await assert.rejects(skip(1e12), /position/);
    } else {
      await assert.rejects(skip(-7), /configuration-changed/);
      await session.sendDeviceCommand!('receiver', { type: 'seek', position: 7 }, playing.revision);
      assert.equal(sent[0]!.searchParams.get('seekPositionTicks'), '70000000');
    }
    canSeek = false;
    await assert.rejects(skip(4), /configuration-changed/);
    assert.equal(sent.length, supported ? 2 : 1);
    assert.equal(queries, 1);
  }
});

test('receiver track commands use the live source indices and reject withdrawn or ambiguous choices', async () => {
  const receiver = { ...target, SupportedCommands: ['SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
    PlayState: { ...target.PlayState, AudioStreamIndex: 2, SubtitleStreamIndex: -1 },
    NowPlayingItem: { ...target.NowPlayingItem, MediaStreams: [
      { Type: 'Video', Index: 0 }, { Type: 'Audio', Index: 2, Language: 'eng', Codec: 'aac', IsDefault: true },
      { Type: 'Audio', Index: 9, Language: 'ita', Title: 'Original', Path: 'private-audio' },
      { Type: 'Subtitle', Index: 12, Language: 'ita', Title: 'Italian', IsExternal: true, DeliveryUrl: 'private-url' },
    ] } };
  const sent: unknown[] = [];
  const api = devicePlayback(async (path, init) => {
    if (path.startsWith('Sessions?')) return Response.json([receiver]);
    assert.equal(init?.method, 'POST');
    assert.ok(['Sessions/receiver/Command', 'Sessions/Capabilities/Full'].includes(path));
    sent.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller')!;
  await api.setPlaybackReceiver(true, { mute: false, volume: false, audioTracks: true, subtitleTracks: true });
  assert.deepEqual((sent.pop() as { SupportedCommands: string[] }).SupportedCommands, receiver.SupportedCommands);
  const review = async () => (await api.listPlaybackDevices())[0]!.playing!;
  const first = await review();
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.deepEqual(first.tracks?.map(track => [track.kind, track.index, track.language]),
    [['audio', 2, 'eng'], ['audio', 9, 'ita'], ['subtitle', 12, 'ita']]);
  assert.equal(first.audio, 2);
  assert.equal(first.subtitle, -1);
  const send = (index: number, type: 'audio-track' | 'subtitle-track' = 'audio-track') =>
    api.sendDeviceCommand(target.Id, { type, index }, first.revision);
  for (const index of [-1, 0, 3, 9.5, 12]) await assert.rejects(send(index), /forbidden/);
  for (const index of [-2, 0, 9, 12.5]) await assert.rejects(send(index, 'subtitle-track'), /forbidden/);
  await assert.rejects(api.sendDeviceCommand(target.Id, { type: 'audio-track', index: 9 }), /configuration-changed/);
  await send(9);
  await send(12, 'subtitle-track');
  await send(-1, 'subtitle-track');
  const decode = (Name: string, Index: unknown, ControllingUserId = user) => api.decodeDeviceCommand({
    MessageType: 'GeneralCommand', Data: { Name, Arguments: { Index }, ControllingUserId },
  });
  assert.deepEqual(sent, [{ Name: 'SetAudioStreamIndex', Arguments: { Index: '9' } },
    { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '12' } }, { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } }]);
  assert.deepEqual(decode('SetAudioStreamIndex', '9'), { type: 'audio-track', index: 9 });
  assert.deepEqual(decode('SetSubtitleStreamIndex', 12), { type: 'subtitle-track', index: 12 });
  assert.deepEqual(decode('SetSubtitleStreamIndex', '-1'), { type: 'subtitle-track', index: -1 });
  for (const value of ['2e0', '00', ' 1', '1.0', '2147483648', -2, false, [], {}, null, undefined]) {
    assert.equal(decode('SetSubtitleStreamIndex', value), undefined);
  }
  assert.equal(decode('SetAudioStreamIndex', -1), undefined);
  assert.equal(decode('SetAudioStreamIndex', 0, 'foreign'), undefined);
  receiver.NowPlayingItem.MediaStreams[2]!.Title = 'Replacement';
  await assert.rejects(send(9), /configuration-changed/);
  receiver.NowPlayingItem.MediaStreams.push({ Type: 'Audio', Index: 9 });
  assert.deepEqual((await review()).tracks?.map(track => track.index), [12]);
  receiver.PlayState.SubtitleStreamIndex = 99;
  assert.equal((await review()).tracks, undefined);
  receiver.PlayState.SubtitleStreamIndex = 12;
  receiver.SupportedCommands = [];
  assert.equal((await review()).tracks, undefined);
  assert.equal(sent.length, 3);
});

test('device messages reject foreign identities, raw locations, invalid stream indices and unsafe time values', () => {
  const api = devicePlayback(async () => { throw Error('Unexpected request'); }, 'server', user, 'tv')!;
  const play = { ControllingUserId: user, PlayCommand: 'PlayNow', ItemIds: [movie], MediaSourceId: version,
    AudioStreamIndex: 2, SubtitleStreamIndex: -1, StartPositionTicks: '31250000' };
  const decode = (changes: object) => api.decodeDeviceCommand({ MessageType: 'Play', Data: { ...play, ...changes } });
  assert.deepEqual(decode({}), { type: 'play', itemId: movie, versionId: version, position: 3.125, audio: 2, subtitle: -1 });
  for (const data of [{ ControllingUserId: undefined }, { ControllingUserId: 'other' }, { ServerId: 'other' },
    { PlayCommand: 'PlayShuffle' }, { MediaSourceId: '../private' }, { ItemIds: ['file:///private'] },
    { ItemIds: [movie, '../later'] }, { ItemIds: ['', movie], StartIndex: 1 }, { ItemIds: [] },
    { PlayCommand: 'PlayNext', ItemIds: [movie, '/file'] }, { PlayCommand: 'PlayLast', ItemIds: [undefined] },
    { StartIndex: 1 }, { StartPositionTicks: -1 }, { AudioStreamIndex: 2.5 }, { SubtitleStreamIndex: -2 }])
    assert.equal(decode(data), undefined);
  const control = (position: unknown) => api.decodeDeviceCommand({ MessageType: 'Playstate',
    Data: { ControllingUserId: user, Command: 'Seek', SeekPositionTicks: position } });
  assert.deepEqual(control(5000000), { type: 'seek', position: .5 });
  for (const invalid of [-1, NaN, 1e30, '1.0', undefined, {}]) assert.equal(control(invalid), undefined);
});

test('Emby queue reports and commands use the advertised boolean shuffle field and preserve the selected occurrence', async () => {
  const entries = ['first', 'second'].map(queueId => ({ itemId: movie, queueId }));
  const report = playbackOutput({ queue: { index: 1, entries, shuffled: true } }, 'Shuffle');
  assert.equal('PlaybackOrder' in report, false);
  assert.ok('Shuffle' in report);
  assert.deepEqual([report.Shuffle, report.PlaylistIndex, report.PlaylistLength, report.PlaylistItemId], [true, 1, 2, 'second']);
  const row = { ...target, ...report, PlayState: { ...target.PlayState, Shuffle: true }, SupportedCommands: ['SetShuffle'] };
  const writes: unknown[] = [];
  const api = devicePlayback(async (path, init) => {
    if (init?.method !== 'POST') return Response.json([row]);
    writes.push([path, JSON.parse(String(init.body))]);
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller', { orderField: 'Shuffle' })!;
  const read = async () => (await api.listPlaybackDevices())[0]!.playing!;
  const first = await read();
  assert.equal(first.shuffled, true);
  assert.deepEqual(first.queue, { index: 1, length: 2 });
  const restore = { type: 'shuffle', enabled: false } as const;
  await api.sendDeviceCommand(target.Id, restore, first.revision);
  row.PlayState.Shuffle = false;
  await assert.rejects(api.sendDeviceCommand(target.Id, restore, first.revision), /configuration-changed/);
  const sorted = await read();
  await api.sendDeviceCommand(target.Id, { type: 'shuffle', enabled: true }, sorted.revision);
  Object.assign(row.PlayState, { Shuffle: 'false' });
  assert.equal((await read()).shuffled, undefined);
  row.PlayState.Shuffle = true;
  row.SupportedCommands = ['SetShuffleQueue'];
  assert.equal((await read()).shuffled, undefined);
  assert.deepEqual(writes, [
    ['Sessions/receiver/Command', { Name: 'SetShuffle', Arguments: { Shuffle: false } }],
    ['Sessions/receiver/Command', { Name: 'SetShuffle', Arguments: { Shuffle: true } }],
  ]);
});

test('Emby scalar queue positions require a fresh authorized occurrence list for each edit', async () => {
  const receiver = { ...target, PlaylistIndex: 1, PlaylistLength: 3,
    SupportedCommands: ['SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist'] };
  const rows = ['a', 'b', 'c'].map(key => ({ Id: movie, Name: 'Film', PlaylistItemId: 'private-' + key, Path: 'private-path' }));
  const writes: unknown[] = [];
  let release = true, reads = 0;
  const api = devicePlayback(async (path, init) => {
    if (path.startsWith('Sessions?')) return Response.json(release ? [receiver] : []);
    if (path === 'Sessions/PlayQueue?Id=receiver') {
      assert.equal(init?.cache, 'no-store');
      reads++;
      return Response.json({ Items: rows, TotalRecordCount: rows.length });
    }
    assert.equal(path, 'Sessions/receiver/Command');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller', { orderField: 'Shuffle' })!;
  const current = async () => (await api.listPlaybackDevices())[0]!.playing!;
  const first = await current();
  assert.deepEqual(first.queue, { index: 1, length: 3 });
  const revision = first.revision!;
  assert.equal(reads, 0);
  const read = () => api.readDeviceQueue(target.Id, revision);
  const a = await read();
  assert.deepEqual(a, await read());
  assert.doesNotMatch(JSON.stringify(a), /private/);
  assert.deepEqual([a.index, a.select, a.move, a.remove], [1, 'direct', 'direct', true]);
  assert.deepEqual(a.entries.map(row => row.title), ['Film', 'Film', 'Film']);
  const choose = () => api.editDeviceQueue(target.Id, revision, a.revision,
    { type: 'select-entry', queueId: a.entries[0]!.queueId });
  rows.reverse();
  await assert.rejects(choose(), /configuration-changed/);
  assert.equal(writes.length, 0);
  const b = await read();
  assert.notEqual(a.revision, b.revision);
  const move = () => api.editDeviceQueue(target.Id, revision, b.revision,
    { type: 'move-entry', queueId: b.entries[0]!.queueId, index: 2 });
  await move();
  await assert.rejects(move(), /configuration-changed/);
  const c = await read();
  await api.editDeviceQueue(target.Id, revision, c.revision,
    { type: 'remove-entries', queueIds: [c.entries[2]!.queueId, c.entries[0]!.queueId] });
  assert.deepEqual(writes, [{ Name: 'MovePlaylistItem', Arguments: { PlaylistItemId: 'private-c', NewIndex: '2' } },
    { Name: 'RemoveFromPlaylist', Arguments: { PlaylistItemIds: 'private-a,private-c' } }]);
  const d = await read();
  await assert.rejects(api.editDeviceQueue(target.Id, revision, d.revision,
    { type: 'remove-entries', queueIds: [d.entries[2]!.queueId, a.entries[0]!.queueId] }), /configuration-changed/);
  rows[0]!.PlaylistItemId = rows[1]!.PlaylistItemId;
  await assert.rejects(read(), /configuration-changed/);
  rows[0]!.PlaylistItemId = 'private-c';
  rows[1]!.Id = 'different';
  await assert.rejects(read(), /configuration-changed/);
  rows[1]!.Id = movie;
  release = false;
  await assert.rejects(read(), /configuration-changed/);
  release = true;
  assert.notEqual((await current()).revision, revision);
  for (const index of [-1, 0.1, 3]) {
    receiver.PlaylistIndex = index;
    const invalid = await current();
    assert.equal(invalid.queue, undefined);
    assert.equal(invalid.queueControls, false);
  }
  assert.equal(writes.length, 2);
});

test('Jellyfin queue reviews reconstruct catalog order and preserve the current item across PlayNow moves', async () => {
  const items = [movie, version, '4'.repeat(32)].map((Id, i) => ({ Id, Name: 'Movie ' + i }));
  const queue = items.map(({ Id }, i) => ({ Id, PlaylistItemId: 'private-' + i }));
  const receiver = { ...target, PlaylistItemId: queue[0]!.PlaylistItemId, NowPlayingQueue: queue,
    PlayState: { ...target.PlayState, MediaSourceId: 'private-source', AudioStreamIndex: 1, SubtitleStreamIndex: 3 },
    SupportedCommands: ['SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
    NowPlayingItem: { ...target.NowPlayingItem, MediaType: 'Video', MediaStreams: [
      { Type: 'Audio', Index: 1 }, { Type: 'Audio', Index: 2 }, { Type: 'Subtitle', Index: 3 },
    ] } };
  const sent: URL[] = [];
  const api = devicePlayback(async (path, init) => {
    if (path.startsWith('Sessions?')) return Response.json([receiver]);
    if (path.startsWith('Items?')) {
      const query = new URL(path, 'https://server/').searchParams;
      assert.equal(query.get('UserId'), user);
      assert.equal(query.get('Ids'), items.map(item => item.Id).join(','));
      return Response.json({ Items: items.toReversed() });
    }
    assert.equal(init?.method, 'POST');
    sent.push(new URL(path, 'https://server/'));
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller')!;
  const review = async () => {
    const revision = (await api.listPlaybackDevices())[0]!.playing!.revision!;
    return { revision, data: await api.readDeviceQueue(target.Id, revision) };
  };
  const { revision, data } = await review();
  assert.deepEqual(data.entries.map(row => row.title), ['Movie 0', 'Movie 1', 'Movie 2']);
  assert.deepEqual([data.select, data.move, data.remove], ['restart', 'restart', false]);
  assert.doesNotMatch(JSON.stringify(data), /private/);
  receiver.PlayState.AudioStreamIndex = 2;
  receiver.PlayState.SubtitleStreamIndex = -1;
  await api.editDeviceQueue(target.Id, revision, data.revision,
    { type: 'move-entry', queueId: data.entries[2]!.queueId, index: 0 });
  const { data: next } = await review();
  await api.editDeviceQueue(target.Id, revision, next.revision,
    { type: 'select-entry', queueId: next.entries[1]!.queueId });
  assert.deepEqual(sent.map(url => [url.pathname, Object.fromEntries(url.searchParams)]), [
    ['/Sessions/receiver/Playing', { playCommand: 'PlayNow', itemIds: [items[2]!.Id, movie, version].join(','), startIndex: '1',
      mediaSourceId: 'private-source', audioStreamIndex: '2', subtitleStreamIndex: '-1' }],
    ['/Sessions/receiver/Playing', { playCommand: 'PlayNow', itemIds: items.map(item => item.Id).join(','), startIndex: '1' }],
  ]);
  receiver.PlayState.MediaSourceId = 'private/source';
  const { data: unsafe } = await review();
  assert.equal(unsafe.move, undefined);
  receiver.PlayState.MediaSourceId = 'private-source';
  queue.push({ Id: movie, PlaylistItemId: 'copy' });
  const { data: repeated } = await review();
  assert.equal(repeated.entries.length, 4);
  assert.deepEqual([repeated.select, repeated.move, repeated.remove], [undefined, undefined, false]);
});

test('queue modes require a reviewed receiver and translate between command and state values', async () => {
  const queue = { index: 0, entries: [{ queueId: 'current', itemId: movie }], repeat: 'all', shuffled: true } as const;
  const report = playbackOutput({ queue });
  assert.ok('PlaybackOrder' in report);
  assert.equal(report.RepeatMode, 'RepeatAll');
  assert.equal(report.PlaybackOrder, 'Shuffle');
  assert.equal('Shuffle' in report, false);
  const state = { ...target.PlayState, RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' };
  const row = { ...target, ...report, PlayState: state, SupportedCommands: ['SetRepeatMode', 'SetShuffleQueue'] };
  const writes: unknown[] = [];
  const api = devicePlayback(async (path, init) => {
    if (init?.method !== 'POST') return Response.json([row]);
    writes.push([path, init.body && JSON.parse(String(init.body))]);
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller')!;
  const read = async () => (await api.listPlaybackDevices())[0]!.playing!;
  const first = await read();
  assert.deepEqual([first.repeat, first.shuffled], ['none', false]);
  const repeat = { type: 'repeat', mode: 'all' } as const;
  const shuffle = { type: 'shuffle', enabled: false } as const;
  await assert.rejects(api.sendDeviceCommand(target.Id, repeat), /configuration-changed/);
  await api.sendDeviceCommand(target.Id, repeat, first.revision);
  state.RepeatMode = 'RepeatAll';
  state.PlaybackOrder = 'Shuffle';
  await assert.rejects(api.sendDeviceCommand(target.Id, shuffle, first.revision), /configuration-changed/);
  const second = await read();
  await api.sendDeviceCommand(target.Id, shuffle, second.revision);
  await api.sendDeviceCommand(target.Id, { type: 'next' }, second.revision);
  assert.deepEqual(writes, [
    ['Sessions/receiver/Command', { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatAll' } }],
    ['Sessions/receiver/Command', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' } }],
    ['Sessions/receiver/Playing/NextTrack', undefined],
  ]);
  row.SupportedCommands = [];
  const inactive = await read();
  assert.equal(inactive.repeat, undefined);
  assert.equal(inactive.shuffled, undefined);
  await assert.rejects(api.sendDeviceCommand(target.Id, repeat, inactive.revision), /forbidden/);
  const decode = (Name: string, args: object, controller = user) =>
    api.decodeDeviceCommand({ MessageType: 'GeneralCommand', Data: { ControllingUserId: controller, Name, Arguments: args } });
  assert.deepEqual(decode('SetRepeatMode', { RepeatMode: 'RepeatOne' }), { type: 'repeat', mode: 'one' });
  assert.deepEqual(decode('SetShuffleQueue', { ShuffleMode: 'Shuffle' }), { type: 'shuffle', enabled: true });
  assert.equal(decode('SetShuffleQueue', { ShuffleMode: 'Default' }), undefined);
  assert.equal(decode('SetRepeatMode', { RepeatMode: 'RepeatAll' }, 'other'), undefined);
  assert.equal(decode('SetRepeatMode', { RepeatMode: ['RepeatAll'] }), undefined);
});

test('receiver queues preserve item order, start index and separate identities for repeats', async () => {
  const ids = [movie, version, movie];
  const entries = ids.map((itemId, index) => ({ itemId, queueId: 'private-' + index }));
  const report = playbackOutput({ queue: { entries, index: 2 } });
  assert.ok('NowPlayingQueue' in report);
  assert.equal(report.PlaylistItemId, 'private-2');
  assert.deepEqual(report.NowPlayingQueue, ids.map((Id, index) => ({ Id, PlaylistItemId: 'private-' + index })));
  assert.throws(() => playbackOutput({ queue: { entries, index: -1 } }), /queue/);
  assert.throws(() => playbackOutput({ queue: { entries: [entries[0]!, entries[0]!], index: 1 } }), /queue/);
  const receiver = { ...target, ...report };
  const sent: URL[] = [];
  const api = devicePlayback(async (path, init) => {
    if (init?.method !== 'POST') return Response.json([receiver]);
    sent.push(new URL(path, 'https://server/'));
    return new Response(null, { status: 204 });
  }, 'server', user, 'controller')!;
  const decode = (PlayCommand: string) => api.decodeDeviceCommand({ MessageType: 'Play', Data: {
    ControllingUserId: user, PlayCommand, StartIndex: 2, ItemIds: ids, StartPositionTicks: 15000000, AudioStreamIndex: 3,
  } });
  const play = decode('PlayNow');
  assert.ok(play?.type === 'play');
  assert.deepEqual(play, { type: 'play', itemId: movie, position: 1.5, audio: 3, subtitle: undefined, versionId: undefined,
    queue: { itemIds: ids, index: 2 } });
  await api.sendDeviceCommand(target.Id, play);
  assert.deepEqual(Object.fromEntries(sent[0]!.searchParams), { playCommand: 'PlayNow', itemIds: ids.join(','),
    startPositionTicks: '15000000', startIndex: '2', audioStreamIndex: '3' });
  const current = async () => (await api.listPlaybackDevices())[0]!.playing!;
  const last = await current();
  assert.deepEqual(last.queue, { index: 2, length: 3 });
  assert.doesNotMatch(JSON.stringify(last), /private/);
  for (const [command, placement] of [['PlayNext', 'next'], ['PlayLast', 'last']]) {
    const insert = decode(command!);
    assert.ok(insert?.type === 'enqueue');
    assert.deepEqual(insert, { type: 'enqueue', placement, itemIds: ids });
    await assert.rejects(api.sendDeviceCommand(target.Id, insert), /configuration-changed/);
    await api.sendDeviceCommand(target.Id, insert, last.revision);
    assert.deepEqual(Object.fromEntries(sent.at(-1)!.searchParams), { playCommand: command, itemIds: ids.join(',') });
  }
  await assert.rejects(api.sendDeviceCommand(target.Id, { type: 'next' }, last.revision), /configuration-changed/);
  await api.sendDeviceCommand(target.Id, { type: 'previous' }, last.revision);
  receiver.NowPlayingQueue!.reverse();
  await assert.rejects(api.sendDeviceCommand(target.Id, { type: 'previous' }, last.revision), /configuration-changed/);
  const first = await current();
  assert.deepEqual(first.queue, { index: 0, length: 3 });
  await api.sendDeviceCommand(target.Id, { type: 'next' }, first.revision);
  await assert.rejects(api.sendDeviceCommand(target.Id, { type: 'previous' }, first.revision), /configuration-changed/);
  for (const [Command, type] of [['NextTrack', 'next'], ['PreviousTrack', 'previous'], ['Rewind', 'rewind'],
    ['FastForward', 'fast-forward']] as const) {
    const decoded = api.decodeDeviceCommand({ MessageType: 'Playstate', Data: { ControllingUserId: user, Command } });
    assert.deepEqual(decoded, { type });
    if (type === 'rewind' || type === 'fast-forward') await api.sendDeviceCommand(target.Id, decoded!, first.revision);
  }
  assert.deepEqual(sent.slice(3).map(url => url.pathname.split('/').at(-1)), ['PreviousTrack', 'NextTrack', 'Rewind', 'FastForward']);
  receiver.PlaylistItemId = 'private-1';
  assert.equal((await current()).queue, undefined);
  receiver.NowPlayingQueue![1]!.PlaylistItemId = 'private-2';
  receiver.PlaylistItemId = 'private-2';
  assert.equal((await current()).queue, undefined);
  const ambiguous = await current();
  assert.equal(ambiguous.queueControls, false);
  await assert.rejects(api.sendDeviceCommand(target.Id, { type: 'next' }, ambiguous.revision), /configuration-changed/);
  receiver.NowPlayingQueue = [];
  const partial = await current();
  assert.equal(partial.queue, undefined);
  assert.equal(partial.queueControls, true);
  await api.sendDeviceCommand(target.Id, { type: 'previous' }, partial.revision);
  assert.equal(sent.at(-1)!.pathname, '/Sessions/receiver/Playing/PreviousTrack');
});

test('server notices are inert data and never supply a missing controller to playback commands', () => {
  const api = devicePlayback(async () => { throw Error('Unexpected request'); }, 'server', user, 'tv')!;
  const decode = (args: object, ServerId = 'server', changes: object = {}) => api.decodeDeviceCommand({
    MessageType: 'GeneralCommand', ServerId, Data: { Name: 'DisplayMessage', Arguments: args, ...changes },
  });
  const args = { Text: '  A <b>name</b>  ', Header: 'Cinema' };
  const notice = { type: 'message', title: 'Cinema', text: 'A <b>name</b>' };
  assert.deepEqual(decode(args), notice);
  assert.deepEqual(decode({ ...args, TimeoutMs: '3456' }, 'server', { ControllingUserId: 'other' }), { ...notice, timeoutMs: 3456 });
  assert.deepEqual(decode({ Text: 'Announcement', Header: null, TimeoutMs: 0 }), { type: 'message', text: 'Announcement' });
  assert.equal(decode(args, 'different'), undefined);
  assert.equal(decode(args, 'server', { ServerId: 'different' }), undefined);
  assert.equal(decode(args, 'server', { Name: 'Mute' }), undefined);
  assert.equal(decode(args, 'server', { Name: 'Mute', ControllingUserId: 'other' }), undefined);
  for (const TimeoutMs of ['-1', '1e2', '1.0', '99999999999', false, {}]) assert.equal(decode({ ...args, TimeoutMs }), undefined);
  for (const Text of [undefined, '   ', true, {}]) assert.equal(decode({ Text }), undefined);
});

test('sound commands accept only the active user and bounded discrete gain values', () => {
  const api = devicePlayback(async () => { throw Error('Unexpected request'); }, 'server', user, 'tv')!;
  const decode = (Name: string, Volume?: unknown, ControllingUserId = user) => api.decodeDeviceCommand({
    MessageType: 'GeneralCommand', Data: { ControllingUserId, Name, Arguments: { Volume } },
  });
  for (const [name, type] of [['Mute', 'mute'], ['Unmute', 'unmute'], ['ToggleMute', 'toggle-mute'],
    ['VolumeUp', 'volume-up'], ['VolumeDown', 'volume-down']] as const) {
    assert.deepEqual(decode(name), { type });
    assert.equal(decode(name, undefined, 'another'), undefined);
  }
  for (const level of ['0', '50', 76, 100]) assert.deepEqual(decode('SetVolume', level), { type: 'volume', level: Number(level) });
  for (const level of [0.5, '2e1', '03', '11 ', '-1', 101, undefined, null, false, {}, []]) assert.equal(decode('SetVolume', level), undefined);
  assert.equal(decode('SetVolume', '20', 'other'), undefined);
  assert.equal(decode('DisplayMessage'), undefined);
  assert.deepEqual(playbackOutput({ volume: 74.6, muted: false }), { VolumeLevel: 75, IsMuted: false });
  assert.equal(JSON.stringify(playbackOutput({ volume: NaN })), '{}');
});
