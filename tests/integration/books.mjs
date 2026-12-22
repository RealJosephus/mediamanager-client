import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyShelfEditing({ manager, reader, observer, id, file, read, reopen }) {
  const card = (await manager.browseBooks('Atlas', 0)).entries.find(entry => entry.id === id);
  assert.ok(card?.metadataPage);
  const detail = user => read('Users/' + user + '/Items/' + id);
  const before = await detail(manager.userId);
  const readers = () => Promise.all([reader, observer].map(async session => (await detail(session.userId)).UserData));
  const progress = await readers();
  const bytes = await readFile(file);
  const form = await manager.loadAdminState(card.metadataPage, 'form');
  assert.ok(validateUiSchema(form.schema).valid);
  const overview = 'A survey of tides along the western coast.';
  const change = await manager.saveAdminState({ overview }, form.baselineSnapshot);
  assert.equal(change.values.overview, overview);
  assert.equal((await detail(manager.userId)).Overview, overview);
  await manager.saveAdminState({ overview: before.Overview ?? '' }, change.baselineSnapshot);
  const after = await detail(manager.userId);
  assert.equal(after.Overview ?? '', before.Overview ?? '');
  assert.equal(after.RunTimeTicks, before.RunTimeTicks);
  assert.deepEqual(await readers(), progress);
  assert.deepEqual(await readFile(file), bytes);
  const reopened = await (await reopen()).bookManifest(id);
  assert.deepEqual([reopened.position, reopened.finished], [1, true]);
  const untouched = await observer.bookManifest(id);
  assert.deepEqual([untouched.position, untouched.finished], [0, false]);
}
