import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import type { useListNavigation } from '@mediamanager/app-state/playlists';
import type { CatalogCard } from '@mediamanager/app-state/home';
import { musicShelfLabel, useMusicLibrary, type MusicLibraryApi } from '@mediamanager/app-state/music';
import { musicProfiles, useMusicListening } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useMemo, useRef } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { LibraryMusicPlayer } from './library-music-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import './library-music.css';

export default function LibraryMusic({ source, lists, target, consumed, slots, currentSlot, playback, expanded, expand, occupied, formatTime }: {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  lists: ReturnType<typeof useListNavigation>; target?: CatalogCard; consumed(): void;
  playback?: LibraryPlaybackBackend; expanded: boolean; expand(value: boolean): void; occupied: boolean;
  formatTime?(value: Date | number): string;
}) {
  const t = useMessages(), heading = useRef<HTMLHeadingElement>(null);
  const api = useMemo<MusicLibraryApi>(() => ({
    browseArtists: (...args) => source.call('browseArtists', ...args),
    browseAlbums: (...args) => source.call('browseAlbums', ...args),
    browseAudiobooks: (...args) => source.call('browseAudiobooks', ...args),
    browseTracks: (...args) => source.call('browseTracks', ...args),
    albumTracks: (...args) => source.call('albumTracks', ...args),
    lyrics: (...args) => source.call('lyrics', ...args),
    loadMusicQueue: () => source.call('loadMusicQueue'),
    saveMusicQueue: queue => source.call('saveMusicQueue', queue),
    refreshStream: (...args) => source.call('refreshStream', ...args),
    prepareTrack: (...args) => source.call('prepareTrack', ...args),
    update: (...args) => source.call('update', ...args),
    retainPlaybackStop: source.retainPlaybackStop,
  }), [source]);
  const library = useMusicLibrary(api, slots, currentSlot, expanded);
  const profiles = useMemo(() => {
    if (playback) return musicProfiles;
    const audio = document.createElement('audio');
    return musicProfiles.filter(profile => !!audio.canPlayType(profile.contentType));
  }, [playback]);
  const current = library.current;
  const listening = useMusicListening(api, profiles, library, expanded, expand, occupied);
  const { route } = library;
  const cover = route.album?.posterUrl ?? route.artist?.posterUrl;
  useEffect(() => { if (expanded) heading.current?.focus(); }, [expanded, route, library.slot.slotId, listening.readingLyrics, library.queueReady]);

  useEffect(() => {
    if (!expanded || !target || !library.queueReady) return;
    if (library.slot.slotId !== target.slot.slotId) {
      if (slots.some(slot => slot.slotId === target.slot.slotId)) library.chooseSource(target.slot.slotId, false);
      else consumed();
      return;
    }
    const { card } = target;
    if (card.kind === 'artist') library.open({ ...card, kind: 'artist' }, target.musicSources);
    else if (card.kind === 'album') library.open({ ...card, kind: 'album' }, target.musicSources);
    else library.enqueue([{ ...card, isAudiobook: card.kind === 'audiobook' }], 0);
    consumed();
  }, [expanded, target, library.slot.slotId, library.queueReady]);

  useBackAction('page', expanded && !occupied
    ? listening.readingLyrics ? listening.closeLyrics : library.nested ? library.back : listening.minimize
    : undefined, 1 + Number(library.nested) + Number(listening.readingLyrics));
  if (occupied || (!expanded && !current)) return null;
  return <>
    {expanded && <section className="server-library music-library" onKeyDown={event => event.stopPropagation()}>
      <header className="library-heading">
        <div className="library-item-title">
          {cover && !listening.readingLyrics && <img className="music-cover" src={cover} alt="" referrerPolicy="no-referrer" />}
          <div><h1 ref={heading} tabIndex={-1} dir="auto">{listening.readingLyrics ? t('library:lyrics') : route.album?.title ?? route.artist?.title ?? t('library:music')}</h1>
            {!listening.readingLyrics && route.album?.artist && <p dir="auto">{route.album.artist}</p>}</div>
        </div>
        <div className="library-nav">
          {!listening.readingLyrics && slots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={library.slot.slotId}
            choices={accountChoices(slots)}
            onChange={library.chooseSource} />}
          <button className="secondary" onClick={listening.readingLyrics ? listening.closeLyrics : library.nested ? library.back : listening.minimize}>
            {t(listening.readingLyrics || library.nested ? 'library:musicBack' : 'common:close')}</button>
          {current && <button className="secondary" onClick={listening.minimize}>{t('library:minimizePlayer')}</button>}
        </div>
      </header>
      {library.storageError && <p role="alert">{t('library:musicStorageError')} <button className="secondary" onClick={library.retryStorage}>{t('common:retry')}</button></p>}
      {!library.queueReady && !library.storageError && <p role="status">{t('library:loading')}</p>}
      {library.queueReady && !listening.readingLyrics && <MusicCatalog library={library} lists={lists} />}
    </section>}
    {current && <LibraryMusicPlayer entry={current} library={library} listening={listening} playback={playback} host={source.host}
      compact={!expanded} restore={() => expand(true)} formatTime={formatTime} />}
  </>;
}

function MusicCatalog({ library, lists }: { lists: ReturnType<typeof useListNavigation>; library: ReturnType<typeof useMusicLibrary> }) {
  const t = useMessages(), { route, current } = library;
  return <>
    <nav className="library-nav" aria-label={t('library:music')}>
      {library.shelves.map(shelf => <button key={shelf} className={route.shelf === shelf ? 'primary' : 'secondary'}
        aria-pressed={route.shelf === shelf} onClick={() => library.chooseShelf(shelf)}>
        {t(musicShelfLabel[shelf])}{shelf === 'queue' && library.count > 0 ? ' (' + library.count + ')' : ''}
      </button>)}
    </nav>
    {!route.album && !library.queueView && <form className="library-search" role="search" onSubmit={event => {
      event.preventDefault(); library.search();
    }}>
      <label>{t('library:search')}<input type="search" value={library.draft} onChange={event => library.setDraft(event.target.value)} /></label>
      <button className="secondary">{t('library:search')}</button>
    </form>}
    {library.visibleTracks.length > 0 && <div className="library-detail-actions">
      {library.discs.length > 1 && <ChoiceMenu<string> label={t('library:musicDiscs')} value={String(library.discNumber ?? 'all')}
        choices={[{ value: 'all', label: t('library:allDiscs') }, ...library.discs.map(number => ({ value: String(number), label: t('library:musicDisc', { number }) }))]}
        onChange={value => library.chooseDisc(value === 'all' ? undefined : Number(value))} />}
      <button className="primary" onClick={() => library.enqueue(library.visibleTracks, 0)}>
        {t(library.discNumber === undefined ? 'library:playAlbum' : 'library:playDisc')}
      </button>
      <button className="secondary" onClick={() => library.enqueue(library.visibleTracks)}>
        {t(library.discNumber === undefined ? 'library:queueAlbum' : 'library:queueDisc')}
      </button>
    </div>}
    {library.failed && <p role="alert">{t('library:requestError')} <button className="secondary" onClick={library.retry}>{t('common:retry')}</button></p>}
    {library.loading && <p role="status">{t('library:loading')}</p>}
    {!library.loading && !library.failed && !library.entries.length && <p>{t(library.queueView ? 'library:musicQueueEmpty' : 'library:musicEmpty')}</p>}
    <ul className="music-list">{library.entries.map((item, index) => {
      const disc = library.discHeading(index);
      const queueId = item.kind === 'track' ? item.queueId : undefined;
      const origin = item.kind === 'track' && item.queueSlot || library.slot.slotId;
      const detail = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
        ? [item.artist, !route.album && item.albumTitle, item.duration > 0 && (item.isAudiobook && item.position > 0
            ? formatPlaybackTime(item.position) + ' / ' + formatPlaybackTime(item.duration) : formatPlaybackTime(item.duration))] : [];
      return <li key={queueId ?? item.id}>
        {disc !== undefined && <h2>{t('library:musicDisc', { number: disc })}</h2>}
        <div className="music-row">
          <button className="music-item" aria-current={queueId !== undefined && queueId === current?.key || undefined}
            onClick={() => library.open(item)}>
            {item.posterUrl && <img className={'music-cover ' + item.kind} src={item.posterUrl}
              loading="lazy" referrerPolicy="no-referrer" alt="" />}
            {item.kind === 'track' && route.album && item.trackNumber !== undefined && <span className="music-number">{item.trackNumber}</span>}
            <span><strong dir="auto">{item.title}</strong><small dir="auto">{detail.filter(Boolean).join(' · ')}</small></span>
          </button>
          {item.kind !== 'artist' && lists.available(origin) && <button className="secondary" aria-label={t('catalog:addToPlaylist')}
            onClick={() => lists.add(origin, [item.id], item.title)}>{t('catalog:addToPlaylist')}</button>}
          {item.kind === 'track' && <button className="secondary" onClick={() => queueId === undefined ? library.enqueue([item]) : library.remove(queueId)}>
            {t(queueId === undefined ? 'library:queueTrack' : 'library:removeTrack')}
          </button>}
        </div>
      </li>;
    })}</ul>
    {library.canLoadMore && <button disabled={library.loading} className="secondary" onClick={library.loadMore}>{t('library:musicLoadMore')}</button>}
  </>;
}
