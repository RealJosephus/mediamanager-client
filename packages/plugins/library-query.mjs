// @ts-check
import { cardPage, checkedId, record, validId } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryRequest} Query */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {Record<string, any>} Row */

/** @type {Record<View['kind'], string>} */
const contents = {
  movies: 'Movie', series: 'Series', music: 'MusicAlbum,MusicArtist,Audio', books: 'Book', audiobooks: 'AudioBook',
  photos: 'Photo,PhotoAlbum', 'home-videos': 'Video,Photo,PhotoAlbum', 'music-videos': 'MusicVideo',
  collections: 'BoxSet', playlists: 'Playlist', 'live-tv': 'TvChannel', mixed: '', folders: '',
};
/** @type {Partial<Record<Query['tab'], string>>} */
const itemTypes = {
  movies: 'Movie', series: 'Series', episodes: 'Episode', collections: 'BoxSet', playlists: 'Playlist', albums: 'MusicAlbum',
  songs: 'Audio', books: 'Book', photos: 'Photo', 'photo-albums': 'PhotoAlbum', videos: 'Video', 'music-videos': 'MusicVideo',
  audiobooks: 'AudioBook', trailers: 'Trailer', mixed: 'Movie,Series',
};
/** @type {Partial<Record<Query['tab'], [string, Card['kind']]>>} */
const named = {
  genres: ['Genres', 'genre'], persons: ['Persons', 'person'], artists: ['Artists', 'artist'],
  'album-artists': ['Artists/AlbumArtists', 'artist'], authors: ['Persons', 'author'], studios: ['Studios', 'studio'], tags: ['Tags', 'tag'],
};
const sorts = { title: 'SortName', 'date-added': 'DateCreated', release: 'PremiereDate', year: 'ProductionYear',
  rating: 'CommunityRating', recent: 'DatePlayed', duration: 'Runtime', random: 'Random', order: 'IndexNumber' };

/** The home shelf is the first page of the same movie or series library.
 * @param {URLSearchParams} params @param {'movies' | 'series'} kind
 * @param {NonNullable<Query['sort']>} sort @param {boolean} descending @param {boolean} variant */
export function videoLibraryQuery(params, kind, sort, descending, variant) {
  if (!Object.hasOwn(sorts, sort)) throw new Error('request');
  params.set('IncludeItemTypes', kind === 'series' ? 'Series' : 'Movie');
  // Emby sorts by rating without including it in the response by default.
  // Jellyfin returns it automatically and does not declare this ItemFields value.
  if (variant && sort === 'rating') params.set('Fields', params.get('Fields') + ',CommunityRating');
  const direction = descending ? 'Descending' : 'Ascending';
  const tie = sort !== 'title' && sort !== 'random' && sort !== 'order';
  params.set('SortBy', sorts[sort] + (tie ? ',SortName' : ''));
  params.set('SortOrder', direction + (tie ? ',Ascending' : ''));
  if (sort === 'release') {
    params.set('MaxPremiereDate', new Date().toISOString());
    params.set('IsMissing', 'false');
  }
}

/**
 * @param {{variant: boolean; userId: string; views: View[]; hideMissing: boolean; hidePlayed: boolean;
 *   query: Query; get(path: string): Promise<any>; map(row: Row, kind?: Card['kind']): Card | undefined}} input
 * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceCardPage>}
 */
export async function fetchLibrary({ variant, userId, views, hideMissing, hidePlayed, query, get, map }) {
  const view = views.find(row => row.id === query.viewId);
  if (!view || !view.tabs.includes(query.tab)) throw new Error('forbidden');
  const { tab, limit, filters = {}, offset, search, letter, descending } = query;
  const sort = query.sort ?? view.defaultSort;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0 ||
      !Object.hasOwn(sorts, sort) || letter && (sort !== 'title' || !/^[#A-Z]$/.test(letter))) throw new Error('request');
  const params = new URLSearchParams({
    UserId: userId, ParentId: checkedId(query.parentId ?? view.id), StartIndex: String(offset),
    Fields: 'Overview,ProviderIds,ParentId,CanDownload,ProductionYear,PremiereDate,EndDate,DateCreated', EnableTotalRecordCount: 'true', EnableUserData: 'true',
    EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop,Logo', ImageTypeLimit: '1',
    SortBy: sorts[sort], SortOrder: descending ? 'Descending' : 'Ascending',
  });
  if (limit) params.set('Limit', String(limit));
  if (tab !== 'folders') params.set('Recursive', 'true');
  else params.set('Fields', params.get('Fields') + ',ChildCount');
  if (search?.trim()) params.set('SearchTerm', search.trim());
  let path = 'Users/' + encodeURIComponent(userId) + '/Items';
  const spoken = variant && view.kind === 'audiobooks';
  const group = named[spoken && tab === 'authors' ? 'artists' : tab];
  let types = tab === 'videos' && view.kind === 'movies' ? 'Movie' : itemTypes[tab] ?? contents[view.kind];
  const spokenTitles = spoken && tab === 'audiobooks';
  if (spokenTitles) types = 'MusicAlbum,Audio';
  if (!variant && view.kind === 'books' && (tab === 'favorites' || tab === 'suggestions')) types = 'Book,AudioBook';
  if (group) {
    path = group[0];
    if (tab === 'genres' && (view.kind === 'music' || spoken)) path = 'MusicGenres';
    if (tab === 'authors' && !spoken) params.set('PersonTypes', 'Author');
    if (tab === 'artists' || tab === 'album-artists' || spoken) types = 'Audio,MusicAlbum';
    params.set('Fields', 'ItemCounts');
  } else if (tab === 'folders') types = view.kind === 'photos' ? 'Photo,PhotoAlbum,Folder' : '';
  else if (tab === 'upcoming') { path = 'Shows/Upcoming'; types = ''; }
  else if (tab === 'favorites') params.set('IsFavorite', 'true');
  else if (tab === 'suggestions') {
    params.set('SortBy', 'Random');
    if (hidePlayed) params.set('IsPlayed', 'false');
  }
  if (!group && (spokenTitles || types.includes('AudioBook') || tab === 'folders' && (spoken || view.kind === 'books')))
    params.set('Fields', params.get('Fields') + ',Chapters');
  if (types) params.set('IncludeItemTypes', types);
  if ((tab === 'series' || tab === 'movies') && tab === view.kind) videoLibraryQuery(params, tab, sort, !!descending, variant);
  else if (sort === 'release' && (tab === 'episodes' || types === 'Movie' && view.kind === 'movies')) {
    params.set('MaxPremiereDate', new Date().toISOString());
    params.set('IsMissing', 'false');
  }
  if (hideMissing && types === 'Episode') params.set('IsMissing', 'false');
  for (const [field, name] of Object.entries({ genreId: 'GenreIds', studioId: 'StudioIds', tagId: 'TagIds', personId: 'PersonIds', artistId: 'ArtistIds' })) {
    const id = filters[/** @type {keyof typeof filters} */ (field)];
    if (id !== undefined) params.set(name, checkedId(id));
  }
  if (typeof filters.played === 'boolean') params.set('IsPlayed', String(filters.played));
  if (typeof filters.favorite === 'boolean') params.set('IsFavorite', String(filters.favorite));
  if (filters.resumable) params.set('Filters', 'IsResumable');
  if (filters.year !== undefined && Number.isInteger(filters.year)) params.set('Years', String(filters.year));
  if (filters.rating) params.set('OfficialRatings', filters.rating);
  if (filters.ultraHd) params.set('Is4K', 'true');
  if (filters.hdr && variant) params.set('IsHDR', 'true');
  if (view.collectionGrouping === 'optional' && typeof filters.groupCollections === 'boolean') {
    params.set('GroupItemsIntoCollections', String(filters.groupCollections));
  }
  const alphabetical = sort === 'title' && !['suggestions', 'upcoming'].includes(tab);
  let start = offset;
  if (letter && alphabetical) {
    if (variant) {
      // A prefix jump changes the window in the full list. The count requests never load a second page of media.
      const count = async (prefix = '') => {
        const sizeQuery = new URLSearchParams(params.toString());
        sizeQuery.set('StartIndex', '0'); sizeQuery.set('Limit', '0');
        if (prefix) sizeQuery.set('NameStartsWithOrGreater', prefix);
        const total = record(await get(path + '?' + sizeQuery)).TotalRecordCount;
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('response');
        return Number(total);
      };
      const total = await count(), rest = letter === '#' || !total ? total : await count(letter);
      start = Math.max(0, Math.min(total - 1, descending ? rest : total - rest));
      params.set('StartIndex', String(start));
    } else if (letter === '#') params.set('NameLessThan', 'A');
    else params.set('NameStartsWith', letter);
  }
  const read = async (/** @type {number} */ at, /** @type {number} */ count) => cardPage(await get(path + '?' + params), at, count, row => {
    // Both releases also expose stand-alone M4Bs as Audio under ordinary
    // folders. Only the server can say whether a track belongs to an album.
    if (spokenTitles && row.Type === 'Audio' && validId(row.AlbumId)) return;
    if (!group && (view.kind === 'photos' || tab === 'photos' || tab === 'photo-albums') &&
        !['Photo', 'PhotoAlbum', 'Folder'].includes(row.Type)) return;
    return map(row, spoken && row.Type === 'Audio' ? 'audiobook' : group?.[1]);
  });
  let page = await read(start, limit);
  if (spokenTitles) {
    const entries = [...page.entries];
    // The paging token is a server row offset, including suppressed parts.
    // Do not guess a displayed total from the number of chapters on disk.
    while (page.next !== null && limit > entries.length && sort !== 'random') {
      const count = limit - entries.length;
      params.set('StartIndex', String(page.next));
      params.set('Limit', String(count));
      page = await read(page.next, count);
      entries.push(...page.entries);
    }
    page = { entries, next: page.next, total: undefined };
  }
  return { ...page, start, alphabet: alphabetical ? variant ? 'jump' : 'filter' : undefined,
    next: tab === 'suggestions' || sort === 'random' ? null : page.next };
}
