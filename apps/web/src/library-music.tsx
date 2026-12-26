import { accountChoices } from '@mediamanager/app-state/accounts';
import type { EditMetadata } from '@mediamanager/app-state/admin';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import type { useListNavigation } from '@mediamanager/app-state/playlists';
import type { CatalogCard } from '@mediamanager/app-state/home';
import { musicShelfLabel, useMusicCasting, useMusicLibrary, useMusicMix, useMusicTarget, type MusicLibraryApi } from '@mediamanager/app-state/music';
import type { PlaybackController } from '@mediamanager/app-state/device-playback';
import { musicProfiles, useMusicListening } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useLayoutEffect, useMemo, useRef, type RefObject } from 'react';
import { observePanelSize } from './anchored-panel';
import { CatalogTabs } from './catalog-rail';
import { IconButton, LibraryHeading } from './library-heading';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { LibraryMusicPlayer } from './library-music-player';
import { DevicePanel } from './device-playback';
import { Modal } from './modal';
import { trackDuration } from './music-seek';
import { focusAndReveal } from './gamepad-navigation';
import { ListItemTools, useListReorder } from './list-reorder';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu, MoreActions, type MenuAction } from './selection-controls';
import { BrowseSearch, restoreBrowsePosition, usePageAction } from './library-search';
import { EmptyState, PageFooter, RetryNotice } from './empty-state';
import { fitViewport } from './window-appearance';
import './library-music.css';

export default function LibraryMusic({ source, lists, target, consumed, slots, currentSlot, playback, expanded, expand, occupied, formatTime, editMetadata, editing }: {
  editMetadata: EditMetadata; editing: boolean;
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  lists: ReturnType<typeof useListNavigation>; target?: CatalogCard; consumed(): void;
  playback?: LibraryPlaybackBackend; expanded: boolean; expand(value: boolean): void; occupied: boolean;
  formatTime?(value: Date | number): string;
}) {
  const t = useMessages(), heading = useRef<HTMLHeadingElement>(null);
  const api = useMemo<MusicLibraryApi>(() => ({
    browseArtists: (...args) => source.call('browseArtists', ...args),
    browseMusicGenres: (...args) => source.call('browseMusicGenres', ...args),
    browseGenreTracks: (...args) => source.call('browseGenreTracks', ...args),
    browseAlbums: (...args) => source.call('browseAlbums', ...args),
    browseAudiobooks: (...args) => source.call('browseAudiobooks', ...args),
    browseTracks: (...args) => source.call('browseTracks', ...args),
    albumTracks: (...args) => source.call('albumTracks', ...args),
    instantMix: (...args) => source.call('instantMix', ...args),
    lyrics: (...args) => source.call('lyrics', ...args),
    loadMusicQueue: () => source.call('loadMusicQueue'),
    saveMusicQueue: queue => source.call('saveMusicQueue', queue),
    refreshStream: (...args) => source.call('refreshStream', ...args),
    prepareTrack: (...args) => source.call('prepareTrack', ...args),
    update: (...args) => source.call('update', ...args),
    retainPlaybackStop: source.retainPlaybackStop,
  }), [source]);
  const library = useMusicLibrary(api, slots, currentSlot, expanded, editing);
  const profiles = useMemo(() => {
    if (playback) return musicProfiles;
    const audio = document.createElement('audio');
    return musicProfiles.filter(profile => !!audio.canPlayType(profile.contentType));
  }, [playback]);
  const current = library.current;
  const listening = useMusicListening(api, profiles, library, expanded, expand, occupied);
  const { route } = library;
  const cover = route.album ?? route.artist ?? route.genre;
  const field = useRef<HTMLInputElement>(null);
  const queueTab = useRef<HTMLButtonElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const pane = useRef<HTMLElement>(null);
  const returning = useRef(false);
  const trackList = library.queueView || !!route.album || route.shelf === 'tracks' || route.shelf === 'audiobooks';
  useLayoutEffect(() => {
    if (expanded && !occupied && stage.current) return fitViewport(stage.current);
  }, [expanded, occupied]);
  useLayoutEffect(() => {
    if (!expanded || !pane.current) return;
    pane.current.scrollTop = 0;
    if (document.activeElement !== field.current) heading.current?.focus({ preventScroll: true });
    returning.current = !listening.readingLyrics && (trackList || !!library.origin);
  }, [expanded, route, library.slot.slotId, listening.readingLyrics, library.queueReady]);
  useLayoutEffect(() => {
    const list = pane.current;
    if (!list || !returning.current || !library.entries.length) return;
    returning.current = false;
    if (document.activeElement === heading.current) restoreBrowsePosition(list, '.music-item', library.origin);
  }, [expanded, route, listening.readingLyrics, library.entries.length, library.queueReady]);

  useLayoutEffect(() => {
    const panel = pane.current;
    if (!expanded || !panel || listening.readingLyrics) return;
    return observePanelSize(() => {
      // On rotation or track change, keep keyboard navigation ahead of playback.
      const focused = document.activeElement;
      if (focused?.closest('dialog[open]')) return;
      if (focused && focused === field.current) { panel.scrollTop = 0; return; }
      const target = panel.contains(focused) && focused !== heading.current
        ? focused?.closest('.music-row') : panel.querySelector('.music-item[aria-current]');
      target?.scrollIntoView({ block: 'nearest' });
    }, panel);
  }, [expanded, occupied, route, listening.readingLyrics, current?.key]);

  useMusicTarget(library, slots, expanded, target, consumed);

  const nested = listening.readingLyrics || library.nested;
  const back = listening.readingLyrics ? listening.closeLyrics : library.nested ? library.back : listening.minimize;
  useBackAction('page', expanded && !occupied ? back : undefined, 1 + Number(library.nested) + Number(listening.readingLyrics));
  if (occupied || (!expanded && !current)) return null;
  return <div ref={stage} className={expanded ? 'music-stage' : 'music-background'} data-lyrics={listening.readingLyrics || undefined}
    onKeyDown={event => {
      if (event.key !== 'Escape' && !(event.altKey && event.key === 'ArrowLeft')) event.stopPropagation();
    }}>
    {expanded && <section ref={pane} className="server-library library-page music-library">
      <div className="library-navigation">
        <LibraryHeading heading={heading}
          title={listening.readingLyrics ? t('library:lyrics') : cover?.title ?? t('library:music')}
          subtitle={!listening.readingLyrics ? route.album?.artist : undefined}
          cover={cover && !listening.readingLyrics && <span className={'music-cover-frame' + (route.artist ? ' artist' : '')}>
            <MediaImage variant={route.artist ? 'avatar' : 'micro'} className="music-cover" src={cover.posterUrl}
              fallback={<Icon name={route.artist ? 'user' : 'music'} size={20} />} />
          </span>}
          action={{ run: back, icon: current && !nested ? 'down' : 'back' }}>
          {!listening.readingLyrics && slots.length > 1 && <ChoiceMenu<string> hideLabel label={t('library:activeSource')}
            value={library.slot.slotId} choices={accountChoices(slots)} onChange={library.chooseSource} />}
          {current && nested && <IconButton icon="down" label={t('library:minimizePlayer')} onClick={listening.minimize} />}
        </LibraryHeading>
        {library.queueReady && !listening.readingLyrics && <CatalogTabs label={t('library:music')} selected={route.shelf}>
          {library.shelves.map(shelf => <button key={shelf} ref={shelf === 'queue' ? queueTab : undefined}
            aria-pressed={route.shelf === shelf} onClick={() => library.chooseShelf(shelf)}>
            {t(musicShelfLabel[shelf])}{shelf === 'queue' && library.count > 0 ? ' (' + library.count + ')' : ''}
          </button>)}
        </CatalogTabs>}
      </div>
      {!library.queueReady && !library.storageError && <p role="status">{t('library:loading')}</p>}
      {library.queueReady && !listening.readingLyrics && <MusicCatalog library={library} lists={lists} field={field} heading={heading} queueTab={queueTab}
        pane={pane} editMetadata={editMetadata} slots={slots} devices={source.devices} />}
      {!library.queueReady && library.storageError && <RetryNotice message={t(library.storageError)} emptyIcon="list-tree"
        pending={library.retryingStorage} retry={library.retryStorage} />}
    </section>}
    {expanded && library.queueReady && library.storageError && <QueueSaveError message={t(library.storageError)}
      pending={library.retryingStorage} retry={library.retryStorage} heading={heading} />}
    {current && <LibraryMusicPlayer entry={current} library={library} listening={listening} playback={playback} host={source.host}
      compact={!expanded} restore={() => expand(true)} formatTime={formatTime} />}
  </div>;
}

function QueueSaveError({ message, pending, retry, heading }: {
  message: string; pending: boolean; retry(): void; heading: RefObject<HTMLHeadingElement | null>;
}) {
  const action = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const button = action.current, origin = document.activeElement;
    const stage = button?.closest('.music-stage');
    return () => {
      if (!stage || document.activeElement !== button) return;
      requestAnimationFrame(() => {
        if (!stage.isConnected || document.activeElement !== document.body) return;
        const target = origin instanceof HTMLElement && stage.contains(origin) ? origin : heading.current;
        if (target) focusAndReveal(target);
      });
    };
  }, [heading]);
  return <RetryNotice ref={action} message={message} pending={pending} retry={retry} className="music-save-error" />;
}

function MusicCatalog({ library, lists, field, heading, queueTab, pane, editMetadata, slots, devices }: {
  slots: readonly ConnectionSlot[]; devices: PlaybackController;
  editMetadata: EditMetadata;
  lists: ReturnType<typeof useListNavigation>; library: ReturnType<typeof useMusicLibrary>; field: RefObject<HTMLInputElement | null>;
  heading: RefObject<HTMLHeadingElement | null>; queueTab: RefObject<HTMLButtonElement | null>;
  pane: RefObject<HTMLElement | null>;
}) {
  const t = useMessages(), { route } = library;
  const mix = useMusicMix(library);
  const cast = useMusicCasting(library, slots);
  const list = useRef<HTMLOListElement>(null);
  const { action, request } = usePageAction(list, library.loading, '.music-item', route.album ? heading : field, route);
  const reorder = useListReorder(false);
  const play = t(library.resumeAlbum ? 'library:startOver' : library.discNumber === undefined ? 'library:playAlbum' : 'library:playDisc');
  return <>
    {!route.album && !library.queueView && <BrowseSearch shortcut field={field} results={list} draft={library.draft} label={t(library.searchLabel)}
      change={library.setDraft} query={route.search} loading={library.loading} failed={library.failed && !library.canLoadMore} search={library.search}
      empty={!library.entries.length && !library.canLoadMore ? t(library.emptyState.title) : undefined} />}
    {library.visibleTracks.length > 0 && <div className="library-detail-actions">
      {library.discs.length > 1 && <ChoiceMenu<string> hideLabel label={t('library:musicDiscs')} value={String(library.discNumber ?? 'all')}
        choices={[{ value: 'all', label: t('library:allDiscs') }, ...library.discs.map(number => ({ value: String(number), label: t('library:musicDisc', { number }) }))]}
        onChange={value => library.chooseDisc(value === 'all' ? undefined : Number(value))} />}
      {library.resumeAlbum && <button className="primary" onClick={library.resumeAlbum}>
        <Icon name="play" size={16} /><span>{t('home:resume-audio')}</span>
      </button>}
      <button className={library.resumeAlbum ? undefined : 'primary'} aria-label={play} title={play} onClick={library.playAlbum}>
        <Icon name="play" size={16} /><span>{library.resumeAlbum ? play : t('common:play')}</span>
      </button>
      <IconButton icon="queue-add" label={t(library.discNumber === undefined ? 'library:queueAlbum' : 'library:queueDisc')}
        onClick={() => library.enqueue(library.visibleTracks)} />
    </div>}
    {!library.loading && !library.failed && !library.canLoadMore && !library.entries.length && (library.queueView || route.album || !route.search) &&
      <EmptyState icon={library.emptyState.icon} title={t(library.emptyState.title)} />}
    <ol className={library.queueView ? 'music-list list-rows' : 'music-list'} ref={list}>{library.entries.map((item, index) => {
      const disc = library.discs.length > 1 && library.discNumber === undefined ? library.discHeading(index) : undefined;
      const queueId = item.kind === 'track' ? item.queueId : undefined;
      const origin = item.kind === 'track' && item.queueSlot || library.slot.slotId;
      const selected = library.isCurrent(item);
      const number = item.kind === 'track' && route.album ? item.trackNumber : library.queueView ? index + 1 : undefined;
      const details = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
        ? [item.artist !== route.album?.artist && item.artist, !route.album && item.albumTitle] : [];
      const detail = details.filter(Boolean).join(' · ');
      const duration = item.kind === 'track' && item.duration > 0 ? trackDuration(item.duration) : undefined;
      const position = !selected && item.kind === 'track' && item.isAudiobook && item.position > 0 ? formatPlaybackTime(item.position) : undefined;
      const playlist = (item.kind === 'track' || item.kind === 'album') && lists.available(origin) ? { icon: 'plus' as const, label: t('catalog:addToPlaylist'),
        run: () => lists.add(origin, [item.id], item.title) } : undefined;
      const queue = item.kind === 'track' && queueId === undefined
        ? { icon: 'queue-add' as const, label: t('library:queueTrack'), run: () => library.enqueue([item]) } : undefined;
      const edit = queueId === undefined && editMetadata(origin, item.metadataPage, item.title, item.metadataPageLabel);
      const actions: MenuAction[] = [];
      if (queue) actions.push(queue);
      const send = cast.action(item);
      if (send) actions.push({ icon: 'tv', label: t('library:cast'), run: send });
      const notice = mix.message(item);
      if (mix.available(item)) actions.push({ icon: 'music', label: t('library:instantMix'),
        run: () => void mix.start(item, pane.current?.scrollTop) });
      if (playlist) actions.push(playlist);
      if (edit) actions.push({ icon: 'edit', label: item.metadataPageLabel || t('catalog:editMetadata'), run: edit });
      const action = actions[0];
      function move(to: number) {
        if (queueId === undefined) return;
        reorder.rememberFocus(index);
        library.move(queueId, to);
      }
      return <li key={queueId ?? item.id} {...(queueId !== undefined && reorder.row(index))}>
        {disc !== undefined && <h2>{t('library:musicDisc', { number: disc })}</h2>}
        <div className="music-row">
          <button className="music-item" aria-current={selected || undefined}
            title={[item.title, detail].filter(Boolean).join(' · ')}
            onClick={event => {
              const button = event.currentTarget;
              library.open(item, undefined, pane.current?.scrollTop);
              if (item.kind === 'track') requestAnimationFrame(() => button.scrollIntoView({ block: 'nearest' }));
            }}>
            {(route.album || library.queueView) && <span className="music-number">
              {selected ? <><Icon name="volume" size={16} /><span className="sr-only">{number}</span></> : number}
            </span>}
            {!route.album && (!library.queueView || item.posterUrl) && <span className={'music-cover-frame' + (item.kind === 'artist' ? ' artist' : '')}>
              <MediaImage variant={item.kind === 'artist' ? 'avatar' : 'micro'} lazy className={'music-cover ' + item.kind} src={item.posterUrl}
                fallback={<Icon name={item.kind === 'artist' ? 'user' : item.kind === 'track' && item.isAudiobook ? 'book-open' : 'music'} size={20} />} />
              {selected && !library.queueView && <span className="music-current"><Icon name="volume" size={18} /></span>}
            </span>}
            <span className="music-meta"><strong dir="auto">{item.title}</strong>{detail && <small dir="auto">{detail}</small>}
              {position && duration && <small className="music-time" dir="ltr">{position} / {duration}</small>}
            </span>
            {duration && !position && <bdi className="music-time" dir="ltr">{duration}</bdi>}
            {item.kind !== 'track' && <Icon name="chevron-right" size={16} />}
          </button>
          {queueId !== undefined ? <ListItemTools title={index + 1 + ' · ' + item.title} add={playlist} cast={send}
            move={reorder.moves(index, library.count, move)} remove={{ label: t('library:removeTrack'), run: () => {
              reorder.rememberFocus(index, () => queueTab.current);
              library.remove(queueId);
            } }}>
            {reorder.handle(index, move, t('catalog:moveItem'))}
          </ListItemTools> : actions.length > 1 ? <MoreActions title={item.title} actions={actions} />
            : action && <IconButton icon={action.icon} label={action.label} aria-description={item.title} onClick={action.run} />}
        </div>
        {notice && <div className="music-mix-notice">
          <span role={notice === 'library:loading' ? 'status' : 'alert'}>{t(notice)}</span>
          {notice === 'library:loading' ? <button onClick={mix.cancel}>{t('common:cancel')}</button>
            : <button onClick={() => void mix.start(item, pane.current?.scrollTop)}>{t('common:retry')}</button>}
        </div>}
      </li>;
    })}</ol>
    {cast.target && <Modal title={t('library:cast')} navigation={{ icon: 'back' }} dismissOnBackdrop
      onCancel={cast.close} className="playback-devices">
      <DevicePanel controller={devices} movie={cast.target.selection} server={cast.target.server} tracks={{}} resume={cast.target.resume} />
    </Modal>}
    <PageFooter ref={action} more={library.canLoadMore} loading={library.loading} emptyIcon={library.emptyState.icon}
      error={library.failed ? t(library.canLoadMore ? 'library:moreFailed' : 'library:requestError') : undefined}
      retry={() => request(library.retry)} load={() => request(library.loadMore)} />
  </>;
}
