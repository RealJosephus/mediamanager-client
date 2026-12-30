import type { ConnectionSlot } from '@mediamanager/host-core';
import type { SourceAlbumEntry, SourceArtistEntry, SourceMusicGenreEntry, SourceMusicPage, SourceTrackEntry } from '@mediamanager/plugin-sdk';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { createLibraryHub } from './library.ts';
import { catalogEmpty } from './catalog.ts';
import type { CardSource, CatalogCard } from './home.ts';
import { useLibraryPath } from './library-path.ts';
import { createMusicQueue, musicQueueTrack, musicResume, type MusicQueueInput, type QueuedTrack } from './music-queue.ts';
import type { DeviceMedia } from './device-playback.ts';
export { sleepLabel, sleepPresets, type SleepPreset, stepMusicQueue, type QueuedTrack } from './music-queue.ts';
export { useTrackLyrics, lyricText, type TrackLyrics } from './music-lyrics.ts';

export type MusicLibraryApi = Pick<ReturnType<typeof createLibraryHub>,
  'browseArtists' | 'browseAlbums' | 'browseTracks' | 'browseAudiobooks' | 'browseMusicGenres' | 'browseGenreTracks' |
  'albumTracks' | 'instantMix' | 'lyrics' |
  'prepareTrack' | 'refreshStream' | 'update' | 'loadMusicQueue' | 'saveMusicQueue'> & {
    retainPlaybackStop?(done: Promise<void>): void;
  };
export const musicShelves = ['artists', 'albums', 'tracks', 'genres', 'queue', 'audiobooks'] as const;
export type MusicShelf = typeof musicShelves[number];
export const musicShelfLabel = {
  artists: 'library:musicArtists', albums: 'library:musicAlbums', tracks: 'library:musicTracks',
  genres: 'library:musicGenres',
  queue: 'library:musicQueue', audiobooks: 'library:musicAudiobooks',
} as const;
const searchLabel = {
  artists: 'library:searchArtists', albums: 'library:searchAlbums', tracks: 'library:searchTracks',
  genres: 'library:searchMusicGenres',
  audiobooks: 'library:searchAudiobooks', queue: 'library:search',
} as const;
type MusicRoute = { shelf: MusicShelf; search: string; artist?: SourceArtistEntry; album?: SourceAlbumEntry; genre?: SourceMusicGenreEntry;
  sources?: readonly CardSource[] };

export function musicRouteForSource(route: MusicRoute, slotId: string): MusicRoute | undefined {
  const card = route.sources?.find(item => item.slot.slotId === slotId)?.card;
  if (route.album && card?.kind === 'album') return { ...route, album: card };
  if (route.artist && card?.kind === 'artist') return { ...route, artist: card };
  return undefined;
}
export type MusicItem = (SourceArtistEntry & { kind: 'artist' }) | (SourceAlbumEntry & { kind: 'album' })
  | (SourceMusicGenreEntry & { kind: 'genre' })
  | (SourceTrackEntry & { kind: 'track'; queueId?: number; queueSlot?: string });

export function albumOrder(tracks: readonly SourceTrackEntry[]) {
  return [...tracks].sort((a, b) => (a.discNumber ?? 1) - (b.discNumber ?? 1)
    || (a.trackNumber ?? Number.MAX_SAFE_INTEGER) - (b.trackNumber ?? Number.MAX_SAFE_INTEGER));
}

/** A continuation belongs to the current source, album and selected disc only. */
export function spokenAlbumPlayback(tracks: readonly SourceTrackEntry[]) {
  if (!tracks.length || !tracks.every(track => track.isAudiobook)) return;
  const index = tracks.findIndex(track => track.continueHere);
  if (index < 0 || tracks.some((track, i) => i !== index && track.continueHere)) return;
  return {
    resume: () => tracks.slice(index),
    restart: () => tracks.map(track => ({ ...track, position: 0 })),
  };
}

const musicRoot = (): MusicRoute => ({ shelf: 'artists', search: '' });

type CastingTrack = Extract<MusicItem, { kind: 'track' }>;
interface MusicDestination {
  selection: DeviceMedia;
  server: string;
  resume: number;
}

/** A receiver can only resolve items from its own account. A mixed local queue
 * still supports sending the selected track without exposing its neighbours. */
export function musicDestination(slot: ConnectionSlot, item: CastingTrack, resume: number, versionId?: string,
  order?: { entries: readonly QueuedTrack[]; index: number; unchanged(signal?: AbortSignal): boolean | Promise<boolean> }): MusicDestination {
  if (!slot.playable || slot.isApiKeyAdmin || !slot.capabilities.includes('audioCasting') ||
      item.queueSlot && item.queueSlot !== slot.slotId) throw Error('forbidden');
  const selection: DeviceMedia = { slotId: slot.slotId, id: item.id, title: item.title, media: 'audio', versionId };
  if (order && order.entries.length > 1 && order.entries.every(entry => entry.slotId === slot.slotId)) {
    const { entries, index } = order;
    const chosen = entries[index];
    if (!chosen || chosen.track.id !== item.id || item.queueId !== undefined && chosen.key !== item.queueId) {
      throw Error('configuration-changed');
    }
    selection.allowIndividualPlayback = true;
    selection.preparePlaylist = async (active, signal) => {
      if (!active() || signal?.aborted) return;
      if (!await order.unchanged(signal)) throw Error('configuration-changed');
      if (!active() || signal?.aborted) return;
      return { slotId: slot.slotId, index, entries: entries.map((entry, i) => ({
        id: entry.track.id, versionId: i === index ? versionId : entry.mediaSourceId,
      })) };
    };
  }
  return { selection, server: [slot.serverName, slot.username].filter(Boolean).join(' · '), resume };
}

export function useMusicCasting(library: ReturnType<typeof useMusicLibrary>, slots: readonly ConnectionSlot[]) {
  const [target, set] = useState<MusicDestination>();
  const { route, discNumber, controls, slot: { slotId } } = library;
  useLayoutEffect(() => { set(undefined); }, [route, discNumber, slotId]);
  function source(item: MusicItem) {
    if (item.kind !== 'track') return;
    return slots.find(row => row.slotId === (item.queueSlot ?? slotId) && row.playable && !row.isApiKeyAdmin &&
      row.capabilities.includes('audioCasting') && (!item.isAudiobook || row.capabilities.includes('audiobooks')));
  }
  const available = !!target && slots.some(row => row.slotId === target.selection.slotId && row.capabilities.includes('audioCasting'));
  useLayoutEffect(() => { if (!available) set(undefined); }, [available]);
  return {
    target: available ? target : undefined,
    close: () => set(undefined),
    action(item: MusicItem) {
      const owner = source(item);
      if (item.kind !== 'track' || !owner) return;
      return () => {
        const { entries } = controls.snapshot();
        const current = library.isCurrent(item);
        const resume = current ? library.position : musicResume(item);
        const version = current ? library.mediaSourceId ?? library.current?.mediaSourceId : undefined;
        if (item.queueId !== undefined) {
          const index = entries.findIndex(entry => entry.key === item.queueId);
          if (index < 0 || entries[index]?.slotId !== owner.slotId || entries[index]?.track.id !== item.id) return;
          set(musicDestination(owner, item, resume, version ?? entries[index]?.mediaSourceId,
            { entries, index, unchanged: () => controls.snapshot().entries === entries }));
        } else if (route.album) {
          const index = library.visibleTracks.indexOf(item);
          if (index < 0) return;
          set(musicDestination(owner, item, resume, version, { index, unchanged: library.reviewAlbum,
            entries: library.visibleTracks.map((track, key) => ({ slotId, key, track })) }));
        } else set(musicDestination(owner, item, resume, version));
      };
    },
  };
}
async function loadMusic(api: MusicLibraryApi, slotId: string, route: MusicRoute, offset: number, signal: AbortSignal): Promise<SourceMusicPage<MusicItem>> {
  if (route.album) {
    const album = route.album;
    const tracks = albumOrder(await api.albumTracks(album.id, slotId, signal));
    return { entries: tracks.map(track => ({
      ...track, kind: 'track', artist: track.artist || album.artist,
      albumTitle: track.albumTitle || album.title, posterUrl: track.posterUrl || album.posterUrl,
    })), next: null };
  }
  if (route.shelf === 'genres') {
    const page = await api.browseMusicGenres(route.search, offset, slotId, signal);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'genre' })) };
  }
  if (route.shelf === 'artists') {
    const page = await api.browseArtists(route.search, offset, slotId, signal);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'artist' })) };
  }
  if (route.shelf === 'albums') {
    const page = await api.browseAlbums(route.search, offset, slotId, route.artist?.id, signal);
    return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'album' })) };
  }
  const page = route.shelf === 'audiobooks' ? await api.browseAudiobooks(route.search, offset, slotId, signal)
    : route.genre ? await api.browseGenreTracks(route.genre.id, route.search, offset, slotId, signal)
    : await api.browseTracks(route.search, offset, slotId, route.artist?.id, signal);
  return { next: page.next, entries: page.entries.map(entry => ({ ...entry, kind: 'track' })) };
}

export function useMusicTarget(library: ReturnType<typeof useMusicLibrary>, slots: readonly ConnectionSlot[],
  expanded: boolean, target: CatalogCard | undefined, consumed: () => void) {
  const opened = useRef<CatalogCard | undefined>(undefined);
  useEffect(() => {
    if (!target) { opened.current = undefined; return; }
    if (!expanded || !library.queueReady || opened.current === target) return;
    if (library.slot.slotId !== target.slot.slotId) {
      if (slots.some(slot => slot.slotId === target.slot.slotId)) library.chooseSource(target.slot.slotId, false);
      else consumed();
      return;
    }
    opened.current = target;
    const { card, musicSequence } = target;
    if (card.kind === 'artist') library.open({ ...card, kind: 'artist' }, target.musicSources);
    else if (card.kind === 'album') library.open({ ...card, kind: 'album' }, target.musicSources);
    else {
      const tracks = musicSequence?.tracks ?? [musicQueueTrack(card)];
      library.enqueue(tracks, musicSequence?.start ?? 0);
      if (musicSequence) library.chooseShelf('queue');
    }
    consumed();
  }, [expanded, target, library.slot.slotId, library.queueReady]);
}

export function useMusicLibrary(api: MusicLibraryApi, slots: readonly ConnectionSlot[], currentSlot?: string, expanded = true, editing = false) {
  const [chosen, setChosen] = useState<string>();
  const slot = slots.find(entry => entry.slotId === (chosen ?? currentSlot)) ?? slots[0]!;
  const load = useCallback((route: MusicRoute, offset: number, signal: AbortSignal) =>
    loadMusic(api, slot.slotId, route, offset, signal), [api, slot.slotId]);
  const { browse, page, push, replace, reset } = useLibraryPath(slot.slotId, musicRoot, load, expanded, route => route.shelf === 'queue', editing);
  const { route } = browse;
  const [discChoice, setDiscChoice] = useState<{ route: MusicRoute; number?: number }>();
  const queueView = route.shelf === 'queue';
  const emptyState = route.shelf === 'queue' ? { icon: 'list-tree', title: 'library:musicQueueEmpty' } as const
    : catalogEmpty(route.shelf === 'tracks' ? 'songs' : route.shelf);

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
  const albumTracks = route.album ? page.entries.filter(entry => entry.kind === 'track') : [];
  const discs = [...new Set(albumTracks.map(track => track.discNumber ?? 1))];
  const discNumber = discChoice?.route === route && discChoice.number !== undefined && discs.includes(discChoice.number)
    ? discChoice.number : undefined;
  const visibleTracks = discNumber === undefined ? albumTracks : albumTracks.filter(track => (track.discNumber ?? 1) === discNumber);
  const spoken = spokenAlbumPlayback(visibleTracks);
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

  function enqueue(tracks: readonly MusicQueueInput[], start?: number) {
    controls.enqueue(slot.slotId, tracks, start);
  }
  return {
    shelves: musicShelves.filter(shelf => shelf === 'genres' ? slot.capabilities.includes('musicGenres')
      : shelf !== 'audiobooks' || slot.capabilities.includes('audiobooks')),
    ...browse, slot, entries, queueView, discHeading, emptyState, searchLabel: searchLabel[route.shelf],
    count: queue.entries.length, current, isCurrent, visibleTracks, discs, discNumber,
    async reviewAlbum(signal?: AbortSignal) {
      if (!route.album) return false;
      const tracks = albumOrder(await api.albumTracks(route.album.id, slot.slotId, signal))
        .filter(track => discNumber === undefined || (track.discNumber ?? 1) === discNumber);
      return tracks.length === visibleTracks.length && tracks.every((track, i) => track.id === visibleTracks[i]?.id);
    },
    resumeAlbum: spoken ? () => enqueue(spoken.resume(), 0) : undefined,
    playAlbum: () => enqueue(spoken ? spoken.restart() : visibleTracks, 0),
    controls, sleep: queue.sleep, queueReady: queue.ready, attached: queue.attached, position: queue.position, mediaSourceId: queue.mediaSourceId,
    storageError: !queue.storageError ? undefined : queue.ready ? 'library:musicSaveError' as const : 'library:musicRestoreError' as const,
    retryingStorage: queue.retryingStorage,
    retryStorage() {
      if (queue.retryingStorage) return;
      if (queue.ready) controls.flush(); else void controls.restore();
    },
    chooseDisc(number?: number) { setDiscChoice({ route, number }); },
    readMix: !editing && slot.capabilities.includes('instantMix')
      ? (id: string, signal: AbortSignal) => api.instantMix(id, slot.slotId, signal) : undefined,
    playMix(item: MusicItem, tracks: readonly SourceTrackEntry[], scrollTop?: number) {
      enqueue(tracks, 0);
      push({ shelf: 'queue', search: '' }, item, scrollTop);
    },
    previous: currentIndex > 0, next: currentIndex >= 0 && currentIndex + 1 < queue.entries.length,
    chooseSource(id: string, keepItem = true) {
      if (id === slot.slotId || !slots.some(item => item.slotId === id)) return;
      const target = keepItem ? musicRouteForSource(route, id) : undefined;
      setChosen(id);
      reset(target ? [musicRoot(), target] : [musicRoot()], id);
    },
    chooseShelf(shelf: MusicShelf) {
      if (shelf === 'queue') {
        if (!queueView) push({ shelf, search: '' });
      } else if (route.artist && (shelf === 'tracks' || shelf === 'albums')) {
        replace({ shelf, search: '', artist: route.artist, sources: route.sources });
      } else reset([{ shelf, search: '' }]);
    },
    open(item: MusicItem, sources?: readonly CardSource[], scrollTop?: number) {
      if (item.kind !== 'track') {
        const child: MusicRoute = item.kind === 'artist' ? { shelf: 'albums', search: '', artist: item, sources }
          : item.kind === 'genre' ? { shelf: 'tracks', search: '', genre: item }
          : { shelf: 'tracks', search: '', album: item, sources };
        push(child, item, scrollTop);
      } else if (item.queueId !== undefined) controls.select(item.queueId);
      else if (route.album) enqueue(visibleTracks, visibleTracks.findIndex(track => track.id === item.id));
      else enqueue([item], 0);
    },
    enqueue, step: controls.step, stop: controls.stop, move: controls.move, remove: controls.remove,
  };
}

/** Mount with the visible catalog. Leaving a result, opening lyrics or
 * changing the queue invalidates any earlier request for a replacement. */
export function useMusicMix(library: ReturnType<typeof useMusicLibrary>) {
  const { controls, readMix, playMix } = library;
  const pending = useRef<AbortController>(undefined);
  const [notice, setNotice] = useState<{ item: MusicItem; message: 'library:loading' | 'library:mixEmpty' | 'library:mixFailed' }>();
  const queue = controls.snapshot();
  useLayoutEffect(() => {
    setNotice(undefined);
    return () => pending.current?.abort();
  }, [controls, queue.entries, queue.current, queue.attached, library.slot.slotId, library.route, library.discNumber, !!readMix]);
  function cancel() {
    pending.current?.abort();
    setNotice(undefined);
  }
  async function start(item: MusicItem, scrollTop?: number) {
    if (!readMix || !available(item)) return;
    pending.current?.abort();
    const owner = pending.current = new AbortController();
    function current() {
      const now = controls.snapshot();
      return !owner.signal.aborted && now.entries === queue.entries && now.current === queue.current && now.attached === queue.attached;
    }
    setNotice({ item, message: 'library:loading' });
    try {
      const tracks = await readMix(item.id, owner.signal);
      if (!current()) return;
      if (!tracks.length) setNotice({ item, message: 'library:mixEmpty' });
      else playMix(item, tracks, scrollTop);
    } catch {
      if (current()) setNotice({ item, message: 'library:mixFailed' });
    } finally { if (pending.current === owner) pending.current = undefined; }
  }
  function available(item: MusicItem) {
    return !!readMix && !library.queueView && !(item.kind === 'track' && item.isAudiobook) &&
      (item.kind !== 'genre' || item.canMix === true);
  }
  return {
    available,
    message: (item: MusicItem) => notice?.item === item ? notice.message : undefined,
    start, cancel,
  };
}
