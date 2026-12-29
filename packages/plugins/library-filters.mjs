// @ts-check
import { checkedId, record } from './presentation-cards.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryFacets} Facets */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryFacet} Facet */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceLibraryRequest} Query */
/** @typedef {{ value: string; label: string }} Choice */

/** @type {[Facet, string][]} */
const audioFormats = [['containers', 'Containers'], ['audioCodecs', 'AudioCodecs'], ['audioLayouts', 'AudioLayouts']];
/** @type {[Facet, string][]} */
const videoFormats = [['videoCodecs', 'VideoCodecs'], ['subtitleCodecs', 'SubtitleCodecs']];
/** @type {[Facet, string]} */
const rangeFormat = ['videoRanges', 'ExtendedVideoTypes'];
const hdrTypes = ['DolbyVision', 'Hdr10', 'Hdr10Plus', 'HyperLogGamma'];
const discFormats = [{ value: 'Dvd', label: 'DVD' }, { value: 'BluRay', label: 'Blu-ray' }, { value: 'Iso', label: 'ISO' }];
/** @param {string} types */
const supportsDisc = types => ['Movie', 'Video', 'MusicVideo', 'Episode', 'Trailer', 'Movie,Series'].includes(types);

/** @param {Record<string, unknown>} item @param {readonly string[]} formats */
export function matchesDisc(item, formats) {
  return formats.some(type => item.VideoType === type || item.VideoType === 'Iso' && item.IsoType === type);
}

/** @param {unknown} entries @param {'years' | 'ids' | 'languages' | 'names' | 'tokens'} format */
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
    const value = format === 'ids' ? checkedId(row?.Id) : format === 'languages' ? row?.Value ?? label
      : format === 'tokens' ? row?.Id ?? label : label;
    if (typeof value !== 'string' || !value.trim() || /\p{Cc}/u.test(value) || value.includes(format === 'names' ? '|' : ',')) continue;
    result.set(value, { value, label });
  }
  return [...result.values()];
}

/** @param {{variant: boolean; modern: boolean; native: boolean; extendedVideo: boolean; userId: string; parentId: string; types: string;
 *   music: boolean; get(path: string): Promise<any>}} input @returns {Promise<Facets>} */
export async function fetchFilters({ variant, modern, native, extendedVideo, userId, parentId, types, music, get }) {
  const params = new URLSearchParams({ UserId: userId, ParentId: checkedId(parentId), IncludeItemTypes: types, Recursive: 'true' });
  if (!variant) {
    const data = record(await get((modern ? 'Items/Filters2?' : 'Items/Filters?') + params));
    // Jellyfin 12.4 exposes track languages and genre ids through Filters2,
    // but ships years and official ratings only in the legacy response.
    const additional = modern && (data.Years === undefined || data.OfficialRatings === undefined)
      ? record(await get('Items/Filters?' + params)) : data;
    const [studios, media] = await Promise.all([collect('Studios', 'ids'), formats()]);
    return {
      genres: choices(data.Genres, modern ? 'ids' : 'names'),
      years: choices(data.Years ?? additional.Years, 'years'), ratings: choices(data.OfficialRatings ?? additional.OfficialRatings, 'names'),
      tags: choices(data.Tags, 'names'), studios,
      ...(supportsDisc(types) && { discFormats: discFormats.map(choice => ({ ...choice })) }),
      ...(modern && { audioLanguages: choices(data.AudioLanguages ?? [], 'languages'),
        subtitleLanguages: choices(data.SubtitleLanguages ?? [], 'languages') }),
      ...media,
    };
  }
  // The Emby endpoints have independent cursors. In 4.9 even a populated
  // tag page can report a zero count, so continue through the last full page.
  /** @param {string} endpoint @param {'years' | 'ids' | 'names' | 'tokens'} format @param {string} [stream] */
  async function collect(endpoint, format, stream) {
    const query = new URLSearchParams(params.toString());
    if (stream) query.set('StreamType', stream);
    if (native && format === 'tokens') {
      // These facets describe the playable children of shows and albums.
      const playable = types.split(',').map(kind => kind === 'Series' ? 'Episode' : kind === 'MusicAlbum' ? 'Audio' : kind);
      query.set('IncludeItemTypes', [...new Set(playable)].join(','));
    }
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
  /** @returns {Promise<Facets>} */
  async function formats() {
    if (!variant && !native) return {};
    const kinds = types.split(',');
    const video = kinds.some(type => ['Movie', 'Series', 'Episode', 'MusicVideo', 'Video', 'Trailer'].includes(type));
    if (!video && !kinds.some(type => ['Audio', 'AudioBook', 'MusicAlbum'].includes(type))) return {};
    /** @type {[Facet, string, string?][]} */
    const fields = [...audioFormats];
    if (video) {
      fields.push(...videoFormats);
      if (extendedVideo) fields.push(rangeFormat);
    }
    if (variant) {
      fields.push(['audioLanguages', 'StreamLanguages', 'Audio']);
      if (video) fields.push(['subtitleLanguages', 'StreamLanguages', 'Subtitle']);
    }
    return Object.fromEntries(await Promise.all(fields.map(async ([name, endpoint, stream]) =>
      [name, await collect((native ? 'emby/' : '') + endpoint, 'tokens', stream)])));
  }
  // Emby has no disc directory. Check each option against an actual item
  // in this library. A server ignoring VideoTypes will return an unrelated
  // item for at least one of the mutually exclusive DVD and Blu-ray queries.
  async function discs() {
    if (!supportsDisc(types)) return {};
    const matches = await Promise.all(discFormats.map(async choice => {
      const query = new URLSearchParams(params.toString());
      for (const [key, value] of Object.entries({ VideoTypes: choice.value, StartIndex: '0', Limit: '1',
        EnableImages: 'false', EnableUserData: 'false', EnableTotalRecordCount: 'false', GroupItemsIntoCollections: 'false',
        SortBy: 'SortName', SortOrder: 'Ascending' })) query.set(key, value);
      let response;
      try { response = await get('Users/' + encodeURIComponent(userId) + '/Items?' + query); }
      catch (error) {
        if (/** @type {{status?: number}} */ (error)?.status === 400) return false;
        throw error;
      }
      const items = record(response).Items;
      if (!Array.isArray(items)) throw Error('response');
      if (!items.length) return;
      return items.length === 1 && matchesDisc(record(items[0]), [choice.value]) ? { ...choice } : false;
    }));
    return matches.includes(false) ? {} : { discFormats: matches.flatMap(choice => choice ? [choice] : []) };
  }
  const [genres, tags, studios, years, ratings, media, disc] = await Promise.all([
    collect(music ? 'MusicGenres' : 'Genres', 'ids'), collect('Tags', 'ids'), collect('Studios', 'ids'),
    collect('Years', 'years'), collect('OfficialRatings', 'names'), formats(), discs(),
  ]);
  return { genres, tags, studios, years, ratings, ...media, ...disc };
}

/** @param {URLSearchParams} params @param {NonNullable<Query['filters']>} filters @param {boolean} variant */
function videoFilters(params, filters, variant) {
  const { resolution, videoFeatures } = filters;
  const discs = filters.discFormats;
  if (discs !== undefined) {
    if (!supportsDisc(params.get('IncludeItemTypes') ?? '') || !Array.isArray(discs) || !discs.length ||
      discs.length !== new Set(discs).size || discs.some(value => !discFormats.some(row => row.value === value))) throw Error('request');
    params.set('VideoTypes', discs.join(','));
  }
  if (resolution !== undefined) {
    if (variant) {
      // The Web client uses inclusive width intervals, including for 4K.
      const bounds = { sd: [0, 1199], hd: [1200, 2200], '720p': [1200, 1799], '1080p': [1800, 2200], '4k': [3800, 0] };
      if (!Object.hasOwn(bounds, resolution)) throw new Error('request');
      const [min, max] = bounds[resolution];
      if (min) params.set('MinWidth', String(min));
      if (max) params.set('MaxWidth', String(max));
    } else if (resolution === '4k') params.set('Is4K', 'true');
    else if (resolution === 'hd' || resolution === 'sd') params.set('IsHD', String(resolution === 'hd'));
    else throw new Error('request');
  }
  if (videoFeatures !== undefined) {
    const names = { subtitles: 'HasSubtitles', trailers: 'HasTrailer', extras: 'HasSpecialFeature',
      themeAudio: 'HasThemeSong', themeVideo: 'HasThemeVideo', stereoscopic: 'Is3D' };
    if (!Array.isArray(videoFeatures)) throw new Error('request');
    for (const feature of videoFeatures) {
      if (typeof feature !== 'string' || !Object.hasOwn(names, feature)) throw new Error('request');
      params.set(names[/** @type {keyof typeof names} */ (feature)], 'true');
    }
  }
}

/** @param {URLSearchParams} params @param {NonNullable<Query['filters']>} filters
 * @param {{variant: boolean; modern: boolean; native: boolean; extendedVideo: boolean}} capabilities */
export function applyFilters(params, filters, { variant, modern, native, extendedVideo }) {
  videoFilters(params, filters, variant);
  /** @type {[Facet, string, string][]} */
  const fields = [
    ['years', 'Years', ','], ['ratings', 'OfficialRatings', '|'],
    ['genres', variant || modern ? 'GenreIds' : 'Genres', variant || modern ? ',' : '|'],
    ['tags', variant ? 'TagIds' : 'Tags', variant ? ',' : '|'],
    ['studios', 'StudioIds', ','],
    ['audioLanguages', 'AudioLanguages', ','], ['subtitleLanguages', 'SubtitleLanguages', ','],
  ];
  let media = false;
  for (const [field, name] of [...audioFormats, ...videoFormats, rangeFormat]) {
    if (!filters[field]?.length) continue;
    if (!variant && !native || field === 'videoRanges' && !extendedVideo) throw new Error('request');
    media = true;
    fields.push([field, name, ',']);
  }
  for (const [field, name, delimiter] of fields) {
    const values = filters[field];
    if (!values?.length) continue;
    if (!Array.isArray(values) || params.has(name) || !modern && !variant && name.endsWith('Languages') ||
      values.some(value => typeof value !== 'string' || !value.trim() || /\p{Cc}/u.test(value) || value.includes(delimiter) ||
        field === 'years' && (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))))) throw new Error('request');
    params.set(name, [...new Set(values)].join(delimiter));
  }
  if (filters.hdr) {
    if (!extendedVideo) throw new Error('request');
    const ranges = filters.videoRanges?.length ? filters.videoRanges.filter(value =>
      hdrTypes.some(type => type.toLowerCase() === value.toLowerCase())) : hdrTypes;
    if (!ranges.length) return 'empty';
    params.set('ExtendedVideoTypes', [...new Set(ranges)].join(','));
    media = true;
  }
  return media ? 'media' : 'standard';
}
