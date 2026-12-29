import type { WebEngineTransport, WebPlaybackProfile } from '@mediamanager/host-core/web-engine';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { hostPluginStorage, type LibraryHost } from './library-host-port.ts';
import { playbackRevocations } from './playback-plugin-policy.ts';

/** Persistent effects have their own plugin ID. A profile name is local to one workspace. */
export function workspaceEffectStorage(host: Pick<LibraryHost, 'storage'>, workspaceId: string):
  NonNullable<WebEngineTransport['playbackPlugins']> {
  const slot = (profileId: string) => 'web-effect-' + workspaceId + '-' + profileId;
  const store = hostPluginStorage(command => host.storage(command));
  return {
    storage: (pluginId, profileId) => store.scopedPluginStorage(pluginId, slot(profileId)),
    async clear(pluginId, profileId) {
      await host.storage({ operation: 'clearScope', pluginId, slotId: slot(profileId) });
    },
  };
}

/** Adapt the playback worker's scoped store to the live profile. No media account,
 * account credentials, download service or unrelated native operation is exposed. */
export function workspacePlaybackHost(host: Pick<LibraryHost, 'storage'>, profile: WebPlaybackProfile, owner: AbortSignal) {
  const lifetime = AbortSignal.any([owner, profile.signal]);
  const stores = new Map<string, ScopedStorage>();
  const temporary = new Set<string>();
  if (profile.ephemeral && !lifetime.aborted) {
    const channel = playbackRevocations(id => temporary.delete(id));
    lifetime.addEventListener('abort', () => { channel?.close(); temporary.clear(); }, { once: true });
  }
  return {
    lifetime,
    async fetch() { throw Error('forbidden'); },
    async storage(command) {
      lifetime.throwIfAborted();
      if (command.operation === 'pluginEnabledStates') {
        const reply = await host.storage(command);
        lifetime.throwIfAborted();
        if (!temporary.size) return reply;
        const states = new Map(reply as [string, boolean][]);
        for (const id of temporary) {
          if (states.has(id)) temporary.delete(id);
          else states.set(id, true);
        }
        return [...states];
      }
      if (command.operation === 'setPluginEnabled' && command.onlyIfUnset && command.enabled) {
        // A private selection must not leave a record in the application's
        // plugin settings. An explicit setting always overrides this overlay.
        if (profile.ephemeral) { temporary.add(command.pluginId); return; }
        await host.storage(command);
        lifetime.throwIfAborted();
        return;
      }
      if (!('slotId' in command) || command.slotId !== profile.profileId) throw Error('forbidden');
      if (command.operation === 'linkPlaybackPlugin') {
        stores.set(command.pluginId, profile.storage(command.pluginId));
        return true;
      }
      if (!('requireConnection' in command) || !command.requireConnection || command.loginRevision !== undefined) throw Error('forbidden');
      const store = stores.get(command.pluginId);
      if (!store) throw Error('forbidden');
      switch (command.operation) {
        case 'get': return store.get(command.key);
        case 'set': return store.set(command.key, command.value);
        case 'delete': return store.delete(command.key);
        case 'listKeys': return store.listKeys();
      }
    },
  } satisfies LibraryHost;
}
