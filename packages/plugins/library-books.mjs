// @ts-check
import { readLibraryJson } from './library-read.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourceBookManifest} Manifest */
/** @typedef {import('../plugin-sdk/src/index.ts').ScopedStorage} Storage */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceCatalogEntry} Entry */
/** @typedef {Record<string, any>} Row */

/** @param {unknown} value */
function ticks(value) {
  const count = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? count : 0;
}

/** @param {Manifest['format']} format @param {unknown} value @returns {value is number} */
function validPosition(format, value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && (format === 'epub'
    ? value <= 1 : Number.isSafeInteger(value) && Number.isSafeInteger(value * 10000));
}

/** A signed URL is only a format hint. The file itself always comes from the
 * authenticated catalog endpoint. Preserve literal # and ? in local paths.
 * @param {Row} item @param {readonly Manifest['format'][]} formats */
function findFormat(item, formats) {
  const source = item.MediaSources?.[0];
  const hints = [item.Container, source?.Container];
  for (const path of [item.Path, source?.Path]) {
    if (typeof path !== 'string') continue;
    const filename = path.includes('://') ? path.split(/[?#]/, 1)[0] : path;
    hints.push(filename && /\.([a-z0-9]+)$/i.exec(filename)?.[1]);
  }
  for (const hint of hints) {
    if (typeof hint !== 'string') continue;
    const format = formats.find(value => value === hint.trim().toLowerCase());
    if (format) return format;
  }
  throw Error('unsupported');
}

/**
 * Each source chooses its own identifier rules, supported formats and verified
 * progress units. A catalog with no safe write contract stays local.
 * @param {{
 *   request(path: string, init?: import('../plugin-sdk/src/index.ts').SourceRequestInit): Promise<Response>,
 *   serialized<T>(task: () => Promise<T>): Promise<T>, storage?: Storage, root: string, userId: string, serverId: string,
 *   token(): string, key: 'ApiKey' | 'api_key', pageSize: number, identifier(value: string): string,
 *   providerIds(value: Record<string, unknown> | undefined): Entry['providerIds'],
 *   editEntry(item: Row): import('../plugin-sdk/src/index.ts').SourceItemEditor, direction(item: Row): unknown,
 *   formats: readonly Manifest['format'][], progress?: { limitPages: boolean, lastPlayed: boolean,
 *     canWrite?(signal?: AbortSignal): Promise<boolean> },
 * }} options
 * @returns {Required<Pick<import('../plugin-sdk/src/index.ts').SourceSession, 'browseBooks' | 'bookManifest' | 'reportBookProgress'>>}
 */
export function libraryBooks(options) {
  const { root, userId, serverId, identifier, storage, request, serialized } = options;
  const items = 'Users/' + encodeURIComponent(userId) + '/Items';
  const prefix = 'book:' + encodeURIComponent(serverId || root) + ':' + encodeURIComponent(userId) + ':';
  /** @type {Map<string, { format: Manifest['format'], runtime: number, localKey: string }>} */
  const opened = new Map();

  /** @param {AbortSignal} [signal] */
  function authorize(signal) {
    if (signal?.aborted) throw Error('forbidden');
    const token = options.token();
    if (!token) throw Error('unauthorized');
    return token;
  }

  /** @param {Row} item @returns {Entry} */
  function card(item) {
    if (item?.Type !== 'Book' || typeof item.Id !== 'string' || typeof item.Name !== 'string'
      || (serverId && item.ServerId != null && item.ServerId !== serverId)) throw Error('response');
    identifier(item.Id);
    const tag = item.ImageTags?.Primary;
    let posterUrl;
    if (typeof tag === 'string' && tag.trim()) {
      const url = new URL('Items/' + encodeURIComponent(item.Id) + '/Images/Primary', root);
      url.searchParams.set('tag', tag.trim());
      url.searchParams.set('maxWidth', '400');
      url.searchParams.set(options.key, authorize());
      posterUrl = url.href;
    }
    // A book position is a page number or an EPUB fraction, never seconds.
    return { id: item.Id, title: item.Name, overview: typeof item.Overview === 'string' ? item.Overview : '',
      year: Number.isInteger(item.ProductionYear) ? item.ProductionYear : undefined,
      premiereDate: typeof item.PremiereDate === 'string' ? item.PremiereDate : undefined,
      providerIds: options.providerIds(item.ProviderIds), posterUrl, duration: 0, position: 0 };
  }

  return {
    async browseBooks(search, offset, signal) {
      authorize(signal);
      if (!Number.isSafeInteger(offset) || offset < 0) throw Error('response');
      const query = new URLSearchParams({ IncludeItemTypes: 'Book', Recursive: 'true', Fields: 'Overview',
        EnableUserData: 'true', EnableImages: 'true', EnableImageTypes: 'Primary', ImageTypeLimit: '1',
        EnableTotalRecordCount: 'true', SortBy: 'SortName', StartIndex: String(offset), Limit: String(options.pageSize) });
      if (search.trim()) query.set('SearchTerm', search.trim());
      const page = await readLibraryJson(request, items + '?' + query, signal);
      authorize(signal);
      if (!Array.isArray(page?.Items) || !Number.isSafeInteger(page.TotalRecordCount) || page.TotalRecordCount < 0) throw Error('response');
      const entries = [];
      for (const item of page.Items) if (item?.Type === 'Book') entries.push({ ...card(item), ...options.editEntry(item) });
      const end = offset + page.Items.length;
      return { entries, next: page.Items.length && end < page.TotalRecordCount ? end : null };
    },
    bookManifest(itemId, signal) {
      return serialized(async () => {
        authorize(signal);
        const id = identifier(itemId);
        opened.delete(id);
        const item = await readLibraryJson(request, items + '/' + encodeURIComponent(id) + '?Fields=Path,MediaSources', signal);
        authorize(signal);
        const book = card(item);
        if (identifier(book.id) !== id) throw Error('response');
        const format = findFormat(item, options.formats);
        const runtime = options.progress ? ticks(item.RunTimeTicks) : 0;
        const remote = options.progress ? ticks(item.UserData?.PlaybackPositionTicks) : 0;
        let position = format === 'epub' ? Math.min(1, remote / 10000000) : Math.floor(remote / 10000);
        const localKey = prefix + encodeURIComponent(id) + ':' + format;
        let finished = item.UserData?.Played === true;
        const writable = runtime > 0 && (!options.progress?.canWrite || await options.progress.canWrite(signal));
        if (!writable && storage) {
          const [saved, completion] = await Promise.all([storage.get(localKey), storage.get(localKey + ':finished')]);
          const value = Number(saved);
          if (saved === String(value) && validPosition(format, value)) position = value;
          finished ||= completion === 'true';
        }
        const url = new URL('Items/' + encodeURIComponent(book.id) + '/File', root);
        url.searchParams.set(options.key, authorize(signal));
        const direction = String(options.direction(item) ?? '').toLowerCase();
        opened.set(id, { format, runtime: writable ? runtime : 0, localKey });
        return { id: book.id, title: book.title, posterUrl: book.posterUrl, format, url: url.href,
          readingDirection: direction === 'rtl' || direction === 'ltr' ? direction : undefined,
          durationKnown: runtime > 0, position, finished };
      });
    },
    reportBookProgress(itemId, progress, signal) {
      return serialized(async () => {
        authorize(signal);
        const id = identifier(itemId);
        const book = opened.get(id);
        if (!book) throw Error('response');
        const epub = book.format === 'epub';
        const position = epub ? progress.fraction : progress.page;
        if (!validPosition(book.format, position) || (epub ? progress.page : progress.fraction) !== undefined
          || progress.finished !== undefined && typeof progress.finished !== 'boolean') throw Error('response');
        if (book.runtime && options.progress) {
          const value = epub ? Math.round(position * 10000000) : position * 10000;
          // Some catalogs use a fixed placeholder duration, unrelated to page count.
          if (!epub && options.progress.limitPages && value >= book.runtime) throw Error('response');
          await request('UserItems/' + encodeURIComponent(id) + '/UserData', { method: 'POST', keepalive: true,
            signal: signal && AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
            body: JSON.stringify({ PlaybackPositionTicks: value,
              ...(options.progress.lastPlayed && { LastPlayedDate: new Date().toISOString() }),
              ...(progress.finished === true && { Played: true }) }) }).catch(reason => {
            // Only transient failures are candidates for the reader's retry copy.
            const status = reason?.status;
            if (status >= 400 && status < 500 && ![401, 403, 408, 425, 429].includes(status)) throw Error('response');
            throw reason;
          });
          authorize(signal);
          return;
        }
        if (!storage) throw Error('unavailable');
        await storage.set(book.localKey, String(position));
        authorize(signal);
        // A position report from another reader must preserve explicit completion.
        if (progress.finished === true) await storage.set(book.localKey + ':finished', 'true');
        authorize(signal);
      });
    },
  };
}
