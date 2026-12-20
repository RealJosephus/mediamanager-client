// @ts-check
import { adminOperations, connectAdminKey } from '../media-browser-admin.mjs';
import { storageAdmin } from './storage-admin.mjs';
import labels from './admin-labels.mjs';
import { nodePackages, packageGuard } from './node-admin.mjs';
import { accountEditor } from './account-admin.mjs';
import { configurationEditor } from './configuration-admin.mjs';
import { validId as validSourceId, key as sourceKey } from '../presentation-cards.mjs';
import { devicePlayback } from '../device-playback.mjs';
import { subtitleTracks, videoLibrary } from '../video-library.mjs';
import { recordingList, editTimerLimits, timerLimits, programBadges } from '../recording.mjs';
import { buildQualities, progressiveVideoPlan, videoContainer, musicBudget, musicQualities, musicStartTicks, musicTimelineStart, mp3Ceiling } from '../library-quality.mjs';
import { isManagementIdentity } from '../media-browser-auth.mjs';
import { libraryAudio, libraryAudioTrack } from '../library-audio.mjs';

const pageSize = 40;
/** @param {import('../media-browser-admin.mjs').AdminRequest} request */
function adminCapabilities(request) {
  return /** @type {const} */ ({
    backups: 'required', backupRevisions: true, linePages: true, listingCatalog: true, labels, extension: storageAdmin(request),
    accountEditor: accountEditor(request), reviewConfiguration: configurationEditor(request),
    packages: { localRepositories: true, bundledRepository: 'mediamanager://plugins/bundled', pinRepository: true,
      local: nodePackages(request), guard: packageGuard(request) },
  });
}
const guid = /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;
const directFormats = [
  { container: 'mp4,m4v,mov', codec: 'h264', mime: 'video/mp4; codecs="avc1.42E01E"', audio: 'aac', audioMime: 'audio/mp4; codecs="mp4a.40.2"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
];
const hlsMime = 'application/vnd.apple.mpegurl';
export const playbackTypes = [...new Set([...directFormats.flatMap(format => [format.mime, format.audioMime]), hlsMime])];
// The bundled demuxers and decoders can play these original files without a server-side conversion.
const decoderProfiles = [
  { extension: 'mkv', Container: 'mkv,matroska,webm' }, { extension: 'mp4', Container: 'mp4,m4v,mov' },
].map(profile => ({ ...profile, Type: 'Video', VideoCodec: 'h264,hevc,vp8,vp9,av1,mpeg4,mpeg2video',
  AudioCodec: 'aac,ac3,eac3,dts,truehd,alac,flac,mp3,opus,vorbis,pcm_s16le,pcm_s24le,pcm_f32le' }));
// Lowercase HLS codec names match the server's case-sensitive HLS allowlists.
const transcodingProfiles = [{
  Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4',
  VideoCodec: 'h264', AudioCodec: 'aac', CopyTimestamps: false, SegmentLength: 3, MinSegments: 1,
}];
const externalSubtitleProfiles = [
  { Format: 'vtt', Method: 'External' },
  { Format: 'srt', Method: 'External' },
  { Format: 'subrip', Method: 'External' },
  { Format: 'ass', Method: 'External' },
  { Format: 'ssa', Method: 'External' },
  { Format: 'pgssub', Method: 'External' },
  { Format: 'sup', Method: 'External' },
  { Format: 'dvdsub', Method: 'External', Container: 'mks' },
];
const embeddedSubtitleProfiles = ['subrip', 'srt', 'ass', 'ssa', 'pgssub', 'dvdsub']
  .map(Format => ({ Format, Method: 'Embed', Container: 'mkv,matroska' }));

/** @typedef {'vtt' | 'srt' | 'ass' | 'ssa' | 'sup' | 'mks'} ExternalSubtitleFormat */
/** @param {string} pathname @param {string | undefined} codec @returns {ExternalSubtitleFormat | undefined} */
function subtitleFormat(pathname, codec) {
  const extMatch = /\.([a-z0-9]+)$/i.exec(pathname);
  const raw = (extMatch?.[1] ?? codec ?? '').toLowerCase();
  if (raw === 'vtt' || raw === 'webvtt') return 'vtt';
  if (raw === 'srt' || raw === 'subrip') return 'srt';
  if (raw === 'ass') return 'ass';
  if (raw === 'ssa') return 'ssa';
  if (raw === 'sup' || raw === 'pgssub' || raw === 'pgs') return 'sup';
  if (raw === 'mks' || raw === 'dvdsub' || raw === 'vobsub') return 'mks';
}
/**
 * @param {Record<string, unknown> | undefined} source
 * @param {Record<string, unknown> | undefined} [item]
 * @returns {Pick<import('../../plugin-sdk/src/index.ts').SourceVideoDetail, 'spatialVideo' | 'protectedContent'>}
 */
function videoMetadata(source, item) {
  const format = source?.Video3DFormat ?? item?.Video3DFormat;
  const formats = /** @type {const} */ (['HalfSideBySide', 'FullSideBySide', 'FullTopAndBottom', 'HalfTopAndBottom', 'MVC']);
  const packings = /** @type {const} */ (['half-sbs', 'full-sbs', 'full-tab', 'half-tab', 'multiview']);
  const index = typeof format === 'number' ? format : formats.findIndex(value => value === format);
  const packing = format == null || format === '' || format === 'None' ? undefined : packings[index] ?? 'unknown';
  const path = source?.Path ?? item?.Path;
  let fileName;
  if (typeof path === 'string') {
    if (path.includes('://')) {
      // Network shares can also carry filename tags. Discard authority, signed queries and opaque route components.
      try {
        const name = decodeURIComponent(new URL(path).pathname.split('/').pop() ?? '');
        if (/\.(?:[a-z0-9]{2,5}|mpeg2?ts)$/i.test(name) && !/[\\/?#]/.test(name)) fileName = name.slice(-255);
      } catch { /* No usable filename. */ }
    } else fileName = path.split(/[?#]/, 1)[0]?.split(/[\\/]/).pop()?.slice(-255);
  }
  const protectedContent = [source, item].some(value => value?.IsEncrypted === true ||
    (Array.isArray(value?.DrmInfos) && value.DrmInfos.length > 0) ||
    (Array.isArray(value?.MediaStreams) && value.MediaStreams.some(track => track?.IsEncrypted === true)));
  return { ...(packing || fileName ? { spatialVideo: { packing, fileName } } : {}), ...(protectedContent ? { protectedContent } : {}) };
}

const videoTranscodeReasons = new Set([
  'VideoCodecNotSupported', 'VideoProfileNotSupported', 'VideoLevelNotSupported', 'VideoResolutionNotSupported',
  'VideoBitDepthNotSupported', 'VideoFramerateNotSupported', 'RefFramesNotSupported', 'AnamorphicVideoNotSupported',
  'InterlacedVideoNotSupported', 'VideoBitrateNotSupported', 'VideoRangeTypeNotSupported', 'VideoCodecTagNotSupported',
  'VideoRotationNotSupported', 'ContainerBitrateExceedsLimit', 'UnknownVideoStreamInfo', 'DirectPlayError',
]);

/** @param {string} target @param {string} root */
function resolveServerUrl(target, root) {
  const trimmed = target.trim();
  if (!trimmed) throw new Error('response');
  const base = new URL(root);
  let resolved;
  try {
    if (trimmed.startsWith('//')) throw new Error('response');
    if (trimmed.startsWith('/')) {
      // Avoid duplicating the reverse-proxy subpath when the server already prefixed the returned URL.
      if (base.pathname !== '/' && trimmed.startsWith(base.pathname)) {
        resolved = new URL(trimmed, base.origin + '/');
      } else {
        resolved = new URL(trimmed.replace(/^\/+/, ''), root);
      }
    } else {
      resolved = new URL(trimmed, root);
    }
  } catch { throw new Error('response'); }
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) {
    throw new Error('response');
  }
  return resolved;
}

/** @param {number} position */
function ticks(position) {
  const value = Math.round(position * 10000000);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** @param {string} address */
function serverRoot(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('address');
  }
  return url.href.replace(/\/*$/, '/');
}

/** @param {unknown} ticks */
function seconds(ticks) {
  const value = Number(ticks);
  return Number.isFinite(value) && value > 0 ? value / 10000000 : 0;
}

/** @param {unknown} entries @param {number} duration */
function movieChapters(entries, duration) {
  const chapters = [];
  for (const chapter of Array.isArray(entries) ? entries : []) {
    const raw = chapter?.StartPositionTicks;
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw))) continue;
    const ticks = Number(raw);
    if (!Number.isSafeInteger(ticks) || ticks < 0) continue;
    const start = seconds(ticks);
    if (duration > 0 && start >= duration) continue;
    chapters.push({ start, title: typeof chapter.Name === 'string' ? chapter.Name.trim() : '' });
  }
  return chapters.sort((a, b) => a.start - b.start);
}

/** @param {string} left @param {string} right */
function sameId(left, right) {
  return left.replace(/-/g, '').toLowerCase() === right.replace(/-/g, '').toLowerCase();
}

/** @param {Record<string, unknown> | undefined} raw */
function extractProviderIds(raw) {
  /** @type {{ tmdb?: string, imdb?: string, tvdb?: string }} */
  const ids = {};
  if (!raw || typeof raw !== 'object') return ids;
  for (const [key, value] of Object.entries(raw)) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const lower = key.toLowerCase();
    if (lower === 'tmdb') ids.tmdb = value.trim();
    else if (lower === 'imdb') ids.imdb = value.trim().toLowerCase();
    else if (lower === 'tvdb') ids.tvdb = value.trim();
  }
  return ids;
}

/**
 * @typedef {{ Id?: string, Name?: string, RunTimeTicks?: number | string, Container?: string, Bitrate?: number, HasSegments?: boolean }} MediaSourceDto
 * @typedef {{ PlaybackPositionTicks?: number | string, Played?: boolean, IsFavorite?: boolean, UnplayedItemCount?: number }} UserDataDto
 * @typedef {{ Id?: string, Name?: string, Type?: string, Container?: string, Path?: string, ProductionYear?: number, PremiereDate?: string, Trickplay?: unknown, HasSegments?: boolean,
 *   Overview?: string, RunTimeTicks?: number | string, Chapters?: unknown, ProviderIds?: Record<string, unknown>,
 *   ImageTags?: Record<string, unknown>, CanDownload?: boolean,
 *   SeriesId?: string, SeriesName?: string, SeasonId?: string,
 *   ParentIndexNumber?: number, IndexNumber?: number, IndexNumberEnd?: number,
 *   MediaSources?: MediaSourceDto[], UserData?: UserDataDto }} ItemDto
 * @param {ItemDto} item
 * @param {string} [root]
 */
function primaryPosterUrl(item, root) {
  if (!root || !item.Id || !guid.test(item.Id)) return undefined;
  const tag = item.ImageTags?.Primary;
  if (typeof tag !== 'string' || !tag.trim()) return undefined;
  const url = new URL('Items/' + encodeURIComponent(item.Id) + '/Images/Primary', root);
  url.searchParams.set('tag', tag.trim());
  url.searchParams.set('maxWidth', '400');
  return url.href;
}

const segmentKinds = /** @type {const} */ (['commercial', 'preview', 'recap', 'outro', 'intro']);
const segmentKindByNumber = /** @type {const} */ (['unknown', ...segmentKinds]);

/** @param {unknown} payload @param {number} duration @returns {import('../../plugin-sdk/src/index.ts').SourceMediaSegment[]} */
function readMediaSegments(payload, duration) {
  const data = /** @type {{ Items?: unknown[] }} */ (payload);
  if (!Array.isArray(data?.Items)) return [];
  return data.Items.flatMap(raw => {
    const row = /** @type {{ Type?: number | string, StartTicks?: number | string, EndTicks?: number | string }} */ (raw);
    const type = typeof row?.Type === 'number' ? segmentKindByNumber[row.Type] : String(row?.Type).toLowerCase();
    const kind = segmentKinds.find(value => value === type);
    const rawStart = Number(row?.StartTicks), rawEnd = Number(row?.EndTicks);
    if (!kind || row.StartTicks == null || !Number.isSafeInteger(rawStart) || rawStart < 0 || !Number.isSafeInteger(rawEnd)) return [];
    if (kind === 'intro' && duration > 0 && seconds(rawEnd) > duration) return [];
    const start = seconds(rawStart), end = duration > 0 ? Math.min(duration, seconds(rawEnd)) : seconds(rawEnd);
    return end > start ? [{ kind, start, end }] : [];
  });
}

/**
 * @param {unknown} data @param {string} itemId @param {string} version
 * @param {string} root @param {string} token
 * @returns {import('../../plugin-sdk/src/index.ts').SourceTimelinePreview | undefined}
 */
function readTrickplay(data, itemId, version, root, token) {
  if (!data || typeof data !== 'object') return;
  const set = Object.entries(data).find(([id]) => sourceKey(id) === sourceKey(version))?.[1];
  if (!set || typeof set !== 'object') return;
  const variants = Object.entries(set).flatMap(([key, info]) => {
    const width = Number(key), height = info?.Height, columns = info?.TileWidth, rows = info?.TileHeight;
    const interval = info?.Interval, count = info?.ThumbnailCount;
    if (![width, height, columns, rows, interval, count].every(value => Number.isSafeInteger(value) && value > 0)) return [];
    return [{ width, height, columns, rows, interval, count }];
  }).sort((a, b) => a.width - b.width);
  const selected = variants.find(variant => variant.width >= 320) ?? variants[variants.length - 1];
  if (!selected) return;
  const { width, height, columns, rows, interval, count } = selected;
  const base = new URL('Videos/' + encodeURIComponent(itemId) + '/Trickplay/' + width + '/', root);
  const query = new URLSearchParams({ MediaSourceId: version, ApiKey: token });
  return { kind: 'tiles', urlTemplate: base.href + '{index}.jpg?' + query, width, height, columns, rows,
    intervalSeconds: interval / 1000, frameCount: count };
}

/** @typedef {{ AccessToken: string, User: { Id: string, Name?: string, Policy?: { IsAdministrator?: boolean, EnableLiveTvAccess?: boolean, EnableLiveTvManagement?: boolean, SyncPlayAccess?: string, EnableAudioPlaybackTranscoding?: boolean, EnableVideoPlaybackTranscoding?: boolean, EnablePlaybackRemuxing?: boolean, EnableMediaPlayback?: boolean } }, ServerId?: string }} CatalogLogin */

/**
 * @param {string} deviceId
 * @param {string} version
 */
function authorizationHeader(deviceId, version) {
  return 'MediaBrowser Client="MediaManager Web", Device="Web browser", DeviceId="' +
    encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
}

/**
 * @param {string} root
 * @param {string} authorization
 * @param {import('../../plugin-sdk/src/index.ts').SourceFetch} transport
 * @param {() => string} [currentToken]
 */
function createRequest(root, authorization, transport, currentToken = () => '') {
  /** @param {string} path @param {import('../../plugin-sdk/src/index.ts').SourceRequestInit} [options] */
  return async function request(path, options) {
    const token = currentToken();
    const headers = new Headers({ 'Authorization': token ? authorization + ', Token="' + token + '"' : authorization });
    if (options?.body) headers.set('Content-Type', 'application/json');
    const condition = options?.headers && new Headers(options.headers).get('if-match');
    if (condition) headers.set('If-Match', condition);
    let response;
    try {
      response = await transport(new URL(path, root), {
        ...options, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: options?.signal ?? AbortSignal.timeout(options?.timeoutMs ?? 20000),
      });
    } catch {
      throw new Error('request');
    }
    if (!response.ok) {
      let reason;
      if (response.status === 422 && (path === 'Backup/Restore' || path === 'Backup/Create')) {
        const problem = await response.json().catch(() => undefined);
        if (problem?.status === 422 && typeof problem.code === 'string' && /^[a-z_]{1,48}$/.test(problem.code)) reason = problem.code;
      }
      throw Object.assign(new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request'),
        { status: response.status, reason });
    }
    return response;
  };
}

/**
 * A signed-in source owns one server, one user's token and the reverse proxy base path.
 * @param {{ address: string, username: string, password: string, deviceId: string, loginSnapshot?: CatalogLogin, version: string, deviceStorage?: import('../../plugin-sdk/src/index.ts').ScopedStorage, transport?: typeof fetch }} input
 */
export async function connectCatalog({ address, username, password, deviceId, version, loginSnapshot, transport = fetch, deviceStorage }) {
  const root = serverRoot(address);
  let token = '';
  const request = createRequest(root, authorizationHeader(deviceId, version), transport, () => token);
  /** @type {CatalogLogin} */
  const login = loginSnapshot ?? await (await request('Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: username, Pw: password }),
  })).json();
  if (typeof login.AccessToken !== 'string' || !/^[\w.-]+$/.test(login.AccessToken) ||
      typeof login.User?.Id !== 'string' || !guid.test(login.User.Id)) throw new Error('response');
  token = login.AccessToken;
  const syncPlay = groupPlayback(request, login.User);
  const socketUrl = new URL('socket', root);
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.searchParams.set('api_key', token);
  socketUrl.searchParams.set('deviceId', deviceId);
  /** @type {import('../../plugin-sdk/src/index.ts').SourceRealtimeConnection} */
  const realtime = {
    url: socketUrl.href,
    messageTypeField: 'MessageType',
    deviceMessageTypes: ['Play', 'Playstate'],
    syncMessageTypes: syncPlay ? ['SyncPlayGroupUpdate', 'SyncPlayCommand'] : undefined,
    invalidationTypes: { LibraryChanged: 'catalog', UserDataChanged: 'user-state',
      UserConfigurationUpdated: 'configuration-changed', UserPolicyUpdated: 'configuration-changed',
      ServerConfigurationUpdated: 'configuration-changed' },
    keepAlive: { requestType: 'ForceKeepAlive', timeoutField: 'Data', reply: '{"MessageType":"KeepAlive"}' },
  };
  const items = 'Users/' + encodeURIComponent(login.User.Id) + '/Items';
  /** @type {Map<string, { format: string, runtime: number }>} */
  const books = new Map();
  /** @param {string} relative */
  const authorizedFile = relative => {
    const url = new URL(relative, root);
    url.searchParams.set('ApiKey', token);
    return url.href;
  };

  /**
   * @param {URL} original
   * @returns {Promise<{ url: string, fallbackUrl?: string, streamStripStats?: { deliveryMode: 'server' | 'proxy-via-server' | 'redirect-proxy' | 'redirect-302' } }>}
   */
  async function resolveDelivery(original) {
    const fallback = new URL(original);
    fallback.searchParams.set('streamDelivery', 'server');
    for (const route of ['auto', 'proxy']) {
      const target = new URL(original);
      target.searchParams.set('streamDelivery', route);
      try {
        const response = await transport(target, { method: 'HEAD', credentials: 'omit', cache: 'no-store',
          referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(2500) });
        if (!response.ok) continue;
        const mode = response.headers.get('X-Stream-Strip-Mode');
        const deliveryMode = mode === 'server' || mode === 'proxy-via-server' || mode === 'redirect-proxy' ? mode
          : response.redirected ? 'redirect-302' : undefined;
        if (!deliveryMode) return { url: original.href };
        return { url: target.href, fallbackUrl: deliveryMode === 'server' ? undefined : fallback.href, streamStripStats: { deliveryMode } };
      } catch { /* Retry through the configured proxy when the direct origin denies cross-origin reads. */ }
    }
    return { url: fallback.href };
  }
  /** @typedef {{ audio?: number, subtitle?: number }} TrackSelection */
  /** @typedef {'DirectPlay' | 'DirectStream' | 'Transcode'} PlayMethod */
  /** @typedef {{ id: string, itemId: string, sourceId: string, playMethod: PlayMethod, isLive?: boolean, readRequested?: boolean, liveStreamId?: string, activeEncoding: boolean, started: boolean, position: number, paused: boolean, tracks?: TrackSelection }} PlaybackSession */
  /** @type {PlaybackSession | undefined} */
  let playback;
  /** @type {typeof playback} */
  let queuedMusic;
  /** @type {Promise<void>} */
  let lifecycleLock = Promise.resolve();
  const policy = login.User.Policy;
  const liveTv = liveTelevision({ request, userId: login.User.Id, token: () => token,
    resolveUrl: path => resolveServerUrl(path, root),
    canRecord: policy?.IsAdministrator === true || policy?.EnableLiveTvManagement !== false });
  /**
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  function serialized(fn) {
    const run = lifecycleLock.then(fn, fn);
    lifecycleLock = run.then(() => undefined, () => undefined);
    return run;
  }
  /** @param {PlaybackSession} session @param {'start' | 'progress' | 'stop'} event */
  async function report(session, event) {
    const suffix = { start: '', progress: '/Progress', stop: '/Stopped' }[event];
    await request('Sessions/Playing' + suffix, { method: 'POST', keepalive: event === 'stop', body: JSON.stringify({
      ItemId: session.itemId, MediaSourceId: session.sourceId, PlaySessionId: session.id,
      PositionTicks: ticks(session.position), IsPaused: session.paused, PlayMethod: session.playMethod,
      CanSeek: !session.isLive, LiveStreamId: session.liveStreamId,
      AudioStreamIndex: session.tracks?.audio, SubtitleStreamIndex: session.tracks?.subtitle,
    }) });
  }
  async function finish(queued = false) {
    const current = queued ? queuedMusic : playback;
    if (queued) queuedMusic = undefined;
    else playback = undefined;
    if (!current) return;
    // Stopped may itself terminate the encoder. Wait for that operation
    // before tearing down the same files via ActiveEncodings. An abandoned
    // prefetch still needs cleanup even though it never emitted a start.
    let failure;
    try {
      if (current.started || current.readRequested) await report(current, 'stop');
      else if (current.liveStreamId) await liveTv.closeTuner(current.liveStreamId);
    } catch (reason) { failure = { reason }; }
    if (current.activeEncoding && !current.isLive) {
      const query = new URLSearchParams({ deviceId, playSessionId: current.id });
      try { await request('Videos/ActiveEncodings?' + query, { method: 'DELETE', keepalive: true }); }
      catch (reason) {
        if (!failure && !(reason instanceof Error && reason.message === 'unauthorized')) throw reason;
      }
    }
    if (failure) throw failure.reason;
  }
  /** @typedef {{ Id: string, Name: string, Type: string, MediaType?: string, ImageTags?: { Primary?: string },
   * AlbumArtist?: string, AlbumId?: string, Album?: string, Artists?: string[], ProductionYear?: number,
   * ParentIndexNumber?: number, IndexNumber?: number, RunTimeTicks?: number, Chapters?: unknown, NormalizationGain?: number,
   * AlbumNormalizationGain?: number, UserData?: { PlaybackPositionTicks?: number } }} MusicItem */
  /** @typedef {{ artistId?: string, albumId?: string }} MusicFilter */
  /** @param {'MusicArtist' | 'MusicAlbum' | 'Audio' | 'AudioBook'} type @param {string} search @param {number} offset @param {MusicFilter} [filter] */
  async function musicPage(type, search, offset, { artistId, albumId } = {}) {
    if (!token) throw new Error('unauthorized');
    if (!Number.isSafeInteger(offset) || offset < 0 || [artistId, albumId].some(id => id !== undefined && !guid.test(id))) throw new Error('response');
    const artists = type === 'MusicArtist', audio = type === 'Audio' || type === 'AudioBook';
    const query = new URLSearchParams({ UserId: login.User.Id, StartIndex: String(offset), Limit: String(pageSize),
      SortBy: albumId ? 'ParentIndexNumber,IndexNumber,SortName' : 'SortName', SortOrder: 'Ascending',
      EnableTotalRecordCount: 'true', EnableUserData: String(audio), EnableImages: String(type !== 'Audio') });
    if (type === 'AudioBook') query.set('Fields', 'Chapters');
    if (!artists) { query.set('Recursive', 'true'); query.set('IncludeItemTypes', type); }
    if (artistId) query.set('ArtistIds', artistId);
    if (albumId) query.set('ParentId', albumId);
    if (search.trim()) query.set('SearchTerm', search.trim());
    const result = await (await request((artists ? 'Artists' : items) + '?' + query)).json();
    if (!Array.isArray(result?.Items) || !Number.isSafeInteger(result.TotalRecordCount) || result.TotalRecordCount < 0) throw new Error('response');
    const itemsOnPage = /** @type {MusicItem[]} */ (result.Items);
    const rows = itemsOnPage.filter(item => item?.Type === type && typeof item.Name === 'string'
      && typeof item.Id === 'string' && guid.test(item.Id) && (!audio || !item.MediaType || item.MediaType === 'Audio'));
    const next = offset + itemsOnPage.length;
    return { rows, next: itemsOnPage.length && next < result.TotalRecordCount ? next : null };
  }

  /** @param {MusicItem} item */
  function musicCard(item) {
    let posterUrl;
    if (typeof item.ImageTags?.Primary === 'string' && item.ImageTags.Primary) {
      const url = new URL('Items/' + encodeURIComponent(item.Id) + '/Images/Primary', root);
      url.search = new URLSearchParams({ tag: item.ImageTags.Primary, maxWidth: '400', ApiKey: token }).toString();
      posterUrl = url.href;
    }
    return { id: item.Id, title: item.Name, posterUrl };
  }

  /** @param {string} search @param {number} offset @param {MusicFilter} filter */
  async function trackPage(search, offset, filter, audiobook = false) {
    const { rows, next } = await musicPage(audiobook ? 'AudioBook' : 'Audio', search, offset, filter);
    return { next, entries: rows.map(item => ({
      id: item.Id, title: item.Name, albumId: item.AlbumId ?? filter.albumId, albumTitle: item.Album,
      ...(audiobook ? { isAudiobook: true, posterUrl: musicCard(item).posterUrl, chapters: movieChapters(item.Chapters, seconds(item.RunTimeTicks)) } : {}),
      ...(Number.isFinite(item.NormalizationGain) ? { replayGainDb: item.NormalizationGain }
        : Number.isFinite(item.AlbumNormalizationGain) ? { replayGainDb: item.AlbumNormalizationGain } : {}),
      artist: Array.isArray(item.Artists) && item.Artists.length ? item.Artists.join(', ') : item.AlbumArtist,
      discNumber: Number.isSafeInteger(item.ParentIndexNumber) ? item.ParentIndexNumber : undefined,
      trackNumber: Number.isSafeInteger(item.IndexNumber) ? item.IndexNumber : undefined,
      duration: seconds(item.RunTimeTicks), position: seconds(item.UserData?.PlaybackPositionTicks),
    })) };
  }

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['prepareTrack']>} */
  const prepareTrack = (itemId, profiles, options) => prepareMusic(itemId, profiles, options, false);
  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['prepareTrack']>} */
  const prepareNextTrack = (itemId, profiles, options) => prepareMusic(itemId, profiles, options, true);

  /** @param {string} itemId @param {readonly import('../../plugin-sdk/src/index.ts').SourceDirectAudioProfile[]} profiles
   * @param {import('../../plugin-sdk/src/index.ts').SourceTrackOptions} [options] @param {boolean} [queued]
   * @returns {Promise<import('../../plugin-sdk/src/index.ts').SourcePreparedStream>} */
  function prepareMusic(itemId, profiles, options = { positionMs: 0 }, queued = false) {
    return serialized(async () => {
      if (!token) throw new Error('unauthorized');
      if (!guid.test(itemId)) throw new Error('response');
      if (!profiles.length) throw new Error('unsupported');
      const position = options.positionMs / 1000;
      if (!Number.isFinite(position) || position < 0 || position > Number.MAX_SAFE_INTEGER / 10000000)
        throw new Error('request');
      const canTranscodeAudio = policy?.EnableAudioPlaybackTranscoding !== false && profiles.some(profile => profile.contentType === 'audio/mpeg');
      const rate = musicBudget(options.qualityId, canTranscodeAudio, options.preferredTier);
      const start = options.qualityId === 'original' || !canTranscodeAudio ? ticks(position) : musicStartTicks(ticks(position), options.trackDurationMs);
      const plan = { StartTimeTicks: start, MediaSourceId: options.mediaSourceId,
        MaxStreamingBitrate: rate ?? 2147483647, EnableDirectPlay: !rate || !options.qualityId, EnableDirectStream: false,
        EnableTranscoding: canTranscodeAudio, AllowAudioStreamCopy: rate ? false : undefined };
      if (queued && (queuedMusic || position !== 0)) throw new Error('request');
      if (!queued) await finish().catch(() => undefined);
      const info = await (await request('Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', {
        method: 'POST', body: JSON.stringify({ UserId: login.User.Id, ...plan, DeviceProfile: {
            MusicStreamingTranscodingBitrate: rate, MaxStreamingBitrate: rate,
            DirectPlayProfiles: profiles.map(profile => ({ Type: 'Audio', Container: profile.containers.join(','), AudioCodec: profile.audioCodecs.join(',') })),
            TranscodingProfiles: canTranscodeAudio ? [{ Type: 'Audio', Context: 'Streaming', Protocol: 'http', Container: 'mp3', AudioCodec: 'mp3' }] : [],
          } }),
      })).json();
      if (typeof info?.PlaySessionId !== 'string' || !info.PlaySessionId.trim() || !Array.isArray(info.MediaSources)) throw new Error('response');
      for (const source of info.MediaSources) {
        if (typeof source?.Id !== 'string' || !source.Id || source.RequiresOpening || options.mediaSourceId && options.mediaSourceId !== source.Id) continue;
        /** @type {{ Type: string, Codec?: string, BitRate?: number, Channels?: number, Index?: number, IsAttachedPic?: boolean, IsDefault?: boolean }[]} */
        const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
        const audioStreams = streams.filter(stream => stream?.Type === 'Audio');
        const audio = audioStreams.find(stream => stream.Index === source.DefaultAudioStreamIndex)
          ?? audioStreams.find(stream => stream.IsDefault) ?? audioStreams[0];
        if (!audio || streams.some(stream => stream?.Type === 'Video' && !stream.IsAttachedPic)) continue;
        const containers = String(source.Container ?? '').toLowerCase().split(',');
        const compatible = profiles.find(profile =>
          profile.containers.some(container => containers.includes(container)) && profile.audioCodecs.includes(String(audio.Codec).toLowerCase()));
        const direct = plan.EnableDirectPlay && source.SupportsDirectPlay === true ? compatible : undefined;
        let url;
        if (direct) {
          url = new URL('Audio/' + encodeURIComponent(itemId) + '/stream', root);
          url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId,
            PlaySessionId: info.PlaySessionId, 'ApiKey': token }).toString();
        } else if (options.qualityId !== 'original' && canTranscodeAudio && source.SupportsTranscoding && typeof source.TranscodingUrl === 'string' && source.TranscodingUrl) {
          url = resolveServerUrl(source.TranscodingUrl, root);
          if (url.username || url.password || url.hash) throw new Error('response');
          const resource = url.pathname.slice(new URL(root).pathname.length);
          if (!/^audio\//i.test(resource) || /\.m3u8$/i.test(resource)
            || (source.TranscodingContainer && String(source.TranscodingContainer).toLowerCase() !== 'mp3')) continue;
          if (![...url.searchParams.keys()].some(key => ['apikey', 'api_key', 'x-emby-token'].includes(key.toLowerCase()))) {
            url.searchParams.set('ApiKey', token);
          }
        } else continue;
        const audioIndices = audioStreams.flatMap(stream => typeof stream.Index === 'number' && Number.isSafeInteger(stream.Index) && stream.Index >= 0 ? [stream.Index] : []);
        const audioIndex = audio.Index !== undefined && audioIndices.includes(audio.Index) ? audio.Index : undefined;
        const timelineStartMs = direct ? undefined : musicTimelineStart(url, plan.StartTimeTicks, source.RunTimeTicks);
        const ceiling = mp3Ceiling(audio.Channels);
        const qualities = musicQualities(Boolean(direct || (rate && compatible)),
          canTranscodeAudio && source.SupportsTranscoding === true, audio.Codec, audio.BitRate, ceiling);
        if (info.PlaySessionId === (queued ? playback : queuedMusic)?.id) throw new Error('response');
        /** @type {NonNullable<typeof playback>} */
        const music = { id: info.PlaySessionId, itemId, sourceId: source.Id, playMethod: direct ? 'DirectPlay' : 'Transcode',
          activeEncoding: !direct, started: false, position, paused: true };
        if (queued) queuedMusic = music;
        else playback = music;
        const quality = direct ? options.qualityId === 'auto' && source.SupportsTranscoding ? 'auto' : 'original'
          : rate ? 'mp3:' + Math.min(rate, ceiling) : 'auto';
        return { id: music.id, mediaSourceId: music.sourceId, ...(direct ? await resolveDelivery(url) : { url: url.href }), playMethod: music.playMethod,
          contentType: direct ? direct.contentType : 'audio/mpeg', isHls: false, hasAudio: true,
          audioIndex, audioIndices, audioTracks: audioIndices.map(index => ({ index })),
          externalSubtitles: [], subtitleIndices: [], selectedQualityId: quality, qualities, timelineStartMs };
      }
      throw new Error('unsupported');
    });
  }

  /** @param {string} itemId @param {string} versionId */
  async function downloadSource(itemId, versionId) {
    if (!token || !guid.test(itemId) || !guid.test(versionId)) throw new Error('forbidden');
    const url = new URL('Items/' + encodeURIComponent(versionId) + '/Download', root);
    return { url: url.href, headers: { authorization: authorizationHeader(deviceId, version) + ', Token="' + token + '"' } };
  }
  const videos = videoLibrary({ request, deviceStorage: deviceStorage, userId: String(login.User.Id), root, providerIds: extractProviderIds,
      variant: false, native: true, token: () => token,
    isId: id => guid.test(id), isSourceId: validSourceId, chapters: movieChapters, spatial: videoMetadata,
    segments: readMediaSegments, preview: readTrickplay });
  return {
    /** @param {{ set(k: string, v: string): Promise<void> }} storage */
    persistSession: storage => storage.set('session', JSON.stringify({
      address,
      login: { AccessToken: token, ServerId: login.ServerId,
        User: { Id: login.User.Id, Name: login.User.Name ?? username,
          Policy: { IsAdministrator: policy?.IsAdministrator, EnableLiveTvAccess: policy?.EnableLiveTvAccess,
            EnableLiveTvManagement: policy?.EnableLiveTvManagement, SyncPlayAccess: policy?.SyncPlayAccess ?? 'None',
            EnableMediaPlayback: policy?.EnableMediaPlayback,
            EnableAudioPlaybackTranscoding: policy?.EnableAudioPlaybackTranscoding,
            EnablePlaybackRemuxing: policy?.EnablePlaybackRemuxing,
            EnableVideoPlaybackTranscoding: policy?.EnableVideoPlaybackTranscoding } } },
    })),
    ...videos, downloadSource,
    liveTv: policy?.EnableLiveTvAccess === false && !policy.IsAdministrator ? undefined : {
      ...liveTv.guide,
      /** @param {string} id */
      beginLiveStreamRead(id) {
        if (!playback?.isLive || playback.id !== id) throw new Error('request');
        playback.readRequested = true;
      },
      /** @param {string} channelId @param {readonly string[]} supported @param {boolean} useDecoder */
      prepareLiveChannel(channelId, supported, useDecoder) {
        return serialized(async () => {
          if (!token) throw new Error('unauthorized');
          await finish();
          const { stream, sourceId, liveStreamId, activeEncoding } = await liveTv.tune(channelId, supported, useDecoder);
          playback = { id: stream.id, itemId: channelId, sourceId, playMethod: stream.playMethod,
            isLive: true, liveStreamId, activeEncoding, started: false, position: 0, paused: true };
          return stream;
        });
      },
    },
    /** @param {string} search @param {number} offset */
    async browseArtists(search, offset) {
      const { rows, next } = await musicPage('MusicArtist', search, offset);
      return { next, entries: rows.map(musicCard) };
    },
    /** @param {string} search @param {number} offset @param {string} [artistId] */
    async browseAlbums(search, offset, artistId) {
      const { rows, next } = await musicPage('MusicAlbum', search, offset, { artistId });
      return { next, entries: rows.map(item => ({ ...musicCard(item), artist: item.AlbumArtist, year: item.ProductionYear })) };
    },
    /** @param {string} search @param {number} offset @param {string} [artistId] */
    browseTracks: (search, offset, artistId) => trackPage(search, offset, { artistId }),
    /** @param {string} search @param {number} offset */
    browseAudiobooks: (search, offset) => trackPage(search, offset, {}, true),
    /** @param {string} albumId */
    async albumTracks(albumId) {
      if (!guid.test(albumId)) throw new Error('response');
      /** @type {Map<string, import('../../plugin-sdk/src/index.ts').SourceTrackEntry>} */
      const tracks = new Map();
      let offset = 0;
      for (;;) {
        const page = await trackPage('', offset, { albumId });
        for (const track of page.entries) tracks.set(track.id, track);
        if (page.next === null) return [...tracks.values()];
        offset = page.next;
      }
    },
    /** @param {string} trackId */
    async lyrics(trackId) {
      if (!token) throw new Error('unauthorized');
      if (!guid.test(trackId)) throw new Error('response');
      let result;
      try { result = await (await request('Audio/' + encodeURIComponent(trackId) + '/Lyrics')).json(); }
      catch (error) {
        if (/** @type {{ status?: number }} */ (error)?.status === 404) return [];
        throw error;
      }
      if (!Array.isArray(result?.Lyrics)) throw new Error('response');
      /** @param {unknown} ticks */
      function time(ticks) {
        const value = typeof ticks === 'string' && /^\d+$/.test(ticks) ? Number(ticks) : ticks;
        return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value / 10_000_000 : undefined;
      }
      /** @type {import('../../plugin-sdk/src/index.ts').SourceLyricLine[]} */
      const lines = [];
      for (const line of result.Lyrics) {
        if (typeof line?.Text !== 'string') continue;
        const start = result.Metadata?.IsSynced === false ? undefined : time(line.Start);
        const cues = [];
        for (const cue of start !== undefined && Array.isArray(line.Cues) ? line.Cues : []) {
          const at = time(cue?.Start), end = time(cue?.End);
          if (at === undefined || !Number.isSafeInteger(cue.Position) || !Number.isSafeInteger(cue.EndPosition)
            || cue.Position < 0 || cue.EndPosition <= cue.Position || cue.EndPosition > line.Text.length) continue;
          cues.push({ from: cue.Position, to: cue.EndPosition, start: at, end: end !== undefined && end > at ? end : undefined });
        }
        lines.push({ text: line.Text, start, ...(cues.length && { cues }) });
      }
      return lines.some(line => line.text.trim()) ? lines : [];
    },
    prepareTrack, prepareNextTrack,
    realtime,
    devicePlayback: login.User.Policy?.EnableMediaPlayback === false ? undefined :
      devicePlayback(request, typeof login.ServerId === 'string' ? login.ServerId : '', String(login.User.Id), deviceId),
    syncPlay,
    serverId: typeof login.ServerId === 'string' ? login.ServerId : '',
    userId: String(login.User.Id),
    name: typeof login.User.Name === 'string' ? login.User.Name : username,
    admin: login.User.Policy?.IsAdministrator === true
      ? adminOperations(request, root, { ...adminCapabilities(request), currentUser: login.User.Id, deviceId }) : undefined,
    browse: videos.browseMovies,
    /** @param {string} search @param {number} offset */
    async browseBooks(search, offset) {
      const query = new URLSearchParams({ IncludeItemTypes: 'Book', Recursive: 'true', Fields: 'Overview', EnableUserData: 'true',
        EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1', EnableTotalRecordCount: 'true',
        SortBy: 'SortName', StartIndex: String(offset), Limit: String(pageSize) });
      if (search.trim()) query.set('SearchTerm', search.trim());
      const result = await (await request(items + '?' + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount) || result.TotalRecordCount < 0) throw new Error('response');
      const entries = /** @type {ItemDto[]} */ (result.Items).map(item => {
        if (item.Type !== 'Book' || !guid.test(item.Id ?? '') || typeof item.Name !== 'string') throw new Error('response');
        return { id: String(item.Id), title: item.Name, overview: item.Overview ?? '', posterUrl: primaryPosterUrl(item, root), duration: 0, position: 0 };
      });
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} itemId @returns {Promise<import('../../plugin-sdk/src/index.ts').SourceBookManifest>} */
    async bookManifest(itemId) {
      if (!guid.test(itemId)) throw new Error('response');
      const data = await (await request(items + '/' + encodeURIComponent(itemId) + '?Fields=Path,MediaSources')).json();
      if (data?.Type !== 'Book' || !sameId(String(data.Id ?? ''), itemId) || typeof data.Name !== 'string') throw new Error('response');
      const format = String(data.Container || data.MediaSources?.[0]?.Container || /\.([a-z0-9]+)$/i.exec(data.Path ?? '')?.[1] || '').toLowerCase();
      if (format !== 'epub' && format !== 'cbz' && format !== 'cbr' && format !== 'cb7' && format !== 'cbt' && format !== 'pdf') throw new Error('unsupported');
      const runtime = Number(data.RunTimeTicks);
      const durationKnown = Number.isSafeInteger(runtime) && runtime > 0;
      const ticks = Math.max(0, Number(data.UserData?.PlaybackPositionTicks) || 0);
      const position = format === 'epub' ? Math.min(1, ticks / 10000000) : Math.floor(ticks / 10000);
      books.set(itemId, { format, runtime: durationKnown ? runtime : 0 });
      const direction = String(data.ReadingDirection ?? data.readingDirection ?? '').toLowerCase();
      return { id: itemId, title: data.Name, format, durationKnown, position,
        readingDirection: direction === 'rtl' || direction === 'ltr' ? direction : undefined,
        finished: data.UserData?.Played === true, url: authorizedFile('Items/' + encodeURIComponent(itemId) + '/File') };
    },
    /** @param {string} itemId @param {string} versionId @param {import('../../plugin-sdk/src/index.ts').SourceDownloadRequest} input */
    async openDownload(itemId, versionId, { resume, signal }) {
      const request = await downloadSource(itemId, versionId);
      const headers = new Headers(request.headers);
      if (resume) {
        headers.set('Range', 'bytes=' + resume.offset + '-');
        headers.set('If-Range', resume.validator);
      }
      // The authorized download route identifies the backing edition by its item ID in the path.
      return transport(new URL(request.url), {
        headers, signal, credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
      });
    },
    /** @param {string} itemId @param {import('../../plugin-sdk/src/index.ts').SourceBookProgressInput} progress */
    async reportBookProgress(itemId, progress) {
      const book = books.get(itemId);
      if (!book) throw new Error('response');
      if (!book.runtime) return false;
      let ticks;
      if (book.format === 'epub') {
        const fraction = progress.fraction;
        if (fraction === undefined || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) throw new Error('response');
        ticks = Math.round(fraction * 10000000);
      } else {
        const page = progress.page;
        if (page === undefined || !Number.isSafeInteger(page) || page < 0 || page * 10000 >= book.runtime) throw new Error('response');
        ticks = page * 10000;
      }
      await request('UserItems/' + encodeURIComponent(itemId) + '/UserData', { method: 'POST', keepalive: true,
        body: JSON.stringify({ PlaybackPositionTicks: ticks, LastPlayedDate: new Date().toISOString(),
          ...(progress.finished ? { Played: true } : {}) }) });
      return true;
    },
    /** @param {string} itemId @param {boolean} favorite */
    async setFavorite(itemId, favorite) {
      if (!guid.test(itemId)) throw new Error('response');
      await request('UserFavoriteItems/' + itemId, { method: favorite ? 'POST' : 'DELETE' });
    },
    /** @param {readonly import('../../plugin-sdk/src/index.ts').CrossSourceWatchEvent[]} events */
    async ingestCrossSourceWatchEvents(events) {
      const { Accepted } = await (await request('Users/Me/ExternalWatchHistory', { method: 'POST', body: JSON.stringify(events) })).json();
      if (!Number.isSafeInteger(Accepted) || Accepted < 0 || Accepted > events.length) throw new Error('response');
      return { accepted: Accepted };
    },
    /**
     * @param {import('../../plugin-sdk/src/index.ts').MediaDomain} domain
     * @param {import('../../plugin-sdk/src/index.ts').ProviderIds} providerIds
     * @param {number} offset
     */
    async listCrossSourceWatchStates(domain, providerIds, offset) {
      const query = new URLSearchParams({ Domain: domain, StartIndex: String(offset) });
      for (const [provider, value] of Object.entries(providerIds)) if (value) query.set(provider, value);
      const { Items, NextStartIndex } = await (await request('Users/Me/ExternalWatchHistory?' + query)).json();
      if (!Array.isArray(Items) || (NextStartIndex !== null && (!Number.isSafeInteger(NextStartIndex) || NextStartIndex <= offset))) {
        throw new Error('response');
      }
      return { entries: /** @type {import('../../plugin-sdk/src/index.ts').CrossSourceWatchState[]} */ (Items), next: NextStartIndex };
    },
    /**
     * @param {string} itemId
     * @param {number} position
     * @param {string[]} supported
     * @param {boolean} [useDecoder]
     * @param {import('../../plugin-sdk/src/index.ts').SourcePrepareOptions} [options]
     */
    async prepare(itemId, position, supported, useDecoder = false, options = {}) {
      return serialized(async () => {
        if (policy?.EnableMediaPlayback === false || /^0+$/.test(login.User.Id.replace(/-/g, ''))) throw new Error('forbidden');
        const canPlayHls = supported.includes(hlsMime) || useDecoder;
        const { stage, videoTranscoding, requestedBitrate, requestedSubtitle, allowDirectPlay, allowDirectStream, recovery } =
          progressiveVideoPlan(options, policy, canPlayHls);
        const requestedAudio = typeof options?.audioStreamIndex === 'number' && Number.isSafeInteger(options.audioStreamIndex) && options.audioStreamIndex >= 0
          ? options.audioStreamIndex : undefined;
        // A provider can expose multiple opaque sources on a single library item.
        // Leave an unlisted edition open until PlaybackInfo resolves the actual ID.
        const requestedSourceId = options.mediaSourceId;
        if (!guid.test(itemId) || requestedSourceId !== undefined && !validSourceId(requestedSourceId)) throw new Error('response');
        await finish().catch(() => undefined);
        const formats = directFormats.filter(format => supported.includes(format.mime));
        const playbackDecoders = options.directVideoProfiles?.map(profile => ({
          extension: profile.extension, Type: 'Video', Container: profile.containers.join(','),
          VideoCodec: profile.videoCodecs.join(','), AudioCodec: profile.audioCodecs.join(','),
        })) ?? decoderProfiles;
        const DirectPlayProfiles = formats.map(format => ({
          Type: 'Video', Container: format.container, VideoCodec: format.codec,
          // An empty audio codec list is a wildcard in the server profile.
          AudioCodec: supported.includes(format.audioMime) ? format.audio : 'none',
        }));
        if (useDecoder) for (const { Type, Container, VideoCodec, AudioCodec } of playbackDecoders) {
          DirectPlayProfiles.push({ Type, Container, VideoCodec, AudioCodec });
        }
        if (!DirectPlayProfiles.length && !canPlayHls) throw new Error('unsupported');
        const maxBitrate = requestedBitrate ?? 2147483647;
        const result = await (await request('Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', { method: 'POST', body: JSON.stringify({
          UserId: login.User.Id, MediaSourceId: requestedSourceId, StartTimeTicks: ticks(position),
          AudioStreamIndex: requestedAudio, SubtitleStreamIndex: requestedSubtitle ?? -1, MaxStreamingBitrate: maxBitrate,
          EnableDirectPlay: allowDirectPlay, EnableDirectStream: allowDirectStream, EnableTranscoding: canPlayHls,
          DeviceProfile: {
            MaxStreamingBitrate: maxBitrate, DirectPlayProfiles,
            CodecProfiles: options.videoLimits && [{ Type: 'Video', Codec: options.videoLimits.videoCodecs.join(','),
              Conditions: Object.entries({ Width: options.videoLimits.maxWidth, Height: options.videoLimits.maxHeight,
                VideoFramerate: options.videoLimits.maxFrameRate, VideoBitDepth: options.videoLimits.maxBitDepth })
                .map(([Property, limit]) => ({ Property, Condition: 'LessThanEqual', Value: String(limit), IsRequired: false })),
            }],
            TranscodingProfiles: canPlayHls ? transcodingProfiles : [],
            SubtitleProfiles: useDecoder ? [...embeddedSubtitleProfiles, ...externalSubtitleProfiles] : externalSubtitleProfiles,
          },
        }) })).json();
        /** @typedef {{ Id?: string, Container?: string, Bitrate?: number, RequiresOpening?: boolean, IsInfiniteStream?: boolean, IsRemote?: boolean, LiveStreamId?: string, Protocol?: string, SupportsDirectPlay?: boolean, SupportsDirectStream?: boolean, SupportsTranscoding?: boolean, TranscodingUrl?: string, TranscodingSubProtocol?: string, TranscodingContainer?: string, Path?: string, Video3DFormat?: string, IsEncrypted?: boolean, TranscodeReasons?: string[], DefaultAudioStreamIndex?: number, MediaStreams?: unknown[] }} NegotiatedSource */
        if (result.ErrorCode === 'NotAllowed') throw new Error('forbidden');
        if (result.ErrorCode === 'RateLimitExceeded' || result.ErrorCode === 'PlanLimitExceeded') throw new Error('playback-limit');
        const sources = /** @type {NegotiatedSource[]} */ (Array.isArray(result.MediaSources) ? result.MediaSources : [])
          .filter(candidate => validSourceId(candidate?.Id) && !candidate.RequiresOpening && Array.isArray(candidate.MediaStreams));
        const source = sources.find(candidate => sourceKey(candidate.Id) === sourceKey(requestedSourceId ?? itemId))
          ?? (requestedSourceId === undefined ? sources[0] : undefined);
        if (result.ErrorCode || !source || source.RequiresOpening || !Array.isArray(source.MediaStreams)) throw new Error('unsupported');
        /** @typedef {{ Type: string, Index?: number, Path?: string, SupportsDirectPlay?: boolean, Codec?: string, Title?: string, DisplayTitle?: string, Language?: string, IsDefault?: boolean, IsForced?: boolean, IsExternal?: boolean, IsAttachedPic?: boolean, IsEncrypted?: boolean, BitDepth?: number, Profile?: string, DeliveryMethod?: string, DeliveryUrl?: string }} Stream */
        const streams = /** @type {Stream[]} */ (source.MediaStreams);
        /** @param {'Audio' | 'Subtitle'} type */
        function embeddedIndices(type) {
          /** @type {number[]} */
          const indices = [];
          for (const stream of streams) {
            if (stream.Type !== type || stream.IsExternal) continue;
            const index = stream.Index;
            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || indices.includes(index)) return [];
            indices.push(index);
          }
          return indices.sort((a, b) => a - b);
        }
        /**
         * @param {boolean} decoderHandlesEmbedded
         * @returns {{ index: number, url: string, format: ExternalSubtitleFormat, title?: string, language?: string, isDefault: boolean, isForced: boolean }[]}
         */
        function collectExternalSubtitles(decoderHandlesEmbedded) {
          /** @type {{ index: number, url: string, format: ExternalSubtitleFormat, title?: string, language?: string, isDefault: boolean, isForced: boolean }[]} */
          const external = [];
          const seen = new Set();
          for (const stream of streams) {
            if (stream.Type !== 'Subtitle' || stream.DeliveryMethod !== 'External') continue;
            if (decoderHandlesEmbedded && !stream.IsExternal) continue;
            const index = stream.Index;
            if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || seen.has(index)) continue;
            if (typeof stream.DeliveryUrl !== 'string' || !stream.DeliveryUrl.trim()) continue;
            let resolved;
            try { resolved = resolveServerUrl(stream.DeliveryUrl, root); } catch { continue; }
            const format = subtitleFormat(resolved.pathname, stream.Codec);
            if (!format) continue;
            seen.add(index);
            const title = typeof stream.Title === 'string' && stream.Title.trim() ? stream.Title.trim()
              : typeof stream.DisplayTitle === 'string' && stream.DisplayTitle.trim() ? stream.DisplayTitle.trim() : undefined;
            const language = typeof stream.Language === 'string' && stream.Language.trim() ? stream.Language.trim() : undefined;
            external.push({
              index, url: resolved.href, format, title, language,
              isDefault: stream.IsDefault === true,
              isForced: stream.IsForced === true,
            });
          }
          return external.sort((a, b) => a.index - b.index);
        }
        const video = streams.find(stream => stream.Type === 'Video' && !stream.IsAttachedPic);
        const metadata = videoMetadata(source);
        const audioStreams = streams.filter(stream => stream.Type === 'Audio');
        const audio = (requestedAudio !== undefined ? audioStreams.find(stream => stream.Index === requestedAudio) : undefined)
          ?? audioStreams.find(stream => stream.Index != null && stream.Index === source.DefaultAudioStreamIndex)
          ?? audioStreams.find(stream => stream.IsDefault) ?? audioStreams[0];
        const videoCodec = video?.Codec?.toLowerCase() ?? '', audioCodec = audio?.Codec?.toLowerCase() ?? '';
        // FFprobe can name several aliases for the same demuxer in the negotiated source.
        const containers = String(source.Container ?? '').toLowerCase().split(',').map(name => name.trim());
        const needsAvcDecoder = videoCodec === 'h264' && ((video?.BitDepth ?? 8) > 8 || /high (10|4:2:2|4:4:4)/i.test(video?.Profile ?? ''));
        const { files: associated, tracks: associatedTracks } = metadata.protectedContent || source.IsInfiniteStream
          ? { files: [], tracks: [] } : libraryAudio(source.Path, streams);
        const localSidecars = useDecoder && options.supportsExternalAudio === true && source.Protocol === 'File'
          && source.IsRemote === false && associated.length > 0;
        const selectedSidecar = localSidecars && audio?.IsExternal && associatedTracks.some(track => track.index === audio.Index);
        // MediaManager reports video eligibility separately. Only accept the file-backed, audio-only
        // incompatibility of an authorized plan. Remote policy, bitrate and video failures keep their negotiated path.
        const reasonsForSelection = source.TranscodingUrl && source.SupportsTranscoding === true
          ? resolveServerUrl(source.TranscodingUrl, root).searchParams.get('TranscodeReasons') : undefined;
        const separateVideo = selectedSidecar && video?.SupportsDirectPlay === true && source.Protocol === 'File'
          && source.IsRemote === false && reasonsForSelection?.split(',').includes('AudioIsExternal')
          && reasonsForSelection.split(',').every(reason => reason === 'AudioIsExternal' || reason === 'AudioCodecNotSupported');
        const format = needsAvcDecoder || audio?.IsExternal ? undefined : formats.find(entry => entry.codec === videoCodec &&
          entry.container.split(',').some(name => containers.includes(name)) &&
          (!audio || entry.audio === audioCodec && supported.includes(entry.audioMime)));
        const decoder = useDecoder && (!audio?.IsExternal || selectedSidecar) ? playbackDecoders.find(entry => entry.Container.split(',').some(name => containers.includes(name)) &&
          entry.VideoCodec.split(',').includes(videoCodec) && (!audio || entry.AudioCodec.split(',').includes(audioCodec))) : undefined;
        const canDirectPlayLocally = Boolean(format || decoder);
        const useDirectPlay = allowDirectPlay && (source.SupportsDirectPlay === true || separateVideo) && canDirectPlayLocally;
        const sourceBitrate = typeof source.Bitrate === 'number' && Number.isFinite(source.Bitrate) && source.Bitrate > 0 ? source.Bitrate : undefined;
        const audioIndices = embeddedIndices('Audio');
        const embeddedSubtitleIndices = embeddedIndices('Subtitle');
        const audioTracks = audioStreams.filter(stream => !stream.IsExternal && typeof stream.Index === 'number' && Number.isSafeInteger(stream.Index) && stream.Index >= 0)
          .map(libraryAudioTrack).concat(associatedTracks)
          .sort((a, b) => a.index - b.index);
        const audioIndex = audio?.Index !== undefined && audioTracks.some(track => track.index === audio.Index) ? audio.Index : undefined;
        if (typeof result.PlaySessionId !== 'string' || !guid.test(result.PlaySessionId)) throw new Error('response');
        const container = videoContainer(containers, format?.container ?? decoder?.Container, source.Path);
        // Only a compatible container copy can replace the original. User-selected
        // bitrates and external audio still use their negotiated delivery route.
        const remux = !useDirectPlay && allowDirectStream && (allowDirectPlay || stage === 'remux')
          && source.SupportsDirectStream === true && !!container && canDirectPlayLocally && !audio?.IsExternal;
        if (useDirectPlay || remux) {
          const externalAudio = !remux && localSidecars ? associated.flatMap(file => {
            const first = file.tracks[0];
            if (!first) return [];
            const path = 'Videos/' + encodeURIComponent(itemId) + '/' + encodeURIComponent(String(source.Id))
              + '/Audios/' + first.index + '/Stream.' + file.format;
            const url = new URL(path, root);
            url.searchParams.set('ApiKey', token);
            return [{ ...file, url: url.href }];
          }) : [];
          const externalSubtitles = collectExternalSubtitles(Boolean(!remux && decoder && !format));
          const subtitleIndices = [...new Set([...embeddedSubtitleIndices, ...externalSubtitles.map(entry => entry.index)])].sort((a, b) => a - b);
          const qualities = buildQualities(sourceBitrate, true, Boolean(source.SupportsTranscoding && canPlayHls && videoTranscoding), undefined, video);
          playback = { id: result.PlaySessionId, itemId, sourceId: String(source.Id), playMethod: remux ? 'DirectStream' : 'DirectPlay',
            activeEncoding: remux, started: false, position, paused: false, tracks: { audio: audioIndex } };
          const url = new URL('Videos/' + encodeURIComponent(itemId) + '/stream' + (remux ? '.' + container : ''), root);
          if (!remux) url.searchParams.set('Static', 'true');
          url.searchParams.set('MediaSourceId', playback.sourceId);
          url.searchParams.set('DeviceId', deviceId);
          url.searchParams.set('PlaySessionId', playback.id);
          const selectedAudio = requestedAudio ?? audioIndex;
          if (remux && selectedAudio !== undefined) url.searchParams.set('AudioStreamIndex', String(selectedAudio));
          if (remux) url.searchParams.set('SubtitleStreamIndex', String(requestedSubtitle ?? -1));
          url.searchParams.set('ApiKey', token);
          // A HEAD probe or Matroska window against a remux would open an encoder.
          const delivery = remux || externalAudio.length ? { url: url.href } : await resolveDelivery(url);
          const matroskaWindows = !externalAudio.length && delivery.streamStripStats && containers.some(value => value === 'mkv' || value === 'matroska')
            ? { endpoint: delivery.url, fallbackEndpoint: delivery.fallbackUrl,
              windowParameter: 'mkvWindow', tracksParameter: 'mkvTracks', layoutParameter: 'mkvLayout' } : undefined;
          // The capability probe uses a baseline AVC sample. The actual AVC configuration is in the MP4.
          return {
            ...metadata, id: playback.id, mediaSourceId: playback.sourceId, ...delivery, matroskaWindows,
            recovery: recovery(source, playback.playMethod, metadata.protectedContent),
            contentType: format?.codec === 'h264' ? 'video/mp4' : format?.mime,
            extension: decoder?.extension, hasAudio: Boolean(audio),
            // The remux contains one track. Keep the full menu for server-side switches.
            audioIndices: remux && audioIndex !== undefined ? [audioIndex] : audioIndices, subtitleIndices, subtitleTracks: subtitleTracks(streams, subtitleIndices), audioIndex, audioTracks,
            ...(externalAudio.length ? { externalAudio } : associatedTracks.length ? { serverAudioSelection: true } : {}),
            externalSubtitles, playMethod: playback.playMethod, isHls: false, qualities, selectedQualityId: 'original',
          };
        }
        if (options.qualityId === 'original' || !source.SupportsTranscoding || typeof source.TranscodingUrl !== 'string' || !source.TranscodingUrl.trim()) {
          throw new Error('unsupported');
        }
        const transcodeUrl = resolveServerUrl(source.TranscodingUrl, root);
        const isHls = String(source.TranscodingSubProtocol ?? '').toLowerCase() === 'hls' || /\.m3u8$/i.test(transcodeUrl.pathname);
        const contentType = isHls && supported.includes(hlsMime) ? hlsMime : undefined;
        const isDash = /\.mpd$/i.test(transcodeUrl.pathname) || String(source.TranscodingSubProtocol ?? '').toLowerCase() === 'dash';
        const extension = isHls ? 'm3u8' : isDash ? 'mpd' : (typeof source.TranscodingContainer === 'string' && source.TranscodingContainer.trim()
          ? source.TranscodingContainer.trim().toLowerCase() : undefined);
        if (!contentType && (!useDecoder || !extension)) throw new Error('unsupported');
        const queryReasons = (transcodeUrl.searchParams.get('TranscodeReasons') ?? '').split(',').map(name => name.trim()).filter(Boolean);
        const reasons = queryReasons.length ? queryReasons : (Array.isArray(source.TranscodeReasons) ? source.TranscodeReasons : []);
        /** @type {PlayMethod} */
        const playMethod = reasons.length > 0 && reasons.every(reason => !videoTranscodeReasons.has(reason)) ? 'DirectStream' : 'Transcode';
        const incompatibleDirectReason = reasons.some(r => r === 'ContainerNotSupported' || r === 'VideoCodecNotSupported' || r === 'AudioCodecNotSupported' || r === 'DirectPlayError');
        const originalAvailable = canDirectPlayLocally && (allowDirectPlay ? Boolean(source.SupportsDirectPlay) : !incompatibleDirectReason);
        const autoTranscode = videoTranscoding && (!!stage || !originalAvailable || options.qualityId === 'auto') && requestedBitrate === undefined;
        const qualities = buildQualities(sourceBitrate, originalAvailable, videoTranscoding, requestedBitrate, video);
        const selectedQualityId = requestedBitrate ? 'bitrate:' + requestedBitrate : (autoTranscode ? 'auto' : qualities[0]?.id ?? 'auto');
        const externalSubtitles = collectExternalSubtitles(false);
        const subtitleIndices = [...new Set([...embeddedSubtitleIndices, ...externalSubtitles.map(entry => entry.index)])].sort((a, b) => a - b);
        playback = { id: result.PlaySessionId, itemId, sourceId: String(source.Id), playMethod,
          activeEncoding: true, started: false, position, paused: false };
        return {
          ...metadata, id: playback.id, mediaSourceId: playback.sourceId, url: transcodeUrl.href, contentType, extension, hasAudio: Boolean(audio),
          recovery: recovery(source, playback.playMethod, metadata.protectedContent),
          audioIndices, subtitleIndices, subtitleTracks: subtitleTracks(streams, subtitleIndices), audioIndex, audioTracks, externalSubtitles, playMethod, isHls, qualities, selectedQualityId,
          ...(associatedTracks.length ? { serverAudioSelection: true } : {}),
        };
      });
    },
    /** @param {string} id @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {TrackSelection} [tracks] */
    async update(id, event, position, paused, tracks) {
      await serialized(async () => {
        if (queuedMusic?.id === id) {
          if (event === 'stop') return finish(true);
          if (event !== 'start') throw new Error('request');
          await finish();
          playback = queuedMusic;
          queuedMusic = undefined;
        }
        if (!playback || playback.id !== id) return;
        playback.position = position; playback.paused = paused;
        if (tracks) playback.tracks = tracks;
        if (event === 'stop') return finish();
        if (event === 'start') playback.started = true;
        if (playback.started) await report(playback, event);
      });
    },
    /** @param {string} code */
    async approveDeviceSignIn(code) {
      if (!/^\d{6}$/.test(code)) throw new Error('invalid-device-code');
      try {
        const response = await request('QuickConnect/Authorize?' + new URLSearchParams({ code }), { method: 'POST' });
        if (await response.json() !== true) throw new Error('invalid-device-code');
      } catch (error) {
        if (/** @type {{ status?: number }} */ (error)?.status === 404) throw new Error('invalid-device-code');
        throw error;
      }
    },
    async signOut() {
      await serialized(async () => {
        if (!token) return;
        try {
          await finish(true).catch(() => undefined);
          await finish().catch(() => undefined);
          try { await request('Sessions/Logout', { method: 'POST' }); }
          catch (reason) { if (!(reason instanceof Error && reason.message === 'unauthorized')) throw reason; }
        } finally {
          token = '';
          playback = undefined;
        }
      });
    },
  };
}

/**
 * Uniform plugin entry matching the protocol-neutral SourcePlugin contract.
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} values
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext} context
 */
export async function connectSource(values, context) {
  if (values.loginMethod === 'api-key') return openAdminKey(String(values.address ?? '').trim(), values.apiKey, context);
  return openSource(values, context);
}

/**
 * @param {string} address
 * @param {unknown} token
 * @param {Parameters<typeof connectSource>[1]} context
 * @param {string} [storedServerId]
 * @returns {Promise<import('../../plugin-sdk/src/index.ts').SourceSession>}
 */
async function openAdminKey(address, token, context, storedServerId) {
  const root = serverRoot(address);
  if (typeof token !== 'string' || !/^[\w.-]+$/.test(token)) throw new Error('unauthorized');
  return connectAdminKey('MediaManager', address, token, context.storage,
    credential => createRequest(root, authorizationHeader(context.deviceId, context.appVersion), context.fetch ?? fetch, credential),
    request => adminOperations(request, root, { ...adminCapabilities(request), deviceId: context.deviceId, adminToken: token }), storedServerId);
}

/** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourcePlugin['beginDeviceSignIn']>} */
export async function beginDeviceSignIn(values, context) {
  const root = serverRoot(String(values.address ?? '').trim());
  const request = createRequest(root, authorizationHeader(context.deviceId, context.appVersion), context.fetch ?? fetch);
  let requestState;
  try { requestState = await (await request('QuickConnect/Initiate', { method: 'POST' })).json(); }
  catch (error) {
    const status = /** @type {{ status?: number }} */ (error)?.status;
    if (status === 401 || status === 404) throw new Error('device-sign-in-unavailable');
    throw error;
  }
  const { Code: code, Secret: secret } = requestState ?? {};
  if (typeof code !== 'string' || !/^\d{6}$/.test(code) || typeof secret !== 'string' || !secret) throw new Error('response');
  return {
    code,
    expiresAtMs: Date.now() + 10 * 60_000,
    pollIntervalMs: 3000,
    async poll(signal) {
      const query = new URLSearchParams({ secret });
      let status;
      try { status = await (await request('QuickConnect/Connect?' + query, { signal })).json(); }
      catch (error) {
        if (/** @type {{ status?: number }} */ (error)?.status === 404) throw new Error('device-sign-in-expired');
        throw error;
      }
      if (status?.Authenticated === false) return;
      if (status?.Authenticated !== true) throw new Error('response');
      const login = await (await request('Users/AuthenticateWithQuickConnect', {
        method: 'POST', body: JSON.stringify({ Secret: secret }), signal,
      })).json();
      return openSource(values, context, login);
    },
  };
}

/** @param {Parameters<typeof connectSource>[1]} context */
export async function restoreSource(context) {
  const adminKey = await context.storage.get('admin-key');
  if (adminKey) {
    const saved = JSON.parse(adminKey);
    return openAdminKey(saved.address, saved.token, context, saved.serverId);
  }
  const serialized = await context.storage.get('session');
  if (!serialized) throw new Error('unauthorized');
  const saved = /** @type {{ address?: unknown, login?: CatalogLogin } | null} */ (JSON.parse(serialized));
  if (typeof saved?.address !== 'string' || !saved.login) throw new Error('response');
  // Older session snapshots omitted group permissions. Recover only this account's policy.
  if (saved.login.User?.Policy?.SyncPlayAccess === undefined && guid.test(saved.login.User?.Id) &&
      !/^0{32}$/.test(syncId(saved.login.User.Id))) {
    try {
      const { AccessToken } = saved.login;
      const request = createRequest(serverRoot(saved.address), authorizationHeader(context.deviceId, context.appVersion),
        context.fetch ?? fetch, () => AccessToken);
      const user = await (await request('Users/Me', { signal: AbortSignal.timeout(2500) })).json();
      if (syncId(user.Id) === syncId(saved.login.User.Id) && user.Policy) {
        saved.login.User.Policy = { ...saved.login.User.Policy, SyncPlayAccess: user.Policy.SyncPlayAccess ?? 'None',
          IsAdministrator: user.Policy.IsAdministrator === true, EnableMediaPlayback: user.Policy.EnableMediaPlayback,
          EnableAudioPlaybackTranscoding: user.Policy.EnableAudioPlaybackTranscoding,
          EnablePlaybackRemuxing: user.Policy.EnablePlaybackRemuxing,
          EnableVideoPlaybackTranscoding: user.Policy.EnableVideoPlaybackTranscoding };
        await context.storage.set('session', JSON.stringify(saved));
      }
    } catch { /* Offline restoration still serves the cached library. */ }
  }
  return openSource({ address: saved.address }, context, saved.login, true);
}

/**
 * @param {Parameters<typeof connectSource>[0]} values
 * @param {Parameters<typeof connectSource>[1]} context
 * @param {CatalogLogin} [loginSnapshot]
 * @param {boolean} [restored]
 */
async function openSource(values, context, loginSnapshot, restored = false) {
  const address = String(values.address ?? '').trim();
  const username = String(values.username ?? '');
  const password = String(values.password ?? '');
  const client = await connectCatalog({ address, username, password, deviceId: context.deviceId, version: context.appVersion, loginSnapshot, transport: context.fetch, deviceStorage: context.storage });
  if (!restored) {
    try { await client.persistSession(context.storage); }
    catch (error) { await client.signOut().catch(() => undefined); throw error; }
  }
  const host = (() => { try { return new URL(address).host; } catch { return ''; } })();
  const identity = {
    serverId: client.serverId || address,
    serverName: host ? `MediaManager (${host})` : 'MediaManager',
    address,
    userId: client.userId,
    username: client.name,
  };
  if (isManagementIdentity(client.userId)) {
    /** @type {import('../../plugin-sdk/src/index.ts').SourceSession & { accountKind: 'admin-api-key' }} */
    const management = { ...identity, accountKind: 'admin-api-key', playable: false,
      ...client.admin, signOut: () => client.signOut() };
    return management;
  }
  return {
    ...identity,
    accountKind: /** @type {const} */ ('user'),
    playable: true,
    realtime: client.realtime,
    ...client.devicePlayback,
    ...client.syncPlay,
    searchSyncItems: client.syncPlay ? client.searchSyncItems : undefined,
    ...client.liveTv,
    ...client.presentation,
    ...client.admin,
    /** @param {string} search @param {number} offset @param {boolean} [resumeOnly] */
    browseMovies: (search, offset, resumeOnly = false) => client.browse(search, offset, resumeOnly),
    /** @param {string} search @param {number} offset */
    browseSeries: async (search, offset) => {
      const page = await client.browseSeries(search, offset);
      return { next: page.next, entries: page.entries.map(entry => ({ ...entry, duration: 0, position: 0 })) };
    },
    /** @param {string} seriesId */
    seriesSeasons: seriesId => client.seriesSeasons(seriesId),
    /** @param {string} seriesId @param {string} [seasonId] */
    seasonEpisodes: (seriesId, seasonId) => client.seasonEpisodes(seriesId, seasonId),
    /** @param {number} offset */
    nextUp: offset => client.nextUp(offset),
    details: client.details,
    videoExtras: client.videoExtras,
    setFavorite: client.setFavorite,
    approveDeviceSignIn: client.approveDeviceSignIn,
    ingestCrossSourceWatchEvents: client.ingestCrossSourceWatchEvents,
    listCrossSourceWatchStates: client.listCrossSourceWatchStates,
    browseBooks: client.browseBooks,
    downloadSource: client.downloadSource, openDownload: client.openDownload,
    browseArtists: client.browseArtists,
    browseAlbums: client.browseAlbums,
    browseTracks: client.browseTracks,
    browseAudiobooks: client.browseAudiobooks,
    albumTracks: client.albumTracks,
    lyrics: client.lyrics,
    prepareTrack: client.prepareTrack, prepareNextTrack: client.prepareNextTrack,
    photo: client.photo, browsePhotos: client.browsePhotos,
    /** @param {string} itemId */
    async bookManifest(itemId) {
      const book = await client.bookManifest(itemId);
      if (book.durationKnown) return book;
      try {
        const saved = JSON.parse(await context.storage.get('book-position:' + itemId) ?? 'null');
        const position = book.format === 'epub' ? saved?.fraction : saved?.page;
        if (typeof position === 'number' && Number.isFinite(position) && position >= 0) {
          return { ...book, position, finished: book.finished || saved.finished === true };
        }
      } catch { /* Invalid local book state does not prevent reopening the source. */ }
      return book;
    },
    /** @param {string} itemId @param {import('../../plugin-sdk/src/index.ts').SourceBookProgressInput} progress */
    async reportBookProgress(itemId, progress) {
      if (!await client.reportBookProgress(itemId, progress)) {
        await context.storage.set('book-position:' + itemId, JSON.stringify(progress));
      }
    },
    /** @param {string} itemId @param {number} position @param {readonly string[]} supported @param {boolean} [useDecoder] @param {import('../../plugin-sdk/src/index.ts').SourcePrepareOptions} [options] */
    prepare: (itemId, position, supported, useDecoder, options) => client.prepare(itemId, position, [...supported], useDecoder, options),
    /** @param {string} id @param {number} positionMs @param {import('../../plugin-sdk/src/index.ts').SourceQualityRequest} selection */
    selectQuality: (id, positionMs, selection) => selection.audioProfiles
      ? client.prepareTrack(selection.itemId, selection.audioProfiles, { qualityId: id, positionMs, trackDurationMs: selection.trackDurationMs, mediaSourceId: selection.options.mediaSourceId })
      : client.prepare(selection.itemId, positionMs / 1000, [...selection.supported], selection.useDecoder,
        { ...selection.options, qualityId: id }),
    /** @param {string} sessionId @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    update: (sessionId, event, position, paused, tracks) => client.update(sessionId, event, position, paused, tracks),
    signOut: () => client.signOut(),
  };
}

/** @param {unknown} value */
function syncId(value) {
  if (typeof value !== 'string' || !guid.test(value)) throw new Error('response');
  return value.replace(/-/g, '').toLowerCase();
}

/** @param {unknown} value @returns {import('../../plugin-sdk/src/index.ts').SourceSyncGroup['state']} */
function syncState(value) {
  switch (value) {
    case 'Idle': return 'idle';
    case 'Waiting': return 'waiting';
    case 'Paused': return 'paused';
    case 'Playing': return 'playing';
    default: throw new Error('response');
  }
}

/** @param {Record<string, any>} value @returns {import('../../plugin-sdk/src/index.ts').SourceSyncGroup} */
function syncGroup(value) {
  if (typeof value?.GroupName !== 'string' || !Array.isArray(value.Participants)) throw new Error('response');
  return { groupId: syncId(value.GroupId), name: value.GroupName, state: syncState(value.State),
    participants: value.Participants.filter(name => typeof name === 'string') };
}

/** @param {unknown} ticks */
function syncPosition(ticks) {
  if (typeof ticks !== 'number' || !Number.isSafeInteger(ticks) || ticks < 0) throw new Error('response');
  return ticks / 10000000;
}

/** @param {number} position */
function syncTicks(position) {
  const ticks = Math.round(position * 10000000);
  if (!Number.isSafeInteger(ticks) || position < 0) throw new Error('position');
  return ticks;
}

/** @param {unknown} message @returns {import('../../plugin-sdk/src/index.ts').SyncEvent | undefined} */
function decodeSyncEvent(message) {
  const frame = /** @type {Record<string, any> | null} */ (message);
  try {
    if (!frame || !['SyncPlayGroupUpdate', 'SyncPlayCommand'].includes(frame.MessageType)) return;
    const envelope = frame.Data, groupId = syncId(envelope.GroupId);
    if (frame.MessageType === 'SyncPlayCommand') {
      const operation = envelope.Command === 'Unpause' ? 'play' : envelope.Command === 'Pause' ? 'pause'
        : envelope.Command === 'Seek' ? 'seek' : envelope.Command === 'Stop' ? 'stop' : undefined;
      const occurrence = syncId(envelope.PlaylistItemId);
      if (operation) return { type: 'command', groupId, queueId: /^0{32}$/.test(occurrence) ? undefined : occurrence, operation,
        atMs: Date.parse(instant(envelope.When)), emittedAtMs: Date.parse(instant(envelope.EmittedAt)),
        position: syncPosition(envelope.PositionTicks) };
      return;
    }
    const data = envelope.Data;
    switch (envelope.Type) {
      case 'GroupJoined': {
        const group = syncGroup(data);
        if (group.groupId === groupId) return { type: 'joined', group };
        return;
      }
      case 'GroupLeft': return { type: 'left', groupId };
      case 'UserJoined': case 'UserLeft': return { type: 'participants', groupId };
      case 'GroupDoesNotExist': return { type: 'error', reason: 'missing' };
      case 'NotInGroup': return { type: 'error', reason: 'not-member' };
      case 'LibraryAccessDenied': return { type: 'error', reason: 'denied', groupId };
      case 'StateUpdate': return { type: 'state', groupId, state: syncState(data.State) };
      case 'PlayQueue': {
        if (!Array.isArray(data.Playlist)) return;
        /** @type {import('../../plugin-sdk/src/index.ts').SyncQueueEntry[]} */
        const entries = data.Playlist.map(/** @param {Record<string, unknown>} row */ row =>
          ({ itemId: syncId(row.ItemId), queueId: syncId(row.PlaylistItemId) }));
        const index = data.PlayingItemIndex;
        if (!Number.isInteger(index) || index < -1 || index >= entries.length ||
          new Set(entries.map(row => row.queueId)).size !== entries.length) return;
        return { type: 'queue', groupId, entries, currentId: entries[index]?.queueId,
          position: syncPosition(data.StartPositionTicks), shuffled: data.ShuffleMode === 'Shuffle',
          repeat: data.RepeatMode === 'RepeatOne' ? 'one' : data.RepeatMode === 'RepeatAll' ? 'all' : 'none',
          prepare: ['NewPlaylist', 'SetCurrentItem', 'NextItem', 'PreviousItem'].includes(data.Reason) };
      }
    }
  } catch { /* Ignore incomplete or unrelated frames on the shared socket. */ }
}

/** @param {(path: string, init?: RequestInit) => Promise<Response>} request
 * @param {CatalogLogin['User']} user */
function groupPlayback(request, user) {
  const policy = user.Policy;
  const canCreate = policy?.IsAdministrator === true || policy?.SyncPlayAccess === 'CreateAndJoinGroups';
  if (/^0{32}$/.test(syncId(user.Id)) || policy?.EnableMediaPlayback === false ||
    (!canCreate && policy?.SyncPlayAccess !== 'JoinGroups')) return;
  /** @param {string} path @param {unknown} [body] */
  async function post(path, body) {
    return request('SyncPlay/' + path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body),
      keepalive: path === 'Leave' });
  }
  /** @param {import('../../plugin-sdk/src/index.ts').SyncAction} action */
  async function sendSyncAction(action) {
    switch (action.type) {
      case 'play': await post('Unpause'); break;
      case 'pause': await post('Pause'); break;
      case 'stop': await post('Stop'); break;
      case 'seek': await post('Seek', { PositionTicks: syncTicks(action.position) }); break;
      case 'setQueue': await post('SetNewQueue', { PlayingQueue: action.itemIds.map(syncId),
        PlayingItemPosition: action.index, StartPositionTicks: syncTicks(action.position) }); break;
      case 'append': await post('Queue', { ItemIds: action.itemIds.map(syncId), Mode: action.next ? 'QueueNext' : 'Queue' }); break;
      case 'select': case 'next': case 'previous':
        await post({ select: 'SetPlaylistItem', next: 'NextItem', previous: 'PreviousItem' }[action.type],
          { PlaylistItemId: syncId(action.queueId) }); break;
      case 'remove': await post('RemoveFromPlaylist', { PlaylistItemIds: [syncId(action.queueId)],
        ClearPlaylist: false, ClearPlayingItem: false }); break;
      case 'move': await post('MovePlaylistItem', { PlaylistItemId: syncId(action.queueId), NewIndex: action.index }); break;
      case 'ready': case 'buffering':
        await post(action.type === 'ready' ? 'Ready' : 'Buffering', { PlaylistItemId: syncId(action.queueId),
          When: new Date(action.serverTimeMs).toISOString(), PositionTicks: syncTicks(action.position), IsPlaying: action.playing }); break;
      case 'ping': await post('Ping', { Ping: Math.round(action.milliseconds) }); break;
      case 'ignoreWait': await post('SetIgnoreWait', { IgnoreWait: action.enabled }); break;
      case 'repeat': await post('SetRepeatMode', { Mode: { none: 'RepeatNone', one: 'RepeatOne', all: 'RepeatAll' }[action.mode] }); break;
      case 'shuffle': await post('SetShuffleMode', { Mode: action.enabled ? 'Shuffle' : 'Sorted' }); break;
    }
  }
  async function canCreateSyncGroup() {
    const current = await (await request('Users/Me')).json();
    if (syncId(current.Id) !== syncId(user.Id) || current.Policy?.EnableMediaPlayback === false) throw new Error('forbidden');
    if (current.Policy?.IsAdministrator || current.Policy?.SyncPlayAccess === 'CreateAndJoinGroups') return true;
    if (current.Policy?.SyncPlayAccess !== 'JoinGroups') throw new Error('forbidden');
    return false;
  }
  return {
    decodeSyncEvent, sendSyncAction, canCreateSyncGroup,
    async syncClock() {
      const clock = await (await request('GetUtcTime')).json();
      return { receivedMs: Date.parse(instant(clock.RequestReceptionTime)), sentMs: Date.parse(instant(clock.ResponseTransmissionTime)) };
    },
    async listSyncGroups() {
      const rows = await (await request('SyncPlay/List')).json();
      if (!Array.isArray(rows)) throw new Error('response');
      return rows.map(syncGroup);
    },
    /** @param {string} id */
    async getSyncGroup(id) { return syncGroup(await (await request('SyncPlay/' + syncId(id))).json()); },
    /** @param {string} name */
    async createSyncGroup(name) {
      if (!name.trim() || name.trim().length > 200) throw new Error('request');
      if (!await canCreateSyncGroup()) throw new Error('forbidden');
      return syncGroup(await (await post('New', { GroupName: name.trim() })).json());
    },
    /** @param {string} id */
    async joinSyncGroup(id) { await post('Join', { GroupId: syncId(id) }); },
    async leaveSyncGroup() { await post('Leave'); },
  };
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const hls = 'application/vnd.apple.mpegurl';

/** @param {unknown} value */
function identifier(value) {
  if (typeof value !== 'string' || !value.trim() || value === '.' || value === '..' || /[/\\?#\s\x00-\x1f]/.test(value)) {
    throw new Error('response');
  }
  return value;
}

/** @param {unknown} value */
function instant(value) {
  // Guide timestamps are instants. Reject an unqualified wall time instead of interpreting it in the device zone.
  if (typeof value !== 'string' || !/(?:Z|[+-]\d\d:\d\d)$/i.test(value) || !Number.isFinite(Date.parse(value))) throw new Error('response');
  return new Date(value).toISOString();
}

/** @param {boolean} series */
const timerPath = series => series ? 'LiveTv/SeriesTimers' : 'LiveTv/Timers';

/**
 * @param {{ request(path: string, init?: RequestInit): Promise<Response>, userId: string,
 *   resolveUrl(path: string): URL, token: () => string, canRecord: boolean }} context
 */
function liveTelevision({ request, userId, resolveUrl, token, canRecord }) {
  /** @param {string} path @param {URLSearchParams} query */
  const read = async (path, query) => {
    const result = await (await request(path + '?' + query)).json();
    if (!Array.isArray(result?.Items)) throw new Error('response');
    return result;
  };

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['listChannels']>} */
  const listChannels = async (offset = 0, limit = 40) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('response');
    const page = await read('LiveTv/Channels', new URLSearchParams({ UserId: userId, AddCurrentProgram: 'true',
      StartIndex: String(offset), Limit: String(limit), EnableFavoriteSorting: 'true' }));
    return page.Items.map(/** @param {Record<string, any>} channel */ channel => {
      if (typeof channel.Name !== 'string') throw new Error('response');
      return { id: identifier(channel.Id), name: channel.Name, number: channel.ChannelNumber ?? channel.Number,
        currentProgramTitle: channel.CurrentProgram?.Name };
    });
  };

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['epgGrid']>} */
  const epgGrid = async (startIso, endIso, channelIds) => {
    const start = instant(startIso), end = instant(endIso);
    if (end <= start) throw new Error('response');
    if (channelIds && !channelIds.length) return [];
    const query = new URLSearchParams({ UserId: userId, MinEndDate: start, MaxStartDate: end, Fields: 'Overview',
      SortBy: 'StartDate', SortOrder: 'Ascending', Limit: '100', EnableTotalRecordCount: 'true' });
    if (channelIds) query.set('ChannelIds', channelIds.map(identifier).join(','));
    /** @type {Map<string, import('../../plugin-sdk/src/index.ts').SourceEpgProgram>} */
    const programs = new Map();
    const seenPages = new Set();
    for (let offset = 0;;) {
      query.set('StartIndex', String(offset));
      const page = await read('LiveTv/Programs', query);
      if (!page.Items.length) break;
      const signature = JSON.stringify(page.Items.map(/** @param {{ Id: string }} row */ row => row.Id));
      if (seenPages.has(signature)) throw new Error('response');
      seenPages.add(signature);
      for (const row of page.Items) {
        const channelId = identifier(row.ChannelId), id = identifier(row.Id);
        const first = instant(row.StartDate), last = instant(row.EndDate);
        if (last <= first || first >= end || last <= start || (channelIds && !channelIds.includes(channelId))) continue;
        if (typeof row.Name !== 'string') throw new Error('response');
        programs.set(id, { id, channelId, title: row.Name, overview: row.Overview ?? undefined,
          startIso: first, endIso: last, isSeries: row.IsSeries === true, timerId: row.TimerId || undefined,
          seriesTimerId: row.SeriesTimerId || undefined, ...programBadges(row, false) });
      }
      offset += page.Items.length;
      if (Number.isSafeInteger(page.TotalRecordCount) ? offset >= page.TotalRecordCount : page.Items.length < 100) break;
    }
    return [...programs.values()].sort((a, b) => a.startIso.localeCompare(b.startIso) || a.endIso.localeCompare(b.endIso) || a.id.localeCompare(b.id));
  };

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['listRecordingTimers']>} */
  const listRecordingTimers = async () => {
    const groups = await Promise.all([false, true].map(async series => {
      const page = await read(timerPath(series), new URLSearchParams());
      return page.Items.map(/** @param {Record<string, any>} row */ row => ({
        id: identifier(row.Id), series, title: String(row.Name ?? row.ProgramInfo?.Name ?? row.ChannelName ?? row.Id),
        programId: row.ProgramId ?? undefined, channelName: row.ChannelName ?? undefined,
        startIso: row.StartDate ? instant(row.StartDate) : undefined, endIso: row.EndDate ? instant(row.EndDate) : undefined,
        status: row.Status ?? undefined, recordAnyTime: series ? row.RecordAnyTime === true : undefined,
        days: series && Array.isArray(row.Days) ? row.Days.filter(/** @param {string} day */ day => weekdays.includes(day)) : undefined,
        ...timerLimits(row, series, 0),
      }));
    }));
    return groups.flat();
  };

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['scheduleRecording']>} */
  const scheduleRecording = async ({ programId, channelId, series, recordAnyTime }) => {
    const defaults = await (await request('LiveTv/Timers/Defaults?' + new URLSearchParams({ ProgramId: identifier(programId) }))).json();
    if (defaults?.ProgramId !== programId || defaults.ChannelId !== identifier(channelId)) throw new Error('response');
    const start = instant(defaults.StartDate);
    if (instant(defaults.EndDate) <= start) throw new Error('response');
    // Keep provider identifiers, guide precision, recording padding and policy defaults supplied by the recorder.
    const body = { ...defaults, Type: series ? 'SeriesTimer' : 'Timer' };
    if (series) {
      body.RecordAnyTime = recordAnyTime;
      body.RecordAnyChannel = false;
      body.Days = recordAnyTime ? weekdays : [weekdays[new Date(start).getUTCDay()]];
    }
    await request(timerPath(series), { method: 'POST', body: JSON.stringify(body) });
    // Creation may return 204. Timer identities come from a subsequent guide or timer list.
    return { utcWindowNotice: series && !recordAnyTime };
  };

  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['editRecordingTimer']>} */
  const editRecordingTimer = async (id, series, edit) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const current = await (await request(path)).json();
    if (current?.Id !== id) throw new Error('response');
    editTimerLimits(current, series, 0, edit);
    if (series && edit.recordAnyTime !== undefined && current.RecordAnyTime !== edit.recordAnyTime) {
      current.RecordAnyTime = edit.recordAnyTime;
      current.Days = edit.recordAnyTime ? weekdays : [weekdays[new Date(instant(current.StartDate)).getUTCDay()]];
    }
    await request(path, { method: 'POST', body: JSON.stringify(current) });
  };
  /** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourceSession['cancelRecordingTimer']>} */
  const cancelRecordingTimer = async (id, series) => {
    await request(timerPath(series) + '/' + encodeURIComponent(identifier(id)), { method: 'DELETE' });
  };

  /** @param {string} channelId @param {readonly string[]} supported @param {boolean} useDecoder */
  async function tune(channelId, supported, useDecoder) {
    identifier(channelId);
    if (!useDecoder && !supported.includes(hls)) throw new Error('unsupported');
    const DeviceProfile = {
      MaxStreamingBitrate: 2147483647, DirectPlayProfiles: [],
      TranscodingProfiles: [
        { Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3 },
        { Type: 'Audio', Context: 'Streaming', Protocol: 'hls', Container: 'ts', AudioCodec: 'aac', SegmentLength: 3 },
      ],
    };
    const options = { UserId: userId, EnableDirectPlay: false, EnableDirectStream: true, MaxStreamingBitrate: DeviceProfile.MaxStreamingBitrate };
    const info = await (await request('Items/' + encodeURIComponent(channelId) + '/PlaybackInfo', {
      method: 'POST', body: JSON.stringify({ ...options, AutoOpenLiveStream: false, DeviceProfile }),
    })).json();
    let source = info.MediaSources?.[0];
    try {
      const id = identifier(info.PlaySessionId);
      if (source?.RequiresOpening && !source.LiveStreamId) {
        if (typeof source.OpenToken !== 'string' || !source.OpenToken) throw new Error('response');
        source = (await (await request('LiveStreams/Open', { method: 'POST', body: JSON.stringify({
          ...options, ItemId: channelId, PlaySessionId: id, DeviceProfile, OpenToken: source.OpenToken,
        }) })).json()).MediaSource;
      }
      if (!source || (source.RequiresClosing && !source.LiveStreamId)) throw new Error('response');
      const sourceId = identifier(source.Id);
      const transcode = source.TranscodingUrl;
      const direct = source.DirectStreamUrl || (source.Protocol === 'Http' && source.Path);
      if (!transcode && !direct) throw new Error('unsupported');
      const url = resolveUrl(transcode || direct);
      if (url.username || url.password || url.hash) throw new Error('response');
      const isHls = /\.m3u8$/i.test(url.pathname) || (transcode && source.TranscodingSubProtocol?.toLowerCase() === 'hls');
      const isDash = /\.mpd$/i.test(url.pathname) || (transcode && source.TranscodingSubProtocol?.toLowerCase() === 'dash');
      const extension = isHls ? 'm3u8' : isDash ? 'mpd' : (transcode ? source.TranscodingContainer : source.Container)?.toLowerCase();
      if (!isHls && (!useDecoder || !extension)) throw new Error('unsupported');
      if (transcode || source.DirectStreamUrl) {
        if (![...url.searchParams.keys()].some(key => /^(api_?key|x-emby-token)$/i.test(key))) url.searchParams.set('api_key', token());
        if (source.LiveStreamId && ![...url.searchParams.keys()].some(key => /^livestreamid$/i.test(key))) {
          url.searchParams.set('LiveStreamId', source.LiveStreamId);
        }
      }
      /** @type {import('../../plugin-sdk/src/index.ts').SourcePreparedStream} */
      const stream = { id, mediaSourceId: sourceId, url: url.href, contentType: isHls && supported.includes(hls) ? hls : undefined,
        extension, isLive: true, isHls: Boolean(isHls), hasAudio: true, audioIndices: [], subtitleIndices: [], audioTracks: [],
        externalSubtitles: [], playMethod: transcode ? 'Transcode' : 'DirectPlay', qualities: [], selectedQualityId: 'auto' };
      return { stream, sourceId, liveStreamId: /** @type {string | undefined} */ (
        source.RequiresClosing === false ? undefined : source.LiveStreamId || undefined), activeEncoding: Boolean(transcode) };
    } catch (error) {
      if (source?.LiveStreamId && source.RequiresClosing !== false) await closeTuner(source.LiveStreamId);
      if (/** @type {{ status?: number }} */ (error)?.status === 409) throw new Error('tuner-busy');
      throw error;
    }
  }

  /** @param {string} liveStreamId */
  async function closeTuner(liveStreamId) {
    await request('LiveStreams/Close?' + new URLSearchParams({ LiveStreamId: liveStreamId }), { method: 'POST', keepalive: true });
  }
  return { tune, closeTuner, guide: {
    seriesTimeBasis: /** @type {const} */ ('utc'), listChannels, epgGrid, listRecordingTimers, listRecordings: recordingList(read, userId, identifier),
    ...(canRecord ? { scheduleRecording, editRecordingTimer, cancelRecordingTimer } : {}),
  } };
}
