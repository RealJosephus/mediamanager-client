// @ts-check
import { companionOwner, companionStem } from '../plugin-sdk/src/companion-names.ts';
import { trackName } from './video-metadata.mjs';

/** @typedef {{ Type?: string, Index?: number, IsExternal?: boolean, IsEncrypted?: boolean, Path?: string, Title?: string, Language?: string }} Stream */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAudioTrack} AudioTrack */

/** Paths are compared only inside the source adapter. No server path is a media URL. */
/** @param {unknown} value */
function physicalPath(value) {
  if (typeof value !== 'string' || /[?#\x00-\x1f]|:\/\//.test(value)) return;
  const windows = /^[a-z]:[\\/]|^\\\\/i.test(value);
  let path = value.replace(/\\/g, '/');
  if (path.split('/').some(part => part === '.' || part === '..')) return;
  if (windows) path = path.toLowerCase();
  const slash = path.lastIndexOf('/');
  if (slash < 0 || !path.slice(slash + 1)) return;
  return { path, directory: path.slice(0, slash + 1), name: path.slice(slash + 1) };
}

/** @param {Stream} stream @returns {AudioTrack} */
export function libraryAudioTrack(stream) {
  const name = trackName(stream);
  const clean = name.title?.replace(/[\p{Cc}\p{Cf}\s]+/gu, ' ').trim();
  const title = clean && !/[\\/:?&#=%<>]/.test(clean) ? clean.slice(0, 100) : undefined;
  const language = name.language && /^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(name.language) ? name.language : undefined;
  return { index: /** @type {number} */ (stream.Index), title, language };
}

/** Group only the audio rows belonging to this edition. The route index names the whole file.
 * @param {unknown} moviePath @param {readonly Stream[]} streams
 */
export function libraryAudio(moviePath, streams) {
  const movie = physicalPath(moviePath);
  /** @type {Map<string, { format: 'mka' | 'flac' | 'dts', tracks: AudioTrack[] }>} */
  const files = new Map();
  const stem = movie ? companionStem(movie.name) : '', owners = new Set([stem]);
  /** @type {AudioTrack[]} */
  const serverOnly = [];
  const seen = new Set(), duplicates = new Set();
  for (const stream of streams) {
    if (seen.has(stream?.Index)) duplicates.add(stream?.Index);
    seen.add(stream?.Index);
  }
  const invalid = new Set();
  for (const stream of streams) {
    if (stream?.Type !== 'Audio' || stream.IsExternal !== true) continue;
    const usable = !stream.IsEncrypted && Number.isSafeInteger(stream.Index) && Number(stream.Index) >= 0 && !duplicates.has(stream.Index);
    // The server can select an indexed row even when this user cannot see its path.
    // A redacted row has no trustworthy physical identity or substream ordinal.
    if (!moviePath || !stream.Path) {
      if (usable) serverOnly.push(libraryAudioTrack(stream));
      continue;
    }
    const file = physicalPath(stream.Path);
    if (!movie || !file || file.directory !== movie.directory || companionOwner(companionStem(file.name), owners) !== stem) continue;
    const format = file.name.split('.').pop()?.toLowerCase();
    if (!usable) {
      invalid.add(file.path);
      continue;
    }
    // The local demuxer supports only these three formats. Other indexed
    // audio (e.g. M4A) can still be selected through the server.
    if (format !== 'mka' && format !== 'flac' && format !== 'dts') {
      serverOnly.push(libraryAudioTrack(stream));
      continue;
    }
    const group = files.get(file.path) ?? { format, tracks: [] };
    group.tracks.push(libraryAudioTrack(stream));
    files.set(file.path, group);
  }
  for (const key of invalid) files.delete(key);
  const grouped = [...files.values()].filter(file => file.format === 'mka' || file.tracks.length === 1)
    .map(file => ({ ...file, tracks: file.tracks.sort((a, b) => a.index - b.index) }));
  return { files: serverOnly.length ? [] : grouped, tracks: [...grouped.flatMap(file => file.tracks), ...serverOnly] };
}
