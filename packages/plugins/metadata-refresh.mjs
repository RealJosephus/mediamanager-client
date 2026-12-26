// @ts-check

import { action } from './media-browser-controls.mjs';
import { fieldValueIssue, isUiFieldVisible } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {{linked: boolean, previews: boolean, protectPhotos?: boolean, library?: boolean}} Profile */

/** @param {Translate} tr @param {string} page @param {string} name @param {Profile} profile @param {boolean} locked */
export function metadataRefresh(tr, page, name, { linked, previews, protectPhotos, library }, locked) {
  const modes = [
    { value: 'missing', label: tr('Find missing metadata') },
    { value: 'all', label: tr('Replace all metadata') },
  ];
  if (!linked || library) modes.unshift({ value: 'scan', label: tr('Scan for new and changed files') });
  /** @type {Field['conditions']} */
  const conditions = [{ effect: 'visible', fieldId: 'refreshMode', operator: 'notEqual', value: 'scan' }];
  /** @type {Field[]} */
  const inputs = [
    { id: 'refreshMode', label: tr('Refresh mode'), kind: 'select', required: true, options: modes,
      description: locked && !linked
        ? tr('This item is locked. To import metadata, turn off Lock metadata and save before refreshing.')
        : tr('The server uses the saved item and enabled library providers. Unsaved changes stay in this editor.') },
  ];
  if (!protectPhotos) inputs.push({ id: 'refreshImages', label: tr('Replace existing images'), kind: 'switch', conditions });
  if (previews) inputs.push({ id: 'refreshPreviews', label: tr('Rebuild timeline previews'), kind: 'switch', conditions,
    description: tr('The server regenerates previews if the library allows it. This can take a long time.') });
  const button = action('queueRefresh', tr('Queue refresh'),
    tr('Refresh {name}? Replacing metadata or images can overwrite manual changes. Folders also refresh their contents.', { name }));
  const section = { id: 'refresh', title: tr('Refresh metadata'), fields: [...inputs, button] };
  const defaultMode = linked && !library ? 'missing' : 'scan';
  const values = Object.fromEntries(inputs.map(field => [field.id, field.id === 'refreshMode' ? defaultMode : false]));
  const actionDraftKeys = Object.fromEntries(inputs.map(({ id }) => [id, page + ':' + id]));

  /** @param {string} id @param {Readonly<Record<string, unknown>>} draft */
  function query(id, draft) {
    if (id !== button.id) throw new Error('forbidden');
    const active = inputs.filter(field => isUiFieldVisible(field, draft));
    if (Object.keys(draft).some(key => !active.some(field => field.id === key))) throw new Error('forbidden');
    if (active.some(field => !Object.hasOwn(draft, field.id) || fieldValueIssue(field, draft[field.id]))) {
      throw new Error('invalid-setting');
    }
    const mode = draft.refreshMode === 'scan' ? 'Default' : 'FullRefresh';
    const params = new URLSearchParams({ Recursive: 'true', MetadataRefreshMode: mode, ImageRefreshMode: mode,
      ReplaceAllMetadata: String(draft.refreshMode === 'all'), ReplaceAllImages: String(draft.refreshImages === true) });
    if (previews) params.set(linked ? 'ReplaceThumbnailImages' : 'RegenerateTrickplay', String(draft.refreshPreviews === true));
    return params.toString();
  }
  return { section, values, actionDraftKeys, query };
}
