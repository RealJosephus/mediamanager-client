// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */

const published = 'PublishedServerUriBySubnet';
const ports = new Set(['InternalHttpPort', 'InternalHttpsPort', 'PublicHttpPort', 'PublicHttpsPort']);
const lists = new Set(['LocalNetworkSubnets', 'LocalNetworkAddresses', 'KnownProxies', 'RemoteIPFilter', 'VirtualInterfaceNames']);

/** @param {string} id @param {unknown} value @param {string} label @param {Translate} tr
 * @returns {{field: Field, value: unknown} | undefined} */
export function networkInput(id, value, label, tr) {
  const field = { id, label, labelKey: 'server:setting_' + id };
  if (ports.has(id) && typeof value === 'number') {
    return { field: { ...field, kind: 'number', required: true, min: 0, max: 65535, step: 1 }, value };
  }
  if (id !== published && !lists.has(id)) return;
  // Other providers can also expose singular text settings under these names.
  if (!Array.isArray(value) || !value.every(entry => typeof entry === 'string')) return;
  if (id === published) {
    return { field: { ...field, kind: 'record-list', columns: [
      { id: 'scope', label: tr('Scope, subnet or interface'), required: true },
      { id: 'address', label: tr('Server URL, host or IP address'), required: true },
    ], description: tr('Use internal and external for separate addresses, or all on its own.') },
    value: value.map(entry => {
      const separator = entry.indexOf('=');
      // Older dashboards saved a single URL without a scope.
      return separator < 0 || /^https?:\/\//i.test(entry)
        ? { scope: 'all', address: entry }
        : { scope: entry.slice(0, separator), address: entry.slice(separator + 1) };
    }) };
  }
  const column = id === 'LocalNetworkSubnets' ? tr('IP address or subnet (prefix ! to exclude)')
    : id === 'LocalNetworkAddresses' ? tr('IP address or interface name')
    : id === 'VirtualInterfaceNames' ? tr('Interface name prefix')
    : id === 'KnownProxies' ? tr('Host, IP address or subnet') : tr('IP address or subnet');
  return { field: { ...field, kind: 'record-list', columns: [{ id: 'entry', label: column, required: true }] },
    value: value.map(entry => ({ entry })) };
}

/** Match explicit IP literals, including scoped IPv6 and mapped IPv4 addresses.
 * The URL parser alone also accepts integers and partial dotted addresses.
 * @param {string} text */
function subnet(text) {
  const match = /^([^/]+)(?:\/(\d{1,3}))?$/.exec(text);
  if (!match) return false;
  const address = String(match[1]), bits = Number(match[2] ?? 0);
  if (!address.includes(':')) {
    const parts = address.split('.');
    return bits <= 32 && parts.length === 4 && parts.every(part => /^(?:0|[1-9]\d{0,2})$/.test(part) && Number(part) <= 255);
  }
  const raw = address.startsWith('[') && address.endsWith(']') ? address.slice(1, -1) : address;
  if (bits > 128 || !/^[a-f\d:.]+(?:%[\w.-]+)?$/i.test(raw)) return false;
  try {
    const host = new URL('http://[' + raw.split('%')[0] + ']').hostname;
    return !/^\[::ffff:[\da-f]+:[\da-f]+\]$/i.test(host) || bits <= 32 || bits >= 96;
  } catch { return false; }
}

/** @param {string} text */
function networkInterface(text) {
  return subnet(text) || !/^[\d.]+$|[=\/\\,!?@#\[\]]|:.*:/.test(text);
}

/** @param {string} text @param {boolean} allowUrl */
function hostAddress(text, allowUrl) {
  if (subnet(text) && !text.includes('/')) return true;
  const url = /^https?:\/\//i.test(text);
  if (url && !allowUrl || /[\s\\]/.test(text)) return false;
  const authority = url ? text.replace(/^https?:\/\//i, '').split(/[/?#]/)[0] : text;
  if (!authority || /[\/?#@%*,]|:$/.test(authority)) return false;
  const name = authority.replace(/:\d+$/, '');
  if (/^[\d.]+$/.test(name) && !subnet(name)) return false;
  try {
    const parsed = new URL(url ? text : 'http://' + text);
    return !!parsed.hostname && !parsed.username && !parsed.password && !parsed.hash;
  } catch { return false; }
}

/** @param {Field} field @param {unknown} value @param {unknown} before @param {boolean} [allowPublishedEquals] */
export function networkRecords(field, value, before, allowPublishedEquals = false) {
  if (!isRecordList(value, field.columns) || fieldValueIssue(field, value) || !Array.isArray(before)) throw Error('invalid-setting');
  const existing = new Set(before);
  const scopes = new Set();
  return value.map(row => {
    if (Object.values(row).some(cell => /[\r\n\0]/.test(cell))) throw Error('invalid-setting');
    if (field.id === published) {
      const scope = String(row.scope).trim(), address = String(row.address).trim(), key = scope.toLowerCase();
      if (scopes.has(key) || key === 'all' && value.length !== 1) throw Error('invalid-setting');
      scopes.add(key);
      const entry = scope + '=' + address;
      // Some servers split on every equals sign and discard the entire update.
      if (!existing.has(entry) && (!networkInterface(scope) || !hostAddress(address, true)
        || !allowPublishedEquals && address.includes('='))) throw Error('invalid-setting');
      return entry;
    }
    if (!lists.has(field.id)) throw Error('forbidden');
    const entry = String(row.entry).trim();
    if (existing.has(entry)) return entry;
    const valid = field.id === 'LocalNetworkSubnets' ? subnet(entry.replace(/^!/, ''))
      : field.id === 'LocalNetworkAddresses' ? networkInterface(entry)
      : field.id === 'KnownProxies' ? subnet(entry) || hostAddress(entry, false)
      : field.id === 'VirtualInterfaceNames' ? !!entry.replace(/\*/g, '').trim() && !entry.includes(',')
      : subnet(entry);
    if (!valid) throw Error('invalid-setting');
    return entry;
  });
}
