import type { LibraryStream } from '@mediamanager/app-state/library';
import type { PlaybackLevels } from '@mediamanager/app-state/playback-levels';
import type { LocalRecovery } from '@mediamanager/app-state/playback-recovery';
import type { TrackDelays } from '@mediamanager/app-state/track-delay';
import type { QualityOption } from '@mediamanager/plugin-sdk';

export interface StreamClock {
  time: number;
  duration: number;
  paused: boolean;
  ended: boolean;
  levels?: PlaybackLevels;
  rendition?: QualityOption;
  buffering?: boolean;
}

export interface StreamPlayback<State extends StreamClock = StreamClock> {
  stream: LibraryStream;
  failed?(reason?: unknown, delays?: TrackDelays, levels?: PlaybackLevels): void;
  localRecovery?: LocalRecovery;
  beginSeek?(): () => void;
  refreshStream?(id: string, deadline: number): Promise<LibraryStream>;
  position: number;
  paused?: boolean;
  levels?: PlaybackLevels;
  delays?: TrackDelays;
  restoreAudio?: number;
  restoreSubtitle?: number;
  restoreRendition?: QualityOption;
  switchStream?(change: { qualityId: string; audioIndex?: never } | { audioIndex: number; qualityId?: never },
    delays: TrackDelays, levels?: PlaybackLevels): Promise<void>;
  observe(state: State, tracks: () => Promise<{ audio?: number; subtitle?: number }>): void;
}
