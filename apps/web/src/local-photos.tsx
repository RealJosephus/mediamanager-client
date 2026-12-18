import { useMemo, useRef, useState } from 'react';
import type { PhotoFeed, Slide } from '@mediamanager/app-state/photos';
import { localPhoto } from '@mediamanager/libmedia-custom/local-library';
import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { Icon } from './icon';
import { PhotoGrid } from './photo-grid';
import { LibraryHeading } from './library-heading';
import { LibrarySearchFields, useSearchResultFocus } from './library-search';
import { Modal } from './modal';
import { ChoiceMenu } from './selection-controls';
import { PhotoLightbox, restoreThumbnail } from './photo-lightbox';
import './local-photos.css';

export const photoTypes = 'image/jpeg,image/png,image/webp,image/gif,image/avif,image/bmp,image/heic,image/heif,image/tiff,.jfif';

function album(files: readonly File[]) {
  const entries = files.map((file, i) => {
    const path = file.webkitRelativePath || file.name;
    return { file, path, directory: path.slice(0, Math.max(0, path.lastIndexOf('/'))),
      key: 'photo-' + i, id: String(i), title: file.name };
  });
  const folders = [...new Set(entries.map(entry => entry.directory).filter(Boolean))];
  function acquire(slide: Slide) {
    const file = files[Number(slide.id)]!;
    const imageUrl = URL.createObjectURL(file);
    return { photo: { kind: 'photo' as const, id: slide.id, title: slide.title, imageUrl },
      release() { URL.revokeObjectURL(imageUrl); } };
  }
  return { entries, folders, acquire };
}

export function useLocalPhotos(onError: (message: string) => void, beforeOpen?: () => void) {
  const t = useMessages(), input = useRef<HTMLInputElement>(null), root = useRef<HTMLUListElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const focusResult = useSearchResultFocus(field, root, false);
  const [collection, setCollection] = useState(() => album([]));
  const { collator } = useDeviceFormats();
  const folders = useMemo(() => [...collection.folders].sort(collator.compare), [collection, collator]);
  const [visible, show] = useState(false), [first, select] = useState<string>();
  const [folder, setFolder] = useState(''), [query, search] = useState('');
  const slides = useMemo(() => {
    if (!visible) return collection.entries;
    const term = query.trim().toLocaleLowerCase();
    return collection.entries.filter(entry => (!folder || entry.directory === folder) && entry.path.toLocaleLowerCase().includes(term));
  }, [collection, visible, folder, query]);
  const feed: PhotoFeed = { slides, acquire: collection.acquire };
  function reset() {
    search(''); setFolder('');
    field.current?.focus({ preventScroll: true });
  }
  function replace(files: File[], display: boolean) {
    const next = album(files);
    setCollection(next); setFolder(''); search(''); select(undefined);
    show(display && files.length > 1);
    if (display && files.length === 1) select(next.entries[0]!.key);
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
        {folders.length > 0 && <ChoiceMenu<string> label={t('player:photoFolders')} hideLabel value={folder}
          choices={[{ value: '', label: t('player:allPhotos') }, ...folders.map(path => ({ value: path, label: path }))]}
          onChange={setFolder} />}
      </div>
      <div className="local-photo-results">
        <PhotoGrid entries={slides} root={root} select={entry => select(entry.key)} reset={reset} />
      </div>
    </Modal>}
    {first && <PhotoLightbox feed={feed} first={first} close={(key, index) => {
      select(undefined);
      if (visible) restoreThumbnail(root.current, key, index);
    }} />}
  </>;
  return { controls, replace, open, items };
}
