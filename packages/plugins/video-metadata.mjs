// @ts-check
import { key } from './presentation-cards.mjs';

/** @param {Record<string, unknown>} source */
export function placeholderSource(source) {
  const type = source.Type;
  return !!source.IsPlaceHolder || !!source.IsPlaceholder || type === 2 ||
    typeof type === 'string' && /^(?:placeholder|2)$/i.test(type.trim());
}

/** The library player does not own a tuner lease. Only the live channel
 * workflow can open, report and release those handles.
 * @param {Record<string, unknown>} source */
export function independentSource(source) {
  return !placeholderSource(source) && !source.RequiresOpening && !source.RequiresClosing && !source.LiveStreamId;
}

/** A recording that follows a writer can play without a tuner but does not
 * have a stable length, index or final byte range.
 * @param {Record<string, unknown>} source */
export function staticSource(source) {
  return independentSource(source) && !source.IsInfiniteStream;
}

/** @param {{Id?: unknown}[]} sources @param {unknown} id */
export function uniqueMediaSource(sources, id) {
  const expected = key(id);
  return Boolean(expected) && sources.filter(source => key(source?.Id) === expected).length === 1;
}

/**
 * The ordinal among streams of a given kind determines which physical track
 * the decoder opens. Never compress a partial mapping or accept an index
 * shared with a different stream, including sidecars.
 * @param {readonly { Type?: string, Index?: number, IsExternal?: boolean }[]} streams
 * @param {'Audio' | 'Subtitle'} type
 * @returns {number[]}
 */
export function embeddedIndices(streams, type) {
  /** @type {Set<number | undefined>} */
  const seen = new Set();
  /** @type {Set<number>} */
  const embedded = new Set();
  for (const stream of streams) {
    const index = stream.Index;
    if (stream.Type === type && !stream.IsExternal) {
      if (typeof index !== 'number' || !Number.isSafeInteger(index) || index < 0 || seen.has(index)) return [];
      embedded.add(index);
    } else if (index !== undefined && embedded.has(index)) return [];
    seen.add(index);
  }
  return [...embedded].sort((a, b) => a - b);
}

/** @param {unknown} value */
export function label(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }

/** @param {Record<string, any>} row @param {Record<string, any>[]} streams */
export function trackSummaries(row, streams) {
  /** @type {import('../plugin-sdk/src/index.ts').SourceTrackSummary[]} */
  const tracks = [];
  const seen = new Set();
  for (const stream of streams) {
    const index = stream.Index;
    if (!Number.isSafeInteger(index) || index < 0 || !['Audio', 'Subtitle'].includes(stream.Type)) continue;
    const kind = /** @type {'audio' | 'subtitle'} */ (stream.Type === 'Audio' ? 'audio' : 'subtitle');
    const key = kind + ':' + index;
    if (seen.has(key)) continue;
    seen.add(key);
    const preferred = kind === 'audio' ? row.DefaultAudioStreamIndex : row.DefaultSubtitleStreamIndex;
    tracks.push({ index, kind, ...trackName(stream), hearingImpaired: stream.IsHearingImpaired === true,
      channelLayout: label(stream.ChannelLayout), codec: label(stream.Codec),
      channels: Number.isSafeInteger(stream.Channels) && stream.Channels >= 0 ? stream.Channels : undefined,
      default: preferred == null ? stream.IsDefault === true : index === preferred,
      forced: stream.IsForced === true, external: stream.IsExternal === true });
  }
  return tracks;
}

/** Keep language variants in external track names such as zh-Hant.Traditional. @param {Record<string, unknown>} stream */
export function trackName(stream) {
  let language = label(stream.Language);
  // Subtitles in the same language may have different translators or editions.
  const subtitle = stream.Type === 'Subtitle';
  const name = label(stream.Title);
  let title = name ?? (subtitle || !language || language === 'und' ? label(stream.DisplayTitle) : undefined);
  if (!title || !subtitle && /^(?:sound|audio|subtitle|text)(?: media)? ?handler$/i.test(title)) return { language };
  // Jellyfin builds DisplayTitle from stream properties when a track has no name.
  // Keep additional information such as Dolby Atmos and leave explicit names alone.
  if (!subtitle && !name) {
    const fields = [label(stream.Codec)?.toLowerCase(), label(stream.ChannelLayout)?.toLowerCase(),
      stream.IsDefault === true ? 'default' : undefined];
    title = title.split(' - ').filter(part => !fields.includes(part.toLowerCase())).join(' - ');
    if (!title) return { language };
  }
  const tag = /^([a-z]{2,3}(?:-[a-z]{4})?(?:-[a-z]{2}|-\d{3})?)(?:\.(.+))?$/i.exec(title);
  if (tag?.[1] && language) {
    try {
      const base = new Intl.Locale(language);
      const named = new Intl.Locale(tag[1]);
      if (base.language === named.language) {
        if (named.script || named.region) language = named.baseName;
        if (!subtitle) {
          title = tag[2];
          if (named.script === 'Hans' && title === 'Simplified' || named.script === 'Hant' && title === 'Traditional') title = undefined;
        }
      }
    } catch { /* A nonstandard server tag is still useful as a title. */ }
  }
  return { language, title };
}

/**
 * Keep the original display order and enrich duplicate names with their provider IDs.
 * @param {unknown} genreItems @param {unknown} studios
 * @param {(id: any) => boolean} validId @param {unknown} [genreNames]
 */
export function videoTerms(genreItems, studios, validId, genreNames) {
  /** @param {unknown} entries */
  function collect(entries) {
    /** @type {Map<string, string | undefined>} */
    const terms = new Map();
    if (Array.isArray(entries)) for (const entry of entries) {
      const name = label(entry?.Name ?? entry?.name ?? entry), id = entry?.Id ?? entry?.id;
      if (name) terms.set(name, validId(id) ? String(id) : terms.get(name));
    }
    return Array.from(terms, ([name, id]) => ({ name, id }));
  }
  const items = collect(genreItems);
  const names = Array.isArray(genreNames) ? genreNames.flatMap(name => label(name) ?? []) : [];
  return { genres: [...new Set([...names, ...items.map(item => item.name)])], genreItems: items, studios: collect(studios) };
}
