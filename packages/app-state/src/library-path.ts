import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { appendEntries, checkNextPage } from './home.ts';

type Page<Item> = { entries: readonly Item[]; next: number | null };
type Visit<Route, Item> = {
  route: Route; page?: Page<Item>; reads?: number;
  origin?: { index: number; scrollTop?: number };
};

// Cache only the open path. The parent owns both the loaded rows and the position
// of the item that opened its child, so back never depends on a fresh request.
export function useLibraryPath<Route extends { search: string }, Item extends { id: string; kind?: string }>(
  slotId: string, initial: () => Route, load: (route: Route, offset: number, signal: AbortSignal) => Promise<Page<Item>>,
  expanded = true, local?: (route: Route) => boolean, editing = false,
) {
  type Level = Visit<Route, Item>;
  const root = useMemo<Level>(() => ({ route: initial() }), [initial, slotId]);
  const [navigation, setNavigation] = useState({ slotId, trail: [root] });
  const trail = navigation.slotId === slotId ? navigation.trail : [root];
  const visit = trail.at(-1)!;
  const { route, page: cached } = visit;
  const [edit, setEdit] = useState<{ route: Route; text: string }>();
  const [request, setRequest] = useState<{ route: Route; offset: number; failed: boolean; pending: boolean; refresh: number }>();
  const active = request?.route === route ? request : undefined;
  const loaded = !!cached, remote = !local?.(route);
  const page: Page<Item> = cached ?? { entries: [], next: null };
  const failed = !!active?.failed;
  // Include the render before the fetch effect starts. Never announce an empty library then.
  const loading = remote && (active?.pending ?? !loaded);
  const pending = useRef<AbortController>(undefined);

  const fetchPage = useCallback(async (offset: number, retrying = false, refresh = 0) => {
    pending.current?.abort();
    const owner = pending.current = new AbortController();
    setRequest({ route, offset, failed: retrying, pending: true, refresh });
    let updatedEntries: readonly Item[] = [];
    const key = (item: Item) => (item.kind ?? '') + ':' + item.id;
    try {
      // A server page can consist entirely of filtered companions. Bound automatic
      // reads and leave the next cursor available to the explicit load button.
      for (let attempt = 1; ; attempt++) {
        const received = await load(route, offset, owner.signal);
        if (owner.signal.aborted) return;
        checkNextPage(received.next, offset);
        // After an edit, walk the new cursors up to the number of pages already
        // requested. Publish the entire replacement at once, including deletions.
        if (refresh) updatedEntries = appendEntries(updatedEntries, received.entries, key);
        if (received.next !== null && (refresh ? attempt < refresh : !received.entries.length && attempt < 3)) {
          offset = received.next;
          continue;
        }
        setNavigation(previous => {
          const path = previous.slotId === slotId ? previous.trail : [root];
          const current = path.at(-1)!;
          if (current.route !== route) return previous;
          const entries = refresh ? updatedEntries : appendEntries(current.page?.entries ?? [], received.entries, key);
          const updated = { ...current, page: { entries, next: received.next }, reads: refresh ? attempt : (current.reads ?? 0) + attempt };
          return { slotId, trail: [...path.slice(0, -1), updated] };
        });
        setRequest(undefined);
        return;
      }
    } catch {
      if (!owner.signal.aborted) setRequest({ route, offset: refresh ? 0 : offset, failed: true, pending: false, refresh });
    } finally { if (pending.current === owner) pending.current = undefined; }
  }, [load, route, slotId, root]);

  // Recursive queries on parent pages can contain the same item. Revalidate each
  // loaded level on return, keeping its scroll position and cached content during I/O.
  const stale = useRef(new Set<Route>());
  useEffect(() => {
    if (editing) stale.current = new Set(trail.map(level => level.route));
  }, [editing, trail]);
  useEffect(() => {
    if (!expanded || editing) return;
    const refresh = stale.current.delete(route);
    if (remote && !loaded) void fetchPage(0);
    else if (remote && refresh && visit.reads) void fetchPage(0, false, visit.reads);
    else setRequest(undefined);
    return () => { pending.current?.abort(); };
  }, [remote, loaded, fetchPage, expanded, editing]);

  function navigate(next: Level[], source = slotId) {
    pending.current?.abort();
    setRequest(undefined);
    setEdit(undefined);
    setNavigation({ slotId: source, trail: next });
  }
  function replace(next: Route) { navigate([...trail.slice(0, -1), { route: next }]); }
  function retry() { if (!loading && active?.failed) void fetchPage(active.offset, true, active.refresh); }
  return {
    page, replace,
    update(item: Item, replacement: Item) {
      // Match the exact result, even if a later search returns the same ID.
      // Keep any pages appended while the individual item was loading.
      setNavigation(previous => {
        const current = previous.trail.at(-1)!;
        if (previous.slotId !== slotId || current.route !== route || !current.page?.entries.includes(item)) return previous;
        const entries = current.page.entries.map(entry => entry === item ? replacement : entry);
        const updated = { ...current, page: { ...current.page, entries } };
        return { slotId, trail: [...previous.trail.slice(0, -1), updated] };
      });
    },
    reset(routes: Route[], source = slotId) { navigate(routes.map(route => ({ route })), source); },
    push(child: Route, item?: Item, scrollTop?: number) {
      const index = item ? page.entries.indexOf(item) : -1;
      const origin = index < 0 ? visit.origin : { index, scrollTop };
      navigate([...trail.slice(0, -1), { ...visit, origin }, { route: child }]);
    },
    browse: {
      route, origin: visit.origin, nested: trail.length > 1, loading, failed, retry,
      canLoadMore: page.next !== null,
      loadMore() { if (!loading && !failed && page.next !== null) void fetchPage(page.next); },
      back() { if (trail.length > 1) navigate(trail.slice(0, -1)); },
      draft: edit?.route === route ? edit.text : route.search,
      setDraft(text: string) { setEdit({ route, text }); },
      search(text: string) {
        const search = text.trim();
        if (search !== route.search) replace({ ...route, search });
        else if (!cached) retry();
      },
    },
  };
}
