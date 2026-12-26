import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

// An independently authenticated receiver. The controller must discover it via the
// source's real grants and deliver each command over the server's own WebSocket.
export async function verifyRemoteSession(t, { root, kind, username, password, itemId, sourceId, load, perform }) {
  const deviceId = randomUUID(), device = 'Listening room ' + deviceId.slice(0, 8);
  const client = 'MediaBrowser Client="Receiver", Device="' + device + '", DeviceId="' + deviceId + '", Version="1"';
  let token;
  const post = async (path, body) => {
    const headers = { [kind === 'emby' ? 'X-Emby-Authorization' : 'Authorization']: client + (token ? ', Token="' + token + '"' : '') };
    if (kind === 'emby' && token) headers['X-Emby-Token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(new URL(path, root), { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
    assert.ok(response.ok, path + ' returned HTTP ' + response.status);
    return response;
  };
  const login = await (await post('Users/AuthenticateByName', { Username: username, Pw: password })).json();
  token = login.AccessToken;
  assert.ok(token);
  const endpoint = new URL(kind === 'emby' ? '../embywebsocket' : 'socket', root);
  endpoint.protocol = 'ws:';
  endpoint.search = new URLSearchParams({ api_key: token, deviceId }).toString();
  const socket = new WebSocket(endpoint);
  const commands = [];
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (message.MessageType === 'Playstate' || message.MessageType === 'GeneralCommand') commands.push(message);
  });
  const playback = { ItemId: itemId, MediaSourceId: sourceId, PlaySessionId: randomUUID().replaceAll('-', ''),
    PositionTicks: 10000000, CanSeek: true, VolumeLevel: 63, IsMuted: false, IsPaused: true, PlayMethod: 'DirectPlay' };
  let playing = false;
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(Error('Receiver did not connect')), 8000);
      socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      socket.addEventListener('error', () => { clearTimeout(timer); reject(Error('Receiver connection failed')); }, { once: true });
    });
    await post('Sessions/Capabilities/Full', { PlayableMediaTypes: ['Video'], SupportsMediaControl: true,
      SupportedCommands: ['SetVolume', 'Mute', 'Unmute'], SupportsPersistentIdentifier: true });
    await post('Sessions/Playing', playback);
    playing = true;
    await post('Sessions/Playing/Progress', playback);
    async function send(action, input) {
      let state, index;
      const deadline = Date.now() + 5000;
      do {
        state = await load();
        const row = state.schema.sections.find(section => section.id.startsWith('client:') && section.title.includes(device));
        index = row?.id.split(':')[1];
        if (index && state.schema.sections.some(section => section.fields.some(field => field.id === action + ':' + index))) break;
        if (Date.now() >= deadline) {
          t.diagnostic(JSON.stringify(state.schema.sections.filter(section => section.title.includes(device))
            .flatMap(section => section.fields.map(field => field.id))));
          assert.fail('Receiver did not offer ' + action);
        }
        await delay(100);
      } while (true);
      const values = input ? { [input[0] + ':' + index]: input[1] } : {};
      const offset = commands.length;
      const result = await perform(state, action + ':' + index, values);
      assert.equal(result.outcome, 'completed');
      const delivered = Date.now() + 5000;
      while (commands.length === offset && Date.now() < delivered) await delay(15);
      assert.equal(commands.length, offset + 1, 'socket delivery of ' + action);
      return commands[offset];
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
    await post('Sessions/Playing/Progress', playback);
    assert.equal((await send('mute')).Data.Name, 'Unmute');
  } finally {
    socket.close();
    try { if (playing) await post('Sessions/Playing/Stopped', playback); }
    finally { await post('Sessions/Logout'); }
  }
}
