import assert from 'node:assert/strict';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyMetadata(t, source, kind, id, read, inspectSaved) {
  const model = await source.presentation({ television: false });
  assert.equal(model.administrator, true);
  const detail = await source.details(id);
  const page = detail.metadataPage;
  assert.ok(page, 'The administrator can open the editor for this movie');
  const original = await read();
  const first = await source.loadAdminState(page);
  assert.deepEqual(Object.keys(first.baselineSnapshot).sort(), kind === 'emby' ? ['revision'] : ['page', 'revision']);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.values.title, original.Name);
  assert.equal(first.values.year, original.ProductionYear);
  assert.equal(first.values.locked, original.LockData);
  assert.ok(first.editableFields.includes('provider:imdb'));
  assert.ok(!JSON.stringify(first).includes(original.Path));
  const fieldLocks = ['Name', 'Tags'];
  const nativeLocks = ['Name', 'Tags', 0x454d0001, 0x454d0002, 0x454d0003, 0x454d0004, 0x454d0005, 0x454d0006, 0x454d0007];
  if (kind === 'emby' || kind === 'mediamanager') fieldLocks.push('OriginalTitle', 'SortName', 'CommunityRating', 'CriticRating', 'Tagline');
  if (kind === 'mediamanager') fieldLocks.push('PremiereDate', 'ProductionYear');
  const edits = {
    title: 'Ridge walk (revised)', overview: 'A new mountain route.\nAnother day in the highlands.',
    rating: 7.5, critics: 81, tagline: 'Around the summit', sortTitle: 'Highland journey',
    tags: [{ name: 'Ridge' }, { name: 'North' }], genres: [{ name: 'Documentary' }],
    studios: [{ name: 'Mountain Films' }], 'provider:imdb': 'tt0133093', fieldLocks,
    people: [{ name: 'Riley Story', job: 'Actor', role: 'Guide' }, { name: 'Jordan Archer', job: 'Director', role: '' }],
  };
  const editor = await source.saveAdminState(edits, first.baselineSnapshot);
  const after = await read();
  const names = rows => (rows ?? []).map(row => typeof row === 'string' ? row : row.Name).sort();
  const changed = await source.loadAdminState(page, 'form');
  t.diagnostic(JSON.stringify({ kind, type: after.Type, fields: Object.keys(edits).filter(key =>
    JSON.stringify(changed.values[key]) === JSON.stringify(edits[key])), linked: !!after.TagItems, locked: after.LockData,
    people: after.People?.map(row => row.Type), years: [original.ProductionYear, after.ProductionYear] }));
  assert.ok(validateUiSchema(editor.schema).valid);
  assert.equal(after.Name, edits.title);
  assert.equal(after.Overview.replaceAll('\r\n', '\n'), edits.overview);
  assert.equal(after.CommunityRating, edits.rating);
  assert.equal(after.CriticRating, edits.critics);
  assert.deepEqual(after.Taglines, [edits.tagline]);
  assert.equal(after.ForcedSortName, edits.sortTitle);
  assert.equal(after.ProductionYear, original.ProductionYear);
  assert.equal(after.LockData, original.LockData);
  assert.deepEqual(names(after.TagItems ?? after.Tags), ['North', 'Ridge']);
  assert.deepEqual(names(after.GenreItems ?? after.Genres), ['Documentary']);
  assert.deepEqual(names(after.Studios), ['Mountain Films']);
  assert.deepEqual(after.LockedFields.slice().sort(), (kind === 'mediamanager' ? nativeLocks : [...fieldLocks]).sort());
  assert.deepEqual([...changed.values.fieldLocks].sort(), [...fieldLocks].sort());
  assert.deepEqual(names(after.People), ['Jordan Archer', 'Riley Story']);
  assert.equal(after.People.find(row => row.Name === 'Riley Story').Role, 'Guide');
  await inspectSaved?.();
  assert.equal(changed.values['provider:imdb'], edits['provider:imdb']);
  assert.equal(changed.values.title, edits.title);
  assert.deepEqual(names(changed.values.tags.map(row => row.name)), ['North', 'Ridge']);
  await assert.rejects(source.saveAdminState({ title: 'Outdated' }, first.baselineSnapshot), /configuration-changed/);
  const restore = Object.fromEntries(Object.keys(edits).map(key => [key, first.values[key]]));
  const restored = await source.saveAdminState(restore, changed.baselineSnapshot);
  assert.equal(restored.values.title, original.Name);
  const final = await read();
  assert.equal(final.Name, original.Name);
  assert.equal(final.LockData, original.LockData);
  assert.deepEqual(final.LockedFields, original.LockedFields);
  assert.deepEqual(names(final.People), names(original.People));
  assert.deepEqual(names(final.TagItems ?? final.Tags), names(original.TagItems ?? original.Tags));
  assert.deepEqual([...restored.values.fieldLocks].sort(), [...first.values.fieldLocks].sort());
  assert.equal(restored.values['provider:imdb'], first.values['provider:imdb']);
  return restored;
}
