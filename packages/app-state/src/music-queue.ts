import type { SourceMediaCard, SourceTrackEntry } from '@mediamanager/plugin-sdk';
import { moved } from './reorder.ts';

export const sleepPresets = [0, 15, 30, 45, 60, 'track'] as const;
export type SleepPreset = typeof sleepPresets[number];
export function sleepLabel(preset: SleepPreset, t: ReturnType<typeof import('@mediamanager/i18n/react').useMessages>) {
  return preset === 'track' ? t('library:sleepEndOfTrack') : preset ? t('library:sleepMinutes', { minutes: preset }) : t('common:off');
}

export interface QueuedTrack {
  key: number;
  slotId: string;
  /** Stable source edition for this occurrence, including repeated tracks. */
  mediaSourceId?: string;
  /** A chapter selected before this occurrence yielded a playback clock. */
  exactCue?: boolean;
  track: SourceTrackEntry;
}

export type MusicQueueInput = SourceTrackEntry & { versionId?: string };

export function musicQueueTrack(item: SourceMediaCard): MusicQueueInput {
  return {
    id: item.id, title: item.title, position: item.position, duration: item.duration, versionId: item.versionId,
    posterUrl: item.posterUrl, isAudiobook: item.kind === 'audiobook',
    ...(item.kind === 'audiobook' && item.chapters ? { chapters: item.chapters } : {}),
  };
}

export interface MusicQueue {
  entries: readonly QueuedTrack[];
  current?: number;
}

export interface SavedMusicQueue extends MusicQueue {
  /** Last heard position of the selected occurrence before any resume rewind. */
  position: number;
}

export function stepMusicQueue(queue: MusicQueue, key: number, direction: -1 | 1): MusicQueue {
  if (key !== queue.current) return queue;
  const index = queue.entries.findIndex(entry => entry.key === key);
  return { ...queue, current: queue.entries[index + direction]?.key };
}

/** Rewind spoken material on resume. A deliberate seek while suspended has
 * already selected the exact cue, so it must not receive the rewind twice. */
export function musicResume(track: SourceTrackEntry, position = track.position) {
  const end = track.duration > 0 ? track.duration : Infinity;
  const time = Math.min(nonnegative(position), end);
  if (!track.isAudiobook) return time;
  return time === end ? 0 : Math.max(0, time - 10);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function nonnegative(value: unknown) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;
}

function edition(value: unknown) {
  return typeof value === 'string' && value && !/[/\\?#\s\u0000-\u001f\u007f]/.test(value)
    && !/^(?:data|blob|javascript|file|https?|content):/i.test(value) ? value : undefined;
}

/** Rebuild display metadata only. Stream URLs, tokens and negotiated session IDs never enter the queue store. */
export function readMusicQueue(value: unknown, allowed: (slotId: string) => boolean): SavedMusicQueue {
  const entries: QueuedTrack[] = [];
  if (!isRecord(value) || !Array.isArray(value.entries)) return { entries, position: 0 };
  const keys = new Set<number>();
  for (const item of value.entries) {
    if (!isRecord(item) || !isRecord(item.track) || typeof item.key !== 'number' || !Number.isSafeInteger(item.key)
      || item.key < 1 || keys.has(item.key) || typeof item.slotId !== 'string' || !allowed(item.slotId)) continue;
    const track = item.track;
    if (typeof track.id !== 'string' || !track.id || typeof track.title !== 'string') continue;
    keys.add(item.key);
    const mediaSourceId = edition(item.mediaSourceId);
    entries.push({ key: item.key, slotId: item.slotId,
      ...mediaSourceId && { mediaSourceId },
      ...(track.isAudiobook === true && item.exactCue === true ? { exactCue: true } : {}),
      track: {
      id: track.id, title: track.title, duration: nonnegative(track.duration), position: nonnegative(track.position),
      ...(track.isAudiobook === true ? { isAudiobook: true,
        chapters: Array.isArray(track.chapters) ? track.chapters.flatMap(chapter =>
          isRecord(chapter) && typeof chapter.title === 'string' && typeof chapter.start === 'number' && Number.isFinite(chapter.start)
            && chapter.start >= 0 && (!(nonnegative(track.duration) > 0) || chapter.start < nonnegative(track.duration))
            ? [{ title: chapter.title, start: chapter.start }] : []).sort((a, b) => a.start - b.start) : [] } : {}),
      ...(typeof track.replayGainDb === 'number' && Number.isFinite(track.replayGainDb) ? { replayGainDb: track.replayGainDb } : {}),
      ...(typeof track.peak === 'number' && Number.isFinite(track.peak) && track.peak > 0 ? { peak: track.peak } : {}),
      artist: typeof track.artist === 'string' ? track.artist : undefined,
      albumTitle: typeof track.albumTitle === 'string' ? track.albumTitle : undefined,
      albumId: typeof track.albumId === 'string' ? track.albumId : undefined,
      discNumber: typeof track.discNumber === 'number' && Number.isSafeInteger(track.discNumber) ? track.discNumber : undefined,
      trackNumber: typeof track.trackNumber === 'number' && Number.isSafeInteger(track.trackNumber) ? track.trackNumber : undefined,
    } });
  }
  const current = entries.find(entry => entry.key === value.current);
  const position = current ? nonnegative(value.position) : 0;
  return { entries, current: current?.key,
    position: current && current.track.duration > 0 ? Math.min(position, current.track.duration) : position };
}

interface QueueStorage {
  loadMusicQueue(): Promise<SavedMusicQueue>;
  saveMusicQueue(queue: SavedMusicQueue): Promise<void>;
}

/** The live decoder owns the clock. Only queue edits, seeks, pauses and periodic checkpoints go to storage. */
export function createMusicQueue(storage: QueueStorage) {
  let state: SavedMusicQueue & { ready: boolean; attached: boolean; storageError: boolean; retryingStorage: boolean;
    mediaSourceId?: string; exactCue?: boolean;
    sleep?: { preset: SleepPreset; until?: number } } =
    { entries: [], position: 0, ready: false, attached: false, storageError: false, retryingStorage: false };
  let serial = 0, position = 0, lastSaved = 0, revision = 0;
  // A decoder may be torn down while it is still opening. Its initial
  // rewind is a playback instruction, never a new persisted bookmark.
  let opening: number | undefined;
  let dirty = false, paused = true;
  let alarm: ReturnType<typeof setTimeout> | undefined;
  let loading: Promise<void> | undefined;
  const listeners = new Set<() => void>();
  const notify = () => { for (const listener of listeners) listener(); };
  function storageStatus(status: 'ready' | 'failed' | 'retrying') {
    const storageError = status !== 'ready', retryingStorage = status === 'retrying';
    if (state.storageError === storageError && state.retryingStorage === retryingStorage) return;
    state = { ...state, storageError, retryingStorage };
    notify();
  }
  // The decoder and the reservation use object identity. Materialize the
  // selected occurrence's edits only when saving or leaving it.
  function checkpoint(entry: QueuedTrack, completed = false) {
    if (entry.key !== state.current) return entry;
    const mediaSourceId = state.mediaSourceId;
    if (!entry.track.isAudiobook) return entry.mediaSourceId === mediaSourceId ? entry : { ...entry, mediaSourceId };
    return { ...entry, mediaSourceId, exactCue: !completed && state.exactCue ? true : undefined,
      track: { ...entry.track, position: completed ? 0 : position } };
  }
  function flush() {
    if (!dirty) return;
    dirty = false;
    const saving = ++revision;
    lastSaved = Date.now();
    if (state.storageError) storageStatus('retrying');
    const entries = state.entries.map(entry => checkpoint(entry));
    void storage.saveMusicQueue({ entries, current: state.current, position }).then(() => {
      if (saving === revision) storageStatus('ready');
    }, () => {
      if (saving === revision) { dirty = true; storageStatus('failed'); }
    });
  }
  function disarm() {
    clearTimeout(alarm);
    alarm = undefined;
    if (state.sleep) state = { ...state, sleep: undefined };
  }
  function checkSleep() {
    if (!state.attached || !state.sleep?.until) return false;
    const remaining = state.sleep.until - Date.now();
    if (remaining > 0) return false;
    change(state, false, position);
    return true;
  }
  function schedule() {
    if (!checkSleep() && state.sleep?.until) alarm = setTimeout(schedule, Math.min(60_000, Math.max(1, state.sleep.until - Date.now())));
  }
  function setSleep(preset: SleepPreset) {
    if (!state.attached || !sleepPresets.includes(preset)) return;
    disarm();
    if (preset) state = { ...state, sleep: { preset, until: preset === 'track' ? undefined : Date.now() + preset * 60_000 } };
    schedule();
    notify();
  }
  function change(queue: MusicQueue, attached: boolean, bookmark: number, completed = false, manual = false) {
    if (!attached || !queue.current || (state.sleep?.preset === 'track' && state.current !== queue.current)) disarm();
    // Each occurrence owns its own bookmark even if the same item is queued
    // twice. Never replace the upcoming occurrence held by a live decoder.
    const entries = state.current === queue.current ? queue.entries : queue.entries.map(entry => checkpoint(entry, completed));
    const current = entries.find(entry => entry.key === queue.current);
    const exactCue = current?.track.isAudiobook && (manual || (state.current === queue.current ? state.exactCue : current.exactCue));
    const duration = current?.track.duration;
    position = Math.min(nonnegative(bookmark), duration && duration > 0 ? duration : Infinity);
    opening = attached && current?.track.isAudiobook ? (exactCue ? position : musicResume(current.track, position)) : undefined;
    state = { ...state, entries, exactCue, current: queue.current, mediaSourceId: queue.current === state.current ? state.mediaSourceId : current?.mediaSourceId,
      attached: attached && queue.current !== undefined, position: opening ?? position };
    // A fresh play request must not inherit the previous decoder's pause while it opens.
    paused = !state.attached;
    dirty = true;
    flush();
    notify();
  }
  // Editing other occurrences must preserve the open decoder and its initial seek position.
  function replaceEntries(entries: readonly QueuedTrack[]) {
    state = { ...state, entries };
    dirty = true;
    flush();
    notify();
  }
  function select(key: number) {
    const entry = state.entries.find(item => item.key === key);
    if (!entry || (state.current === key && state.attached)) return;
    const at = key === state.current ? position : entry.track.isAudiobook ? entry.track.position : 0;
    change({ entries: state.entries, current: key }, true, at);
  }
  function step(key: number, direction: -1 | 1, completed = false) {
    const next = stepMusicQueue(state, key, direction);
    if (next !== state) {
      const track = next.entries.find(item => item.key === next.current)?.track;
      // Seeking a paused decoder to its end also emits an ended event.
      change(next, !completed || !paused, track?.isAudiobook ? track.position : 0, completed);
    }
  }
  return {
    snapshot: () => state,
    resumePosition: () => opening ?? position,
    bindEdition(key: number, mediaSourceId: string | undefined) {
      mediaSourceId = edition(mediaSourceId);
      if (!state.attached || key !== state.current || state.mediaSourceId === mediaSourceId) return;
      state = { ...state, mediaSourceId };
      dirty = true;
      flush();
      notify();
    },
    subscribe(listener: () => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    restore() {
      if (!loading && state.storageError) storageStatus('retrying');
      loading ??= storage.loadMusicQueue().then(saved => {
        for (const entry of saved.entries) serial = Math.max(serial, entry.key);
        position = saved.position;
        const selected = saved.entries.find(entry => entry.key === saved.current);
        state = { ...state, ...saved, mediaSourceId: edition(selected?.mediaSourceId), exactCue: selected?.exactCue,
          ready: true, storageError: false, retryingStorage: false };
        notify();
      }, () => {
        loading = undefined;
        storageStatus('failed');
      });
      return loading;
    },
    retain(allowed: ReadonlySet<string>) {
      const entries = state.entries.filter(entry => allowed.has(entry.slotId));
      if (entries.length === state.entries.length) return;
      const current = entries.find(entry => entry.key === state.current)?.key;
      if (current === state.current) replaceEntries(entries);
      else change({ entries, current }, false, 0);
    },
    enqueue(slotId: string, tracks: readonly MusicQueueInput[], start?: number) {
      if (!state.ready || !tracks.length) return;
      const added = tracks.map(({ continueHere: _cue, ...track }) => {
        const mediaSourceId = edition(track.versionId);
        return { key: ++serial, slotId, track, ...(mediaSourceId && { mediaSourceId }) };
      });
      if (start === undefined) replaceEntries([...state.entries, ...added]);
      else if (added[start]) {
        const { key, track } = added[start];
        change({ entries: added, current: key }, true, track.isAudiobook ? track.position : 0);
      }
    },
    select, step, setSleep, checkSleep,
    ended(key: number) {
      if (!state.attached || key !== state.current || checkSleep()) return;
      if (state.sleep?.preset === 'track') change({ entries: state.entries }, false, 0, true);
      else step(key, 1, true);
    },
    move(key: number, to: number) {
      const from = state.entries.findIndex(entry => entry.key === key);
      if (from < 0 || from === to || !Number.isInteger(to) || to < 0 || to >= state.entries.length) return;
      replaceEntries(moved(state.entries, from, to));
    },
    remove(key: number) {
      const next = stepMusicQueue(state, key, 1);
      const entries = next.entries.filter(entry => entry.key !== key);
      if (entries.length === state.entries.length) return;
      if (key === state.current) {
        const following = entries.find(entry => entry.key === next.current)?.track;
        const cue = following?.isAudiobook ? nonnegative(following.position) : 0;
        change({ entries, current: next.current }, state.attached && !paused, cue);
      } else replaceEntries(entries);
    },
    stop() { change({ entries: state.entries, current: undefined }, false, 0); },
    suspend() { if (state.attached) change(state, false, position); },
    seekWhileSuspended(time: number) {
      if (state.current === undefined || state.attached || !Number.isFinite(time) || time < 0) return;
      const duration = state.entries.find(entry => entry.key === state.current)?.track.duration;
      change(state, false, duration !== undefined && duration > 0 ? Math.min(duration, time) : time, false, true);
    },
    observe(key: number, time: number, isPaused: boolean, seeked: boolean) {
      if (!state.attached || key !== state.current || !Number.isFinite(time) || time < 0) return;
      if (opening !== undefined) {
        // Initial metadata and seeked callbacks can both report the same cue.
        if (Math.abs(time - opening) < 0.05) { paused = isPaused; checkSleep(); return; }
        opening = undefined;
        if (state.exactCue) {
          state = { ...state, exactCue: false };
          dirty = true;
          notify();
        }
      }
      const moved = Math.abs(position - time) > 2 || (isPaused && time !== position);
      dirty ||= time !== position;
      position = time;
      if (checkSleep()) return;
      if (seeked || moved || isPaused !== paused || Date.now() - lastSaved >= 5000) flush();
      paused = isPaused;
    },
    dispose() { disarm(); flush(); },
    flush,
  };
}
