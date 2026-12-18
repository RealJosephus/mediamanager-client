import { useMessages } from '@mediamanager/i18n/react';
import type { SourcePhotoPage } from '@mediamanager/plugin-sdk';
import { useEffect, type RefObject } from 'react';
import { EmptyState } from './empty-state';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import './photo-grid.css';

type LocalEntry = { key: string; path: string; title: string; file: File };
type Entry = LocalEntry | SourcePhotoPage['entries'][number];

export function PhotoGrid<T extends Entry>({ entries, root, select, reset, subtitle }: {
  entries: readonly T[]; root: RefObject<HTMLUListElement | null>; select(entry: T): void; reset?(): void;
  subtitle?(entry: T): string;
}) {
  const t = useMessages();
  // Only lease object URLs near the viewport. Server artwork uses MediaImage's own lazy loading.
  useEffect(() => {
    const grid = root.current;
    if (!grid || !entries[0] || !('file' in entries[0])) return;
    const urls = new Map<HTMLImageElement, string>();
    function release(image: HTMLImageElement) {
      const url = urls.get(image);
      if (!url) return;
      image.removeAttribute('src');
      delete image.dataset.failed;
      URL.revokeObjectURL(url);
      urls.delete(image);
    }
    const observer = new IntersectionObserver(records => {
      for (const record of records) {
        const image = record.target as HTMLImageElement;
        if (!record.isIntersecting) { release(image); continue; }
        if (urls.has(image)) continue;
        const entry = entries[Number(image.dataset.index)];
        if (!entry || !('file' in entry) || !grid.contains(image)) continue;
        const url = URL.createObjectURL(entry.file);
        urls.set(image, url);
        image.src = url;
      }
    }, { rootMargin: '200px' });
    grid.querySelectorAll('img').forEach(image => observer.observe(image));
    return () => { observer.disconnect(); urls.forEach((_, image) => release(image)); };
  }, [entries, root]);
  if (!entries.length) return <EmptyState icon={reset ? 'search' : 'photo'} title={t('player:emptyPhotos')}>
    {reset && <button type="button" className="secondary" onClick={reset}>{t('catalog:reset')}</button>}
  </EmptyState>;

  return <ul ref={root} className="library-photo-grid">
    {entries.map((entry, index) => {
      const local = 'file' in entry;
      const album = !local && entry.kind === 'album';
      const id = local ? entry.key : entry.id;
      const context = subtitle?.(entry);
      return <li key={(album ? 'album:' : 'photo:') + id}>
        <button type="button" title={local ? entry.path : entry.title} data-slide={album ? undefined : id}
          data-album={album ? id : undefined} onClick={() => select(entry)}>
          <span className="library-photo-thumbnail">
            {local ? <>
              <img alt="" decoding="async" data-index={index} onError={event => {
                if (event.currentTarget.hasAttribute('src')) event.currentTarget.dataset.failed = 'true';
              }} />
              <Icon name="photo" />
            </> : <MediaImage variant="card" lazy src={entry.thumbnailUrl} fallback={<Icon name={album ? 'folder' : 'photo'} />} />}
          </span>
          <span className="photo-caption">
            {album && <Icon name="folder" size={16} />}
            <bdi>{entry.title}</bdi>
            {album && <span className="sr-only">{t('player:photoAlbum')}</span>}
          </span>
          {context && <bdi className="photo-directory">{context}</bdi>}
        </button>
      </li>;
    })}
  </ul>;
}
