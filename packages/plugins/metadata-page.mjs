// @ts-check

import { localize } from './localize.mjs';
import subtitleLabels from './subtitle-labels.mjs';
import lyricLabels from './lyric-labels.mjs';
import deletionLabels from './deletion-labels.mjs';

const editable = new Set(['Movie', 'Series', 'Season', 'Episode', 'MusicVideo', 'Video', 'Trailer', 'BoxSet',
  'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook', 'Book', 'Person', 'Photo', 'PhotoAlbum', 'Folder', 'Studio', 'Genre', 'MusicGenre']);
const videos = new Set(['Movie', 'Episode', 'MusicVideo', 'Video', 'Trailer']);
const mediaTypes = new Set([...videos, 'Series', 'Season', 'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook',
  'Book', 'Photo', 'PhotoAlbum', 'Folder']);
export const subtitlePrefix = 'metadata:subtitles:';
export const lyricPrefix = 'metadata:lyrics:';
export const managePrefix = 'metadata:manage:';
export const deletePrefix = 'metadata:delete:';

/** @param {Record<string, any> | undefined} policy */
export function deletionGrant(policy) {
  return !!policy && !policy.IsDisabled && (policy.EnableContentDeletion === true ||
    Array.isArray(policy.EnableContentDeletionFromFolders) && policy.EnableContentDeletionFromFolders.some(validMetadataId));
}

/** @param {Record<string, any>} row */
export function mediaDeletionPage(row) {
  return mediaTypes.has(row.Type) && metadataPage(row) && !row.IsMissing && !row.IsVirtualItem && !row.IsLiveStream
    ? deletePrefix + row.Id : undefined;
}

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

/** Linked servers publish separate search/download and file removal grants.
 * The administrator fallback only applies to an absent flag.
 * @param {Record<string, any> | undefined} policy @param {boolean} linked */
export function subtitleGrants(policy, linked) {
  const admin = policy?.IsAdministrator === true;
  const download = linked ? (policy?.EnableSubtitleDownloading ?? admin) === true
    : admin || policy?.EnableSubtitleManagement === true;
  const remove = linked ? (policy?.EnableSubtitleManagement ?? admin) === true : admin;
  return { download, remove };
}

/** @param {Record<string, any>} row @param {Record<string, any>} policy @param {boolean} linked
 * @param {string} [locale] @returns {Pick<import('../plugin-sdk/src/index.ts').SourceMediaCard, 'metadataPage' | 'metadataPageLabel'>} */
export function itemEditor(row, policy, linked, locale) {
  if (policy.IsDisabled) return {};
  if (policy.IsAdministrator === true) return { metadataPage: metadataPage(row) };
  if (deletionGrant(policy) && row.CanDelete !== false && mediaDeletionPage(row)) {
    return { metadataPage: managePrefix + row.Id, metadataPageLabel: localize(deletionLabels, locale ?? 'en-US')('Manage item') };
  }
  if (!linked && policy.EnableLyricManagement === true) {
    const lyrics = lyricPage(row);
    if (lyrics) return { metadataPage: lyrics, metadataPageLabel: localize(lyricLabels, locale ?? 'en-US')('Manage lyrics') };
  }
  const grants = subtitleGrants(policy, linked);
  if (!grants.download && !grants.remove) return {};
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
