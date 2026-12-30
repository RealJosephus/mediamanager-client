// @ts-check
import { cardPage, checkedId, image, key, record, validId } from './presentation-cards.mjs';
import { readSettings, settingsUpdate } from './playlist-settings.mjs';
import { strongETag } from './media-browser-configuration.mjs';
import { deletionPaths, verifyRemoval, waitForServerUpdate } from './media-browser-deletion.mjs';
import { validMetadataId } from './metadata-page.mjs';

/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistContract & import('../plugin-sdk/src/index.ts').SourceCollectionContract} Contract */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceListMember} Member */
/** @typedef {Record<string, any>} Row */
/** @typedef {{name: string; locked: boolean}} InitialCollection */
/** @typedef {(options: { accountItems: string; collection: string; present: string[]; absent?: string;
 *  initial?: InitialCollection;
 *  get(path: string, signal: AbortSignal): Promise<Row>; signal?: AbortSignal }) => Promise<void>} ConfirmCollection */
/** @typedef {{stageCreation(sources: Row[]): boolean; confirm: ConfirmCollection}} CollectionWrites */
/** @typedef {(members: readonly string[], from: number, to: number) => { item: string; requested: number; after: string[] }[]} PlaylistMoves */
/** @typedef {import('./playlist-settings.mjs').SettingsMode} SettingsMode */
/** @typedef {(version: unknown) => { entryIds: boolean; move?: PlaylistMoves; settings?: SettingsMode }} PlaylistRules */
/** @typedef {Awaited<ReturnType<Contract['mediaList']>>} MediaList */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceListTarget} Target */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceListDeletion} Review */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistAddition} Addition */
/** @typedef {import('../plugin-sdk/src/index.ts').SourcePlaylistAdditionReview} AdditionReview */
/** @typedef {{ list: MediaList; rows: Row[]; order?: readonly string[] }} ListPage */
const limit = 40;

/** @param {Row} policy */
export function managesCollections(policy) {
  return policy.IsDisabled !== true && (policy.IsAdministrator === true || policy.EnableCollectionManagement === true);
}

/** @param {Row} row @param {boolean} variant */
export function collectionCandidate(row, variant) {
  if (!row.Type || row.CollectionType || row.IsMissing || row.IsPlaceHolder || row.LocationType === 'Virtual' ||
      row.MediaType === 'Photo' || row.Type === 'Recording' && row.Status !== 'Completed') return false;
  if (variant && (row.CanEditItems === false || ['BoxSet', 'Tag', 'TvChannel', 'Channel', 'VirtualFolder'].includes(row.Type))) return false;
  return !['Genre', 'MusicGenre', 'Studio', 'UserView', 'CollectionFolder', 'Audio', 'Photo', 'Program', 'Timer', 'SeriesTimer'].includes(row.Type);
}

/** @param {unknown} value */
function id(value) {
  const result = checkedId(value);
  if (result.includes(',')) throw new Error('response');
  return result;
}

/** @param {number} offset */
function pagination(offset) {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('response');
  return new URLSearchParams({ StartIndex: String(offset), Limit: String(limit), EnableTotalRecordCount: 'true',
    EnableImages: 'true', EnableUserData: 'true', ImageTypeLimit: '1', EnableImageTypes: 'Primary,Thumb,Backdrop',
    Fields: 'Overview,ProviderIds,CanDownload' });
}

/** @param {unknown} value */
function totalCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** @param {unknown} value */
function entryId(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
  return validId(value) && !value.includes(',') ? value : undefined;
}

/**
 * The item endpoint exposes only visible children. Read editable membership separately so hidden children
 * and duplicates outside the visible page cannot silently change the target of an edit.
 * @param {{ userId: string; variant: boolean; native: boolean; root: string | URL; request(path: string, init?: RequestInit): Promise<Response>;
 *   readAccount(signal?: AbortSignal): Promise<{ policy: Row }>; collectionWrites?: CollectionWrites;
 *   check(revision: string): { map(row: Row): Member['card'] | undefined; policy: Row; sources: Row[]; playlistEntryIds: boolean;
 *     playlistMove?: PlaylistMoves; playlistSettingsMode?: SettingsMode; playlistAdditionReview?: boolean } }} api
 * @returns {Contract}
 */
export function playlistMethods({ userId, variant, native, root, request, check, readAccount, collectionWrites }) {
  const accountItems = 'Users/' + encodeURIComponent(id(userId)) + '/Items';
  const user = encodeURIComponent(userId);
  // The server exposes revision-bound occurrences under its Emby prefix.
  // The regular Jellyfin route addresses media IDs and removes all copies.
  const occurrencePrefix = native ? 'emby/' : '';
  let writing = false;
  const instance = globalThis.crypto?.randomUUID?.() ?? Date.now().toString(36) + Math.random().toString(36);
  let serial = 0;
  /** @type {{ revision: string; display: Review; signature: string } | undefined} */
  let deletion;
  /** @type {{ turn: number; revision: string; title: string; selection: string; signature: string; summary: AdditionReview } | undefined} */
  let addition;
  /** @param {AbortSignal} [signal] */
  function bounded(signal) {
    if (signal?.aborted) throw new Error('forbidden');
    return signal && AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
  }
  /** @param {string} path @param {RequestInit} init @param {AbortSignal} [signal] */
  async function send(path, init, signal) {
    const response = await request(path, { ...init, signal: bounded(signal) });
    if (signal?.aborted) throw new Error('forbidden');
    return response;
  }
  /** @param {string} path @param {AbortSignal} [signal] */
  const get = async (path, signal) => {
    const data = await (await send(path, {}, signal)).json();
    if (signal?.aborted) throw new Error('forbidden');
    return record(data);
  };
  /** @param {string} path @param {AbortSignal} [signal] */
  const restricted = async (path, signal) => {
    try { return await get(path, signal); }
    catch (reason) {
      if (signal?.aborted) throw new Error('forbidden');
      if (reason instanceof Error && (reason.message === 'unauthorized' || reason.message === 'configuration-changed')) throw reason;
      return undefined;
    }
  };

  /** @param {string} revision @param {AbortSignal} [signal] */
  async function collectionGrant(revision, signal) {
    if (!managesCollections(check(revision).policy)) return false;
    const { policy } = await readAccount(bounded(signal));
    check(revision);
    return managesCollections(policy);
  }

  /** @param {string} revision @param {number} offset @param {'Playlist' | 'BoxSet'} type @param {AbortSignal} [signal] */
  const directory = async (revision, offset, type, signal) => {
    if (type === 'BoxSet' && !await collectionGrant(revision, signal)) throw new Error('forbidden');
    check(revision);
    const params = pagination(offset);
    params.set('IncludeItemTypes', type);
    if (variant && type === 'BoxSet') params.set('CanEditItems', 'true');
    params.set('Recursive', 'true');
    params.set('SortBy', 'SortName');
    const page = await get(accountItems + '?' + params, signal);
    const state = check(revision);
    return cardPage(page, offset, limit, row => row.Type === type &&
      !(variant && type === 'BoxSet' && row.CanEditItems === false) ? state.map(row) : undefined);
  };

  /** @param {string} listId @param {AbortSignal} [signal] @param {boolean} [playback] */
  async function access(listId, signal, playback) {
    const encoded = encodeURIComponent(id(listId));
    const item = await get(accountItems + '/' + encoded, signal);
    if (key(item.Id) !== key(listId) || !['Playlist', 'BoxSet'].includes(item.Type) || !item.Name) throw new Error('response');
    const collection = item.Type === 'BoxSet';
    const base = 'Playlists/' + encoded;
    if (collection || playback) return { base, item, collection, editable: false };
    if (variant) {
      if (typeof item.CanEditItems === 'boolean') return { base, item, collection, editable: item.CanEditItems };
      // Some Emby releases omit affirmative flags from the detail DTO. Ask
      // for this playlist through the same editable list as the add dialog.
      const filters = new URLSearchParams({ Ids: listId, Recursive: 'true', IncludeItemTypes: 'Playlist',
        CanEditItems: 'true', EnableImages: 'false', EnableUserData: 'false', Limit: '1' });
      const result = await restricted(accountItems + '?' + filters, signal);
      const candidate = Array.isArray(result?.Items) && result.Items.length === 1 ? result.Items[0] : undefined;
      return { base, item, collection, editable: candidate?.Type === 'Playlist' &&
        key(candidate.Id) === key(listId) && candidate.CanEditItems !== false };
    }
    const grant = await restricted(base + '/Users/' + user, signal);
    return { base, item, collection, editable: !!grant && key(grant.UserId) === key(userId) && grant.CanEdit === true };
  }

  /** @type {(revision: string, listId: string, offset: number, signal?: AbortSignal, mode?: 'display' | 'playback' | 'edit') => Promise<ListPage>} */
  const readMediaList = async (revision, listId, offset, signal, mode = 'edit') => {
    const playback = mode === 'playback';
    const params = pagination(offset);
    const { playlistEntryIds } = check(revision);
    const { base, item, collection, editable: playlistGrant } = await access(listId, signal, playback);
    check(revision);
    params.set('UserId', userId);
    if (collection || variant) params.set('ParentId', listId);
    if (variant && !collection) {
      params.set('SortBy', 'ListItemOrder');
      params.set('Fields', 'Overview,ProviderIds,ParentId,CanDownload');
    }
    const [page, membership, editable, removal] = await Promise.all([
      get((collection || variant ? accountItems : occurrencePrefix + base + '/Items') + '?' + params, signal),
      playlistGrant && !playlistEntryIds ? restricted(base, signal) : undefined,
      collection ? !playback && (!variant || item.CanEditItems !== false) && collectionGrant(revision, signal) : playlistGrant,
      // Repeated order checks must only observe the membership being edited.
      mode === 'display' ? deletionPermission(item, signal) : false,
    ]);
    const state = check(revision);
    if (!Array.isArray(page.Items) || (page.StartIndex != null && page.StartIndex !== offset)) throw new Error('response');
    const rows = page.Items.map(record), end = offset + rows.length;
    const total = totalCount(page.TotalRecordCount);
    if (total !== undefined && rows.length && total < end) throw new Error('configuration-changed');
    const more = total === undefined ? rows.length >= limit : end < total;
    if (!rows.length && more) throw new Error('response');
    /** @type {string[] | undefined} */
    const members = Array.isArray(membership?.ItemIds) && membership.ItemIds.every(validId)
      ? membership.ItemIds.map((/** @type {string} */ item) => checkedId(key(item))) : undefined;
    const ordered = members && total === members.length && rows.every((/** @type {Row} */ row, /** @type {number} */ i) =>
      members[offset + i] === key(row.Id));
    /** @type {Member[]} */
    const entries = [];
    for (const [position, row] of rows.entries()) {
      const card = state.map(row);
      if (!card) continue;
      const index = offset + position;
      if (collection) {
        entries.push({ card, index, firstCopyOnly: false, canMove: false, removal: 'single',
          canRemove: editable && !card.id.includes(',') });
        continue;
      }
      const occurrence = entryId(variant ? row.ListItemEntryId ?? row.PlaylistItemId : row.PlaylistItemId);
      const child = checkedId(key(card.id));
      const first = members?.indexOf(child) ?? -1;
      const duplicates = first >= 0 && first !== members?.lastIndexOf(child);
      const complete = first >= 0 && !!members;
      const precise = playlistEntryIds && !!occurrence && (!native || /^p[0-9a-f]{32}$/.test(occurrence)) &&
        (variant || key(occurrence) !== child) && rows.filter((/** @type {Row} */ candidate) =>
        entryId(variant ? candidate.ListItemEntryId ?? candidate.PlaylistItemId : candidate.PlaylistItemId) === occurrence).length === 1;
      const canRemove = editable && !!occurrence && (playlistEntryIds ? precise : key(occurrence) === child);
      const firstCopyOnly = !playlistEntryIds && duplicates && first !== index;
      entries.push({ card, index, entryId: occurrence, firstCopyOnly, canRemove,
        canMove: canRemove && (playlistEntryIds ? precise : !!ordered && first === index),
        removal: playlistEntryIds ? 'single' : duplicates ? 'all-copies' : complete ? 'single' : 'possibly-all' });
    }
    const label = typeof item.Name === 'string' ? item.Name.trim() : '';
    if (!label) throw new Error('response');
    /** @type {MediaList} */
    const list = { id: listId, title: label, kind: collection ? 'collection' : 'playlist', editable, entries,
      ...(removal && canDelete(item, state.policy) ? { canDelete: true } : {}),
      ...(!collection && (!variant || item.MediaType === 'Audio') &&
        entries.some(({ card }) => card.kind === 'track' && card.playable && !card.missing) ? { canMix: true } : {}),
      ...(!collection && editable && state.playlistSettingsMode ? { canEditSettings: true } : {}),
      ...(validId(item.Etag) ? { membershipRevision: item.Etag } : {}),
      next: more ? end : null, total, overview: typeof item.Overview === 'string' ? item.Overview : undefined,
      image: image(root, listId, 'Primary', item.ImageTags?.Primary, 600) };
    return { list, rows, order: ordered ? members : undefined };
  };
  /** @type {Contract['mediaList']} */
  const mediaList = async (revision, listId, offset, options, signal) => {
    const page = await readMediaList(revision, listId, offset, signal, options?.playback ? 'playback' : 'display');
    if (signal?.aborted) throw new Error('forbidden');
    return page.list;
  };

  // Jellyfin directory rows can grant deletion to an editor who does not
  // own the playlist. Only Emby also uses the explicit CanDelete projection
  // on the selected playlist. Never replace a negative standalone decision.
  /** @param {Row} item @param {AbortSignal} [signal] */
  async function deletionPermission(item, signal) {
    if (!variant || item.Type !== 'Playlist' || item.CanDelete != null) return item.CanDelete === true;
    if (!validMetadataId(item.Id)) return false;
    const params = new URLSearchParams({ Ids: item.Id, Fields: 'CanDelete', Recursive: 'true', IncludeItemTypes: 'Playlist',
      EnableImages: 'false', EnableUserData: 'false', Limit: '1' });
    const result = await restricted(accountItems + '?' + params, signal);
    const row = Array.isArray(result?.Items) && result.Items.length === 1 ? result.Items[0] : undefined;
    return row?.Type === item.Type && key(row.Id) === key(item.Id) && row.Name === item.Name &&
      (!item.Etag || !row.Etag || row.Etag === item.Etag) && row.CanDelete === true;
  }

  /** @param {Row} item @param {Row} policy */
  function canDelete(item, policy) {
    return policy.IsDisabled !== true && validMetadataId(item.Id) &&
      !item.IsPlaceHolder && !item.IsMissing && (variant && item.Type === 'Playlist' || item.LocationType !== 'Virtual') &&
      (item.Type === 'Playlist' || item.Type === 'BoxSet' && managesCollections(policy));
  }

  /** @param {string} revision @param {Target} target @param {AbortSignal} [signal] */
  async function deletionSnapshot(revision, target, signal) {
    const state = check(revision);
    if (!validMetadataId(target.id) || !['collection', 'playlist'].includes(target.kind)) throw new Error('forbidden');
    const path = 'Items/' + target.id;
    const conditional = state.playlistSettingsMode === 'conditional';
    const { policy } = await readAccount(bounded(signal));
    check(revision);
    const item = await get(accountItems + '/' + target.id, signal);
    if (!canDelete(item, state.policy) || !canDelete(item, policy) || !await deletionPermission(item, signal)) throw new Error('forbidden');
    if (key(item.Id) !== key(target.id) || item.Type !== (target.kind === 'playlist' ? 'Playlist' : 'BoxSet') ||
      typeof item.Name !== 'string' || item.Name.trim() !== target.title ||
      (validId(item.Etag) ? item.Etag : undefined) !== target.membershipRevision) throw new Error('configuration-changed');
    check(revision);
    /** @type {string[] | undefined} */
    let paths;
    let tag;
    if (conditional || variant) {
      const response = await send(path + '/DeleteInfo', { cache: 'no-store' }, signal);
      if (conditional) tag = strongETag(response);
      paths = deletionPaths(await response.json());
      if (conditional && paths.length) throw new Error('configuration-changed');
    }
    check(revision);
    const signature = JSON.stringify([userId, target.id, item.Type, item.Name, item.Etag, item.Path,
      item.ParentId, item.DateCreated, item.DateLastSaved, item.ChildCount, item.OwnerUserId, paths, tag]);
    return { path, paths, tag, signature };
  }

  /** @type {NonNullable<Contract['reviewListDeletion']>} */
  const reviewListDeletion = async (revision, { id, title, kind, membershipRevision }, signal) => {
    if (writing) throw new Error('configuration-changed');
    const turn = ++serial;
    deletion = undefined;
    const target = { id, title, kind, membershipRevision };
    const { paths, signature } = await deletionSnapshot(revision, target, signal);
    if (turn !== serial || writing || signal?.aborted) throw new Error('configuration-changed');
    const display = { ...target, paths, review: instance + ':' + turn };
    deletion = { revision, display, signature };
    return { ...display, paths: paths?.slice() };
  };

  /** @type {NonNullable<Contract['deleteMediaList']>} */
  const deleteMediaList = async (revision, confirmed, signal) => {
    const review = deletion;
    if (writing || !review || review.revision !== revision || review.display.review !== confirmed.review ||
      review.display.id !== confirmed.id || review.display.kind !== confirmed.kind || review.display.title !== confirmed.title ||
      review.display.membershipRevision !== confirmed.membershipRevision ||
      JSON.stringify(review.display.paths) !== JSON.stringify(confirmed.paths)) throw new Error('configuration-changed');
    deletion = undefined;
    writing = true;
    try {
      const { signature, path, tag } = await deletionSnapshot(revision, review.display, signal);
      if (review.signature !== signature) throw new Error('configuration-changed');
      check(revision);
      await send(path + (variant ? '/Delete' : ''), { method: variant ? 'POST' : 'DELETE',
        headers: tag ? { 'If-Match': tag } : undefined }, signal);
      await verifyRemoval(() => {
        check(revision);
        return send(accountItems + '/' + review.display.id, { cache: 'no-store' }, signal);
      }, signal);
    } catch (error) {
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (status === 412 || status === 409) throw new Error('configuration-changed');
      throw error;
    } finally { writing = false; }
  };

  // Emby acknowledges writes before ListItemOrder is always visible. Only
  // repeat reads, keeping the write lock until the occurrence is observable.
  /** @typedef {{ suffix: (string | undefined)[]; positional: boolean }} AppendOrder */
  /** @param {string} revision @param {string} listId @param {number} index
   * @param {(page: MediaList, rows: Row[], offset: number) => boolean | Promise<boolean | AppendOrder>} confirmed @param {AbortSignal} [signal] */
  async function confirmOrder(revision, listId, index, confirmed, signal) {
    const offset = Math.floor(index / limit) * limit;
    const delays = [0, 80, 160, 320, 640, 1280, 2560];
    /** @type {string | undefined} */
    let prior;
    let stable = 0;
    for (let attempt = 0; attempt < delays.length || prior !== undefined && attempt < delays.length + 2; attempt++) {
      const delay = prior === undefined ? delays[attempt] : stable * 80;
      if (delay) await waitForServerUpdate(delay, signal);
      check(revision);
      const { list, rows } = await readMediaList(revision, listId, offset, signal);
      if (signal?.aborted) throw new Error('forbidden');
      if (!list.editable || list.kind !== 'playlist') throw new Error('forbidden');
      const match = await confirmed(list, rows, offset);
      if (!match) { prior = undefined; stable = 0; continue; }
      // Another edit can follow immediately. Do not expose a transient
      // projection or hand its occurrence IDs to the next command.
      const current = JSON.stringify([list.total, list.membershipRevision, match,
        list.entries.map(row => [row.index, row.card.id, row.entryId])]);
      stable = current === prior ? stable + 1 : 1;
      // PlaylistItemId can be reassigned by position after the appended
      // members first appear. Observe the settled handles again before
      // allowing another edit that could address a different occurrence.
      if (stable >= (variant && match !== true && match.positional ? 3 : 2)) return;
      prior = current;
    }
    throw new Error('configuration-changed');
  }

  // An album, season or series may expand to multiple consecutive members.
  // Keep the possible boundaries between selections while streaming the new
  // suffix. This also distinguishes a repeated song from an unrelated write.
  /** @param {string} revision @param {number} start @param {string[]} ids @param {AbortSignal} [signal]
   * @param {{ count: number; skip: boolean }} [result] */
  function appended(revision, start, ids, signal, result) {
    const requested = ids.map(key);
    /** @param {MediaList} first @param {Row[]} rows @param {number} offset */
    return async (first, rows, offset) => {
      if (first.total === undefined || (result ? first.total !== start + result.count : first.total < start + requested.length)) return false;
      let positions = new Set([0]);
      /** @type {AppendOrder} */
      const order = { suffix: [], positional: false };
      for (;;) {
        for (const row of rows.slice(Math.max(0, start - offset))) {
          const item = key(row.Id);
          if (!validId(item)) return false;
          if (variant && row.ListItemEntryId == null && row.PlaylistItemId != null) order.positional = true;
          order.suffix.push(item, entryId(variant ? row.ListItemEntryId ?? row.PlaylistItemId : row.PlaylistItemId));
          const parents = [row.ParentId, row.AlbumId, row.SeasonId, row.SeriesId].filter(validId).map(key);
          /** @type {Set<number>} */
          const next = new Set();
          // A skipped selection can be an individual entry or a whole album.
          // Even when the server omits it, every observed addition must still
          // match the remaining selections in their original order.
          if (result?.skip) {
            for (let i = Math.min(...positions); i < requested.length; i++) {
              if (item === requested[i] || parents.includes(requested[i])) next.add(i + 1);
            }
          }
          for (const count of positions) {
            if (count && parents.includes(requested[count - 1])) next.add(count);
            if (count < requested.length && (item === requested[count] || parents.includes(requested[count]))) next.add(count + 1);
          }
          if (!next.size) return false;
          positions = next;
        }
        offset += rows.length;
        if (offset >= first.total) return offset === first.total && (result?.skip || positions.has(requested.length)) ? order : false;
        if (!rows.length) return false;
        const page = await readMediaList(revision, first.id, offset, signal);
        if (!page.list.editable || page.list.kind !== 'playlist' || signal?.aborted) throw new Error('forbidden');
        if (page.list.total !== first.total || page.list.membershipRevision !== first.membershipRevision) return false;
        rows = page.rows;
      }
    };
  }

  // Some servers keep entry IDs, others issue new IDs for every revision.
  // Match the projected order as well as the moved occurrence so an unchanged
  // page containing another copy of the same track cannot acknowledge the move.
  /** @param {string} revision @param {MediaList} from @param {Member} member
   * @param {number} to @param {AbortSignal} [signal] @returns {Promise<(page: MediaList, rows: Row[]) => boolean>} */
  async function reviewMove(revision, from, member, to, signal) {
    const offset = Math.floor(to / limit) * limit;
    const destination = Math.floor(member.index / limit) * limit === offset ? from
      : (await readMediaList(revision, from.id, offset, signal)).list;
    if (!destination.editable || destination.kind !== 'playlist') throw new Error('forbidden');
    if (destination.total !== from.total || destination.membershipRevision !== from.membershipRevision ||
      !destination.entries.some(row => row.index === to && row.entryId)) throw new Error('configuration-changed');
    /** @type {Set<string | undefined>} */
    const previous = new Set();
    /** @type {Map<number, Member>} */
    const expected = new Map();
    for (const row of destination === from ? from.entries : [...from.entries, ...destination.entries]) {
      previous.add(row.entryId);
      let index = row.index;
      if (index === member.index) index = to;
      else if (index > member.index && index <= to) index--;
      else if (index < member.index && index >= to) index++;
      if (index >= offset && index < offset + limit) expected.set(index, row);
    }
    return (page, rows) => {
      if (page.total !== from.total) return false;
      const current = new Map(page.entries.map(row => [row.index, row]));
      // Emby 4.9 can first move a PlaylistItemId with its item and then
      // reassign every handle by position. Require the complete destination
      // window, a visible change of media and unique handles in their old
      // slots. A no-op move between copies must still prove its occurrence.
      const byPosition = destination.entries.length === rows.length && current.size === rows.length &&
        rows.every(row => row.ListItemEntryId == null) &&
        destination.entries.every(before => {
          const row = current.get(before.index);
          return row?.canMove && row.entryId === before.entryId;
        }) && destination.entries.some(before => expected.has(before.index) &&
          expected.get(before.index)?.card.id !== before.card.id);
      for (const [index, before] of expected) {
        const row = current.get(index);
        if (!row?.entryId || row.card.id !== before.card.id ||
          !byPosition && row.entryId !== before.entryId && previous.has(row.entryId)) return false;
      }
      return true;
    };
  }

  /** @param {string} revision @param {string} listId @param {AbortSignal} [signal] */
  async function settingsSnapshot(revision, listId, signal) {
    const { policy, playlistSettingsMode: mode } = check(revision);
    if (!mode || variant || policy.IsDisabled === true) throw new Error('forbidden');
    const { policy: current } = await readAccount(bounded(signal));
    check(revision);
    if (current.IsDisabled === true) throw new Error('forbidden');
    const { base, item, collection, editable } = await access(id(listId), signal);
    check(revision);
    if (collection || !editable) throw new Error('forbidden');
    const snapshot = await readSettings({ base, listId, item, userId, mode,
      read(path) { check(revision); return send(path, {}, signal); } });
    check(revision);
    if (signal?.aborted) throw new Error('forbidden');
    return { ...snapshot, base, mode };
  }
  /** @type {NonNullable<Contract['playlistSettings']>} */
  const playlistSettings = async (revision, listId, signal) => (await settingsSnapshot(revision, listId, signal)).settings;
  /** @type {NonNullable<Contract['savePlaylistSettings']>} */
  const savePlaylistSettings = async (revision, change, signal) => {
    if (writing) throw new Error('configuration-changed');
    deletion = undefined; ++serial;
    writing = true;
    try {
      const current = await settingsSnapshot(revision, change.expected.id, signal);
      const { init, confirm } = settingsUpdate(current, change, current.mode);
      check(revision);
      await send(current.base, init, signal);
      return confirm(await settingsSnapshot(revision, current.settings.id, signal));
    } catch (error) {
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (status === 412 || status === 409) throw new Error('configuration-changed');
      throw error;
    } finally { writing = false; }
  };

  /** @param {string} revision @param {Addition} target @param {AbortSignal} [signal] */
  async function additionSnapshot(revision, target, signal) {
    const state = check(revision);
    if (!state.playlistAdditionReview || state.policy.IsDisabled === true) throw new Error('forbidden');
    const { base, editable, collection, item } = await access(id(target.id), signal);
    if (collection || !editable) throw new Error('forbidden');
    if (item.Name.trim() !== target.title) throw new Error('configuration-changed');
    if (!Array.isArray(target.itemIds) || !target.itemIds.length) throw new Error('response');
    const ids = target.itemIds.map(id);
    const path = occurrencePrefix + base;
    const query = new URLSearchParams({ Ids: ids.join(','), userId });
    const response = await send(path + '/AddToPlaylistInfo?' + query, {}, signal);
    const tag = native ? strongETag(response) : undefined;
    const info = record(await response.json());
    const itemCount = totalCount(info.ItemCount);
    if (!itemCount || typeof info.ContainsDuplicates !== 'boolean') throw new Error('response');
    const { list, rows } = await readMediaList(revision, target.id, 0, signal, 'playback');
    if (list.kind !== 'playlist' || list.title !== target.title || list.total === undefined) throw new Error('configuration-changed');
    const signature = JSON.stringify([tag, itemCount, info.ContainsDuplicates, list.membershipRevision, list.total,
      rows.map(row => [row.Id, row.ListItemEntryId ?? row.PlaylistItemId])]);
    return { path, tag, signature, start: list.total, itemCount, containsDuplicates: info.ContainsDuplicates };
  }

  /** @type {NonNullable<Contract['reviewPlaylistAddition']>} */
  const reviewPlaylistAddition = async (revision, target, signal) => {
    if (writing) throw new Error('configuration-changed');
    const turn = ++serial;
    addition = deletion = undefined;
    if (!check(revision).playlistAdditionReview) return;
    const selection = JSON.stringify([target.id, target.itemIds]);
    const { signature, itemCount, containsDuplicates } = await additionSnapshot(revision, target, signal);
    check(revision);
    if (turn !== serial || writing || signal?.aborted) throw new Error('configuration-changed');
    const summary = { review: instance + ':' + turn, itemCount, containsDuplicates };
    addition = { turn, revision, title: target.title, selection, signature, summary };
    return { ...summary };
  };

  /** @type {Contract['editPlaylist']} */
  const editPlaylist = async (revision, change, signal) => {
    if (writing) throw new Error('configuration-changed');
    const preview = addition?.turn === serial ? addition : undefined;
    addition = undefined;
    deletion = undefined; ++serial;
    writing = true;
    try {
      const { policy } = check(revision);
      if (policy.IsDisabled === true) throw new Error('forbidden');
      if (change.type === 'create' || change.type === 'add') {
        if (!Array.isArray(change.itemIds) || !change.itemIds.length) throw new Error('response');
        const ids = change.itemIds.map(id);
        const params = new URLSearchParams({ UserId: userId, Ids: ids.join(',') });
        if (change.type === 'create') {
          const name = change.name.trim();
          if (!name || /[\x00-\x1f]/.test(name)) throw new Error('response');
          params.set('Name', name);
          const created = await send(variant ? 'Playlists?' + params : 'Playlists', { method: 'POST',
            body: variant ? undefined : JSON.stringify({ Name: name, Ids: ids, UserId: userId, IsPublic: false }) }, signal);
          const playlistId = id(record(await created.json()).Id);
          check(revision);
          return { id: playlistId };
        }
        if (change.decision) {
          const { review, duplicates } = change.decision;
          if (!preview || preview.revision !== revision || preview.summary.review !== review ||
            preview.selection !== JSON.stringify([change.id, ids]) || !['keep', 'skip'].includes(duplicates))
            throw new Error('configuration-changed');
          const current = await additionSnapshot(revision, { id: change.id, title: preview.title, itemIds: ids }, signal);
          if (preview.signature !== current.signature) throw new Error('configuration-changed');
          const skip = duplicates === 'skip';
          check(revision);
          const response = await send(current.path + '/Items', { method: 'POST',
            headers: current.tag ? { 'If-Match': current.tag } : undefined,
            body: JSON.stringify({ Ids: ids.join(','), userId, SkipDuplicates: skip }) }, signal);
          const count = totalCount(record(await response.json()).ItemAddedCount);
          if (count === undefined || count > current.itemCount || (!skip || !current.containsDuplicates) && count !== current.itemCount)
            throw new Error('configuration-changed');
          const { start } = current;
          await confirmOrder(revision, change.id, count ? start : 0, count
            ? appended(revision, start, ids, signal, { count, skip }) : list => list.total === start, signal);
          check(revision);
          return { id: change.id, addedCount: count };
        }
        const { base, editable, collection } = await access(change.id, signal);
        check(revision);
        if (!editable || collection) throw new Error('forbidden');
        if (native) throw new Error('configuration-changed');
        const before = variant ? (await readMediaList(revision, change.id, 0, signal, 'playback')).list : undefined;
        if (before && before.total === undefined) throw new Error('configuration-changed');
        await send(base + '/Items' + (variant ? '' : '?' + params), { method: 'POST',
          body: variant ? JSON.stringify({ Ids: ids.join(','), userId, SkipDuplicates: false }) : undefined }, signal);
        const end = before?.total;
        if (end !== undefined) await confirmOrder(revision, change.id, end, appended(revision, end, ids, signal), signal);
        check(revision);
        return { id: change.id };
      }
      const { index } = change;
      if (!Number.isSafeInteger(index) || index < 0) throw new Error('response');
      const { list, order } = await readMediaList(revision, change.id, Math.floor(index / limit) * limit, signal);
      const member = list.entries.find(row => row.index === index);
      if (!list.editable || list.kind !== 'playlist') throw new Error('forbidden');
      if (!member?.entryId || member.entryId !== change.entryId || member.card.id !== change.itemId) throw new Error('configuration-changed');
      const path = occurrencePrefix + 'Playlists/' + encodeURIComponent(list.id) + '/Items';
      check(revision);
      if (change.type === 'move') {
        if (!member.canMove || !Number.isSafeInteger(change.to) || change.to < 0 || change.to === index ||
          change.to >= (list.total ?? (list.entries.at(-1)?.index ?? -1) + 1)) throw new Error('forbidden');
        const plan = check(revision).playlistMove;
        if (plan) {
          if (!order) throw new Error('configuration-changed');
          for (const step of plan(order, index, change.to)) {
            check(revision);
            await send(path + '/' + encodeURIComponent(id(step.item)) + '/Move/' + step.requested, { method: 'POST' }, signal);
            // A successful HTTP response alone does not establish a move.
            // Verify all IDs, visibility and edit access before another write.
            const result = await readMediaList(revision, change.id, Math.floor(step.requested / limit) * limit, signal);
            if (!result.list.editable) throw new Error('forbidden');
            const observed = result.order;
            if (!observed || observed.length !== step.after.length || !step.after.every((entry, i) => observed[i] === entry)) {
              throw new Error('configuration-changed');
            }
          }
        } else {
          const confirmed = variant || native ? await reviewMove(revision, list, member, change.to, signal) : undefined;
          check(revision);
          await send(path + '/' + encodeURIComponent(member.entryId) + '/Move/' + change.to, { method: 'POST' }, signal);
          if (confirmed) await confirmOrder(revision, change.id, change.to, confirmed, signal);
        }
      } else if (change.type === 'remove') {
        if (!member.canRemove || (member.removal !== 'single' && !change.confirmAllCopies)) throw new Error('configuration-changed');
        await send(path + (variant ? '/Delete' : '') + '?' + new URLSearchParams({ EntryIds: member.entryId }),
          { method: variant ? 'POST' : 'DELETE' }, signal);
        if (variant || native) await confirmOrder(revision, change.id, index, page =>
          (list.total === undefined || page.total === list.total - 1) && !page.entries.some(row => row.entryId === member.entryId), signal);
      } else throw new Error('unsupported');
      check(revision);
      return { id: list.id };
    } catch (error) {
      const status = /** @type {{status?: number}} */ (error)?.status;
      if (status === 412 || status === 409) throw new Error('configuration-changed');
      throw error;
    } finally { writing = false; }
  };
  /** @param {string} revision @param {readonly string[]} ids @param {AbortSignal} [signal] */
  async function checkCandidates(revision, ids, signal) {
    for (let offset = 0; offset < ids.length; offset += limit) {
      const batch = ids.slice(offset, offset + limit);
      const params = new URLSearchParams({ Ids: batch.join(','), EnableImages: 'false', EnableUserData: 'false' });
      const page = await get(accountItems + '?' + params, signal);
      check(revision);
      if (!Array.isArray(page.Items)) throw new Error('response');
      const remaining = new Set(batch.map(key));
      for (const raw of page.Items) {
        const row = record(raw);
        if (!remaining.delete(key(id(row.Id)))) throw new Error('configuration-changed');
        if (!collectionCandidate(row, variant)) throw new Error('forbidden');
      }
      if (remaining.size) throw new Error('configuration-changed');
    }
  }

  /** @type {Contract['editCollection']} */
  const editCollection = async (revision, change, signal) => {
    if (writing) throw new Error('configuration-changed');
    deletion = undefined; ++serial;
    writing = true;
    /** @param {string} collection @param {string[]} present @param {string} [absent] @param {InitialCollection} [initial] */
    async function confirm(collection, present, absent, initial) {
      check(revision);
      if (signal?.aborted) throw Error('forbidden');
      if (collectionWrites) {
        await collectionWrites.confirm({ accountItems, collection, present, absent, signal, initial,
          async get(path, lifetime) {
            check(revision);
            const result = await get(path, lifetime);
            check(revision);
            return result;
          } });
        check(revision);
        if (signal?.aborted) throw Error('forbidden');
      }
      return { id: collection };
    }
    try {
      if (!managesCollections(check(revision).policy)) throw new Error('forbidden');
      if (change.type === 'remove') {
        const { index } = change;
        if (!Number.isSafeInteger(index) || index < 0) throw new Error('response');
        const { list } = await readMediaList(revision, id(change.id), Math.floor(index / limit) * limit, signal);
        const member = list.entries.find(row => row.index === index);
        if (list.kind !== 'collection' || !list.editable) throw new Error('forbidden');
        if (!member?.canRemove || member.card.id !== id(change.itemId)) throw new Error('configuration-changed');
        const path = 'Collections/' + encodeURIComponent(list.id) + '/Items' + (variant ? '/Delete' : '');
        check(revision);
        await send(path + '?' + new URLSearchParams({ Ids: member.card.id }), { method: variant ? 'POST' : 'DELETE' }, signal);
        return await confirm(list.id, list.entries.filter(row => row.index !== index).map(row => row.card.id), member.card.id);
      }
      if (change.type !== 'create' && change.type !== 'add') throw new Error('unsupported');
      if (!Array.isArray(change.itemIds) || !change.itemIds.length) throw new Error('response');
      const ids = change.itemIds.map(id);
      if (new Set(ids.map(key)).size !== ids.length) throw new Error('response');
      if (!await collectionGrant(revision, signal)) throw new Error('forbidden');
      /** @param {string} target */
      const checkTarget = target => {
        if (ids.some(value => key(value) === key(target))) throw new Error('forbidden');
      };
      let target;
      if (change.type === 'create') {
        const name = change.name.trim();
        if (!name || /[\x00-\x1f]/.test(name)) throw new Error('response');
        const stage = collectionWrites?.stageCreation(check(revision).sources);
        const params = new URLSearchParams({ Name: name });
        if (!stage) params.set('Ids', ids.join(','));
        if (variant) {
          if (change.allowOnlineMetadata !== undefined) throw new Error('unsupported');
          params.set('userId', userId);
        } else {
          params.set('IsLocked', String(change.allowOnlineMetadata !== true));
        }
        await checkCandidates(revision, ids, signal);
        check(revision);
        const response = await send('Collections?' + params, { method: 'POST' }, signal);
        target = id(record(await response.json()).Id);
        if (!stage) return await confirm(target, ids);
        checkTarget(target);
        await confirm(target, [], undefined, { name, locked: change.allowOnlineMetadata !== true });
        if (!await collectionGrant(revision, signal)) throw new Error('forbidden');
      } else {
        target = id(change.id);
        checkTarget(target);
        const { collection, item } = await access(target, signal);
        check(revision);
        if (!collection || variant && item.CanEditItems === false) throw new Error('forbidden');
      }
      await checkCandidates(revision, ids, signal);
      check(revision);
      const path = 'Collections/' + encodeURIComponent(target) + '/Items';
      const members = ids.join(',');
      await send(path + (variant ? '' : '?' + new URLSearchParams({ Ids: members })), { method: 'POST',
        body: variant ? JSON.stringify({ Ids: members, userId, SkipDuplicates: null }) : undefined }, signal);
      return await confirm(target, ids);
    } finally { writing = false; }
  };
  return {
    playlistDirectory: (revision, offset, signal) => directory(revision, offset, 'Playlist', signal),
    collectionDirectory: (revision, offset, signal) => directory(revision, offset, 'BoxSet', signal),
    mediaList, reviewPlaylistAddition, editPlaylist, editCollection, reviewListDeletion, deleteMediaList,
    ...(!variant ? { playlistSettings, savePlaylistSettings } : {}),
  };
}
