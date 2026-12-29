// @ts-check

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {Record<string, unknown>} Row */

// Match the native flags by name. Never use a server string as a translation
// key or render unrecognized free text from an encoder or a playback URL.
const reasons = new Map([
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

/** @param {unknown} value */
function formatName(value) {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9_.+-]{0,31}$/i.test(value) ? value.toUpperCase() : '';
}

/** @param {unknown} value @param {number} max @returns {value is number} */
function positive(value, max) {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= max;
}

/** @param {unknown} value @param {Translate} tr */
function explain(value, tr) {
  const entries = Array.isArray(value) ? value : [value];
  const labels = new Set();
  for (const entry of entries) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(',')) {
      const key = part.trim();
      if (key && key !== 'None' && key !== '0') labels.add(tr(reasons.get(key) ?? 'Other playback constraint'));
    }
  }
  return labels.size ? tr.list([...labels]) : '';
}

/** A stream copy and an encode to the same codec are different operations.
 * Only identify an input when the session identifies one unambiguous track.
 * @param {Translate} tr @param {unknown} info @param {unknown} tracks @param {number} [selectedAudio] */
export function streamInfo(tr, info, tracks, selectedAudio) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return '';
  const row = /** @type {Row} */ (info);
  const { Width, Height, AudioChannels, Bitrate, Framerate, CompletionPercentage } = row;
  const lines = [];
  /** @param {'Video' | 'Audio'} type @param {string} extra */
  function track(type, extra) {
    const codec = formatName(row[type + 'Codec']);
    if (!codec && !extra) return;
    const direct = row['Is' + type + 'Direct'];
    const inputs = Array.isArray(tracks) ? tracks.filter(track => track?.Type === type &&
      (type === 'Video' ? !track.IsExternal && !track.IsImage && !track.IsAttachedPic :
        selectedAudio === undefined || track.Index === selectedAudio)) : [];
    const source = direct === false && inputs.length === 1 ? formatName(inputs[0].Codec) : '';
    lines.push([tr(type), source && codec && source !== codec ? source + ' → ' + codec : codec, extra,
      direct === true ? tr('Stream copy') : direct === false ? tr('Transcoding') : ''].filter(Boolean).join(' · '));
  }
  track('Video', positive(Width, 65535) && positive(Height, 65535)
    ? tr.number(Width, { useGrouping: false }) + ' × ' + tr.number(Height, { useGrouping: false }) : '');
  track('Audio', positive(AudioChannels, 256) ? tr('Channels {count}', { count: tr.number(AudioChannels) }) : '');
  const output = [formatName(row.Container)];
  if (positive(Bitrate, Number.MAX_SAFE_INTEGER)) {
    const scale = Bitrate >= 1e6 ? 1e6 : Bitrate >= 1000 ? 1000 : 1;
    output.push(tr.number(Bitrate / scale, { maximumFractionDigits: 2 }) + (scale === 1e6 ? ' Mb/s' : scale === 1000 ? ' kb/s' : ' bit/s'));
  }
  const hardware = formatName(row.HardwareAccelerationType);
  if (hardware && hardware !== 'NONE') output.push(tr('Acceleration {type}', { type: hardware }));
  if (output.some(Boolean)) lines.push(output.filter(Boolean).join(' · '));
  const progress = [];
  if (typeof CompletionPercentage === 'number' && CompletionPercentage >= 0 && CompletionPercentage <= 100) {
    progress.push(tr.number(CompletionPercentage / 100, { style: 'percent', maximumFractionDigits: 1 }));
  }
  if (typeof Framerate === 'number' && Number.isFinite(Framerate) && Framerate >= 0) {
    progress.push(tr.number(Framerate, { maximumFractionDigits: 2 }) + ' fps');
  }
  if (progress.length) lines.push(tr('Encoding progress') + ' · ' + progress.join(' · '));
  const why = explain(row.TranscodeReasons, tr);
  if (why) lines.push(tr('Transcoding reasons') + ' · ' + why);
  return lines.join('\n');
}
