// @ts-check
import { musicGenres } from '../library-music.mjs';
import { readLibraryJson } from '../library-read.mjs';
import { key } from '../presentation-cards.mjs';

/** @typedef {import('../library-music.mjs').MusicItem} Genre */
/** @typedef {{ parent: string, start: number, rows: Genre[], next: number | null }} Cursor */

// The Genres controller creates MusicGenre identities only under a music
// collection. Generic Genre IDs cannot seed a music mix. Merge the collection
// pages in order and advance every copy of a shared genre together.
/** @param {Parameters<typeof musicGenres>[0]} request @param {string} userId
 * @param {(id: string) => boolean} validId @param {number} limit */
export function collectionGenres(request, userId, validId, limit) {
  /** @type {{ query: string, offset: number, positions: number[] } | undefined} */
  let continuation;
  /** @param {string} search @param {number} offset @param {AbortSignal} [signal] */
  return async (search, offset, signal) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof search !== 'string') throw Error('response');
    const views = await readLibraryJson(request, 'UserViews?' +
      new URLSearchParams({ UserId: userId, IncludeHidden: 'true', IncludeExternalContent: 'false' }), signal);
    if (!Array.isArray(views?.Items)) throw Error('response');
    /** @type {string[]} */
    const parents = [];
    for (const view of views.Items) {
      if (!['music', 'musicvideos'].includes(view?.CollectionType)) continue;
      if (typeof view.Id !== 'string' || !validId(view.Id) || parents.includes(view.Id)) throw Error('response');
      parents.push(view.Id);
    }
    if (!parents.length) return { rows: [], next: null };
    if (parents.length === 1) return musicGenres(request, userId, validId, search, offset, limit, signal, parents[0]);
    const query = JSON.stringify([search.trim(), parents]);
    const resume = continuation?.query === query && continuation.offset === offset ? continuation : undefined;
    /** @type {Cursor[]} */
    const cursors = parents.map((parent, i) => ({ parent, start: 0, rows: [], next: resume?.positions[i] ?? 0 }));
    /** @param {Cursor} cursor */
    async function fill(cursor) {
      if (cursor.rows.length || cursor.next === null) return;
      const page = await musicGenres(request, userId, validId, search, cursor.next, limit, signal, cursor.parent);
      cursor.rows = page.rows;
      cursor.next = page.next;
    }
    /** @type {Genre[]} */
    const rows = [];
    let position = resume?.offset ?? 0;
    while (rows.length < limit) {
      for (const cursor of cursors) await fill(cursor);
      const first = cursors.flatMap(cursor => cursor.rows.slice(0, 1)).sort((a, b) =>
        (a.SortName ?? a.Name).localeCompare(b.SortName ?? b.Name) || a.Name.localeCompare(b.Name) ||
        String(key(a.Id)).localeCompare(String(key(b.Id))))[0];
      if (!first) break;
      if (position++ >= offset) rows.push(first);
      for (const cursor of cursors) {
        if (cursor.rows[0] && key(cursor.rows[0].Id) === key(first.Id)) {
          cursor.rows.shift();
          cursor.start++;
        }
      }
    }
    if (signal?.aborted) throw Error('forbidden');
    const next = cursors.some(cursor => cursor.rows.length || cursor.next !== null) ? position : null;
    // Keep only offsets. Re-read all data with the current account grants.
    continuation = next === null ? undefined : { query, offset: next,
      positions: cursors.map((cursor, i) => (resume?.positions[i] ?? 0) + cursor.start) };
    return { rows, next };
  };
}
