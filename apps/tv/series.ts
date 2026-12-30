import type { createLibraryHub, LibraryEpisode, LibrarySeries, MergedCatalogEntry } from '@mediamanager/app-state/library';
import { firstSeasonId, videoSelection } from '@mediamanager/app-state/video';

type Hub = Pick<ReturnType<typeof createLibraryHub>, 'seriesSeasons' | 'seasonEpisodes'>;
export type Series = { detail: LibrarySeries; episodes: readonly LibraryEpisode[]; seasonId?: string; alternatives?: MergedCatalogEntry };

// An edit or watched-state change can race a rescan. Revalidate the selected
// copy before using either its refreshed metadata or its episode list.
export async function readTVSeries(hub: Hub, id: string, slotId?: string, alternatives?: MergedCatalogEntry,
  requestedSeason?: string, signal?: AbortSignal): Promise<Series> {
  signal?.throwIfAborted();
  const detail = await hub.seriesSeasons(id, slotId, videoSelection(alternatives, slotId, id), signal);
  signal?.throwIfAborted();
  if (detail.id !== id || slotId && detail.slotId && detail.slotId !== slotId) throw Error('response');
  const seasonId = detail.display !== 'episodes' && detail.seasons.some(row => row.id === requestedSeason)
    ? requestedSeason : firstSeasonId(detail);
  const episodes = await hub.seasonEpisodes(detail.id, seasonId, detail.slotId ?? slotId, signal);
  signal?.throwIfAborted();
  return { detail, seasonId, episodes, alternatives };
}
