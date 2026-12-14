export type TrackKind = 'audio' | 'subtitle';

export interface PlaybackTrack {
  kind: TrackKind;
  id: number;
  title: string | null;
  language: string | null;
  selected: boolean;
  forced?: boolean;
  sourceIndex?: number;
}

export interface PlaybackTracks {
  revision: number;
  audioDelayMs?: number;
  subtitleDelayMs?: number;
  tracks: PlaybackTrack[];
  manifest?: import('../../../packages/app-state/src/renditions.ts').NativeManifest;
  chapters?: { start: number; title: string }[];
}
