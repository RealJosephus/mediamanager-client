// @ts-check

import { localize } from './localize.mjs';
import subtitleLabels from './subtitle-labels.mjs';
import lyricLabels from './lyric-labels.mjs';

const editable = new Set(['Movie', 'Series', 'Season', 'Episode', 'MusicVideo', 'Video', 'Trailer', 'BoxSet',
  'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook', 'Book', 'Person', 'Photo', 'PhotoAlbum', 'Folder', 'Studio', 'Genre', 'MusicGenre']);
const videos = new Set(['Movie', 'Episode', 'MusicVideo', 'Video', 'Trailer']);
export const subtitlePrefix = 'metadata:subtitles:';
export const lyricPrefix = 'metadata:lyrics:';

/** @param {Record<string, any>} row */
export function lyricPage(row) {
  return (row.Type === 'Audio' || row.Type === 'AudioBook') && metadataPage(row) && !row.IsLiveStream
    ? lyricPrefix + row.Id : undefined;
}

/** @param {Record<string, any>} row */
export function subtitlePage(row) {
  return videos.has(row.Type) && metadataPage(row) && !row.IsLiveStream && !row.IsVirtualItem
    ? subtitlePrefix + row.Id : undefined;
}

/** @param {Record<string, any>} row @param {Record<string, any>} policy @param {boolean} linked
 * @param {string} [locale] @returns {Pick<import('../plugin-sdk/src/index.ts').SourceMediaCard, 'metadataPage' | 'metadataPageLabel'>} */
export function itemEditor(row, policy, linked, locale) {
  if (policy.IsDisabled) return {};
  if (policy.IsAdministrator === true) return { metadataPage: metadataPage(row) };
  if (linked) return {};
  if (policy.EnableLyricManagement === true) {
    const lyrics = lyricPage(row);
    if (lyrics) return { metadataPage: lyrics, metadataPageLabel: localize(lyricLabels, locale ?? 'en-US')('Manage lyrics') };
  }
  if (policy.EnableSubtitleManagement !== true) return {};
  const page = subtitlePage(row);
  return page ? { metadataPage: page, metadataPageLabel: localize(subtitleLabels, locale ?? 'en-US')('Manage subtitles') } : {};
}

/** @param {Record<string, any>} row */
export function metadataPage(row) {
  return typeof row.Id === 'string' && editable.has(row.Type) && !row.IsPlaceHolder
    && row.LocationType !== 'Virtual' && (!row.ChannelId || /^[0-]+$/.test(row.ChannelId))
    && validMetadataId(row.Id) ? 'metadata:' + row.Id : undefined;
}

/** @param {unknown} id @returns {id is string} */
export function validMetadataId(id) {
  return typeof id === 'string' && /^(?:[0-9a-f]{32}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[1-9]\d{0,18})$/i.test(id);
}
