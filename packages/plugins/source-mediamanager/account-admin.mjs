// @ts-check
import { configurationEditor } from './configuration-admin.mjs';
import { adminGuid } from '../media-browser-controls.mjs';

/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaOption} Option */

/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

/** @param {unknown} rows @returns {Option[]} */
function choices(rows) {
  if (!Array.isArray(rows)) throw new Error('response');
  const seen = new Set();
  return rows.filter(row => row?.IsUserAccessConfigurable !== false).map(row => {
    if (typeof row?.Id !== 'string' || !adminGuid.test(row.Id) || seen.has(key(row.Id))
      || typeof row.Name !== 'string' || !row.Name.trim()) throw new Error('response');
    seen.add(key(row.Id));
    return { value: row.Id, label: row.Name };
  });
}

/** @param {unknown} selected @param {Option[]} choices @param {import('../media-browser-admin.mjs').Translate} tr @returns {Option[]} */
function retainSelections(selected, choices, tr) {
  if (!Array.isArray(selected)) throw new Error('response');
  const options = new Map(choices.map(option => [key(option.value), option]));
  for (const id of selected) {
    if (typeof id !== 'string' || !adminGuid.test(id)) throw new Error('response');
    const entry = options.get(key(id));
    options.set(key(id), { value: id, label: entry?.label ?? tr('Unavailable') + ' · ' + id });
  }
  return Array.from(options.values());
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').AccountEditor} */
export function accountEditor(request) {
  /** @param {string} path */
  async function get(path) { return (await request(path)).json(); }
  const review = configurationEditor(request);
  /** @param {string} id @param {any} record */
  function validate(id, record) {
    if (typeof record?.Id !== 'string' || key(record.Id) !== key(id) || typeof record.Policy?.EnableLyricManagement !== 'boolean'
      || !record.Configuration || typeof record.Name !== 'string') throw new Error('response');
    return record;
  }
  return {
    async read(id, tr, document) {
      const [user, libraries, channels] = await Promise.all([
        document ?? get('Users/' + id), get('Library/SelectableMediaFolders'), get('Channels'),
      ]);
      const record = validate(id, user);
      /** @type {import('../media-browser-admin.mjs').PolicyControls} */
      const controls = new Map();
      controls.set('EnableLyricManagement', { kind: 'switch' });
      const folders = choices(libraries), providers = choices(channels?.Items);
      for (const name of ['BlockedMediaFolders', 'EnabledFolders', 'BlockedChannels', 'EnabledChannels']) {
        const options = retainSelections(record.Policy[name], name.endsWith('Channels') ? providers : folders, tr);
        const description = name.startsWith('Blocked') ? tr('Selecting any entries allows all others, overriding the allowed list.')
          : tr('Applies when access to all is off and the blocked list is empty.');
        controls.set(name, options.length ? { kind: 'multiselect', options, description } : { kind: 'status-card', statusKey: 'server:noEntries' });
      }
      return { record, controls };
    },
    async rename(id, previous, Name) {
      const { document, commit } = await review('Users/' + id);
      const { Id, Name: current, Configuration, Policy } = validate(id, document);
      if (current !== previous) throw new Error('configuration-changed');
      await commit({ Id, Name, Configuration, Policy });
    },
  };
}
