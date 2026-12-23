// @ts-check

// Missing thresholds follow the server. Zero and an explicit value equal to
// today's server default are both real overrides that survive future edits.
const thresholds = [
  { key: 'MinResumePct', label: 'Minimum progress to resume (%)', fallback: 5, max: 100 },
  { key: 'MaxResumePct', label: 'Maximum progress to resume (%)', fallback: 90, max: 100 },
  { key: 'MinResumeDurationSeconds', label: 'Minimum duration to resume (seconds)', fallback: 300, max: 2147483647 },
];

/** @param {unknown} value @param {number} max @returns {value is number} */
function valid(value, max) {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= max;
}

/** @param {import('../media-browser-admin.mjs').AdminRequest} request
 * @returns {import('../media-browser-libraries.mjs').LibraryEditor} */
export function libraryEditor(request) {
  return async (tr, record) => {
    const config = await (await request('System/Configuration')).json();
    if (!config || typeof config !== 'object' || Array.isArray(config)
      || record.ExcludeFromSearch != null && typeof record.ExcludeFromSearch !== 'boolean') throw new Error('response');
    const search = 'options.ExcludeFromSearch';
    /** @type {import('../../plugin-sdk/src/index.ts').UiSchemaField[]} */
    const fields = [{ id: search, kind: 'switch', label: tr('Exclude this library from search') }];
    /** @type {Record<string, unknown>} */
    const values = { [search]: record.ExcludeFromSearch === true };
    /** @type {Record<string, number>} */
    const defaults = {};
    for (const { key, label, fallback, max } of thresholds) {
      const id = 'options.' + key, setting = record[key], inherited = config[key] ?? fallback;
      if (!valid(inherited, max) || setting != null && !valid(setting, max)) throw new Error('response');
      defaults[key] = inherited;
      fields.push({ id, label, labelKey: 'server:setting_' + key, kind: 'number', min: 0, max, step: 1,
        description: tr('Leave blank to use the server setting ({value}).', { value: tr.number(inherited) }) });
      values[id] = setting ?? '';
    }

    return { fields, values, merge(options, before, changes) {
      if (Object.hasOwn(changes, search)) {
        if (typeof changes[search] !== 'boolean') throw new Error('invalid-setting');
        if (before[search] !== values[search]) throw new Error('configuration-changed');
        options.ExcludeFromSearch = changes[search];
      }
      let edited = false;
      for (const { key, max } of thresholds) {
        const id = 'options.' + key;
        if (!Object.hasOwn(changes, id)) continue;
        if (before[id] !== values[id]) throw new Error('configuration-changed');
        const value = changes[id];
        if (value !== '' && !valid(value, max)) throw new Error('invalid-setting');
        options[key] = value === '' ? null : value;
        edited = true;
      }
      if (edited) {
        const start = options.MinResumePct ?? defaults.MinResumePct;
        const end = options.MaxResumePct ?? defaults.MaxResumePct;
        if (!valid(start, 100) || !valid(end, 100) || start > end) throw new Error('invalid-setting');
      }
    } };
  };
}
