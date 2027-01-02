import { canAddToList, type useListNavigation } from '@mediamanager/app-state/playlists';
import { cardOpenLabel, catalogEmpty, folderItemCount } from '@mediamanager/app-state/catalog';
import { accountChoices, type SourceName, type SourceBadge as Badge } from '@mediamanager/app-state/accounts';
import { artwork, cardBadge, cardIcon, cardKey, libraryKindIcon, musicSource, thumbnailShape, type CatalogCard } from '@mediamanager/app-state/home';
import { mediaHeading, remainingTime } from '@mediamanager/app-state/video';
import { sourceBadgeCells, type IconName } from '@mediamanager/design-tokens';
import { isPersonalMediaSlot } from '@mediamanager/host-core';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type {
  SourceCardShape, SourceHomeView, SourceItemRefreshRequest, SourceLibrarySort,
  SourceLibraryTab, SourceLibraryView, SourceMediaCard, SourceRefreshMode,
} from '@mediamanager/plugin-sdk';
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { FolioSymbol } from './brand';
import { EmptyState } from './empty-state';
import { DownloadAction } from './download-action';
import type { DownloadTarget } from './download-entries';
import { CardFlag, CardProgress, watchedPercent } from './card-flag';
import { HoverTitle } from './hover-title';
import { Icon } from './icon';
import { ImagePending, MediaImage } from './media-image';
import { Modal } from './modal';
import { AnchoredPopover, ChoiceMenu, SettingSwitch } from './selection-controls';
import type { ConnectionSlot, openLibrarySource } from './library-source';

export type OpenCard = (entry: CatalogCard, action: 'open' | 'series' | 'play' | 'download', trigger: HTMLButtonElement) => void;

export interface LibraryCardMenu {
  view: SourceLibraryView;
  libraryOrganizationReadOnly?: boolean;
  index: number;
  count: number;
  sourceLabel?: string;
  open(options?: { tab?: SourceLibraryTab; sort?: SourceLibrarySort }): void;
  move(to: number): Promise<void>;
  toggleExcludeFromHome(): Promise<void>;
  scan?(): Promise<void>;
  refresh?(options: SourceItemRefreshRequest): Promise<void>;
  customize(): void;
}

export interface CatalogActions {
  sourceName: SourceName;
  localItems?: readonly import('./search-sources').LocalSearchItem[];
  offline?: { slots: readonly string[]; open(entry: import('./offline-media').DownloadEntry): void };
  source: ReturnType<typeof openLibrarySource>;
  openCard: OpenCard;
  libraryMenu?(entry: CatalogCard): LibraryCardMenu | undefined;
  download?(target?: DownloadTarget): void;
  lists?: Pick<ReturnType<typeof useListNavigation>, 'available' | 'add' | 'canCollect' | 'collect' | 'push'>;
  editMetadata?: import('@mediamanager/app-state/admin').EditMetadata;
  busy: boolean;
  merged: boolean;
  recovery?: { retry(): void; reconnect(slot: ConnectionSlot): void };
  showSourceBadges?: boolean;
  refresh(): void;
  preview?(entry?: CatalogCard): void;
}

export function CatalogEmptyState({ tab, filtered, canEdit, children }: {
  tab?: SourceLibraryTab; filtered?: boolean; canEdit?: boolean; children?: ReactNode;
}) {
  const t = useMessages(), { icon, title } = catalogEmpty(tab, filtered);
  const action = tab === 'favorites' ? 'library:favorite' : tab === 'playlists' ? 'catalog:addToPlaylist' : undefined;
  return <EmptyState icon={icon} title={t(title)}
    hint={!filtered && canEdit && action ? t('catalog:cardMenuHint', { action: t(action) }) : undefined}>
    {children}
  </EmptyState>;
}

export function shapeOf(view: SourceHomeView): SourceCardShape {
  return view === 'square-cards' ? 'square' : view === 'poster-cards' ? 'poster' : view === 'list' ? 'list' : 'landscape';
}

export function SkeletonCard({ shape, tab, tile }: { shape: SourceCardShape; tab?: SourceLibraryTab; tile?: boolean }) {
  const person = shape === 'square' && (tab === 'persons' || tab === 'authors');
  return <div className="media-card skeleton-card" aria-hidden="true" data-shape={shape}
    data-kind={person ? 'person' : undefined} data-tile={person || shape === 'square' && tab === 'genres' || tile || undefined}>
    <div className="card-art" /><div className="card-caption" />
  </div>;
}

function seasonCaption(card: SourceMediaCard, t: ReturnType<typeof useMessages>) {
  const title = card.title.trim(), series = card.seriesName?.trim();
  const label = card.seasonNumber === undefined ? undefined : card.seasonNumber === 0
    ? t('library:special') : t('library:seasonNumber', { number: card.seasonNumber });
  if (!series || !title.startsWith(series)) return title;
  const suffix = title.slice(series.length).trim();
  if (!suffix) return label ?? card.year;
  const name = suffix.match(/^[（(](.+)[）)]$/)?.[1] ?? suffix.replace(/^[-–—:：·]\s*/, '');
  if (label && name.replace(/\s/g, '') === label.replace(/\s/g, '')) return label;
  return name !== suffix ? name : title;
}

export function SourceBadge({ badge, compact }: { badge: Badge; compact?: boolean }) {
  const cells = sourceBadgeCells(badge.marks.length);
  return <bdi className={compact ? 'server-badge' : 'card-source server-badge'} data-stacked={badge.stacked || undefined}
    data-tall={cells.some(cell => cell.y === 2) || undefined} aria-hidden="true" dir="ltr" title={badge.title}>
    {cells.map(({ x, y, delay, more }, index) => {
      const { rank, symbol } = badge.marks[index]!;
      return <span className="server-mark" key={rank} data-more={more || undefined}
        style={badge.stacked ? { gridColumn: x + 1, gridRowEnd: -y - 1, animationDelay: delay + 'ms',
          '--from-x': -x * 7 + 'px', '--from-y': y * 7 + 'px' } as CSSProperties : undefined}>
        {more ? <Icon name="more" size={17} /> : <>
          {symbol === 'app' ? <FolioSymbol size={15} /> : symbol ?
            <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" focusable="false"><path fill="currentColor" d={symbol} /></svg>
            : <Icon name="server" size={15} />}
          <span>{rank}</span>
        </>}
      </span>;
    })}
  </bdi>;
}

// Anchor feedback to the exact instance, even when a title appears on multiple shelves.
export function useCatalogPending(busy: boolean) {
  const t = useMessages();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  function opening(button: HTMLButtonElement | null) {
    setAnchor(button?.querySelector<HTMLElement>('.card-art, .episode-image, .tile-icon-box') ??
      button?.closest('.media-card')?.querySelector<HTMLElement>('.queue-play .card-art') ?? null);
  }
  useLayoutEffect(() => {
    if (!busy && anchor) setAnchor(null);
  }, [busy, anchor]);
  const label = t('library:loading');
  const pending = !busy ? null : anchor?.isConnected
    ? createPortal(<ImagePending label={label} />, anchor)
    : <p className="catalog-pending" role="status">{label}</p>;
  return { opening, pending };
}

function CardArtwork({ url, fallback, badge, progress = 0, backdrop, fail, children }: {
  url?: string; fallback: IconName; badge?: Badge; progress?: number; backdrop?: boolean; fail(): void; children?: ReactNode;
}) {
  return <span className="card-art">
    {backdrop && url && <MediaImage variant="card" lazy className="card-backdrop" src={url} />}
    <MediaImage variant="card" lazy src={url} onError={fail} fallback={<Icon size={32} name={fallback} />} />
    {badge && <SourceBadge badge={badge} />}
    {children}
    <CardProgress percent={progress} />
  </span>;
}

function CardCaption({ title, lang, children }: { title: string; lang?: string; children?: ReactNode }) {
  return <span className="card-caption"><HoverTitle lang={lang}>{title}</HoverTitle>
    {typeof children === 'string' || typeof children === 'number' ? <HoverTitle as="small">{String(children)}</HoverTitle> : children}
  </span>;
}

// Automatic browse layouts can present the same artwork in a row without replacing the card.
export const BrowseCardLayout = createContext<'grid' | 'list' | 'queue'>('grid');

export function BrowseCard({ title, lang, subtitle, poster, fallback, progress, badge, busy, open, played }: {
  title: string; lang?: string; subtitle?: string | number; poster?: string; fallback: IconName;
  progress?: number; played?: boolean; badge?: Badge; busy: boolean; open(trigger: HTMLButtonElement): void;
}) {
  const [broken, fail] = useState<string>();
  const list = useContext(BrowseCardLayout) !== 'grid';
  return <article className="media-card" data-shape={list ? 'list' : undefined}>
    <button type="button" className="card-link" disabled={busy} aria-description={badge?.title}
      onClick={event => open(event.currentTarget)}>
      <CardArtwork url={broken === poster ? undefined : poster} fallback={fallback} badge={badge} progress={progress} fail={() => fail(poster)}>
        <CardFlag played={played} />
      </CardArtwork>
      <CardCaption title={title} lang={lang}>{subtitle || undefined}</CardCaption>
    </button>
  </article>;
}

export function CardButton({ entry, actions, shape: artworkShape, compact, libraryArt, resume, search, mixedResults }: {
  entry: CatalogCard; actions: CatalogActions; shape: SourceCardShape; compact?: boolean; resume?: boolean; search?: boolean;
  mixedResults?: boolean; libraryArt?: boolean;
}) {
  const { card, slot } = entry, { source, busy, merged, openCard, preview } = actions;
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null), moreTrigger = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<'actions' | 'remove' | 'refresh'>();
  const [refreshMode, setRefreshMode] = useState<SourceRefreshMode>('missing');
  const [replaceImages, setReplaceImages] = useState(false);
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const press = useRef<{ x: number; y: number; timer: number }>(undefined);
  const held = useRef(false);
  const [saving, setSaving] = useState(false), [error, setError] = useState(false);
  const layout = useContext(BrowseCardLayout);
  const shape = layout === 'grid' ? artworkShape : 'list';
  const url = artwork(card, artworkShape);
  const badge = merged && actions.showSourceBadges && cardBadge(entry, actions.sourceName);
  const [broken, setBroken] = useState<string>();
  const progress = watchedPercent(card);
  const lib = card.kind === 'library' ? actions.libraryMenu?.(entry) : undefined;
  const icon = lib ? libraryKindIcon[lib.view.kind] : cardIcon[card.kind];
  const tile = libraryArt || (shape === 'square' && !compact && !mixedResults &&
    (card.kind === 'person' || card.kind === 'author' || card.kind === 'genre'));
  const film = ['episode', 'movie', 'trailer', 'video'].includes(card.kind) || card.kind === 'recording' && card.hasVideoDetails;
  const downloadable = film && actions.download && slot.capabilities.includes('offlineDownload') && card.canDownload;
  const addable = actions.lists?.available(slot.slotId) && (canAddToList(card)
    || (!!lib && !['live-tv', 'playlists', 'photos'].includes(lib.view.kind)));
  const collectible = card.canAddToCollection && actions.lists?.canCollect(slot.slotId);
  const canFavorite = card.favorite !== undefined && !card.missing && isPersonalMediaSlot(slot) && card.kind !== 'library';
  const { heading, text: actionTitle, subtitle, code, name } = mediaHeading(card);
  const edit = actions.editMetadata?.(slot.slotId, card.metadataPage, actionTitle, card.metadataPageLabel);
  const options = !!lib || !!entry.musicSources || addable || collectible || !!edit || card.playable || card.seriesId || card.canSetPlayed || canFavorite || card.canHideFromResume || downloadable;
  const favoriteLabel = t(card.favorite ? 'library:unfavorite' : 'library:favorite');
  const playedLabel = t(card.played ? 'home:markUnplayed' : 'home:markPlayed');
  const seasonOf = search && card.kind === 'season' && card.seriesName;
  const title = seasonOf || heading;
  const year = card.year && card.endYear && card.endYear > card.year ? card.year + '–' + card.endYear : card.year;
  const queue = layout === 'queue';
  const playCover = queue && film && card.playable;
  const resumeTime = resume || queue ? remainingTime(card) ??
    (!card.duration && card.position > 0 ? t('library:resumeDevice', { time: formatPlaybackTime(card.position) }) : undefined) : undefined;
  const rowTime = queue && (resumeTime || (card.duration > 0 && formatPlaybackTime(card.duration)));
  const rowCode = code || year;
  const timeOnArt = !!resumeTime && !compact && shape === 'landscape';
  const containerLabel = search && (card.kind === 'folder' ? t('catalog:folder')
    : card.kind === 'collection' ? t('home:collection') : card.kind === 'playlist' ? t('home:playlist') : undefined);
  const context = seasonOf ? seasonCaption(card, t) : folderItemCount(card, t) || subtitle ||
    (containerLabel ? [containerLabel, year].filter(Boolean).join(' · ')
      : year ?? (!resumeTime && !rowTime && card.duration && card.kind !== 'series' ? formatPlaybackTime(card.duration) : undefined));
  const menuContext = lib ? [t(`catalog:${lib.view.kind}` as const), lib.sourceLabel].filter(Boolean).join(' · ') : context;
  const canShuffleLibrary = !!lib && !['live-tv', 'playlists', 'collections'].includes(lib.view.kind);
  const unplayed = card.kind === 'series' || card.kind === 'season' ? card.unplayedCount : undefined;
  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
  }
  useEffect(() => cancelPress, []);
  function beginPress(event: PointerEvent<HTMLButtonElement>) {
    cancelPress();
    if (!options || busy || !event.isPrimary || event.pointerType !== 'touch') return;
    const { clientX: x, clientY: y } = event;
    press.current = { x, y, timer: window.setTimeout(() => {
      if (trigger.current?.disabled || !trigger.current?.getClientRects().length) return;
      held.current = true;
      show({ x, y });
    }, 550) };
  }
  function movePress(event: PointerEvent<HTMLButtonElement>) {
    const start = press.current;
    if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancelPress();
  }
  const pressEvents = { onPointerDown: beginPress, onPointerMove: movePress, onPointerUp: cancelPress, onPointerCancel: cancelPress };
  function show(at?: { x: number; y: number }) {
    cancelPress();
    setPoint(at); setError(false); setDialog('actions');
  }
  function activate(action: Parameters<OpenCard>[1]) {
    setDialog(undefined);
    if (trigger.current) openCard(entry, action, trigger.current);
  }
  async function runLibraryAction(work: () => Promise<void>, returnTo?: 'actions' | 'refresh') {
    if (saving) return;
    setSaving(true); setError(false);
    try {
      await work();
      setDialog(undefined);
    } catch {
      setError(true);
      setDialog(returnTo ?? 'actions');
    } finally { setSaving(false); }
  }
  async function mutate(action: 'remove' | 'favorite' | 'played') {
    if (saving) return;
    setSaving(true); setError(false);
    try {
      if (action === 'remove') await source.home.hideFromResume(slot.slotId, card.id, true);
      else if (action === 'favorite') await source.call('setCardFavorite', slot.slotId,
        { id: card.id, kind: card.kind, versionId: card.versionId }, !card.favorite);
      else await source.home.setPlayed(slot.slotId, card.id, !card.played);
      setDialog(undefined);
      actions.refresh();
    } catch { setError(true); setDialog('actions'); }
    finally { setSaving(false); }
  }
  const cover = !compact && <CardArtwork url={broken === url ? undefined : url} backdrop={mixedResults} fail={() => setBroken(url)}
    progress={progress} badge={badge || undefined} fallback={icon}>
    <CardFlag played={progress > 0 ? undefined : card.played} unplayedCount={unplayed} />
    {containerLabel && url && url !== broken && shape !== 'list' &&
      <span className="card-flag search-kind" aria-hidden="true" title={containerLabel}><Icon name={icon} size={15} /></span>}
    {timeOnArt && <span className="resume-caption">{resumeTime}</span>}
    {playCover && <span className="queue-play-mark"><Icon name="play" size={16} /></span>}
  </CardArtwork>;
  return <article className="media-card" data-shape={shape} data-compact={compact || undefined} data-menu-open={!!dialog || undefined}
    data-kind={card.kind} data-tile={tile || undefined}
    data-stacked-caption={!compact && !tile && !resume && card.kind !== 'episode' && shape !== 'list' || undefined}
    data-result={mixedResults ? 'mixed' : undefined}
    onPointerEnter={event => { if (event.pointerType === 'mouse') preview?.(entry); }}
    onPointerLeave={() => preview?.()}
    onPointerDownCapture={() => { held.current = false; }}
    onClickCapture={event => {
      // Touch release can retarget its synthetic click to the newly opened sheet or backdrop.
      if (!held.current || !event.detail) return;
      held.current = false;
      event.preventDefault(); event.stopPropagation();
    }}
    onContextMenu={event => {
      if (!options || busy || (event.target as Element).closest('input, textarea, [contenteditable=true]') ||
        !window.getSelection()?.isCollapsed) return;
      if (dialog && !(event.target instanceof HTMLDialogElement)) return;
      event.preventDefault();
      if (dialog) {
        if (event.target instanceof HTMLDialogElement && !saving) setDialog(undefined);
        return;
      }
      if (press.current) held.current = true;
      trigger.current?.focus({ preventScroll: true });
      show({ x: event.clientX, y: event.clientY });
    }}
    onKeyDown={event => {
      if (dialog || busy || !options || !window.getSelection()?.isCollapsed ||
        !(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      show();
    }}>
    {playCover && <button className="queue-play" type="button" disabled={busy || saving}
      aria-label={t(resumeTime ? 'library:resume' : 'common:play') + ' · ' + actionTitle}
      aria-description={badge ? badge.title : undefined} {...pressEvents} onClick={() => activate('play')}>
      {cover}
    </button>}
    <button className={compact ? 'card-link mm-tile' : 'card-link'} data-item-key={cardKey(entry)} data-slide={card.kind === 'photo' ? cardKey(entry) : undefined} type="button" ref={trigger} disabled={busy}
      aria-label={timeOnArt ? [title, [context, resumeTime].filter(Boolean).join(' · ')].join(' ') : undefined}
      aria-description={badge ? badge.title : undefined}
      onFocus={() => preview?.(entry)} onBlur={() => preview?.()}
      {...pressEvents} onClick={() => activate('open')}>
      {!playCover && cover}
      {compact && <span className="tile-icon-box">
        <Icon name={icon} size={18} />
        {badge && <SourceBadge badge={badge} compact />}
      </span>}
      <CardCaption title={title} lang={card.titleLanguage}>
        {queue ? <>
          {name && <HoverTitle as="small" className="queue-context">{name}</HoverTitle>}
          {(rowTime || rowCode) && <small className="queue-meta">
            {rowCode && <bdi>{rowCode}</bdi>}
            {rowTime && <span className="resume-caption"><Icon name="clock" size={13} />{rowTime}</span>}
          </small>}
        </> : resumeTime && !timeOnArt ? <small className="resume-caption">
          {context && <><HoverTitle>{String(context)}</HoverTitle>{' · '}</>}<span>{resumeTime}</span>
        </small> : code && name ? <small className="episode-caption">
          <bdi>{code}</bdi> <HoverTitle>{name}</HoverTitle>
        </small> : context || undefined}
      </CardCaption>
      {compact && !options && <span className="tile-chevron"><Icon name="chevron-right" size={16} /></span>}
    </button>
    {!compact && shape !== 'list' && shape !== 'banner' && (film && card.playable || canFavorite || card.canSetPlayed) &&
      <div className="card-shortcuts">
        {film && card.playable && <button type="button" className="card-play play-disc" tabIndex={-1} disabled={busy || saving}
          aria-label={t('common:play') + ' · ' + title} title={t('common:play')} onClick={() => activate('play')}>
          <Icon name="play" size={22} />
        </button>}
        {card.canSetPlayed && <button type="button" tabIndex={-1} disabled={busy || saving} aria-pressed={!!card.played}
          aria-label={playedLabel + ' · ' + title} title={playedLabel} onClick={() => void mutate('played')}>
          <Icon name="check" size={19} />
        </button>}
        {canFavorite && <button type="button" tabIndex={-1} disabled={busy || saving} aria-pressed={card.favorite}
          aria-label={favoriteLabel + ' · ' + title} title={favoriteLabel} onClick={() => void mutate('favorite')}>
          <Icon name={card.favorite ? 'heart-filled' : 'heart'} size={18} />
        </button>}
      </div>}
    {options && <button ref={moreTrigger} className="card-actions" aria-description={containerLabel || undefined}
      aria-label={t('home:moreActions', { name: actionTitle })}
      title={t('home:moreActions', { name: actionTitle })} disabled={busy || saving}
      aria-haspopup="dialog" aria-expanded={!!dialog} type="button" onClick={() => show()}><Icon name="more-v" size={18} /></button>}
    {dialog === 'actions' && (
      <AnchoredPopover
        title={title}
        header={<>
          <span className="card-menu-thumb" data-thumb-shape={lib ? 'landscape' : thumbnailShape(artworkShape)} aria-hidden="true">
            <MediaImage variant="micro" decoding="sync" src={broken === url ? undefined : url} onError={() => setBroken(url)}
              fallback={<Icon size={18} name={icon} />} />
          </span>
          <span><bdi title={title}>{title}</bdi>{menuContext && <small dir="auto" title={String(menuContext)}>{menuContext}</small>}</span>
        </>}
        className="card-menu"
        centerCompact
        point={point}
        trigger={point ? trigger : moreTrigger}
        align="end"
        width={304}
        maxHeight={560}
        onClose={() => { if (!saving) setDialog(undefined); }}
      >
        <div className="mm-scope-menu">
          {lib ? <>
            <button type="button" className="mm-scope-item" disabled={saving} onClick={() => { setDialog(undefined); lib.open(); }}>
              <Icon name={icon} size={17} />
              <span className="mm-scope-item-title">{t('home:openLibrary')}</span>
            </button>
            {canShuffleLibrary && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => { setDialog(undefined); lib.open({ sort: 'random' }); }}>
                <Icon name="shuffle" size={17} />
                <span className="mm-scope-item-title">{t('library:shuffleBrowse')}</span>
              </button>
            )}
            {(addable || lib.scan || lib.refresh) && <div className="mm-scope-divider" role="separator" />}
            {addable && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => {
                setDialog(undefined); actions.lists?.add(slot.slotId, [card.id], actionTitle);
              }}>
                <Icon name="queue-add" size={17} />
                <span className="mm-scope-item-title">{t('catalog:addToPlaylist')}</span>
              </button>
            )}
            {lib.scan && (
              <button type="button" className="mm-scope-item" disabled={saving}
                onClick={() => void runLibraryAction(() => lib.scan!())}>
                <Icon name="reload" size={17} />
                <span className="mm-scope-item-title">{t('library:scanLibraryFiles')}</span>
              </button>
            )}
            {lib.refresh && (
              <button type="button" className="mm-scope-item" disabled={saving}
                onClick={() => { setError(false); setRefreshMode('missing'); setReplaceImages(false); setDialog('refresh'); }}>
                <Icon name="reload" size={17} />
                <span className="mm-scope-item-title">{t('library:refreshMetadata')}</span>
              </button>
            )}
            <div className="mm-scope-divider" role="separator" />
            {!lib.libraryOrganizationReadOnly && lib.index > 0 && (
              <button type="button" className="mm-scope-item" disabled={saving}
                onClick={() => void runLibraryAction(() => lib.move(lib.index - 1))}>
                <Icon name="up" size={17} />
                <span className="mm-scope-item-title">{t('library:moveUp')}</span>
              </button>
            )}
            {!lib.libraryOrganizationReadOnly && lib.index < lib.count - 1 && (
              <button type="button" className="mm-scope-item" disabled={saving}
                onClick={() => void runLibraryAction(() => lib.move(lib.index + 1))}>
                <Icon name="down" size={17} />
                <span className="mm-scope-item-title">{t('library:moveDown')}</span>
              </button>
            )}
            <button type="button" className="mm-scope-item" disabled={saving || lib.libraryOrganizationReadOnly}
              data-active={lib.view.excludeFromHome ? 'true' : undefined}
              onClick={() => void runLibraryAction(() => lib.toggleExcludeFromHome())}>
              <Icon name={lib.view.excludeFromHome ? 'check' : 'eye-off'} size={17} />
              <span className="mm-scope-item-title">{t('catalog:excludeFromHome')}</span>
            </button>
            <button type="button" className="mm-scope-item" disabled={saving}
              onClick={() => { setDialog(undefined); lib.customize(); }}>
              <Icon name="sliders" size={17} />
              <span className="mm-scope-item-title">{t('library:customizeLibraries')}</span>
            </button>
          </> : <>
            {entry.musicSources && <ChoiceMenu<string> label={t('library:playableSource')} value={slot.slotId}
              choices={accountChoices(entry.musicSources.map(item => item.slot)).map((item, index) => ({
                ...item, badge: actions.sourceName(entry.musicSources![index]!.slot, 'badge'),
              }))} disabled={saving}
              onChange={id => {
                const target = musicSource(entry, id);
                if (!target || !trigger.current) return;
                setDialog(undefined);
                openCard(target, target.card.playable ? 'play' : 'open', trigger.current);
              }} />}
            {card.playable && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => activate('play')}>
                <Icon name="play" size={17} />
                <span className="mm-scope-item-title">{t('common:play')}</span>
              </button>
            )}
            <button type="button" className="mm-scope-item" disabled={saving} onClick={() => activate('open')}>
              <Icon name={icon} size={17} />
              <span className="mm-scope-item-title">{t(cardOpenLabel(card))}</span>
            </button>
            {card.seriesId && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => activate('series')}>
                <Icon name="tv" size={17} />
                <span className="mm-scope-item-title">{t('home:seriesDetail')}</span>
              </button>
            )}
            {canFavorite && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => void mutate('favorite')}>
                <Icon name={card.favorite ? 'heart-filled' : 'heart'} size={17} />
                <span className="mm-scope-item-title">{favoriteLabel}</span>
              </button>
            )}
            {card.canSetPlayed && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => void mutate('played')}>
                <Icon name="check" size={17} />
                <span className="mm-scope-item-title">{playedLabel}</span>
              </button>
            )}
            {addable && (
              <button type="button" className="mm-scope-item" disabled={saving} onClick={() => {
                setDialog(undefined); actions.lists?.add(slot.slotId, [card.id], actionTitle);
              }}>
                <Icon name="plus" size={17} />
                <span className="mm-scope-item-title">{t('catalog:addToPlaylist')}</span>
              </button>
            )}
            {collectible && (
              <button type="button" className="mm-scope-item" aria-haspopup="dialog" disabled={saving} onClick={() => {
                setDialog(undefined); actions.lists?.collect(slot.slotId, [card.id], actionTitle);
              }}>
                <Icon name="layers" size={17} />
                <span className="mm-scope-item-title">{t('catalog:addToCollection')}</span>
              </button>
            )}
            {edit && <button type="button" className="mm-scope-item" disabled={saving || busy} onClick={() => {
              setDialog(undefined); edit();
            }}>
              <Icon name="edit" size={17} />
              <span className="mm-scope-item-title">{card.metadataPageLabel || t('catalog:editMetadata')}</span>
            </button>}
            {downloadable && <DownloadAction menu disabled={saving} source={source}
              target={{ slotId: slot.slotId, itemId: card.id, mediaSourceId: card.versionId }}
              save={() => activate('download')} manage={item => { setDialog(undefined); actions.download?.(item); }} />}
            {card.canHideFromResume && (
              <button type="button" className="mm-scope-item" disabled={saving}
                onClick={() => { setError(false); setDialog('remove'); }}>
                <Icon name="minus" size={17} />
                <span className="mm-scope-item-title">{t('home:removeResume')}</span>
              </button>
            )}
          </>}
          {error && <p role="alert" className="error">{t('library:requestError')}</p>}
        </div>
      </AnchoredPopover>
    )}
    {dialog === 'refresh' && lib?.refresh && <Modal title={t('library:refreshMetadata')} onCancel={() => { if (!saving) setDialog(undefined); }}
      className="catalog-actions">
      <p dir="auto">{card.title}</p>
      <ChoiceMenu<SourceRefreshMode> label={t('library:refreshMode')} value={refreshMode} disabled={saving} onChange={setRefreshMode}
        choices={[
          { value: 'scan', label: t('library:refreshModeScan') },
          { value: 'missing', label: t('library:refreshModeMissing') },
          { value: 'all', label: t('library:refreshModeAll') },
        ]} />
      {refreshMode !== 'scan' && <SettingSwitch label={t('library:replaceExistingImages')} checked={replaceImages}
        disabled={saving} onChange={setReplaceImages} />}
      <div className="library-detail-actions">
        <button type="button" className="secondary" disabled={saving} onClick={() => setDialog(undefined)}>{t('common:cancel')}</button>
        <button type="button" className="primary" disabled={saving}
          onClick={() => void runLibraryAction(() => lib.refresh!({ mode: refreshMode, replaceAllImages: refreshMode !== 'scan' && replaceImages }), 'refresh')}>
          {t('library:refreshMetadata')}
        </button>
      </div>
      {error && <p role="alert">{t('library:requestError')}</p>}
    </Modal>}
    {dialog === 'remove' && <Modal title={t('home:removeResume')} onCancel={() => { if (!saving) setDialog(undefined); }}
      className="catalog-actions" alert>
      <p dir="auto">{actionTitle}</p><p>{t('home:removeWarning')}</p>
      <div className="library-detail-actions">
        <button className="secondary" disabled={saving} onClick={() => setDialog(undefined)}>{t('common:cancel')}</button>
        <button className="primary" disabled={saving} onClick={() => void mutate('remove')}>{t('home:removeResume')}</button>
      </div>
      {error && <p role="alert">{t('library:requestError')}</p>}
    </Modal>}
  </article>;
}
