// @ts-check
import { AdminPathGrants, adminPathKind } from '../plugin-sdk/src/admin-paths.ts';

/** @typedef {Pick<import('../plugin-sdk/src/index.ts').UiSchemaField, 'kind' | 'id'>} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminPathEntry} Entry */

/** @param {import('./media-browser-admin.mjs').AdminRequest} request @param {boolean} [post] */
export function serverPaths(request, post = false) {
  let grants = new AdminPathGrants();

  /** @param {string | undefined} parent @param {boolean} files @returns {Promise<Entry[]>} */
  async function entries(parent, files) {
    const response = parent === undefined ? await request('Environment/Drives', { cache: 'no-store' }) : post
      ? await request('Environment/DirectoryContents', { method: 'POST', body: JSON.stringify({
        path: parent, includeFiles: files, includeDirectories: true,
      }) })
      : await request('Environment/DirectoryContents?' + new URLSearchParams({
        path: parent, includeFiles: String(files), includeDirectories: 'true',
      }), { cache: 'no-store' });
    const data = await response.json();
    if (!Array.isArray(data)) throw Error('response');
    /** @type {Entry[]} */
    const result = [];
    for (const row of data) {
      const file = row?.Type === 'File';
      if (file ? !files || parent === undefined : row?.Type !== 'Directory' && row?.Type !== 'NetworkShare') continue;
      if (typeof row.Path !== 'string' || !row.Path || row.Path.length > 4096 || /[\u0000-\u001f]/u.test(row.Path)) continue;
      const label = typeof row.Name === 'string' && row.Name.trim() ? row.Name : row.Path;
      result.push({ value: row.Path, label, ...file && { kind: /** @type {const} */ ('file') } });
    }
    return result;
  }

  return {
    clear() { grants = new AdminPathGrants(); },
    /** @param {Field} field @param {unknown} value */
    allows(field, value) { return grants.allows(field, value); },
    /** @param {Field} field @param {string} [parent] */
    list(field, parent) {
      return grants.list(field, parent, () => entries(parent, adminPathKind(field) === 'file'));
    },
    /** @param {Field} field @param {string} path */
    async validateFile(field, path) {
      const parent = grants.parent(field, path);
      if (field.kind !== 'file-picker' || parent === undefined) throw Error('forbidden');
      try {
        if (post) {
          // This protocol's ValidatePath cannot distinguish files from folders.
          const listed = await grants.list(field, parent, () => entries(parent, true));
          if (!listed.some(entry => entry.kind === 'file' && entry.value === path)) throw Error('file-unavailable');
        } else {
          const response = await request('Environment/ValidatePath', { method: 'POST',
            body: JSON.stringify({ Path: path, IsFile: true, ValidateWritable: false }) });
          if (!response.ok) throw Object.assign(Error('request'), { status: response.status });
        }
      } catch (error) {
        if (/** @type {{status?: number} | null} */ (error)?.status === 404) throw Error('file-unavailable');
        throw error;
      }
      if (!grants.allows(field, path)) throw Error('configuration-changed');
    },
  };
}
