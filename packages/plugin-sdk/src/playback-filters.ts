/** One bounded operation per kind per playback. A peaking equalizer precedes compression
 * when both are selected. Plugins supply parameters and source-pixel crop decisions. */
export type PlaybackFilterOperation =
  | { kind: 'resample'; kernel: 'oversample' | 'mitchell' }
  | { kind: 'crop'; intervalMs: number; confirmations: number }
  | { kind: 'compressor'; thresholdDb: number; ratio: number; attackMs: number; releaseMs: number }
  | { kind: 'equalizer'; frequencyHz: number; q: number; gainDb: number };

export type PlaybackFilterKind = PlaybackFilterOperation['kind'];
export interface PlaybackFilterPreset {
  id: string;
  name: string;
  localizedNames?: Readonly<Record<string, string>>;
  group: string;
  localizedGroups?: Readonly<Record<string, string>>;
  operation: PlaybackFilterOperation;
}

/** Peak RGB code per sampled row and column of the unmodified source, in display order. */
export interface VideoEdgeProfile {
  width: number; height: number; pts: number; epoch: number;
  rows: number[]; columns: number[];
}
export interface CropInsets { left: number; top: number; right: number; bottom: number }
export interface PlaybackFilterPlugin {
  listPlaybackFilters(): readonly PlaybackFilterPreset[] | Promise<readonly PlaybackFilterPreset[]>;
  /** Insets on each edge in source pixels. Zero restores the original rectangle. Null means insufficient evidence. */
  detectPlaybackCrop?(preset: string, profile: VideoEdgeProfile): CropInsets | null | Promise<CropInsets | null>;
}
