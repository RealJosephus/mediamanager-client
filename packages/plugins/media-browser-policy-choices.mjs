// @ts-check

/** @typedef {import('./media-browser-admin.mjs').AdminRequest} Request */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {Record<string, unknown>} Settings */
/** @typedef {{label: string, patch: Settings}} Entry */
/** @typedef {{keys: string[], choices: Map<string, Entry>}} Binding */
/** @typedef {{fields: Field[], visible: Settings, bindings: Map<string, Binding>}} Editor */

/** @param {unknown} value */
function score(value) {
  if (value == null) return null;
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) throw Error('response');
  return value;
}

/** @param {Request} request @param {string} resource */
async function list(request, resource) {
  const response = await request(resource);
  const items = await response.json();
  if (!Array.isArray(items)) throw Error('response');
  return items;
}

/** @param {Settings} policy @param {unknown[]} rows @param {Translate} tr */
function ratings(policy, rows, tr) {
  const primary = 'MaxParentalRating', secondary = 'MaxParentalSubRating';
  /** @type {Map<string, {names: Set<string>, main: number, sub: number | null}>} */
  const groups = new Map();
  let levels = Object.hasOwn(policy, secondary);
  for (const value of rows) {
    const row = /** @type {{Name?: unknown, RatingScore?: {score?: unknown, subScore?: unknown}, Value?: unknown}} */ (value);
    if (typeof row?.Name !== 'string' || !row.Name.trim()) throw Error('response');
    const main = score(row.RatingScore?.score ?? row.Value);
    if (main === null) continue;
    const sub = score(row.RatingScore?.subScore);
    if (row.RatingScore != null) levels = true;
    const id = 'rating.' + main + (sub == null ? '' : '.' + sub);
    const group = groups.get(id) ?? { names: new Set(), main, sub };
    group.names.add(row.Name);
    groups.set(id, group);
  }
  const selected = score(policy[primary]), detail = score(policy[secondary]);
  /** @param {number | null} main @param {number | null} sub */
  const pair = (main, sub) => ({ [primary]: main, ...levels && { [secondary]: sub } });
  /** @type {Map<string, Entry>} */
  const choices = new Map([['none', { label: tr('No rating limit'), patch: pair(null, null) }]]);
  let current = selected == null && detail == null ? 'none' : '';
  for (const [id, { names, main, sub }] of groups) {
    choices.set(id, { label: Array.from(names).join(' / '), patch: pair(main, sub) });
    if (selected === main && detail === sub) current = id;
  }
  return { keys: [primary, secondary], choices, current, unavailable: tr('Current rating is unavailable') };
}

/** @param {Settings} policy @param {string} key @param {any[]} rows @param {Translate} tr */
function providers(policy, key, rows, tr) {
  const previous = policy[key];
  if (previous != null && typeof previous !== 'string') throw Error('response');
  const ids = new Set(), names = new Set();
  /** @type {Map<string, Entry>} */
  const choices = new Map();
  let current = '';
  for (const row of rows) {
    if (typeof row?.Id !== 'string' || !row.Id.trim() || typeof row.Name !== 'string' || !row.Name.trim()
      || ids.has(row.Id.toLowerCase())) throw Error('response');
    const id = 'provider.' + choices.size;
    const name = ['Default', 'Default Password Reset Provider'].includes(row.Name) ? tr('Default provider') : row.Name.trim();
    let label = name;
    for (let count = 2; names.has(label); count++) label = name + ' (' + tr.number(count) + ')';
    names.add(label);
    choices.set(id, { label, patch: { [key]: row.Id } });
    ids.add(row.Id.toLowerCase());
    if (row.Id.toLowerCase() === previous?.toLowerCase()) current = id;
  }
  return { keys: [key], choices, current, unavailable: tr('Current provider is unavailable') };
}

/** Keep all provider identifiers and both components of the rating inside
 * this form revision. The host receives only the displayed options.
 * @param {Request} request @param {Settings} policy @param {Settings} values @param {Translate} tr
 * @param {{resetProviders?: boolean, restrictAdminLogin?: boolean}} [options] @returns {Promise<Editor>} */
export async function policyChoices(request, policy, values, tr, options = {}) {
  /** @type {Editor} */
  const editor = { visible: { ...policy }, fields: [], bindings: new Map() };
  /** @param {string} label @param {Binding & {current: string, unavailable: string}} selection @param {boolean} [readOnly] */
  function add(label, { keys, choices, current, unavailable }, readOnly = false) {
    for (const key of keys) delete editor.visible[key];
    const id = 'policy.' + keys[0];
    const name = current && choices.get(current)?.label || unavailable;
    if (readOnly || choices.size <= (current ? 1 : 0)) {
      editor.fields.push({ id, label, kind: 'status-card' });
      values[id] = name;
      return;
    }
    const items = Array.from(choices, ([value, entry]) => ({ value, label: entry.label }));
    if (!current) items.unshift({ value: 'current', label: unavailable });
    editor.fields.push({ id, label, kind: 'select', required: true, options: items });
    values[id] = current || 'current';
    editor.bindings.set(id, { keys, choices });
  }
  const maximum = Object.hasOwn(policy, 'MaxParentalRating') || Object.hasOwn(policy, 'MaxParentalSubRating')
    || Array.isArray(policy.BlockUnratedItems);
  const login = 'AuthenticationProviderId', reset = 'PasswordResetProviderId';
  const [scores, signIn, recovery] = await Promise.all([
    maximum ? list(request, 'Localization/ParentalRatings') : undefined,
    Object.hasOwn(policy, login) ? list(request, 'Auth/Providers') : undefined,
    options.resetProviders !== false && Object.hasOwn(policy, reset) ? list(request, 'Auth/PasswordResetProviders') : undefined,
  ]);
  if (scores) add(tr('Maximum parental rating'), ratings(policy, scores, tr));
  if (signIn) add(tr('Sign-in provider'), providers(policy, login, signIn, tr),
    options.restrictAdminLogin && policy.IsAdministrator === true);
  if (recovery) add(tr('Password reset provider'), providers(policy, reset, recovery, tr));
  else delete editor.visible[reset];
  return editor;
}

/** @param {string} field @param {unknown} selection @param {unknown} prior @param {unknown} fresh
 * @param {Settings} before @param {Settings} target */
export function writePolicyChoice(field, selection, prior, fresh, before, target) {
  if (!(fresh instanceof Map) || !fresh.has(field)) return false;
  /** @type {Binding | undefined} */
  const latest = fresh.get(field);
  /** @type {Binding | undefined} */
  const saved = prior instanceof Map ? prior.get(field) : undefined;
  if (!latest || !saved) throw Error('configuration-changed');
  const choice = typeof selection === 'string' ? saved.choices.get(selection) : undefined;
  if (!choice) throw Error('invalid-setting');
  if (saved.keys.some(key => target[key] !== before[key])
    || JSON.stringify(latest.choices.get(String(selection))) !== JSON.stringify(choice)) throw Error('configuration-changed');
  Object.assign(target, choice.patch);
  return Object.keys(choice.patch);
}
