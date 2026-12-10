// @ts-check
// Portable single-file Jellyfin 10.9-13.0 source plugin adhering to strict official single-server stealth.

const pageSize = 40;
const guid = /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;
const hlsMime = 'application/vnd.apple.mpegurl';
const directFormats = [
  { container: 'mp4,m4v,mov', codec: 'h264', mime: 'video/mp4; codecs="avc1.42E01E"', audio: 'aac', audioMime: 'audio/mp4; codecs="mp4a.40.2"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
];
export const playbackTypes = [...new Set([...directFormats.flatMap(format => [format.mime, format.audioMime]), hlsMime])];
const decoderProfiles = [
  { extension: 'mkv', Container: 'mkv,matroska,webm' }, { extension: 'mp4', Container: 'mp4,m4v,mov' },
].map(profile => ({
  ...profile, Type: 'Video', VideoCodec: 'h264,hevc,vp8,vp9,av1,mpeg4,mpeg2video',
  AudioCodec: 'aac,ac3,eac3,dts,truehd,alac,flac,mp3,opus,vorbis,pcm_s16le,pcm_s24le,pcm_f32le',
}));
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
const qualitySteps = [
  { id: 'bitrate:20000000', bitrate: 20000000, label: '1080p · 20 Mbps' },
  { id: 'bitrate:10000000', bitrate: 10000000, label: '1080p · 10 Mbps' },
  { id: 'bitrate:4000000', bitrate: 4000000, label: '720p · 4 Mbps' },
  { id: 'bitrate:1500000', bitrate: 1500000, label: '480p · 1.5 Mbps' },
  { id: 'bitrate:720000', bitrate: 720000, label: '360p · 720 kbps' },
];
const videoTranscodeReasons = new Set([
  'VideoCodecNotSupported', 'VideoProfileNotSupported', 'VideoLevelNotSupported', 'VideoResolutionNotSupported',
  'VideoBitDepthNotSupported', 'VideoFramerateNotSupported', 'RefFramesNotSupported', 'AnamorphicVideoNotSupported',
  'InterlacedVideoNotSupported', 'VideoBitrateNotSupported', 'VideoRangeTypeNotSupported', 'VideoCodecTagNotSupported',
  'VideoRotationNotSupported', 'ContainerBitrateExceedsLimit', 'UnknownVideoStreamInfo', 'DirectPlayError',
]);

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
 * @param {number | undefined} sourceBitrate
 * @param {boolean} directPlayAvailable
 * @param {boolean} transcodingAvailable
 * @param {boolean} autoTranscode
 * @param {number | undefined} requestedBitrate
 */
function buildQualities(sourceBitrate, directPlayAvailable, transcodingAvailable, autoTranscode, requestedBitrate) {
  /** @type {{ id: string, label: string, bitrate?: number, original: boolean, auto?: boolean }[]} */
  const list = [];
  if (directPlayAvailable) list.push({ id: 'original', label: '', original: true });
  else if (autoTranscode) list.push({ id: 'auto', label: '', original: false, auto: true });
  if (transcodingAvailable) {
    for (const step of qualitySteps) {
      if (!sourceBitrate || step.bitrate < sourceBitrate || step.bitrate === requestedBitrate || step.bitrate === 720000) {
        list.push({ id: step.id, bitrate: step.bitrate, label: step.label, original: false });
      }
    }
    if (requestedBitrate && !list.some(entry => entry.bitrate === requestedBitrate)) {
      list.push({ id: 'bitrate:' + requestedBitrate, bitrate: requestedBitrate,
        label: Math.round(requestedBitrate / 1000) + ' kbps', original: false });
    }
  }
  return list;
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

/** @param {string} target @param {string} root */
function resolveServerUrl(target, root) {
  const trimmed = target.trim();
  if (!trimmed) throw new Error('response');
  const base = new URL(root);
  let resolved;
  try {
    if (trimmed.startsWith('//')) throw new Error('response');
    if (trimmed.startsWith('/')) {
      if (base.pathname !== '/' && trimmed.startsWith(base.pathname)) {
        resolved = new URL(trimmed, base.origin + '/');
      } else {
        resolved = new URL(trimmed.replace(/^\/+/, ''), root);
      }
    } else {
      resolved = new URL(trimmed, root);
    }
  } catch { throw new Error('response'); }
  if (resolved.origin !== base.origin || !resolved.pathname.startsWith(base.pathname)) throw new Error('response');
  return resolved;
}

/** @param {string} left @param {string} right */
function sameId(left, right) {
  return left.replaceAll('-', '').toLowerCase() === right.replaceAll('-', '').toLowerCase();
}

/** @param {number} position */
function ticks(position) {
  const value = Math.round(position * 10000000);
  return Number.isSafeInteger(value) && value >= 0 ? value : 0;
}

/** @param {unknown} raw */
function seconds(raw) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value / 10000000 : 0;
}

/** @param {unknown} entries @param {number} duration */
function extractChapters(entries, duration) {
  const chapters = [];
  for (const chapter of Array.isArray(entries) ? entries : []) {
    const raw = chapter?.StartPositionTicks;
    if (typeof raw !== 'number' && !(typeof raw === 'string' && /^\d+$/.test(raw))) continue;
    const t = Number(raw);
    if (!Number.isSafeInteger(t) || t < 0) continue;
    const start = seconds(t);
    if (duration > 0 && start >= duration) continue;
    chapters.push({ start, title: typeof chapter.Name === 'string' ? chapter.Name.trim() : '' });
  }
  return chapters.sort((a, b) => a.start - b.start);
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
    const start = seconds(rawStart), end = duration > 0 ? Math.min(duration, seconds(rawEnd)) : seconds(rawEnd);
    return end > start ? [{ kind, start, end }] : [];
  }).sort((a, b) => a.start - b.start);
}

/**
 * @param {unknown} data @param {string} itemId @param {string} version
 * @param {string} root @param {string} token
 * @returns {import('../../plugin-sdk/src/index.ts').SourceTimelinePreview | undefined}
 */
function readTrickplay(data, itemId, version, root, token) {
  if (!data || typeof data !== 'object') return;
  const set = Object.entries(data).find(([id]) => sameId(id, version))?.[1];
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

/** @typedef {{ AccessToken: string, User: { Id: string, Name?: string }, ServerId?: string }} CatalogLogin */

/**
 * @param {string} deviceId
 * @param {string} [clientVersion]
 * @param {string} [deviceName]
 */
function authorizationHeader(deviceId, clientVersion = '10.10.7', deviceName = 'Web browser') {
  return 'MediaBrowser Client="Jellyfin Web", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(clientVersion) + '"';
}

/**
 * @param {string} root
 * @param {string} authBase
 * @param {typeof fetch} transport
 * @param {() => string} [currentToken]
 */
function createRequest(root, authBase, transport, currentToken = () => '') {
  /** @param {string} path @param {RequestInit} [options] */
  return async function request(path, options) {
    const token = currentToken();
    const headers = new Headers({ 'X-Emby-Authorization': token ? authBase + ', Token="' + token + '"' : authBase });
    if (options?.body) headers.set('Content-Type', 'application/json');
    let response;
    try {
      response = await transport(new URL(path, root), {
        ...options, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: options?.signal ?? AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error('request');
    }
    if (!response.ok) throw Object.assign(new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request'), { status: response.status });
    return response;
  };
}

/**
 * Connect to an official Jellyfin server using standard Jellyfin Web client headers.
 * Never performs background crawling, cross-server writebacks, or unrequested plugin probes.
 * @param {{ address: string, username: string, password: string, deviceId: string, loginSnapshot?: CatalogLogin, clientVersion?: string, deviceName?: string, transport?: typeof fetch }} input
 */
export async function connectJellyfin({ address, username, password, deviceId, clientVersion = '10.10.7', deviceName = 'Web browser', loginSnapshot, transport = fetch }) {
  const root = serverRoot(address);
  let token = '';
  const request = createRequest(root, authorizationHeader(deviceId, clientVersion, deviceName), transport, () => token);

  /** @type {CatalogLogin} */
  const login = loginSnapshot ?? await (await request('Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: username, Pw: password }),
  })).json();
  if (typeof login.AccessToken !== 'string' || !/^[\w.-]+$/.test(login.AccessToken) ||
      typeof login.User?.Id !== 'string' || !guid.test(login.User.Id)) throw new Error('response');
  token = login.AccessToken;
  const socketUrl = new URL('socket', root);
  socketUrl.protocol = socketUrl.protocol === 'https:' ? 'wss:' : 'ws:';
  socketUrl.searchParams.set('api_key', token);
  socketUrl.searchParams.set('deviceId', deviceId);
  /** @type {import('../../plugin-sdk/src/index.ts').SourceRealtimeConnection} */
  const realtime = {
    url: socketUrl.href,
    messageTypeField: 'MessageType',
    invalidationTypes: { LibraryChanged: 'catalog', UserDataChanged: 'user-state' },
    keepAlive: { requestType: 'ForceKeepAlive', timeoutField: 'Data', reply: '{"MessageType":"KeepAlive"}' },
  };
  const userId = String(login.User.Id);
  const serverId = typeof login.ServerId === 'string' ? login.ServerId : '';
  const itemsPath = 'Users/' + encodeURIComponent(userId) + '/Items';

  /** @type {{ id: string, itemId: string, sourceId: string, playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode', activeEncoding: boolean, started: boolean, position: number, paused: boolean, tracks?: { audio?: number, subtitle?: number } } | undefined} */
  let playback;
  /** @type {Promise<void>} */
  let lifecycleLock = Promise.resolve();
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

  /** @param {NonNullable<typeof playback>} session @param {'start' | 'progress' | 'stop'} event */
  async function report(session, event) {
    const suffix = { start: '', progress: '/Progress', stop: '/Stopped' }[event];
    await request('Sessions/Playing' + suffix, {
      method: 'POST', keepalive: event === 'stop',
      body: JSON.stringify({
        ItemId: session.itemId, MediaSourceId: session.sourceId, PlaySessionId: session.id,
        PositionTicks: ticks(session.position), IsPaused: session.paused, PlayMethod: session.playMethod, CanSeek: true,
        AudioStreamIndex: session.tracks?.audio, SubtitleStreamIndex: session.tracks?.subtitle,
      }),
    });
  }

  async function finish() {
    const current = playback;
    playback = undefined;
    if (!current) return;
    /** @type {Promise<unknown>[]} */
    const tasks = [];
    if (current.started) tasks.push(report(current, 'stop'));
    if (current.activeEncoding) {
      const query = new URLSearchParams({ deviceId, playSessionId: current.id });
      tasks.push(request('Videos/ActiveEncodings?' + query, { method: 'DELETE', keepalive: true }).catch(reason => {
        if (!(reason instanceof Error && reason.message === 'unauthorized')) throw reason;
      }));
    }
    const settled = await Promise.allSettled(tasks);
    const failed = settled.find(item => item.status === 'rejected');
    if (failed && failed.status === 'rejected') throw failed.reason;
  }

  /** @param {Record<string, unknown>} item */
  function mapEntry(item) {
    if (!item || typeof item.Id !== 'string' || !guid.test(item.Id) || typeof item.Name !== 'string') throw new Error('response');
    const userData = /** @type {Record<string, unknown> | undefined} */ (item.UserData);
    const imageTags = /** @type {Record<string, unknown> | undefined} */ (item.ImageTags);
    const primaryTag = typeof imageTags?.Primary === 'string' && imageTags.Primary.trim() ? imageTags.Primary.trim() : undefined;
    const posterUrl = primaryTag ? (() => {
      const u = new URL('Items/' + encodeURIComponent(item.Id) + '/Images/Primary', root);
      u.searchParams.set('tag', primaryTag);
      u.searchParams.set('maxWidth', '400');
      return u.href;
    })() : undefined;
    return {
      id: item.Id,
      type: item.Type === 'Series' ? 'series' : item.Type === 'Episode' ? 'episode' : 'movie',
      title: item.Name,
      year: Number.isInteger(item.ProductionYear) ? /** @type {number} */ (item.ProductionYear) : undefined,
      premiereDate: typeof item.PremiereDate === 'string' ? item.PremiereDate : undefined,
      latestEpisodeAiredAt: item.Type === 'Series' && typeof item.EndDate === 'string' && item.EndDate ? item.EndDate : undefined,
      overview: typeof item.Overview === 'string' ? item.Overview : '',
      posterUrl,
      duration: seconds(item.RunTimeTicks),
      position: seconds(userData?.PlaybackPositionTicks),
      providerIds: extractProviderIds(/** @type {Record<string, unknown> | undefined} */ (item.ProviderIds)),
    };
  }

  return {
    /** @param {{ set(k: string, v: string): Promise<void> }} storage */
    persistSession: storage => storage.set('session', JSON.stringify({
      address,
      login: { AccessToken: token, ServerId: login.ServerId, User: { Id: login.User.Id, Name: login.User.Name ?? username } },
    })),
    realtime,
    serverId,
    userId,
    name: typeof login.User.Name === 'string' ? login.User.Name : username,
    /** @param {'Movie' | 'Series'} itemType @param {string} search @param {number} offset */
    async browse(itemType, search, offset) {
      const query = new URLSearchParams({
        IncludeItemTypes: itemType, Recursive: 'true', Fields: 'ProviderIds,Overview',
        EnableUserData: 'true', EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1', EnableTotalRecordCount: 'true',
        SortBy: 'PremiereDate,SortName', SortOrder: 'Descending,Ascending',
        StartIndex: String(offset), Limit: String(pageSize),
      });
      if (search.trim()) query.set('SearchTerm', search.trim());
      const result = await (await request(itemsPath + '?' + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount)) throw new Error('response');
      const entries = result.Items.map(mapEntry);
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} search @param {number} offset @param {boolean} [resumeOnly] */
    async browseMovies(search, offset, resumeOnly = false) {
      const query = new URLSearchParams({
        IncludeItemTypes: 'Movie', Fields: 'ProviderIds,Overview',
        EnableUserData: 'true', EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1', EnableTotalRecordCount: 'true',
        StartIndex: String(offset), Limit: String(pageSize),
      });
      if (!resumeOnly) {
        query.set('Recursive', 'true');
        query.set('SortBy', 'PremiereDate,SortName');
        query.set('SortOrder', 'Descending,Ascending');
        if (search.trim()) query.set('SearchTerm', search.trim());
      }
      const result = await (await request(itemsPath + (resumeOnly ? '/Resume?' : '?') + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount)) throw new Error('response');
      const entries = result.Items.map(mapEntry);
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} search @param {number} offset */
    async browseSeries(search, offset) {
      return this.browse('Series', search, offset);
    },
    /** @param {string} seriesId */
    async seriesSeasons(seriesId) {
      if (!guid.test(seriesId)) throw new Error('response');
      const query = new URLSearchParams({ UserId: userId, EnableUserData: 'true', EnableImages: 'false' });
      const [item, result] = await Promise.all([
        request(itemsPath + '/' + seriesId).then(r => r.json()),
        request('Shows/' + seriesId + '/Seasons?' + query).then(r => r.json()),
      ]);
      const show = mapEntry(item);
      if (!Array.isArray(result.Items)) throw new Error('response');
      const seasons = result.Items.map(/** @param {Record<string, unknown>} s */ s => ({
        id: String(s.Id), name: String(s.Name ?? ''),
        number: Number.isInteger(s.IndexNumber) ? /** @type {number} */ (s.IndexNumber) : undefined,
        unplayedCount: undefined,
      }));
      return { ...show, unplayedCount: undefined, seasons };
    },
    /** @param {string} seriesId @param {string} [seasonId] */
    async seasonEpisodes(seriesId, seasonId) {
      if (!guid.test(seriesId) || (seasonId !== undefined && !guid.test(seasonId))) throw new Error('response');
      const query = new URLSearchParams({ UserId: userId, Fields: 'Overview', EnableUserData: 'true', EnableImages: 'false' });
      if (seasonId) query.set('SeasonId', seasonId);
      const result = await (await request('Shows/' + seriesId + '/Episodes?' + query)).json();
      if (!Array.isArray(result.Items)) throw new Error('response');
      return result.Items.map(/** @param {Record<string, unknown>} ep */ ep => {
        const mapped = mapEntry(ep);
        const userData = /** @type {Record<string, unknown> | undefined} */ (ep.UserData);
        return {
          ...mapped,
          seriesId: typeof ep.SeriesId === 'string' ? ep.SeriesId : seriesId,
          seriesName: typeof ep.SeriesName === 'string' ? ep.SeriesName : '',
          seasonId: typeof ep.SeasonId === 'string' ? ep.SeasonId : seasonId,
          seasonNumber: Number.isInteger(ep.ParentIndexNumber) ? /** @type {number} */ (ep.ParentIndexNumber) : undefined,
          episodeNumber: Number.isInteger(ep.IndexNumber) ? /** @type {number} */ (ep.IndexNumber) : undefined,
          episodeNumberEnd: Number.isInteger(ep.IndexNumberEnd) ? /** @type {number} */ (ep.IndexNumberEnd) : undefined,
          played: userData?.Played === true,
        };
      });
    },
    /** @param {number} offset */
    async nextUp(offset) {
      const query = new URLSearchParams({
        UserId: userId, EnableUserData: 'true', EnableImages: 'false', EnableTotalRecordCount: 'true',
        StartIndex: String(offset), Limit: String(pageSize),
      });
      const result = await (await request('Shows/NextUp?' + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount)) throw new Error('response');
      const entries = result.Items.map(/** @param {Record<string, unknown>} ep */ ep => {
        const mapped = mapEntry(ep);
        const userData = /** @type {Record<string, unknown> | undefined} */ (ep.UserData);
        return {
          ...mapped,
          seriesId: typeof ep.SeriesId === 'string' ? ep.SeriesId : undefined,
          seriesName: typeof ep.SeriesName === 'string' ? ep.SeriesName : '',
          seasonId: typeof ep.SeasonId === 'string' ? ep.SeasonId : undefined,
          seasonNumber: Number.isInteger(ep.ParentIndexNumber) ? /** @type {number} */ (ep.ParentIndexNumber) : undefined,
          episodeNumber: Number.isInteger(ep.IndexNumber) ? /** @type {number} */ (ep.IndexNumber) : undefined,
          episodeNumberEnd: Number.isInteger(ep.IndexNumberEnd) ? /** @type {number} */ (ep.IndexNumberEnd) : undefined,
          played: userData?.Played === true,
        };
      });
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} search @param {number} offset @param {string} [albumId]
     * @returns {Promise<import('../../plugin-sdk/src/index.ts').SourcePhotoPage>} */
    async browsePhotos(search, offset, albumId) {
      if (albumId && !guid.test(albumId)) throw new Error('response');
      const query = new URLSearchParams({ IncludeItemTypes: 'Photo,PhotoAlbum', Recursive: String(!albumId),
        Fields: 'DateCreated,Width,Height', EnableUserData: 'false', EnableImages: 'true', EnableImageTypes: 'Primary',
        EnableTotalRecordCount: 'true', SortBy: 'SortName', StartIndex: String(offset), Limit: String(pageSize) });
      if (albumId) query.set('ParentId', albumId);
      if (search) query.set('SearchTerm', search);
      const data = await (await request(itemsPath + '?' + query)).json();
      if (!Array.isArray(data.Items) || !Number.isSafeInteger(data.TotalRecordCount)) throw new Error('response');
      const entries = [];
      for (const item of data.Items) {
        if (typeof item?.Name !== 'string' || !guid.test(item.Id ?? '')) continue;
        /** @param {number} size */
        const image = size => {
          const url = new URL('Items/' + item.Id + '/Images/Primary', root);
          url.search = new URLSearchParams({ MaxWidth: String(size), MaxHeight: String(size), api_key: token }).toString();
          return url.href;
        };
        const thumbnailUrl = item.ImageTags?.Primary || item.Type === 'Photo' ? image(480) : undefined;
        if (item.Type === 'PhotoAlbum') entries.push({ kind: /** @type {const} */ ('album'), id: item.Id, title: item.Name, thumbnailUrl });
        else if (item.Type === 'Photo' && (!item.MediaType || String(item.MediaType).toLowerCase() === 'photo')) entries.push({ kind: /** @type {const} */ ('photo'), id: item.Id,
          title: item.Name, thumbnailUrl, imageUrl: image(4096), takenAt: item.PremiereDate ?? item.DateCreated, width: item.Width, height: item.Height });
      }
      const next = offset + data.Items.length;
      return { entries, next: data.Items.length && next < data.TotalRecordCount ? next : null };
    },
    /** @param {string} itemId @param {boolean} favorite */
    async setFavorite(itemId, favorite) {
      if (!guid.test(itemId)) throw new Error('response');
      await request('UserFavoriteItems/' + itemId, { method: favorite ? 'POST' : 'DELETE' });
    },
    /** @param {string} itemId @param {string} [selectedVersionId] */
    async details(itemId, selectedVersionId) {
      if (!guid.test(itemId)) throw new Error('response');
      const item = await (await request(itemsPath + '/' + itemId)).json();
      const mapped = mapEntry(item);
      const baseChapters = extractChapters(item.Chapters, mapped.duration);
      const rawSources = Array.isArray(item.MediaSources) ? item.MediaSources.filter(/** @param {{ Id?: string }} s */ s => typeof s?.Id === 'string' && guid.test(s.Id)) : [];
      const fallback = { id: mapped.id, name: mapped.title, duration: mapped.duration, position: mapped.position, chapters: baseChapters };
      const versions = rawSources.length ? rawSources.map(/** @param {Record<string, unknown>} s */ s => ({
        id: String(s.Id),
        name: typeof s.Name === 'string' && s.Name.trim() ? s.Name.trim() : mapped.title,
        duration: seconds(s.RunTimeTicks) || mapped.duration,
        position: sameId(String(s.Id), mapped.id) ? mapped.position : 0,
        chapters: sameId(String(s.Id), mapped.id) ? baseChapters : [],
        container: typeof s.Container === 'string' ? s.Container : undefined,
        bitrate: typeof s.Bitrate === 'number' && s.Bitrate > 0 ? s.Bitrate : undefined,
      })) : [fallback];
      const active = (selectedVersionId ? versions.find(/** @param {{ id: string }} v */ v => sameId(v.id, selectedVersionId)) : undefined) ?? versions[0] ?? fallback;
      const activeSource = rawSources.find(/** @param {{ Id: string }} source */ source => sameId(source.Id, active.id));
      const hasSegments = activeSource?.HasSegments === true || (!activeSource && sameId(active.id, mapped.id) && item.HasSegments === true);
      let segments;
      if (hasSegments) {
        try {
          const result = await (await request('MediaSegments/' + encodeURIComponent(active.id))).json();
          segments = readMediaSegments(result, active.duration);
        } catch (reason) {
          if (reason instanceof Error && reason.message === 'unauthorized') throw reason;
        }
      }
      const timelinePreview = readTrickplay(item.Trickplay, mapped.id, active.id, root, token);
      return {
        id: mapped.id,
        type: /** @type {'movie' | 'episode'} */ (mapped.type === 'episode' ? 'episode' : 'movie'),
        title: mapped.title, year: mapped.year, overview: mapped.overview,
        duration: active.duration, position: active.position,
        providerIds: mapped.providerIds, played: item.UserData?.Played, favorite: item.UserData?.IsFavorite,
        seriesId: typeof item.SeriesId === 'string' ? item.SeriesId : undefined,
        seriesName: typeof item.SeriesName === 'string' ? item.SeriesName : undefined,
        seasonNumber: Number.isInteger(item.ParentIndexNumber) ? /** @type {number} */ (item.ParentIndexNumber) : undefined,
        episodeNumber: Number.isInteger(item.IndexNumber) ? /** @type {number} */ (item.IndexNumber) : undefined,
        episodeNumberEnd: Number.isInteger(item.IndexNumberEnd) ? /** @type {number} */ (item.IndexNumberEnd) : undefined,
        versionId: active.id, chapters: active.chapters, segments, timelinePreview, versions,
      };
    },
    /** @param {string} itemId @param {number} position @param {string[]} supported @param {boolean} [useDecoder] @param {import('../../plugin-sdk/src/index.ts').SourcePrepareOptions} [options] */
    async prepare(itemId, position, supported, useDecoder = false, options = {}) {
      return serialized(async () => {
        const requestedSourceId = typeof options?.mediaSourceId === 'string' ? options.mediaSourceId : itemId;
        const requestedBitrate = typeof options?.maxBitrate === 'number' && Number.isSafeInteger(options.maxBitrate) && options.maxBitrate > 0
          ? options.maxBitrate : undefined;
        const requestedAudio = typeof options?.audioStreamIndex === 'number' && Number.isSafeInteger(options.audioStreamIndex) && options.audioStreamIndex >= 0
          ? options.audioStreamIndex : undefined;
        if (!guid.test(itemId) || !guid.test(requestedSourceId)) throw new Error('response');
        await finish().catch(() => undefined);
        const formats = directFormats.filter(format => supported.includes(format.mime));
        const playbackDecoders = options.directVideoProfiles?.map(profile => ({
          extension: profile.extension, Type: 'Video', Container: profile.containers.join(','),
          VideoCodec: profile.videoCodecs.join(','), AudioCodec: profile.audioCodecs.join(','),
        })) ?? decoderProfiles;
        const DirectPlayProfiles = formats.map(format => ({
          Type: 'Video', Container: format.container, VideoCodec: format.codec,
          AudioCodec: supported.includes(format.audioMime) ? format.audio : 'none',
        }));
        if (useDecoder) for (const { Type, Container, VideoCodec, AudioCodec } of playbackDecoders) {
          DirectPlayProfiles.push({ Type, Container, VideoCodec, AudioCodec });
        }
        const canPlayHls = supported.includes(hlsMime) || useDecoder;
        if (!DirectPlayProfiles.length && !canPlayHls) throw new Error('unsupported');
        const maxBitrate = requestedBitrate ?? 2147483647;
        const allowDirectPlay = requestedBitrate === undefined;
        const result = await (await request('Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', {
          method: 'POST',
          body: JSON.stringify({
            UserId: userId, MediaSourceId: requestedSourceId, StartTimeTicks: ticks(position),
            AudioStreamIndex: requestedAudio,
            MaxStreamingBitrate: maxBitrate, EnableDirectPlay: allowDirectPlay,
            EnableDirectStream: canPlayHls, EnableTranscoding: canPlayHls,
            DeviceProfile: {
              MaxStreamingBitrate: maxBitrate, DirectPlayProfiles,
              TranscodingProfiles: canPlayHls ? transcodingProfiles : [],
              SubtitleProfiles: useDecoder ? [...embeddedSubtitleProfiles, ...externalSubtitleProfiles] : externalSubtitleProfiles,
            },
          }),
        })).json();
        const source = Array.isArray(result.MediaSources)
          ? result.MediaSources.find(/** @param {{ Id?: string }} c */ c => typeof c?.Id === 'string' && sameId(c.Id, requestedSourceId))
          : undefined;
        if (!source || source.RequiresOpening || typeof result.PlaySessionId !== 'string' || !guid.test(result.PlaySessionId)) {
          throw new Error('unsupported');
        }
        /** @typedef {{ Type?: string, Index?: number, Codec?: string, Title?: string, DisplayTitle?: string, Language?: string, IsDefault?: boolean, IsForced?: boolean, IsExternal?: boolean, IsAttachedPic?: boolean, BitDepth?: number, Profile?: string, DeliveryMethod?: string, DeliveryUrl?: string }} JfStream */
        const streams = /** @type {JfStream[]} */ (Array.isArray(source.MediaStreams) ? source.MediaStreams : []);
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
        /** @param {boolean} decoderHandlesEmbedded */
        function collectExternalSubtitles(decoderHandlesEmbedded) {
          /** @type {{ index: number, url: string, format: ExternalSubtitleFormat, title?: string, language?: string, isDefault: boolean, isForced: boolean }[]} */
          const external = [];
          const seen = new Set();
          for (const stream of streams) {
            if (stream.Type !== 'Subtitle' || (stream.DeliveryMethod !== 'External' && !stream.IsExternal)) continue;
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
        const videoStream = streams.find(s => s?.Type === 'Video' && !s.IsAttachedPic);
        const audioStreams = streams.filter(s => s?.Type === 'Audio');
        const audio = (requestedAudio !== undefined ? audioStreams.find(s => s.Index === requestedAudio) : undefined)
          ?? audioStreams.find(s => s.Index != null && s.Index === source.DefaultAudioStreamIndex)
          ?? audioStreams.find(s => s.IsDefault) ?? audioStreams[0];
        const audioIndices = embeddedIndices('Audio');
        const embeddedSubtitleIndices = embeddedIndices('Subtitle');
        const audioTracks = audioStreams.filter(s => !s.IsExternal && typeof s.Index === 'number' && Number.isSafeInteger(s.Index) && s.Index >= 0)
          .map(s => ({
            index: /** @type {number} */ (s.Index),
            title: typeof s.Title === 'string' && s.Title.trim() ? s.Title.trim() : undefined,
            language: typeof s.Language === 'string' && s.Language.trim() ? s.Language.trim() : undefined,
          })).sort((a, b) => a.index - b.index);
        const containers = String(source.Container ?? '').toLowerCase().split(',').map(c => c.trim()).filter(Boolean);
        const videoCodec = String(videoStream?.Codec ?? '').toLowerCase();
        const audioCodec = String(audio?.Codec ?? '').toLowerCase();
        const needsAvcDecoder = videoCodec === 'h264' && ((videoStream?.BitDepth ?? 8) > 8 || /high (10|4:2:2|4:4:4)/i.test(videoStream?.Profile ?? ''));
        const matchedFormat = needsAvcDecoder || audio?.IsExternal ? undefined : formats.find(f =>
          f.codec === videoCodec
          && f.container.split(',').some(c => containers.includes(c))
          && (!audio || (f.audio === audioCodec && supported.includes(f.audioMime))));
        const matchedDecoder = useDecoder && !audio?.IsExternal ? playbackDecoders.find(d =>
          d.Container.split(',').some(c => containers.includes(c))
          && d.VideoCodec.split(',').includes(videoCodec)
          && (!audio || d.AudioCodec.split(',').includes(audioCodec))) : undefined;
        const hasMediaMetadata = Boolean(containers.length || videoStream || audioStreams.length);
        const canDirectPlayLocally = hasMediaMetadata ? Boolean(matchedFormat || matchedDecoder) : true;
        const sourceBitrate = typeof source.Bitrate === 'number' && Number.isFinite(source.Bitrate) && source.Bitrate > 0 ? source.Bitrate : undefined;
        const audioIndex = audio?.Index !== undefined && audioIndices.includes(audio.Index) ? audio.Index : audioIndices[0];
        if (allowDirectPlay && source.SupportsDirectPlay && canDirectPlayLocally) {
          const externalSubtitles = collectExternalSubtitles(Boolean(matchedDecoder && !matchedFormat));
          const subtitleIndices = [...new Set([...embeddedSubtitleIndices, ...externalSubtitles.map(e => e.index)])].sort((a, b) => a - b);
          const qualities = buildQualities(sourceBitrate, true, Boolean(source.SupportsTranscoding && canPlayHls), false, undefined);
          playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod: 'DirectPlay', activeEncoding: false, started: false, position, paused: false };
          const url = new URL('Videos/' + encodeURIComponent(itemId) + '/stream', root);
          url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId, PlaySessionId: playback.id, ApiKey: token }).toString();
          return {
            id: playback.id, mediaSourceId: playback.sourceId, url: url.href,
            contentType: matchedFormat?.codec === 'h264' ? 'video/mp4' : matchedFormat?.mime,
            extension: matchedDecoder?.extension,
            hasAudio: audioStreams.length > 0, audioIndices, subtitleIndices,
            audioIndex, audioTracks, externalSubtitles,
            playMethod: playback.playMethod, isHls: false,
            qualities, selectedQualityId: 'original',
          };
        }
        if (!source.SupportsTranscoding || typeof source.TranscodingUrl !== 'string' || !source.TranscodingUrl.trim()) {
          throw new Error('unsupported');
        }
        const url = resolveServerUrl(source.TranscodingUrl, root);
        const isHls = /\.m3u8$/i.test(url.pathname) || String(source.TranscodingSubProtocol ?? '').toLowerCase() === 'hls';
        const contentType = isHls && supported.includes(hlsMime) ? hlsMime : undefined;
        const extension = isHls ? 'm3u8' : (typeof source.TranscodingContainer === 'string' && source.TranscodingContainer.trim()
          ? source.TranscodingContainer.trim().toLowerCase() : undefined);
        if (!contentType && (!useDecoder || !extension)) throw new Error('unsupported');
        const queryReasons = (url.searchParams.get('TranscodeReasons') ?? '').split(',').map(r => r.trim()).filter(Boolean);
        /** @type {string[]} */
        const reasons = queryReasons.length ? queryReasons : (Array.isArray(source.TranscodeReasons) ? source.TranscodeReasons.map(String) : []);
        /** @type {'DirectStream' | 'Transcode'} */
        const playMethod = reasons.length > 0 && reasons.every(reason => !videoTranscodeReasons.has(reason)) ? 'DirectStream' : 'Transcode';
        const incompatibleDirectReason = reasons.some(r => r === 'ContainerNotSupported' || r === 'VideoCodecNotSupported' || r === 'AudioCodecNotSupported' || r === 'DirectPlayError');
        const originalAvailable = canDirectPlayLocally && (allowDirectPlay ? Boolean(source.SupportsDirectPlay) : !incompatibleDirectReason);
        const autoTranscode = !originalAvailable && requestedBitrate === undefined;
        const qualities = buildQualities(sourceBitrate, originalAvailable, true, autoTranscode, requestedBitrate);
        const selectedQualityId = requestedBitrate ? 'bitrate:' + requestedBitrate : (autoTranscode ? 'auto' : qualities[0]?.id ?? 'auto');
        const externalSubtitles = collectExternalSubtitles(false);
        const subtitleIndices = [...new Set([...embeddedSubtitleIndices, ...externalSubtitles.map(e => e.index)])].sort((a, b) => a - b);
        playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod, activeEncoding: true, started: false, position, paused: false };
        return {
          id: playback.id, mediaSourceId: playback.sourceId, url: url.href,
          contentType, extension,
          hasAudio: audioStreams.length > 0, audioIndices, subtitleIndices,
          audioIndex: requestedAudio ?? audioIndex, audioTracks, externalSubtitles,
          playMethod: playback.playMethod, isHls,
          qualities, selectedQualityId,
        };
      });
    },
    /** @param {string} id @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    async update(id, event, position, paused, tracks) {
      if (!playback || playback.id !== id) return;
      playback.position = position; playback.paused = paused;
      if (tracks) playback.tracks = tracks;
      if (event === 'stop') { await serialized(() => finish()); return; }
      if (event === 'start') playback.started = true;
      if (playback.started) await report(playback, event);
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
 * Plugin-specific switches (externalProxy, danmuProbe) default strictly to false and live in scoped storage.
 * @param {Record<string, string | number | boolean | undefined>} values
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext} context
 */
export async function connectSource(values, context) {
  return openSource(values, context);
}

/** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourcePlugin['beginDeviceSignIn']>} */
export async function beginDeviceSignIn(values, context) {
  const root = serverRoot(String(values.address ?? '').trim());
  const request = createRequest(root, authorizationHeader(context.deviceId), context.fetch ?? fetch);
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
  const serialized = await context.storage.get('session');
  if (!serialized) throw new Error('unauthorized');
  const saved = /** @type {{ address?: unknown, login?: CatalogLogin } | null} */ (JSON.parse(serialized));
  if (typeof saved?.address !== 'string' || !saved.login) throw new Error('response');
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
  const externalProxy = values.externalProxy === true;
  const danmuProbe = values.danmuProbe === true;
  const client = await connectJellyfin({ address, username, password, deviceId: context.deviceId, loginSnapshot, transport: context.fetch });
  if (!restored) {
    try {
      await context.storage.set('externalProxy', String(externalProxy));
      await context.storage.set('danmuProbe', String(danmuProbe));
      await client.persistSession(context.storage);
    } catch (error) {
      await client.signOut().catch(() => undefined);
      throw error;
    }
  }
  const host = (() => { try { return new URL(address).host; } catch { return ''; } })();
  return {
    serverId: client.serverId || address,
    serverName: host ? `Jellyfin (${host})` : 'Jellyfin',
    address,
    userId: client.userId,
    username: client.name,
    playable: true,
    realtime: client.realtime,
    /** @param {string} search @param {number} offset @param {boolean} [resumeOnly] */
    browseMovies: (search, offset, resumeOnly = false) => client.browseMovies(search, offset, resumeOnly),
    /** @param {string} search @param {number} offset */
    browseSeries: (search, offset) => client.browseSeries(search, offset),
    /** @param {string} seriesId */
    seriesSeasons: seriesId => client.seriesSeasons(seriesId),
    /** @param {string} seriesId @param {string} [seasonId] */
    seasonEpisodes: (seriesId, seasonId) => client.seasonEpisodes(seriesId, seasonId),
    /** @param {number} offset */
    nextUp: offset => client.nextUp(offset),
    /** @param {string} itemId @param {string} [selectedVersionId] */
    details: (itemId, selectedVersionId) => client.details(itemId, selectedVersionId),
    setFavorite: client.setFavorite,
    approveDeviceSignIn: client.approveDeviceSignIn,
    browsePhotos: client.browsePhotos,
    /** @param {string} itemId @param {number} position @param {readonly string[]} supported @param {boolean} [useDecoder] @param {import('../../plugin-sdk/src/index.ts').SourcePrepareOptions} [options] */
    prepare: (itemId, position, supported, useDecoder, options) => client.prepare(itemId, position, [...supported], useDecoder, options),
    /** @param {string} sessionId @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    update: (sessionId, event, position, paused, tracks) => client.update(sessionId, event, position, paused, tracks),
    signOut: () => client.signOut(),
  };
}
