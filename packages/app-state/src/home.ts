import { isDirectoryOnly, type ConnectionSlot } from '@mediamanager/host-core';
import type { IconName } from '@mediamanager/design-tokens';
import type { message } from '@mediamanager/i18n';
import { mediaOrder, useDeviceFormats } from '@mediamanager/i18n/react';
import type {
  SourceCardKind, SourceCardPage, SourceCardShape, SourceHomeSection, SourceHomeView, SourceLibraryKind, SourceLibraryView,
  SourceLibrarySort, SourceMediaCard, SourcePresentation, SourcePresentationRequest,
} from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { createLibraryHub, MergedCatalogEntry } from './library.ts';
import type { MusicQueueInput } from './music-queue.ts';
import { mergeCatalogCards, orderCatalogCards } from './catalog-merge.ts';
import { orderKey, selectedOrder, type LibraryOrder, type LibraryOrders, type OrderedPresentation } from './library-orders.ts';
import { usePreference, useVideoPreferences, type PreferenceStore } from './preferences.ts';
import { sourceBadge, sourceNames, type SourceName } from './accounts.ts';

type Hub = ReturnType<typeof createLibraryHub>;
export const catalogPageSize = 48;
export const libraryKindIcon: Record<SourceLibraryKind, IconName> = {
  movies: 'film', series: 'tv', music: 'music', books: 'book-open', audiobooks: 'volume', photos: 'photo',
  'home-videos': 'film', 'music-videos': 'music', collections: 'layers', playlists: 'list-tree', 'live-tv': 'live',
  folders: 'folder', mixed: 'library',
};

export const cardIcon: Record<SourceCardKind, IconName> = {
  movie: 'film', series: 'tv', episode: 'tv', season: 'tv', video: 'film', trailer: 'film', collection: 'layers',
  playlist: 'list-tree', artist: 'user', album: 'music', track: 'music', audiobook: 'volume', book: 'book-open',
  photo: 'photo', 'photo-album': 'photo', folder: 'folder', library: 'library', channel: 'live', program: 'live',
  recording: 'tv', genre: 'grid', tag: 'bookmark', studio: 'building', person: 'user', author: 'user',
};

/** Banners and list rows use the same wide artwork as landscape cards. */
export function thumbnailShape(shape: SourceCardShape) {
  return shape === 'poster' || shape === 'square' ? shape : 'landscape';
}

export function artwork(card: SourceMediaCard, shape: SourceCardShape) {
  return thumbnailShape(shape) === 'landscape' ? card.thumbUrl ?? card.backdropUrl ?? card.posterUrl : card.posterUrl ?? card.thumbUrl;
}

export type HomeClient = Pick<Hub, 'photo' | 'presentation' | 'fetchPage' | 'homeStructure' | 'searchCatalog' | 'recordSearch' | 'clearSearchHistory' | 'libraryPage' | 'libraryFilters' | 'homeEditor' | 'homeCandidates'
  | 'editHome' | 'updatePresentation' | 'refreshItem' | 'setPlayed' | 'hideFromResume' | 'setFavorite' | 'saveLibraryOrders'>;
export type ConnectionOverview = Awaited<ReturnType<Hub['connectionOverview']>>;

export interface AccountHome {
  slot: ConnectionSlot;
  model: OrderedPresentation;
  /** Cards can remain on screen while the provider has already retired this model's cursor. */
  presentationState?: 'refreshing' | 'stale';
}
export interface HomeSectionSource extends AccountHome {
  section: SourceHomeSection;
  key: string;
  order?: SourceLibrarySort;
  descending?: boolean;
}
export interface HomeRow {
  section: SourceHomeSection;
  sources: HomeSectionSource[];
}
export interface CardSource {
  slot: ConnectionSlot;
  card: SourceMediaCard;
}
export interface CatalogCard extends CardSource {
  /** Opaque visibility of the account when its presentation was loaded. */
  catalogScope?: string;
  /** Originating library for navigation within a merged category. */
  viewId?: string;
  merged?: MergedCatalogEntry;
  musicSources?: readonly CardSource[];
  /** An authorized playlist or mix in source order, including repeats and edition choices. */
  musicSequence?: { tracks: readonly MusicQueueInput[]; start: number };
  videoSequence?: VideoPlaylist;
}
export interface VideoPlaylist {
  slotId: string;
  entries: readonly { id: string; versionId?: string }[];
  index: number;
}
export interface CatalogView extends AccountHome {
  view: SourceLibraryView;
}

/** Only use libraries returned by this section. Home exclusions and permissions still apply. */
export function mediaCategories(entries: readonly CatalogCard[], views: readonly CatalogView[]) {
  const categories = new Map<CatalogView['view']['kind'], CatalogView[]>();
  for (const { slot, card } of entries) {
    const item = views.find(row => row.slot.slotId === slot.slotId && row.view.id === card.id);
    if (!item || card.kind !== 'library') continue;
    const group = categories.get(item.view.kind) ?? [];
    group.push(item);
    categories.set(item.view.kind, group);
  }
  return categories;
}
export interface HomePage {
  entries: readonly SourceMediaCard[];
  next: number | null;
  pageCount?: number;
  pending?: boolean;
  failed?: string;
}
type Scope = Pick<ConnectionOverview, 'slots' | 'preferredSlotId' | 'activeSlotId' | 'merged' | 'unavailable' | 'locked' | 'accessFailures'>
  & { visibilityRevision?: number };

function blockedSource(scope: Scope, slotId: string) {
  if (scope.locked?.includes(slotId)) return 'forbidden';
  if (scope.unavailable.includes(slotId)) return scope.accessFailures?.[slotId] ?? 'unavailable';
}
export function homeSlots(scope: Scope) {
  return scope.slots.filter(slot => slot.enabled && slot.playable && !slot.isApiKeyAdmin && (scope.merged || scope.activeSlotId === slot.slotId)
    && (!isDirectoryOnly(slot) || scope.unavailable.includes(slot.slotId) || scope.locked?.includes(slot.slotId)));
}

export function cardKey(entry: CatalogCard) {
  const { slot, card } = entry.musicSources?.[0] ?? entry;
  return JSON.stringify([slot.slotId, card.id, card.versionId ?? '']);
}

export function cardBadge(entry: CatalogCard, name: SourceName) {
  const videos = entry.merged?.playableSources;
  return sourceBadge(videos?.length ? videos : entry.musicSources?.map(item => item.slot) ?? [entry.slot], name);
}

/** Retain the visible card as the return target while acting on an explicit source. */
export function musicSource(entry: CatalogCard, slotId: string): CatalogCard | undefined {
  const selected = entry.musicSources?.find(source => source.slot.slotId === slotId);
  return selected && { ...selected, musicSources: entry.musicSources };
}

function sectionKey({ slot, model }: AccountHome, section: SourceHomeSection) {
  return JSON.stringify([slot.slotId, slot.userId, model.revision, section.id, model.catalogScope]);
}

function blocks(account: AccountHome) {
  const groups = new Map<string, HomeSectionSource[]>();
  const counts = new Map<string, number>();
  for (const section of account.model.home.sections) {
    // Latest expands once per eligible library. Pair only matching categories across accounts.
    const group = section.kind === 'latest'
      ? section.kind + '/' + account.model.library.views.find(v => v.id === section.libraryId)?.kind : section.kind;
    const instance = counts.get(group) ?? 0;
    counts.set(group, instance + 1);
    const key = group + '/' + instance;
    groups.set(key, [{ ...account, key: sectionKey(account, section), section }]);
  }
  return groups;
}

export function homeRows(accounts: readonly AccountHome[], template: AccountHome, merged: boolean,
  order: Record<'movies' | 'series', 'release' | 'date-added'> = { movies: 'release', series: 'release' }): HomeRow[] {
  const rows = blocks(template);
  if (merged) {
    const latest = new Map<string, HomeSectionSource[]>();
    const allowLatest = template.model.home.sections.some(s => s.kind === 'latest');
    for (const account of accounts) {
      if (account.slot.slotId === template.slot.slotId) continue;
      for (const [key, sources] of blocks(account)) {
        const single = sources[0]!.section;
        // A named list, folder or announcement is local to the account that owns it.
        if (['collection', 'playlist', 'items', 'information', 'downloads'].includes(single.kind)) continue;
        const matching = rows.get(key) ?? latest.get(key);
        if (matching) matching.push(...sources);
        else if (single.kind === 'latest' && allowLatest) latest.set(key, sources);
      }
    }
    const last = [...rows.values()].findLast(source => source[0]?.section.kind === 'latest');
    if (last && latest.size) {
      const entries = [...rows];
      rows.clear();
      for (const [key, value] of entries) {
        rows.set(key, value);
        if (value === last) for (const [k, extra] of latest) rows.set(k, extra);
      }
    }
  }
  const combine = merged && accounts.length > 1;
  const priority = new Map(accounts.map(({ slot }, i) => [slot.slotId, i]));
  const video = new Map<string, HomeSectionSource[]>();
  const plans: HomeRow[] = [];
  for (const sources of rows.values()) {
    const base = sources[0]!.section;
    const section: SourceHomeSection = { ...base };
    if (merged && section.viewType === 'spotlight') section.viewType = 'landscape-cards';
    if (section.kind === 'episode-releases') section.viewType = 'poster-cards';
    const category = base.releaseCategory;
    if (category && sources.every(source => source.section.releaseCategory === category)) {
      if (combine && !base.title) {
        const group = video.get(category);
        if (group) { group.push(...sources); continue; }
        video.set(category, sources);
        section.libraryName = undefined;
      }
      section.viewType = 'poster-cards';
    } else section.releaseCategory = undefined;
    plans.push({ section, sources });
  }
  for (const { section, sources } of plans) {
    sources.sort((a, b) => priority.get(a.slot.slotId)! - priority.get(b.slot.slotId)!);
    const category = section.releaseCategory;
    if (!category) continue;
    const key = orderKey(sources[0]!.section.libraryId ?? '', sources.length > 1 ? category : undefined);
    const choice = selectedOrder(sources, key) ?? { sort: order[category], descending: true };
    for (const source of sources) {
      source.order = choice.sort;
      source.descending = choice.descending;
      source.key = JSON.stringify([source.key, source.order, source.descending]);
    }
  }
  return plans;
}

function activityOrder(cards: CatalogCard[]) {
  // Compare instants from servers in different time zones. Undated entries
  // retain their original positions and equal times retain source priority.
  const rows = cards.map(entry => ({ entry, time: Date.parse(entry.card.activityAt ?? '') }));
  const dated = rows.filter(row => Number.isFinite(row.time)).sort((a, b) => b.time - a.time);
  let index = 0;
  return rows.map(({ entry, time }) => Number.isFinite(time) ? dated[index++]!.entry : entry);
}

export function populateRows(rows: readonly HomeRow[], pages: ReadonlyMap<string, HomePage>, merged: boolean, collator = mediaOrder()) {
  const resumed = new Set<string>();
  const populated = rows.map(row => {
    const cards = new Map<string, CatalogCard>();
    const pending: HomeSectionSource[] = [], failed: HomeSectionSource[] = [], more: HomeSectionSource[] = [];
    for (const source of row.sources) {
      if (['information', 'downloads'].includes(row.section.kind)) continue;
      const page = pages.get(source.key);
      if (!page || page.pending) pending.push(source);
      else if (page.failed) failed.push(source);
      else if (page.next !== null) more.push(source);
      for (const card of page?.entries ?? []) {
        const entry = { slot: source.slot, card, catalogScope: source.model.catalogScope }, key = cardKey(entry);
        if (row.section.kind === 'resume-video') resumed.add(key);
        cards.set(key, entry);
      }
    }
    const entries = [...cards.values()];
    const activity = row.section.kind.startsWith('resume-') || row.section.kind === 'next-up';
    const releases = row.section.kind.endsWith('-releases');
    const combined = merged && (releases || row.section.kind === 'latest')
      ? mergeCatalogCards(entries, [...new Set(row.sources.map(source => source.slot.slotId))]) : entries;
    const sort = row.sources[0]?.order ?? (releases ? 'release' : undefined);
    return { ...row, pending, failed, more, entries: merged && activity ? activityOrder(entries)
      : row.sources.length > 1 ? orderCatalogCards(combined, sort, row.sources[0]?.descending ?? true, collator) : combined };
  });
  return populated.map(row => row.section.kind === 'next-up' ? { ...row, entries: row.entries.filter(e => !resumed.has(cardKey(e))) } : row)
    .filter(row => row.entries.length || row.pending.length || row.failed.length || row.more.length ||
      row.section.kind === 'information' && row.section.text || row.section.kind === 'downloads');
}

export type ReadyHomeRow = ReturnType<typeof populateRows>[number];

export function homeSectionTitle(section: SourceHomeSection, t: typeof message) {
  if (section.title) return section.title;
  const category = section.releaseCategory ?? (section.kind === 'movie-releases' ? 'movies'
    : section.kind === 'episode-releases' ? 'series' : undefined);
  if (category) return section.libraryName || t(`catalog:${category}` as const);
  return [t(`home:${section.kind}` as const), section.libraryName].filter(Boolean).join(' · ');
}

export function cardVersionKey(card: SourceMediaCard) {
  return JSON.stringify([card.id, card.versionId]);
}

export function checkNextPage(next: number | null, offset: number) {
  if (next !== null && (!Number.isSafeInteger(next) || next <= offset)) throw new Error('response');
}

export function appendEntries<T>(existing: readonly T[], incoming: readonly T[], key: (entry: T) => string) {
  const entries = new Map<string, T>();
  for (const item of existing) entries.set(key(item), item);
  for (const item of incoming) entries.set(key(item), item);
  return [...entries.values()];
}

export function appendCards(existing: readonly SourceMediaCard[], incoming: SourceCardPage) {
  return { ...incoming, entries: appendEntries(existing, incoming.entries, cardVersionKey) };
}

/** Revisit exactly the pages the user opened. A page may be empty after
 * filtering, or contain only editions returned on the previous page. */
export async function refreshVisiblePages<T>(
  read: (offset: number, remaining: number) => Promise<{
    entries: readonly T[]; next: number | null; total?: number; start?: number; alphabet?: SourceCardPage['alphabet'];
    prefixes?: SourceCardPage['prefixes']; historyRevision?: string; suggestionGroups?: SourceCardPage['suggestionGroups'];
  }>,
  key: (entry: T) => string, pages: number, cancelled: () => boolean, offset = 0, until?: number,
) {
  const entries = new Map<string, T>();
  let start = offset;
  let prefixes: SourceCardPage['prefixes'];
  for (let pageCount = 1; ; pageCount++) {
    const page = await read(offset, pages - pageCount + 1);
    if (pageCount === 1) start = page.start ?? offset;
    const before = entries.size;
    for (const entry of page.entries) entries.set(key(entry), entry);
    checkNextPage(page.next, page.start ?? offset);
    prefixes ??= page.prefixes;
    if (cancelled() || page.next === null || pageCount >= pages || until !== undefined && page.next >= until) {
      return { entries: [...entries.values()], next: page.next, total: page.total, start, alphabet: page.alphabet,
        ...(pageCount === 1 && page.suggestionGroups && { suggestionGroups: page.suggestionGroups }),
        ...(page.historyRevision && { historyRevision: page.historyRevision }),
        ...(prefixes ? { prefixes } : {}), pageCount, manualMore: page.next !== null && before === entries.size };
    }
    offset = page.next;
  }
}

type Load = { model?: OrderedPresentation; received?: string; error?: { code: string; revision: string }; structure?: SourceHomeView[] };
type HomeState = { scope: string; accounts: Map<string, Load>; pages: Map<string, HomePage> };

function settlePresentation(previous: Load | undefined, value: Load, revision: string): Load {
  if (value.error && previous?.model && !['unauthorized', 'forbidden', 'identity-mismatch', 'configuration-changed'].includes(value.error.code)) {
    return { ...previous, error: value.error, received: revision };
  }
  return { ...value, received: revision };
}

function presentationState(load: Load, revision: string): AccountHome['presentationState'] {
  return load.received !== revision ? 'refreshing' : load.error ? 'stale' : undefined;
}

function reason(error: unknown) {
  return error instanceof Error ? error.message : 'unavailable';
}

function failedAccount(slot: ConnectionSlot, error: NonNullable<Load['error']>, revision: string) {
  // The new revision renders before its read effect runs. Keep retry disabled through that handoff.
  return { ...slot, error: error.code, retrying: error.revision !== revision };
}

// Keep search-only profiles at the same lifetime as their detail and list
// dialogs. The search screen itself can unmount on TV while a detail is open.
// The identity changes on a scope or client switch, including lock/unlock.
function useSearchProfiles(scope: Scope, initial: HomeState, revision: string) {
  const slots = scope.slots.filter(slot => !scope.merged && slot.slotId !== scope.activeSlotId &&
    slot.enabled && slot.playable && !slot.isApiKeyAdmin && !isDirectoryOnly(slot) && slot.capabilities.includes('search'));
  const key = JSON.stringify([initial.scope, slots]);
  const identity = useMemo(() => ({ key, slots }), [initial, key]);
  const [result, setResult] = useState<{ identity: typeof identity; values: Map<string, Load> }>();
  const values = result?.identity === identity ? result.values : undefined;
  function put(slotId: string, value: Load) {
    setResult(previous => {
      const current = new Map(previous?.identity === identity ? previous.values : []);
      current.set(slotId, settlePresentation(current.get(slotId), value, revision));
      return { identity, values: current };
    });
  }
  const accounts = slots.flatMap(slot => {
    const load = values?.get(slot.slotId);
    return load?.model ? [{ slot, model: load.model, presentationState: presentationState(load, revision) }] : [];
  });
  const pending = slots.filter(slot => !values?.has(slot.slotId));
  const failed = slots.flatMap(slot => {
    const loaded = values?.get(slot.slotId);
    return loaded?.error ? [failedAccount(slot, loaded.error, revision)] : [];
  });
  return { identity, accounts, pending, failed, put };
}

export function useLibraryHome(client: HomeClient | undefined, scope: Scope, options: SourcePresentationRequest, version: string,
  store: PreferenceStore | null | undefined, plugins: readonly { id: string; sourceMark?: string }[]) {
  const { collator } = useDeviceFormats();
  const movies = usePreference(store, 'video_shelf_order', 'release');
  const series = usePreference(store, 'episode_shelf_order', 'release');
  const sourceBadges = usePreference(store, 'show_source_badges', 'true');
  const hero = usePreference(store, 'hero_enabled', 'false');
  const videoPrefs = useVideoPreferences(store, options.television);
  const [sortFailed, setSortFailed] = useState(false);
  const [changes, setChanges] = useState(new Map<string, LibraryOrders>());
  const saving = useRef(Promise.resolve());
  const [attempt, setAttempt] = useState(0);
  const [revalidated, setRevalidated] = useState(0);
  const [cardVersion, setCardVersion] = useState(0);
  const slots = homeSlots(scope);
  // Enabling a PIN leaves the current session unlocked. An empty lock list and
  // an absent list describe the same visible library and must keep its rows.
  // Ordinary refreshes retain the previous rows. Access changes must discard
  // them even when the replacement login has identical public capabilities.
  const key = JSON.stringify([slots, scope.merged, scope.preferredSlotId, scope.unavailable, scope.locked ?? [],
    scope.accessFailures, options, scope.visibilityRevision]);
  const revision = JSON.stringify([version, attempt]);
  const epoch = useRef(0);
  const initial = useMemo<HomeState>(() => ({ scope: key, accounts: new Map(), pages: new Map() }), [key, client]);
  const searchProfiles = useSearchProfiles(scope, initial, revision);
  const [state, setState] = useState(initial);
  const current = state.scope === key ? state : initial;
  const currentRef = useRef(current);
  currentRef.current = current;
  const requests = useRef(new Map<string, AbortController>());
  const refreshing = useRef(new Set<string>());
  const stale = useRef(new Set<string>());
  const lastScope = useRef(key);
  if (lastScope.current !== key) {
    lastScope.current = key;
    stale.current = new Set();
  }

  useEffect(() => {
    const id = ++epoch.current;
    const active = requests.current = new Map<string, AbortController>();
    const snapshot = currentRef.current;
    const background = snapshot.scope === key && (snapshot.accounts.size > 0 || snapshot.pages.size > 0);
    // Keep old rows visible, but do not send their revision to a session that
    // is already building its replacement presentation.
    refreshing.current = new Set(slots.map(slot => slot.slotId));
    stale.current = background ? new Set(snapshot.pages.keys()) : new Set();
    setState(prev => prev.scope === key ? prev : initial);
    if (!client) return;
    function put(slotId: string, value: Load) {
      if (epoch.current !== id) return;
      if (!value.structure) refreshing.current.delete(slotId);
      setState(prev => {
        if (epoch.current !== id || prev.scope !== key || value.structure && prev.accounts.has(slotId)) return prev;
        const load = settlePresentation(prev.accounts.get(slotId), value, revision);
        return { ...prev, accounts: new Map(prev.accounts).set(slotId, load) };
      });
      if (value.model) setRevalidated(n => n + 1);
    }
    // Interleaving and deduplicating several sorted pages needs the same
    // candidates as the grid, even when servers collate titles differently.
    const request = scope.merged && slots.length > 1 ? { ...options, videoShelfLimit: catalogPageSize } : options;
    const owner = new AbortController();
    for (const { slotId } of slots) {
      const code = blockedSource(scope, slotId);
      if (code) { put(slotId, { error: { code, revision } }); continue; }
      if (!background) void client.homeStructure(slotId, options.television, scope.merged).then(structure => put(slotId, { structure }), () => {});
      void client.presentation(slotId, request, scope.merged, owner.signal).then(
        model => put(slotId, { model }), error => put(slotId, { error: { code: reason(error), revision } }));
    }
    return () => {
      ++epoch.current;
      owner.abort();
      for (const page of active.values()) page.abort();
      active.clear();
    };
  }, [initial, revision]);

  const layout = useMemo(() => {
    const accounts: AccountHome[] = [];
    const failed: ReturnType<typeof failedAccount>[] = [];
    const pending: ConnectionSlot[] = [];
    const views: CatalogView[] = [];
    for (const slot of slots) {
      const loaded = current.accounts.get(slot.slotId);
      if (loaded?.model) {
        const overrides = changes.get(slot.slotId);
        const account = { slot, presentationState: presentationState(loaded, revision),
          model: overrides ? { ...loaded.model, libraryOrders: overrides } : loaded.model };
        accounts.push(account);
        if (loaded.error) failed.push(failedAccount(slot, loaded.error, revision));
        for (const view of loaded.model.library.views) views.push({ ...account, view });
      } else if (loaded?.error) failed.push(failedAccount(slot, loaded.error, revision));
      else pending.push(slot);
    }
    const preferred = scope.merged ? scope.preferredSlotId : scope.activeSlotId;
    const template = accounts.find(row => row.slot.slotId === preferred) ??
      (pending.some(slot => slot.slotId === preferred) ? undefined : accounts[0]);
    const plans = template ? homeRows(accounts, template, scope.merged, { movies: movies.value, series: series.value }) : [];
    return { accounts, views, failed, pending, template, plans,
      structure: current.accounts.get(preferred ?? '')?.structure ?? [] };
  }, [current.accounts, initial, movies.value, series.value, changes, revision]);

  function saveOrder(views: readonly CatalogView[], choice: LibraryOrder) {
    const first = views[0]?.view;
    if (!client || !first || (first.kind !== 'movies' && first.kind !== 'series')) return;
    const id = orderKey(first.id, views.length > 1 ? first.kind : undefined);
    const updates = new Map<string, LibraryOrders>();
    for (const { slot, model } of views) {
      const orders = { ...model.libraryOrders, [id]: choice };
      updates.set(slot.slotId, orders);
    }
    setChanges(prev => new Map([...prev, ...updates]));
    setSortFailed(false);
    saving.current = saving.current.then(async () => {
      for (const [slotId, orders] of updates) await client.saveLibraryOrders(slotId, orders);
    }).catch(() => setSortFailed(true));
  }

  function fetchSource(source: HomeSectionSource, revalidate = false) {
    if (!client || source.presentationState || refreshing.current.has(source.slot.slotId) || requests.current.has(source.key)) return;
    const previous = currentRef.current.pages.get(source.key);
    if (!revalidate && (previous?.pending || previous && previous.next === null && !previous.failed)) return;
    const offset = revalidate ? 0 : (previous?.next ?? 0);
    const id = epoch.current, active = requests.current;
    const owner = new AbortController();
    active.set(source.key, owner);
    if (revalidate) stale.current.delete(source.key);
    function publish(page: HomePage) {
      setState(prev => {
        if (owner.signal.aborted || epoch.current !== id || prev.scope !== key ||
            prev.accounts.get(source.slot.slotId)?.model?.revision !== source.model.revision) return prev;
        if (page.failed === 'unauthorized' || page.failed === 'forbidden' || page.failed === 'configuration-changed') {
          return { ...prev, accounts: new Map(prev.accounts).set(source.slot.slotId, { error: { code: page.failed, revision } }) };
        }
        return { ...prev, pages: new Map(prev.pages).set(source.key, page) };
      });
    }
    const entries = previous?.entries ?? [];
    const count = previous?.pageCount ?? 0;
    if (!revalidate || !entries.length) publish({ entries, next: offset, pending: true, pageCount: count });
    const cancelled = () => owner.signal.aborted || epoch.current !== id ||
      currentRef.current.accounts.get(source.slot.slotId)?.model?.revision !== source.model.revision;
    const read = (start: number) => client.fetchPage(source.slot.slotId, source.model.revision, source.section.id,
      start, source.order, source.descending, owner.signal);
    void refreshVisiblePages(read, cardVersionKey, revalidate ? Math.max(1, count) : 1, cancelled, offset)
      .then(page => publish(revalidate ? page : { ...appendCards(entries, page), pageCount: count + 1 }),
        error => {
          if (revalidate && entries.length) {
            const err = reason(error);
            if (err === 'unauthorized' || err === 'forbidden' || err === 'configuration-changed') publish({ entries, next: offset, failed: err });
            return;
          }
          publish({ entries, next: offset, failed: reason(error), pageCount: count });
        })
      .finally(() => {
        if (active.get(source.key) !== owner) return;
        active.delete(source.key);
        if (epoch.current === id && stale.current.has(source.key)) setRevalidated(n => n + 1);
      });
  }
  function request(source: HomeSectionSource) {
    fetchSource(source, false);
  }
  useEffect(() => {
    // A changed sort or layout can retire just one shelf in a merged home.
    // Keep settled pages for a return visit, but never retain a pending cursor.
    const visible = new Set(layout.plans.flatMap(row => row.sources.map(source => source.key)));
    const retired: string[] = [];
    for (const [key, owner] of requests.current) if (!visible.has(key)) {
      requests.current.delete(key);
      owner.abort();
      retired.push(key);
    }
    if (retired.length) setState(prev => {
      const pages = new Map(prev.pages);
      for (const id of retired) {
        const page = pages.get(id);
        if (!page?.pending) continue;
        if (page.pageCount) pages.set(id, { ...page, pending: false });
        else pages.delete(id);
      }
      return { ...prev, pages };
    });
    for (const row of layout.plans) {
      if (row.section.kind === 'information' || row.section.kind === 'downloads') continue;
      if (row.section.releaseCategory === 'movies' && !movies.loaded || row.section.releaseCategory === 'series' && !series.loaded) continue;
      for (const source of row.sources) {
        if (!current.pages.has(source.key)) fetchSource(source, false);
        else if (stale.current.has(source.key)) fetchSource(source, true);
      }
    }
  }, [layout.plans, movies.loaded, series.loaded, revalidated, cardVersion]);

  function replace(slotId: string, model: SourcePresentation) {
    setState(prev => {
      if (prev.scope !== key) return prev;
      const pages = new Map(prev.pages);
      for (const row of layout.plans) for (const item of row.sources) if (item.slot.slotId === slotId) pages.delete(item.key);
      const { libraryOrders, catalogScope } = prev.accounts.get(slotId)?.model ?? {};
      return { ...prev, pages, accounts: new Map(prev.accounts).set(slotId, { model: { ...model, libraryOrders, catalogScope }, received: revision }) };
    });
  }
  function refresh() { setAttempt(i => i + 1); }
  // Favorite and playback state change card data, not the presentation. Replacing
  // the presentation would invalidate the very cursors we need to refresh in place.
  function refreshCards() {
    for (const key of currentRef.current.pages.keys()) stale.current.add(key);
    setCardVersion(n => n + 1);
  }
  const rows = useMemo(() => populateRows(layout.plans, current.pages, scope.merged, collator),
    [layout.plans, current.pages, scope.merged, collator]);
  const sourceName = sourceNames(scope.slots, undefined, plugins);
  return { ...layout, searchProfiles, rows, request, refresh, refreshCards, replace, key, revision: JSON.stringify([revision, cardVersion]),
    scope, options, presentationRevision: revision, sourceName, sourceBadges, hero, videoPrefs,
    orders: { movies, series, saveOrder, failed: sortFailed } };
}
export type LibraryHome = ReturnType<typeof useLibraryHome>;

/** Search all signed-in accounts without fetching their home rails or changing the active library. */
export function useSearchLibrary(home: LibraryHome, client: HomeClient, enabled: boolean): LibraryHome {
  const { scope, presentationRevision: revision, searchProfiles } = home;
  const { identity, accounts, pending, failed } = searchProfiles;
  useEffect(() => {
    if (!enabled) return;
    const owner = new AbortController();
    for (const slot of identity.slots) {
      const put = (value: Load) => { if (!owner.signal.aborted) searchProfiles.put(slot.slotId, value); };
      const code = blockedSource(scope, slot.slotId);
      if (code) { put({ error: { code, revision } }); continue; }
      void client.presentation(slot.slotId, home.options, false, owner.signal).then(model => put({ model }), error => put({ error: { code: reason(error), revision } }));
    }
    return () => owner.abort();
  }, [identity, enabled, client, revision]);
  if (!enabled || !identity.slots.length) return home;
  return { ...home, key: identity.key, accounts: [...home.accounts, ...accounts],
    pending: [...home.pending, ...pending], failed: [...home.failed, ...failed],
    views: [...home.views, ...accounts.flatMap(account => account.model.library.views.map(view => ({ ...account, view })))] };
}
