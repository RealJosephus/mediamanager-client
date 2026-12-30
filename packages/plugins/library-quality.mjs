// @ts-check

/** @typedef {import('../plugin-sdk/src/index.ts').QualityOption} QualityOption */

/** @param {number} seconds */
export function reportablePosition(seconds) {
  return Number.isFinite(seconds) && seconds >= 0 && Number.isSafeInteger(Math.round(seconds * 10000000));
}

/** Validate before replacing a playing session. Never send a fabricated zero
 * when a local position is outside the protocol's precise range.
 * @param {number} seconds */
export function playbackTicks(seconds) {
  if (!reportablePosition(seconds)) throw Error('request');
  return Math.round(seconds * 10000000);
}

/**
 * Match the selected audio track and video together before preferring a
 * server's direct stream over another edition or an encoded alternative.
 * @param {{ MediaStreams?: unknown, DefaultAudioStreamIndex?: number, Container?: string }} source
 * @param {number | undefined} requestedAudio
 * @param {readonly string[]} supported
 * @param {{ codec: string, container: string, audio: string, audioMime: string, mime: string }[]} formats
 * @param {{ Container: string, AudioCodec: string, VideoCodec: string, extension: string }[]} playbackDecoders
 */
export function matchVideoProfile(source, requestedAudio, supported, formats, playbackDecoders) {
  /** @typedef {{ Type?: string, Index?: number, Codec?: string, Title?: string, DisplayTitle?: string, Language?: string, IsDefault?: boolean, IsForced?: boolean, IsExternal?: boolean, IsAttachedPic?: boolean, IsEncrypted?: boolean, BitDepth?: number, Profile?: string, DeliveryMethod?: string, DeliveryUrl?: string }} VideoTrack */
  const streams = /** @type {VideoTrack[]} */ (Array.isArray(source.MediaStreams) ? source.MediaStreams.filter(Boolean) : []);
  const videoStream = streams.find(s => s?.Type === 'Video' && !s.IsAttachedPic);
  const audioStreams = streams.filter(s => s?.Type === 'Audio');
  const audio = (requestedAudio !== undefined ? audioStreams.find(s => s.Index === requestedAudio) : undefined)
    ?? audioStreams.find(s => s.Index != null && s.Index === source.DefaultAudioStreamIndex)
    ?? audioStreams.find(s => s.IsDefault) ?? audioStreams[0];
  const containers = String(source.Container ?? '').toLowerCase().split(',').map(c => c.trim()).filter(Boolean);
  const videoCodec = String(videoStream?.Codec ?? '').toLowerCase();
  const audioCodec = String(audio?.Codec ?? '').toLowerCase();
  const needsAvcDecoder = videoCodec === 'h264' && ((videoStream?.BitDepth ?? 8) > 8 || /high (10|4:2:2|4:4:4)/i.test(videoStream?.Profile ?? ''));
  const matchedFormat = needsAvcDecoder || audio?.IsExternal ? undefined : formats.find(f =>
    f.codec === videoCodec
    && f.container.split(',').some(c => containers.includes(c))
    && (!audio || (f.audio === audioCodec && supported.includes(f.audioMime))));
  const matchedDecoder = !audio?.IsExternal ? playbackDecoders.find(d =>
    d.Container.split(',').some(c => containers.includes(c))
    && (!videoStream || d.VideoCodec.split(',').includes(videoCodec))
    && (!audio || d.AudioCodec.split(',').includes(audioCodec))) : undefined;
  const hasMediaMetadata = Boolean(containers.length || videoStream || audioStreams.length);
  const canDirectPlayLocally = hasMediaMetadata ? Boolean(matchedFormat || matchedDecoder) : true;
  return { streams, videoStream, audioStreams, audio, containers, matchedFormat, matchedDecoder, canDirectPlayLocally };
}

/** Validate a server-generated stream before an alternate subtitle plan can supersede playback.
 * @param {{ SupportsTranscoding?: boolean, TranscodingUrl?: string, TranscodingSubProtocol?: string, TranscodingContainer?: string }} source
 * @param {(path: string) => URL} resolve
 * @param {boolean} originalOnly @param {boolean} useDecoder @param {string | undefined} hlsMime */
export function transcodedVideo(source, resolve, originalOnly, useDecoder, hlsMime) {
  if (originalOnly || !source.SupportsTranscoding || typeof source.TranscodingUrl !== 'string' || !source.TranscodingUrl.trim()) {
    throw new Error('unsupported');
  }
  const url = resolve(source.TranscodingUrl);
  const protocol = String(source.TranscodingSubProtocol ?? '').toLowerCase();
  const isHls = /\.m3u8$/i.test(url.pathname) || protocol === 'hls';
  const contentType = isHls ? hlsMime : undefined;
  const isDash = /\.mpd$/i.test(url.pathname) || protocol === 'dash';
  const extension = isHls ? 'm3u8' : isDash ? 'mpd' : (typeof source.TranscodingContainer === 'string' && source.TranscodingContainer.trim()
    ? source.TranscodingContainer.trim().toLowerCase() : undefined);
  if (!contentType && (!useDecoder || !extension)) throw new Error('unsupported');
  return { url, isHls, contentType, extension };
}

/** Multi-format probes often start with mov for an MP4 file. Restrict
 * generated endpoints to containers accepted by the selected device profile.
 * @param {string[]} containers @param {string | undefined} profile @param {unknown} path
 */
export function videoContainer(containers, profile, path) {
  const allowed = profile?.toLowerCase().split(',').map(name => name.trim());
  const matches = containers.filter(name => /^[a-z0-9][a-z0-9_-]*$/.test(name) && (!allowed || allowed.includes(name)));
  const extension = typeof path === 'string' ? path.split(/[?#]/, 1)[0]?.match(/\.([a-z0-9_-]+)$/i)?.[1]?.toLowerCase() : undefined;
  return matches.find(name => name === (extension === 'm4v' ? 'mp4' : extension)) ?? matches[0];
}

/** PlaybackInfo implementations with separate static, container and HLS routes.
 * Keep these request flags and the resulting route IDs entirely inside the plugins.
 * @param {import('../plugin-sdk/src/index.ts').SourcePrepareOptions} options
 * @param {{ EnableVideoPlaybackTranscoding?: boolean, EnablePlaybackRemuxing?: boolean } | undefined} policy
 * @param {boolean} canPlayHls
 */
export function progressiveVideoPlan(options, policy, canPlayHls) {
  const stage = options.recoveryId;
  const locked = options.qualityId === 'original' || (!options.qualityId && options.preferredTier === 'original');
  const allowRemux = policy?.EnablePlaybackRemuxing !== false;
  const videoTranscoding = policy?.EnableVideoPlaybackTranscoding !== false;
  const requestedBitrate = qualityBudget(options, videoTranscoding, canPlayHls);
  const allowDirectPlay = stage === undefined && options.qualityId !== 'auto' && (requestedBitrate === undefined
    || options.qualityId === undefined && !!options.preferredTier);
  if (stage !== undefined && (locked || !(stage === 'remux' && allowRemux || stage === 'transcode' && videoTranscoding && canPlayHls))) {
    throw new Error('unsupported');
  }
  const allowDirectStream = stage !== 'transcode' && allowRemux && (allowDirectPlay || stage === 'remux' || canPlayHls);
  const requestedSubtitle = typeof options.subtitleStreamIndex === 'number' && Number.isSafeInteger(options.subtitleStreamIndex)
    && options.subtitleStreamIndex >= -1 ? options.subtitleStreamIndex : undefined;
  /** @param {{ IsInfiniteStream?: boolean, LiveStreamId?: string, SupportsDirectStream?: boolean, SupportsTranscoding?: boolean }} source
   * @param {'DirectPlay' | 'DirectStream' | 'Transcode'} method @param {boolean | undefined} protectedContent */
  function recovery(source, method, protectedContent) {
    if (protectedContent || source.IsInfiniteStream || source.LiveStreamId) return;
    const alternatives = [];
    if (!locked && method !== 'Transcode' && stage !== 'transcode') {
      if (method === 'DirectPlay' && allowRemux && source.SupportsDirectStream === true) alternatives.push('remux');
      if (canPlayHls && videoTranscoding && source.SupportsTranscoding === true) alternatives.push('transcode');
    }
    return { alternatives };
  }
  return { stage, videoTranscoding, requestedBitrate, requestedSubtitle, allowDirectPlay, allowDirectStream, recovery };
}

/** @type {readonly QualityOption[]} */
const budgets = [
  { id: 'bitrate:40000000', bitrate: 40000000, label: '4K · 40 Mbps', tierHint: 'ultra', original: false },
  { id: 'bitrate:20000000', bitrate: 20000000, label: '1080p · 20 Mbps', tierHint: 'high', original: false },
  { id: 'bitrate:10000000', bitrate: 10000000, label: '1080p · 10 Mbps', tierHint: 'high', original: false },
  { id: 'bitrate:4000000', bitrate: 4000000, label: '720p · 4 Mbps', tierHint: 'medium', original: false },
  { id: 'bitrate:1500000', bitrate: 1500000, label: '480p · 1.5 Mbps', tierHint: 'low', original: false },
  { id: 'bitrate:720000', bitrate: 720000, label: '360p · 720 kbps', tierHint: 'low', original: false },
];

/** @param {import('../plugin-sdk/src/index.ts').SourcePrepareOptions} options
 * @param {boolean} permitted @param {boolean} [canPlayHls] */
export function qualityBudget(options, permitted, canPlayHls = true) {
  const id = options.qualityId;
  if (id === 'original') return;
  if (id === 'auto') {
    if (!permitted) throw new Error('forbidden');
    return;
  }
  if (id === undefined) {
    if (!canPlayHls || !permitted || !options.preferredTier) return;
    return budgets.filter(step => step.tierHint === options.preferredTier).slice(-1)[0]?.bitrate;
  }
  const rate = budgets.find(step => step.id === id)?.bitrate;
  if (!rate) throw new Error('unsupported');
  if (!permitted) throw new Error('forbidden');
  return rate;
}

/**
 * Power-of-two samples avoid spare buffer capacity on servers that send
 * the entire rented array. No media or playback session participates.
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ EnableVideoPlaybackTranscoding?: boolean, EnableMediaPlayback?: boolean } | undefined} policy
 * @returns {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['sampleTransfer']> | undefined}
 */
export function transferSampler(request, policy) {
  if (policy?.EnableMediaPlayback === false) return;
  return async (size, signal) => {
    if (![131072, 524288, 1048576, 2097152].includes(size) || signal.aborted) throw Error('request');
    const response = await request('Playback/BitrateTest?Size=' + size, { signal, cache: 'no-store', bufferResponseBytes: size });
    const declared = response.headers.get('Content-Length');
    const type = response.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase();
    if (signal.aborted || response.redirected || response.status !== 200 || type !== 'application/octet-stream' ||
      declared !== null && declared !== String(size) || response.headers.has('Content-Range') ||
      (response.headers.get('Content-Encoding') ?? 'identity').toLowerCase() !== 'identity') {
      void response.body?.cancel().catch(() => {});
      throw Error('response');
    }
    let bytes = 0;
    const reader = response.body?.getReader();
    if (!reader) throw Error('response');
    const abort = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener('abort', abort);
    try {
      while (!signal.aborted) {
        const part = await reader.read();
        if (part.done) break;
        bytes += part.value.byteLength;
        if (bytes > size) { abort(); throw Error('response'); }
      }
    } finally {
      signal.removeEventListener('abort', abort);
      reader.releaseLock();
    }
    if (signal.aborted || bytes !== size) throw Error('response');
    if (policy?.EnableVideoPlaybackTranscoding !== true) return { bytes };
    /** @param {'ultra' | 'high' | 'medium' | 'low'} preferredTier */
    const budget = preferredTier => qualityBudget({ preferredTier }, true);
    return { bytes, videoBitrates: {
      ultra: budget('ultra'), high: budget('high'), medium: budget('medium'), low: budget('low'),
    } };
  };
}

/** @param {unknown} value */
function positive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/**
 * The resolution on a budget is a target label. Only report actual video
 * measurements on the original, since a server may select different output.
 * @param {number | undefined} sourceBitrate
 * @param {boolean} original
 * @param {boolean} transcode
 * @param {number | undefined} requested
 * @param {unknown} stream
 * @returns {QualityOption[]}
 */
export function buildQualities(sourceBitrate, original, transcode, requested, stream) {
  /** @type {QualityOption[]} */
  const list = [];
  if (original || !transcode) {
    const video = /** @type {Record<string, unknown> | undefined} */ (stream);
    const range = video?.VideoRangeType;
    list.push({ id: 'original', label: '', original: true, tierHint: 'original', deliveryKind: 'original',
      bitrate: sourceBitrate, width: positive(video?.Width), height: positive(video?.Height),
      frameRate: positive(video?.AverageFrameRate) ?? positive(video?.RealFrameRate),
      codec: typeof video?.Codec === 'string' ? video.Codec : undefined,
      hdr: typeof range === 'string' && !/^(?:sdr|unknown|none)?$/i.test(range) ? range : undefined });
  }
  if (!transcode) return list;
  list.push({ id: 'auto', label: '', original: false, auto: true, tierHint: 'auto', deliveryKind: 'transcode' });
  for (const step of budgets) {
    if (!sourceBitrate || (step.bitrate ?? 0) < sourceBitrate || step.bitrate === requested || step.bitrate === 720000) {
      list.push({ ...step, deliveryKind: 'transcode' });
    }
  }
  return list;
}

const musicRates = [320000, 256000, 192000, 128000, 96000, 64000];

/**
 * @param {string | undefined} qualityId
 * @param {boolean} permitted
 * @param {import('../plugin-sdk/src/index.ts').SourceQualityTier} [preference]
 */
export function musicBudget(qualityId, permitted, preference) {
  if (qualityId === undefined && preference && preference !== 'original' && permitted)
    return { low: 96000, medium: 128000, high: 192000, ultra: 320000 }[preference];
  if (qualityId === undefined || qualityId === 'original') return;
  if (!permitted) throw new Error('forbidden');
  if (qualityId === 'auto') return;
  const rate = musicRates.find(rate => qualityId === 'mp3:' + rate);
  if (!rate) throw new Error('unsupported');
  return rate;
}

/**
 * @param {boolean} original
 * @param {boolean} transcode
 * @param {unknown} codec
 * @param {unknown} bitrate
 * @param {number} [ceiling]
 * @returns {QualityOption[]}
 */
export function musicQualities(original, transcode, codec, bitrate, ceiling = Infinity) {
  /** @type {QualityOption[]} */
  const result = [];
  if (original) result.push({ id: 'original', tierHint: 'original', original: true, label: '',
    deliveryKind: 'original', codec: typeof codec === 'string' ? codec : undefined, bitrate: positive(bitrate) });
  if (transcode) {
    result.push({ id: 'auto', tierHint: 'auto', original: false, auto: true, label: '', deliveryKind: 'transcode' });
    for (const rate of musicRates) if (rate <= ceiling) result.push({ id: 'mp3:' + rate, bitrate: rate, label: 'MP3 · ' + (rate / 1000) + ' kbps',
      tierHint: 'audio', original: false, deliveryKind: 'transcode', codec: 'mp3' });
  }
  return result;
}

/** @param {unknown} channels */
export function mp3Ceiling(channels) {
  return channels === 1 ? 128000 : channels === 2 ? 256000 : 320000;
}

/**
 * Older encoders seek literally, newer ones retain at least five seconds of input.
 * Negotiate their common window without rewriting a server-issued URL.
 * @param {number} requested
 * @param {number | undefined} durationMs
 * @param {number} [windowMs]
 */
export function musicStartTicks(requested, durationMs, windowMs = 5000) {
  const ticks = Math.round(Number(durationMs) * 10000);
  if (!Number.isSafeInteger(ticks) || ticks <= 0) return requested;
  return Math.min(requested, Math.max(0, ticks - windowMs * 10000));
}

/** @param {URL} url @param {number} positionTicks @param {unknown} [runtimeTicks] */
export function musicTimelineStart(url, positionTicks, runtimeTicks) {
  const values = [...url.searchParams].filter(([key]) => key.toLowerCase() === 'starttimeticks');
  if (!values.length) return;
  const start = values[0]?.[1] ?? '';
  if (values.length !== 1 || !/^\d+$/.test(start) || !Number.isSafeInteger(Number(start)) || Number(start) > positionTicks)
    throw Error('response');
  // Some encoders retain at least five seconds of input so their muxer
  // receives packets. The remaining distance is a local decoder seek.
  const runtime = Number(runtimeTicks);
  const ceiling = Number.isSafeInteger(runtime) && runtime > 0 ? Math.max(0, runtime - 50000000) : Infinity;
  return Math.min(Number(start), ceiling) / 10000;
}
