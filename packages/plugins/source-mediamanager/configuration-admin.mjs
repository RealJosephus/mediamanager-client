// @ts-check
import { readConfiguration, writeConfiguration } from '../media-browser-configuration.mjs';

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').ReviewConfiguration} */
export function configurationEditor(request) {
  return async path => {
    // Review the editable structure without the changing scan progress.
    const response = await request(path === 'Library/VirtualFolders' ? path + '?includeRefreshState=false' : path);
    const tag = response.headers.get('etag');
    const document = await readConfiguration(path, response);
    if (!tag || !/^"[0-9a-f]{64}"$/.test(tag) || !document || typeof document !== 'object') throw new Error('response');
    /** @type {import('../media-browser-admin.mjs').AdminRequest} */
    const write = async (target, options) => {
      const headers = new Headers(options?.headers);
      headers.set('If-Match', tag);
      try { return await request(target, { ...options, headers }); }
      catch (error) {
        if (/** @type {{status?: number}} */ (error)?.status === 412) throw new Error('configuration-changed');
        throw error;
      }
    };
    return {
      document, write,
      async commit(value) {
        await write(path, { method: 'POST', body: writeConfiguration(path, value) });
      },
    };
  };
}
