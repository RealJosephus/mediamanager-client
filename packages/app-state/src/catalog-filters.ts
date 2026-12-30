import type { SourceLibraryFacet, SourceLibraryFacets, SourceLibraryRequest, SourceLibraryTab } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useState } from 'react';
import { mediaOrder, useDeviceFormats } from '@mediamanager/i18n/react';
import type { AccountHome, CatalogView, HomeClient, LibraryHome } from './home.ts';
import type { CatalogRoute } from './catalog.ts';

type Filters = NonNullable<SourceLibraryRequest['filters']>;
type Target = AccountHome & { id: string; view?: CatalogView['view']; tab?: SourceLibraryTab };
type Choice = { label: string; value: string };

export const facetTitles = {
  genres: 'catalog:genres', tags: 'catalog:tags', studios: 'catalog:studios', years: 'catalog:year', ratings: 'catalog:parental',
  audioLanguages: 'catalog:trackLanguages', subtitleLanguages: 'catalog:captionLanguages',
  discFormats: 'catalog:discFormats',
  containers: 'catalog:containers', audioCodecs: 'catalog:audioCodecs', audioLayouts: 'catalog:audioLayouts',
  videoCodecs: 'catalog:videoCodecs', videoRanges: 'catalog:videoRanges', subtitleCodecs: 'catalog:subtitleCodecs',
} as const satisfies Record<SourceLibraryFacet, string>;
export const facetNames = Object.keys(facetTitles) as SourceLibraryFacet[];

export function selectLibraryFacet(previous: Filters, name: SourceLibraryFacet, values: readonly string[]): Filters {
  return { ...previous, [name]: values.length ? values : undefined,
    ...(name === 'discFormats' && values.length && { groupCollections: undefined }) };
}

// Display names can be shared across libraries. Source-specific identifiers
// never leave the scope that resolved them, including after a refresh.
function sharedValue(name: SourceLibraryFacet, choice: Choice) {
  return name === 'audioLanguages' || name === 'subtitleLanguages' ? choice.value : choice.label;
}
export function mergeLibraryFilters(sources: readonly SourceLibraryFacets[], pinned?: Filters, collator = mediaOrder()) {
  return facetNames.flatMap(name => {
    if (name === 'genres' && pinned?.genreId || name === 'tags' && pinned?.tagId || name === 'studios' && pinned?.studioId) return [];
    const items = new Map<string, Choice>();
    for (const source of sources) for (const item of source[name] ?? []) {
      const value = sharedValue(name, item);
      if (!items.has(value)) items.set(value, { value, label: item.label });
    }
    const choices = [...items.values()].sort((a, b) => name === 'years' ? Number(b.value) - Number(a.value)
      : collator.compare(a.label, b.label));
    return choices.length ? [{ name, title: facetTitles[name], choices }] : [];
  });
}

/** OR within a facet, AND across facets. No intersection means no request. */
export function scopeLibraryFilters(filters: Filters, source: SourceLibraryFacets): Filters | undefined {
  const local = { ...filters };
  for (const name of facetNames) {
    const selection = filters[name];
    if (!selection?.length) continue;
    const values = new Set(selection);
    const matches = (source[name] ?? []).filter(item => values.has(sharedValue(name, item)));
    if (!matches.length) return undefined;
    local[name] = [...new Set(matches.map(item => item.value))];
  }
  return local;
}

// A draft and the visible results can share the same source filters. Retire
// unfinished work only when neither reader needs it. Keep settled choices.
export function createFacetCache() {
  type Entry = { controller: AbortController; readers: number; ready: boolean; data: Promise<SourceLibraryFacets> };
  const entries = new Map<string, Entry>();
  return async (id: string, owner: AbortSignal, load: (signal: AbortSignal) => Promise<SourceLibraryFacets>) => {
    owner.throwIfAborted();
    let entry = entries.get(id);
    if (!entry) {
      const controller = new AbortController();
      const pending: Entry = {
        controller, readers: 0, ready: false,
        data: load(controller.signal).then(data => {
          controller.signal.throwIfAborted();
          pending.ready = true;
          return data;
        }).catch(error => {
          if (entries.get(id) === pending) entries.delete(id);
          throw error;
        }),
      };
      entries.set(id, pending);
      entry = pending;
    }
    if (entry.ready) return entry.data;
    const shared = entry;
    shared.readers++;
    return new Promise<SourceLibraryFacets>((resolve, reject) => {
      function cancel() {
        shared.readers--;
        if (!shared.readers && !shared.ready) {
          if (entries.get(id) === shared) entries.delete(id);
          shared.controller.abort();
        }
        reject(owner.reason);
      }
      owner.addEventListener('abort', cancel, { once: true });
      shared.data.then(resolve, reject).finally(() => owner.removeEventListener('abort', cancel));
      if (owner.aborted) cancel();
    });
  };
}

export function useLibraryFilters(client: HomeClient, home: LibraryHome, targets: readonly Target[], route: CatalogRoute, open: boolean) {
  const { collator } = useDeviceFormats();
  const parentId = route.type === 'library' ? route.parentId : undefined;
  const pinned = route.type === 'library' ? route.filters : undefined;
  const key = JSON.stringify([home.key, home.revision, parentId, pinned, targets.map(target =>
    [target.id, target.slot.userId, target.model.revision, target.presentationState, target.view?.canListFilters])]);
  const tabs = JSON.stringify(targets.map(target => target.tab));
  const cache = useMemo(createFacetCache, [client, key]);
  function read(target: Target, owner: AbortSignal): Promise<SourceLibraryFacets> {
    if (target.presentationState) return Promise.reject(new Error('unavailable'));
    if (!target.view?.canListFilters || !target.tab) return Promise.resolve({});
    // A visible page can be refreshed while the editor previews a different tab.
    const id = JSON.stringify([target.id, target.model.revision, target.tab]);
    const scope = { viewId: target.view.id, tab: target.tab, parentId };
    return cache(id, owner, async signal => {
      const data = await client.libraryFilters(target.slot.slotId, target.model.revision, scope, signal);
      for (const name of facetNames) {
        const choices = data[name];
        if (choices !== undefined && (!Array.isArray(choices) || choices.some(row =>
          !row || typeof row.value !== 'string' || !row.value || typeof row.label !== 'string' || !row.label))) throw new Error('response');
      }
      return data;
    });
  }
  const [attempt, retry] = useState(0);
  const [loaded, set] = useState<{ cache: typeof cache; tabs: string; attempt: number; failed: Target[];
    facets: SourceLibraryFacets[] }>();
  useEffect(() => {
    if (!open) return;
    const owner = new AbortController();
    const available = targets.filter(target => target.view?.canListFilters);
    void Promise.allSettled(available.map(target => read(target, owner.signal))).then(results => {
      if (owner.signal.aborted) return;
      const failed = available.filter((_, i) => results[i]?.status === 'rejected');
      const facets = results.flatMap(row => row.status === 'fulfilled' ? [row.value] : []);
      set({ cache, tabs, attempt, failed, facets });
    });
    return () => owner.abort();
  }, [open, attempt, cache, tabs]);
  const current = loaded?.cache === cache && loaded.tabs === tabs ? loaded : undefined;
  const menus = useMemo(() => current ? mergeLibraryFilters(current.facets, pinned, collator) : [],
    [current, pinned?.genreId, pinned?.tagId, pinned?.studioId, collator]);
  return {
    menus, select: selectLibraryFacet, loading: open && current?.attempt !== attempt,
    failed: current?.failed.map(target => home.sourceName(target.slot)) ?? [],
    retry() {
      if (current?.failed.some(target => target.presentationState)) home.refresh();
      retry(count => count + 1);
    },
    async scope(target: Target, selection: Filters, signal: AbortSignal) {
      return facetNames.some(name => selection[name]?.length) ? scopeLibraryFilters(selection, await read(target, signal)) : selection;
    },
  };
}
