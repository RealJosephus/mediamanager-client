import type { ScopedStorage, WebEngineController, WebEngineProfile } from '@mediamanager/plugin-sdk';
import type { WebEngineTransport, WebPlaybackProfile } from './web-engine.ts';

type Cleanup = 'native' | 'storage';
type Saved = WebEngineProfile & { cleanup?: Cleanup };
const effectMarker = '@host/playback-plugins/';
const effectId = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

function privateStorage(): ScopedStorage {
  const values = new Map<string, string>();
  return {
    async get(k) { return values.get(k) ?? null; },
    async set(k, v) { values.set(k, v); },
    async delete(k) { values.delete(k); },
    async listKeys() { return [...values.keys()]; },
  };
}

/** A reused profile name must never revive an old tab, script or storage handle. */
function lifetime() {
  const controller = new AbortController();
  const { signal } = controller;
  const pending = new Set<Promise<unknown>>();
  const check = () => { if (signal.aborted) throw Error('Profile closed'); };
  async function run<T>(operation: () => Promise<T>) {
    check();
    const task = Promise.resolve().then(() => { check(); return operation(); });
    pending.add(task);
    try {
      const result = await task;
      check();
      return result;
    } finally { pending.delete(task); }
  }
  function bind(store: ScopedStorage): ScopedStorage {
    return {
      get: key => run(() => store.get(key)),
      set: (key, value) => run(() => store.set(key, value)),
      delete: key => run(() => store.delete(key)),
      listKeys: () => run(() => store.listKeys()),
    };
  }
  return { signal, run, bind, close: () => controller.abort(), drain: () => Promise.allSettled(pending) };
}

/** The native partition and SQLite scopes do not share a transaction. Record
 * the next destructive step in the same catalog as the profile. A failed
 * removal stays unavailable until that step and all following ones commit. */
export async function createWebProfiles(transport: WebEngineTransport) {
  const { signal } = transport;
  signal?.throwIfAborted();
  // A separate private process has no access to the normal partition catalog,
  // including pending removals. A regular window can still own both types.
  const registry = transport.privateWindow ? privateStorage() : transport.storage('web-index');
  const records = new Map<string, Saved>();
  const profiles = new Map<string, WebEngineProfile>();
  const stores = new Map<string, ScopedStorage>();
  const lives = new Map<string, ReturnType<typeof lifetime>>();
  const playback = new WeakMap<AbortSignal, Map<string, ScopedStorage>>();
  const removing = new Set<string>();
  let catalog = Promise.resolve();
  function edit<T>(operation: () => Promise<T>) {
    const next = catalog.then(() => {
      signal?.throwIfAborted();
      return operation();
    });
    catalog = next.then(() => {}, () => {});
    return next;
  }
  async function persist(profileId: string, value?: Saved) {
    const list = [...records.values()].filter(r => r.profileId !== profileId && !r.builtInDefault && !r.ephemeral);
    if (value) list.push(value);
    await registry.set('profiles', JSON.stringify(list));
  }
  function register(profile: Saved) {
    signal?.throwIfAborted();
    const id = profile.profileId;
    records.set(id, Object.freeze(profile));
    if (!profile.cleanup) {
      const life = lifetime();
      profiles.set(id, profile);
      lives.set(id, life);
      stores.set(id, life.bind(profile.ephemeral ? privateStorage() : transport.storage('web-' + id)));
    }
    return profile;
  }
  if (!transport.privateWindow) register({ profileId: 'default', label: 'Default', ephemeral: false, builtInDefault: true });
  const saved: unknown = JSON.parse(await registry.get('profiles') ?? '[]');
  if (!Array.isArray(saved)) throw Error('Invalid profile catalog');
  for (const item of saved) {
    const id = item?.profileId;
    if (typeof id !== 'string' || !/^[0-9a-f]{32}$/u.test(id) || records.has(id) || typeof item.label !== 'string'
      || (item.cleanup !== undefined && item.cleanup !== 'native' && item.cleanup !== 'storage')) throw Error('Invalid profile');
    register({ profileId: id, label: item.label, ephemeral: false, ...(item.cleanup && { cleanup: item.cleanup }) });
  }
  function current(id: string) {
    const life = lives.get(id);
    if (!life || life.signal.aborted || signal?.aborted) throw Error('Unknown profile or profile closed');
    return life;
  }
  function playbackProfile(profileId: string): WebPlaybackProfile {
    const life = current(profileId);
    const ephemeral = profiles.get(profileId)!.ephemeral;
    const index = stores.get(profileId)!;
    const effects = playback.get(life.signal) ?? new Map<string, ScopedStorage>();
    playback.set(life.signal, effects);
    return {
      profileId, ephemeral, signal: life.signal,
      storage(pluginId) {
        life.signal.throwIfAborted();
        if (!effectId.test(pluginId)) throw Error('Invalid playback plugin');
        const existing = effects.get(pluginId);
        if (existing) return existing;
        const raw = ephemeral ? privateStorage() : transport.playbackPlugins?.storage(pluginId, profileId);
        if (!raw) throw Error('Plugin settings unavailable');
        let marked = !!ephemeral;
        const scoped = life.bind({
          get: key => raw.get(key),
          listKeys: () => raw.listKeys(),
          delete: key => raw.delete(key),
          async set(key, value) {
            // Mark before writing. Profile removal can recover the full set of
            // owners after a restart, even if an effect is no longer installed.
            if (!marked) {
              await index.set(effectMarker + pluginId, '1');
              marked = true;
            }
            life.signal.throwIfAborted();
            await raw.set(key, value);
          },
        });
        effects.set(pluginId, scoped);
        return scoped;
      },
    };
  }
  const ensure: WebEngineController['ensureProfile'] = async (id, opts = {}) => {
    if (removing.has(id)) throw Error('Profile closed');
    return edit(async () => {
      const existing = records.get(id);
      if (existing) {
        current(id);
        if (opts.ephemeral !== undefined && existing.ephemeral !== opts.ephemeral) throw Error('Profile mode mismatch');
        return existing;
      }
      const ephemeral = opts.ephemeral === true;
      if (transport.privateWindow && !ephemeral) throw Error('A private window requires an in-memory profile');
      if (ephemeral && transport.privateProfiles !== true) throw Error('In-memory profiles are unavailable');
      if (typeof id !== 'string' || !/^[0-9a-f]{32}$/u.test(id) || (!ephemeral && !transport.namedProfiles)) throw Error('Invalid profile');
      const label = opts.label?.trim();
      if (!label || label.length > 80) throw Error('Enter a profile name of up to 80 characters');
      const profile = { profileId: id, label, ephemeral };
      if (!ephemeral) await persist(id, profile);
      return register(profile);
    });
  };
  async function remove(id: string, retire?: () => void) {
    signal?.throwIfAborted();
    const profile = records.get(id);
    if (!profile || profile.builtInDefault || removing.has(id)) throw Error('Cannot remove this profile');
    removing.add(id);
    const life = lives.get(id);
    life?.close();
    profiles.delete(id);
    stores.delete(id);
    try {
      retire?.();
      await edit(async () => {
        if (!profile.ephemeral && !profile.cleanup) {
          const marked: Saved = { ...profile, cleanup: 'native' };
          await persist(id, marked);
          records.set(id, marked);
        }
      });
      // Already dispatched native commands and storage writes must finish
      // before disposal, including a tab which has not returned its handle.
      await life?.drain();
      if (profile.cleanup !== 'storage') {
        signal?.throwIfAborted();
        await transport.request({ operation: 'deleteProfile', profileId: id }, signal);
        if (!profile.ephemeral) await edit(async () => {
          const marked: Saved = { ...profile, cleanup: 'storage' };
          await persist(id, marked);
          records.set(id, marked);
        });
      }
      if (!profile.ephemeral) {
        signal?.throwIfAborted();
        if (transport.playbackPlugins) {
          const index = transport.storage('web-' + id);
          for (const key of await index.listKeys()) {
            if (!key.startsWith(effectMarker)) continue;
            const plugin = key.slice(effectMarker.length);
            if (!effectId.test(plugin)) throw Error('Invalid playback plugin');
            signal?.throwIfAborted();
            await transport.playbackPlugins.clear(plugin, id);
          }
        }
        signal?.throwIfAborted();
        await transport.clear('web-' + id);
        signal?.throwIfAborted();
        await transport.clear('scripts-' + id);
      }
      await edit(async () => {
        if (!profile.ephemeral) await persist(id);
        lives.delete(id);
        records.delete(id);
      });
    } finally { removing.delete(id); }
  }
  for (const { profileId, cleanup } of [...records.values()]) {
    // One damaged partition must not take away the default workspace.
    if (cleanup) await remove(profileId).catch(() => {});
  }
  // Closing an activation revokes retained host handles just like deleting a
  // profile, but preserves the catalog and durable scopes for the next owner.
  signal?.throwIfAborted();
  signal?.addEventListener('abort', () => {
    profiles.clear();
    stores.clear();
    for (const life of lives.values()) life.close();
    lives.clear();
  }, { once: true });
  return {
    profiles, stores, current, ensure, remove, removing, playbackProfile,
    async list() {
      signal?.throwIfAborted();
      return [...records.values()].map(({ profileId, label, ephemeral }) => profiles.get(profileId)
        ?? Object.freeze({ profileId, label, ephemeral, removalPending: true as const }));
    },
    scriptStorage(id: string) {
      const life = current(id);
      return life.bind(profiles.get(id)!.ephemeral ? privateStorage() : transport.storage('scripts-' + id));
    },
  };
}
