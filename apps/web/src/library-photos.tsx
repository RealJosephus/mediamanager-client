import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type LoadPhotos } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, PhotoLoadError, restoreThumbnail } from './photo-lightbox';
import { LibraryHeading } from './library-heading';
import { LoadButton } from './empty-state';
import { PhotoGrid, PhotoResults } from './photo-grid';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { BrowseSearch } from './library-search';
import { focusAndReveal } from './gamepad-navigation';
import { fitViewport } from './window-appearance';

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
  const view = useRef<HTMLElement>(null);
  useLayoutEffect(() => fitViewport(view.current!), []);
  const [draft, setDraft] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const returning = useRef<string | undefined>(undefined);
  const action = useRef<HTMLButtonElement>(null);
  const requested = useRef<{ button: HTMLButtonElement; album?: string; query: string; index: number }>(undefined);
  function requestPage() {
    const button = action.current;
    if (!button || gallery.loading) return;
    button.focus({ preventScroll: true });
    requested.current = { button, album: gallery.albumId, query: gallery.search, index: gallery.page.entries.length };
    if (gallery.failed) gallery.retry();
    else gallery.loadMore();
  }
  useLayoutEffect(() => {
    const request = requested.current;
    if (!request || gallery.loading) return;
    requested.current = undefined;
    if (request.album !== gallery.albumId || request.query !== gallery.search ||
        document.activeElement !== request.button && document.activeElement !== document.body) return;
    const next = grid.current?.querySelectorAll('button')[request.index] ?? action.current ?? field.current;
    if (next) focusAndReveal(next);
  }, [gallery.loading, gallery.failed, gallery.albumId, gallery.search, gallery.page]);
  useLayoutEffect(() => {
    const id = returning.current;
    returning.current = undefined;
    const album = id && grid.current?.querySelector<HTMLButtonElement>('[data-album="' + CSS.escape(id) + '"]');
    if (album) focusAndReveal(album);
    else heading.current?.focus();
  }, [gallery.albumId]);

  const back = () => {
    const parent = gallery.backAlbum();
    if (parent) { setDraft(parent.search); returning.current = parent.id; }
    else close();
  };
  useBackAction('page', back, gallery.title ? 2 : 1);
  return <section ref={view} className="server-library library-page photo-library">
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
    <PhotoResults key={gallery.albumId} resetOn={gallery.search}>
      {(!!gallery.page.entries.length || !gallery.loading && !gallery.failed) &&
        <PhotoGrid entries={gallery.page.entries} root={grid}
          filter={gallery.search ? { field, change: setDraft, reset: () => gallery.setSearch('') } : undefined}
          select={entry => {
            if (entry.kind === 'photo') gallery.select(entry.id);
            else { setDraft(''); gallery.openAlbum(entry); }
          }} />}
      {gallery.failed ? <PhotoLoadError ref={action} more={gallery.page.next !== null} pending={gallery.loading} retry={requestPage} />
        : gallery.page.next !== null ? <LoadButton ref={action} pending={gallery.loading} load={requestPage} label={t('home:more')} />
        : gallery.loading && <p role="status">{t('library:loading')}</p>}
    </PhotoResults>
  </section>;
}
