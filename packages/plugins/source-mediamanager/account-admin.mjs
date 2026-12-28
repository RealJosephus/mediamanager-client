// @ts-check
import { configurationEditor } from './configuration-admin.mjs';

/** @param {string} id */
function key(id) { return id.replace(/-/g, '').toLowerCase(); }

const projection = '?includeSubtitlePermissions=true';

/** @param {Record<string, unknown>} policy */
function delegated(policy) {
  const keys = ['EnableEmbySubtitleDownloading', 'EnableEmbySubtitleDeletion'];
  if (!keys.some(name => Object.hasOwn(policy, name))) return false;
  if (!keys.every(name => typeof policy[name] === 'boolean')) throw new Error('response');
  return true;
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
      const record = validate(id, document ?? await get('Users/' + id + projection));
      /** @type {import('../media-browser-admin.mjs').PolicyControls} */
      const controls = new Map();
      controls.set('EnableLyricManagement', { kind: 'switch' });
      if (delegated(record.Policy)) {
        controls.set('EnableEmbySubtitleDownloading', { kind: 'switch', label: tr('Allow subtitle downloads through Emby'),
          description: tr('Accounts with permission to upload subtitles can always download them.') });
        controls.set('EnableEmbySubtitleDeletion', { kind: 'switch', label: tr('Allow subtitle deletion through Emby') });
      }
      return { record, controls };
    },
    async reviewPolicy(id) {
      const path = 'Users/' + id;
      const form = await review(path + projection);
      if (!delegated(validate(id, form.document).Policy)) return form;
      return { ...form, write(target, options) {
        if (target !== path + '/Policy') throw new Error('forbidden');
        return form.write(target + projection, options);
      } };
    },
    async reviewApproval(path, signal) {
      const id = path.slice('Users/'.length);
      const form = await review(path + projection, signal);
      if (!delegated(validate(id, form.document).Policy)) return form;
      // Check the same grant set in the form and inside the server's
      // authorization transaction, including changes after this read.
      return { ...form, write(target, options) {
        if (!target.startsWith('QuickConnect/Authorize?')
          || new URLSearchParams(target.slice(target.indexOf('?') + 1)).get('userId') !== id) throw new Error('forbidden');
        return form.write(target + '&' + projection.slice(1), options);
      } };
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
