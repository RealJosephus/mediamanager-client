import { backStack, useBackAction } from '@mediamanager/app-state/back-stack';
import { RetainedPage } from './retained-page';
import { homePhotos } from '@mediamanager/app-state/photos';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { cardKey, catalogPageSize, homeSectionTitle, homeSlots, mediaCategories, useSearchLibrary, type CatalogCard, type CatalogView, type LibraryHome, type ReadyHomeRow } from '@mediamanager/app-state/home';
import { moved } from '@mediamanager/app-state/home-editor';
import { usePreference } from '@mediamanager/app-state/preferences';
import { tileColumns, breakpoints, type IconName } from '@mediamanager/design-tokens';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceHomeView, SourceLibraryKind, SourceLibrarySort, SourceLibraryTab } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { CardButton, artwork, shapeOf, type CatalogActions } from './catalog-card';
import { selectLibraryQuery } from './library-search';
import { CatalogRail, moveAlongRow } from './catalog-rail';
import { CatalogScreen, CatalogSheet, catalogTarget, type CatalogRoute } from './library-catalog';
import { folderPath, type CategoryRoute } from '@mediamanager/app-state/catalog';
import { HomeSettings, type HomeSettingsPanel } from './home-settings';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import { AnchoredPopover, ChoiceMenu, moveMenuFocus } from './selection-controls';
import type { ConnectionSlot } from './library-source';
import { AppSettingsButton, BrandScopeCapsule, useShellActions, type ScopeCapsuleProps } from './shell-bar';
import { useWindowCaption } from './window-caption';
import './library-home.css';

export type HomeFeedTarget = 'resume' | 'nextUp' | 'movies' | 'shows' | 'music' | 'books' | 'photos';

type Props = Omit<CatalogActions, 'refresh' | 'sourceName'> & {
  home: LibraryHome; active: boolean; covered: boolean; tools: ReactNode; roomStatus?: ReactNode; profile: string; count: number;
  capsule?: ScopeCapsuleProps; children?: ReactNode; discoveryNavigation?: ReactNode; detailOpen?: boolean;
  subpage?: 'music' | 'photos' | 'live' | 'downloads';
  canOpenFeeds?: Partial<Record<HomeFeedTarget, boolean>>;
  onOpenFeed?(feed: HomeFeedTarget): void;
  files?(): void; live?(): void; onHome(): void; retry(): void; sources(): void;
  manage(id: string): void; reconnect(slot: ConnectionSlot): void;
};

export function HomeSkeleton({ structure = [] }: { structure?: readonly SourceHomeView[] }) {
  const layouts: readonly SourceHomeView[] = structure.length ? structure : ['tiles', 'landscape-cards', 'square-cards'];
  return <div aria-hidden="true" className="home-skeleton">{layouts.map((view, i) => <div key={i} className="home-row">
    <div className="skeleton-title" />
    <SkeletonRow view={view} />
  </div>)}</div>;
}

export function SkeletonRow({ view }: { view: SourceHomeView }) {
  return <div aria-hidden="true" className="home-strip" data-shape={shapeOf(view)} data-view={view}>
    {Array.from({ length: 10 }, (_, i) => <div key={i} className="media-card skeleton-card"><div className="card-art" /></div>)}
  </div>;
}

function Spotlight({ items, actions, preview }: { items: CatalogCard[]; actions: CatalogActions; preview?: CatalogCard }) {
  const t = useMessages(), [index, setIndex] = useState(0);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const entry = preview ?? items[index] ?? items[0]!;
  const { card } = entry;
  function step(by: number) { setIndex(value => (value + by + items.length) % items.length); }
  const background = card.backdropUrl ?? artwork(card, 'landscape');
  return <section className="home-spotlight" onPointerDown={event => {
    if (event.isPrimary && event.pointerType !== 'mouse') drag.current = { x: event.clientX, y: event.clientY };
  }} onPointerCancel={() => { drag.current = null; }} onPointerUp={event => {
    const start = drag.current;
    drag.current = null;
    if (!start || !event.isPrimary) return;
    const dx = event.clientX - start.x, dy = event.clientY - start.y;
    if (Math.abs(dx) >= 40 && Math.abs(dx) > Math.abs(dy) * 1.5) step((dx < 0) !== (document.dir === 'rtl') ? 1 : -1);
  }}>
    {background && <MediaImage variant="backdrop" className="spotlight-art" src={background} />}
    <div className="spotlight-content">
      <h2 dir="auto">{card.title}</h2>
      {card.overview && <p dir="auto">{card.overview}</p>}
      <div className="library-nav">
        {card.playable && <button className="primary" disabled={actions.busy}
          onClick={event => actions.openCard(entry, 'play', event.currentTarget)}><Icon name="play" />{t('common:play')}</button>}
        <button className="secondary" disabled={actions.busy}
          onClick={event => actions.openCard(entry, 'open', event.currentTarget)}>{t('home:details')}</button>
        {items.length > 1 && <>
          <button aria-label={t('home:previous')} onClick={() => step(-1)}><Icon name="back" /></button>
          <button aria-label={t('home:next')} onClick={() => step(1)}><Icon name="forward" /></button>
        </>}
      </div>
    </div>
  </section>;
}

const categoryIcon: Record<SourceLibraryKind, IconName> = {
  movies: 'film', series: 'tv', music: 'music', books: 'book-open', audiobooks: 'volume', photos: 'photo',
  'home-videos': 'film', 'music-videos': 'music', collections: 'layers', playlists: 'list-tree', 'live-tv': 'tv',
  folders: 'folder', mixed: 'library',
};
type BrowseCategory = (route: CategoryRoute) => void;

export function HomeHeading({ title, edit, onOpen, children, busy }: { title: string; edit?: () => void; onOpen?: () => void; children?: ReactNode; busy?: boolean }) {
  const t = useMessages(), Heading = edit ? 'h1' : 'h2';
  const clickable = !!onOpen && !edit;
  return <header className={edit ? 'home-title' : clickable ? 'home-row-head' : undefined}>
    <Heading dir="auto" title={title}>
      {clickable ? <button type="button" role="link" className="home-row-title" disabled={busy} onClick={onOpen}>{title}</button> : title}
    </Heading>
    {children}
    {clickable && <button type="button" className="home-row-all" disabled={busy}
      aria-label={t('library:viewAllCredits') + ' · ' + title} onClick={onOpen}>
      <span>{t('library:viewAllCredits')}</span><Icon name="chevron-right" size={15} />
    </button>}
    {edit && <button type="button" className="home-customize" onClick={edit} aria-haspopup="dialog">{t('home:customize')}</button>}
  </header>;
}

function HomeStrip({ row, actions, home, browse, openRow, edit }: {
  row: ReadyHomeRow; actions: CatalogActions; home: LibraryHome; browse: BrowseCategory; openRow?: () => void; edit?: () => void;
}) {
  const t = useMessages(), { section, entries } = row;
  const [picked, select] = useState('');
  const [shown, showMore] = useState(catalogPageSize);
  const title = homeSectionTitle(section, t);
  if (section.kind === 'downloads') return actions.download && <button className="secondary" onClick={actions.download}>{title}</button>;
  if (section.kind === 'information') return <section className="home-row"><h2 dir="auto">{title}</h2><p dir="auto">{section.text}</p></section>;
  if (row.pending.length && !entries.length && !row.failed.length) return <section className="home-row home-skeleton">
    <HomeHeading title={title} edit={edit} />
    <SkeletonRow view={section.viewType} />
  </section>;
  const grouped = section.kind === 'libraries' && actions.merged && homeSlots(home.scope).length > 1;
  const sources = grouped ? home.accounts.filter(({ slot }) => entries.some(entry => entry.slot.slotId === slot.slotId)) : [];
  const selected = sources.find(({ slot }) => slot.slotId === picked);
  const buffered = section.releaseCategory && actions.merged && entries.length > shown;
  const visible = selected ? entries.filter(entry => entry.slot.slotId === picked) : buffered ? entries.slice(0, shown) : entries;
  const categories = grouped && !selected ? mediaCategories(visible, home.views) : undefined;
  const libraryArt = !categories && section.kind === 'libraries' && section.viewType === 'tiles' &&
    visible.some(({ card }) => artwork(card, 'landscape'));
  const tiles = !!categories || !libraryArt && (section.viewType === 'tiles' || section.viewType === 'buttons');
  const shape = shapeOf(section.viewType);
  const cards = categories ? [...categories.keys()].map(kind =>
    <button key={kind} className="card-link mm-tile category-tile" data-item-key={kind}
      disabled={actions.busy} aria-haspopup="dialog" onClick={() => browse({ type: 'category', kind })}>
      <span className="tile-icon-box"><Icon name={categoryIcon[kind]} size={18} /></span>
      <span className="card-caption"><bdi>{t(`catalog:${kind}` as const)}</bdi></span>
      <span className="tile-chevron"><Icon name="chevron-right" size={16} /></span>
    </button>) : visible.map(entry => <CardButton key={cardKey(entry)} entry={entry}
      actions={selected ? { ...actions, merged: false } : actions} compact={tiles} shape={shape}
      resume={section.kind === 'resume-video'} />);
  if (buffered || row.more.length) cards.push(<button key="more" className="load-card" onClick={() => {
    if (section.releaseCategory && actions.merged) showMore(count => count + catalogPageSize);
    if (!buffered) row.more.forEach(home.request);
  }}>
    <Icon name="plus" />{t('home:more')}</button>);
  const columns = tiles && [0, breakpoints.medium, breakpoints.expanded].map(width => tileColumns(cards.length, width));
  return <section className="home-row" data-row-key={section.id} data-library-art={libraryArt || undefined} data-shelf={section.releaseCategory}>
    {section.viewType === 'spotlight' && entries.length ? <Spotlight items={entries} actions={actions} /> : <>
      <HomeHeading title={title} edit={edit} onOpen={section.kind !== 'libraries' ? openRow : undefined}>
        {sources.length > 1 && <ChoiceMenu<string> className="media-scope" label={t('library:sources')} hideLabel
          value={selected?.slot.slotId ?? ''} onChange={select}
          choices={[{ value: '', label: t('catalog:allLibraries') }, ...sources.map(({ slot }) => ({
            value: slot.slotId, label: home.sourceName(slot), badge: home.sourceName(slot, 'badge'),
            triggerLabel: home.sourceName(slot, 'badge') + ' · ' + home.sourceName(slot, 'compact'),
          }))]} />}
      </HomeHeading>
      {columns ? <div className="library-tiles">{cards.map((card, i) => <div key={card.key}
        style={{ '--compact-cols': columns[0]![i], '--medium-cols': columns[1]![i], '--large-cols': columns[2]![i] } as CSSProperties}>{card}</div>)}</div>
        : section.direction === 'vertical' || shape === 'list' ? <div className="home-strip" data-direction="vertical" data-shape={shape}
          data-view={section.viewType}>{cards}</div> : <CatalogRail key={JSON.stringify([row.sources[0]?.order, row.sources[0]?.descending])}
            shape={shape} count={cards.length}>{cards}</CatalogRail>}
    </>}
    {row.failed.map(item => <div className="catalog-notice" key={item.key}>
      <span>{t('library:sourceUnavailable', { names: home.sourceName(item.slot) })}</span>
      <button className="secondary" onClick={() => home.request(item)}>{t('common:retry')}</button>
    </div>)}
  </section>;
}

function HomeContent({ home, actions, hero, edit, open, manage, browse, resolveRowAction }: { home: LibraryHome; actions: CatalogActions; browse: BrowseCategory;
  hero: boolean; edit(): void; open(): void; manage(id: string): void; resolveRowAction(row: ReadyHomeRow): (() => void) | undefined }) {
  const { template, rows } = home, t = useMessages();
  const [preview, setPreview] = useState<CatalogCard>();
  const timer = useRef<number>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (!template) return home.pending.length ? <HomeSkeleton structure={home.structure} /> : null;
  const first = rows[0], explicit = first?.section.viewType === 'spotlight' && first.entries.length ? first : undefined;
  const candidates = explicit?.entries ?? (hero ? rows.flatMap(row => row.entries).filter(entry =>
    ['movie', 'series', 'episode', 'video'].includes(entry.card.kind) && !entry.card.spoilerHidden && !!artwork(entry.card, 'landscape')) : []);
  const items = [...new Map(candidates.map(entry => [cardKey(entry), entry])).values()];
  const withPreview = { ...actions, preview(entry?: CatalogCard) {
    clearTimeout(timer.current);
    if (!entry || !home.accounts.find(a => a.slot.slotId === entry.slot.slotId)?.model.settings.enableFocusPreviews ||
        entry.card.spoilerHidden || !artwork(entry.card, 'landscape')) { setPreview(undefined); return; }
    timer.current = window.setTimeout(() => setPreview(entry), 350);
  } };
  const visible = rows.filter(row => row !== explicit && (row.section.kind !== 'downloads' || actions.download));
  const lead = visible[0]?.section.kind === 'libraries' && visible[0].section.viewType !== 'spotlight' ? visible[0] : undefined;
  return <>
    {items.length > 0 && <Spotlight items={items} actions={actions} preview={preview} />}
    {!lead && <HomeHeading title={t('home:home')} edit={edit} />}
    {!explicit && !visible.length && !home.pending.length && <div className="catalog-empty">
      <p>{t(template.model.home.allDisabled ? 'home:disabled' : home.views.length ? 'home:unscanned' : 'home:noViews')}</p>
      <button className="secondary" onClick={open}>{t('home:openLibrary')}</button>
      {template.model.administrator && template.slot.capabilities.includes('declarativeAdmin') &&
        <button className="secondary" onClick={() => manage(template.slot.slotId)}>{t('home:manage')}</button>}
    </div>}
    {visible.map(row => <HomeStrip key={row.sources[0]!.key} row={row} actions={withPreview}
      home={home} browse={browse} openRow={resolveRowAction(row)} edit={row === lead ? edit : undefined} />)}
  </>;
}

// A small desktop window still has a draggable title bar. Measure the real
// labels, source picker and actions before moving any navigation to the bottom.
function useTitleNavigation() {
  const ref = useRef<HTMLElement>(null);
  const desktop = useWindowCaption();
  useLayoutEffect(() => {
    const header = ref.current;
    const nav = header?.querySelector('nav');
    if (!desktop || !header || !nav) return;
    const reset = () => {
      delete header.dataset.inlineNav;
      for (const button of nav.querySelectorAll('button[data-compact-label]')) {
        button.removeAttribute('title');
        button.removeAttribute('data-compact-label');
      }
    };
    const update = () => {
      reset();
      if (window.innerWidth < 640 || !header.clientWidth) return;
      const buttons = [...nav.querySelectorAll('button')];
      for (const mode of ['labels', 'icons']) {
        header.dataset.inlineNav = mode;
        const first = buttons[0]?.getBoundingClientRect(), last = buttons.at(-1)?.getBoundingClientRect();
        if (!first || !last) return;
        const width = Math.max(first.right, last.right) - Math.min(first.left, last.left);
        if (width + 36 > nav.clientWidth) continue;
        if (mode === 'icons') for (const button of buttons) {
          if (button.title) continue;
          button.title = button.textContent ?? '';
          button.dataset.compactLabel = '';
        }
        return;
      }
      reset();
    };
    const sizes = new ResizeObserver(update);
    sizes.observe(header);
    for (const child of header.children) if (child !== nav) sizes.observe(child);
    const labels = new MutationObserver(update);
    labels.observe(nav, { subtree: true, childList: true, characterData: true });
    update();
    return () => {
      sizes.disconnect();
      labels.disconnect();
      reset();
    };
  }, [desktop]);
  return ref;
}

export function LibraryHomeScreen(props: Props) {
  const header = useTitleNavigation();
  const { home, active, merged, files, tools, live, source, sources } = props;
  const t = useMessages();
  const [drawer, showDrawer] = useState(false);
  const [settings, edit] = useState<{ slotId?: string; panel?: HomeSettingsPanel }>();
  const [photo, viewPhoto] = useState<{ entry: CatalogCard; row: Element | null }>();
  // Keep the forward pages in memory only for the current access scope. Browser
  // history never receives a route, a search term or a connection identifier.
  const [trail, updateTrail] = useState<{ pages: CatalogRoute[]; index: number; scope: string }>(
    () => ({ pages: [], index: 0, scope: home.key }));
  const path = trail.pages.slice(0, trail.index);
  const pages = trail.scope === home.key ? trail.pages : path;
  const setPath = (next: CatalogRoute[] | ((previous: CatalogRoute[]) => CatalogRoute[])) => updateTrail(previous => {
    const pages = typeof next === 'function' ? next(previous.pages.slice(0, previous.index)) : next;
    return { pages, index: pages.length, scope: home.key };
  });
  const searchIndex = pages.findIndex(route => route.type === 'search');
  const catalog = useSearchLibrary(home, source.home, searchIndex >= 0);
  const shell = useShellActions();
  const searchable = home.scope.slots.some(slot => slot.enabled && slot.playable && slot.capabilities.includes('search')) ||
    !!props.localItems || shell.workspaces?.some(item => item.enabled && item.manifest.mediaLinks?.length);
  const foreground = active && !props.covered;
  const sheet = pages[0]?.type === 'category';
  const browsing = sheet && foreground && path.length > 0;
  const pop = () => updateTrail(previous => ({ ...previous, index: Math.max(0, previous.index - 1) }));
  useBackAction('library', active && !sheet ? pop : undefined, path.length);
  useEffect(() => {
    if (trail.scope !== home.key || !foreground && pages.length > path.length) setPath(current => current);
  }, [home.key, foreground, trail.scope, trail.index, trail.pages]);
  const [wide, setWide] = useState(() => innerWidth >= 1280);
  const pin = usePreference(source, 'drawer_pinned', 'false'), hero = usePreference(source, 'hero_enabled', 'false');
  const canBrowse = home.accounts.length + home.pending.length + home.failed.length > 0;
  const docked = canBrowse && wide && pin.value === 'true' && !props.capsule?.inStartHub;
  const root = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const searchRequested = useRef(false);
  const searching = foreground && path.at(-1)?.type === 'search';
  function focusQuery() {
    selectLibraryQuery(root.current?.parentElement?.querySelector<HTMLInputElement>('.catalog-search input:not([hidden] *)'));
  }
  useLayoutEffect(() => {
    if (searching && searchRequested.current) {
      searchRequested.current = false;
      focusQuery();
    }
  }, [searching]);
  const search = () => {
    if (searching) { focusQuery(); return; }
    searchRequested.current = true;
    props.onHome();
    setPath(previous => {
      if (!foreground || sheet) return [{ type: 'search' }];
      const existing = previous.findIndex(route => route.type === 'search');
      return existing < 0 ? [...previous, { type: 'search' }] : previous.slice(0, existing + 1);
    });
    showDrawer(false);
  };
  useEffect(() => {
    const media = matchMedia('(min-width: 1280px)');
    const change = () => setWide(media.matches);
    const sentinel = root.current!;
    const observer = new IntersectionObserver(([entry]) => setScrolled(!!entry && entry.boundingClientRect.top < 0));
    observer.observe(sentinel);
    media.addEventListener('change', change);
    return () => { observer.disconnect(); media.removeEventListener('change', change); };
  }, []);
  useEffect(() => {
    const key = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || props.covered || document.querySelector('dialog[open]') ||
          root.current?.closest('[hidden]') || (event.target as Element)?.closest?.('input,textarea,[contenteditable=true]')) return;
      if (foreground && event.altKey && !event.shiftKey && !event.ctrlKey && !event.metaKey && event.key === 'ArrowRight' &&
          pages.length > path.length && (!backStack.top || backStack.top.layer === 'library')) {
        event.preventDefault();
        if (!event.repeat) updateTrail(previous => previous.scope === home.key && previous.index < previous.pages.length
          ? { ...previous, index: previous.index + 1 } : previous);
        return;
      }
      if (!event.altKey && !event.shiftKey && (event.key === '/' && !event.ctrlKey && !event.metaKey || (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')) {
        const field = root.current?.parentElement?.querySelector<HTMLInputElement>('.discovery-view input[type=search]:not([hidden] *)');
        if (field) { event.preventDefault(); selectLibraryQuery(field); }
        else if (searchable) { event.preventDefault(); search(); }
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const push = (route: CatalogRoute) => { props.onHome(); setPath(previous => [...previous, route]); showDrawer(false); };
  function browse(route: CategoryRoute) {
    showDrawer(false);
    if (route.kind === 'live-tv' && live) { live(); return; }
    props.onHome();
    setPath([route]);
  }
  function openView(view: CatalogView, options?: { tab?: SourceLibraryTab; sort?: SourceLibrarySort }) {
    if (view.view.kind === 'live-tv' && live && !options?.tab && !options?.sort) { showDrawer(false); live(); return; }
    if (merged) {
      browse({ type: 'category', kind: view.view.kind, slotId: view.slot.slotId, viewId: view.view.id,
        ...(options?.tab && { tab: options.tab }), ...(options?.sort && { sort: options.sort }) });
      return;
    }
    push({ type: 'library', viewId: view.view.id, slotId: view.slot.slotId,
      ...(options?.tab && { tab: options.tab }), ...(options?.sort && { sort: options.sort }) });
  }
  function resolveRowAction(row: ReadyHomeRow): (() => void) | undefined {
    const { section, sources: rowSources } = row;
    if (section.kind === 'libraries' || section.kind === 'information' || section.kind === 'downloads') return undefined;
    if (section.kind === 'on-now' || section.kind === 'active-recordings') return live;
    if (section.kind === 'resume-video') return props.canOpenFeeds?.resume && props.onOpenFeed ? () => props.onOpenFeed!('resume') : undefined;
    if (section.kind === 'next-up') return props.canOpenFeeds?.nextUp && props.onOpenFeed ? () => props.onOpenFeed!('nextUp') : undefined;
    if (section.kind === 'resume-audio') {
      if (props.canOpenFeeds?.music && props.onOpenFeed) return () => props.onOpenFeed!('music');
      const audioView = home.views.find(v => (v.view.kind === 'music' || v.view.kind === 'audiobooks') && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      return audioView ? () => openView(audioView) : undefined;
    }
    if (section.kind === 'resume-book') {
      if (props.canOpenFeeds?.books && props.onOpenFeed) return () => props.onOpenFeed!('books');
      const bookView = home.views.find(v => v.view.kind === 'books' && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      return bookView ? () => openView(bookView) : undefined;
    }
    if (section.kind === 'playlists') {
      const firstSlot = rowSources[0]?.slot.slotId;
      if (!merged && firstSlot && props.lists && 'push' in props.lists && typeof (props.lists as { push?: unknown }).push === 'function' && props.lists.available(firstSlot)) {
        return () => (props.lists as unknown as { push(route: { slot: string }): void }).push({ slot: firstSlot });
      }
      const matches = home.views.filter(v => v.view.kind === 'playlists' && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      if (matches.length === 1) return () => openView(matches[0]!);
      if (matches.length > 1) return () => browse({ type: 'category', kind: 'playlists' });
      return undefined;
    }
    if (section.kind === 'collections') {
      const matches = home.views.filter(v => v.view.kind === 'collections' && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      if (matches.length === 1) return () => openView(matches[0]!);
      if (matches.length > 1) return () => browse({ type: 'category', kind: 'collections' });
      const movieViews = home.views.filter(v => v.view.kind === 'movies' && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      if (movieViews.length === 1) return () => openView(movieViews[0]!, { tab: 'collections' });
      if (merged && movieViews.length > 1) return () => browse({ type: 'category', kind: 'movies', tab: 'collections' });
      return undefined;
    }
    const matchedViews = rowSources.flatMap(s => s.section.libraryId
      ? home.views.filter(v => v.slot.slotId === s.slot.slotId && v.view.id === s.section.libraryId)
      : []);
    if (matchedViews.length === 1) return () => openView(matchedViews[0]!);
    if (matchedViews.length > 1) {
      const kinds = [...new Set(matchedViews.map(v => v.view.kind))];
      const kind = kinds.length === 1 ? kinds[0]! : section.releaseCategory;
      if (kind) return () => browse({ type: 'category', kind });
      return () => openView(matchedViews[0]!);
    }
    if (section.releaseCategory) {
      if (merged) return () => browse({ type: 'category', kind: section.releaseCategory! });
      const byKind = home.views.filter(v => v.view.kind === section.releaseCategory && rowSources.some(s => s.slot.slotId === v.slot.slotId));
      if (byKind.length === 1) return () => openView(byKind[0]!);
      const feed = section.releaseCategory === 'series' ? 'shows' : 'movies';
      if (props.canOpenFeeds?.[feed] && props.onOpenFeed) return () => props.onOpenFeed!(feed);
    }
    return undefined;
  }
  const actions: CatalogActions = { ...props, sourceName: home.sourceName, refresh: home.refreshCards,
    showSourceBadges: home.sourceBadges.loaded && home.sourceBadges.value === 'true',
    libraryMenu(entry) {
      if (entry.card.kind !== 'library') return;
      const account = home.accounts.find(a => a.slot.slotId === entry.slot.slotId);
      const views = account?.model.library.views ?? [];
      const index = views.findIndex(v => v.id === entry.card.id);
      const view = views[index];
      if (!account || !view) return;
      const match: CatalogView = { ...account, view };
      return {
        view,
        index,
        count: views.length,
        sourceLabel: merged && home.accounts.length > 1 ? home.sourceName(account.slot) : undefined,
        open: options => openView(match, options),
        async move(to) {
          const updated = await source.home.updatePresentation(account.slot.slotId, account.model.revision, {
            orderedViews: moved(views, index, to).map(v => v.id),
          });
          home.replace(account.slot.slotId, updated);
        },
        async toggleExcludeFromHome() {
          const updated = await source.home.updatePresentation(account.slot.slotId, account.model.revision, {
            excludedViews: views.filter(v => v.id === view.id ? !v.excludeFromHome : v.excludeFromHome).map(v => v.id),
          });
          home.replace(account.slot.slotId, updated);
        },
        ...(view.canScan && {
          scan: () => source.home.refreshItem(account.slot.slotId, account.model.revision, view.id, { mode: 'scan' }),
        }),
        ...(view.canRefresh && {
          refresh: options => source.home.refreshItem(account.slot.slotId, account.model.revision, view.id, options),
        }),
        customize: () => edit({ slotId: account.slot.slotId, panel: 'libraries' }),
      };
    },
    openCard(entry, action, trigger) {
    if (entry.card.kind === 'photo') { viewPhoto({ entry, row: trigger.closest('.home-strip, .home-body') }); return; }
    if (entry.card.kind === 'library') {
      const match = catalog.views.find(v => v.slot.slotId === entry.slot.slotId && v.view.id === entry.card.id);
      if (match) openView(match);
      return;
    }
    const route = catalogTarget(entry, catalog.views, path.at(-1));
    if (route) { push(route); return; }
    props.openCard(entry, action, trigger);
  } };
  const libraryTrigger = useRef<HTMLButtonElement>(null);
  const sidebar = useRef<HTMLElement>(null);
  const focusAfterPin = useRef(false);
  function focusLibrary() {
    const body = sidebar.current?.querySelector('.library-drawer');
    const destination = body?.querySelector<HTMLElement>('[aria-current=page]') ??
      body?.querySelector<HTMLElement>('button:enabled, summary');
    const group = destination?.closest('details');
    if (group) group.open = true;
    destination?.focus({ preventScroll: true });
    destination?.scrollIntoView({ block: 'nearest' });
  }
  useLayoutEffect(() => {
    if (focusAfterPin.current && docked) focusLibrary();
    focusAfterPin.current = false;
    if (docked) showDrawer(false);
  }, [docked]);
  const libraryButton = () => {
    if (docked) focusLibrary();
    else showDrawer(true);
  };
  const current = active ? path.at(-1) : undefined;
  const shelf = (item: CatalogView) => {
    const selected = current && current.type !== 'search' && current.viewId === item.view.id && current.slotId === item.slot.slotId;
    return <button key={item.view.id} aria-current={selected ? 'page' : undefined} onClick={() => {
      if (selected && (current.type === 'category' || !current.parentId && !current.filters)) showDrawer(false);
      else openView(item);
    }}><Icon name="library" size={17} /><bdi>{item.view.name}</bdi></button>;
  };
  const drawerTitle = t('library:library');
  const pinLabel = t(docked ? 'home:unpin' : 'home:pinned');
  const pinAction = wide && !props.capsule?.inStartHub && <button type="button" className="drawer-pin"
    title={pinLabel} aria-label={pinLabel} onClick={() => {
      focusAfterPin.current = !docked;
      if (docked) libraryTrigger.current?.focus({ preventScroll: true });
      pin.update(docked ? 'false' : 'true');
      showDrawer(false);
    }}><Icon name="pin" size={18} /></button>;
  const drawerBody = <div className="library-drawer">
    {merged ? <>
      {[...new Set(home.views.map(item => item.view.kind))].map(kind =>
        <button key={kind} onClick={() => browse({ type: 'category', kind })}
          aria-current={current?.type === 'category' && !current.viewId && current.kind === kind ? 'page' : undefined}>
          <Icon name="layers" size={17} />{t(`catalog:${kind}` as const)}</button>)}
      {home.accounts.map(({ slot }) => <details key={slot.slotId}
        open={current?.type === 'category' && !!current.viewId && current.slotId === slot.slotId}>
        <summary><bdi dir="ltr" className="source-number">{home.sourceName(slot, 'badge')}</bdi>{' '}<bdi>{home.sourceName(slot)}</bdi></summary>
        {home.views.filter(item => item.slot.slotId === slot.slotId).map(shelf)}</details>)}
    </> : home.views.map(shelf)}
    <div onClick={event => { if ((event.target as Element).closest('button')) showDrawer(false); }}>{tools}</div>
  </div>;
  return <div className="home-shell" data-pinned={docked || undefined} data-scrolled={scrolled || undefined}>
    {photo && <PhotoLightbox first={cardKey(photo.entry)} feed={homePhotos(source.home, home, photo.entry)} close={(key, index) => {
      restoreThumbnail(photo.row, key, index); viewPhoto(undefined);
    }} />}
    <div ref={root} className="home-sentinel" />
    <header className="home-bar mm-topbar" ref={header}>
      {props.capsule ? <BrandScopeCapsule {...props.capsule} /> : <BrandScopeCapsule
        scopeLabel={merged ? t('library:allSources') : props.profile}
        onStartHub={() => { props.onHome(); setPath([]); }}
        onLocalMedia={files}
      />}
      <nav aria-label={t('home:navigation')} onKeyDown={moveAlongRow}>
        {props.discoveryNavigation ?? (canBrowse && <>
          <button aria-current={active && !props.capsule?.inStartHub && !path.length ? 'page' : undefined} onClick={() => { props.onHome(); setPath([]); }}>
            <Icon name="home" size={18} />{t('home:home')}</button>
          <button aria-current={!props.capsule?.inStartHub && props.subpage !== 'live' && props.subpage !== 'downloads'
            && (!active || path.length && path.at(-1)?.type !== 'search') ? 'page' : undefined}
            ref={libraryTrigger} aria-haspopup={docked ? undefined : 'dialog'} aria-expanded={docked ? undefined : drawer}
            onClick={libraryButton}><Icon name="library" size={18} />{t('home:library')}</button>
        </>)}
        {searchable && <button title={t('catalog:query')} aria-current={active && !props.capsule?.inStartHub && path.at(-1)?.type === 'search' ? 'page' : undefined}
          onClick={search}><Icon name="search" size={18} />{t('library:search')}</button>}
        {live && <button aria-current={props.subpage === 'live' ? 'page' : undefined} onClick={live}><Icon name="tv" size={18} />{t('library:liveTv')}</button>}
        {files && <button onClick={files}><Icon name="folder" size={18} />{t('home:files')}</button>}
      </nav>
      <div className="mm-topbar-end">
        {props.roomStatus}
        {props.download && <button className="mm-pill-btn mm-pill-btn--icon" aria-current={props.subpage === 'downloads' ? 'page' : undefined} aria-label={t('library:downloads')} title={t('library:downloads')} onClick={props.download}><Icon name="download" size={17} /></button>}
        <AppSettingsButton count={props.count} open={sources} />
      </div>
    </header>
    {drawer && !docked && <AnchoredPopover title={drawerTitle} trigger={libraryTrigger} width={300} maxHeight={610} headerAction={pinAction}
      onClose={() => showDrawer(false)}>{drawerBody}</AnchoredPopover>}
    {docked && <aside ref={sidebar} aria-label={drawerTitle} onKeyDown={event => {
      if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
        event.preventDefault();
        libraryTrigger.current?.focus({ preventScroll: true });
      } else moveMenuFocus(event);
    }}>
      <header className="anchored-popover-head"><span>{drawerTitle}</span>{pinAction}</header>
      {drawerBody}
    </aside>}
    {props.children}
    {(pin.failed || hero.failed || home.orders.failed || home.orders.movies.failed || home.orders.series.failed) && <p role="alert">{t('common:preferenceError')}</p>}
    {!props.subpage && home.failed.map(slot => home.scope.locked?.includes(slot.slotId) ? <div role="status" key={slot.slotId} className="catalog-notice">
      <span><bdi>{[slot.serverName, slot.username].filter(Boolean).join(' · ')}</bdi> · {t('library:profileLocked')}</span>
      <button className="secondary" disabled={props.busy} onClick={() => props.reconnect(slot)}>{t('library:unlockProfile')}</button>
    </div> : <div role="status" key={slot.slotId} className="catalog-notice">
      <span>{slot.error === 'unauthorized' ? home.sourceName(slot) + ' · ' + t('library:expired') :
        t('library:sourceUnavailable', { names: home.sourceName(slot) })}</span>
      <button className="secondary" disabled={props.busy} onClick={props.retry}>{t('home:retry')}</button>
      <button className="secondary" disabled={props.busy} onClick={() => props.reconnect(slot)}>{t('home:reconnect')}</button>
    </div>)}
    <div className="home-body" hidden={!active}>
      <RetainedPage active={foreground && (!path.length || sheet)}>
        <HomeContent key={home.key} home={home} actions={actions} hero={hero.value === 'true'} edit={() => edit({})}
          open={libraryButton} manage={props.manage} browse={browse} resolveRowAction={resolveRowAction} />
      </RetainedPage>
      {sheet ? <CatalogSheet pages={pages} depth={path.length} visible={browsing} covered={!!props.detailOpen}
        home={home} actions={actions} back={pop} change={route => setPath([route])}
        visitFolder={next => setPath(previous => folderPath(previous, next))} />
        : pages.map((route, i) => <RetainedPage key={JSON.stringify([i, route])} active={foreground && i === path.length - 1}>
        <CatalogScreen route={route} home={searchIndex >= 0 && i >= searchIndex ? catalog : home}
          actions={actions} pinned={docked} foreground={foreground && !props.detailOpen && i === path.length - 1} back={pop}
          visitFolder={next => {
            if (foreground && i === path.length - 1) setPath(previous => previous.at(-1) === route ? folderPath(previous, next) : previous);
          }} />
      </RetainedPage>)}
      {settings && home.template && <HomeSettings hero={hero} home={home} source={source}
        initialSlotId={settings.slotId} initialPanel={settings.panel} close={() => edit(undefined)} />}
    </div>
  </div>;
}
