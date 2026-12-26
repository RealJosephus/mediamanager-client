// @ts-check
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */

const days = Array.from({ length: 14 }, (_, index) => String(index + 1));

// Named configuration may omit nullable properties. Supply controls for
// them without adding absent keys to the document sent on unrelated edits.
/** @param {Record<string, unknown>} record @param {string[]} directories */
export function recordingDefaults(record, directories) {
  for (const key of ['GuideDays', ...directories, 'RecordingPostProcessor']) {
    if (!Object.hasOwn(record, key)) record[key] = undefined;
  }
}

/** @param {string} id @param {unknown} value @param {string} label @param {Translate} tr @param {number} minimum
 * @returns {{field: Field, value: unknown} | undefined} */
export function recordingInput(id, value, label, tr, minimum) {
  const common = { id, label, labelKey: 'server:setting_' + id };
  if (id === 'GuideDays') {
    if (value != null && !Number.isSafeInteger(value)) throw new Error('response');
    const saved = value == null ? 'auto' : String(value);
    // Keep an out-of-range value readable until the administrator changes
    // it. Older servers may have persisted the original, unclamped count.
    const choices = saved === 'auto' || days.includes(saved) ? days : [...days, saved];
    return { field: { ...common, kind: 'select', required: true,
      options: [{ value: 'auto', label: 'Automatic', labelKey: 'server:choice_auto' },
        ...choices.map(code => ({ value: code, label: tr.number(Number(code)) }))] }, value: saved };
  }
  if (id === 'PrePaddingSeconds' || id === 'PostPaddingSeconds') {
    if (!Number.isInteger(value)) throw new Error('response');
    return { field: { ...common, kind: 'number', required: true, min: minimum, max: 2147483647, step: 1 }, value };
  }
  if (id === 'RecordingPostProcessor') {
    if (value != null && typeof value !== 'string') throw new Error('response');
    return { field: { ...common, kind: 'text' }, value: value ?? '' };
  }
  if (id === 'MediaLocationsCreated') {
    if (value != null && (!Array.isArray(value) || value.some(entry => entry != null && typeof entry !== 'string'))) throw new Error('response');
    const paths = Array.isArray(value) ? value.filter(Boolean) : [];
    return { field: { ...common, kind: 'status-card', ...!paths.length && { statusKey: 'server:choice_None' } },
      value: paths.length ? tr.list(paths) : 'None' };
  }
}

/** @param {unknown} value */
export function guideDays(value) {
  if (value === 'auto') return null;
  if (typeof value !== 'string' || !days.includes(value)) throw new Error('invalid-setting');
  return Number(value);
}
