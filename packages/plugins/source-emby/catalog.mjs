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

  /** @type {{ id: string, itemId: string, sourceId: string, playMethod: 'DirectPlay' | 'DirectStream' | 'Transcode', activeEncoding: boolean, started: boolean, position: number, paused: boolean } | undefined} */
  let playback;

  /** @param {NonNullable<typeof playback>} session @param {'start' | 'progress' | 'stop'} event */
  async function report(session, event) {
    const suffix = { start: '', progress: '/Progress', stop: '/Stopped' }[event];
    await request('Sessions/Playing' + suffix, {
      method: 'POST', keepalive: event === 'stop',
      body: JSON.stringify({
        ItemId: session.itemId, MediaSourceId: session.sourceId, PlaySessionId: session.id,
        PositionTicks: ticks(session.position), IsPaused: session.paused, PlayMethod: session.playMethod, CanSeek: true,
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
    serverKind: /** @type {const} */ ('emby'),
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
    /** @param {string} itemId @param {number} position @param {string[]} supported @param {boolean} [useDecoder] @param {{ mediaSourceId?: string, maxBitrate?: number }} [options] */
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
      if (allowDirectPlay && source.SupportsDirectPlay) {
        playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod: 'DirectPlay', activeEncoding: false, started: false, position, paused: false };
        const url = new URL('Videos/' + encodeURIComponent(itemId) + '/stream', root);
        url.search = new URLSearchParams({ Static: 'true', MediaSourceId: source.Id, DeviceId: deviceId, PlaySessionId: playback.id, 'X-Emby-Token': token }).toString();
        return { id: playback.id, url: url.href, playMethod: playback.playMethod, isHls: false };
      }
      if (!source.SupportsTranscoding || typeof source.TranscodingUrl !== 'string') throw new Error('unsupported');
      const url = resolveEmbyUrl(source.TranscodingUrl, root);
      playback = { id: result.PlaySessionId, itemId, sourceId: source.Id, playMethod: 'Transcode', activeEncoding: true, started: false, position, paused: false };
      return { id: playback.id, url: url.href, playMethod: playback.playMethod, isHls: /\.m3u8$/i.test(url.pathname) || source.TranscodingSubProtocol === 'hls' };
    },
    /** @param {string} id @param {'start' | 'progress' | 'stop'} event @param {number} position @param {boolean} paused */
    async update(id, event, position, paused) {
      if (!playback || playback.id !== id) return;
      playback.position = position; playback.paused = paused;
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
