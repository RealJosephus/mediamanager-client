import { isMediaAddress, matchMediaLink, type MediaLinkRule, type SourceCardPage, type SourceCardShape, type SourceLibraryRequest, type SourceLibraryKind, type SourceLibrarySort, type SourceLibraryTab, type SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { message } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import { appendCards, artwork, cardKey, cardVersionKey, refreshVisiblePages, type AccountHome, type CatalogCard, type CatalogView, type HomeClient, type LibraryHome } from './home.ts';
export { refreshVisiblePages } from './home.ts';
import type { WorkSelection } from './video.ts';
import { mergeCatalogCards, orderCatalogCards } from './catalog-merge.ts';
import { facetNames, facetTitles, useLibraryFilters } from './catalog-filters.ts';
import { suggestionChoices } from './catalog-suggestions.ts';
import { orderKey, selectedOrder } from './library-orders.ts';
import { accountChoices } from './accounts.ts';
import type { SourceLibraryFeature, SourceLibraryResolution, SourceLibraryView } from '@mediamanager/plugin-sdk';

type Folder = { id: string; title: string };
export type LibraryRoute = {
  type: 'library'; slotId: string; viewId: string; parentId?: string; title?: string; tab?: SourceLibraryTab;
  sort?: SourceLibrarySort;
  filters?: SourceLibraryRequest['filters']; ancestors?: readonly Folder[]; stay?: boolean;
};
export type CategoryRoute = { type: 'category'; kind: SourceLibraryKind; slotId?: string; viewId?: string; tab?: SourceLibraryTab; sort?: SourceLibrarySort };
export type CatalogRoute = { type: 'search' } | CategoryRoute | LibraryRoute;
export const defaultSearchExclusions: readonly SourceSearchGroup[] = ['seasons', 'episodes'];

/** A narrower scope can have no types in common with the user's filter. Keep that filter for the return trip. */
export function searchTypeSelection(groups: readonly SourceSearchGroup[], preferred: readonly SourceSearchGroup[]) {
  const defaults: readonly SourceSearchGroup[] = groups.some(group => !defaultSearchExclusions.includes(group)) ? defaultSearchExclusions : [];
  const excluded = groups.length && groups.every(group => preferred.includes(group)) ? defaults : preferred;
  const included = groups.filter(group => !excluded.includes(group));
  return {
    excluded, included,
    defaults: groups.filter(group => !defaults.includes(group)),
    filtered: groups.some(group => excluded.includes(group) !== defaults.includes(group)),
    narrowed: groups.some(group => excluded.includes(group) && !defaults.includes(group)),
    apply(values: readonly SourceSearchGroup[]) {
      if (included.length === values.length && included.every(group => values.includes(group))) return preferred;
      return [...preferred.filter(group => !groups.includes(group)), ...groups.filter(group => !values.includes(group))];
    },
  };
}

type Filters = NonNullable<SourceLibraryRequest['filters']>;
/** Browsing every episode selects a source tab, never an extra source filter. */
export type CatalogSelection = Filters & { allEpisodes?: true };

export function catalogResultTab(tab?: SourceLibraryTab, filters?: CatalogSelection) {
  return tab === 'series' && (filters?.allEpisodes || filters?.episodeFilters?.length) ? 'episodes' : tab;
}

export function catalogQueryFilters({ allEpisodes: _scope, ...filters }: CatalogSelection): Filters {
  return filters;
}

// The choice ids and even the meanings of years and tags can change between
// a series and its episodes. Watch status and favorites apply to either list.
function changeSeriesScope(previous: CatalogSelection, episodes: boolean): CatalogSelection {
  const filters = catalogQueryFilters(previous);
  if ((catalogResultTab('series', previous) === 'episodes') !== episodes) {
    for (const name of facetNames) delete filters[name];
    delete filters.duplicates;
    delete filters.hasMetadata;
    delete filters.missingMetadata;
    delete filters.metadataLocked;
    delete filters.resolution;
    delete filters.videoFeatures;
    delete filters.hdr;
  }
  if (episodes) delete filters.seriesStatuses;
  else delete filters.episodeFilters;
  return filters;
}

export const catalogAlphabet = [...'#ABCDEFGHIJKLMNOPQRSTUVWXYZ'];
const prefixThreshold = 30;
export const catalogSizes = ['large', 'medium', 'small'] as const;
export const catalogShapes = ['poster', 'landscape', 'square', 'banner', 'list'] as const;
const mediaSorts = ['title', 'date-added', 'release', 'year', 'rating', 'recent', 'duration', 'random'] as const;
const nameSorts = ['title', 'random'] as const;

export function catalogControls(tab?: SourceLibraryTab) {
  const named = !!tab && ['persons', 'authors', 'artists', 'album-artists', 'genres', 'studios', 'tags'].includes(tab);
  const film = !!tab && ['movies', 'episodes', 'videos', 'music-videos', 'mixed', 'trailers'].includes(tab);
  const playbackFilter = film || !!tab && ['series', 'books', 'songs', 'albums', 'audiobooks', 'collections', 'playlists'].includes(tab);
  const canFilter = playbackFilter || tab === 'photos' || tab === 'photo-albums';
  const sorts = tab === 'suggestions' || tab === 'upcoming' ? undefined : named ? nameSorts : mediaSorts;
  return { film, playbackFilter, canFilter, sorts, named };
}

export function catalogCount(count: number, t: typeof message, total?: number) {
  const shown = count === 1 ? t('catalog:showingOne') : t('catalog:shown', { count });
  return total != null && total > count ? shown + ' / ' + total : shown;
}

export function cardOpenLabel(card: CatalogCard['card']) {
  return card.kind === 'folder' ? 'player:openFolder' as const : 'home:details' as const;
}

export function folderItemCount(card: CatalogCard['card'], t: typeof message) {
  if (card.kind === 'folder' && card.childCount != null) return t('catalog:folderItems', { count: card.childCount });
}

export function catalogEmpty(tab?: SourceLibraryTab, filtered = false) {
  if (filtered) return { icon: 'filter', title: 'home:noResults' } as const;
  switch (tab) {
    case 'upcoming': return { icon: 'clock', title: 'library:noNextUp' } as const;
    case 'movies': return { icon: 'film', title: 'library:empty' } as const;
    case 'series': return { icon: 'tv', title: 'library:noShows' } as const;
    case 'favorites': return { icon: 'heart', title: 'catalog:favoritesNone' } as const;
    case 'folders': return { icon: 'folder', title: 'player:emptyFolder' } as const;
    case 'playlists': return { icon: 'list-tree', title: 'catalog:playlistNone' } as const;
    case 'books': return { icon: 'book-open', title: 'library:noBooks' } as const;
    case 'photos': case 'photo-albums': return { icon: 'photo', title: 'player:emptyPhotos' } as const;
    case 'artists': case 'album-artists': return { icon: 'user', title: 'library:noArtists' } as const;
    case 'albums': return { icon: 'music', title: 'library:noAlbums' } as const;
    case 'songs': return { icon: 'music', title: 'library:noTracks' } as const;
    case 'audiobooks': return { icon: 'book-open', title: 'library:noAudiobooks' } as const;
    default: return { icon: 'library', title: 'home:empty' } as const;
  }
}

type ResultKind = SourceSearchGroup | CatalogCard['card']['kind'];

export function catalogShape(kind?: SourceLibraryTab | ResultKind, fallback: SourceCardShape = 'poster'): SourceCardShape {
  switch (kind) {
    case 'episodes': case 'upcoming': case 'videos': case 'photos': case 'programs':
    case 'episode': case 'video': case 'photo': case 'program': case 'trailer': case 'recording': return 'landscape';
    case 'persons': case 'authors': case 'genres':
    case 'person': case 'author': case 'genre': case 'album': case 'artist': case 'track': case 'audiobook': case 'channel': return 'square';
    case 'studios': case 'tags': case 'folders':
    case 'studio': case 'tag': case 'folder': return 'list';
    default: return fallback;
  }
}

export function searchLayout(entries: readonly CatalogCard[], group?: SourceSearchGroup): {
  shape: SourceCardShape; mixed: SourceCardShape[];
} {
  const shapes = group ? [] : entries.map(({ card }) => catalogShape(card.kind));
  const shape = shapes[0] ?? catalogShape(group, group && ['albums', 'artists', 'songs', 'channels'].includes(group) ? 'square' : 'poster');
  if (!shapes.some(value => value !== shape)) return { shape, mixed: [] };
  // Folders alongside films often share the film's poster. Keep that image intact.
  const posters = shapes.includes('poster');
  const mixed = shapes.map((value, i) => value !== 'list' ? value
    : posters && entries[i]?.card.kind === 'folder' ? 'poster' : 'square');
  if (mixed.every(value => value === 'poster')) return { shape: 'poster', mixed: [] };
  return { shape: mixed[0]!, mixed };
}

/** A list chosen for titles should not turn people and episodes into the same list. */
export function useCatalogLayout(tab?: SourceLibraryTab, fallback?: SourceCardShape) {
  type Layout = { shape?: SourceCardShape; size?: -1 | 0 | 1 };
  const [choices, set] = useState<Partial<Record<SourceLibraryTab, Layout>>>({});
  const current = tab && choices[tab];
  function change(layout: Layout) {
    if (tab) set(all => ({ ...all, [tab]: { ...all[tab], ...layout } }));
  }
  return { shape: current?.shape ?? catalogShape(tab, fallback), size: current?.size ?? 0, change };
}

const resolutionLabels = {
  sd: 'catalog:sd', hd: 'catalog:hd', '720p': 'catalog:hd720', '1080p': 'catalog:hd1080', '4k': 'catalog:ultra',
} as const satisfies Record<SourceLibraryResolution, string>;
const featureLabels = {
  subtitles: 'catalog:subtitleMode', trailers: 'catalog:trailers', extras: 'catalog:featureExtras',
  themeAudio: 'catalog:featureSongs', themeVideo: 'catalog:featureVideos', stereoscopic: 'catalog:stereoscopic',
} as const satisfies Record<SourceLibraryFeature, string>;

const seriesStatusLabels = { continuing: 'catalog:continuing', ended: 'catalog:ended', unreleased: 'catalog:unreleased' } as const;
const episodeFilterLabels = { specials: 'catalog:specialEpisodes', missing: 'library:missingEpisodes',
  unaired: 'catalog:unairedEpisodes' } as const;

/** Offer only conditions that every source in the active view can enforce. */
export function catalogVideoChoices(targets: readonly { view?: SourceLibraryView; tab?: SourceLibraryTab }[], t: typeof message,
  tab: SourceLibraryTab | undefined = 'series') {
  const series = targets.length > 0 && targets.every(target => target.view?.kind === 'series'
    && (target.tab === 'episodes' || target.tab === 'series'));
  const levels = tab === 'series' && series && targets.every(({ view }) => view?.tabs.includes('series') && view.tabs.includes('episodes'))
    ? (['series', 'episodes'] as const).map(value => ({ value, label: t(`catalog:${value}` as const) })) : [];
  const statuses = (Object.keys(seriesStatusLabels) as (keyof typeof seriesStatusLabels)[])
    .filter(value => tab === 'series' && series && targets.every(({ view }) => view?.tabs.includes('series') && view.seriesStatuses?.includes(value)))
    .map(value => ({ value, label: t(seriesStatusLabels[value]) }));
  const multipleStatuses = statuses.length > 0 && targets.every(({ view }) => view?.multipleSeriesStatuses);
  const episodes = (Object.keys(episodeFilterLabels) as (keyof typeof episodeFilterLabels)[])
    .filter(value => (tab === 'episodes' || levels.length) && targets.every(({ view }) => view?.tabs.includes('episodes') && view.episodeFilters?.includes(value)))
    .map(value => ({ value, label: t(episodeFilterLabels[value]) }));
  const resolutions = (Object.keys(resolutionLabels) as SourceLibraryResolution[])
    .filter(value => targets.length && targets.every(target => target.view?.resolutions?.includes(value)))
    .map(value => ({ value, label: t(resolutionLabels[value]) }));
  const features = (Object.keys(featureLabels) as SourceLibraryFeature[])
    .filter(value => targets.length && targets.every(target => target.view?.videoFeatures?.includes(value)))
    .map(value => ({ value, label: t(featureLabels[value]) }));
  return {
    resolutions: resolutions.length ? [{ value: 'any' as const, label: t('catalog:any') }, ...resolutions] : [],
    features,
    statuses, multipleStatuses, episodes, levels,
    singleStatus: [{ value: 'any', label: t('catalog:any') }, ...statuses],
    filterLevel(previous: CatalogSelection, level?: string): CatalogSelection {
      if (!levels.some(row => row.value === level) || level === catalogResultTab('series', previous)) return previous;
      const filters = changeSeriesScope(previous, level === 'episodes');
      return level === 'episodes' ? { ...filters, allEpisodes: true } : filters;
    },
    filterStatuses(previous: CatalogSelection, next: readonly string[]): CatalogSelection {
      const selected = statuses.filter(row => next.includes(row.value)).map(row => row.value);
      return { ...(selected.length ? changeSeriesScope(previous, false) : previous),
        seriesStatuses: selected.length ? selected : undefined };
    },
    filterEpisodes(previous: CatalogSelection, next: readonly string[]): CatalogSelection {
      const selected = episodes.filter(row => next.includes(row.value)).map(row => row.value);
      if (tab === 'episodes') return { ...previous, episodeFilters: selected.length ? selected : undefined };
      if (!selected.length) return previous.episodeFilters?.length ? changeSeriesScope(previous, false) : previous;
      return { ...changeSeriesScope(previous, true), episodeFilters: selected };
    },
    resolution: (selection: string | undefined) => resolutions.find(row => row.value === selection)?.value,
    selected(selection: readonly string[]) {
      const values = features.filter(row => selection.includes(row.value)).map(row => row.value);
      return values.length ? values : undefined;
    },
  };
}

export function catalogLyricChoices(targets: readonly { view?: SourceLibraryView; tab?: SourceLibraryTab }[], t: typeof message) {
  if (!targets.length || !targets.every(target => target.tab === 'songs' && target.view?.canFilterLyrics)) return;
  return [
    { value: 'any', label: t('catalog:any'), present: undefined },
    { value: 'with', label: t('catalog:withLyrics'), present: true },
    { value: 'without', label: t('catalog:withoutLyrics'), present: false },
  ];
}

/** Describe only the editable filters. Genre, person and folder constraints belong to the route. */
type MetadataTarget = { view?: SourceLibraryView; tab?: SourceLibraryTab };
function metadataSupport(target: MetadataTarget) {
  return target.tab ? target.view?.metadataFilters?.[target.tab] : undefined;
}

export function catalogMetadataChoices(targets: readonly MetadataTarget[], t: typeof message) {
  const supported = targets.map(metadataSupport);
  const modes = targets.map(target => target.view?.collectionGrouping);
  const grouping = modes.length && modes.every(mode => mode === 'optional' || mode === 'ungroup')
    ? (['auto', 'on', 'off'] as const).filter(value => value !== 'on' || !modes.includes('ungroup'))
      .map(value => ({ value, label: t(value === 'auto' ? 'common:automatic' : `common:${value}` as const) })) : [];
  const fields = (supported[0]?.fields ?? []).filter(field =>
    supported.every(row => row?.fields.some(choice => choice.value === field.value)));
  const locks = supported.length && supported.every(row => row?.lock) ? [
    { value: 'any', label: t('catalog:any'), locked: undefined },
    { value: 'locked', label: t('catalog:locked'), locked: true },
    { value: 'unlocked', label: t('catalog:unlocked'), locked: false },
  ] : [];
  return {
    fields, locks, grouping,
    conditions: fields.length ? (['hasMetadata', 'missingMetadata'] as const)
      .map(key => ({ key, label: t(`catalog:${key}` as const) })) : [],
    change(previous: CatalogSelection, key: 'hasMetadata' | 'missingMetadata', next: readonly string[]): CatalogSelection {
      const opposite = key === 'hasMetadata' ? 'missingMetadata' : 'hasMetadata';
      const selected = fields.filter(row => next.includes(row.value)).map(row => row.value);
      const remaining = previous[opposite]?.filter(value => !selected.includes(value));
      return { ...previous, [key]: selected.length ? selected : undefined, [opposite]: remaining?.length ? remaining : undefined,
        groupCollections: selected.length ? undefined : previous.groupCollections };
    },
    lock(previous: CatalogSelection, value?: string): CatalogSelection {
      const metadataLocked = locks.find(row => row.value === value)?.locked;
      return { ...previous, metadataLocked, groupCollections: metadataLocked === undefined ? previous.groupCollections : undefined };
    },
    canGroup(filters: CatalogSelection) {
      return !filters.duplicates && !filters.discFormats?.length && filters.metadataLocked === undefined &&
        !filters.hasMetadata?.length && !filters.missingMetadata?.length;
    },
  };
}

export function catalogFilters(filters: CatalogSelection, t: typeof message, prefix?: string,
  menus: ReturnType<typeof useLibraryFilters>['menus'] = [], targets: readonly MetadataTarget[] = []) {
  const active: { key: keyof CatalogSelection | 'letter'; label: string }[] = [];
  if (prefix) active.push({ key: 'letter', label: prefix });
  if (filters.resumable) active.push({ key: 'resumable', label: t('catalog:progress') });
  else if (filters.played !== undefined) active.push({ key: 'played', label: t(filters.played ? 'catalog:played' : 'catalog:unplayed') });
  if (filters.favorite) active.push({ key: 'favorite', label: t('catalog:favorites') });
  if (filters.duplicates) active.push({ key: 'duplicates', label: t('catalog:duplicates') });
  if (filters.metadataLocked !== undefined) active.push({ key: 'metadataLocked',
    label: t('catalog:metadataLock') + ' · ' + t(filters.metadataLocked ? 'catalog:locked' : 'catalog:unlocked') });
  for (const key of ['hasMetadata', 'missingMetadata'] as const) {
    const values = filters[key];
    if (!values?.length) continue;
    const fields = targets.flatMap(target => metadataSupport(target)?.fields ?? []);
    const labels = values.map(value => fields.find(field => field.value === value)?.label).filter(Boolean);
    active.push({ key, label: [t(`catalog:${key}` as const), ...labels].join(' · ') });
  }
  if (filters.allEpisodes) active.push({ key: 'allEpisodes', label: t('catalog:episodes') });
  if (filters.seriesStatuses?.length) active.push({ key: 'seriesStatuses',
    label: t('catalog:seriesStatus') + ' · ' + filters.seriesStatuses.map(value => t(seriesStatusLabels[value])).join(', ') });
  if (filters.episodeFilters?.length) active.push({ key: 'episodeFilters',
    label: t('catalog:episodes') + ' · ' + filters.episodeFilters.map(value => t(episodeFilterLabels[value])).join(', ') });
  for (const key of facetNames) {
    const values = filters[key];
    if (!values?.length) continue;
    const choices = menus.find(menu => menu.name === key)?.choices;
    const labels = values.map(value => choices?.find(item => item.value === value)?.label ?? value);
    active.push({ key, label: t(facetTitles[key]) + ' ' + labels.join(', ') });
  }
  if (filters.resolution) active.push({ key: 'resolution', label: t(resolutionLabels[filters.resolution]) });
  if (filters.lyrics !== undefined) active.push({ key: 'lyrics', label: t(filters.lyrics ? 'catalog:withLyrics' : 'catalog:withoutLyrics') });
  if (filters.videoFeatures?.length) active.push({ key: 'videoFeatures',
    label: t('catalog:featureList') + ' ' + filters.videoFeatures.map(value => t(featureLabels[value])).join(', ') });
  if (filters.hdr) active.push({ key: 'hdr', label: t('catalog:hdr') });
  if (filters.groupCollections !== undefined) active.push({ key: 'groupCollections',
    label: t('catalog:group') + ' · ' + t(filters.groupCollections ? 'common:on' : 'common:off') });
  return active;
}

export type CatalogConditions = {
  tab?: SourceLibraryTab; sort?: SourceLibraryRequest['sort']; descending?: boolean; filters?: CatalogSelection;
  text?: string; group?: SourceSearchGroup; sourceIds?: readonly string[]; letter?: string; limit: number;
  excludeGroups?: readonly SourceSearchGroup[];
  identifiers?: readonly { pluginId: string; id: string }[];
};

export function catalogIdentifiers(text: string, plugins: readonly {
  id: string; enabled: boolean; mediaLinks?: readonly MediaLinkRule[];
}[]) {
  const matches = plugins.flatMap(plugin => {
    const match = plugin.enabled && matchMediaLink(plugin.mediaLinks, text);
    return match ? [{ pluginId: plugin.id, id: match.id }] : [];
  });
  return matches.length || isMediaAddress(text) ? matches : undefined;
}

export function catalogWork(card: CatalogCard['card']): WorkSelection | undefined {
  const { id, title: name } = card;
  if (card.kind === 'person') return { person: { id, name, imageUrl: artwork(card, 'square') } };
  if (card.kind === 'studio') return { term: { id, name, kind: 'studio' } };
}

export function catalogTarget({ card, slot, viewId }: CatalogCard, views: readonly CatalogView[], from?: CatalogRoute): CatalogRoute | undefined {
  // Global credits span every library on the selected source. A library tab keeps its own scope.
  if (from?.type === 'search' && catalogWork(card)) return;
  const available = views.filter(item => item.slot.slotId === slot.slotId);
  const local = from?.type === 'library' ? available.find(item => item.view.id === from.viewId)
    : from?.type === 'category' ? available.find(item => item.view.kind === from.kind &&
      (!(viewId ?? from.viewId) || item.view.id === (viewId ?? from.viewId))) : undefined;
  const filter = { genre: 'genreId', studio: 'studioId', tag: 'tagId', author: 'personId', person: 'personId' } as const;
  const nested = ['folder', 'photo-album'].includes(card.kind);
  if (!nested && !Object.hasOwn(filter, card.kind)) return;
  const target = local ?? available.find(item => item.view.id === card.parentId) ??
    (card.kind === 'photo-album' ? available.find(item => item.view.kind === 'photos' || item.view.kind === 'home-videos') : undefined) ??
    available.find(item => item.view.kind === (card.kind === 'photo-album' ? 'photos' : card.kind === 'author' ? 'books'
      : 'movies')) ?? available[0];
  if (!target) return;
  const view = target.view;
  const tabs: SourceLibraryTab[] = ['movies', 'series', 'albums', 'videos', 'books', 'audiobooks', 'mixed', 'photos', 'folders'];
  const tab = tabs.find(tab => view.tabs.includes(tab)) ?? view.tabs[0];
  const ancestors = nested && local && from?.type === 'library' && from.parentId
    ? [...from.ancestors ?? [], { id: from.parentId, title: from.title ?? from.parentId }] : undefined;
  return { type: 'library', viewId: view.id, slotId: slot.slotId, title: card.title,
    tab: nested && view.tabs.includes('folders') ? 'folders' : tab,
    ...(ancestors && { ancestors }),
    parentId: nested ? card.id : undefined,
    filters: nested ? undefined : { [filter[card.kind as keyof typeof filter]]: card.id } };
}

export function folderAncestors(route: CatalogRoute, view?: CatalogView['view']): LibraryRoute[] {
  if (route.type !== 'library' || !route.parentId || !view || view.id !== route.viewId || !view.tabs.includes('folders')) return [];
  const root: LibraryRoute = { type: 'library', tab: 'folders', slotId: route.slotId, viewId: view.id, title: view.name, stay: true };
  return [root, ...(route.ancestors ?? []).map(({ id, title }, index) =>
    ({ ...root, parentId: id, title, ancestors: route.ancestors?.slice(0, index) }))];
}

/** Automatic jumps replace the current page. Choosing a breadcrumb also
 * removes the descendants, including any skipped intermediate directories. */
export function folderPath<T extends CatalogRoute | string>(path: readonly T[], next: LibraryRoute): (T | LibraryRoute)[] {
  const result = path.slice(0, -1);
  if (next.stay) {
    while (result.length) {
      const last = result.at(-1);
      if (!last || typeof last === 'string' || last.type !== 'library' || last.slotId !== next.slotId || last.viewId !== next.viewId
        || last.filters || next.parentId && (!last.parentId || (last.ancestors?.length ?? 0) < (next.ancestors?.length ?? 0))) break;
      result.pop();
    }
  }
  return [...result, next];
}

export function singleFolderDestination(route: CatalogRoute, source: CatalogView, page: Cursor, options: CatalogConditions): LibraryRoute | undefined {
  if (route.type !== 'library' || route.stay || options.tab !== 'folders' || route.filters || options.letter
    || route.viewId !== source.view.id || route.slotId !== source.slot.slotId || !source.model.library.autoJumpSingleFolder
    || Object.values(options.filters ?? {}).some(value => value !== undefined)
    || page.loading || page.failed || page.start || page.previous || page.next !== null || page.total !== 1 || page.entries.length !== 1) return;
  const child = page.entries[0]!;
  if (child.kind !== 'folder' || child.id === route.viewId || child.id === route.parentId
    || route.ancestors?.some(parent => parent.id === child.id) || (route.ancestors?.length ?? 0) >= 64) return;
  const target = catalogTarget({ slot: source.slot, card: child }, [source], route);
  if (target?.type === 'library' && target.tab === 'folders') return target;
}

export function routeViews(route: CatalogRoute, home: Pick<LibraryHome, 'views'>) {
  return home.views.filter(({ slot, view }) => route.type === 'library' ? route.viewId === view.id && slot.slotId === route.slotId
    : route.type === 'category' && view.kind === route.kind &&
      (!route.slotId || route.slotId === slot.slotId) && (!route.viewId || route.viewId === view.id));
}
export function normalizedTab(tab: SourceLibraryTab, kind: SourceLibraryKind) {
  return tab === 'videos' && kind === 'movies' ? 'movies' : tab;
}
export function libraryTabs(views: readonly CatalogView[]) {
  const tabs = [...new Set(views.flatMap(({ view }) => view.tabs.map(tab => normalizedTab(tab, view.kind))))];
  if (views.every(({ view }) => view.kind === 'series' && view.tabs.includes('series') && view.tabs.includes('episodes')))
    return tabs.filter(tab => tab !== 'episodes');
  return tabs;
}

export function catalogLanding(route: CatalogRoute, views: readonly CatalogView[], tabs = libraryTabs(views)) {
  const view = views[0]?.view;
  if (!view) return;
  const explicit = (route.type === 'library' || route.type === 'category') ? route.tab : undefined;
  const landing = normalizedTab(explicit || view.defaultLandingTab, view.kind);
  if (view.kind === 'series' && landing === 'episodes' && !tabs.includes(landing)) return tabs.includes('series') ? 'series' : tabs[0];
  return tabs.includes(landing) ? landing : tabs[0];
}

export function useCatalogControls(route: CatalogRoute, views: readonly CatalogView[], orders: LibraryHome['orders'], t: typeof message) {
  const tabs = libraryTabs(views);
  const [picked, setTab] = useState<SourceLibraryTab>();
  const tab = picked && tabs.includes(picked) ? picked : catalogLanding(route, views, tabs);
  const [filters, setFilters] = useState<CatalogSelection>({});
  const [index, setIndex] = useState<{ value: string; mode: SourceCardPage['alphabet'] }>();
  const [choices, set] = useState<Partial<Record<SourceLibraryTab, { sort: SourceLibrarySort; descending: boolean }>>>({});
  const pref = tab === 'episodes' || tab === 'series' ? orders.series : tab === 'movies' ? orders.movies : undefined;
  const library = (tab === 'movies' || tab === 'series') && views[0]?.view.kind === tab &&
    (route.type === 'category' || route.type === 'library' && !route.filters && !route.parentId);
  const key = library ? orderKey(views[0]!.view.id, views.length > 1 ? tab : undefined) : undefined;
  const saved = key && selectedOrder(views, key);
  const routeSort = !picked && (route.type === 'library' || route.type === 'category') ? route.sort : undefined;
  const selection = tab && choices[tab] || (routeSort ? {
    sort: routeSort, descending: routeSort !== 'title',
  } : saved || {
    sort: pref?.value ?? views[0]?.view.defaultSort ?? 'title', descending: !!pref,
  });
  const controls = catalogControls(tab);
  const { sort, descending } = controls.named && selection.sort !== 'title'
    ? { sort: 'title' as const, descending: false } : selection;
  // A prefix narrows the results. A jump only positions the current ordered list.
  const letter = sort === 'title' ? index?.value : undefined;
  const prefix = index?.mode === 'filter' ? letter : undefined;
  const appliedFilters = (menus: ReturnType<typeof useLibraryFilters>['menus'], targets?: readonly MetadataTarget[]) =>
    catalogFilters(filters, t, prefix, menus, targets);
  function jump(value: string, pages: Pick<ReturnType<typeof useCatalogPages>, 'alphabet' | 'single' | 'reload'>) {
    const { single: page, alphabet: mode } = pages;
    if (value === letter && page?.failed && !page.entries.length) {
      if (!page.loading) pages.reload();
      return undefined;
    }
    // A previous page may have moved the original destination down several rows.
    if (value === letter && mode === 'jump' && page?.jumpKey) {
      return Math.max(0, page.entries.findIndex(entry => cardVersionKey(entry) === page.jumpKey));
    }
    setIndex({ value, mode });
    return undefined;
  }
  function filter(next: CatalogSelection) {
    setFilters(next);
    if (!prefix) setIndex(undefined);
  }
  function removeFilter(key: keyof CatalogSelection | 'letter') {
    if (key === 'letter') setIndex(undefined);
    else if (tab === 'series' && (key === 'allEpisodes' || key === 'episodeFilters')) filter(changeSeriesScope(filters, false));
    else filter({ ...filters, [key]: undefined });
  }
  function reset() { setFilters({}); setIndex(undefined); }
  function selectTab(value: SourceLibraryTab) {
    if (tab !== value) { setTab(value); reset(); }
  }
  function order(next: SourceLibrarySort, down = next === sort ? descending : next !== 'title') {
    if (next !== 'title' || !prefix) setIndex(undefined);
    if (tab) set(current => ({ ...current, [tab]: { sort: next, descending: down } }));
    if (library && next !== 'random' && next !== 'order') orders.saveOrder(views, { sort: next, descending: down });
  }
  const releaseLabel = tab === 'episodes' || tab === 'series' ? 'airDate' : tab === 'movies' ? 'movieDate' : 'release';
  return { tabs, tab, resultTab: catalogResultTab(tab, filters), selectTab, sort, descending, order, releaseLabel, ...controls,
    letter, jump, filters, filter, appliedFilters, removeFilter, reset } as const;
}

interface Cursor extends SourceCardPage {
  revision?: string;
  pageCount?: number;
  manualMore?: boolean;
  loading?: boolean;
  direction?: 'previous' | 'more';
  failed?: string;
  stalled?: number;
  previous?: number;
  retryPrevious?: boolean;
  jumpKey?: string;
}
interface PageRequest {
  revision: string;
  owner: AbortController;
  committed?: Cursor;
}
interface Target extends AccountHome {
  id: string;
  identifier?: string;
  suggestionScope?: SourceLibraryRequest['suggestionScope'];
  view?: CatalogView['view'];
  tab?: SourceLibraryTab;
}

export function acceptPage(cursor: Cursor | undefined, page: SourceCardPage & Pick<Cursor, 'pageCount' | 'manualMore'>, offset: number, previous: boolean): Cursor {
  const existing = cursor?.entries ?? [];
  const entries = previous ? appendCards(page.entries, { entries: existing, next: null }).entries : appendCards(existing, page).entries;
  const next = previous && cursor ? cursor.next : page.next;
  const start = previous || !cursor ? page.start ?? offset : cursor.start ?? 0;
  const stalled = !previous && next !== null && next <= offset && existing.length === entries.length ? (cursor?.stalled ?? 0) + 1 : 0;
  return { entries, start, next: next === null ? null : Math.max(next, offset), total: page.total,
    ...(page.suggestionGroups && { suggestionGroups: page.suggestionGroups }),
    ...(page.historyRevision && { historyRevision: page.historyRevision }),
    pageCount: (cursor?.pageCount ?? 0) + (page.pageCount ?? 1),
    manualMore: previous ? cursor?.manualMore : page.manualMore || next !== null && existing.length === entries.length,
    prefixes: page.prefixes ?? cursor?.prefixes,
    alphabet: page.alphabet, previous: page.alphabet === 'jump' && start > 0 ? start : undefined, stalled,
    failed: stalled >= 2 ? 'stalled' : undefined };
}

export function libraryTargets(route: CatalogRoute, home: Pick<LibraryHome, 'accounts' | 'views'>, options: CatalogConditions): Target[] {
  if (route.type === 'search') return home.accounts.flatMap(account => {
    const search = account.model.search;
    const identifier = options.identifiers?.find(item => item.pluginId === account.slot.pluginId)?.id;
    if (options.sourceIds && !options.sourceIds.includes(account.slot.slotId) || !search || !search.groups.length || options.group && !search.groups.includes(options.group) ||
      options.excludeGroups && search.groups.every(group => options.excludeGroups!.includes(group)) ||
      !options.text && !identifier && search.empty === 'none' || options.identifiers && !identifier || isMediaAddress(options.text ?? '')) return [];
    return [{ ...account, identifier, id: JSON.stringify([account.slot.slotId, account.model.catalogScope]) }];
  });
  const accounts = new Set<string>();
  return routeViews(route, home).flatMap<Target>(entry => {
    const requested = catalogResultTab(options.tab, options.filters);
    const tab = requested ? entry.view.tabs.find(tab => normalizedTab(tab, entry.view.kind) === requested) : entry.view.defaultLandingTab;
    if (!tab) return [];
    const identity = [entry.slot.slotId, entry.view.id, entry.model.catalogScope];
    if (tab === 'suggestions' && (entry.view.suggestionScope === 'account' || entry.view.suggestionScope === 'mixed')) {
      const account = JSON.stringify([entry.slot.slotId, entry.view.kind, entry.model.catalogScope]);
      const first = !accounts.has(account);
      accounts.add(account);
      if (entry.view.suggestionScope === 'mixed') {
        const targets: Target[] = [{ ...entry, tab, id: JSON.stringify([...identity, 'library']), suggestionScope: 'library' }];
        if (first) targets.push({ ...entry, tab, id: JSON.stringify([...identity, 'account']), suggestionScope: 'account' });
        return targets;
      }
      if (!first) return [];
    }
    return [{ ...entry, tab, id: JSON.stringify(identity) }];
  });
}

function shuffled(values: readonly CatalogCard[]) {
  const entries = [...values];
  for (let i = entries.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [entries[i], entries[j]] = [entries[j]!, entries[i]!];
  }
  return entries;
}

type SearchFeed = 'recent' | 'suggestions';

// Keep recommendations out of personal history even when an identical work
// is available from a higher priority account. Merge only within the chosen feed.
export function searchFeed(cards: CatalogCard[], historySlots: ReadonlySet<string>, preferred: SearchFeed = 'recent') {
  const recent: CatalogCard[] = [], suggestions: CatalogCard[] = [];
  for (const card of cards) (historySlots.has(card.slot.slotId) ? recent : suggestions).push(card);
  const both = !!recent.length && !!suggestions.length;
  const selected: SearchFeed = both ? preferred : recent.length ? 'recent' : 'suggestions';
  return { selected, both, cards: selected === 'recent' ? recent : suggestions };
}

export function useCatalogPages(client: HomeClient, home: LibraryHome, route: CatalogRoute, options: CatalogConditions, foreground = true,
  visitFolder?: (route: LibraryRoute) => void, draft?: CatalogSelection) {
  const { collator } = useDeviceFormats();
  if (route.type === 'search' && options.text && !options.group && !options.excludeGroups) {
    options = { ...options, excludeGroups: defaultSearchExclusions };
  }
  const targets = libraryTargets(route, home, options);
  const filterTargets = draft ? libraryTargets(route, home, { ...options, filters: draft }) : targets;
  // Language values are source codes. Refresh their display names with the
  // current account and library even when the filter sheet is closed.
  const needsLabels = !!(options.filters?.audioLanguages?.length || options.filters?.subtitleLanguages?.length);
  const facets = useLibraryFilters(client, home, filterTargets, route, foreground && (!!draft || needsLabels));
  const [revision, retry] = useState(0);
  const key = JSON.stringify([route, options, home.key]);
  const refreshToken = JSON.stringify([revision, home.revision]);
  const active = useMemo(() => new Map<string, Cursor>(), [key]);
  const [chosenFeed, chooseFeed] = useState<{ key: string; feed: SearchFeed }>();
  const preferred = chosenFeed?.key === key ? chosenFeed.feed : undefined;
  const [pickedGroup, pickGroup] = useState<{ key: string; value: string }>();
  const group = pickedGroup?.key === key ? pickedGroup.value : undefined;
  const [state, setState] = useState({ key, pages: active });
  const pages = state.key === key ? state.pages : active;
  const current = useRef(active);
  const live = useRef(false);
  const inFlight = useRef(new Map<string, PageRequest>());
  const seenRefresh = useRef(new Map<string, string>());
  function request(target: Target, previous = false, refresh = false) {
    if (!live.current || current.current !== active || target.presentationState) return;
    const { id, slot: { slotId }, model } = target;
    const old = active.get(id);
    // Keep settled cards mounted across a new presentation for this same
    // scope and query. Only the new revision can replace them or finish a read.
    const changed = !!old && old.revision !== model.revision;
    const revalidate = refresh || changed;
    const offset = revalidate ? (old?.start ?? 0) : previous ? Math.max(0, (old?.previous ?? 0) - options.limit) : old ? old.next : 0;
    const pending = inFlight.current;
    if (pending.get(id)?.revision === model.revision || offset === null || previous && !old?.previous) return;
    const operation = { revision: model.revision, owner: new AbortController(), committed: old };
    const { signal } = operation.owner;
    const cancelled = () => current.current !== active || !live.current || pending.get(id) !== operation;
    function put(value: Cursor) {
      if (cancelled()) return;
      const jumpKey = old?.jumpKey ?? (options.letter && value.alphabet === 'jump' && value.entries[0]
        ? cardVersionKey(value.entries[0]) : undefined);
      active.set(id, { ...value, jumpKey, revision: model.revision });
      setState({ key, pages: new Map(active) });
    }
    const before = old ?? { entries: [], next: 0 };
    pending.get(id)?.owner.abort();
    pending.set(id, operation);
    // An empty page is also a settled result. Keep its actions mounted during a background refresh.
    if (!revalidate || old?.failed && !old.entries.length) {
      // Keep the initiating control in place while its request is pending.
      put({ ...before, loading: true, direction: !old || old.failed ? undefined : previous ? 'previous' : 'more' });
    }
    const fetch = async (start: number): Promise<SourceCardPage> => {
      if (route.type === 'search') return client.searchCatalog(slotId, model.revision, {
        group: options.group, excludeGroups: options.excludeGroups, text: target.identifier ?? options.text ?? '',
        offset: start, limit: options.limit,
      }, signal);
      const filters = await facets.scope(target, catalogQueryFilters({ ...options.filters, ...route.type === 'library' && route.filters }), signal);
      if (!filters || cancelled()) return { entries: [], start, next: null, total: 0 };
      const supported = metadataSupport(target);
      if (filters.metadataLocked !== undefined && !supported?.lock
        || [filters.hasMetadata, filters.missingMetadata].some(values =>
          values?.some(value => !supported?.fields.some(field => field.value === value)))) throw Error('configuration-changed');
      return client.libraryPage(slotId, model.revision, { viewId: target.view!.id, tab: target.tab!, offset: start,
        ...(target.suggestionScope && { suggestionScope: target.suggestionScope }),
        limit: previous ? old!.previous! - start : options.limit,
        parentId: route.type === 'library' ? route.parentId : undefined, sort: options.sort, descending: options.descending,
        ...(!previous && targets.length === 1 && options.sort === 'title' && start === offset && (!old?.pageCount || revalidate)
          ? { prefixThreshold } : {}),
        filters, letter: !old?.pageCount || old.alphabet === 'filter' ? options.letter : undefined }, signal);
    };
    const read = revalidate || previous
      ? refreshVisiblePages(fetch, cardVersionKey, previous ? old!.previous! - offset : old?.pageCount ?? 1, cancelled,
          offset, previous ? old?.previous : undefined)
      : fetch(offset);
    void read.then(page => put(revalidate ? acceptPage(undefined, page, offset, false) : acceptPage(old, page, offset, previous)), error => {
      const failed = error instanceof Error ? error.message : 'unavailable';
      const discard = changed || ['unauthorized', 'forbidden', 'configuration-changed'].includes(failed);
      if (revalidate && !discard && before.entries.length && !before.historyRevision) return;
      put(discard ? { entries: [], next: 0, failed } : { ...before, failed, retryPrevious: previous, loading: false });
    }).finally(() => { if (pending.get(id) === operation) pending.delete(id); });
  }
  const sources = JSON.stringify(targets.map(item => [item.id, item.model.revision, item.presentationState]));
  useLayoutEffect(() => {
    current.current = active;
    const operations = new Map<string, PageRequest>();
    inFlight.current = operations;
    seenRefresh.current = new Map();
    return () => {
      live.current = false;
      for (const operation of operations.values()) operation.owner.abort();
      operations.clear();
    };
  }, [active]);
  useLayoutEffect(() => {
    live.current = foreground;
    const available = new Map(targets.filter(target => foreground && !target.presentationState)
      .map(target => [target.id, target.model.revision]));
    let restored = false;
    for (const [id, request] of inFlight.current) if (available.get(id) !== request.revision) {
      request.owner.abort();
      inFlight.current.delete(id);
      seenRefresh.current.delete(id);
      // A revalidation can fail while keeping the displayed cards. Restore
      // their previous cursor now so it cannot retain a cancelled spinner.
      if (active.get(id)?.loading) {
        if (request.committed) active.set(id, request.committed);
        else active.delete(id);
        restored = true;
      }
    }
    const visible = new Set(targets.map(target => target.id));
    const previousSize = active.size;
    for (const id of active.keys()) if (!visible.has(id)) {
      active.delete(id);
      seenRefresh.current.delete(id);
    }
    if (restored || active.size !== previousSize) setState({ key, pages: new Map(active) });
  }, [sources, active, foreground]);
  useEffect(() => {
    if (!foreground) return;
    for (const target of targets) {
      if (target.presentationState) continue;
      const needsRevalidate = seenRefresh.current.get(target.id) !== refreshToken;
      seenRefresh.current.set(target.id, refreshToken);
      const page = active.get(target.id);
      if (!page || needsRevalidate || page.revision !== target.model.revision) request(target, false, !!page);
    }
  }, [sources, active, foreground, key, refreshToken]);
  const result = useMemo(() => {
    const known = new Map<string, CatalogCard>(), pending: Target[] = [], failed: Target[] = [], more: Target[] = [], previous: Target[] = [];
    const recent: { target: Target; revision: string }[] = [];
    const historySlots = new Set<string>();
    const suggestions: ReturnType<typeof suggestionChoices> = [];
    const multipleViews = targets.filter(target => target.suggestionScope !== 'account').length > 1;
    for (const target of targets) {
      const page = pages.get(target.id);
      // Determine ownership before merging duplicate cards. A suggestion on
      // another account must never authorize clearing this one's history.
      if (route.type === 'search' && !options.text && !target.identifier && target.model.search?.empty === 'recent' && page?.entries.length) {
        historySlots.add(target.slot.slotId);
        if (page.historyRevision && page.revision === target.model.revision && !target.presentationState && !page.loading && !page.failed) {
          recent.push({ target, revision: page.historyRevision });
        }
      }
      if (target.presentationState === 'refreshing' || !target.presentationState && (!page || page.loading)) pending.push(target);
      if (target.presentationState === 'stale' || page?.failed) failed.push(target);
      else if (!target.presentationState && page && !page.loading) {
        if (page.next !== null) more.push(target);
        if (page.previous) previous.push(target);
      }
      const cards: CatalogCard[] = [];
      const accountSuggestions = target.tab === 'suggestions'
        && (target.suggestionScope === 'account' || target.view?.suggestionScope === 'account');
      for (const card of page?.entries ?? []) {
        const entry = { card, slot: target.slot, viewId: accountSuggestions ? undefined : target.view?.id, catalogScope: target.model.catalogScope };
        const identity = cardKey(entry);
        if (!accountSuggestions || !known.has(identity)) known.set(identity, entry);
        if (page?.suggestionGroups?.length) cards.push(entry);
      }
      if (target.tab === 'suggestions' && page?.suggestionGroups?.length) {
        const scope = multipleViews ? [home.sourceName(target.slot),
          accountSuggestions ? undefined : target.view?.name].filter(Boolean).join(' · ') : undefined;
        suggestions.push(...suggestionChoices(target.id, page, cards, scope));
      }
    }
    const all = [...known.values()];
    const feed = route.type === 'search' && !options.text && !options.identifiers ? searchFeed(all, historySlots, preferred) : undefined;
    const cards = feed?.cards ?? all;
    const combined = targets.length > 1 ? mergeCatalogCards(cards, home.scope.slots.map(slot => slot.slotId),
      { duplicates: options.filters?.duplicates }) : cards;
    const selectedGroup = suggestions.find(row => row.value === group);
    const entries = selectedGroup?.entries ?? (targets.length > 1 && route.type !== 'search' && options.tab !== 'suggestions'
      ? orderCatalogCards(combined, options.sort, options.descending, collator) : combined);
    const loadingMore = pending.some(target => pages.get(target.id)?.direction === 'more');
    const loadingPrevious = pending.some(target => pages.get(target.id)?.direction === 'previous');
    const initial = pending.some(target => {
      const page = pages.get(target.id);
      return !page?.entries.length && !page?.direction && !page?.failed;
    });
    return { entries, pending, failed, previous, more, loadingMore, loadingPrevious, initial,
      suggestions: suggestions.map(({ value, label }) => ({ value, label })), group: selectedGroup?.value,
      recent: feed?.selected === 'recent' ? recent : [], both: feed?.both, feed: feed?.selected };
  }, [pages, sources, preferred, group, options.filters?.duplicates, options.sort, options.descending, options.tab, collator]);
  useEffect(() => {
    if (pickedGroup && (pickedGroup.key !== key || !result.group && !result.pending.length))
      pickGroup(undefined);
  }, [key, pickedGroup, result.group, result.pending.length]);
  const [review, setReview] = useState<{ slotId: string; targetId: string; revision: string; label: string }>();
  const [clearing, setClearing] = useState(false);
  const clearingNow = useRef(false);
  const labels = result.recent.length ? accountChoices(home.scope.slots) : [];
  const choices = result.recent.map(({ target, revision }) => ({
    slotId: target.slot.slotId, targetId: target.id, revision, label: labels.find(row => row.value === target.slot.slotId)!.label,
  }));
  const selected = review && foreground && result.recent.find(({ target, revision }) =>
    target.id === review.targetId && revision === review.revision);
  useEffect(() => {
    if (review && !selected && !clearing) setReview(undefined);
  }, [review, selected, clearing]);
  const history = {
    choices, review: selected ? review : undefined, clearing,
    select(feed: SearchFeed) {
      if (result.both && !clearingNow.current) {
        setReview(undefined);
        chooseFeed({ key, feed });
      }
    },
    ask(choice?: typeof review) { if (!clearingNow.current) setReview(choice); },
    async clear() {
      if (!selected || clearingNow.current || current.current !== active || !live.current) return;
      const { target, revision } = selected;
      if (active.get(target.id)?.historyRevision !== revision || inFlight.current.has(target.id)) {
        setReview(undefined);
        throw new Error('configuration-changed');
      }
      clearingNow.current = true;
      setClearing(true);
      try {
        await client.clearSearchHistory(target.slot.slotId, target.model.revision, revision);
      } finally {
        clearingNow.current = false;
        setReview(undefined);
        setClearing(false);
        // A lost response can still mean the server cleared the account. Drop
        // the consumed grant and reload just that source, even on failure.
        if (current.current === active && live.current && active.get(target.id)?.historyRevision === revision) {
          active.delete(target.id);
          setState({ key, pages: new Map(active) });
          request(target);
        }
      }
    },
  };
  const [random, shuffle] = useState<{ key: string; original: CatalogCard[]; entries: CatalogCard[] }>();
  const only = targets.length === 1 ? pages.get(targets[0]!.id) : undefined;
  const mixed = random?.key === key && random.original === result.entries;
  const first = targets[0];
  const parents = folderAncestors(route, first?.view);
  // Keep the focused index mounted until the same library tab returns a new result.
  const [lastIndex, rememberIndex] = useState<{ id: string; tab?: SourceLibraryTab; mode: NonNullable<SourceCardPage['alphabet']>;
    prefixes?: SourceCardPage['prefixes'] }>();
  const indexSource = route.type !== 'search' && targets.length === 1 && options.sort === 'title' ? first?.id : undefined;
  const mode = (only?.total ?? 0) > prefixThreshold || options.letter ? only?.alphabet : undefined;
  const waiting = !!result.pending.length || !!only?.failed;
  const retained = waiting && lastIndex?.id === indexSource && lastIndex?.tab === options.tab ? lastIndex : undefined;
  const prefixes = retained?.prefixes ?? only?.prefixes ?? catalogAlphabet;
  const alphabet = indexSource && !mixed && prefixes.length ? retained?.mode ?? mode : undefined;
  useLayoutEffect(() => {
    if (!waiting) rememberIndex(indexSource && mode ? { id: indexSource, tab: options.tab, mode, prefixes: only?.prefixes } : undefined);
  }, [waiting, indexSource, options.tab, mode, only?.prefixes]);
  useEffect(() => {
    if (!foreground || !visitFolder || !only || mixed || !first?.view) return;
    const target = singleFolderDestination(route, { ...first, view: first.view }, only, options);
    if (target) visitFolder(target);
  }, [foreground, key, only, mixed, sources, visitFolder]);
  const total = only && (only.next !== null || only.previous) ? only.total : undefined;
  const canFilterDuplicates = filterTargets.length > 0 && filterTargets.every(target => target.tab && target.view?.duplicateTabs?.includes(target.tab));
  return { ...result, history, key: result.group ? JSON.stringify([key, result.group]) : key,
    targets, filterTargets, facets, mixed, single: only, alphabet, prefixes, total, parents, canFilterDuplicates,
    selectSuggestion(value: string) {
      pickGroup(result.suggestions.some(row => row.value === value) ? { key, value } : undefined);
    },
    entries: mixed ? random.entries : result.entries,
    showPrevious: !mixed && (result.previous.length > 0 || result.loadingPrevious),
    showMore: !mixed && (result.more.length > 0 || result.loadingMore),
    shuffle: () => shuffle(mixed ? undefined : { key, original: result.entries, entries: shuffled(result.entries) }),
    retry(target: Target) {
      if (target.presentationState === 'stale') home.refresh();
      else request(target, pages.get(target.id)?.retryPrevious);
    },
    loadMore() { if (!mixed) result.more.forEach(item => request(item)); },
    autoLoadMore() { if (!mixed) result.more.forEach(item => { if (!pages.get(item.id)?.manualMore) request(item); }); },
    loadPrevious() { result.previous.forEach(item => request(item, true)); },
    reload() { retry(value => value + 1); } };
}
