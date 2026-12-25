// @ts-check
import { adminGuid } from './media-browser-controls.mjs';

/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {ReturnType<typeof import('./localize.mjs').localize>} Translate */
/** @typedef {ReadonlyMap<string, {name: string, id: string}>} AccountChoices */

/** @param {string} id */
const identity = id => id.replace(/-/g, '').toLowerCase();

/** @param {unknown} rows @returns {AccountChoices} */
export function accountChoices(rows) {
  if (!Array.isArray(rows)) throw Error('response');
  const accounts = new Map();
  for (const row of rows) {
    if (typeof row?.Id !== 'string' || !adminGuid.test(row.Id) || typeof row.Name !== 'string'
      || !row.Name.trim() || accounts.has(identity(row.Id))) throw Error('response');
    accounts.set(identity(row.Id), { name: row.Name, id: row.Id });
  }
  return accounts;
}

/** @param {Field} base @param {unknown} saved @param {AccountChoices} accounts @param {Translate} tr
 * @returns {{field: Field, value: string}} */
export function accountField(base, saved, accounts, tr) {
  if (saved != null && typeof saved !== 'string') throw Error('response');
  const selected = typeof saved === 'string' && saved.trim() ? adminGuid.test(saved) ? identity(saved) : 'missing' : '';
  const missing = !!selected && !accounts.has(selected);
  const options = [{ value: '', label: tr('No account') },
    ...Array.from(accounts, ([value, row]) => ({ value, label: row.name })),
    ...(missing ? [{ value: 'missing', label: tr('Previously selected account is unavailable'), disabled: true }] : [])];
  return { field: { ...base, kind: 'select', required: false, options }, value: missing ? 'missing' : selected };
}

// A submitted account must be the one reviewed on this form. Keep the
// server's original wire spelling. A new list order has no effect.
/** @param {unknown} input @param {unknown} previous @param {unknown} current */
export function accountValue(input, previous, current) {
  if (typeof input !== 'string') throw Error('invalid-setting');
  if (input === '') return '';
  if (!(previous instanceof Map) || !previous.has(input)) throw Error('invalid-setting');
  const choice = current instanceof Map && current.get(input);
  if (!choice || choice.name !== previous.get(input).name) throw Error('configuration-changed');
  return choice.id;
}
