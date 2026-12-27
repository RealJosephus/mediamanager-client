import assert from 'node:assert/strict';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyVersions(t, account, first, title, inspect, verifyPlayback) {
  const second = (await account.browseMovies(title, 0)).entries.find(row => row.title === title)?.id;
  assert.ok(second && second !== first);
  const ids = [first, second];
  const open = async id => {
    const page = 'metadata:versions:' + id;
    const state = await account.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(state.schema).valid);
    const fields = state.schema.sections.flatMap(section => section.fields);
    return {
      fields, values: state.values,
      act: async (name, values = state.values) => {
        assert.ok(fields.some(field => field.id === name), name);
        const result = await account.performAdminAction(name, values, state.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
      },
    };
  };
  const editor = await account.loadAdminState('metadata:' + first, 'form');
  assert.ok(editor.pages.some(row => row.value === 'metadata:versions:' + first));
  const sources = async id => {
    const item = await inspect(id);
    return item.MediaSources.map(row => ({ id: row.Id, type: row.Type, container: row.Container }));
  };
  const original = await Promise.all(ids.map(sources));
  assert.deepEqual(original.map(row => row.length), [1, 1]);
  await (await open(first)).act('findVersions', { versionTitle: title });
  const result = await open(first);
  const hit = result.fields.filter(row => row.kind === 'switch' && row.label.includes(title));
  assert.equal(hit.length, 1);
  await result.act('reviewVersions', { ...result.values, [hit[0].id]: true });
  const review = await open(first);
  assert.equal(review.fields.filter(row => row.kind === 'status-card').length, 2);
  await review.act('mergeVersions');
  const grouped = (await account.browseMovies('', 0)).entries.filter(entry => ids.includes(entry.id));
  t.diagnostic(JSON.stringify({ visible: grouped.map(row => row.title) }));
  assert.equal(grouped.length, 1);
  const primary = grouped[0].id;
  const versions = await sources(primary);
  t.diagnostic(JSON.stringify({ types: versions.map(row => row.type) }));
  assert.equal(versions.length, 2);
  assert.deepEqual(versions.map(row => row.container).sort(), original.flat().map(row => row.container).sort());
  for (const version of versions) {
    const detail = await account.details(primary, version.id);
    assert.equal(detail.versions.length, 2);
    assert.equal(detail.versionId, version.id);
  }
  try {
    await verifyPlayback?.({ itemId: primary, sourceIds: original.map(([source]) => source.id) });
  } finally { await (await open(primary)).act('splitVersions'); }
  assert.deepEqual((await account.browseMovies('', 0)).entries.filter(entry => ids.includes(entry.id)).map(row => row.id).sort(), ids.slice().sort());
  assert.deepEqual(await Promise.all(ids.map(sources)), original);
}
