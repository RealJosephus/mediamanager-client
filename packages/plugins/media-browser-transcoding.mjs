// @ts-check

// Match the native flags by name. Never use a server string as a translation
// key or render unrecognized free text from an encoder or a playback URL.
export const reasonLabels = new Map([
  ['ContainerNotSupported', 'Unsupported container'],
  ['VideoCodecNotSupported', 'Unsupported video codec'],
  ['AudioCodecNotSupported', 'Unsupported audio codec'],
  ['SubtitleCodecNotSupported', 'Unsupported subtitle format'],
  ['AudioIsExternal', 'External audio'],
  ['SecondaryAudioNotSupported', 'Unsupported secondary audio'],
  ['VideoProfileNotSupported', 'Unsupported video profile'],
  ['VideoLevelNotSupported', 'Unsupported video level'],
  ['VideoResolutionNotSupported', 'Unsupported resolution'],
  ['VideoBitDepthNotSupported', 'Unsupported video bit depth'],
  ['VideoFramerateNotSupported', 'Unsupported frame rate'],
  ['RefFramesNotSupported', 'Unsupported reference frame count'],
  ['AnamorphicVideoNotSupported', 'Unsupported anamorphic video'],
  ['InterlacedVideoNotSupported', 'Unsupported interlaced video'],
  ['AudioChannelsNotSupported', 'Unsupported channel count'],
  ['AudioProfileNotSupported', 'Unsupported audio profile'],
  ['AudioSampleRateNotSupported', 'Unsupported sample rate'],
  ['AudioBitDepthNotSupported', 'Unsupported audio bit depth'],
  ['ContainerBitrateExceedsLimit', 'Bitrate limit exceeded'],
  ['VideoBitrateNotSupported', 'Unsupported video bitrate'],
  ['AudioBitrateNotSupported', 'Unsupported audio bitrate'],
  ['UnknownVideoStreamInfo', 'Unknown video format'],
  ['UnknownAudioStreamInfo', 'Unknown audio format'],
  ['DirectPlayError', 'Direct play failed'],
  ['VideoRangeTypeNotSupported', 'Unsupported dynamic range'],
  ['VideoCodecTagNotSupported', 'Unsupported video codec tag'],
  ['StreamCountExceedsLimit', 'Stream limit exceeded'],
  ['VideoRotationNotSupported', 'Unsupported video rotation'],
]);

// Jellyfin's Int32 flags, in bit order. Keep any unknown reasons opaque.
const names = [...reasonLabels.keys()];
const canonical = new Map(names.map(name => [name.toLowerCase(), name]));
const copyReasons = new Set(names.filter(name => /^(?:Audio|UnknownAudio|SecondaryAudio|ContainerNotSupported)/.test(name)));

/** @param {unknown} value */
export function transcodeReasons(value) {
  const result = new Set();
  for (const raw of Array.isArray(value) ? value : [value]) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    for (const part of String(raw).split(',')) {
      const key = part.trim().toLowerCase();
      if (!key || key === 'none') continue;
      const mask = /^[+-]?\d+$/.test(key) ? Number(key) : NaN;
      if (mask >= -2147483648 && mask <= 2147483647) {
        for (const [index, name] of names.entries()) if (mask & 1 << index) result.add(name);
        if (mask >>> names.length) result.add('Unknown');
      } else result.add(canonical.get(key) ?? 'Unknown');
    }
  }
  return [...result];
}

/** Parse an existing URL without normalizing its signed query.
 * @param {URL} url @param {unknown} reported @param {number | undefined} burned @param {string | undefined} stage */
export function videoDelivery(url, reported, burned, stage) {
  const query = [];
  let encode = burned !== undefined || stage === 'video' || stage === 'full';
  let copy = false;
  for (const [name, raw] of url.searchParams) {
    const value = raw.trim().toLowerCase();
    switch (name.toLowerCase()) {
      case 'transcodereasons': query.push(raw); break;
      case 'allowvideostreamcopy': encode ||= value === 'false' || value === '0'; break;
      case 'videocodec': copy ||= value === 'copy'; break;
    }
  }
  const reasons = transcodeReasons(query.length ? query : reported);
  // A TranscodingUrl always reports Transcode to the server. Locally, video
  // copy still allows the decoder's remux recovery and track selection rules.
  /** @type {'DirectStream' | 'Transcode'} */
  const playMethod = !encode && (copy || reasons.length > 0 && reasons.every(reason => copyReasons.has(reason)))
    ? 'DirectStream' : 'Transcode';
  const incompatibleDirectReason = reasons.some(reason => ['ContainerNotSupported', 'VideoCodecNotSupported',
    'AudioCodecNotSupported', 'DirectPlayError'].includes(reason));
  return { playMethod, incompatibleDirectReason };
}
