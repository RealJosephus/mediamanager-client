const codecs = { 7: 'h264', 12: 'hevc', 13: 'av1' };
const tiers = ['low', 'medium', 'high', 'ultra', 'original'];
const cdn = /(?:^|\.)(?:bilivideo\.(?:com|cn|net)|bilibili\.com|akamaized\.net)$/i;

function protectedMedia(value) {
  return [value?.is_drm, value?.drm_type, value?.drm, value?.content_protection, value?.ContentProtection]
    .some(field => field && field !== '0');
}

function resource(track) {
  if (protectedMedia(track)) throw Error('forbidden');
  for (const raw of [track.baseUrl ?? track.base_url, ...(track.backupUrl ?? track.backup_url ?? [])]) {
    if (typeof raw !== 'string' || !/^(?:https?:)?\/\//i.test(raw)) continue;
    let url;
    try { url = new URL(raw, 'https://www.bilibili.com'); } catch { continue; }
    if (!cdn.test(url.hostname) || url.username || url.password || url.port || url.hash) continue;
    url.protocol = 'https:';
    const deadline = url.searchParams.get('deadline') ?? url.searchParams.get('expires');
    const expires = deadline ? Number(deadline) * 1000 : undefined;
    if (deadline && (!Number.isSafeInteger(expires) || expires <= Date.now())) continue;
    return { url: url.href, expires };
  }
}

function frameRate(track) {
  const [num, divisor = 1] = String(track.frameRate ?? track.frame_rate).split('/').map(Number);
  const rate = num / divisor;
  return rate > 0 && Number.isFinite(rate) ? rate : undefined;
}

function videoOption(track, formats, limits) {
  const codec = codecs[track.codecid] ?? (/^avc/i.test(track.codecs) ? 'h264' :
    /^(?:hev|hvc)/i.test(track.codecs) ? 'hevc' : /^av01/i.test(track.codecs) ? 'av1' : undefined);
  const { width, height, id, bandwidth } = track;
  if (!codec || ![width, height, bandwidth, id].every(n => Number.isSafeInteger(n) && n > 0)) return;
  const rate = frameRate(track);
  const hdr = id === 126 ? 'Dolby Vision' : id === 125 ? 'HDR10' : undefined;
  const depth = hdr || /^(?:(?:hev1|hvc1)\.2\.|av01\.\d+\.\d+\w\.10)/i.test(track.codecs) ? 10 : 8;
  if (limits && (!limits.videoCodecs.includes(codec) || width > limits.maxWidth || height > limits.maxHeight
    || (rate && rate > limits.maxFrameRate) || depth > limits.maxBitDepth)) return;
  const delivery = resource(track);
  if (!delivery) return;
  const size = Math.min(width, height);
  const format = formats?.find(format => format.quality === id);
  const label = format?.new_description || format?.display_desc || (size + 'p' + (rate ? Math.round(rate) : ''));
  return { ...delivery, option: {
    id: 'dash:' + id + ':' + codec, label: label + ' · ' + codec.toUpperCase(), codec, original: false,
    deliveryKind: 'preencoded', bitrate: bandwidth, width, height, frameRate: rate, hdr,
    tierHint: size >= 2160 ? 'ultra' : size >= 1080 ? 'high' : size >= 720 ? 'medium' : 'low',
  } };
}

function preferred(options, available, audioRate) {
  if (options.qualityId && options.qualityId !== 'auto') {
    const chosen = available.find(item => item.option.id === options.qualityId);
    if (!chosen) throw Error('unsupported');
    return chosen;
  }
  const cap = tiers.indexOf(options.preferredTier);
  const eligible = available.filter(({ option }) => cap < 0 || tiers.indexOf(option.tierHint) <= cap);
  const choices = eligible.length ? eligible : available;
  return choices.find(({ option }) => !options.maxBitrate || option.bitrate + audioRate <= options.maxBitrate)
    ?? choices.reduce((min, item) => min.option.bitrate <= item.option.bitrate ? min : item);
}

export async function play(request, id, itemId, part, codec, options, previous) {
  const data = await request('/x/player/wbi/playurl', {
    bvid: itemId, cid: part, qn: 127, fnver: 0, fnval: 4048, fourk: 1,
  }, true);
  if (protectedMedia(data) || protectedMedia(data.dash)) throw Error('forbidden');
  const dash = data.dash;
  if (!Array.isArray(dash?.audio) || !Array.isArray(dash?.video)) throw Error('unsupported');
  if (options.audioStreamIndex != null && options.audioStreamIndex !== 0) throw Error('unsupported');
  const audio = dash.audio.filter(track => /^mp4a/i.test(track.codecs) && track.bandwidth > 0
    && (!previous || track.id === previous.audioId)).sort((a, b) => b.bandwidth - a.bandwidth)
    .map(track => ({ ...resource(track), track })).find(item => item.url);
  if (!audio) throw Error('unsupported');
  const rank = name => name === codec ? -1 : ['h264', 'hevc', 'av1'].indexOf(name);
  const all = dash.video.map(track => videoOption(track, data.support_formats, options.videoLimits))
    .filter(Boolean).sort((a, b) => {
      const left = a.option, right = b.option;
      return right.width * right.height - left.width * left.height || (right.frameRate ?? 0) - (left.frameRate ?? 0)
        || rank(left.codec) - rank(right.codec) || right.bitrate - left.bitrate;
    });
  const available = Array.from(new Map(all.map(item => [item.option.id, item])).values());
  if (!available.length) throw Error('unsupported');
  const chosen = preferred(options, available, audio.track.bandwidth);
  const deadlines = [audio, ...available].map(item => item.expires).filter(Boolean);
  const expiresAtMs = deadlines.length ? Math.min(...deadlines) : undefined;
  if (previous && (!expiresAtMs || expiresAtMs <= previous.stream.expiresAtMs
    || previous.stream.qualities.some(old => !available.some(item => item.option.id === old.id)))) throw Error('request');
  const stream = {
    id, mediaSourceId: part, url: audio.url, extension: 'm4a', contentType: 'audio/mp4',
    hasAudio: true, audioIndices: [0], audioIndex: 0, subtitleIndices: [], externalSubtitles: [],
    audioTracks: [{ index: 0, title: 'AAC · ' + Math.round(audio.track.bandwidth / 1000) + ' kbps' }],
    playMethod: 'DirectPlay', isHls: false, selectedQualityId: chosen.option.id, expiresAtMs,
    qualities: available.map(item => item.option),
    separateVideo: available.map(item => ({ qualityId: item.option.id, url: item.url, extension: 'mp4' })),
  };
  return { stream, audioId: audio.track.id };
}
