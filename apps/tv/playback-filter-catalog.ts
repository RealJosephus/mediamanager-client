import { tvPluginHost } from './plugin-native';
import { playbackFilters } from '@mediamanager/tv-library-bundle';
import { tvFilterCatalog } from './filter-runtime';

export function openFilterCatalog() {
  return tvFilterCatalog(playbackFilters, tvPluginHost);
}
