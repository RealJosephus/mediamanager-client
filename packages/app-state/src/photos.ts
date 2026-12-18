import type { SourceListMember, SourcePhotoAlbumEntry, SourcePhotoEntry, SourcePhotoPage } from '@mediamanager/plugin-sdk';
import { formatDateShort, formatMeasurement, formatWallClockTime, type HourCyclePreference } from '@mediamanager/i18n';
import { useDeviceFormats } from '@mediamanager/i18n/react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { cardKey, type CatalogCard, type HomeClient, type LibraryHome } from './home.ts';
import type { useCatalogPages } from './catalog.ts';

export type LoadPhotos = (search: string, offset: number, slotId: string, albumId?: string) => Promise<SourcePhotoPage>;
const empty: SourcePhotoPage = { entries: [], next: null };

export type Slide = {
  key: string; id: string; title: string; slotId?: string; photo?: SourcePhotoEntry;
  file?: { size: number; lastModified: number }; directory?: string;
};
export type PhotoFeed = {
  slides: Slide[];
  client?: Pick<HomeClient, 'photo'>;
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

export function usePhotoLibrary(load: LoadPhotos, slotId: string) {
  const [trail, setTrail] = useState<readonly { album: SourcePhotoAlbumEntry; search: string; page: SourcePhotoPage }[]>([]);
  const restored = useRef(false);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(empty);
  const [selection, select] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const epoch = useRef(0);
  const parent = trail.at(-1);
  const album = parent?.album;

  const fetchPage = useCallback(async (offset: number, retrying = false) => {
    if (!slotId) return;
    const request = ++epoch.current;
    setLoading(true);
    if (!retrying) setFailed(false);
    try {
      const received = await load(search, offset, slotId, album?.id);
      if (request !== epoch.current) return;
      if (received.next !== null && (!Number.isSafeInteger(received.next) || received.next <= offset)) throw new Error('response');
      setFailed(false);
      setPage(previous => ({ next: received.next, entries: [...new Map(
        [...offset ? previous.entries : [], ...received.entries].map(entry => [entry.kind + ':' + entry.id, entry]),
      ).values()] }));
    } catch { if (request === epoch.current) setFailed(true); }
    finally { if (request === epoch.current) setLoading(false); }
  }, [load, slotId, search, album?.id]);

  useEffect(() => {
    select(undefined);
    if (restored.current) {
      restored.current = false;
      setLoading(false); setFailed(false);
    } else {
      setPage(empty);
      void fetchPage(0);
    }
    return () => { ++epoch.current; };
  }, [fetchPage]);

  function retry() { if (!loading) void fetchPage(page.next ?? 0, failed); }
  const feed: PhotoFeed = { loading, more: page.next !== null ? retry : undefined, retry: failed ? retry : undefined,
    slides: page.entries.filter(entry => entry.kind === 'photo').map(photo => ({ key: photo.id, id: photo.id, title: photo.title, photo })) };
  return {
    albumId: album?.id, title: album?.title, page, loading, failed, search, setSearch, feed, selection, select,
    openAlbum(entry: SourcePhotoAlbumEntry) {
      ++epoch.current;
      setSearch(''); setPage(empty); setTrail(previous => [...previous, { album: entry, search, page }]);
    },
    backAlbum() {
      if (!parent) return;
      // The parent can contain several pages. Keep the listing in this source's mounted view only.
      ++epoch.current;
      restored.current = true;
      setSearch(parent.search); setPage(parent.page); setTrail(previous => previous.slice(0, -1));
      return { id: parent.album.id, search: parent.search };
    },
    retry, loadMore() { if (page.next !== null) retry(); },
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
  const [waiting, wait] = useState<string>();
  const [mode, setMode] = useState<'visible' | 'hidden' | 'playing'>('visible');
  const playing = mode === 'playing', chrome = mode === 'visible';
  const [details, info] = useState(false);
  const [imageAttempt, loadImage] = useState(0);
  const [resolved, resolve] = useState<{ key: string; photo?: SourcePhotoEntry }>();
  const [loaded, ready] = useState<{ key: string; url: string; error: boolean; width?: number; height?: number }>();
  const photo = slide?.photo ?? (resolved?.key === key ? resolved?.photo : undefined);
  const settled = !!photo && loaded?.key === key && loaded?.url === photo.imageUrl;
  const broken = settled ? loaded?.error : !!slide && !photo && (resolved?.key === key || !acquire && (!client || !slide.slotId));
  const loop = wrap && slides.length > 1;
  const hasNext = !!(next || more || loading || loop);
  const failed = !!retry && !next;

  useEffect(() => {
    if (slide && (selection.key !== slide.key || selection.index !== index)) select({ key: slide.key, index });
  }, [key, index]);
  useEffect(() => {
    if (!slide || slide.photo) return;
    if (acquire) {
      try {
        const lease = acquire(slide);
        resolve({ key: slide.key, photo: lease.photo });
        return () => lease.release();
      } catch { resolve({ key: slide.key }); return; }
    }
    if (!client || !slide.slotId) return;
    let active = true;
    const token = slide.key;
    void client.photo(slide.slotId, slide.id).then(value => {
      if (active) resolve({ key: token, photo: value.id === slide.id ? value : undefined });
    }, () => { if (active) resolve({ key: token }); });
    return () => { active = false; };
  }, [client, acquire, key, slide?.id, slide?.slotId, slide?.photo, imageAttempt]);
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
    } else if (direction === 1 && !failed && (more || loading)) wait(key);
    else pause();
  }
  useEffect(() => {
    if (!waiting) return;
    if (waiting !== key || failed || !hasNext) pause();
    else if (next) advance(1);
  }, [key, waiting, next?.key, failed, hasNext]);
  const tick = useRef(() => advance(1));
  tick.current = () => advance(1);
  useEffect(() => {
    if (!playing || waiting || !(settled || broken)) return;
    if (!hasNext || failed) { pause(); return; }
    const timer = setTimeout(() => tick.current(), 5000);
    return () => clearTimeout(timer);
  }, [playing, waiting, key, settled, broken, failed, hasNext]);
  function mark(error: boolean, width?: number, height?: number) {
    if (key && photo) ready({ key, url: photo.imageUrl, error, width, height });
  }
  return { slide, index, photo, broken, pending: !settled && !broken, mark, chrome, details, playing, pause, waiting, failed,
    sequence: slides.length > 1 || hasNext || failed,
    previous: !!(previous || loop), next: !failed && hasNext, facts: photoFacts(photo && settled && !photo.width && !photo.height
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
      pause(); ready(undefined); resolve(undefined);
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
