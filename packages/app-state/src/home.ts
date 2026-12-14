import type { ConnectionSlot } from '@mediamanager/host-core';
import type {
  SourceCardPage, SourceHomeSection, SourceHomeView, SourceLibraryView, SourceMediaCard, SourcePresentation, SourcePresentationRequest,
} from '@mediamanager/plugin-sdk';
import { useEffect, useMemo, useRef, useState } from 'react';
import type { createLibraryHub, MergedCatalogEntry } from './library.ts';
import { mergeCatalogCards } from './catalog-merge.ts';
import { sourceBadge, sourceNames, type SourceName } from './accounts.ts';

type Hub = ReturnType<typeof createLibraryHub>;
export type HomeClient = Pick<Hub, 'photo' | 'presentation' | 'fetchPage' | 'homeStructure' | 'searchCatalog' | 'recordSearch' | 'libraryPage' | 'homeEditor'
  | 'editHome' | 'updatePresentation' | 'setPlayed' | 'hideFromResume' | 'setFavorite'>;
export type ConnectionOverview = Awaited<ReturnType<Hub['connectionOverview']>>;

export interface AccountHome {
  slot: ConnectionSlot;
  model: SourcePresentation;
}
export interface HomeSectionSource extends AccountHome {
  section: SourceHomeSection;
  key: string;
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
  /** Originating library for navigation within a merged category. */
  viewId?: string;
  merged?: MergedCatalogEntry;
  musicSources?: readonly CardSource[];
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
  pending?: boolean;
  failed?: string;
}
type Scope = Pick<ConnectionOverview, 'slots' | 'preferredSlotId' | 'activeSlotId' | 'merged' | 'unavailable' | 'locked'>;
export function homeSlots(scope: Scope) {
  return scope.slots.filter(slot => slot.enabled && slot.playable && !slot.isApiKeyAdmin && (scope.merged || scope.activeSlotId === slot.slotId));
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
  return JSON.stringify([slot.slotId, slot.userId, model.revision, section.id]);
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

export function homeRows(accounts: readonly AccountHome[], template: AccountHome, merged: boolean): HomeRow[] {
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
  const priority = new Map(accounts.map(({ slot }, i) => [slot.slotId, i]));
  return [...rows.values()].map(sources => {
    const base = sources[0]!.section;
    const section: SourceHomeSection = merged && base.viewType === 'spotlight' ? { ...base, viewType: 'landscape-cards' } : base;
    sources.sort((a, b) => priority.get(a.slot.slotId)! - priority.get(b.slot.slotId)!);
    return { section, sources };
  });
}

function activityOrder(cards: CatalogCard[]) {
  // Undated entries keep their positions. Sorting with a partial comparator would be non-transitive.
  const dated = cards.filter(entry => entry.card.activityAt).sort((a, b) => b.card.activityAt!.localeCompare(a.card.activityAt!));
  let index = 0;
  return cards.map(entry => entry.card.activityAt ? dated[index++]! : entry);
}

export function populateRows(rows: readonly HomeRow[], pages: ReadonlyMap<string, HomePage>, merged: boolean) {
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
        const entry = { slot: source.slot, card }, key = cardKey(entry);
        if (row.section.kind === 'resume-video') resumed.add(key);
        cards.set(key, entry);
      }
    }
    const entries = [...cards.values()];
    const activity = row.section.kind.startsWith('resume-') || row.section.kind === 'next-up';
    const releases = row.section.kind === 'latest' || row.section.kind === 'movie-releases';
    return { ...row, pending, failed, more, entries: merged && activity ? activityOrder(entries)
      : merged && releases ? mergeCatalogCards(entries, row.sources.map(source => source.slot.slotId)) : entries };
  });
  return populated.map(row => row.section.kind === 'next-up' ? { ...row, entries: row.entries.filter(e => !resumed.has(cardKey(e))) } : row)
    .filter(row => row.entries.length || row.pending.length || row.failed.length || row.more.length ||
      row.section.kind === 'information' && row.section.text || row.section.kind === 'downloads');
}

export type ReadyHomeRow = ReturnType<typeof populateRows>[number];

export function appendCards(existing: readonly SourceMediaCard[], incoming: SourceCardPage) {
  const cards = new Map<string, SourceMediaCard>();
  for (const card of [...existing, ...incoming.entries]) cards.set(JSON.stringify([card.id, card.versionId]), card);
  return { ...incoming, entries: [...cards.values()] };
}

type Load = { model?: SourcePresentation; error?: string; structure?: SourceHomeView[] };
type HomeState = { scope: string; accounts: Map<string, Load>; pages: Map<string, HomePage> };

function reason(error: unknown) {
  return error instanceof Error ? error.message : 'unavailable';
}

export function useLibraryHome(client: HomeClient | undefined, scope: Scope, options: SourcePresentationRequest, version: string) {
  const [attempt, setAttempt] = useState(0);
  const slots = homeSlots(scope);
  const key = JSON.stringify([slots, scope.merged, scope.preferredSlotId, scope.unavailable, options, version, attempt]);
  const epoch = useRef(0);
  const initial = useMemo<HomeState>(() => ({ scope: key, accounts: new Map(), pages: new Map() }), [key, client]);
  const [state, setState] = useState(initial);
  const current = state.scope === key ? state : initial;
  const requests = useRef(new Set<string>());

  useEffect(() => {
    const id = ++epoch.current;
    requests.current = new Set();
    setState(initial);
    if (!client) return;
    function put(slotId: string, value: Load) {
      setState(prev => {
        if (epoch.current !== id || prev.scope !== key || value.structure && prev.accounts.has(slotId)) return prev;
        return { ...prev, accounts: new Map(prev.accounts).set(slotId, value) };
      });
    }
    for (const { slotId } of slots) {
      if (scope.unavailable.includes(slotId)) { put(slotId, { error: 'unavailable' }); continue; }
      void client.homeStructure(slotId, options.television, scope.merged).then(structure => put(slotId, { structure }), () => {});
      void client.presentation(slotId, options, scope.merged).then(
        model => put(slotId, { model }), error => put(slotId, { error: reason(error) }));
    }
    return () => { ++epoch.current; };
  }, [initial]);

  const layout = useMemo(() => {
    const accounts: AccountHome[] = [];
    const failed: (ConnectionSlot & { error: string })[] = [];
    const pending: ConnectionSlot[] = [];
    const views: CatalogView[] = [];
    for (const slot of slots) {
      const loaded = current.accounts.get(slot.slotId);
      if (loaded?.model) {
        const account = { slot, model: loaded.model };
        accounts.push(account);
        for (const view of loaded.model.library.views) views.push({ ...account, view });
      } else if (loaded?.error) failed.push({ ...slot, error: loaded.error });
      else pending.push(slot);
    }
    const preferred = scope.merged ? scope.preferredSlotId : scope.activeSlotId;
    const template = accounts.find(row => row.slot.slotId === preferred) ??
      (pending.some(slot => slot.slotId === preferred) ? undefined : accounts[0]);
    const plans = template ? homeRows(accounts, template, scope.merged) : [];
    return { accounts, views, failed, pending, template, plans,
      structure: current.accounts.get(preferred ?? '')?.structure ?? [] };
  }, [current.accounts, initial]);

  function request(source: HomeSectionSource) {
    if (!client || requests.current.has(source.key)) return;
    const previous = current.pages.get(source.key);
    if (previous?.pending || previous && previous.next === null && !previous.failed) return;
    const offset = previous?.next ?? 0;
    const id = epoch.current, active = requests.current;
    active.add(source.key);
    function publish(page: HomePage) {
      setState(prev => {
        if (epoch.current !== id || prev.scope !== key) return prev;
        if (page.failed === 'unauthorized' || page.failed === 'forbidden' || page.failed === 'configuration-changed') {
          return { ...prev, accounts: new Map(prev.accounts).set(source.slot.slotId, { error: page.failed }) };
        }
        return { ...prev, pages: new Map(prev.pages).set(source.key, page) };
      });
    }
    const entries = previous?.entries ?? [];
    publish({ entries, next: offset, pending: true });
    void client.fetchPage(source.slot.slotId, source.model.revision, source.section.id, offset)
      .then(page => publish(appendCards(entries, page)), error => publish({ entries, next: offset, failed: reason(error) }))
      .finally(() => active.delete(source.key));
  }
  useEffect(() => {
    for (const row of layout.plans) {
      if (row.section.kind === 'information' || row.section.kind === 'downloads') continue;
      for (const source of row.sources) if (!current.pages.has(source.key)) request(source);
    }
  }, [layout.plans]);

  function replace(slotId: string, model: SourcePresentation) {
    setState(prev => {
      if (prev.scope !== key) return prev;
      const pages = new Map(prev.pages);
      for (const row of layout.plans) for (const item of row.sources) if (item.slot.slotId === slotId) pages.delete(item.key);
      return { ...prev, pages, accounts: new Map(prev.accounts).set(slotId, { model }) };
    });
  }
  function refresh() { setAttempt(i => i + 1); }
  const rows = useMemo(() => populateRows(layout.plans, current.pages, scope.merged), [layout.plans, current.pages, scope.merged]);
  const sourceName = sourceNames(scope.slots);
  return { ...layout, rows, request, refresh, replace, key, scope, options, sourceName };
}
export type LibraryHome = ReturnType<typeof useLibraryHome>;

/** Search all signed-in accounts without fetching their home rails or changing the active library. */
export function useSearchLibrary(home: LibraryHome, client: HomeClient, enabled: boolean): LibraryHome {
  const { scope } = home;
  const slots = scope.slots.filter(slot => enabled && !scope.merged && slot.slotId !== scope.activeSlotId &&
    slot.enabled && slot.playable && !slot.isApiKeyAdmin && slot.capabilities.includes('search') && !scope.unavailable.includes(slot.slotId));
  const key = JSON.stringify([home.key, slots]);
  const [result, setResult] = useState<{ key: string; accounts: Map<string, Load> }>();
  const results = result?.key === key ? result.accounts : undefined;
  useEffect(() => {
    let active = true;
    for (const slot of slots) {
      const put = (value: Load) => { if (active) setResult(prev => ({ key, accounts: new Map(prev?.key === key ? prev.accounts : []).set(slot.slotId, value) })); };
      void client.presentation(slot.slotId, home.options).then(model => put({ model }), error => put({ error: reason(error) }));
    }
    return () => { active = false; };
  }, [key, client]);
  if (!slots.length) return home;
  const extras = slots.flatMap(slot => { const model = results?.get(slot.slotId)?.model; return model ? [{ slot, model }] : []; });
  return { ...home, key, accounts: [...home.accounts, ...extras],
    pending: [...home.pending, ...slots.filter(slot => !results?.has(slot.slotId))],
    failed: [...home.failed, ...slots.flatMap(slot => { const error = results?.get(slot.slotId)?.error; return error ? [{ ...slot, error }] : []; })],
    views: [...home.views, ...extras.flatMap(account => account.model.library.views.map(view => ({ ...account, view })))] };
}
