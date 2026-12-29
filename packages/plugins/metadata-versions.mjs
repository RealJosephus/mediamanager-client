// @ts-check

import { openMetadataSnapshot } from './metadata-review.mjs';
import { action } from './media-browser-controls.mjs';
import { metadataPage, validMetadataId } from './metadata-page.mjs';
import { records, text } from './metadata-values.mjs';
import { key, record, validId } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {Record<string, any>} Row */
/** @typedef {{id: string, title: string, identity: string[]}} Candidate */
/** @typedef {Candidate & {type: string, description: string, version: string, tag?: string, grouped: boolean}} Item */
/** @typedef {{page: string, version: string, query: string, offset?: number, selected: Map<string, Candidate>, review?: Item[]}} Cursor */

const prefix = 'metadata:versions:', limit = 12;
const types = new Set(['Movie', 'Episode', 'MusicVideo', 'Video']);

/** @param {Row} item */
const supported = item => types.has(item.Type) && metadataPage(item) && !item.IsVirtualItem && !item.IsLiveStream;

/** @param {Row} item */
function title(item) {
  const part = item.Type === 'Episode' ? [item.ParentIndexNumber, item.IndexNumber].filter(Number.isInteger).join('×') : '';
  return [text(item.SeriesName), part, text(item.Name), text(item.ProductionYear)].filter(Boolean).join(' · ');
}

/** Search pages can omit the year and episode context supplied by details.
 * Bind every displayed component, then review the full identity before writing.
 * @param {Row} item */
function candidate(item) {
  const identity = [text(item.Name), text(item.ProductionYear), text(item.SeriesName)];
  if (item.Type === 'Episode') identity.push(text(item.ParentIndexNumber), text(item.IndexNumber));
  return { id: String(item.Id), title: title(item), identity };
}

/** Media source IDs are opaque and can differ from library IDs.
 * @param {Row} item */
function editions(item) {
  const seen = new Set();
  return records(item.MediaSources).map(source => {
    if (!validId(source.Id) || seen.has(key(source.Id))) throw new Error('response');
    seen.add(key(source.Id));
    const video = records(source.MediaStreams).find(stream => stream.Type === 'Video');
    const name = text(source.Name);
    const label = [name && !/[\\/?#]/.test(name) && name !== source.Path && name !== item.Path && name,
      source.Container, video?.Codec, video?.Height && video.Height + 'p'].filter(Boolean).join(' · ');
    return { label, grouped: source.Type === 'Grouping',
      version: [source.Id, source.ItemId, source.Type, source.Path, source.Size, source.RunTimeTicks, label] };
  });
}

/** @param {Translate} tr @param {Request} request @param {() => Promise<string>} authorize
 * @param {boolean} linked @param {Review} [reviewConfiguration] */
export function versionEditor(tr, request, authorize, linked, reviewConfiguration) {
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @type {Cursor | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(prefix);
  /** @param {Row} item */
  const links = item => supported(item) ? [{ value: prefix + item.Id, label: tr('Video versions') }] : [];

  /** @param {string} user @param {string} id @returns {Promise<Item>} */
  async function inspect(user, id) {
    const path = 'Items/' + id, editor = path + '/MetadataEditor';
    const review = await reviewConfiguration?.(editor);
    const item = record(await (await request('Users/' + user + '/' + path)).json());
    if (key(item.Id) !== key(id) || !supported(item) || !title(item)) throw new Error('configuration-changed');
    const sources = editions(item);
    const tag = review?.revisionTag;
    if (review) {
      if (!tag) throw new Error('response');
      await (await review.write(editor, { method: 'GET' })).arrayBuffer();
    }
    const version = JSON.stringify([key(id), item.Type, title(item), item.Path, item.ParentId, tag,
      sources.map(row => JSON.stringify(row.version)).sort()]);
    return { ...candidate(item), id, description: sources.map(row => row.label).filter(Boolean).join('\n'),
      type: item.Type, tag, version, grouped: sources.some(row => row.grouped) };
  }

  /** @param {string} page */
  async function open(page) {
    const id = page.slice(prefix.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const position = next?.page === page ? next : undefined;
    next = undefined;
    const { user, item } = await openMetadataSnapshot(position, async () => {
      const user = await authorize();
      return { user, item: await inspect(user, id) };
    });
    if (position && position.version !== item.version) throw new Error('configuration-changed');
    /** @type {Cursor} */
    const cursor = position ?? { page, version: item.version, query: '', selected: new Map() };
    const { query, offset, selected, review } = cursor;
    /** @type {Field[]} */
    const fields = [{ id: 'currentVersion', kind: 'status-card', label: item.title, description: item.description }];
    /** @type {Record<string, string | boolean>} */
    const values = {};
    /** @type {Map<string, Candidate>} */
    const candidates = new Map();
    /** @param {string} name @param {string} label */
    function link(name, label) { fields.push(action(name, label, label)); }
    if (item.grouped) {
      // A grouped edition can itself be a secondary. Never make a secondary
      // the parent of another group. Add a film from its ungrouped record.
      fields.push({ id: 'groupInfo', kind: 'status-card', label: tr('To add a version, open the other video and select this group.') },
        action('splitVersions', tr('Separate versions'), tr('Show the grouped versions of {title} as separate items?', { title: item.title })));
    } else if (review) {
      for (const [index, row] of review.entries()) {
        fields.push({ kind: 'status-card', id: 'version' + index, label: row.title, description: row.description });
      }
      link('backToVersions', tr('Back to results'));
      fields.push(action('mergeVersions', tr('Group versions'),
        tr('Group the selected videos with {title}? The server chooses the main version and may redirect playlist and collection entries.',
          { title: item.title })));
    } else if (offset === undefined) {
      values.versionTitle = query;
      fields.push({ id: 'versionTitle', kind: 'text', label: tr('Title') });
      link('findVersions', tr('Find other versions'));
    } else {
      link('reviseVersions', tr('Edit search'));
      const params = new URLSearchParams({ Recursive: 'true', IncludeItemTypes: item.type, Fields: 'MediaSources',
        StartIndex: String(offset), Limit: String(limit), SortBy: 'SortName', SortOrder: 'Ascending',
        EnableTotalRecordCount: 'true', [linked ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems']: 'false', EnableImages: 'false' });
      if (query.trim()) params.set('SearchTerm', query.trim());
      const result = record(await (await request('Users/' + user + '/Items?' + params)).json());
      if (!Array.isArray(result.Items)) throw new Error('response');
      const rows = records(result.Items);
      if (offset > 0) link('previousVersions', tr('Previous page'));
      const seen = new Set();
      for (const [index, row] of rows.entries()) {
        if (row.Type !== item.type || !supported(row) || key(row.Id) === key(id) || !title(row)) continue;
        if (seen.has(key(row.Id))) throw new Error('response');
        seen.add(key(row.Id));
        const name = 'pickVersion' + index;
        const description = editions(row).map(source => source.label).filter(Boolean).join('\n');
        candidates.set(name, candidate(row));
        values[name] = selected.has(row.Id);
        fields.push({ id: name, kind: 'switch', label: title(row), description });
      }
      if (!candidates.size) fields.push({ id: 'emptyVersions', kind: 'status-card', label: tr('No matching items found.') });
      if (rows.length && (Number.isSafeInteger(result.TotalRecordCount) ? offset + rows.length < result.TotalRecordCount : rows.length === limit)) {
        link('nextVersions', tr('Next page'));
      }
      if (candidates.size || selected.size) link('reviewVersions', tr('Review selected videos'));
      return { item, fields, values, cursor, candidates, count: rows.length, used: false };
    }
    return { item, fields, values, cursor, candidates, count: 0, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    const actionDraftKeys = Object.fromEntries(Object.keys(view.values).map(name =>
      [name, page + ':' + (view.candidates.get(name)?.id ?? name)]));
    return { schema: { version: 1, sections: [{ id: 'versions', title: tr('Video versions'), fields: view.fields }] },
      baselineSnapshot, actionDraftKeys, values: view.values };
  }

  /** @param {string} name @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(name, values, baseline) {
    const view = revisions.get(baseline);
    if (!view || view.cursor.page !== baseline.page || view.used) throw new Error('configuration-changed');
    if (!view.fields.some(field => field.kind === 'danger-action' && field.id === name)) throw new Error('forbidden');
    if (Object.keys(values).length !== Object.keys(view.values).length ||
      Object.keys(view.values).some(field => typeof values[field] !== typeof view.values[field])) throw new Error('invalid-setting');
    const user = await authorize();
    const { cursor, item } = view;
    const consume = () => {
      if (view.used) throw new Error('configuration-changed');
      view.used = true;
    };
    if (name === 'mergeVersions' || name === 'splitVersions') {
      const targets = [item, ...cursor.review ?? []];
      for (const target of targets) {
        if ((await inspect(user, target.id)).version !== target.version) throw new Error('configuration-changed');
      }
      const split = name === 'splitVersions';
      const path = split ? 'Videos/' + item.id + '/AlternateSources' + (linked ? '/Delete' : '')
        : 'Videos/MergeVersions?Ids=' + targets.map(target => target.id).join(',');
      await authorize();
      consume();
      try {
        await request(path, { method: split && !linked ? 'DELETE' : 'POST', timeoutMs: 120000,
          headers: reviewConfiguration ? { 'If-Match': targets.map(target => target.tag).join(', ') } : undefined });
      } catch (error) {
        if (/** @type {{status?: number}} */ (error)?.status === 412) throw new Error('configuration-changed');
        throw error;
      }
      return { outcome: 'completed', message: split ? tr('Versions separated.') : tr('Versions grouped.') };
    }

    const selected = new Map(cursor.selected);
    for (const [field, row] of view.candidates) {
      if (values[field]) selected.set(row.id, row);
      else selected.delete(row.id);
    }
    /** @type {Cursor} */
    const target = { ...cursor, selected, review: undefined };
    if (name === 'findVersions') {
      target.query = String(values.versionTitle);
      target.offset = 0;
    } else if (name === 'reviseVersions') target.offset = undefined;
    else if (name === 'previousVersions') target.offset = Math.max(0, (cursor.offset ?? 0) - limit);
    else if (name === 'nextVersions') target.offset = (cursor.offset ?? 0) + view.count;
    else if (name === 'reviewVersions') {
      if (!selected.size) throw new Error('invalid-setting');
      target.review = [];
      for (const [id, choice] of selected) {
        const row = await inspect(user, id);
        if (row.type !== item.type || choice.identity.some((part, i) => part && part !== row.identity[i])) {
          throw new Error('configuration-changed');
        }
        target.review.push(row);
      }
    } else if (name !== 'backToVersions') throw new Error('forbidden');
    consume();
    next = target;
    return { outcome: 'completed', message: tr('Video versions') };
  }
  return { owns, links, load, act, reset() { next = undefined; } };
}
