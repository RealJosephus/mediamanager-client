import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { LibraryHeading } from './library-heading';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { LibrarySearchFields, useSearchResultFocus } from './library-search';
import { EmptyState } from './empty-state';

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
  const field = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returning = useRef<string | undefined>(undefined);
  const submit = useSearchResultFocus(field, grid, gallery.loading);
  useLayoutEffect(() => {
    const id = returning.current;
    returning.current = undefined;
    const album = id && grid.current?.querySelector<HTMLButtonElement>('[data-album="' + CSS.escape(id) + '"]');
    (album || heading.current)?.focus();
  }, [gallery.albumId]);

  const back = () => {
    const parent = gallery.backAlbum();
    if (parent) { setDraft(parent.search); returning.current = parent.id; }
    else close();
  };
  useBackAction('page', back, gallery.title ? 2 : 1);
  return <section className="server-library library-page">
    {gallery.selection && <PhotoLightbox feed={gallery.feed} first={gallery.selection} close={(key, index) => {
      gallery.select(undefined); restoreThumbnail(grid.current, key, index);
    }} />}
    <LibraryHeading heading={heading} title={gallery.title ?? t('player:photos')}
      action={{ label: t(gallery.title ? 'player:backAlbums' : 'library:musicBack'), run: back }}>
      {slots.length > 1 && <ChoiceMenu<string> hideLabel label={t('library:activeSource')} value={slot.slotId}
        choices={accountChoices(slots)} onChange={choose} />}
    </LibraryHeading>
    <form className="library-search" role="search" onSubmit={event => {
      event.preventDefault(); submit(draft.trim() === gallery.search); gallery.setSearch(draft.trim());
    }}>
      <LibrarySearchFields shortcut ref={field} label={t('player:searchPhotos')} value={draft} onChange={setDraft} resetResults={() => gallery.setSearch('')} />
    </form>
    {gallery.loading && <p role="status">{t('library:loading')}</p>}
    {gallery.failed && <p role="alert">{t('library:requestError')} <button className="secondary" onClick={gallery.retry}>{t('common:retry')}</button></p>}
    {!!gallery.page.entries.length && <ul ref={grid} className="library-photo-grid">
      {gallery.page.entries.map(entry => <li key={`${entry.kind}:${entry.id}`}>
        <button data-slide={entry.kind === 'photo' ? entry.id : undefined} data-album={entry.kind === 'album' ? entry.id : undefined} onClick={() => {
          if (entry.kind === 'photo') gallery.select(entry.id);
          else { setDraft(''); gallery.openAlbum(entry); }
        }}>
          <span className="library-photo-thumbnail">
            <MediaImage variant="card" lazy src={entry.thumbnailUrl} fallback={<Icon name={entry.kind === 'album' ? 'folder' : 'photo'} />} />
          </span>
          <span className="photo-caption">
            {entry.kind === 'album' && <Icon name="folder" size={16} />}
            <bdi>{entry.title}</bdi>
            {entry.kind === 'album' && <span className="sr-only">{t('player:photoAlbum')}</span>}
          </span>
        </button>
      </li>)}
    </ul>}
    {!gallery.loading && !gallery.failed && !gallery.page.entries.length &&
      <EmptyState icon={gallery.search ? 'search' : 'photo'} title={t('player:emptyPhotos')}>
        {gallery.search && <button className="secondary" onClick={() => {
          setDraft(''); gallery.setSearch(''); field.current?.focus();
        }}>{t('catalog:reset')}</button>}
      </EmptyState>}
    {gallery.page.next !== null && <button className="secondary" disabled={gallery.loading} onClick={gallery.loadMore}>{t('home:more')}</button>}
  </section>;
}
