import { isMediaAddress, matchMediaLink, type MediaLinkRule, type SourceCardPage, type SourceLibraryRequest, type SourceLibraryKind, type SourceLibraryTab, type SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import { appendCards, cardKey, type AccountHome, type CatalogCard, type CatalogView, type HomeClient, type LibraryHome } from './home.ts';

export type CatalogRoute = { type: 'search' } | { type: 'category'; kind: SourceLibraryKind }
  | { type: 'library'; slotId: string; viewId: string; parentId?: string; title?: string; tab?: SourceLibraryTab; filters?: SourceLibraryRequest['filters'] };
export type CatalogConditions = {
  tab?: SourceLibraryTab; sort?: SourceLibraryRequest['sort']; descending?: boolean; filters?: SourceLibraryRequest['filters'];
  text?: string; group?: SourceSearchGroup; sourceIds?: readonly string[]; letter?: string; limit: number;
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
export function catalogTarget({ card, slot }: CatalogCard, views: readonly CatalogView[], from?: CatalogRoute): CatalogRoute | undefined {
  const available = views.filter(item => item.slot.slotId === slot.slotId);
  const local = from?.type === 'library' ? available.find(item => item.view.id === from.viewId)
    : from?.type === 'category' ? available.find(item => item.view.kind === from.kind) : undefined;
  const filter = { genre: 'genreId', studio: 'studioId', tag: 'tagId', author: 'personId', person: 'personId' } as const;
  const nested = ['folder', 'photo-album'].includes(card.kind);
  if (!nested && !Object.hasOwn(filter, card.kind)) return;
  const target = local ?? available.find(item => item.view.id === card.parentId) ??
    available.find(item => item.view.kind === (card.kind === 'photo-album' ? 'photos' : card.kind === 'author' ? 'books'
      : 'movies')) ?? available[0];
  if (!target) return;
  const view = target.view;
  const tabs: SourceLibraryTab[] = ['movies', 'series', 'albums', 'videos', 'books', 'audiobooks', 'mixed', 'photos', 'folders'];
  const tab = tabs.find(tab => view.tabs.includes(tab)) ?? view.tabs[0];
  return { type: 'library', viewId: view.id, slotId: slot.slotId, title: card.title,
    tab: nested && view.tabs.includes('folders') ? 'folders' : tab,
    parentId: nested ? card.id : undefined,
    filters: nested ? undefined : { [filter[card.kind as keyof typeof filter]]: card.id } };
}

export function routeViews(route: CatalogRoute, home: Pick<LibraryHome, 'views'>) {
  return home.views.filter(({ slot, view }) => route.type === 'library' ? route.viewId === view.id && slot.slotId === route.slotId
    : route.type === 'category' && view.kind === route.kind);
}
export function normalizedTab(tab: SourceLibraryTab, kind: SourceLibraryKind) {
  return tab === 'videos' && kind === 'movies' ? 'movies' : tab;
}
export function libraryTabs(views: readonly CatalogView[]) {
  return [...new Set(views.flatMap(({ view }) => view.tabs.map(tab => normalizedTab(tab, view.kind))))];
}

interface Cursor extends SourceCardPage {
  loading?: boolean;
  failed?: string;
  stalled?: number;
  previous?: number;
  retryPrevious?: boolean;
}
interface Target extends AccountHome {
  id: string;
  identifier?: string;
  view?: CatalogView['view'];
  tab?: SourceLibraryTab;
}

export function acceptPage(cursor: Cursor | undefined, page: SourceCardPage, offset: number, previous: boolean): Cursor {
  const existing = cursor?.entries ?? [];
  const entries = previous ? appendCards(page.entries, { entries: existing, next: null }).entries : appendCards(existing, page).entries;
  const next = previous && cursor ? cursor.next : page.next;
  const start = previous || !cursor ? page.start ?? offset : cursor.start ?? 0;
  const stalled = !previous && next !== null && next <= offset && existing.length === entries.length ? (cursor?.stalled ?? 0) + 1 : 0;
  return { entries, start, next: next === null ? null : Math.max(next, offset), total: page.total,
    alphabet: page.alphabet, previous: page.alphabet === 'jump' && start > 0 ? start : undefined, stalled,
    failed: stalled >= 2 ? 'stalled' : undefined };
}

export function libraryTargets(route: CatalogRoute, home: Pick<LibraryHome, 'accounts' | 'views'>, options: CatalogConditions): Target[] {
  if (route.type === 'search') return home.accounts.flatMap(account => {
    const search = account.model.search;
    const identifier = options.identifiers?.find(item => item.pluginId === account.slot.pluginId)?.id;
    if (options.sourceIds && !options.sourceIds.includes(account.slot.slotId) || !search || !search.groups.length || options.group && !search.groups.includes(options.group) ||
      !options.text && !identifier && search.empty === 'none' || options.identifiers && !identifier || isMediaAddress(options.text ?? '')) return [];
    return [{ ...account, identifier, id: JSON.stringify([account.slot.slotId, account.model.revision]) }];
  });
  return routeViews(route, home).flatMap(entry => {
    const tab = options.tab ? entry.view.tabs.find(tab => normalizedTab(tab, entry.view.kind) === options.tab) : entry.view.defaultLandingTab;
    if (!tab) return [];
    return [{ ...entry, tab, id: JSON.stringify([entry.slot.slotId, entry.view.id, entry.model.revision]) }];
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

export function useCatalogPages(client: HomeClient, home: LibraryHome, route: CatalogRoute, options: CatalogConditions, foreground = true) {
  const targets = libraryTargets(route, home, options);
  const [revision, retry] = useState(0);
  const key = JSON.stringify([route, options, revision, home.key]);
  const active = useMemo(() => new Map<string, Cursor>(), [key]);
  const [state, setState] = useState({ key, pages: active });
  const pages = state.key === key ? state.pages : active;
  const current = useRef(active);
  const live = useRef(false);
  const inFlight = useRef(new Set<string>());
  function request(target: Target, previous = false) {
    if (!live.current || current.current !== active) return;
    const { id, slot: { slotId }, model } = target;
    const old = active.get(id);
    const offset = previous ? Math.max(0, (old?.previous ?? 0) - options.limit) : old ? old.next : 0;
    if (inFlight.current.has(id) || offset === null || previous && !old?.previous) return;
    const size = previous ? old!.previous! - offset : options.limit;
    function put(value: Cursor) {
      if (current.current !== active || !live.current) return;
      active.set(id, value);
      setState({ key, pages: new Map(active) });
    }
    const before = old ?? { entries: [], next: 0 };
    const pending = inFlight.current;
    pending.add(id);
    put({ ...before, loading: true, failed: undefined });
    const read = route.type === 'search' ? client.searchCatalog(slotId, model.revision,
      { group: options.group, text: target.identifier ?? options.text ?? '', offset, limit: size })
      : client.libraryPage(slotId, model.revision, { viewId: target.view!.id, tab: target.tab!, offset, limit: size,
        parentId: route.type === 'library' ? route.parentId : undefined, sort: options.sort, descending: options.descending,
        filters: { ...options.filters, ...route.type === 'library' && route.filters },
        letter: !old?.entries.length || old.alphabet === 'filter' ? options.letter : undefined });
    void read.then(page => put(acceptPage(old, page, offset, previous)), error => {
      const failed = error instanceof Error ? error.message : 'unavailable';
      put({ ...before, failed, retryPrevious: previous, loading: false });
    }).finally(() => pending.delete(id));
  }
  const sources = JSON.stringify(targets.map(item => [item.id, item.model.revision]));
  useEffect(() => {
    current.current = active; live.current = true; inFlight.current = new Set();
    return () => { live.current = false; };
  }, [active]);
  useEffect(() => {
    if (foreground) for (const target of targets) if (!active.has(target.id)) request(target);
  }, [sources, active, foreground]);
  const result = useMemo(() => {
    const known = new Map<string, CatalogCard>(), pending: Target[] = [], failed: Target[] = [], more: Target[] = [], previous: Target[] = [];
    for (const target of targets) {
      const page = pages.get(target.id);
      if (!page || page.loading) pending.push(target);
      else if (page.failed) failed.push(target);
      else {
        if (page.next !== null) more.push(target);
        if (page.previous) previous.push(target);
      }
      for (const card of page?.entries ?? []) {
        const entry = { card, slot: target.slot };
        known.set(cardKey(entry), entry);
      }
    }
    const entries = [...known.values()];
    return { entries, pending, failed, previous, more };
  }, [pages, sources]);
  const [random, shuffle] = useState<{ key: string; entries: CatalogCard[] }>();
  const only = targets.length === 1 ? pages.get(targets[0]!.id) : undefined;
  const mixed = random?.key === key && random.entries.length === result.entries.length;
  return { ...result, key, targets, mixed, single: only, entries: mixed ? random.entries : result.entries,
    shuffle: () => shuffle(mixed ? undefined : { key, entries: shuffled(result.entries) }),
    retry(target: Target) { request(target, pages.get(target.id)?.retryPrevious); },
    loadMore() { if (!mixed) result.more.forEach(item => request(item)); },
    loadPrevious() { result.previous.forEach(item => request(item, true)); },
    reload() { retry(value => value + 1); } };
}
