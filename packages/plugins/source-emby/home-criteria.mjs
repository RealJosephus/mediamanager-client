// @ts-check
import { itemTypes, sorts } from '../library-query.mjs';
import { checkedId, libraries, record, validId } from '../presentation-cards.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').SourceHomeCriteria} Criteria */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceHomeFacet} Facet */
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceLibraryTab} Tab */
/** @typedef {import('../presentation.mjs').SectionEditor} Editor */
/** @typedef {Record<string, any>} Row */

/** @type {Partial<Record<Tab, string>>} */
const media = { ...itemTypes, artists: 'MusicArtist', mixed: undefined, audiobooks: undefined };
/** @type {Editor['criteria']} */
export const criteria = {
  types: /** @type {Tab[]} */ (Object.keys(media)).filter(key => !!media[key]),
  libraries: ['movies', 'series', 'music', 'books', 'audiobooks', 'photos', 'home-videos', 'music-videos'],
  sorts: ['title', 'date-added', 'release', 'year', 'rating', 'recent', 'duration', 'random', 'order'],
  flags: ['played', 'favorite', 'resumable'],
};
const flags = { played: 'IsPlayed', favorite: 'IsFavorite', resumable: 'IsResumable' };
const facets = { genres: 'GenreIds', tags: 'TagIds', studios: 'StudioIds' };
const groups = /** @type {Facet[]} */ (Object.keys(facets));
/** @type {Editor['lookups']} */
export const lookups = ['collection', 'playlist', ...groups];

/** @param {unknown} input */
function strings(input) {
  return /** @type {string[]} */ (Array.isArray(input) ? input.filter(validId) : []);
}

/** @param {unknown} value */
function tab(value) {
  return typeof value === 'string' ? criteria.types.find(key => media[key]?.toLowerCase() === value.toLowerCase()) : undefined;
}

/** @param {unknown} value */
function category(value) {
  return typeof value === 'string' ? criteria.libraries.find(key => key === libraries[value.toLowerCase()]) : undefined;
}

/** @param {Row} row @returns {Criteria} */
export function readCriteria(row) {
  const query = row.Query ?? {};
  const sort = criteria.sorts.find(key => sorts[key].toLowerCase() === String(row.SortBy).toLowerCase());
  /** @type {Criteria} */
  const value = { sort, descending: String(row.SortOrder).toLowerCase() === 'descending',
    types: strings(row.ItemTypes).flatMap(name => tab(name) ?? []),
    libraries: strings(query.CollectionTypes).flatMap(name => category(name) ?? []) };
  for (const key of criteria.flags) if (typeof query[flags[key]] === 'boolean') value[key] = query[flags[key]];
  for (const key of groups) value[key] = strings(query[facets[key]]);
  return value;
}

/** @template {string} T @param {readonly T[]} values @param {readonly T[]} available */
function validate(values, available) {
  if (!Array.isArray(values) || new Set(values).size !== values.length || values.some(key => !available.includes(key))) {
    throw new Error('request');
  }
}

/** @param {readonly string[] | undefined} a @param {readonly string[] | undefined} b */
function changed(a, b) { return JSON.stringify(a ?? []) !== JSON.stringify(b ?? []); }

/** @param {Row} result @param {Criteria} next @param {Map<string, Set<string>>} offered */
export function applyCriteria(result, next, offered) {
  const initial = readCriteria(result);
  const query = { ...result.Query };
  if (changed(next.types, initial.types)) {
    validate(next.types ?? [], criteria.types);
    result.ItemTypes = [...strings(result.ItemTypes).filter(name => !tab(name)), ...(next.types ?? []).map(key => media[key])];
  }
  if (changed(next.libraries, initial.libraries)) {
    validate(next.libraries ?? [], criteria.libraries);
    query.CollectionTypes = [...strings(query.CollectionTypes).filter(name => !category(name)),
      ...(next.libraries ?? []).map(key => Object.keys(libraries).find(name => libraries[name] === key))];
  }
  if (next.sort !== initial.sort) {
    if (next.sort != null && !criteria.sorts.includes(next.sort)) throw new Error('request');
    result.SortBy = next.sort ? sorts[next.sort] : null;
  }
  if (next.sort !== initial.sort || !!next.descending !== initial.descending) {
    if (next.descending != null && typeof next.descending !== 'boolean') throw new Error('request');
    result.SortOrder = next.sort ? next.descending ? 'Descending' : 'Ascending' : null;
  }
  for (const key of criteria.flags) {
    if (next[key] === initial[key]) continue;
    if (next[key] != null && typeof next[key] !== 'boolean') throw new Error('request');
    if (next[key] == null) delete query[flags[key]];
    else query[flags[key]] = next[key];
  }
  for (const key of groups) {
    if (!changed(next[key], initial[key])) continue;
    const ids = next[key] ?? [], known = new Set([...(initial[key] ?? []), ...(offered.get(key) ?? [])]);
    if (!Array.isArray(ids) || ids.some(id => !known.has(id))) throw new Error('forbidden');
    query[facets[key]] = [...new Set(ids)];
  }
  if (Object.keys(query).length || result.Query) result.Query = query;
}

/** @type {Editor['candidates']} */
export async function candidates({ group, types = [], search, offset, saved }, userId, get) {
  const limit = 48;
  if (!Number.isSafeInteger(offset) || offset < 0 || search != null && typeof search !== 'string') throw new Error('request');
  validate(types, criteria.types);
  const params = new URLSearchParams({ UserId: userId, Recursive: 'true', StartIndex: String(offset), Limit: String(limit),
    SortBy: 'SortName', SortOrder: 'Ascending', EnableTotalRecordCount: 'true', EnableImages: 'false', EnableUserData: 'false' });
  const parent = group === 'collection' ? 'BoxSet' : group === 'playlist' ? 'Playlist' : undefined;
  if (search?.trim()) params.set('SearchTerm', search.trim());
  if (saved) {
    if (saved.some(id => !validId(id) || id.includes(','))) throw new Error('request');
    // Named lists filter the returned labels with OuterIds. Ids may apply to
    // the underlying media instead. Playlists and collections are items.
    params.set(parent ? 'Ids' : 'OuterIds', saved.join(','));
  }
  const music = types.length > 0 && types.every(key => ['artists', 'albums', 'songs'].includes(key));
  const path = parent ? 'Users/' + encodeURIComponent(userId) + '/Items' : group === 'studios' ? 'Studios'
    : group === 'tags' ? 'Tags' : music ? 'MusicGenres' : 'Genres';
  if (parent) params.set('IncludeItemTypes', parent);
  else if (types.length) params.set('IncludeItemTypes', types.map(key => media[key]).join(','));
  const result = await get(path + '?' + params);
  const page = Array.isArray(result) ? { Items: result } : record(result);
  const raw = page.Items, total = page.TotalRecordCount;
  if (!Array.isArray(raw) || (page.StartIndex != null && page.StartIndex !== offset)
    || total != null && (!Number.isSafeInteger(total) || total < 0)) throw new Error('response');
  const entries = raw.map(item => {
    const row = record(item), id = checkedId(row.Id);
    if (typeof row.Name !== 'string' || !row.Name.trim() || parent && row.Type !== parent
      || saved && !saved.includes(id)) throw new Error('response');
    return { value: id, label: String(row.Name) };
  });
  const end = offset + raw.length;
  return { entries, next: raw.length && (total > 0 ? end < total : raw.length === limit) ? end : null };
}
