import type { SubtitleLayout } from '../../../packages/app-state/src/subtitle-layout.ts';

export type TrackKind = 'audio' | 'subtitle';
export type SubtitleCommand =
  | import('./subtitle-fonts.ts').FontCommand
  | { action: 'select'; id: number }
  | { action: 'delay'; milliseconds: number }
  | { action: 'swap' }
  | { action: 'layout'; layout: SubtitleLayout }
  | { action: 'load'; source: string; title: string; language: string };

/** One opaque payload crosses the language bridges and headset lease. Keep
 * the two URLs separate even when their file names have a common stem. */
export function subtitleSource({ url, vobSub, format, language }: {
  url: string; vobSub?: { url: string; track: number }; format?: string; language?: string;
}, channel?: number) {
  if (channel !== undefined && format !== 'sami') throw Error('Subtitle format changed');
  const sami = format === 'sami' ? { channel, language } : undefined;
  return JSON.stringify({ url, vobSub, sami });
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
  sami?: { group: number; channel: number };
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

export function embeddedSubtitles(list: PlaybackTracks, attached: ReadonlyMap<number, number>) {
  const external = new Set(attached.values());
  return list.tracks.filter(track => track.kind === 'subtitle' && !track.sami && !external.has(track.id));
}

// Only the default channel has a provider index. Other channels refer to
// the same authorized document and must never become server stream IDs.
export interface SamiChoice { index: number; channel: number; defaultChannel: number }

export function samiChoice(list: PlaybackTracks, attached: ReadonlyMap<number, number>, id: number | undefined): SamiChoice | undefined {
  const selected = list.tracks.find(track => track.kind === 'subtitle' && track.id === id)?.sami;
  if (!selected) return;
  for (const [index, owner] of attached) {
    const file = list.tracks.find(track => track.kind === 'subtitle' && track.id === owner)?.sami;
    if (file?.group === selected.group) return { index, channel: selected.channel, defaultChannel: file.channel };
  }
}

/** Rebuild the provider binding even when a sibling is restored first on
 * a new surface. Only channel ordinals survive the decoder revision. */
export function samiOwner(list: PlaybackTracks, id: number, choice: SamiChoice) {
  const selected = list.tracks.find(track => track.kind === 'subtitle' && track.id === id)?.sami;
  if (selected?.channel !== choice.channel) throw Error('SAMI channel unavailable');
  const file = list.tracks.find(track => track.kind === 'subtitle' && track.sami?.group === selected.group &&
    track.sami.channel === choice.defaultChannel);
  if (!file) throw Error('SAMI source unavailable');
  return file.id;
}
