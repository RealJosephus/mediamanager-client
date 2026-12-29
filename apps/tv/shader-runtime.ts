import { providerAccess } from '@mediamanager/host-core/source-runtime';
import { createVideoShaderCatalog } from '@mediamanager/host-core/video-shaders';
import type { RawDiscoveredPlugin } from '@mediamanager/host-core';
import { validatePluginManifest, type ScopedStorage } from '@mediamanager/plugin-sdk';
import { openProgram, type PluginInstance, type TVPluginHost, type TVProgram } from './plugin-program.ts';
import { tvCapabilities } from './plugin-capabilities.ts';

export function tvShaderCatalog(programs: readonly TVProgram[], scope: string, host: TVPluginHost,
  storage: (pluginId: string, slot: string) => ScopedStorage, appVersion: string, locale: string,
  playbackGrant?: (id: string) => AbortSignal) {
  let closed = false, selected: string | undefined, current: { program: TVProgram; instance: PluginInstance } | undefined;
  function retire() {
    const previous = current;
    current = undefined;
    return previous?.instance.close();
  }
  const entries: RawDiscoveredPlugin[] = [];
  for (const program of programs) {
    const checked = validatePluginManifest(program.manifest);
    if (!checked.valid || checked.manifest.slot !== 'video-shader') continue;
    const manifest = checked.manifest;
    entries.push({ manifest, loadModule: async signal => ({
      listVideoShaderPasses(values, { deviceId }) {
        if (closed || selected !== manifest.id) throw new Error('closed');
        if (current?.program !== program || current.instance.lifetime.aborted) {
          void retire();
          const access = providerAccess(manifest, {});
          current = { program, instance: openProgram(host, program, storage(manifest.id, scope),
            access.authorize, signal) };
        }
        return current.instance.call('passes', values, { locale, deviceId, appVersion });
      },
    }) });
  }
  const catalog = createVideoShaderCatalog(entries, 'mpv', tvCapabilities('video-shader'), { playbackGrant });
  return { providers: catalog.providers,
    async passes(...args: Parameters<typeof catalog.passes>) {
      if (closed) throw new Error('closed');
      selected = args[0];
      return catalog.passes(...args);
    },
    release() { selected = undefined; return retire(); },
    close() { closed = true; void catalog.close(); return retire(); },
  };
}
