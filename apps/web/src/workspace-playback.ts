import type { WebEngineTransport, WebPlaybackProfile } from '@mediamanager/host-core/web-engine';
import type { ScopedStorage } from '@mediamanager/plugin-sdk';
import { hostPluginStorage, type LibraryHost } from './library-host-port.ts';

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
  return {
    lifetime,
    async fetch() { throw Error('forbidden'); },
    async storage(command) {
      lifetime.throwIfAborted();
      if (command.operation === 'pluginEnabledStates' ||
          command.operation === 'setPluginEnabled' && command.onlyIfUnset && command.enabled) {
        const reply = await host.storage(command);
        lifetime.throwIfAborted();
        return reply;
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
