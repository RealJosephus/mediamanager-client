import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { LibraryHeading } from './library-heading';
import { PhotoGrid } from './photo-grid';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { BrowseSearch } from './library-search';

export function LibraryPhotos({ source, slots, currentSlot, close }: {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string; close(): void;
}) {
  const [chosen, setChosen] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === chosen) ?? slots[0];
  const load: LoadPhotos = useCallback((...args) => source.call('browsePhotos', ...args), [source]);
  if (!slot) return null;
  return <PhotoBrowser key={slot.slotId} slot={slot} slots={slots} load={load} choose={setChosen} close={close} />;
}

function PhotoBrowser({ slot, slots, load, choose, close }: {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; load: LoadPhotos; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const gallery = usePhotoLibrary(load, slot.slotId);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returning = useRef<string | undefined>(undefined);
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
    <BrowseSearch shortcut field={field} results={grid} label={t('player:searchPhotos')} draft={draft} change={setDraft}
      query={gallery.search} loading={gallery.loading} failed={gallery.failed}
      search={text => gallery.failed && text === gallery.search ? gallery.retry() : gallery.setSearch(text)} />
    {(!!gallery.page.entries.length || !gallery.loading && !gallery.failed) &&
      <PhotoGrid entries={gallery.page.entries} root={grid} select={entry => {
        if (entry.kind === 'photo') gallery.select(entry.id);
        else { setDraft(''); gallery.openAlbum(entry); }
      }} reset={gallery.search ? () => {
        setDraft(''); gallery.setSearch(''); field.current?.focus();
      } : undefined} />}
    {gallery.failed ? <div role="alert" className="catalog-notice"><span>{t('library:requestError')}</span>
      <button className="secondary" onClick={gallery.retry}>{t('common:retry')}</button></div>
      : gallery.loading ? <p role="status">{t('library:loading')}</p>
      : gallery.page.next !== null && <button className="secondary" onClick={gallery.loadMore}>{t('home:more')}</button>}
  </section>;
}
