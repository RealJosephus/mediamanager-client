import type { SourceAudioTrack, SourceCompanionAudio, SourcePreparedStream } from '@mediamanager/plugin-sdk';

// Keep indices stable when the next audio file has a different number of
// tracks. Reserve the low range for the original demuxer's stream indices.
const embeddedLimit = 0x1000000, stride = 0x10000;
export const companionSubtitleBase = 0x40000000;
const fileLimit = (companionSubtitleBase - embeddedLimit) / stride;

/** Bind edition indices to a single decoder load. An ordered list without
 * container indices is usable only when the entire order is consistent.
 * With no edition list the decoder itself supplies the stable indices. */
export function mapSourceTracks<T extends { id: number }>(tracks: readonly T[], indices: readonly number[] | undefined,
  indexOf: (track: T) => number | undefined): Map<number, number> {
  const known = tracks.map(track => indexOf(track));
  const ordered = indices?.length === tracks.length && known.every((index, i) => index === undefined || index === indices[i]);
  function counts(values: readonly number[]) {
    const result = new Map<number, number>();
    for (const value of values) result.set(value, (result.get(value) ?? 0) + 1);
    return result;
  }
  const source = indices && counts(indices);
  const decoder = counts(tracks.map(track => track.id));
  const resolved = known.map((index, i) => index === undefined && ordered ? indices?.[i] : index);
  const matches = counts(resolved.filter((index): index is number => index !== undefined));
  const mapping = new Map<number, number>();
  for (const [ordinal, { id }] of tracks.entries()) {
    const index = resolved[ordinal];
    if (index === undefined || !Number.isSafeInteger(index) || index < 0 || !Number.isSafeInteger(id)
      || source && source.get(index) !== 1 || decoder.get(id) !== 1 || matches.get(index) !== 1) continue;
    mapping.set(index, id);
  }
  return mapping;
}

export function validDecoderTracks(stream: SourcePreparedStream) {
  if (stream.decoderTracks === undefined) return !stream.externalSubtitles?.some(item => item.format === 'idx' || item.vobSub !== undefined);
  if (stream.playMethod !== 'DirectPlay' || stream.isHls || stream.isLive || stream.protectedContent || stream.matroskaWindows
    || stream.separateVideo || stream.serverAudioSelection || stream.externalAudio || stream.audioIndex !== undefined
    || stream.audioIndices.length || stream.audioTracks.length) return false;
  try {
    const root = new URL(stream.url);
    const sameOrigin = (address: string) => {
      const url = new URL(address);
      return (url.protocol === 'https:' || url.protocol === 'http:') && url.origin === root.origin &&
        !url.username && !url.password && !url.hash;
    };
    const files = stream.decoderTracks.audioFiles;
    const pairs = new Map<string, { url: string; tracks: Set<number> }>();
    for (const { url, format, vobSub } of stream.externalSubtitles) {
      if (format !== 'idx') {
        if (vobSub !== undefined) return false;
        continue;
      }
      if (!vobSub || !sameOrigin(vobSub.url) || vobSub.url === url || !Number.isInteger(vobSub.track)
        || vobSub.track < 0 || vobSub.track >= 32) return false;
      const pair = pairs.get(url) ?? { url: vobSub.url, tracks: new Set<number>() };
      if (pair.url !== vobSub.url || pair.tracks.has(vobSub.track)) return false;
      pair.tracks.add(vobSub.track);
      pairs.set(url, pair);
    }
    const subtitles = new Set(stream.subtitleIndices);
    return sameOrigin(stream.url) && !stream.fallbackUrl && Array.isArray(files) && files.length <= fileLimit &&
      files.every(file => sameOrigin(file.url) && typeof file.title === 'string' && !!file.title.trim()
        && ['mka', 'flac', 'dts'].includes(file.format)) &&
      new Set(files.map(file => file.url)).size === files.length &&
      subtitles.size === stream.subtitleIndices.length && subtitles.size === stream.externalSubtitles.length &&
      stream.externalSubtitles.every(entry => sameOrigin(entry.url) && Number.isSafeInteger(entry.index)
        && entry.index >= companionSubtitleBase && subtitles.delete(entry.index));
  } catch { return false; }
}

function sameResource(before: string | undefined, after: string | undefined) {
  if (!before || !after) return before === after;
  try {
    const first = new URL(before), second = new URL(after);
    return first.origin === second.origin && first.pathname === second.pathname;
  } catch { return false; }
}

export function sameDecoderFiles(previous: SourcePreparedStream, next: SourcePreparedStream) {
  const before = previous.decoderTracks?.audioFiles, after = next.decoderTracks?.audioFiles;
  if (!before || !after) return !before && !after;
  return sameResource(previous.url, next.url) && before.length === after.length &&
    before.every((file, i) => file.title === after[i]?.title && file.format === after[i]?.format && sameResource(file.url, after[i]?.url))
    && previous.externalSubtitles.length === next.externalSubtitles.length &&
    previous.externalSubtitles.every((entry, i) => {
      const other = next.externalSubtitles[i];
      return other && sameResource(entry.url, other.url) && sameResource(entry.vobSub?.url, other.vobSub?.url) &&
        entry.index === other.index && entry.format === other.format && entry.language === other.language &&
        entry.title === other.title && entry.vobSub?.track === other.vobSub?.track &&
        entry.isDefault === other.isDefault && entry.isForced === other.isForced;
    });
}

export function audioFileIndex(file: number, ordinal: number) {
  if (!Number.isInteger(file) || !Number.isInteger(ordinal) || file < 0 || file >= fileLimit || ordinal < 0 || ordinal >= stride)
    throw new RangeError('Audio file or track is out of range');
  return embeddedLimit + file * stride + ordinal;
}

export function audioFileAt(files: readonly SourceCompanionAudio[], index?: number) {
  if (index === undefined || index < embeddedLimit) return;
  const number = Math.floor((index - embeddedLimit) / stride);
  const file = files[number];
  if (!file || !Number.isSafeInteger(index)) throw Error('Audio file is unavailable');
  return { file, number, ordinal: (index - embeddedLimit) % stride };
}

type Track = { title?: string | null; language?: string | null };
export function decoderAudioRows(files: readonly SourceCompanionAudio[], main: readonly (Track & { index?: number })[],
  loaded: (file: number) => readonly Track[] | undefined): SourceAudioTrack[] {
  const rows: SourceAudioTrack[] = main.map(({ index, title, language }, i) => {
    if (index !== undefined && (!Number.isSafeInteger(index) || index < 0 || index >= embeddedLimit)) throw Error('Invalid audio stream');
    return { index: index ?? i, title: title ?? undefined, language: language ?? undefined };
  });
  if (new Set(rows.map(row => row.index)).size !== rows.length) throw Error('Duplicate audio stream');
  files.forEach((file, number) => {
    const tracks = loaded(number);
    // A file choice is expanded only after a decoder has opened that file.
    if (!tracks?.length) rows.push({ index: audioFileIndex(number, 0), title: file.title });
    else tracks.forEach(({ title, language }, ordinal) => {
      const suffix = title && title !== file.title ? title : tracks.length > 1 ? String(ordinal + 1) : undefined;
      rows.push({ index: audioFileIndex(number, ordinal), title: suffix ? file.title + ' · ' + suffix : file.title,
        language: language ?? undefined });
    });
  });
  return rows;
}
