// @ts-check

/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {{ Name: string, DateModified?: string, Size?: number }} Log */
const pageSize = 100;

/** @param {string} text */
export function privateLogText(text) {
  return text.replace(/((?:authorization|cookie|set-cookie|x-emby-token|x-mediabrowser-token)\s*:[ \t]*).*/gi, '$1[redacted]')
    .replace(/((?:api[_-]?key|access[_-]?token|password|token|secret|pw)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^&,\s]+)/gi, '$1[redacted]')
    .replace(/(\/auth\/keys\/)[^/?\s"']+/gi, '$1[redacted]')
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi, '$1[redacted]@');
}

/** @param {Response} response @param {number} offset */
async function filePage(response, offset) {
  const reader = response.body?.getReader();
  /** @type {string[]} */
  const items = [];
  let count = 0, pending = '';
  /** @param {string} part @param {boolean} done */
  function append(part, done) {
    const text = pending + part;
    let start = 0;
    const separator = /\r\n?|\n/g;
    for (let match; (match = separator.exec(text)); ) {
      if (!done && match[0] === '\r' && separator.lastIndex === text.length) break;
      if (count++ >= offset) items.push(text.slice(start, match.index));
      if (items.length > pageSize) return;
      start = separator.lastIndex;
    }
    pending = text.slice(start);
    if (done && pending && count >= offset) items.push(pending);
  }
  if (!reader) append(await response.text(), true);
  else {
    const decoder = new TextDecoder();
    try {
      while (items.length <= pageSize) {
        const { done, value } = await reader.read();
        append(decoder.decode(value, { stream: !done }), done);
        if (done) break;
      }
    } finally {
      if (items.length > pageSize) await reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }
  return { lines: items.slice(0, pageSize), more: items.length > pageSize };
}

/** @param {string} name */
function valid(name) {
  return typeof name === 'string' && !/[\\/\x00-\x1f\x7f]/.test(name) && /\.(?:txt|log)$/i.test(name);
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ linePages?: boolean, queryLogs?: boolean }} options */
export function logAdmin(tr, request, { linePages = false, queryLogs = false }) {
  /** @returns {Promise<Log[]>} */
  async function inventory() {
    const data = await (await request(queryLogs ? 'System/Logs/Query' : 'System/Logs')).json();
    const rows = queryLogs ? data?.Items : data;
    if (!Array.isArray(rows)) throw Error('response');
    const seen = new Set();
    const conflicts = new Set();
    for (const log of rows) {
      if (!valid(log?.Name)) continue;
      const name = log.Name.toLowerCase();
      if (seen.has(name)) conflicts.add(name);
      seen.add(name);
    }
    return rows.filter(row => valid(row?.Name) && !conflicts.has(row.Name.toLowerCase()));
  }

  /** @param {string} name @param {number} start */
  async function read(name, start) {
    if (!linePages) return filePage(await request('System/Logs/Log?' + new URLSearchParams({ name })), start);
    const query = new URLSearchParams({ StartIndex: String(start), Limit: String(pageSize), Sanitize: 'true' });
    const data = await (await request('System/Logs/' + encodeURIComponent(name) + '/Lines?' + query)).json();
    if (!Array.isArray(data?.Items) || !data.Items.every((/** @type {unknown} */ item) => typeof item === 'string')
      || !Number.isSafeInteger(data.TotalRecordCount) || data.TotalRecordCount < 0) throw Error('response');
    return { lines: /** @type {string[]} */ (data.Items), more: data.Items.length > 0 && start + data.Items.length < data.TotalRecordCount };
  }

  /** @param {string} name @param {number} offset */
  function link(name, offset) { return 'log:' + offset + ':' + encodeURIComponent(name); }

  /** @param {string} page @returns {Promise<State>} */
  async function load(page) {
    const entries = await inventory();
    if (page === 'logs') {
      return { schema: { version: 1, sections: [{ id: 'logs', title: tr('Server logs'), fields: entries.length ? [] : [
        { id: 'empty', kind: 'status-card', label: tr('Server logs'), statusKey: 'server:noEntries' },
      ] }] }, pages: entries.map(item => ({ label: item.Name, value: link(item.Name, 0) })),
        values: entries.length ? {} : { empty: 'No entries available.' }, baselineSnapshot: { page } };
    }
    const match = /^log:(\d{1,10}):(.+)$/.exec(page);
    const entry = match && entries.find(item => link(item.Name, Number(match[1])) === page);
    if (!entry || !match || Number(match[1]) > 2147483647) throw Error('forbidden');
    const offset = Number(match[1]);
    const { lines, more } = await read(entry.Name, offset);
    const end = offset + lines.length;
    return { schema: { version: 1, sections: [{ id: 'log', title: entry.Name, fields: [
      { id: 'content', kind: 'status-card', label: [entry.Name, tr.timestamp(entry.DateModified),
        lines.length && tr.number(offset + 1) + '–' + tr.number(end)].filter(Boolean).join(' · '),
        ...!lines.length && { statusKey: 'server:noEntries' } },
    ] }] }, pages: more ? [{ label: tr('Next lines'), value: link(entry.Name, end) }] : [],
      values: { content: lines.length ? lines.map(privateLogText).join('\n') : 'No entries available.' }, baselineSnapshot: { page } };
  }
  return { load };
}
