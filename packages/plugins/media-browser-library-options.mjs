// @ts-check
import { isRecordList } from '../plugin-sdk/src/ui-values.ts';
import { records, strings } from './metadata-values.mjs';
import { record } from './presentation-cards.mjs';
import { libraryForm, providerList, providers, typeEditor } from './media-browser-library-providers.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Settings} Settings */
/** @typedef {import('./media-browser-libraries.mjs').LibraryFields} LibraryFields */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaOption} Choice */
/** @typedef {ReturnType<typeof libraryForm>} Form */
/** @typedef {Record<string, any>} Row */

const typeNames = new Map([
  ['Movie', 'Movies'], ['Series', 'Shows'], ['Season', 'Seasons'], ['Episode', 'Episodes'],
  ['MusicArtist', 'Artists'], ['MusicAlbum', 'Albums'], ['Audio', 'Audio tracks'], ['MusicVideo', 'Music videos'],
  ['Book', 'Books'], ['AudioBook', 'Audiobooks'], ['Photo', 'Photos'], ['Video', 'Videos'], ['BoxSet', 'Collections'], ['Playlist', 'Playlists'],
]);

/** @param {Translate} tr @param {string} type */
export function providerTypeLabel(tr, type) {
  return typeNames.has(type) ? tr(String(typeNames.get(type))) : type;
}

/** @param {Row[]} rows @param {(row: Row) => unknown} code */
function choices(rows, code) {
  /** @type {Map<string, string>} */
  const entries = new Map();
  for (const row of rows) {
    const key = code(row);
    if (typeof key !== 'string' || !key.trim() || entries.has(key)) continue;
    const name = row.DisplayName || row.Name;
    entries.set(key, typeof name === 'string' && name.trim() ? name + ' (' + key + ')' : key);
  }
  if (!entries.size) throw Error('response');
  return entries;
}

/** Retain the exact code when the server no longer advertises it.
 * @param {Map<string, string>} catalog @param {string[]} current @param {string} [inherit] */
function available(catalog, current, inherit) {
  const values = new Map(catalog);
  for (const value of current) if (value.trim() && !values.has(value)) values.set(value, value);
  return [...(inherit ? [{ label: inherit, value: '' }] : []), ...Array.from(values, ([value, label]) => ({ value, label }))];
}

/** @param {Form} form @param {Translate} tr @param {Settings} options @param {Row[]} cultures @param {Row[]} countries
 * @param {boolean} short @param {boolean} lyrics */
function languageFields(form, tr, options, cultures, countries, short, lyrics) {
  const languages = choices(cultures, row => row.TwoLetterISOLanguageName);
  const regions = choices(countries, row => row.TwoLetterISORegionName);
  /** @param {string} key @param {string} label @param {Map<string, string>} codes */
  function single(key, label, codes) {
    const current = options[key] ?? '';
    if (typeof current !== 'string') throw Error('response');
    const items = available(codes, [current], tr('Use server default'));
    form.add({ id: 'options.' + key, kind: 'select', label, labelKey: 'server:setting_' + key, required: false, options: items },
      current, [options[key], [...codes.keys()]], (target, value) => { target[key] = value; });
  }
  single('PreferredMetadataLanguage', 'Preferred metadata language', languages);
  single('MetadataCountryCode', 'Metadata country', regions);
  const downloads = short ? languages : choices(cultures, row => {
    const iso = row.ThreeLetterISOLanguageName ?? row.ThreeLetterISOLanguageNames?.[0];
    return typeof iso === 'string' ? iso.toLowerCase() : undefined;
  });
  for (const key of ['SubtitleDownloadLanguages', ...(lyrics ? ['LyricsDownloadLanguages'] : [])]) {
    const current = [...new Set(strings(options[key]).filter(name => name.trim()))];
    const subtitles = key === 'SubtitleDownloadLanguages';
    form.add({ id: 'options.' + key, kind: 'multiselect',
      label: subtitles ? 'Subtitle download languages' : tr('Lyrics download languages'),
      labelKey: subtitles ? 'server:setting_SubtitleDownloadLanguages' : undefined,
      options: available(downloads, current) }, current, [options[key], [...downloads.keys()]], (target, value) => { target[key] = value; });
  }
}

/** @param {Form} form @param {Translate} tr @param {Settings} options @param {Settings} catalog */
function saverFields(form, tr, options, catalog) {
  const items = providers(catalog.MetadataSavers);
  form.hidden.add('MetadataSavers');
  if (!items.length) return;
  const id = 'options.MetadataSavers', inherit = 'options.inheritMetadataSavers';
  const defaults = items.filter(item => item.enabled).map(item => item.name);
  const configured = options.MetadataSavers == null ? defaults : strings(options.MetadataSavers);
  const stored = new Set(configured.map(name => name.toLowerCase()));
  const names = new Set(items.map(item => item.name.toLowerCase()));
  const selected = items.filter(item => stored.has(item.name.toLowerCase())).map(item => item.name);
  const unavailable = configured.filter(name => !names.has(name.toLowerCase()));
  const check = [items, options.MetadataSavers];
  form.add({ id: inherit, kind: 'switch', label: tr('Use the server defaults for metadata writers') },
    options.MetadataSavers == null, check, (target, value, changes) => {
      if (value && Object.hasOwn(changes, id)) throw Error('invalid-setting');
      target.MetadataSavers = value ? null : [...selected, ...unavailable];
    });
  form.add({ id, kind: 'multiselect', label: 'Metadata writers', labelKey: 'server:setting_MetadataSavers',
    visibleWhen: { fieldId: inherit, equals: false }, options: items.map(({ name }) => ({ label: name, value: name })) },
    selected, check, (target, value, changes) => {
      if ((changes[inherit] ?? (options.MetadataSavers == null)) || !Array.isArray(value)) throw Error('invalid-setting');
      target.MetadataSavers = [...value, ...unavailable];
    });
}

/** @param {Form} form @param {Translate} tr @param {Settings} options */
function textOptions(form, tr, options) {
  for (const key of ['CustomTagDelimiters', 'DelimiterWhitelist']) {
    if (!Object.hasOwn(options, key)) continue;
    const separators = key === 'CustomTagDelimiters';
    const columns = [{ id: 'entry', label: separators ? tr('Separator') : tr('Tag') }];
    const current = strings(options[key]);
    form.add({ id: 'options.' + key, label: separators ? 'Custom tag separators' : 'Values exempt from splitting',
      labelKey: 'server:setting_' + key, kind: 'record-list', columns }, current.map(entry => ({ entry })), current, (target, value) => {
      if (!isRecordList(value, columns) || value.some(row => !row.entry || /[\r\n\0]/.test(row.entry))) throw Error('invalid-setting');
      target[key] = value.map(row => row.entry);
    });
  }
  const embedded = options.AllowEmbeddedSubtitles;
  const modes = [
    { value: 'AllowAll', label: tr('All embedded subtitles') }, { value: 'AllowText', label: tr('Text subtitles only') },
    { value: 'AllowImage', label: tr('Image subtitles only') }, { value: 'AllowNone', label: tr('No embedded subtitles') },
  ];
  if (modes.some(mode => mode.value === embedded)) {
    form.add({ id: 'options.AllowEmbeddedSubtitles', label: 'Allowed embedded subtitles', labelKey: 'server:setting_AllowEmbeddedSubtitles',
      kind: 'select', options: modes, required: true }, embedded, embedded, (target, value) => { target.AllowEmbeddedSubtitles = value; });
  }
}

/** @param {Request} request @param {Translate} tr @param {Settings} options @param {string | undefined} collection
 * @param {string} root @param {string} page @param {boolean} short
 * @returns {Promise<{common?: LibraryFields, pages?: Choice[], detail?: LibraryFields, title: string} | undefined>} */
export async function libraryChoices(request, tr, options, collection, root, page, short) {
  if (!['TypeOptions', 'DisabledLocalMetadataReaders', 'DisabledSubtitleFetchers', 'SubtitleDownloadLanguages', 'MetadataSavers',
    'LocalMetadataReaderOrder', 'SubtitleFetcherOrder', 'DisabledLyricFetchers', 'DisabledLyricsFetchers'].some(key => Object.hasOwn(options, key))) return;
  const query = new URLSearchParams({ LibraryContentType: collection || 'mixed', IsNewLibrary: 'false' });
  const catalog = record(await (await request('Libraries/AvailableOptions?' + query)).json());
  /** @type {Choice[]} */
  const pages = [];
  for (const entry of records(catalog.TypeOptions)) {
    const type = entry.Type;
    if (typeof type !== 'string' || !type.trim()) throw Error('response');
    const value = root + ':type:' + encodeURIComponent(type);
    if (pages.some(option => option.value === value)) throw Error('response');
    const label = tr('Providers and images for {type}', { type: providerTypeLabel(tr, type) });
    const detail = typeEditor(tr, options, entry);
    if (!detail.fields.length) continue;
    if (page === value) return { title: label, detail };
    pages.push({ value, label });
  }
  if (page !== root) throw Error('configuration-changed');
  const [cultures, countries] = await Promise.all(['Localization/Cultures', 'Localization/Countries'].map(async path =>
    records(await (await request(path)).json())));
  const form = libraryForm();
  form.hidden.add('TypeOptions');
  languageFields(form, tr, options, cultures ?? [], countries ?? [], short, 'LyricsDownloadLanguages' in options || 'LyricsFetchers' in catalog);
  saverFields(form, tr, options, catalog);
  providerList(form, tr, options, catalog, 'MetadataReaders', 'DisabledLocalMetadataReaders', 'LocalMetadataReaderOrder', tr('Local metadata readers'));
  providerList(form, tr, options, catalog, 'SubtitleFetchers', 'DisabledSubtitleFetchers', 'SubtitleFetcherOrder', tr('Subtitle providers'));
  providerList(form, tr, options, catalog, 'MediaSegmentProviders', 'DisabledMediaSegmentProviders', 'MediaSegmentProviderOrder', tr('Media segment providers'));
  if ('LyricsFetchers' in catalog || 'DisabledLyricsFetchers' in options) {
    providerList(form, tr, options, catalog, 'LyricsFetchers', 'DisabledLyricsFetchers', 'LyricsFetcherOrder', tr('Lyrics providers'));
  } else {
    providerList(form, tr, options, catalog, 'LyricFetchers', 'DisabledLyricFetchers', 'LyricFetcherOrder', tr('Lyrics providers'));
  }
  textOptions(form, tr, options);
  return { common: form.editor, title: tr('Library options'), pages };
}
