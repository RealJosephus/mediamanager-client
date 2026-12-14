// @ts-check
import { cardPage } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceSearchGroup} Group */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSearchRequest} Query */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {NonNullable<import('../plugin-sdk/src/index.ts').SourcePresentation['search']>} Search */

/** @type {Record<Group, string>} */
const types = { movies: 'Movie', series: 'Series', episodes: 'Episode', persons: 'Person', studios: 'Studio',
  artists: 'MusicArtist', albums: 'MusicAlbum', songs: 'Audio', books: 'Book,AudioBook', videos: 'Video,MusicVideo',
  photos: 'Photo,PhotoAlbum', channels: 'TvChannel', programs: 'Program' };

/** @param {View[]} views @param {boolean} live @param {boolean} variant @param {boolean} recent @returns {Search} */
export function searchable(views, live, variant, recent) {
  const available = new Set(views.map(view => view.kind));
  const mixed = available.has('mixed') || available.has('folders');
  /** @type {Group[]} */
  const groups = [];
  if (mixed || available.has('movies')) groups.push('movies');
  if (mixed || available.has('series')) groups.push('series', 'episodes');
  if (groups.length) groups.push('persons', 'studios');
  if (mixed || available.has('music')) groups.push('artists', 'albums', 'songs');
  if (mixed || available.has('books') || available.has('audiobooks')) groups.push('books');
  if (mixed || available.has('photos') || available.has('home-videos')) groups.push('photos');
  if (mixed || available.has('home-videos') || available.has('music-videos')) groups.push('videos');
  if (live && available.has('live-tv')) groups.push('channels', 'programs');
  return { groups, empty: recent ? 'recent' : variant ? 'none' : 'suggestions', shortTermHint: variant };
}

/** @param {{variant: boolean; userId: string; query: Query; search: Search; hideMissing: boolean;
 *   get(path: string): Promise<any>; map(row: Record<string, any>, kind?: Card['kind']): Card | undefined}} input */
export async function searchItems({ variant, userId, query, search, hideMissing, get, map }) {
  const { offset, limit, group } = query, term = query.text.trim();
  if (group && !search.groups.includes(group) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 800 || term.includes('//')) throw new Error('request');
  const params = new URLSearchParams({ UserId: userId, StartIndex: String(offset), Limit: String(limit),
    Recursive: 'true', EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop,Logo', ImageTypeLimit: '1',
    Fields: 'Overview,ParentId,ProviderIds,CanDownload,ProductionYear,PremiereDate,EndDate', EnableUserData: 'true', EnableTotalRecordCount: 'true' });
  let path = 'Users/' + encodeURIComponent(userId) + '/Items';
  /** @type {Card['kind'] | undefined} */
  let kind;
  if (!term) {
    if (search.empty === 'none' || offset || group) return { entries: [], next: null };
    params.set('Limit', '20');
    if (search.empty === 'recent') {
      params.set('WasSearched', 'true'); params.set('SortBy', 'DateLastSearched'); params.set('SortOrder', 'Descending');
    } else {
      const included = search.groups.filter(value => ['movies', 'series', 'artists'].includes(value));
      if (!included.length) return { entries: [], next: null };
      params.set('IncludeItemTypes', included.map(value => types[value]).join(','));
      params.set('SortBy', 'IsFavoriteOrLiked,Random');
    }
  } else {
    params.set('SearchTerm', term);
    if (!variant && group === 'persons') {
      path = 'Persons'; params.set('ExcludePersonTypes', 'Artist,AlbumArtist'); kind = 'person';
    } else if (!variant && group === 'studios') { path = 'Studios'; kind = 'studio'; }
    else if (!variant && group === 'artists') { path = 'Artists'; kind = 'artist'; }
    else if (!variant && group === 'programs') { path = 'LiveTv/Programs'; kind = 'program'; }
    else {
      if (group) params.set('IncludeItemTypes', types[group]);
      if (hideMissing && group === 'episodes') params.set('IsMissing', 'false');
      if (variant) params.set('GroupProgramsBySeries', 'true');
    }
  }
  const page = cardPage(await get(path + '?' + params), offset, limit, value => {
    const card = map(value, kind);
    if (group === 'photos' && card?.kind !== 'photo' && card?.kind !== 'photo-album') return;
    return card;
  });
  return term ? page : { ...page, next: null };
}
