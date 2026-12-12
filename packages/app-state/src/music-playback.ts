import type { SourceDirectAudioProfile } from '@mediamanager/plugin-sdk';
import { createContext, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useState } from 'react';
import { watchStreamLease } from './stream-lease.ts';
import type { LibraryStream } from './library.ts';
import type { MusicLibraryApi, QueuedTrack, useMusicLibrary } from './music.ts';
import { useTrackLyrics } from './music-lyrics.ts';

export const musicProfiles: readonly SourceDirectAudioProfile[] = [
  { contentType: 'audio/mpeg', containers: ['mp3'], audioCodecs: ['mp3'] },
  { contentType: 'audio/aac', containers: ['aac', 'adts'], audioCodecs: ['aac'] },
  { contentType: 'audio/mp4; codecs="mp4a.40.2"', containers: ['m4a', 'mp4', 'mov'], audioCodecs: ['aac'] },
  { contentType: 'audio/mp4; codecs="alac"', containers: ['m4a', 'mp4', 'mov'], audioCodecs: ['alac'] },
  { contentType: 'audio/flac', containers: ['flac'], audioCodecs: ['flac'] },
  { contentType: 'audio/ogg; codecs="opus"', containers: ['opus', 'ogg'], audioCodecs: ['opus'] },
  { contentType: 'audio/ogg; codecs="vorbis"', containers: ['ogg', 'oga'], audioCodecs: ['vorbis'] },
  { contentType: 'audio/webm; codecs="opus"', containers: ['webm'], audioCodecs: ['opus'] },
  { contentType: 'audio/wav', containers: ['wav'], audioCodecs: ['pcm_s16le', 'pcm_s24le', 'pcm_s32le', 'pcm_f32le', 'pcm_u8'] },
];

export interface MusicClock {
  time: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  seekable?: boolean;
}

export interface MusicOutput {
  stream: LibraryStream;
  startTime: number;
  paused?: boolean;
  observe(state: MusicClock, seeked?: boolean): void;
  failed(): void;
}

/** Serialize preparing, reporting and closing sessions, including skips while negotiation is in flight. */
export function createMusicSessions(api: Pick<MusicLibraryApi, 'prepareTrack' | 'update'>, profiles: readonly SourceDirectAudioProfile[]) {
  let lane = Promise.resolve();
  function run<T>(work: () => Promise<T>) {
    const operation = lane.then(work);
    lane = operation.then(() => undefined, () => undefined);
    return operation;
  }
  return (entry: QueuedTrack, ended: (key: number) => void, reportError: () => void, startTime = 0) => {
    let stream: LibraryStream | undefined;
    let closed = false, started = false, position = startTime, paused = true, lastReport = 0;
    let reportsInFlight = 0;
    let stopping: Promise<void> | undefined;
    const ready = run(async () => {
      if (closed) return;
      stream = await api.prepareTrack(entry.track.id, profiles, entry.slotId);
      return closed ? undefined : stream;
    });
    function stop(completed = false) {
      closed = true;
      stopping ??= run(async () => {
        if (stream) await api.update(stream.id, 'stop', position, paused, { audio: stream.audioIndex }, completed);
      });
      return stopping;
    }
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
        : started && !state.ended && (pauseChanged || moved || (!paused && !reportsInFlight && now - lastReport >= 10_000)) ? 'progress' : undefined;
      if (event) {
        const id = stream.id, at = position, isPaused = paused, audio = stream.audioIndex;
        lastReport = now;
        started = true;
        reportsInFlight++;
        void run(() => api.update(id, event, at, isPaused, { audio })).catch(reportError).finally(() => { reportsInFlight--; });
      }
      if (state.ended) {
        void stop(true).catch(reportError);
        ended(entry.key);
      }
    }
    return { ready, observe, stop };
  };
}

type Attempt = { entry: QueuedTrack; revision: number; output?: MusicOutput; failed?: 'playback-limit' | 'playback-failed'; reportError?: boolean };
export function useMusicPlayback(api: Pick<MusicLibraryApi, 'prepareTrack' | 'refreshStream' | 'update' | 'retainPlaybackStop'>, profiles: readonly SourceDirectAudioProfile[],
  entry: QueuedTrack | undefined, ended: (key: number) => void, controls?: ReturnType<typeof useMusicLibrary>['controls']) {
  const open = useMemo(() => createMusicSessions(api, profiles), [api, profiles]);
  const [revision, setRevision] = useState(0);
  const [attempt, setAttempt] = useState<Attempt>();
  useLayoutEffect(() => {
    if (!entry) { setAttempt(undefined); return; }
    let active = true;
    const startTime = controls?.resumePosition() ?? 0;
    let currentTime = startTime, paused = false;
    let cancelLease: (() => void) | undefined;
    const session = open(entry, ended, () => {
      if (active) setAttempt(previous => previous && { ...previous, reportError: true });
    }, startTime);
    const failed = (reason?: unknown) => {
      if (!active) return;
      active = false;
      cancelLease?.();
      void session.stop().catch(() => undefined);
      setAttempt({ entry, revision, failed: reason instanceof Error && reason.message === 'playback-limit' ? 'playback-limit' : 'playback-failed' });
    };
    let generation = 0;
    function play(stream: LibraryStream | undefined) {
      if (!active || !stream || !entry) return;
      const token = ++generation;
      controls?.bindEdition(entry.key, stream.mediaSourceId);
      cancelLease = watchStreamLease(stream, api.refreshStream, play, failed);
      setAttempt({ entry, revision, output: { stream, startTime: currentTime, paused,
        failed: () => { if (token === generation) failed(); },
        observe(state, seeked = false) {
          if (!active || generation !== token) return;
          if (!state.ended) {
            if (Number.isFinite(state.time)) currentTime = Math.max(0, state.time);
            paused = state.paused;
            controls?.observe(entry.key, state.time, state.paused, seeked);
          } else cancelLease?.();
          session.observe(state, seeked);
        } } });
    }
    void session.ready.then(play, failed);
    return () => {
      active = false;
      cancelLease?.();
      const done = session.stop().catch(() => undefined);
      api.retainPlaybackStop?.(done);
    };
  }, [api, open, entry, revision, ended, controls]);
  const current = attempt?.entry === entry && attempt?.revision === revision ? attempt : undefined;
  return { output: current?.output, failed: current?.failed, reportError: current?.reportError,
    retry() { setRevision(value => value + 1); } };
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
  const readingLyrics = !!current && expanded && reading;
  const lyrics = useTrackLyrics(api, current, mediaSourceId, readingLyrics && (!attached || !!player.output || !!player.failed));
  useEffect(() => { if (!current) setReading(false); }, [current]);
  return { player, readingLyrics, lyrics,
    openLyrics() { setReading(true); expand(true); },
    closeLyrics() { setReading(false); },
    openQueue() { setReading(false); library.chooseShelf('queue'); expand(true); },
    minimize() { setReading(false); expand(false); },
  };
}
