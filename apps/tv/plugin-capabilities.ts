import { checkHostCapabilities, validatePluginManifest, type HostCapability, type PluginManifest,
  type PluginSlot } from '@mediamanager/plugin-sdk';
import type { TVProgram } from './plugin-program.ts';
import { librarySourceCapabilities } from '@mediamanager/app-state';

type TVSlot = Exclude<PluginSlot, 'workspace' | 'spatial-depth'>;
type TVEffect = { manifest: PluginManifest; bytecode(): string };

// Remote support belongs to the platform. Each slot still exposes only its own host services.
const services: Record<TVSlot, readonly HostCapability[]> = {
  source: ['rawHttpHeaders'],
  danmaku: ['rawHttpHeaders'],
  'video-mask': ['tfliteGpu'],
  'video-shader': ['rawHttpHeaders', 'videoShader'],
  'playback-filter': ['playbackFilter'],
};

export function tvCapabilities(slot: TVSlot): ReadonlySet<HostCapability> {
  const available = new Set<HostCapability>(['tvRemote', ...services[slot]]);
  return slot === 'source' ? librarySourceCapabilities(available) : available;
}

/** Settings and playback share the same manifest-only inventory. Reject collisions before
 * capability filtering so an incompatible package cannot shadow another package's preference. */
export function tvPlaybackPrograms(entries: readonly TVProgram[]) {
  const programs: Record<Exclude<TVSlot, 'source'>, TVEffect[]> = {
    danmaku: [], 'video-mask': [], 'playback-filter': [], 'video-shader': [],
  };
  const unique = new Map<string, TVEffect | null>();
  for (const entry of entries) {
    const checked = validatePluginManifest(entry.manifest);
    if (!checked.valid) continue;
    const { manifest } = checked;
    unique.set(manifest.id, unique.has(manifest.id) ? null : { manifest, bytecode: entry.bytecode });
  }
  for (const program of unique.values()) {
    if (!program) continue;
    const { slot } = program.manifest;
    if (slot === 'source' || slot === 'workspace' || slot === 'spatial-depth') continue;
    if (checkHostCapabilities(program.manifest, tvCapabilities(slot)).eligible) programs[slot].push(program);
  }
  return programs;
}
