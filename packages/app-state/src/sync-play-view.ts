import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { SourceCatalogEntry, SourceSyncGroup, SyncAction, SyncQueueEntry } from '@mediamanager/plugin-sdk';
import type { LibraryMovie, LibraryPage } from './library.ts';
import type { SyncPlayRoom } from './sync-play.ts';

export interface SyncRoomHandle { room: SyncPlayRoom; close(): void }
export interface SyncLibraryView {
  open(slotId: string): SyncRoomHandle;
  details(id: string, slotId: string): Promise<LibraryMovie>;
  search(term: string, offset: number, slotId: string): Promise<LibraryPage>;
}

export function useRoomHandle(api: SyncLibraryView, slotId: string) {
  const [handle, setHandle] = useState<SyncRoomHandle>();
  useEffect(() => {
    const handle = api.open(slotId);
    setHandle(handle);
    return () => handle.close();
  }, [api, slotId]);
  return handle?.room.slotId === slotId ? handle.room : undefined;
}

export const syncStateLabel = { idle: 'library:groupIdle', waiting: 'library:groupWaiting', paused: 'library:groupPaused',
  playing: 'library:groupPlaying' } as const;
export const syncErrorLabel = { denied: 'library:forbidden', missing: 'library:groupMissing', 'not-member': 'library:groupLeft',
  'group-in-use': 'library:groupInUse', request: 'library:requestError', playback: 'library:playError' } as const;
const repeatLabels = { none: 'library:groupRepeatNone', one: 'library:groupRepeatOne', all: 'library:groupRepeatAll' } as const;
const nextRepeat = { none: 'one', one: 'all', all: 'none' } as const;
const queuePageSize = 12;

export function useSyncPlayView(room: SyncPlayRoom, api: SyncLibraryView, seed?: LibraryMovie) {
  const state = useSyncExternalStore(room.subscribe, room.snapshot);
  const [groups, setGroups] = useState<readonly SourceSyncGroup[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [name, setName] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [readError, setReadError] = useState(false);
  const [term, setTerm] = useState('');
  const [results, setResults] = useState<LibraryPage>();
  const [detail, setDetail] = useState<{ revision: number; movie: LibraryMovie }>();
  const searchVersion = useRef(0);
  const names = useRef(new Map<string, string>());
  const [, updateTitles] = useState(0);
  const [queueLimit, setQueueLimit] = useState(queuePageSize);
  const visibleEntries = useMemo(() => state.entries.slice(0, queueLimit), [state.entries, queueLimit]);
  const playback = state.playback;
  const groupId = state.group?.groupId;

  useEffect(() => {
    let active = true;
    setReadError(false);
    if (state.connected && !groupId) {
      void room.list().then(list => {
        if (active) { setCanCreate(list.canCreate); setGroups(list.groups); }
      }, () => { if (active) { setCanCreate(false); setGroups([]); setReadError(true); } });
    }
    return () => { active = false; };
  }, [room, state.connected, groupId, refresh]);

  useEffect(() => {
    setResults(undefined);
    setQueueLimit(queuePageSize);
    names.current.clear();
    return () => { searchVersion.current++; };
  }, [room, groupId]);

  useEffect(() => {
    let active = true;
    async function readTitles() {
      for (const id of new Set(visibleEntries.map(entry => entry.itemId))) {
        if (!active) return;
        if (id === playback?.entry.itemId || id === seed?.id || names.current.has(id)) continue;
        try {
          const item = await api.details(id, room.slotId);
          if (active && item.slotId === room.slotId) {
            names.current.set(id, item.title);
            updateTitles(previous => previous + 1);
          }
        } catch { /* An unavailable title still has a selectable queue occurrence. */ }
      }
    }
    void readTitles();
    return () => { active = false; };
  }, [api, room, groupId, visibleEntries, playback, seed?.id]);

  useEffect(() => {
    if (!playback) return;
    let active = true;
    void api.details(playback.entry.itemId, room.slotId).then(movie => {
      if (!active || !playback.active) return;
      if (movie.slotId !== room.slotId) { playback.failed(); return; }
      names.current.set(playback.entry.itemId, movie.title);
      setDetail({ revision: playback.revision, movie });
    }, () => { if (active) playback.failed(); });
    return () => { active = false; };
  }, [api, room, playback]);

  async function search(offset = 0) {
    const version = ++searchVersion.current;
    setReadError(false);
    try {
      const page = await api.search(term.trim(), offset, room.slotId);
      if (searchVersion.current !== version) return;
      for (const entry of page.entries) names.current.set(entry.id, entry.title);
      setResults(previous => ({ ...page, entries: offset ? [...previous?.entries ?? [], ...page.entries] : page.entries }));
    } catch { if (searchVersion.current === version) setReadError(true); }
  }
  function send(action: SyncAction) { void room.request(action).catch(() => {}); }
  function add(item: Pick<SourceCatalogEntry, 'id' | 'title'>) {
    names.current.set(item.id, item.title);
    send(state.entries.length ? { type: 'append', itemIds: [item.id] }
      : { type: 'setQueue', itemIds: [item.id], position: 0, index: 0 });
  }
  function title(entry: SyncQueueEntry) { return names.current.get(entry.itemId) ?? (seed?.id === entry.itemId ? seed.title : undefined); }
  const movie = playback && detail?.revision === playback.revision ? detail.movie : undefined;
  return { state, groups, canCreate, name, setName, term, setTerm, results, search, add, title, send, movie,
    visibleEntries, moreQueue: visibleEntries.length < state.entries.length, showMoreQueue: () => setQueueLimit(value => value + queuePageSize),
    repeatLabel: repeatLabels[state.repeat], cycleRepeat: () => send({ type: 'repeat', mode: nextRepeat[state.repeat] }),
    refresh: () => setRefresh(value => value + 1), error: state.error ? syncErrorLabel[state.error] : readError ? 'library:requestError' as const : undefined };
}
