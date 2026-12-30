import type { SourceCardPage, SourceCollectionEdit, SourceListDeletion, SourceListMember, SourceMediaCard, SourceMediaList, SourcePlaylistEdit } from '@mediamanager/plugin-sdk';
import { memberSlides, type PhotoFeed } from './photos.ts';
import { useEffect, useRef, useState } from 'react';
import { appendEntries, checkNextPage, type AccountHome, type CatalogCard, type LibraryHome, type VideoPlaylist } from './home.ts';
import { formatPlaybackTime, message } from '@mediamanager/i18n';
import { mediaHeading } from './video.ts';
import { musicQueueTrack } from './music-queue.ts';
import type { createLibraryHub, LibraryMovie } from './library.ts';
import type { DeviceMedia, PlaybackController } from './device-playback.ts';
import type { PlaylistEditorClient, PlaylistEditorProps } from './playlist-settings.ts';
export { usePlaylistEditor, type PlaylistEditorProps } from './playlist-settings.ts';

type Client = PlaylistEditorClient & Pick<ReturnType<typeof createLibraryHub>, 'playlistDirectory' | 'collectionDirectory' | 'mediaList'
  | 'editPlaylist' | 'reviewPlaylistAddition' | 'editCollection' | 'photo' | 'instantMix' | 'reviewListDeletion' | 'deleteMediaList'>;
type ListEdit = { collection: true; change: SourceCollectionEdit } | { collection: false; change: SourcePlaylistEdit };
export type AddToPlaylist = (slot: string, ids: string[], title: string) => void;
export type ListRoute = { slot: string; collection?: boolean; id?: string; title?: string; itemIds?: string[]; selected?: number; selectedId?: string };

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
  const dirty = useRef<'views' | 'cards' | undefined>(undefined);
  const profiles = [...home.accounts, ...home.searchProfiles.accounts];
  const route = stack.at(-1), account = profiles.find(row => row.slot.slotId === route?.slot);
  useEffect(() => {
    if (route && !account && !home.pending.some(slot => slot.slotId === route.slot)) {
      update([]); dirty.current = undefined;
    }
  }, [route, account, home.pending]);
  function push(next: ListRoute) { update(rows => [...rows, next]); }
  function back() {
    update(rows => rows.slice(0, -1));
    if (stack.length === 1 && dirty.current) {
      if (dirty.current === 'views') home.refresh();
      else home.refreshCards();
      dirty.current = undefined;
    }
  }
  function select(index: number, selectedId?: string) {
    update(rows => rows.map((row, i) => i === rows.length - 1 ? { ...row, selected: index, selectedId } : row));
  }
  const add: AddToPlaylist = (slot, itemIds, title) => push({ slot, itemIds, title });
  const collect: AddToPlaylist = (slot, itemIds, title) => push({ slot, itemIds, title, collection: true });
  function available(slot: string) { return !!profiles.find(row => row.slot.slotId === slot)?.model.playlists; }
  function canCollect(slot: string) { return !!profiles.find(row => row.slot.slotId === slot)?.model.collectionEditing; }
  function changed(createdCollection = false) {
    // The first collection can introduce an entirely new library view.
    if (createdCollection && !account?.model.library.views.some(view => view.kind === 'collections')) dirty.current = 'views';
    else dirty.current ??= 'cards';
  }
  return { route, account, push, back, add, collect, select, changed, available, canCollect,
    refresh: home.refresh, nested: stack.length > 1, close: () => update([]) };
}

export interface ListProps {
  account: AccountHome;
  client: Client;
  devices: PlaybackController;
  route: ListRoute;
  navigation: ReturnType<typeof useListNavigation>;
  open(entry: CatalogCard): void;
  videoPlayback?: boolean;
  busy: boolean;
  problem?: string;
}

export function mergeMembers(old: SourceMediaList | undefined, page: SourceMediaList, offset: number) {
  if (!old || offset === 0) return page;
  if (old.id !== page.id || old.next !== offset || old.kind !== page.kind ||
    old.membershipRevision !== page.membershipRevision ||
    (old.total !== undefined && page.total !== undefined && old.total !== page.total) || old.editable !== page.editable ||
    page.entries.some(entry => entry.index < offset)) throw new Error('configuration-changed');
  return { ...page, ...(old.canMix && { canMix: true }), entries: [...old.entries, ...page.entries] };
}
function videoMember(card: SourceMediaCard) {
  return card.playable && !card.missing && ['movie', 'episode', 'video', 'trailer'].includes(card.kind);
}

export function nextPlaylistVideo(playlist?: VideoPlaylist): VideoPlaylist | undefined {
  return playlist && playlist.entries[playlist.index + 1] ? { ...playlist, index: playlist.index + 1 } : undefined;
}

/** Reauthorize just the requested occurrence. Never start the next item on a
 * substitute account or silently switch to a different edition. */
export async function playlistVideoDetail(playlist: VideoPlaylist,
  read: (id: string, version: string | undefined, slotId: string) => Promise<LibraryMovie>) {
  const entry = playlist.entries[playlist.index];
  if (!entry || !playlist.slotId) throw new Error('configuration-changed');
  const detail = await read(entry.id, entry.versionId, playlist.slotId);
  if (detail.slotId !== playlist.slotId || detail.id !== entry.id || detail.missing ||
      entry.versionId !== undefined && detail.versionId !== entry.versionId) throw new Error('configuration-changed');
  return detail;
}

/** Resolve a complete playback order before replacing a listener's queue.
 * Members may have gaps (hidden or unsupported types) and repeated media
 * IDs. Their server positions, not array offsets, identify the selection. */
async function reviewPlaylist(list: SourceMediaList, chosen: SourceListMember | undefined,
  read: (offset: number) => Promise<SourceMediaList>, current: () => boolean, media: 'audio' | 'video' | 'mix') {
  const cards: SourceMediaCard[] = [];
  const visible = new Map(list.entries.map(row => [row.index, row]));
  let start = -1, offset = 0, last = -1;
  const conflict = () => new Error('configuration-changed');
  if (list.kind !== 'playlist' || visible.size !== list.entries.length || (chosen && visible.get(chosen.index) !== chosen)) throw conflict();
  let canMix = false;
  for (;;) {
    if (!current()) return;
    const page = await read(offset);
    if (!current()) return;
    checkNextPage(page.next, offset);
    if (list.id !== page.id || page.kind !== 'playlist' || list.membershipRevision !== page.membershipRevision ||
        list.total !== page.total || page.next !== null && page.total !== undefined && page.next > page.total) throw conflict();
    canMix ||= !!page.canMix;
    for (const row of page.entries) {
      if (!Number.isSafeInteger(row.index) || row.index <= last || row.index < offset ||
          row.index >= (page.next ?? page.total ?? Infinity)) throw new Error('response');
      last = row.index;
      const previous = visible.get(row.index);
      if (!previous && row.index < (list.next ?? Infinity)) throw conflict();
      if (previous && (previous.entryId !== row.entryId || previous.card.id !== row.card.id ||
          previous.card.kind !== row.card.kind || previous.card.versionId !== row.card.versionId)) throw conflict();
      visible.delete(row.index);
      const { card } = row;
      if (media === 'video' ? videoMember(card)
        : !card.missing && card.playable && (card.kind === 'track' || card.kind === 'audiobook')) {
        if (row.index === chosen?.index) start = cards.length;
        cards.push(card);
      }
    }
    // The source computes a mix. Only revalidate what the user saw, without
    // loading the rest of a potentially very large playlist into the client.
    if (page.next == null || media === 'mix' && page.next === list.next) break;
    offset = page.next;
  }
  if (visible.size || (media === 'mix' ? !canMix || !cards.some(card => card.kind === 'track') : start < 0)) throw conflict();
  return { cards, start };
}

export function playlistSequence(list: SourceMediaList, chosen: SourceListMember,
  read: (offset: number) => Promise<SourceMediaList>, current: () => boolean, media: 'audio' | 'video') {
  return reviewPlaylist(list, chosen, read, current, media);
}

function playbackOrder(slotId: string, sequence: { cards: SourceMediaCard[]; start: number }): VideoPlaylist {
  return { slotId, index: sequence.start, entries: sequence.cards.map(({ id, versionId }) => ({ id, versionId })) };
}

export async function playlistMix(list: SourceMediaList, read: (offset: number) => Promise<SourceMediaList>,
  mix: (id: string) => ReturnType<Client['instantMix']>, current: () => boolean) {
  if (!list.canMix || list.kind !== 'playlist') throw new Error('unsupported');
  if (!current()) return;
  const tracks = await mix(list.id);
  if (!current()) return;
  if (!tracks.length) return tracks;
  if (await reviewPlaylist(list, undefined, read, current, 'mix') && current()) return tracks;
}
export function removalMessage(member: SourceListMember) {
  return member.removal === 'all-copies' ? 'catalog:removeCopies' as const : member.removal === 'possibly-all'
    ? 'catalog:removePossibleCopies' as const : 'catalog:removeSingle' as const;
}

export function useMediaList({ client, route, account, navigation, open, busy, videoPlayback }: ListProps) {
  const { slot, id, itemIds, selected } = route;
  const { revision } = account.model;
  const [directory, show] = useState<SourceCardPage>();
  const [list, set] = useState<SourceMediaList>();
  const [name, rename] = useState(''), [removing, confirm] = useState<SourceListMember>();
  const [deletion, review] = useState<SourceListDeletion>();
  const [duplicate, ask] = useState<{ id: string; title: string; itemCount: number; review: string }>();
  const [creating, setCreating] = useState(false);
  const [editing, editSettings] = useState<string>(), [updated, savedSettings] = useState<string>();
  const [onlineMetadata, setOnlineMetadata] = useState(false);
  const collection = list ? list.kind === 'collection' : route.collection === true;
  const [failed, fail] = useState(''), [reading, pending] = useState<number | undefined>(0), [saving, save] = useState(false);
  const [saved, success] = useState<{ title?: string; skipped?: boolean }>();
  const [photo, view] = useState<string>();
  const [castMember, cast] = useState<SourceListMember>();
  const [mixNotice, setMixNotice] = useState<'library:loading' | 'library:mixEmpty' | 'library:mixFailed'>();
  const [focus, restore] = useState(selected);
  const retryAt = useRef<{ index?: number; playlist?: string }>({});
  const generation = useRef(0), writing = useRef(false);
  const reader = useRef<AbortController>(undefined);
  function retireRead() {
    ++generation.current;
    reader.current?.abort();
    reader.current = undefined;
  }
  function beginRead() {
    retireRead();
    reader.current = new AbortController();
    return { serial: generation.current, signal: reader.current.signal };
  }
  const presentation = account.presentationState;
  const loading = presentation === 'refreshing' || reading !== undefined;
  const disabled = busy || saving || loading || !!presentation;
  // Reading another page need not prevent opening a row. Writes still wait for the full read.
  const selectDisabled = busy || saving || !!presentation || loading && (!reading || !!itemIds);
  const next = id ? list?.next : directory?.next;
  const editorKey = id && list?.id === id && list.kind === 'playlist' && list.editable && list.canEditSettings
    ? JSON.stringify([slot, revision, id]) : undefined;
  const openSettings = editorKey ? () => {
    if (!disabled) { savedSettings(undefined); editSettings(editorKey); }
  } : undefined;
  const editor: PlaylistEditorProps | undefined = id && editorKey && editing === editorKey ? {
    client, slot, revision, id,
    close(outcome) {
      editSettings(undefined);
      if (outcome === 'cancel') return;
      if (outcome === 'saved') savedSettings(editorKey);
      navigation.changed();
      void load(0, focus);
    },
  } : undefined;
  async function load(offset = 0, target?: number, playlist?: string, retrying = false) {
    const { serial, signal } = beginRead();
    setMixNotice(undefined);
    retryAt.current = { index: target, playlist };
    pending(offset);
    if (!retrying) fail('');
    try {
      let start = offset, members = offset ? list : undefined, choices = offset ? directory : undefined;
      do {
        let nextPage: number | null;
        if (id) {
          const page = await client.mediaList(slot, revision, id, start, undefined, signal);
          if (serial !== generation.current) return;
          checkNextPage(page.next, start);
          members = mergeMembers(members, page, start);
          set(members);
          nextPage = page.next;
        } else {
          const page = route.collection ? await client.collectionDirectory(slot, revision, start, signal)
            : await client.playlistDirectory(slot, revision, start, signal);
          if (serial !== generation.current) return;
          checkNextPage(page.next, start);
          const visible = route.collection && itemIds ? page.entries.filter(card => !itemIds.includes(card.id)) : page.entries;
          choices = { ...page, entries: appendEntries(choices?.entries ?? [], visible, card => card.id) };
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
    editSettings(undefined); savedSettings(undefined); review(undefined); ask(undefined);
    cast(undefined);
    // On return from playback the previous presentation is still visible, but
    // its source has already invalidated every cursor tied to that revision.
    if (presentation) {
      pending(undefined);
      fail(presentation === 'stale' ? 'request' : '');
      return;
    }
    void load(0, selected, route.selectedId);
    return retireRead;
  }, [client, slot, revision, id, route.collection, presentation]);

  async function edit(command: ListEdit, target?: number) {
    if (disabled || writing.current || saved) return;
    const { change } = command;
    writing.current = true;
    retryAt.current = change.type === 'add' ? { index: directory?.entries.findIndex(row => row.id === change.id), playlist: change.id }
      : change.type === 'create' ? {} : { index: change.index };
    const serial = generation.current;
    save(true); fail(''); confirm(undefined);
    try {
      let result: { id: string; addedCount?: number };
      if (command.collection) result = await client.editCollection(slot, revision, command.change);
      else {
        let request = command.change;
        if (request.type === 'add' && !request.decision) {
          const { id, itemIds } = request;
          const title = directory?.entries.find(row => row.id === id)?.title;
          if (!title) throw new Error('configuration-changed');
          const summary = await client.reviewPlaylistAddition(slot, revision, { id, title, itemIds });
          if (serial !== generation.current) return;
          if (summary?.containsDuplicates) {
            restore(retryAt.current.index);
            ask({ id, title, itemCount: summary.itemCount, review: summary.review });
            return;
          }
          if (summary) request = { ...request, decision: { review: summary.review, duplicates: 'skip' } };
        }
        result = await client.editPlaylist(slot, revision, request);
      }
      if (serial !== generation.current) return;
      if (result.addedCount !== 0) navigation.changed(command.collection && change.type === 'create');
      if (itemIds) success({ skipped: result.addedCount === 0,
        title: change.type === 'create' ? change.name : directory?.entries.find(row => row.id === result.id)?.title });
      else {
        // Keep the disabled rows in place until the server confirms the new order.
        if (target != null) navigation.select(target);
        await load(0, target);
      }
    } catch (reason) {
      if (serial !== generation.current) return;
      const error = reason instanceof Error && reason.message || 'request';
      if (command.collection && change.type === 'create') {
        // The server might have created the set even if its response or the
        // initial links were lost. Return to the directory on a read-only retry.
        navigation.changed(true);
        setCreating(false);
        show(undefined);
        const denied = error === 'unauthorized' || error === 'forbidden';
        fail(denied ? error : 'collection-unconfirmed');
      } else fail(error);
    } finally {
      if (serial === generation.current && change.type === 'add' && 'decision' in change) ask(undefined);
      writing.current = false; save(false);
    }
  }
  function resolveDuplicates(duplicates: 'skip' | 'keep') {
    if (duplicate && itemIds && !collection) void edit({ collection: false, change: { type: 'add', itemIds,
      id: duplicate.id, decision: { review: duplicate.review, duplicates } } });
  }
  const deleteLabel = message(collection ? 'catalog:deleteCollection' : 'catalog:deletePlaylist');
  const deleteHint = message(collection ? 'catalog:deleteCollectionHint' : 'catalog:deletePlaylistHint');
  const deletable = !itemIds && !failed && !!id && list?.id === id && list.canDelete === true;
  async function deleteList(confirmed?: SourceListDeletion) {
    if (!deletable || disabled || writing.current || confirmed !== deletion) return;
    const serial = generation.current;
    writing.current = true;
    save(true);
    savedSettings(undefined);
    try {
      if (!confirmed) {
        const { title, kind, membershipRevision } = list;
        const preview = await client.reviewListDeletion(slot, revision, { id, title, kind, membershipRevision });
        if (serial === generation.current) review(preview);
        return;
      }
      await client.deleteMediaList(slot, revision, confirmed);
      if (serial !== generation.current) return;
      navigation.changed();
      navigation.back();
    } catch (reason) {
      if (serial !== generation.current) return;
      const error = reason instanceof Error ? reason.message : '';
      review(undefined);
      if (confirmed) navigation.changed();
      // Re-reading is safe after an interrupted response. Never replay a delete.
      if (error === 'forbidden' || error === 'unauthorized' || confirmed) set(undefined);
      fail(['forbidden', 'unauthorized', 'configuration-changed'].includes(error) ? error :
        confirmed ? 'deletion-unconfirmed' : 'request');
    } finally {
      writing.current = false;
      if (serial === generation.current) save(false);
    }
  }
  function create() {
    if (!itemIds?.length || !name.trim()) return;
    const change = { type: 'create' as const, itemIds, name: name.trim() };
    if (collection && account.model.collectionEditing?.onlineMetadata) {
      void edit({ collection: true, change: { ...change, allowOnlineMetadata: onlineMetadata } });
    } else void edit({ collection, change });
  }
  function choose(card: SourceMediaCard) {
    if (selectDisabled) return;
    if (itemIds) void edit({ collection, change: { type: 'add', itemIds, id: card.id } });
    else {
      if (directory) navigation.select(directory.entries.indexOf(card), card.id);
      navigation.push({ slot, id: card.id, title: card.title, collection: card.kind === 'collection' });
    }
  }
  function back() {
    if (saving) return;
    if (castMember) { restore(castMember.index); cast(undefined); }
    else if (duplicate) ask(undefined);
    else if (deletion) review(undefined);
    else if (removing) confirm(undefined);
    else if (creating && !saved) { setCreating(false); fail(''); }
    else { retireRead(); navigation.back(); }
  }
  function canPlayVideo(card: SourceMediaCard) {
    return videoPlayback && list?.kind === 'playlist' && account.slot.playable && account.slot.playbackAllowed !== false && videoMember(card);
  }
  function canCast(card: SourceMediaCard) {
    const source = account.slot;
    if (source.isApiKeyAdmin || !source.playable || !source.capabilities.includes('devicePlayback')) return false;
    if (canPlayVideo(card)) return true;
    return list?.kind === 'playlist' && source.capabilities.includes('audioCasting') && card.playable && !card.missing &&
      (card.kind === 'track' || card.kind === 'audiobook');
  }
  function castFrom(member: SourceListMember) {
    if (disabled || !canCast(member.card) || !list?.entries.includes(member)) return;
    navigation.select(member.index);
    cast(member);
  }
  const casting: DeviceMedia | undefined = castMember && list && canCast(castMember.card) &&
    list.entries.includes(castMember) ? {
      slotId: slot, id: castMember.card.id, versionId: castMember.card.versionId,
      media: videoMember(castMember.card) ? 'video' : 'audio',
      title: [list.title, castMember.index + 1, mediaHeading(castMember.card).text].join(' · '),
      async preparePlaylist(active, signal) {
        const serial = generation.current;
        const current = () => active() && !signal?.aborted && serial === generation.current;
        const sequence = await playlistSequence(list, castMember,
          offset => client.mediaList(slot, revision, list.id, offset, { playback: true }, signal), current,
          videoMember(castMember.card) ? 'video' : 'audio');
        if (sequence && current()) return playbackOrder(slot, sequence);
      },
    } : undefined;
  function playVideo(member: SourceListMember) {
    if (selectDisabled || !list || !canPlayVideo(member.card)) return;
    navigation.select(member.index);
    void playFrom(list, member, 'video');
  }
  const canMix = list?.kind === 'playlist' && list.id === id && list.canMix && !itemIds && !failed &&
    account.slot.playable && !account.slot.isApiKeyAdmin && account.slot.capabilities.includes('music') &&
    account.slot.capabilities.includes('instantMix');
  function cancelMix() {
    if (mixNotice !== 'library:loading') return;
    retireRead();
    pending(undefined);
    setMixNotice(undefined);
  }
  async function startMix() {
    if (!canMix || !list || disabled || editor || removing) return;
    const { serial, signal } = beginRead();
    const current = () => serial === generation.current;
    pending(0);
    setMixNotice('library:loading');
    try {
      const tracks = await playlistMix(list, offset => client.mediaList(slot, revision, list.id, offset, { playback: true }, signal),
        seed => client.instantMix(seed, slot, signal), current);
      if (!current() || !tracks) return;
      const first = tracks[0];
      if (!first) { setMixNotice('library:mixEmpty'); return; }
      setMixNotice(undefined);
      open({ slot: account.slot, card: { id: first.id, title: first.title, duration: first.duration, position: first.position,
        overview: '', playable: true, kind: 'track' }, musicSequence: { tracks, start: 0 } });
    } catch (reason) {
      if (!current()) return;
      const error = reason instanceof Error ? reason.message : '';
      if (['forbidden', 'unauthorized', 'configuration-changed'].includes(error)) {
        setMixNotice(undefined);
        set(undefined);
        fail(error);
      } else setMixNotice('library:mixFailed');
    } finally { if (current()) pending(undefined); }
  }
  async function playFrom(playlist: SourceMediaList, member: SourceListMember, media: 'audio' | 'video') {
    const { serial, signal } = beginRead();
    retryAt.current = { index: member.index };
    pending(0);
    fail('');
    try {
      const sequence = await playlistSequence(playlist, member,
        offset => client.mediaList(slot, revision, playlist.id, offset, { playback: true }, signal),
        () => serial === generation.current, media);
      if (!sequence || serial !== generation.current) return;
      const card = sequence.cards[sequence.start]!;
      if (media === 'audio') open({ slot: account.slot, card, musicSequence: { tracks: sequence.cards.map(musicQueueTrack), start: sequence.start } });
      else open({ slot: account.slot, card, videoSequence: playbackOrder(slot, sequence) });
    } catch (reason) {
      if (serial !== generation.current) return;
      const error = reason instanceof Error ? reason.message : '';
      if (error === 'forbidden' || error === 'unauthorized') set(undefined);
      fail(error || 'request');
    } finally { if (serial === generation.current) pending(undefined); }
  }
  function unavailable(card: SourceMediaCard) {
    return !!card.missing || (list?.kind === 'playlist' && (card.kind === 'track' || card.kind === 'audiobook') &&
      (!card.playable || !account.slot.capabilities.includes('music')));
  }
  function activate(member: SourceListMember) {
    if (selectDisabled || unavailable(member.card)) return;
    navigation.select(member.index);
    const card = member.card;
    if (card.kind === 'playlist' || card.kind === 'collection') choose(card);
    else if (card.kind === 'photo') view(String(member.index));
    else if (list?.kind === 'playlist' && (card.kind === 'track' || card.kind === 'audiobook')) void playFrom(list, member, 'audio');
    else open({ slot: account.slot, card });
  }
  function move(member: SourceListMember, to: number) {
    if (!member.canMove || !member.entryId || to === member.index || !id || !list?.entries.some(row => row.index === to)) return;
    if (!collection) void edit({ collection: false, change: { type: 'move', id, itemId: member.card.id, entryId: member.entryId, index: member.index, to } }, to);
  }
  function remove() {
    if (!removing?.canRemove || !id) return;
    const change = { type: 'remove' as const, id, itemId: removing.card.id, index: removing.index };
    const target = Math.max(0, removing.index - 1);
    if (collection) void edit({ collection, change }, target);
    else if (removing.entryId) void edit({ collection, change: { ...change, entryId: removing.entryId,
      confirmAllCopies: removing.removal !== 'single' } }, target);
  }
  // A denied read clears the directory or list. A denied edit leaves it in place.
  const permissionError = !collection && (directory || list) ? 'catalog:playlistPermission' : 'library:forbidden';
  const retryPage = failed === 'more' && next != null;
  const error = !failed ? undefined : retryPage ? 'library:moreFailed' : failed === 'unauthorized' ? 'library:expired' : failed === 'forbidden' ? permissionError
    : failed === 'collection-unconfirmed' ? 'catalog:collectionUnconfirmed'
    : failed === 'deletion-unconfirmed' ? 'catalog:deleteListUnconfirmed'
    : failed === 'configuration-changed' ? collection ? 'catalog:collectionChanged' : 'catalog:listChanged' : 'library:requestError';
  function retry() {
    if (presentation === 'stale' && !busy && !saving) { navigation.refresh(); return; }
    if (!disabled && failed) void load(retryPage ? next ?? 0 : 0, retryAt.current.index, retryAt.current.playlist, true);
  }
  const feed: PhotoFeed | undefined = photo && list ? {
    slides: memberSlides(slot, list.entries), client, loading,
    more: next != null ? () => void load(next) : undefined,
    retry: failed ? retry : undefined,
  } : undefined;
  function closePhoto(key: string) { view(undefined); navigation.select(Number(key)); restore(Number(key)); }
  const createLabel = message(collection ? 'catalog:createCollection' : 'catalog:savePlaylist');
  const title = itemIds ? creating && !saved ? createLabel : message(collection ? 'catalog:addToCollection' : 'catalog:addToPlaylist')
    : list?.title ?? route.title ?? message(collection ? 'catalog:collections' : 'catalog:playlistTitle');
  const nameLabel = message(collection ? 'catalog:collectionName' : 'catalog:playlistName');
  const removeLabel = message(collection ? 'catalog:removeFromCollection' : 'catalog:removeItem');
  const confirmRemoval = removing && message(collection ? 'catalog:confirmCollectionRemoval' : removalMessage(removing));
  const savedLabel = message(collection ? 'catalog:collectionSaved' : saved?.skipped ? 'catalog:playlistUnchanged' : 'catalog:playlistSaved');
  const duplicateLabel = message(duplicate?.itemCount === 1 ? 'catalog:playlistDuplicate' : 'catalog:playlistDuplicates');
  const emptyLabel = message(collection ? 'catalog:emptyCollection' : 'catalog:emptyList');
  const metadataToggle = collection && account.model.collectionEditing?.onlineMetadata
    ? { label: message('catalog:collectionMetadata'), checked: onlineMetadata, onChange: setOnlineMetadata } : undefined;
  const showForm = !!itemIds && !!directory && (creating || !directory.entries.length);
  return { photo, feed, closePhoto, directory: creating ? undefined : directory, list, saving, saved, name, rename, disabled, loading,
    startMix: canMix ? startMix : undefined, mixNotice, cancelMix,
    editor, openSettings, settingsSaved: !!editorKey && updated === editorKey && !failed && !loading,
    deleteLabel, deleteHint, deletion, openDeletion: deletable ? () => void deleteList() : undefined,
    confirmDeletion: () => { if (deletion) void deleteList(deletion); },
    duplicate, duplicateLabel, resolveDuplicates,
    collection, metadataToggle, createLabel, nameLabel, savedLabel, removeLabel, confirmRemoval, emptyLabel,
    title, creating, showForm, beginCreate: () => { fail(''); setCreating(true); }, next: creating || error ? undefined : next,
    error, focus, back, removing, confirm, create, choose, unavailable, selectDisabled, retryPage, retry, canPlayVideo, playVideo,
    canCast, castFrom, casting,
    activate, move, remove, more: () => { if (!disabled && next != null) void load(next, id ? next : directory?.entries.length); },
  } as const;
}
