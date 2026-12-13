import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { useCallback, useRef, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';

export function LibraryPhotos({ source, slots, currentSlot, close }: {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string; close(): void;
}) {
  const [chosen, setChosen] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === chosen) ?? slots[0];
  const load: LoadPhotos = useCallback((...args) => source.call('browsePhotos', ...args), [source]);
  if (!slot) return null;
  return <PhotoGrid key={slot.slotId} slot={slot} slots={slots} load={load} choose={setChosen} close={close} />;
}

function PhotoGrid({ slot, slots, load, choose, close }: {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; load: LoadPhotos; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const gallery = usePhotoLibrary(load, slot.slotId);
  const [draft, setDraft] = useState('');
  const grid = useRef<HTMLUListElement>(null);

  useBackAction('page', () => {
    if (gallery.title) { setDraft(''); gallery.backAlbum(); }
    else close();
  }, gallery.title ? 2 : 1);
  return <section className="server-library">
    {gallery.selection && <PhotoLightbox feed={gallery.feed} first={gallery.selection} close={(key, index) => {
      gallery.select(undefined); restoreThumbnail(grid.current, key, index);
    }} />}
    <div className="library-heading">
      <h1 dir="auto">{gallery.title ?? t('player:photos')}</h1>
      <div className="library-nav">
        {slots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={slot.slotId}
          choices={slots.map(entry => ({ value: entry.slotId, label: entry.username ? `${entry.serverName} · ${entry.username}` : entry.serverName }))}
          onChange={choose} />}
        <button className="secondary" onClick={() => { if (gallery.title) { setDraft(''); gallery.backAlbum(); } else close(); }}>
          {gallery.title ? t('player:backAlbums') : t('common:close')}
        </button>
      </div>
    </div>
    <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); gallery.setSearch(draft.trim()); }}>
      <label>{t('library:search')}<input type="search" value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <button className="secondary">{t('library:search')}</button>
    </form>
    {gallery.loading && <p role="status">{t('library:loading')}</p>}
    {gallery.failed && <p role="alert">{t('library:requestError')} <button className="secondary" onClick={gallery.retry}>{t('common:retry')}</button></p>}
    {!!gallery.page.entries.length && <ul ref={grid} className="library-movies library-photo-grid">
      {gallery.page.entries.map(entry => <li key={`${entry.kind}:${entry.id}`}>
        <button data-slide={entry.kind === 'photo' ? entry.id : undefined} onClick={() => {
          if (entry.kind === 'photo') gallery.select(entry.id);
          else { setDraft(''); gallery.openAlbum(entry); }
        }}>
          <span className="library-photo-thumbnail">{entry.thumbnailUrl && <img loading="lazy" src={entry.thumbnailUrl} alt="" referrerPolicy="no-referrer" />}</span>
          <span dir="auto">{entry.title}</span>
          {entry.kind === 'album' && <span>{t('player:photoAlbum')}</span>}
        </button>
      </li>)}
    </ul>}
    {!gallery.loading && !gallery.failed && !gallery.page.entries.length && <p>{t('player:emptyPhotos')}</p>}
    {gallery.page.next !== null && <button className="secondary" disabled={gallery.loading} onClick={gallery.loadMore}>{t('library:loadMore')}</button>}
  </section>;
}
