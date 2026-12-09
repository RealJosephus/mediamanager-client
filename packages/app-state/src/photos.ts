import type { SourcePhotoAlbumEntry, SourcePhotoPage } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';

export type LoadPhotos = (search: string, offset: number, slotId: string, albumId?: string) => Promise<SourcePhotoPage>;
const empty: SourcePhotoPage = { entries: [], next: null };

export function usePhotoLibrary(load: LoadPhotos, slotId: string) {
  const [trail, setTrail] = useState<readonly SourcePhotoAlbumEntry[]>([]);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(empty);
  const [selection, select] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  const epoch = useRef(0);
  const album = trail.at(-1);
  const photos = page.entries.filter(entry => entry.kind === 'photo');
  const index = photos.findIndex(photo => photo.id === selection);

  const fetchPage = useCallback(async (offset: number, skip?: ReadonlySet<string>) => {
    if (!slotId) return;
    const request = ++epoch.current;
    setLoading(true);
    setFailed(false);
    try {
      const received = await load(search, offset, slotId, album?.id);
      if (request !== epoch.current) return;
      setPage(previous => offset ? { next: received.next, entries: [...new Map(
        [...previous.entries, ...received.entries].map(entry => [`${entry.kind}:${entry.id}`, entry]),
      ).values()] } : received);
      const nextPhoto = skip ? received.entries.find(entry => entry.kind === 'photo' && !skip.has(entry.id)) : undefined;
      if (nextPhoto) select(nextPhoto.id);
    } catch { if (request === epoch.current) setFailed(true); }
    finally { if (request === epoch.current) setLoading(false); }
  }, [load, slotId, search, album?.id]);

  useEffect(() => {
    setPage(empty);
    select(undefined);
    void fetchPage(0);
    return () => { ++epoch.current; };
  }, [fetchPage]);

  function step(direction: -1 | 1) {
    if (index < 0) return;
    const next = photos[index + direction];
    if (next) select(next.id);
    else if (direction > 0 && !loading && page.next !== null) {
      void fetchPage(page.next, new Set(photos.map(photo => photo.id)));
    }
  }

  return {
    title: album?.title, page, loading, failed, search, setSearch,
    photo: photos[index], previous: index > 0, next: index >= 0 && (index + 1 < photos.length || page.next !== null),
    select, step,
    openAlbum(entry: SourcePhotoAlbumEntry) { setSearch(''); setTrail(previous => [...previous, entry]); },
    backAlbum() { setSearch(''); setTrail(previous => previous.slice(0, -1)); },
    retry() { void fetchPage(0); },
    loadMore() { if (!loading && page.next !== null) void fetchPage(page.next); },
  };
}
