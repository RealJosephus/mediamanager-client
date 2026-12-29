// @ts-check

const hls = 'application/vnd.apple.mpegurl';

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
 *   resolveUrl(path: string): URL, token(): string, identifier(value: unknown): string, variant?: boolean }} context
 */
export function liveTuner({ request, userId, resolveUrl, token, identifier, variant = false }) {
  /** @param {string} liveStreamId */
  async function closeTuner(liveStreamId) {
    await request('LiveStreams/Close?' + new URLSearchParams({ LiveStreamId: liveStreamId }), { method: 'POST', keepalive: true });
  }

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
    const query = variant ? '?' + new URLSearchParams({ UserId: userId, IsPlayback: 'true', AutoOpenLiveStream: 'false',
      EnableDirectPlay: 'false', EnableDirectStream: 'true', MaxStreamingBitrate: String(options.MaxStreamingBitrate) }) : '';
    const info = await (await request('Items/' + encodeURIComponent(channelId) + '/PlaybackInfo' + query, {
      method: 'POST', body: JSON.stringify(variant ? { DeviceProfile } : { ...options, AutoOpenLiveStream: false, DeviceProfile }),
    })).json();
    let source = info?.MediaSources?.[0];
    try {
      checkPlayback(info?.ErrorCode);
      const id = identifier(info?.PlaySessionId);
      if (source?.RequiresOpening && !source.LiveStreamId) {
        const OpenToken = source.OpenToken;
        if (typeof OpenToken !== 'string' || !OpenToken) throw new Error('response');
        const parameters = variant ? '?' + new URLSearchParams({ UserId: userId, ItemId: channelId,
          PlaySessionId: id, StartTimeTicks: '0', EnableDirectPlay: 'false' }) : '';
        const opened = await (await request('LiveStreams/Open' + parameters, { method: 'POST',
          body: JSON.stringify(variant ? { DeviceProfile, OpenToken } : { ...options, ItemId: channelId, PlaySessionId: id, DeviceProfile, OpenToken }),
        })).json();
        source = opened?.MediaSource;
        checkPlayback(opened?.ErrorCode);
      }
      if (!source || (source.RequiresClosing || source.LiveStreamId) && !handle(source.LiveStreamId)) throw Error('response');
      const sourceId = identifier(source.Id);
      const transcode = source.TranscodingUrl || (variant && source.StreamUrl);
      const direct = source.DirectStreamUrl || (source.Protocol === 'Http' && source.Path);
      if (!transcode && !direct) throw new Error('unsupported');
      const url = resolveUrl(transcode || direct);
      if (url.username || url.password || url.hash) throw new Error('response');
      const isHls = /\.m3u8$/i.test(url.pathname) || (transcode && source.TranscodingSubProtocol?.toLowerCase() === 'hls');
      const isDash = /\.mpd$/i.test(url.pathname) || (transcode && source.TranscodingSubProtocol?.toLowerCase() === 'dash');
      const extension = isHls ? 'm3u8' : isDash ? 'mpd' : (transcode ? source.TranscodingContainer : source.Container)?.toLowerCase();
      if (!isHls && (!useDecoder || !extension)) throw new Error('unsupported');
      if (transcode || source.DirectStreamUrl)
        bindStream(url, id, sourceId, source.LiveStreamId, variant ? 'api_key' : 'ApiKey', token, !!transcode);
      /** @type {import('../plugin-sdk/src/index.ts').SourcePreparedStream} */
      const stream = { id, mediaSourceId: sourceId, url: url.href, contentType: isHls && supported.includes(hls) ? hls : undefined,
        extension, isLive: true, isHls: Boolean(isHls), hasAudio: true, audioIndices: [], subtitleIndices: [], audioTracks: [],
        externalSubtitles: [], playMethod: transcode ? 'Transcode' : 'DirectPlay', qualities: [], selectedQualityId: 'auto' };
      return { stream, sourceId, liveStreamId: source.RequiresClosing !== false && handle(source.LiveStreamId)
        ? source.LiveStreamId : undefined, activeEncoding: Boolean(transcode) };
    } catch (error) {
      if (source?.RequiresClosing !== false && handle(source?.LiveStreamId)) await closeTuner(source.LiveStreamId);
      if (/** @type {{ status?: number }} */ (error)?.status === 409) throw new Error('tuner-busy');
      throw error;
    }
  }
  return { tune, closeTuner };
}
