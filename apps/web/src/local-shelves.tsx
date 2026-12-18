import { useDeviceFormats, useMessages } from '@mediamanager/i18n/react';
import { useEffect, useRef } from 'react';
import { CatalogRail, HomeHeading } from './catalog-rail';
import { Icon } from './icon';
import { MediaFileRow } from './media-file-list';
import { formatBytes } from './download-size';
import type { LocalSearchItem } from './search-sources';

const shelves = ['videos', 'songs', 'books', 'photos'] as const;
const icons = { videos: 'film', songs: 'music', books: 'book-open', photos: 'photo' } as const;

function localFileCaption(item: LocalSearchItem) {
  const folder = item.title.slice(0, Math.max(0, item.title.lastIndexOf('/')));
  return { name: item.file?.name ?? item.title, folder };
}

export function LocalFileRow({ item, disabled }: { item: LocalSearchItem; disabled?: boolean }) {
  const { formatLocale } = useDeviceFormats();
  const { name, folder } = localFileCaption(item);
  return <MediaFileRow itemKey={'local:' + item.key} readerEntry={item.group === 'books' ? item.key : undefined}
    title={name} subtitle={folder || (item.file?.size ? formatBytes(item.file.size, formatLocale) : undefined)}
    artwork={<span className="local-file-thumb"><LocalArtwork item={item} size={21} /></span>}
    action={{ disabled, title: item.title, onClick: event => {
      // WebKit does not focus a button on pointer activation. Readers need the exact return target.
      event.currentTarget.focus({ preventScroll: true });
      item.open();
    } }} />;
}

function LocalArtwork({ item, size = 32 }: { item: LocalSearchItem; size?: number }) {
  return <>
    <Icon name={icons[item.group]} size={size} />
    {item.file && (item.group === 'photos' || item.group === 'videos') &&
      <LocalStill file={item.file} photo={item.group === 'photos'} />}
  </>;
}

// Keep only a small still for visible files. No session, network request or autoplay.
function LocalStill({ file, photo }: { file: File; photo: boolean }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    let release: (() => void) | undefined;
    const observer = new IntersectionObserver(([entry]) => {
      release?.();
      if (!entry?.isIntersecting) {
        canvas.width = canvas.height = 0;
        canvas.hidden = true;
        return;
      }
      const url = URL.createObjectURL(file);
      const media = photo ? new Image() : document.createElement('video');
      const complete = photo ? 'load' : 'loadeddata';
      function draw() {
        const w = media instanceof HTMLImageElement ? media.naturalWidth : media.videoWidth;
        const h = media instanceof HTMLImageElement ? media.naturalHeight : media.videoHeight;
        try {
          if (!w || !h) return;
          const ratio = Math.min(1, 640 / Math.max(w, h));
          canvas.width = Math.max(1, Math.round(w * ratio));
          canvas.height = Math.max(1, Math.round(h * ratio));
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.drawImage(media, 0, 0, canvas.width, canvas.height);
          canvas.hidden = false;
        } finally { dispose(); }
      }
      const deadline = window.setTimeout(dispose, 5000);
      function dispose() {
        window.clearTimeout(deadline);
        media.removeEventListener(complete, draw);
        media.removeEventListener('error', dispose);
        media.removeAttribute('src');
        if (media instanceof HTMLVideoElement) media.load();
        URL.revokeObjectURL(url);
        release = undefined;
      }
      release = dispose;
      media.addEventListener(complete, draw);
      media.addEventListener('error', dispose);
      if (media instanceof HTMLVideoElement) { media.muted = true; media.playsInline = true; media.preload = 'auto'; }
      media.src = url;
    }, { rootMargin: '120px' });
    observer.observe(canvas.parentElement!);
    return () => { observer.disconnect(); release?.(); canvas.hidden = true; canvas.width = canvas.height = 0; };
  }, [file, photo]);
  return <canvas hidden ref={ref} aria-hidden="true" />;
}

export function LocalShelves({ items, openPhotos }: { items: readonly LocalSearchItem[]; openPhotos?(): void }) {
  const t = useMessages();
  return shelves.map(group => {
    const entries = items.filter(item => item.group === group);
    if (!entries.length) return null;
    const files = group === 'books' || group === 'songs';
    return <section className="home-row local-shelf" key={group} aria-label={t(`catalog:${group}`)}>
      <HomeHeading title={t(`catalog:${group}`)} onOpen={group === 'photos' ? openPhotos : undefined}>
        <small>{entries.length}</small>
      </HomeHeading>
      <CatalogRail shape={files ? undefined : 'landscape'} files={files} count={entries.length}>
        {files ? entries.map(item => <LocalFileRow key={item.key} item={item} />) : entries.map(item => {
          const { name, folder } = localFileCaption(item);
          return <div key={item.key} className="media-card">
            <button type="button" className="card-link" title={item.title} onClick={item.open}>
              <span className="card-art">
                <LocalArtwork item={item} />
              </span>
              <span className="card-caption"><bdi>{name}</bdi>{folder && <small dir="auto">{folder}</small>}</span>
            </button>
          </div>;
        })}
      </CatalogRail>
    </section>;
  });
}
