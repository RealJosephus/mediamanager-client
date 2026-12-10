import { useEffect, useMemo, useRef, useState } from 'react';
import type { SourceChannelEntry, SourceEpgProgram, SourceRecordingTimer } from '@mediamanager/plugin-sdk';
import type { createLibraryHub } from './library.ts';

export type LiveTvLibrary = Pick<ReturnType<typeof createLibraryHub>, 'liveChannels' | 'livePrograms' | 'recordingTimers'
  | 'scheduleRecording' | 'cancelRecordingTimer' | 'editRecordingTimer'>;

const hour = 3600_000;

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

export function useLiveGuide(api: LiveTvLibrary, slotId: string, locale: string) {
  const [offsets, setOffsets] = useState([0]);
  const offset = offsets.at(-1)!;
  const [clock, setClock] = useState(Date.now);
  const [selectedTime, setSelectedTime] = useState<number>();
  const anchor = selectedTime ?? clock;
  const [channel, setChannel] = useState<SourceChannelEntry>();
  const [timersOpen, setTimersOpen] = useState(false);
  const [program, setProgram] = useState<SourceEpgProgram>();
  const [timer, setTimer] = useState<SourceRecordingTimer>();
  const [anyTime, setAnyTime] = useState(true);
  const [before, setBefore] = useState(0), [after, setAfter] = useState(0);
  const [channels, setChannels] = useState<readonly SourceChannelEntry[]>([]);
  const [next, setNext] = useState<number | null>(null);
  const [programs, setPrograms] = useState<readonly SourceEpgProgram[]>([]);
  const [timers, setTimers] = useState<readonly SourceRecordingTimer[]>([]);
  const [basis, setBasis] = useState<'utc' | 'server'>('server');
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [error, setError] = useState<'library:forbidden' | 'library:requestError'>();
  const [notice, setNotice] = useState<'library:recordingScheduled' | 'library:recordingUpdated' | 'library:recordingCancelled'>();
  const [revision, setRevision] = useState(0);
  const pendingWrite = useRef(false), mounted = useRef(true);
  const { startIso, endIso } = guideWindow(anchor, !!channel);
  const formats = useMemo(() => ({
    date: new Intl.DateTimeFormat(locale, { weekday: 'short', month: 'short', day: 'numeric' }),
    time: new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZoneName: 'short' }),
    utc: new Intl.DateTimeFormat(locale, { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'UTC', timeZoneName: 'short' }),
  }), [locale]);

  useEffect(() => {
    mounted.current = true;
    const interval = setInterval(() => setClock(Date.now()), 60000);
    return () => { mounted.current = false; clearInterval(interval); };
  }, []);

  useEffect(() => {
    let active = true;
    setLoading(true); setError(undefined);
    setChannels(channel ? [channel] : []); setPrograms([]); setNext(null);
    async function read() {
      if (timersOpen) {
        const rows = await api.recordingTimers(slotId);
        if (active) { setTimers(rows.entries); setBasis(rows.seriesTimeBasis); }
        return;
      }
      let entries: readonly SourceChannelEntry[];
      if (channel) entries = [channel];
      else {
        const page = await api.liveChannels(slotId, offset);
        if (!active) return;
        entries = page.entries;
        setNext(page.next); setBasis(page.seriesTimeBasis); setChannels(entries);
      }
      const schedule = await api.livePrograms(slotId, startIso, endIso, entries.map(row => row.id));
      if (active) setPrograms(schedule);
    }
    void read().catch(reason => {
      if (active) setError(reason instanceof Error && reason.message === 'forbidden' ? 'library:forbidden' : 'library:requestError');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [api, slotId, offset, channel, startIso, endIso, timersOpen, revision]);

  function chooseProgram(value: SourceEpgProgram) {
    setProgram(value); setAnyTime(true); setNotice(undefined);
  }
  function chooseTimer(value: SourceRecordingTimer) {
    setTimer(value); setAnyTime(value.recordAnyTime ?? true); setNotice(undefined);
    setBefore(value.prePaddingSeconds); setAfter(value.postPaddingSeconds);
  }
  function move(direction: -1 | 1) {
    if (!channel) { setSelectedTime(anchor + direction * 3 * hour); return; }
    const date = new Date(startIso);
    date.setDate(date.getDate() + direction);
    setSelectedTime(+date);
  }
  function back(): boolean {
    if (pendingWrite.current) return true;
    if (program) setProgram(undefined);
    else if (timer) setTimer(undefined);
    else if (timersOpen) setTimersOpen(false);
    else if (channel) setChannel(undefined);
    else return false;
    setNotice(undefined); setError(undefined);
    return true;
  }
  async function write(operation: () => Promise<unknown>, success: NonNullable<typeof notice>) {
    if (pendingWrite.current) return;
    pendingWrite.current = true;
    setSaving(true); setError(undefined); setNotice(undefined);
    try {
      await operation();
      if (mounted.current) {
        setProgram(undefined); setTimer(undefined); setNotice(success); setRevision(value => value + 1);
      }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error && reason.message === 'forbidden' ? 'library:forbidden' : 'library:requestError');
    } finally { pendingWrite.current = false; if (mounted.current) setSaving(false); }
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
  return {
    channels, byChannel, channel, setChannel, program, chooseProgram, timers, timersOpen, setTimersOpen, timer, chooseTimer,
    startIso, endIso, basis, formats, next, hasPrevious: offsets.length > 1, anyTime, setAnyTime, before, setBefore, after, setAfter,
    loading, saving, error, notice, clock, move, back, now: () => { setClock(Date.now()); setSelectedTime(undefined); },
    refresh: () => setRevision(value => value + 1),
    nextPage: () => { if (next !== null) setOffsets(previous => [...previous, next]); },
    previousPage: () => setOffsets(previous => previous.length > 1 ? previous.slice(0, -1) : previous),
    schedule: (series: boolean) => program && write(() => api.scheduleRecording(slotId, {
      programId: program.id, channelId: program.channelId, series, recordAnyTime: anyTime,
    }), 'library:recordingScheduled'),
    save: () => timer && write(() => api.editRecordingTimer(slotId, timer.id, timer.series, {
      prePaddingSeconds: before, postPaddingSeconds: after, recordAnyTime: timer.series ? anyTime : undefined,
    }), 'library:recordingUpdated'),
    cancel: () => timer && write(() => api.cancelRecordingTimer(slotId, timer.id, timer.series), 'library:recordingCancelled'),
  };
}

export type LiveGuide = ReturnType<typeof useLiveGuide>;

/** Place simultaneous listings on separate rows and clip broadcasts spanning the visible window. */
export function positionPrograms(programs: readonly SourceEpgProgram[], startIso: string, endIso: string) {
  const start = Date.parse(startIso), end = Date.parse(endIso), width = end - start;
  const lanes: number[] = [];
  return programs.flatMap(program => {
    const first = Math.max(start, Date.parse(program.startIso)), last = Math.min(end, Date.parse(program.endIso));
    if (!(last > first) || !(width > 0)) return [];
    let lane = lanes.findIndex(finish => finish <= first);
    if (lane < 0) lane = lanes.length;
    lanes[lane] = last;
    return [{ program, lane, left: 100 * (first - start) / width, width: 100 * (last - first) / width }];
  });
}

export function channelLabel(channel: SourceChannelEntry) {
  return channel.number ? channel.number + ' · ' + channel.name : channel.name;
}

export function programTime(guide: LiveGuide, item: { startIso?: string; endIso?: string }) {
  if (!item.startIso) return '';
  const start = guide.formats.time.format(new Date(item.startIso));
  return item.endIso ? start + ' – ' + guide.formats.time.format(new Date(item.endIso)) : start;
}
