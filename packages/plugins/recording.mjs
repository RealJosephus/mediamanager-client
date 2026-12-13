// @ts-check

/** @param {unknown} value */
function seconds(value) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < -2147483648 || value > 2147483647) throw new Error('response');
  return value;
}

/** @param {Record<string, any>} row @param {boolean} series @param {number} minimumPaddingSeconds */
export function timerLimits(row, series, minimumPaddingSeconds) {
  return {
    minimumPaddingSeconds, prePaddingSeconds: seconds(row.PrePaddingSeconds ?? 0), postPaddingSeconds: seconds(row.PostPaddingSeconds ?? 0),
    keepUpTo: series && Number.isInteger(row.KeepUpTo) && row.KeepUpTo >= 0 && row.KeepUpTo <= 2147483647 ? row.KeepUpTo : undefined,
  };
}

/**
 * Compare against the freshly read record. Negative legacy values can survive an unrelated edit,
 * but cannot be copied to another field or restored over an intervening change.
 * @param {Record<string, any>} current @param {boolean} series @param {number} minimum
 * @param {import('../plugin-sdk/src/index.ts').SourceRecordingEdit} edit
 */
export function editTimerLimits(current, series, minimum, edit) {
  const limits = timerLimits(current, series, minimum);
  const pre = seconds(edit.prePaddingSeconds), post = seconds(edit.postPaddingSeconds);
  if ((pre < minimum && pre !== limits.prePaddingSeconds) || (post < minimum && post !== limits.postPaddingSeconds)) throw new Error('response');
  if (edit.keepUpTo !== undefined) {
    if (limits.keepUpTo === undefined || seconds(edit.keepUpTo) < 0) throw new Error('response');
    current.KeepUpTo = edit.keepUpTo;
  }
  current.PrePaddingSeconds = pre;
  current.PostPaddingSeconds = post;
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
