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
export function playbackPluginPolicy(entries: readonly { manifest: unknown }[], storage: () => Promise<Store>,
  notifyRevocation?: (id: string) => void) {
  const installed = new Map<string, Omit<PlaybackPluginInfo, 'enabled' | 'onDemand'>>();
  const permissions = new Map<string, { controller: AbortController; active: boolean }>();
  let closed = false;
  const seen = new Set<string>();
  for (const entry of entries) {
    const checked = validatePluginManifest(entry.manifest);
    if (!checked.valid) continue;
    const { id, name, version, slot, localizedNames } = checked.manifest;
    if (seen.has(id)) { installed.delete(id); continue; }
    seen.add(id);
    if (slot !== 'workspace' && slot !== 'source') installed.set(id, { id, slot, name, version, ...(localizedNames && { localizedNames }) });
  }
  function requireOpen() {
    if (closed) throw Error('forbidden');
  }
  async function readStates() {
    requireOpen();
    const store = await storage();
    requireOpen();
    const saved = await store.listPluginEnabledStates();
    requireOpen();
    return saved;
  }
  async function list(): Promise<PlaybackPluginInfo[]> {
    const saved = await readStates();
    return [...installed.values()].map(item => ({ ...item, enabled: saved.get(item.id) === true, onDemand: !saved.has(item.id) }));
  }
  function revoke(id: string) {
    const previous = permissions.get(id);
    permissions.delete(id);
    previous?.controller.abort();
  }
  function grant(id: string): AbortSignal {
    requireOpen();
    const current = permissions.get(id);
    if (!current?.active) throw Error('forbidden');
    return current.controller.signal;
  }
  async function set(id: string, preference: PlaybackPluginPreference) {
    requireOpen();
    if (!installed.has(id) || (preference !== 'on-demand' && typeof preference !== 'boolean')) throw Error('unsupported');
    const store = await storage();
    requireOpen();
    if (preference === 'on-demand') await store.resetPluginPreference(id);
    else await store.setPluginEnabled(id, preference);
    if (preference !== true) { revoke(id); notifyRevocation?.(id); }
    return list();
  }
  async function choices<T extends { id: string }>(slot: PlaybackSlot, providers: readonly T[]) {
    const states = await readStates();
    return providers.filter(item => installed.get(item.id)?.slot === slot && states.get(item.id) !== false);
  }
  async function preferences<T extends { id: string }>(slot: PlaybackSlot, providers: readonly T[]) {
    const states = await readStates();
    return providers.flatMap(item => {
      const state = states.get(item.id);
      return installed.get(item.id)?.slot === slot && state !== false ? [{ ...item, enabled: state === true }] : [];
    });
  }
  async function authorize(slot: PlaybackSlot, id: string, selected: boolean) {
    requireOpen();
    if (installed.get(id)?.slot !== slot) throw Error('unsupported');
    // Capture before the first asynchronous read. A concurrent disable followed by a
    // re-enable must not hand the old request the replacement grant.
    const current = permissions.get(id) ?? { controller: new AbortController(), active: false };
    permissions.set(id, current);
    const { signal } = current.controller;
    const wasActive = current.active;
    const store = await storage();
    if (signal.aborted) throw Error('forbidden');
    const enabled = (await store.listPluginEnabledStates()).get(id);
    if (signal.aborted) throw Error('forbidden');
    if (enabled === false || !selected && enabled !== true) {
      // A restore begun without a grant cannot retire a newer selection.
      // A disable still aborts all reads through revoke(), and an opt-in
      // must read back the persisted setting before acquiring a grant.
      if (wasActive) revoke(id);
      throw Error('forbidden');
    }
    if (enabled === undefined) {
      await store.setPluginEnabled(id, true, true);
      if (signal.aborted) throw Error('forbidden');
      const saved = (await store.listPluginEnabledStates()).get(id);
      if (signal.aborted) throw Error('forbidden');
      if (saved !== true) { revoke(id); throw Error('forbidden'); }
    }
    current.active = true;
    return signal;
  }
  // Only a new user choice may opt a package in. A saved preset can outlive
  // the grant, including when another window has reset it to on demand.
  const activate = (slot: PlaybackSlot, id: string) => authorize(slot, id, true);
  const resume = (slot: PlaybackSlot, id: string) => authorize(slot, id, false);
  function close() {
    // Abort callbacks run synchronously and may still hold the old policy.
    closed = true;
    for (const id of permissions.keys()) revoke(id);
  }
  return { list, choices, preferences, set, activate, resume, grant, revoke, close };
}
