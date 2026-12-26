// @ts-check
import { configurationEditor } from './configuration-admin.mjs';

/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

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
    async read(id, _tr, document) {
      const record = validate(id, document ?? await get('Users/' + id));
      /** @type {import('../media-browser-admin.mjs').PolicyControls} */
      const controls = new Map();
      controls.set('EnableLyricManagement', { kind: 'switch' });
      return { record, controls };
    },
    async rename(id, previous, Name, consume) {
      const { document, commit } = await review('Users/' + id);
      const { Id, Name: current, Configuration, Policy } = validate(id, document);
      if (current !== previous) throw new Error('configuration-changed');
      consume();
      await commit({ Id, Name, Configuration, Policy });
    },
  };
}
