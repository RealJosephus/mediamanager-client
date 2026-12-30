// @ts-check
import { cardPage, checkedId, record, validId } from './presentation-cards.mjs';
import { applyFilters, fetchFilters, matchesDisc } from './library-filters.mjs';
import { movieRecommendationShelves } from './movie-recommendations.mjs';
import { libraryShelves, suggestionPage } from './library-suggestions.mjs';
import { applyMetadataFilters, intersectLibraryFacets, legacyLibraryPage } from './metadata-filters.mjs';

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
export const itemTypes = {
  movies: 'Movie', series: 'Series', episodes: 'Episode', collections: 'BoxSet', playlists: 'Playlist', albums: 'MusicAlbum',
  songs: 'Audio', books: 'Book', photos: 'Photo', 'photo-albums': 'PhotoAlbum', videos: 'Video', 'music-videos': 'MusicVideo',
  audiobooks: 'AudioBook', trailers: 'Trailer', mixed: 'Movie,Series',
};
/** @type {Partial<Record<Query['tab'], [string, Card['kind']]>>} */
const named = {
  genres: ['Genres', 'genre'], persons: ['Persons', 'person'], artists: ['Artists', 'artist'],
  'album-artists': ['Artists/AlbumArtists', 'artist'], authors: ['Persons', 'author'], studios: ['Studios', 'studio'], tags: ['Tags', 'tag'],
};
export const sorts = { title: 'SortName', 'date-added': 'DateCreated', release: 'PremiereDate', year: 'ProductionYear',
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

/** @param {View} view @param {Query['tab']} tab @param {boolean} variant */
function libraryTypes(view, tab, variant) {
  if (tab === 'videos' && view.kind === 'movies') return 'Movie';
  if (variant && view.kind === 'audiobooks' && tab === 'audiobooks') return 'MusicAlbum,Audio';
  if (!variant && view.kind === 'books' && tab === 'favorites') return 'Book,AudioBook';
  return itemTypes[tab] ?? contents[view.kind];
}

/** @param {{variant: boolean; modern: boolean; native: boolean; extendedVideo: boolean; userId: string; views: View[];
 *   scope: import('../plugin-sdk/src/index.ts').SourceLibraryScope; get(path: string): Promise<any>}} input */
export async function fetchLibraryFilters({ variant, modern, native, extendedVideo, userId, views, scope, get }) {
  const view = views.find(row => row.id === scope.viewId);
  if (!view?.canListFilters || !view.tabs.includes(scope.tab) || !Object.hasOwn(itemTypes, scope.tab)) throw new Error('forbidden');
  return fetchFilters({ variant, modern, native, extendedVideo, userId, parentId: scope.parentId ?? view.id,
    types: libraryTypes(view, scope.tab, variant), music: view.kind === 'music' || view.kind === 'audiobooks', get });
}

/** @param {unknown} value */
const initial = value => typeof value === 'string' && /^[^\p{C}\p{Z}]$/u.test(value);

/** @param {string} path @param {URLSearchParams} params @param {(path: string) => Promise<unknown>} get */
async function libraryPrefixes(path, params, get) {
  const index = new URLSearchParams(params.toString());
  // The next prefix is the exclusive end of a group even when the cards run backwards.
  index.set('SortOrder', 'Ascending');
  for (const key of ['StartIndex', 'Limit', 'SortBy', 'Fields', 'EnableImageTypes', 'ImageTypeLimit',
    'NameStartsWithOrGreater', 'ArtistStartsWithOrGreater', 'AlbumArtistStartsWithOrGreater']) index.delete(key);
  const artist = path === 'Artists' || path === 'Artists/AlbumArtists';
  if (artist) {
    index.set('ArtistType', path === 'Artists/AlbumArtists' ? 'AlbumArtist' : 'Artist,AlbumArtist');
    index.delete('IncludeItemTypes');
  } else {
    const type = new Map([['Genres', 'Genre'], ['MusicGenres', 'MusicGenre'], ['Persons', 'Person'],
      ['Tags', 'Tag'], ['Studios', 'Studio']]).get(path);
    if (type) index.set('IncludeItemTypes', type);
  }
  const rows = await get((artist ? 'Artists' : 'Items') + '/Prefixes?' + index);
  if (!Array.isArray(rows)) throw new Error('response');
  return [...new Set(rows.map(row => {
    const name = record(row).Name;
    if (!initial(name)) throw new Error('response');
    return String(name);
  }))];
}

/**
 * @param {{variant: boolean; modern: boolean; native: boolean; extendedVideo: boolean; userId: string; views: View[]; hideMissing: boolean; hidePlayed: boolean;
 *   query: Query; locale?: string; nullableProviderIds?: boolean; separateIsoTypes?: boolean; separateFacets?: boolean; settings: import('../plugin-sdk/src/index.ts').SourceDisplaySettings;
 *   get(path: string): Promise<any>; map(row: Row, kind?: Card['kind'], canHide?: boolean, episodeImages?: boolean): Card | undefined}} input
 * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceCardPage>}
 */
export async function fetchLibrary({ variant, modern, native, extendedVideo, nullableProviderIds, separateIsoTypes, separateFacets, userId, views, hideMissing, hidePlayed, query, get, map, locale, settings }) {
  const view = views.find(row => row.id === query.viewId);
  if (!view || !view.tabs.includes(query.tab)) throw new Error('forbidden');
  const { tab, limit, filters = {}, offset, search, letter, descending } = query;
  const sort = query.sort ?? view.defaultSort;
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0 ||
      !Object.hasOwn(sorts, sort) || letter && (sort !== 'title' || !(variant ? initial(letter) : /^[#A-Z]$/.test(letter))) ||
      query.prefixThreshold !== undefined && (!Number.isSafeInteger(query.prefixThreshold) || query.prefixThreshold < 0))
    throw new Error('request');
  const scope = query.suggestionScope;
  if (scope !== undefined && (tab !== 'suggestions' || view.suggestionScope !== 'mixed' ||
      scope !== 'library' && scope !== 'account')) throw new Error('request');
  if (tab === 'suggestions') {
    if (offset || search?.trim() || letter || query.parentId || Object.values(filters).some(value => value !== undefined))
      throw new Error('request');
    const [library, recommendations] = await Promise.all([
      scope === 'account' ? [] : libraryShelves({ variant, userId, view, limit, locale, settings, get, map }),
      view.kind === 'movies' && scope !== 'library'
        ? movieRecommendationShelves({ variant, userId, viewId: view.id, limit, locale, hidePlayed, get, map }) : [],
    ]);
    return suggestionPage([...library, ...recommendations], limit);
  }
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
  // Jellyfin exposes language filters only on the current Items controller.
  let path = !variant && (filters.audioLanguages?.length || filters.subtitleLanguages?.length)
    ? 'Items' : 'Users/' + encodeURIComponent(userId) + '/Items';
  const spoken = variant && view.kind === 'audiobooks';
  const group = named[spoken && tab === 'authors' ? 'artists' : tab];
  let types = libraryTypes(view, tab, variant);
  const spokenTitles = spoken && tab === 'audiobooks';
  if (group) {
    path = group[0];
    if (tab === 'genres' && (view.kind === 'music' || spoken)) path = 'MusicGenres';
    if (tab === 'authors' && !spoken) params.set('PersonTypes', 'Author');
    if (tab === 'artists' || tab === 'album-artists' || spoken) types = 'Audio,MusicAlbum';
    if (variant && path === 'Artists') params.set('ArtistType', 'Artist,AlbumArtist');
    params.set('Fields', 'ItemCounts');
  } else if (tab === 'folders') types = view.kind === 'photos' ? 'Photo,PhotoAlbum,Folder' : '';
  else if (tab === 'upcoming') { path = 'Shows/Upcoming'; types = ''; }
  else if (tab === 'favorites') params.set('IsFavorite', 'true');
  if (!group && (spokenTitles || types.includes('AudioBook') || tab === 'folders' && (spoken || view.kind === 'books')))
    params.set('Fields', params.get('Fields') + ',Chapters');
  if (types) params.set('IncludeItemTypes', types);
  // Emby calls the main movie tab "videos". Its grid and its home shelf
  // still need the same tie breaker and rating field on every page.
  const mainTab = view.kind === 'movies' && tab === 'videos' ? 'movies' : tab;
  if ((mainTab === 'series' || mainTab === 'movies') && mainTab === view.kind) videoLibraryQuery(params, mainTab, sort, !!descending, variant);
  else if (sort === 'release' && (tab === 'episodes' || types === 'Movie' && view.kind === 'movies')) {
    params.set('MaxPremiereDate', new Date().toISOString());
    params.set('IsMissing', 'false');
  }
  if (hideMissing && types === 'Episode') params.set('IsMissing', 'false');
  if (filters.seriesStatuses !== undefined) {
    const values = filters.seriesStatuses;
    if (tab !== 'series' || !Array.isArray(values) || !values.length || values.length !== new Set(values).size
      || values.length > 1 && !view.multipleSeriesStatuses || values.some(value => !view.seriesStatuses?.includes(value)))
      throw Error('request');
    params.set('SeriesStatus', values.map(value => value.charAt(0).toUpperCase() + value.slice(1)).join(','));
    // Status comes from series metadata, independently of its premiere.
    // A date bound would also discard ended shows known only by year.
    params.delete('MaxPremiereDate');
  }
  if (filters.episodeFilters !== undefined) {
    const values = filters.episodeFilters;
    if (tab !== 'episodes' || !Array.isArray(values) || !values.length || values.length !== new Set(values).size
      || values.some(value => !view.episodeFilters?.includes(value))) throw Error('request');
    const missing = values.includes('missing'), unaired = values.includes('unaired');
    if (values.includes('specials')) params.set('ParentIndexNumber', '0');
    // Both checks together mean every virtual episode, regardless of date.
    // A future-only query also includes real episodes available before air.
    if (unaired) params.delete('MaxPremiereDate');
    if (unaired && !missing && !hideMissing) params.delete('IsMissing');
    else params.set('IsMissing', String(missing));
    if (missing !== unaired) params.set('IsUnaired', String(unaired));
  }
  for (const [field, name] of Object.entries({ genreId: 'GenreIds', studioId: 'StudioIds', tagId: 'TagIds', personId: 'PersonIds', artistId: 'ArtistIds' })) {
    const id = filters[/** @type {keyof typeof filters} */ (field)];
    if (id !== undefined) params.set(name, checkedId(id));
  }
  if (typeof filters.played === 'boolean') params.set('IsPlayed', String(filters.played));
  if (typeof filters.favorite === 'boolean') params.set('IsFavorite', String(filters.favorite));
  if (filters.resumable) params.set('Filters', 'IsResumable');
  const selection = applyFilters(params, filters, { variant, modern, native, extendedVideo });
  const metadata = applyMetadataFilters(params, view, tab, filters);
  // Year and metadata searches must include titles without a known premiere.
  // Keep the server sort and any explicit episode availability predicates.
  if (metadata || filters.duplicates || filters.years?.length || filters.discFormats) params.delete('MaxPremiereDate');
  const individual = !!(metadata || filters.discFormats);
  if (individual && !filters.duplicates && (mainTab === 'movies' || mainTab === 'mixed')) {
    // A collection card cannot represent the metadata or disc of the matching film.
    params.set(variant ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems', 'false');
  }
  if (filters.duplicates) {
    if (!view.duplicateTabs?.includes(tab)) throw new Error('request');
    // The server selects duplicate representatives for each sort order.
    // Keep that grid free of the normal release shelf's availability filter.
    params.delete('IsMissing');
    params.set('IsDuplicate', 'true');
    params.set('GroupItemsIntoCollections', 'false');
  }
  if (filters.lyrics !== undefined) {
    if (!view.canFilterLyrics || tab !== 'songs' || typeof filters.lyrics !== 'boolean') throw new Error('request');
    params.set('HasSubtitles', String(filters.lyrics));
  }
  if (selection === 'empty') return { entries: [], next: null };
  if (native && (selection === 'media' || filters.lyrics !== undefined || filters.duplicates)) path = 'emby/' + path;
  if (!filters.duplicates && !individual && filters.groupCollections !== undefined) {
    const supported = view.collectionGrouping === 'optional' || view.collectionGrouping === 'ungroup' && filters.groupCollections === false;
    if (!supported || typeof filters.groupCollections !== 'boolean'
      || !['movies', 'series', 'mixed'].includes(mainTab)) throw new Error('request');
    params.set(variant ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems', String(filters.groupCollections));
  }
  const alphabetical = sort === 'title' && tab !== 'upcoming';
  const intersection = separateFacets && params.has('GenreIds') && params.has('StudioIds')
    ? await intersectLibraryFacets(params, scope => get(path + '?' + scope)) : undefined;
  const prefixesForPage = () => intersection
    ? intersection.prefixes(scope => libraryPrefixes(path, scope, get)) : libraryPrefixes(path, params, get);
  let start = offset;
  /** @type {string[] | undefined} */
  let ordered;
  if (letter && alphabetical) {
    if (variant) {
      // A prefix jump changes the window in the full list. The count requests never load a second page of media.
      const count = async (prefix = '') => {
        const sizeQuery = new URLSearchParams(params.toString());
        sizeQuery.set('SortOrder', 'Ascending');
        sizeQuery.set('StartIndex', '0'); sizeQuery.set('Limit', '0');
        if (prefix) sizeQuery.set('NameStartsWithOrGreater', prefix);
        const total = record(await get(path + '?' + sizeQuery)).TotalRecordCount;
        if (!Number.isSafeInteger(total) || total < 0) throw new Error('response');
        return intersection ? intersection.count(Number(total)) : Number(total);
      };
      const total = await count();
      if (descending && total > 1) {
        // The inclusive count for the selected letter would skip every title
        // in that group. Use the source's next label, including non-Latin ones.
        ordered = await prefixesForPage();
        const position = ordered.indexOf(letter);
        const after = position < 0 ? letter : ordered[position + 1];
        start = after === '#' ? total - 1 : after ? await count(after) : 0;
      } else {
        start = letter === '#' || total <= 1 ? 0 : total - await count(letter);
      }
      start = Math.max(0, Math.min(total - 1, start));
      params.set('StartIndex', String(start));
    } else if (letter === '#') params.set('NameLessThan', 'A');
    else params.set('NameStartsWith', letter);
  }
  const missingIds = !!(nullableProviderIds && metadata && filters.missingMetadata?.length);
  const images = separateIsoTypes && !filters.discFormats?.includes('Iso') ? filters.discFormats : undefined;
  const read = () => intersection ? intersection.page() : missingIds || images
    ? legacyLibraryPage(params, start, limit, query => get(path + '?' + query), missingIds, images)
    : get(path + '?' + params);
  const page = spokenTitles && limit
    ? await spokenPage(read, params, start, limit, sort === 'random', map)
    : cardPage(await read(), start, limit, row => {
      if (variant && filters.discFormats && !matchesDisc(row, filters.discFormats)) throw Error('response');
      if (spokenTitles && row.Type === 'Audio' && validId(row.AlbumId)) return;
      if (!group && (view.kind === 'photos' || tab === 'photos' || tab === 'photo-albums') &&
          !['Photo', 'PhotoAlbum', 'Folder'].includes(row.Type)) return;
      return map(row, spoken && row.Type === 'Audio' ? 'audiobook' : group?.[1]);
    });
  const prefixes = variant && alphabetical && query.prefixThreshold !== undefined && (page.total ?? 0) > query.prefixThreshold
    ? ordered ?? await prefixesForPage() : undefined;
  return { ...page, start, ...(prefixes ? { prefixes } : {}), alphabet: alphabetical ? variant ? 'jump' : 'filter' : undefined,
    next: sort === 'random' ? null : page.next };
}

/** Some Emby releases expose stand-alone M4Bs as Audio under ordinary
 * folders. Fetch full windows even for the last title on a page. Otherwise
 * an album with 200 parts can require 200 successive HTTP requests.
 * @param {() => Promise<unknown>} read @param {URLSearchParams} params
 * @param {number} start @param {number} limit @param {boolean} random
 * @param {(row: Row, kind?: Card['kind']) => Card | undefined} map */
async function spokenPage(read, params, start, limit, random, map) {
  const size = Math.max(32, limit), seen = new Set();
  params.set('Limit', String(size));
  /** @type {Card[]} */
  const entries = [];
  let at = start;
  for (;;) {
    params.set('StartIndex', String(at));
    let cursor = at;
    /** @type {number | undefined} */
    let unread;
    const page = cardPage(await read(), at, size, row => {
      const index = cursor++;
      if (index === at) {
        const id = checkedId(row.Id);
        if (seen.has(id)) throw new Error('response');
        seen.add(id);
      }
      if (unread !== undefined || row.Type === 'Audio' && validId(row.AlbumId)) return;
      const card = map(row, row.Type === 'Audio' ? 'audiobook' : undefined);
      if (card && entries.length === limit) unread = index;
      else if (card) entries.push(card);
      return undefined;
    });
    // The token is the first unconsumed server row. TotalRecordCount
    // includes the suppressed parts, so it is not the number of titles.
    if (random || unread !== undefined || page.next === null || entries.length === limit) {
      return { entries, next: unread ?? page.next, total: undefined };
    }
    at = page.next;
  }
}
