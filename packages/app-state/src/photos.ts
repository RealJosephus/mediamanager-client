import type { SourceListMember, SourcePhotoAlbumEntry, SourcePhotoEntry, SourcePhotoPage } from '@mediamanager/plugin-sdk';
import { formatDateShort, formatMeasurement, formatWallClockTime, type HourCyclePreference } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useLibraryPath } from './library-path.ts';
import { cardKey, type CatalogCard, type HomeClient, type LibraryHome } from './home.ts';
import type { useCatalogPages } from './catalog.ts';

export type PhotoSource = Pick<HomeClient, 'photo'> & {
  browsePhotos(search: string, offset: number, slotId: string, albumId?: string, signal?: AbortSignal): Promise<SourcePhotoPage>;
};
type PhotoRoute = { album?: SourcePhotoAlbumEntry; search: string };
const photoRoot = (): PhotoRoute => ({ search: '' });

export type Slide = {
  key: string; id: string; title: string; slotId?: string; photo?: SourcePhotoEntry;
  file?: { size: number; lastModified: number }; directory?: string;
};
export type PhotoFeed = {
  slides: Slide[];
  client?: Pick<HomeClient, 'photo'>;
  refresh?(entry: SourcePhotoEntry): Promise<void>;
  acquire?(slide: Slide): { photo: SourcePhotoEntry; release(): void };
  loading?: boolean;
  more?(): void;
  retry?(): void;
  wrap?: boolean;
};

function catalogSlides(entries: CatalogCard[]) {
  return entries.filter(entry => entry.card.kind === 'photo').map(entry => ({
    key: cardKey(entry), id: entry.card.id, title: entry.card.title, slotId: entry.slot.slotId,
  }));
}
export function catalogPhotos(client: HomeClient, pages: ReturnType<typeof useCatalogPages>): PhotoFeed {
  return { client, slides: catalogSlides(pages.entries), loading: !!pages.pending.length,
    more: !pages.mixed && pages.more.length ? pages.loadMore : undefined,
    retry: pages.failed.length ? () => pages.failed.forEach(pages.retry) : undefined };
}
export function homePhotos(client: HomeClient, home: LibraryHome, selected: CatalogCard): PhotoFeed {
  const match = home.rows.find(row => row.entries.includes(selected))
    ?? home.rows.find(row => row.entries.some(entry => cardKey(entry) === cardKey(selected)));
  return { client, slides: catalogSlides(match?.entries ?? []), loading: !!match?.pending.length,
    more: match?.more.length ? () => match.more.forEach(home.request) : undefined,
    retry: match?.failed.length ? () => match.failed.forEach(home.request) : undefined };
}
export function memberSlides(slotId: string, members: readonly SourceListMember[]): Slide[] {
  return members.filter(({ card }) => card.kind === 'photo').map(({ card, index }) => ({
    key: String(index), id: card.id, title: card.title, slotId,
  }));
}

export function usePhotoLibrary(client: PhotoSource, slotId: string, editing = false) {
  const read = useCallback((route: PhotoRoute, offset: number, signal: AbortSignal) =>
    client.browsePhotos(route.search, offset, slotId, route.album?.id, signal), [client, slotId]);
  const { browse, page, push, update } = useLibraryPath(slotId, photoRoot, read, true, undefined, editing);
  const [selection, select] = useState<string>();
  const feed: PhotoFeed = {
    loading: browse.loading, more: browse.canLoadMore ? browse.loadMore : undefined, retry: browse.failed ? browse.retry : undefined,
    slides: page.entries.filter(entry => entry.kind === 'photo').map(photo => ({ key: photo.id, id: photo.id, title: photo.title, slotId, photo })),
    async refresh(entry) {
      try {
        const fresh = await client.photo(slotId, entry.id);
        if (fresh.kind !== 'photo' || fresh.id !== entry.id) throw Error('response');
        update(entry, fresh);
      } catch (reason) {
        // A browse-only source can retry the image it supplied with the page.
        if (!(reason instanceof Error && reason.message === 'unsupported')) throw reason;
      }
    },
  };
  return {
    ...browse, page, feed, selection, select,
    openAlbum(album: SourcePhotoAlbumEntry, scrollTop?: number) { push({ album, search: '' }, album, scrollTop); },
  };
}

export function slideLocation(slides: Slide[], key: string, prior: number) {
  const match = slides.findIndex(slide => slide.key === key);
  return match < 0 ? Math.min(prior, slides.length - 1) : match;
}

export function photoFacts(photo?: SourcePhotoEntry, locale?: string, hourCycle: HourCyclePreference = 'auto') {
  const result: [`player:photo${'Camera' | 'Software' | 'Dimensions' | 'Taken' | 'Created' | 'Exposure' | 'Focal' | 'Aperture' | 'Shutter' | 'Iso'}`, string][] = [];
  if (!photo) return result;
  const { cameraMake, cameraModel, software, width, height, takenAt, createdAt, exposureSeconds, apertureValue, shutterSpeedValue, focalLengthMm, iso } = photo;
  const camera = [cameraMake && !cameraModel?.startsWith(cameraMake) ? cameraMake : undefined, cameraModel].filter(Boolean).join(' ');
  if (camera) result.push(['player:photoCamera', camera]);
  const metric = (value: number) => formatMeasurement(value, locale);
  const stamp = takenAt || createdAt;
  if (stamp) {
    const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(stamp);
    const date = new Date(dateOnly ? stamp + 'T12:00:00' : stamp);
    if (Number.isFinite(date.getTime())) result.push([takenAt ? 'player:photoTaken' : 'player:photoCreated',
      [formatDateShort(date, locale), !dateOnly && formatWallClockTime(date, locale, hourCycle)].filter(Boolean).join(' · ')]);
  }
  if (width && height) result.push(['player:photoDimensions', metric(width) + ' × ' + metric(height)]);
  if (focalLengthMm) result.push(['player:photoFocal', metric(focalLengthMm) + ' mm']);
  if (exposureSeconds) {
    const reciprocal = 1 / exposureSeconds;
    result.push(['player:photoExposure', (reciprocal > 1 && Number.isInteger(reciprocal)
      ? metric(1) + '/' + metric(reciprocal) : metric(exposureSeconds)) + ' s']);
  }
  if (apertureValue !== undefined) result.push(['player:photoAperture', metric(apertureValue)]);
  if (shutterSpeedValue !== undefined) result.push(['player:photoShutter', metric(shutterSpeedValue)]);
  if (iso) result.push(['player:photoIso', metric(iso)]);
  if (software) result.push(['player:photoSoftware', software]);
  return result;
}

// A pending advance belongs to a particular slide. A prefetch alone never changes the selection.
export function usePhotoViewer(feed: PhotoFeed, first: string) {
  const { formatLocale, hourCycle } = useDeviceFormats();
  const { slides, client, acquire, loading, more, retry, wrap } = feed;
  const [selection, select] = useState({ key: first, index: 0 });
  const index = slideLocation(slides, selection.key, selection.index);
  const slide = slides[index], key = slide?.key, next = slides[index + 1], previous = slides[index - 1];
  // A playlist position can be reused by another item or another account.
  const identity = slide && JSON.stringify([slide.slotId, slide.key, slide.id]);
  const [waiting, wait] = useState<string>();
  const [mode, setMode] = useState<'visible' | 'hidden' | 'playing'>('visible');
  const playing = mode === 'playing', chrome = mode === 'visible';
  const [details, info] = useState(false);
  const [imageAttempt, loadImage] = useState(0);
  const [resolved, resolve] = useState<{ key: string; photo?: SourcePhotoEntry }>();
  const [loaded, ready] = useState<{ key: string; url: string; error: boolean; width?: number; height?: number }>();
  const [refreshing, setRefreshing] = useState<SourcePhotoEntry>();
  const updating = !!refreshing && refreshing === slide?.photo;
  const photo = updating ? undefined : slide?.photo ?? (resolved?.key === identity ? resolved?.photo : undefined);
  const settled = !!photo && loaded?.key === identity && loaded?.url === photo.imageUrl;
  const broken = settled ? loaded?.error : !updating && !!slide && !photo && (resolved?.key === identity || !acquire && (!client || !slide.slotId));
  const loop = wrap && slides.length > 1;
  const hasNext = !!(next || more || loading || loop);
  const failed = !!retry && !next;

  useEffect(() => {
    if (slide && (selection.key !== slide.key || selection.index !== index)) select({ key: slide.key, index });
  }, [key, index]);
  useEffect(() => {
    if (!slide || !identity || slide.photo) return;
    if (acquire) {
      try {
        const lease = acquire(slide);
        resolve({ key: identity, photo: lease.photo });
        return () => lease.release();
      } catch { resolve({ key: identity }); return; }
    }
    if (!client || !slide.slotId) return;
    let active = true;
    const token = identity;
    void client.photo(slide.slotId, slide.id).then(value => {
      if (active) resolve({ key: token, photo: value.id === slide.id ? value : undefined });
    }, () => { if (active) resolve({ key: token }); });
    return () => { active = false; };
  }, [client, acquire, identity, slide?.photo, imageAttempt]);
  useEffect(() => {
    if (slide && index + 3 >= slides.length && !loading && !retry) more?.();
  }, [key, index, slides.length, loading, retry, more]);
  function pause() {
    // Interrupting a slideshow reveals its controls. Preserve an explicitly hidden toolbar.
    setMode(current => current === 'playing' ? 'visible' : current);
    wait(undefined);
  }
  function advance(direction: -1 | 1) {
    const target = slides[index + direction] ?? (loop ? slides[direction === 1 ? 0 : slides.length - 1] : undefined);
    if (target) {
      wait(undefined); ready(undefined); resolve(undefined);
      select({ key: target.key, index: slides.indexOf(target) });
    } else if (direction === 1 && !failed && (more || loading)) wait(identity);
    else pause();
  }
  useEffect(() => {
    if (!waiting) return;
    if (waiting !== identity || failed || !hasNext) pause();
    else if (next) advance(1);
  }, [identity, waiting, next?.key, failed, hasNext]);
  const tick = useRef(() => advance(1));
  tick.current = () => advance(1);
  useEffect(() => {
    if (!playing || waiting || !(settled || broken)) return;
    if (!hasNext || failed) { pause(); return; }
    const timer = setTimeout(() => tick.current(), 5000);
    return () => clearTimeout(timer);
  }, [playing, waiting, identity, settled, broken, failed, hasNext]);
  const currentImage = useRef({ identity, photo });
  currentImage.current = { identity, photo };
  function mark(error: boolean, width?: number, height?: number) {
    if (identity && photo && currentImage.current.identity === identity && currentImage.current.photo === photo) {
      ready({ key: identity, url: photo.imageUrl, error, width, height });
    }
  }
  return { slide, index, photo, broken, pending: !settled && !broken, mark, chrome, details, playing, pause, waiting, failed,
    sequence: slides.length > 1 || hasNext || failed,
    previous: !!(previous || loop), next: !failed && hasNext, facts: photoFacts(photo && settled && (!photo.width || !photo.height)
      ? { ...photo, width: loaded?.width, height: loaded?.height } : photo, formatLocale, hourCycle),
    step(direction: -1 | 1) { pause(); advance(direction); },
    jumpToEdge(end: boolean) {
      pause();
      const position = end ? slides.length - 1 : 0, target = slides[position];
      if (!target || target.key === key) return;
      ready(undefined); resolve(undefined);
      select({ key: target.key, index: position });
    },
    toggleChrome() { wait(undefined); info(false); setMode(chrome ? 'hidden' : 'visible'); },
    toggleDetails() { wait(undefined); info(value => !value); setMode('visible'); },
    togglePlayback() {
      if (playing) pause();
      else if (hasNext && !failed) { info(false); setMode('playing'); }
    },
    reload: broken && (slide?.photo || client && slide?.slotId) ? () => {
      pause();
      if (slide?.photo && feed.refresh) {
        const entry = slide.photo;
        setRefreshing(entry);
        void feed.refresh(entry).then(() => {
          ready(current => current && current.key === identity && current.url === entry.imageUrl ? undefined : current);
        }, () => { /* Keep the failed image and its reload action. */ })
          .finally(() => setRefreshing(current => current === entry ? undefined : current));
        return;
      }
      ready(undefined); resolve(undefined);
      loadImage(attempt => attempt + 1);
    } : undefined,
    retry() { if (!loading) { pause(); retry?.(); } },
  };
}

export type Point = { x: number; y: number };
export type PhotoTransform = Point & { scale: number };
export const fitPhoto: PhotoTransform = { x: 0, y: 0, scale: 1 };

type PhotoBounds = { width: number; height: number };
const fittedWidth = (view: PhotoBounds, aspect: number) => Math.min(view.width, view.height * aspect);

function constrainPhoto(view: PhotoBounds, aspect: number, { x, y, scale }: PhotoTransform): PhotoTransform {
  const width = fittedWidth(view, aspect) * scale;
  function clamp(value: number, extent: number) {
    const edge = Math.max(0, extent / 2);
    return edge ? Math.max(-edge, Math.min(edge, value)) : 0;
  }
  return { scale, x: clamp(x, width - view.width), y: clamp(y, width / aspect - view.height) };
}

/** Preserve the point under the center of the viewport, within the new pan limits. */
export function resizePhoto(previous: PhotoBounds, view: PhotoBounds, aspect: number, initial: PhotoTransform) {
  if (initial.scale === 1 || !(aspect > 0) || !previous.width || !previous.height || !view.width || !view.height) return initial;
  const ratio = fittedWidth(view, aspect) / fittedWidth(previous, aspect);
  return constrainPhoto(view, aspect, { scale: initial.scale, x: initial.x * ratio, y: initial.y * ratio });
}

export function transformPhoto(view: PhotoBounds, aspect: number,
  initial: PhotoTransform, from: Point, to: Point, factor: number): PhotoTransform {
  const scale = Math.max(1, Math.min(8, initial.scale * factor));
  if (scale === 1 || !(aspect > 0) || !view.width || !view.height) return fitPhoto;
  function offset(size: number, axis: 'x' | 'y') {
    return to[axis] - size / 2 - (from[axis] - size / 2 - initial[axis]) * scale / initial.scale;
  }
  return constrainPhoto(view, aspect, { scale, x: offset(view.width, 'x'), y: offset(view.height, 'y') });
}
