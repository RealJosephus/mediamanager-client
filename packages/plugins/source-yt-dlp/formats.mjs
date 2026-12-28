// An extractor can return both direct files and individual pieces of a
// manifest. Only complete, independently seekable files can form a split pair.
const tiers = ['low', 'medium', 'high', 'ultra', 'original'];
const containers = new Set(['mp4', 'm4v', 'mkv', 'webm', 'mov', 'avi', 'flv', 'ts', 'mpeg', 'mpg', 'ogv', '3gp']);
const audioFiles = new Set(['m4a', 'aac', 'mp3', 'flac', 'opus', 'ogg', 'wav', 'mka', 'weba', 'webm', 'mp4']);
const codecs = [[/^avc|^h264/i, 'h264'], [/^hev|^hvc|^h265|^dvhe|^dvh1/i, 'hevc'],
  [/^vp0?9/i, 'vp9'], [/^vp0?8/i, 'vp8'], [/^av0?1/i, 'av1'], [/^mpeg4/i, 'mpeg4']];
const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
const scalar = value => typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';

export async function digest(context, value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const output = context.sha256 ? await context.sha256(bytes) : new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(output, byte => byte.toString(16).padStart(2, '0')).join('');
}

function time(value) {
  if (!/^\d{10}(?:\d{3})?$/.test(scalar(value))) return;
  return Number(value) * (Number(value) < 1e10 ? 1000 : 1);
}

function expiry(url, row) {
  const deadlines = [time(row.url_expiry), time(row.expires)];
  for (const [key, value] of url.searchParams) {
    if (/^(?:expire|expires|expiry|deadline|exp)$/i.test(key)) deadlines.push(time(value));
    const match = /^(X-Amz|X-Goog)-Date$/i.exec(key);
    if (!match) continue;
    const stamp = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(value);
    const seconds = url.searchParams.get(match[1] + '-Expires');
    if (stamp && /^\d{1,8}$/.test(seconds ?? '')) {
      const [, year, month, day, hour, minute, second] = stamp.map(Number);
      deadlines.push(Date.UTC(year, month - 1, day, hour, minute, second) + Number(seconds) * 1000);
    }
  }
  const values = deadlines.filter(Number.isSafeInteger);
  if (values.length) return Math.min(...values);
}

function permitted(row) {
  return row && !row.has_drm && !row.drm && !row.is_drm && !row.cookies
    && !Object.keys(row.http_headers ?? {}).some(key => /^(?:authorization|proxy-authorization|cookie)$/i.test(key));
}

function resource(input, page, row) {
  if (typeof input !== 'string' || input.length > 32768 || !/^https?:\/\/[^/]/i.test(input) || /[\\#\s\x00-\x1f]/.test(input)) return;
  try {
    const url = new URL(input);
    if (url.username || url.password || (url.protocol !== 'https:' && url.origin !== page.origin)) return;
    const expires = expiry(url, row);
    if (expires && expires <= Date.now()) return;
    return { url: url.href, expires };
  } catch { return; }
}

function captionFiles(media, page) {
  const files = [];
  for (const [language, entries] of Object.entries(media.subtitles ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
    if (!Array.isArray(entries) || !/^[a-z0-9_-]{1,48}$/i.test(language)) continue;
    const found = new Set();
    for (const row of entries) {
      if (!permitted(row) || row.fragments || row.protocol && !/^https?$/.test(row.protocol)) continue;
      const link = resource(row.url, page, row);
      if (!link) continue;
      const ext = (scalar(row.ext) || new URL(link.url).pathname.split('.').pop()).toLowerCase();
      const format = ext === 'smi' ? 'sami' : ext === 'dfxp' ? 'ttml' : ext;
      if (!['vtt', 'srt', 'ass', 'ssa', 'sup', 'ttml', 'sami'].includes(format)) continue;
      const title = scalar(row.name).slice(0, 100) || language;
      const key = JSON.stringify([language, format, title]);
      if (found.has(key)) continue;
      found.add(key);
      files.push({ ...link, key, title, language, format, isDefault: !!row.is_default, isForced: !!row.is_forced });
    }
  }
  return files;
}

function metadata(row, ext) {
  const raw = scalar(row.vcodec);
  const codec = codecs.find(([pattern]) => pattern.test(raw))?.[1] ?? (/^[\w.-]{1,32}$/.test(raw) ? raw.toLowerCase() : undefined);
  const width = positive(row.width), height = positive(row.height), frameRate = positive(row.fps);
  const range = scalar(row.dynamic_range);
  const hdr = range && !/^sdr$/i.test(range) && /^[a-z0-9+ ._-]{1,32}$/i.test(range) ? range : undefined;
  const depth = positive(row.bit_depth) ?? (hdr || /^(?:(?:hev1|hvc1)\.2\.|av01\.\d+\.\d+\w\.10|vp09\.02\.)/i.test(raw) ? 10 : 8);
  const size = width && height ? Math.min(width, height) : height;
  const rate = positive(row.tbr) ?? positive(row.vbr);
  const bitrate = rate && Math.round(rate * 1000);
  const label = [size ? size + 'p' + (frameRate ? Math.round(frameRate) : '') : ext.toUpperCase(), codec?.toUpperCase(), hdr,
    rate && Math.round(rate) + ' kbps'].filter(Boolean).join(' · ');
  const tierHint = !size ? undefined : size >= 2160 ? 'ultra' : size >= 1080 ? 'high' : size >= 720 ? 'medium' : 'low';
  return { depth, option: { label, width, height, frameRate, codec, hdr, bitrate, tierHint, original: false, deliveryKind: 'preencoded' } };
}

function allowed({ option: { codec, width, height, frameRate }, depth }, limits) {
  return !limits || (!codec || limits.videoCodecs.includes(codec)) && !(width > limits.maxWidth || height > limits.maxHeight
    || frameRate > limits.maxFrameRate || depth > limits.maxBitDepth);
}

function compare(a, b) {
  return (b.option.height ?? 0) - (a.option.height ?? 0) || (b.option.width ?? 0) - (a.option.width ?? 0)
    || (b.option.frameRate ?? 0) - (a.option.frameRate ?? 0) || (b.option.bitrate ?? 0) - (a.option.bitrate ?? 0)
    || b.rank - a.rank;
}

export async function formats(context, media, page) {
  if (!permitted(media)) throw Error('forbidden');
  if (media.is_live || media.live_status === 'is_live' || media.entries || media._type && media._type !== 'video') throw Error('unsupported');
  const rows = media.formats?.length ? media.formats : [media];
  if (!Array.isArray(rows) || rows.length > 4096) throw Error('response');
  const seen = new Set(), audio = [], video = [], manifests = new Map();
  for (const [rank, row] of rows.entries()) {
    if (!permitted(row) || row.protocol === 'mhtml' || row.vcodec === 'none' && row.acodec === 'none') continue;
    const protocol = scalar(row.protocol);
    if (row.fragments || protocol && !/^https?$/.test(protocol)) {
      const ext = /^m3u8(?:_native)?$/.test(protocol) ? 'm3u8' : protocol === 'http_dash_segments' ? 'mpd' : undefined;
      const link = ext && resource(row.manifest_url ?? (ext === 'm3u8' ? row.url : undefined), page, row);
      if (link && !manifests.has(link.url)) manifests.set(link.url, { ...link, extension: ext, rank });
      continue;
    }
    const link = resource(row.url, page, row);
    if (!link) continue;
    const extension = (scalar(row.ext) || new URL(link.url).pathname.split('.').pop()).toLowerCase();
    const sound = row.vcodec === 'none';
    if (!(sound ? audioFiles : containers).has(extension)) continue;
    const language = scalar(row.language).slice(0, 48) || undefined;
    const { option, depth } = metadata(row, extension);
    const split = !sound && row.acodec === 'none';
    const identity = [scalar(row.format_id), sound, split, extension, language, row.vcodec, row.acodec,
      option.width, option.height, option.frameRate, option.hdr, row.audio_channels, row.asr];
    const id = await digest(context, identity);
    if (seen.has(id)) continue;
    seen.add(id);
    if (sound) {
      const rate = positive(row.abr) ?? positive(row.tbr);
      const title = [language, scalar(row.acodec).slice(0, 32).toUpperCase() || extension.toUpperCase(),
        row.audio_channels && row.audio_channels + ' ch', rate && Math.round(rate) + ' kbps'].filter(Boolean).join(' · ');
      audio.push({ ...link, id, rank, extension, title, language, preference: Number(row.language_preference) || 0, rate: rate ?? 0 });
    } else video.push({ ...link, rank, extension, split, depth, option: { ...option, id } });
  }
  audio.sort((a, b) => b.preference - a.preference || b.rate - a.rate || b.rank - a.rank);
  video.sort(compare);
  if (video.length > 256 || audio.length > 256) throw Error('unsupported');
  const captions = captionFiles(media, page);
  if (captions.length > 1024) throw Error('unsupported');
  if (!video.length && !manifests.size) throw Error('unsupported');
  return { audio, video, manifest: Array.from(manifests.values()).pop(), captions };
}

function choose(list, options) {
  if (options.qualityId !== undefined) {
    const match = list.find(entry => entry.option.id === options.qualityId);
    if (!match) throw Error('unsupported');
    return match;
  }
  const cap = tiers.indexOf(options.preferredTier);
  if (cap < 0 || options.preferredTier === 'original') return list[0];
  return list.find(entry => entry.option.tierHint && tiers.indexOf(entry.option.tierHint) <= cap) ?? list[list.length - 1];
}

function ordered(rows, before, key) {
  if (!before) return rows;
  const indices = new Map(rows.map(row => [key(row), row]));
  return before.map(id => {
    const row = indices.get(id);
    if (!row) throw Error('request');
    return row;
  });
}

export function delivery(source, id, edition, options, previous) {
  if (options.recoveryId !== undefined) throw Error('unsupported');
  const tracks = ordered(source.audio, previous?.audio, row => row.id);
  const captions = ordered(source.captions, previous?.captions, row => row.key);
  const externalSubtitles = captions.map(({ key, expires, ...file }, index) => ({ ...file, index: 0x40000000 + index }));
  const files = source.video.filter(row => allowed(row, options.videoLimits));
  const possible = files.filter(row => !row.split || tracks.some(track => track.url !== row.url));
  let selected = options.qualityId === 'adaptive' ? undefined : choose(possible, options);
  if (!selected) {
    if (!source.manifest || possible.length || options.videoLimits || options.qualityId && options.qualityId !== 'adaptive') throw Error('unsupported');
    selected = { ...source.manifest, option: { id: 'adaptive', label: source.manifest.extension === 'mpd' ? 'DASH' : 'HLS',
      original: false, auto: true, tierHint: 'auto', deliveryKind: 'rendition' } };
  }
  const split = selected.split && tracks.length > 0;
  const audioIndex = options.audioStreamIndex ?? 0;
  const sound = split ? tracks[audioIndex] : undefined;
  if (split && !sound || !split && audioIndex !== 0 || !Number.isInteger(audioIndex)) throw Error('unsupported');
  const videos = split ? ordered(possible.filter(row => row.split && row.url !== sound.url
    && (row.url.startsWith('https:') || new URL(row.url).origin === new URL(sound.url).origin)),
    previous?.videos, row => row.option.id) : [];
  if (split && !videos.includes(selected)) throw Error('unsupported');
  const primary = sound ?? selected;
  const deadlines = [primary, ...videos, ...captions].map(entry => entry.expires).filter(Boolean);
  const expiresAtMs = deadlines.length ? Math.min(...deadlines) : undefined;
  if (previous && (!expiresAtMs || expiresAtMs <= previous.stream.expiresAtMs || !!previous.videos !== !!split)) throw Error('request');
  const audioTracks = split ? tracks.map(({ title, language }, index) => ({ index, title, language })) : [];
  const qualities = possible.length ? possible.map(row => row.option) : [selected.option];
  const stream = { id, mediaSourceId: edition, url: primary.url, extension: primary.extension,
    hasAudio: split || !selected.split, audioIndices: split ? [audioIndex] : [], audioTracks, audioIndex: sound ? audioIndex : undefined,
    serverAudioSelection: split && tracks.length > 1, subtitleIndices: externalSubtitles.map(track => track.index), externalSubtitles,
    playMethod: 'DirectPlay', isHls: primary.extension === 'm3u8', qualities, selectedQualityId: selected.option.id, expiresAtMs,
    recovery: { alternatives: [] },
    separateVideo: split ? videos.map(row => ({ qualityId: row.option.id, url: row.url, extension: row.extension })) : undefined };
  return { stream, captions: captions.map(row => row.key), audio: split ? tracks.map(row => row.id) : undefined,
    videos: split ? videos.map(row => row.option.id) : undefined };
}
