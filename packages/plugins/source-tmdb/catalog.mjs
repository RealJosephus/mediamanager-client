// @ts-check
// Portable optional pure metadata discovery source (default OFF) with stale-while-revalidate caching.

const DEFAULT_API_BASE = 'https://api.themoviedb.org/3/';
const DEFAULT_API_KEY = '4219e299c89411838049ab0dab19ebd5';
const DEFAULT_IMAGE_BASE = 'https://image.tmdb.org/t/p/w500';
const DEFAULT_TTL_MS = 3600_000;
const TMDB_PAGE_SIZE = 20;
/** @typedef {import('../../plugin-sdk/src/index.ts').SourceDiscoveryOrder} DiscoveryOrder */

/** @param {string} address */
function normalizeApiBase(address) {
  let url;
  try { url = new URL(address); } catch { throw new Error('address'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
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
 * @typedef {{ get(key: string): Promise<string | null>, set(key: string, value: string): Promise<void> }} CacheStorage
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

/** @param {unknown} value */
function label(value) { return typeof value === 'string' && value.trim() ? value.trim() : undefined; }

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
  const genres = rows(raw.genres).flatMap(row => label(row.name) ?? []);
  const episodeCount = series && Number.isSafeInteger(raw.number_of_episodes) ? raw.number_of_episodes : undefined;
  return { people, remoteTrailers, seasons, episodeCount, contentRating, genres };
}

/** @param {Record<string, unknown>} raw @param {'movie' | 'series'} domain @param {string} imageBase @param {string} locale @returns {TmdbEntry} */
function normalizeEntry(raw, domain, imageBase, locale) {
  const id = String(raw.id ?? '');
  if (!/^\d+$/.test(id)) throw new Error('response');
  const original = domain === 'movie' ? raw.original_title : raw.original_name;
  const title = String((domain === 'movie' ? raw.title : raw.name) || original || '');
  const titleLanguage = title === original && typeof raw.original_language === 'string' && /^[a-z]{2,3}$/i.test(raw.original_language)
    ? raw.original_language : locale;
  const premiereDate = domain === 'movie'
    ? (typeof raw.release_date === 'string' && raw.release_date ? raw.release_date : undefined)
    : (typeof raw.first_air_date === 'string' && raw.first_air_date ? raw.first_air_date : undefined);
  const latestEpisodeAiredAt = domain === 'series' && typeof raw.last_air_date === 'string' && raw.last_air_date
    ? raw.last_air_date : undefined;
  const external = /** @type {Record<string, unknown> | undefined} */ (raw.external_ids);
  const imdb = typeof external?.imdb_id === 'string' && external.imdb_id.trim()
    ? external.imdb_id.trim().toLowerCase()
    : typeof raw.imdb_id === 'string' && raw.imdb_id.trim() ? raw.imdb_id.trim().toLowerCase() : undefined;
  const tvdb = typeof external?.tvdb_id === 'number' && Number.isSafeInteger(external.tvdb_id)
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
 * @param {{ apiToken?: string, locale?: string, baseUrl?: string, imageBaseUrl?: string, ttlMs?: number, storage?: CacheStorage, now?: () => number }} config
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
  const ttlMs = config.ttlMs ?? DEFAULT_TTL_MS;
  const now = config.now ?? (() => Date.now());
  const pendingRevalidations = new Map();

  /** @param {string} path @param {Record<string, string>} [params] */
  async function fetchJson(path, params = {}) {
    const url = new URL(path.replace(/^\/+/, ''), base);
    if (!url.href.startsWith(base)) throw new Error('address');
    url.searchParams.set('language', locale);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    if (key) url.searchParams.set('api_key', key);
    let response;
    try {
      response = await fetch(url, {
        headers: key ? { Accept: 'application/json' } : { Authorization: 'Bearer ' + token, Accept: 'application/json' },
        credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      throw new Error('request');
    }
    if (!response.ok) throw new Error(response.status === 401 ? 'unauthorized' : response.status === 403 ? 'forbidden' : 'request');
    try {
      return await response.json();
    } catch {
      throw new Error('response');
    }
  }

  /**
   * Stale-while-revalidate query cache keyed by (locale, queryKey).
   * Encodes components so user input (such as trailing colons) never produces "::" in scoped storage keys.
   * @template T
   * @param {string} queryKey
   * @param {() => Promise<T>} loader
   * @returns {Promise<{ data: T, cache: 'fresh' | 'stale' | 'miss' }>}
   */
  async function cached(queryKey, loader) {
    const storageKey = `${encodeURIComponent(base)}|${encodeURIComponent(locale)}|${queryKey.replace(/:/g, '%3A')}`;
    const raw = config.storage ? await config.storage.get(storageKey) : null;
    /** @type {{ savedAt: number, data: T } | undefined} */
    let entry;
    if (raw) {
      try { entry = JSON.parse(raw); } catch { entry = undefined; }
    }
    const refresh = async () => {
      const data = await loader();
      if (config.storage) await config.storage.set(storageKey, JSON.stringify({ savedAt: now(), data }));
      return data;
    };
    if (entry && typeof entry.savedAt === 'number') {
      if (now() - entry.savedAt < ttlMs) return { data: entry.data, cache: 'fresh' };
      // Stale hit: return cached data immediately and trigger a deduplicated background refresh.
      if (!pendingRevalidations.has(storageKey)) {
        const work = refresh().catch(() => entry?.data).finally(() => pendingRevalidations.delete(storageKey));
        pendingRevalidations.set(storageKey, work);
      }
      return { data: entry.data, cache: 'stale' };
    }
    return { data: await refresh(), cache: 'miss' };
  }

  return {
    playable: /** @type {const} */ (false),
    /** Wait for any in-flight stale-while-revalidate background refreshes (useful for tests/shutdown). */
    async flushRevalidations() {
      await Promise.allSettled([...pendingRevalidations.values()]);
    },
    /** @param {'day' | 'week'} window @param {number} page */
    async trending(window, page) {
      const endpoint = 'trending/all/' + (window === 'week' ? 'week' : 'day');
      return cached(endpoint + '|' + page, async () => {
        const payload = await fetchJson(endpoint, { page: String(page) });
        const entries = rows(payload.results).flatMap(item =>
          item.media_type === 'movie' || item.media_type === 'tv'
            ? [normalizeEntry(item, item.media_type === 'movie' ? 'movie' : 'series', imageBase, locale)] : []);
        return { entries, totalPages: Number.isSafeInteger(payload.total_pages) ? payload.total_pages : 1 };
      });
    },
    /** @param {'movie' | 'series'} domain @param {number} [page] @param {DiscoveryOrder} [order] */
    async discover(domain, page = 1, order) {
      const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
      const type = domain === 'movie' ? 'movie' : 'tv';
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
      const cacheKey = endpoint.startsWith('discover/') ? `${endpoint}|${today}|${safePage}` : `${endpoint}|${safePage}`;
      return cached(cacheKey, async () => {
        const payload = await fetchJson(endpoint, params);
        const results = Array.isArray(payload.results) ? payload.results : [];
        return {
          entries: results.map(/** @param {Record<string, unknown>} item */ item => normalizeEntry(item, domain, imageBase, locale)),
          totalPages: Number.isInteger(payload.total_pages) && payload.total_pages > 0 ? payload.total_pages : 1,
        };
      });
    },
    /** @param {'movie' | 'series'} domain @param {string} query @param {number} [page] */
    async search(domain, query, page = 1) {
      const safePage = Number.isInteger(page) && page >= 1 ? page : 1;
      const trimmed = query.trim();
      const endpoint = domain === 'movie' ? 'search/movie' : 'search/tv';
      return cached(`${endpoint}|${encodeURIComponent(trimmed)}|${safePage}`, async () => {
        const payload = await fetchJson(endpoint, { query: trimmed, page: String(safePage) });
        const results = Array.isArray(payload.results) ? payload.results : [];
        return {
          entries: results.map(/** @param {Record<string, unknown>} item */ item => normalizeEntry(item, domain, imageBase, locale)),
          totalPages: Number.isInteger(payload.total_pages) && payload.total_pages > 0 ? payload.total_pages : 1,
        };
      });
    },
    /** @param {'movie' | 'series'} domain @param {string} tmdbId */
    async details(domain, tmdbId) {
      if (!/^\d+$/.test(tmdbId)) throw new Error('response');
      const endpoint = (domain === 'movie' ? 'movie/' : 'tv/') + tmdbId;
      const fields = 'external_ids,images,credits,videos,' + (domain === 'movie' ? 'release_dates' : 'content_ratings');
      return cached(`detail|${endpoint}|${fields}`, async () => {
        const payload = await fetchJson(endpoint, {
          append_to_response: fields, include_image_language: imageLanguages.map(String).join(','),
        });
        const detail = normalizeEntry({ ...payload,
          poster_path: localizedImage(payload.images?.posters, imageLanguages) ?? payload.poster_path,
          backdrop_path: localizedImage(payload.images?.backdrops, [null]) ?? payload.backdrop_path }, domain, imageBase, locale);
        if (detail.id !== tmdbId) throw new Error('response');
        return { ...detail, ...supplementary(payload, imageBase, locale, domain === 'series') };
      });
    },
    /** @param {string} seriesId @param {string} seasonId */
    async episodes(seriesId, seasonId) {
      if (!/^\d+$/.test(seriesId) || !/^\d+$/.test(seasonId)) throw new Error('response');
      const endpoint = 'tv/' + seriesId + '/season/' + seasonId;
      return cached(endpoint, async () => {
        const payload = await fetchJson(endpoint);
        if (String(payload.season_number) !== seasonId || !Array.isArray(payload.episodes)) throw new Error('response');
        return rows(payload.episodes).flatMap(row => {
          if (!Number.isSafeInteger(row.id) || !Number.isSafeInteger(row.episode_number) ||
              row.show_id != null && String(row.show_id) !== seriesId ||
              row.season_number != null && String(row.season_number) !== seasonId) return [];
          return [{ id: String(row.id), seriesId, seasonId, seriesName: '', title: label(row.name) ?? String(row.episode_number),
            seasonNumber: Number(seasonId), episodeNumber: row.episode_number, overview: label(row.overview) ?? '',
            thumbUrl: artwork(imageBase, row.still_path), position: 0, duration: duration(row.runtime) }];
        });
      });
    },
  };
}

/**
 * Uniform plugin entry matching the protocol-neutral SourcePlugin contract (metadata-only, non-playable).
 * @param {import('../../plugin-sdk/src/index.ts').SourcePluginFieldValues} values
 * @param {{ deviceId: string, appVersion: string, locale: string, storage: { get(k: string): Promise<string | null>, set(k: string, v: string): Promise<void> } }} context
 */
export async function connectSource(values, context) {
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
  const ttlSeconds = Number(values.ttlSeconds);
  const ttlMs = Number.isFinite(ttlSeconds) && ttlSeconds >= 60 ? ttlSeconds * 1000 : DEFAULT_TTL_MS;
  let current = override || context.locale;
  let client = createTmdbSource({ apiToken, baseUrl, locale: current, ttlMs, storage: context.storage });
  /** @param {string} [language] */
  function localized(language) {
    const next = override || language || context.locale;
    if (next !== current) {
      client = createTmdbSource({ apiToken, baseUrl, locale: next, ttlMs, storage: context.storage });
      current = next;
    }
    return client;
  }
  if (!restoring) {
    // The built-in catalog has nothing to authenticate. Fetch the visible rows directly.
    if (apiToken || baseUrl) await client.discover('movie', 1);
    await context.storage.set('settings', JSON.stringify({ apiToken, baseUrl, locale: values.locale, ttlSeconds: values.ttlSeconds }));
  }
  /** @param {TmdbEntry} entry */
  function catalogEntry(entry) {
    return {
      id: entry.id, title: entry.title, year: entry.year, premiereDate: entry.premiereDate,
      titleLanguage: entry.titleLanguage, overviewLanguage: entry.overviewLanguage,
      latestEpisodeAiredAt: entry.latestEpisodeAiredAt, overview: entry.overview,
      posterUrl: entry.posterUrl, backdropUrl: entry.backdropUrl, duration: entry.duration, position: 0, providerIds: entry.providerIds,
      contentRating: entry.contentRating, communityRating: entry.communityRating, genres: entry.genres, people: entry.people,
      remoteTrailers: entry.remoteTrailers, seasons: entry.seasons, episodeCount: entry.episodeCount,
    };
  }

  /** @param {'movie' | 'series'} domain @param {string} search @param {number} offset @param {string} [language] @param {DiscoveryOrder} [order] */
  async function query(domain, search, offset = 0, language, order) {
    const source = localized(language);
    const safeOffset = Number.isFinite(offset) && offset >= 0 ? Math.floor(offset) : 0;
    const page = Math.floor(safeOffset / TMDB_PAGE_SIZE) + 1;
    const result = search.trim()
      ? await source.search(domain, search.trim(), page)
      : await source.discover(domain, page, order);
    const hasNext = result.data.entries.length > 0 && page < result.data.totalPages;
    return {
      entries: result.data.entries.map(catalogEntry),
      next: hasNext ? page * TMDB_PAGE_SIZE : null,
    };
  }

  /** @param {string} itemId */
  async function details(itemId) {
    const { data: entry } = await client.details('movie', itemId.replace(/^movie:/, ''));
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
    discoverySettings: { baseUrl: baseUrl ?? '', locale: override, ttlSeconds: ttlMs / 1000 },
    ...apiToken && {
      /** @param {Parameters<typeof connectSource>[0]} next @param {Parameters<typeof connectSource>[1]} target
       * @returns {Promise<import('../../plugin-sdk/src/index.ts').SourceSession>} */
      reconfigureDiscovery(next, target) {
        const address = normalizeApiBase(String(next.baseUrl ?? '').trim() || DEFAULT_API_BASE);
        const keep = !String(next.apiToken ?? '').trim() && address === normalizeApiBase(baseUrl ?? DEFAULT_API_BASE);
        return openSource(keep ? { ...next, apiToken } : next, target, false);
      },
    },
    address: normalizeApiBase(baseUrl ?? DEFAULT_API_BASE),
    playable: false,
    /** @param {string} search @param {number} [offset] @param {boolean} [_resume] @param {string} [language] @param {DiscoveryOrder} [order] */
    browseMovies: (search, offset = 0, _resume, language, order) => query('movie', search, offset, language, order),
    /** @param {string} search @param {number} [offset] @param {string} [language] @param {DiscoveryOrder} [order] */
    browseSeries: (search, offset = 0, language, order) => query('series', search, offset, language, order),
    /** @param {'day' | 'week'} window @param {number} offset @param {string} [language] */
    async browseTrending(window, offset, language) {
      const page = Math.floor(Math.max(0, offset) / TMDB_PAGE_SIZE) + 1;
      const { data } = await localized(language).trending(window, page);
      return { entries: data.entries.map((/** @type {TmdbEntry} */ entry) => ({ ...catalogEntry(entry), domain: entry.domain })),
        next: page < data.totalPages ? page * TMDB_PAGE_SIZE : null };
    },
    /** @param {'movie' | 'series'} domain @param {string} itemId @param {string} [language] */
    async catalogDetails(domain, itemId, language) {
      return catalogEntry((await localized(language).details(domain, itemId)).data);
    },
    /** @param {string} itemId @param {string} [seasonId] @param {string} [language] */
    async seasonEpisodes(itemId, seasonId, language) {
      if (!seasonId) throw new Error('response');
      return (await localized(language).episodes(itemId, seasonId)).data;
    },
    details,
    signOut: () => client.flushRevalidations(),
  };
}
