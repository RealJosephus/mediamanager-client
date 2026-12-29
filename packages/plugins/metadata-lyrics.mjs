// @ts-check

import { openMetadataSnapshot } from './metadata-review.mjs';
import { attachmentBytes, fileAttachment } from '../plugin-sdk/src/file-data.ts';
import { action } from './media-browser-controls.mjs';
import { sameSetting } from './media-browser-configuration.mjs';
import { lyricPage, lyricPrefix as prefix, validMetadataId } from './metadata-page.mjs';
import { records } from './metadata-values.mjs';
import { key, record } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {Record<string, any>} Row */
/** @typedef {{id: string, label: string, matches: {provider: string, document: Row}[]}} Candidate */
/** @typedef {{version: string, page: string, start: number, results?: Candidate[], selected?: Candidate, preview?: Row}} Cursor */

const formats = ['lrc', 'elrc', 'txt'];

/** @param {unknown} ticks */
function timestamp(ticks) {
  if (typeof ticks !== 'number' && !(typeof ticks === 'string' && /^\d+$/.test(ticks))) return;
  const value = Number(ticks);
  if (!Number.isSafeInteger(value) || value < 0) return;
  const ms = Math.floor(value / 10000);
  return String(Math.floor(ms / 60000)).padStart(2, '0') + ':' + String(Math.floor(ms / 1000) % 60).padStart(2, '0')
    + '.' + String(ms % 1000).padStart(3, '0');
}

/** @param {unknown} value */
function document(value) {
  const data = record(value);
  if (!Array.isArray(data.Lyrics) || records(data.Lyrics).some(line => typeof line.Text !== 'string')) throw new Error('response');
  return data;
}

/** Preserve the complete line and show any enhanced LRC word timing beneath it.
 * @param {Row} row */
function lyricText(row) {
  const words = [];
  for (const cue of records(row.Cues)) {
    const time = timestamp(cue.Start);
    if (!time || !Number.isSafeInteger(cue.Position) || !Number.isSafeInteger(cue.EndPosition)
        || cue.Position < 0 || cue.EndPosition <= cue.Position || cue.EndPosition > row.Text.length) continue;
    const end = timestamp(cue.End);
    const word = row.Text.slice(cue.Position, cue.EndPosition).trim();
    if (word) words.push(time + (end ? '–' + end : '') + ' ' + word);
  }
  return [row.Text || '♪', ...words].join('\n');
}

/** @param {Translate} tr @param {Row[]} rows @param {number} start @param {number} size
 * @param {boolean} [timed] @returns {Field[]} */
export function lyricFields(tr, rows, start, size, timed = true) {
  return rows.slice(start, start + size).map((row, index) => ({
    kind: 'status-card', id: 'line' + (start + index),
    label: timed && timestamp(row.Start) || tr.number(start + index + 1), description: lyricText(row),
  }));
}

/** @param {Translate} tr @param {Request} request @param {() => Promise<string>} authorize @param {Review} [reviewConfiguration]
 * @param {boolean} [native] */
export function lyricEditor(tr, request, authorize, reviewConfiguration, native = false) {
  const maxBytes = reviewConfiguration || native ? 16 * 1024 * 1024 : undefined;
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @type {Cursor | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(prefix);
  /** @param {Row} item */
  const links = item => lyricPage(item) ? [{ value: prefix + item.Id, label: tr('Manage lyrics') }] : [];

  /** @param {string} id */
  async function inspect(id) {
    const user = await authorize();
    const itemPath = 'Items/' + id, editor = itemPath + '/MetadataEditor';
    const review = await reviewConfiguration?.(editor);
    const item = record(await (await request('Users/' + user + '/' + itemPath)).json());
    if (key(item.Id) !== key(id) || !lyricPage(item)) throw new Error('configuration-changed');
    const local = 'Audio/' + id + '/Lyrics', remote = 'Audio/' + id + '/RemoteSearch/Lyrics';
    let current;
    try { current = document(await (await request(local)).json()); }
    catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status !== 404) throw error;
    }
    if (review) await (await review.write(editor, { method: 'GET' })).arrayBuffer();
    const version = JSON.stringify([review?.revisionTag, item.Name, item.Type, item.Path, item.Album, item.Artists,
      records(item.MediaStreams).filter(row => row.Type === 'Lyric').map(row => [row.Index, row.Path, row.Codec]), current]);
    return { current, version, title: String(item.Name ?? id), local, remote, review };
  }

  /** @param {Row} data */
  function description(data) {
    const info = data.Metadata ?? {};
    const synced = info.IsSynced ?? data.Lyrics.some(/** @param {Row} line */ line => line.Start != null);
    return [info.Artist, info.Album, info.Title, info.Author, info.By, info.Creator, info.Version,
      timestamp(info.Length), synced ? tr('Timed lyrics') : tr('Plain lyrics')].filter(value => typeof value === 'string' && value).join(' · ');
  }

  /** @param {string} path @returns {Promise<Candidate[]>} */
  async function find(path) {
    const response = await (await request(path, { timeoutMs: 120000 })).json();
    if (!Array.isArray(response)) throw new Error('response');
    // A native ordered provider chain can return several search previews
    // for a single download ID. Only the provider route selects the file.
    /** @type {Map<string, Candidate['matches']>} */
    const groups = new Map();
    for (const row of records(response)) {
      const id = row.Id;
      if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..' || /[\\/\x00-\x1f]/.test(id)
        || row.ProviderName != null && typeof row.ProviderName !== 'string') throw new Error('response');
      const matches = groups.get(id) ?? [];
      matches.push({ provider: row.ProviderName ?? '', document: document(row.Lyrics) });
      groups.set(id, matches);
    }
    return Array.from(groups, ([id, matches]) => ({ id, matches,
      label: tr.list([...new Set(matches.map(match => [match.provider, description(match.document)].filter(Boolean).join(' · ')))]) }));
  }

  /** @param {Candidate} selected */
  async function readPreview(selected) {
    try {
      const response = await request('Providers/Lyrics/' + encodeURIComponent(selected.id), { cache: 'no-store', timeoutMs: 120000 });
      return document(await response.json());
    } catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 404) throw new Error('configuration-changed');
      throw error;
    }
  }

  /** @param {string} page */
  async function open(page) {
    const id = page.slice(prefix.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const position = next?.page === page ? next : undefined;
    next = undefined;
    const { current, version, title, remote } = await openMetadataSnapshot(position, () => inspect(id));
    if (position && position.version !== version) throw new Error('configuration-changed');
    /** @type {Cursor} */
    const cursor = position ?? { page, version, start: 0 };
    const { start, results, selected } = cursor;
    /** @type {Field[]} */
    const fields = [];
    /** @type {Map<string, Cursor>} */
    const transitions = new Map();
    /** @param {string} name @param {string} label @param {Cursor} target */
    function link(name, label, target) {
      fields.push(action(name, label, label));
      transitions.set(name, target);
    }
    const list = results && !selected;
    const data = selected ? cursor.preview : current;
    const rows = data ? records(data.Lyrics) : [];
    const size = list ? 10 : 24;
    const count = list && results ? results.length : rows.length;
    if (results) link('currentLyrics', tr('Current lyrics'), { page, version, start: 0 });
    if (start > 0) link('previousLyrics', tr('Previous page'), { ...cursor, start: start - size });
    if (results && !selected) {
      if (!count) fields.push({ kind: 'status-card', id: 'emptyMatches', label: tr('No lyrics found.') });
      for (const [offset, match] of results.slice(start, start + size).entries()) {
        const index = start + offset;
        fields.push({ kind: 'status-card', id: 'match' + index, label: match.label });
        link('previewLyrics' + index, tr('Preview lyrics {index}', { index: tr.number(index + 1) }),
          { ...cursor, start: 0, selected: match });
      }
    } else {
      if (selected && results) {
        const index = results.indexOf(selected);
        link('lyricResults', tr('Back to results'), { page, version, results, start: Math.floor(index / 10) * 10 });
        fields.push(action('downloadLyrics', tr('Download lyrics'),
          tr('Save {match} for {title}? This can replace an existing file.', { match: selected.label, title })));
      } else {
        fields.push(action('searchLyrics', tr('Search lyrics'), tr('Search lyric providers for {title}?', { title })),
          { ...action('uploadLyrics', tr('Choose lyrics file'), tr('Upload lyrics for {title}? This can replace an existing file.', { title })),
            attachment: 'file', extensions: formats, maxBytes });
        if (current) fields.push(action('deleteLyrics', tr('Delete lyrics'),
          tr('Delete all external lyrics for {title} from the server?', { title })));
      }
      fields.push({ kind: 'status-card', id: 'lyricDetails', label: selected?.label ?? (data ? description(data) : tr('No lyrics found.')) });
      fields.push(...lyricFields(tr, rows, start, size, data?.Metadata?.IsSynced !== false));
    }
    if (start + size < count) link('nextLyrics', tr('Next page'), { ...cursor, start: start + size });
    return { id, page, title, version, remote, current, fields, transitions, cursor, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    return { schema: { version: 1, sections: [{ id: 'lyrics', title: view.title, fields: view.fields }] }, values: {}, baselineSnapshot };
  }

  /** @param {string} name @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(name, values, baseline) {
    const view = revisions.get(baseline);
    if (!view || view.page !== baseline.page || view.used) throw new Error('configuration-changed');
    if (!view.fields.some(field => field.id === name && field.kind === 'danger-action')) throw new Error('forbidden');
    if (Object.keys(values).length !== (name === 'uploadLyrics' ? 1 : 0)) throw new Error('invalid-setting');
    await authorize();
    let target = view.transitions.get(name);
    if (name === 'searchLyrics') {
      target = { page: view.page, start: 0, version: view.version, results: await find(view.remote) };
    }
    if (target?.selected && !target.preview) {
      const preview = await readPreview(target.selected);
      await authorize();
      target = { ...target, preview };
    }
    if (target) {
      if (view.used) throw new Error('configuration-changed');
      next = target;
      view.used = true;
      return { outcome: 'completed', message: tr('Lyrics view updated.') };
    }
    /** @type {import('../plugin-sdk/src/index.ts').SourceRequestInit} */
    const init = { method: 'POST', timeoutMs: 120000 };
    let suffix = '';
    if (name === 'uploadLyrics') {
      const file = fileAttachment(values.uploadLyrics, formats, maxBytes);
      if (!file) throw new Error('invalid-setting');
      suffix = '?fileName=lyrics.' + file.extension;
      init.headers = { 'Content-Type': 'text/plain' };
      init.body = attachmentBytes(file).buffer;
    } else if (name === 'downloadLyrics' && view.cursor.selected) {
      const selected = view.cursor.selected;
      const match = (await find(view.remote)).find(row => row.id === selected.id);
      if (!match || !sameSetting(match.matches, selected.matches) || !view.cursor.preview
        || !sameSetting(await readPreview(selected), view.cursor.preview)) throw new Error('configuration-changed');
      suffix = '/' + encodeURIComponent(selected.id);
    } else if (name === 'deleteLyrics' && view.current) init.method = 'DELETE';
    else throw new Error('forbidden');
    const fresh = await inspect(view.id);
    if (fresh.version !== view.version) throw new Error('configuration-changed');
    await authorize();
    if (view.used) throw new Error('configuration-changed');
    view.used = true;
    const result = await (fresh.review?.write ?? request)((name === 'downloadLyrics' ? fresh.remote : fresh.local) + suffix, init);
    if (init.method === 'DELETE') return { outcome: 'completed', message: tr('Lyrics deleted.') };
    document(await result.json());
    return { outcome: 'completed', message: tr('Lyrics saved. Reload after the library refresh.') };
  }

  return { owns, links, load, act, reset() { next = undefined; } };
}
