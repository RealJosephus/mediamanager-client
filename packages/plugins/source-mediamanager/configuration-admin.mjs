// @ts-check
import { readConfiguration, writeConfiguration } from '../media-browser-configuration.mjs';

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').ReviewConfiguration} */
export function configurationEditor(request) {
  return async path => {
    const response = await request(path);
    const tag = response.headers.get('etag');
    const document = await readConfiguration(path, response);
    if (!tag || !/^"[0-9a-f]{64}"$/.test(tag) || !document || typeof document !== 'object') throw new Error('response');
    return {
      document,
      async commit(value) {
        try {
          await request(path, { method: 'POST', headers: { 'If-Match': tag }, body: writeConfiguration(path, value) });
        } catch (error) {
          if (/** @type {{status?: number}} */ (error)?.status === 412) throw new Error('configuration-changed');
          throw error;
        }
      },
    };
  };
}
