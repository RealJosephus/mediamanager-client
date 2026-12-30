// @ts-check

/** @typedef {Record<string, any>} Row */
/** @typedef {(path: string, query: URLSearchParams, signal?: AbortSignal) => Promise<{ Items: Row[], StartIndex?: number, TotalRecordCount?: number }>} Read */

/** @param {AbortSignal} [signal] */
export function guideSignal(signal) {
  signal?.throwIfAborted();
  return signal && AbortSignal.any([signal, AbortSignal.timeout(20000)]);
}

/** @param {(path: string, init?: RequestInit) => Promise<Response>} request @returns {Read} */
export function guidePageReader(request) {
  return async (path, query, signal) => {
    const result = await (await request(path + '?' + query, { signal: guideSignal(signal) })).json();
    signal?.throwIfAborted();
    if (!Array.isArray(result?.Items)) throw new Error('response');
    return result;
  };
}

// An empty middle page is a failed read. Preserve the current guide or archive cursor.
/** @param {Awaited<ReturnType<Read>>} page @param {number} offset */
export function checkOffset(page, offset) {
  if (!Array.isArray(page?.Items) || page.StartIndex != null && page.StartIndex !== offset) throw new Error('response');
  const total = page.TotalRecordCount;
  if (total != null && (!Number.isSafeInteger(total) || total < 0 || total > 2147483647 ||
      !page.Items.length && total > offset)) throw new Error('response');
}

// The caller asks for a single page including one lookahead row. Servers
// can cap Limit, so use their actual offset and stop at that exact budget.
// Ranked recommendations are prefixes and cannot be paged this way.
/** @param {Read} read @param {string} path @param {URLSearchParams} query @param {number} offset @param {number} limit @param {AbortSignal} [signal] */
export async function offsetRows(read, path, query, offset, limit, signal) {
  if (offset + limit > 2147483647) throw new Error('request');
  /** @type {Row[]} */
  const rows = [];
  const seen = new Set();
  while (rows.length < limit) {
    const start = offset + rows.length;
    query.set('StartIndex', String(start));
    query.set('Limit', String(limit - rows.length));
    const page = await read(path, query, signal);
    checkOffset(page, start);
    for (const row of page.Items.slice(0, limit - rows.length)) {
      if (typeof row?.Id !== 'string' || !row.Id || seen.has(row.Id)) throw new Error('response');
      seen.add(row.Id);
      rows.push(row);
    }
    if (page.TotalRecordCount == null || offset + rows.length >= page.TotalRecordCount) break;
  }
  return rows;
}
