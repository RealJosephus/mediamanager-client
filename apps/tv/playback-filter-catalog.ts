import { tvPluginHost } from './plugin-native';
import { playbackFilters } from '@mediamanager/tv-library-bundle';
import { tvFilterCatalog } from './filter-runtime';
import { playbackPlugins } from './playback-plugins';
import type { FilterCatalogPort } from '@mediamanager/app-state/playback-filters';

export function openFilterCatalog(): FilterCatalogPort {
  const port = tvFilterCatalog(playbackFilters, tvPluginHost);
  return { ...port,
    providers: async () => playbackPlugins.choices('playback-filter', await port.providers()),
    async plans(id, kinds) {
      await playbackPlugins.activate('playback-filter', id);
      return port.plans(id, kinds);
    } };
}
