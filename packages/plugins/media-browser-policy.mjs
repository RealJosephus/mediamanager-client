// @ts-check
import { fieldValueIssue, isRecordList } from '../plugin-sdk/src/ui-values.ts';

/** @typedef {import('./media-browser-admin.mjs').AdminField} Field */
/** @typedef {import('./media-browser-admin.mjs').Translate} Translate */
/** @typedef {{dayGroups?: boolean, unrated?: readonly string[], separateSubtitleGrants?: boolean, locale: string, hourCycle?: 'auto' | 'h12' | 'h23' }} PolicyOptions */
/** @typedef {{ DayOfWeek: string, StartHour: number, EndHour: number }} Schedule */

const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const groups = new Map([['Everyday', 'Every day'], ['Weekday', 'Weekdays'], ['Weekend', 'Weekends']]);
const content = new Map([
  ['Movie', 'Movies'], ['Trailer', 'Trailers'], ['Series', 'Shows'], ['Music', 'Music'], ['Book', 'Books'],
  ['LiveTvChannel', 'Live TV channels'], ['LiveTvProgram', 'Live TV programs'], ['ChannelContent', 'Channel content'],
  ['Other', 'Other media'], ['Game', 'Games'],
]);

/** @param {unknown} value @returns {value is number} */
function hour(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 24;
}

/** Keep all server wall times in their own time zone. The local device only
 * controls digit formatting and the hour cycle.
 * @param {PolicyOptions} preferences @param {Translate} tr */
function timeLabels(preferences, tr) {
  const { hourCycle } = preferences;
  const format = (seconds = false) => {
    try {
      return new Intl.DateTimeFormat(preferences.locale, {
        timeZone: 'UTC', hour: '2-digit', minute: '2-digit', ...(seconds && { second: '2-digit' }),
        ...((hourCycle === 'h12' || hourCycle === 'h23') && { hourCycle }),
      }).format;
    } catch { return (/** @type {number} */ time) => new Date(time).toISOString().slice(11, seconds ? 19 : 16); }
  };
  const minutes = format(), seconds = format(true);
  /** @param {number} value */
  function label(value) {
    if (value === 24) return tr('End of day (24:00)');
    const time = Math.round(value * 3600000);
    return (time % 60000 ? seconds : minutes)(time);
  }
  return label;
}

/** @param {unknown} value @returns {value is Schedule} */
function validSchedule(value) {
  const row = /** @type {Schedule | undefined} */ (value);
  return !!row && typeof row.DayOfWeek === 'string' && !!row.DayOfWeek.trim() && hour(row.StartHour) && hour(row.EndHour);
}

/** @param {string} id @param {unknown} value @param {string} label @param {Translate} tr @param {PolicyOptions} preferences
 * @returns {{field: Field, value: unknown} | undefined} */
export function policyInput(id, value, label, tr, preferences) {
  if (id === 'policy.EnableSubtitleManagement' || id === 'policy.EnableSubtitleDownloading' && preferences.separateSubtitleGrants) {
    if (typeof value !== 'boolean') throw Error('response');
    const permission = !preferences.separateSubtitleGrants ? tr('Allow subtitle uploads and downloads')
      : id === 'policy.EnableSubtitleDownloading' ? tr('Allow subtitle downloads') : tr('Allow subtitle deletion');
    return { field: { id, label: permission, kind: 'switch' }, value };
  }
  const field = { id, label, labelKey: 'server:setting_' + id.slice('policy.'.length) };
  const existing = value ?? [];
  if (id === 'policy.BlockedTags' || id === 'policy.AllowedTags') {
    if (!Array.isArray(existing) || !existing.every(item => typeof item === 'string')) throw Error('response');
    return { field: { ...field, kind: 'record-list', columns: [{ id: 'tag', label: tr('Tag'), required: true }] },
      value: existing.map(tag => ({ tag })) };
  }
  if (id === 'policy.BlockUnratedItems') {
    if (!Array.isArray(existing) || !existing.every(item => typeof item === 'string' && item.trim())) throw Error('response');
    const choices = new Set(preferences.unrated ?? Array.from(content.keys()).filter(key => key !== 'Game'));
    for (const key of existing) choices.add(key);
    const options = Array.from(choices, value => ({ value, label: content.has(value) ? tr(String(content.get(value))) : value }));
    return { field: { ...field, kind: 'multiselect', options }, value: [...new Set(existing)] };
  }
  if (id !== 'policy.AccessSchedules') return;
  if (!Array.isArray(existing) || !existing.every(validSchedule)) throw Error('response');
  const choices = new Set(preferences.dayGroups === false ? days : [...groups.keys(), ...days]);
  const times = new Set(Array.from({ length: 49 }, (_, i) => i / 2));
  for (const row of existing) {
    choices.add(row.DayOfWeek);
    times.add(row.StartHour);
    times.add(row.EndHour);
  }
  const time = timeLabels(preferences, tr);
  const dayOptions = Array.from(choices, value => ({ value,
    label: days.includes(value) ? tr(value) : groups.has(value) ? tr(String(groups.get(value))) : value }));
  const timeOptions = [...times].sort((a, b) => a - b).map(value => ({ value: String(value), label: time(value) }));
  // Offer a complete day as the initial range. Odd minute values already
  // stored on the server remain selectable without rounding the wire value.
  const ends = [...timeOptions.slice(-1), ...timeOptions.slice(1, -1)];
  return { field: { ...field, kind: 'record-list', recordKey: 'row',
    description: tr('Use server time. Leave the list empty for unrestricted access. Split overnight access into two days.'),
    columns: [
      { id: 'day', label: tr('Day of week'), required: true, options: dayOptions },
      { id: 'start', label: tr('Start time'), required: true, options: timeOptions.slice(0, -1) },
      { id: 'end', label: tr('End time'), required: true, options: ends },
    ] },
    value: existing.map(({ DayOfWeek, StartHour, EndHour }, index) => ({
      row: 'row.' + index, day: DayOfWeek, start: String(StartHour), end: String(EndHour),
    })) };
}

/** @param {Field} field @param {unknown} value @param {unknown} before */
export function policyRecords(field, value, before) {
  if (!isRecordList(value, field.columns, field.recordKey) || fieldValueIssue(field, value)) throw Error('invalid-setting');
  if (field.id === 'policy.BlockedTags' || field.id === 'policy.AllowedTags') {
    const tags = value.map(row => String(row.tag).trim());
    if (tags.some(tag => /[\r\n\0]/.test(tag))) throw Error('invalid-setting');
    return tags;
  }
  if (field.id !== 'policy.AccessSchedules') throw Error('forbidden');
  const previous = new Map((Array.isArray(before) ? before : []).map((entry, index) => ['row.' + index, entry]));
  return value.map(row => {
    const original = row.row && previous.get(row.row);
    const StartHour = Number(row.start), EndHour = Number(row.end);
    if (row.row && !original || !hour(StartHour) || !hour(EndHour) || EndHour <= StartHour) throw Error('invalid-setting');
    return { ...original, DayOfWeek: row.day, StartHour, EndHour };
  });
}

// Schedule row IDs are allocated again when the server replaces the policy.
// Compare whole day/time intervals, including duplicates, within this account.
/** @param {unknown} value @param {string} account */
export function scheduleIntervals(value, account) {
  if (!Array.isArray(value)) throw Error('configuration-unverified');
  return value.map(row => {
    const owner = row?.UserId;
    if (!validSchedule(row) || owner != null && (typeof owner !== 'string'
      || owner.replaceAll('-', '').toLowerCase() !== account.replaceAll('-', '').toLowerCase())) {
      throw Error('configuration-unverified');
    }
    return JSON.stringify([row.DayOfWeek, row.StartHour, row.EndHour]);
  }).sort();
}
