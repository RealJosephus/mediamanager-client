// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {Record<string, unknown>} Settings */

const intMax = 2147483647;
const widths = 'WidthResolutions';

/** @param {Settings} document @returns {Settings | undefined} */
function options(document) {
  const record = document.TrickplayOptions;
  return record && typeof record === 'object' && !Array.isArray(record) ? /** @type {Settings} */ (record) : undefined;
}

/** @param {Settings} document @param {Translate} tr */
export function previewLink(document, tr) {
  const record = options(document);
  if (record && Object.hasOwn(record, 'Interval') && Object.hasOwn(record, widths)) {
    return { value: 'trickplay', label: tr('Timeline previews') };
  }
}

/** @param {Settings} document @param {Translate} tr @returns {State} */
export function previewPage(document, tr) {
  const record = options(document), link = previewLink(document, tr);
  if (!record || !link) throw Error('unsupported');
  /** @type {Settings} */
  const values = {};
  /** @type {Field[]} */
  const fields = [];
  /** @param {Field} field */
  function add(field) {
    if (!record || !Object.hasOwn(record, field.id)) return;
    const value = record[field.id];
    if (field.id === widths) {
      if (!Array.isArray(value) || !value.every(Number.isSafeInteger)) throw Error('response');
      values[widths] = value.map(width => ({ width: String(width) }));
    } else {
      if (field.kind === 'switch' && typeof value !== 'boolean'
        || field.kind === 'number' && !Number.isSafeInteger(value)) throw Error('response');
      // Older versions can omit hardware switches and newer versions can add
      // enum variants. Leave unknown wire values private and untouched.
      if (field.kind === 'select' && !field.options?.some(option => option.value === value)) return;
      values[field.id] = value;
    }
    fields.push(field);
  }
  /** @param {string} id @param {string} label @param {number} min @param {number} [max] */
  const count = (id, label, min, max = intMax) => add({ id, label, kind: 'number', required: true, min, max, step: 1 });
  add({ id: 'EnableHwAcceleration', kind: 'switch', label: tr('Use hardware decoding for previews') });
  add({ id: 'EnableHwEncoding', kind: 'switch', label: tr('Use hardware MJPEG encoding') });
  add({ id: 'EnableKeyFrameOnlyExtraction', kind: 'switch', label: tr('Extract keyframes only') });
  add({ id: 'ScanBehavior', kind: 'select', label: tr('Preview generation during library scans'), required: true, options: [
    { value: 'NonBlocking', label: tr('Continue scanning in parallel') },
    { value: 'Blocking', label: tr('Wait for previews to finish') },
  ] });
  add({ id: 'ProcessPriority', kind: 'select', label: tr('Encoder process priority'), required: true, options: [
    { value: 'Idle', label: tr('Idle priority') }, { value: 'BelowNormal', label: tr('Below normal') },
    { value: 'Normal', label: tr('Normal priority') }, { value: 'AboveNormal', label: tr('Above normal') },
    { value: 'High', label: tr('High priority') },
  ] });
  count('Interval', tr('Time between previews (ms)'), 1);
  add({ id: widths, kind: 'record-list', label: tr('Preview widths'), required: true,
    description: tr('Add one width per row. Odd widths round down to the next even pixel.'),
    columns: [{ id: 'width', label: tr('Width (px)'), required: true }] });
  count('TileWidth', tr('Images per row'), 1);
  count('TileHeight', tr('Rows per sheet'), 1);
  count('JpegQuality', tr('JPEG sheet quality (1–100)'), 1, 100);
  count('Qscale', tr('Frame quality (2 is best, 31 is lowest)'), 2, 31);
  count('ProcessThreads', tr('Encoder threads (0 for automatic)'), 0);
  return { schema: { version: 1, sections: [{ id: link.value, title: link.label, fields }] }, values,
    editableFields: fields.map(field => field.id), baselineSnapshot: { page: link.value, record } };
}

/** @param {Field} field @param {unknown} value */
export function previewValue(field, value) {
  if (value === undefined || fieldValueIssue(field, value)) throw Error('invalid-setting');
  if (field.kind === 'number' && !Number.isSafeInteger(value)) throw Error('invalid-setting');
  if (field.id !== widths) return value;
  if (!isRecordList(value, field.columns)) throw Error('invalid-setting');
  const seen = new Set();
  return value.map(row => {
    const text = row.width?.trim() ?? '';
    const width = Number(text);
    if (!/^\d+$/.test(text) || width < 2 || width > intMax || seen.has(Math.floor(width / 2))) throw Error('invalid-setting');
    seen.add(Math.floor(width / 2));
    return width;
  });
}
