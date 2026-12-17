import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SourceAlbumEntry, SourceArtistEntry, SourceMusicPage, SourceTrackEntry } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { createLibraryHub } from './library.ts';
import type { CardSource } from './home.ts';
import { createMusicQueue } from './music-queue.ts';
export { sleepLabel, sleepPresets, type SleepPreset, stepMusicQueue, type QueuedTrack } from './music-queue.ts';
export { useTrackLyrics, lyricText, type TrackLyrics } from './music-lyrics.ts';

export type MusicLibraryApi = Pick<ReturnType<typeof createLibraryHub>,
  'browseArtists' | 'browseAlbums' | 'browseTracks' | 'browseAudiobooks' | 'albumTracks' | 'lyrics' | 'prepareTrack' | 'refreshStream' | 'update' | 'loadMusicQueue' | 'saveMusicQueue'> & {
    retainPlaybackStop?(done: Promise<void>): void;
  };
export type MusicShelf = 'artists' | 'albums' | 'tracks' | 'queue' | 'audiobooks';
export const musicShelves = ['artists', 'albums', 'tracks', 'queue', 'audiobooks'] as const;
export const musicShelfLabel = {
  artists: 'library:musicArtists', albums: 'library:musicAlbums', tracks: 'library:musicTracks',
  queue: 'library:musicQueue', audiobooks: 'library:musicAudiobooks',
} as const;
type MusicRoute = { shelf: MusicShelf; search: string; artist?: SourceArtistEntry; album?: SourceAlbumEntry;
  sources?: readonly CardSource[] };

export function musicRouteForSource(route: MusicRoute, slotId: string): MusicRoute | undefined {
  const card = route.sources?.find(item => item.slot.slotId === slotId)?.card;
  if (route.album && card?.kind === 'album') return { ...route, album: card };
  if (route.artist && card?.kind === 'artist') return { ...route, artist: card };
  return undefined;
}
export type MusicItem = (SourceArtistEntry & { kind: 'artist' }) | (SourceAlbumEntry & { kind: 'album' })
  | (SourceTrackEntry & { kind: 'track'; queueId?: number; queueSlot?: string });

export function albumOrder(tracks: readonly SourceTrackEntry[]) {
  return [...tracks].sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1)
    || (a.trackNumber ?? Number.MAX_SAFE_INTEGER) - (b.trackNumber ?? Number.MAX_SAFE_INTEGER));
}

const root: MusicRoute = { shelf: 'artists', search: '' };
const empty: SourceMusicPage<MusicItem> = { entries: [], next: null };
async function loadMusic(api: MusicLibraryApi, slotId: string, route: MusicRoute, offset: number): Promise<SourceMusicPage<MusicItem>> {
  if (route.album) {
    const album = route.album;
    const tracks = albumOrder(await api.albumTracks(album.id, slotId));
    return { entries: tracks.map(track => ({
      ...track, kind: 'track', artist: track.artist || album.artist,
      albumTitle: track.albumTitle || album.title, posterUrl: track.posterUrl || album.posterUrl,
    })), next: null };
  }
  if (route.shelf === 'artists') {
    const page = await api.browseArtists(route.search, offset, slotId);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'artist' })) };
  }
  if (route.shelf === 'albums') {
    const page = await api.browseAlbums(route.search, offset, slotId, route.artist?.id);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'album' })) };
  }
  const page = route.shelf === 'audiobooks' ? await api.browseAudiobooks(route.search, offset, slotId)
    : await api.browseTracks(route.search, offset, slotId, route.artist?.id);
  return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'track' })) };
}

export function useMusicLibrary(api: MusicLibraryApi, slots: readonly ConnectionSlot[], currentSlot?: string, expanded = true) {
  const [chosen, setChosen] = useState<string>();
  const slot = slots.find(entry => entry.slotId === (chosen ?? currentSlot)) ?? slots[0]!;
  const [navigation, setNavigation] = useState({ slotId: slot.slotId, trail: [root] });
  const trail = navigation.slotId === slot.slotId ? navigation.trail : [root];
  const route = trail.at(-1)!;
  const [draft, setDraft] = useState('');
  const [discChoice, setDiscChoice] = useState<{ route: MusicRoute; number?: number }>();
  const [result, setResult] = useState<{ route: MusicRoute; slotId: string; page: SourceMusicPage<MusicItem> }>();
  const [loading, setLoading] = useState(false), [failed, setFailed] = useState(false);
  const page = result?.route === route && result.slotId === slot.slotId ? result.page : empty;
  const epoch = useRef(0);
  const loaded = useRef<{ slotId: string; route: MusicRoute }>(undefined);
  const fetchPage = useCallback(async (offset: number) => {
    const request = ++epoch.current;
    setFailed(false);
    setLoading(true);
    try {
      const received = await loadMusic(api, slot.slotId, route, offset);
      if (request !== epoch.current) return;
      loaded.current = { slotId: slot.slotId, route };
      setResult(previous => {
        const entries = offset && previous?.route === route && previous.slotId === slot.slotId
          ? [...new Map([...previous.page.entries, ...received.entries].map(entry => [entry.id, entry])).values()] : received.entries;
        return { route, slotId: slot.slotId, page: { entries, next: received.next } };
      });
    } catch { if (request === epoch.current) setFailed(true); }
    finally { if (request === epoch.current) setLoading(false); }
  }, [api, route, slot.slotId]);
  useEffect(() => { setDraft(route.search); }, [route, slot.slotId]);
  useEffect(() => {
    if (!expanded) return;
    if (route.shelf !== 'queue' && (loaded.current?.route !== route || loaded.current.slotId !== slot.slotId)) void fetchPage(0);
    else { setFailed(false); setLoading(false); }
    return () => { ++epoch.current; };
  }, [route, slot.slotId, fetchPage, expanded]);

  const controls = useMemo(() => createMusicQueue(api), [api]);
  const queue = useSyncExternalStore(controls.subscribe, controls.snapshot);
  useEffect(() => {
    void controls.restore();
    return controls.dispose;
  }, [controls]);
  useLayoutEffect(() => {
    controls.retain(new Set(slots.map(slot => slot.slotId)));
  }, [slots, controls, queue.ready]);
  const currentIndex = queue.entries.findIndex(entry => entry.key === queue.current && slots.some(slot => slot.slotId === entry.slotId));
  const queueView = route.shelf === 'queue';
  const albumTracks = route.album ? page.entries.filter(entry => entry.kind === 'track') : [];
  const discs = [...new Set(albumTracks.map(track => track.discNumber ?? 1))];
  const discNumber = discChoice?.route === route && discChoice.number !== undefined && discs.includes(discChoice.number)
    ? discChoice.number : undefined;
  const visibleTracks = discNumber === undefined ? albumTracks : albumTracks.filter(track => (track.discNumber ?? 1) === discNumber);
  const entries: readonly MusicItem[] = route.album ? visibleTracks : queueView
    ? queue.entries.map(({ key, slotId, track }) => ({ ...track, kind: 'track', queueId: key, queueSlot: slotId })) : page.entries;

  const current = queue.entries[currentIndex];
  function isCurrent(item: MusicItem) {
    return item.kind === 'track' && !!current && (item.queueId !== undefined ? item.queueId === current.key
      : slot.slotId === current.slotId && item.id === current.track.id);
  }
  function discHeading(index: number) {
    if (!route.album) return;
    const disc = visibleTracks[index]?.discNumber ?? 1;
    if (!index || disc !== (visibleTracks[index - 1]?.discNumber ?? 1)) return disc;
  }

  function navigate(next: MusicRoute[], slotId = slot.slotId) {
    setNavigation({ slotId, trail: next });
  }
  function enqueue(tracks: readonly SourceTrackEntry[], start?: number) {
    controls.enqueue(slot.slotId, tracks, start);
  }
  return {
    shelves: musicShelves.filter(shelf => shelf !== 'audiobooks' || slot.capabilities.includes('audiobooks')),
    slot, route, entries, draft, failed, loading, nested: trail.length > 1, queueView, discHeading,
    setDraft(value: string) {
      setDraft(value);
      if (!value && route.search) navigate([...trail.slice(0, -1), { ...route, search: '' }]);
    },
    count: queue.entries.length, current, isCurrent, visibleTracks, discs, discNumber,
    controls, sleep: queue.sleep, queueReady: queue.ready, attached: queue.attached, position: queue.position, mediaSourceId: queue.mediaSourceId, storageError: queue.storageError,
    retryStorage() { if (queue.ready) controls.flush(); else void controls.restore(); },
    chooseDisc(number?: number) { setDiscChoice({ route, number }); },
    previous: currentIndex > 0, next: currentIndex >= 0 && currentIndex + 1 < queue.entries.length,
    canLoadMore: !queueView && page.next !== null,
    loadMore() { if (!loading && page.next !== null) void fetchPage(page.next); },
    retry() { void fetchPage(page.next ?? 0); },
    chooseSource(id: string, keepItem = true) {
      if (!slots.some(item => item.slotId === id)) return;
      const target = keepItem ? musicRouteForSource(route, id) : undefined;
      setChosen(id);
      navigate(target ? [root, target] : [root], id);
    },
    chooseShelf(shelf: MusicShelf) {
      if (shelf === 'queue') {
        if (!queueView) navigate([...trail, { shelf, search: '' }]);
      } else if (route.artist && (shelf === 'tracks' || shelf === 'albums')) {
        navigate([...trail.slice(0, -1), { shelf, search: '', artist: route.artist, sources: route.sources }]);
      } else navigate([{ shelf, search: '' }]);
    },
    back() { if (trail.length > 1) navigate(trail.slice(0, -1)); },
    search() { navigate([...trail.slice(0, -1), { ...route, search: draft.trim() }]); },
    open(item: MusicItem, sources?: readonly CardSource[]) {
      if (item.kind === 'artist') navigate([...trail, { shelf: 'albums', search: '', artist: item, sources }]);
      else if (item.kind === 'album') navigate([...trail, { shelf: 'tracks', search: '', album: item, sources }]);
      else if (item.queueId !== undefined) controls.select(item.queueId);
      else if (route.album) enqueue(visibleTracks, visibleTracks.findIndex(track => track.id === item.id));
      else enqueue([item], 0);
    },
    enqueue, step: controls.step, stop: controls.stop, move: controls.move, remove: controls.remove,
  };
}
