import type { QualityOption, SourcePreparedStream, SourceQualityTier, SourceVideoRepresentation } from '@mediamanager/plugin-sdk';
import type { useMessages } from '@mediamanager/i18n/react';
import { matchingTier } from './quality-preferences.ts';

export function qualityLabel(entry: QualityOption, t: ReturnType<typeof useMessages>) {
  return entry.original ? t('library:originalQuality')
    : entry.auto ? t(entry.deliveryKind === 'rendition' ? 'library:abrQuality' : 'common:automatic') : entry.label;
}

export interface VideoVariant {
  width?: number;
  height?: number;
  bandwidth?: number;
  codec?: string;
  frameRate?: number;
  hdr?: string;
}

export interface Renditions {
  /** Quality IDs handled locally by a split video decoder. */
  videoQualityIds?: ReadonlySet<string>;
  options: readonly QualityOption[];
  selected(): string;
  current(): QualityOption;
  select(id: string): Promise<void>;
}

function positive(number?: number) {
  return number && Number.isFinite(number) && number > 0 ? number : undefined;
}

function option(variant: VideoVariant, index: number): QualityOption {
  const width = positive(variant.width), height = positive(variant.height);
  const bitrate = positive(variant.bandwidth), frameRate = positive(variant.frameRate);
  const rate = bitrate && (bitrate >= 1e6 ? Number((bitrate / 1e6).toFixed(2)) + ' Mbps' : Math.round(bitrate / 1000) + ' kbps');
  const codec = variant.codec?.split(',').map(part => part.trim()).find(part =>
    part && !/^(?:mp4a|opus|ac-3|ec-3|flac|vorbis)/i.test(part));
  const label = [height && height + 'p' + (frameRate ? Math.round(frameRate) : ''), variant.hdr, rate, codec].filter(Boolean).join(' · ');
  const tierHint = !height ? undefined : height >= 2160 ? 'ultra' : height >= 1080 ? 'high' : height >= 720 ? 'medium' : 'low';
  return { id: 'variant:' + index, label: label || '#' + (index + 1), deliveryKind: 'rendition', tierHint,
    width, height, bitrate, frameRate, codec, hdr: variant.hdr, original: false };
}

export interface NetworkSample {
  bitsPerSecond: number;
  bufferedSeconds: number;
  stalled: boolean;
}

export interface NativeManifest extends NetworkSample {
  variants: (VideoVariant & { id: number })[];
  selectedIndex: number;
}

/** Native IDs are valid only until the player replaces its current track list. */
export function nativeRenditions(manifest: NativeManifest, revision: number, signal: AbortSignal,
  commit: (revision: number, id: number) => Promise<NativeManifest | undefined>) {
  return createRenditions(manifest.variants, manifest.selectedIndex, async index => {
    const id = manifest.variants[index]!.id;
    const confirmed = await commit(revision, id);
    if (confirmed?.variants[confirmed.selectedIndex]?.id !== id) throw new Error('Video rendition switch failed');
  }, signal);
}

type SplitSource = Pick<SourcePreparedStream, 'separateVideo' | 'selectedQualityId' | 'qualities'>;

export function separateVideoRenditions(source: SplitSource,
  apply: (video: SourceVideoRepresentation) => Promise<void>, signal: AbortSignal): Renditions | undefined {
  if (!source.separateVideo?.length) return;
  const videos = new Map(source.separateVideo.map(entry => [entry.qualityId, entry]));
  const options = source.qualities.filter(option => videos.has(option.id));
  const byId = new Map(options.map(option => [option.id, option]));
  let selected = source.selectedQualityId;
  if (!videos.has(selected) || byId.size !== videos.size || options.length !== videos.size ||
    videos.size !== source.separateVideo.length || options.some(option => option.deliveryKind !== 'preencoded'))
    throw Error('Invalid video representation');
  let serial = Promise.resolve();
  return {
    options, videoQualityIds: new Set(videos.keys()),
    current: () => byId.get(selected)!,
    selected: () => selected,
    select(id) {
      const result = serial.then(async () => {
        if (signal.aborted) throw Error('Playback stopped');
        const video = videos.get(id);
        if (!video) throw Error('Unknown video quality');
        if (id === selected) return;
        await apply(video);
        if (signal.aborted) throw Error('Playback stopped');
        selected = id;
      });
      serial = result.catch(() => {});
      return result;
    },
  };
}

/** Keep a locally selected video quality when an authorization refresh rotates all URLs. */
export function retainVideoQuality<T extends SplitSource>(stream: T, id?: string): T {
  return id && stream.separateVideo?.some(item => item.qualityId === id)
    ? { ...stream, selectedQualityId: id } : stream;
}

/** Remember the user's mode, not whichever representation ABR happens to be playing. */
export function selectedRendition(controls?: Renditions) {
  if (!controls || controls.videoQualityIds) return;
  const selected = controls.selected();
  return controls.options.find(item => item.deliveryKind === 'rendition' && item.id === selected);
}

/** Manifest indexes and native track IDs can be reassigned on a decoder reopen. */
export function resumeRendition(controls: Renditions, saved?: QualityOption, tier?: SourceQualityTier) {
  if (controls.videoQualityIds) return;
  const { options } = controls;
  if (saved?.deliveryKind === 'rendition') {
    if (saved.auto) return options.find(item => item.auto);
    if (saved.height || saved.width || saved.bitrate) {
      const candidates = options.filter(item => item.deliveryKind === 'rendition' && !item.auto &&
        item.width === saved.width && item.height === saved.height && item.bitrate === saved.bitrate &&
        item.frameRate === saved.frameRate && item.codec === saved.codec && item.hdr === saved.hdr);
      if (candidates.length === 1) return candidates[0];
    }
  }
  return tier ? matchingTier(options, tier) : undefined;
}

export function qualityMenu(options: readonly QualityOption[], selected: string, renditions?: Renditions) {
  return {
    options: [
      ...options.filter(item => !renditions || (item.id !== selected && !renditions.videoQualityIds?.has(item.id))).map(item => ({ ...item, id: 'source:' + item.id })),
      ...(renditions?.options ?? []).map(item => ({ ...item, id: 'local:' + item.id })),
    ],
    selected: renditions ? 'local:' + renditions.selected() : 'source:' + selected,
  };
}

/** Drive the active manifest only. A source's bitrate budget and playback session remain unchanged. */
export function createRenditions(variants: readonly VideoVariant[], initial: number,
  switchTo: (index: number, mode: 'automatic' | 'manual') => Promise<void>, signal: AbortSignal) {
  if (variants.length < 2 || !variants[initial]) return;
  const manual = variants.map(option);
  const labels = manual.map(entry => entry.label);
  manual.forEach((entry, index) => {
    if (labels.indexOf(entry.label) !== labels.lastIndexOf(entry.label)) entry.label += ' · #' + (index + 1);
  });
  const automatic: QualityOption = { id: 'abr', original: false, auto: true, label: 'Auto (ABR)', tierHint: 'auto', deliveryKind: 'rendition' };
  const rates = manual.map((entry, index) => ({ index, rate: entry.bitrate ?? 0 }))
    .filter(entry => entry.rate > 0).sort((a, b) => a.rate - b.rate);
  const adaptive = rates.length > 1 && rates[0]!.rate !== rates.at(-1)!.rate;
  let actual = initial, selected = adaptive ? automatic.id : manual[initial]!.id;
  let estimate = 0, healthy = 0, starvation = 0, cooldown = 0, pending = 0, revision = 0;
  let tail = Promise.resolve();
  function ensureActive() {
    if (signal.aborted) throw signal.reason ?? new Error('Playback stopped');
  }
  function change(index: number, version: number, mode: 'automatic' | 'manual') {
    pending++;
    const operation = tail.then(async () => {
      ensureActive();
      if (version !== revision || index < 0) return;
      // An ABR selection can still have frames from the previous representation queued.
      if (actual === index && (mode === 'automatic' || selected !== automatic.id)) return;
      await switchTo(index, mode);
      ensureActive();
      actual = index;
      cooldown = 5;
    }).finally(() => { pending--; });
    tail = operation.catch(() => {});
    return operation;
  }
  const controls: Renditions = {
    options: adaptive ? [automatic, ...manual] : manual,
    selected: () => selected,
    current: () => manual[actual]!,
    async select(id) {
      ensureActive();
      const index = manual.findIndex(entry => entry.id === id);
      if (index < 0 && !(adaptive && id === automatic.id)) throw new Error('Unknown video rendition');
      const version = ++revision;
      healthy = starvation = estimate = 0;
      await change(index, version, 'manual');
      if (version === revision) selected = id;
    },
  };
  // One sample per playing second. A full buffer naturally causes idle network intervals.
  async function sample({ bitsPerSecond, bufferedSeconds: buffer, stalled }: NetworkSample) {
    if (signal.aborted || pending || selected !== automatic.id) return;
    if (positive(bitsPerSecond)) {
      const weight = bitsPerSecond < estimate ? 0.65 : 0.25;
      estimate = estimate ? estimate * (1 - weight) + bitsPerSecond * weight : bitsPerSecond;
    }
    const current = manual[actual]!.bitrate ?? 0;
    const budget = estimate * 0.75;
    const best = rates.findLast(item => item.rate <= budget) ?? rates[0]!;
    if (cooldown > 0) cooldown--;
    const low = buffer < 2 && (!bitsPerSecond || budget < current);
    starvation = low ? starvation + 1 : 0;
    healthy = !stalled && buffer >= 5 && best.rate > current && bitsPerSecond > 0 ? healthy + 1 : 0;
    let next: number | undefined;
    if (stalled || starvation >= 2) {
      const lower = rates.filter(item => item.rate < current);
      next = (lower.findLast(item => item.rate <= budget) ?? lower[0])?.index;
    } else if (healthy >= 3 && !cooldown) {
      next = rates.find(item => item.rate > current && item.rate <= budget)?.index;
    }
    if (next === undefined) return;
    healthy = starvation = 0;
    await change(next, revision, 'automatic');
  }
  return { controls, sample };
}
