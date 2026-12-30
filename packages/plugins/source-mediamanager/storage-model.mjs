// @ts-check

/** @typedef {import('../media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('../media-browser-admin.mjs').AdminState} State */
/** @typedef {Readonly<Record<string, unknown>>} Values */
/** @typedef {{ type: string, label: string, fields: unknown[], defaults: Values, required: string[], scope: string[], permissions: string[] }} Provider */
/** @typedef {{ id: string, type: string, editable: boolean, available: boolean, values: Values, assigned: string[], permissions: string[], writes: string[] }} Instance */
/** @typedef {{ path: string, instanceId: string, root: string, identityRoot: string, style: string, purpose: string, returnAccess: string, caseSensitive: boolean, writes: string[], editable: boolean, removable: boolean, pinned: boolean }} Mount */
/** @typedef {{ id: string, url: string, separateKey: boolean }} ProxyProfile */
/** @typedef {{ selected: string, profiles: ProxyProfile[] }} StreamProxy */
/** @typedef {{ mode: 'disabled' | 'built-in', profile?: never } | { mode: 'external', profile: string }} MatroskaProxy */
/** @typedef {{ revision: string, types: Provider[], instances: Instance[], mounts: Mount[], streamProxy: StreamProxy, matroskaProxy?: MatroskaProxy, libraryRoots: string[] | null }} Management */
/** @typedef {{kind: 'instance' | 'proxy' | 'mount' | 'folder', id?: string, type?: string}} Target */
/** @typedef {{ body: Values, verify(current: Management): boolean, next?: Target }} Change */
/** @typedef {{ sections: import('../media-browser-admin.mjs').AdminSection[], values: Record<string, unknown>,
 * commands: Map<string, (inputs: Values) => Change>, draftKeys: Record<string, string> }} Editor */

export const permissions = new Map([
  ['create', 'Create files'], ['replace', 'Replace files'], ['mkdir', 'Create directories'], ['delete', 'Delete'],
  ['rename', 'Rename'], ['conditionalWrite', 'Conditional writes'], ['atomicReplace', 'Atomic replacement'],
]);

/** @param {unknown} value @returns {value is Record<string,unknown>} */
export const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
/** @param {unknown} value @returns {value is string} */
export const text = value => typeof value === 'string' && !!value.trim() && !/[\0\r\n]/.test(value);
/** @param {unknown} value @returns {value is string[]} */
const names = value => Array.isArray(value) && value.every(text) && new Set(value).size === value.length;
/** @param {unknown} value @returns {value is string[]} */
const writes = value => names(value) && value.every(name => permissions.has(name));

/** @param {unknown} value */
export function proxyAddress(value) {
  if (text(value) && !/[?#\\\s]/.test(value)) {
    try {
      const url = new URL(value);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href;
    } catch { /* Invalid addresses are rejected before an action is sent. */ }
  }
}

/** @param {unknown} id @returns {id is string} */
export const validId = id => text(id) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/.test(id) && id !== 'disabled';

/** @param {StreamProxy} proxy @param {unknown} id */
export function allowedSelection(proxy, id) {
  return id === 'disabled' || proxy.profiles.some(profile => profile.id === id);
}

/** @param {StreamProxy} proxy @returns {StreamProxy} */
export function proxySettings(proxy) {
  if (!Array.isArray(proxy?.profiles)) throw Error('response');
  const seen = new Set();
  const profiles = proxy.profiles.map(profile => {
    const { id, url, separateKey } = profile ?? {};
    const address = proxyAddress(url);
    if (!validId(id) || seen.has(id) || !address || typeof separateKey !== 'boolean') throw Error('response');
    seen.add(id);
    return { id, url: address, separateKey };
  });
  if (!allowedSelection(proxy, proxy.selected)) throw Error('response');
  return { selected: proxy.selected, profiles };
}

/** Older servers omit this capability entirely.
 * @param {unknown} value @param {StreamProxy} proxy @returns {MatroskaProxy | undefined} */
export function matroskaSettings(value, proxy) {
  if (value === undefined) return;
  if (!record(value)) throw Error('response');
  const { mode, profile } = value;
  if ((mode === 'disabled' || mode === 'built-in') && profile === undefined) return { mode };
  if (mode === 'external' && typeof profile === 'string' && proxy.profiles.some(row => row.id === profile))
    return { mode, profile };
  throw Error('response');
}

/** @param {unknown} value @returns {Management} */
export function management(value) {
  const { revision, types, instances, mounts, streamProxy, matroskaProxy, libraryRoots } = /** @type {Management} */ (value ?? {});
  if (!text(revision) || !Array.isArray(types) || !Array.isArray(instances) || !Array.isArray(mounts)
    || libraryRoots !== null && !names(libraryRoots)
    || !names(types.map(row => row?.type)) || !names(instances.map(row => row?.id)) || !names(mounts.map(row => row?.path))) {
    throw Error('response');
  }
  for (const type of types) {
    if (!text(type.label) || !Array.isArray(type.fields) || !record(type.defaults) || !names(type.required)
      || !names(type.scope) || !writes(type.permissions)) throw Error('response');
  }
  const ids = new Set(instances.map(row => row.id));
  for (const row of instances) {
    if (!text(row.type) || typeof row.available !== 'boolean' || typeof row.editable !== 'boolean'
      || row.editable && !types.some(type => type.type === row.type)
      || !record(row.values) || !names(row.assigned) || !writes(row.permissions) || !writes(row.writes)) throw Error('response');
  }
  for (const row of mounts) {
    if (!row.path.startsWith('/') || !ids.has(row.instanceId) || !text(row.root) || !writes(row.writes)
      || typeof row.editable !== 'boolean' || typeof row.removable !== 'boolean' || typeof row.caseSensitive !== 'boolean'
      || typeof row.pinned !== 'boolean' || row.pinned && row.removable
      || typeof row.identityRoot !== 'string' || typeof row.returnAccess !== 'string' || typeof row.purpose !== 'string'
      || typeof row.style !== 'string') throw Error('response');
  }
  const proxy = proxySettings(streamProxy);
  return { revision, types, instances, mounts, libraryRoots, streamProxy: proxy, matroskaProxy: matroskaSettings(matroskaProxy, proxy) };
}

/** @param {unknown} submitted @param {string[]} allowed @returns {string[]} */
export function checkedWrites(submitted, allowed) {
  if (!writes(submitted) || submitted.some(name => !allowed.includes(name))
    || (submitted.includes('conditionalWrite') || submitted.includes('atomicReplace')) && !submitted.includes('replace')) {
    throw Error('invalid-setting');
  }
  return allowed.filter(name => submitted.includes(name));
}

/** @param {string[]} names @param {ReturnType<typeof import('../localize.mjs').localize>} tr @returns {Field} */
export function rights(names, tr) {
  return { id: 'rights', kind: 'multiselect', label: tr('Write permissions'),
    description: tr('Leave all permissions off for read-only access. Conditional and atomic writes require replacement.'),
    options: names.map(value => ({ value, label: tr(permissions.get(value) ?? value) })) };
}

/** @returns {Editor} */
export function editor() { return { sections: [], values: {}, commands: new Map(), draftKeys: {} }; }

/** @param {Editor} form @param {Field} field @param {boolean} assigned @param {ReturnType<typeof import('../localize.mjs').localize>} tr @param {Field[]} fields */
export function privateInput(form, field, assigned, tr, fields) {
  fields.push({ ...field, kind: 'secret', required: !assigned && field.required, description: [field.description,
    assigned && tr('Already set. Leave blank to keep it.')].filter(Boolean).join('\n') });
  form.values[field.id] = '';
  if (assigned && !field.required) {
    fields.push({ id: 'clear.' + field.id, kind: 'switch', label: tr('Clear {name}', { name: field.label }) });
    form.values['clear.' + field.id] = false;
  }
}

/** @param {Values} inputs @param {string} id @param {boolean} assigned @param {boolean} required */
export function privateChange(inputs, id, assigned, required) {
  const value = inputs[id], clear = inputs['clear.' + id];
  if (clear === true) {
    if (!assigned || required || value) throw Error('invalid-setting');
    return null;
  }
  if (clear !== undefined && clear !== false) throw Error('invalid-setting');
  if (value === undefined || value === '') {
    if (required && !assigned) throw Error('invalid-setting');
    return;
  }
  if (!text(value)) throw Error('invalid-setting');
  return value;
}
