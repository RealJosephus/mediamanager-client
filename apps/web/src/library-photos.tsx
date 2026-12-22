import { accountChoices } from '@mediamanager/app-state/accounts';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type PhotoSource } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { LibraryHeading } from './library-heading';
import { PageFooter } from './empty-state';
import { PhotoGrid, PhotoResults } from './photo-grid';
import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { BrowseSearch, restoreBrowsePosition, usePageAction } from './library-search';
import { fitViewport } from './window-appearance';

export function LibraryPhotos({ source, slots, currentSlot, close }: {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string; close(): void;
}) {
  const [chosen, setChosen] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === chosen) ?? slots[0];
  const client = useMemo<PhotoSource>(() => ({
    photo: source.home.photo,
    browsePhotos: (...args) => source.call('browsePhotos', ...args),
  }), [source]);
  if (!slot) return null;
  return <PhotoBrowser key={slot.slotId} slot={slot} slots={slots} client={client} choose={setChosen} close={close} />;
}

function PhotoBrowser({ slot, slots, client, choose, close }: {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; client: PhotoSource; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const gallery = usePhotoLibrary(client, slot.slotId);
  const view = useRef<HTMLElement>(null);
  useLayoutEffect(() => fitViewport(view.current!), []);
  const { route, draft, setDraft, canLoadMore } = gallery;
  const pane = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { action, request } = usePageAction(grid, gallery.loading, 'button', field, route);
  useLayoutEffect(() => {
    if (gallery.origin && pane.current && restoreBrowsePosition(pane.current, '.library-photo-grid button', gallery.origin)) return;
    heading.current?.focus();
  }, [route.album]);

  const back = gallery.nested ? gallery.back : close;
  useBackAction('page', back, gallery.nested ? 2 : 1);
  return <section ref={view} className="server-library library-page photo-library">
    {gallery.selection && <PhotoLightbox feed={gallery.feed} first={gallery.selection} close={(key, index) => {
      gallery.select(undefined); restoreThumbnail(grid.current, key, index);
    }} />}
    <LibraryHeading heading={heading} title={route.album?.title ?? t('player:photos')}
      action={{ label: t(gallery.nested ? 'player:backAlbums' : 'library:musicBack'), run: back }}>
      {slots.length > 1 && <ChoiceMenu<string> hideLabel label={t('library:activeSource')} value={slot.slotId}
        choices={accountChoices(slots)} onChange={choose} />}
    </LibraryHeading>
    <BrowseSearch shortcut field={field} results={grid} label={t('player:searchPhotos')} draft={draft} change={setDraft}
      query={route.search} loading={gallery.loading} failed={gallery.failed && !canLoadMore} search={gallery.search} />
    <PhotoResults pane={pane} resetOn={route}>
      {(!!gallery.page.entries.length || !gallery.loading && !gallery.failed && !canLoadMore) &&
        <PhotoGrid entries={gallery.page.entries} root={grid}
          filter={route.search ? { field, change: setDraft, reset: () => gallery.search('') } : undefined}
          select={entry => {
            if (entry.kind === 'photo') gallery.select(entry.id);
            else gallery.openAlbum(entry, pane.current?.scrollTop);
          }} />}
      <PageFooter ref={action} more={canLoadMore} loading={gallery.loading} emptyIcon="photo" className="photo-retry"
        error={gallery.failed ? t(canLoadMore ? 'player:photoMoreFailed' : 'player:photoLoadFailed') : undefined}
        retry={() => request(gallery.retry)} load={() => request(gallery.loadMore)} />
    </PhotoResults>
  </section>;
}
