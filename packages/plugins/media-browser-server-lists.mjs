// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */

const single = new Set(['CorsHosts', 'SortRemoveWords', 'SortRemoveCharacters', 'SortReplaceCharacters', 'CodecsUsed']);
const keys = new Map([
  ['PathSubstitutions', ['From', 'To']],
  ['ContentTypes', ['Name', 'Value']],
  ['CastReceiverApplications', ['Id', 'Name']],
]);

const integers = new Set([
  'MinResumePct', 'MaxResumePct', 'MinResumeDurationSeconds', 'MinAudiobookResume', 'MaxAudiobookResume',
  'InactiveSessionThreshold', 'LibraryMonitorDelay', 'LibraryUpdateDuration', 'CacheSize', 'LogFileRetentionDays',
  'RemoteClientBitrateLimit', 'ImageExtractionTimeoutMs', 'LibraryScanFanoutConcurrency', 'LibraryMetadataRefreshConcurrency',
  'DummyChapterDuration', 'ParallelImageEncodingLimit', 'ActivityLogRetentionDays',
]);
const percentages = ['MinResumePct', 'MaxResumePct'];

/** @param {Record<string, unknown>} before @param {Record<string, unknown>} current @param {Readonly<Record<string, unknown>>} changes */
export function checkResumeRange(before, current, changes) {
  if (!percentages.some(key => Object.hasOwn(changes, key))) return;
  for (const key of percentages) {
    if (before[key] !== current[key]) throw Error('configuration-changed');
  }
  const { MinResumePct, MaxResumePct } = { ...current, ...changes };
  if (typeof MinResumePct === 'number' && typeof MaxResumePct === 'number' && MinResumePct > MaxResumePct) throw Error('invalid-setting');
}

/** @param {string} id @param {unknown} value @param {string} label @param {Translate} tr
 * @returns {{field: Field, value: unknown} | undefined} */
export function serverInput(id, value, label, tr) {
  const common = { id, label, labelKey: 'server:setting_' + id };
  if (id === 'PreviousVersionStr' || id === 'PreviousVersion') {
    const text = value == null ? '' : typeof value === 'string' ? value : JSON.stringify(value);
    return { field: { ...common, kind: 'status-card', ...!text && { statusKey: 'server:choice_None' } }, value: text || 'None' };
  }
  if (integers.has(id) && (value == null || typeof value === 'number')) {
    // Audiobooks use two independent intervals in minutes, measured from
    // opposite ends. Only video percentage thresholds form an ordered pair.
    const max = percentages.includes(id) || id === 'MinAudiobookResume' || id === 'MaxAudiobookResume' ? 100 : 2147483647;
    const min = id === 'MaxResumePct' || id === 'MaxAudiobookResume' ? 1 : 0;
    return { field: { ...common, kind: 'number', min, max, step: 1, required: value != null,
      ...id === 'ActivityLogRetentionDays' && { description: tr('A value of zero removes all past entries when activity log cleanup runs.') } },
      value: value ?? '' };
  }
  if (!Array.isArray(value)) return;
  const field = { ...common, kind: /** @type {const} */ ('record-list') };
  if (single.has(id)) {
    if (!value.every(item => item == null || typeof item === 'string')) return;
    const column = id === 'CorsHosts' ? tr('Allowed origin') : id === 'SortRemoveWords' ? tr('Word')
      : id === 'CodecsUsed' ? tr('Codec name') : tr('Characters');
    return { field: { ...field, columns: [{ id: 'entry', label: column, required: true }],
      ...id === 'CorsHosts' && {
        description: tr('Enter one origin per row, including the scheme and port. An empty list or a single * allows all origins.'),
      } }, value: value.map(entry => ({ entry: entry ?? '' })) };
  }
  const names = keys.get(id);
  if (!names || !value.every(row => row == null || typeof row === 'object' && !Array.isArray(row)
    && names.every(key => row[key] == null || typeof row[key] === 'string'))) return;
  const titles = id === 'PathSubstitutions' ? [tr('Server path'), tr('Client path')]
    : id === 'ContentTypes' ? [tr('Server path'), tr('Content type')]
    : [tr('Receiver application ID'), tr('Display name')];
  return { field: { ...field, recordKey: 'row', columns: names.map((key, index) => ({
    id: key, label: String(titles[index]), required: true,
  })), ...id === 'PathSubstitutions' && { description: tr('The first matching path wins. Put more specific paths first.') } },
    value: value.map((item, index) => ({ row: 'row.' + index, ...Object.fromEntries(names.map(key => [key, item?.[key] ?? ''])) })) };
}

/** @param {string} text */
function origin(text) {
  if (text === '*' || text === 'null') return text;
  if (!/^[a-z][a-z0-9+.-]*:\/\/[^\s/?#@\\*]+\/?$/i.test(text)) throw Error('invalid-setting');
  try {
    const url = new URL(text);
    if (!url.hostname || url.username || url.password || url.protocol === 'file:') throw Error();
    // Native web views may use an application scheme with an opaque URL origin.
    return url.origin === 'null' ? url.protocol + '//' + url.host.toLowerCase() : url.origin;
  } catch { throw Error('invalid-setting'); }
}

/** @param {Field} field @param {unknown} value @param {unknown} before */
export function serverRecords(field, value, before) {
  if (!Array.isArray(before) || !isRecordList(value, field.columns, field.recordKey) || fieldValueIssue(field, value)
    || value.some(row => Object.values(row).some(cell => /[\u0000-\u001f\u007f]/.test(cell)))) throw Error('invalid-setting');
  if (single.has(field.id)) {
    const entries = value.map(row => String(row.entry));
    if (field.id !== 'CorsHosts') return entries;
    const result = entries.map(entry => origin(entry.trim()));
    if (new Set(result).size !== result.length || result.length > 1 && result.includes('*')) throw Error('invalid-setting');
    return result;
  }
  const names = keys.get(field.id);
  if (!names || field.recordKey !== 'row') throw Error('forbidden');
  const previous = new Map(before.map((item, index) => ['row.' + index, item]));
  return value.map(row => {
    const key = String(row.row);
    if (key && !previous.has(key)) throw Error('invalid-setting');
    // Keep unrecognized properties in the private source snapshot. Match the
    // old record by identity so drag-and-drop cannot move them to another row.
    const result = { ...previous.get(key) };
    for (const name of names) result[name] = row[name];
    return result;
  });
}
