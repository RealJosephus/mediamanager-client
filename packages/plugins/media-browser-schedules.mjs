// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';
import { readConfiguration, validInt64, writeTaskTriggers } from './media-browser-configuration.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{path(resource: string): string, revision(row: Snapshot): string,
 *   write(tag: string): import('./media-browser-admin.mjs').AdminRequest}} ExecutionReview */
/** @typedef {{ Type: string, DayOfWeek?: string, IntervalTicks?: string, TimeOfDayTicks?: string,
 *   MaxRuntimeTicks?: string, SystemEvent?: string }} Trigger */
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const frequency = new Map([
  ['DailyTrigger', 'Daily'], ['WeeklyTrigger', 'Weekly'], ['IntervalTrigger', 'Interval'],
  ['StartupTrigger', 'At startup'], ['SystemEventTrigger', 'On wake from sleep'],
]);
// Even at the Int64 limit whole seconds fit in a safe integer. Keep the
// remaining seven digits separate in both directions.
/** @param {string} ticks */
function clock(ticks) {
  if (!validInt64(ticks)) throw Error('response');
  const negative = ticks.startsWith('-');
  const digits = (negative ? ticks.slice(1) : ticks).padStart(8, '0');
  const seconds = Number(digits.slice(0, -7));
  const fraction = digits.slice(-7).replace(/0+$/, '');
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (fraction || seconds % 60) parts.push(seconds % 60);
  return (negative ? '-' : '') + parts.map(part => String(part).padStart(2, '0')).join(':') + (fraction ? '.' + fraction : '');
}

/** @param {unknown} value @param {'time'|'limit'|'interval'} kind */
function parseClock(value, kind) {
  const match = typeof value === 'string' && /^(-?)(\d{1,9}):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,7}))?)?$/.exec(value.trim());
  if (!match || (match[1] && kind !== 'limit')) throw Error('invalid-setting');
  const seconds = Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4] ?? 0);
  const digits = (String(seconds) + (match[5] ?? '').padEnd(7, '0')).replace(/^0+(?=\d)/, '');
  const ticks = (match[1] && digits !== '0' ? '-' : '') + digits;
  if (!validInt64(ticks) || kind === 'time' && seconds >= 86400 || kind === 'interval' && ticks === '0') throw Error('invalid-setting');
  return ticks;
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ postDeletes?: boolean, wakeTrigger?: boolean, reviewConfiguration?: import('./media-browser-admin.mjs').ReviewConfiguration,
 *   executionReview?: ExecutionReview }} options */
export function taskSchedule(tr, request, { postDeletes = false, wakeTrigger = false, reviewConfiguration, executionReview }) {
  const choices = Array.from(frequency, ([value, label]) => ({ value, label }))
    .filter(option => wakeTrigger || option.value !== 'SystemEventTrigger');

  let serial = 0;
  /** @type {Map<string, string>} */
  let identities = new Map();
  /** @param {string} page @param {Trigger[]} triggers @param {Record<string, unknown>} values */
  function controls(page, triggers, values) {
    /** @type {Record<string, string>} */
    const actionDraftKeys = {};
    const current = new Map(), duplicates = new Set(), seen = new Set();
    const records = [...triggers, undefined].map(row => {
      const key = JSON.stringify([page, row]);
      if (seen.has(key)) duplicates.add(key);
      seen.add(key);
      return { row, key };
    });
    /** @type {Section[]} */
    const sections = records.map(({ row, key }, i) => {
      const index = row ? String(i) : 'new';
      const prefix = 'trigger:' + index + ':';
      const type = row?.Type ?? 'DailyTrigger';
      const kind = prefix + 'type';
      const title = row ? tr.number(i + 1) + ' · ' + (frequency.has(type) ? tr(frequency.get(type) ?? '') : type) : tr('Add trigger');
      /** @type {Field[]} */
      const fields = [];
      if (choices.some(option => option.value === type) && (type !== 'SystemEventTrigger' || row?.SystemEvent === 'WakeFromSleep')) {
        values[kind] = type;
        values[prefix + 'time'] = clock(row?.TimeOfDayTicks ?? '108000000000');
        values[prefix + 'weekday'] = row?.DayOfWeek ?? 'Monday';
        values[prefix + 'interval'] = clock(row?.IntervalTicks ?? '864000000000');
        values[prefix + 'limit'] = row?.MaxRuntimeTicks != null ? clock(row.MaxRuntimeTicks) : '';
        fields.push({ id: kind, kind: 'select', label: tr('Frequency'), options: choices.map(({ value, label }) => ({ value, label: tr(label) })), required: true },
          { id: prefix + 'weekday', kind: 'select', label: tr('Day of week'), required: true,
            options: weekdays.map(value => ({ value, label: tr(value) })), visibleWhen: { fieldId: kind, equals: 'WeeklyTrigger' } },
          { id: prefix + 'time', kind: 'text', label: tr('Server time (HH:MM)'), required: true, conditions: choices
            .filter(option => option.value !== 'DailyTrigger' && option.value !== 'WeeklyTrigger')
            .map(option => ({ effect: 'visible', fieldId: kind, operator: 'notEqual', value: option.value })) },
          { id: prefix + 'interval', kind: 'text', label: tr('Interval (hours:minutes)'), required: true,
            visibleWhen: { fieldId: kind, equals: 'IntervalTrigger' } },
          { id: prefix + 'limit', kind: 'text', label: tr('Time limit (hours:minutes, blank for unlimited)') },
          action('setTrigger:' + index, row ? tr('Save trigger') : tr('Add trigger'), row ? tr('Replace this scheduled trigger?') : tr('Add this trigger to the schedule?')));
        // Triggers have no wire IDs. A duplicate cannot be identified across
        // refreshes, even if its array position did not change.
        const identity = (!duplicates.has(key) && identities.get(key)) || 'trigger-' + ++serial;
        if (!duplicates.has(key)) current.set(key, identity);
        for (const field of fields) if (field.kind !== 'danger-action') {
          actionDraftKeys[field.id] = identity + ':' + field.id.slice(prefix.length);
        }
      } else {
        values[prefix + 'details'] = JSON.stringify(row, null, 2);
        fields.push({ id: prefix + 'details', kind: 'status-card', label: tr('Trigger details') });
      }
      if (row) fields.push(action('removeTrigger:' + index, tr('Remove trigger'), tr('Remove this scheduled trigger?')));
      return { id: 'trigger:' + index, title, fields };
    });
    identities = current;
    return { sections, actionDraftKeys };
  }

  /** @param {Snapshot} inputs @param {string} index @param {Trigger} [previous] @returns {Trigger} */
  function trigger(inputs, index, previous) {
    const prefix = 'trigger:' + index + ':';
    const Type = inputs[prefix + 'type'];
    if (typeof Type !== 'string' || !choices.some(option => option.value === Type)) throw Error('invalid-setting');
    const next = { ...previous, Type };
    delete next.IntervalTicks;
    delete next.DayOfWeek;
    delete next.TimeOfDayTicks;
    delete next.SystemEvent;
    delete next.MaxRuntimeTicks;
    if (Type === 'DailyTrigger' || Type === 'WeeklyTrigger') next.TimeOfDayTicks = parseClock(inputs[prefix + 'time'], 'time');
    if (Type === 'WeeklyTrigger') {
      const day = inputs[prefix + 'weekday'];
      if (typeof day !== 'string' || !weekdays.includes(day)) throw Error('invalid-setting');
      next.DayOfWeek = day;
    }
    if (Type === 'IntervalTrigger') next.IntervalTicks = parseClock(inputs[prefix + 'interval'], 'interval');
    if (Type === 'SystemEventTrigger') next.SystemEvent = 'WakeFromSleep';
    const limit = inputs[prefix + 'limit'];
    if (limit != null && limit !== '') next.MaxRuntimeTicks = parseClock(limit, 'limit');
    return next;
  }

  /** @param {string} id */
  async function read(id) {
    if (!adminGuid.test(id)) throw Error('forbidden');
    const resource = 'ScheduledTasks/' + id;
    const path = executionReview?.path(resource) ?? resource;
    const task = await readConfiguration(path, await request(path, { cache: 'no-store' }));
    if (!Array.isArray(task?.Triggers) || task.Id && task.Id !== id) throw Error('response');
    executionReview?.revision(task);
    return task;
  }

  /** @param {string} actionId @param {Snapshot} inputs @param {Snapshot} baseline @param {() => void} consume
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(actionId, inputs, baseline, consume) {
    const id = typeof baseline.page === 'string' && baseline.page.startsWith('task:') && baseline.page.slice(5);
    const record = /** @type {{ Key?: string, Name?: string, Triggers?: Trigger[], State?: string, LastExecutionResult?: unknown }} */ (baseline.record);
    if (!id || !adminGuid.test(id) || !Array.isArray(record?.Triggers)) throw Error('forbidden');
    const path = 'ScheduledTasks/' + id;
    const match = /^(setTrigger|removeTrigger):(new|\d+)$/.exec(actionId);
    const review = match ? await reviewConfiguration?.(path) : undefined;
    const latest = review ? review.document : await read(id);
    if (!latest || latest.Id && latest.Id !== id || latest.Key !== record.Key || latest.Name !== record.Name) throw Error('configuration-changed');
    if (actionId === 'startTask:' + id || actionId === 'stopTask:' + id) {
      const start = record.State === 'Idle';
      if (start ? actionId !== 'startTask:' + id : record.State !== 'Running' || actionId !== 'stopTask:' + id) throw Error('forbidden');
      if (latest.State !== record.State || JSON.stringify(latest.LastExecutionResult) !== JSON.stringify(record.LastExecutionResult))
        throw Error('configuration-changed');
      let write = request;
      if (executionReview) {
        const tag = executionReview.revision(record);
        if (tag !== executionReview.revision(latest)) throw Error('configuration-changed');
        write = executionReview.write(tag);
      }
      consume();
      await write('ScheduledTasks/Running/' + id + (!start && postDeletes ? '/Delete' : ''), { method: start || postDeletes ? 'POST' : 'DELETE' });
      return { outcome: 'completed', messageCode: start ? 'task.start' : 'task.stop',
        message: start ? 'Task start requested.' : 'Task cancellation requested.' };
    }
    if (!match) throw Error('forbidden');
    if (JSON.stringify(latest.Triggers) !== JSON.stringify(record.Triggers)) throw Error('configuration-changed');
    const rows = [...record.Triggers];
    const index = match[2] ?? '';
    const remove = match[1] === 'removeTrigger';
    if (index === 'new') {
      if (remove) throw Error('forbidden');
      rows.push(trigger(inputs, index));
    } else {
      const position = Number(index);
      if (!rows[position]) throw Error('forbidden');
      if (remove) rows.splice(position, 1);
      else rows[position] = trigger(inputs, index, rows[position]);
    }
    if (reviewConfiguration && !review?.write) throw Error('response');
    const body = writeTaskTriggers(rows);
    consume();
    await (review?.write ?? request)(path + '/Triggers', { method: 'POST', body });
    return { outcome: 'completed', message: remove ? tr('Trigger removed.') : tr('Trigger saved.') };
  }

  return { controls, act, read };
}
