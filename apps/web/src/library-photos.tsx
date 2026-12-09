import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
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
  const [imageError, setImageError] = useState<string>();
  const returnId = useRef<string | undefined>(undefined);
  const itemRefs = useRef(new Map<string, HTMLButtonElement>());
  const lightboxBack = useRef<HTMLButtonElement>(null);
  const selected = gallery.photo;
  const { step, select } = gallery;

  useEffect(() => {
    if (!selected) {
      if (returnId.current) itemRefs.current.get(returnId.current)?.focus();
      return;
    }
    returnId.current = selected.id;
    const handle = (event: KeyboardEvent) => {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key === 'Escape') { event.preventDefault(); select(undefined); }
      else if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
        event.preventDefault(); step(event.key === 'ArrowRight' ? 1 : -1);
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [selected, select, step]);
  useEffect(() => { if (selected) lightboxBack.current?.focus(); }, [!!selected]);

  if (selected) return <section className="library-photo-lightbox" role="dialog" aria-modal="true" aria-label={selected.title}>
    <header className="library-detail-actions">
      <button ref={lightboxBack} className="secondary" onClick={() => select(undefined)}>{t('player:backToPhotos')}</button>
      <button className="secondary" disabled={!gallery.previous} onClick={() => step(-1)}>{t('player:previousPhoto')}</button>
      <button className="secondary" disabled={!gallery.next || gallery.loading} onClick={() => step(1)}>{t('player:nextPhoto')}</button>
    </header>
    {imageError === selected.id ? <p role="alert">{t('player:photoUnavailable')}</p> :
      <img key={selected.id} referrerPolicy="no-referrer" src={selected.imageUrl} alt={selected.title} onError={() => setImageError(selected.id)} />}
    <p dir="auto">{selected.title}</p>
    {gallery.failed && <p role="alert">{t('library:requestError')}</p>}
  </section>;

  return <section className="server-library">
    <div className="library-heading">
      <h1 dir="auto">{gallery.title ?? t('player:photos')}</h1>
      <div className="library-nav">
        {slots.length > 1 && <ChoiceMenu<string> label={t('library:activeSource')} value={slot.slotId}
          choices={slots.map(entry => ({ value: entry.slotId, label: entry.username ? `${entry.serverName} · ${entry.username}` : entry.serverName }))}
          onChange={choose} />}
        <button className="secondary" onClick={() => { if (gallery.title) { setDraft(''); gallery.backAlbum(); } else close(); }}>
          {gallery.title ? 'Back to albums' : t('common:close')}
        </button>
      </div>
    </div>
    <form className="library-search" role="search" onSubmit={event => { event.preventDefault(); gallery.setSearch(draft.trim()); }}>
      <label>{t('library:search')}<input type="search" value={draft} onChange={event => setDraft(event.target.value)} /></label>
      <button className="secondary">{t('library:search')}</button>
    </form>
    {gallery.loading && <p role="status">{t('library:loading')}</p>}
    {gallery.failed && <p role="alert">{t('library:requestError')} <button className="secondary" onClick={gallery.retry}>{t('common:retry')}</button></p>}
    {!!gallery.page.entries.length && <ul className="library-movies library-photo-grid">
      {gallery.page.entries.map(entry => <li key={`${entry.kind}:${entry.id}`}>
        <button ref={element => { if (element && entry.kind === 'photo') itemRefs.current.set(entry.id, element);
          else itemRefs.current.delete(entry.id); }} onClick={() => {
          if (entry.kind === 'photo') { setImageError(undefined); select(entry.id); }
          else { setDraft(''); gallery.openAlbum(entry); }
        }}>
          <span className="library-photo-thumbnail">{entry.thumbnailUrl && <img loading="lazy" src={entry.thumbnailUrl} alt="" referrerPolicy="no-referrer" />}</span>
          <span dir="auto">{entry.title}</span>
          {entry.kind === 'album' && <span>Album</span>}
        </button>
      </li>)}
    </ul>}
    {!gallery.loading && !gallery.failed && !gallery.page.entries.length && <p>No photos or albums found.</p>}
    {gallery.page.next !== null && <button className="secondary" disabled={gallery.loading} onClick={gallery.loadMore}>{t('library:loadMore')}</button>}
  </section>;
}
