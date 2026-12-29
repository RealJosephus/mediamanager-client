import assert from 'node:assert/strict';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifySimilarProviders({ owner, viewer, seed, targets, readMovies, manage, restore }) {
  const key = 'options.SimilarItemProviders';
  const original = await readMovies();
  const movies = (await owner.loadAdminState('libraries')).pages.find(page => page.label === original.Name);
  const profile = (await owner.loadAdminState(movies.value)).pages.find(page => page.value.endsWith(':type:Movie'));
  const edit = async () => {
    const form = await owner.loadAdminState(profile.value);
    assert.ok(validateUiSchema(form.schema).valid);
    assert.ok(form.editableFields.includes(key));
    return form;
  };
  const rows = form => form.values[key];
  const expected = targets.map(row => row.title);
  const matches = async () => (await viewer.videoExtras(seed, 'similar')).entries
    .map(entry => entry.title).filter(title => expected.includes(title));
  const save = (form, values) => owner.saveAdminState({ [key]: values }, form.baselineSnapshot);
  const first = await edit();
  const fixture = row => row.name.startsWith('Festival ');
  assert.equal(rows(first).find(row => row.name === 'Local Genre/Tag').enabled, 'yes');
  assert.deepEqual(rows(first).filter(fixture).map(row => [row.name, row.enabled]),
    [['Festival 1', 'no'], ['Festival 2', 'no']]);
  assert.deepEqual(await matches(), []);
  let disabled = false;
  try {
    const enabled = await save(first, rows(first).map(row => fixture(row) ? { ...row, enabled: 'yes' } : row));
    assert.deepEqual(await matches(), expected);
    const order = [...rows(enabled).filter(fixture).reverse(), ...rows(enabled).filter(row => !fixture(row))];
    const ordered = await save(enabled, order);
    assert.deepEqual(rows(ordered), order);
    const reversed = [...expected].reverse();
    assert.deepEqual(await matches(), reversed);
    const one = await save(ordered, order.map(row => row.name === 'Festival 2' ? { ...row, enabled: 'no' } : row));
    assert.deepEqual(await matches(), expected.slice(0, 1));
    const reviewed = await save(one, order);
    const before = (await readMovies()).LibraryOptions;
    await manage('Disable', '1.0.0');
    disabled = true;
    assert.deepEqual(await matches(), []);
    await assert.rejects(save(reviewed, rows(enabled)), /configuration-changed/);
    assert.deepEqual((await readMovies()).LibraryOptions, before);
    assert.deepEqual(rows(await edit()).filter(fixture), []);
    await manage('Enable', '1.0.0');
    disabled = false;
    assert.deepEqual(rows(await edit()).map(row => row.name), order.map(row => row.name));
    assert.deepEqual(await matches(), reversed);
  } finally {
    if (disabled) await manage('Enable', '1.0.0');
    await restore({ Id: original.ItemId, LibraryOptions: original.LibraryOptions });
  }
  assert.deepEqual(await matches(), []);
}
