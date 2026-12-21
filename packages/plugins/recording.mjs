// @ts-check
import { strongETag } from './media-browser-configuration.mjs';

/** @param {unknown} value */
function seconds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new Error('response');
  return value;
}

export const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingTimer} Timer */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingEdit} Edit */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSession} Session */

/** @param {readonly string[]} days */
const dayKey = days => weekdays.filter(day => days.includes(day)).join(',');

/** @param {Timer} prior @param {Timer} fresh */
function assertTarget(prior, fresh) {
  if ((/** @type {const} */ (['id', 'series', 'channelId', 'programId', 'startIso', 'endIso']))
    .some(field => fresh[field] !== prior[field])) throw new Error('timer-changed');
}

/** @param {unknown} reason @returns {never} */
function recorderFailure(reason) {
  const status = /** @type {{status?: number}} */ (reason)?.status;
  if (status === 412 || status === 404) throw new Error('timer-changed');
  throw reason;
}

/**
 * The HTTP writers replace the whole record. Start from the fresh DTO and apply only
 * changes the user made, including on retries after a lost response. Keep unrelated
 * edits and opaque provider fields. A reassigned timer is never a valid write target.
 * @param {Record<string, any>} row @param {Timer} fresh @param {Edit} edit
 */
function mergeEdit(row, fresh, edit) {
  const prior = edit.expected;
  if (prior) assertTarget(prior, fresh);
  /** @param {keyof Edit & keyof Timer} field */
  function changed(field) {
    const next = edit[field];
    if (next === undefined || prior && prior[field] === next) return false;
    if (prior && fresh[field] !== prior[field] && fresh[field] !== next) throw new Error('timer-changed');
    return fresh[field] !== next;
  }
  for (const [field, key] of /** @type {const} */ ([
    ['prePaddingSeconds', 'PrePaddingSeconds'], ['postPaddingSeconds', 'PostPaddingSeconds'],
  ])) {
    const value = seconds(edit[field]);
    if (changed(field)) {
      // Existing out-of-range values may be retained, never copied or restored.
      if (value < (fresh.minimumPaddingSeconds ?? 0)) throw new Error('response');
      row[key] = value;
    }
  }
  if (edit.keepUpTo !== undefined && changed('keepUpTo')) {
    if (fresh.keepUpTo === undefined || seconds(edit.keepUpTo) < 0) throw new Error('response');
    row.KeepUpTo = edit.keepUpTo;
  }
  for (const [field, key] of /** @type {const} */ ([
    ['recordAnyTime', 'RecordAnyTime'], ['recordAnyChannel', 'RecordAnyChannel'],
    ['recordNewOnly', 'RecordNewOnly'], ['skipEpisodesInLibrary', 'SkipEpisodesInLibrary'],
  ])) {
    if (!changed(field)) continue;
    if (!fresh.series || typeof fresh[field] !== 'boolean' || typeof edit[field] !== 'boolean') throw new Error('response');
    row[key] = edit[field];
  }
  if (edit.days !== undefined) {
    if (!Array.isArray(edit.days) || !edit.days.length || new Set(edit.days).size !== edit.days.length
      || !edit.days.every(day => weekdays.includes(day))) throw new Error('response');
    const next = dayKey(edit.days), previous = prior?.days && dayKey(prior.days);
    if (previous !== next) {
      const current = fresh.days && dayKey(fresh.days);
      if (prior && (!fresh.editableDays || current !== previous && current !== next)) throw new Error('timer-changed');
      if (!fresh.editableDays) throw new Error('response');
      if (current !== next) row.Days = weekdays.filter(day => edit.days?.includes(day));
    }
  }
}

/**
 * @param {{
 *   request(path: string, init?: RequestInit): Promise<Response>,
 *   timerPath(series: boolean): string, identifier(value: unknown): string, instant(value: unknown): string,
 *   minimumPaddingSeconds: number, weekdayFilter: boolean, channelList: boolean, conditional: boolean,
 *   remove(path: string, headers?: Record<string, string>): Promise<Response>
 * }} options
 */
export function recorderTimers({ request, timerPath, identifier, instant, minimumPaddingSeconds, weekdayFilter, channelList, conditional, remove }) {
  /** @param {Record<string, any>} row @param {boolean} series @returns {Timer} */
  function describe(row, series) {
    const days = series && Array.isArray(row.Days)
      ? row.Days.filter(/** @param {string} day */ day => weekdays.includes(day)) : undefined;
    const channelId = row.ChannelId && !/^0{32}$/.test(row.ChannelId) ? identifier(row.ChannelId) : undefined;
    return {
      id: identifier(row.Id), series, title: String(row.Name ?? row.ProgramInfo?.Name ?? row.ChannelName ?? row.Id),
      programId: row.ProgramId ?? undefined, channelId, channelName: row.ChannelName ?? undefined,
      startIso: row.StartDate ? instant(row.StartDate) : undefined, endIso: row.EndDate ? instant(row.EndDate) : undefined,
      status: row.Status ?? undefined, days,
      editableDays: weekdayFilter && days !== undefined && days.length === row.Days.length && new Set(days).size === days.length,
      recordAnyTime: series && typeof row.RecordAnyTime === 'boolean' ? row.RecordAnyTime : undefined,
      // A vector of selected stations cannot be represented by an any/single switch.
      recordAnyChannel: series && !channelList && channelId && typeof row.RecordAnyChannel === 'boolean' ? row.RecordAnyChannel : undefined,
      recordNewOnly: series && typeof row.RecordNewOnly === 'boolean' ? row.RecordNewOnly : undefined,
      skipEpisodesInLibrary: series && typeof row.SkipEpisodesInLibrary === 'boolean' ? row.SkipEpisodesInLibrary : undefined,
      minimumPaddingSeconds, prePaddingSeconds: seconds(row.PrePaddingSeconds ?? 0), postPaddingSeconds: seconds(row.PostPaddingSeconds ?? 0),
      keepUpTo: series && Number.isInteger(row.KeepUpTo) && row.KeepUpTo >= 0 && row.KeepUpTo <= 2147483647 ? row.KeepUpTo : undefined,
    };
  }
  /** @type {NonNullable<Session['listRecordingTimers']>} */
  const listRecordingTimers = async () => {
    const groups = await Promise.all([false, true].map(async series => {
      const page = await (await request(timerPath(series))).json();
      if (!Array.isArray(page?.Items)) throw new Error('response');
      return page.Items.map(/** @param {Record<string, any>} row */ row => describe(row, series));
    }));
    return groups.flat();
  };
  /** @param {string} path @param {string} id @param {boolean} series */
  async function reread(path, id, series) {
    const response = await request(path).catch(recorderFailure);
    const current = await response.json();
    if (!current) throw new Error('timer-changed');
    if (current.Id !== id) throw new Error('response');
    const headers = conditional ? { 'If-Match': strongETag(response) } : undefined;
    return { current, headers, fresh: describe(current, series) };
  }
  /** @type {NonNullable<Session['editRecordingTimer']>} */
  const editRecordingTimer = async (id, series, edit) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const { current, headers, fresh } = await reread(path, id, series);
    mergeEdit(current, fresh, edit);
    await request(path, { method: 'POST', headers, body: JSON.stringify(current) }).catch(recorderFailure);
  };
  /** @type {NonNullable<Session['cancelRecordingTimer']>} */
  const cancelRecordingTimer = async (id, series, expected) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const state = expected || conditional ? await reread(path, id, series) : undefined;
    if (state && expected) {
      const { fresh } = state;
      assertTarget(expected, fresh);
      if ((/** @type {const} */ (['title', 'status', 'prePaddingSeconds', 'postPaddingSeconds', 'keepUpTo',
        'recordAnyTime', 'recordAnyChannel', 'recordNewOnly', 'skipEpisodesInLibrary']))
        .some(field => expected[field] !== fresh[field]) || dayKey(expected.days ?? []) !== dayKey(fresh.days ?? [])) {
        throw new Error('timer-changed');
      }
    }
    await remove(path, state?.headers).catch(recorderFailure);
  };
  return { listRecordingTimers, editRecordingTimer, cancelRecordingTimer };
}

/**
 * @param {Record<string, any>} row @param {boolean} explicitNewFlag
 * @returns {Pick<import('../plugin-sdk/src/index.ts').SourceEpgProgram, 'category' | 'indicators' | 'recording'>}
 */
export function programBadges(row, explicitNewFlag) {
  return {
    category: row.IsKids ? 'kids' : row.IsSports ? 'sports' : row.IsNews ? 'news' : row.IsMovie ? 'movie' : row.IsSeries ? 'series' : undefined,
    indicators: {
      live: row.IsLive === true, premiere: row.IsPremiere === true,
      new: explicitNewFlag ? row.IsNew === true : row.IsSeries === true && !row.IsRepeat,
      repeat: row.IsRepeat === true && (explicitNewFlag || row.IsSeries === true),
    },
    recording: row.TimerStatus === 'InProgress' || row.IsRecording === true,
  };
}
/**
 * IsInProgress=false may still contain active items. Fetch the recorder's own set of
 * incomplete items, keeping the server's offset independent of the deduplicated list.
 * @param {(path: string, query: URLSearchParams) => Promise<{ Items: Record<string, any>[], TotalRecordCount?: number }>} read
 * @param {string} userId @param {(value: string) => string} identifier
 * @returns {NonNullable<import('../plugin-sdk/src/index.ts').SourceSession['listRecordings']>}
 */
export function recordingList(read, userId, identifier) {
  return async (offset = 0, limit = 30) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1) throw new Error('response');
    const base = { UserId: userId, Fields: 'Overview,DateCreated', EnableUserData: 'true', EnableImages: 'false' };
    const [active, all] = await Promise.all([
      read('LiveTv/Recordings', new URLSearchParams({ ...base, IsInProgress: 'true' })),
      read('LiveTv/Recordings', new URLSearchParams({ ...base, StartIndex: String(offset), Limit: String(limit + 1) })),
    ]);
    const activeIds = new Set(active.Items.map(row => identifier(row.Id)));
    /** @param {Record<string, any>} row */
    function entry(row) {
      const id = identifier(row.Id);
      if (typeof row.Name !== 'string') throw new Error('response');
      const duration = Number.isFinite(row.RunTimeTicks) ? Math.max(0, row.RunTimeTicks / 10000000) : 0;
      const resume = row.UserData?.PlaybackPositionTicks;
      return {
        id, title: row.Name, duration, overview: typeof row.Overview === 'string' ? row.Overview : '',
        position: Number.isFinite(resume) && resume > 0 ? resume / 10000000 : 0,
        recordedAt: Number.isFinite(Date.parse(row.DateCreated)) ? row.DateCreated : undefined,
        channelName: typeof row.ChannelName === 'string' ? row.ChannelName : undefined,
        canPlay: row.PlayAccess !== 'None' && !row.IsFolder && (row.MediaType === 'Video'
          || ['Movie', 'Episode', 'Video', 'Recording', 'LiveTvRecording'].includes(row.Type)),
        inProgress: activeIds.has(id),
      };
    }
    const archived = all.Items.slice(0, limit).filter(row => !activeIds.has(row.Id)).map(entry);
    return { entries: offset === 0 ? [...active.Items.map(entry), ...archived] : archived,
      next: all.Items.length > limit || all.Items.length === limit && (all.TotalRecordCount ?? 0) > offset + limit ? offset + limit : null };
  };
}
