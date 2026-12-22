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
