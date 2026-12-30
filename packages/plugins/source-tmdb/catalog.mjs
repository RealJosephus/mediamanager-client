// @ts-check
import { label, videoTerms } from '../video-metadata.mjs';
import { discoveryCache, shareRead } from './discovery-cache.mjs';

const DEFAULT_API_BASE = 'https://api.themoviedb.org/3/';
const DEFAULT_API_KEY = '4219e299c89411838049ab0dab19ebd5';
const DEFAULT_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
const TMDB_PAGE_SIZE = 20;
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceDiscoveryOrder} DiscoveryOrder */
/** @typedef {{ kind: 'genre' | 'studio', id: string }} TermFilter */
/** @typedef {TmdbEntry & { sourceIndex: number }} TrendingEntry */

/** @param {number} offset */
function pageWindow(offset) {
  const start = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
  return { page: Math.floor(start / TMDB_PAGE_SIZE) + 1, skip: start % TMDB_PAGE_SIZE };
}

/** @param {string} address */
function normalizeApiBase(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(url.href)) {
    throw new Error('address');
  }
  return url.href.replace(/\/*$/, '/');
}

/** @param {number} ms */
function utcDateString(ms) {
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10);
}

/**
 * @typedef {import('../../plugin-sdk/src/index.ts').SourceCatalogDetail & { domain: 'movie' | 'series', playable: false,
 *   providerIds: { tmdb: string, imdb?: string, tvdb?: string } }} TmdbEntry
 */

/** @param {string | undefined} date */
function yearOf(date) {
  const match = /^(\d{4})-/.exec(date ?? '');
  return match ? Number(match[1]) : undefined;
}

/** @param {unknown} path */
function validImage(path) {
  return typeof path === 'string' && /^\/[\w-]+\.(?:jpe?g|png|webp)$/i.test(path);
}

/** @param {string} base @param {unknown} path @param {'w185' | 'w500' | 'w1280'} [size] */
function artwork(base, path, size = 'w500') {
  if (!validImage(path)) return;
  const root = base === DEFAULT_IMAGE_BASE ? 'https://image.tmdb.org/t/p/' + size : base.replace(/\/*$/, '');
  return root + path;
}

/** @param {unknown} images @param {readonly (string | null)[]} languages */
function localizedImage(images, languages) {
  if (!Array.isArray(images)) return;
  for (const language of languages) {
    const poster = images.find(item => item?.iso_639_1 === language && validImage(item.file_path));
    if (poster) return poster.file_path;
  }
}

/** @param {unknown} value */
function rows(value) {
  return Array.isArray(value) ? value.filter(item => item && typeof item === 'object') : [];
}

/** @param {unknown} minutes */
function duration(minutes) { return typeof minutes === 'number' && Number.isFinite(minutes) && minutes > 0 ? minutes * 60 : 0; }

/** @param {Record<string, any>} raw @param {string} imageBase @param {string} locale @param {boolean} series */
function supplementary(raw, imageBase, locale, series) {
  const observed = new Set();
  const people = [...rows(raw.created_by), ...rows(raw.credits?.crew).filter(row => row.job === 'Director'),
    ...rows(raw.credits?.cast)].flatMap(row => {
    const name = label(row.name);
    if (!name || !Number.isSafeInteger(row.id) || observed.has(row.id)) return [];
    observed.add(row.id);
    return [{ id: String(row.id), name, role: label(row.character), imageUrl: artwork(imageBase, row.profile_path, 'w185') }];
  });
  const region = locale.split('-').slice(1).find(tag => /^[a-z]{2}$/i.test(tag))?.toUpperCase();
  const rating = region && rows((series ? raw.content_ratings : raw.release_dates)?.results)
    .find(row => row.iso_3166_1 === region);
  const contentRating = series ? label(rating?.rating)
    : rows(rating?.release_dates).map(row => label(row.certification)).find(Boolean);
  const trailers = rows(raw.videos?.results).filter(row => row.type === 'Trailer' && typeof row.key === 'string')
    .sort((a, b) => Number(!!b.official) - Number(!!a.official));
  const remoteTrailers = trailers.flatMap(row => {
    const url = row.site === 'YouTube' && /^[a-zA-Z0-9_-]{11}$/.test(row.key) ? 'https://www.youtube.com/watch?v=' + row.key
      : row.site === 'Vimeo' && /^\d+$/.test(row.key) ? 'https://vimeo.com/' + row.key : undefined;
    return url ? [{ url, title: label(row.name) }] : [];
  });
  const seasons = series ? rows(raw.seasons).flatMap(row => {
    const number = row.season_number;
    if (!Number.isSafeInteger(number) || number < 0) return [];
    return [{ id: String(number), number, name: label(row.name) ?? String(number), posterUrl: artwork(imageBase, row.poster_path),
      backdropUrl: artwork(imageBase, row.backdrop_path, 'w1280'), year: yearOf(row.air_date), overview: label(row.overview),
      episodeCount: Number.isSafeInteger(row.episode_count) && row.episode_count >= 0 ? row.episode_count : undefined }];
  }) : undefined;
  const episodeCount = series && Number.isSafeInteger(raw.number_of_episodes) ? raw.number_of_episodes : undefined;
  return { people, remoteTrailers, seasons, episodeCount, contentRating,
    ...videoTerms(raw.genres, raw.production_companies, id => Number.isSafeInteger(id) && id > 0) };
}

/** @param {Record<string, unknown>} raw @param {'movie' | 'series'} domain */
function entryTitle(raw, domain) {
  const original = label(domain === 'movie' ? raw.original_title : raw.original_name);
  return { original, title: label(domain === 'movie' ? raw.title : raw.name) ?? original };
}

/** @param {Record<string, unknown>} raw @param {'movie' | 'series'} domain @param {string} imageBase @param {string} locale @returns {TmdbEntry} */
function normalizeEntry(raw, domain, imageBase, locale) {
  if (!raw || typeof raw !== 'object' || raw.media_type != null && raw.media_type !== (domain === 'movie' ? 'movie' : 'tv')
    || typeof raw.id !== 'string' && !Number.isSafeInteger(raw.id)) throw new Error('response');
  const id = String(raw.id);
  const { original, title } = entryTitle(raw, domain);
  if (!/^[1-9]\d*$/.test(id) || !title) throw new Error('response');
  const titleLanguage = title === original && typeof raw.original_language === 'string' && /^[a-z]{2,3}$/i.test(raw.original_language)
    ? raw.original_language : locale;
  const premiereDate = domain === 'movie'
    ? (typeof raw.release_date === 'string' && raw.release_date ? raw.release_date : undefined)
    : (typeof raw.first_air_date === 'string' && raw.first_air_date ? raw.first_air_date : undefined);
  const latestEpisodeAiredAt = domain === 'series' && typeof raw.last_air_date === 'string' && raw.last_air_date
    ? raw.last_air_date : undefined;
  const external = /** @type {Record<string, unknown> | undefined} */ (raw.external_ids);
  const nested = label(external?.imdb_id)?.toLowerCase(), direct = label(raw.imdb_id)?.toLowerCase();
  if (nested && direct && nested !== direct) throw new Error('response');
  const imdb = nested || direct;
  const tvdb = typeof external?.tvdb_id === 'number' && Number.isSafeInteger(external.tvdb_id) && external.tvdb_id > 0
    ? String(external.tvdb_id) : undefined;
  return {
    id, domain, playable: false, title, year: yearOf(premiereDate), premiereDate, latestEpisodeAiredAt,
    titleLanguage, overviewLanguage: raw.overview ? locale : undefined,
    overview: typeof raw.overview === 'string' ? raw.overview : '',
    duration: duration(raw.runtime), position: 0,
    communityRating: typeof raw.vote_average === 'number' && raw.vote_average > 0 && raw.vote_average <= 10 ? raw.vote_average : undefined,
    posterUrl: artwork(imageBase, raw.poster_path),
    backdropUrl: artwork(imageBase, raw.backdrop_path, 'w1280'),
    providerIds: { tmdb: id, ...(imdb ? { imdb } : {}), ...(tvdb ? { tvdb } : {}) },
  };
}

/**
 * @param {{ apiToken?: string, locale?: string, baseUrl?: string, imageBaseUrl?: string, now?: () => number,
 *   transport?: import('../../plugin-sdk/src/index.ts').SourceFetch, signal?: AbortSignal }} config
 */
export function createTmdbSource(config) {
  const base = normalizeApiBase(config.baseUrl ?? DEFAULT_API_BASE);
  const token = config.apiToken?.trim();
  // Only the canonical TMDB API can use the built-in credential. Mirrors require their own.
  if (!token && base !== DEFAULT_API_BASE) throw new Error('unauthorized');
  const key = token ? (/^[a-f0-9]{32}$/i.test(token) ? token : undefined) : DEFAULT_API_KEY;
  const imageBase = config.imageBaseUrl ?? DEFAULT_IMAGE_BASE;
  const locale = config.locale ?? 'en-US';
  if (!/^[a-z]{2,3}(?:-[a-z\d]{2,8})*$/i.test(locale)) throw new Error('language');
  const imageLanguages = [...new Set([locale.replace(/-.*/, '').toLowerCase(), 'en', null])];
  const now = config.now ?? (() => Date.now());
  // Share an active GET only. Once it settles, normal HTTP caching applies.
  /** @type {Map<string, import('./discovery-cache.mjs').Flight<any>>} */
  const pending = new Map();

  /** @param {string} path @param {Record<string, string>} [params] @param {AbortSignal} [owner] */
  async function fetchJson(path, params = {}, owner) {
    if (config.signal?.aborted) throw new Error('closed');
    const url = new URL(path.replace(/^\/+/, ''), base);
    if (!url.href.startsWith(base)) throw new Error('address');
    url.searchParams.set('language', locale);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const id = url.href;
    if (key) url.searchParams.set('api_key', key);
    return shareRead(pending, id, request => read(url, request), owner).result;
  }

  /** @param {URL} url @param {AbortSignal} request */
  async function read(url, request) {
    const timeout = AbortSignal.timeout(15000);
    const signal = AbortSignal.any(config.signal ? [config.signal, request, timeout] : [request, timeout]);
    const interrupted = () => new Error(config.signal?.aborted ? 'closed' : 'request');
    const send = () => (config.transport ?? fetch)(url, {
      headers: key ? { Accept: 'application/json' } : { Authorization: 'Bearer ' + token, Accept: 'application/json' },
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal,
    });
    let response;
    try {
      response = await send();
    } catch {
      // Retry an interrupted connection once, within the original time budget.
      if (signal.aborted) throw interrupted();
      try { response = await send(); } catch { throw interrupted(); }
    }
    if (signal.aborted || !response.ok) {
      void response.body?.cancel().catch(() => undefined);
      if (signal.aborted) throw interrupted();
      throw Object.assign(new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request'),
        { status: response.status });
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw signal.aborted ? interrupted() : new Error('response');
    }
    if (signal.aborted) throw interrupted();
    return data;
  }

  // A stale upstream page must not be stored under the requested cursor.
  // Some compatible endpoints omit counts, and empty results can report 0 pages.
  /** @param {any} payload @param {number} page */
  function pageCount(payload, page) {
    if (!Array.isArray(payload?.results) || payload.results.length > TMDB_PAGE_SIZE || payload.page !== undefined && payload.page !== page
      || payload.total_pages !== undefined && (!Number.isSafeInteger(payload.total_pages) || payload.total_pages < 0
        || payload.results.length > 0 && payload.total_pages < page)
      || payload.total_results !== undefined && (!Number.isSafeInteger(payload.total_results) || payload.total_results < 0
        || payload.results.length && payload.total_results < (page - 1) * TMDB_PAGE_SIZE + payload.results.length
        || page < payload.total_pages && payload.total_results <= page * TMDB_PAGE_SIZE)) throw new Error('response');
    return Math.max(1, Math.min(payload.total_pages ?? 1, 500));
  }

  /** @param {'movie' | 'series'} domain @param {string} endpoint @param {Record<string, string>} params @param {AbortSignal} [signal] */
  async function listing(domain, endpoint, params, signal) {
    const payload = await fetchJson(endpoint, params, signal);
    const totalPages = pageCount(payload, Number(params.page));
    /** @type {TmdbEntry[]} */
    const entries = payload.results.map(/** @param {Record<string, unknown>} item */ item => normalizeEntry(item, domain, imageBase, locale));
    if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw new Error('response');
    return { data: { entries, totalPages, total: payload.total_results === undefined ? undefined : Number(payload.total_results) } };
  }

  return {
    playable: /** @type {const} */ (false),
    /** @param {'day' | 'week'} window @param {number} page @param {AbortSignal} [signal] */
    async trending(window, page, signal) {
      const endpoint = 'trending/all/' + (window === 'week' ? 'week' : 'day');
      const payload = await fetchJson(endpoint, { page: String(page) }, signal);
      const totalPages = pageCount(payload, page);
      // People occupy positions in the upstream page even though only movies
      // and series are displayed. Retain the raw index in the cached page.
      /** @type {TrendingEntry[]} */
      const entries = payload.results.flatMap(/** @param {Record<string, unknown>} item @param {number} sourceIndex */ (item, sourceIndex) => {
        if (item?.media_type === 'person') return [];
        if (item?.media_type !== 'movie' && item?.media_type !== 'tv') throw new Error('response');
        return [{ ...normalizeEntry(item, item.media_type === 'movie' ? 'movie' : 'series', imageBase, locale), sourceIndex }];
      });
      return { data: { entries, totalPages } };
    },
    /** @param {'movie' | 'series'} domain @param {number} [page] @param {DiscoveryOrder} [order] @param {TermFilter} [term] @param {AbortSignal} [signal] */
    async discover(domain, page = 1, order, term, signal) {
      const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
      const type = domain === 'movie' ? 'movie' : 'tv';
      if (term) return listing(domain, 'discover/' + type, {
        page: String(safePage), sort_by: 'popularity.desc', [term.kind === 'genre' ? 'with_genres' : 'with_companies']: term.id,
      }, signal);
      const endpoint = order === 'day' || order === 'week' ? 'trending/' + type + '/' + order
        : order === 'popular' ? type + '/popular' : !order && type === 'tv' ? 'tv/on_the_air' : 'discover/' + type;
      const today = utcDateString(now());
      /** @type {Record<string, string>} */
      const params = { page: String(safePage) };
      if (endpoint.startsWith('discover/')) {
        const field = type === 'movie' ? 'primary_release_date' : 'first_air_date';
        params.sort_by = field + '.desc';
        params[field + '.lte'] = today;
      }
      return listing(domain, endpoint, params, signal);
    },
    /** @param {'movie' | 'series'} domain @param {string} query @param {number} [page] @param {AbortSignal} [signal] */
    async search(domain, query, page = 1, signal) {
      const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
      const trimmed = query.trim();
      const endpoint = domain === 'movie' ? 'search/movie' : 'search/tv';
      return listing(domain, endpoint, { query: trimmed, page: String(safePage) }, signal);
    },
    /** @param {'movie' | 'series'} domain @param {string} tmdbId @param {AbortSignal} [signal] */
    async details(domain, tmdbId, signal) {
      if (!/^\d+$/.test(tmdbId)) throw new Error('response');
      const endpoint = (domain === 'movie' ? 'movie/' : 'tv/') + tmdbId;
      const fields = 'external_ids,images,credits,videos,' + (domain === 'movie' ? 'release_dates' : 'content_ratings');
      const payload = await fetchJson(endpoint, {
        append_to_response: fields, include_image_language: imageLanguages.map(String).join(','),
      }, signal);
      const detail = normalizeEntry({ ...payload,
        poster_path: localizedImage(payload.images?.posters, imageLanguages) ?? payload.poster_path,
        backdrop_path: localizedImage(payload.images?.backdrops, [null]) ?? payload.backdrop_path }, domain, imageBase, locale);
      if (detail.id !== tmdbId) throw new Error('response');
      return { data: { ...detail, ...supplementary(payload, imageBase, locale, domain === 'series') } };
    },
    /** @param {string} id @param {'movie' | 'series'} domain @param {AbortSignal} [signal] */
    async filmography(id, domain, signal) {
      if (!/^\d+$/.test(id)) throw new Error('response');
      const person = await fetchJson('person/' + id, { append_to_response: 'combined_credits' }, signal);
      if (String(person.id) !== id) throw new Error('response');
      const seen = new Set();
      const credits = [...rows(person.combined_credits?.cast), ...rows(person.combined_credits?.crew)]
        .filter(row => row.media_type === (domain === 'movie' ? 'movie' : 'tv') && Number.isSafeInteger(row.id))
        .sort((a, b) => (Number(b.popularity) || 0) - (Number(a.popularity) || 0));
      const entries = credits.flatMap(row => {
        if (seen.has(row.id) || !entryTitle(row, domain).title) return [];
        const entry = normalizeEntry(row, domain, imageBase, locale);
        seen.add(row.id);
        return [{ ...entry, kind: domain }];
      });
      return { entries, next: null, total: entries.length, person: {
        overview: label(person.biography), birthDate: label(person.birthday), birthplace: label(person.place_of_birth),
      } };
    },
    /** @param {string} seriesId @param {string} seasonId @param {AbortSignal} [signal] */
    async episodes(seriesId, seasonId, signal) {
      if (!/^\d+$/.test(seriesId) || !/^\d+$/.test(seasonId)) throw new Error('response');
      const endpoint = 'tv/' + seriesId + '/season/' + seasonId;
      const payload = await fetchJson(endpoint, {}, signal);
      if (String(payload.season_number) !== seasonId || !Array.isArray(payload.episodes)) throw new Error('response');
      const data = rows(payload.episodes).flatMap(row => {
        if (!Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.episode_number) ||
            row.show_id != null && String(row.show_id) !== seriesId ||
            row.season_number != null && String(row.season_number) !== seasonId) return [];
        return [{ id: String(row.id), seriesId, seasonId, seriesName: '', title: label(row.name) ?? String(row.episode_number),
          seasonNumber: Number(seasonId), episodeNumber: row.episode_number, overview: label(row.overview) ?? '',
          thumbUrl: artwork(imageBase, row.still_path), position: 0, duration: duration(row.runtime) }];
      });
      return { data };
    },
  };
}

/**
 * Uniform plugin entry matching the protocol-neutral SourcePlugin contract (metadata-only, non-playable).
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} values
 * @param {Pick<import('../../plugin-sdk/src/index.ts').SourcePluginConnectContext, 'deviceId' | 'appVersion' | 'locale' | 'fetch' | 'signal'>
 *   & { storage: import('./discovery-cache.mjs').Storage }} context
 */
export async function connectSource(values, context) {
  if (!String(values.apiToken ?? '').trim()) {
    const stored = await context.storage.get('settings');
    if (stored) {
      const saved = JSON.parse(stored);
      const address = normalizeApiBase(String(values.baseUrl ?? '').trim() || DEFAULT_API_BASE);
      if (saved.apiToken && address === normalizeApiBase(saved.baseUrl || DEFAULT_API_BASE)) {
        return openSource({ ...values, apiToken: saved.apiToken }, context, false);
      }
    }
  }
  return openSource(values, context, false);
}

/** @param {Parameters<typeof connectSource>[1]} context */
export async function restoreSource(context) {
  const saved = await context.storage.get('settings');
  if (!saved) throw new Error('unauthorized');
  return openSource(JSON.parse(saved), context, true);
}

/**
 * @param {Parameters<typeof connectSource>[0]} values
 * @param {Parameters<typeof connectSource>[1]} context
 * @param {boolean} restoring
 */
async function openSource(values, context, restoring) {
  const apiToken = String(values.apiToken ?? '').trim();
  const baseUrl = typeof values.baseUrl === 'string' && values.baseUrl.trim() ? values.baseUrl.trim() : undefined;
  const override = typeof values.locale === 'string' ? values.locale.trim() : '';
  const generation = restoring ? values.cacheGeneration :
    (globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36));
  if (typeof generation !== 'string' || !generation.trim()) throw new Error('response');
  const closing = new AbortController();
  const signal = context.signal ? AbortSignal.any([context.signal, closing.signal]) : closing.signal;
  if (signal.aborted) throw new Error('closed');
  const cache = discoveryCache(context.storage, generation, apiToken || DEFAULT_API_KEY, signal);
  const connection = { apiToken, baseUrl, transport: context.fetch, signal };
  let current = override || context.locale;
  let client = createTmdbSource({ ...connection, locale: current });
  /** @param {string} [language] */
  function localized(language) {
    const next = override || language || context.locale;
    if (next !== current) {
      client = createTmdbSource({ ...connection, locale: next });
      current = next;
    }
    return client;
  }
  if (!restoring) {
    // The built-in catalog has nothing to authenticate. Fetch the visible rows directly.
    if (apiToken || baseUrl) await client.discover('movie', 1);
    if (signal.aborted) throw new Error('closed');
    await context.storage.set('settings', JSON.stringify({ apiToken, baseUrl, locale: values.locale, cacheGeneration: generation }));
  }

  /** @param {any} entry */
  function validEntry(entry) {
    return typeof entry?.id === 'string' && /^[1-9]\d*$/.test(entry.id) && entry.providerIds?.tmdb === entry.id
      && !!label(entry.title) && entry.playable === false && ['movie', 'series'].includes(entry.domain);
  }
  /** @param {any} result @param {number} page @param {'movie' | 'series'} [domain] */
  function validPage(result, page, domain) {
    const data = result?.data;
    return Array.isArray(data?.entries) && data.entries.length <= TMDB_PAGE_SIZE && data.entries.every(/** @param {TmdbEntry} entry */ entry =>
      validEntry(entry) && (!domain || entry.domain === domain))
      && (domain !== undefined || data.entries.every(/** @param {TrendingEntry} row @param {number} index */ (row, index) =>
        Number.isSafeInteger(row.sourceIndex) && row.sourceIndex >= 0 && row.sourceIndex < TMDB_PAGE_SIZE &&
        (!index || row.sourceIndex > data.entries[index - 1].sourceIndex)))
      && new Set(data.entries.map(/** @param {TmdbEntry} entry */ entry => entry.domain + '/' + entry.id)).size === data.entries.length
      && Number.isSafeInteger(data.totalPages) && data.totalPages > 0 && data.totalPages <= 500
      && (data.total === undefined || Number.isSafeInteger(data.total) && data.total >= 0
        && (!data.entries.length || data.total >= (page - 1) * TMDB_PAGE_SIZE + data.entries.length)
        && (page >= data.totalPages || data.total > page * TMDB_PAGE_SIZE));
  }
  /** @param {'movie' | 'series'} domain @param {string} id @param {string} [language] @param {AbortSignal} [owner] */
  function detail(domain, id, language, owner) {
    const source = localized(language ?? current);
    return cache.load([current, 'details', domain, id], request => source.details(domain, id, request),
      result => validEntry(result?.data) && result.data.domain === domain && result.data.id === id, owner);
  }
  /** @param {TmdbEntry} entry */
  function catalogEntry(entry) {
    return {
      id: entry.id, title: entry.title, year: entry.year, premiereDate: entry.premiereDate,
      titleLanguage: entry.titleLanguage, overviewLanguage: entry.overviewLanguage,
      latestEpisodeAiredAt: entry.latestEpisodeAiredAt, overview: entry.overview,
      posterUrl: entry.posterUrl, backdropUrl: entry.backdropUrl, duration: entry.duration, position: 0, providerIds: entry.providerIds,
      contentRating: entry.contentRating, communityRating: entry.communityRating, genres: entry.genres, people: entry.people,
      genreItems: entry.genreItems, studios: entry.studios,
      remoteTrailers: entry.remoteTrailers, seasons: entry.seasons, episodeCount: entry.episodeCount,
    };
  }

  /** @param {'movie' | 'series'} domain @param {string} search @param {number} offset @param {string} [language] @param {DiscoveryOrder} [order] @param {TermFilter} [term] @param {AbortSignal} [owner] */
  async function query(domain, search, offset = 0, language, order, term, owner) {
    const source = localized(language);
    const { page, skip } = pageWindow(offset);
    const result = search.trim()
      ? await source.search(domain, search.trim(), page, owner)
      : await cache.load([current, 'discover', domain, page, order ?? '', term?.kind ?? '', term?.id ?? ''],
        request => source.discover(domain, page, order, term, request), result => validPage(result, page, domain), owner);
    owner?.throwIfAborted();
    const hasNext = result.data.entries.length > 0 && page < result.data.totalPages;
    return {
      entries: result.data.entries.slice(skip).map(catalogEntry),
      total: result.data.total,
      next: hasNext ? page * TMDB_PAGE_SIZE : null,
    };
  }

  /** @param {string} itemId @param {string} [_version] @param {boolean} [_spoilers] @param {AbortSignal} [owner] */
  async function details(itemId, _version, _spoilers, owner) {
    const { data: entry } = await detail('movie', itemId.replace(/^movie:/, ''), undefined, owner);
    return {
      ...catalogEntry(entry),
      type: /** @type {'movie'} */ ('movie'),
      versionId: entry.id,
      chapters: [],
      versions: [],
    };
  }

  return {
    serverId: 'tmdb',
    accountKind: /** @type {const} */ ('anonymous'),
    serverName: 'TMDB',
    discoverySettings: { baseUrl: baseUrl ?? '', locale: override },
    ...apiToken && { discoveryCredentialKey: 'settings' },
    address: normalizeApiBase(baseUrl ?? DEFAULT_API_BASE),
    playable: false,
    /** @param {string} search @param {number} [offset] @param {boolean} [_resume] @param {string} [language] @param {DiscoveryOrder} [order] @param {AbortSignal} [owner] */
    browseMovies: (search, offset = 0, _resume, language, order, owner) => query('movie', search, offset, language, order, undefined, owner),
    /** @param {string} search @param {number} [offset] @param {string} [language] @param {DiscoveryOrder} [order] @param {AbortSignal} [owner] */
    browseSeries: (search, offset = 0, language, order, owner) => query('series', search, offset, language, order, undefined, owner),
    /** @param {'day' | 'week'} window @param {number} offset @param {string} [language] @param {AbortSignal} [owner] */
    async browseTrending(window, offset, language, owner) {
      const { page, skip } = pageWindow(offset);
      const source = localized(language);
      const { data } = await cache.load([current, 'trending', window, page], request => source.trending(window, page, request),
        result => validPage(result, page), owner);
      owner?.throwIfAborted();
      return { entries: data.entries.filter((/** @type {TrendingEntry} */ entry) => entry.sourceIndex >= skip)
        .map((/** @type {TmdbEntry} */ entry) => ({ ...catalogEntry(entry), domain: entry.domain })),
        next: page < data.totalPages ? page * TMDB_PAGE_SIZE : null };
    },
    /** @param {'movie' | 'series'} domain @param {string} itemId @param {string} [language] @param {AbortSignal} [owner] */
    async catalogDetails(domain, itemId, language, owner) {
      return catalogEntry((await detail(domain, itemId, language ?? context.locale, owner)).data);
    },
    /** @param {string} itemId @param {string} [seasonId] @param {string} [language] @param {AbortSignal} [owner] */
    async seasonEpisodes(itemId, seasonId, language, owner) {
      if (!seasonId) throw new Error('response');
      const source = localized(language);
      return (await cache.load([current, 'episodes', itemId, seasonId], request => source.episodes(itemId, seasonId, request),
        result => Array.isArray(result?.data) && result.data.every((/** @type {any} */ episode) =>
          episode?.seriesId === itemId && episode.seasonId === seasonId && typeof episode.title === 'string'), owner)).data;
    },
    /** @param {string} id @param {string} kind @param {number} [offset] @param {import('../../plugin-sdk/src/index.ts').SourceVideoFilter} [filter] @param {AbortSignal} [owner] */
    async videoExtras(id, kind, offset = 0, filter, owner) {
      if (kind === 'filmography' && !offset && (filter === 'movie' || filter === 'series')) {
        const source = client;
        return cache.load([current, 'filmography', filter, id], request => source.filmography(id, filter, request),
          result => Array.isArray(result?.entries) && result.entries.every((/** @type {any} */ entry) =>
            validEntry(entry) && entry.domain === filter && entry.kind === filter), owner);
      }
      if ((kind !== 'genre' && kind !== 'studio') || !filter || typeof filter !== 'object' || !('domain' in filter) ||
        (filter.domain !== 'movie' && filter.domain !== 'series') || !filter.id || !/^[1-9]\d*$/.test(filter.id)) throw new Error('unsupported');
      const { domain } = filter;
      const page = await query(domain, '', offset, current, undefined, { kind, id: filter.id }, owner);
      return { ...page, entries: page.entries.map(/** @param {ReturnType<typeof catalogEntry>} entry */ entry => ({ ...entry, kind: domain, playable: false })) };
    },
    details,
    async signOut() { cache.close(); closing.abort(); },
  };
}
