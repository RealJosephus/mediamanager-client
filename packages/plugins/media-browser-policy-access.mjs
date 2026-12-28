// @ts-check

/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {Record<string, unknown>} Policy */
/** @typedef {{id:string; label:string; alias?:string; missing?:boolean}} Candidate */
/** @typedef {Map<string, Candidate>} Options */
/** @typedef {{blocks?:boolean; subfolders?:boolean; reportedIds?:boolean}} AccessOptions */

const families = [
  ['EnableAllFolders', 'EnabledFolders', 'BlockedMediaFolders', 'ExcludedSubFolders'],
  ['EnableAllChannels', 'EnabledChannels', 'BlockedChannels'],
  ['EnableAllDevices', 'EnabledDevices'],
  ['EnableContentDeletion', 'EnableContentDeletionFromFolders'],
];

/** @param {unknown} value @returns {string} */
function identifier(value) {
  if (typeof value !== 'string' || !value.trim() || /[\u0000-\u001f]/.test(value)) throw Error('response');
  return value;
}

/** @param {string} value */
function mediaKey(value) {
  return /^(?:[a-f\d]{32}|[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : value;
}

// Device IDs and path selectors are opaque, even when they resemble a GUID.
/** @param {string} field */
function opaqueId(field) { return field === 'EnabledDevices' || field === 'ExcludedSubFolders'; }

/** @param {string} name @param {unknown} expected @param {unknown} actual */
export function verifyAccess(name, expected, actual) {
  const key = opaqueId(name) ? identifier : mediaKey;
  // Some servers omit an empty allowlist. Order is not part of a grant.
  if (!Array.isArray(expected)) throw Error('configuration-unverified');
  const required = new Set(expected.map(key));
  const saved = rows(actual ?? []).map(value => key(identifier(value)));
  if (saved.length !== expected.length || saved.some(id => !required.delete(id)) || required.size) {
    throw Error('configuration-unverified');
  }
}

/** @param {unknown} value @returns {any[]} */
function rows(value) {
  if (!Array.isArray(value)) throw Error('response');
  return value;
}

/** @param {unknown} source @param {boolean} reported */
function media(source, reported) {
  /** @type {Candidate[]} */
  const items = [];
  /** @type {Candidate[]} */
  const children = [];
  for (const row of rows(source)) {
    if (row?.IsUserAccessConfigurable === false) continue;
    const id = identifier(reported && row?.Guid || row?.Id), label = identifier(row?.Name);
    items.push({ id, label });
    if (reported && row.SubFolders != null) {
      for (const child of rows(row.SubFolders)) {
        const part = identifier(child?.Id);
        children.push({ id: id + '_' + part, label: label + ' · ' + identifier(child.Path || child.Name),
          ...(child.Guid && { alias: id + '_' + identifier(child.Guid) }) });
      }
    }
  }
  return { items, children };
}

/** @param {unknown} source @param {boolean} reported */
function devices(source, reported) {
  /** @type {Map<string, Candidate>} */
  const byId = new Map();
  for (const row of rows(source)) {
    const id = identifier(reported && row?.ReportedDeviceId || row?.Id);
    // A device can have one registration per user. Do not list the same
    // grant several times or use a per-user session ID in a policy.
    if (byId.has(id)) continue;
    const name = identifier(row.CustomName || row.Name);
    const label = row.AppName ? name + ' · ' + identifier(row.AppName) : name;
    byId.set(id, { id, label });
  }
  return [...byId.values()].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/** @param {Candidate[]} candidates @param {unknown} selected @param {Translate} tr @param {string} field */
function selections(candidates, selected, tr, field) {
  const opaque = opaqueId(field);
  const key = opaque ? (/** @type {string} */ id) => id : mediaKey;
  /** @type {Map<string, Candidate>} */
  const byId = new Map();
  for (const row of candidates) {
    for (const name of new Set([row.id, row.alias ?? row.id])) {
      if (byId.has(key(name))) throw Error('response');
      byId.set(key(name), row);
    }
  }
  /** @type {Map<Candidate,string>} */
  const assigned = new Map();
  const entries = [...candidates];
  for (const entry of rows(selected ?? [])) {
    const id = identifier(entry);
    let row = byId.get(key(id));
    if (!row) {
      row = { id, label: tr('Unavailable') + (opaque ? '' : ' · ' + id), missing: true };
      entries.push(row);
      byId.set(key(id), row);
    }
    if (assigned.has(row)) throw Error('response');
    assigned.set(row, id);
  }
  /** @type {Options} */
  const options = new Map();
  const labels = new Set(), values = [];
  for (const row of entries) {
    // Preserve the server's spelling of retained GUIDs and older subfolder
    // selectors. Device identifiers never leave the plugin's private form.
    const id = assigned.get(row) ?? row.id, value = opaque ? 'entry.' + options.size : id;
    let label = row.label;
    for (let n = 2; labels.has(label); n++) label = row.label + ' (' + tr.number(n) + ')';
    labels.add(label);
    options.set(value, { ...row, id, label });
    if (assigned.has(row)) values.push(value);
  }
  return { options, values };
}

/** @param {Request} request @param {Policy} visible @param {Translate} tr @param {AccessOptions} [capabilities] */
export async function accessChoices(request, visible, tr, { blocks = false, subfolders = false, reportedIds = false } = {}) {
  /** @type {import('./media-browser-admin.mjs').PolicyControls} */
  const controls = new Map();
  /** @type {Map<string, Options>} */
  const bindings = new Map();
  /** @param {string} key */
  const has = key => Object.hasOwn(visible, key);
  /** @param {string} path */
  const get = async path => (await request(path)).json();
  const deletion = 'EnableContentDeletionFromFolders';
  for (const [toggle, grant] of families) {
    if (toggle && grant && has(toggle) && !has(grant)) visible[grant] = [];
  }
  const folders = has('EnabledFolders') || blocks && (has('BlockedMediaFolders') || has(deletion)) || subfolders && has('ExcludedSubFolders');
  const channels = has('EnabledChannels') || blocks && has('BlockedChannels') || has(deletion);
  const selectable = blocks || subfolders;
  const [libraries, collection, providers, registered] = await Promise.all([
    folders && selectable ? get('Library/SelectableMediaFolders') : [],
    folders && !selectable || has(deletion) && !blocks ? get('Library/MediaFolders?IsHidden=false') : { Items: [] },
    channels ? get('Channels') : { Items: [] },
    has('EnabledDevices') ? get('Devices') : { Items: [] },
  ]);
  const available = media(selectable ? libraries : collection?.Items, reportedIds);
  const sources = media(providers?.Items, reportedIds).items;
  /** @param {string} name @param {Candidate[]} entries @param {string} description */
  function add(name, entries, description) {
    if (!has(name)) return;
    const { options, values } = selections(entries, visible[name], tr, name);
    visible[name] = values;
    if (options.size) {
      bindings.set(name, options);
      controls.set(name, { kind: 'multiselect', description, options: Array.from(options, ([value, row]) => ({ value, label: row.label })) });
    } else controls.set(name, { kind: 'status-card', statusKey: 'server:noEntries' });
  }
  const limited = tr('Applies when access to all is off.');
  const allowed = blocks ? tr('Applies when access to all is off and the blocked list is empty.') : limited;
  add('EnabledFolders', available.items, allowed);
  add('EnabledChannels', sources, allowed);
  if (blocks) {
    const blocked = tr('Selecting any entries allows all others, overriding the allowed list.');
    add('BlockedMediaFolders', available.items, blocked);
    add('BlockedChannels', sources, blocked);
  }
  if (subfolders) {
    if (available.children.length && !has('ExcludedSubFolders')) visible.ExcludedSubFolders = [];
    add('ExcludedSubFolders', available.children, tr('Exclude these paths from the allowed libraries.'));
  }
  add('EnabledDevices', devices(registered?.Items, reportedIds), limited);
  if (has(deletion)) {
    const folders = blocks ? available.items : media(collection?.Items, reportedIds).items;
    add(deletion, [...folders, ...sources], tr('Applies when deletion from all libraries is off.'));
  }
  return { controls, bindings };
}

/** @param {Policy} changes @param {Policy} before @param {Policy} current */
export function checkAccessPolicies(changes, before, current) {
  for (const family of families) {
    if (family.some(key => Object.hasOwn(changes, 'policy.' + key)) &&
        family.some(key => JSON.stringify(before[key]) !== JSON.stringify(current[key]))) throw Error('configuration-changed');
  }
}

/** @param {string} name @param {unknown} value @param {unknown} prior @param {unknown} fresh @param {Policy} current */
export function writeAccessChoice(name, value, prior, fresh, current) {
  /** @type {Options | undefined} */
  const original = prior instanceof Map ? prior.get(name) : undefined;
  /** @type {Options | undefined} */
  const latest = fresh instanceof Map ? fresh.get(name) : undefined;
  if (!original && !latest) return false;
  if (!original || !latest) throw Error('configuration-changed');
  if (!Array.isArray(value) || new Set(value).size !== value.length) throw Error('invalid-setting');
  current[name] = value.map(token => {
    const selected = typeof token === 'string' ? original.get(token) : undefined;
    if (!selected) throw Error('invalid-setting');
    if (JSON.stringify(selected) !== JSON.stringify(latest.get(token))) throw Error('configuration-changed');
    return selected.id;
  });
  return true;
}
