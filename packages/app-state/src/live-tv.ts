import { useEffect, useMemo, useRef, useState } from 'react';
import type { message } from '@mediamanager/i18n';
import type { SourceChannelEntry, SourceChannelTag, SourceEpgProgram, SourceGuideRange, SourceGuideSettings, SourceMediaCard, SourceProgramFilter, SourceSuggestedProgram, SourceRecordingDefaults,
  SourceRecordingEntry, SourceRecordingScheduleRequest, SourceRecordingTimer, SourceSeriesRecordingOptions, SourceSession } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';

export type LiveTvLibrary = Pick<ReturnType<typeof createLibraryHub>, 'liveChannels' | 'liveChannelTags' | 'setChannelFavorite' | 'livePrograms' | 'recordings' | 'recordingTimers'
  | 'liveGuideRange' | 'liveProgram' | 'recordingForProgram' | 'programTimer' | 'activeRecordingTimer' | 'suggestedPrograms' | 'recordingDefaults' | 'scheduleRecording' | 'cancelRecordingTimer' | 'editRecordingTimer'>;

export const guideSections = {
  onNow: 'library:onNow', grid: 'library:programGuide', channels: 'library:guideChannels', suggestions: 'library:guideSuggestions',
  recordings: 'library:recordings', timers: 'library:recordingTimers', series: 'library:seriesTimers',
} as const;
type GuideSection = keyof typeof guideSections;
type RecordingSubmission = {
  action: 'program' | 'series' | 'save' | 'cancel';
  error?: 'library:forbidden' | 'library:timerRequestError' | 'library:timerChanged' | 'library:broadcastChanged';
};
type RecordingSetup = {
  request: Omit<SourceRecordingScheduleRequest, 'options'>;
  existing: boolean;
  defaults?: SourceRecordingDefaults;
  error?: 'library:forbidden' | 'library:requestError' | 'library:broadcastChanged' | 'library:timerChanged';
};

const hour = 3600_000;
type SeriesTimeBasis = NonNullable<SourceSession['seriesTimeBasis']>;
type HourCycle = 'auto' | 'h23' | 'h12';
const clockOptions = (hourCycle: HourCycle) => hourCycle === 'auto' ? {} : { hourCycle, hour12: hourCycle === 'h12' };

export function seriesAirtime(basis: SeriesTimeBasis, editableDays: boolean, locale: string, hourCycle: HourCycle) {
  if (basis === 'server') return {
    fixedLabel: 'library:originalAirtime', fixedNotice: 'library:fixedServerNotice', fixedTime: undefined,
  } as const;
  const includeDay = basis === 'utc' && !editableDays;
  return {
    fixedLabel: includeDay ? 'library:originalUtcAirtime' : 'library:originalUtcTime',
    fixedNotice: basis === 'utc-time' ? 'library:dailyUtcNotice'
      : editableDays ? 'library:fixedTimeNotice' : 'library:fixedUtcNotice',
    fixedTime: new Intl.DateTimeFormat(locale, { weekday: includeDay ? 'long' : undefined, hour: 'numeric',
      minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short', ...clockOptions(hourCycle) }),
  } as const;
}

const weekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const seriesOptions = [
  ['recordAnyChannel', 'library:anyChannel'], ['recordNewOnly', 'library:newEpisodesOnly'],
  ['skipEpisodesInLibrary', 'library:skipLibraryEpisodes'],
] as const;
export function recordingDays(days: readonly string[], locale: string, everyDay: string) {
  const selected = [...new Set(days)];
  if (weekdays.every(day => selected.includes(day))) return everyDay;
  const formatter = new Intl.DateTimeFormat(locale, { weekday: selected.length === 1 ? 'long' : 'short' });
  return selected.map(day => {
    const index = weekdays.indexOf(day);
    // The server sends weekday names, not timestamps. Use a known local Sunday.
    return index < 0 ? day : formatter.format(new Date(2024, 0, 7 + index, 12));
  }).join(' · ');
}

export function guideWindow(anchor: number, daily: boolean) {
  const first = new Date(anchor), last = new Date(anchor);
  if (daily) {
    first.setHours(0, 0, 0, 0);
    last.setHours(0, 0, 0, 0);
    last.setDate(last.getDate() + 1);
  } else {
    first.setTime(Math.floor(anchor / (hour / 2)) * (hour / 2));
    last.setTime(first.getTime() + 3 * hour);
  }
  return { startIso: first.toISOString(), endIso: last.toISOString() };
}

// A guide day is a local calendar date. Adding a fixed number of hours
// skips or repeats dates around a daylight-saving transition.
export function guideDates(range: SourceGuideRange, anchor: number, format: Intl.DateTimeFormat) {
  const selected = new Date(anchor);
  selected.setHours(0, 0, 0, 0);
  const day = new Date(range.startIso);
  day.setHours(0, 0, 0, 0);
  const end = Date.parse(range.endIso);
  const dates = new Set<number>([+selected]);
  while (+day < end) {
    dates.add(+day);
    day.setDate(day.getDate() + 1);
    day.setHours(0, 0, 0, 0);
  }
  const choices = [...dates].sort((a, b) => a - b).map(time => ({ value: String(time), label: format.format(time) }));
  return {
    choices, value: String(+selected),
    resolve(value: string) {
      const time = Number(value);
      if (!dates.has(time) || time === +selected) return;
      const requested = new Date(time), original = new Date(anchor);
      requested.setHours(original.getHours(), original.getMinutes(), 0, 0);
      return Math.max(Date.parse(range.startIso), Math.min(+requested, end - 1));
    },
  };
}

function useAiringCopy(api: LiveTvLibrary, slotId: string, airing: SourceEpgProgram | undefined) {
  const [attempt, retry] = useState(0);
  const lookup = useMemo(() => airing?.recording && airing.timerId ? { api, slotId, airing, attempt } : undefined,
    [api, slotId, airing, attempt]);
  const [result, receive] = useState<{ lookup: NonNullable<typeof lookup>; copy?: SourceRecordingEntry; failed?: boolean }>();
  useEffect(() => {
    if (!lookup) { receive(undefined); return; }
    const owner = new AbortController();
    void lookup.api.recordingForProgram(lookup.slotId, lookup.airing, owner.signal).then(copy => {
      if (!owner.signal.aborted) receive({ lookup, copy });
    }, reason => {
      if (!owner.signal.aborted) receive({ lookup, failed: !(reason instanceof Error && ['forbidden', 'broadcast-changed'].includes(reason.message)) });
    });
    return () => owner.abort();
  }, [lookup]);
  if (!lookup || result?.lookup !== lookup) return;
  return result.failed ? { retry: () => retry(value => value + 1) } : { copy: result.copy };
}

export function recorderDue(programs: readonly SourceEpgProgram[], previous: number, now: number) {
  return programs.some(row => !!row.recording || !!row.timerId && Date.parse(row.startIso) <= now && Date.parse(row.endIso) > previous);
}

// Audio and video keep the guide mounted. Retire only outstanding reads
// when the player takes over. A completed page retains its selection and
// focus unless the account, time window or an explicit refresh changes it.
function useVisibleGuideRead(visible: boolean, read: (signal: AbortSignal) => Promise<void>, dependencies: readonly unknown[]) {
  const request = useMemo(() => Symbol(), dependencies);
  const completed = useRef<symbol>(undefined);
  useEffect(() => {
    if (!visible || completed.current === request) return;
    const owner = new AbortController();
    void read(owner.signal).then(() => {
      if (!owner.signal.aborted) completed.current = request;
    });
    return () => owner.abort();
  }, [visible, request]);
}

export function useLiveGuide(api: LiveTvLibrary, slotId: string, locale: string, hourCycle: HourCycle = 'auto',
  { guideOrder, guideChannelStyle, showGuideChannelNumber }: SourceGuideSettings = {}, target?: SourceMediaCard,
  eventRevision = 0, foreground = true) {
  const linked = target?.kind === 'program' ? target : undefined;
  const linkedId = linked?.id, linkedChannel = linked?.channelId;
  const linkedStart = linked?.broadcast?.startIso, linkedEnd = linked?.broadcast?.endIso;
  const [section, changeSection] = useState<GuideSection>('onNow');
  const [features, setFeatures] = useState({ recordings: false, timers: false, options: false, programTimer: false, suggestions: false,
    favorites: false, favoriteAction: false, tags: false });
  const [favorites, filterFavorites] = useState(false);
  const [tags, filterTags] = useState<readonly SourceChannelTag[]>([]);
  const [favoriteBusy, setFavoriteBusy] = useState(false);
  const [favoriteError, setFavoriteError] = useState<'library:forbidden' | 'library:requestError'>();
  const [filter, changeFilter] = useState<SourceProgramFilter>({ when: 'now' });
  const [suggestions, setSuggestions] = useState<readonly SourceSuggestedProgram[]>([]);
  const [recordings, setRecordings] = useState<readonly SourceRecordingEntry[]>([]);
  const [channelPages, setChannelPages] = useState([0]);
  const [listPages, setListPages] = useState([0]);
  const isRecordings = section === 'recordings';
  const isSuggestions = section === 'suggestions';
  const offsets = isRecordings || isSuggestions ? listPages : channelPages;
  const setOffsets = isRecordings || isSuggestions ? setListPages : setChannelPages;
  const previous = useRef<GuideSection>('onNow');
  const sections = (Object.keys(guideSections) as GuideSection[]).filter(key => key === 'recordings' ? features.recordings
    : key === 'suggestions' ? features.suggestions
    : key === 'timers' || key === 'series' ? features.timers : true);
  const offset = offsets.at(-1)!;
  const [clock, setClock] = useState(Date.now);
  const [gridTime, setGridTime] = useState<number>();
  const [range, setRange] = useState<SourceGuideRange>();
  const [dateError, setDateError] = useState(false);
  const [dateRetry, retryDates] = useState(0);
  const [schedule, setSchedule] = useState<{ channel: SourceChannelEntry; time: number | undefined }>();
  const channel = schedule?.channel;
  const anchor = (schedule ? schedule.time : section === 'grid' ? gridTime : undefined) ?? clock;
  const timersOpen = section === 'timers' || section === 'series';
  const [program, setProgram] = useState<SourceEpgProgram>();
  const [timer, setTimer] = useState<SourceRecordingTimer>();
  const [capture, setCapture] = useState<SourceRecordingEntry>();
  const [timerPrompt, setTimerPrompt] = useState<'discard' | 'cancel'>();
  const [submission, setSubmission] = useState<RecordingSubmission>();
  const saving = favoriteBusy || !!submission && !submission.error;
  const [anyTime, setAnyTime] = useState(true);
  const [overrides, setOverrides] = useState<SourceSeriesRecordingOptions>({});
  const [days, setDays] = useState<readonly string[]>([]);
  const staleTimer = useRef(false);
  const [setup, setSetup] = useState<RecordingSetup>();
  const setupRead = useRef<AbortController>(undefined);
  const settings = timer ?? setup?.defaults;
  const switches = seriesOptions.flatMap(([field, label]) => {
    if (!settings?.series || settings[field] === undefined) return [];
    const checked = overrides[field] ?? settings[field];
    return [{ label, checked, toggle() {
      setOverrides(values => ({ ...values, [field]: !(values[field] ?? settings[field]) })); setSubmission(undefined);
    } }];
  });
  const originalDays = settings?.days?.length ? settings.days : weekdays;
  const editableDays = settings?.series && settings.editableDays;
  const daysChanged = editableDays && weekdays.some(day => originalDays.includes(day) !== days.includes(day));
  const dayChoices = useMemo(() => weekdays.map(day => ({ value: day, label: recordingDays([day], locale, '') })), [locale]);
  const [before, setBefore] = useState('0'), [after, setAfter] = useState('0'), [keep, setKeep] = useState('0');
  const minimum = settings?.minimumPaddingSeconds ?? 0;
  const timerFields = [
    { label: 'library:paddingBefore', value: before, set: setBefore, min: minimum, original: settings?.prePaddingSeconds, step: 60 },
    { label: 'library:paddingAfter', value: after, set: setAfter, min: minimum, original: settings?.postPaddingSeconds, step: 60 },
    ...settings?.series && settings.keepUpTo !== undefined
      ? [{ label: 'library:keepUpTo' as const, value: keep, set: setKeep, min: 0, original: settings.keepUpTo, step: 1 }] : [],
  ] as const;
  const fields = (timer?.canEdit === false ? [] : timerFields).map(field => {
    const valid = validTimerValue(field.value, field.min, field.original);
    const set = (value: string) => { field.set(value); setSubmission(undefined); };
    const stepBy = (direction: 1 | -1) => set(String(Math.min(2147483647,
      Math.max(field.min, (valid ? Number(field.value) : 0) + direction * field.step))));
    return { ...field, set, valid, stepBy, canDecrease: !valid || Number(field.value) > field.min, canIncrease: !valid || Number(field.value) < 2147483647 };
  });
  const changed = !!settings && (fields.some(field => !field.valid || Number(field.value) !== field.original)
    || settings.series && (anyTime !== (settings.recordAnyTime ?? true) || daysChanged
      || seriesOptions.some(([field]) => overrides[field] !== undefined && overrides[field] !== settings[field])));
  const [channels, setChannels] = useState<readonly SourceChannelEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [programs, setPrograms] = useState<readonly SourceEpgProgram[]>([]);
  const [timers, setTimers] = useState<readonly SourceRecordingTimer[]>([]);
  const [basis, setBasis] = useState<SeriesTimeBasis>('server');
  const airtime = useMemo(() => seriesAirtime(basis, Boolean(editableDays), locale, hourCycle), [basis, editableDays, locale, hourCycle]);
  const [loading, setLoading] = useState(true);
  const validSettings = (!editableDays || days.length > 0) && fields.every(field => field.valid);
  const canSave = timer?.canEdit !== false && changed && validSettings && !saving;
  const canSchedule = !saving && (!setup || !!setup.defaults && validSettings);
  const [error, setError] = useState<'library:forbidden' | 'library:requestError' | 'library:broadcastChanged' | 'library:timerChanged'>();
  const [notice, setNotice] = useState<'library:recordingScheduled' | 'library:recordingUpdated' | 'library:recordingCancelled'>();
  const [revision, setRevision] = useState(0);
  const [pageRefresh, refreshPage] = useState(0);
  const previousRefresh = useRef(pageRefresh);
  const lastClock = useRef(clock);
  const [recorderTick, tickRecorder] = useState(0);
  const recordingRevision = eventRevision + '/' + recorderTick;
  const pageRead = useRef(recordingRevision);
  const detailRead = useRef<{ id: string; version: string } | undefined>(undefined);
  const retryChannels = useRef<readonly SourceChannelEntry[] | undefined>(undefined);
  const pendingWrite = useRef(false), mounted = useRef(true);
  const { startIso, endIso } = guideWindow(anchor, !!channel);
  const scheduleScope = useMemo(() => Symbol(), [api, slotId, channel, section, linkedId, startIso, endIso]);
  const [interrupted, setInterrupted] = useState<{ scope: symbol; rows: readonly SourceEpgProgram[] }>();
  const formats = useMemo(() => {
    const cycle = clockOptions(hourCycle);
    return {
      date: new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }),
      wall: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', ...cycle }),
      time: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset', ...cycle }),
    };
  }, [locale, hourCycle]);

  const calendarOpen = Boolean(channel || section === 'grid');
  const calendar = useMemo(() => range && guideDates(range, anchor, formats.date), [range, anchor, formats]);
  useVisibleGuideRead(foreground && calendarOpen, signal => {
    setDateError(false);
    return api.liveGuideRange(slotId, signal).then(value => {
      if (!signal.aborted) setRange(value);
    }, () => {
      if (!signal.aborted) { setRange(undefined); setDateError(true); }
    });
  }, [api, slotId, calendarOpen, revision, dateRetry]);

  useEffect(() => {
    mounted.current = true;
    const interval = setInterval(() => setClock(Date.now()), 60000);
    return () => { mounted.current = false; setupRead.current?.abort(); clearInterval(interval); };
  }, []);

  // Keep the action list current when the selected airing starts or ends
  // between the guide's regular one-minute ticks.
  useEffect(() => {
    if (!program) return;
    const now = Date.now(), start = Date.parse(program.startIso), end = Date.parse(program.endIso);
    const delay = (now < start ? start : end) - now;
    if (!(delay > 0 && delay < 60000)) return;
    const handle = setTimeout(() => setClock(Date.now()), delay + 1);
    return () => clearTimeout(handle);
  }, [program, clock]);

  // A card can refer to any point in the schedule, including an off-page
  // channel. Reload that exact airing after a write without fetching a grid.
  useVisibleGuideRead(foreground, async signal => {
    if (linkedId === undefined) return;
    pageRead.current = recordingRevision;
    setLoading(true); setProgram(undefined); setChannels([]); setPrograms([]);
    const broadcast = linkedStart && linkedEnd ? { startIso: linkedStart, endIso: linkedEnd } : undefined;
    await api.liveProgram(slotId, { id: linkedId, channelId: linkedChannel, broadcast }, signal).then(page => {
      if (signal.aborted) return;
      const { entry } = page;
      setFeatures(previous => ({ ...previous, options: page.recordingOptionsAvailable, programTimer: page.programTimerAvailable }));
      setBasis(page.seriesTimeBasis);
      setChannels([showGuideChannelNumber === false ? { ...entry.channel, number: undefined } : entry.channel]);
      setPrograms([entry]); setProgram(entry); setError(undefined);
      staleTimer.current = false;
    }, reason => {
      if (signal.aborted) return;
      const code = reason instanceof Error ? reason.message : undefined;
      setError(code === 'forbidden' ? 'library:forbidden'
        : code === 'broadcast-changed' ? 'library:broadcastChanged' : 'library:requestError');
    }).finally(() => { if (!signal.aborted) setLoading(false); });
  }, [api, slotId, linkedId, linkedChannel, linkedStart, linkedEnd, showGuideChannelNumber, revision]);

  useVisibleGuideRead(foreground, async signal => {
    if (linkedId !== undefined) return;
    const background = previousRefresh.current !== pageRefresh;
    previousRefresh.current = pageRefresh;
    const retry = background ? channels : retryChannels.current;
    retryChannels.current = undefined;
    if (!background) setLoading(true);
    if (!retry) {
      setError(undefined);
      setChannels(channel ? [channel] : []); setPrograms([]); setSuggestions([]); setNext(null);
    }
    async function read() {
      if (isSuggestions) {
        const page = await api.suggestedPrograms(slotId, filter, offset, signal);
        if (signal.aborted) return;
        const distinct = new Map(page.entries.map(item => [item.channelId, item.channel]));
        setChannels([...distinct.values()]); setPrograms(page.entries);
        setSuggestions(page.entries); setNext(page.next);
        return;
      }
      if (isRecordings) {
        const page = await api.recordings(slotId, offset, signal);
        if (!signal.aborted) { setRecordings(page.entries); setNext(page.next); }
        return;
      }
      if (timersOpen) {
        const rows = await api.recordingTimers(slotId, signal);
        if (!signal.aborted) { setTimers(rows.entries.filter(row => row.series === (section === 'series'))); setBasis(rows.seriesTimeBasis); }
        return;
      }
      let entries: readonly SourceChannelEntry[];
      if (channel) entries = [channel];
      else if (retry?.length) entries = retry;
      else {
        const page = await api.liveChannels(slotId, offset, favorites, { guideOrder, guideChannelStyle, showGuideChannelNumber,
          ...(tags.length ? { tagIds: tags.map(tag => tag.id) } : {}) }, signal);
        if (signal.aborted) return;
        setFeatures({ recordings: page.recordingsAvailable, timers: page.timersAvailable,
          programTimer: page.programTimerAvailable,
          options: page.recordingOptionsAvailable, suggestions: page.suggestionsAvailable,
          favorites: page.favoritesAvailable, favoriteAction: page.favoriteActionAvailable, tags: page.tagsAvailable });
        entries = page.entries;
        setNext(page.next); setBasis(page.seriesTimeBasis); setChannels(entries);
      }
      if (!entries.length || section === 'channels' && !channel) return;
      const schedule = await api.livePrograms(slotId, startIso, endIso, entries.map(row => row.id), signal);
      if (!signal.aborted) setPrograms(schedule);
    }
    await read().then(() => { if (!signal.aborted) setError(undefined); }, reason => {
      if (signal.aborted) return;
      const forbidden = reason instanceof Error && reason.message === 'forbidden';
      if (background) {
        setPrograms([]); setSuggestions([]); setRecordings([]); setTimers([]);
        if (forbidden) setChannels([]);
      }
      setError(forbidden ? 'library:forbidden' : 'library:requestError');
    }).finally(() => {
      if (signal.aborted) return;
      // An airing may have been opened from the previous page while a
      // background refresh was in flight. Its own read is independent.
      pageRead.current = recordingRevision;
      setInterrupted(undefined);
      setLoading(false);
    });
  }, [api, slotId, offset, channel, startIso, endIso, timersOpen, isRecordings, isSuggestions, filter, section, revision,
    favorites, tags, guideOrder, guideChannelStyle, showGuideChannelNumber, linkedId, pageRefresh]);

  // A timer can start without another socket message, and the first bytes
  // may only become visible after the initial timer change. Use the existing
  // guide clock and keep the last check pending while the player owns focus.
  useEffect(() => {
    if (!foreground || loading || saving || setup || timer || capture || lastClock.current === clock) return;
    const previous = lastClock.current;
    lastClock.current = clock;
    if (timersOpen || isRecordings || recorderDue(program ? [program] : programs, previous, clock)) tickRecorder(clock);
  }, [foreground, loading, saving, setup, timer, capture, clock, timersOpen, isRecordings, program, programs]);

  // A single series edit may publish many individual recording events. Read
  // just the visible account and window. Keep the underlying page dirty while
  // showing an airing, and never replace a draft, confirmation or active player.
  useEffect(() => {
    if (!foreground || loading || saving || setup || timer || capture) return;
    const seen = program && detailRead.current?.id === program.id ? detailRead.current.version : pageRead.current;
    if (seen === recordingRevision) return;
    const owner = new AbortController();
    const handle = setTimeout(() => {
      if (pendingWrite.current) return;
      if (!program) {
        if (linkedId !== undefined) setRevision(value => value + 1);
        else refreshPage(value => value + 1);
        return;
      }
      const { id, channelId, startIso, endIso } = program;
      void api.liveProgram(slotId, { id, channelId, broadcast: { startIso, endIso } }, owner.signal).then(page => {
        if (owner.signal.aborted || pendingWrite.current) return;
        detailRead.current = { id, version: recordingRevision };
        const { entry } = page;
        setFeatures(previous => ({ ...previous, options: page.recordingOptionsAvailable, programTimer: page.programTimerAvailable }));
        setBasis(page.seriesTimeBasis);
        setProgram(entry);
        setPrograms(rows => rows.map(row => row.id === id ? entry : row));
        setSuggestions(rows => rows.map(row => row.id === id ? entry : row));
        setError(undefined);
        setSubmission(undefined);
      }, reason => {
        if (owner.signal.aborted || pendingWrite.current) return;
        const code = reason instanceof Error ? reason.message : undefined;
        pageRead.current = recordingRevision;
        setProgram(undefined); setPrograms([]); setSuggestions([]); setChannels([]);
        setError(code === 'forbidden' ? 'library:forbidden'
          : code === 'broadcast-changed' ? 'library:broadcastChanged' : 'library:requestError');
      });
    }, 350);
    return () => { owner.abort(); clearTimeout(handle); };
  }, [api, slotId, linkedId, recordingRevision, foreground, loading, saving, setup, timer, capture, program, revision]);

  function resetChannelPage() {
    retryChannels.current = undefined;
    setChannels([]); setPrograms([]); setNext(null); setChannelPages([0]);
    setLoading(true); setNotice(undefined); setError(undefined);
  }
  function toggleFavorites() {
    if (!features.favorites || channel || pendingWrite.current || isSuggestions || isRecordings || timersOpen) return;
    resetChannelPage();
    filterFavorites(value => !value);
  }
  function setTags(next: readonly SourceChannelTag[]) {
    if (!features.tags || channel || pendingWrite.current || isSuggestions || isRecordings || timersOpen) return;
    if (tags.length === next.length && next.every(tag => tags.some(current => current.id === tag.id))) return;
    resetChannelPage();
    filterTags(next);
  }
  async function toggleChannelFavorite() {
    if (!channel || typeof channel.favorite !== 'boolean' || !features.favoriteAction || pendingWrite.current) return;
    pendingWrite.current = true;
    setFavoriteBusy(true); setFavoriteError(undefined);
    const favorite = !channel.favorite;
    try {
      await api.setChannelFavorite(slotId, channel.id, favorite);
      if (!mounted.current) return;
      // The write can change the order and membership of every channel page.
      // Keep the open day's position, then re-read the first page when leaving it.
      setChannelPages([0]);
      setSchedule(previous => previous?.channel.id === channel.id
        ? { ...previous, channel: { ...previous.channel, favorite } } : previous);
    } catch (reason) {
      if (mounted.current) setFavoriteError(reason instanceof Error && reason.message === 'forbidden' ? 'library:forbidden' : 'library:requestError');
    } finally {
      pendingWrite.current = false;
      if (mounted.current) setFavoriteBusy(false);
    }
  }

  function setFilter(value: SourceProgramFilter) {
    if (!isSuggestions || pendingWrite.current || value.when === filter.when && value.category === filter.category) return;
    setError(undefined); setNotice(undefined); setLoading(true); setSuggestions([]); setNext(null);
    setChannels([]); setPrograms([]); setListPages([0]); changeFilter(value);
  }

  function setSection(name: GuideSection) {
    if (name === section || pendingWrite.current) return;
    if (!isRecordings && !isSuggestions && !timersOpen) previous.current = section;
    setError(undefined); setNotice(undefined); setSubmission(undefined); setNext(null); setLoading(true);
    // The previous view has a different time window and channel selection.
    // Clear its actions in the same commit as the view switch, before effects run.
    setChannels([]); setPrograms([]); setTimers([]); setRecordings([]); setSuggestions([]); setCapture(undefined);
    clearSetup(); setProgram(undefined); setTimer(undefined); setTimerPrompt(undefined); setChannel(undefined);
    setListPages([0]); changeSection(name);
  }
  function setChannel(value?: SourceChannelEntry) {
    if (pendingWrite.current) return;
    setFavoriteError(undefined);
    // A channel opens on the guide's date. Browsing its daily schedule must not move the guide.
    setSchedule(value && { channel: value, time: section === 'grid' ? gridTime : undefined });
    setNotice(undefined);
  }
  function setSelectedTime(time: number | undefined) {
    if (schedule) setSchedule({ ...schedule, time });
    else setGridTime(time);
    setNotice(undefined);
  }
  function clearSetup() {
    setupRead.current?.abort(); setupRead.current = undefined; setSetup(undefined);
  }
  function chooseProgram(value: SourceEpgProgram) {
    if (pendingWrite.current || loading || !programs.includes(value)) return;
    detailRead.current = { id: value.id, version: pageRead.current };
    clearSetup(); staleTimer.current = false; setProgram(value); setAnyTime(true); setNotice(undefined);
  }
  function resetFields(value: SourceRecordingDefaults) {
    setTimerPrompt(undefined); setAnyTime(value.recordAnyTime ?? true); setNotice(undefined);
    staleTimer.current = false; setOverrides({}); setDays(value.days?.length ? value.days : weekdays);
    setBefore(String(value.prePaddingSeconds)); setAfter(String(value.postPaddingSeconds)); setKeep(String(value.keepUpTo ?? 0));
  }
  function chooseTimer(value: SourceRecordingTimer) {
    setTimer(value); resetFields(value);
  }
  // Keep the growing file's identity separate from the timer it points to.
  // A refresh, account switch or player transition retires an outstanding read.
  useEffect(() => {
    if (!capture) return;
    if (!isRecordings || !foreground || !capture.timerId || !recordings.includes(capture) || loading || error) {
      setCapture(undefined);
      return;
    }
    const owner = new AbortController();
    void api.activeRecordingTimer(slotId, capture.id, capture.timerId, owner.signal).then(value => {
      if (owner.signal.aborted) return;
      setCapture(undefined); chooseTimer(value);
    }, reason => {
      if (owner.signal.aborted) return;
      setCapture(undefined);
      const code = reason instanceof Error ? reason.message : undefined;
      setError(code === 'forbidden' ? 'library:forbidden' : code === 'timer-changed' ? 'library:timerChanged' : 'library:requestError');
    });
    return () => owner.abort();
  }, [api, slotId, capture, recordings, isRecordings, foreground, loading, error]);
  function reservation(item: SourceEpgProgram, series: boolean) {
    return { programId: item.id, channelId: item.channelId, startIso: item.startIso, endIso: item.endIso, series, recordAnyTime: anyTime };
  }
  async function customize(series: boolean, existing = false) {
    if (!program || timer || !(existing ? features.programTimer : features.options) || pendingWrite.current) return;
    setupRead.current?.abort();
    const owner = new AbortController(), request = reservation(program, series);
    setupRead.current = owner;
    setSubmission(undefined); setSetup({ request, existing });
    try {
      if (existing) {
        const { id, channelId, startIso, endIso, timerId, seriesTimerId } = program;
        const value = await api.programTimer(slotId, { id, channelId, startIso, endIso, timerId, seriesTimerId }, series, owner.signal);
        if (owner.signal.aborted) return;
        clearSetup(); chooseTimer(value);
        return;
      }
      const defaults = await api.recordingDefaults(slotId, request, owner.signal);
      if (owner.signal.aborted) return;
      if (defaults.series !== series) throw new Error('response');
      resetFields(defaults); setSetup({ request, existing, defaults });
    } catch (reason) {
      if (owner.signal.aborted) return;
      const code = reason instanceof Error ? reason.message : undefined;
      if (code === 'broadcast-changed' || code === 'timer-changed') staleTimer.current = true;
      setSetup({ request, existing, error: code === 'forbidden' ? 'library:forbidden'
        : code === 'broadcast-changed' ? 'library:broadcastChanged' : code === 'timer-changed' ? 'library:timerChanged' : 'library:requestError' });
    } finally {
      if (setupRead.current === owner) setupRead.current = undefined;
    }
  }
  function changes(value: SourceRecordingDefaults) {
    return { ...overrides, days: daysChanged ? days : undefined,
      prePaddingSeconds: Number(before), postPaddingSeconds: Number(after),
      keepUpTo: value.series && value.keepUpTo !== undefined ? Number(keep) : undefined,
      recordAnyTime: value.series && value.recordAnyTime !== undefined ? anyTime : undefined };
  }
  function scheduleRecording(series: boolean) {
    if (!program || !canSchedule || setup && setup.request.series !== series) return;
    const request = setup?.defaults ? { ...setup.request, options: { defaults: setup.defaults, changes: changes(setup.defaults) } }
      : reservation(program, series);
    return write(series ? 'series' : 'program', () => api.scheduleRecording(slotId, request), 'library:recordingScheduled');
  }
  function move(direction: -1 | 1) {
    if (!channel) { setSelectedTime(anchor + direction * 3 * hour); return; }
    const date = new Date(startIso);
    date.setDate(date.getDate() + direction);
    setSelectedTime(+date);
  }
  function back(discard = false): boolean {
    if (pendingWrite.current) return true;
    if (capture) { setCapture(undefined); return true; }
    if (timerPrompt) { setTimerPrompt(undefined); if (!discard) return true; }
    if (changed && !discard) { setTimerPrompt('discard'); return true; }
    if (setup && !staleTimer.current) {
      setAnyTime(setup.request.recordAnyTime); clearSetup();
    } else if (timer && program) {
      setTimer(undefined); setAnyTime(true);
      if (staleTimer.current) { setProgram(undefined); setPrograms([]); setLoading(true); setRevision(value => value + 1); }
    } else if (program) {
      if (linked && !setup) return false;
      clearSetup(); setProgram(undefined);
      if (staleTimer.current) { setPrograms([]); setLoading(true); setRevision(value => value + 1); }
    } else if (timer) {
      setTimer(undefined);
      if (staleTimer.current) { setTimers([]); setLoading(true); setRevision(value => value + 1); }
    }
    else if (timersOpen || isRecordings || isSuggestions) setSection(previous.current);
    else if (channel) { setLoading(true); setChannel(undefined); }
    else return false;
    setNotice(undefined); setError(undefined); setSubmission(undefined);
    return true;
  }
  async function write(action: RecordingSubmission['action'], operation: () => Promise<unknown>, success: NonNullable<typeof notice>) {
    if (pendingWrite.current) return;
    pendingWrite.current = true;
    setSubmission({ action }); setNotice(undefined);
    try {
      await operation();
      if (mounted.current) {
        clearSetup(); setSubmission(undefined); setLoading(true); setProgram(undefined); setTimer(undefined); setNotice(success); setRevision(value => value + 1);
      }
    } catch (reason) {
      if (mounted.current) {
        const code = reason instanceof Error ? reason.message : undefined;
        if (code === 'timer-changed' || code === 'broadcast-changed') staleTimer.current = true;
        setSubmission({ action, error: code === 'forbidden' ? 'library:forbidden'
          : code === 'broadcast-changed' ? 'library:broadcastChanged' : code === 'timer-changed' ? 'library:timerChanged' : 'library:timerRequestError' });
      }
    } finally { pendingWrite.current = false; }
  }
  const byChannel = useMemo(() => {
    const grouped = new Map<string, SourceEpgProgram[]>();
    for (const row of programs) {
      const group = grouped.get(row.channelId);
      if (group) group.push(row);
      else grouped.set(row.channelId, [row]);
    }
    return grouped;
  }, [programs]);
  const current = (row: SourceEpgProgram) => Date.parse(row.startIso) <= clock && Date.parse(row.endIso) > clock;
  const onChannel = channel && byChannel.get(channel.id)?.filter(current);
  const airing = program ?? (onChannel?.length === 1 ? onChannel[0] : undefined);
  const airingCopy = useAiringCopy(api, slotId,
    foreground && !setup && !timer && !loading && !error && airing && current(airing) ? airing : undefined);
  return {
    airingCopy,
    sections, section, setSection, recordings, isRecordings, suggestions, isSuggestions, filter, setFilter,
    inspectRecording: (row: SourceRecordingEntry) => {
      if (row.inProgress && row.timerId && !capture && !pendingWrite.current) { setNotice(undefined); setCapture(row); }
    },
    favorites, toggleFavorites: features.favorites ? toggleFavorites : undefined, favoriteError, guideChannelStyle,
    tagFilter: features.tags && !channel && !isSuggestions && !isRecordings && !timersOpen && !target
      ? { api, slotId, selected: tags, apply: setTags } : undefined,
    toggleChannelFavorite: features.favoriteAction && typeof channel?.favorite === 'boolean' ? toggleChannelFavorite : undefined,
    channels, byChannel, channel, setChannel, program: timer ? undefined : program, chooseProgram, timers, timersOpen, timer, chooseTimer,
    timerFromProgram: !!(program && timer),
    programTimers: !features.programTimer || !program || setup || timer ? [] : [
      ...program.timerId ? [{ label: 'library:customizeTimer' as const, series: false }] : [],
      ...program.seriesTimerId ? [{ label: 'library:customizeSeries' as const, series: true }] : [],
    ].map(item => ({ ...item, open: () => customize(item.series, true) })),
    airing: (id: string) => {
      if (!foreground && loading && !error && channel?.id === id && interrupted?.scope === scheduleScope) {
        return interrupted.rows.filter(current);
      }
      return byChannel.get(id)?.filter(current) ?? [];
    },
    startIso, endIso, ...airtime, formats, locale, next, hasPrevious: offsets.length > 1, anyTime, fields, canSave, submission,
    calendar, dateError, retryDates: () => retryDates(value => value + 1),
    selectDate: (value: string) => {
      const time = calendar?.resolve(value);
      if (time !== undefined) setSelectedTime(time);
    },
    switches, dayFilter: editableDays ? { choices: dayChoices, days, set: (next: readonly string[]) => {
      setDays(next); setSubmission(undefined);
    } } : undefined,
    setAnyTime: (value: boolean) => { setAnyTime(value); setSubmission(undefined); },
    timerPrompt, requestCancel: () => setTimerPrompt('cancel'), dismissPrompt: () => setTimerPrompt(undefined),
    discard: () => back(true),
    loading: loading || !!capture, saving, error: error === 'library:requestError' && channels.length && !isSuggestions ? 'library:guideUnavailable' as const : error,
    notice, clock, move, back, now: () => { setClock(Date.now()); setSelectedTime(undefined); },
    // Returning from playback mounts the list before the read effect runs. Don't
    // restore focus to a stale recording that will disappear during refresh.
    refresh: () => {
      // Refresh clears actionable listings. If playback interrupts the read,
      // its caption can still follow the last confirmed schedule for this channel.
      if (!loading) {
        const rows = channel && !error && byChannel.get(channel.id);
        setInterrupted(rows ? { scope: scheduleScope, rows } : undefined);
      }
      // Invalidate the selectable rows in the same commit as the refresh.
      // The next read can reach the server before its effect's updates paint.
      setPrograms([]); setSuggestions([]);
      setLoading(true); setNotice(undefined); setRevision(value => value + 1);
    },
    // Keep the guide and the retry control in place. If only listings failed, the channels are still usable.
    retry: () => {
      if (loading || !error) return;
      retryChannels.current = channels;
      setLoading(true); setRevision(value => value + 1);
    },
    nextPage: () => { if (next !== null) setOffsets(previous => [...previous, next]); },
    previousPage: () => setOffsets(previous => previous.length > 1 ? previous.slice(0, -1) : previous),
    setup, settings, canSchedule, customize: features.options ? customize : undefined, schedule: scheduleRecording,
    retrySetup: () => setup && customize(setup.request.series, setup.existing),
    save: () => timer && canSave && write('save', () => api.editRecordingTimer(slotId, timer.id, timer.series, {
      expected: timer, ...changes(timer),
    }), 'library:recordingUpdated'),
    cancel: () => {
      setTimerPrompt(undefined);
      return timer && write('cancel', () => api.cancelRecordingTimer(slotId, timer.id, timer.series, timer), 'library:recordingCancelled');
    },
  };
}

export function validTimerValue(value: string, minimum: number, original?: number) {
  const numeric = Number(value);
  return /^-?\d+$/.test(value) && numeric <= 2147483647 && numeric >= -2147483648 && (numeric >= minimum || numeric === original);
}

export type LiveGuide = ReturnType<typeof useLiveGuide>;

export type ChannelTagFilter = NonNullable<LiveGuide['tagFilter']>;

/** Mount only while the picker is open. Paging and search change the visible
 * rows, never the draft. The guide keeps its applied selection on dismissal. */
export function useChannelTagPicker({ api, slotId, selected, apply }: ChannelTagFilter) {
  const [draft, setDraft] = useState(selected);
  const [text, setText] = useState('');
  const [request, setRequest] = useState({ query: '', offsets: [0] });
  const [result, setResult] = useState<{ request: typeof request;
    page?: Awaited<ReturnType<LiveTvLibrary['liveChannelTags']>>; error?: 'library:forbidden' | 'library:requestError' }>();
  useEffect(() => {
    const owner = new AbortController();
    void api.liveChannelTags(slotId, request.offsets.at(-1), request.query, owner.signal).then(page => {
      if (!owner.signal.aborted) setResult({ request, page });
    }, reason => {
      if (!owner.signal.aborted) setResult({ request, error: reason instanceof Error && reason.message === 'forbidden'
        ? 'library:forbidden' : 'library:requestError' });
    });
    return () => owner.abort();
  }, [api, slotId, request]);
  const active = result?.request === request ? result : undefined;
  const next = active?.page?.next;
  const has = (id: string) => draft.some(tag => tag.id === id);
  const search = (value: string) => setRequest({ query: value.trim(), offsets: [0] });
  return {
    entries: active?.page?.entries ?? [], error: active?.error, loading: !active, draft,
    text, setText, query: request.query, search, has,
    toggle(tag: SourceChannelTag) {
      setDraft(rows => rows.some(row => row.id === tag.id) ? rows.filter(row => row.id !== tag.id) : [...rows, tag]);
    },
    clear: () => setDraft([]), save: () => apply(draft), retry: () => setRequest({ ...request }),
    previous: request.offsets.length > 1 ? () => setRequest({ ...request, offsets: request.offsets.slice(0, -1) }) : undefined,
    next: next != null ? () => setRequest({ ...request, offsets: [...request.offsets, next] }) : undefined,
  };
}

/** Place simultaneous listings on separate rows and clip broadcasts spanning the visible window. */
export function positionPrograms(programs: readonly SourceEpgProgram[], startIso: string, endIso: string) {
  const start = Date.parse(startIso), end = Date.parse(endIso), width = end - start;
  const lanes: number[] = [];
  return programs.filter(program => Date.parse(program.startIso) < Date.parse(program.endIso))
    .sort((a, b) => Date.parse(a.startIso) - Date.parse(b.startIso) || Date.parse(a.endIso) - Date.parse(b.endIso)
      || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)).flatMap(program => {
    const first = Math.max(start, Date.parse(program.startIso)), last = Math.min(end, Date.parse(program.endIso));
    if (!(last > first) || !(width > 0)) return [];
    let lane = lanes.findIndex(finish => finish <= first);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = last;
    return [{ program, lane, first, last, left: 100 * (first - start) / width, width: 100 * (last - first) / width }];
  });
}

export type Placement = ReturnType<typeof positionPrograms>[number];

/** Brief broadcasts share one touch target per half hour without stretching the time scale. */
export function groupGuidePrograms(cells: Placement[], ticks: number[], pixels: number) {
  const visible: (Placement & { brief?: { start: number; count: number } })[] = [];
  const groups = new Map<number, { start: number; count: number }>();
  const ends: number[] = [];
  for (const cell of cells) {
    if (pixels > 0 && pixels * cell.width / 100 < 60 && ticks.length) {
      const index = ticks.findLastIndex(tick => tick <= cell.first);
      const group = groups.get(index);
      if (group) { group.count++; continue; }
      const brief = { start: ticks[index]!, count: 1 };
      groups.set(index, brief);
      visible.push({ ...cell, brief, left: index * 100 / ticks.length, width: 100 / ticks.length });
      continue;
    }
    // Repack the remaining overlaps so a short listing cannot leave an empty lane.
    let lane = ends.findIndex(end => end <= cell.first);
    if (lane < 0) lane = ends.length;
    ends[lane] = cell.last;
    visible.push({ ...cell, lane });
  }
  return { cells: visible, lanes: ends.length, hasBrief: !!groups.size };
}

export function adjacentProgram(placements: readonly Placement[], time: number) {
  const distance = (item: Placement) => time < item.first ? item.first - time : time >= item.last ? time - item.last + 1 : 0;
  let best: Placement | undefined;
  for (const item of placements) if (!best || distance(item) < distance(best)) best = item;
  return best;
}

export function guideTicks(startIso: string, endIso: string) {
  const start = Date.parse(startIso), end = Date.parse(endIso);
  return Array.from({ length: Math.ceil((end - start) / 1800000) }, (_, index) => start + index * 1800000);
}

const categories = {
  kids: 'library:programKids', sports: 'library:programSports', news: 'library:programNews',
  movie: 'library:programMovie', series: 'library:programSeries',
} as const;
const indicators = {
  live: 'library:programLive', premiere: 'library:programPremiere', new: 'library:programNew', repeat: 'library:programRepeat',
} as const;
export function programTags(program: SourceEpgProgram, enabled: SourceEpgProgram['indicators'] = {}) {
  const flag = (['live', 'premiere', 'new', 'repeat'] as const).find(id => enabled[id] !== false && program.indicators?.[id]);
  return [
    ...program.category ? [categories[program.category]] : [],
    ...flag ? [indicators[flag]] : [],
    ...program.recording ? ['library:recordingActive' as const] : program.timerId ? ['library:recordingScheduled' as const] : [],
    ...program.seriesTimerId ? ['library:seriesTimer' as const] : [],
  ];
}

export function programFilters(guide: LiveGuide, t: typeof message) {
  const { filter, setFilter } = guide;
  return [
    { label: t('library:broadcastWindow'), value: filter.when,
      choices: [{ value: 'now', label: t('library:onNow') }, { value: 'upcoming', label: t('library:comingUp') }],
      choose: (value: string) => setFilter({ ...filter, when: value === 'upcoming' ? value : 'now' }) },
    { label: t('library:programCategory'), value: filter.category ?? 'all',
      choices: [{ value: 'all', label: t('library:allProgramCategories') },
        ...Object.entries(categories).map(([value, name]) => ({ value, label: t(name) }))],
      choose: (value: string) => setFilter({ when: filter.when, category: Object.hasOwn(categories, value)
        ? value as keyof typeof categories : undefined }) },
  ];
}

export function suggestedInfo(guide: LiveGuide, item: SourceSuggestedProgram, t: typeof message) {
  return [channelLabel(item.channel), guide.formats.date.format(new Date(item.startIso)),
    programTime(guide, item, true), ...programTags(item).map(name => t(name))].join(' · ');
}

export function recordingInfo(guide: LiveGuide, item: SourceRecordingEntry, t: typeof message) {
  return [t(item.inProgress ? 'library:recordingActive' : 'library:recorded'), item.episodeTitle, item.channelName,
    item.recordedAt && guide.formats.date.format(new Date(item.recordedAt))].filter(Boolean).join(' · ');
}

export function useGuideGrid({ channels, byChannel, startIso, endIso, clock }: LiveGuide) {
  const ticks = useMemo(() => guideTicks(startIso, endIso), [startIso, endIso]);
  const rows = useMemo(() => channels.map(channel => {
    const cells = positionPrograms(byChannel.get(channel.id) ?? [], startIso, endIso);
    return { channel, cells, lanes: 1 + Math.max(0, ...cells.map(item => item.lane)) };
  }), [channels, byChannel, startIso, endIso]);
  const now = 100 * (clock - Date.parse(startIso)) / (Date.parse(endIso) - Date.parse(startIso));
  return { ticks, rows, now: now >= 0 && now < 100 ? now : undefined };
}

export function channelLabel(channel: SourceChannelEntry) {
  return channel.number ? channel.number + ' · ' + channel.name : channel.name;
}

// A fall-back day can have two distinct listings at the same local time.
export function offsetChanges(start: string, end: string) {
  return new Date(start).getTimezoneOffset() !== new Date(end).getTimezoneOffset();
}

export function programTime(guide: LiveGuide, item: { startIso?: string; endIso?: string }, compact = false) {
  if (!item.startIso) return '';
  const format = compact && !offsetChanges(guide.startIso, guide.endIso) && !(item.endIso && offsetChanges(item.startIso, item.endIso))
    ? guide.formats.wall : guide.formats.time;
  const start = format.format(new Date(item.startIso));
  return item.endIso ? start + ' – ' + format.format(new Date(item.endIso)) : start;
}
