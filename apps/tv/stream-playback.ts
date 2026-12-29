import type { LibraryStream } from '@mediamanager/app-state/library';
import type { PlaybackLevels } from '@mediamanager/app-state/playback-levels';
import type { LocalRecovery } from '@mediamanager/app-state/playback-recovery';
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

export interface StreamPlayback<State extends StreamClock = StreamClock> {
  stream: LibraryStream;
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
