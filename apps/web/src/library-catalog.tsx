import { catalogPhotos } from '@mediamanager/app-state/photos';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { catalogCount, catalogShapes, catalogSizes, catalogVideoChoices, catalogLyricChoices, catalogMetadataChoices, catalogResultTab, type CatalogSelection as Filters,
  defaultSearchExclusions, routeViews, searchLayout, searchTypeSelection, useCatalogControls, useCatalogLayout, useCatalogPages, type CatalogRoute, type CategoryRoute, type LibraryRoute } from '@mediamanager/app-state/catalog';
import { cardKey, catalogPageSize, type LibraryHome } from '@mediamanager/app-state/home';
import { localSearchId, useSearchScope, workspaceSearchId } from '@mediamanager/app-state/search-scope';
import { isMediaAddress, matchMediaLink, scopedMediaLink } from '@mediamanager/plugin-sdk';
import { useShellActions } from './shell-bar';
import { SearchSources, SearchTypeFilter, type LocalSearchItem } from './search-sources';
import { LocalFileRow } from './local-shelves';
import { MediaFileList, MediaFileRow, MediaFileStatus } from './media-file-list';
import type { DownloadEntry } from './offline-media';
import { useDownloadEntries } from './download-entries';
import { breakpoints, chrome, mediaGrid } from '@mediamanager/design-tokens';
import { isPersonalMediaSlot } from '@mediamanager/host-core';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceCardShape, SourceLibrarySort, SourceSearchGroup } from '@mediamanager/plugin-sdk';
import { Children, Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from 'react';
import { BrowseCardLayout, CardButton, CatalogEmptyState, SkeletonCard, type CatalogActions } from './catalog-card';
import { CatalogTabs } from './catalog-rail';
import { focusAndReveal, moveInGrid } from './gamepad-navigation';
import { Icon } from './icon';
import { Confirmation, Modal, useModal } from './modal';
import { AnchoredPopover, ChoiceMenu, MultiChoiceMenu, SettingSwitch } from './selection-controls';
import { LibraryHeading } from './library-heading';
import { LibrarySearchFields, usePageAction, useSearchResultFocus } from './library-search';
import { EmptyState, LoadButton, RetryNotice } from './empty-state';
import { compactHeight, observeIntersection, observeViewport, visibleHeight } from './window-appearance';
import { SourceNotices } from './library-source-notices';
export { catalogTarget, type CatalogRoute } from '@mediamanager/app-state/catalog';

// Wait for the bar and adjacent captions to settle before revealing a row after
// rotation or a Home/End jump. Never move a focus that has since gone elsewhere.
function revealGridItem(active: HTMLElement) {
  let frame = requestAnimationFrame(() => {
    frame = requestAnimationFrame(() => { if (document.activeElement === active) focusAndReveal(active); });
  });
  return () => cancelAnimationFrame(frame);
}

// A list row and a poster row can differ by hundreds of pixels. Measure one
// grid cell so skipped rows follow the current layout even after resizing.
function measureCatalogRow(cell: HTMLDivElement | null) {
  const grid = cell?.parentElement;
  if (!cell || !grid) return;
  const observer = new ResizeObserver(([row]) => {
    if (!row?.contentRect.height) return;
    grid.style.setProperty('--catalog-row-height', row.contentRect.height + 'px');
    const active = document.activeElement;
    if (active instanceof HTMLElement && grid.contains(active) && active.matches('.card-link, .card-actions')) revealGridItem(active);
  });
  // content-visibility:auto otherwise remembers offscreen poster heights across
  // rotations. Only substitute the measured row for cells the browser is skipping.
  function visibility(event: Event) {
    const target = event.target;
    if (!(target instanceof HTMLElement) || target.parentElement !== grid) return;
    const skipped = (event as ContentVisibilityAutoStateChangeEvent).skipped;
    target.toggleAttribute('data-skipped', skipped);
    const active = document.activeElement;
    if (!skipped && active instanceof HTMLElement && target.contains(active)) revealGridItem(active);
  }
  grid.addEventListener('contentvisibilityautostatechange', visibility, true);
  observer.observe(cell);
  return () => { observer.disconnect(); grid.removeEventListener('contentvisibilityautostatechange', visibility, true); };
}

function useGridViewport(grid: RefObject<HTMLElement | null>, active: boolean, sheet = false, docked?: boolean) {
  const [dimensions, measure] = useState(() => ({
    width: innerWidth, height: innerHeight, covered: 0, pinned: !!docked,
  }));
  useLayoutEffect(() => {
    if (!active) return;
    const container = sheet ? grid.current?.closest<HTMLElement>('.category-scroll') : null;
    const shell = docked === undefined && grid.current?.closest('.home-shell');
    const update = () => {
      if (container?.clientWidth === 0) return;
      const width = container?.clientWidth ?? innerWidth;
      const height = container?.clientHeight ?? Math.round(visibleHeight(window));
      const covered = sheet ? 0 : Math.max(0, innerHeight - height);
      const pinned = docked ?? (!!shell && shell.hasAttribute('data-pinned'));
      // Hand focus to the same title before rotation removes its mobile play button.
      if (width >= breakpoints.medium && grid.current?.hasAttribute('data-queue')) {
        grid.current.querySelector<HTMLButtonElement>('.queue-play:focus + .card-link')?.focus({ preventScroll: true });
      }
      measure(last => last.width === width && last.height === height && last.covered === covered && last.pinned === pinned
        ? last : { width, height, covered, pinned });
    };
    // A grid's own height changes when virtualized rows become visible. Observe its surroundings instead.
    const observer = new ResizeObserver(update);
    if (container) observer.observe(container);
    const pin = new MutationObserver(update);
    if (shell) pin.observe(shell, { attributes: true, attributeFilter: ['data-pinned'] });
    const stop = observeViewport(window, update);
    return () => { stop(); observer.disconnect(); pin.disconnect(); };
  }, [grid, active, sheet, docked]);
  return dimensions;
}

function browseLayout({ width, height, covered, pinned }: ReturnType<typeof useGridViewport>,
  shape: SourceCardShape, size: -1 | 0 | 1 = 0, mixed: readonly SourceCardShape[] = []) {
  const grid = mediaGrid(width, shape === 'list' ? 'landscape' : shape, { pinned, adjust: size });
  const count = mixed.includes('landscape')
    ? Math.max(2, mediaGrid(width, 'landscape', { pinned }).columns + (width >= 600 ? 1 : 0)) :
    shape === 'list' ? 1 : grid.columns;
  const cell = (grid.columnWidth + grid.gap) * grid.columns / count - grid.gap;
  const ratio = { poster: 3 / 2, square: 1, landscape: 9 / 16, banner: 1 / 3, list: 0 };
  const art = cell * mixed.reduce((tallest, value) => Math.max(tallest, ratio[value]), ratio[shape]);
  const bars = chrome.topBar + (width < breakpoints.expanded && !covered ? chrome.bottomBar : 0);
  // Reserve two title lines, metadata and the focus ring on both edges.
  const rows = shape !== 'list' && art + 100 > height - bars;
  const columns = rows ? mediaGrid(width, 'banner', { pinned }).columns : count;
  const style = { '--columns': columns, '--user-cards-size-adjust': size } as CSSProperties;
  const viewport = { '--grid-covered': covered + 'px', '--grid-height': covered ? height + 'px' : '100dvh' } as CSSProperties;
  return { rows, columns, style, viewport };
}

function useGridFocus(grid: RefObject<HTMLElement | null>, layout: object, action: RefObject<HTMLElement | null>,
  recovery?: RefObject<HTMLElement | null>) {
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement)) return;
    const card = grid.current?.contains(active) && active.matches('.card-link, .card-actions, .queue-play');
    if (!card && active !== action.current && active !== recovery?.current) return;
    return revealGridItem(active);
  }, [grid, layout, action, recovery]);
}

export function BrowseGrid({ landscape = false, children, empty, more, failure, busy, heading }: {
  landscape?: boolean; children: ReactNode; empty?: ReactNode; busy: boolean;
  heading: RefObject<HTMLElement | null>;
  more?: { label: string; load(): void; pending: boolean };
  failure?: { message: string; retry(): void; pending: boolean };
}) {
  const list = useRef<HTMLDivElement>(null);
  const populated = Children.count(children) > 0;
  const { action, recovery, request } = usePageAction(list, busy, '.card-link', heading);
  const dimensions = useGridViewport(list, populated);
  const shape = landscape ? 'landscape' : 'poster';
  // The full Continue watching and Next up pages need room for two titles and a time.
  const queue = landscape && dimensions.width < breakpoints.medium;
  const layout = browseLayout(dimensions, queue ? 'list' : shape);
  useGridFocus(list, dimensions, action, recovery);
  return <>
    {populated ? <div ref={list} className="catalog-grid" onKeyDown={moveInGrid}
      style={{ ...layout.style, ...layout.viewport }} data-shape={shape} data-queue={queue || undefined}>
      <BrowseCardLayout value={queue ? 'queue' : layout.rows ? 'list' : 'grid'}>{children}</BrowseCardLayout>
    </div> : empty}
    {failure && <RetryNotice ref={recovery} message={failure.message} pending={failure.pending} disabled={busy && !failure.pending}
      retry={() => request(failure.retry, recovery.current)} />}
    {more && <LoadButton ref={action} label={more.label} pending={more.pending} disabled={busy && !more.pending}
      load={() => request(more.load)} />}
  </>;
}

function CategoryScope({ route, home, change }: {
  route: CategoryRoute; home: LibraryHome; change(next: CategoryRoute): void;
}) {
  const t = useMessages(), { kind } = route;
  const views = routeViews({ type: 'category', kind }, home);
  const sources = [...new Map(views.map(item => [item.slot.slotId, item.slot])).values()];
  const options = sources.flatMap(slot => {
    const slotId = slot.slotId, badge = home.sourceName(slot, 'badge'), label = home.sourceName(slot);
    const libraries = views.filter(item => item.slot.slotId === slotId);
    const account = { slotId, viewId: undefined, label, badge, triggerLabel: badge + ' · ' + home.sourceName(slot, 'compact'),
      subtitle: libraries.length === 1 ? libraries[0]!.view.name : t('catalog:allLibraries') };
    return [account, ...libraries.length > 1 ? libraries.map(({ view }) => ({
      slotId, viewId: view.id, label: view.name, badge, subtitle: undefined, triggerLabel: badge + ' · ' + view.name,
    })) : []];
  });
  if (!options.length) return null;
  if (options.length === 1) return <bdi className="media-scope" title={options[0]!.label}>{options[0]!.triggerLabel}</bdi>;
  const exact = options.findIndex(item => item.slotId === route.slotId && item.viewId === route.viewId);
  const selected = exact >= 0 ? exact : options.findIndex(item => item.slotId === route.slotId);
  return <ChoiceMenu<number> label={t('library:sources')} className="media-scope" hideLabel value={selected}
    choices={[{ value: -1, label: t('library:allSources') }, ...options.map((item, value) => ({ ...item, value }))]}
    onChange={value => {
      const option = options[value];
      change({ type: 'category', kind, slotId: option?.slotId, viewId: option?.viewId });
    }} />;
}

/** Leave home mounted behind the sheet and retain folder scroll positions on return. */
export function CatalogSheet({ pages, depth, visible, covered, home, actions, back, change, visitFolder }: {
  pages: CatalogRoute[]; depth: number; visible: boolean; covered: boolean; home: LibraryHome; actions: CatalogActions;
  back(): void; change(route: CategoryRoute): void; visitFolder(route: LibraryRoute): void;
}) {
  const dialog = useRef<HTMLDialogElement>(null), t = useMessages();
  useModal(dialog, undefined, visible, 'library', depth);
  const root = pages[0], current = pages[depth - 1];
  const name = current?.type === 'library' && current.title || (root?.type === 'category' ? t(`catalog:${root.kind}` as const) : t('home:library'));
  useLayoutEffect(() => {
    if (!visible || covered) return;
    const container = dialog.current?.querySelector<HTMLElement>('.category-scroll:not([hidden])');
    if (container && !container.contains(document.activeElement)) container.querySelector<HTMLButtonElement>('.catalog-heading button')?.focus({ preventScroll: true });
  }, [depth, visible, pages]);
  return <dialog ref={dialog} className="category-sheet media-sheet" aria-label={name}
    onCancel={event => { event.preventDefault(); back(); }}
    onClick={event => { if (event.target === dialog.current) back(); }}>
    <div className="category-body">
      <div className="sheet-handle" data-handle="" aria-hidden="true" />
      {pages.map((route, index) => <div key={JSON.stringify([index, route])} className="category-scroll" hidden={depth !== index + 1}>
        <CatalogScreen route={route} home={home} pinned={false} foreground={visible && !covered && depth === index + 1}
          actions={{ ...actions, merged: route.type === 'category' && !route.slotId }} back={back} visitFolder={visitFolder}
          sheet={change} />
      </div>)}
    </div>
  </dialog>;
}

export function CatalogScreen({ route, home, actions, pinned, back, foreground, visitFolder, sheet }: {
  sheet?(route: CategoryRoute): void;
  foreground: boolean;
  visitFolder?(next: import('@mediamanager/app-state/catalog').LibraryRoute): void;
  route: CatalogRoute; home: LibraryHome; actions: CatalogActions; pinned: boolean; back(): void;
}) {
  const t = useMessages(), search = route.type === 'search';
  const views = routeViews(route, home), first = views[0]?.view;
  const [photo, viewPhoto] = useState<string>();
  const { tabs, tab, resultTab, selectTab, sort, descending, order, releaseLabel, sorts, canFilter, film, playbackFilter,
    letter, jump, filters, filter, appliedFilters, removeFilter, reset } = useCatalogControls(route, views, home.orders, t);
  const [draft, type] = useState(''), [term, commit] = useState('');
  const [preferredExclusions, exclude] = useState<readonly SourceSearchGroup[]>(defaultSearchExclusions);
  const filterButton = useRef<HTMLButtonElement>(null);
  const sourceButton = useRef<HTMLButtonElement>(null);
  const { shape: layout, size, change } = useCatalogLayout(resultTab, first?.defaultViewShape);
  const [filterDraft, editFilters] = useState<Filters>({});
  const viewButton = useRef<HTMLButtonElement>(null), indexControl = useRef<HTMLElement>(null);
  const [popup, open] = useState<'view' | 'filters' | 'alphabet'>();
  const [failed, setFailed] = useState(false);
  const items = useRef<HTMLDivElement>(null), input = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null), previous = useRef<HTMLButtonElement>(null);
  const retries = useRef(new Map<string, HTMLButtonElement>());
  const dimensions = useGridViewport(items, foreground, !!sheet, pinned);
  const focusedCard = useRef<{ key: string; cell: Element; index: number }>(undefined);
  const timer = useRef<number>(undefined), composing = useRef(false), anchor = useRef<{ id: string; top: number }>(undefined);
  const shell = useShellActions();
  const hasLocal = !!actions.localItems || !!actions.offline?.slots.length;
  const scope = useSearchScope(actions.source, home.scope.slots, hasLocal, search && foreground, shell.workspaces);
  const media = search && term ? scope.sites.flatMap(site => {
    const match = matchMediaLink(site.manifest.mediaLinks, term);
    return match ? [{ site, ...match }] : [];
  }) : [];
  const direct = media.filter(item => scope.selected.includes(workspaceSearchId(item.site.id)));
  const link = search && (isMediaAddress(term) || !!media.length);
  const resolvers = link ? home.accounts.flatMap(({ slot, presentationState }) => {
    if (presentationState || !scope.selected.includes(slot.slotId) || !slot.capabilities.includes('streamExtractor')) return [];
    const url = scopedMediaLink(slot.address, term);
    return url ? [{ slot, url }] : [];
  }) : [];
  const invalidLink = link && !direct.length && !resolvers.length;
  const [resolving, setResolving] = useState<string>(), [linkFailure, failLink] = useState<string>();
  const currentLink = useRef(0);
  const resolverScope = JSON.stringify(resolvers.map(({ slot }) => [slot.slotId, slot.serverId]));
  useLayoutEffect(() => {
    setResolving(undefined);
    failLink(undefined);
    return () => { currentLink.current++; };
  }, [resolverScope, foreground, draft]);
  async function openLink({ slot, url }: typeof resolvers[number], button: HTMLButtonElement) {
    if (resolving || !foreground || draft.trim() !== term || actions.busy) return;
    const request = ++currentLink.current;
    setResolving(slot.slotId);
    failLink(undefined);
    try {
      const entry = await actions.source.resolveMediaLink(slot.slotId, url);
      if (request === currentLink.current && button.isConnected) {
        actions.openCard({ slot, card: { ...entry, kind: 'video', playable: true } }, 'open', button);
      }
    } catch { if (request === currentLink.current) failLink(slot.slotId); }
    finally { if (request === currentLink.current) setResolving(undefined); }
  }
  const local = search && scope.selected.includes(localSearchId);
  const libraryAccounts = search ? home.accounts.filter(a => scope.selected.includes(a.slot.slotId)) : home.accounts;
  const available = [...new Set(libraryAccounts.flatMap(a => a.model.search?.groups ?? []))];
  if (local) for (const kind of ['videos', 'songs', 'books', 'photos'] as const) {
    if (!available.includes(kind) && (actions.localItems?.some(item => item.group === kind) || kind === 'videos' && actions.offline)) available.push(kind);
  }
  // A background library refresh temporarily removes the models. Keep the same filter and draft mounted.
  const sourcesKey = JSON.stringify(scope.selected);
  const refreshing = search && home.pending.some(slot => scope.selected.includes(slot.slotId));
  const [known, rememberTypes] = useState<{ sourcesKey: string; groups: SourceSearchGroup[] }>();
  const groups = refreshing && known?.sourcesKey === sourcesKey ? known.groups : available;
  useLayoutEffect(() => {
    if (!search || refreshing || known?.sourcesKey === sourcesKey && known.groups.length === groups.length &&
      known.groups.every((group, i) => group === groups[i])) return;
    rememberTypes({ sourcesKey, groups });
  }, [search, refreshing, sourcesKey, groups, known]);
  const selection = searchTypeSelection(groups, preferredExclusions);
  const { included, narrowed, excluded } = selection;
  const activeGroup = term && included.length === 1 && groups.length > 1 ? included[0] : undefined;
  const excludeGroups = search && term && !activeGroup ? excluded : undefined;
  const pages = useCatalogPages(actions.source.home, home, route, { tab, sort, descending, filters, group: activeGroup,
    excludeGroups, text: link ? undefined : term, limit: catalogPageSize, letter, sourceIds: link ? [] : search ? scope.selected : undefined },
    foreground, visitFolder, popup === 'filters' ? filterDraft : undefined);
  const applied = appliedFilters(pages.facets.menus, pages.targets);
  const slots = local && foreground && !link ? actions.offline?.slots ?? [] : [];
  const stored = useDownloadEntries(actions.source, slots);
  const needle = term.toLocaleLowerCase();
  const localFiles: (LocalSearchItem & { download?: DownloadEntry })[] = local && term && !link ? [
    ...actions.localItems ?? [],
    ...(stored.entries ?? []).filter(entry => entry.state === 'ready').map(download => {
      const { item } = download;
      return { key: JSON.stringify([item.slotId, item.itemId, item.versionId]), group: 'videos' as const,
        title: item.title, download, open: () => actions.offline?.open(download) };
    }),
  ] : [];
  const localItems = localFiles.filter(item => included.includes(item.group) &&
    (item.title.toLocaleLowerCase().includes(needle) || item.download?.item.edition.toLocaleLowerCase().includes(needle)));
  const waitingForDownloads = !!term && slots.length > 0 && !stored.entries;
  const downloadsFailed = stored.failed;
  const loading = pages.pending.length > 0;
  const { action: next, recovery, request } = usePageAction(items, loading, '.card-link', search ? input : heading, pages.key);
  useGridFocus(items, dimensions, next, recovery);
  // A favorite or watched-state change can remove the focused card from this same result set.
  useLayoutEffect(() => {
    const point = focusedCard.current, grid = items.current;
    if (!point) return;
    if (foreground && point.key === pages.key && point.cell.isConnected) return;
    focusedCard.current = undefined;
    if (!foreground || point.key !== pages.key || !grid || loading || document.activeElement !== document.body) return;
    const card = grid.children[Math.min(point.index, pages.entries.length - 1)];
    const view = grid.closest('.catalog-view');
    const target = card?.querySelector<HTMLButtonElement>('.card-link:enabled') ??
      view?.querySelector<HTMLButtonElement>('.mm-empty-state button:enabled') ?? input.current ??
      view?.querySelector<HTMLButtonElement>('.catalog-tabs [aria-pressed=true]') ?? view?.querySelector<HTMLButtonElement>('.catalog-heading button');
    target?.focus();
  }, [pages.entries, pages.key, foreground, loading]);
  const focusResult = useSearchResultFocus(input,
    field => field.closest('.catalog-view')?.querySelector<HTMLButtonElement>(
      '.media-link-result:enabled, .local-search-results button:enabled, .catalog-grid .card-link:enabled'),
    loading || refreshing || waitingForDownloads || draft.trim() !== term);
  const results = search ? searchLayout(pages.entries, activeGroup) : undefined;
  const shape = results?.shape ?? layout, resultShapes = results?.mixed ?? [];
  const indexVisible = !actions.merged && !!pages.alphabet;
  const alphabet = pages.prefixes;
  // Only the desktop gutter has room for a rail outside the cards and toolbar.
  const indexRail = indexVisible && !sheet && dimensions.width >= breakpoints.expanded &&
    dimensions.height > alphabet.length * 24 + 120 && popup !== 'alphabet';
  // The letter picker becomes a permanent rail when the window is large enough.
  const restoreIndex = useRef(false);
  const bindIndex = useCallback((node: HTMLElement | null) => {
    if (!node) return;
    indexControl.current = node;
    return () => {
      restoreIndex.current = node.matches(':focus-within, [aria-expanded=true]');
      indexControl.current = null;
    };
  }, []);
  function indexTarget() {
    const node = indexControl.current;
    return node?.matches('button') ? node : node?.querySelector<HTMLButtonElement>('button[aria-pressed=true]') ?? node?.querySelector('button');
  }
  useLayoutEffect(() => {
    if (!restoreIndex.current) return;
    restoreIndex.current = false;
    if (!foreground || document.activeElement !== document.body) return;
    const target = indexTarget() ?? filterButton.current ?? viewButton.current;
    if (target) focusAndReveal(target);
  }, [indexRail, indexVisible, foreground]);
  const { columns, rows, style, viewport } = browseLayout(dimensions, shape, size, resultShapes);
  // Keep relevance order. A widescreen result should only affect artwork
  // on its own row, never turn an entire page of portraits into thumbnails.
  const rowShapes = Array.from({ length: Math.ceil(resultShapes.length / columns) },
    (_, row) => new Set(resultShapes.slice(row * columns, (row + 1) * columns)));
  const title = search ? t('library:search') : route.type === 'category' ? t(`catalog:${route.kind}` as const)
    : route.title || first?.name || t('home:library');
  const history = libraryAccounts.filter(account => account.model.search?.empty === 'recent');
  const recent = pages.history;
  useEffect(() => {
    if (search && foreground) input.current?.focus();
    return () => clearTimeout(timer.current);
  }, []);
  useEffect(() => {
    const end = next.current;
    if (!end || loading || pages.mixed || photo || !foreground) return;
    return observeIntersection(end, entry => {
      if (entry.isIntersecting && end.getClientRects().length) pages.autoLoadMore();
    }, { rootMargin: '0px 0px 300px' });
  }, [pages.entries.length, pages.key, loading, pages.mixed, pages.more.length, photo, foreground]);
  function rememberAnchor() {
    const card = [...items.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []].find(item => item.getBoundingClientRect().bottom > 80);
    if (card?.dataset.card) anchor.current = { id: card.dataset.card, top: card.getBoundingClientRect().top };
  }
  useLayoutEffect(() => {
    if (!anchor.current || loading) return;
    const card = [...items.current?.querySelectorAll<HTMLElement>('[data-card]') ?? []].find(item => item.dataset.card === anchor.current?.id);
    if (card) (card.closest('.category-scroll') ?? window).scrollBy(0, card.getBoundingClientRect().top - anchor.current.top);
    anchor.current = undefined;
  }, [size, shape, loading]);
  function submit(value: string) {
    clearTimeout(timer.current);
    const text = value.trim();
    commit(text);
  }
  function update(value: string) {
    type(value); clearTimeout(timer.current);
    if (!value) submit('');
    else if (!composing.current) timer.current = window.setTimeout(() => submit(value), 250);
  }
  async function clearHistory() {
    setFailed(false);
    try {
      await recent.clear();
      input.current?.focus({ preventScroll: true });
    } catch { setFailed(true); }
  }
  const cardActions: CatalogActions = { ...actions, merged: actions.merged || search && libraryAccounts.length > 1,
    openCard(entry, action, trigger) {
      const account = history.find(row => row.slot.slotId === entry.slot.slotId);
      if (search && term && account && action !== 'download') {
        void actions.source.home.recordSearch(entry.slot.slotId, account.model.revision, [entry.card.id]).catch(() => setFailed(true));
      }
      if (entry.card.kind === 'photo') viewPhoto(cardKey(entry));
      else actions.openCard(entry, action, trigger);
    } };
  const pickLetter = (value: string) => {
    const position = jump(value, pages);
    open(undefined);
    // At the start of the list keep the previous-page action and the picker in view.
    const card = position ? items.current?.children[position]?.querySelector<HTMLElement>('.media-card') : undefined;
    if (indexRail) (card ?? items.current)?.scrollIntoView({ block: 'start' });
    else if (card) requestAnimationFrame(() => {
      if (!card.isConnected || document.activeElement !== indexControl.current) return;
      card.querySelector<HTMLElement>('.card-link')?.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'start' });
    });
  };
  const letters = (indexRail || popup === 'alphabet') && alphabet.map(value =>
    <button type="button" key={value} aria-pressed={letter === value} onClick={() => pickLetter(value)}>{value}</button>);
  const count = pages.entries.length ? catalogCount(pages.entries.length, t, pages.total)
    : loading ? t('library:loading') : undefined;
  const unavailable = search && !link ? home.failed.filter(slot => scope.selected.includes(slot.slotId)) : [];
  const empty = !link && !loading && !waitingForDownloads && !downloadsFailed && !localItems.length && !unavailable.length &&
    !pages.entries.length && !pages.failed.length && !home.pending.length;
  const filtered = !!applied.length || !!letter;
  const showTabs = tabs.length > 1 && !(route.type === 'library' && (route.parentId || route.filters));
  const browseButton = useRef<HTMLButtonElement>(null);
  const browseTab = empty && !filtered && showTabs && (tab === 'favorites' || tab === 'playlists' || tab === 'suggestions')
    ? tabs.find(value => value !== 'favorites' && value !== 'playlists' && value !== 'suggestions') : undefined;
  function resetFilters() {
    (filterButton.current ?? indexTarget())?.focus({ preventScroll: true });
    if (search) exclude(defaultSearchExclusions);
    else reset();
  }
  const summary = !search && <div className="catalog-summary">
    {count && <span title={count}>{count}</span>}
  </div>;
  // Only a single alphabet jump can prepend cards. Keep its retry at the same end of the grid.
  const retryPrevious = pages.single?.retryPrevious;
  const notices = pages.failed.map((target, index) => {
    const pending = pages.pending.includes(target);
    return <RetryNotice key={target.id} message={t('library:sourceUnavailable', { names: home.sourceName(target.slot) })}
      pending={pending} disabled={loading && !pending} ref={button => {
        if (button) retries.current.set(target.id, button); else retries.current.delete(target.id);
        if (!index) recovery.current = button;
      }}
      retry={() => request(() => pages.retry(target), retries.current.get(target.id))} />;
  });
  return <section className="catalog-view" aria-busy={waitingForDownloads || undefined} style={viewport}
    data-short={dimensions.height < compactHeight || undefined}>
    {photo && <PhotoLightbox feed={catalogPhotos(actions.source.home, pages)} first={photo} close={(key, index) => {
      viewPhoto(undefined); restoreThumbnail(items.current, key, index);
    }} />}
    <LibraryHeading heading={heading} catalog={search ? 'search' : 'browse'} title={title} action={{ run: back }}>
      {sheet && route.type === 'category' && <CategoryScope route={route} home={home} change={sheet} />}
      {summary}
      {search && <form className="catalog-search" role="search" onSubmit={event => {
        event.preventDefault();
        if (composing.current) return;
        if (draft.trim()) focusResult(draft.trim() === term);
        submit(draft);
      }}>
        <LibrarySearchFields ref={input} value={draft} label={t('catalog:query')} onFocus={event => { revealGridItem(event.currentTarget); }}
          onCompositionStart={() => { composing.current = true; clearTimeout(timer.current); }}
          onCompositionEnd={event => { composing.current = false; update(event.currentTarget.value); }}
          onChange={update} />
      </form>}
      {search && !link && groups.length > 0 && <SearchTypeFilter trigger={filterButton} groups={groups} selection={selection} onChange={exclude} />}
    </LibraryHeading>
    {!!pages.parents.length && visitFolder && <CatalogTabs label={t('catalog:folderPath')} className="folder-path" selected={title}>
      {pages.parents.map((parent, i) => <Fragment key={i}>
        <button onClick={() => visitFolder(parent)} dir="auto" title={parent.title}>{parent.title}</button>
        <Icon name="chevron-right" size={14} />
      </Fragment>)}
      <bdi aria-current="page" title={title}>{title}</bdi>
    </CatalogTabs>}
    {search ? <>
      <SearchSources trigger={sourceButton} scope={scope} local={hasLocal} slots={home.scope.slots} current={home.scope.merged ? undefined : home.scope.activeSlotId} />
      <SourceNotices home={home} actions={actions} failures={unavailable} />
      {direct.map(({ site, id, input }) => <button type="button" className="media-link-result" key={site.id}
        disabled={actions.busy || !!resolving || draft.trim() !== term || !shell.onOpenWorkspace}
        onClick={() => shell.onOpenWorkspace?.(site.id, input)}>
        <Icon name="online-video" /><span>{t('catalog:openIn', { name: site.name })}</span>
        <bdi dir="ltr">{id}</bdi><Icon name="forward" size={18} />
      </button>)}
      {resolvers.map(match => <Fragment key={match.slot.slotId}>
        <button type="button" className="media-link-result" aria-busy={resolving === match.slot.slotId}
          disabled={actions.busy || !!resolving || draft.trim() !== term}
          onClick={event => void openLink(match, event.currentTarget)}>
          <Icon name="online-video" /><span>{t('catalog:openIn', { name: actions.sourceName(match.slot) })}</span>
          <bdi dir="auto">{resolving === match.slot.slotId ? t('library:loading') : new URL(match.url).host}</bdi>
          <Icon name="forward" size={18} />
        </button>
        {linkFailure === match.slot.slotId && <p role="alert">{t('catalog:resolveFailed')}</p>}
      </Fragment>)}
      {localItems.length > 0 && <section><h2>{t('catalog:localFiles')}</h2>
        <MediaFileList className="local-search-results">{localItems.map(item => {
          const { download } = item;
          const disabled = actions.busy || draft.trim() !== term;
          if (!download) return <LocalFileRow key={item.key} item={item} disabled={disabled} />;
          const slot = (actions.offline?.slots.length ?? 0) > 1 && home.scope.slots.find(row => row.slotId === download.item.slotId);
          return <MediaFileRow key={item.key} itemKey={'local:' + item.key} title={item.title} subtitle={download.item.edition}
            action={{ disabled, 'aria-description': t('library:playOffline'), onClick: item.open }}>
            <MediaFileStatus bytes={download.bytes}>
              {t('library:downloadReady')}{slot && <> · <bdi>{home.sourceName(slot)}</bdi></>}
            </MediaFileStatus>
          </MediaFileRow>;
        })}</MediaFileList>
      </section>}
      {downloadsFailed && <RetryNotice message={t('library:downloadError')} pending={stored.retrying} retry={stored.retry} />}
      {pages.feed && pages.entries.length > 0 && <div className="library-nav">
        {pages.both ? <CatalogTabs label={t('library:search')} selected={pages.feed}>
          <button aria-pressed={pages.feed === 'recent'} disabled={recent.clearing}
            onClick={() => recent.select('recent')}>{t('catalog:recentSearch')}</button>
          <button aria-pressed={pages.feed === 'suggestions'} disabled={recent.clearing}
            onClick={() => recent.select('suggestions')}>{t('catalog:suggestions')}</button>
        </CatalogTabs> : <h2>{t(pages.feed === 'recent' ? 'catalog:recentSearch' : 'catalog:suggestions')}</h2>}
        {recent.choices.map(choice => <button key={choice.slotId} className="secondary" disabled={recent.clearing}
          onClick={() => recent.ask(choice)}>{t('catalog:clearHistory')}{libraryAccounts.length > 1 && <> · <bdi>{choice.label}</bdi></>}</button>)}
      </div>}
      {recent.review && <Confirmation title={t('catalog:clearHistory')} onCancel={() => recent.ask()} busy={recent.clearing}
        action={{ label: t('catalog:clearHistory'), danger: true, run: () => void clearHistory() }}>
        <p>{t('catalog:clearHistoryConfirm', { name: recent.review.label })}</p>
      </Confirmation>}
      {failed && <p role="alert">{t('library:requestError')}</p>}
    </> : <>
      <div className="catalog-navigation" data-inline={showTabs && !sorts || undefined}>
        {showTabs && <CatalogTabs selected={tab} label={title}>
          {tabs.map(value => <button key={value} ref={browseTab === value ? browseButton : undefined}
            aria-pressed={tab === value} onClick={() => selectTab(value)}>
            {sheet && route.type === 'category' && value === route.kind ? t('catalog:all') : t(`catalog:${value}` as const)}</button>)}
        </CatalogTabs>}
        {(!empty || filtered || popup || sorts && sort !== 'title') && <div className="catalog-tools">
          {sorts && <div className="catalog-sort">
            <ChoiceMenu<SourceLibrarySort> label={t('catalog:sort')} hideLabel value={pages.mixed ? 'random' : sort}
              choices={sorts
                .map(value => ({ value, label: t(`catalog:${value === 'release' ? releaseLabel : value}` as const), disabled: value === 'random' && (loading || !pages.entries.length) }))}
              onChange={value => {
                if (value === 'random') { pages.shuffle(); return; }
                if (pages.mixed) pages.shuffle();
                order(value);
              }} />
            {!pages.mixed && <button aria-label={t('catalog:descending')} title={t('catalog:order')} aria-pressed={descending}
              onClick={() => order(sort, !descending)}><Icon name="sort-descending" size={18} /></button>}
          </div>}
          {indexVisible && !indexRail && <button ref={bindIndex} title={t('catalog:alphabet')} aria-haspopup="dialog"
            aria-expanded={popup === 'alphabet'} data-active={!!letter || undefined} onClick={() => open('alphabet')}>A–Z</button>}
          {canFilter && <button ref={filterButton} aria-label={t('catalog:filter')} title={t('catalog:filter')}
            aria-expanded={popup === 'filters'} data-active={applied.some(item => item.key !== 'letter') || undefined}
            onClick={() => { editFilters(filters); open('filters'); }}>
            <Icon name="filter" size={17} /></button>}
          <button ref={viewButton} aria-haspopup="dialog" aria-expanded={popup === 'view'} aria-label={t('catalog:view')}
            title={t('catalog:view')} onClick={() => open('view')}><Icon name="grid" size={17} /></button>
        </div>}
      </div>
      {!!pages.suggestions.length && <CatalogTabs label={t('catalog:suggestions')} selected={pages.group ?? 'all'}
        className="suggestion-groups">
        <button type="button" aria-pressed={!pages.group} onClick={() => pages.selectSuggestion('all')}>{t('catalog:all')}</button>
        {pages.suggestions.map(choice => <button type="button" key={choice.value} aria-pressed={pages.group === choice.value}
          title={choice.label} onClick={() => pages.selectSuggestion(choice.value)}><bdi>{choice.label}</bdi></button>)}
      </CatalogTabs>}
      {!!applied.length && <div className="catalog-applied" role="group" aria-label={t('catalog:filter')}>
        {applied.map(({ key, label }) => <button key={key} type="button" aria-label={t('catalog:clear') + ' · ' + label}
          title={label} onClick={({ currentTarget }) => {
            const nextChip = currentTarget.nextElementSibling;
            const neighbor = nextChip?.hasAttribute('data-condition') ? nextChip : currentTarget.previousElementSibling;
            const opener = key === 'letter' ? indexTarget() : filterButton.current;
            (neighbor instanceof HTMLButtonElement ? neighbor : opener ?? viewButton.current)?.focus({ preventScroll: true });
            removeFilter(key);
          }} data-condition={key}><bdi>{label}</bdi><Icon name="close" size={15} /></button>)}
        {applied.length > 1 && !!pages.entries.length && <button type="button" onClick={resetFilters}>{t('catalog:reset')}</button>}
      </div>}
      {indexRail && <nav ref={bindIndex} className="catalog-alphabet" aria-label={t('catalog:alphabet')}
        data-choice-grid="" onKeyDown={moveInGrid}>{letters}</nav>}
    </>}
    {retryPrevious && notices}
    {pages.showPrevious && <LoadButton ref={previous} label={t('library:previousPage')}
      pending={pages.loadingPrevious} disabled={loading && !pages.loadingPrevious} load={() => request(pages.loadPrevious, previous.current)} />}
    {invalidLink ? <p role="alert">{t('catalog:unsupportedLink')}</p> : <div className="catalog-grid" onKeyDown={moveInGrid}
      onFocusCapture={event => {
        const cell = event.target.closest('[data-card]');
        if (cell?.parentElement === event.currentTarget) focusedCard.current = {
          key: pages.key, cell, index: Array.prototype.indexOf.call(event.currentTarget.children, cell),
        };
      }} aria-busy={loading || refreshing} ref={items} style={style}>
      <BrowseCardLayout value={rows ? 'list' : 'grid'}>
        {pages.entries.map((entry, i) => {
          const cardShape = resultShapes[i] ?? shape;
          const row = rowShapes[Math.floor(i / columns)];
          const sharedFrame = !rows && row && row.size > 1 && row.has('landscape');
          return <div data-card={cardKey(entry)} key={`${cardShape}:${size}:${cardKey(entry)}`}
            data-shape={rows ? cardShape : undefined} data-center-art={!rows && cardShape === 'square' && row?.has('poster') && !sharedFrame || undefined}
            data-first-row={i < columns || undefined} ref={i === 0 ? measureCatalogRow : undefined}>
            <CardButton actions={cardActions} entry={entry} shape={cardShape} search={search} mixedResults={sharedFrame} />
          </div>;
        })}
        {pages.initial && Array.from({ length: pages.entries.length ? 1 : shape === 'list' ? 8 : columns * 2 }, (_, i) =>
          <SkeletonCard key={'loading-' + i} shape={rows ? 'list' : shape} tab={activeGroup === 'persons' ? activeGroup : tab} />)}
      </BrowseCardLayout>
    </div>}
    {empty && (
      search && scope.selected.length && (groups.length || local) ? <EmptyState icon="search"
        title={t(term ? 'home:noResults' : 'catalog:searchPrompt')}
        hint={term ? t(term.length === 1 && pages.targets.some(row => row.model.search?.shortTermHint)
          ? 'catalog:shortTerm' : 'catalog:searchHint') : undefined}>
        {term && narrowed && <button className="secondary" onClick={resetFilters}>{t('catalog:reset')}</button>}
      </EmptyState>
      : search ? <EmptyState icon="layers" title={t(!scope.selected.length && scope.groups.length ? 'catalog:selectSources' : 'catalog:noSource')}>
        {!scope.selected.length && !!scope.groups.length && <button className="secondary" onClick={() => {
          sourceButton.current?.focus({ preventScroll: true });
          scope.selectAll();
        }}>{t('catalog:selectAll')}</button>}
      </EmptyState>
      : <CatalogEmptyState tab={tab} filtered={filtered} canEdit={views.some(({ slot }) =>
          tab === 'playlists' ? actions.lists?.available(slot.slotId) : tab === 'favorites' && isPersonalMediaSlot(slot))}>
        {filtered && <button className="secondary" onClick={resetFilters}>{t('catalog:reset')}</button>}
        {browseTab && <button className="secondary" onClick={() => {
          browseButton.current?.focus({ preventScroll: true });
          selectTab(browseTab);
        }}>{t('catalog:browseTab', { name: t(`catalog:${browseTab}` as const) })}</button>}
      </CatalogEmptyState>)}
    {!retryPrevious && notices}
    {pages.showMore && <LoadButton ref={next} label={t('home:more')}
      pending={pages.loadingMore} disabled={loading && !pages.loadingMore} load={() => request(pages.loadMore)} />}
    {popup === 'alphabet' && <AnchoredPopover trigger={indexControl} choiceGrid align="end" title={t('catalog:alphabet')} onClose={() => open(undefined)}>
      <div className="alphabet-grid">{letters}</div>
    </AnchoredPopover>}
    {popup === 'view' && <AnchoredPopover className="catalog-view-popover" width={256} trigger={viewButton} align="end" title={t('catalog:view')} hideHeader onClose={() => open(undefined)}>
      <ChoiceMenu<SourceCardShape> label={t('catalog:view')} value={shape}
        choices={catalogShapes.map(value => ({ value, label: t(`catalog:${value}` as const) }))}
        onChange={value => { rememberAnchor(); change({ shape: value }); }} />
      <ChoiceMenu<number> label={t('catalog:size')} value={size}
        choices={catalogSizes.map((id, i) => ({ value: i - 1, label: t(`catalog:${id}` as const) }))}
        onChange={value => { rememberAnchor(); change({ size: value as -1 | 0 | 1 }); }} />
    </AnchoredPopover>}
    {popup === 'filters' && canFilter && <FilterPanel values={filterDraft} change={editFilters} facets={pages.facets}
      film={film || catalogResultTab(tab, filterDraft) === 'episodes'} playbackFilter={playbackFilter}
      video={catalogVideoChoices(pages.filterTargets, t, tab)}
      metadata={catalogMetadataChoices(pages.filterTargets, t)}
      duplicates={pages.canFilterDuplicates}
      lyrics={catalogLyricChoices(pages.targets, t)}
      hdr={pages.filterTargets.every(item => item.view?.canFilterHdr)}
      group={tab === 'movies' && views.every(item => item.view.collectionGrouping === 'optional')}
      close={() => open(undefined)} apply={next => { filter(next); open(undefined); }} />}
  </section>;
}

function FilterPanel({ values, change, facets, film, playbackFilter, group, hdr, video, lyrics, duplicates, metadata, close, apply }: {
  duplicates: boolean;
  metadata: ReturnType<typeof catalogMetadataChoices>;
  values: Filters; change(next: Filters): void; film: boolean; playbackFilter: boolean; group: boolean; hdr: boolean;
  lyrics: ReturnType<typeof catalogLyricChoices>;
  video: ReturnType<typeof catalogVideoChoices>;
  facets: ReturnType<typeof useCatalogPages>['facets'];
  close(): void; apply(filters: Filters): void }) {
  const t = useMessages();
  const submit = useRef<HTMLButtonElement>(null);
  const hasFilters = Object.values(values).some(value => value !== undefined);
  return <Modal title={t('catalog:filter')} navigation={{ icon: 'back' }} className="catalog-filter-modal" onCancel={close} dismissOnBackdrop>
    <form className="catalog-filter-form" onSubmit={event => {
      event.preventDefault();
      apply(values);
    }}>
      <div className="catalog-filter-fields">
        {!!video.levels.length && <ChoiceMenu<string> label={t('catalog:seriesDisplay')} choices={video.levels}
          value={catalogResultTab('series', values)} onChange={next => change(video.filterLevel(values, next))} />}
        {playbackFilter && <ChoiceMenu<string> label={t('catalog:state')} value={values.resumable ? 'progress' : values.played === undefined ? 'all' : values.played ? 'played' : 'unplayed'}
          choices={(['all', 'played', 'unplayed', 'progress'] as const).map(value => ({ value, label: t(`catalog:${value}` as const) }))}
          onChange={value => change({ ...values, played: value === 'all' || value === 'progress' ? undefined : value === 'played',
            resumable: value === 'progress' || undefined })} />}
        <SettingSwitch label={t('catalog:favorites')} checked={!!values.favorite} onChange={value => change({ ...values, favorite: value || undefined })} />
        {duplicates && <SettingSwitch label={t('catalog:duplicates')} checked={!!values.duplicates}
          onChange={value => change({ ...values, duplicates: value || undefined, groupCollections: undefined })} />}
        {!!video.statuses.length && (video.multipleStatuses
          ? <MultiChoiceMenu<string> label={t('catalog:seriesStatus')} placeholder={t('catalog:any')}
            choices={video.statuses} value={values.seriesStatuses ?? []} onChange={next => change(video.filterStatuses(values, next))} />
          : <ChoiceMenu<string> label={t('catalog:seriesStatus')} choices={video.singleStatus} value={values.seriesStatuses?.[0] ?? 'any'}
            onChange={next => change(video.filterStatuses(values, [next]))} />)}
        {!!video.episodes.length && <MultiChoiceMenu<string> label={t('catalog:showEpisodes')} placeholder={t('catalog:any')}
          choices={video.episodes} value={values.episodeFilters ?? []} onChange={next => change(video.filterEpisodes(values, next))} />}
        {facets.loading && !facets.failed.length && <span role="status">{t('library:loading')}</span>}
        {!!facets.failed.length && <RetryNotice message={t('library:sourceUnavailable', { names: facets.failed.join(', ') })}
          pending={facets.loading} retry={facets.retry} />}
        {facets.menus.map(({ name, title, choices }) => <MultiChoiceMenu<string> key={name}
          label={t(title)} placeholder={t('catalog:any')} choices={choices} value={values[name] ?? []}
          searchKeywords={choices.length >= 10 ? row => row.value : undefined}
          onChange={next => change({ ...values, [name]: next.length ? next : undefined })} />)}
        {film && <>
          {!!video.resolutions.length && <ChoiceMenu<string> label={t('catalog:resolution')} choices={video.resolutions}
            value={values.resolution ?? 'any'} onChange={next => change({ ...values, resolution: video.resolution(next) })} />}
          {!!video.features.length && <MultiChoiceMenu<string> label={t('catalog:featureList')} placeholder={t('catalog:any')}
            choices={video.features} value={values.videoFeatures ?? []}
            onChange={next => change({ ...values, videoFeatures: video.selected(next) })} />}
          {hdr && <SettingSwitch label={t('catalog:hdr')} checked={!!values.hdr} onChange={value => change({ ...values, hdr: value || undefined })} />}
        </>}
        {lyrics && <ChoiceMenu<string> label={t('library:lyrics')} choices={lyrics}
          value={lyrics.find(choice => choice.present === values.lyrics)?.value}
          onChange={next => change({ ...values, lyrics: lyrics.find(choice => choice.value === next)?.present })} />}
        {metadata.conditions.map(({ key, label }) => <MultiChoiceMenu<string> key={key} label={label} placeholder={t('catalog:any')}
          choices={metadata.fields} value={values[key] ?? []} onChange={next => change(metadata.change(values, key, next))} />)}
        {!!metadata.locks.length && <ChoiceMenu<string> label={t('catalog:metadataLock')} choices={metadata.locks}
          value={metadata.locks.find(choice => choice.locked === values.metadataLocked)?.value}
          onChange={next => change(metadata.lock(values, next))} />}
        {group && metadata.canGroup(values) && <ChoiceMenu<string> label={t('catalog:group')} value={values.groupCollections === undefined ? 'auto' : values.groupCollections ? 'on' : 'off'}
          choices={(['auto', 'on', 'off'] as const).map(value => ({ value, label: t(value === 'auto' ? 'common:automatic' : `common:${value}` as const) }))}
          onChange={value => change({ ...values, groupCollections: value === 'auto' ? undefined : value === 'on' })} />}
      </div>
      <footer className="catalog-filter-footer">
        <button type="button" className="secondary" disabled={!hasFilters} onClick={() => {
          change({}); submit.current?.focus({ preventScroll: true });
        }}
          aria-label={t('catalog:reset')} title={t('catalog:reset')}>{t('catalog:clear')}</button>
        <button type="button" className="secondary" onClick={close}>{t('common:cancel')}</button>
        <button type="submit" ref={submit} className="primary">{t('common:apply')}</button>
      </footer>
    </form>
  </Modal>;
}
