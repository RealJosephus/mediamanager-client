import type { LibraryStream } from '@mediamanager/app-state/library';
import type { PlaybackLevels } from '@mediamanager/app-state/playback-levels';
import { mediaFailureCode, type LocalRecovery } from '@mediamanager/app-state/playback-recovery';
import type { TrackDelays as Delays } from '@mediamanager/app-state/track-delay';
import type { ManifestSubtitle, SubtitleLayout, SubtitlePair } from '@mediamanager/app-state/subtitle-layout';
import type { QualityOption } from '@mediamanager/plugin-sdk';
import type { SamiChoice } from '../tauri/playback/tracks';

// Local decoder state only. The receiver and the server continue to see the primary stream index.
export type TrackDelays = Delays & {
  secondaryIndex?: number; layout?: SubtitleLayout; confirmedPrimary?: number;
  samiPrimary?: SamiChoice; samiSecondary?: SamiChoice;
  manifestPrimary?: ManifestSubtitle; manifestSecondary?: ManifestSubtitle;
};

export interface StreamClock {
  time: number;
  timeAvailable?: boolean;
  duration: number;
  paused: boolean;
  ended: boolean;
  levels?: PlaybackLevels;
  rendition?: QualityOption;
  buffering?: boolean;
  /** AVKit dismissed the presentation. Report its last clock without
   * automatically starting the next episode behind the TV home screen. */
  pictureClosed?: boolean;
}

// A seek can be accepted before its timestamp is known. Carry the last
// playable position through buffering and output replacement, including an
// intervening Stop or quality change. A settled zero is a real rewind.
export function streamSample<T extends StreamClock>(state: T, previous: T | undefined, initial: number): T {
  const ready = state.timeAvailable !== false && !state.buffering && Number.isFinite(state.time) && state.time >= 0;
  const duration = Number.isFinite(state.duration) && state.duration > 0 ? state.duration : previous?.duration ?? 0;
  return ready && duration === state.duration ? state : { ...state, time: ready ? state.time : previous?.time ?? initial, duration };
}

// A paused seek may be the last command before suspension, with no following
// play/pause event to force a report ahead of the normal heartbeat.
export function playbackChanged(state: StreamClock, previous?: StreamClock) {
  return !previous || state.paused !== previous.paused || state.levels?.volume !== previous.levels?.volume
    || state.levels?.muted !== previous.levels?.muted || (state.paused && !state.ended && state.time !== previous.time);
}

// A decoder can reach the current end of a recording before the source has
// archived it. This is a stop at the last sample, never a completed title.
export function reportClock(state: StreamClock | undefined, initial: number, onDemand: boolean) {
  const completed = onDemand && !!state?.ended;
  const duration = onDemand && state && Number.isFinite(state.duration) && state.duration > 0 ? state.duration : undefined;
  const position = completed && duration !== undefined ? duration : state?.time ?? initial;
  return { position, duration, completed, paused: state?.paused ?? true };
}

export function canReplaceStream(stream: Pick<LibraryStream, 'isLive' | 'protectedContent'>,
  onDemand: boolean, protectedContent?: boolean) {
  return onDemand && !stream.isLive && !stream.protectedContent && !protectedContent;
}

// Protection may be declared on the title or on the negotiated stream. A
// fresh signed address for that stream cannot relax the original restriction.
export function protectedStream(stream: LibraryStream, protectedContent?: boolean): LibraryStream {
  return protectedContent && !stream.protectedContent ? { ...stream, protectedContent: true } : stream;
}

// The server route is an alternative for a failed initial media open. An
// HTTP response belongs to the source's retry policy, including 408 and 5xx.
export function startupFallback(stream: LibraryStream, reason: unknown, controlled: boolean, growing?: boolean) {
  if (!stream.fallbackUrl || controlled || stream.accessSignal?.aborted || !canReplaceStream(stream, !growing)) return;
  if (reason && typeof reason === 'object' && 'status' in reason && typeof reason.status === 'number' && reason.status >= 400) return;
  const code = mediaFailureCode(reason);
  if (code === 'media-open' || code === 'media-format') return stream.fallbackUrl;
}

export interface StreamPlayback<State extends StreamClock = StreamClock> {
  stream: LibraryStream;
  growingRecording?: boolean;
  pictureActive?(active: boolean): void;
  failed?(reason?: unknown, delays?: TrackDelays, levels?: PlaybackLevels): void;
  localRecovery?: LocalRecovery;
  beginSeek?(): () => void;
  refreshStream?(id: string, deadline: number): Promise<LibraryStream>;
  liveMedia?(id: string): Promise<import('@mediamanager/plugin-sdk').SourceLiveMedia | undefined>;
  position: number;
  paused?: boolean;
  levels?: PlaybackLevels;
  delays?: TrackDelays;
  restoreAudio?: number;
  restoreSubtitle?: number;
  saveSubtitlePair?(value: SubtitlePair | null): Promise<void>;
  restoreRendition?: QualityOption;
  switchStream?(change: { qualityId: string; audioIndex?: never } | { audioIndex: number; qualityId?: never },
    delays: TrackDelays, levels?: PlaybackLevels): Promise<void>;
  observe(state: State, tracks: () => Promise<{ audio?: number; subtitle?: number }>): void;
}
