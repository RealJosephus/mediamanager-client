// @ts-check

const editable = new Set(['Movie', 'Series', 'Season', 'Episode', 'MusicVideo', 'Video', 'Trailer', 'BoxSet',
  'MusicAlbum', 'MusicArtist', 'Audio', 'AudioBook', 'Book', 'Person', 'Photo', 'PhotoAlbum', 'Studio', 'Genre', 'MusicGenre']);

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
