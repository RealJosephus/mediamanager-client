// @ts-check
import { action } from '../media-browser-controls.mjs';
/** @typedef {import('../../plugin-sdk/src/index.ts').UiSchemaField} AdminField */
/** @typedef {{ pathPrefix: string, mode: string }} DeliveryRule */
/** @typedef {{ path: string, instanceId: string, available: boolean, caseSensitive: boolean, writes: string[], streamDelivery: DeliveryRule[] }} StorageMount */
/** @typedef {{ id: string, url: string, signingSecretRef: string, sealingSecretRef: string }} ProxyProfile */
/** @typedef {{ selected: string, profiles: ProxyProfile[] }} StreamProxy */
/** @typedef {{ revision: string, mounts: StorageMount[], streamProxy?: StreamProxy }} Delivery */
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
const proxyChecks = new Map([
  ['verified', 'Signing and encryption keys verified.'], ['rejected', 'The proxy rejected the signed check.'],
  ['invalid-response', 'The proxy did not return the expected verification code.'],
  ['timeout', 'Proxy check timed out.'], ['unavailable', 'Proxy unavailable.'],
]);

/** @param {StreamProxy} proxy @param {unknown} id */
function allowedSelection(proxy, id) {
  return id === 'default' || id === 'disabled' || proxy.profiles.some(profile => profile.id === id);
}

/** @param {StreamProxy} proxy @returns {StreamProxy} */
function proxySettings(proxy) {
  if (!Array.isArray(proxy?.profiles)) throw Error('response');
  const seen = new Set();
  const profiles = proxy.profiles.map(profile => {
    const { id, url, signingSecretRef, sealingSecretRef } = profile ?? {};
    if (typeof id !== 'string' || (id !== 'default' && !/^[A-Z][A-Z0-9_]{0,47}$/.test(id)) || seen.has(id)
      || typeof url !== 'string' || /[?#]/.test(url)) throw Error('response');
    let address;
    try { address = new URL(url); } catch { throw Error('response'); }
    const namespace = 'MEDIAMANAGER_STREAM_PROXY_' + (id === 'default' ? '' : id + '_');
    if (!['http:', 'https:'].includes(address.protocol) || address.username || address.password
      || signingSecretRef !== namespace + 'SIGNING_SECRET'
      || (sealingSecretRef !== signingSecretRef && sealingSecretRef !== namespace + 'SEALING_SECRET')) throw Error('response');
    seen.add(id);
    return { id, url: address.href, signingSecretRef, sealingSecretRef };
  });
  if (!allowedSelection(proxy, proxy.selected)) throw Error('response');
  return { selected: proxy.selected, profiles };
}

const deliveryOptions = [
  { value: 'server', label: 'Stream through server', labelKey: 'server:delivery/server' },
  { value: 'proxy-via-server', label: 'Proxy through server', labelKey: 'server:delivery/proxy-via-server' },
  { value: 'redirect-302', label: 'Redirect to storage', labelKey: 'server:delivery/redirect-302' },
  { value: 'redirect-proxy', label: 'Redirect to proxy', labelKey: 'server:delivery/redirect-proxy' },
];

/** @param {unknown} data @returns {Delivery} */
function delivery(data) {
  const { revision, mounts, streamProxy } = /** @type {Delivery} */ (data ?? {});
  if (typeof revision !== 'string' || !revision || !Array.isArray(mounts)) throw Error('response');
  const paths = new Set();
  return { revision, ...(streamProxy !== undefined && { streamProxy: proxySettings(streamProxy) }), mounts: mounts.map(mount => {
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
    accepts: key => key === 'streamProxy' || key.startsWith('streamDelivery.'),
    async load(tr) {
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
      if (storage.streamProxy) {
        const { profiles, selected } = storage.streamProxy;
        if (profiles.length) {
          const defaultLabel = profiles.some(profile => profile.id === 'default') ? tr('Server default') : tr('Server default (disabled)');
          const options = [{ value: 'default', label: defaultLabel }, { value: 'disabled', label: tr('Disabled') },
            ...profiles.filter(entry => entry.id !== 'default').map(({ id, url }) => ({ value: id, label: id + ' · ' + url }))];
          mountFields.push({ id: 'streamProxy', kind: 'select', label: tr('Streaming proxy'), required: true, options,
            description: tr('Choose a server-provisioned proxy. If disabled, proxy requests use the server.') });
          values.streamProxy = selected;
          editableFields.push('streamProxy');
          for (const profile of profiles) {
            const name = profile.id === 'default' ? tr('Server default') : profile.id;
            const id = 'proxyProfile.' + profile.id;
            mountFields.push({ id, kind: 'status-card', label: name + ' · ' + profile.url });
            values[id] = ['HMAC · ' + profile.signingSecretRef, tr('Encryption') + ' · ' + profile.sealingSecretRef].join('\n');
            mountFields.push(action('checkProxy.' + profile.id, tr('Check proxy {name}', { name }),
              tr('Verify signing and encryption at {url} without reading media?', { url: profile.url })));
          }
        } else {
          mountFields.push({ id: 'proxySetup', kind: 'status-card', label: tr('Streaming proxy') });
          values.proxySetup = tr('Configure a proxy URL and signing key on the server to enable proxy delivery.');
        }
      }
      for (const [index, mount] of (status.portableMountContract?.mounts ?? []).entries()) {
        const id = 'portableMountStatus.' + index;
        mountFields.push({ id, kind: 'status-card', label: 'Portable VFS mount contract', labelKey: 'server:portable',
          statusKey: 'server:mount', textParameters: { id: mount.mountId, path: mount.accessRoot, policy: mount.returnPolicy } });
        values[id] = [mount.mountId, mount.accessRoot, mount.returnPolicy].join(' · ');
      }
      for (const [index, mount] of storage.mounts.entries()) {
        const id = 'streamDelivery.' + mount.path;
        const access = !mount.available ? tr('Storage instance unavailable') : !mount.writes.length ? tr('Read only')
          : tr.list(mount.writes.map(name => tr(permissions.get(name) ?? name)));
        mountFields.push({ id: 'mountStatus.' + index, kind: 'status-card', label: mount.path });
        values['mountStatus.' + index] = [mount.instanceId, access, mount.caseSensitive ? tr('Case sensitive') : tr('Case insensitive')].join(' · ');
        if (mount.available) mountFields.push(action('checkMount.' + index, tr('Check access to {path}', { path: mount.path }),
          tr('Read the root of {path} using the server’s storage account?', { path: mount.path })));
        mountFields.push({ id, kind: 'path-rules', label: 'Delivery rules for ' + mount.path, options: deliveryOptions,
          labelKey: 'server:rules', textParameters: { path: mount.path } });
        values[id] = (mount.streamDelivery ?? []).map(rule => ({ path: rule.pathPrefix, value: rule.mode }));
        editableFields.push(id);
      }
      return { section: { id: 'storage', title: 'Storage', titleKey: 'server:storage', fields: mountFields },
        values, editableFields, baseline: storage };
    },
    async act(id, baseline, tr) {
      if (id.startsWith('checkProxy.')) {
        const { revision, streamProxy } = delivery(baseline);
        const profile = streamProxy?.profiles.find(entry => id === 'checkProxy.' + entry.id);
        if (!profile) throw Error('forbidden');
        const query = new URLSearchParams({ checkProxy: profile.id, revision });
        const checked = await read('Storage/Status?' + query, { timeoutMs: 15000 });
        if (checked?.revision !== revision || checked.id !== profile.id) throw Error('configuration-changed');
        const detail = proxyChecks.get(checked.result);
        if (!detail) throw Error('response');
        return { outcome: checked.result === 'verified' ? 'completed' : 'blocked',
          message: profile.url + ' · ' + tr(detail), refresh: false };
      }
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
        message: mount.path + ' · ' + tr(detail), refresh: false };
    },
    async save(changes, baseline) {
      const original = delivery(baseline);
      const { streamProxy } = changes;
      if (Object.prototype.hasOwnProperty.call(changes, 'streamProxy') && (typeof streamProxy !== 'string'
        || !original.streamProxy?.profiles.length || !allowedSelection(original.streamProxy, streamProxy))) throw Error('forbidden');
      const mounts = Object.keys(changes).filter(key => key !== 'streamProxy').map(key => {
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
        body: JSON.stringify({ revision: original.revision, mounts, streamProxy }), timeoutMs: 120000 }));
      if (saved.revision === original.revision || saved.streamProxy?.selected !== (streamProxy ?? original.streamProxy?.selected)
        || mounts.some(edit => JSON.stringify(edit.streamDelivery)
        !== JSON.stringify(saved.mounts.find(mount => mount.path === edit.path)?.streamDelivery))) throw Error('configuration-changed');
    },
  };
}
