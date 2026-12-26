// @ts-check
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceAdminState} State */
/** @typedef {'user' | 'since' | 'full'} ActivityMode */

export const activityLevels = ['Trace', 'Debug', 'Information', 'Warning', 'Error', 'Critical', 'None'];
const textFilters = new Map([
  ['Username', 'Username'], ['Name', 'Event name'], ['Type', 'Event type'],
  ['ShortOverview', 'Short overview'], ['Overview', 'Overview'], ['ItemId', 'Item ID'],
]);
// ActivityLogSortBy deliberately uses a different spelling from the Overview filter.
const orderFields = new Map([
  ['DateCreated', 'Event date'], ['Username', 'Username'], ['LogSeverity', 'Severity'],
  ['Name', 'Event name'], ['Type', 'Event type'], ['ShortOverview', 'Short overview'], ['Overiew', 'Overview'],
]);

/** @param {string} value @param {boolean} end */
function instant(value, end) {
  const parts = /^(\d{4}-\d\d-\d\d)(?:T([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,7}))?)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d))?$/.exec(value);
  if (!parts || value.startsWith('0000-')) throw Error('invalid-setting');
  const [, day, hour, minute, second, digits, zone] = parts;
  const date = new Date(day + 'T00:00:00Z');
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== day) throw Error('invalid-setting');
  if (!hour) return day + (end ? 'T23:59:59.9999999Z' : 'T00:00:00.0000000Z');
  if (!zone || /^[+-]14:(?!00)/.test(zone)) throw Error('invalid-setting');
  const time = new Date(day + 'T' + hour + ':' + minute + ':' + (second ?? '00') + zone);
  if (!Number.isFinite(time.valueOf()) || time.getUTCFullYear() < 1 || time.getUTCFullYear() > 9999) throw Error('invalid-setting');
  return time.toISOString().slice(0, 19) + '.' + (digits ?? '').padEnd(7, '0') + 'Z';
}

/** @param {import('./media-browser-admin.mjs').Translate} tr @param {ActivityMode} mode
 * @param {State['values']} [input] */
export function activityFilters(tr, mode, input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw Error('invalid-setting');
  /** @type {Field[]} */
  const fields = [{ id: 'HasUserId', kind: 'select', label: tr('Activity source'), options: [
    { value: 'all', label: tr('All activity') }, { value: 'true', label: tr('User activity') },
    { value: 'false', label: tr('System activity') },
  ] }];
  const dates = mode === 'full' ? ['MinDate', 'MaxDate'] : mode === 'since' ? ['MinDate'] : [];
  for (const id of dates) fields.push({ id, kind: 'text', label: tr(id === 'MinDate' ? 'From (inclusive)' : 'Through (inclusive)'),
    description: tr('Use a UTC date (2026-01-31) or an instant with a time zone (2026-01-31T18:30+08:00).') });
  if (mode === 'full') {
    for (const [id, label] of textFilters) fields.push({ id, label: tr(label), kind: 'text' });
    fields.push({ id: 'Severity', kind: 'select', label: tr('Severity'), options: [
      { value: 'any', label: tr('Any severity') }, ...activityLevels.map(value => ({ value, label: tr(value) })),
    ] }, { id: 'Order', kind: 'record-list', label: tr('Sort priority'), columns: [
      { id: 'by', label: tr('Sort by'), required: true,
        options: [...orderFields].map(([value, name]) => ({ value, label: tr(name) })) },
      { id: 'direction', label: tr('Direction'), required: true,
        options: ['Descending', 'Ascending'].map(value => ({ value, label: tr(value) })) },
    ] });
  }
  if (Object.keys(input).some(id => !fields.some(field => field.id === id))) throw Error('invalid-setting');
  /** @type {Record<string, unknown>} */
  const values = {};
  const params = new URLSearchParams();
  for (const field of fields) {
    const id = field.id;
    const raw = Object.hasOwn(input, id) ? input[id] : field.options?.[0]?.value ?? (id === 'Order' ? [] : '');
    if (id === 'Order') {
      if (!Array.isArray(raw) || raw.length > orderFields.size) throw Error('invalid-setting');
      const by = new Set();
      for (const row of raw) {
        if (!row || typeof row !== 'object' || Array.isArray(row) || Object.keys(row).length !== 2 ||
          !orderFields.has(row.by) || by.has(row.by) || !['Ascending', 'Descending'].includes(row.direction)) throw Error('invalid-setting');
        by.add(row.by);
        params.append('SortBy', row.by);
        params.append('SortOrder', row.direction);
      }
      values[id] = raw.map(({ by, direction }) => ({ by, direction }));
      continue;
    }
    if (typeof raw !== 'string' || raw.length > 512 || /[\u0000-\u001f\u007f]/.test(raw)) throw Error('invalid-setting');
    let value = raw.trim();
    if (field.options && !field.options.some(option => option.value === value)) throw Error('invalid-setting');
    if (id === 'ItemId' && value) {
      if (!/^(?:[a-f0-9]{32}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i.test(value)) throw Error('invalid-setting');
      value = value.replace(/-/g, '').toLowerCase();
      if (/^0+$/.test(value)) throw Error('invalid-setting');
    }
    values[id] = value;
    if (!value || id === 'HasUserId' && value === 'all' || id === 'Severity' && value === 'any') continue;
    params.set(id, dates.includes(id) ? instant(value, id === 'MaxDate') : value);
  }
  const start = params.get('MinDate'), end = params.get('MaxDate');
  if (start && end && start > end) throw Error('invalid-setting');
  return { fields, values, params, query: { section: 'filters', results: 'activity',
    applyLabel: tr('Apply filters'), resetLabel: tr('Reset filters') } };
}
