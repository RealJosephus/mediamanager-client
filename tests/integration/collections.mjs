import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

// Some servers publish the collection library via a background scan. Poll reads
// only. Replaying a create or membership change could hide a lost response.
async function waitForProjection(read, matches) {
  const end = Date.now() + 30000;
  for (;;) {
    const current = await read();
    if (matches(current)) return current;
    if (Date.now() >= end) assert.fail('Unexpected collection projection ' + JSON.stringify(current));
    await delay(250);
  }
}

export async function verifyCollections(source, kind, first, second, admin) {
  const name = 'Double feature & encore';
  const { revision, collectionEditing, library } = await source.presentation({ television: false });
  assert.equal(collectionEditing.onlineMetadata, kind !== 'emby');
  const { id } = await source.editCollection(revision, { type: 'create', name, itemIds: [first],
    ...collectionEditing.onlineMetadata ? { allowOnlineMetadata: false } : {} });
  assert.ok(id);
  const directory = await waitForProjection(async () =>
    (await source.collectionDirectory(revision, 0)).entries.map(row => ({ id: row.id, kind: row.kind, title: row.title })),
  rows => rows.some(row => row.id === id));
  assert.deepEqual(directory.find(row => row.id === id), { title: name, id, kind: 'collection' });
  async function members(current, expected) {
    const items = await waitForProjection(async () => {
      const list = await source.mediaList(current, id, 0);
      assert.equal(list.kind, 'collection');
      assert.equal(list.editable, true);
      assert.equal(list.next, null);
      return list.entries.map(row => {
        assert.equal(row.canMove, false);
        assert.equal(row.canRemove, true);
        return { index: row.index, id: row.card.id };
      });
    }, rows => rows.length === expected.length && expected.every(item => rows.some(row => row.id === item)));
    assert.deepEqual(items.map(row => row.id).sort(), [...expected].sort());
    return items;
  }
  await members(revision, [first]);
  await source.editCollection(revision, { type: 'add', id, itemIds: [second] });
  const both = await members(revision, [first, second]);
  const movies = library.views.find(view => view.kind === 'movies' && view.name === 'Movies');
  assert.equal(movies?.collectionGrouping, admin ? 'ungroup' : 'optional');
  const films = async groupCollections => {
    const page = await source.libraryPage(revision, { viewId: movies.id, tab: movies.tabs.includes('movies') ? 'movies' : 'videos',
      offset: 0, limit: 100, sort: 'title', filters: { groupCollections } });
    return page.entries.filter(row => [first, second, id].includes(row.id)).map(row => [row.kind, row.id]);
  };
  const separate = [['movie', first], ['movie', second]].sort();
  const collapsed = rows => rows.length === 1 && rows[0][0] === 'collection' && rows[0][1] === id;
  if (admin) {
    const field = 'EnableGroupingMoviesIntoCollections';
    const setting = async () => (await (await admin('System/Configuration')).json())[field];
    const configure = async value => {
      const state = await source.loadAdminState('server');
      assert.ok(state.editableFields.includes(field));
      const saved = await source.saveAdminState({ [field]: value }, state.baselineSnapshot);
      assert.equal(saved.values[field], value);
      assert.equal(await setting(), value);
    };
    const native = async () => {
      const query = new URLSearchParams({ UserId: source.userId, ParentId: movies.id,
        Recursive: 'true', IncludeItemTypes: 'Movie', SortBy: 'SortName', CollapseBoxSetItems: 'true' });
      const page = await (await admin('Items?' + query)).json();
      return page.Items.filter(row => [first, second, id].includes(row.Id))
        .map(row => [row.Type === 'BoxSet' ? 'collection' : row.Type.toLowerCase(), row.Id]);
    };
    const original = await setting();
    assert.equal(typeof original, 'boolean');
    try {
      if (original) await configure(false);
      // These servers ignore an explicit true when the global setting is off.
      assert.deepEqual((await native()).sort(), separate);
      assert.deepEqual((await films(undefined)).sort(), separate);
      await assert.rejects(films(true), /request/);
      await configure(true);
      await waitForProjection(native, collapsed);
      await waitForProjection(() => films(undefined), collapsed);
      assert.deepEqual((await films(false)).sort(), separate);
    } finally { if (await setting() !== original) await configure(original); }
  } else {
    await waitForProjection(() => films(true), collapsed);
    assert.deepEqual((await films(false)).sort(), separate);
  }
  const index = both.find(row => row.id === first).index;
  const remove = { type: 'remove', id, index, itemId: first };
  await source.editCollection(revision, remove);
  const fresh = await source.presentation({ television: true });
  await members(fresh.revision, [second]);
  await assert.rejects(source.editCollection(fresh.revision, remove), /configuration-changed/);
  await members(fresh.revision, [second]);
  return { id, revision: fresh.revision };
}

export async function verifyPlaylist(t, source, kind, first, second, { version, probe, playback } = {}) {
  // Jellyfin 10.9 through 10.11 filter already linked IDs on append.
  const distinct = kind === 'jellyfin' && /^10\.(9|10|11)\./u.test(version);
  const name = 'Opening night & encore';
  const { revision } = await source.presentation({ television: false });
  const { id } = await source.editPlaylist(revision, { type: 'create', name, itemIds: [first] });
  assert.ok(id);
  const directory = await waitForProjection(async () =>
    (await source.playlistDirectory(revision, 0)).entries.map(row => ({ id: row.id, kind: row.kind, title: row.title })),
  entries => entries.some(row => row.id === id));
  assert.deepEqual(directory.find(row => row.id === id), { title: name, id, kind: 'playlist' });
  const rows = async (version, expected) => {
    const list = await source.mediaList(version, id, 0);
    assert.equal(list.kind, 'playlist');
    assert.equal(list.next, null);
    t.diagnostic(JSON.stringify({ kind, editable: list.editable, total: list.total, entries: list.entries.map(row => ({
      item: row.card.id === first ? 1 : row.card.id === second ? 2 : 0,
      index: row.index, key: !row.entryId ? 'absent' : row.entryId === row.card.id ? 'media' : 'entry',
      canMove: row.canMove, canRemove: row.canRemove, removal: row.removal,
    })) }));
    assert.equal(list.editable, true);
    assert.equal(list.total, expected.length);
    assert.deepEqual(list.entries.map(row => row.card.id), expected);
    return list.entries;
  };
  await rows(revision, [first]);
  const itemIds = [second, first];
  if (kind === 'jellyfin') {
    assert.equal(await source.reviewPlaylistAddition(revision, { id, title: name, itemIds }), undefined);
    await source.editPlaylist(revision, { type: 'add', id, itemIds });
  } else {
    const append = async (itemIds, duplicates, expected) => {
      const summary = await source.reviewPlaylistAddition(revision, { id, title: name, itemIds });
      assert.equal(summary.containsDuplicates, true);
      assert.equal(summary.itemCount, itemIds.length);
      const change = { type: 'add', id, itemIds, decision: { review: summary.review, duplicates } };
      const result = await source.editPlaylist(revision, change);
      assert.equal(result.addedCount, expected);
      await assert.rejects(source.editPlaylist(revision, change), /configuration-changed/);
    };
    await append([first], 'skip', 0);
    await rows(revision, [first]);
    await append(itemIds, 'keep', 2);
  }
  const original = await rows(revision, distinct ? [first, second] : [first, second, first]);
  if (probe) await probe(id);
  if (playback) await playback(id, [first, second]);
  const middle = original[1];
  assert.ok(middle.canMove && middle.entryId);
  const move = { type: 'move', id, index: middle.index, entryId: middle.entryId, itemId: second, to: 0 };
  await source.editPlaylist(revision, move);
  const moved = await rows(revision, distinct ? [second, first] : [second, first, first]);
  if (playback) await playback(id, [second, first]);
  await assert.rejects(source.editPlaylist(revision, move), /configuration-changed/);
  const last = moved.at(-1);
  assert.ok(last.canRemove && last.entryId);
  const remove = { type: 'remove', id, index: last.index, entryId: last.entryId, itemId: first, confirmAllCopies: false };
  if (distinct) {
    assert.equal(last.removal, 'single');
    assert.equal(last.entryId === first, !version.startsWith('10.9.'));
  } else if (kind === 'emby' || kind === 'mediamanager') {
    assert.equal(last.removal, 'single');
    assert.notEqual(last.entryId, moved[1].entryId);
  } else {
    assert.equal(last.removal, 'all-copies');
    await assert.rejects(source.editPlaylist(revision, remove), /configuration-changed/);
    remove.confirmAllCopies = true;
  }
  if (kind === 'mediamanager') {
    // Both positions still contain exactly the same film after exchanging
    // the two copies. A handle from the previous order must not remove one.
    assert.ok(last.canMove);
    await source.editPlaylist(revision, { ...move, index: last.index, itemId: first, entryId: last.entryId, to: 1 });
    const swapped = await rows(revision, [second, first, first]);
    assert.notEqual(swapped[2].entryId, last.entryId);
    await assert.rejects(source.editPlaylist(revision, remove), /configuration-changed/);
    remove.entryId = swapped[2].entryId;
  }
  await source.editPlaylist(revision, remove);
  const refreshed = await source.presentation({ television: true });
  await rows(refreshed.revision, kind === 'jellyfin' ? [second] : [second, first]);
  await assert.rejects(source.editPlaylist(revision, remove), /configuration-changed/);
  return { id, revision: refreshed.revision };
}

export async function verifyPlaylistSettings(t, { owner, revision, id, member, memberId, memberName, kind, version }) {
  const grant = access => [{ id: memberId, access }];
  const recipient = settings => settings.recipients?.find(row => row.id === memberId);
  const old = kind === 'jellyfin' && version.startsWith('10.9.');
  // The 10.9 background scan can republish the item tag after a membership
  // update or a rename. Never accept a change to the actual settings.
  const settled = async snapshot => {
    if (!old) return snapshot;
    let previous;
    return waitForProjection(() => owner.playlistSettings(revision, id), current => {
      assert.deepEqual({ ...current, revision: snapshot.revision }, snapshot);
      const stable = previous && previous.revision === current.revision;
      previous = current;
      return stable;
    });
  };
  const before = await owner.mediaList(revision, id, 0);
  assert.equal(before.canEditSettings, true);
  const original = await settled(await owner.playlistSettings(revision, id));
  assert.equal(original.public, old ? undefined : false);
  assert.deepEqual(recipient(original), { id: memberId, name: memberName, access: 'none' });
  if (kind === 'mediamanager') assert.match(original.revision, /^"[0-9a-f]{64}"$/);
  const name = 'Friday matinee & friends';
  const shared = await owner.savePlaylistSettings(revision, { expected: original, name, permissions: grant('read') });
  assert.equal(shared.title, name);
  assert.equal(recipient(shared).access, 'read');
  if (kind === 'mediamanager') assert.notEqual(shared.revision, original.revision);
  await assert.rejects(owner.savePlaylistSettings(revision, { expected: original, name: 'Stale' }), /configuration-changed/);
  const guest = (await member.presentation({ television: false })).revision;
  const list = () => member.mediaList(guest, id, 0);
  // The first user-scoped item read can still return 404 on 10.9 after the
  // owner sees the new share. Only poll that read while the full ACL agrees.
  let misses = 0;
  const readOnly = !old ? await list() : await waitForProjection(async () => {
    try { return await list(); }
    catch (error) {
      if (error.status !== 404) throw error;
      const snapshot = await owner.playlistSettings(revision, id);
      assert.deepEqual({ ...snapshot, revision: shared.revision }, shared);
      if (!misses++) t.diagnostic('Waiting for the recipient to see the confirmed 10.9 playlist share');
      return undefined;
    }
  }, Boolean);
  assert.equal(readOnly.title, name);
  assert.equal(readOnly.editable, false);
  assert.ok(!readOnly.canEditSettings);
  await assert.rejects(member.playlistSettings(guest, id), /forbidden/);
  const editable = await owner.savePlaylistSettings(revision, { expected: await settled(shared), permissions: grant('edit') });
  assert.equal(recipient(editable).access, 'edit');
  const editorView = await list();
  assert.equal(editorView.canEditSettings, true);
  assert.ok(!editorView.canDelete);
  await assert.rejects(member.reviewListDeletion(guest, editorView), /forbidden/);
  const limited = await member.playlistSettings(guest, id);
  assert.equal(limited.public, undefined);
  assert.equal(limited.recipients, undefined);
  await assert.rejects(member.savePlaylistSettings(guest, { expected: limited, public: true }), /forbidden/);
  const renamed = await member.savePlaylistSettings(guest, { expected: limited, name: 'Season finale' });
  assert.equal(renamed.title, 'Season finale');
  const current = await owner.playlistSettings(revision, id);
  assert.equal(current.title, renamed.title);
  let reviewed = current;
  if (old) {
    await assert.rejects(owner.savePlaylistSettings(revision, { expected: current, public: true }), /forbidden/);
    reviewed = await settled(current);
  }
  const removed = await owner.savePlaylistSettings(revision, { expected: reviewed,
    permissions: grant('none'), ...(old ? {} : { public: true }) });
  assert.equal(recipient(removed).access, 'none');
  if (!old) {
    assert.equal(removed.public, true);
    assert.equal((await list()).editable, false);
    await assert.rejects(member.savePlaylistSettings(guest, { expected: renamed, name: 'No longer allowed' }), /forbidden/);
  }
  const restored = await owner.savePlaylistSettings(revision, { expected: removed,
    name: original.title, ...(old ? {} : { public: false }) });
  assert.equal(restored.public, original.public);
  assert.equal(restored.title, original.title);
  await assert.rejects(list(), /request|forbidden/);
  const after = await owner.mediaList(revision, id, 0);
  assert.deepEqual(after.entries.map(row => row.card.id), before.entries.map(row => row.card.id));
  t.diagnostic(JSON.stringify({ kind, version, settings: 'read, edit, rename, revoke', publicAccess: !old }));
}

export async function verifyListDeletion(t, source, revision, id, kind) {
  const list = await source.mediaList(revision, id, 0);
  assert.equal(list.kind, kind);
  assert.equal(list.canDelete, true, 'a standalone grant allows removal of this list');
  const read = () => source.reviewListDeletion(revision, list);
  const first = await read(), current = await read();
  assert.equal(current.title, list.title);
  assert.notEqual(current.review, first.review);
  await assert.rejects(source.deleteMediaList(revision, first), /configuration-changed/);
  await source.deleteMediaList(revision, current);
  await assert.rejects(source.deleteMediaList(revision, current), /configuration-changed/);
  const directory = kind === 'playlist' ? 'playlistDirectory' : 'collectionDirectory';
  await waitForProjection(async () => (await source[directory](revision, 0)).entries.map(row => row.id),
    ids => !ids.includes(id));
  t.diagnostic(JSON.stringify({ kind, deleted: true, entriesBeforeDeletion: list.entries.length }));
}
