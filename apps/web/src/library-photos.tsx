import { accountChoices } from '@mediamanager/app-state/accounts';
import type { EditMetadata } from '@mediamanager/app-state/admin';
import { useBackAction } from '@mediamanager/app-state/back-stack';
import { usePhotoLibrary, type PhotoSource } from '@mediamanager/app-state/photos';
import { useMessages } from '@mediamanager/i18n/react';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import { IconButton, LibraryHeading } from './library-heading';
import { PageFooter } from './empty-state';
import { PhotoGrid, PhotoResults } from './photo-grid';
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ConnectionSlot, openLibrarySource } from './library-source';
import { ChoiceMenu } from './selection-controls';
import { BrowseSearch, restoreBrowsePosition, usePageAction } from './library-search';
import { fitViewport } from './window-appearance';

type Editing = { editMetadata: EditMetadata; editor?: ReactNode };
const thumbnails = 'button:is([data-slide], [data-album])';

export function LibraryPhotos({ source, slots, currentSlot, close, ...editing }: Editing & {
  source: ReturnType<typeof openLibrarySource>; slots: readonly ConnectionSlot[]; currentSlot?: string; close(): void;
}) {
  const [chosen, setChosen] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === chosen) ?? slots[0];
  const client = useMemo<PhotoSource>(() => ({
    photo: source.home.photo,
    browsePhotos: (...args) => source.call('browsePhotos', ...args),
  }), [source]);
  if (!slot) return null;
  return <PhotoBrowser key={slot.slotId} slot={slot} slots={slots} client={client} choose={setChosen} close={close} {...editing} />;
}

function PhotoBrowser({ slot, slots, client, choose, close, editMetadata, editor }: Editing & {
  slot: ConnectionSlot; slots: readonly ConnectionSlot[]; client: PhotoSource; choose(slot: string): void; close(): void;
}) {
  const t = useMessages();
  const editing = !!editor;
  const gallery = usePhotoLibrary(client, slot.slotId, editing);
  const view = useRef<HTMLElement>(null);
  useLayoutEffect(() => { if (view.current) return fitViewport(view.current); }, [editing]);
  const { route, draft, setDraft, canLoadMore } = gallery;
  const pane = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const grid = useRef<HTMLUListElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const { action, request } = usePageAction(grid, gallery.loading, thumbnails, field, route);
  const returning = useRef<{ index: number; scrollTop?: number }>(undefined);
  useLayoutEffect(() => {
    if (editing) return;
    const origin = returning.current ?? gallery.origin;
    returning.current = undefined;
    if (origin && pane.current && restoreBrowsePosition(pane.current, thumbnails, origin)) return;
    heading.current?.focus();
  }, [route.album, editing]);

  const back = gallery.nested ? gallery.back : close;
  useBackAction('page', editing ? undefined : back, gallery.nested ? 2 : 1);
  if (editor) return editor;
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
          action={(entry, index) => {
            const edit = editMetadata(slot.slotId, entry.metadataPage, entry.title, entry.metadataPageLabel);
            return edit && <IconButton icon="edit" size={17} label={entry.metadataPageLabel || t('catalog:editMetadata')}
              aria-description={entry.title} onClick={() => {
                returning.current = { index, scrollTop: pane.current?.scrollTop };
                edit();
              }} />;
          }}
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
