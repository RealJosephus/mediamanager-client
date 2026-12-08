// @ts-check

const pageSize = 40;
const guid = /^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i;
const directFormats = [
  { container: 'mp4,m4v,mov', codec: 'h264', mime: 'video/mp4; codecs="avc1.42E01E"', audio: 'aac', audioMime: 'audio/mp4; codecs="mp4a.40.2"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'opus', audioMime: 'audio/webm; codecs="opus"' },
  { container: 'webm', codec: 'vp8', mime: 'video/webm; codecs="vp8"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
  { container: 'webm', codec: 'vp9', mime: 'video/webm; codecs="vp9"', audio: 'vorbis', audioMime: 'audio/webm; codecs="vorbis"' },
];
export const playbackTypes = [...new Set(directFormats.flatMap(format => [format.mime, format.audioMime]))];
// The bundled demuxers and decoders can play these original files without a server-side conversion.
const decoderProfiles = [
  { extension: 'mkv', Container: 'mkv,matroska,webm' }, { extension: 'mp4', Container: 'mp4,m4v,mov' },
].map(profile => ({ ...profile, Type: 'Video', VideoCodec: 'h264,hevc,vp8,vp9,av1,mpeg4,mpeg2video',
  AudioCodec: 'aac,ac3,eac3,dts,truehd,alac,flac,mp3,opus,vorbis,pcm_s16le,pcm_s24le,pcm_f32le' }));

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
  return left.replaceAll('-', '').toLowerCase() === right.replaceAll('-', '').toLowerCase();
}

/**
 * @typedef {{ Id?: string, Name?: string, RunTimeTicks?: number | string, Container?: string, Bitrate?: number }} MediaSourceDto
 * @typedef {{ Id?: string, Name?: string, Type?: string, ProductionYear?: number,
 *   Overview?: string, RunTimeTicks?: number | string, Chapters?: unknown,
 *   MediaSources?: MediaSourceDto[], UserData?: { PlaybackPositionTicks?: number | string } }} MovieDto
 * @typedef {{ id: string, name: string, duration: number, position: number,
 *   chapters: { start: number, title: string }[], container?: string, bitrate?: number }} MediaVersion
 * @param {MovieDto} item
 */
function movie(item) {
  if (!item || !guid.test(item.Id ?? '') || typeof item.Name !== 'string' || item.Type !== 'Movie') {
    throw new Error('response');
  }
  return {
    id: String(item.Id), title: item.Name, year: Number.isInteger(item.ProductionYear) ? item.ProductionYear : undefined,
    overview: typeof item.Overview === 'string' ? item.Overview : '',
    duration: seconds(item.RunTimeTicks), position: seconds(item.UserData?.PlaybackPositionTicks),
  };
}

/**
 * A signed-in source owns one server, one user's token and the reverse proxy base path.
 * @param {{ address: string, username: string, password: string, deviceId: string, version: string }} input
 */
export async function connectCatalog({ address, username, password, deviceId, version }) {
  const root = serverRoot(address);
  const client = 'MediaBrowser Client="MediaManager Web", Device="Web browser", DeviceId="' +
    encodeURIComponent(deviceId) + '", Version="' + encodeURIComponent(version) + '"';
  let token = '';
  /** @param {string} path @param {RequestInit} [options] */
  async function request(path, options) {
    const headers = new Headers({ Authorization: token ? client + ', Token="' + token + '"' : client });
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
      typeof login.User?.Id !== 'string' || !guid.test(login.User.Id)) throw new Error('response');
  token = login.AccessToken;
  const items = 'Users/' + login.User.Id + '/Items';
  /** @typedef {{ audio?: number, subtitle?: number }} TrackSelection */
  /** @type {{ id: string, itemId: string, sourceId: string, started: boolean, position: number, paused: boolean, tracks?: TrackSelection } | undefined} */
  let playback;
  /** @param {'start' | 'progress' | 'stop'} event */
  async function report(event) {
    if (!playback) return;
    const suffix = { start: '', progress: '/Progress', stop: '/Stopped' }[event];
    await request('Sessions/Playing' + suffix, { method: 'POST', keepalive: event === 'stop', body: JSON.stringify({
      ItemId: playback.itemId, MediaSourceId: playback.sourceId, PlaySessionId: playback.id,
      PositionTicks: ticks(playback.position), IsPaused: playback.paused, PlayMethod: 'DirectPlay', CanSeek: true,
      AudioStreamIndex: playback.tracks?.audio, SubtitleStreamIndex: playback.tracks?.subtitle,
    }) });
  }
  async function finish() {
    if (playback?.started) await report('stop');
    playback = undefined;
  }
  return {
    name: typeof login.User.Name === 'string' ? login.User.Name : username,
    /** @param {string} search @param {number} offset @param {boolean} [resumeOnly] */
    async browse(search, offset, resumeOnly = false) {
      const query = new URLSearchParams({
        IncludeItemTypes: 'Movie', EnableUserData: 'true', EnableImages: 'false', EnableTotalRecordCount: 'true',
        StartIndex: String(offset), Limit: String(pageSize),
      });
      if (!resumeOnly) {
        query.set('Recursive', 'true');
        query.set('SortBy', 'PremiereDate,SortName');
        query.set('SortOrder', 'Descending,Ascending');
        if (search.trim()) query.set('SearchTerm', search.trim());
      }
      const result = await (await request(items + (resumeOnly ? '/Resume?' : '?') + query)).json();
      if (!Array.isArray(result.Items) || !Number.isSafeInteger(result.TotalRecordCount) || result.TotalRecordCount < 0) {
        throw new Error('response');
      }
      const entries = /** @type {MovieDto[]} */ (result.Items).map(movie);
      const next = offset + entries.length;
      return { entries, next: entries.length && next < result.TotalRecordCount ? next : null };
    },
    /** @param {string} id @param {string} [selectedVersionId] */
    async details(id, selectedVersionId) {
      if (!guid.test(id)) throw new Error('response');
      /** @type {MovieDto} */
      const item = await (await request(items + '/' + id)).json();
      const detail = movie(item);
      const baseChapters = movieChapters(item.Chapters, detail.duration);
      /** @type {MediaSourceDto[]} */
      const rawSources = [];
      for (const candidate of Array.isArray(item.MediaSources) ? item.MediaSources : []) {
        if (typeof candidate?.Id !== 'string' || !guid.test(candidate.Id)) continue;
        if (rawSources.some(existing => sameId(String(existing.Id), String(candidate.Id)))) continue;
        rawSources.push(candidate);
      }
      const fallbackVersion = { id: detail.id, name: detail.title, duration: detail.duration, position: detail.position, chapters: baseChapters };
      /** @type {MediaVersion[]} */
      const versions = rawSources.length ? await Promise.all(rawSources.map(async source => {
        const sourceId = String(source.Id);
        const name = typeof source.Name === 'string' && source.Name.trim() ? source.Name.trim() : detail.title;
        const container = typeof source.Container === 'string' && source.Container.trim() ? source.Container.trim() : undefined;
        const bitrate = typeof source.Bitrate === 'number' && Number.isFinite(source.Bitrate) && source.Bitrate > 0 ? source.Bitrate : undefined;
        let duration = seconds(source.RunTimeTicks) || detail.duration;
        if (sameId(sourceId, detail.id)) {
          return { id: sourceId, name, duration, position: detail.position, chapters: baseChapters, container, bitrate };
        }
        let position = 0, chapters = /** @type {{ start: number, title: string }[]} */ ([]);
        if (rawSources.length > 1) {
          try {
            /** @type {MovieDto} */
            const versionItem = await (await request(items + '/' + sourceId)).json();
            const versionDuration = seconds(versionItem?.RunTimeTicks);
            if (versionDuration > 0) duration = versionDuration;
            position = seconds(versionItem?.UserData?.PlaybackPositionTicks);
            chapters = movieChapters(versionItem?.Chapters, duration);
          } catch (reason) {
            if (reason instanceof Error && reason.message === 'unauthorized') throw reason;
          }
        }
        return { id: sourceId, name, duration, position, chapters, container, bitrate };
      })) : [fallbackVersion];
      const active = (selectedVersionId ? versions.find(entry => sameId(entry.id, selectedVersionId)) : undefined) ?? versions[0] ?? fallbackVersion;
      return { ...detail, versionId: active.id, duration: active.duration, position: active.position, chapters: active.chapters, versions };
    },
    /** @param {string} itemId @param {number} position @param {string[]} supported @param {boolean} [useDecoder] @param {{ mediaSourceId?: string }} [options] */
    async prepare(itemId, position, supported, useDecoder = false, options = {}) {
      const requestedSourceId = typeof options?.mediaSourceId === 'string' ? options.mediaSourceId : itemId;
      if (!guid.test(itemId) || !guid.test(requestedSourceId)) throw new Error('response');
      await finish();
      const formats = directFormats.filter(format => supported.includes(format.mime));
      const DirectPlayProfiles = formats.map(format => ({
        Type: 'Video', Container: format.container, VideoCodec: format.codec,
        // An empty audio codec list is a wildcard in the server profile.
        AudioCodec: supported.includes(format.audioMime) ? format.audio : 'none',
      }));
      if (useDecoder) for (const { Type, Container, VideoCodec, AudioCodec } of decoderProfiles) {
        DirectPlayProfiles.push({ Type, Container, VideoCodec, AudioCodec });
      }
      if (!DirectPlayProfiles.length) throw new Error('unsupported');
      const result = await (await request('Items/' + itemId + '/PlaybackInfo', { method: 'POST', body: JSON.stringify({
        UserId: login.User.Id, MediaSourceId: requestedSourceId, StartTimeTicks: ticks(position), SubtitleStreamIndex: -1,
        EnableDirectPlay: true, EnableDirectStream: false, EnableTranscoding: false,
        DeviceProfile: { MaxStreamingBitrate: 2147483647, DirectPlayProfiles },
      }) })).json();
      const source = Array.isArray(result.MediaSources) && result.MediaSources.find(
        /** @param {{Id?: string, SupportsDirectPlay?: boolean}} candidate */ candidate =>
          typeof candidate?.Id === 'string' && sameId(candidate.Id, requestedSourceId) && candidate.SupportsDirectPlay);
      if (!source || source.RequiresOpening || !Array.isArray(source.MediaStreams)) throw new Error('unsupported');
      /** @typedef {{ Type: string, Index?: number, Codec?: string, IsDefault?: boolean, IsExternal?: boolean, IsAttachedPic?: boolean, BitDepth?: number, Profile?: string }} Stream */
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
      const video = streams.find(stream => stream.Type === 'Video' && !stream.IsAttachedPic);
      const audioTracks = streams.filter(stream => stream.Type === 'Audio');
      const audio = audioTracks.find(stream => stream.Index != null && stream.Index === source.DefaultAudioStreamIndex)
        ?? audioTracks.find(stream => stream.IsDefault) ?? audioTracks[0];
      if (audio?.IsExternal) throw new Error('unsupported');
      const videoCodec = video?.Codec?.toLowerCase() ?? '', audioCodec = audio?.Codec?.toLowerCase() ?? '';
      // FFprobe can name several aliases for the same demuxer in the negotiated source.
      const containers = String(source.Container).toLowerCase().split(',').map(name => name.trim());
      const needsAvcDecoder = videoCodec === 'h264' && ((video?.BitDepth ?? 8) > 8 || /high (10|4:2:2|4:4:4)/i.test(video?.Profile ?? ''));
      const format = needsAvcDecoder ? undefined : formats.find(entry => entry.codec === videoCodec &&
        entry.container.split(',').some(name => containers.includes(name)) &&
        (!audio || entry.audio === audioCodec && supported.includes(entry.audioMime)));
      const decoder = useDecoder ? decoderProfiles.find(entry => entry.Container.split(',').some(name => containers.includes(name)) &&
        entry.VideoCodec.split(',').includes(videoCodec) && (!audio || entry.AudioCodec.split(',').includes(audioCodec))) : undefined;
      if (!format && !decoder) throw new Error('unsupported');
      if (typeof result.PlaySessionId !== 'string' || !guid.test(result.PlaySessionId)) throw new Error('response');
      playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, started: false, position, paused: false };
      const url = new URL('Videos/' + itemId + '/stream', root);
      url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId,
        PlaySessionId: playback.id, ApiKey: token }).toString();
      const audioIndices = embeddedIndices('Audio');
      // The capability probe uses a baseline AVC sample. The actual AVC configuration is in the MP4.
      return { id: playback.id, url: url.href, contentType: format?.codec === 'h264' ? 'video/mp4' : format?.mime,
        extension: decoder?.extension, hasAudio: Boolean(audio), audioIndices, subtitleIndices: embeddedIndices('Subtitle'),
        audioIndex: audio?.Index !== undefined && audioIndices.includes(audio.Index) ? audio.Index : undefined };
    },
    /** @param {string} id @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused @param {TrackSelection} [tracks] */
    async update(id, event, position, paused, tracks) {
      if (!playback || playback.id !== id) return;
      playback.position = position; playback.paused = paused;
      if (tracks) playback.tracks = tracks;
      if (event === 'stop') { await finish(); return; }
      if (event === 'start') playback.started = true;
      if (playback.started) await report(event);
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
