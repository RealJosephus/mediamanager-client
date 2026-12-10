import type { SourceDirectAudioProfile } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useState } from 'react';
import type { LibraryStream } from './library.ts';
import type { MusicLibraryApi, QueuedTrack } from './music.ts';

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
}

export interface MusicOutput {
  stream: LibraryStream;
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
  return (entry: QueuedTrack, ended: (key: number) => void, reportError: () => void) => {
    let stream: LibraryStream | undefined;
    let closed = false, started = false, position = 0, paused = true, lastReport = 0;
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

type Attempt = { entry: QueuedTrack; revision: number; output?: MusicOutput; failed?: boolean; reportError?: boolean };
export function useMusicPlayback(api: MusicLibraryApi, profiles: readonly SourceDirectAudioProfile[], entry: QueuedTrack | undefined,
  ended: (key: number) => void) {
  const open = useMemo(() => createMusicSessions(api, profiles), [api, profiles]);
  const [revision, setRevision] = useState(0);
  const [attempt, setAttempt] = useState<Attempt>();
  useEffect(() => {
    if (!entry) { setAttempt(undefined); return; }
    let active = true;
    const session = open(entry, ended, () => {
      if (active) setAttempt(previous => previous && { ...previous, reportError: true });
    });
    const failed = () => {
      if (!active) return;
      void session.stop().catch(() => undefined);
      setAttempt({ entry, revision, failed: true });
    };
    void session.ready.then(stream => {
      if (active && stream) setAttempt({ entry, revision, output: { stream, observe: session.observe, failed } });
    }, failed);
    return () => { active = false; void session.stop().catch(() => undefined); };
  }, [open, entry, revision, ended]);
  const current = attempt?.entry === entry && attempt?.revision === revision ? attempt : undefined;
  return { output: current?.output, failed: current?.failed, reportError: current?.reportError,
    retry() { setRevision(value => value + 1); } };
}
