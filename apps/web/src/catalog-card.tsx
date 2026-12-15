import { canAddToList, type AddToPlaylist } from '@mediamanager/app-state/playlists';
import { accountChoices, type SourceName, type SourceBadge as Badge } from '@mediamanager/app-state/accounts';
import { cardBadge, cardKey, musicSource, type CatalogCard } from '@mediamanager/app-state/home';
import { episodeTitle, remainingTime } from '@mediamanager/app-state/video';
import { sourceBadgeCells } from '@mediamanager/design-tokens';
import { isPersonalMediaSlot } from '@mediamanager/host-core';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import type { SourceCardShape, SourceHomeView, SourceMediaCard } from '@mediamanager/plugin-sdk';
import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { FolioSymbol } from './brand';
import { CardFlag } from './card-flag';
import { HoverTitle } from './hover-title';
import { Icon } from './icon';
import { Modal } from './modal';
import { AnchoredPopover, ChoiceMenu } from './selection-controls';
import type { openLibrarySource } from './library-source';

export type OpenCard = (entry: CatalogCard, action: 'open' | 'series' | 'play' | 'download', trigger: HTMLButtonElement) => void;

export interface CatalogActions {
  sourceName: SourceName;
  localItems?: readonly import('./search-sources').LocalSearchItem[];
  offline?: { slots: readonly string[]; open(item: import('./offline-media').DownloadItem): void };
  source: ReturnType<typeof openLibrarySource>;
  openCard: OpenCard;
  download?: () => void;
  lists?: { available(slotId: string): boolean; add: AddToPlaylist };
  busy: boolean;
  merged: boolean;
  showSourceBadges?: boolean;
  refresh(): void;
  preview?(entry?: CatalogCard): void;
}

export function shapeOf(view: SourceHomeView): SourceCardShape {
  return view === 'square-cards' ? 'square' : view === 'poster-cards' ? 'poster' : view === 'list' ? 'list' : 'landscape';
}

export function artwork(card: SourceMediaCard, shape: SourceCardShape) {
  return shape === 'poster' || shape === 'square' ? card.posterUrl ?? card.thumbUrl : card.thumbUrl ?? card.backdropUrl ?? card.posterUrl;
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

export function CardButton({ entry, actions, shape, compact, resume, search, mixedResults }: {
  entry: CatalogCard; actions: CatalogActions; shape: SourceCardShape; compact?: boolean; resume?: boolean; search?: boolean;
  mixedResults?: boolean;
}) {
  const { card, slot } = entry, { source, busy, merged, openCard, preview } = actions;
  const t = useMessages(), trigger = useRef<HTMLButtonElement>(null), moreTrigger = useRef<HTMLButtonElement>(null);
  const [dialog, setDialog] = useState<'actions' | 'remove'>();
  const [point, setPoint] = useState<{ x: number; y: number }>();
  const press = useRef<{ x: number; y: number; timer: number }>(undefined);
  const held = useRef(false);
  const [saving, setSaving] = useState(false), [error, setError] = useState(false);
  const url = artwork(card, shape);
  const badge = merged && actions.showSourceBadges && cardBadge(entry, actions.sourceName);
  const [broken, setBroken] = useState<string>();
  const progress = card.duration && card.position > 0 ? Math.min(100, 100 * card.position / card.duration) : 0;
  const film = ['episode', 'movie', 'trailer', 'video'].includes(card.kind);
  const downloadable = film && actions.download && slot.capabilities.includes('offlineDownload') && card.canDownload;
  const addable = actions.lists?.available(slot.slotId) && canAddToList(card);
  const canFavorite = card.favorite !== undefined && !card.missing && isPersonalMediaSlot(slot) && card.kind !== 'library';
  const options = !!entry.musicSources || addable || card.playable || card.seriesId || card.canSetPlayed || canFavorite || card.canHideFromResume || downloadable;
  const favoriteLabel = t(card.favorite ? 'library:unfavorite' : 'library:favorite');
  const playedLabel = t(card.played ? 'home:markUnplayed' : 'home:markPlayed');
  const episode = card.kind === 'episode' && card.seasonNumber !== undefined && card.episodeNumber !== undefined ?
    card.episodeNumberEnd && card.episodeNumberEnd > card.episodeNumber
      ? t('library:episodeRange', { season: card.seasonNumber, episode: card.episodeNumber, end: card.episodeNumberEnd })
      : t('library:episodeCode', { season: card.seasonNumber, episode: card.episodeNumber }) : undefined;
  const episodeOf = episode && card.seriesName;
  const seasonOf = search && card.kind === 'season' && card.seriesName;
  const title = episodeOf || seasonOf || card.title;
  const year = card.year && card.endYear && card.endYear > card.year ? card.year + '–' + card.endYear : card.year;
  const remaining = resume ? remainingTime(card) : undefined;
  const namedEpisode = episodeOf && card.title !== episodeOf &&
    episodeTitle(card, episode, t('library:episodeNumber', { episode: card.episodeNumber! }));
  const context = seasonOf ? seasonCaption(card, t) : namedEpisode ? [episode, card.title].join(' · ') :
    episode ?? year ?? (!remaining && card.duration && card.kind !== 'series' ? formatPlaybackTime(card.duration) : undefined);
  const unplayed = card.kind === 'series' || card.kind === 'season' ? card.unplayedCount : undefined;
  function cancelPress() {
    if (press.current) clearTimeout(press.current.timer);
    press.current = undefined;
  }
  useEffect(() => cancelPress, []);
  function show(at?: { x: number; y: number }) {
    cancelPress();
    setPoint(at); setError(false); setDialog('actions');
  }
  function activate(action: Parameters<OpenCard>[1]) {
    setDialog(undefined);
    if (trigger.current) openCard(entry, action, trigger.current);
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
  return <article className="media-card" data-shape={shape} data-compact={compact || undefined} data-menu-open={!!dialog || undefined}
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
      if (!options || busy) return;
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
      if (dialog || busy || !options || !(event.key === 'ContextMenu' || event.shiftKey && event.key === 'F10')) return;
      event.preventDefault();
      show();
    }}>
    <button className={compact ? 'card-link mm-tile' : 'card-link'} data-item-key={cardKey(entry)} data-slide={card.kind === 'photo' ? cardKey(entry) : undefined} type="button" ref={trigger} disabled={busy}
      aria-description={badge ? badge.title : undefined}
      onFocus={() => preview?.(entry)} onBlur={() => preview?.()}
      onPointerDown={event => {
        cancelPress();
        if (!options || busy || !event.isPrimary || event.pointerType !== 'touch') return;
        const { clientX: x, clientY: y } = event;
        press.current = { x, y, timer: window.setTimeout(() => {
          if (trigger.current?.disabled || !trigger.current?.getClientRects().length) return;
          held.current = true;
          show({ x, y });
        }, 550) };
      }}
      onPointerMove={event => {
        const start = press.current;
        if (start && Math.hypot(event.clientX - start.x, event.clientY - start.y) > 9) cancelPress();
      }}
      onPointerUp={cancelPress} onPointerCancel={cancelPress} onClick={() => activate('open')}>
      {!compact && <span className="card-art">
        {mixedResults && url && broken !== url && <img className="card-backdrop" alt="" src={url} draggable={false}
          loading="lazy" decoding="async" referrerPolicy="no-referrer" />}
        {url && broken !== url ? <img src={url} loading="lazy" decoding="async" alt="" referrerPolicy="no-referrer" draggable={false}
          onError={() => setBroken(url)} /> : <Icon size={32} name={card.kind === 'library' ? 'library'
            : card.kind === 'book' ? 'book-open' : shape === 'square' ? 'music' : 'film'} />}
        {badge && <SourceBadge badge={badge} />}
        <CardFlag played={card.played} unplayedCount={unplayed} />
        {progress > 0 && <span className="card-progress" style={{ width: progress + '%' }} />}
      </span>}
      {compact && <span className="tile-icon-box">
        <Icon name={card.kind === 'library' ? 'library' : 'folder'} size={18} />
        {badge && <SourceBadge badge={badge} compact />}
      </span>}
      <span className="card-caption"><HoverTitle>{title}</HoverTitle>
        {remaining ? <small className="resume-caption">
          {context && <><HoverTitle>{String(context)}</HoverTitle>{' · '}</>}<span>{remaining}</span>
        </small> : namedEpisode ? <small className="episode-caption">
          <bdi>{episode}</bdi><span> · </span><HoverTitle>{card.title}</HoverTitle>
        </small> : context && <HoverTitle as="small">{String(context)}</HoverTitle>}
      </span>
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
    {options && <button ref={moreTrigger} className="card-actions" aria-label={t('home:moreActions', { name: card.title })}
      title={t('home:moreActions', { name: card.title })} disabled={busy || saving}
      aria-haspopup="dialog" aria-expanded={!!dialog} type="button" onClick={() => show()}><Icon name="more-v" size={18} /></button>}
    {dialog === 'actions' && (
      <AnchoredPopover
        title={title}
        header={<>
          {url && broken !== url && <img src={url} alt="" referrerPolicy="no-referrer" />}
          <span><bdi>{title}</bdi>{context && <small dir="auto">{context}</small>}</span>
        </>}
        className="card-menu"
        centerCompact
        point={point}
        trigger={point ? trigger : moreTrigger}
        align="end"
        width={260}
        onClose={() => { if (!saving) setDialog(undefined); }}
      >
        <div className="mm-scope-menu">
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
            <Icon name="film" size={17} />
            <span className="mm-scope-item-title">{t('home:details')}</span>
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
              setDialog(undefined); actions.lists?.add(slot.slotId, [card.id], card.title);
            }}>
              <Icon name="plus" size={17} />
              <span className="mm-scope-item-title">{t('catalog:addToPlaylist')}</span>
            </button>
          )}
          {downloadable && (
            <button type="button" className="mm-scope-item" disabled={saving} onClick={() => activate('download')}>
              <Icon name="download" size={17} />
              <span className="mm-scope-item-title">{t('library:saveOffline')}</span>
            </button>
          )}
          {card.canHideFromResume && (
            <button type="button" className="mm-scope-item" disabled={saving}
              onClick={() => { setError(false); setDialog('remove'); }}>
              <Icon name="minus" size={17} />
              <span className="mm-scope-item-title">{t('home:removeResume')}</span>
            </button>
          )}
          {error && <p role="alert" className="error">{t('library:requestError')}</p>}
        </div>
      </AnchoredPopover>
    )}
    {dialog === 'remove' && <Modal title={t('home:removeResume')} onCancel={() => { if (!saving) setDialog(undefined); }}
      className="catalog-actions" alert>
      <p dir="auto">{card.title}</p><p>{t('home:removeWarning')}</p>
      <div className="library-detail-actions">
        <button className="secondary" disabled={saving} onClick={() => setDialog(undefined)}>{t('common:cancel')}</button>
        <button className="primary" disabled={saving} onClick={() => void mutate('remove')}>{t('home:removeResume')}</button>
      </div>
      {error && <p role="alert">{t('library:requestError')}</p>}
    </Modal>}
  </article>;
}
