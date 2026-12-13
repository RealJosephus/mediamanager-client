import { useBackAction } from '@mediamanager/app-state/back-stack';
import { RetainedPage } from './retained-page';
import { homePhotos } from '@mediamanager/app-state/photos';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { cardKey, type CatalogCard, type CatalogView, type LibraryHome, type ReadyHomeRow } from '@mediamanager/app-state/home';
import { usePreference } from '@mediamanager/app-state/preferences';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceHomeView } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Brand } from './brand';
import { CardButton, artwork, shapeOf, type CatalogActions } from './catalog-card';
import { CatalogScreen, catalogTarget, type CatalogRoute } from './library-catalog';
import { HomeSettings } from './home-settings';
import { Icon } from './icon';
import { Modal } from './modal';
import type { ConnectionSlot } from './library-source';
import './library-home.css';

type Props = Omit<CatalogActions, 'refresh'> & {
  home: LibraryHome; active: boolean; covered: boolean; tools: ReactNode; roomStatus?: ReactNode; spaces?: ReactNode; profile: string; count: number;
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

function SkeletonRow({ view }: { view: SourceHomeView }) {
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
    {background && <img className="spotlight-art" src={background} alt="" referrerPolicy="no-referrer" />}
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

function HomeStrip({ row, actions, home }: { row: ReadyHomeRow; actions: CatalogActions; home: LibraryHome }) {
  const t = useMessages(), { section, entries } = row, strip = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ back: false, forward: false });
  const title = section.title ?? [t(`home:${section.kind}` as const), section.libraryName].filter(Boolean).join(' · ');
  function measure() {
    const element = strip.current;
    if (!element) return;
    const offset = Math.abs(element.scrollLeft);
    setEdges({ back: offset > 1, forward: element.scrollWidth > offset + element.clientWidth + 1 });
  }
  useEffect(() => {
    if (!strip.current) return;
    const observer = new ResizeObserver(measure);
    observer.observe(strip.current);
    measure();
    return () => observer.disconnect();
  }, [entries.length]);
  function page(direction: number) {
    const element = strip.current;
    if (element) element.scrollBy({ left: direction * element.clientWidth * (document.dir === 'rtl' ? -1 : 1),
      behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth' });
  }
  if (section.kind === 'downloads') return actions.download && <button className="secondary" onClick={actions.download}>{title}</button>;
  if (section.kind === 'information') return <section className="home-row"><h2 dir="auto">{title}</h2><p dir="auto">{section.text}</p></section>;
  if (row.pending.length && !entries.length && !row.failed.length) return <HomeSkeleton structure={[section.viewType]} />;
  return <section className="home-row" data-row-key={section.id}>
    {section.viewType === 'spotlight' && entries.length ? <Spotlight items={entries} actions={actions} /> : <>
      <header><h2 dir="auto">{title}</h2><div className="row-arrows">
        {edges.back && <button aria-label={t('home:previous')} onClick={() => page(-1)}><Icon name="back" /></button>}
        {edges.forward && <button aria-label={t('home:next')} onClick={() => page(1)}><Icon name="forward" /></button>}
      </div></header>
      <div className="home-strip" data-shape={shapeOf(section.viewType)} data-view={section.viewType} ref={strip}
        data-direction={section.direction} onScroll={measure}>
        {entries.map(entry => <CardButton key={cardKey(entry)} entry={entry} actions={actions}
          compact={section.viewType === 'buttons'} shape={shapeOf(section.viewType)} />)}
        {row.more.length > 0 && <button className="load-card" onClick={() => row.more.forEach(home.request)}>
          <Icon name="plus" />{t('home:more')}</button>}
      </div>
    </>}
    {row.failed.map(item => <div className="catalog-notice" key={item.key}>
      <span>{t('library:sourceUnavailable', { names: item.slot.serverName })}</span>
      <button className="secondary" onClick={() => home.request(item)}>{t('common:retry')}</button>
    </div>)}
  </section>;
}

function HomeContent({ home, actions, hero, edit, open, manage }: { home: LibraryHome; actions: CatalogActions;
  hero: boolean; edit(): void; open(): void; manage(id: string): void }) {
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
  const visible = rows.filter(row => row.section.kind !== 'downloads' || actions.download);
  return <>
    {items.length > 0 && <Spotlight items={items} actions={actions} preview={preview} />}
    <div className="home-title"><h1>{t('home:home')}</h1>
      <button onClick={edit}><Icon name="settings" size={16} />{t('home:customize')}</button></div>
    {!visible.length && !home.pending.length && <div className="catalog-empty">
      <p>{t(template.model.home.allDisabled ? 'home:disabled' : home.views.length ? 'home:unscanned' : 'home:noViews')}</p>
      <button className="secondary" onClick={open}>{t('home:openLibrary')}</button>
      {template.model.administrator && template.slot.capabilities.includes('declarativeAdmin') &&
        <button className="secondary" onClick={() => manage(template.slot.slotId)}>{t('home:manage')}</button>}
    </div>}
    {visible.filter(row => row !== explicit).map(row => <HomeStrip key={row.sources[0]!.key} row={row} actions={withPreview} home={home} />)}
  </>;
}

export function LibraryHomeScreen(props: Props) {
  const { home, active, merged, spaces, files, tools, live, source, sources } = props;
  const t = useMessages();
  const [drawer, showDrawer] = useState(false), [settings, edit] = useState(false);
  const [photo, viewPhoto] = useState<{ entry: CatalogCard; row: Element | null }>();
  const [path, setPath] = useState<CatalogRoute[]>([]);
  const foreground = active && !props.covered;
  const pop = () => setPath(previous => previous.slice(0, -1));
  useBackAction('library', active ? pop : undefined, path.length);
  const [wide, setWide] = useState(() => innerWidth >= 1280);
  const pin = usePreference(source, 'drawer_pinned', 'false'), hero = usePreference(source, 'hero_enabled', 'false');
  const docked = wide && pin.value === 'true';
  const root = useRef<HTMLDivElement>(null);
  const [scrolled, setScrolled] = useState(false);
  const search = () => {
    if (foreground && path.at(-1)?.type === 'search') {
      document.querySelector<HTMLInputElement>('.catalog-search input:not([hidden] *)')?.focus();
      return;
    }
    props.onHome(); setPath([{ type: 'search' }]); showDrawer(false);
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
      if (home.accounts.length && !event.altKey && !event.shiftKey && (event.key === '/' && !event.ctrlKey && !event.metaKey || (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k')) {
        event.preventDefault(); search();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  });
  const push = (route: CatalogRoute) => { props.onHome(); setPath(previous => [...previous, route]); showDrawer(false); };
  function openView(view: CatalogView) {
    if (view.view.kind === 'live-tv' && live) { showDrawer(false); live(); return; }
    push({ type: 'library', viewId: view.view.id, slotId: view.slot.slotId });
  }
  const actions: CatalogActions = { ...props, refresh: home.refresh, openCard(entry, action, trigger) {
    if (entry.card.kind === 'photo') { viewPhoto({ entry, row: trigger.closest('.home-strip, .home-body') }); return; }
    if (entry.card.kind === 'library') {
      const match = home.views.find(v => v.slot.slotId === entry.slot.slotId && v.view.id === entry.card.id);
      if (match) openView(match);
      return;
    }
    const route = catalogTarget(entry, home.views, path.at(-1));
    if (route) { push(route); return; }
    props.openCard(entry, action, trigger);
  } };
  const libraryButton = () => {
    if (docked) pin.update('false');
    else showDrawer(true);
  };
  const shelf = (item: CatalogView) => <button key={item.view.id} dir="auto" onClick={() => openView(item)}>{item.view.name}</button>;
  const drawerBody = <div className="library-drawer">
    {wide && <button aria-pressed={docked} onClick={() => { pin.update(docked ? 'false' : 'true'); showDrawer(false); }}>
      <Icon name="pin" />{t('home:pinned')}</button>}
    {merged ? <>
      {[...new Set(home.views.map(item => item.view.kind))].map(kind =>
        <button key={kind} onClick={() => kind === 'live-tv' && live ? live() : push({ type: 'category', kind })}>
          {t(`catalog:${kind}` as const)}</button>)}
      {home.accounts.map(({ slot }) => <details key={slot.slotId}><summary dir="auto">{slot.serverName}</summary>
        {home.views.filter(item => item.slot.slotId === slot.slotId).map(shelf)}</details>)}
    </> : home.views.map(shelf)}
    <div onClick={event => { if ((event.target as Element).closest('button')) showDrawer(false); }}>{tools}</div>
  </div>;
  const canBrowse = home.accounts.length + home.pending.length + home.failed.length > 0;
  return <div className="home-shell" data-pinned={docked || undefined} data-scrolled={scrolled || undefined}>
    {photo && <PhotoLightbox first={cardKey(photo.entry)} feed={homePhotos(source.home, home, photo.entry)} close={(key, index) => {
      restoreThumbnail(photo.row, key, index); viewPhoto(undefined);
    }} />}
    <div ref={root} className="home-sentinel" />
    <header className="home-bar">
      {canBrowse && <button className="drawer-toggle" aria-label={t('home:openLibrary')} onClick={libraryButton}><Icon name="menu" /></button>}
      <Brand />
      <nav aria-label={t('home:navigation')}>
        {canBrowse && <>
          <button aria-current={active && !path.length ? 'page' : undefined} onClick={() => { props.onHome(); setPath([]); }}>
            <Icon name="home" />{t('home:home')}</button>
          <button aria-current={active && path.length && path[0]?.type !== 'search' ? 'page' : undefined}
            onClick={libraryButton}><Icon name="library" />{t('home:library')}</button>
        </>}
        {home.accounts.length > 0 && <button aria-current={active && path.at(-1)?.type === 'search' ? 'page' : undefined}
          onClick={search}><Icon name="search" />{t('library:search')}</button>}
        {live && <button onClick={live}><Icon name="desktop" />{t('library:liveTv')}</button>}
        {files && <button onClick={files}><Icon name="folder" />{t('home:files')}</button>}
      </nav>
      {props.roomStatus}
      {spaces}
      {props.download && <button aria-label={t('library:downloads')} onClick={props.download}><Icon name="download" /></button>}
      <button className="profile-pill" aria-label={t('library:sources') + ' (' + props.count + ')'} onClick={sources}>
        <Icon name="user" /><bdi>{merged ? t('library:allSources') : props.profile}</bdi><Icon name="down" size={16} />
      </button>
    </header>
    {drawer && !docked && <Modal title={t('library:library')} className="drawer-dialog" onCancel={() => showDrawer(false)}>
      {drawerBody}<button className="secondary" onClick={() => showDrawer(false)}>{t('common:close')}</button>
    </Modal>}
    {docked && canBrowse && <aside>{drawerBody}</aside>}
    {(pin.failed || hero.failed) && <p role="alert">{t('common:preferenceError')}</p>}
    {home.failed.map(slot => <div role="status" key={slot.slotId} className="catalog-notice">
      <span>{slot.error === 'unauthorized' ? slot.serverName + ' · ' + t('library:expired') :
        t('library:sourceUnavailable', { names: slot.serverName })}</span>
      <button className="secondary" disabled={props.busy} onClick={props.retry}>{t('home:retry')}</button>
      <button className="secondary" disabled={props.busy} onClick={() => props.reconnect(slot)}>{t('home:reconnect')}</button>
    </div>)}
    <div className="home-body" hidden={!active}>
      <RetainedPage active={foreground && !path.length}>
        <HomeContent key={home.key} home={home} actions={actions} hero={hero.value === 'true'} edit={() => edit(true)}
          open={libraryButton} manage={props.manage} />
      </RetainedPage>
      {path.map((route, i) => <RetainedPage key={JSON.stringify([i, route])} active={foreground && i === path.length - 1}>
        <CatalogScreen route={route} home={home} actions={actions} pinned={docked} foreground={foreground && i === path.length - 1} back={pop} />
      </RetainedPage>)}
      {settings && home.template && <HomeSettings hero={hero} home={home} source={source} close={() => edit(false)} />}
    </div>
  </div>;
}
