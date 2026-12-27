import type { SourceDirectAudioProfile } from '@mediamanager/plugin-sdk';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { watchStreamLease } from './stream-lease.ts';
import { mediaFailureCode, PlaybackRecovery } from './playback-recovery.ts';
import type { LibraryStream } from './library.ts';
import { receiverHasNext, type ReceivedAudio } from './playback-receiver.ts';
import type { MusicLibraryApi, QueuedTrack, useMusicLibrary } from './music.ts';
import { useTrackLyrics } from './music-lyrics.ts';

export { musicProfiles } from './music-profiles.ts';

export interface MusicClock {
  time: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  seekable?: boolean;
}

/** Map a trimmed stream's decoder clock onto the full track exactly once. */
export function musicTrackClock<T extends MusicClock>(state: T, stream: LibraryStream, duration: number): T {
  const offset = (stream.timelineStartMs ?? 0) / 1000;
  if (!offset && stream.playMethod !== 'Transcode') return state;
  return { ...state, time: state.time + offset,
    duration: duration > 0 ? duration : state.duration > 0 ? state.duration + offset : state.duration };
}

/** A progressive transcode cannot honor an initial HTTP seek. Once packets
 * arrive, mpv can still seek within its in-memory demuxer cache. Keep output
 * paused until the same decoder actually reaches the requested sample. */
export async function alignMusicDecoder<T extends { trackRevision?: number; buffering?: boolean; time: number; paused: boolean; error?: string }>(
  target: number, clock: T, active: () => boolean, seek: (seconds: number) => Promise<void>, read: () => Promise<T>,
  wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
): Promise<T> {
  const revision = clock.trackRevision;
  if (!revision || !Number.isFinite(target) || target < 0) throw Error('request');
  for (let attempt = 0; attempt < 80; attempt++) {
    if (!active() || clock.trackRevision !== revision) throw Error('playback');
    if (clock.error) throw Error(mediaFailureCode(clock.error) ?? 'playback');
    if (!clock.paused) throw Error('playback');
    if (!clock.buffering && Math.abs(clock.time - target) < 0.05) return clock;
    if (!clock.buffering && attempt % 4 === 0) await seek(target);
    await wait(125);
    if (!active()) throw Error('playback');
    clock = await read();
  }
  throw Error('playback');
}

type MusicSelection = { qualityId?: string; mediaSourceId?: string };

export type MusicDecoderClock = MusicClock & { trackRevision?: number; musicFrom?: number | null };
export type QueueMusic = (revision: number, url: string, gainDb: number, upcoming?: QueuedTrack, sourcePluginId?: string) => Promise<void>;

/** Constrain catalog metadata before using it as a level control. A measured
 * peak limits the static gain. The sink still guards against unexpected peaks. */
export function musicGainDb({ replayGainDb, peak }: Pick<QueuedTrack['track'], 'replayGainDb' | 'peak'>) {
  if (typeof replayGainDb !== 'number' || !Number.isFinite(replayGainDb)) return 0;
  let db = replayGainDb;
  if (db > 0 && typeof peak === 'number' && Number.isFinite(peak) && peak > 0) db = Math.min(db, 20 * Math.log10(0.98 / peak));
  return Math.max(-24, Math.min(24, db));
}
export interface MusicOutput {
  /** Stable only while the same audio device is advancing the queue. */
  decoderId: string;
  advance(clock: MusicDecoderClock, enqueue: QueueMusic): boolean;
  selectQuality(id: string): void;
  reposition?(position: number): void;
  stream: LibraryStream;
  startTime: number;
  paused?: boolean;
  observe(state: MusicClock, seeked?: boolean): void;
  failed(reason?: unknown): void;
}

/** Serialize preparing, reporting and closing sessions, including skips while negotiation is in flight. */
export function createMusicSessions(api: Pick<MusicLibraryApi, 'prepareTrack' | 'update'>, profiles: readonly SourceDirectAudioProfile[],
  receiver?: ReceivedAudio) {
  let lane = Promise.resolve();
  function run<T>(work: () => Promise<T>) {
    const operation = lane.then(work);
    lane = operation.then(() => undefined, () => undefined);
    return operation;
  }
  return (entry: QueuedTrack, ended: (key: number) => void, reportError: () => void, startTime = 0, selection?: MusicSelection, prefetch = false) => {
    let stream: LibraryStream | undefined;
    let closed = false, started = false, position = startTime, paused = true, lastReport = 0;
    let reportsInFlight = 0;
    let stopping: Promise<void> | undefined;
    let detach: (() => void) | undefined;
    const ready = run(async () => {
      if (closed) return;
      const duration = entry.track.duration;
      const edition = selection?.mediaSourceId ?? entry.mediaSourceId;
      stream = await api.prepareTrack(entry.track.id, profiles, entry.slotId, { ...selection, ...edition && { mediaSourceId: edition },
        ...(prefetch ? { prefetch: true } : {}), positionMs: position * 1000,
        trackDurationMs: duration > 0 && Number.isFinite(duration) ? duration * 1000 : undefined });
      return closed ? undefined : stream;
    });
    function stop(completed = false) {
      closed = true;
      stopping ??= run(async () => {
        if (stream) await api.update(stream.id, 'stop', position, paused, { audio: stream.audioIndex }, completed, undefined, receiver?.snapshot());
      }).finally(detach);
      return stopping;
    }
    function report(event: 'start' | 'progress') {
      if (closed || !stream || event === 'progress' && !started) return;
      const id = stream.id, at = position, isPaused = paused, audio = stream.audioIndex;
      const output = receiver?.snapshot();
      lastReport = Date.now();
      started = true;
      reportsInFlight++;
      void run(() => api.update(id, event, at, isPaused, { audio }, false, undefined, output))
        .catch(reportError).finally(() => { reportsInFlight--; });
    }
    detach = receiver?.bindSession({ stop, progress: () => report('progress') });
    function observe(state: MusicClock, seeked = false) {
      if (closed || !stream) return;
      const duration = state.duration > 0 && Number.isFinite(state.duration) ? state.duration : entry.track.duration;
      const time = state.ended && duration > 0 ? duration : state.time;
      const pauseChanged = paused !== state.paused;
      const moved = seeked || (paused && state.paused && time !== position) || Math.abs(time - position) > 2;
      position = Number.isFinite(time) ? Math.max(0, time) : position;
      paused = state.paused;
      const now = Date.now();
      const event = !started && (!paused || state.ended) ? 'start'
        : started && !state.ended && (pauseChanged || moved ||
          (!paused && !reportsInFlight && now - lastReport >= (receiver ? 3000 : 10_000))) ? 'progress' : undefined;
      if (event) report(event);
      if (state.ended) {
        void stop(true).catch(reportError);
        ended(entry.key);
      }
    }
    function complete() {
      if (entry.track.duration > 0) position = entry.track.duration;
      return stop(true);
    }
    return { ready, observe, stop, complete };
  };
}

type TrackSession = ReturnType<ReturnType<typeof createMusicSessions>>;
type QueueControls = ReturnType<typeof useMusicLibrary>['controls'];
type PreparedTrack = { entry: QueuedTrack; session: TrackSession; stream: LibraryStream };

function queueable(stream: LibraryStream) {
  return !stream.accessSignal?.aborted && !stream.isLive && !stream.protectedContent && stream.expiresAtMs === undefined && !stream.separateVideo
    && !stream.isHls && stream.hasAudio && /^https?:\/\//i.test(stream.url);
}

/** Own exactly one future occurrence. A decoder change unrelated to the
 * reservation must never consume the next song or its reporting session. */
export function musicSuccessor(entry: QueuedTrack, queue: Pick<QueueControls, 'snapshot' | 'subscribe'>,
  reserve: (entry: QueuedTrack) => TrackSession, release: (session: TrackSession) => void,
  promote: (track: PreparedTrack, clock: MusicDecoderClock) => void, fail: () => void) {
  let revision = 0, closed = false, write: QueueMusic | undefined;
  let requested: QueuedTrack | undefined, waiting: TrackSession | undefined;
  let prepared: PreparedTrack | undefined;
  let unwatch: (() => void) | undefined;
  let chain = Promise.resolve();
  function send(id: number, gainDb: number, track?: PreparedTrack) {
    const enqueue = write!;
    const operation = chain.then(() => {
      if (id !== revision) return;
      if (!track) return enqueue(id, '', gainDb);
      // Another bridge command may have held this write while the account,
      // occurrence, sleep timer or decoder changed. Do not hand a retired
      // address to the decoder, even briefly before the next withdrawal.
      if (closed || waiting !== track.session || following() !== track.entry || track.stream.accessSignal?.aborted) return;
      prepared = track;
      return enqueue(id, track.stream.url, gainDb, track.entry, track.stream.sourcePluginId);
    });
    chain = operation.catch(() => undefined);
    return operation;
  }
  function following() {
    const state = queue.snapshot();
    if (!state.attached || state.current !== entry.key || state.sleep?.preset === 'track') return;
    const index = state.entries.findIndex(item => item.key === entry.key);
    const next = index < 0 ? undefined : state.entries[index + 1];
    // Spoken-word resumes need a nonzero opening cue.
    return next?.track.isAudiobook && next.track.position > 0 ? undefined : next;
  }
  function cancel(withdraw: boolean) {
    const session = waiting, issued = prepared;
    unwatch?.();
    unwatch = undefined;
    requested = undefined;
    waiting = undefined;
    prepared = undefined;
    if (!session) return;
    if (withdraw && issued && revision && write) {
      const id = revision;
      void send(id, 0).catch(() => { if (!closed && revision === id) fail(); });
    }
    release(session);
  }
  function reconcile() {
    if (closed || !revision || !write) return;
    const next = following();
    if (requested === next) return;
    cancel(true);
    if (!next) return;
    requested = next;
    const session = waiting = reserve(next);
    const id = revision;
    void session.ready.then(async stream => {
      if (closed || waiting !== session || !stream) return;
      if (!queueable(stream) || stream.timelineStartMs) throw Error('unsupported');
      const access = stream.accessSignal;
      if (access) {
        const revoked = () => {
          if (closed || waiting !== session) return;
          cancel(true);
          requested = next;
        };
        access.addEventListener('abort', revoked, { once: true });
        unwatch = () => access.removeEventListener('abort', revoked);
      }
      await send(id, musicGainDb(next.track), { entry: next, session, stream });
    }).catch(() => {
      // An unsupported source or a rejected prefetch retains ordinary end-of-track negotiation.
      if (waiting === session) {
        // A bridge can reject after the player accepted the entry. Withdraw
        // it and avoid retrying the same reservation on unrelated edits.
        cancel(true);
        requested = next;
      }
    });
  }
  const unsubscribe = queue.subscribe(reconcile);
  return {
    advance(clock: MusicDecoderClock, enqueue: QueueMusic) {
      if (closed) return true;
      if (!clock.trackRevision) return !!waiting && !clock.ended;
      if (revision && revision !== clock.trackRevision && clock.musicFrom === revision) {
        if (!prepared || prepared.entry !== following() || prepared.stream.accessSignal?.aborted) { fail(); return true; }
        const next = prepared;
        closed = true;
        unsubscribe();
        unwatch?.();
        unwatch = undefined;
        prepared = undefined;
        waiting = undefined;
        promote(next, clock);
        return true;
      }
      if (revision !== clock.trackRevision) {
        cancel(false);
        revision = clock.trackRevision;
        write = enqueue;
        // Enter music mode even for a one-song queue, including ReplayGain peak protection.
        void send(revision, musicGainDb(entry.track)).catch(() => undefined);
        reconcile();
      }
      return false;
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe();
      cancel(true);
    },
  };
}

type Attempt = { entry: QueuedTrack; revision: number; output?: MusicOutput; failed?: 'playback-limit' | 'playback-failed'; reportError?: boolean };
export function useMusicPlayback(api: Pick<MusicLibraryApi, 'prepareTrack' | 'refreshStream' | 'update' | 'retainPlaybackStop'>, profiles: readonly SourceDirectAudioProfile[],
  entry: QueuedTrack | undefined, ended: (key: number) => void, controls?: ReturnType<typeof useMusicLibrary>['controls'],
  receiver?: ReceivedAudio) {
  const open = useMemo(() => createMusicSessions(api, profiles, receiver), [api, profiles, receiver]);
  const [revision, setRevision] = useState(0);
  const [attempt, setAttempt] = useState<Attempt>();
  const carried = useRef<(PreparedTrack & { previous: MusicOutput; clock: MusicDecoderClock }) | undefined>(undefined);
  const requested = useRef<{ entry: QueuedTrack; time: number; paused: boolean; selection: MusicSelection;
    recovery?: PlaybackRecovery } | undefined>(undefined);
  useLayoutEffect(() => {
    const transition = carried.current;
    carried.current = undefined;
    if (transition && transition.entry !== entry) {
      const done = transition.session.stop().catch(() => undefined);
      api.retainPlaybackStop?.(done);
    }
    const adopted = transition && transition.entry === entry ? transition : undefined;
    if (!entry) { requested.current = undefined; setAttempt(undefined); return; }
    if (requested.current?.entry !== entry) requested.current = undefined;
    const resume = requested.current;
    const recovery = resume?.recovery ?? new PlaybackRecovery();
    let active = true;
    const startTime = resume?.time ?? controls?.resumePosition() ?? receiver?.position ?? 0;
    let currentTime = adopted?.clock.time ?? startTime, paused = adopted?.clock.paused ?? resume?.paused ?? false;
    let successor: ReturnType<typeof musicSuccessor> | undefined;
    function release(unused: TrackSession) {
      const stopped = unused.stop().catch(() => undefined);
      api.retainPlaybackStop?.(stopped);
    }
    let cancelLease: (() => void) | undefined;
    const saved = controls?.snapshot();
    const selection = resume?.selection ?? (saved?.current === entry.key && saved.mediaSourceId
      ? { mediaSourceId: saved.mediaSourceId } : undefined);
    const session = adopted?.session ?? open(entry, ended, () => {
      if (active) setAttempt(previous => previous && { ...previous, reportError: true });
    }, startTime, selection);
    const failed = (reason?: unknown) => {
      if (!active) return;
      active = false;
      cancelLease?.();
      successor?.close();
      void session.stop().catch(() => undefined);
      setAttempt({ entry, revision, failed: reason instanceof Error && reason.message === 'playback-limit' ? 'playback-limit' : 'playback-failed' });
    };
    let generation = 0;
    function play(stream: LibraryStream | undefined) {
      if (!active || !stream || !entry) return;
      successor?.close();
      successor = undefined;
      const token = ++generation;
      controls?.bindEdition(entry.key, stream.mediaSourceId);
      const lease = watchStreamLease(stream, api.refreshStream, play, failed);
      cancelLease = lease.close;
      if (!active) return;
      const currentEntry = entry;
      function reopen(qualityId: string, time: number, continuation?: PlaybackRecovery) {
        if (!active || generation !== token || !stream || !Number.isFinite(time) || time < 0
          || !stream.qualities.some(option => option.id === qualityId)) return;
        active = false;
        cancelLease?.();
        requested.current = { entry: currentEntry, time, paused, recovery: continuation,
          selection: { qualityId, mediaSourceId: stream.mediaSourceId } };
        setRevision(value => value + 1);
      }
      const offset = (stream.timelineStartMs ?? 0) / 1000;
      const output: MusicOutput = { stream, decoderId: adopted?.previous.decoderId ?? stream.id + ':' + token, startTime: Math.max(0, currentTime - offset), paused,
        advance(clock, enqueue) {
          if (!active || generation !== token) return true;
          if (!controls || !queueable(stream)) return false;
          successor ??= musicSuccessor(currentEntry, controls,
            next => open(next, ended, () => {
              setAttempt(previous => previous?.entry === next ? { ...previous, reportError: true } : previous);
            }, 0, undefined, true), release,
            (next, clock) => {
              active = false;
              cancelLease?.();
              const stopped = session.complete().catch(() => undefined);
              api.retainPlaybackStop?.(stopped);
              carried.current = { ...next, previous: output, clock };
              ended(currentEntry.key);
            }, failed);
          return successor.advance(clock, enqueue);
        },
        selectQuality(id) { if (id !== stream.selectedQualityId) reopen(id, currentTime); },
        reposition: (offset > 0 || stream.playMethod === 'Transcode') && stream.qualities.some(option => option.id === stream.selectedQualityId)
          ? time => reopen(stream.selectedQualityId, time) : undefined,
        failed(reason) {
          if (!active || token !== generation) return;
          const retry = recovery.nextMusic(stream, reason);
          if (retry) reopen(retry.qualityId, currentTime, recovery);
          else failed(reason);
        },
        observe(state, seeked = false) {
          if (!active || generation !== token) return;
          if (!state.ended) {
            lease.check();
            if (!active) return;
            recovery.observe(state.time, state.paused || !!seeked, Date.now());
            if (Number.isFinite(state.time)) currentTime = Math.max(0, state.time);
            paused = state.paused;
            if (requested.current?.entry === entry) {
              requested.current.time = currentTime;
              requested.current.paused = paused;
            }
            controls?.observe(entry.key, state.time, state.paused, seeked);
          } else cancelLease?.();
          session.observe(state, seeked);
        } };
      setAttempt({ entry, revision, output });
      if (adopted) output.observe(musicTrackClock(adopted.clock, stream, entry.track.duration));
    }
    if (adopted) play(adopted.stream);
    else void session.ready.then(play, failed);
    return () => {
      active = false;
      cancelLease?.();
      successor?.close();
      const done = session.stop().catch(() => undefined);
      api.retainPlaybackStop?.(done);
    };
  }, [api, open, entry, revision, ended, controls, receiver]);
  useLayoutEffect(() => () => {
    if (carried.current) {
      const done = carried.current.session.stop().catch(() => undefined);
      api.retainPlaybackStop?.(done);
      carried.current = undefined;
    }
  }, [api]);
  const current = attempt?.entry === entry && attempt?.revision === revision ? attempt : undefined;
  // Keep the existing surface mounted through the layout effect that adopts the next session.
  const transitioning = carried.current && carried.current.entry === entry ? carried.current.previous : undefined;
  return { output: current?.output ?? transitioning, failed: current?.failed, reportError: current?.reportError,
    retry() {
      if (requested.current && requested.current.entry === entry) requested.current.recovery = undefined;
      setRevision(value => value + 1);
    } };
}

/** A foreground video takes the output while its route is actually playing. Browsing keeps the music session alive. */
export const ForegroundPlayback = createContext<() => () => void>(() => () => {});

export function usePlaybackPriority() {
  const [owners, setOwners] = useState(0);
  const claim = useCallback(() => {
    setOwners(n => n + 1);
    return () => setOwners(n => n - 1);
  }, []);
  return { occupied: owners > 0, claim };
}

export function useForegroundPlayback(active: boolean) {
  const claim = useContext(ForegroundPlayback);
  useLayoutEffect(() => { if (active) return claim(); }, [claim, active]);
}

export function useReceiverListening(api: Pick<MusicLibraryApi, 'prepareTrack' | 'refreshStream' | 'update' | 'retainPlaybackStop' | 'lyrics'>,
  profiles: readonly SourceDirectAudioProfile[], clip: ReceivedAudio, current: () => boolean, clear: () => void) {
  const [reading, setReading] = useState(false);
  const view = useRef({ current, clear });
  view.current = { current, clear };
  const stop = useCallback(() => {
    if (!view.current.current()) return;
    const done = () => { if (view.current.current()) view.current.clear(); };
    const stopped = clip.stop().then(done, done);
    api.retainPlaybackStop?.(stopped);
  }, [api, clip]);
  const ended = useCallback(() => {
    if (!view.current.current()) return;
    if (!receiverHasNext(clip.queue)) { stop(); return; }
    // The last occurrence may disappear while an earlier command is resolving.
    void clip.receiver.advance(() => view.current.current()).finally(stop);
  }, [clip, stop]);
  const player = useMusicPlayback(api, profiles, clip.entry, ended, undefined, clip);
  const readingLyrics = reading && !clip.entry.track.isAudiobook;
  const lyrics = useTrackLyrics(api, clip.entry, player.output?.stream.mediaSourceId ?? clip.entry.mediaSourceId,
    readingLyrics && (!!player.output || !!player.failed));
  const step = (direction: 'previous' | 'next') => () => {
    void clip.receiver.advance(() => view.current.current(), direction);
  };
  return { player, readingLyrics, lyrics, clip, stop,
    previous: clip.queue.index > 0 ? step('previous') : undefined,
    next: receiverHasNext(clip.queue) ? step('next') : undefined,
    openLyrics() { setReading(true); },
    closeLyrics() { setReading(false); },
  };
}

export function useMusicListening(api: MusicLibraryApi, profiles: readonly SourceDirectAudioProfile[], library: ReturnType<typeof useMusicLibrary>,
  expanded: boolean, expand: (value: boolean) => void, occupied: boolean) {
  const { current, controls, attached, mediaSourceId } = library;
  const [reading, setReading] = useState(false);
  useLayoutEffect(() => {
    if (occupied) {
      controls.suspend();
      if (expanded) expand(false);
    }
  }, [occupied, controls, expanded, expand]);
  const player = useMusicPlayback(api, profiles, attached && !occupied ? current : undefined, controls.ended, controls);
  const readingLyrics = !!current && !current.track.isAudiobook && expanded && reading;
  const lyrics = useTrackLyrics(api, current, mediaSourceId, readingLyrics && (!attached || !!player.output || !!player.failed));
  useEffect(() => { if (!current || current.track.isAudiobook) setReading(false); }, [current]);
  return { player, readingLyrics, lyrics,
    openLyrics() { setReading(true); expand(true); },
    closeLyrics() { setReading(false); },
    openQueue() { setReading(false); library.chooseShelf('queue'); expand(true); },
    minimize() { setReading(false); expand(false); },
  };
}
