// @ts-check

import { key } from './presentation-cards.mjs';
import { embeddedIndices, label } from './video-metadata.mjs';

const external = [
  { Format: 'vtt', Method: 'External' },
  { Format: 'srt', Method: 'External' },
  { Format: 'subrip', Method: 'External' },
  { Format: 'ass', Method: 'External' },
  { Format: 'ssa', Method: 'External' },
  { Format: 'pgssub', Method: 'External' },
  { Format: 'sup', Method: 'External' },
  { Format: 'dvdsub', Method: 'External', Container: 'mks' },
  { Format: 'ttml', Method: 'External' },
  { Format: 'dfxp', Method: 'External' },
  { Format: 'sami', Method: 'External' },
  { Format: 'smi', Method: 'External' },
];
const embedded = ['subrip', 'srt', 'ass', 'ssa', 'pgssub', 'dvdsub']
  .map(Format => ({ Format, Method: 'Embed', Container: 'mkv,matroska' }));

/** @param {boolean} decodeEmbedded */
export function subtitleProfiles(decodeEmbedded) {
  return decodeEmbedded ? [...embedded, ...external] : external;
}

/** @typedef {import('../plugin-sdk/src/index.ts').SourceExternalSubtitle} ExternalSubtitle */
/** @param {string} pathname @param {string} [codec] @returns {ExternalSubtitle['format'] | undefined} */
function subtitleFormat(pathname, codec) {
  const raw = (/\.([a-z0-9]+)$/i.exec(pathname)?.[1] ?? codec ?? '').toLowerCase();
  if (raw === 'vtt' || raw === 'webvtt') return 'vtt';
  if (raw === 'srt' || raw === 'subrip') return 'srt';
  if (raw === 'ttml' || raw === 'dfxp') return 'ttml';
  if (raw === 'smi' || raw === 'sami') return 'sami';
  if (raw === 'ass' || raw === 'ssa') return raw;
  if (raw === 'sup' || raw === 'pgssub' || raw === 'pgs') return 'sup';
  if (raw === 'mks' || raw === 'dvdsub' || raw === 'vobsub') return 'mks';
}

/** Check the identifiers when the server uses its standard subtitle route.
 * Opaque signed routes must still pass the provider's origin and base-path check.
 * @param {URL} url @param {string} item @param {string} edition @param {number} index */
function sameTrack(url, item, edition, index) {
  if (url.username || url.password || url.hash) return false;
  const route = /\/(?:videos|items)\/([^/]+)\/([^/]+)\/subtitles\/([^/]+)\//i.exec(decodeURIComponent(url.pathname));
  if (route && (key(route[1]) !== key(item) || key(route[2]) !== key(edition)
      || route[3] !== String(index))) return false;
  for (const [field, value] of url.searchParams) {
    if (route && /^itemid$/i.test(field) && key(value) !== key(item)) return false;
    if (/^mediasourceid$/i.test(field) && key(value) !== key(edition)) return false;
    if ((/^subtitlestreamindex$/i.test(field) || route && /^index$/i.test(field)) && value !== String(index)) return false;
    if (route && /^format$/i.test(field) && (!value || subtitleFormat(url.pathname) !== subtitleFormat('', value))) return false;
  }
  return true;
}

/** @typedef {{ Type?: string, Index?: number, IsExternal?: boolean, IsExternalUrl?: boolean, Path?: string, DeliveryMethod?: string, DeliveryUrl?: string,
 *   Codec?: string, Title?: string, DisplayTitle?: string, Language?: string, IsDefault?: boolean, IsForced?: boolean }} Stream */
/** @typedef {{ method: 'Embed' | 'Encode', index: number, codec?: string }} OutputSubtitle */

/** For a locally assembled progressive remux, a positive index defaults to Encode
 * on both servers. Select Embed explicitly, or keep external rendering out of the picture.
 * @param {URL} url @param {OutputSubtitle | undefined} output @param {number | undefined} requested */
export function setRemuxSubtitle(url, output, requested) {
  if (output) {
    url.searchParams.set('SubtitleStreamIndex', String(output.index));
    url.searchParams.set('SubtitleMethod', output.method);
    if (output.codec) url.searchParams.set('SubtitleCodec', output.codec);
  } else if (requested !== undefined) {
    url.searchParams.set('SubtitleStreamIndex', '-1');
  }
}

/** Signed playback URLs remain byte-for-byte unchanged. Their actual parameters
 * override per-stream methods, which describe alternatives for the source file.
 * @param {URL} url @param {number | undefined} selected @param {Stream[]} streams
 * @returns {OutputSubtitle | undefined} */
function suppliedSubtitle(url, selected, streams) {
  let index = selected, method, force = false, explicit = false;
  for (const [field, value] of url.searchParams) {
    if (/^subtitlestreamindex$/i.test(field)) {
      explicit = true;
      index = /^-1$|^\d+$/.test(value) ? Number(value) : undefined;
    }
    if (/^subtitlemethod$/i.test(field)) method = value.toLowerCase();
    if (/^alwaysburninsubtitlewhentranscoding$/i.test(field)) force = /^(true|1)$/i.test(value);
  }
  if (index === undefined || !Number.isSafeInteger(index) || index < 0) return;
  const stream = streams.find(entry => entry.Type === 'Subtitle' && entry.Index === index);
  if (!force && method === 'embed' && explicit && stream) return { index, method: 'Embed' };
  // The progressive video route defaults to Encode. HLS uses a different default.
  if (explicit && !method && /\/videos\/[^/]+\/stream(?:\.[a-z0-9_-]+)?$/i.test(url.pathname) &&
      !/\.(?:m3u8|mpd)$/i.test(url.pathname)) method = 'encode';
  if (force || (method ?? stream?.DeliveryMethod?.toLowerCase()) === 'encode') return { index, method: 'Encode' };
}

/** @param {Stream[]} streams @param {(path: string, stream: Stream) => URL} resolve
 * @param {{ item: string, edition: string, selected?: number, original: boolean, decoder: boolean,
 *   remux?: string, supplied?: URL }} video */
export function subtitleDelivery(streams, resolve, video) {
  const { item, edition, selected, original, decoder, remux, supplied } = video;
  const embeddedTracks = original && decoder ? embeddedIndices(streams, 'Subtitle') : [];
  const indices = new Set(embeddedTracks);
  let output = !original && supplied ? suppliedSubtitle(supplied, selected, streams) : undefined;
  if (output?.method === 'Embed' && decoder) indices.add(output.index);
  const candidates = new Set();
  const negotiable = new Set();
  const urls = new Set();
  /** @type {ExternalSubtitle[]} */
  const externalSubtitles = [];
  for (const stream of streams) {
    const index = stream.Index;
    if (stream.Type !== 'Subtitle' || typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0) continue;
    candidates.add(index);
    // Some original-file responses enumerate an external placeholder with
    // just an index. Removing Embed from the device profile cannot convert
    // that placeholder into a second stream. A real URL can still qualify it.
    if (!original || !stream.IsExternal || label(stream.Codec) ||
        stream.DeliveryMethod === 'Embed' || stream.DeliveryMethod === 'Encode') negotiable.add(index);
    if (indices.has(index) || (stream.DeliveryMethod !== 'External' && (stream.DeliveryMethod || !stream.IsExternal))) continue;
    const target = label(stream.DeliveryUrl);
    if (!target) continue;
    let url;
    try {
      url = resolve(target, stream);
      if (!sameTrack(url, item, edition, index) || urls.has(url.href)) continue;
    } catch { continue; }
    const format = subtitleFormat(url.pathname, stream.Codec);
    if (!format) continue;
    urls.add(url.href);
    indices.add(index);
    negotiable.add(index);
    externalSubtitles.push({ index, url: url.href, format, title: label(stream.Title) ?? label(stream.DisplayTitle),
      language: label(stream.Language), isDefault: stream.IsDefault === true, isForced: stream.IsForced === true });
  }
  if (remux && selected !== undefined && selected >= 0 && !indices.has(selected)) {
    const stream = streams.find(entry => entry.Type === 'Subtitle' && entry.Index === selected);
    const codec = stream?.Codec?.toLowerCase();
    if (stream?.DeliveryMethod === 'Embed' && decoder && /^(mkv|matroska)$/i.test(remux) && embedded.some(entry => entry.Format === codec)) {
      output = { index: selected, method: 'Embed', codec };
      indices.add(selected);
    } else if (stream?.DeliveryMethod === 'Encode') {
      output = { index: selected, method: 'Encode' };
    }
  }
  const burned = output?.method === 'Encode' ? output.index : undefined;
  /** @type {import('../plugin-sdk/src/index.ts').SourcePreparedStream['subtitlePairLimit']} */
  const subtitlePairLimit = burned !== undefined ? 'burned' :
    candidates.size > 1 && indices.size < 2 ? 'delivery' : undefined;
  // A burnt subtitle cannot be turned off, moved or paired by the client.
  return { output, burned, available: candidates.size, negotiable: negotiable.size, subtitlePairLimit,
    subtitleIndices: burned === undefined ? [...indices].sort((a, b) => a - b) : [],
    externalSubtitles: burned === undefined ? externalSubtitles.sort((a, b) => a.index - b.index) : [] };
}

/** @param {readonly number[]} indices @param {number | undefined} primary */
function hasPair(indices, primary) {
  return indices.length >= 2 && (primary === undefined || primary < 0 || indices.includes(primary));
}

/** A server-generated rendition cannot switch tracks locally. Jellyfin
 * ignores stream indexes until a particular media source has been selected.
 * @param {{ DefaultAudioStreamIndex?: number, DefaultSubtitleStreamIndex?: number | null }} source
 * @param {number | undefined} audio @param {number | undefined} subtitle */
export function needsTrackSelection(source, audio, subtitle) {
  return audio !== undefined && audio !== source.DefaultAudioStreamIndex ||
    subtitle !== undefined && subtitle !== (source.DefaultSubtitleStreamIndex ?? -1);
}

/** Negotiate a second, edition-pinned plan only when the first loses a possible
 * pair. The server sees a single -1 to disable burning. The original primary
 * stays selected locally and is reported normally when playback starts.
 * @template {{ source: { Id?: string, DefaultSubtitleStreamIndex?: number | null }, subtitles: ReturnType<typeof subtitleDelivery> }} T
 * @param {string | undefined} edition @param {number | undefined} requested @param {boolean | undefined} prefer
 * @param {(edition: string | undefined, separate: boolean) => Promise<T | string>} request
 * A string result identifies the edition to pin before negotiating tracks. */
export async function negotiateSubtitles(edition, requested, prefer, request) {
  /** @param {string | undefined} id @param {boolean} separate */
  async function offer(id, separate) {
    const plan = await request(id, separate);
    if (typeof plan !== 'string') return plan;
    if (id !== undefined || !plan || separate) throw new Error('unsupported');
    // Discovery did not start a player. Only the edition-specific response
    // can supply the session, signed URLs and streams used for playback.
    edition = plan;
    const selected = await request(edition, false);
    if (typeof selected === 'string' || key(selected.source.Id) !== key(edition)) throw new Error('unsupported');
    return selected;
  }
  let first;
  try {
    first = await offer(edition, false);
  } catch (reason) {
    // A server without a subtitle burner may reject the entire first plan.
    // Retrying without the primary is safe only for a known edition.
    if (!prefer || !edition || !(reason instanceof Error) || reason.message !== 'unsupported') throw reason;
    const next = await offer(edition, true);
    if (key(next.source.Id) !== key(edition) || !hasPair(next.subtitles.subtitleIndices, requested)) throw reason;
    return { ...next, primary: requested };
  }
  const { subtitleIndices, burned, available, negotiable } = first.subtitles;
  const primary = requested ?? first.subtitles.output?.index ?? first.source.DefaultSubtitleStreamIndex ?? undefined;
  const missing = primary !== undefined && primary >= 0 && !subtitleIndices.includes(primary);
  // An adaptive manifest can supply both local tracks while PlaybackInfo
  // advertises none. There is no provider stream to separate in that case.
  // A redundant offer may rotate the manifest tickets of the accepted plan.
  if (!available && !missing && burned === undefined) return { ...first, primary };
  if (first.source.Id && (negotiable > 1 || prefer || missing && available > 1) &&
      (burned !== undefined || missing || subtitleIndices.length < 2 ||
      prefer && subtitleIndices.length < available)) {
    try {
      const next = await offer(first.source.Id, true);
      const indices = next.subtitles.subtitleIndices;
      if (key(next.source.Id) === key(first.source.Id) && hasPair(indices, primary) &&
          subtitleIndices.every(index => indices.includes(index))) return { ...next, primary };
    } catch (reason) {
      // A server can reject this alternate profile. Never mask revoked access,
      // cancellation or playback limits with a stale authorization.
      if (!(reason instanceof Error) || reason.message !== 'unsupported') throw reason;
    }
  }
  return { ...first, primary };
}
