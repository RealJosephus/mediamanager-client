// @ts-check

/** @typedef {import('../plugin-sdk/src/index.ts').SourceDeviceCommand} Command */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaybackDevice} Device */
/** @typedef {Record<string, any>} Row */

/** @param {unknown} value @returns {value is string} */
function identifier(value) { return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value); }

/** @param {string} value */
function identity(value) {
  return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : value;
}

/** @param {unknown} value @param {string} expected */
function matches(value, expected) {
  return identifier(value) && identity(value) === identity(expected);
}

/** @param {unknown} value */
export function seconds(value) {
  const ticks = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks >= 0 ? ticks / 10000000 : undefined;
}

/** @param {number} position */
function ticks(position) {
  const value = Math.round(position * 10000000);
  if (!Number.isFinite(position) || position < 0 || !Number.isSafeInteger(value)) throw Error('position');
  return String(value);
}

/** @param {string} id @param {number} position @param {number} duration */
export function seekPath(id, position, duration) {
  if (!identifier(id) || !Number.isFinite(duration) || duration <= 0 || position > duration) throw Error('position');
  return 'Sessions/' + encodeURIComponent(id) + '/Playing/Seek?seekPositionTicks=' + ticks(position);
}

/** @param {number} index @param {number} minimum */
function validTrack(index, minimum) {
  return Number.isSafeInteger(index) && index >= minimum && index <= 2147483647;
}

/** @param {(path: string) => Promise<Response>} request @param {string} userId @returns {Promise<Row[]>} */
export async function controllableSessions(request, userId) {
  const response = await request('Sessions?' + new URLSearchParams({ controllableByUserId: userId }));
  const rows = await response.json();
  if (!Array.isArray(rows)) throw Error('response');
  return rows.filter(row => row?.SupportsRemoteControl === true && row.IsActive !== false && identifier(row.Id));
}

/** @param {string} id @param {'pause' | 'resume' | 'toggle' | 'stop'} command */
export function playstatePath(id, command) {
  const names = { pause: 'Pause', resume: 'Unpause', toggle: 'PlayPause', stop: 'Stop' };
  if (!identifier(id) || !Object.hasOwn(names, command)) throw Error('command');
  return 'Sessions/' + encodeURIComponent(id) + '/Playing/' + names[command];
}

/**
 * Remote sessions receive only catalog identities and playback preferences.
 * The receiver resolves media under its own slot, token and network policy.
 * @param {(path: string, init?: RequestInit) => Promise<Response>} request
 * @param {string} serverId
 * @param {string} userId
 * @param {string} deviceId
 */
export function devicePlayback(request, serverId, userId, deviceId) {
  if (!identifier(serverId) || !identifier(userId) || !deviceId || /^0{32}$/.test(identity(userId))) return;
  /** @returns {Promise<Device[]>} */
  async function listPlaybackDevices() {
    const rows = await controllableSessions(request, userId);
    const seen = new Set();
    /** @type {Device[]} */
    const devices = [];
    for (const session of rows) {
      if (!matches(session.UserId, userId) || session.ServerId && !matches(session.ServerId, serverId) ||
          typeof session.DeviceId !== 'string' || !session.DeviceId || session.DeviceId === deviceId ||
          !Array.isArray(session.PlayableMediaTypes) || !session.PlayableMediaTypes.includes('Video') ||
          typeof session.DeviceName !== 'string' || !session.DeviceName.trim() || seen.has(session.Id)) continue;
      seen.add(session.Id);
      const item = session.NowPlayingItem, state = session.PlayState;
      const duration = seconds(item?.RunTimeTicks);
      devices.push({
        id: session.Id, name: session.DeviceName.trim().slice(0, 160),
        client: typeof session.Client === 'string' ? session.Client.slice(0, 100) : '',
        playing: item && identifier(item.Id) && state ? {
          itemId: item.Id, title: typeof item.Name === 'string' ? item.Name.slice(0, 300) : '',
          paused: state.IsPaused === true, position: seconds(state.PositionTicks) ?? 0, duration,
          canSeek: state.CanSeek === true && !!duration,
        } : undefined,
      });
    }
    return devices;
  }

  /** @param {string} id @param {Command} command */
  async function sendDeviceCommand(id, command) {
    if (!identifier(id)) throw Error('device');
    const target = (await listPlaybackDevices()).find(device => device.id === id);
    if (!target) throw Error('device');
    let path = 'Sessions/' + encodeURIComponent(id) + '/Playing';
    if (command.type === 'play') {
      if (!identifier(command.itemId) || command.versionId !== undefined && !identifier(command.versionId)) throw Error('item');
      const query = new URLSearchParams({ playCommand: 'PlayNow', itemIds: command.itemId, startPositionTicks: ticks(command.position) });
      if (command.versionId) query.set('mediaSourceId', command.versionId);
      if (command.audio !== undefined) {
        if (!validTrack(command.audio, 0)) throw Error('track');
        query.set('audioStreamIndex', String(command.audio));
      }
      if (command.subtitle !== undefined) {
        if (!validTrack(command.subtitle, -1)) throw Error('track');
        query.set('subtitleStreamIndex', String(command.subtitle));
      }
      path += '?' + query;
    } else if (command.type === 'seek') {
      if (!target.playing?.canSeek || command.position > (target.playing.duration ?? 0)) throw Error('position');
      path = seekPath(id, command.position, target.playing.duration ?? 0);
    } else {
      path = playstatePath(id, command.type);
    }
    await request(path, { method: 'POST' });
  }

  /** @param {boolean} enabled */
  async function setPlaybackReceiver(enabled) {
    await request('Sessions/Capabilities/Full', { method: 'POST', body: JSON.stringify({
      PlayableMediaTypes: enabled ? ['Video'] : [], SupportedCommands: [], SupportsMediaControl: enabled,
      SupportsPersistentIdentifier: true,
    }) });
  }

  /** @param {unknown} message @returns {Command | undefined} */
  function decodeDeviceCommand(message) {
    if (!message || typeof message !== 'object') return;
    const { MessageType, Data: data, ServerId } = /** @type {Row} */ (message);
    if (!data || !matches(data.ControllingUserId, userId) ||
        ServerId && !matches(ServerId, serverId) || data.ServerId && !matches(data.ServerId, serverId)) return;
    if (MessageType === 'Playstate') {
      switch (data.Command) {
        case 'Stop': return { type: 'stop' };
        case 'Pause': return { type: 'pause' };
        case 'Unpause': return { type: 'resume' };
        case 'PlayPause': return { type: 'toggle' };
        case 'Seek': {
          const position = seconds(data.SeekPositionTicks);
          return position === undefined ? undefined : { type: 'seek', position };
        }
      }
    }
    if (MessageType !== 'Play' || data.PlayCommand !== 'PlayNow' || !Array.isArray(data.ItemIds)) return;
    const index = data.StartIndex ?? 0;
    const position = seconds(data.StartPositionTicks ?? 0);
    if (!Number.isSafeInteger(index) || index < 0 || index >= data.ItemIds.length || !identifier(data.ItemIds[index]) ||
        position === undefined || data.MediaSourceId != null && !identifier(data.MediaSourceId) ||
        data.AudioStreamIndex != null && !validTrack(data.AudioStreamIndex, 0) ||
        data.SubtitleStreamIndex != null && !validTrack(data.SubtitleStreamIndex, -1)) return;
    return { type: 'play', itemId: data.ItemIds[index], position, versionId: data.MediaSourceId ?? undefined,
      audio: data.AudioStreamIndex ?? undefined, subtitle: data.SubtitleStreamIndex ?? undefined };
  }
  return { listPlaybackDevices, sendDeviceCommand, setPlaybackReceiver, decodeDeviceCommand };
}
