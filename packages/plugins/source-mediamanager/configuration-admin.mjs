// @ts-check
import { readConfiguration, strongETag, writeConfiguration } from '../media-browser-configuration.mjs';

// On the native API these locks travel as Int32 values, including in NFOs.
export const metadataLockIds = Object.freeze({
  OriginalTitle: 0x454d0001, SortName: 0x454d0002, CommunityRating: 0x454d0003,
  CriticRating: 0x454d0004, Tagline: 0x454d0005, PremiereDate: 0x454d0006, ProductionYear: 0x454d0007,
});

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').ReviewConfiguration} */
export function configurationEditor(request) {
  return async (path, signal) => {
    const response = await request(path, { signal });
    const document = await readConfiguration(path, response);
    const tag = strongETag(response);
    if (!document || typeof document !== 'object') throw new Error('response');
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
      document, write, revisionTag: tag,
      async commit(value) {
        await write(path, { method: 'POST', body: writeConfiguration(path, value) });
      },
    };
  };
}
