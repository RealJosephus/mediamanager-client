// @ts-check
// Portable single-file Emby 4.8-4.11 source plugin adhering to strict official single-server stealth.

const pageSize = 40;
const hlsMime = 'application/vnd.apple.mpegurl';
const directFormats = [
  { container: 'mp4,m4v,mov', codec: 'h264', mime: 'video/mp4; codecs="avc1.42E01E"', audio: 'aac', audioMime: 'audio/mp4; codecs="mp4a.40.2"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
];
export const playbackTypes = [...new Set([...directFormats.flatMap(format => [format.mime, format.audioMime]), hlsMime])];
const transcodingProfiles = [{
  Type: 'Video', Context: 'Streaming', Protocol: 'hls', Container: 'mp4',
  VideoCodec: 'h264', AudioCodec: 'aac', SegmentLength: 3, MinSegments: 1,
}];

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
    if (trimmed.startsWith('/emby/')) resolved = new URL(trimmed, originRoot);
    else if (trimmed.startsWith('/') && !trimmed.startsWith('//')) resolved = new URL(trimmed.replace(/^\/+/, ''), root);
    else resolved = new URL(trimmed, root);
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

/**
 * Connect to an official Emby server using standard Emby Web headers and /emby/ routes.
 * @param {{ address: string, username: string, password: string, deviceId: string, clientVersion?: string, deviceName?: string }} input
 */
export async function connectEmby({ address, username, password, deviceId, clientVersion = '4.8.10.0', deviceName = 'Web browser' }) {
  const root = embyRoot(address);
  const authHeader = 'MediaBrowser Client="Emby Web", Device="' + encodeURIComponent(deviceName) +
    '", DeviceId="' + encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(clientVersion) + '"';
  let token = '';

  /** @param {string} path @param {RequestInit} [options] */
  async function request(path, options) {
    const headers = new Headers({
      'X-Emby-Authorization': token ? authHeader + ', Token="' + token + '"' : authHeader,
    });
    if (token) headers.set('X-Emby-Token', token);
    if (options?.body) headers.set('Content-Type', 'application/json');
    const response = await fetch(new URL(path, root), {
      ...options, headers, credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request');
    return response;
  }

  const login = await (await request('Users/AuthenticateByName', {
    method: 'POST', body: JSON.stringify({ Username: username, Pw: password }),
  })).json();
  if (typeof login.AccessToken !== 'string' || !/^[\w.-]+$/.test(login.AccessToken) ||
      typeof login.User?.Id !== 'string' || !login.User.Id.trim()) throw new Error('response');
  token = login.AccessToken;
  const userId = String(login.User.Id);
  const serverId = typeof login.ServerId === 'string' ? login.ServerId : '';
  const itemsPath = 'Users/' + encodeURIComponent(userId) + '/Items';

  /** @type {{ id: string, itemId: string, sourceId: string, playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode', activeEncoding: boolean, started: boolean, position: number, paused: boolean, tracks?: { audio?: number, subtitle?: number } } | undefined} */
  let playback;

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
    await Promise.all(tasks);
  }

  /** @param {Record<string, unknown>} item */
  function mapEntry(item) {
    if (!item || typeof item.Id !== 'string' || !item.Id.trim() || typeof item.Name !== 'string') throw new Error('response');
    const userData = /** @type {Record<string, unknown> | undefined} */ (item.UserData);
    return {
      id: item.Id,
      type: item.Type === 'Series' ? 'series' : item.Type === 'Episode' ? 'episode' : 'movie',
      title: item.Name,
      year: Number.isInteger(item.ProductionYear) ? /** @type {number} */ (item.ProductionYear) : undefined,
      premiereDate: typeof item.PremiereDate === 'string' ? item.PremiereDate : undefined,
      overview: typeof item.Overview === 'string' ? item.Overview : '',
      duration: seconds(item.RunTimeTicks),
      position: seconds(userData?.PlaybackPositionTicks),
      providerIds: extractProviderIds(/** @type {Record<string, unknown> | undefined} */ (item.ProviderIds)),
    };
  }

  return {
    serverId,
    userId,
    name: typeof login.User.Name === 'string' ? login.User.Name : username,
    /** @param {'Movie' | 'Series'} itemType @param {string} search @param {number} offset */
    async browse(itemType, search, offset) {
      const query = new URLSearchParams({
        IncludeItemTypes: itemType, Recursive: 'true', Fields: 'ProviderIds,PremiereDate,Overview',
        EnableUserData: 'true', EnableImages: 'false', EnableTotalRecordCount: 'true',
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
        IncludeItemTypes: 'Movie', Fields: 'ProviderIds,PremiereDate,Overview',
        EnableUserData: 'true', EnableImages: 'false', EnableTotalRecordCount: 'true',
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
      if (!seriesId.trim()) throw new Error('response');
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
      if (!seriesId.trim()) throw new Error('response');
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
    /** @param {string} itemId @param {string} [selectedVersionId] */
    async details(itemId, selectedVersionId) {
      if (!itemId.trim()) throw new Error('response');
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
      return {
        id: mapped.id,
        type: /** @type {'movie' | 'episode'} */ (mapped.type === 'episode' ? 'episode' : 'movie'),
        title: mapped.title, year: mapped.year, overview: mapped.overview,
        duration: active.duration, position: active.position,
        seriesId: typeof item.SeriesId === 'string' ? item.SeriesId : undefined,
        seriesName: typeof item.SeriesName === 'string' ? item.SeriesName : undefined,
        seasonNumber: Number.isInteger(item.ParentIndexNumber) ? /** @type {number} */ (item.ParentIndexNumber) : undefined,
        episodeNumber: Number.isInteger(item.IndexNumber) ? /** @type {number} */ (item.IndexNumber) : undefined,
        episodeNumberEnd: Number.isInteger(item.IndexNumberEnd) ? /** @type {number} */ (item.IndexNumberEnd) : undefined,
        versionId: active.id, chapters: active.chapters, versions,
      };
    },
    /** @param {string} itemId @param {number} position @param {string[]} supported @param {boolean} [useDecoder] @param {{ mediaSourceId?: string, maxBitrate?: number, audioStreamIndex?: number }} [options] */
    async prepare(itemId, position, supported, useDecoder = false, options = {}) {
      if (!itemId.trim()) throw new Error('response');
      await finish();
      const formats = directFormats.filter(format => supported.includes(format.mime));
      const DirectPlayProfiles = formats.map(format => ({
        Type: 'Video', Container: format.container, VideoCodec: format.codec,
        AudioCodec: supported.includes(format.audioMime) ? format.audio : 'none',
      }));
      const maxBitrate = typeof options?.maxBitrate === 'number' && options.maxBitrate > 0 ? options.maxBitrate : 2147483647;
      const allowDirectPlay = options?.maxBitrate === undefined;
      const canPlayHls = supported.includes(hlsMime) || useDecoder;
      const result = await (await request('Items/' + encodeURIComponent(itemId) + '/PlaybackInfo', {
        method: 'POST',
        body: JSON.stringify({
          UserId: userId, MediaSourceId: options?.mediaSourceId, StartTimeTicks: ticks(position),
          AudioStreamIndex: typeof options?.audioStreamIndex === 'number' ? options.audioStreamIndex : undefined,
          MaxStreamingBitrate: maxBitrate, EnableDirectPlay: allowDirectPlay,
          EnableDirectStream: canPlayHls, EnableTranscoding: canPlayHls,
          DeviceProfile: {
            MaxStreamingBitrate: maxBitrate, DirectPlayProfiles,
            TranscodingProfiles: canPlayHls ? transcodingProfiles : [],
          },
        }),
      })).json();
      const requestedId = options?.mediaSourceId;
      const source = Array.isArray(result.MediaSources)
        ? (requestedId ? result.MediaSources.find(/** @param {{ Id?: string }} c */ c => c?.Id === requestedId) : result.MediaSources[0])
        : undefined;
      if (!source || typeof source.Id !== 'string' || typeof result.PlaySessionId !== 'string' || !result.PlaySessionId.trim()) {
        throw new Error('unsupported');
      }
      const streams = Array.isArray(source.MediaStreams) ? source.MediaStreams : [];
      const audioStreams = streams.filter(/** @param {{ Type?: string }} s */ s => s?.Type === 'Audio');
      const audioIndices = audioStreams.filter(/** @param {{ IsExternal?: boolean, Index?: unknown }} s */ s => !s.IsExternal && typeof s.Index === 'number')
        .map(/** @param {{ Index: number }} s */ s => s.Index).sort((/** @type {number} */ a, /** @type {number} */ b) => a - b);
      const audioTracks = audioStreams.filter(/** @param {{ IsExternal?: boolean, Index?: unknown }} s */ s => !s.IsExternal && typeof s.Index === 'number')
        .map(/** @param {{ Index: number, Title?: string, Language?: string }} s */ s => ({
          index: s.Index, title: typeof s.Title === 'string' ? s.Title : undefined, language: typeof s.Language === 'string' ? s.Language : undefined,
        })).sort((/** @type {{ index: number }} */ a, /** @type {{ index: number }} */ b) => a.index - b.index);
      const containers = String(source.Container ?? '').toLowerCase().split(',').map(c => c.trim());
      const videoStream = streams.find(/** @param {{ Type?: string }} s */ s => s?.Type === 'Video');
      const videoCodec = String(videoStream?.Codec ?? '').toLowerCase();
      const matchedFormat = formats.find(f => f.codec === videoCodec && f.container.split(',').some(c => containers.includes(c)));
      if (allowDirectPlay && source.SupportsDirectPlay) {
        playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod: 'DirectPlay', activeEncoding: false, started: false, position, paused: false };
        const url = new URL('Videos/' + encodeURIComponent(itemId) + '/stream', root);
        url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId, PlaySessionId: playback.id, 'X-Emby-Token': token }).toString();
        return {
          id: playback.id, url: url.href,
          contentType: matchedFormat?.codec === 'h264' ? 'video/mp4' : matchedFormat?.mime,
          extension: undefined,
          hasAudio: audioStreams.length > 0, audioIndices, subtitleIndices: [],
          audioIndex: audioIndices[0], audioTracks, externalSubtitles: [],
          playMethod: playback.playMethod, isHls: false,
          qualities: [{ id: 'original', label: '', original: true }], selectedQualityId: 'original',
        };
      }
      if (!source.SupportsTranscoding || typeof source.TranscodingUrl !== 'string') throw new Error('unsupported');
      const url = resolveEmbyUrl(source.TranscodingUrl, root);
      const isHls = /\.m3u8$/i.test(url.pathname) || source.TranscodingSubProtocol === 'hls';
      playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod: 'Transcode', activeEncoding: true, started: false, position, paused: false };
      return {
        id: playback.id, url: url.href,
        contentType: isHls && supported.includes(hlsMime) ? hlsMime : undefined,
        extension: isHls ? 'm3u8' : undefined,
        hasAudio: audioStreams.length > 0, audioIndices, subtitleIndices: [],
        audioIndex: options?.audioStreamIndex ?? audioIndices[0], audioTracks, externalSubtitles: [],
        playMethod: playback.playMethod, isHls,
        qualities: [{ id: 'auto', label: '', original: false, auto: true }], selectedQualityId: 'auto',
      };
    },
    /** @param {string} id @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    async update(id, event, position, paused, tracks) {
      if (!playback || playback.id !== id) return;
      playback.position = position; playback.paused = paused;
      if (tracks) playback.tracks = tracks;
      if (event === 'stop') { await finish(); return; }
      if (event === 'start') playback.started = true;
      if (playback.started) await report(playback, event);
    },
    async signOut() {
      if (!token) return;
      await finish();
      try { await request('Sessions/Logout', { method: 'POST' }); }
      catch (reason) { if (!(reason instanceof Error && reason.message === 'unauthorized')) throw reason; }
      token = '';
    },
  };
}

/**
 * Uniform plugin entry matching the protocol-neutral SourcePlugin contract.
 * @param {Record<string, string | number | boolean | undefined>} values
 * @param {{ deviceId: string, appVersion: string, locale: string, storage: { get(k: string): Promise<string | null>, set(k: string, v: string): Promise<void> } }} context
 */
export async function connectSource(values, context) {
  const address = String(values.address ?? '').trim();
  const username = String(values.username ?? '');
  const password = String(values.password ?? '');
  const externalProxy = values.externalProxy === true;
  const client = await connectEmby({ address, username, password, deviceId: context.deviceId });
  await context.storage.set('externalProxy', String(externalProxy));
  const host = (() => { try { return new URL(address).host; } catch { return ''; } })();
  return {
    serverId: client.serverId || address,
    serverName: host ? `Emby (${host})` : 'Emby',
    address,
    userId: client.userId,
    username: client.name,
    playable: true,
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
    /** @param {string} itemId @param {number} position @param {readonly string[]} supported @param {boolean} [useDecoder] @param {{ mediaSourceId?: string, maxBitrate?: number, audioStreamIndex?: number }} [options] */
    prepare: (itemId, position, supported, useDecoder, options) => client.prepare(itemId, position, [...supported], useDecoder, options),
    /** @param {string} sessionId @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {{ audio?: number, subtitle?: number }} [tracks] */
    update: (sessionId, event, position, paused, tracks) => client.update(sessionId, event, position, paused, tracks),
    signOut: () => client.signOut(),
  };
}
