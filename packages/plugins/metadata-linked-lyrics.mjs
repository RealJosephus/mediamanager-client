// @ts-check

import { action } from './media-browser-controls.mjs';
import { lyricPage, lyricPrefix, validMetadataId } from './metadata-page.mjs';
import { lyricEvents } from './lyric-events.mjs';
import { lyricFields } from './metadata-lyrics.mjs';
import { records } from './metadata-values.mjs';
import { key, record, validId } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {{source: string, index: number, label: string, local: boolean, preferred: boolean}} Track */
/** @typedef {{page: string, version: string, selected: number, start: number, content?: string}} Position */

/** Linked music sources publish lyric files as subtitle streams. The
 * native whole-song mutation and its provider routes do not apply here.
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {() => Promise<{user: string, remove: boolean}>} authorize */
export function linkedLyricEditor(tr, request, authorize) {
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const views = new WeakMap();
  /** @type {Position | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(lyricPrefix);
  /** @param {Record<string, any>} item */
  const links = item => lyricPage(item) ? [{ value: lyricPrefix + item.Id, label: tr('Manage lyrics') }] : [];

  /** @param {string} id */
  async function inspect(id) {
    const { user, remove } = await authorize();
    const path = 'Users/' + user + '/Items/' + id + '?Fields=MediaSources,MediaStreams';
    const item = record(await (await request(path, { cache: 'no-store' })).json());
    if (key(item.Id) !== key(id) || !lyricPage(item)) throw Error('configuration-changed');
    /** @type {Track[]} */
    const tracks = [];
    const identity = [];
    const sources = records(item.MediaSources);
    const ids = new Set();
    for (const source of sources) {
      if (source.ItemId && key(source.ItemId) !== key(id)) continue;
      if (!validId(source.Id) || /\x7f/.test(source.Id) || ids.has(key(source.Id))) throw Error('response');
      ids.add(key(source.Id));
      const streams = records(source.MediaStreams);
      const preferred = source.DefaultSubtitleStreamIndex ?? item.DefaultSubtitleStreamIndex;
      for (const row of streams) {
        if (row.Type !== 'Subtitle') continue;
        const index = row.Index;
        if (!Number.isSafeInteger(index) || index < 0 || streams.filter(stream => stream.Index === index).length !== 1) throw Error('response');
        const local = row.IsExternal === true && !row.IsExternalUrl && !/^[a-z][\w+.-]*:\/\//i.test(row.Path ?? '') &&
          (!row.Path || row.Path !== source.Path && row.Path !== item.Path && streams.filter(stream => stream.Path === row.Path).length === 1);
        const label = [sources.length > 1 && (source.Name || source.Container || tr.number(ids.size)),
          tr.number(index), row.DisplayTitle || row.Title, row.Language, row.Codec].filter(Boolean).join(' · ');
        tracks.push({ source: source.Id, index, label, local, preferred: index === preferred });
        identity.push([source.Path, row.Path, row.IsExternal, row.IsExternalUrl, row.Language, row.Codec, row.Title]);
      }
    }
    const version = JSON.stringify([item.Name, item.Type, item.Path, tracks, identity]);
    return { title: String(item.Name ?? id), tracks, version, remove };
  }

  /** @param {string} page @param {Position} [position] */
  async function open(page, position) {
    const id = page.slice(lyricPrefix.length);
    if (!owns(page) || !validMetadataId(id)) throw Error('forbidden');
    const { title, version, tracks, remove } = await inspect(id);
    if (position && position.version !== version) throw Error('configuration-changed');
    const selected = position?.selected ?? Math.max(0, tracks.findIndex(track => track.preferred));
    const track = tracks[selected], start = position?.start ?? 0, size = 24;
    const lines = track ? await lyricEvents(request, id, track.source, track.index) : [];
    const content = JSON.stringify(lines);
    if (position?.content !== undefined && content !== position.content) throw Error('configuration-changed');
    /** @type {Field[]} */
    const fields = [];
    /** @type {Map<string, Position>} */
    const transitions = new Map();
    /** @param {string} name @param {string} label @param {Position} target */
    function link(name, label, target) {
      fields.push(action(name, label, label));
      transitions.set(name, target);
    }
    for (const [ordinal, entry] of tracks.entries()) {
      if (ordinal !== selected) link('previewLyrics' + ordinal, tr('Preview lyrics {index}', { index: entry.label }),
        { page, version, selected: ordinal, start: 0 });
    }
    if (track) fields.push({ kind: 'status-card', id: 'lyricDetails', label: tr('Current lyrics'), description: track.label });
    if (!lines.length) fields.push({ kind: 'status-card', id: 'emptyLyrics', label: tr('No lyrics found.') });
    if (start > 0) link('previousLyrics', tr('Previous page'), { page, version, selected, start: start - size, content });
    fields.push(...lyricFields(tr, lines, start, size));
    if (start + size < lines.length) link('nextLyrics', tr('Next page'), { page, version, selected, start: start + size, content });
    const route = remove && track?.local ? 'Videos/' + id + '/Subtitles/' + track.index + '/Delete?MediaSourceId=' +
      encodeURIComponent(track.source) : undefined;
    if (route && track) fields.push(action('deleteLyrics', tr('Delete lyrics'),
      tr('Delete {track} from {title}? This removes the file from the server.', { track: track.label, title })));
    return { title, fields, route, transitions, position: { page, version, selected, start, content }, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const position = next?.page === page ? next : undefined;
    next = undefined;
    const view = await open(page, position), baselineSnapshot = { page };
    views.set(baselineSnapshot, view);
    return { schema: { version: 1, sections: [{ id: 'lyrics', title: view.title, fields: view.fields }] }, values: {}, baselineSnapshot };
  }

  /** @param {string} name @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(name, values, baseline) {
    const view = views.get(baseline);
    if (!view || view.position.page !== baseline.page || view.used) throw Error('configuration-changed');
    if (Object.keys(values).length) throw Error('invalid-setting');
    const target = view.transitions.get(name);
    if (target) {
      await authorize();
      if (view.used) throw Error('configuration-changed');
      view.used = true;
      next = target;
      return { outcome: 'completed', message: tr('Lyrics view updated.') };
    }
    if (name !== 'deleteLyrics' || !view.route || !(await authorize()).remove) throw Error('forbidden');
    const latest = await open(view.position.page, view.position);
    if (latest.route !== view.route || !(await authorize()).remove || view.used) throw Error('configuration-changed');
    view.used = true;
    await request(view.route, { method: 'POST', timeoutMs: 120000 });
    return { outcome: 'completed', message: tr('Lyrics deleted.') };
  }
  return { owns, links, load, act, reset() { next = undefined; } };
}
