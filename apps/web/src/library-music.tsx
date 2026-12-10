import { musicShelves, musicShelfLabel, useMusicLibrary, type MusicLibraryApi } from '@mediamanager/app-state/music';
import { musicProfiles, useMusicPlayback } from '@mediamanager/app-state/music-playback';
import { formatPlaybackTime } from '@mediamanager/i18n';
import { useMessages } from '@mediamanager/i18n/react';
import { useEffect, useMemo, useRef } from 'react';
import type { LibraryPlaybackBackend } from './library-movie-player';
import { LibraryMusicPlayer } from './library-music-player';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import './library-music.css';

export default function LibraryMusic({ source, slots, currentSlot, playback, close }: {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string;
  playback?: LibraryPlaybackBackend; close(): void;
}) {
  const t = useMessages(), heading = useRef<HTMLHeadingElement>(null);
  const api = useMemo<MusicLibraryApi>(() => ({
    browseArtists: (...args) => source.call('browseArtists', ...args),
    browseAlbums: (...args) => source.call('browseAlbums', ...args),
    browseTracks: (...args) => source.call('browseTracks', ...args),
    albumTracks: (...args) => source.call('albumTracks', ...args),
    prepareTrack: (...args) => source.call('prepareTrack', ...args),
    update: (...args) => source.call('update', ...args),
  }), [source]);
  const library = useMusicLibrary(api, slots, currentSlot);
  const profiles = useMemo(() => {
    if (playback) return musicProfiles;
    const audio = document.createElement('audio');
    return musicProfiles.filter(profile => !!audio.canPlayType(profile.contentType));
  }, [playback]);
  const current = library.current;
  const player = useMusicPlayback(api, profiles, current, library.ended);
  const { route } = library;
  const cover = route.album?.posterUrl ?? route.artist?.posterUrl;
  useEffect(() => { heading.current?.focus(); }, [route, library.slot.slotId]);

  return <section className="server-library music-library">
    <header className="library-heading">
      <div className="library-item-title">
        {cover && <img className="music-cover" src={cover} alt="" referrerPolicy="no-referrer" />}
        <div><h1 ref={heading} tabIndex={-1} dir="auto">{route.album?.title ?? route.artist?.title ?? t('library:music')}</h1>
          {route.album?.artist && <p dir="auto">{route.album.artist}</p>}</div>
      </div>
      <div className="library-nav">
        {slots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={library.slot.slotId}
          choices={slots.map(slot => ({ value: slot.slotId, label: [slot.serverName, slot.username].filter(Boolean).join(' · ') }))}
          onChange={library.chooseSource} />}
        <button className="secondary" onClick={library.nested ? library.back : close}>{t(library.nested ? 'library:musicBack' : 'common:close')}</button>
      </div>
    </header>
    <nav className="library-nav" aria-label={t('library:music')}>
      {musicShelves.map(shelf => <button key={shelf} className={route.shelf === shelf ? 'primary' : 'secondary'}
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
      const detail = item.kind === 'album' ? [item.artist, item.year] : item.kind === 'track'
        ? [item.artist, !route.album && item.albumTitle, item.duration > 0 && formatPlaybackTime(item.duration)] : [];
      return <li key={queueId ?? item.id}>
        {disc !== undefined && <h2>{t('library:musicDisc', { number: disc })}</h2>}
        <div className="music-row">
          <button className="music-item" aria-current={queueId !== undefined && queueId === current?.key || undefined}
            onClick={() => library.open(item)}>
            {item.kind !== 'track' && item.posterUrl && <img className={'music-cover ' + item.kind} src={item.posterUrl}
              loading="lazy" referrerPolicy="no-referrer" alt="" />}
            {item.kind === 'track' && route.album && item.trackNumber !== undefined && <span className="music-number">{item.trackNumber}</span>}
            <span><strong dir="auto">{item.title}</strong><small dir="auto">{detail.filter(Boolean).join(' · ')}</small></span>
          </button>
          {item.kind === 'track' && <button className="secondary" onClick={() => queueId === undefined ? library.enqueue([item]) : library.remove(queueId)}>
            {t(queueId === undefined ? 'library:queueTrack' : 'library:removeTrack')}
          </button>}
        </div>
      </li>;
    })}</ul>
    {library.canLoadMore && <button disabled={library.loading} className="secondary" onClick={library.loadMore}>{t('library:musicLoadMore')}</button>}
    {current && <LibraryMusicPlayer entry={current} {...player} playback={playback} stop={library.stop}
      previous={library.previous ? () => library.step(current.key, -1) : undefined}
      next={library.next ? () => library.step(current.key, 1) : undefined} />}
  </section>;
}
