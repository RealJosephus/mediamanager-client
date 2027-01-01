// @ts-check
import { strongETag } from './media-browser-configuration.mjs';
import { independentSource } from './video-metadata.mjs';
import { checkOffset, guideSignal } from './library-guide-pages.mjs';

/**
 * An active recording can have both its ordinary library file and a stream
 * that follows the writer. Never open a second tuner or use an encoder URL
 * as a client address. Let the usual playback negotiation choose a route.
 * @template {Record<string, any>} T
 * @param {readonly T[]} sources
 * @param {string | undefined} pinned
 */
export function recordingPlaybackSources(sources, pinned) {
  const eligible = sources.filter(source => typeof source?.Id === 'string' && source.Id.trim() && independentSource(source));
  if (pinned !== undefined) return eligible;
  const live = eligible.filter(source => source.IsInfiniteStream === true);
  // A capture can finish between browsing and playback. Only fall back to
  // a library file when there is no growing stream left to choose between.
  return live.length > 1 ? [] : live.length ? live : eligible;
}

/** @param {unknown} value */
function seconds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new Error('response');
  return value;
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** @param {unknown} value @param {(value: string) => string} identifier */
export function timerLink(value, identifier) {
  if (value == null || value === '' || value === '00000000000000000000000000000000'
    || value === '00000000-0000-0000-0000-000000000000') return undefined;
  if (typeof value !== 'string') throw new Error('response');
  return identifier(value);
}

// The recording detail route can resolve *any* library item, including
// the guide program carrying the very same timer, status and dates.
/** @param {Record<string, any>} row */
function isCapture(row) {
  return !row.IsFolder && row.Status === 'InProgress' &&
    (row.Type === 'Recording' || row.Type === 'LiveTvRecording'
      || row.IsRecording === true && ['Video', 'Episode', 'Movie'].includes(row.Type));
}

/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingTimer} Timer */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingDefaults} Defaults */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingScheduleRequest} Schedule */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceRecordingEdit} Edit */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceSession} Session */

/** @param {readonly string[]} days */
const dayKey = days => weekdays.filter(day => days.includes(day)).join(',');

/** @param {Timer} prior @param {Timer} fresh */
function assertTarget(prior, fresh) {
  if ((/** @type {const} */ (['id', 'series', 'channelId', 'programId', 'startIso', 'endIso']))
    .some(field => fresh[field] !== prior[field])) throw new Error('timer-changed');
}

/** @param {Defaults} prior @param {Defaults} fresh */
function sameSettings(prior, fresh) {
  return (/** @type {const} */ (['series', 'prePaddingSeconds', 'postPaddingSeconds', 'keepUpTo', 'minimumPaddingSeconds',
    'editableDays', 'recordAnyTime', 'recordAnyChannel', 'recordNewOnly', 'skipEpisodesInLibrary']))
    .every(field => fresh[field] === prior[field]) && dayKey(prior.days ?? []) === dayKey(fresh.days ?? []);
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
 * @param {Record<string, any>} row @param {Defaults} fresh @param {Edit} edit
 */
function mergeEdit(row, fresh, edit) {
  const prior = edit.expected;
  /** @param {keyof Edit & keyof Defaults} field */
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
      // A caller cannot edit a read-only field. Losing a capability that
      // the original editor actually offered is a stale draft instead.
      if (prior && !prior.editableDays) throw new Error('response');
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
 *   minimumPaddingSeconds: number, seriesTimeBasis: NonNullable<Session['seriesTimeBasis']>, channelList: boolean, conditional: boolean,
 *   remove(path: string, headers?: Record<string, string>, signal?: AbortSignal): Promise<Response>
 * }} options
 */
export function recorderTimers({ request, timerPath, identifier, instant, minimumPaddingSeconds, seriesTimeBasis, channelList, conditional, remove }) {
  const weekdayFilter = seriesTimeBasis === 'utc';
  /** @param {Record<string, any>} row @param {boolean} series @returns {Defaults} */
  function settings(row, series) {
    // Preserve stored but unenforced days on the wire without promising a weekday filter.
    const days = series && seriesTimeBasis !== 'utc-time' && Array.isArray(row.Days)
      ? row.Days.filter(/** @param {string} day */ day => weekdays.includes(day)) : undefined;
    const channelId = row.ChannelId && !/^0{32}$/.test(row.ChannelId) ? identifier(row.ChannelId) : undefined;
    return {
      series, days,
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
  /** @param {Record<string, any>} row @param {boolean} series @returns {Timer} */
  function describe(row, series) {
    return {
      ...settings(row, series), id: identifier(row.Id), title: String(row.Name ?? row.ProgramInfo?.Name ?? row.ChannelName ?? row.Id),
      programId: row.ProgramId ?? undefined, channelId: row.ChannelId ? identifier(row.ChannelId) : undefined,
      channelName: row.ChannelName ?? undefined, status: row.Status ?? undefined,
      ...(!series && row.Status === 'InProgress' && { canEdit: false }),
      startIso: row.StartDate ? instant(row.StartDate) : undefined, endIso: row.EndDate ? instant(row.EndDate) : undefined,
    };
  }
  /** @param {AbortSignal} [signal] */
  function bounded(signal) {
    if (signal?.aborted) throw new Error('forbidden');
    return signal && AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  }
  /** @param {Schedule} input @param {AbortSignal} [signal] */
  async function template({ programId, channelId, series, recordAnyTime, startIso, endIso }, signal) {
    const response = await request('LiveTv/Timers/Defaults?' + new URLSearchParams({ ProgramId: identifier(programId) }),
      { signal: bounded(signal) });
    const defaults = await response.json();
    if (defaults?.ProgramId !== programId || defaults.ChannelId !== identifier(channelId)) throw new Error('response');
    const start = instant(defaults.StartDate), end = instant(defaults.EndDate);
    if (end <= start) throw new Error('response');
    if (startIso && start !== instant(startIso) || endIso && end !== instant(endIso)) throw new Error('broadcast-changed');
    // Retain original guide precision, provider identities and every opaque policy field.
    const body = { ...defaults, Type: series ? 'SeriesTimer' : 'Timer' };
    if (series) {
      body.RecordAnyTime = recordAnyTime;
      body.RecordAnyChannel = false;
      if (channelList) body.ChannelIds = [channelId];
      body.Days = weekdayFilter && !recordAnyTime ? [weekdays[new Date(start).getUTCDay()]] : weekdays;
    }
    return { body, values: settings(body, series) };
  }
  /** @type {NonNullable<Session['recordingDefaults']>} */
  const recordingDefaults = async (input, signal) => (await template(input, signal)).values;
  /** @type {NonNullable<Session['scheduleRecording']>} */
  const scheduleRecording = async (input, signal) => {
    const { body, values } = await template(input, signal);
    if (input.options) {
      if (!sameSettings(input.options.defaults, values)) throw new Error('broadcast-changed');
      mergeEdit(body, values, { ...input.options.changes, expected: undefined });
    }
    await request(timerPath(input.series), { method: 'POST', body: JSON.stringify(body), signal: bounded(signal) });
    // Creation may return 204. Timer identities come from a subsequent guide or timer list.
    return { utcWindowNotice: seriesTimeBasis !== 'server' && input.series && !body.RecordAnyTime };
  };
  /** @type {NonNullable<Session['listRecordingTimers']>} */
  const listRecordingTimers = async owner => {
    const group = new AbortController();
    const signal = owner ? AbortSignal.any([owner, group.signal]) : group.signal;
    const groups = await Promise.all([false, true].map(async series => {
      const page = await (await request(timerPath(series), { signal: guideSignal(signal) })).json();
      if (!Array.isArray(page?.Items)) throw new Error('response');
      return page.Items.map(/** @param {Record<string, any>} row */ row => describe(row, series));
    })).catch(reason => {
      group.abort();
      throw reason;
    });
    return groups.flat();
  };
  /** @param {string} path @param {string} id @param {boolean} series @param {AbortSignal} [signal] */
  async function reread(path, id, series, signal) {
    const response = await request(path, { signal: bounded(signal) }).catch(recorderFailure);
    const current = await response.json();
    if (!current) throw new Error('timer-changed');
    if (current.Id !== id) throw new Error('response');
    const headers = conditional ? { 'If-Match': strongETag(response) } : undefined;
    return { current, headers, fresh: describe(current, series) };
  }
  /** @param {Timer} timer @param {string} recordingId @param {AbortSignal} [signal] */
  async function checkCapture(timer, recordingId, signal) {
    if (timer.series || timer.status !== 'InProgress') throw new Error('timer-changed');
    const path = 'LiveTv/Recordings/' + encodeURIComponent(identifier(recordingId));
    const row = await (await request(path, { signal: bounded(signal) }).catch(recorderFailure)).json();
    if (row?.Id !== recordingId || !isCapture(row) || timerLink(row.TimerId, identifier) !== timer.id
      || row.ProgramId && timer.programId && row.ProgramId !== timer.programId
      || row.ChannelId && timer.channelId && row.ChannelId !== timer.channelId
      || row.StartDate && timer.startIso !== instant(row.StartDate) || row.EndDate && timer.endIso !== instant(row.EndDate)) {
      throw new Error('timer-changed');
    }
  }
  /** @type {NonNullable<Session['recordingTimer']>} */
  const recordingTimer = async (id, series, recordingId, signal) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const { fresh } = await reread(path, id, series, signal);
    if (recordingId === undefined) return fresh;
    await checkCapture(fresh, recordingId, signal);
    return { ...fresh, recordingId };
  };
  /** @type {NonNullable<Session['editRecordingTimer']>} */
  const editRecordingTimer = async (id, series, edit, signal) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const { current, headers, fresh } = await reread(path, id, series, signal);
    if (fresh.canEdit === false || edit.expected?.canEdit === false || edit.expected?.recordingId !== undefined) throw new Error('timer-changed');
    if (edit.expected) assertTarget(edit.expected, fresh);
    mergeEdit(current, fresh, edit);
    await request(path, { method: 'POST', headers, body: JSON.stringify(current), signal: bounded(signal) }).catch(recorderFailure);
  };
  /** @type {NonNullable<Session['cancelRecordingTimer']>} */
  const cancelRecordingTimer = async (id, series, expected, signal) => {
    const path = timerPath(series) + '/' + encodeURIComponent(identifier(id));
    const state = expected || conditional ? await reread(path, id, series, signal) : undefined;
    if (state && expected) {
      const { fresh } = state;
      assertTarget(expected, fresh);
      if (expected.title !== fresh.title || expected.status !== fresh.status || !sameSettings(expected, fresh)) {
        throw new Error('timer-changed');
      }
      if (expected.recordingId !== undefined) await checkCapture(fresh, expected.recordingId, signal);
    }
    await remove(path, state?.headers, bounded(signal)).catch(recorderFailure);
  };
  return { seriesTimeBasis, recordingDefaults, scheduleRecording, listRecordingTimers, recordingTimer, editRecordingTimer, cancelRecordingTimer };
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
    recording: row.TimerStatus === 'InProgress' || row.Status === 'InProgress' || row.IsRecording === true,
  };
}
/**
 * IsInProgress=false may still contain active items. Fetch the recorder's own set of
 * incomplete items, keeping the server's offset independent of the deduplicated list.
 * @param {import('./library-guide-pages.mjs').Read} read
 * @param {string} userId @param {(value: string) => string} identifier
 * @param {boolean} [filterByTimer]
 */
export function recordingLibrary(read, userId, identifier, filterByTimer = false) {
  const base = { UserId: userId, Fields: 'Overview,DateCreated', EnableUserData: 'true', EnableImages: 'false' };
  /** @param {URLSearchParams} query @param {number} offset @param {AbortSignal} [signal] */
  async function recordingPage(query, offset, signal) {
    const page = await read('LiveTv/Recordings', query, signal);
    checkOffset(page, offset);
    return page;
  }

  // Jellyfin filters the recording library after the offset and removes the
  // limit for active recordings. Only continue if the server advertises a
  // partial result. A timer match must be unique across the full result.
  /** @param {string} [timerId] @param {AbortSignal} [signal] */
  async function captures(timerId, signal) {
    const query = new URLSearchParams({ ...base, IsInProgress: 'true' });
    if (filterByTimer && timerId) query.set('TimerId', identifier(timerId));
    /** @type {Map<string, Record<string, any>>} */
    const rows = new Map();
    let total;
    for (;;) {
      if (rows.size) query.set('StartIndex', String(rows.size));
      const page = await recordingPage(query, rows.size, signal);
      if (total !== undefined && page.TotalRecordCount !== undefined && total !== page.TotalRecordCount) throw new Error('response');
      total ??= page.TotalRecordCount;
      for (const row of page.Items) {
        const id = identifier(row?.Id);
        if (rows.has(id)) throw new Error('response');
        rows.set(id, row);
      }
      if (total === undefined || rows.size === total) return rows;
      if (!page.Items.length || rows.size > total) throw new Error('response');
    }
  }
  /** @param {Record<string, any>} row @param {boolean} active */
  function entry(row, active) {
    const id = identifier(row.Id);
    if (typeof row.Name !== 'string') throw new Error('response');
    const inProgress = active || row.Status === 'InProgress' || row.IsRecording === true;
    const duration = Number.isFinite(row.RunTimeTicks) ? Math.max(0, row.RunTimeTicks / 10000000) : 0;
    const resume = row.UserData?.PlaybackPositionTicks;
    return {
      id, title: row.Name, duration: inProgress ? 0 : duration, overview: typeof row.Overview === 'string' ? row.Overview : '',
      position: !inProgress && Number.isFinite(resume) && resume > 0 ? resume / 10000000 : 0,
      hasVideoDetails: true,
      recordedAt: Number.isFinite(Date.parse(row.DateCreated)) ? row.DateCreated : undefined,
      channelName: typeof row.ChannelName === 'string' ? row.ChannelName : undefined,
      canPlay: row.PlayAccess !== 'None' && !row.IsFolder && (row.MediaType === 'Video'
        || ['Movie', 'Episode', 'Video', 'Recording', 'LiveTvRecording'].includes(row.Type)),
      inProgress,
      ...(isCapture(row) && { timerId: timerLink(row.TimerId, identifier) }),
      ...(typeof row.EpisodeTitle === 'string' && row.EpisodeTitle.trim() && row.EpisodeTitle !== row.Name && { episodeTitle: row.EpisodeTitle }),
    };
  }

  /** @type {NonNullable<Session['recordingForProgram']>} */
  const recordingForProgram = async (airing, signal) => {
    if (!airing.timerId) return;
    const rows = await captures(airing.timerId, signal);
    const matches = [...rows.values()].filter(row => row.TimerId === airing.timerId);
    if (matches.length !== 1) return;
    const row = matches[0];
    if (!row || !isCapture(row) || row.ProgramId && row.ProgramId !== airing.id || row.ChannelId && row.ChannelId !== airing.channelId
      || row.StartDate && Date.parse(row.StartDate) !== Date.parse(airing.startIso)
      || row.EndDate && Date.parse(row.EndDate) !== Date.parse(airing.endIso)) return;
    const copy = entry(row, true);
    if (copy.canPlay) return copy;
  };
  /** @type {NonNullable<Session['listRecordings']>} */
  const listRecordings = async (offset = 0, limit = 30, owner) => {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 1 || offset + limit >= 2147483647) {
      throw new Error('response');
    }
    const group = new AbortController();
    const signal = owner ? AbortSignal.any([owner, group.signal]) : group.signal;
    /** @param {number} start */
    const archive = start => recordingPage(new URLSearchParams({ ...base, StartIndex: String(start), Limit: String(limit + 1) }), start, signal);
    const [active, first] = await Promise.all([captures(undefined, signal), archive(offset)]).catch(reason => {
      group.abort();
      throw reason;
    });
    const entries = offset === 0 ? Array.from(active.values(), row => entry(row, true)) : [];
    const seen = new Set();
    let all = first;
    for (;;) {
      const page = all.Items.slice(0, limit);
      for (const row of page) {
        const id = identifier(row?.Id);
        if (seen.has(id)) throw new Error('response');
        seen.add(id);
        if (!active.has(id)) entries.push(entry(row, false));
      }
      const end = offset + seen.size;
      const next = all.Items.length > limit || page.length > 0 && (all.TotalRecordCount ?? 0) > end ? end : null;
      if (entries.length || next === null) return { entries, next };
      // The active rows are already shown on page one. Skip subsequent
      // pages containing only those rows without shifting server offsets.
      all = await archive(next);
    }
  };
  return { listRecordings, recordingForProgram };
}
