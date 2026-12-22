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

export async function verifyCollections(source, kind, first, second) {
  const name = 'Double feature & encore';
  const { revision, collectionEditing } = await source.presentation({ television: false });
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
  await source.editPlaylist(revision, { type: 'add', id, itemIds: [second, first] });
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
  } else if (kind === 'emby') {
    assert.equal(last.removal, 'single');
    assert.notEqual(last.entryId, moved[1].entryId);
  } else {
    assert.equal(last.removal, 'all-copies');
    await assert.rejects(source.editPlaylist(revision, remove), /configuration-changed/);
    remove.confirmAllCopies = true;
  }
  await source.editPlaylist(revision, remove);
  const refreshed = await source.presentation({ television: true });
  await rows(refreshed.revision, kind === 'emby' ? [second, first] : [second]);
  await assert.rejects(source.editPlaylist(revision, remove), /configuration-changed/);
  return { id, revision: refreshed.revision };
}
