import { useMessages } from '@mediamanager/i18n/react';
import type { SourcePhotoPage } from '@mediamanager/plugin-sdk';
import { useEffect, useLayoutEffect, useRef, type ComponentProps, type ReactNode, type RefObject } from 'react';
import { observePanelSize } from './anchored-panel';
import { EmptyState } from './empty-state';
import { EmptySearch } from './library-search';
import { moveInGrid } from './gamepad-navigation';
import { Icon } from './icon';
import { MediaImage } from './media-image';
import './photo-grid.css';

type LocalEntry = { key: string; path: string; title: string; file: File };
type Entry = LocalEntry | SourcePhotoPage['entries'][number];

export function PhotoResults({ children, resetOn, pane }: { children: ReactNode; resetOn: unknown; pane?: RefObject<HTMLDivElement | null> }) {
  const local = useRef<HTMLDivElement>(null);
  const results = pane ?? local;
  useLayoutEffect(() => { results.current!.scrollTop = 0; }, [resetOn]);
  useLayoutEffect(() => {
    const pane = results.current!;
    const reveal = () => {
      const focused = document.activeElement;
      if (!focused || !pane.contains(focused)) return;
      focused.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      // When both bars cannot share the top row, the page also scrolls above the fixed tabs.
      pane.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    };
    const stop = observePanelSize(reveal, pane);
    pane.addEventListener('focusin', reveal);
    return () => { stop(); pane.removeEventListener('focusin', reveal); };
  }, []);
  return <div className="photo-results" ref={results}>{children}</div>;
}

export function PhotoGrid<T extends Entry>({ entries, root, select, subtitle, filter, action }: {
  entries: readonly T[]; root: RefObject<HTMLUListElement | null>; select(entry: T): void;
  filter?: Omit<ComponentProps<typeof EmptySearch>, 'title'>;
  subtitle?(entry: T): string;
  action?(entry: T, index: number): ReactNode;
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
  if (!entries.length) return filter ? <EmptySearch title={t('player:emptyPhotos')} {...filter} />
    : <EmptyState icon="photo" title={t('player:emptyPhotos')} />;

  return <ul ref={root} className="library-photo-grid" data-choice-grid="" onKeyDown={moveInGrid}>
    {entries.map((entry, index) => {
      const local = 'file' in entry;
      const album = !local && entry.kind === 'album';
      const id = local ? entry.key : entry.id;
      const context = subtitle?.(entry);
      return <li key={(album ? 'album:' : 'photo:') + id}>
        <button type="button" className="photo-open" title={local ? entry.path : entry.title} data-slide={album ? undefined : id}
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
        {action?.(entry, index)}
      </li>;
    })}
  </ul>;
}
