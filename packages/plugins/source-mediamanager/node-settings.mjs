// @ts-check
import { fieldValueIssue } from '../../plugin-sdk/src/ui-values.ts';

/** @typedef {import('../media-browser-admin.mjs').AdminField} Field */

/** @param {unknown} value @returns {value is Record<string, unknown>} */
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
/** @param {unknown} value @returns {value is string} */
const text = value => typeof value === 'string' && Boolean(value.trim());

// Keep package copy separate from the source plugin's own message catalog.
/** @param {unknown} value @param {string} locale */
function label(value, locale) {
  if (text(value)) return value;
  if (!record(value) || !text(value['en-US']) || !Object.values(value).every(text)) throw new Error('response');
  const translation = Object.hasOwn(value, locale) ? value[locale] : value['en-US'];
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

/** @param {unknown} declarations @param {unknown} document @param {boolean} active @param {string} locale
 * @returns {import('../media-browser-packages.mjs').PackageSettings} */
export function packageSettings(declarations, document, active, locale) {
  if (!Array.isArray(declarations) || !declarations.length || !record(document)) throw new Error('response');
  /** @type {Field[]} */
  const fields = [];
  /** @type {Map<string, (value: unknown) => boolean>} */
  const validators = new Map();
  for (const item of declarations) {
    if (!record(item) || !text(item.id) || !/^[A-Za-z][A-Za-z0-9_-]*$/.test(item.id)
      || ['constructor', 'prototype'].includes(item.id) || validators.has(item.id)
      || item.nullable !== undefined && (typeof item.nullable !== 'boolean' || !['secret', 'text', 'json'].includes(String(item.kind)))) {
      throw new Error('response');
    }
    const id = item.id, field = control(item, id, locale);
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
    fields.push(field);
  }
  return { fields, accepts: (id, value) => validators.get(id)?.(value) === true };
}
