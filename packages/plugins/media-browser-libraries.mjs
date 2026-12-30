// @ts-check
import { action } from './media-browser-controls.mjs';
import { sameSetting } from './media-browser-configuration.mjs';
import { libraryChoices } from './media-browser-library-options.mjs';
import { validMetadataId } from './metadata-page.mjs';
import { metadataRefresh } from './metadata-refresh.mjs';
import { atLeast } from './presentation.mjs';
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {import('./media-browser-admin.mjs').ConfigurationReview} Review */
/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {{ fields: import('../plugin-sdk/src/index.ts').UiSchemaField[], values: Record<string, unknown>,
 *   checks?: Record<string, string>, hidden?: ReadonlySet<string>,
 *   merge(record: Record<string, unknown>, before: Snapshot, changes: Snapshot): void }} LibraryFields */
/** @typedef {(tr: import('./media-browser-admin.mjs').Translate, record: Snapshot) => Promise<LibraryFields>} LibraryEditor */
/** @typedef {{ Name: string, Id?: string, ItemId?: string, Locations: string[], CollectionType?: string,
 *   RefreshStatus?: string, RefreshProgress?: number, LibraryOptions?: Record<string, unknown> | null }} Folder */

const endpoint = 'Library/VirtualFolders';
const types = [
  ['movies', 'Movies'], ['tvshows', 'Shows'], ['music', 'Music'], ['books', 'Books'],
  ['musicvideos', 'Music videos'], ['homevideos', 'Home videos and photos'], ['mixed', 'Mixed content'],
].map(([value = '', label = '']) => ({ value, label }));
export { types as libraryTypes };

/** Recheck the selected server path immediately before a configuration write.
 * The server only performs a temporary write probe when IsFile is absent.
 * @param {Request} request
 * @param {'ValidateWritable' | 'ValidateWriteable'} [writeFlag] */
export function directoryValidator(request, writeFlag = 'ValidateWritable') {
  /** @param {string} path @param {boolean} writable */
  return async (path, writable) => {
    if (!path.trim() || /[\u0000-\u001f]/u.test(path)) throw new Error('invalid-setting');
    const body = { Path: path, [writeFlag]: writable,
      ...(!writable && writeFlag === 'ValidateWritable' && { IsFile: false }) };
    try {
      const response = await request('Environment/ValidatePath', { method: 'POST', body: JSON.stringify(body) });
      if (!response.ok) throw Object.assign(new Error('request'), { status: response.status });
    } catch (error) {
      const status = /** @type {{status?: number} | null} */ (error)?.status;
      if (status === 404) throw new Error('directory-unavailable');
      if (status === 500) throw new Error(writable ? 'directory-write-failed' : 'directory-unavailable');
      throw error;
    }
  };
}

/** @param {Folder} folder */
function identity(folder) {
  return { name: folder.Name, id: folder.ItemId || folder.Id || null, type: folder.CollectionType ?? null };
}

/** @param {Folder} folder */
function folderPage(folder) { return 'library:' + encodeURIComponent(folder.Name); }

/** Only physical, uniquely identifiable libraries can target an item refresh.
 * @param {Folder} folder @param {Folder[]} rows @param {boolean} linked */
function refreshTarget(folder, rows, linked) {
  const id = linked ? folder.Id ?? folder.ItemId : folder.ItemId;
  if (!validMetadataId(id) || /^0+$/u.test(id.replaceAll('-', '')) || !paths(folder).length ||
      ['livetv', 'boxsets', 'playlists', 'channels'].includes(folder.CollectionType?.toLowerCase() ?? '')) return;
  const key = id.replaceAll('-', '').toLowerCase();
  if (rows.some(other => other !== folder && [other.ItemId, other.Id].some(value =>
    typeof value === 'string' && value.replaceAll('-', '').toLowerCase() === key))) return;
  return id;
}

/** @param {unknown} name */
function libraryName(name) {
  if (typeof name !== 'string' || !name.trim() || name !== name.trim() || /[/\\\u0000-\u001f]/.test(name)
    || name === '.' || name === '..') throw new Error('invalid-setting');
  return name;
}

/** @param {Readonly<Record<string, unknown>>} inputs @param {readonly string[]} [extra] */
export function newLibrary(inputs, extra = []) {
  const name = libraryName(inputs.libraryName), collectionType = inputs.collection, path = inputs.libraryPath;
  if (typeof path !== 'string' || !path.trim() || /[\u0000-\u001f]/.test(path) || typeof collectionType !== 'string'
    || !types.some(type => type.value === collectionType)) throw new Error('invalid-setting');
  const paths = [path, ...extra], scan = inputs.scanAfterCreate === true;
  if (paths.some(folder => typeof folder !== 'string' || !folder.trim() || /[\u0000-\u001f]/.test(folder))
    || new Set(paths).size !== paths.length) throw Error('invalid-setting');
  const query = new URLSearchParams({ name, collectionType, refreshLibrary: String(scan) });
  return { name, path, paths, scan, collectionType, url: endpoint + '?' + query,
    body: JSON.stringify({ LibraryOptions: { PathInfos: paths.map(Path => ({ Path })) } }) };
}

/** @param {ReturnType<typeof newLibrary>} entry */
export function libraryDraft(entry) {
  return { libraryName: entry.name, collection: entry.collectionType, scanAfterCreate: entry.scan,
    ...Object.fromEntries(entry.paths.map((path, i) => [i ? 'folder' + i : 'libraryPath', path])) };
}

/** @param {Folder} folder */
function paths(folder) {
  const values = folder.LibraryOptions?.PathInfos;
  if (!Array.isArray(values)) return folder.Locations;
  return Array.from(new Set([...folder.Locations, ...values.flatMap(info =>
    typeof info?.Path === 'string' && info.Path ? [info.Path] : [])]));
}

/**
 * @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {(title: string, record: Record<string, unknown>, prefix: string, values: Record<string, unknown>) => Section} fields
 * @param {boolean} postDeletes
 * @param {ReturnType<typeof directoryValidator>} validateDirectory
 * @param {import('./media-browser-admin.mjs').ReviewConfiguration} [reviewConfiguration]
 * @param {LibraryEditor} [editor]
 * @param {boolean} [shortLanguages]
 * @param {() => Promise<unknown>} [authorize]
 */
export function libraryAdmin(tr, request, fields, postDeletes, validateDirectory, reviewConfiguration, editor, shortLanguages = false, authorize) {
  const review = () => reviewConfiguration?.(endpoint);
  /** @param {Review} [snapshot] @returns {Request} */
  function writer(snapshot) {
    if (!reviewConfiguration) return request;
    if (!snapshot?.write) throw new Error('response');
    return snapshot.write;
  }
  /** @param {Review} [snapshot] @returns {Promise<Folder[]>} */
  async function folders(snapshot) {
    const data = snapshot ? snapshot.document : await (await request(endpoint)).json();
    const rows = Array.isArray(data) ? data : data?.Items;
    if (!Array.isArray(rows) || rows.some(row => typeof row?.Name !== 'string' || !row.Name.trim()
      || !Array.isArray(row.Locations) || row.Locations.some((/** @type {unknown} */ path) => typeof path !== 'string' || !path))
      || new Set(rows.map(row => row.Name)).size !== rows.length) throw new Error('response');
    return rows;
  }

  /** @param {string} page @param {Folder[]} rows */
  async function refreshForm(page, rows) {
    const folder = rows.find(row => folderPage(row) + ':refresh' === page);
    const id = folder && refreshTarget(folder, rows, postDeletes);
    if (!folder || !id) throw Error('configuration-changed');
    await authorize?.();
    const target = 'Items/' + id;
    const checked = await reviewConfiguration?.(target + '/MetadataEditor');
    const version = checked ? undefined : (await (await request('System/Info/Public')).json()).Version;
    const profile = { linked: postDeletes, library: true,
      previews: ['movies', 'tvshows', 'musicvideos', 'homevideos', 'mixed', ''].includes(folder.CollectionType ?? '') &&
        (!!checked || atLeast(version, postDeletes ? '4.9.1.1' : '10.10.2')) };
    const refresh = metadataRefresh(tr, page, folder.Name, profile, false);
    const locations = paths(folder);
    /** @type {State} */
    const state = {
      schema: { version: 1, sections: [{ ...refresh.section, title: folder.Name, fields: [
        { id: 'locations', label: tr('Media folders'), kind: 'status-card' },
        ...refresh.section.fields,
      ] }] },
      values: { locations: locations.join('\n'), ...refresh.values }, actionDraftKeys: refresh.actionDraftKeys,
      baselineSnapshot: { page, id, target: identity(folder), locations, profile,
        record: folder.LibraryOptions, tag: checked?.revisionTag },
    };
    return { state, refresh, checked, target };
  }

  /** @param {Folder} folder */
  function scanStatus(folder) {
    const status = folder.RefreshStatus;
    const progress = typeof folder.RefreshProgress === 'number' && Number.isFinite(folder.RefreshProgress)
      ? ' ' + tr.number(folder.RefreshProgress / 100, { style: 'percent', minimumFractionDigits: 1, maximumFractionDigits: 1 }) : '';
    return (status && ['Idle', 'Active', 'Queued', 'Running', 'Completed', 'Failed', 'Cancelled', 'Stopping'].includes(status)
      ? tr(status) : status || tr('Unknown')) + progress;
  }

  /** @param {Folder[]} rows @param {string} [firstLibraryHelp] @returns {State} */
  function index(rows, firstLibraryHelp) {
    /** @type {Record<string, unknown>} */
    const values = { libraryName: '', collection: 'movies', libraryPath: '', scanAfterCreate: true };
    /** @type {Section[]} */
    const sections = [];
    if (rows.length) sections.push({ id: 'scan', title: tr('Library scans'), fields: [
      action('scanLibraries', tr('Scan all libraries'), tr('Scan all media libraries on this server?')),
      ...rows.flatMap((folder, i) => {
        if (!folder.RefreshStatus && typeof folder.RefreshProgress !== 'number') return [];
        const id = 'scanStatus:' + i;
        values[id] = scanStatus(folder);
        return [{ id, label: folder.Name, kind: /** @type {const} */ ('status-card') }];
      }),
    ] });
    sections.push({ id: 'createLibrary', title: tr('Add a library'), fields: [
      { id: 'libraryName', kind: 'text', label: tr('Library name'), required: true },
      { id: 'collection', kind: 'select', label: tr('Content type'), required: true, options: types.map(({ value, label }) => ({ value, label: tr(label) })) },
      { id: 'libraryPath', kind: 'directory-picker', label: tr('Media folder'), required: true,
        ...!rows.length && firstLibraryHelp && { description: firstLibraryHelp } },
      { id: 'scanAfterCreate', kind: 'switch', label: tr('Scan after adding') },
      action('createLibrary', tr('Add library'), tr('Create this library using the selected folder on the server?')),
    ] });
    for (const [i, folder] of rows.entries()) {
      values['locations:' + i] = paths(folder).join('\n') || tr('No media folders');
      values['rename:' + i] = folder.Name;
      sections.push({ id: 'library:' + i, title: folder.Name + ' · ' + tr('Rename or remove'), fields: [
        { id: 'locations:' + i, kind: 'status-card', label: tr(types.find(option => option.value === folder.CollectionType)?.label ?? 'Media folders') },
        { id: 'rename:' + i, kind: 'text', label: tr('Library name'), required: true },
        action('renameLibrary:' + i, tr('Rename library'), tr('Rename {name} on this server?', { name: folder.Name })),
        action('removeLibrary:' + i, tr('Remove library'), tr('Remove {name} and its library settings from the server?', { name: folder.Name })),
      ] });
    }
    return { schema: { version: 1, sections }, values, pages: rows.map(folder => ({ value: folderPage(folder), label: folder.Name })),
      baselineSnapshot: { page: 'libraries', rows } };
  }

  /** @param {string} page @param {Review} [snapshot] @param {string} [firstLibraryHelp] @returns {Promise<State>} */
  async function load(page, snapshot, firstLibraryHelp) {
    const rows = await folders(snapshot);
    if (page === 'libraries') return index(rows, firstLibraryHelp);
    if (page.endsWith(':refresh')) return (await refreshForm(page, rows)).state;
    const root = page.split(':type:')[0];
    const folder = rows.find(row => folderPage(row) === root);
    if (!folder) throw new Error('configuration-changed');
    const target = identity(folder);
    const record = folder.LibraryOptions ?? {};
    const choices = target.id && folder.LibraryOptions
      ? await libraryChoices(request, tr, record, folder.CollectionType, folderPage(folder), page, shortLanguages) : undefined;
    if (page !== root) {
      if (!choices?.detail) throw Error('configuration-changed');
      const { fields, values } = choices.detail;
      return { schema: { version: 1, sections: [{ id: 'options.', title: choices.title, fields }] }, values,
        editableFields: fields.map(field => field.id), baselineSnapshot: { page, record, target, extras: choices.detail } };
    }
    const locations = paths(folder);
    /** @type {Record<string, unknown>} */
    const values = { scanStatus: scanStatus(folder), libraryPath: '', scanAfterAdd: true };
    /** @type {Section[]} */
    const sections = [{ id: 'status', title: folder.Name, fields: [
      { id: 'scanStatus', kind: 'status-card', label: tr('Scan status') },
    ] }];
    for (const [i, path] of locations.entries()) {
      values['path:' + i] = path;
      sections.push({ id: 'location:' + i, title: tr('Media folder'), fields: [
        { id: 'path:' + i, kind: 'status-card', label: tr('Path') },
        action('removePath:' + i, tr('Remove folder'), tr('Remove {path} from {name}?', { path, name: folder.Name })),
      ] });
    }
    sections.push({ id: 'addPath', title: tr('Add a media folder'), fields: [
      { id: 'libraryPath', kind: 'directory-picker', label: tr('Media folder'), required: true },
      { id: 'scanAfterAdd', kind: 'switch', label: tr('Scan after adding') },
      action('addPath', tr('Add folder'), tr('Add the selected folder to {name}?', { name: folder.Name })),
    ] });
    const specific = target.id && folder.LibraryOptions ? await editor?.(tr, record) : undefined;
    const extras = combine(choices?.common, specific);
    // Paths have their own endpoints. A generic JSON editor must never bypass the directory grants.
    const options = Object.fromEntries(Object.entries(record).filter(([name]) => !/^(?:pathinfos|paths|locations)$/i.test(name)
      && !extras?.hidden?.has(name) && !(extras && Object.hasOwn(extras.values, 'options.' + name))));
    const editableFields = [];
    if (target.id && (extras || Object.keys(options).length)) {
      const section = fields(tr('Library options'), options, 'options.', values);
      const all = extras ? [...extras.fields, ...section.fields] : section.fields;
      if (extras) Object.assign(values, extras.values);
      sections.push({ ...section, fields: all });
      editableFields.push(...all.map(field => field.id));
    }
    const pages = [...(choices?.pages ?? [])];
    if (refreshTarget(folder, rows, postDeletes)) pages.push({ value: page + ':refresh', label: tr('Refresh metadata') });
    return { schema: { version: 1, sections }, values, editableFields, ...(pages.length && { pages }),
      baselineSnapshot: { page, record, target, locations, extras } };
  }

  /** @param {Request} write @param {string} tail @param {URLSearchParams} query */
  async function remove(write, tail, query) {
    await write(endpoint + tail + (postDeletes ? '/Delete?' : '?') + query, { method: postDeletes ? 'POST' : 'DELETE' });
  }

  /** @param {string} operation @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} [consume]
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(operation, inputs, baseline, consume) {
    if (typeof baseline.page === 'string' && baseline.page.endsWith(':refresh')) {
      if (!consume || operation !== 'queueRefresh') throw Error('forbidden');
      const { state, refresh, checked, target } = await refreshForm(baseline.page, await folders(await review()));
      if (JSON.stringify(state.baselineSnapshot) !== JSON.stringify(baseline)) throw Error('configuration-changed');
      const query = refresh.query(operation, inputs);
      await authorize?.();
      consume();
      await (checked?.write ?? request)(target + '/Refresh?' + query, { method: 'POST' });
      return { outcome: 'completed', message: tr('Library scan requested.') };
    }
    const root = baseline.page === 'libraries';
    if (root && operation === 'scanLibraries') {
      if (!Array.isArray(baseline.rows) || !baseline.rows.length) throw Error('forbidden');
      await request('Library/Refresh', { method: 'POST' });
      return { outcome: 'completed', message: tr('Library scan requested.') };
    }
    const snapshot = await review(), write = writer(snapshot);
    const rows = await folders(snapshot);
    const path = inputs.libraryPath;
    if (root && operation === 'createLibrary') {
      const creating = newLibrary(inputs);
      if (rows.some(row => row.Name.toLowerCase() === creating.name.toLowerCase())) throw new Error('configuration-changed');
      await validateDirectory(creating.path, false);
      await write(creating.url, { method: 'POST', body: creating.body });
    } else if (root && /^(rename|remove)Library:\d+$/.test(operation)) {
      const index = Number(operation.split(':')[1]);
      const prior = Array.isArray(baseline.rows) && baseline.rows[index];
      if (!prior) throw new Error('forbidden');
      const folder = rows.find(row => row.Name === prior.Name);
      if (!folder || JSON.stringify(identity(folder)) !== JSON.stringify(identity(prior))
        || JSON.stringify(paths(folder)) !== JSON.stringify(paths(prior))) throw new Error('configuration-changed');
      const query = new URLSearchParams({ name: folder.Name, refreshLibrary: 'true' });
      if (postDeletes && folder.Id) query.set('Id', folder.Id);
      if (operation.startsWith('renameLibrary:')) {
        const name = libraryName(inputs['rename:' + index]);
        if (name === folder.Name || rows.some(row => row !== folder && row.Name.toLowerCase() === name.toLowerCase())) throw new Error('invalid-setting');
        query.set('newName', name);
        await write(endpoint + '/Name?' + query, { method: 'POST' });
      } else await remove(write, '', query);
    } else if (!root && (operation === 'addPath' || /^removePath:\d+$/.test(operation))) {
      const folder = rows.find(row => folderPage(row) === baseline.page);
      if (!folder || JSON.stringify(identity(folder)) !== JSON.stringify(baseline.target)) throw new Error('configuration-changed');
      const locations = paths(folder);
      if (operation === 'addPath') {
        if (typeof path !== 'string' || !path || locations.includes(path)) throw new Error('invalid-setting');
        await validateDirectory(path, false);
        await write(endpoint + '/Paths?refreshLibrary=' + (inputs.scanAfterAdd === true), { method: 'POST',
          body: JSON.stringify({ Name: folder.Name, ...(postDeletes && folder.Id && { Id: folder.Id }), PathInfo: { Path: path } }) });
      } else {
        const selected = Array.isArray(baseline.locations) && baseline.locations[Number(operation.split(':')[1])];
        if (!selected || !locations.includes(selected)) throw new Error('configuration-changed');
        const query = new URLSearchParams({ name: folder.Name, path: selected, refreshLibrary: 'true' });
        if (postDeletes && folder.Id) query.set('Id', folder.Id);
        await remove(write, '/Paths', query);
      }
    } else throw new Error('forbidden');
    return { outcome: 'completed', message: tr('Library updated.') };
  }

  /** @param {Snapshot} latest @returns {LibraryFields | undefined} */
  function extraFields(latest) { return /** @type {LibraryFields | undefined} */ (latest.extras); }

  /** @param {Snapshot} before @param {Snapshot} latest @param {Record<string, unknown>} options @param {Snapshot} changes @param {Review} [snapshot] */
  function prepareSave(before, latest, options, changes, snapshot) {
    const target = /** @type {ReturnType<typeof identity>} */ (latest.target);
    if (!target?.id || before.page !== latest.page || JSON.stringify(before.target) !== JSON.stringify(target)) throw new Error('configuration-changed');
    const extras = extraFields(latest);
    if (extras) {
      const previous = extraFields(before);
      if (!previous) throw new Error('configuration-changed');
      for (const key of Object.keys(changes)) {
        if (previous.checks?.[key] !== extras.checks?.[key]) throw new Error('configuration-changed');
      }
      extras.merge(options, previous.values, changes);
    }
    const body = JSON.stringify({ Id: target.id, LibraryOptions: options });
    return () => writer(snapshot)(endpoint + '/LibraryOptions', { method: 'POST', body });
  }

  // Check edited controls in their own representation. A provider order can
  // span several lists and a cleared override can disappear from the DTO.
  /** @param {Snapshot} previous @param {Snapshot} changes @param {Snapshot} saved */
  function verify(previous, changes, saved) {
    if (!sameSetting(previous.target, saved.target)) throw Error('configuration-unverified');
    const before = extraFields(previous), after = extraFields(saved);
    for (const [id, value] of Object.entries(changes)) {
      if (!before || !Object.hasOwn(before.values, id)) continue;
      const field = before.fields.find(field => field.id === id);
      const current = after?.values[id];
      if (field?.kind === 'multiselect' && Array.isArray(value) && Array.isArray(current)) {
        if (sameSetting([...value].sort(), [...current].sort())) continue;
      } else if (sameSetting(value, current)) continue;
      throw Error('configuration-unverified');
    }
  }

  return { load, act, prepareSave, verify, review, extraFields, owns: (/** @type {string} */ page) => page === 'libraries' || page.startsWith('library:') };
}

/** @param {LibraryFields | undefined} common @param {LibraryFields | undefined} specific
 * @returns {LibraryFields | undefined} */
function combine(common, specific) {
  if (!common || !specific) return common ?? specific;
  return { fields: [...specific.fields, ...common.fields], values: { ...specific.values, ...common.values },
    checks: { ...specific.checks, ...common.checks }, hidden: new Set([...(specific.hidden ?? []), ...(common.hidden ?? [])]),
    merge(record, before, changes) {
      specific.merge(record, before, changes);
      common.merge(record, before, changes);
    } };
}
