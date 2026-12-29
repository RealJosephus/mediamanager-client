// @ts-check
import { localize } from './localize.mjs';
import { checkedId, record } from './presentation-cards.mjs';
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

// Older SQLite libraries store no external IDs as NULL. Their NOT LIKE
// condition excludes those rows. Positive predicates remain exact, including
// when another required provider already rules out a NULL column.
/** @param {URLSearchParams} params @param {number} offset @param {number} limit
 * @param {(params: URLSearchParams) => Promise<any>} read */
export async function nullableProviderPage(params, offset, limit, read) {
  const missing = providers.filter(([, name]) => params.get(name) === 'false');
  if (!missing.length || providers.some(([, name]) => params.get(name) === 'true')) return read(params);
  const scope = new URLSearchParams(params.toString());
  const keys = new Set(missing.map(([key]) => key));
  for (const [, name] of missing) scope.delete(name);
  const random = scope.get('SortBy') === 'Random';
  // Independent random requests would omit or repeat candidates across
  // pages. Draw a uniform sample from one ordered traversal instead.
  if (random) { scope.set('SortBy', 'SortName'); scope.set('SortOrder', 'Ascending'); }
  scope.set('Limit', '128');
  const seen = new Set();
  /** @type {Record<string, any>[]} */
  const Items = [];
  let start = 0, matched = 0, total;
  for (;;) {
    scope.set('StartIndex', String(start));
    const page = record(await read(scope));
    if (!Array.isArray(page.Items) || !Number.isSafeInteger(page.TotalRecordCount) ||
      page.TotalRecordCount < start + page.Items.length || !page.Items.length && start < page.TotalRecordCount) throw Error('response');
    if (total !== undefined && total !== page.TotalRecordCount) throw Error('configuration-changed');
    total = page.TotalRecordCount;
    for (const row of page.Items) {
      const item = record(row), id = checkedId(item.Id);
      if (seen.has(id)) throw Error('configuration-changed');
      seen.add(id);
      const ids = record(item.ProviderIds ?? {});
      if (Object.entries(ids).some(([key, value]) => keys.has(key.toLowerCase()) &&
        typeof value === 'string' && value.trim())) continue;
      const index = matched++;
      if (index < offset) continue;
      if (!limit || Items.length < limit) Items.push(item);
      else if (random) {
        const replace = Math.floor(Math.random() * (index - offset + 1));
        if (replace < limit) Items[replace] = item;
      }
    }
    start += page.Items.length;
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
