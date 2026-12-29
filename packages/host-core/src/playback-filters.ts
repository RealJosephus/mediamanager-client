import type { CropInsets, HostCapability, PlaybackFilterKind, PlaybackFilterOperation, PlaybackFilterPreset, VideoEdgeProfile } from '@mediamanager/plugin-sdk';
import { createPluginRuntimeRegistry, type PluginRuntimeRegistryOptions, type RawDiscoveredPlugin } from './index.ts';

export type FilterCommand =
  | { type: 'set'; operation: PlaybackFilterOperation }
  | { type: 'clear'; kind: PlaybackFilterKind }
  | { type: 'sample' } | { type: 'mixing' }
  | ({ type: 'insets'; width: number; height: number; pts: number; epoch: number } & CropInsets);
export type FilterReply = VideoEdgeProfile | boolean | null;
export interface FilterTarget {
  kinds: readonly PlaybackFilterKind[];
  lifetime?: AbortSignal;
  subscribe?(notify: () => void): () => void;
  execute(command: FilterCommand): Promise<FilterReply>;
}
export type FilterPlan = PlaybackFilterPreset & { pluginId: string };
export const within = (value: number, min: number, max: number) => Number.isFinite(value) && value >= min && value <= max;

export function checkedInsets({ left, top, right, bottom }: CropInsets, width: number, height: number): CropInsets {
  if (![left, top, right, bottom].every(v => Number.isSafeInteger(v) && v >= 0)
    || left + right >= width || top + bottom >= height) throw new Error('Invalid crop rectangle');
  return { left, top, right, bottom };
}

export function validOperation(op: PlaybackFilterOperation) {
  switch (op?.kind) {
    case 'resample': return op.kernel === 'oversample' || op.kernel === 'mitchell';
    case 'crop': return Number.isInteger(op.intervalMs) && within(op.intervalMs, 250, 5000) && Number.isInteger(op.confirmations) && within(op.confirmations, 2, 10);
    case 'compressor': return within(op.thresholdDb, -50, 0) && within(op.ratio, 1, 20)
      && within(op.attackMs, 0.1, 200) && within(op.releaseMs, 5, 1000);
    case 'equalizer': return within(op.frequencyHz, 100, 8000) && within(op.q, 0.1, 10) && within(op.gainDb, -12, 12);
    default: return false;
  }
}

export function createPlaybackFilterCatalog(entries: readonly RawDiscoveredPlugin[], hostCaps: ReadonlySet<HostCapability> = new Set(),
  playbackGrant?: PluginRuntimeRegistryOptions['playbackGrant']) {
  const capabilities = new Set(hostCaps);
  capabilities.add('playbackFilter');
  const registry = createPluginRuntimeRegistry(entries.filter(e => e.loadModule), { availableHostCapabilities: capabilities, playbackGrant });
  const providers = registry.listPlugins('playback-filter').filter(p => p.eligible).map(({ id, name, manifest }) =>
    ({ id, name, ...(manifest.localizedNames && { localizedNames: manifest.localizedNames }) }));
  return {
    providers,
    async plans(pluginId: string, kinds: readonly PlaybackFilterKind[]): Promise<FilterPlan[]> {
      if (!providers.some(p => p.id === pluginId)) throw new Error('Unavailable playback filter provider');
      await registry.setPluginEnabled(pluginId, true);
      const descriptors = await registry.listPlaybackFilters(pluginId);
      const ids = new Set<string>();
      return descriptors.filter(p => {
        if (!p?.id || typeof p.id !== 'string' || typeof p.name !== 'string' || !p.name || typeof p.group !== 'string' || !p.group
          || ids.has(p.id) || !validOperation(p.operation) || !kinds.includes(p.operation.kind)) return false;
        ids.add(p.id);
        return true;
      }).map(p => ({ ...p, pluginId }));
    },
    detect: registry.detectPlaybackCrop,
    close: registry.disposeAll,
  };
}

export type FilterCatalog = ReturnType<typeof createPlaybackFilterCatalog>;
export function nativeFilterTarget(kinds: readonly PlaybackFilterKind[], dispatch: (request: string) => Promise<string>): FilterTarget {
  return { kinds, execute: async command => JSON.parse(await dispatch(JSON.stringify(command))) as FilterReply };
}

/** Run only while a crop preset is selected. Confirm on distinct source frames, including after seeks. */
export function watchCrop(target: FilterTarget, plan: FilterPlan, detect: FilterCatalog['detect'], signal: AbortSignal, fail: () => void) {
  const op = plan.operation;
  if (op.kind !== 'crop') throw new Error('Expected a crop detector');
  const { intervalMs, confirmations: required } = op;
  let last: Pick<VideoEdgeProfile, 'width' | 'height' | 'epoch' | 'pts'> | undefined;
  let candidate = '', confirmations = 0, applied = '';
  let timer: ReturnType<typeof setTimeout>;
  const clearTimer = () => clearTimeout(timer);
  signal.addEventListener('abort', clearTimer, { once: true });
  async function sample() {
    const frame = await target.execute({ type: 'sample' });
    if (signal.aborted) return;
    if (frame && typeof frame === 'object' && (frame.pts !== last?.pts || frame.epoch !== last?.epoch
      || frame.width !== last?.width || frame.height !== last?.height)) {
      // The plugin receives a mutable profile. Keep the identity of the
      // measured frame separate from any provider-owned state.
      const { width, height, pts, epoch } = frame;
      const discontinuity = last && (epoch !== last.epoch || width !== last.width || height !== last.height
        || pts < last.pts || pts - last.pts > Math.max(2, intervalMs / 250));
      if (discontinuity) { confirmations = 0; candidate = applied = ''; }
      last = { width, height, pts, epoch };
      const detected = await detect(plan.pluginId, plan.id, frame);
      if (signal.aborted) return;
      const insets = detected && checkedInsets(detected, width, height);
      const key = insets ? [width, height, insets.left, insets.top, insets.right, insets.bottom].join('/') : '';
      confirmations = key && key === candidate ? confirmations + 1 : 1;
      candidate = key;
      if (insets && key !== applied && confirmations >= required) {
        const accepted = await target.execute({ type: 'insets', width, height, pts, epoch, ...insets });
        if (accepted !== false) applied = key;
      }
    }
    if (!signal.aborted) timer = setTimeout(tick, intervalMs);
  }
  function tick() { void sample().catch(() => { if (!signal.aborted) fail(); }); }
  tick();
}
