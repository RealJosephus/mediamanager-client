// @ts-check
import { label, trackSummaries } from './video-metadata.mjs';

const hls = 'application/vnd.apple.mpegurl';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLiveMedia} LiveMedia */
/** @typedef {Record<string, any>} Row */
/** @param {Row} source @returns {LiveMedia | undefined} */
function inputMedia(source) {
  if (!Array.isArray(source.MediaStreams)) return;
  const streams = source.MediaStreams.filter(row => row && typeof row === 'object' && !row.IsExternal);
  const video = streams.find(row => row.Type === 'Video' && !row.IsAttachedPic);
  const tracks = trackSummaries(source, streams);
  if (!tracks.length && !video) return;
  return { videoCodec: label(video?.Codec),
    width: Number.isSafeInteger(video?.Width) && video.Width > 0 ? video.Width : undefined,
    height: Number.isSafeInteger(video?.Height) && video.Height > 0 ? video.Height : undefined,
    tracks };
}

/** @param {unknown} code */
function checkPlayback(code) {
  if (code === 'RateLimitExceeded' || code === 'PlanLimitExceeded') throw Error('playback-limit');
  if (code === 'NotAllowed') throw Error('forbidden');
  if (code) throw Error('unsupported');
}

/** Live stream handles are opaque and go only into encoded query values.
 * @param {unknown} value @returns {value is string} */
function handle(value) {
  return typeof value === 'string' && !!value.trim() && !/[\x00-\x1f\x7f]/.test(value);
}

/** @param {string} a @param {string} b */
function sameId(a, b) {
  const guid = /^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
  return a === b || guid.test(a) && guid.test(b) && a.replaceAll('-', '').toLowerCase() === b.replaceAll('-', '').toLowerCase();
}

/** @param {Row} source @param {boolean} variant */
function liveRoute(source, variant) {
  const transcode = source.TranscodingUrl || (variant && source.StreamUrl);
  const direct = source.DirectStreamUrl || (source.Protocol === 'Http' && source.Path);
  const path = transcode || direct;
  if (!handle(path)) return;
  const pathname = path.split(/[?#]/, 1)[0] ?? '';
  const protocol = transcode && label(source.TranscodingSubProtocol)?.toLowerCase();
  const isHls = /\.m3u8$/i.test(pathname) || protocol === 'hls';
  const isDash = /\.mpd$/i.test(pathname) || protocol === 'dash';
  const extension = isHls ? 'm3u8' : isDash ? 'mpd' : label(transcode ? source.TranscodingContainer : source.Container)?.toLowerCase();
  return { path, transcode: Boolean(transcode), isHls, extension };
}

/** PlaybackInfo can offer an unopened tuner without advertising an output
 * format. Choose once, before Open. Retrying Open on another candidate could
 * allocate a second lease after an ambiguous response from the first one.
 * @param {unknown} offered @param {string} channel @param {boolean} variant @param {boolean} useDecoder
 * @returns {Row | undefined} */
function chooseTuner(offered, channel, variant, useDecoder) {
  if (!Array.isArray(offered)) return;
  const sources = offered.filter(row => row && typeof row === 'object' && !Array.isArray(row));
  // An upstream server may have auto-opened the requested stream despite
  // AutoOpenLiveStream=false. Use its lease, including the failure close path.
  const opened = sources.find(row => handle(row.LiveStreamId) && row.RequiresClosing !== false);
  if (opened) return opened;
  const usable = sources.filter(row => {
    if (row.RequiresOpening && !row.LiveStreamId) return handle(row.OpenToken);
    if (!handle(row.Id) || row.RequiresClosing && !handle(row.LiveStreamId)) return false;
    const route = liveRoute(row, variant);
    return route?.isHls || useDecoder && route?.extension;
  });
  if (!variant) {
    const own = usable.find(row => typeof row.Id === 'string' && sameId(row.Id, channel)
      && (row.SupportsDirectStream || row.SupportsTranscoding));
    if (own) return own;
  }
  return usable.find(row => row.SupportsDirectStream) ?? usable.find(row => row.SupportsTranscoding)
    ?? usable[0] ?? sources[0];
}

/** Never switch an opened tuner to a different session advertised in its URL.
 * Read query parameters without reserializing the signed path.
 * @param {URL} url @param {string} play @param {string} source @param {string | undefined} live
 * @param {'ApiKey' | 'api_key'} key @param {() => string} token @param {boolean} transcode */
function bindStream(url, play, source, live, key, token, transcode) {
  let authenticated = false, signed = false;
  const seen = new Set();
  for (const [field, value] of url.searchParams) {
    const name = field.toLowerCase();
    if (/^(?:api_?key|x-emby-token)$/.test(name)) authenticated = true;
    else if (/^(?:.*token|auth(?:orization|_key)?|sig(?:n|nature)?|key|policy|expires|key-pair-id|x-amz-.+|x-goog-.+)$/.test(name)) signed = true;
    if (!['playsessionid', 'mediasourceid', 'livestreamid'].includes(name)) continue;
    const expected = name === 'playsessionid' ? play : name === 'mediasourceid' ? source : live;
    if (seen.has(name) || !expected || !sameId(value, expected)) throw Error('response');
    seen.add(name);
  }
  if (signed) return;
  if (!authenticated) url.search += (url.search ? '&' : '') + key + '=' + encodeURIComponent(token());
  if (transcode && !seen.has('playsessionid')) url.search += '&PlaySessionId=' + encodeURIComponent(play);
  if (transcode && !seen.has('mediasourceid')) url.search += '&MediaSourceId=' + encodeURIComponent(source);
  if (live && !seen.has('livestreamid')) url.search += (url.search ? '&' : '') + 'LiveStreamId=' + encodeURIComponent(live);
}

/**
 * @param {{ request(path: string, init?: RequestInit): Promise<Response>, userId: string,
 *   resolveUrl(path: string): URL, token(): string, identifier(value: unknown): string, variant?: boolean, optionalMediaInfo?: boolean }} context
 */
export function liveTuner({ request, userId, resolveUrl, token, identifier, variant = false, optionalMediaInfo = false }) {
  /** Probe an already opened tuner, which may have discovered new tracks after tuning.
   * Modern Emby uses the source supplied by the open response.
   * @param {Row} source */
  function liveInput(source) {
    const liveId = source.LiveStreamId, id = source.Id;
    const initial = inputMedia(source);
    const lifetime = new AbortController();
    /** @type {Promise<LiveMedia | undefined> | undefined} */
    let pending;
    /** @type {LiveMedia | undefined} */
    let saved;
    let expires = 0, snapshot = variant || !handle(liveId);
    async function probe() {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(20000)]);
      const response = await request('LiveStreams/MediaInfo', { method: 'POST', signal,
        body: JSON.stringify({ LiveStreamId: liveId }) }).catch(reason => {
        if (lifetime.signal.aborted) return;
        // Some Jellyfin releases have a media manager method but no HTTP route.
        // Limit this decision to the current tuner and preserve authorization failures.
        if (optionalMediaInfo && reason?.status === 404) { snapshot = true; return; }
        throw reason;
      });
      if (!response) return lifetime.signal.aborted ? undefined : initial;
      const info = await response.json();
      if (signal.aborted) return;
      if (!info || !Array.isArray(info.MediaStreams)
        || info.LiveStreamId != null && (typeof info.LiveStreamId !== 'string' || info.LiveStreamId.toLowerCase() !== liveId.toLowerCase())
        || info.Id != null && (typeof info.Id !== 'string' || !sameId(info.Id, id))) throw Error('response');
      saved = inputMedia(info);
      expires = Date.now() + 600000;
      return saved;
    }
    return {
      async read() {
        if (lifetime.signal.aborted) return;
        if (snapshot) return initial;
        if (Date.now() < expires) return saved;
        pending ??= probe().finally(() => { pending = undefined; });
        return pending;
      },
      dispose() { lifetime.abort(); },
    };
  }
  /** @param {string} liveStreamId */
  async function closeTuner(liveStreamId) {
    await request('LiveStreams/Close?' + new URLSearchParams({ LiveStreamId: liveStreamId }), { method: 'POST', keepalive: true });
  }

  /** @param {string} channelId @param {readonly string[]} supported @param {boolean} useDecoder @param {AbortSignal} [signal] */
  async function tune(channelId, supported, useDecoder, signal) {
    signal?.throwIfAborted();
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
    const query = variant ? '?' + new URLSearchParams({ UserId: userId, IsPlayback: 'true', AutoOpenLiveStream: 'false',
      EnableDirectPlay: 'false', EnableDirectStream: 'true', MaxStreamingBitrate: String(options.MaxStreamingBitrate) }) : '';
    /** @type {Row | undefined} */
    let source;
    try {
      // Both POSTs can return an allocated handle, even with auto-open disabled.
      // Keep the transport timeout and read the reply before acting on cancellation.
      const info = await (await request('Items/' + encodeURIComponent(channelId) + '/PlaybackInfo' + query, {
        method: 'POST', body: JSON.stringify(variant ? { DeviceProfile } : { ...options, AutoOpenLiveStream: false, DeviceProfile }),
      })).json();
      source = chooseTuner(info?.MediaSources, channelId, variant, useDecoder);
      signal?.throwIfAborted();
      checkPlayback(info?.ErrorCode);
      const id = identifier(info?.PlaySessionId);
      if (source?.RequiresOpening && !source.LiveStreamId) {
        const OpenToken = source.OpenToken;
        if (!handle(OpenToken)) throw new Error('response');
        const parameters = variant ? '?' + new URLSearchParams({ UserId: userId, ItemId: channelId,
          PlaySessionId: id, StartTimeTicks: '0', EnableDirectPlay: 'false' }) : '';
        const opened = await (await request('LiveStreams/Open' + parameters, { method: 'POST',
          body: JSON.stringify(variant ? { DeviceProfile, OpenToken } : { ...options, ItemId: channelId, PlaySessionId: id, DeviceProfile, OpenToken }),
        })).json();
        source = opened?.MediaSource;
        signal?.throwIfAborted();
        checkPlayback(opened?.ErrorCode);
      }
      if (!source || (source.RequiresClosing || source.LiveStreamId) && !handle(source.LiveStreamId)) throw Error('response');
      const sourceId = identifier(source.Id);
      const route = liveRoute(source, variant);
      if (!route) throw new Error('unsupported');
      const { transcode, isHls, extension } = route;
      const url = resolveUrl(route.path);
      if (url.username || url.password || url.hash) throw new Error('response');
      if (!isHls && (!useDecoder || !extension)) throw new Error('unsupported');
      if (transcode || source.DirectStreamUrl)
        bindStream(url, id, sourceId, source.LiveStreamId, variant ? 'api_key' : 'ApiKey', token, !!transcode);
      /** @type {import('../plugin-sdk/src/index.ts').SourcePreparedStream} */
      const stream = { id, mediaSourceId: sourceId, url: url.href, contentType: isHls && supported.includes(hls) ? hls : undefined,
        extension, isLive: true, isHls: Boolean(isHls), hasAudio: true, audioIndices: [], subtitleIndices: [], audioTracks: [],
        externalSubtitles: [], playMethod: transcode ? 'Transcode' : 'DirectPlay', qualities: [], selectedQualityId: 'auto' };
      return { stream, sourceId, input: liveInput(source), liveStreamId: source.RequiresClosing !== false && handle(source.LiveStreamId)
        ? source.LiveStreamId : undefined, activeEncoding: Boolean(transcode) };
    } catch (error) {
      if (source?.RequiresClosing !== false && handle(source?.LiveStreamId)) await closeTuner(source.LiveStreamId);
      if (/** @type {{ status?: number }} */ (error)?.status === 409) throw new Error('tuner-busy');
      throw error;
    }
  }
  return { tune, closeTuner };
}
