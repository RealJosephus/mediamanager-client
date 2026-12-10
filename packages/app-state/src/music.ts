import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SourceAlbumEntry, SourceArtistEntry, SourceMusicPage, SourceTrackEntry } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { createLibraryHub } from './library.ts';

export type MusicLibraryApi = Pick<ReturnType<typeof createLibraryHub>,
  'browseArtists' | 'browseAlbums' | 'browseTracks' | 'albumTracks' | 'prepareTrack' | 'update'>;
export type MusicShelf = 'artists' | 'albums' | 'tracks' | 'queue';
export const musicShelves = ['artists', 'albums', 'tracks', 'queue'] as const;
export const musicShelfLabel = {
  artists: 'library:musicArtists', albums: 'library:musicAlbums', tracks: 'library:musicTracks', queue: 'library:musicQueue',
} as const;
type MusicRoute = { shelf: MusicShelf; search: string; artist?: SourceArtistEntry; album?: SourceAlbumEntry };
export type MusicItem = (SourceArtistEntry & { kind: 'artist' }) | (SourceAlbumEntry & { kind: 'album' })
  | (SourceTrackEntry & { kind: 'track'; queueId?: number });

export interface QueuedTrack {
  key: number;
  slotId: string;
  track: SourceTrackEntry;
}

interface MusicQueue {
  entries: readonly QueuedTrack[];
  current?: number;
}

export function stepMusicQueue(queue: MusicQueue, key: number, direction: -1 | 1): MusicQueue {
  if (key !== queue.current) return queue;
  const index = queue.entries.findIndex(entry => entry.key === key);
  return { ...queue, current: queue.entries[index + direction]?.key };
}

export function albumOrder(tracks: readonly SourceTrackEntry[]) {
  return [...tracks].sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1)
    || (a.trackNumber ?? Number.MAX_SAFE_INTEGER) - (b.trackNumber ?? Number.MAX_SAFE_INTEGER));
}

const root: MusicRoute = { shelf: 'artists', search: '' };
const empty: SourceMusicPage<MusicItem> = { entries: [], next: null };
async function loadMusic(api: MusicLibraryApi, slotId: string, route: MusicRoute, offset: number): Promise<SourceMusicPage<MusicItem>> {
  if (route.album) {
    const tracks = albumOrder(await api.albumTracks(route.album.id, slotId));
    return { entries: tracks.map(track => ({ ...track, kind: 'track' })), next: null };
  }
  if (route.shelf === 'artists') {
    const page = await api.browseArtists(route.search, offset, slotId);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'artist' })) };
  }
  if (route.shelf === 'albums') {
    const page = await api.browseAlbums(route.search, offset, slotId, route.artist?.id);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'album' })) };
  }
  const page = await api.browseTracks(route.search, offset, slotId, route.artist?.id);
  return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'track' })) };
}

export function useMusicLibrary(api: MusicLibraryApi, slots: readonly ConnectionSlot[], currentSlot?: string) {
  const [chosen, setChosen] = useState(currentSlot);
  const slot = slots.find(entry => entry.slotId === chosen) ?? slots[0]!;
  const [navigation, setNavigation] = useState({ slotId: slot.slotId, trail: [root] });
  const trail = navigation.slotId === slot.slotId ? navigation.trail : [root];
  const route = trail.at(-1)!;
  const [draft, setDraft] = useState('');
  const [discChoice, setDiscChoice] = useState<{ route: MusicRoute; number?: number }>();
  const [result, setResult] = useState<{ route: MusicRoute; slotId: string; page: SourceMusicPage<MusicItem> }>();
  const [loading, setLoading] = useState(false), [failed, setFailed] = useState(false);
  const page = result?.route === route && result.slotId === slot.slotId ? result.page : empty;
  const epoch = useRef(0);
  const fetchPage = useCallback(async (offset: number) => {
    const request = ++epoch.current;
    setFailed(false);
    setLoading(true);
    try {
      const received = await loadMusic(api, slot.slotId, route, offset);
      if (request !== epoch.current) return;
      setResult(previous => {
        const entries = offset && previous?.route === route && previous.slotId === slot.slotId
          ? [...new Map([...previous.page.entries, ...received.entries].map(entry => [entry.id, entry])).values()] : received.entries;
        return { route, slotId: slot.slotId, page: { entries, next: received.next } };
      });
    } catch { if (request === epoch.current) setFailed(true); }
    finally { if (request === epoch.current) setLoading(false); }
  }, [api, route, slot.slotId]);
  useEffect(() => {
    setDraft(route.search);
    if (route.shelf !== 'queue') void fetchPage(0);
    else { setFailed(false); setLoading(false); }
    return () => { ++epoch.current; };
  }, [route, fetchPage]);

  const [queue, setQueue] = useState<MusicQueue>({ entries: [] });
  const serial = useRef(0);
  useEffect(() => {
    setQueue(previous => {
      const entries = previous.entries.filter(entry => slots.some(slot => slot.slotId === entry.slotId));
      if (entries.length === previous.entries.length) return previous;
      return { entries, current: entries.some(entry => entry.key === previous.current) ? previous.current : undefined };
    });
  }, [slots]);
  const currentIndex = queue.entries.findIndex(entry => entry.key === queue.current);
  const step = useCallback((key: number, direction: -1 | 1) => setQueue(previous => stepMusicQueue(previous, key, direction)), []);
  const ended = useCallback((key: number) => step(key, 1), [step]);
  const queueView = route.shelf === 'queue';
  const albumTracks = route.album ? page.entries.filter(entry => entry.kind === 'track') : [];
  const discs = [...new Set(albumTracks.map(track => track.discNumber ?? 1))];
  const discNumber = discChoice?.route === route && discChoice.number !== undefined && discs.includes(discChoice.number)
    ? discChoice.number : undefined;
  const visibleTracks = discNumber === undefined ? albumTracks : albumTracks.filter(track => (track.discNumber ?? 1) === discNumber);
  const entries: readonly MusicItem[] = route.album ? visibleTracks : queueView
    ? queue.entries.map(({ key, track }) => ({ ...track, kind: 'track', queueId: key })) : page.entries;

  function discHeading(index: number) {
    if (!route.album) return;
    const disc = visibleTracks[index]?.discNumber ?? 1;
    if (!index || disc !== (visibleTracks[index - 1]?.discNumber ?? 1)) return disc;
  }

  function navigate(next: MusicRoute[], slotId = slot.slotId) {
    setNavigation({ slotId, trail: next });
  }
  function enqueue(tracks: readonly SourceTrackEntry[], start?: number) {
    const entries = tracks.map(track => ({ key: ++serial.current, track, slotId: slot.slotId }));
    if (!entries.length) return;
    setQueue(previous => start === undefined ? { ...previous, entries: [...previous.entries, ...entries] }
      : { entries, current: entries[start]?.key });
  }
  return {
    slot, route, entries, draft, setDraft, failed, loading, nested: trail.length > 1, queueView, discHeading,
    count: queue.entries.length, current: queue.entries[currentIndex], ended, visibleTracks, discs, discNumber,
    chooseDisc(number?: number) { setDiscChoice({ route, number }); },
    previous: currentIndex > 0, next: currentIndex >= 0 && currentIndex + 1 < queue.entries.length,
    canLoadMore: !queueView && page.next !== null,
    loadMore() { if (!loading && page.next !== null) void fetchPage(page.next); },
    retry() { void fetchPage(page.next ?? 0); },
    chooseSource(id: string) { setChosen(id); navigate([root], id); },
    chooseShelf(shelf: MusicShelf) {
      if (shelf === 'queue') {
        if (!queueView) navigate([...trail, { shelf, search: '' }]);
      } else if (route.artist && (shelf === 'tracks' || shelf === 'albums')) {
        navigate([...trail.slice(0, -1), { shelf, search: '', artist: route.artist }]);
      } else navigate([{ shelf, search: '' }]);
    },
    back() { if (trail.length > 1) navigate(trail.slice(0, -1)); },
    search() { navigate([...trail.slice(0, -1), { ...route, search: draft.trim() }]); },
    open(item: MusicItem) {
      if (item.kind === 'artist') navigate([...trail, { shelf: 'albums', search: '', artist: item }]);
      else if (item.kind === 'album') navigate([...trail, { shelf: 'tracks', search: '', album: item }]);
      else if (item.queueId !== undefined) setQueue(previous => ({ ...previous, current: item.queueId }));
      else if (route.album) enqueue(visibleTracks, visibleTracks.findIndex(track => track.id === item.id));
      else enqueue([item], 0);
    },
    enqueue, step,
    stop() { setQueue(previous => ({ ...previous, current: undefined })); },
    remove(key: number) {
      setQueue(previous => {
        const next = stepMusicQueue(previous, key, 1);
        return { ...next, entries: next.entries.filter(entry => entry.key !== key) };
      });
    },
  };
}
