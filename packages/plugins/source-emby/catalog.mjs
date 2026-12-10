// @ts-check
// Portable single-file Emby 4.8-4.11 source plugin adhering to strict official single-server stealth.

const pageSize = 40;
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
  VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3, MinSegments: 1,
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

/** @param {string} value */
function isSafePathSegment(value) {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
    && value !== '.' && value !== '..' && !/[/\\?#\s\x00-\x1f\x7f]/.test(value);
}

/** @param {string} address */
function embyRoot(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('address');
  }
  const trimmed = url.href.replace(/\/*$/, '');
  // Standard Emby API endpoints live under /emby/ unless the user already supplied it.
  return /\/emby$/i.test(trimmed) ? trimmed + '/' : trimmed + '/emby/';
}

/** @param {string} target @param {string} root */
function resolveEmbyUrl(target, root) {
  const trimmed = target.trim();
  if (!trimmed) throw new Error('response');
  const base = new URL(root);
  const originRoot = base.origin + '/';
  let resolved;
  try {
    if (trimmed.startsWith('//')) throw new Error('response');
    if (trimmed.startsWith('/')) {
      if (trimmed.startsWith(base.pathname)) {
        resolved = new URL(trimmed, originRoot);
      } else if (/^\/emby\//i.test(trimmed)) {
        // Under a reverse-proxy prefix (e.g. /proxy/emby/), rebase server-emitted /emby/... paths cleanly under root.
        resolved = new URL(trimmed.replace(/^\/emby\//i, ''), root);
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

/** @typedef {{ AccessToken: string, User: { Id: string, Name?: string }, ServerId?: string }} CatalogLogin */

const markers = /** @type {const} */ ({
  IntroStart: { kind: 'intro', end: 'IntroEnd' },
  CreditsStart: { kind: 'outro', end: 'CreditsEnd' },
  CommercialsStart: { kind: 'commercial', end: 'CommercialsEnd' },
});

/** @param {unknown} entries @param {number} duration @returns {import('../../plugin-sdk/src/index.ts').SourceMediaSegment[]} */
function readMarkers(entries, duration) {
  if (!Array.isArray(entries)) return [];
  const chapters = entries.flatMap(chapter => {
    const ticks = Number(chapter?.StartPositionTicks);
    return chapter?.StartPositionTicks != null && Number.isSafeInteger(ticks) && ticks >= 0
      ? [{ time: seconds(ticks), type: typeof chapter.MarkerType === 'string' ? chapter.MarkerType : '' }] : [];
  }).sort((a, b) => a.time - b.time);
  return chapters.flatMap((chapter, index) => {
    const rule = markers[/** @type {keyof typeof markers} */ (chapter.type)];
    if (!rule?.kind) return [];
    let end;
    for (let next = index + 1; next < chapters.length; next++) {
      const marker = chapters[next];
      if (!marker) break;
      if (marker.type === chapter.type) break;
      if (marker.type === rule.end && marker.time > chapter.time) { end = marker.time; break; }
    }
    end ??= chapters[index + 1]?.time ?? duration;
    if (duration > 0) end = Math.min(end, duration);
    return end > chapter.time ? [{ kind: rule.kind, start: chapter.time, end }] : [];
  });
}

/**
 * @param {unknown} data @param {string} itemId @param {string} version
 * @param {string} root @param {string} token
 * @returns {import('../../plugin-sdk/src/index.ts').SourceTimelinePreview | undefined}
 */
function readThumbnails(data, itemId, version, root, token) {
  const set = /** @type {{ AspectRatio?: number, Thumbnails?: { PositionTicks?: number, ImageTag?: string }[] }} */ (data);
  if (!Array.isArray(set?.Thumbnails)) return;
  const images = new Map();
  for (const thumbnail of set.Thumbnails) {
    const ticks = Number(thumbnail?.PositionTicks), tag = thumbnail?.ImageTag;
    if (thumbnail?.PositionTicks == null || !Number.isSafeInteger(ticks) || ticks < 0 || typeof tag !== 'string' || !tag) continue;
    const url = new URL('Items/' + encodeURIComponent(itemId) + '/Images/Thumbnail', root);
    url.search = new URLSearchParams({ MaxWidth: '320', Tag: tag, PositionTicks: String(ticks), MediaSourceId: version, ApiKey: token }).toString();
    images.set(ticks, { time: seconds(ticks), url: url.href });
  }
  const frames = [...images.values()].sort((a, b) => a.time - b.time);
  const aspectRatio = Number(set.AspectRatio);
  if (frames.length) return { kind: 'images', aspectRatio: Number.isFinite(aspectRatio) && aspectRatio > 0 ? aspectRatio : 16 / 9, frames };
}

/**
 * @param {string} deviceId
 * @param {string} [clientVersion]
 * @param {string} [deviceName]
 */
function authorizationHeader(deviceId, clientVersion = '4.8.10.0', deviceName = 'Web browser') {
  return 'MediaBrowser Client="Emby Web", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(clientVersion) + '"';
}

/**
 * Connect to an official Emby server using standard Emby Web headers and /emby/ routes.
 * @param {{ address: string, username: string, password: string, deviceId: string, loginSnapshot?: CatalogLogin, clientVersion?: string, deviceName?: string, transport?: typeof fetch }} input
 */
export async function connectEmby({ address, username, password, deviceId, clientVersion = '4.8.10.0', deviceName = 'Web browser', loginSnapshot, transport = fetch }) {
  const root = embyRoot(address);
  const authHeader = authorizationHeader(deviceId, clientVersion, deviceName);
  let token = '';

  /** @param {string} path @param {RequestInit} [options] */
  async function request(path, options) {
    const headers = new Headers({
      'X-Emby-Authorization': token ? authHeader + ', Token="' + token + '"' : authHeader,
    });
    if (token) headers.set('X-Emby-Token', token);
    if (options?.body) headers.set('Content-Type', 'application/json');
    let response;
    try {
      response = await transport(new URL(path, root), {
        ...options, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(20000),
      });
    } catch {
      throw new Error('request');
    }
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request');
    return response;
  }

  /** @type {CatalogLogin} */
  const login = loginSnapshot ?? await (await request('Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: username, Pw: password }),
  })).json();
  if (typeof login.AccessToken !== 'string' || !/^[\w.-]+$/.test(login.AccessToken) ||
      typeof login.User?.Id !== 'string' || !isSafePathSegment(login.User.Id)) throw new Error('response');
  token = login.AccessToken;
  const socketUrl = new URL('../embywebsocket', root);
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
      const query = new URLSearchParams({ DeviceId: deviceId, PlaySessionId: current.id });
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
    if (!item || typeof item.Id !== 'string' || !isSafePathSegment(item.Id) || typeof item.Name !== 'string') throw new Error('response');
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
      if (!isSafePathSegment(seriesId)) throw new Error('response');
      const query = new URLSearchParams({ UserId: userId, EnableUserData: 'true', EnableImages: 'false' });
      const [item, result] = await Promise.all([
        request(itemsPath + '/' + encodeURIComponent(seriesId)).then(r => r.json()),
        request('Shows/' + encodeURIComponent(seriesId) + '/Seasons?' + query).then(r => r.json()),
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
      if (!isSafePathSegment(seriesId) || (seasonId !== undefined && !isSafePathSegment(seasonId))) throw new Error('response');
      const query = new URLSearchParams({ UserId: userId, Fields: 'Overview', EnableUserData: 'true', EnableImages: 'false' });
      if (seasonId) query.set('SeasonId', seasonId);
      const result = await (await request('Shows/' + encodeURIComponent(seriesId) + '/Episodes?' + query)).json();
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
      if (albumId && !isSafePathSegment(albumId)) throw new Error('response');
      const query = new URLSearchParams({ IncludeItemTypes: 'Photo,PhotoAlbum', Recursive: String(!albumId),
        Fields: 'DateCreated', EnableUserData: 'false', EnableImages: 'true', EnableImageTypes: 'Primary',
        EnableTotalRecordCount: 'true', SortBy: 'SortName', StartIndex: String(offset), Limit: String(pageSize) });
      if (albumId) query.set('ParentId', albumId);
      if (search) query.set('SearchTerm', search);
      const data = await (await request(itemsPath + '?' + query)).json();
      if (!Array.isArray(data.Items) || !Number.isSafeInteger(data.TotalRecordCount)) throw new Error('response');
      const entries = [];
      for (const item of data.Items) {
        if (typeof item?.Name !== 'string' || typeof item.Id !== 'string' || !isSafePathSegment(item.Id)) continue;
        /** @param {number} size */
        const image = size => {
          const url = new URL('Items/' + encodeURIComponent(item.Id) + '/Images/Primary', root);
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
      if (!isSafePathSegment(itemId)) throw new Error('response');
      await request('Users/' + encodeURIComponent(userId) + '/FavoriteItems/' + encodeURIComponent(itemId),
        { method: favorite ? 'POST' : 'DELETE' });
    },
    /** @param {string} itemId @param {string} [selectedVersionId] */
    async details(itemId, selectedVersionId) {
      if (!isSafePathSegment(itemId)) throw new Error('response');
      const item = await (await request(itemsPath + '/' + encodeURIComponent(itemId))).json();
      const mapped = mapEntry(item);
      const baseChapters = extractChapters(item.Chapters, mapped.duration);
      const rawSources = Array.isArray(item.MediaSources) ? item.MediaSources.filter(/** @param {{ Id?: string }} s */ s => typeof s?.Id === 'string' && s.Id.trim()) : [];
      const fallback = { id: mapped.id, name: mapped.title, duration: mapped.duration, position: mapped.position, chapters: baseChapters };
      const versions = rawSources.length ? rawSources.map(/** @param {Record<string, unknown>} s */ s => ({
        id: String(s.Id),
        name: typeof s.Name === 'string' && s.Name.trim() ? s.Name.trim() : mapped.title,
        duration: seconds(s.RunTimeTicks) || mapped.duration,
        position: String(s.Id) === mapped.id ? mapped.position : 0,
        chapters: String(s.Id) === mapped.id ? baseChapters : [],
        container: typeof s.Container === 'string' ? s.Container : undefined,
        bitrate: typeof s.Bitrate === 'number' && s.Bitrate > 0 ? s.Bitrate : undefined,
      })) : [fallback];
      const active = (selectedVersionId ? versions.find(/** @param {{ id: string }} v */ v => v.id === selectedVersionId) : undefined) ?? versions[0] ?? fallback;
      const activeSource = rawSources.find(/** @param {{ Id: string }} source */ source => source.Id === active.id);
      let activeItem = active.id === mapped.id ? item : undefined;
      if (!activeItem && !Array.isArray(activeSource?.Chapters) && isSafePathSegment(active.id)) {
        try { activeItem = await (await request(itemsPath + '/' + encodeURIComponent(active.id))).json(); }
        catch (reason) { if (reason instanceof Error && reason.message === 'unauthorized') throw reason; }
      }
      const segments = readMarkers(activeSource?.Chapters ?? activeItem?.Chapters, active.duration);
      let timelinePreview;
      if (activeSource?.HasThumbnailSet === true || activeItem?.HasThumbnailSet === true) {
        try {
          const query = new URLSearchParams({ MediaSourceId: active.id, Width: '320' });
          const result = await (await request('Items/' + encodeURIComponent(mapped.id) + '/ThumbnailSet?' + query)).json();
          timelinePreview = readThumbnails(result, mapped.id, active.id, root, token);
        } catch (reason) { if (reason instanceof Error && reason.message === 'unauthorized') throw reason; }
      }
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
        if (!isSafePathSegment(itemId)) throw new Error('response');
        if (options?.mediaSourceId !== undefined && !isSafePathSegment(options.mediaSourceId)) throw new Error('response');
        const requestedBitrate = typeof options?.maxBitrate === 'number' && Number.isSafeInteger(options.maxBitrate) && options.maxBitrate > 0
          ? options.maxBitrate : undefined;
        const requestedAudio = typeof options?.audioStreamIndex === 'number' && Number.isSafeInteger(options.audioStreamIndex) && options.audioStreamIndex >= 0
          ? options.audioStreamIndex : undefined;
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
            UserId: userId, MediaSourceId: options?.mediaSourceId, StartTimeTicks: ticks(position),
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
        const requestedId = options?.mediaSourceId;
        const source = Array.isArray(result.MediaSources)
          ? (requestedId ? result.MediaSources.find(/** @param {{ Id?: string }} c */ c => c?.Id === requestedId) : result.MediaSources[0])
          : undefined;
        if (!source || source.RequiresOpening || typeof source.Id !== 'string' || typeof result.PlaySessionId !== 'string' || !result.PlaySessionId.trim()) {
          throw new Error('unsupported');
        }
        /** @typedef {{ Type?: string, Index?: number, Codec?: string, Title?: string, DisplayTitle?: string, Language?: string, IsDefault?: boolean, IsForced?: boolean, IsExternal?: boolean, IsAttachedPic?: boolean, BitDepth?: number, Profile?: string, DeliveryMethod?: string, DeliveryUrl?: string }} EmbyStream */
        const streams = /** @type {EmbyStream[]} */ (Array.isArray(source.MediaStreams) ? source.MediaStreams : []);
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
            try { resolved = resolveEmbyUrl(stream.DeliveryUrl, root); } catch { continue; }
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
          url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId, PlaySessionId: playback.id, 'X-Emby-Token': token }).toString();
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
        const url = resolveEmbyUrl(source.TranscodingUrl, root);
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
 * @param {Record<string, string | number | boolean | undefined>} values
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext} context
 */
export async function connectSource(values, context) {
  return openSource(values, context);
}

/**
 * @param {typeof fetch} transport
 * @param {URL} url
 * @param {RequestInit} options
 */
async function signInRequest(transport, url, options) {
  let response;
  try {
    response = await transport(url, { ...options, credentials: 'omit', redirect: 'error', cache: 'no-store',
      referrerPolicy: 'no-referrer', signal: options.signal ?? AbortSignal.timeout(20000) });
  } catch { throw new Error('request'); }
  if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request');
  return response.json();
}

/** @type {NonNullable<import('../../plugin-sdk/src/index.ts').SourcePlugin['beginDeviceSignIn']>} */
export async function beginDeviceSignIn(values, context) {
  const root = embyRoot(String(values.address ?? '').trim());
  const connect = new URL('https://connect.emby.media/service/');
  const cloudHeaders = { 'X-Application': 'Emby Web/4.8.10.0' };
  const formHeaders = { ...cloudHeaders, 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' };
  const { deviceId } = context;
  const pin = await signInRequest(fetch, new URL('pin', connect), {
    method: 'POST', headers: formHeaders, body: new URLSearchParams({ deviceId }).toString(),
  });
  const code = pin?.Pin;
  if (typeof code !== 'string' || !/^[a-z0-9]{4,12}$/i.test(code) || (pin.DeviceId && pin.DeviceId !== deviceId)) throw new Error('response');
  const credentials = new URLSearchParams({ deviceId, pin: code }).toString();
  return {
    code,
    verificationUrl: 'https://emby.media/pin',
    expiresAtMs: Date.now() + 10 * 60_000,
    pollIntervalMs: 3000,
    async poll(signal) {
      const state = await signInRequest(fetch, new URL('pin?' + credentials, connect), { headers: cloudHeaders, signal });
      if (state?.IsExpired === true) throw new Error('device-sign-in-expired');
      if (state?.IsConfirmed === false) return;
      if (state?.IsConfirmed !== true) throw new Error('response');

      const account = await signInRequest(fetch, new URL('pin/authenticate', connect), {
        method: 'POST', headers: formHeaders, body: credentials, signal,
      });
      if (typeof account?.UserId !== 'string' || !account.UserId || typeof account.AccessToken !== 'string'
        || !/^[\w.-]+$/.test(account.AccessToken)) throw new Error('response');
      const servers = await signInRequest(fetch, new URL('servers?' + new URLSearchParams({ userId: account.UserId }), connect), {
        headers: { ...cloudHeaders, 'X-Connect-UserToken': account.AccessToken }, signal,
      });
      if (!Array.isArray(servers)) throw new Error('response');
      const transport = context.fetch ?? fetch;
      const info = await signInRequest(transport, new URL('System/Info/Public', root), { signal });
      if (typeof info?.Id !== 'string' || !info.Id) throw new Error('response');
      const server = servers.find(entry => entry?.SystemId === info.Id && [entry.Url, entry.LocalAddress].some(address => {
        if (typeof address !== 'string') return false;
        try { return embyRoot(address) === root; } catch { return false; }
      }));
      if (!server || typeof server.AccessKey !== 'string' || !/^[\w.-]+$/.test(server.AccessKey)) throw new Error('forbidden');

      const exchange = new URL('Connect/Exchange', root);
      exchange.search = new URLSearchParams({
        ConnectUserId: account.UserId, 'X-Emby-Client': 'Emby Web', 'X-Emby-Client-Version': '4.8.10.0',
        'X-Emby-Device-Id': deviceId, 'X-Emby-Device-Name': 'Web browser', 'X-Emby-Token': server.AccessKey,
      }).toString();
      const local = await signInRequest(transport, exchange, { signal });
      if (!isSafePathSegment(local?.LocalUserId) || typeof local.AccessToken !== 'string'
        || !/^[\w.-]+$/.test(local.AccessToken)) throw new Error('response');
      const user = await signInRequest(transport, new URL('Users/' + encodeURIComponent(local.LocalUserId), root), {
        headers: { 'X-Emby-Authorization': authorizationHeader(deviceId) + ', Token="' + local.AccessToken + '"',
          'X-Emby-Token': local.AccessToken }, signal,
      });
      if (user?.Id !== local.LocalUserId) throw new Error('response');
      return openSource(values, context, { User: user, AccessToken: local.AccessToken, ServerId: info.Id });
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
  const client = await connectEmby({ address, username, password, deviceId: context.deviceId, loginSnapshot, transport: context.fetch });
  if (!restored) {
    try {
      await context.storage.set('externalProxy', String(externalProxy));
      await client.persistSession(context.storage);
    } catch (error) {
      await client.signOut().catch(() => undefined);
      throw error;
    }
  }
  const host = (() => { try { return new URL(address).host; } catch { return ''; } })();
  return {
    serverId: client.serverId || address,
    serverName: host ? `Emby (${host})` : 'Emby',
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
    browsePhotos: client.browsePhotos,
    /** @param {string} itemId @param {number} position @param {readonly string[]} supported @param {boolean} [useDecoder] @param {import('../../plugin-sdk/src/index.ts').SourcePrepareOptions} [options] */
    prepare: (itemId, position, supported, useDecoder, options) => client.prepare(itemId, position, [...supported], useDecoder, options),
    /** @param {string} sessionId @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    update: (sessionId, event, position, paused, tracks) => client.update(sessionId, event, position, paused, tracks),
    signOut: () => client.signOut(),
  };
}
