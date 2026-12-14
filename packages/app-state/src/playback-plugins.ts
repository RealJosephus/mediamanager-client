import { validatePluginManifest, type PluginSlot } from '@mediamanager/plugin-sdk';
import type { LibraryPersistence } from '@mediamanager/sqlite-engine';

export type PlaybackSlot = Exclude<PluginSlot, 'source' | 'workspace'>;
export interface PlaybackPluginInfo {
  localizedNames?: Readonly<Record<string, string>>;
  id: string;
  slot: PlaybackSlot;
  name: string;
  version: string;
  enabled: boolean;
  onDemand: boolean;
}

export const playbackSlotLabels = {
  'video-shader': 'library:shaderPlugin', 'video-mask': 'library:maskPlugin', 'spatial-depth': 'library:depthPlugin',
  'playback-filter': 'library:filterPlugin', danmaku: 'library:commentPlugin',
} as const satisfies Record<PlaybackSlot, string>;

export type PlaybackPluginPreference = boolean | 'on-demand';
type Store = Pick<LibraryPersistence, 'listPluginEnabledStates' | 'setPluginEnabled' | 'resetPluginPreference'>;

/** Listing installed packages never opens an executable module. A default-off package may be
 * activated by a deliberate first selection in the player. An explicit disable always wins. */
export function playbackPluginPolicy(entries: readonly { manifest: unknown }[], storage: () => Promise<Store>) {
  const installed = new Map<string, Omit<PlaybackPluginInfo, 'enabled' | 'onDemand'>>();
  const seen = new Set<string>();
  for (const entry of entries) {
    const checked = validatePluginManifest(entry.manifest);
    if (!checked.valid) continue;
    const { id, name, version, slot, localizedNames } = checked.manifest;
    if (seen.has(id)) { installed.delete(id); continue; }
    seen.add(id);
    if (slot !== 'workspace' && slot !== 'source') installed.set(id, { id, slot, name, version, ...(localizedNames && { localizedNames }) });
  }
  async function list(): Promise<PlaybackPluginInfo[]> {
    const saved = await (await storage()).listPluginEnabledStates();
    return [...installed.values()].map(item => ({ ...item, enabled: saved.get(item.id) === true, onDemand: !saved.has(item.id) }));
  }
  async function set(id: string, preference: PlaybackPluginPreference) {
    if (!installed.has(id) || (preference !== 'on-demand' && typeof preference !== 'boolean')) throw Error('unsupported');
    const store = await storage();
    if (preference === 'on-demand') await store.resetPluginPreference(id);
    else await store.setPluginEnabled(id, preference);
    return list();
  }
  async function choices<T extends { id: string }>(slot: PlaybackSlot, providers: readonly T[]) {
    const states = await (await storage()).listPluginEnabledStates();
    return providers.filter(item => installed.get(item.id)?.slot === slot && states.get(item.id) !== false);
  }
  async function activate(slot: PlaybackSlot, id: string) {
    if (installed.get(id)?.slot !== slot) throw Error('unsupported');
    const store = await storage();
    const enabled = (await store.listPluginEnabledStates()).get(id);
    if (enabled === false) throw Error('forbidden');
    if (enabled === undefined) {
      await store.setPluginEnabled(id, true, true);
      if ((await store.listPluginEnabledStates()).get(id) === false) throw Error('forbidden');
    }
  }
  return { list, choices, set, activate };
}
