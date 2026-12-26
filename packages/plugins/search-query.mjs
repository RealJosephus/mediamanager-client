// @ts-check
import { cardPage } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceSearchGroup} Group */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSearchRequest} Query */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceMediaCard} Card */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {NonNullable<import('../plugin-sdk/src/index.ts').SourcePresentation['search']>} Search */

/** @type {Record<Group, string>} */
const types = { movies: 'Movie', series: 'Series', seasons: 'Season', episodes: 'Episode', collections: 'BoxSet', persons: 'Person', studios: 'Studio',
  artists: 'MusicArtist', albums: 'MusicAlbum', songs: 'Audio', books: 'Book,AudioBook', videos: 'Video,MusicVideo',
  photos: 'Photo,PhotoAlbum', channels: 'TvChannel', programs: 'Program' };

/** @param {View[]} views @param {boolean} live @param {boolean} variant @param {boolean} recent @returns {Search} */
export function searchable(views, live, variant, recent) {
  const available = new Set(views.map(view => view.kind));
  const mixed = available.has('mixed') || available.has('folders');
  /** @type {Group[]} */
  const groups = [];
  if (mixed || available.has('movies')) groups.push('movies');
  if (mixed || available.has('series')) groups.push('series', 'seasons', 'episodes');
  if (mixed || available.has('collections') || available.has('movies')) groups.push('collections');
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
  const excluded = term && !group ? query.excludeGroups ?? [] : [];
  if (group && !search.groups.includes(group) || !Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 800 || term.includes('//')) throw new Error('request');
  const params = new URLSearchParams({ UserId: userId, StartIndex: String(offset), Limit: String(limit),
    Recursive: 'true', EnableImages: 'true', EnableImageTypes: 'Primary,Thumb,Backdrop,Logo', ImageTypeLimit: '1',
    Fields: 'Overview,ParentId,ProviderIds,CanDownload,ProductionYear,PremiereDate,EndDate', EnableUserData: 'true', EnableTotalRecordCount: 'true' });
  let path = 'Users/' + encodeURIComponent(userId) + '/Items';
  const books = search.groups.includes('books');
  if (books && (group === 'books' || !group && !excluded.includes('books')))
    params.set('Fields', params.get('Fields') + ',Chapters');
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
    else {
      // The guide's Programs endpoint ignores SearchTerm. Jellyfin Web uses
      // the repository kind in Items even though the response says Program.
      if (group) params.set('IncludeItemTypes', !variant && group === 'programs' ? 'LiveTvProgram'
        : variant && group === 'books' ? 'Book,Audio,MusicAlbum' : types[group]);
      else if (excluded.length) {
        // Spoken titles and music share the same wire types. Keep their common page cursor.
        const omit = excluded.filter(key => Object.hasOwn(types, key) &&
          !(variant && books && !excluded.includes('books') && (key === 'albums' || key === 'songs')));
        if (omit.length) params.set('ExcludeItemTypes', omit.map(key => !variant && key === 'programs' ? 'LiveTvProgram'
          : variant && key === 'books' ? 'Book' : types[key]).join(','));
      }
      if (hideMissing && group === 'episodes') params.set('IsMissing', 'false');
      if (variant) params.set('GroupProgramsBySeries', 'true');
    }
  }
  const page = cardPage(await get(path + '?' + params), offset, limit, value => {
    const card = map(value, kind);
    if (group === 'programs' && card?.kind !== 'program' || group === 'channels' && card?.kind !== 'channel') return;
    if (card?.kind === 'program' && excluded.includes('programs') || card?.kind === 'channel' && excluded.includes('channels')) return;
    // Some search providers ignore exclusions. Keep pagination based on the unfiltered server page.
    const spoken = variant && value.SupportsResume === true && (value.Type === 'Audio' || value.Type === 'MusicAlbum');
    if (spoken && books) {
      if (excluded.includes('books') || group && group !== 'books') return;
    } else {
      if (group === 'books' && value.Type !== 'Book' && value.Type !== 'AudioBook') return;
      if (card && excluded.some(key => types[key]?.split(',').includes(String(value.Type)))) return;
    }
    if (group === 'photos' && card?.kind !== 'photo' && card?.kind !== 'photo-album') return;
    return card;
  });
  return term ? page : { ...page, next: null };
}
