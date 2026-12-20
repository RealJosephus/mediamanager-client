// @ts-check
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

/** @param {unknown} revisions @param {'Policy' | 'Configuration'} part */
function revision(revisions, part) {
  const value = /** @type {Record<string, unknown> | undefined} */ (revisions)?.[part];
  if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) throw new Error('response');
  return value;
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').AccountEditor} */
export function accountEditor(request) {
  /** @param {string} path */
  async function get(path) { return (await request(path)).json(); }
  /** @param {string} id */
  async function account(id) {
    const record = await get('Users/' + id + '?includeRevisions=true');
    if (typeof record?.Id !== 'string' || key(record.Id) !== key(id) || typeof record.Policy?.EnableLyricManagement !== 'boolean'
      || !record.Configuration || typeof record.Name !== 'string') throw new Error('response');
    revision(record.Revisions, 'Policy');
    revision(record.Revisions, 'Configuration');
    return record;
  }
  /** @param {string} path @param {string} expected @param {Record<string, unknown>} values */
  async function write(path, expected, values) {
    const query = new URLSearchParams({ administrationRevision: expected });
    try {
      await request(path + '?' + query, { method: 'POST', body: JSON.stringify(values) });
    } catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 409) throw new Error('configuration-changed');
      throw error;
    }
  }
  return {
    async read(id, tr) {
      const [record, libraries, channels] = await Promise.all([
        account(id), get('Library/SelectableMediaFolders'), get('Channels'),
      ]);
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
      const { Id, Name: current, Configuration, Policy, Revisions } = await account(id);
      if (current !== previous) throw new Error('configuration-changed');
      await write('Users/' + id, revision(Revisions, 'Configuration'), { Id, Name, Configuration, Policy });
    },
    save(id, part, record, values) {
      return write('Users/' + id + '/' + part, revision(record.Revisions, part), values);
    },
  };
}
