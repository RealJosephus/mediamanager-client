// @ts-check
import { fieldValueIssue, httpOrigins, isRecordList } from '../../plugin-sdk/src/ui-values.ts';
import { localeValues } from '../../plugin-sdk/src/locale.ts';
import { localize } from '../localize.mjs';
import labels from './admin-labels.mjs';
import { adminGuid } from '../media-browser-controls.mjs';
import { accountChoices, accountField, accountValue } from '../media-browser-user-choice.mjs';
import adminLabels from '../media-browser-labels.mjs';

/** @typedef {import('../media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('../media-browser-packages.mjs').PackageEditor} Editor */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
/** @param {unknown} value @returns {value is string} */
const text = value => typeof value === 'string' && Boolean(value.trim());

// Keep package copy separate from the source plugin's own message catalog.
/** @param {unknown} value @param {string} locale */
function label(value, locale) {
  if (text(value)) return value;
  if (!record(value) || !text(value['en-US']) || !Object.values(value).every(text)) throw new Error('response');
  const [translation] = localeValues(value, locale);
  if (!text(translation)) throw new Error('response');
  return translation;
}

/** @param {Record<string, unknown>} item @param {string} id @param {string} locale @returns {Field} */
function control(item, id, locale) {
  const base = { id, label: label(item.label, locale),
    ...(item.description !== undefined && { description: label(item.description, locale) }) };
  // Build each control from its allowed attributes. Never forward a remote
  // default, command, visibility condition or translation key to a host.
  switch (item.kind) {
    case 'secret': case 'switch': return { ...base, kind: item.kind };
    case 'text':
      if (item.multiline !== undefined && typeof item.multiline !== 'boolean') throw new Error('response');
      return { ...base, kind: 'text', ...(item.multiline && { multiline: true }) };
    case 'json':
      if (item.shape !== 'object' && item.shape !== 'array') throw new Error('response');
      return { ...base, kind: 'rule-io', ruleFormat: 'json' };
    case 'number': {
      const { integer, min, max } = item;
      if (integer !== undefined && typeof integer !== 'boolean'
        || ![min, max].every(value => value === undefined || (integer ? Number.isSafeInteger(value) : Number.isFinite(value)))
        || typeof min === 'number' && typeof max === 'number' && min > max) throw new Error('response');
      return { ...base, kind: 'number', ...(typeof min === 'number' && { min }), ...(typeof max === 'number' && { max }),
        ...(integer && { step: 1 }) };
    }
    case 'select': case 'multiselect': {
      if (!Array.isArray(item.options) || !item.options.length) throw new Error('response');
      const seen = new Set();
      const options = item.options.map(option => {
        if (!record(option) || !text(option.value) || seen.has(option.value)) throw new Error('response');
        seen.add(option.value);
        return { value: option.value, label: label(option.label, locale) };
      });
      return { ...base, kind: item.kind, options };
    }
    default: throw new Error('response');
  }
}

/** @param {unknown} response */
function mediaFolders(response) {
  if (!record(response) || !Array.isArray(response.Items)) throw new Error('response');
  /** @type {Map<string, string>} */
  const folders = new Map();
  for (const row of response.Items) {
    if (!record(row) || !text(row.Id) || !adminGuid.test(row.Id) || !text(row.Name)) throw new Error('response');
    const id = row.Id.replace(/-/g, '').toLowerCase();
    if (folders.has(id)) throw new Error('response');
    folders.set(id, row.Name);
  }
  return folders;
}

/** @param {Field} original @param {unknown} saved @param {ReadonlyMap<string, string>} folders
 * @returns {{field: Field, editor: Editor}} */
function folderEditor(original, saved, folders) {
  const { ruleFormat, ...base } = original;
  const entries = saved ?? [];
  if (!Array.isArray(entries) || entries.some(value => value !== null && typeof value !== 'string')) throw new Error('response');
  const labels = new Map(folders);
  /** @param {unknown} value */
  const key = value => typeof value === 'string' && /^[a-f0-9]{32}$/i.test(value) ? value.toLowerCase() : undefined;
  /** @type {Set<string>} */
  const selected = new Set();
  for (const value of entries) {
    const id = key(value);
    if (!id) continue;
    selected.add(id);
    if (!labels.has(id)) labels.set(id, id);
  }
  const options = Array.from(labels, ([value, label]) => ({ value, label }));
  if (!options.length) return {
    field: { ...base, kind: 'status-card', statusKey: 'server:noEntries' },
    editor: { value: 'No entries available.', parse() { throw new Error('forbidden'); } },
  };
  /** @type {Field} */
  const field = { ...base, kind: 'multiselect', options };
  return { field, editor: { value: [...selected], parse(input) {
    if (!Array.isArray(input) || fieldValueIssue(field, input)) throw new Error('invalid-setting');
    // Keep unrecognized native entries, the case of existing IDs, and their
    // order. Only additions are written in the current canonical spelling.
    const next = new Set(input);
    const kept = entries.filter(entry => {
      const id = key(entry);
      return !id || next.has(id);
    });
    for (const id of next) if (!selected.has(id)) kept.push(id);
    return kept;
  } } };
}

/** @param {Field} original @param {unknown} saved @returns {{field: Field, editor: Editor}} */
function originEditor(original, saved) {
  const { ruleFormat, ...base } = original;
  const entries = saved ?? [];
  if (!Array.isArray(entries) || entries.some(value => !text(value) || /[\r\n]/.test(value)
    || httpOrigins(value)?.length !== 1)) throw new Error('response');
  return { field: { ...base, kind: 'text', multiline: true, format: 'http-origins' },
    editor: { value: entries.join('\n'), parse(input) {
      const origins = typeof input === 'string' && httpOrigins(input);
      if (!origins) throw new Error('invalid-setting');
      return origins;
    } } };
}

/** @param {unknown} value */
function hostname(value) {
  if (!text(value)) return;
  try {
    const host = new URL('http://' + value).hostname;
    if (host === value.toLowerCase()) return value;
    // Let users enter expanded IPv6 addresses. Send the canonical bracketed
    // form required by the server, without accepting alternate numeric IPv4.
    if (/^\[[0-9a-f:.]+\]$/i.test(value) && host.startsWith('[')) return host;
  } catch { return; }
}

/** @param {Field} original @param {unknown} saved @param {string} locale @returns {{field: Field, editor: Editor}} */
function hostEditor(original, saved, locale) {
  const { ruleFormat, ...base } = original;
  const entries = saved ?? [];
  if (!Array.isArray(entries) || entries.some(host => !hostname(host))) throw Error('response');
  const tr = localize(labels, locale);
  const columns = [{ id: 'host', label: tr('Host name or IP address'), required: true }];
  return { field: { ...base, kind: 'record-list', columns }, editor: {
    value: entries.map(host => ({ host })), parse(input) {
      if (!isRecordList(input, columns)) throw Error('invalid-setting');
      return input.map(row => {
        const host = hostname(row.host?.trim());
        if (!host) throw Error('invalid-setting');
        return host;
      });
    },
  } };
}

/** @param {unknown} declarations @param {unknown} document @param {boolean} active @param {string} locale
 * @param {() => Promise<unknown>} readFolders
 * @param {() => Promise<unknown>} [readAccounts]
 * @returns {Promise<import('../media-browser-packages.mjs').PackageSettings>} */
export async function packageSettings(declarations, document, active, locale, readFolders, readAccounts) {
  if (!Array.isArray(declarations) || !declarations.length || !record(document)) throw new Error('response');
  /** @type {Field[]} */
  const fields = [];
  /** @type {Map<string, (value: unknown) => boolean>} */
  const validators = new Map();
  /** @type {Map<string, Editor>} */
  const editors = new Map();
  /** @type {Map<string, string> | undefined} */
  let folders;
  /** @type {import('../media-browser-user-choice.mjs').AccountChoices | undefined} */
  let accounts;
  for (const item of declarations) {
    if (!record(item) || !text(item.id) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(item.id)
      || ['constructor', 'prototype'].includes(item.id) || validators.has(item.id)
      || item.nullable !== undefined && (typeof item.nullable !== 'boolean' || !['secret', 'text', 'json'].includes(String(item.kind)))) {
      throw new Error('response');
    }
    const id = item.id, field = control(item, id, locale);
    if (item.editor === 'user') {
      if (field.kind !== 'text' || field.multiline || !readAccounts) throw new Error('response');
    } else if (item.editor !== undefined && (field.kind !== 'rule-io' || item.shape !== 'array'
      || (item.editor !== 'media-folders' && item.editor !== 'http-origins' && item.editor !== 'http-hosts'))) throw new Error('response');
    /** @param {unknown} value */
    const valid = value => {
      if (value === null) return item.nullable === true;
      if (field.kind === 'rule-io') return item.shape === 'array' ? Array.isArray(value) : record(value);
      if (field.kind === 'number' && (typeof value !== 'number' || item.integer && !Number.isSafeInteger(value))) return false;
      return value !== undefined && !fieldValueIssue(field, value);
    };
    validators.set(id, valid);
    // An inactive package contributes stored values only. Activation supplies
    // defaults and must yield a complete document for its declared controls.
    if (!active && !Object.hasOwn(document, id)) continue;
    if (!Object.hasOwn(document, id) || !valid(document[id])) throw new Error('response');
    if (item.editor === 'user' && readAccounts) {
      accounts ??= accountChoices(await readAccounts());
      const owner = accountField({ id, label: field.label, description: field.description, kind: 'select' },
        document[id], accounts, localize(adminLabels, locale));
      fields.push(owner.field);
      editors.set(id, { value: owner.value, parse(input, previous) { return accountValue(input, previous, accounts); } });
    } else if (item.editor !== undefined) {
      const typed = item.editor === 'media-folders'
        ? folderEditor(field, document[id], folders ??= mediaFolders(await readFolders()))
        : item.editor === 'http-hosts' ? hostEditor(field, document[id], locale) : originEditor(field, document[id]);
      fields.push(typed.field);
      editors.set(id, typed.editor);
    } else fields.push(field);
  }
  return { fields, editors, accounts, accepts: (id, value) => validators.get(id)?.(value) === true };
}
