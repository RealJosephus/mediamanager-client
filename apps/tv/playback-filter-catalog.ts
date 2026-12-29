import { tvPluginHost } from './plugin-native';
import { tvFilterCatalog } from './filter-runtime';
import { playbackPlugins, playbackPrograms } from './playback-plugins';
import type { FilterCatalogPort } from '@mediamanager/app-state/playback-filters';

export function openFilterCatalog(): FilterCatalogPort {
  const port = tvFilterCatalog(playbackPrograms['playback-filter'], tvPluginHost, playbackPlugins.grant);
  return { ...port,
    providers: async () => playbackPlugins.choices('playback-filter', await port.providers()),
    async plans(id, kinds) {
      await playbackPlugins.activate('playback-filter', id);
      return port.plans(id, kinds);
    } };
}
