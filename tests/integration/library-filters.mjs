import assert from 'node:assert/strict';

export const filmClassification = '<mpaa>PG</mpaa><genre>Travel</genre><tag>Alpine</tag><tag>Railway</tag>';

export async function verifyLibraryFilters(t, source, title, { sidecarTitle } = {}) {
  const model = await source.presentation({ television: false });
  const movies = model.library.views.find(view => view.name === 'Movies');
  assert.ok(movies?.canListFilters);
  const scope = { viewId: movies.id, tab: movies.tabs.includes('movies') ? 'movies' : 'videos' };
  const choices = await source.libraryFilters(model.revision, scope);
  t.diagnostic(JSON.stringify(Object.fromEntries(Object.entries(choices).map(([field, rows]) => [field, rows.map(row => row.label)]))));
  const select = (name, ...labels) => labels.map(label => {
    const row = choices[name].find(choice => choice.label === label);
    assert.ok(row, 'Expected ' + name + ' to include ' + label);
    return row.value;
  });
  const filters = {
    genres: select('genres', 'Travel'), tags: select('tags', 'Alpine', 'Railway'),
    ratings: select('ratings', 'PG'), years: select('years', '2026'),
  };
  if (sidecarTitle) {
    assert.ok(choices.audioLanguages.some(row => row.value === 'fra'));
    assert.ok(choices.subtitleLanguages.some(row => row.value === 'und'));
    filters.audioLanguages = ['fra'];
    filters.subtitleLanguages = ['und'];
  }
  const browse = async selection => {
    const result = await source.libraryPage(model.revision, { ...scope, filters: selection, offset: 0, limit: 48 });
    return result.entries.map(item => item.title);
  };
  for (const [field, values] of Object.entries(filters)) {
    const titles = await browse({ [field]: values });
    if (field === 'years') assert.ok(titles.includes(title));
    else if (field === 'audioLanguages') assert.deepEqual(titles, [title, sidecarTitle]);
    else assert.deepEqual(titles, [title], field);
  }
  if (sidecarTitle) {
    assert.deepEqual(await browse({ audioLanguages: ['deu'] }), [sidecarTitle]);
    assert.deepEqual(await browse({ audioLanguages: ['deu', 'fra'] }), [title, sidecarTitle]);
    assert.deepEqual(await browse({ audioLanguages: ['deu'], subtitleLanguages: ['und'] }), []);
  }
  assert.deepEqual(await browse(filters), [title]);
  const next = await source.presentation({ television: true });
  assert.notEqual(model.revision, next.revision);
  await assert.rejects(source.libraryFilters(model.revision, scope), /configuration-changed/);
}
