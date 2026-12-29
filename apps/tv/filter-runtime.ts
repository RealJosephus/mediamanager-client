import { createPlaybackFilterCatalog } from '@mediamanager/host-core/playback-filters';
import type { FilterCatalogPort } from '@mediamanager/app-state/playback-filters';
import { openPluginPort, type TVPluginHost, type TVProgram } from './plugin-program.ts';
import { tvCapabilities } from './plugin-capabilities.ts';

/** One settings instance owns its selected provider. Switching makes earlier catalog requests stale. */
export function tvFilterCatalog(programs: readonly TVProgram[], host: Pick<TVPluginHost, 'open'>): FilterCatalogPort {
  let closed = false, generation = 0;
  let catalog: ReturnType<typeof createPlaybackFilterCatalog> | undefined;
  let active: { program: TVProgram; port: ReturnType<typeof openPluginPort> } | undefined;
  function release() {
    generation++;
    catalog = undefined;
    const previous = active;
    active = undefined;
    return previous?.port.close();
  }
  function current() {
    if (closed) throw new Error('closed');
    const token = generation;
    catalog ??= createPlaybackFilterCatalog(programs.map(program => ({
      manifest: program.manifest, loadModule: async () => {
        if (token !== generation) throw new Error('closed');
        if (active?.program !== program) {
          void active?.port.close();
          const port = openPluginPort(host, program, async () => { throw new Error('Playback filters have no host services'); },
            () => { if (active?.port === port) active = undefined; });
          active = { program, port };
        }
        const { port } = active;
        return { listPlaybackFilters: () => port.call('plans'), detectPlaybackCrop: (preset, frame) => port.call('detect', preset, frame) };
      },
    })), tvCapabilities('playback-filter'));
    return catalog;
  }
  return { providers: async () => current().providers, plans: async (...args) => current().plans(...args),
    detect: async (...args) => current().detect(...args), release, close() { closed = true; return release(); } };
}
