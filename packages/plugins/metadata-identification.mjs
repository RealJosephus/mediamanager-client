// @ts-check

import { publicUrl } from './artwork-remote.mjs';
import { readInt64Field, writeInt64Field } from './media-browser-configuration.mjs';
import { action } from './media-browser-controls.mjs';
import { metadataPage, validMetadataId } from './metadata-page.mjs';
import { checkExternalId, records, text } from './metadata-values.mjs';
import { key, record } from './presentation-cards.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminState} AdminState */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {Record<string, any>} Row */
/** @typedef {{page: string, version: string, inputs: Row, results?: Row[], start: number, selected?: number}} Cursor */

const prefix = 'metadata:identify:', pageSize = 8;
const types = new Set(['Movie', 'Series', 'Trailer', 'MusicVideo', 'BoxSet', 'Person', 'MusicAlbum', 'MusicArtist', 'Book']);

/** @param {Row} row */
const supported = row => types.has(row.Type) && metadataPage(row) && !row.IsLiveStream && !row.IsVirtualItem;

/** Compare JSON objects independent of dictionary enumeration order. Arrays remain ordered.
 * @param {unknown} value */
function identity(value) {
  return JSON.stringify(value, (_name, member) => member && typeof member === 'object' && !Array.isArray(member)
    ? Object.fromEntries(Object.keys(member).sort().map(key => [key, member[key]])) : member);
}

/** @param {Row} row */
function caption(row) {
  const people = [row.AlbumArtist, ...records(row.Artists)].filter(Boolean).map(person =>
    typeof person === 'string' ? person : text(record(person).Name));
  const providers = Object.entries(record(row.ProviderIds ?? {})).map(([name, value]) => name + ' ' + text(value));
  return [text(row.Name), text(row.ProductionYear), ...people, text(row.SearchProviderName), ...providers].filter(Boolean).join(' · ');
}

/** @param {Translate} tr @param {Request} request @param {() => Promise<string>} authorize
 * @param {boolean} linked @param {Review} [reviewConfiguration] */
export function identificationEditor(tr, request, authorize, linked, reviewConfiguration) {
  /** @type {WeakMap<Values, Awaited<ReturnType<typeof open>>>} */
  const revisions = new WeakMap();
  /** @type {Cursor | undefined} */
  let next;
  /** @param {string} page */
  const owns = page => page.startsWith(prefix);
  /** @param {Row} item */
  const links = item => supported(item) ? [{ value: prefix + item.Id, label: tr('Identify item') }] : [];

  /** @param {string} id */
  async function inspect(id) {
    const user = await authorize();
    const path = 'Items/' + id, editor = path + '/MetadataEditor';
    const review = await reviewConfiguration?.(editor);
    const item = record(readInt64Field(await (await request('Users/' + user + '/' + path)).text(), 'RunTimeTicks'));
    if (key(item.Id) !== key(id) || !supported(item)) throw new Error('configuration-changed');
    const ids = await (await request(path + '/ExternalIdInfos')).json();
    if (!Array.isArray(ids)) throw new Error('response');
    /** @type {Map<string, {key: string, label: string}>} */
    const providers = new Map();
    for (const entry of records(ids)) {
      const name = text(entry.Key);
      if (!name.trim() || /[=\x00-\x1f]/.test(name)) throw new Error('response');
      const field = 'lookup:' + encodeURIComponent(name.toLowerCase());
      if (!providers.has(field)) providers.set(field, { key: name, label: text(entry.Name) || name });
    }
    if (review) await (await review.write(editor, { method: 'GET' })).arrayBuffer();
    // Exclude the caller's progress and playback tokens from metadata invalidation.
    const { UserData, MediaSources, MediaStreams, ...metadata } = item;
    return { title: text(item.Name) || id, type: text(item.Type), providers, review,
      version: identity([review?.revisionTag, metadata, [...providers]]) };
  }

  /** @param {string} page */
  async function open(page) {
    const id = page.slice(prefix.length);
    if (!owns(page) || !validMetadataId(id)) throw new Error('forbidden');
    const position = next?.page === page ? next : undefined;
    next = undefined;
    const { title, type, providers, version } = await inspect(id);
    if (position && position.version !== version) throw new Error('configuration-changed');
    const year = type !== 'Person' && type !== 'BoxSet';
    /** @type {Row} */
    const defaults = { lookupName: '', ...(year && { lookupYear: '' }) };
    for (const name of providers.keys()) defaults[name] = '';
    /** @type {Cursor} */
    const cursor = position ?? { page, version, inputs: defaults, start: 0 };
    const { inputs, results, start, selected } = cursor;
    /** @type {Field[]} */
    const fields = [];
    /** @type {Row} */
    const values = {};
    /** @type {Map<string, string>} */
    const previews = new Map();
    /** @type {Map<string, Cursor>} */
    const transitions = new Map();
    /** @param {string} name @param {string} label @param {Cursor} target */
    function link(name, label, target) {
      fields.push(action(name, label, label));
      transitions.set(name, target);
    }
    /** @param {number} index @param {Row} row */
    function result(index, row) {
      const image = publicUrl(row.ImageUrl);
      const label = tr.number(index + 1) + ' · ' + caption(row);
      if (image) {
        const name = 'poster' + index;
        previews.set(name, image);
        fields.push({ kind: 'image-preview', id: name, label });
      }
      fields.push({ kind: 'status-card', id: 'candidate' + index, label, description: text(row.Overview) });
    }
    if (!results) {
      Object.assign(values, inputs);
      fields.push({ id: 'lookupName', kind: 'text', label: tr('Title'), description: tr('Enter a title or at least one external ID.') });
      if (year) fields.push({ id: 'lookupYear', kind: 'number', label: tr('Production year'), min: 1, max: 9999, step: 1 });
      for (const [field, provider] of providers) fields.push({ id: field, kind: 'text', label: provider.label + ' · ' + provider.key });
      fields.push(action('findMetadata', tr('Search metadata'), tr('Contact metadata providers and load previews directly on this device?')));
    } else if (selected === undefined) {
      link('reviseLookup', tr('Edit search'), { page, version, inputs, start: 0 });
      if (!results.length) fields.push({ kind: 'status-card', id: 'emptyMatches', label: tr('No matching items found.') });
      if (start > 0) link('previousMatches', tr('Previous page'), { ...cursor, start: start - pageSize });
      for (const [offset, row] of results.slice(start, start + pageSize).entries()) {
        const index = start + offset;
        result(index, row);
        link('selectMatch' + index, tr('Review match {index}', { index: tr.number(index + 1) }), { ...cursor, selected: index });
      }
      if (start + pageSize < results.length) link('nextMatches', tr('Next page'), { ...cursor, start: start + pageSize });
    } else {
      link('returnToMatches', tr('Back to results'), { ...cursor, selected: undefined });
      const row = results[selected];
      if (!row) throw new Error('configuration-changed');
      result(selected, row);
      values.replaceImages = true;
      fields.push({ kind: 'switch', id: 'replaceImages', label: tr('Replace existing images') },
        action('applyMatch', tr('Apply match'), tr('Identify {title} as {match}? The server will refresh the metadata using the selected image option.',
          { title, match: caption(row) })));
    }
    return { page, id, type, title, version, providers, year, fields, values, previews, transitions, cursor, used: false };
  }

  /** @param {string} page @returns {Promise<AdminState>} */
  async function load(page) {
    const view = await open(page);
    const baselineSnapshot = { page };
    revisions.set(baselineSnapshot, view);
    const actionDraftKeys = Object.fromEntries(Object.keys(view.values).map(name => [name, page + ':' + name]));
    return { schema: { version: 1, sections: [{ id: 'identify', title: view.title, fields: view.fields }] },
      baselineSnapshot, actionDraftKeys, values: view.values };
  }

  /** @param {Values} baseline */
  function current(baseline) {
    const view = revisions.get(baseline);
    if (!view || view.page !== baseline.page || view.used) throw new Error('configuration-changed');
    return view;
  }

  /** @param {Values} baseline @param {string} field */
  async function read(baseline, field) {
    const url = current(baseline).previews.get(field);
    if (!url) throw new Error('forbidden');
    await authorize();
    current(baseline);
    return url;
  }

  /** @param {ReturnType<typeof current>} view @param {Values} inputs */
  async function find(view, inputs) {
    if (typeof inputs.lookupName !== 'string') throw new Error('invalid-setting');
    const Name = inputs.lookupName.trim();
    /** @type {[string, string][]} */
    const ids = [];
    for (const [field, provider] of view.providers) {
      const value = inputs[field];
      if (typeof value !== 'string') throw new Error('invalid-setting');
      checkExternalId(provider.key, value.trim());
      if (value.trim()) ids.push([provider.key, value.trim()]);
    }
    if (!Name && !ids.length) throw new Error('invalid-setting');
    const Year = view.year && inputs.lookupYear !== '' ? inputs.lookupYear : undefined;
    if (Year !== undefined && (typeof Year !== 'number' || !Number.isInteger(Year) || Year < 1 || Year > 9999)) throw new Error('invalid-setting');
    const query = { ItemId: view.id, SearchInfo: { Name: Name || undefined, Year, ProviderIds: Object.fromEntries(ids) } };
    const body = linked && /^[1-9]\d{0,18}$/.test(view.id) ? writeInt64Field(query, 'ItemId') : JSON.stringify(query);
    const response = await (await request('Items/RemoteSearch/' + view.type, { method: 'POST', body, timeoutMs: 120000 })).json();
    if (!Array.isArray(response)) throw new Error('response');
    const rows = records(response);
    if (rows.some(row => !caption(row))) throw new Error('response');
    return rows;
  }

  /** @param {string} name @param {Values} values @param {Values} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(name, values, baseline) {
    const view = current(baseline);
    if (!view.fields.some(field => field.kind === 'danger-action' && field.id === name)) throw new Error('forbidden');
    if (Object.keys(values).length !== Object.keys(view.values).length ||
        Object.keys(view.values).some(field => !Object.hasOwn(values, field))) throw new Error('invalid-setting');
    await authorize();
    let target = view.transitions.get(name);
    if (name === 'findMetadata') {
      const inputs = { ...values };
      target = { ...view.cursor, inputs, start: 0, results: await find(view, inputs) };
    }
    if (target) {
      current(baseline).used = true;
      next = target;
      return { outcome: 'completed', message: tr('Metadata search updated.') };
    }
    const { results, selected, inputs } = view.cursor;
    if (name !== 'applyMatch' || typeof values.replaceImages !== 'boolean' || !results || selected === undefined) throw new Error('invalid-setting');
    const chosen = identity(results[selected]);
    const matches = (await find(view, inputs)).filter(row => identity(row) === chosen);
    if (matches.length !== 1) throw new Error('configuration-changed');
    const fresh = await inspect(view.id);
    if (fresh.version !== view.version) throw new Error('configuration-changed');
    await authorize();
    current(baseline).used = true;
    const path = 'Items/RemoteSearch/Apply/' + view.id + '?ReplaceAllImages=' + values.replaceImages;
    await (fresh.review?.write ?? request)(path, { method: 'POST', body: JSON.stringify(matches[0]), timeoutMs: 120000 });
    return { outcome: 'completed', message: tr('Identification submitted. Reload after the library refresh.') };
  }

  return { owns, links, load, read, act, reset() { next = undefined; } };
}
