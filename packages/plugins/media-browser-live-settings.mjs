// @ts-check
/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */

const days = Array.from({ length: 14 }, (_, index) => String(index + 1));

/** @typedef {{id: string, value: string, names: Map<string, string>, field: Field}} RecordingChoice */
/** @param {Record<string, unknown>} record @param {Record<string, unknown>} offered @param {Translate} tr */
export function recordingChoices(record, offered, tr) {
  /** @type {Map<string, RecordingChoice>} */
  const choices = new Map();
  const groups = /** @type {const} */ ([['Recording', 'Recording path'], ['MovieRecording', 'Movie recording path'],
    ['SeriesRecording', 'Series recording path']]);
  for (const [prefix, label] of groups) {
    const path = prefix + 'Path', id = prefix + 'FolderId';
    const rows = offered[prefix + 'Folders'];
    if (!Array.isArray(rows)) throw Error('response');
    /** @type {Map<string, string>} */
    const names = new Map();
    for (const row of rows) {
      if (!row || typeof row.Id !== 'string' || !row.Id.trim() || /\p{Cc}/u.test(row.Id)
        || typeof row.Name !== 'string' || !row.Name.trim() || names.has(row.Id)) throw Error('response');
      names.set(row.Id, row.Name);
    }
    const current = record[id];
    if (current != null && typeof current !== 'string') throw Error('response');
    const value = current && names.has(current) ? 'folder:' + current : current || record[path] ? 'saved' : 'auto';
    const options = [{ value: 'auto', label: 'Automatic', labelKey: 'server:choice_auto' },
      ...[...names].map(([key, name]) => ({ value: 'folder:' + key, label: name })),
      ...value === 'saved' ? [{ value, label: tr('Saved recording location outside this list') }] : []];
    choices.set(path, { id, names, value, field: { id: path, label, labelKey: 'server:setting_' + path,
      kind: 'select', required: true, options } });
  }
  return choices;
}

/** @param {string} path @param {unknown} value @param {unknown} previous @param {unknown} refreshed
 * @param {Record<string, unknown>} before @param {Record<string, unknown>} target */
export function selectRecordingFolder(path, value, previous, refreshed, before, target) {
  /** @type {RecordingChoice | undefined} */
  const offered = previous instanceof Map ? previous.get(path) : undefined;
  /** @type {RecordingChoice | undefined} */
  const latest = refreshed instanceof Map ? refreshed.get(path) : undefined;
  if (!offered && !latest) return false;
  if (!offered || !latest || offered.id !== latest.id || before[offered.id] !== target[offered.id]
    || before[path] !== target[path] || offered.value !== latest.value) throw Error('configuration-changed');
  if (value === 'saved' && offered.value === 'saved') return true;
  if (value !== 'auto') {
    if (typeof value !== 'string' || !value.startsWith('folder:') || !offered.names.has(value.slice(7))) throw Error('invalid-setting');
    const id = value.slice(7);
    if (offered.names.get(id) !== latest.names.get(id)) throw Error('configuration-changed');
    target[offered.id] = id;
  } else target[offered.id] = null;
  // Web submits only the chosen folder. A stale legacy path would override a clear.
  delete target[path];
  return true;
}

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
