// @ts-check
import { action } from '../media-browser-controls.mjs';
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} AdminField */
/** @typedef {{ pathPrefix: string, mode: string }} DeliveryRule */
/** @typedef {{ path: string, instanceId: string, available: boolean, caseSensitive: boolean, writes: string[], streamDelivery: DeliveryRule[] }} StorageMount */
/** @typedef {{ revision: string, mounts: StorageMount[] }} Delivery */
const permissions = new Map([
  ['create', 'Create files'], ['replace', 'Replace files'], ['mkdir', 'Create directories'], ['delete', 'Delete'],
  ['rename', 'Rename'], ['conditionalWrite', 'Conditional writes'], ['atomicReplace', 'Atomic replacement'],
]);
const checks = new Map([
  ['directory', 'Directory reached.'], ['file', 'File reached.'], ['not-found', 'Mount root not found.'],
  ['permission-denied', 'Access denied.'], ['authentication-required', 'Authentication required.'],
  ['not-supported', 'The storage plugin cannot check this root.'], ['timeout', 'Mount check timed out.'],
  ['rate-limited', 'The storage service is rate limiting requests.'], ['invalid-response', 'Invalid storage response.'],
  ['unavailable', 'Storage unavailable.'],
]);

const deliveryOptions = [
  { value: 'server', label: 'Stream through server', labelKey: 'server:delivery/server' },
  { value: 'proxy-via-server', label: 'Proxy through server', labelKey: 'server:delivery/proxy-via-server' },
  { value: 'redirect-302', label: 'Redirect to storage', labelKey: 'server:delivery/redirect-302' },
  { value: 'redirect-proxy', label: 'Redirect to proxy', labelKey: 'server:delivery/redirect-proxy' },
];

/** @param {unknown} data @returns {Delivery} */
function delivery(data) {
  const { revision, mounts } = /** @type {Delivery} */ (data ?? {});
  if (typeof revision !== 'string' || !revision || !Array.isArray(mounts)) throw Error('response');
  const paths = new Set();
  return { revision, mounts: mounts.map(mount => {
    const { path, instanceId, available, caseSensitive, writes, streamDelivery } = mount ?? {};
    if (typeof path !== 'string' || !path.startsWith('/') || paths.has(path) || typeof instanceId !== 'string' || !instanceId
      || typeof available !== 'boolean' || typeof caseSensitive !== 'boolean'
      || !Array.isArray(writes) || writes.some(name => !permissions.has(name))
      || !Array.isArray(streamDelivery) || streamDelivery.some(rule => typeof rule?.pathPrefix !== 'string'
        || !deliveryOptions.some(option => option.value === rule.mode))) throw Error('response');
    paths.add(path);
    return { path, instanceId, available, caseSensitive, writes: [...writes],
      streamDelivery: streamDelivery.map(({ pathPrefix, mode }) => ({ pathPrefix, mode })) };
  }) };
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').AdminExtension} */
export function storageAdmin(request) {
  /** @param {string} resource @param {import('../../plugin-sdk/src/index.ts').SourceRequestInit} [init] */
  async function read(resource, init) {
    try { return await (await request(resource, init)).json(); }
    catch (error) {
      if (/** @type {{status?: number}} */ (error)?.status === 409) throw Error('configuration-changed');
      throw error;
    }
  }
  return {
    accepts: key => key.startsWith('streamDelivery.'),
    async load() {
      const status = /** @type {{ delivery: Delivery, instances: { available: boolean }[], portableMountContract?: {
        mounts: { mountId: string, accessRoot: string, returnPolicy: string }[]
      } | null }} */ (await read('Storage/Status'));
      const storage = delivery(status?.delivery);
      if (!Array.isArray(status.instances) || status.instances.some(entry => typeof entry?.available !== 'boolean')) throw Error('response');
      /** @type {Record<string, unknown>} */
      const values = {};
      /** @type {string[]} */
      const editableFields = [];
      const pending = status.instances.filter(entry => !entry.available).length;
      /** @type {AdminField[]} */
      const mountFields = [{ kind: 'status-card', id: 'storageStatus', label: 'Storage readiness', labelKey: 'server:readiness',
        statusKey: 'server:storageStatus', textParameters: { count: pending } }];
      values.storageStatus = pending ? `${pending} storage instances unavailable. All configured instances must be reachable to apply a storage change.`
        : 'All configured storage instances must be reachable to apply a storage change.';
      for (const [index, mount] of (status.portableMountContract?.mounts ?? []).entries()) {
        const id = 'portableMountStatus.' + index;
        mountFields.push({ id, kind: 'status-card', label: 'Portable VFS mount contract', labelKey: 'server:portable',
          statusKey: 'server:mount', textParameters: { id: mount.mountId, path: mount.accessRoot, policy: mount.returnPolicy } });
        values[id] = [mount.mountId, mount.accessRoot, mount.returnPolicy].join(' · ');
      }
      for (const [index, mount] of storage.mounts.entries()) {
        const id = 'streamDelivery.' + mount.path;
        const access = !mount.available ? 'Storage instance unavailable' : !mount.writes.length ? 'Read only'
          : mount.writes.map(name => permissions.get(name)).join(', ');
        mountFields.push({ id: 'mountStatus.' + index, kind: 'status-card', label: mount.path });
        values['mountStatus.' + index] = [mount.instanceId, access, mount.caseSensitive ? 'Case sensitive' : 'Case insensitive'].join(' · ');
        if (mount.available) mountFields.push(action('checkMount.' + index, 'Check access to ' + mount.path,
          'Read the root of ' + mount.path + ' using the server’s storage account?'));
        mountFields.push({ id, kind: 'path-rules', label: 'Delivery rules for ' + mount.path, options: deliveryOptions,
          labelKey: 'server:rules', textParameters: { path: mount.path } });
        values[id] = (mount.streamDelivery ?? []).map(rule => ({ path: rule.pathPrefix, value: rule.mode }));
        editableFields.push(id);
      }
      return { section: { id: 'storage', title: 'Storage', titleKey: 'server:storage', fields: mountFields },
        values, editableFields, baseline: storage };
    },
    async act(id, baseline) {
      if (!id.startsWith('checkMount.')) return;
      const { revision, mounts } = delivery(baseline);
      const mount = mounts.find((_, index) => id === 'checkMount.' + index);
      if (!mount?.available) throw Error('forbidden');
      const query = new URLSearchParams({ checkMount: mount.path, revision });
      const checked = await read('Storage/Status?' + query);
      if (checked?.revision !== revision || checked.path !== mount.path) throw Error('configuration-changed');
      const detail = checks.get(checked.result);
      if (!detail) throw Error('response');
      return { outcome: ['directory', 'file'].includes(checked.result) ? 'completed' : 'blocked',
        message: mount.path + ' · ' + detail, refresh: false };
    },
    async save(changes, baseline) {
      const original = delivery(baseline);
      const mounts = Object.keys(changes).map(key => {
        const path = key.slice('streamDelivery.'.length);
        const mount = original.mounts.find(mount => mount.path === path);
        if (!mount) throw Error('forbidden');
        const entries = changes[key];
        if (!Array.isArray(entries)) throw new Error('response');
        const seen = new Set();
        const streamDelivery = entries.map(entry => {
          const { path, value } = entry ?? {};
          if (typeof path !== 'string' || !path.startsWith('/') || /[\\\0]/.test(path)
            || path.split('/').some(part => part === '.' || part === '..')
            || !deliveryOptions.some(option => option.value === value)) throw new Error('invalid-path-rule');
          const normalized = '/' + path.split('/').filter(Boolean).join('/');
          const canonical = mount.caseSensitive ? normalized : normalized.toLowerCase();
          if (seen.has(canonical)) throw new Error('invalid-path-rule');
          seen.add(canonical);
          return { pathPrefix: normalized, mode: value };
        });
        return { path, streamDelivery };
      });
      const saved = delivery(await read('Storage/Configuration', { method: 'PATCH',
        body: JSON.stringify({ revision: original.revision, mounts }), timeoutMs: 120000 }));
      if (saved.revision === original.revision || mounts.some(edit => JSON.stringify(edit.streamDelivery)
        !== JSON.stringify(saved.mounts.find(mount => mount.path === edit.path)?.streamDelivery))) throw Error('configuration-changed');
    },
  };
}
