// @ts-check
import { isRecordList } from '../plugin-sdk/src/ui-values.ts';
import { readConfiguration, verifySettings, writeConfiguration } from './media-browser-configuration.mjs';
import { providerTypeLabel } from './media-browser-library-options.mjs';
import { libraryForm, providers } from './media-browser-library-providers.mjs';
import { record } from './presentation-cards.mjs';
import { records, strings } from './metadata-values.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').ReviewConfiguration} Review */
/** @typedef {import('./media-browser-admin.mjs').Settings} Settings */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {ReturnType<typeof libraryForm>} Form */

const root = 'provider-defaults';
const path = 'System/Configuration';
const collections = new Map([
  ['Movie', 'movies'], ['Series', 'tvshows'], ['Season', 'tvshows'], ['Episode', 'tvshows'],
  ['MusicArtist', 'music'], ['MusicAlbum', 'music'], ['Audio', 'music'], ['MusicVideo', 'musicvideos'],
  ['Book', 'books'], ['AudioBook', 'books'], ['Video', 'homevideos'], ['Photo', 'homevideos'],
  ['BoxSet', 'boxsets'], ['Playlist', 'playlists'],
]);
const names = ['DisabledMetadataSavers', 'LocalMetadataReaderOrder', 'DisabledMetadataFetchers',
  'MetadataFetcherOrder', 'DisabledImageFetchers', 'ImageFetcherOrder'];

/** @param {string} type */
const pageFor = type => root + ':' + encodeURIComponent(type);
const typeNames = new Map([...collections.keys()].map(name => [name.toLowerCase(), name]));

/** @param {string} type */
const canonicalType = type => typeNames.get(type.toLowerCase()) ?? type;

/** @param {Translate} tr @param {Settings} document */
function index(tr, document) {
  const entries = records(document.MetadataOptions);
  const known = new Set(collections.keys());
  const rows = entries.map(({ ItemType }, i) => {
    if (typeof ItemType !== 'string' || !ItemType.trim() || /[\u0000-\u001f]/.test(ItemType)) throw Error('response');
    const type = canonicalType(ItemType);
    known.add(type);
    return { row: 't.' + i, type };
  });
  const choices = [...known].map(type => ({ value: type, label: providerTypeLabel(tr, type) }));
  const pages = rows.filter(({ type }) => rows.filter(row => row.type.toLowerCase() === type.toLowerCase()).length === 1)
    .map(({ type }) => ({ value: pageFor(type), label: providerTypeLabel(tr, type) }));
  const form = libraryForm();
  /** @type {Field} */
  const field = { id: 'types', label: tr('Media types'), kind: 'record-list', recordKey: 'row',
    description: tr('Save the list to edit each type. Library settings take precedence over these defaults.'),
    columns: [{ id: 'type', label: tr('Content type'), required: true, options: choices }] };
  form.add(field, rows, entries, (target, value) => {
    if (!isRecordList(value, field.columns, field.recordKey)) throw Error('invalid-setting');
    const used = new Set();
    const previous = new Map(entries.map((entry, i) => ['t.' + i, entry]));
    target.MetadataOptions = value.map(row => {
      const type = String(row.type), key = type.toLowerCase(), old = previous.get(String(row.row));
      if (used.has(key) || row.row && !old || !choices.some(option => option.value === type)) throw Error('invalid-setting');
      used.add(key);
      // Reordering rows and changing their type selectors must both keep each
      // type's private settings with that type, including unknown properties.
      if (old?.ItemType.toLowerCase() === key) return old;
      return entries.find(entry => entry.ItemType.toLowerCase() === key) ?? { ItemType: type };
    });
  });
  return { title: tr('Server metadata defaults'), pages, editor: form.editor, target: document };
}

/** @param {Form} form @param {Translate} tr @param {Settings} entry @param {unknown} offered
 * @param {string | null} disabled @param {string | null} priority @param {string} title */
function list(form, tr, entry, offered, disabled, priority, title) {
  const installed = providers(offered).map(row => row.name);
  const present = new Set(installed.map(name => name.toLowerCase()));
  const blocked = disabled ? strings(entry[disabled]) : [];
  const order = priority ? strings(entry[priority]) : [];
  const namesByKey = new Map([...order, ...blocked, ...installed].map(name => [name.toLowerCase(), name]));
  /** @param {string[]} values */
  const normalized = values => [...new Set(values.map(value => namesByKey.get(value.toLowerCase()) ?? value))];
  const choices = normalized([...installed, ...blocked, ...order]).map(value => ({ value,
    label: present.has(value.toLowerCase()) ? value : tr('{name} (unavailable)', { name: value }) }));
  // Omitted priority entries follow the server's own order. Keep explicit
  // entries separate from the disabled list, including names from absent plugins.
  if (disabled) {
    const label = tr('Disabled providers for {group}', { group: title });
    if (choices.length) {
      form.add({ id: disabled, kind: 'multiselect', label, options: choices },
        normalized(blocked), [blocked, choices.map(item => item.value), installed], (target, value) => { target[disabled] = value; });
    } else {
      form.editor.fields.push({ id: disabled, kind: 'status-card', label, statusKey: 'server:noEntries' });
      form.editor.values[disabled] = tr('No providers available');
    }
  }
  if (priority) {
    const label = tr('Provider order for {group}', { group: title });
    if (!choices.length) {
      form.editor.fields.push({ id: priority, kind: 'status-card', label, statusKey: 'server:noEntries' });
      form.editor.values[priority] = tr('No providers available');
      return;
    }
    /** @type {Field} */
    const field = { id: priority, kind: 'record-list', label,
      description: tr('Providers omitted here keep their server order after the listed providers.'),
      columns: [{ id: 'name', label: tr('Provider'), required: true, options: choices }] };
    form.add(field, normalized(order).map(name => ({ name })), [order, choices.map(item => item.value), installed], (target, value) => {
      if (!isRecordList(value, field.columns)) throw Error('invalid-setting');
      const updated = value.map(row => String(row.name));
      if (updated.some(name => /[\u0000-\u001f]/.test(name)) || new Set(updated.map(name => name.toLowerCase())).size !== updated.length)
        throw Error('invalid-setting');
      target[priority] = updated;
    });
  }
}

/** @param {Request} request @param {Translate} tr @param {Review} [review] */
export function providerDefaults(request, tr, review) {
  /** @param {string} page @param {Settings} document */
  async function editor(page, document) {
    if (!Array.isArray(document.MetadataOptions)) throw Error('forbidden');
    if (page === root) return index(tr, document);
    const entries = records(document.MetadataOptions).filter(row => typeof row.ItemType === 'string' && pageFor(canonicalType(row.ItemType)) === page);
    const entry = entries[0];
    if (!entry || entries.length !== 1) throw Error('configuration-changed');
    const type = canonicalType(entry.ItemType);
    const collection = collections.get(type);
    const query = new URLSearchParams({ LibraryContentType: collection ?? 'mixed', IsNewLibrary: 'false' });
    const catalog = record(await (await request('Libraries/AvailableOptions?' + query)).json());
    const match = records(catalog.TypeOptions).find(item => typeof item.Type === 'string' && item.Type.toLowerCase() === type.toLowerCase());
    const form = libraryForm();
    list(form, tr, entry, match?.MetadataFetchers, 'DisabledMetadataFetchers', 'MetadataFetcherOrder', tr('Metadata providers'));
    list(form, tr, entry, match?.ImageFetchers, 'DisabledImageFetchers', 'ImageFetcherOrder', tr('Image providers'));
    list(form, tr, entry, match && catalog.MetadataSavers, 'DisabledMetadataSavers', null, tr('Metadata writers'));
    list(form, tr, entry, match && catalog.MetadataReaders, null, 'LocalMetadataReaderOrder', tr('Local metadata readers'));
    return { title: tr('Server defaults for {type}', { type: providerTypeLabel(tr, type) }), editor: form.editor, target: entry, pages: undefined };
  }
  /** @param {string} page */
  async function read(page) {
    const { editor: fields, title, pages, target } = await editor(page, record(await readConfiguration(path, await request(path))));
    /** @type {State} */
    const state = { schema: { version: 1, sections: [{ id: root, title, fields: fields.fields }] },
      editableFields: fields.fields.filter(field => field.kind !== 'status-card').map(field => field.id), pages, values: fields.values,
      baselineSnapshot: { page, checks: fields.checks } };
    return { state, target };
  }
  return {
    /** @param {string} page */
    owns: page => page === root || page.startsWith(root + ':'),
    /** @param {Settings} document */
    link: document => Array.isArray(document.MetadataOptions) ? { value: root, label: tr('Server metadata defaults') } : undefined,
    /** @param {string} page */
    async load(page) { return (await read(page)).state; },
    /** @param {string} page @param {Readonly<Settings>} baseline @param {Readonly<Settings>} changes */
    async prepareSave(page, baseline, changes) {
      const revision = await review?.(path);
      const document = record(revision ? revision.document : await readConfiguration(path, await request(path)));
      const { editor: fields, target } = await editor(page, document);
      const checks = record(baseline.checks);
      const keys = Object.keys(changes);
      for (const id of keys) {
        if (!Object.hasOwn(checks, id)) throw Error('forbidden');
        if (checks[id] !== fields.checks?.[id]) throw Error('configuration-changed');
        if (!fields.fields.some(field => field.id === id && field.kind !== 'status-card')) throw Error('forbidden');
      }
      const existing = new Set(records(document.MetadataOptions));
      fields.merge(target, fields.values, changes);
      if (page === root) {
        const entries = records(document.MetadataOptions);
        if (entries.some(entry => !existing.has(entry))) {
          const template = record(await (await request(path + '/MetadataOptions/Default')).json());
          for (const name of names) {
            if (!Array.isArray(template[name])) throw Error('response');
            strings(template[name]);
          }
          document.MetadataOptions = entries.map(entry => existing.has(entry) ? entry : { ...template, ItemType: entry.ItemType });
        }
      }
      return {
        send: () => revision ? revision.commit(document) : request(path, { method: 'POST', body: writeConfiguration(path, document) }),
        async confirm() {
          const saved = await read(page);
          // The type list owns its order and template. A single type owns
          // only its edited lists, regardless of parallel edits to siblings.
          verifySettings(target, saved.target, page === root ? ['MetadataOptions'] : keys);
          return saved.state;
        },
      };
    },
  };
}
