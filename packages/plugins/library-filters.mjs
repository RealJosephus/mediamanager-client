// @ts-check
import { checkedId, record } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryFacets} Facets */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryFacet} Facet */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryRequest} Query */
/** @typedef {{ value: string; label: string }} Choice */

/** @param {unknown} entries @param {'years' | 'ids' | 'languages' | 'names'} format */
function choices(entries, format) {
  if (!Array.isArray(entries)) throw new Error('response');
  /** @type {Map<string, Choice>} */
  const result = new Map();
  for (const entry of entries) {
    if (entry == null || entry === '') continue;
    const row = typeof entry === 'object' ? record(entry) : undefined;
    const name = row ? row.Name : entry;
    if (format === 'years' && (!/^\d+$/.test(String(name)) || Number(name) < 1 || !Number.isSafeInteger(Number(name)))) continue;
    const label = format === 'years' ? String(Number(name)) : name;
    if (typeof label !== 'string' || !label.trim()) throw new Error('response');
    const value = format === 'ids' ? checkedId(row?.Id) : format === 'languages' ? row?.Value ?? label : label;
    if (typeof value !== 'string' || !value.trim() || value.includes(format === 'names' ? '|' : ',')) continue;
    result.set(value, { value, label });
  }
  return [...result.values()];
}

/** @param {{variant: boolean; modern: boolean; userId: string; parentId: string; types: string;
 *   music: boolean; get(path: string): Promise<any>}} input @returns {Promise<Facets>} */
export async function fetchFilters({ variant, modern, userId, parentId, types, music, get }) {
  const params = new URLSearchParams({ UserId: userId, ParentId: checkedId(parentId), IncludeItemTypes: types, Recursive: 'true' });
  if (!variant) {
    const data = record(await get((modern ? 'Items/Filters2?' : 'Items/Filters?') + params));
    // Jellyfin 12.4 exposes track languages and genre ids through Filters2,
    // but ships years and official ratings only in the legacy response.
    const additional = modern && (data.Years === undefined || data.OfficialRatings === undefined)
      ? record(await get('Items/Filters?' + params)) : data;
    return {
      genres: choices(data.Genres, modern ? 'ids' : 'names'),
      years: choices(data.Years ?? additional.Years, 'years'), ratings: choices(data.OfficialRatings ?? additional.OfficialRatings, 'names'),
      tags: choices(data.Tags, 'names'),
      ...(modern && { audioLanguages: choices(data.AudioLanguages ?? [], 'languages'),
        subtitleLanguages: choices(data.SubtitleLanguages ?? [], 'languages') }),
    };
  }
  // The Emby endpoints have independent cursors. In 4.9 even a populated
  // tag page can report a zero count, so continue through the last full page.
  /** @param {string} endpoint @param {'years' | 'ids' | 'names'} format */
  async function collect(endpoint, format) {
    const query = new URLSearchParams(params.toString());
    const limit = 200;
    query.set('Limit', String(limit));
    query.set('EnableTotalRecordCount', 'true');
    query.set('EnableImages', 'false');
    query.set('EnableUserData', 'false');
    query.set('SortBy', 'SortName');
    query.set('SortOrder', 'Ascending');
    const result = new Map();
    for (let offset = 0;;) {
      query.set('StartIndex', String(offset));
      const page = record(await get(endpoint + '?' + query));
      const before = result.size, items = page.Items;
      if (!Array.isArray(items) || page.StartIndex != null && page.StartIndex !== offset) throw new Error('response');
      const total = page.TotalRecordCount;
      if (total != null && (!Number.isSafeInteger(total) || total < 0)) throw new Error('response');
      for (const choice of choices(items, format)) result.set(choice.value, choice);
      offset += items.length;
      if (!items.length || (total ? offset >= total : items.length < limit)) return [...result.values()];
      if (result.size === before) throw new Error('response');
    }
  }
  const [genres, tags, years, ratings] = await Promise.all([
    collect(music ? 'MusicGenres' : 'Genres', 'ids'), collect('Tags', 'ids'),
    collect('Years', 'years'), collect('OfficialRatings', 'names'),
  ]);
  return { genres, tags, years, ratings };
}

/** @param {URLSearchParams} params @param {NonNullable<Query['filters']>} filters @param {boolean} variant @param {boolean} modern */
export function applyFilters(params, filters, variant, modern) {
  /** @type {[Facet, string, string][]} */
  const fields = [
    ['years', 'Years', ','], ['ratings', 'OfficialRatings', '|'],
    ['genres', variant || modern ? 'GenreIds' : 'Genres', variant || modern ? ',' : '|'],
    ['tags', variant ? 'TagIds' : 'Tags', variant ? ',' : '|'],
    ['audioLanguages', 'AudioLanguages', ','], ['subtitleLanguages', 'SubtitleLanguages', ','],
  ];
  for (const [field, name, delimiter] of fields) {
    const values = filters[field];
    if (!values?.length) continue;
    if (!Array.isArray(values) || params.has(name) || !modern && name.endsWith('Languages') ||
      values.some(value => typeof value !== 'string' || !value.trim() || value.includes(delimiter) ||
        field === 'years' && (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))))) throw new Error('request');
    params.set(name, [...new Set(values)].join(delimiter));
  }
}
