import { WebSocket, WebSocketServer } from 'ws';

// The controller drives the release TV through its server socket. It has no
// access to the app's bridges, local state, player or decoder identifiers.
export function receiverFixture(userId, token, movie, song, book) {
  const sockets = new WebSocketServer({ noServer: true });
  let receiver, resumeName;
  let connection = 0;
  const play = { PlayCommand: 'PlayNow', ItemIds: [movie.Id], MediaSourceId: movie.Id,
    StartPositionTicks: 320000000, AudioStreamIndex: 1, SubtitleStreamIndex: -1 };
  const commands = {
    preview: ['GeneralCommand', { Name: 'DisplayContent', Arguments: { ItemId: movie.Id, ItemName: 'Ignored' } }],
    notice: ['GeneralCommand', { Name: 'DisplayMessage', Arguments: { Header: 'Lobby', Text: 'Screening room ready' } }],
    toast: ['GeneralCommand', { Name: 'DisplayMessage', Arguments: { Text: 'Check the speakers', TimeoutMs: '4800' } }],
    play: ['Play', { ...play, ItemIds: [movie.Id, movie.Id], StartIndex: 1 }],
    listen: ['Play', { PlayCommand: 'PlayNow', ItemIds: [song.Id, song.Id, book.Id], StartIndex: 1,
      MediaSourceId: song.Id, StartPositionTicks: 150000000 }],
    insert: ['Play', { PlayCommand: 'PlayNext', ItemIds: [movie.Id] }],
    append: ['Play', { PlayCommand: 'PlayLast', ItemIds: [movie.Id] }],
    repeat: ['GeneralCommand', { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatAll' } }],
    shuffle: ['GeneralCommand', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Shuffle' } }],
    restore: ['GeneralCommand', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' } }],
    previous: ['Playstate', { Command: 'PreviousTrack' }],
    next: ['Playstate', { Command: 'NextTrack' }],
    pause: ['Playstate', { Command: 'Pause' }],
    stats: ['GeneralCommand', { Name: 'ToggleStats' }],
    osd: ['GeneralCommand', { Name: 'ToggleOsd' }],
    rewind: ['Playstate', { Command: 'Rewind' }],
    forward: ['Playstate', { Command: 'FastForward' }],
    seek: ['Playstate', { Command: 'Seek', SeekPositionTicks: 120000000 }],
    stop: ['Playstate', { Command: 'Stop' }],
    audio: ['GeneralCommand', { Name: 'SetAudioStreamIndex', Arguments: { Index: '2' } }],
    subtitle: ['GeneralCommand', { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '4' } }],
    external: ['GeneralCommand', { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '5' } }],
    off: ['GeneralCommand', { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } }],
    volume: ['GeneralCommand', { Name: 'SetVolume', Arguments: { Volume: '36' } }],
    listeningVolume: ['GeneralCommand', { Name: 'SetVolume', Arguments: { Volume: '52' } }],
    mute: ['GeneralCommand', { Name: 'Mute' }],
    unmute: ['GeneralCommand', { Name: 'Unmute' }],
  };
  function upgrade(req, socket, head) {
    const url = new URL(req.url, 'http://localhost');
    const device = url.searchParams.get('deviceId');
    if (url.pathname !== '/library/socket' || !device || url.searchParams.get('ApiKey') !== token) {
      return socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
    }
    sockets.handleUpgrade(req, socket, head, client => {
      client.device = device;
      client.connection = ++connection;
      client.on('error', () => client.terminate());
    });
  }
  function handle(req, res, path, body, record, json) {
    if (path === 'test-realtime' && (req.method === 'POST' || req.method === 'GET')) {
      const peers = [...sockets.clients].filter(client => client.readyState === WebSocket.OPEN);
      if (req.method === 'GET') return json(200, { count: peers.length });
      if (peers.length !== 1) return json(409, { count: peers.length });
      const [peer] = peers;
      record({ action: body.action, connection: peer.connection });
      if (body.action === 'change') {
        resumeName = 'New episode available';
        peer.send(JSON.stringify({ MessageType: 'UserDataChanged' }));
      } else if (body.action === 'lose') {
        resumeName = undefined;
        peer.terminate();
      } else if (body.action !== 'inspect') return json(400, {});
      return res.writeHead(204).end();
    }
    if (path === (body?.SupportsMediaControl ? 'emby/' : '') + 'Sessions/Capabilities/Full' && req.method === 'POST') {
      const auth = req.headers.authorization ?? '';
      const device = /DeviceId="([^"]+)"/.exec(auth)?.[1];
      if (!device || !auth.includes('Token="' + token + '"')) return json(401, {});
      const enabled = body.SupportsMediaControl;
      receiver = enabled ? decodeURIComponent(device) : undefined;
      const peers = [...sockets.clients].filter(client => client.device === decodeURIComponent(device) && client.readyState === WebSocket.OPEN);
      record({ enabled, playable: body.PlayableMediaTypes, commands: body.SupportedCommands,
        connections: peers.map(peer => peer.connection) });
      return res.writeHead(204).end();
    }
    if (path !== 'test-receiver' || req.method !== 'POST') return;
    if (!receiver || !Object.hasOwn(commands, body.action)) return json(400, {});
    const [MessageType, data] = commands[body.action];
    const targets = [...sockets.clients].filter(client => client.device === receiver && client.readyState === WebSocket.OPEN);
    if (targets.length !== 1) return json(409, { count: targets.length });
    record({ action: body.action, connection: targets[0].connection });
    for (const client of targets) client.send(JSON.stringify({ MessageType, ServerId: 'native-tv-library',
      Data: { ...data, ControllingUserId: userId } }));
    return res.writeHead(204).end();
  }
  return { upgrade, handle, resume: movie => resumeName ? { ...movie, Name: resumeName } : movie };
}
