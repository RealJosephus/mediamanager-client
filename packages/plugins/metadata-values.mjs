// @ts-check
import { validInt64 } from './media-browser-configuration.mjs';

/** @typedef {Record<string, any>} Row */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaOption} Choice */

/** @param {unknown} value @returns {Row[]} */
export function records(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some(entry => !entry || Array.isArray(entry) || typeof entry !== 'object')) throw new Error('response');
  return value;
}

/** @param {unknown} value @returns {string[]} */
export function strings(value) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some(entry => typeof entry !== 'string')) throw new Error('response');
  return value;
}

/** @param {unknown} current @returns {string} */
export function text(current) {
  if (current == null) return '';
  if (typeof current !== 'string' && typeof current !== 'number') throw new Error('response');
  return String(current);
}

// ExternalIdMediaType can also be emitted as its numeric enum value. Keep
// the server's original key for writes, independently of its localized label.
const mediaTypes = ['', 'Album', 'AlbumArtist', 'Artist', 'BoxSet', 'Episode', 'Movie', 'OtherArtist',
  'Person', 'ReleaseGroup', 'Season', 'Series', 'Track', 'Book', 'Recording'];
const typeLabels = new Map([
  ['AlbumArtist', 'Album artist'], ['BoxSet', 'Collection'], ['OtherArtist', 'Other artist'], ['ReleaseGroup', 'Release group'],
]);

/** @param {unknown} entries @param {import('./media-browser-admin.mjs').Translate} tr */
export function externalIdentifiers(entries, tr) {
  /** @type {Map<string, { key: string, label: string, type: string, name: string }>} */
  const result = new Map();
  for (const entry of records(entries)) {
    const key = text(entry.Key);
    if (!key.trim() || /[=\x00-\x1f]/.test(key)) throw new Error('response');
    const normalized = key.toLowerCase(), name = text(entry.Name).trim() || key;
    const raw = text(entry.Type).trim();
    const type = /^\d+$/.test(raw) ? mediaTypes[Number(raw)] ?? raw : raw;
    const previous = result.get(normalized);
    if (previous && (!type || previous.type)) continue;
    const role = type && mediaTypes.includes(type) ? tr(typeLabels.get(type) ?? type) : type;
    const label = role ? name + ' · ' + role : name;
    result.set(normalized, { key: previous?.key ?? key, name, type, label });
  }
  const seen = new Set(), repeated = new Set();
  for (const { label } of result.values()) {
    if (seen.has(label)) repeated.add(label);
    seen.add(label);
  }
  for (const entry of result.values()) if (repeated.has(entry.label)) entry.label += ' · ' + entry.key;
  return result;
}

const fieldNames = ['Cast', 'Genres', 'ProductionLocations', 'Studios', 'Tags', 'Name', 'Overview', 'Runtime', 'OfficialRating'];

/** JSON enum converters can emit an integer for a field added by a newer server.
 * @param {unknown} raw @param {boolean} linked @param {Readonly<Record<string, number>>} [ids] */
export function fieldLocks(raw, linked, ids = {}) {
  const names = new Map(Object.entries(ids).map(([name, value]) => [value, name]));
  /** @type {Set<string>} */
  const selected = new Set();
  /** @type {number[]} */
  const unknown = [];
  if (raw != null) {
    if (!Array.isArray(raw)) throw new Error('response');
    for (const value of raw) {
      if (typeof value === 'string' && value) selected.add(value);
      else if (Number.isInteger(value) && value >= -2147483648 && value <= 2147483647) {
        const name = names.get(value) ?? (!linked && fieldNames[value]);
        if (name) selected.add(name);
        else unknown.push(value);
      } else throw new Error('response');
    }
  }
  /** @param {string[]} fields */
  const encode = fields => [...fields.map(name => Object.hasOwn(ids, name) ? ids[name] : name), ...unknown];
  return { selected: [...selected], unknown, encode };
}

/** @param {string} day @param {string} stored */
export function calendarDate(day, stored) {
  if (!day) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0000-')) throw new Error('invalid-setting');
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day) throw new Error('invalid-setting');
  // Preserve the original time of day, including sub-millisecond digits.
  return day + (stored.slice(10) || 'T00:00:00.0000000Z');
}

/** @param {unknown} raw */
export function durationText(raw) {
  if (raw == null) return '';
  const digits = text(raw);
  if (!validInt64(digits) || digits.startsWith('-')) throw new Error('response');
  const units = digits.padStart(8, '0');
  const seconds = Number(units.slice(0, -7));
  const fraction = units.slice(-7).replace(/0+$/, '');
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map(n => String(n).padStart(2, '0')).join(':')
    + (fraction ? '.' + fraction : '');
}

/** @param {string} value */
export function durationUnits(value) {
  if (!value) return null;
  const match = /^(\d{1,9}):([0-5]\d):([0-5]\d)(?:\.(\d{1,7}))?$/.exec(value);
  if (!match) throw new Error('invalid-setting');
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  const digits = (String(seconds) + (match[4] ?? '').padEnd(7, '0')).replace(/^0+(?=\d)/, '');
  if (!validInt64(digits)) throw new Error('invalid-setting');
  return digits;
}

/** @param {string} key @param {string} value */
export function checkExternalId(key, value) {
  const name = key.toLowerCase();
  if (key.includes('=') || /[\u0000-\u001f]/.test(value)) throw new Error('invalid-setting');
  if (!value) return;
  if (['tmdb', 'tmdbcollection', 'audiodbartist', 'audiodbalbum'].includes(name)
    && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 2147483647)) throw new Error('invalid-setting');
  if (name === 'imdb' && !/^(?:tt|nm|co|ev|ch|ni)?\d+$/i.test(value)) throw new Error('invalid-setting');
  if (name.startsWith('musicbrainz') && !/^(?:[\da-f]{32}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12})$/i.test(value)) {
    throw new Error('invalid-setting');
  }
}

/** @param {unknown} raw @param {string} property @returns {Choice[]} */
export function choices(raw, property) {
  return records(raw).flatMap(row => {
    const value = text(row[property]).trim();
    if (!value) return [];
    const name = text(row.DisplayName ?? row.Name).trim();
    return [{ value, label: !name || name === value ? value : name + ' (' + value + ')' }];
  });
}

/** @param {Choice[]} options @param {string[]} current @returns {Choice[]} */
export function completeChoices(options, current) {
  /** @type {Map<string, Choice>} */
  const entries = new Map();
  for (const option of options) if (!entries.has(option.value)) entries.set(option.value, option);
  // A pre-existing code supplied by a different metadata provider is
  // still selectable even if it is absent from the current dictionary.
  for (const value of current) if (value && !entries.has(value)) entries.set(value, { value, label: value });
  return [...entries.values()];
}

/** @param {Row[]} entries @param {string} name */
export function namedItem(entries, name) {
  const original = entries.find(row => row.Name === name);
  return original?.Id ? { Name: name, Id: original.Id } : { Name: name };
}

/** @param {Row[]} entries */
export function distinctNames(entries) {
  const names = entries.map(row => text(row.name).trim());
  if (names.some(name => !name) || new Set(names.map(name => name.toUpperCase())).size !== names.length) {
    throw new Error('invalid-setting');
  }
  return names;
}
