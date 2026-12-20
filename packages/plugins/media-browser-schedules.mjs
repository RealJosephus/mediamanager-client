// @ts-check
import { action, adminGuid } from './media-browser-controls.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaField} Field */
/** @typedef {import('../plugin-sdk/src/index.ts').UiSchemaSection} Section */
/** @typedef {Readonly<Record<string, unknown>>} Snapshot */
/** @typedef {{ Type: string, DayOfWeek?: string, IntervalTicks?: number, TimeOfDayTicks?: number,
 *   MaxRuntimeTicks?: number, SystemEvent?: string }} Trigger */
const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const frequency = new Map([
  ['DailyTrigger', 'Daily'], ['WeeklyTrigger', 'Weekly'], ['IntervalTrigger', 'Interval'],
  ['StartupTrigger', 'At startup'], ['SystemEventTrigger', 'On wake from sleep'],
]);
const second = 10_000_000;

/** @param {number} ticks */
function clock(ticks) {
  if (!Number.isSafeInteger(ticks) || ticks < 0) throw Error('response');
  const seconds = Math.floor(ticks / second);
  const fraction = String(ticks % second).padStart(7, '0').replace(/0+$/, '');
  const parts = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60];
  if (fraction || seconds % 60) parts.push(seconds % 60);
  return parts.map(part => String(part).padStart(2, '0')).join(':') + (fraction ? '.' + fraction : '');
}

/** @param {unknown} value @param {boolean} [time] */
function parseClock(value, time = false) {
  const match = typeof value === 'string' && /^(\d{1,6}):([0-5]\d)(?::([0-5]\d)(?:\.(\d{1,7}))?)?$/.exec(value.trim());
  if (!match) throw Error('invalid-setting');
  const ticks = (Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3] ?? 0)) * second
    + Number((match[4] ?? '').padEnd(7, '0'));
  if (!Number.isSafeInteger(ticks) || (time ? ticks >= 86400 * second : !ticks)) throw Error('invalid-setting');
  return ticks;
}

/** @param {import('./media-browser-admin.mjs').Translate} tr
 * @param {import('./media-browser-admin.mjs').AdminRequest} request
 * @param {{ postDeletes?: boolean, wakeTrigger?: boolean }} options */
export function taskSchedule(tr, request, { postDeletes = false, wakeTrigger = false }) {
  const choices = Array.from(frequency, ([value, label]) => ({ value, label }))
    .filter(option => wakeTrigger || option.value !== 'SystemEventTrigger');

  /** @param {Trigger[]} triggers @param {Record<string, unknown>} values @returns {Section[]} */
  function controls(triggers, values) {
    return [...triggers, undefined].map((row, i) => {
      const index = row ? String(i) : 'new';
      const prefix = 'trigger:' + index + ':';
      const type = row?.Type ?? 'DailyTrigger';
      const kind = prefix + 'type';
      const title = row ? tr.number(i + 1) + ' · ' + (frequency.has(type) ? tr(frequency.get(type) ?? '') : type) : tr('Add trigger');
      /** @type {Field[]} */
      const fields = [];
      if (choices.some(option => option.value === type) && (type !== 'SystemEventTrigger' || row?.SystemEvent === 'WakeFromSleep')) {
        values[kind] = type;
        values[prefix + 'time'] = clock(row?.TimeOfDayTicks ?? 3 * 3600 * second);
        values[prefix + 'weekday'] = row?.DayOfWeek ?? 'Monday';
        values[prefix + 'interval'] = clock(row?.IntervalTicks ?? 24 * 3600 * second);
        values[prefix + 'limit'] = row?.MaxRuntimeTicks ? clock(row.MaxRuntimeTicks) : '';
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
      } else {
        values[prefix + 'details'] = JSON.stringify(row, null, 2);
        fields.push({ id: prefix + 'details', kind: 'status-card', label: tr('Trigger details') });
      }
      if (row) fields.push(action('removeTrigger:' + index, tr('Remove trigger'), tr('Remove this scheduled trigger?')));
      return { id: 'trigger:' + index, title, fields };
    });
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
    if (Type === 'DailyTrigger' || Type === 'WeeklyTrigger') next.TimeOfDayTicks = parseClock(inputs[prefix + 'time'], true);
    if (Type === 'WeeklyTrigger') {
      const day = inputs[prefix + 'weekday'];
      if (typeof day !== 'string' || !weekdays.includes(day)) throw Error('invalid-setting');
      next.DayOfWeek = day;
    }
    if (Type === 'IntervalTrigger') next.IntervalTicks = parseClock(inputs[prefix + 'interval']);
    if (Type === 'SystemEventTrigger') next.SystemEvent = 'WakeFromSleep';
    const limit = inputs[prefix + 'limit'];
    if (limit != null && limit !== '') next.MaxRuntimeTicks = parseClock(limit);
    return next;
  }

  /** @param {string} actionId @param {Snapshot} inputs @param {Snapshot} baseline
   * @returns {Promise<import('../plugin-sdk/src/index.ts').SourceAdminActionResult>} */
  async function act(actionId, inputs, baseline) {
    const id = typeof baseline.page === 'string' && baseline.page.startsWith('task:') && baseline.page.slice(5);
    const record = /** @type {{ Key?: string, Name?: string, Triggers?: Trigger[], State?: string }} */ (baseline.record);
    if (!id || !adminGuid.test(id) || !Array.isArray(record?.Triggers)) throw Error('forbidden');
    const path = 'ScheduledTasks/' + id;
    const latest = await (await request(path)).json();
    if (!latest || latest.Id && latest.Id !== id || latest.Key !== record.Key || latest.Name !== record.Name) throw Error('configuration-changed');
    if (actionId === 'startTask:' + id || actionId === 'stopTask:' + id) {
      const start = record.State === 'Idle';
      if (start ? actionId !== 'startTask:' + id : record.State !== 'Running' || actionId !== 'stopTask:' + id) throw Error('forbidden');
      if (latest.State !== record.State) throw Error('configuration-changed');
      await request('ScheduledTasks/Running/' + id + (!start && postDeletes ? '/Delete' : ''), { method: start || postDeletes ? 'POST' : 'DELETE' });
      return { outcome: 'completed', messageCode: start ? 'task.start' : 'task.stop',
        message: start ? 'Task start requested.' : 'Task cancellation requested.' };
    }
    const match = /^(setTrigger|removeTrigger):(new|\d+)$/.exec(actionId);
    if (!match) throw Error('forbidden');
    if (JSON.stringify(latest.Triggers) !== JSON.stringify(record.Triggers)) throw Error('configuration-changed');
    const rows = [...record.Triggers];
    // Never round a 64-bit duration on an unrelated trigger when replacing the whole list.
    if (rows.some(row => [row.IntervalTicks, row.TimeOfDayTicks, row.MaxRuntimeTicks]
      .some(value => value != null && !Number.isSafeInteger(value)))) throw Error('invalid-setting');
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
    await request(path + '/Triggers', { method: 'POST', body: JSON.stringify(rows) });
    return { outcome: 'completed', message: remove ? tr('Trigger removed.') : tr('Trigger saved.') };
  }

  return { controls, act };
}
