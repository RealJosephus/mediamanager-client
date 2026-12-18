import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { PhotoFeed, Slide } from '@mediamanager/app-state/photos';
import { localPhoto } from '@mediamanager/libmedia-custom/local-library';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import { PhotoGrid } from './photo-grid';
import { LibraryHeading } from './library-heading';
import { EmptySearch, LibrarySearchFields, useSearchResultFocus } from './library-search';
import { Modal } from './modal';
import { ChoiceMenu } from './selection-controls';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import './local-photos.css';

export const photoTypes = 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp,image/heic,image/heif,image/tiff,.jfif';

const photoKey = (index: number) => 'photo-' + index;

function album(files: readonly File[], collator: Intl.Collator) {
  const entries = files.map((file, i) => {
    const path = file.webkitRelativePath || file.name;
    return { file, path, directory: path.slice(0, Math.max(0, path.lastIndexOf('/'))),
      key: photoKey(i), id: String(i), title: file.name };
  });
  // Directory traversal order differs by browser. Keep an explicit file selection in picker order.
  if (entries.every(entry => entry.directory)) {
    entries.sort((a, b) => collator.compare(a.directory, b.directory) || collator.compare(a.title, b.title));
  }
  const folders = [...new Set(entries.map(entry => entry.directory).filter(Boolean))].sort(collator.compare);
  // Keep the full relative path for selection and details. In a grid of sibling
  // folders, use the limited caption space for the part that distinguishes them.
  const prefix = (folders[0] ?? '').split('/')[0] + '/';
  const skip = folders.length > 1 && folders.every(path => path.startsWith(prefix)) ? prefix.length : 0;
  function acquire(slide: Slide) {
    const file = files[Number(slide.id)]!;
    const imageUrl = URL.createObjectURL(file);
    return { photo: { kind: 'photo' as const, id: slide.id, title: slide.title, imageUrl },
      release() { URL.revokeObjectURL(imageUrl); } };
  }
  return { entries, folders, skip, acquire };
}

export function useLocalPhotos(onError: (message: string) => void, beforeOpen?: () => void) {
  const t = useMessages(), input = useRef<HTMLInputElement>(null), root = useRef<HTMLUListElement>(null);
  const field = useRef<HTMLInputElement>(null), results = useRef<HTMLDivElement>(null);
  const focusResult = useSearchResultFocus(field, root, false);
  const { collator } = useDeviceFormats();
  const [files, setFiles] = useState<readonly File[]>([]);
  const collection = useMemo(() => album(files, collator), [files, collator]);
  const { folders } = collection;
  const [visible, show] = useState(false), [first, select] = useState<string>();
  const [folder, setFolder] = useState(''), [query, search] = useState('');
  const slides = useMemo(() => {
    if (!visible) return collection.entries;
    const term = query.trim().toLocaleLowerCase();
    return collection.entries.filter(entry => (!folder || entry.directory === folder) && entry.path.toLocaleLowerCase().includes(term));
  }, [collection, visible, folder, query]);
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = 0;
  }, [slides]);
  const feed: PhotoFeed = { slides, acquire: collection.acquire };
  function replace(files: File[], display: boolean) {
    setFiles(files); setFolder(''); search('');
    show(display && files.length > 1);
    select(display && files.length === 1 ? photoKey(0) : undefined);
  }
  function open() {
    if (!collection.entries.length) { input.current?.click(); return; }
    beforeOpen?.(); show(true);
  }
  const items = useMemo(() => collection.entries.map(({ key, path, file }) => ({
    key, file, title: path, group: 'photos' as const, open() { beforeOpen?.(); select(key); },
  })), [collection, beforeOpen]);
  const controls = <>
    <input ref={input} type="file" multiple accept={photoTypes} className="hidden" aria-label={t('player:photoFiles')}
      onChange={({ currentTarget }) => {
        const files = Array.from(currentTarget.files ?? []);
        currentTarget.value = '';
        if (!files.length) return;
        if (!files.every(localPhoto)) { onError(t('player:photoUnsupported')); return; }
        beforeOpen?.(); onError(''); replace(files, true);
      }} />
    {visible && <Modal title={t('player:localPhotos')} className="local-photo-album" hideTitle dismissOnBackdrop onCancel={() => show(false)}>
      <LibraryHeading dialog title={t('player:localPhotos')} action={{ run: () => show(false) }}>
        <button className="primary" title={t('player:openPhotos')} aria-label={t('player:openPhotos')} onClick={() => input.current?.click()}>
          <Icon name="folder" size={18} /><span>{t('player:openPhotos')}</span>
        </button>
      </LibraryHeading>
      <div className="local-photo-actions">
        <form className="library-search" role="search" onSubmit={event => {
          event.preventDefault();
          focusResult(true);
        }}>
          <LibrarySearchFields shortcut ref={field} label={t('player:searchPhotos')} value={query} onChange={search} />
        </form>
        {folders.length > 0 && <ChoiceMenu<string> label={t('player:photoFolders')} hideLabel triggerIcon="folder" value={folder}
          choices={[{ value: '', label: t('player:allPhotos'), triggerLabel: t('catalog:all') }, ...folders.map(path => ({
            value: path, label: path, triggerLabel: path.slice(collection.skip),
          }))]}
          onChange={setFolder} />}
      </div>
      <div className="local-photo-results" ref={results}>
        {!slides.length && query.trim() ? <EmptySearch title={t('player:emptyPhotos')} field={field} change={search} />
          : <PhotoGrid entries={slides} root={root} select={entry => select(entry.key)}
            subtitle={!folder && folders.length > 1 ? entry => entry.directory.slice(collection.skip) : undefined} />}
      </div>
    </Modal>}
    {first && <PhotoLightbox feed={feed} first={first} close={(key, index) => {
      select(undefined);
      if (visible) restoreThumbnail(root.current, key, index);
    }} />}
  </>;
  return { controls, replace, open, items };
}
