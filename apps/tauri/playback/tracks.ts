export type TrackKind = 'audio' | 'subtitle';

export interface PlaybackTrack {
  kind: TrackKind;
  id: number;
  title: string | null;
  language: string | null;
  selected: boolean;
  sourceIndex?: number;
}

export interface PlaybackTracks {
  revision: number;
  tracks: PlaybackTrack[];
  chapters?: { start: number; title: string }[];
}
