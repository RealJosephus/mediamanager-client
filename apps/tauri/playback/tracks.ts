import type { SubtitleLayout } from '../../../packages/app-state/src/subtitle-layout.ts';

export type TrackKind = 'audio' | 'subtitle';
export type SubtitleCommand =
  | { action: 'select'; id: number }
  | { action: 'delay'; milliseconds: number }
  | { action: 'swap' }
  | { action: 'layout'; layout: SubtitleLayout }
  | { action: 'load'; source: string; title: string; language: string };

/** One opaque payload crosses the language bridges and headset lease. Keep
 * the two URLs separate even when their file names have a common stem. */
export function subtitleSource({ url, vobSub }: { url: string; vobSub?: { url: string; track: number } }) {
  return JSON.stringify({ url, vobSub });
}

export interface PlaybackTrack {
  kind: TrackKind;
  id: number;
  title: string | null;
  language: string | null;
  selected: boolean;
  selectedSecondary?: boolean;
  forced?: boolean;
  sourceIndex?: number;
}

export interface PlaybackTracks {
  revision: number;
  audioDelayMs?: number;
  subtitleDelayMs?: number;
  secondarySubtitleDelayMs?: number;
  subtitleLayout?: SubtitleLayout;
  subtitleCollision?: boolean;
  /** Occupied 30ths of the final picture with dual subtitles. Bit 0 is the top. */
  subtitleRows?: number;
  tracks: PlaybackTrack[];
  manifest?: import('../../../packages/app-state/src/renditions.ts').NativeManifest;
  chapters?: { start: number; title: string }[];
}
