// @ts-check
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} AdminField */
/** @typedef {{ pathPrefix: string, mode: string }} DeliveryRule */
/** @typedef {{ path: string, instanceId: string, streamDelivery?: DeliveryRule[] }} StorageMount */
/** @typedef {{ mounts: StorageMount[], instances: { id: string, config?: { writable?: boolean } }[] }} StorageDefinition */

const deliveryOptions = [
  { value: 'server', label: 'Stream through server', labelKey: 'server:delivery/server' },
  { value: 'proxy-via-server', label: 'Proxy through server', labelKey: 'server:delivery/proxy-via-server' },
  { value: 'redirect-302', label: 'Redirect to storage', labelKey: 'server:delivery/redirect-302' },
  { value: 'redirect-proxy', label: 'Redirect to proxy', labelKey: 'server:delivery/redirect-proxy' },
];

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-admin.mjs').AdminExtension} */
export function storageAdmin(request) {
  /** @param {string} resource */
  const get = async resource => (await request(resource)).json();
  return {
    accepts: key => key.startsWith('streamDelivery.'),
    async load() {
      const [storageStatus, storageDefinition] = await Promise.all([get('Storage/Status'), get('Storage/Configuration')]);
      const status = /** @type {{ instances?: { available: boolean }[], portableMountContract?: {
        mounts: { mountId: string, accessRoot: string, returnPolicy: string }[]
      } | null }} */ (storageStatus);
      const storage = /** @type {StorageDefinition} */ (storageDefinition);
      if (!Array.isArray(storage?.mounts) || !Array.isArray(storage.instances)) throw new Error('response');
      /** @type {Record<string, unknown>} */
      const values = {};
      /** @type {string[]} */
      const editableFields = [];
      const pending = Array.isArray(status?.instances) ? status.instances.filter(entry => entry.available !== true).length : 0;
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
        const writable = storage.instances.find(instance => instance.id === mount.instanceId)?.config?.writable === true;
        mountFields.push({ id: 'mountStatus.' + index, kind: 'status-card', label: mount.path,
          statusKey: writable ? 'server:writable' : 'server:defaultReadOnly' });
        values['mountStatus.' + index] = writable ? 'Storage instance permits writes, subject to mount capabilities.'
          : 'Storage instance uses its default read-only setting.';
        mountFields.push({ id, kind: 'path-rules', label: 'Delivery rules for ' + mount.path, options: deliveryOptions,
          labelKey: 'server:rules', textParameters: { path: mount.path } });
        values[id] = (mount.streamDelivery ?? []).map(rule => ({ path: rule.pathPrefix, value: rule.mode }));
        editableFields.push(id);
      }
      const mounts = storage.mounts.map(({ path, instanceId, streamDelivery }) => ({ path, instanceId, streamDelivery }));
      return { section: { id: 'storage', title: 'Storage', titleKey: 'server:storage', fields: mountFields },
        values, editableFields, baseline: { mounts } };
    },
    async save(changes, baseline) {
      const latest = /** @type {StorageDefinition} */ (await get('Storage/Configuration'));
      const original = /** @type {Pick<StorageDefinition, 'mounts'>} */ (baseline);
      for (const key of Object.keys(changes)) {
        const path = key.slice('streamDelivery.'.length);
        const mount = latest.mounts.find(mount => mount.path === path);
        const before = original.mounts.find(mount => mount.path === path);
        if (!mount || !before || mount.instanceId !== before.instanceId
          || JSON.stringify(mount.streamDelivery ?? []) !== JSON.stringify(before.streamDelivery ?? [])) throw new Error('configuration-changed');
        const entries = changes[key];
        if (!Array.isArray(entries)) throw new Error('response');
        const seen = new Set();
        mount.streamDelivery = entries.map(({ path, value }) => {
          if (typeof path !== 'string' || !path.startsWith('/') || path.includes('\\')
            || path.split('/').some(part => part === '.' || part === '..')
            || !deliveryOptions.some(option => option.value === value)) throw new Error('invalid-path-rule');
          const normalized = '/' + path.split('/').filter(Boolean).join('/');
          if (seen.has(normalized)) throw new Error('invalid-path-rule');
          seen.add(normalized);
          return { pathPrefix: normalized, mode: value };
        });
      }
      await request('Storage/Configuration', { method: 'POST', body: JSON.stringify(latest) });
    },
  };
}
