// @ts-check
/** @typedef {import('../plugin-sdk/src/index.ts').SourceDeviceQueue} Review */
/** @typedef {import('../plugin-sdk/src/index.ts').SourceQueueEditCommand} Edit */
/** @typedef {Record<string, any>} Row */
/** @typedef {(path: string, init?: RequestInit) => Promise<Response>} Request */
/** @typedef {{ item: string; slot: string; title: string }} Occurrence */
/** @typedef {{ revision: string; index: number; entries: Occurrence[]; select?: Review['select']; move?: Review['move']; remove?: boolean }} Snapshot */

/** @param {unknown} value @returns {value is string} */
export function identifier(value) { return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,256}$/.test(value); }

/** @param {string} value */
export function identity(value) {
  return /^(?:[a-f0-9]{32}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})$/i.test(value)
    ? value.replaceAll('-', '').toLowerCase() : value;
}

/** @param {unknown} value @param {string} expected */
export function matches(value, expected) {
  return identifier(value) && identity(value) === identity(expected);
}

/** Jellyfin reports IDs on the session. Fetch titles for this user in bounded
 * requests, then restore occurrence order independently of catalog sorting.
 * @param {Request} request @param {string} userId @param {Row[]} entries */
async function catalogQueue(request, userId, entries) {
  /** @type {Map<string, string>} */
  const wanted = new Map();
  const titles = new Map();
  for (const row of entries) {
    if (!identifier(row?.Id)) throw Error('configuration-changed');
    wanted.set(identity(row.Id), row.Id);
  }
  const ids = [...wanted.values()];
  for (let offset = 0; offset < ids.length; offset += 64) {
    const query = new URLSearchParams({ UserId: userId, Ids: ids.slice(offset, offset + 64).join(','),
      EnableImages: 'false', EnableUserData: 'false' });
    const page = await (await request('Items?' + query, { cache: 'no-store' })).json();
    if (!Array.isArray(page?.Items)) throw Error('response');
    for (const item of page.Items) {
      if (!identifier(item?.Id) || !wanted.has(identity(item.Id)) || titles.has(identity(item.Id))) throw Error('response');
      titles.set(identity(item.Id), item.Name);
    }
  }
  return entries.map(({ Id, PlaylistItemId }) => ({ Id, PlaylistItemId, Name: titles.get(identity(Id)) }));
}

/** @param {Request} request @param {string} userId @param {Row} session @param {{index: number; length: number}} queue
 * @param {string | undefined} prefix @returns {Promise<Omit<Snapshot, 'revision'>>} */
export async function receiverQueue(request, userId, session, queue, prefix) {
  const { index, length } = queue;
  const embedded = session.NowPlayingQueue;
  let rows;
  if (prefix !== undefined) {
    const page = await (await request(prefix + 'Sessions/PlayQueue?' + new URLSearchParams({ Id: session.Id }),
      { cache: 'no-store' })).json();
    if (page?.TotalRecordCount !== length) throw Error('configuration-changed');
    rows = page.Items;
  } else {
    if (!Array.isArray(embedded) || embedded.length !== length) throw Error('configuration-changed');
    rows = await catalogQueue(request, userId, embedded);
  }
  if (!Array.isArray(rows) || rows.length !== length) throw Error('configuration-changed');
  const slots = new Set(), items = new Set(), entries = [];
  for (const [i, row] of rows.entries()) {
    const { Id: item, PlaylistItemId: slot, Name: title } = row ?? {};
    if (!identifier(item) || !identifier(slot) || slots.has(slot) || typeof title !== 'string' || !title.trim() ||
        embedded?.length && (!matches(embedded[i]?.Id, item) || embedded[i]?.PlaylistItemId !== slot) ||
        index === i && (!matches(session.NowPlayingItem?.Id, item) ||
          session.PlaylistItemId != null && session.PlaylistItemId !== slot)) throw Error('configuration-changed');
    slots.add(slot);
    items.add(identity(item));
    entries.push({ item, slot, title: title.trim().slice(0, 300) });
  }
  // Jellyfin Web uses PlayNow for selecting and reordering. Its server can
  // collapse duplicate media IDs, invalidating the requested StartIndex.
  const source = session.PlayState?.MediaSourceId;
  const restart = items.size === length && !session.PlayState?.LiveStreamId && prefix !== ''
    && (source == null || source === '' || identifier(source));
  /** @param {string} name */
  const supports = name => prefix !== undefined && Array.isArray(session.SupportedCommands) && session.SupportedCommands.includes(name);
  return { entries, index,
    select: supports('SetCurrentPlaylistItem') ? 'direct' : restart ? 'restart' : undefined,
    move: supports('MovePlaylistItem') ? 'direct' : restart ? 'restart' : undefined,
    remove: supports('RemoveFromPlaylist') };
}

/** @param {Snapshot} snapshot @returns {Review} */
export function queueReview({ revision, index, entries, select, move, remove }) {
  return { revision, index, select, move, remove, entries: entries.map(({ title }, i) => ({ queueId: revision + '-' + i, title })) };
}

/** @param {Request} request @param {string} id @param {Snapshot} snapshot @param {Edit} edit @param {string | undefined} prefix
 * @param {{ version: string; audio?: number; subtitle?: number }} [current] */
export async function applyQueueEdit(request, id, snapshot, edit, prefix, current) {
  const { entries, revision, index } = snapshot;
  const indices = new Map(entries.map((_, i) => [revision + '-' + i, i]));
  /** @param {string} key */
  const locate = key => {
    const i = indices.get(key);
    const entry = i === undefined ? undefined : entries[i];
    if (i === undefined || !entry) throw Error('configuration-changed');
    return { i, entry };
  };
  const base = 'Sessions/' + encodeURIComponent(id);
  /** @param {string} Name @param {Record<string, string>} Arguments */
  async function send(Name, Arguments) {
    if (prefix === undefined) throw Error('forbidden');
    await request(prefix + base + '/Command', { method: 'POST', body: JSON.stringify({ Name, Arguments }) });
  }
  if (edit.type === 'remove-entries') {
    if (!snapshot.remove || !Array.isArray(edit.queueIds) || !edit.queueIds.length ||
        new Set(edit.queueIds).size !== edit.queueIds.length) throw Error('forbidden');
    return send('RemoveFromPlaylist', { PlaylistItemIds: edit.queueIds.map(key => locate(key).entry.slot).join(',') });
  }
  const { i: from, entry } = locate(edit.queueId);
  const PlaylistItemId = entry.slot;
  let start = from;
  const ordered = [...entries];
  if (edit.type === 'select-entry' && snapshot.select) {
    if (snapshot.select === 'direct') return send('SetCurrentPlaylistItem', { PlaylistItemId });
  } else if (edit.type === 'move-entry' && snapshot.move && Number.isSafeInteger(edit.index) &&
      edit.index >= 0 && edit.index < entries.length && edit.index !== from) {
    if (snapshot.move === 'direct') return send('MovePlaylistItem', { PlaylistItemId, NewIndex: String(edit.index) });
    ordered.splice(from, 1);
    ordered.splice(edit.index, 0, entry);
    start = ordered.findIndex(row => row === entries[index]);
    if (start < 0) throw Error('configuration-changed');
  } else throw Error('forbidden');
  const query = new URLSearchParams({ playCommand: 'PlayNow', itemIds: ordered.map(entry => entry.item).join(','), startIndex: String(start) });
  // Only the active occurrence has a reviewed edition and track selection.
  // A move can change its index without changing the file being played.
  if (current && ordered[start] === entries[index]) {
    query.set('mediaSourceId', current.version);
    if (current.audio !== undefined) query.set('audioStreamIndex', String(current.audio));
    if (current.subtitle !== undefined) query.set('subtitleStreamIndex', String(current.subtitle));
  }
  await request(base + '/Playing?' + query, { method: 'POST' });
}
