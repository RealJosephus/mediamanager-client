import type { SourceCardPage, SourceListMember, SourceMediaCard, SourceMediaList, SourcePlaylistEdit } from '@mediamanager/plugin-sdk';
import { memberSlides, type PhotoFeed } from './photos.ts';
import { useEffect, useRef, useState } from 'react';
import { appendEntries, checkNextPage, type AccountHome, type CatalogCard, type LibraryHome } from './home.ts';
import { formatPlaybackTime, message } from '@mediamanager/i18n';
import { mediaHeading } from './video.ts';
import type { createLibraryHub } from './library.ts';

type Client = Pick<ReturnType<typeof createLibraryHub>, 'playlistDirectory' | 'mediaList' | 'editPlaylist' | 'photo'>;
export type AddToPlaylist = (slot: string, ids: string[], title: string) => void;
export type ListRoute = { slot: string; id?: string; title?: string; itemIds?: string[]; selected?: number; selectedId?: string };

export function canAddToList(card: SourceMediaCard) {
  return !card.missing && ['movie', 'video', 'episode', 'track', 'album', 'audiobook', 'series', 'season', 'trailer', 'photo'].includes(card.kind);
}
export function listMemberCaption({ card, firstCopyOnly }: SourceListMember, t: typeof message) {
  const title = mediaHeading(card);
  const info = [card.kind !== 'episode' && card.seriesName, card.kind !== 'episode' && card.year,
    card.duration > 0 && formatPlaybackTime(card.duration), card.played && t('library:watched'),
    card.missing && t('library:missing')].filter(Boolean).join(' · ');
  return { ...title, info, note: firstCopyOnly ? t('catalog:firstCopy') : undefined };
}
export function useListNavigation(home: LibraryHome) {
  const [stack, update] = useState<ListRoute[]>([]);
  const dirty = useRef(false);
  const route = stack.at(-1), account = home.accounts.find(row => row.slot.slotId === route?.slot);
  useEffect(() => {
    if (route && !account && !home.pending.some(slot => slot.slotId === route.slot)) {
      update([]); dirty.current = false;
    }
  }, [route, account, home.pending]);
  function push(next: ListRoute) { update(rows => [...rows, next]); }
  function back() {
    update(rows => rows.slice(0, -1));
    if (stack.length === 1 && dirty.current) { dirty.current = false; home.refreshCards(); }
  }
  function select(index: number, selectedId?: string) {
    update(rows => rows.map((row, i) => i === rows.length - 1 ? { ...row, selected: index, selectedId } : row));
  }
  const add: AddToPlaylist = (slot, itemIds, title) => push({ slot, itemIds, title });
  function available(slot: string) { return !!home.accounts.find(row => row.slot.slotId === slot)?.model.playlists; }
  function changed() { dirty.current = true; }
  return { route, account, push, back, add, select, changed, available, nested: stack.length > 1, close: () => update([]) };
}

export interface ListProps {
  account: AccountHome;
  client: Client;
  route: ListRoute;
  navigation: ReturnType<typeof useListNavigation>;
  open(entry: CatalogCard): void;
  busy: boolean;
  problem?: string;
}

export function mergeMembers(old: SourceMediaList | undefined, page: SourceMediaList, offset: number) {
  if (!old || offset === 0) return page;
  if (old.id !== page.id || old.next !== offset || old.kind !== page.kind ||
    (old.total !== undefined && page.total !== undefined && old.total !== page.total) || old.editable !== page.editable ||
    page.entries.some(entry => entry.index < offset)) throw new Error('configuration-changed');
  return { ...page, entries: [...old.entries, ...page.entries] };
}
export function removalMessage(member: SourceListMember) {
  return member.removal === 'all-copies' ? 'catalog:removeCopies' as const : member.removal === 'possibly-all'
    ? 'catalog:removePossibleCopies' as const : 'catalog:removeSingle' as const;
}

export function useMediaList({ client, route, account, navigation, open, busy }: ListProps) {
  const { slot, id, itemIds, selected } = route;
  const { revision } = account.model;
  const [directory, show] = useState<SourceCardPage>();
  const [list, set] = useState<SourceMediaList>();
  const [name, rename] = useState(''), [removing, confirm] = useState<SourceListMember>();
  const [creating, setCreating] = useState(false);
  const [failed, fail] = useState(''), [reading, pending] = useState<number | undefined>(0), [saving, save] = useState(false);
  const [saved, success] = useState<{ title?: string }>();
  const [photo, view] = useState<string>();
  const [focus, restore] = useState(selected);
  const retryAt = useRef<{ index?: number; playlist?: string }>({});
  const generation = useRef(0), writing = useRef(false);
  const loading = reading !== undefined;
  const disabled = busy || saving || loading;
  // Reading another page need not prevent opening a row. Writes still wait for the full read.
  const selectDisabled = busy || saving || loading && (!reading || !!itemIds);
  const next = id ? list?.next : directory?.next;
  async function load(offset = 0, target?: number, playlist?: string, retrying = false) {
    const serial = ++generation.current;
    retryAt.current = { index: target, playlist };
    pending(offset);
    if (!retrying) fail('');
    try {
      let start = offset, members = offset ? list : undefined, choices = offset ? directory : undefined;
      do {
        let nextPage: number | null;
        if (id) {
          const page = await client.mediaList(slot, revision, id, start);
          if (serial !== generation.current) return;
          checkNextPage(page.next, start);
          members = mergeMembers(members, page, start);
          set(members);
          nextPage = page.next;
        } else {
          const page = await client.playlistDirectory(slot, revision, start);
          if (serial !== generation.current) return;
          checkNextPage(page.next, start);
          choices = { ...page, entries: appendEntries(choices?.entries ?? [], page.entries, card => card.id) };
          show(choices);
          nextPage = page.next;
          // Prefer the same playlist if the directory was re-sorted while it was open.
          const found = playlist ? choices.entries.findIndex(row => row.id === playlist) : -1;
          if (found >= 0) { target = found; break; }
        }
        if (nextPage == null || target == null || nextPage > target) break;
        start = nextPage;
      } while (true);
      fail('');
      restore(target);
    } catch (reason) {
      if (serial === generation.current) {
        const error = reason instanceof Error ? reason.message : '';
        const denied = ['unauthorized', 'forbidden'].includes(error);
        if (denied) { set(undefined); show(undefined); }
        else if (id && !offset) set(undefined);
        fail(offset && !denied && error !== 'configuration-changed' ? 'more' : error || 'request');
      }
    } finally { if (serial === generation.current) pending(undefined); }
  }
  useEffect(() => {
    void load(0, selected, route.selectedId);
    return () => { ++generation.current; };
  }, [client, slot, revision, id]);

  async function edit(change: SourcePlaylistEdit, target?: number) {
    if (disabled || writing.current || saved) return;
    writing.current = true;
    retryAt.current = change.type === 'add' ? { index: directory?.entries.findIndex(row => row.id === change.id), playlist: change.id }
      : change.type === 'create' ? {} : { index: change.index };
    const serial = generation.current;
    save(true); fail(''); confirm(undefined);
    try {
      const result = await client.editPlaylist(slot, revision, change);
      if (serial !== generation.current) return;
      navigation.changed();
      if (itemIds) success({ title: change.type === 'create' ? change.name : directory?.entries.find(row => row.id === result.id)?.title });
      else {
        // Keep the disabled rows in place until the server confirms the new order.
        if (target != null) navigation.select(target);
        await load(0, target);
      }
    } catch (reason) {
      if (serial === generation.current) fail(reason instanceof Error && reason.message || 'request');
    } finally { writing.current = false; save(false); }
  }
  function create() {
    if (itemIds?.length && name.trim()) void edit({ type: 'create', itemIds, name: name.trim() });
  }
  function choose(card: SourceMediaCard) {
    if (selectDisabled) return;
    if (itemIds) void edit({ type: 'add', itemIds, id: card.id });
    else {
      if (directory) navigation.select(directory.entries.indexOf(card), card.id);
      navigation.push({ slot, id: card.id, title: card.title });
    }
  }
  function back() {
    if (saving) return;
    if (removing) confirm(undefined);
    else if (creating && !saved) { setCreating(false); fail(''); }
    else navigation.back();
  }
  function activate(member: SourceListMember) {
    if (selectDisabled) return;
    navigation.select(member.index);
    const card = member.card;
    if (card.kind === 'playlist' || card.kind === 'collection') choose(card);
    else if (card.kind === 'photo') view(String(member.index));
    else open({ slot: account.slot, card });
  }
  function move(member: SourceListMember, to: number) {
    if (!member.canMove || !member.entryId || to === member.index || !id || !list?.entries.some(row => row.index === to)) return;
    void edit({ type: 'move', id, itemId: member.card.id, entryId: member.entryId, index: member.index, to }, to);
  }
  function remove() {
    if (!removing?.entryId || !removing.canRemove || !id) return;
    void edit({ type: 'remove', id, itemId: removing.card.id, entryId: removing.entryId, index: removing.index,
      confirmAllCopies: removing.removal !== 'single' }, Math.max(0, removing.index - 1));
  }
  // A denied read clears the directory or list. A denied edit leaves it in place.
  const permissionError = directory || list ? 'catalog:playlistPermission' : 'library:forbidden';
  const retryPage = failed === 'more' && next != null;
  const error = !failed ? undefined : retryPage ? 'library:moreFailed' : failed === 'unauthorized' ? 'library:expired' : failed === 'forbidden' ? permissionError
    : failed === 'configuration-changed' ? 'catalog:listChanged' : 'library:requestError';
  function retry() {
    if (!disabled && failed) void load(retryPage ? next ?? 0 : 0, retryAt.current.index, retryAt.current.playlist, true);
  }
  const feed: PhotoFeed | undefined = photo && list ? {
    slides: memberSlides(slot, list.entries), client, loading,
    more: next != null ? () => void load(next) : undefined,
    retry: failed ? retry : undefined,
  } : undefined;
  function closePhoto(key: string) { view(undefined); navigation.select(Number(key)); restore(Number(key)); }
  const title = itemIds ? message(creating && !saved ? 'catalog:savePlaylist' : 'catalog:addToPlaylist')
    : list?.title ?? route.title ?? message('catalog:playlistTitle');
  const showForm = !!itemIds && !!directory && (creating || !directory.entries.length);
  return { photo, feed, closePhoto, directory: creating ? undefined : directory, list, saving, saved, name, rename, disabled, loading,
    title, creating, showForm, beginCreate: () => { fail(''); setCreating(true); }, next: creating || error ? undefined : next,
    error, focus, back, removing, confirm, create, choose, selectDisabled, retryPage, retry,
    activate, move, remove, more: () => { if (!disabled && next != null) void load(next, id ? next : directory?.entries.length); },
  } as const;
}
