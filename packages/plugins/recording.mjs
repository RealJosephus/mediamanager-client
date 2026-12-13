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
