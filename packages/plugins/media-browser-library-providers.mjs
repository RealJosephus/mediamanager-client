// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';
import { records, strings } from './metadata-values.mjs';
import { imageTypes } from './artwork-fields.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Settings} Settings */
/** @typedef {import('./media-browser-libraries.mjs').LibraryFields} LibraryFields */
/** @typedef {(target: Settings, value: unknown, changes: Readonly<Settings>) => void} Apply */
/** @typedef {ReturnType<typeof libraryForm>} Form */
/** @typedef {{name: string, enabled: boolean}} Provider */

// Each field binds only the inputs it owns. The fresh document may contain
// concurrent changes to another type, image or provider group.
export function libraryForm() {
  /** @type {Record<string, string>} */
  const checks = {};
  /** @type {Set<string>} */
  const hidden = new Set();
  /** @type {Map<string, Apply>} */
  const edits = new Map();
  /** @type {LibraryFields} */
  const editor = { fields: [], values: {}, checks, hidden, merge(target, _before, changes) {
    for (const field of editor.fields) {
      if (!Object.hasOwn(changes, field.id)) continue;
      const value = changes[field.id];
      if (value === undefined || fieldValueIssue(field, value)) throw Error('invalid-setting');
      edits.get(field.id)?.(target, value, changes);
    }
  } };
  /** @param {Field} field @param {unknown} value @param {unknown} revision @param {Apply} apply */
  function add(field, value, revision, apply) {
    if (edits.has(field.id)) throw Error('response');
    editor.fields.push(field);
    editor.values[field.id] = value;
    checks[field.id] = JSON.stringify([revision]);
    edits.set(field.id, apply);
  }
  return { add, editor, hidden };
}

/** @param {unknown} input */
export function providers(input) {
  /** @type {Map<string, Provider>} */
  const entries = new Map();
  for (const row of records(input)) {
    if (typeof row.Name !== 'string' || !row.Name.trim() || /[\0\r\n]/.test(row.Name)) throw Error('response');
    const key = row.Name.toLowerCase();
    if (!entries.has(key)) entries.set(key, { name: row.Name, enabled: row.DefaultEnabled !== false });
  }
  return [...entries.values()];
}

/** Interleave the new order with unavailable names at their old positions.
 * @param {string[]} original @param {string[]} ordered @param {Set<string>} available */
function mergeOrder(original, ordered, available) {
  let index = 0;
  const result = [];
  for (const name of original) {
    if (!available.has(name.toLowerCase())) result.push(name);
    else if (index < ordered.length) result.push(String(ordered[index++]));
  }
  return result.concat(ordered.slice(index));
}

/** @param {string[]} order */
function providerRank(order) {
  /** @type {Map<string, number>} */
  const rank = new Map();
  for (const [index, raw] of order.entries()) {
    const name = raw.toLowerCase();
    if (!rank.has(name)) rank.set(name, index);
  }
  return (/** @type {string} */ name) => rank.get(name.toLowerCase()) ?? order.length;
}

/** @param {Form} form @param {Translate} tr @param {Settings} options @param {Settings} catalog
 * @param {string} group @param {string} membership @param {string} priority @param {string} label
 * @param {(target: Settings) => Settings} [write] @param {unknown} [context] */
export function providerList(form, tr, options, catalog, group, membership, priority, label, write = target => target, context) {
  form.hidden.add(membership);
  form.hidden.add(priority);
  const items = providers(catalog[group]);
  if (!items.length) return;
  const disabled = membership.startsWith('Disabled');
  const names = new Set(items.map(item => item.name.toLowerCase()));
  const selected = strings(options[membership]), explicit = strings(options[priority]);
  // Similarity providers use the enabled list as the ranking when the library
  // has no explicit order. The other fetcher groups have separate defaults.
  const inherited = group === 'SimilarItemProviders' && !explicit.length;
  const order = inherited ? selected : explicit;
  const included = new Set(selected.map(name => name.toLowerCase()));
  const rank = providerRank(order);
  const rows = items.map(({ name, enabled }, index) => ({
    row: 'p.' + index, name,
    enabled: (options[membership] == null ? enabled : included.has(name.toLowerCase()) !== disabled) ? 'yes' : 'no',
  })).sort((a, b) => rank(a.name) - rank(b.name));
  /** @type {Field} */
  const field = { id: 'options.' + group, kind: 'record-list', recordKey: 'row', fixedRows: true,
    label, required: true, defaultValue: rows, columns: [
      { id: 'name', label: tr('Provider'), required: true, readOnly: true },
      { id: 'enabled', label: tr('Status'), required: true,
        options: [{ value: 'yes', label: tr('Enabled') }, { value: 'no', label: tr('Disabled') }] },
    ] };
  form.add(field, rows, [items, options[membership], options[priority], context], (target, value) => {
    if (!isRecordList(value, field.columns, field.recordKey)) throw Error('invalid-setting');
    const current = write(target);
    const states = new Map(rows.map(row => [row.row, row.enabled]));
    let writeOrder = value.some((row, i) => row.row !== rows[i]?.row);
    if (value.some(row => row.enabled !== states.get(String(row.row)))) {
      const active = value.filter(row => (row.enabled === 'yes') !== disabled).map(row => String(row.name));
      current[membership] = inherited ? mergeOrder(selected, active, names)
        : [...active, ...selected.filter(name => !names.has(name.toLowerCase()))];
      // Changing membership alone must not move the edited row when the
      // configuration is read back, including disabled rows between matches.
      if (inherited && !writeOrder) {
        const after = providerRank(active);
        writeOrder = items.slice().sort((a, b) => after(a.name) - after(b.name))
          .some((item, index) => item.name !== value[index]?.name);
      }
    }
    if (writeOrder) {
      current[priority] = mergeOrder(order, value.map(row => String(row.name)), names);
    }
  });
}

/** @param {Settings} catalog @param {string} group */
function defaultGroup(catalog, group) {
  return providers(catalog[group]).filter(item => item.enabled).map(item => item.name);
}

/** Adding a type makes all its provider lists explicit on the server. Seed
 * the other groups from the defaults shown for this particular type.
 * @param {Settings} target @param {Settings} catalog */
function ensureType(target, catalog) {
  const types = records(target.TypeOptions);
  let current = types.find(item => item.Type === catalog.Type);
  if (!current) {
    current = { Type: catalog.Type, ImageOptions: [] };
    for (const group of ['MetadataFetchers', 'ImageFetchers', 'SimilarItemProviders']) {
      if (catalog[group] != null) current[group] = defaultGroup(catalog, group);
    }
    target.TypeOptions = [...types, current];
  }
  return current;
}

/** @param {Settings} options @param {string} type */
function imageEntry(options, type) {
  return records(options.ImageOptions).find(row => row.Type === type);
}

/** @param {Translate} tr @param {Settings} options @param {Settings} catalog */
export function typeEditor(tr, options, catalog) {
  const form = libraryForm();
  const matches = records(options.TypeOptions).filter(row => row.Type === catalog.Type);
  if (matches.length > 1) throw Error('response');
  const current = matches[0] ?? {};
  const context = matches.length ? 'existing' : ['new', catalog.MetadataFetchers, catalog.ImageFetchers, catalog.SimilarItemProviders];
  /** @param {Settings} target */
  const write = target => ensureType(target, catalog);
  providerList(form, tr, current, catalog, 'MetadataFetchers', 'MetadataFetchers', 'MetadataFetcherOrder', tr('Metadata providers'), write, context);
  providerList(form, tr, current, catalog, 'ImageFetchers', 'ImageFetchers', 'ImageFetcherOrder', tr('Image providers'), write, context);
  providerList(form, tr, current, catalog, 'SimilarItemProviders', 'SimilarItemProviders', 'SimilarItemProviderOrder',
    tr('Similar item providers'), write, context);
  const defaults = records(catalog.DefaultImageOptions);
  for (const type of new Set(strings(catalog.SupportedImageTypes))) {
    if (!type.trim()) throw Error('response');
    const existing = imageEntry(current, type);
    const original = defaults.find(row => row.Type === type);
    const title = imageTypes.has(type) ? tr(String(imageTypes.get(type)))
      : type === 'Screenshot' ? tr('Screenshot') : type === 'Chapter' ? tr('Chapter') : type === 'Profile' ? tr('Profile picture') : type;
    const fallback = { Limit: original?.Limit ?? (type === 'Primary' ? 1 : 0), MinWidth: original?.MinWidth ?? 0 };
    for (const key of /** @type {const} */ (['Limit', 'MinWidth'])) {
      const id = 'options.image.' + encodeURIComponent(type) + '.' + key;
      const label = key === 'Limit' ? tr('{type} image limit', { type: title }) : tr('{type} minimum width (px)', { type: title });
      form.add({ id, label, kind: 'number', required: true, min: 0, max: 2147483647, step: 1 },
        existing?.[key] ?? fallback[key], [context, existing?.[key], fallback], (target, value) => {
          if (!Number.isInteger(value)) throw Error('invalid-setting');
          const item = write(target), entry = imageEntry(item, type);
          if (entry) entry[key] = value;
          else item.ImageOptions = [...records(item.ImageOptions), { Type: type, ...fallback, [key]: value }];
        });
    }
  }
  return form.editor;
}
