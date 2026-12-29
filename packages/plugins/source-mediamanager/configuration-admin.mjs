// @ts-check
import { readConfiguration, strongETag, writeConfiguration } from '../media-browser-configuration.mjs';
import { channelAdministration } from '../media-browser-channels.mjs';
import { MetadataReadConflict } from '../metadata-review.mjs';

// On the native API these locks travel as Int32 values, including in NFOs.
export const metadataLockIds = Object.freeze({
  OriginalTitle: 0x454d0001, SortName: 0x454d0002, CommunityRating: 0x454d0003,
  CriticRating: 0x454d0004, Tagline: 0x454d0005, PremiereDate: 0x454d0006, ProductionYear: 0x454d0007,
});

/** @typedef {import('../media-browser-admin.mjs').AdminRequest} AdminRequest */

/** @param {AdminRequest} request @param {string} serverId */
export function channelManagement(request, serverId) {
  const review = configurationEditor(request);
  /** @param {import('../media-browser-admin.mjs').Translate} tr @param {string} [userId] */
  return (tr, userId) => channelAdministration((path, init) => request('emby/' + path, init), userId, serverId, tr,
    async () => {
      // The assignment API uses the management ID. Keep the revision of the
      // reviewed live TV configuration through the final mapping write.
      const { write } = await review('System/Configuration/livetv');
      return (path, init) => write('emby/' + path, init);
    });
}

/** @param {AdminRequest} request @param {string} tag @returns {AdminRequest} */
function checkedWrite(request, tag) {
  return async (target, options) => {
    const headers = new Headers(options?.headers);
    headers.set('If-Match', tag);
    try { return await request(target, { ...options, headers }); }
    catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 412) {
        if (options?.method === 'GET') throw new MetadataReadConflict();
        throw new Error('configuration-changed');
      }
      throw error;
    }
  };
}

/** @param {unknown} tag */
function revisionTag(tag) {
  if (typeof tag !== 'string' || !/^"[0-9a-f]{64}"$/.test(tag)) throw new Error('response');
  return tag;
}

/** @param {AdminRequest} request @returns {import('../media-browser-schedules.mjs').ExecutionReview} */
export function executionReview(request) {
  return {
    path: resource => resource + '?includeExecutionRevision=true',
    revision: row => revisionTag(row.ExecutionRevision),
    write: tag => checkedWrite(request, tag),
  };
}

/** @param {AdminRequest} request @returns {import('../media-browser-clients.mjs').DeviceReview} */
export function deviceReview(request) {
  return {
    path: 'Devices?includeDeviceRevisions=true',
    revision: row => revisionTag(row.Revision),
    write: tag => checkedWrite(request, tag),
  };
}

/** @param {AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').ReviewConfiguration} */
export function configurationEditor(request) {
  return async (path, signal) => {
    const response = await request(path, { signal });
    const document = await readConfiguration(path, response);
    const tag = strongETag(response);
    if (!document || typeof document !== 'object') throw new Error('response');
    const write = checkedWrite(request, tag);
    return {
      document, write, revisionTag: tag,
      async commit(value) {
        await write(path, { method: 'POST', body: writeConfiguration(path, value) });
      },
    };
  };
}
