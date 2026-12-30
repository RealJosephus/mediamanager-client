// @ts-check
import { localize } from './localize.mjs';
import { checkedId, record } from './presentation-cards.mjs';
import { matchesDisc } from './library-filters.mjs';
import labels from './metadata-labels.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryRequest} Request */

/** @type {[string, string][]} */
const providers = [
  ['imdb', 'HasImdbId'], ['tmdb', 'HasTmdbId'], ['tvdb', 'HasTvdbId'],
];
const parameters = new Map([
  ['overview', 'HasOverview'], ['official-rating', 'HasOfficialRating'], ...providers,
]);

/** @param {View} view @param {boolean} variant @param {string | undefined} locale */
export function metadataFilters(view, variant, locale) {
  const tr = localize(labels, locale ?? 'en-US');
  /** @type {NonNullable<View['metadataFilters']>} */
  const available = {};
  for (const tab of view.tabs) {
    if (!['movies', 'videos', 'series', 'episodes', 'music-videos', 'albums', 'songs', 'books',
      'audiobooks', 'collections', 'photos', 'photo-albums', 'mixed', 'trailers'].includes(tab)) continue;
    // The Emby episode, spoken book and trailer browsers do not advertise these predicates.
    if (variant && ['episodes', 'books', 'audiobooks', 'mixed', 'trailers'].includes(tab)) continue;
    const fields = [{ value: 'overview', label: tr('Overview') }];
    if (!variant) fields.push({ value: 'official-rating', label: tr('Official rating') });
    if (['movies', 'videos', 'series', 'episodes', 'music-videos', 'mixed', 'trailers'].includes(tab)) {
      fields.push({ value: 'imdb', label: 'IMDb' }, { value: 'tmdb', label: 'TMDB' });
      if (tab === 'series' || tab === 'episodes' || tab === 'mixed') fields.push({ value: 'tvdb', label: 'TheTVDB' });
    }
    available[tab] = { fields, lock: true };
  }
  return available;
}

/** Only map identifiers published for this account and tab. Explicit false means absent.
 * @param {URLSearchParams} params @param {View} view @param {Request['tab']} tab
 * @param {NonNullable<Request['filters']>} filters */
export function applyMetadataFilters(params, view, tab, filters) {
  const available = view.metadataFilters?.[tab];
  /** @type {Set<string>} */
  const seen = new Set();
  for (const present of [true, false]) {
    const keys = present ? filters.hasMetadata : filters.missingMetadata;
    if (keys === undefined) continue;
    if (!available || !Array.isArray(keys) || !keys.length || keys.length > available.fields.length) throw Error('request');
    for (const key of keys) {
      const parameter = parameters.get(key);
      if (!parameter || seen.has(key) || !available.fields.some(row => row.value === key)) throw Error('request');
      seen.add(key);
      params.set(parameter, String(present));
    }
  }
  if (filters.metadataLocked !== undefined) {
    if (!available?.lock || typeof filters.metadataLocked !== 'boolean') throw Error('request');
    params.set('IsLocked', String(filters.metadataLocked));
  }
  return !!seen.size || filters.metadataLocked !== undefined;
}

/** @param {URLSearchParams} scope @param {(params: URLSearchParams) => Promise<any>} read */
function candidates(scope, read) {
  const seen = new Set();
  /** @type {number | undefined} */
  let total;
  return async () => {
    scope.set('StartIndex', String(seen.size));
    const page = record(await read(scope));
    if (!Array.isArray(page.Items) || !Number.isSafeInteger(page.TotalRecordCount) ||
      page.TotalRecordCount < seen.size + page.Items.length || !page.Items.length && seen.size < page.TotalRecordCount)
      throw Error('response');
    if (total !== undefined && total !== page.TotalRecordCount) throw Error('configuration-changed');
    total = Number(page.TotalRecordCount);
    for (const row of page.Items) {
      const id = checkedId(record(row).Id);
      if (seen.has(id)) throw Error('configuration-changed');
      seen.add(id);
    }
    return { rows: page.Items, total, start: seen.size, seen };
  };
}

// Emby 4.9 can resolve either relationship but drops the matching items
// when GenreIds and StudioIds are sent together. Keep the two native scopes
// identical in every other respect, including user, parent and visibility.
/** @param {URLSearchParams} params @param {(params: URLSearchParams) => Promise<any>} read */
export async function intersectLibraryFacets(params, read) {
  const random = params.get('SortBy') === 'Random';
  const descending = params.get('SortOrder') === 'Descending';
  const size = 96;
  /** @param {string} omit */
  const identifiers = async omit => {
    const scope = new URLSearchParams(params.toString());
    scope.delete(omit);
    scope.delete('Fields');
    scope.set('EnableImages', 'false');
    scope.set('EnableUserData', 'false');
    scope.set('Limit', String(size));
    if (random) { scope.set('SortBy', 'SortName'); scope.set('SortOrder', 'Ascending'); }
    const next = candidates(scope, read);
    for (;;) {
      const { seen, start, total } = await next();
      if (start === total) return seen;
    }
  };
  const studios = await identifiers('GenreIds');
  const genres = studios.size ? await identifiers('StudioIds') : new Set();
  /** @type {string[]} */
  const ids = [];
  /** @type {number[]} */
  const ranks = [];
  let rank = 0;
  for (const id of studios) {
    if (id.includes(',')) throw Error('response');
    if (genres.has(id)) { ids.push(id); ranks.push(rank); }
    rank++;
  }
  if (random) for (let i = ids.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [ids[i], ids[j]] = [checkedId(ids[j]), checkedId(ids[i])];
  }
  // Keep the studio scope for native prefix ordering and range counts.
  params.delete('GenreIds');
  /** @param {string[]} keys */
  const batch = keys => {
    const query = new URLSearchParams(params.toString());
    query.set('Ids', keys.join(','));
    query.set('StartIndex', '0');
    query.set('Limit', String(keys.length));
    return query;
  };
  return {
    /** @param {number} suffix */
    count(suffix) {
      if (suffix > studios.size) throw Error('configuration-changed');
      return ranks.filter(index => descending ? index < suffix : index >= studios.size - suffix).length;
    },
    /** @param {(scope: URLSearchParams) => Promise<string[]>} lookup */
    async prefixes(lookup) {
      if (!ids.length) return [];
      if (ids.length <= size) return lookup(batch(ids));
      const present = new Set();
      for (let i = 0; i < ids.length; i += size)
        for (const name of await lookup(batch(ids.slice(i, i + size)))) present.add(name);
      return (await lookup(params)).filter(name => present.has(name));
    },
    async page() {
      const offset = Number(params.get('StartIndex')), limit = Number(params.get('Limit'));
      const end = limit ? Math.min(ids.length, offset + limit) : ids.length;
      const Items = [];
      for (let i = offset; i < end; i += size) {
        const keys = ids.slice(i, Math.min(end, i + size));
        const query = batch(keys);
        if (random) { query.set('SortBy', 'SortName'); query.set('SortOrder', 'Ascending'); }
        const next = candidates(query, read);
        const rows = new Map();
        for (;;) {
          const page = await next();
          if (page.total !== keys.length) throw Error('configuration-changed');
          for (const row of page.rows) rows.set(row.Id, row);
          if (page.start === page.total) break;
        }
        if (keys.some(key => !rows.has(key))) throw Error('configuration-changed');
        Items.push(...keys.map(key => rows.get(key)));
      }
      return { Items, TotalRecordCount: ids.length };
    },
  };
}

// Older SQLite libraries exclude NULL provider IDs from NOT LIKE. Before
// Jellyfin 12, VideoTypes also ignores the format inside a disc image. Apply
// both corrections on the same ordered set before taking the requested page.
/** @param {URLSearchParams} params @param {number} offset @param {number} limit
 * @param {(params: URLSearchParams) => Promise<any>} read @param {boolean} nullableIds
 * @param {readonly string[] | undefined} discFormats */
export async function legacyLibraryPage(params, offset, limit, read, nullableIds, discFormats) {
  const missing = nullableIds && !providers.some(([, name]) => params.get(name) === 'true')
    ? providers.filter(([, name]) => params.get(name) === 'false') : [];
  if (!missing.length && !discFormats) return read(params);
  const scope = new URLSearchParams(params.toString());
  const keys = new Set(missing.map(([key]) => key));
  for (const [, name] of missing) scope.delete(name);
  if (discFormats) scope.set('VideoTypes', [...discFormats, 'Iso'].join(','));
  /** @param {Record<string, unknown>} item */
  const excludedById = item => keys.size && Object.entries(record(item.ProviderIds ?? {})).some(([key, value]) =>
    keys.has(key.toLowerCase()) && typeof value === 'string' && value.trim());
  const random = scope.get('SortBy') === 'Random';
  // Independent random requests would omit or repeat candidates across
  // pages. Draw a uniform sample from one ordered traversal instead.
  if (random) { scope.set('SortBy', 'SortName'); scope.set('SortOrder', 'Ascending'); }
  scope.set('Limit', '128');
  const next = candidates(scope, read);
  /** @type {Record<string, any>[]} */
  const Items = [];
  let matched = 0;
  for (;;) {
    const { rows, start, total } = await next();
    for (const row of rows) {
      const item = record(row);
      if (excludedById(item) || discFormats && !matchesDisc(item, discFormats)) continue;
      const index = matched++;
      if (index < offset) continue;
      if (!limit || Items.length < limit) Items.push(item);
      else if (random) {
        const replace = Math.floor(Math.random() * (index - offset + 1));
        if (replace < limit) Items[replace] = item;
      }
    }
    if (start === total) break;
    if (!random && limit && Items.length === limit) {
      // Count the complement by inclusion-exclusion over at most three
      // positive predicates. Do not fetch the rest of the library for a total.
      const counts = new URLSearchParams(scope.toString());
      counts.set('Limit', '1');
      counts.set('StartIndex', '0');
      counts.set('EnableImages', 'false');
      counts.delete('Fields');
      let count = total;
      for (let mask = 1; mask < (1 << missing.length); ++mask) {
        const query = new URLSearchParams(counts.toString());
        let sign = 1;
        missing.forEach(([, name], index) => {
          if (mask & (1 << index)) {
            sign *= -1;
            query.set(name, 'true');
          }
        });
        const value = record(await read(query)).TotalRecordCount;
        if (!Number.isSafeInteger(value) || value < 0 || value > total) throw Error('response');
        count += sign * value;
      }
      if (discFormats) {
        // Only images need inspection for the remaining count. Leave the
        // directory results and their poster/user data on the server.
        counts.set('VideoTypes', 'Iso');
        counts.set('Limit', '128');
        counts.set('EnableUserData', 'false');
        if (keys.size) counts.set('Fields', 'ProviderIds');
        const images = candidates(counts, read);
        for (;;) {
          const batch = await images();
          if (batch.total > total) throw Error('configuration-changed');
          for (const row of batch.rows) {
            const image = record(row);
            if (image.VideoType !== 'Iso') throw Error('response');
            if (!excludedById(image) && !matchesDisc(image, discFormats)) count--;
          }
          if (batch.start === batch.total) break;
        }
      }
      if (count < matched || count > matched + total - start) throw Error('configuration-changed');
      matched = count;
      break;
    }
  }
  if (random) for (let i = Items.length - 1; i > 0; --i) {
    const j = Math.floor(Math.random() * (i + 1));
    [Items[i], Items[j]] = [/** @type {Record<string, any>} */ (Items[j]), /** @type {Record<string, any>} */ (Items[i])];
  }
  return { Items, TotalRecordCount: matched };
}
