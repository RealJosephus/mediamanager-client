// @ts-check
import { trackSummaries } from './video-metadata.mjs';
import { sourceRemoteKeys, validRemoteText } from '../plugin-sdk/src/remote-input.ts';
import { identifier, identity, matches, receiverQueue, queueReview, applyQueueEdit } from './device-queue.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceDeviceRequest} Command */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceQueueModeCommand} ModeCommand */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceQueueEditCommand} QueueEdit */
/** @typedef {'PlaybackOrder' | 'Shuffle'} OrderField */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceReceiverMessage} Notice */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaybackDevice} Device */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceDeviceSound} Sound */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSoundCommand} SoundCommand */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceTrackCommand} TrackCommand */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceTrackSummary} Track */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaybackReport} Output */
/** @typedef {Record<string, any>} Row */
/** @typedef {Row & { Id: string, SupportedCommands?: string[] }} SessionRow */

/** @type {Record<import('../plugin-sdk/src/index.ts').SourceRemoteKey, string>} */
const remoteCommands = {
  up: 'MoveUp', down: 'MoveDown', left: 'MoveLeft', right: 'MoveRight', select: 'Select',
  back: 'Back', home: 'GoHome', settings: 'GoToSettings', search: 'GoToSearch',
  'page-up': 'PageUp', 'page-down': 'PageDown', 'previous-letter': 'PreviousLetter', 'next-letter': 'NextLetter',
  context: 'ToggleContextMenu', osd: 'ToggleOsd', 'osd-menu': 'ToggleOsdMenu', stats: 'ToggleStats',
  fullscreen: 'ToggleFullscreen', guide: 'Guide', 'channel-up': 'ChannelUp', 'channel-down': 'ChannelDown',
};

/** @param {SessionRow} session */
function remoteControls({ SupportedCommands: commands, NowPlayingItem: item }) {
  if (!Array.isArray(commands) || item && !identifier(item.Id)) return;
  const keys = sourceRemoteKeys.filter(key => commands.includes(remoteCommands[key]) &&
    (key !== 'fullscreen' || item?.MediaType === 'Video'));
  const text = commands.includes('SendString');
  if (keys.length || text) return { keys, ...text && { text } };
}

/** Limit session administration to the advertised video display commands.
 * @param {SessionRow} session */
export function videoScreenControls(session) {
  const keys = session.NowPlayingItem?.MediaType === 'Video' ? remoteControls(session)?.keys : undefined;
  return {
    osd: keys?.includes('osd') ? remoteCommands.osd : undefined,
    stats: keys?.includes('stats') ? remoteCommands.stats : undefined,
    fullscreen: keys?.includes('fullscreen') ? remoteCommands.fullscreen : undefined,
  };
}

/** @param {Row} data @returns {Notice | undefined} */
function displayMessage(data) {
  const { Header, Text, TimeoutMs } = data.Arguments ?? {};
  if (typeof Text !== 'string' || !Text.trim() || Header != null && typeof Header !== 'string') return;
  const timeout = typeof TimeoutMs === 'string' && /^\d+$/.test(TimeoutMs) ? Number(TimeoutMs) : TimeoutMs ?? 0;
  if (!Number.isSafeInteger(timeout) || timeout < 0 || timeout > 2147483647) return;
  return { type: 'message', text: Text.trim(), ...Header?.trim() && { title: Header.trim() },
    ...timeout > 0 && { timeoutMs: timeout } };
}

/** @param {unknown} value */
export function seconds(value) {
  const ticks = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof ticks === 'number' && Number.isSafeInteger(ticks) && ticks >= 0 ? ticks / 10000000 : undefined;
}

/** @param {unknown} value */
function signedSeconds(value) {
  const delta = typeof value === 'string' && /^-?\d+$/.test(value) ? Number(value) : value;
  return typeof delta === 'number' && Number.isSafeInteger(delta) ? delta / 10000000 : undefined;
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

const repeats = { none: 'RepeatNone', one: 'RepeatOne', all: 'RepeatAll' };

/** @param {unknown} value @returns {'none' | 'one' | 'all' | undefined} */
function repeatMode(value) {
  if (value === 'RepeatNone') return 'none';
  if (value === 'RepeatOne') return 'one';
  if (value === 'RepeatAll') return 'all';
}

/** @param {Row} data @param {OrderField} orderField @returns {ModeCommand | undefined} */
function decodeMode(data, orderField) {
  if (data.Name === 'SetRepeatMode') {
    const mode = repeatMode(data.Arguments?.RepeatMode);
    if (mode) return { type: 'repeat', mode };
  }
  if (orderField === 'Shuffle' && data.Name === 'SetShuffle') {
    const raw = data.Arguments?.Shuffle;
    const value = typeof raw === 'string' ? raw.toLowerCase() : raw;
    if (value === true || value === 'true') return { type: 'shuffle', enabled: true };
    if (value === false || value === 'false') return { type: 'shuffle', enabled: false };
  }
  if (orderField === 'PlaybackOrder' && data.Name === 'SetShuffleQueue') {
    const mode = data.Arguments?.ShuffleMode;
    if (mode === 'Sorted' || mode === 'Shuffle') return { type: 'shuffle', enabled: mode === 'Shuffle' };
  }
}

/** @param {Output | undefined} output @param {OrderField} [orderField] */
export function playbackOutput(output, orderField = 'PlaybackOrder') {
  const volume = output?.volume;
  const queue = output?.queue;
  const entries = queue?.entries;
  const selected = entries?.[queue?.index ?? -1];
  if (queue && (!Array.isArray(entries) || !Number.isSafeInteger(queue.index) || !entries[queue.index] ||
      entries.some(row => !identifier(row?.itemId) || !identifier(row?.queueId)) ||
      new Set(entries.map(row => row.queueId)).size !== entries.length ||
      queue.repeat !== undefined && (typeof queue.repeat !== 'string' || !Object.hasOwn(repeats, queue.repeat)) ||
      queue.shuffled !== undefined && typeof queue.shuffled !== 'boolean')) throw Error('queue');
  return {
    VolumeLevel: typeof volume === 'number' && Number.isFinite(volume) && volume >= 0 && volume <= 100 ? Math.round(volume) : undefined,
    IsMuted: typeof output?.muted === 'boolean' ? output.muted : undefined,
    ...queue && selected && {
      RepeatMode: repeats[queue.repeat ?? 'none'],
      ...orderField === 'Shuffle'
        ? { Shuffle: queue.shuffled === true, PlaylistIndex: queue.index, PlaylistLength: queue.entries.length }
        : { PlaybackOrder: queue.shuffled ? 'Shuffle' : 'Default' },
      PlaylistItemId: selected.queueId,
      NowPlayingQueue: queue.entries.map(entry => ({ Id: entry.itemId, PlaylistItemId: entry.queueId })),
    },
  };
}

/** Match by occurrence, including when a movie occurs more than once.
 * @param {Row} session */
function queuePosition(session) {
  const queue = session.NowPlayingQueue;
  if (!Array.isArray(queue) || !identifier(session.PlaylistItemId)) return;
  const ids = new Set();
  let index = -1;
  for (const [i, entry] of queue.entries()) {
    if (!identifier(entry?.Id) || !identifier(entry?.PlaylistItemId) || ids.has(entry.PlaylistItemId)) return;
    ids.add(entry.PlaylistItemId);
    if (entry.PlaylistItemId === session.PlaylistItemId) index = i;
  }
  if (index >= 0 && matches(queue[index].Id, session.NowPlayingItem?.Id)) return { index, length: queue.length };
}

/** Some servers omit the queue while playing. A nonempty one must identify
 * the current occurrence unambiguously, including after a reorder.
 * @param {Row} session @param {OrderField} orderField */
export function queueState(session, orderField) {
  let queue = queuePosition(session);
  const entries = session.NowPlayingQueue;
  const missing = entries == null || Array.isArray(entries) && entries.length === 0;
  const { PlaylistIndex: index, PlaylistLength: length } = session;
  const summary = orderField === 'Shuffle' && (index != null || length != null)
    && !(index === 0 && length === 0 && missing);
  if (summary) {
    if (!Number.isSafeInteger(index) || !Number.isSafeInteger(length) || index < 0 || index >= length ||
        length > 2147483647 || !missing && (queue?.index !== index || queue?.length !== length)) queue = undefined;
    else if (missing) queue = { index, length };
  }
  const queueControls = !!queue || missing && !summary;
  const commands = Array.isArray(session.SupportedCommands) ? session.SupportedCommands : [];
  const state = session.PlayState;
  const repeat = queueControls && commands.includes('SetRepeatMode') ? repeatMode(state?.RepeatMode) : undefined;
  const shuffled = !queueControls ? undefined : orderField === 'Shuffle'
    ? commands.includes('SetShuffle') && typeof state?.Shuffle === 'boolean' ? state.Shuffle : undefined
    : commands.includes('SetShuffleQueue') && (state?.PlaybackOrder === 'Shuffle' || state?.PlaybackOrder === 'Default')
      ? state.PlaybackOrder === 'Shuffle' : undefined;
  return {
    controls: { queueControls, ...queue && { queue }, ...repeat && { repeat }, ...shuffled !== undefined && { shuffled } },
    occurrences: queue && !missing ? entries.map((/** @type {Row} */ entry) => [entry.Id, entry.PlaylistItemId]) : undefined,
  };
}

/** @param {Pick<NonNullable<Device['playing']>, 'queueControls' | 'queue' | 'repeat'>} controls @param {'next' | 'previous'} direction */
export function canNavigate(controls, direction) {
  const { queue, queueControls, repeat } = controls;
  return queueControls === true && (!queue || (direction === 'previous' ? queue.index > 0
    : queue.index < queue.length - 1 || repeat === 'all' || repeat === 'one'));
}

/** @param {Pick<NonNullable<Device['playing']>, 'repeat' | 'shuffled'>} controls @param {ModeCommand} command @param {OrderField} orderField */
export function modePayload(controls, command, orderField) {
  if (command.type === 'repeat') {
    if (!controls.repeat || typeof command.mode !== 'string' || !Object.hasOwn(repeats, command.mode)) throw Error('forbidden');
    return { Name: 'SetRepeatMode', Arguments: { RepeatMode: repeats[command.mode] } };
  }
  if (command.type !== 'shuffle' || controls.shuffled === undefined || typeof command.enabled !== 'boolean') throw Error('forbidden');
  if (orderField === 'Shuffle') return { Name: 'SetShuffle', Arguments: { Shuffle: command.enabled } };
  return { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: command.enabled ? 'Shuffle' : 'Sorted' } };
}

/** @param {unknown} values @returns {values is string[]} */
function itemList(values) {
  return Array.isArray(values) && values.length > 0 && Array.from(values).every(identifier);
}

/** @param {unknown} values @param {boolean} numeric */
function commandItems(values, numeric) {
  if (itemList(values)) return values.slice();
  // Emby sends numeric IDs on the socket even though the library and
  // MediaSourceId use strings. Preserve the order and every occurrence.
  if (numeric && Array.isArray(values) && values.length > 0 &&
      Array.from(values).every(value => Number.isSafeInteger(value) && value > 0)) return values.map(String);
}

/** @param {Row} data @returns {QueueEdit | undefined} */
function decodeQueueEdit(data) {
  const { PlaylistItemId: queueId, PlaylistItemIds: ids, NewIndex } = data.Arguments ?? {};
  if (data.Name === 'RemoveFromPlaylist' && typeof ids === 'string') {
    const queueIds = ids.split(',');
    if (itemList(queueIds) && new Set(queueIds).size === queueIds.length) return { type: 'remove-entries', queueIds };
    return;
  }
  if (!identifier(queueId)) return;
  if (data.Name === 'SetCurrentPlaylistItem') return { type: 'select-entry', queueId };
  if (data.Name !== 'MovePlaylistItem') return;
  const index = typeof NewIndex === 'string' && /^(?:0|[1-9]\d{0,9})$/.test(NewIndex) ? Number(NewIndex) : NewIndex;
  if (Number.isSafeInteger(index) && index >= 0 && index <= 2147483647) return { type: 'move-entry', queueId, index };
}

/** @param {{ SupportedCommands?: string[], PlayState?: { VolumeLevel?: number, IsMuted?: boolean } }} row @returns {Sound} */
export function soundControls(row) {
  /** @param {string} command */
  const supports = command => Array.isArray(row.SupportedCommands) && row.SupportedCommands.includes(command);
  const volume = row.PlayState?.VolumeLevel;
  const muted = row.PlayState?.IsMuted;
  return {
    setVolume: supports('SetVolume'), up: supports('VolumeUp'), down: supports('VolumeDown'),
    volume: typeof volume === 'number' && Number.isInteger(volume) && volume >= 0 && volume <= 100 ? volume : undefined,
    muted: typeof muted === 'boolean' ? muted : undefined,
    mute: muted === true && supports('Unmute') ? 'unmute' : muted === false && supports('Mute') ? 'mute'
      : supports('ToggleMute') ? 'toggle-mute' : undefined,
  };
}

/** @param {Sound} controls @param {SoundCommand} command */
export function soundPayload(controls, command) {
  if (command.type === 'volume' && controls.setVolume) {
    const level = command.level;
    if (!Number.isInteger(level) || level < 0 || level > 100) throw Error('invalid-setting');
    return { Name: 'SetVolume', Arguments: { Volume: String(level) } };
  }
  if (command.type === 'volume-up' && controls.up) return { Name: 'VolumeUp' };
  if (command.type === 'volume-down' && controls.down) return { Name: 'VolumeDown' };
  if (controls.mute && command.type === controls.mute) {
    return { Name: controls.mute === 'mute' ? 'Mute' : controls.mute === 'unmute' ? 'Unmute' : 'ToggleMute' };
  }
  throw Error('forbidden');
}

/** @param {Row} data @returns {SoundCommand | undefined} */
function decodeSound(data) {
  switch (data.Name) {
    case 'SetVolume': {
      const value = data.Arguments?.Volume;
      const level = typeof value === 'string' && /^(?:0|[1-9]\d?|100)$/.test(value) ? Number(value) : value;
      if (typeof level === 'number' && Number.isInteger(level) && level >= 0 && level <= 100) return { type: 'volume', level };
      return;
    }
    case 'VolumeUp': return { type: 'volume-up' };
    case 'VolumeDown': return { type: 'volume-down' };
    case 'Mute': return { type: 'mute' };
    case 'Unmute': return { type: 'unmute' };
    case 'ToggleMute': return { type: 'toggle-mute' };
  }
}

/** @param {number} index @param {number} minimum */
function validTrack(index, minimum) {
  return Number.isSafeInteger(index) && index >= minimum && index <= 2147483647;
}

/** @param {Row} session @returns {{ tracks: Track[], audio?: number, subtitle?: number } | undefined} */
export function trackControls(session) {
  const item = session.NowPlayingItem, state = session.PlayState;
  const streams = item?.MediaStreams, commands = session.SupportedCommands;
  if (!state || !Array.isArray(streams) || !Array.isArray(commands)) return;
  const selectAudio = commands.includes('SetAudioStreamIndex');
  const selectSubtitle = commands.includes('SetSubtitleStreamIndex');
  if (!selectAudio && !selectSubtitle) return;
  const candidates = streams.filter(stream => stream && (stream.Type === 'Audio' && selectAudio || stream.Type === 'Subtitle' && selectSubtitle));
  const seen = new Set(), ambiguous = new Set();
  for (const stream of candidates) {
    const key = stream.Type + ':' + stream.Index;
    if (!validTrack(stream.Index, 0) || seen.has(key)) ambiguous.add(stream.Type);
    seen.add(key);
  }
  const available = trackSummaries(item, candidates.filter(stream => !ambiguous.has(stream.Type)));
  const audio = available.filter(track => track.kind === 'audio');
  const subtitle = available.filter(track => track.kind === 'subtitle');
  const audioIndex = state.AudioStreamIndex, subtitleIndex = state.SubtitleStreamIndex;
  const canAudio = audio.length > 1 && (audioIndex == null || audio.some(track => track.index === audioIndex));
  const canSubtitle = subtitle.length > 0 && (subtitleIndex == null || subtitleIndex === -1 || subtitle.some(track => track.index === subtitleIndex));
  if (!canAudio && !canSubtitle) return;
  return { tracks: [...canAudio ? audio : [], ...canSubtitle ? subtitle : []],
    ...(canAudio && audioIndex != null && { audio: audioIndex }),
    ...(canSubtitle && subtitleIndex != null && { subtitle: subtitleIndex }) };
}

/** @param {readonly Track[] | undefined} tracks @param {TrackCommand} command */
export function trackPayload(tracks, command) {
  const audio = command.type === 'audio-track';
  if (!validTrack(command.index, audio ? 0 : -1)
      || !tracks?.some(track => track.kind === (audio ? 'audio' : 'subtitle') && (command.index === -1 || track.index === command.index))) {
    throw Error('forbidden');
  }
  return { Name: audio ? 'SetAudioStreamIndex' : 'SetSubtitleStreamIndex', Arguments: { Index: String(command.index) } };
}

/** @param {Row} data @returns {TrackCommand | undefined} */
function decodeTrack(data) {
  const audio = data.Name === 'SetAudioStreamIndex';
  if (!audio && data.Name !== 'SetSubtitleStreamIndex') return;
  const raw = data.Arguments?.Index;
  const index = typeof raw === 'string' && /^(?:-1|0|[1-9]\d{0,9})$/.test(raw) ? Number(raw) : raw;
  if (typeof index !== 'number' || !validTrack(index, audio ? 0 : -1)) return;
  return { type: audio ? 'audio-track' : 'subtitle-track', index };
}

/** @param {Row} row */
export function playbackIdentity(row) {
  // Jellyfin Web can report an empty PlaySessionId for direct play. A queue
  // occurrence or a newly opened live stream still identifies a new playback.
  return { id: row.Id, device: row.DeviceId ?? '', user: row.UserId ?? '', server: row.ServerId ?? '',
    item: row.NowPlayingItem?.Id ?? '', version: row.PlayState?.MediaSourceId ?? '',
    play: row.PlayState?.PlaySessionId ?? '', occurrence: row.PlaylistItemId ?? '',
    live: row.PlayState?.LiveStreamId ?? '' };
}

/** @param {(path: string, init?: RequestInit) => Promise<Response>} request @param {string} userId @returns {Promise<SessionRow[]>} */
export async function controllableSessions(request, userId) {
  const response = await request('Sessions?' + new URLSearchParams({ controllableByUserId: userId }), { cache: 'no-store' });
  const rows = await response.json();
  if (!Array.isArray(rows)) throw Error('response');
  return rows.filter(row => row?.SupportsRemoteControl === true && row.IsActive !== false && identifier(row.Id));
}

/** @param {string} id @param {'pause' | 'resume' | 'toggle' | 'stop' | 'next' | 'previous' | 'rewind' | 'fast-forward'} command */
export function playstatePath(id, command) {
  const names = { pause: 'Pause', resume: 'Unpause', toggle: 'PlayPause', stop: 'Stop',
    next: 'NextTrack', previous: 'PreviousTrack', rewind: 'Rewind', 'fast-forward': 'FastForward' };
  if (!identifier(id) || !Object.hasOwn(names, command)) throw Error('command');
  return 'Sessions/' + encodeURIComponent(id) + '/Playing/' + names[command];
}

/**
 * The receiver resolves catalog identities under its own slot, token and
 * network policy. Explicit navigation and text input are outbound only.
 * @param {(path: string, init?: RequestInit) => Promise<Response>} request
 * @param {string} serverId
 * @param {string} userId
 * @param {string} deviceId
 * @param {{ orderField?: OrderField; relativeSeek?(signal?: AbortSignal): Promise<boolean>; acceptQueueEdits?: boolean; numericItemIds?: boolean }} [options]
 */
export function devicePlayback(request, serverId, userId, deviceId, { orderField = 'PlaybackOrder', relativeSeek,
  acceptQueueEdits = orderField === 'Shuffle', numericItemIds = false } = {}) {
  if (!identifier(serverId) || !identifier(userId) || !deviceId || /^0{32}$/.test(identity(userId))) return;
  /** @type {Map<string, string>} */
  let revisions = new Map();
  /** @type {Map<string, SessionRow>} */
  let receivers = new Map();
  /** @type {Map<string, { key: string; revision: string }>} */
  const reviews = new Map();
  const queuePrefix = !acceptQueueEdits ? undefined : orderField === 'Shuffle' ? '' : 'emby/';
  const connection = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let nextRevision = 0, generation = 0;
  /** @param {AbortSignal} [signal] @returns {typeof request} */
  function authorized(signal) {
    if (!signal) return request;
    return (path, init) => {
      if (signal.aborted) throw Error('forbidden');
      return request(path, { ...init, signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
    };
  }
  /** @param {unknown} value */
  function previewId(value) {
    const itemId = commandItems([value], numericItemIds)?.[0];
    if (!itemId || /^0+$/.test(identity(itemId)) || !numericItemIds && !/^[a-f0-9]{32}$/i.test(identity(itemId))) return;
    return itemId;
  }
  /** @param {import('../plugin-sdk/src/index.ts').SourceDeviceMedia} [media] */
  function listPlaybackDevices(media = 'video') {
    if (media !== 'audio' && media !== 'video') throw Error('unsupported');
    return discover(media);
  }
  /** Keep live revisions for both kinds when a controller switches between panels.
   * @param {import('../plugin-sdk/src/index.ts').SourceDeviceMedia | 'all'} media
   * @param {AbortSignal} [signal] @returns {Promise<Device[]>} */
  async function discover(media, signal) {
    const reading = ++generation;
    const rows = await controllableSessions(authorized(signal), userId);
    if (signal?.aborted) throw Error('forbidden');
    const relative = relativeSeek && rows.some(row => matches(row.UserId, userId) && row.DeviceId !== deviceId &&
      row.PlayState?.CanSeek === true && seconds(row.NowPlayingItem?.RunTimeTicks)) && await relativeSeek(signal);
    if (signal?.aborted) throw Error('forbidden');
    if (reading !== generation) throw Error('configuration-changed');
    const seen = new Set(), duplicate = new Set(), next = new Map(), active = new Map();
    for (const { Id } of rows) {
      if (seen.has(Id)) duplicate.add(Id);
      seen.add(Id);
    }
    /** @type {Device[]} */
    const devices = [];
    for (const session of rows) {
      if (!matches(session.UserId, userId) || session.ServerId && !matches(session.ServerId, serverId) ||
          typeof session.DeviceId !== 'string' || !session.DeviceId || session.DeviceId === deviceId ||
          !Array.isArray(session.PlayableMediaTypes) ||
          typeof session.DeviceName !== 'string' || !session.DeviceName.trim() || duplicate.has(session.Id)) continue;
      const video = session.PlayableMediaTypes.includes('Video'), audio = session.PlayableMediaTypes.includes('Audio');
      if (!video && !audio) continue;
      const item = session.NowPlayingItem, state = session.PlayState;
      const duration = seconds(item?.RunTimeTicks);
      const controls = soundControls(session);
      const sound = controls.setVolume || controls.up || controls.down || controls.mute ? { sound: controls } : {};
      const tracks = trackControls(session);
      const queue = queueState(session, orderField);
      const canSeek = state?.CanSeek === true && !!duration;
      const edits = queue.controls.queue && Array.isArray(session.SupportedCommands) && session.SupportedCommands.filter(
        name => ['SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist'].includes(name)).sort();
      const remote = remoteControls(session);
      const key = JSON.stringify([playbackIdentity(session), video, audio, tracks?.tracks, queue, edits, !!relative && canSeek,
        remote && [session.DeviceName, session.Client, remote]]);
      const revision = revisions.get(key) ?? connection + '/' + ++nextRevision;
      const playing = item && identifier(item.Id) && state;
      if (playing || remote) next.set(key, revision);
      if (playing && queue.controls.queue) active.set(revision, session);
      if (media === 'audio' && !audio || media === 'video' && !video) continue;
      devices.push({
        id: session.Id, name: session.DeviceName.trim().slice(0, 160),
        client: typeof session.Client === 'string' ? session.Client.slice(0, 100) : '',
        ...!item && Array.isArray(session.SupportedCommands) && session.SupportedCommands.includes('DisplayContent') && { canPreview: true },
        ...remote && { remote: { ...remote, revision } },
        playing: playing ? {
          itemId: item.Id, title: typeof item.Name === 'string' ? item.Name.slice(0, 300) : '',
          paused: state.IsPaused === true, position: seconds(state.PositionTicks) ?? 0, duration,
          canSeek, ...relative && canSeek && { relativeSeek: true }, revision, ...sound, ...tracks, ...queue.controls,
        } : undefined,
      });
    }
    revisions = next;
    receivers = active;
    for (const revision of reviews.keys()) if (!active.has(revision)) reviews.delete(revision);
    return devices;
  }

  /** @param {string} id @param {string} revision @param {AbortSignal} [signal] */
  async function reviewQueue(id, revision, signal) {
    const session = receivers.get(revision);
    if (!session || session.Id !== id) throw Error('configuration-changed');
    const queue = queueState(session, orderField).controls.queue;
    if (!queue) throw Error('configuration-changed');
    const reading = generation;
    const value = await receiverQueue(authorized(signal), userId, session, queue, queuePrefix);
    if (reading !== generation) throw Error('configuration-changed');
    const current = (await discover('all', signal)).find(device => device.id === id);
    if (current?.playing?.revision !== revision) throw Error('configuration-changed');
    const key = JSON.stringify(value);
    const last = reviews.get(revision);
    const stamp = last?.key === key ? last.revision : connection + '/queue/' + ++nextRevision;
    reviews.set(revision, { key, revision: stamp });
    return { ...value, revision: stamp };
  }

  /** @param {string} id @param {string} revision */
  async function readDeviceQueue(id, revision) {
    return queueReview(await reviewQueue(id, revision));
  }

  /** @param {string} id @param {string} revision @param {string} queueRevision @param {QueueEdit} edit @param {AbortSignal} [signal] */
  async function editDeviceQueue(id, revision, queueRevision, edit, signal) {
    if (!queueRevision || reviews.get(revision)?.revision !== queueRevision) throw Error('configuration-changed');
    const snapshot = await reviewQueue(id, revision, signal);
    if (snapshot.revision !== queueRevision || reviews.get(revision)?.revision !== queueRevision) throw Error('configuration-changed');
    const latest = receivers.get(revision);
    if (!latest || latest.Id !== id) throw Error('configuration-changed');
    const version = latest.PlayState?.MediaSourceId;
    const tracks = latest.NowPlayingItem?.MediaType === 'Video' ? trackControls(latest) : undefined;
    reviews.delete(revision);
    await applyQueueEdit(authorized(signal), id, snapshot, edit, queuePrefix,
      identifier(version) ? { version, audio: tracks?.audio, subtitle: tracks?.subtitle } : undefined);
  }

  /** @param {string} id @param {Command} command @param {string} [revision] @param {AbortSignal} [signal] */
  async function sendDeviceCommand(id, command, revision, signal) {
    if (!identifier(id)) throw Error('device');
    const sending = command.type === 'play' || command.type === 'enqueue' || command.type === 'preview';
    if (sending && command.media !== undefined && command.media !== 'video' && command.media !== 'audio') throw Error('unsupported');
    const send = authorized(signal);
    // Resolve the sender's current canonical metadata before the final
    // device check. Never forward title, type or image URLs from the picker.
    let preview;
    if (command.type === 'preview') {
      const itemId = previewId(command.itemId);
      if (!itemId) throw Error('item');
      const path = 'Users/' + encodeURIComponent(userId) + '/Items/' + encodeURIComponent(itemId);
      const row = await (await send(path, { cache: 'no-store' })).json();
      if (!matches(row?.Id, itemId) || typeof row.Name !== 'string' || !row.Name.trim() || !identifier(row.Type)) throw Error('item');
      preview = { Name: 'DisplayContent', Arguments: { ItemId: row.Id, ItemName: row.Name, ItemType: row.Type } };
    }
    const target = (await discover(sending ? command.media ?? 'video' : 'all', signal)).find(device => device.id === id);
    if (!target) throw Error('device');
    if (command.type === 'remote-key' || command.type === 'remote-text') {
      const remote = target.remote;
      if (!remote || !revision || remote.revision !== revision) throw Error('configuration-changed');
      let payload;
      if (command.type === 'remote-key') {
        if (!remote.keys.includes(command.key)) throw Error('configuration-changed');
        payload = { Name: remoteCommands[command.key] };
      } else {
        if (!remote.text || !validRemoteText(command.text)) throw Error('configuration-changed');
        payload = { Name: 'SendString', Arguments: { String: command.text } };
      }
      await send('Sessions/' + encodeURIComponent(id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return;
    }
    if (revision !== undefined && revision !== target.playing?.revision) throw Error('configuration-changed');
    if (command.type === 'preview') {
      if (!target.canPreview || target.playing || !preview) throw Error('configuration-changed');
      await send('Sessions/' + encodeURIComponent(id) + '/Command', { method: 'POST', body: JSON.stringify(preview) });
      return;
    }
    let path = 'Sessions/' + encodeURIComponent(id) + '/Playing';
    if (command.type === 'play') {
      if (command.media === 'audio' && (command.audio !== undefined || command.subtitle !== undefined)) throw Error('track');
      if (!identifier(command.itemId) || command.versionId !== undefined && !identifier(command.versionId)) throw Error('item');
      if (command.queue && (!itemList(command.queue.itemIds) || !Number.isSafeInteger(command.queue.index) ||
          command.queue.itemIds[command.queue.index] !== command.itemId)) throw Error('queue');
      const query = new URLSearchParams({ playCommand: 'PlayNow', itemIds: command.queue?.itemIds.join(',') ?? command.itemId,
        startPositionTicks: ticks(command.position) });
      if (command.queue) query.set('startIndex', String(command.queue.index));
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
    } else if (command.type === 'enqueue') {
      if (!revision || !target.playing?.queueControls) throw Error('configuration-changed');
      if (!itemList(command.itemIds) || !['next', 'last'].includes(command.placement)) throw Error('queue');
      path += '?' + new URLSearchParams({ playCommand: command.placement === 'next' ? 'PlayNext' : 'PlayLast',
        itemIds: command.itemIds.join(',') });
    } else if (command.type === 'repeat' || command.type === 'shuffle') {
      if (!revision || !target.playing?.queueControls) throw Error('configuration-changed');
      const payload = modePayload(target.playing, command, orderField);
      await send('Sessions/' + encodeURIComponent(id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return;
    } else if (command.type === 'seek') {
      if (!target.playing?.canSeek || command.position > (target.playing.duration ?? 0)) throw Error('position');
      path = seekPath(id, command.position, target.playing.duration ?? 0);
    } else if (command.type === 'seek-relative') {
      if (!revision || !target.playing?.relativeSeek) throw Error('configuration-changed');
      const delta = Math.round(command.offset * 10000000);
      if (!Number.isFinite(command.offset) || !Number.isSafeInteger(delta)) throw Error('position');
      path += '/SeekRelative?seekPositionTicks=' + delta;
    } else if (command.type === 'audio-track' || command.type === 'subtitle-track') {
      if (!revision) throw Error('configuration-changed');
      const payload = trackPayload(target.playing?.tracks, command);
      await send('Sessions/' + encodeURIComponent(id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return;
    } else if (command.type === 'volume' || command.type === 'volume-up' || command.type === 'volume-down'
        || command.type === 'mute' || command.type === 'unmute' || command.type === 'toggle-mute') {
      if (!target.playing?.sound) throw Error('forbidden');
      const payload = soundPayload(target.playing.sound, command);
      await send('Sessions/' + encodeURIComponent(id) + '/Command', { method: 'POST', body: JSON.stringify(payload) });
      return;
    } else {
      if (command.type === 'previous' || command.type === 'next') {
        if (!revision || !target.playing?.queueControls || !canNavigate(target.playing, command.type)) {
          throw Error('configuration-changed');
        }
      }
      if ((command.type === 'rewind' || command.type === 'fast-forward') && !target.playing?.canSeek) throw Error('position');
      path = playstatePath(id, command.type);
    }
    await send(path, { method: 'POST' });
  }

  /** @param {boolean} enabled @param {import('../plugin-sdk/src/index.ts').SourceReceiverControls} [controls] @param {AbortSignal} [signal] */
  async function setPlaybackReceiver(enabled, controls, signal) {
    const commands = [];
    if (enabled && controls?.messages) commands.push('DisplayMessage');
    if (enabled && controls?.itemPreviews) commands.push('DisplayContent');
    if (enabled && controls?.queueModes) {
      commands.push('SetRepeatMode', orderField === 'Shuffle' ? 'SetShuffle' : 'SetShuffleQueue');
    }
    // The Jellyfin capabilities enum does not include occurrence commands.
    // Use the server's string-valued capabilities route when available.
    const editing = enabled && controls?.queueEdits && queuePrefix !== undefined;
    if (editing) {
      commands.push('SetCurrentPlaylistItem', 'MovePlaylistItem', 'RemoveFromPlaylist');
    }
    if (enabled && controls?.volume) commands.push('SetVolume', 'VolumeUp', 'VolumeDown');
    if (enabled && controls?.mute) commands.push('Mute', 'Unmute', 'ToggleMute');
    if (enabled && controls?.audioTracks) commands.push('SetAudioStreamIndex');
    if (enabled && controls?.subtitleTracks) commands.push('SetSubtitleStreamIndex');
    if (enabled && controls?.onScreenDisplay) commands.push('ToggleOsd');
    if (enabled && controls?.statistics) commands.push('ToggleStats');
    if (enabled && controls?.fullscreen) commands.push('ToggleFullscreen');
    await authorized(signal)((editing ? queuePrefix : '') + 'Sessions/Capabilities/Full', { method: 'POST', body: JSON.stringify({
      PlayableMediaTypes: enabled ? controls?.audioPlayback ? ['Video', 'Audio'] : ['Video'] : [],
      SupportedCommands: commands, SupportsMediaControl: enabled,
      SupportsPersistentIdentifier: true,
    }) });
  }

  /** @param {unknown} message @returns {import('../plugin-sdk/src/index.ts').SourceReceiverEvent | undefined} */
  function decodeDeviceCommand(message) {
    if (!message || typeof message !== 'object') return;
    const { MessageType, Data: data, ServerId } = /** @type {Row} */ (message);
    if (!data || ServerId && !matches(ServerId, serverId) || data.ServerId && !matches(data.ServerId, serverId)) return;
    // The dedicated message route sends a GeneralCommand with no controlling
    // user. Only inert text may come from that route. Media still requires the
    // signed-in account on every command, including volume and track changes.
    if (MessageType === 'GeneralCommand' && data.Name === 'DisplayMessage') return displayMessage(data);
    if (!matches(data.ControllingUserId, userId)) return;
    if (MessageType === 'GeneralCommand' && data.Name === 'ToggleStats') return { type: 'toggle-stats' };
    if (MessageType === 'GeneralCommand' && data.Name === 'ToggleOsd') return { type: 'toggle-osd' };
    if (MessageType === 'GeneralCommand' && data.Name === 'ToggleFullscreen') return { type: 'toggle-fullscreen' };
    if (MessageType === 'GeneralCommand' && data.Name === 'DisplayContent') {
      const itemId = previewId(data.Arguments?.ItemId);
      return itemId ? { type: 'preview', itemId } : undefined;
    }
    if (MessageType === 'GeneralCommand') return decodeSound(data) ?? decodeTrack(data) ?? decodeMode(data, orderField)
      ?? (acceptQueueEdits ? decodeQueueEdit(data) : undefined);
    if (MessageType === 'Playstate') {
      switch (data.Command) {
        case 'Stop': return { type: 'stop' };
        case 'Pause': return { type: 'pause' };
        case 'Unpause': return { type: 'resume' };
        case 'PlayPause': return { type: 'toggle' };
        case 'NextTrack': return { type: 'next' };
        case 'PreviousTrack': return { type: 'previous' };
        case 'Rewind': return { type: 'rewind' };
        case 'FastForward': return { type: 'fast-forward' };
        case 'SeekRelative': {
          if (!relativeSeek) return;
          const offset = signedSeconds(data.SeekPositionTicks);
          return offset === undefined ? undefined : { type: 'seek-relative', offset };
        }
        case 'Seek': {
          const position = seconds(data.SeekPositionTicks);
          return position === undefined ? undefined : { type: 'seek', position };
        }
      }
    }
    if (MessageType !== 'Play') return;
    const itemIds = commandItems(data.ItemIds, numericItemIds);
    if (!itemIds) return;
    if (data.PlayCommand === 'PlayNext' || data.PlayCommand === 'PlayLast') {
      return { type: 'enqueue', placement: data.PlayCommand === 'PlayNext' ? 'next' : 'last', itemIds };
    }
    if (data.PlayCommand !== 'PlayNow') return;
    const index = data.StartIndex ?? 0;
    const position = seconds(data.StartPositionTicks ?? 0);
    if (!Number.isSafeInteger(index) || index < 0 || index >= itemIds.length || !identifier(itemIds[index]) ||
        position === undefined || data.MediaSourceId != null && !identifier(data.MediaSourceId) ||
        data.AudioStreamIndex != null && !validTrack(data.AudioStreamIndex, 0) ||
        data.SubtitleStreamIndex != null && !validTrack(data.SubtitleStreamIndex, -1)) return;
    return { type: 'play', itemId: itemIds[index], position, versionId: data.MediaSourceId ?? undefined,
      audio: data.AudioStreamIndex ?? undefined, subtitle: data.SubtitleStreamIndex ?? undefined,
      ...itemIds.length > 1 && { queue: { itemIds, index } } };
  }
  return { listPlaybackDevices, readDeviceQueue, editDeviceQueue, sendDeviceCommand, setPlaybackReceiver, decodeDeviceCommand };
}
