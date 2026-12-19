import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ConnectionSlot } from '@mediamanager/host-core';
import { message } from '@mediamanager/i18n';
import type { SourceCardPage, SourceMediaCard, SourceSyncGroup, SyncAction, SyncQueueEntry } from '@mediamanager/plugin-sdk';
import { mediaHeading, playbackFailure } from './video.ts';
import type { LibraryMovie } from './library.ts';
import type { SyncPlayRoom } from './sync-play.ts';

export interface SyncRoomHandle { room: SyncPlayRoom; close(): void }
export interface SyncLibraryView {
  open(slotId: string): SyncRoomHandle;
  details(id: string, slotId: string): Promise<LibraryMovie>;
  search(term: string, offset: number, slotId: string, seriesId?: string): Promise<SourceCardPage>;
}

const noRoom = () => undefined;
const noSubscription = () => noRoom;

/** Membership outlives the drawer and every navigation change inside this library. */
export function useRoomSession(api: SyncLibraryView | undefined, slots: readonly ConnectionSlot[]) {
  const [selection, select] = useState<{ id: string; visible: boolean }>();
  const [handle, setHandle] = useState<SyncRoomHandle>();
  const slot = slots.find(row => row.slotId === selection?.id);
  const slotId = slot?.slotId;
  useEffect(() => {
    if (!api || !slotId) { setHandle(undefined); select(undefined); return; }
    const next = api.open(slotId);
    setHandle(next);
    return () => next.close();
  }, [api, slotId]);
  const room = slotId && handle?.room.slotId === slotId ? handle.room : undefined;
  const state = useSyncExternalStore(room?.subscribe ?? noSubscription, room?.snapshot ?? noRoom);
  const bound = Boolean(state?.group || state?.pending || state?.rejoinId);
  const visible = Boolean(slot && selection?.visible);
  function open(id: string) {
    select({ id: bound && slotId ? slotId : id, visible: true });
  }
  function hide() { select(bound && slotId ? { id: slotId, visible: false } : undefined); }
  function resume() {
    if (!room || !state) return;
    open(room.slotId);
    if (!state.pending && state.rejoinAvailable && state.rejoinId) void room.join(state.rejoinId);
  }
  function enqueue(movie: LibraryMovie) {
    if (!room || movie.missing || movie.slotId !== slotId || !state?.group || state.pending || state.awaiting) return;
    open(room.slotId);
    void room.request(state.entries.length ? { type: 'append', itemIds: [movie.id] }
      : { type: 'setQueue', itemIds: [movie.id], index: 0, position: 0 }).catch(() => {});
  }
  return { room, state, slot, visible, open, hide, resume, enqueue,
    available: bound ? slots.filter(row => row.slotId === slotId) : slots,
    canRejoin: !!(state?.connected && !state.pending && state.rejoinId && state.rejoinAvailable) };
}

export const syncStateLabel = { idle: 'library:groupIdle', waiting: 'library:groupWaiting', paused: 'library:groupPaused',
  playing: 'library:groupPlaying' } as const;
export const syncErrorLabel = { denied: 'library:groupDenied', missing: 'library:groupMissing', 'not-member': 'library:groupLeft',
  'create-denied': 'library:groupCreateDenied', 'create-unconfirmed': 'library:groupCreateUnconfirmed', 'join-unconfirmed': 'library:groupJoinUnconfirmed',
  'group-in-use': 'library:groupInUse', request: 'library:requestError', playback: 'library:groupPlaybackError' } as const;
const repeatLabels = { none: 'library:groupRepeatNone', one: 'library:groupRepeatOne', all: 'library:groupRepeatAll' } as const;
const nextRepeat = { none: 'one', one: 'all', all: 'none' } as const;
const queuePageSize = 12;

export function syncItemAction(item: SourceMediaCard | LibraryMovie, inSeries = false) {
  const { heading, subtitle, text, code, name } = mediaHeading(item);
  const series = 'kind' in item && item.kind === 'series';
  return {
    label: message(series ? 'library:groupEpisodes' : 'library:groupAdd', { name: text }),
    title: inSeries && code || heading, detail: inSeries && code ? name : subtitle,
  };
}

export function useSyncPlayView(room: SyncPlayRoom, api: SyncLibraryView, visible: boolean, seed?: LibraryMovie) {
  const state = useSyncExternalStore(room.subscribe, room.snapshot);
  const [groups, setGroups] = useState<readonly SourceSyncGroup[]>([]);
  const [canCreate, setCanCreate] = useState(false);
  const [name, changeName] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [failedSearch, setFailedSearch] = useState<{ offset: number; series?: SourceMediaCard }>();
  const [term, changeTerm] = useState('');
  const [results, setResults] = useState<SourceCardPage>();
  const [show, setShow] = useState<SourceMediaCard>();
  const [searching, setSearching] = useState(false);
  const [listing, setListing] = useState(false);
  const parentResults = useRef<SourceCardPage | undefined>(undefined);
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
    setListing(false);
    if (!state.connected || groupId || (!visible && !state.rejoinId)) {
      setCanCreate(false);
      setGroups([]);
    } else if (!state.pending) {
      setListing(true);
      void room.list().then(list => {
        if (active) { setCanCreate(list.canCreate); setGroups(list.groups); setListing(false); }
      }, () => { if (active) { setCanCreate(false); setGroups([]); setListing(false); } });
    }
    return () => { active = false; };
  }, [room, state.connected, state.pending, state.rejoinId, groupId, visible, refresh]);

  useEffect(() => {
    if (groupId) changeName('');
    setResults(undefined); setShow(undefined); setSearching(false); setFailedSearch(undefined); changeTerm('');
    parentResults.current = undefined;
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
            names.current.set(id, mediaHeading(item).text);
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
      names.current.set(playback.entry.itemId, mediaHeading(movie).text);
      setDetail({ revision: playback.revision, movie });
    }, reason => { if (active) playback.failed(playbackFailure(reason)); });
    return () => { active = false; };
  }, [api, room, playback]);

  function setTerm(value: string) {
    searchVersion.current++;
    setShow(undefined); setResults(undefined); setFailedSearch(undefined); setSearching(false);
    changeTerm(value);
  }
  function backToResults() {
    searchVersion.current++;
    setResults(parentResults.current); setShow(undefined); setFailedSearch(undefined); setSearching(false);
  }
  async function search(offset = 0, series?: SourceMediaCard, retry = false) {
    if (searching || !term.trim() && !series) return;
    const version = ++searchVersion.current;
    if (!retry) setFailedSearch(undefined);
    setSearching(true);
    if (!offset) {
      if (series && !show) parentResults.current = results;
      setResults(undefined);
      setShow(series);
    }
    try {
      const page = await api.search(term.trim(), offset, room.slotId, series?.id);
      if (searchVersion.current !== version) return;
      setFailedSearch(undefined);
      const entries = page.entries.map(entry => series && entry.kind === 'episode' && !entry.seriesName
        ? { ...entry, seriesName: series.title } : entry);
      for (const entry of entries) if (entry.kind !== 'series') names.current.set(entry.id, mediaHeading(entry).text);
      setResults(previous => ({ ...page, entries: offset ? [...previous?.entries ?? [], ...entries] : entries }));
    } catch { if (searchVersion.current === version) setFailedSearch({ offset, series }); }
    finally { if (searchVersion.current === version) setSearching(false); }
  }
  function send(action: SyncAction) { void room.request(action).catch(() => {}); }
  function add(item: SourceMediaCard | LibraryMovie) {
    names.current.set(item.id, mediaHeading(item).text);
    send(state.entries.length ? { type: 'append', itemIds: [item.id] }
      : { type: 'setQueue', itemIds: [item.id], position: 0, index: 0 });
  }
  function queueItem(entry: SyncQueueEntry, index: number, t: typeof message) {
    const title = names.current.get(entry.itemId) ?? (seed?.id === entry.itemId ? mediaHeading(seed).text : undefined);
    const position = t('library:groupQueueItem', { number: index + 1 });
    return { title, label: title ? position + ' · ' + title : position };
  }
  const movie = playback && detail?.revision === playback.revision ? detail.movie : undefined;
  function selectResult(item: SourceMediaCard) {
    if (item.kind === 'series') void search(0, item);
    else if (item.playable && !item.missing) add(item);
  }
  const createFailed = state.error === 'create-denied' || state.error === 'create-unconfirmed';
  const listFailed = !state.group && state.connected && !!state.listFailed;
  function setName(next: string) {
    if (createFailed) room.dismissLobbyError();
    changeName(next);
  }
  function refreshRoom() {
    if (groupId) void room.refresh();
    else if (!listing && !state.pending && state.connected) {
      if (!listFailed) room.dismissLobbyError();
      setListing(true);
      setRefresh(value => value + 1);
    }
  }
  return { state, groups, canCreate, createFailed, name, setName, term, setTerm, results, search, add, queueItem, send, movie,
    offerSeed: !!seed && !term.trim() && !state.entries.some(entry => entry.itemId === seed.id),
    blocked: !state.connected || state.pending || !!state.awaiting, show, listing, searching, backToResults, selectResult,
    searchError: failedSearch && 'library:searchResultsFailed' as const,
    retrySearch: () => { if (failedSearch) void search(failedSearch.offset, failedSearch.series, true); },
    nextResults: () => { if (!failedSearch && !searching && results?.next != null) void search(results.next, show); },
    visibleEntries, moreQueue: visibleEntries.length < state.entries.length, showMoreQueue: () => setQueueLimit(value => value + queuePageSize),
    repeatLabel: repeatLabels[state.repeat], cycleRepeat: () => send({ type: 'repeat', mode: nextRepeat[state.repeat] }),
    refresh: refreshRoom, listFailed, playbackFailed: state.error === 'playback',
    error: state.playbackProblem ?? (state.group && state.error === 'request' ? 'library:groupUpdateFailed' as const
      : state.error ? syncErrorLabel[state.error] : undefined) };
}
