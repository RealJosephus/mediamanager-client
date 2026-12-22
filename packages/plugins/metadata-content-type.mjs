// @ts-check

import { action } from './media-browser-controls.mjs';
import { records } from './metadata-values.mjs';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {Record<string, any>} Row */

const labels = new Map([
  ['', 'Inherit from parent'], ['movies', 'Movies'], ['tvshows', 'Shows'], ['music', 'Music'],
  ['homevideos', 'Home videos'], ['musicvideos', 'Music videos'], ['photos', 'Photos'], ['books', 'Books'],
]);

/** This setting belongs to the containing folder, independently of the item's
 * metadata fields. The source keeps the path exclusively in its private snapshot.
 * @param {Translate} tr @param {string} page @param {Row} item @param {Row} info */
export function folderContentType(tr, page, item, info) {
  if (typeof item.Path !== 'string' || !item.Path.trim() || item.IsVirtualItem) return;
  const rows = records(info.ContentTypeOptions);
  if (!rows.length) return;
  const current = info.ContentType ?? '';
  if (typeof current !== 'string') throw new Error('response');
  const choices = new Set();
  const options = rows.map(row => {
    const value = row.Value;
    if (typeof value !== 'string' || choices.has(value) || typeof row.Name !== 'string' || !row.Name.trim()) throw new Error('response');
    choices.add(value);
    const key = labels.get(value);
    return { value, label: key ? tr(key) : row.Name };
  });
  // An inherited type can restrict the current list. Show the existing override
  // without inventing a write option for it or selecting a different default.
  if (!choices.has(current)) {
    const key = labels.get(current);
    options.unshift({ value: current, label: key ? tr(key) : current });
  }
  const button = action('setFolderType', tr('Apply folder type'),
    tr('Change the folder type for {name}? This affects every item in that folder.', { name: item.Name }));
  /** @type {Field[]} */
  const fields = [
    { id: 'folderType', kind: 'select', label: tr('Content type'), required: false, options,
      description: tr('Applies to the entire folder on the next library scan. Unsaved item edits stay in this editor.') },
    { ...button, conditions: [{ effect: 'enabled', fieldId: 'folderType', operator: 'notEqual', value: current }] },
  ];
  /** @param {Readonly<Record<string, unknown>>} values */
  function query(values) {
    if (Object.keys(values).length !== 1 || !Object.hasOwn(values, 'folderType') ||
        typeof values.folderType !== 'string' || !choices.has(values.folderType) || values.folderType === current) {
      throw new Error('invalid-setting');
    }
    return new URLSearchParams({ ContentType: values.folderType }).toString();
  }
  return { section: { id: 'classification', title: tr('Folder content type'), fields }, values: { folderType: current },
    actionDraftKeys: { folderType: page + ':folderType' }, query,
    signature: JSON.stringify([item.Path, item.IsFolder, item.VideoType, current, rows.map(row => [row.Value, row.Name])]) };
}
