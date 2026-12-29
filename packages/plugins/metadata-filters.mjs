// @ts-check
import { localize } from './localize.mjs';
import labels from './metadata-labels.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryView} View */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryRequest} Request */

const parameters = new Map([
  ['overview', 'HasOverview'], ['official-rating', 'HasOfficialRating'],
  ['imdb', 'HasImdbId'], ['tmdb', 'HasTmdbId'], ['tvdb', 'HasTvdbId'],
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
