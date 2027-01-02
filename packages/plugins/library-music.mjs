// @ts-check
import { readLibraryJson } from './library-read.mjs';

/** @typedef {{ Id: string, Name: string, SortName?: string, Type: string, MediaType?: string, ImageTags?: { Primary?: string },
 * AlbumArtist?: string, AlbumId?: string, Album?: string, Artists?: string[], ProductionYear?: number,
 * ParentIndexNumber?: number, IndexNumber?: number, RunTimeTicks?: number, Chapters?: unknown, SupportsResume?: boolean, NormalizationGain?: number,
 * AlbumNormalizationGain?: number, UserData?: { PlaybackPositionTicks?: number } }} MusicItem */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceTrackEntry} Track */

/** @param {number | undefined} ticks */
function seconds(ticks) {
  const value = Number(ticks);
  return Number.isFinite(value) && value > 0 ? value / 10000000 : 0;
}

/** @param {MusicItem} item @param {string} [albumId] @returns {Track} */
export function musicTrack(item, albumId) {
  return {
    id: item.Id, title: item.Name, albumId: typeof item.AlbumId === 'string' ? item.AlbumId : albumId,
    albumTitle: typeof item.Album === 'string' ? item.Album : undefined,
    ...(Number.isFinite(item.NormalizationGain) ? { replayGainDb: item.NormalizationGain }
      : Number.isFinite(item.AlbumNormalizationGain) ? { replayGainDb: item.AlbumNormalizationGain } : {}),
    artist: Array.isArray(item.Artists) && item.Artists.length && item.Artists.every(value => typeof value === 'string')
      ? item.Artists.join(', ') : typeof item.AlbumArtist === 'string' ? item.AlbumArtist : undefined,
    discNumber: Number.isSafeInteger(item.ParentIndexNumber) ? item.ParentIndexNumber : undefined,
    trackNumber: Number.isSafeInteger(item.IndexNumber) ? item.IndexNumber : undefined,
    duration: seconds(item.RunTimeTicks), position: seconds(item.UserData?.PlaybackPositionTicks),
  };
}

/** @param {Parameters<typeof readLibraryJson>[0]} request @param {string} userId
 * @param {(id: string) => boolean} validId @param {string} search @param {number} offset @param {number} limit
 * @param {AbortSignal} [signal] @param {string} [parent] */
export async function musicGenres(request, userId, validId, search, offset, limit, signal, parent) {
  if (!Number.isSafeInteger(offset) || offset < 0 || typeof search !== 'string') throw new Error('response');
  const query = new URLSearchParams({ UserId: userId, StartIndex: String(offset), Limit: String(limit),
    IncludeItemTypes: 'Audio', Recursive: 'true', SortBy: 'SortName', SortOrder: 'Ascending',
    EnableTotalRecordCount: 'true', EnableUserData: 'false', EnableImages: 'true' });
  if (search.trim()) query.set('SearchTerm', search.trim());
  if (parent) {
    query.set('ParentId', parent);
    query.set('Fields', 'SortName');
  }
  const result = await readLibraryJson(request, (parent ? 'Genres?' : 'MusicGenres?') + query, signal);
  if (!Array.isArray(result?.Items) || !Number.isSafeInteger(result.TotalRecordCount) || result.TotalRecordCount < 0 ||
    result.Items.length > limit || result.StartIndex != null && result.StartIndex !== offset) throw new Error('response');
  const rows = /** @type {MusicItem[]} */ (result.Items);
  const next = offset + rows.length;
  if (!Number.isSafeInteger(next) || (!rows.length && offset < result.TotalRecordCount)) throw new Error('response');
  const seen = new Set();
  for (const row of rows) {
    if (!['MusicGenre', 'Genre'].includes(row?.Type) || parent && row.Type !== 'MusicGenre' ||
      typeof row.Id !== 'string' || row.Id.includes(',') || row.SortName != null && typeof row.SortName !== 'string' ||
      !validId(row.Id) || seen.has(row.Id) || typeof row.Name !== 'string' || !row.Name.trim()) throw new Error('response');
    seen.add(row.Id);
  }
  return { rows, next: next < result.TotalRecordCount ? next : null };
}

/** The server owns the order and whether the seed occurs in the result. Do
 * not fall back to a local shuffle or carry server paths into the queue.
 * @param {Parameters<typeof readLibraryJson>[0]} request @param {string} userId
 * @param {(id: string) => boolean} validId @param {string} seed @param {AbortSignal} [signal] @returns {Promise<Track[]>} */
export async function instantMix(request, userId, validId, seed, signal) {
  if (typeof seed !== 'string' || !validId(seed)) throw new Error('response');
  const query = new URLSearchParams({ UserId: userId, Limit: '200' });
  const result = await readLibraryJson(request, 'Items/' + encodeURIComponent(seed) + '/InstantMix?' + query, signal);
  if (!Array.isArray(result?.Items) || result.Items.length > 200) throw new Error('response');
  const items = /** @type {MusicItem[]} */ (result.Items);
  return items.map(item => {
    if (item?.Type !== 'Audio' || item.MediaType && item.MediaType !== 'Audio'
      || typeof item.Id !== 'string' || !validId(item.Id) || typeof item.Name !== 'string' || !item.Name.trim()) {
      throw new Error('response');
    }
    return musicTrack(item);
  });
}
