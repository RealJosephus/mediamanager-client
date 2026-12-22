// @ts-check

/** @typedef {{ Id: string, Name: string, Type: string, MediaType?: string, ImageTags?: { Primary?: string },
 * AlbumArtist?: string, AlbumId?: string, Album?: string, Artists?: string[], ProductionYear?: number,
 * ParentIndexNumber?: number, IndexNumber?: number, RunTimeTicks?: number, Chapters?: unknown, NormalizationGain?: number,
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

/** The server owns the order and whether the seed occurs in the result. Do
 * not fall back to a local shuffle or carry server paths into the queue.
 * @param {(path: string) => Promise<Response>} request @param {string} userId
 * @param {(id: string) => boolean} validId @param {string} seed @returns {Promise<Track[]>} */
export async function instantMix(request, userId, validId, seed) {
  if (typeof seed !== 'string' || !validId(seed)) throw new Error('response');
  const query = new URLSearchParams({ UserId: userId, Limit: '200' });
  const result = await (await request('Items/' + encodeURIComponent(seed) + '/InstantMix?' + query)).json();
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
