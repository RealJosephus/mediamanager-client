import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Add these only after the other scenarios have finished with the movie
// library. Every case uses the same bytes but a separate catalog identity.
export async function verifyDuplicateFilter(t, { admin, userId, media, file, eventually, source }) {
  const cases = [
    ['matched-a', 'River crossing', 2025, 'tt8910001', '8910001'],
    ['matched-b', 'River crossing', 2025, 'tt8910001', '8910001'],
    ['translated-a', 'North winds', 2024, 'tt8910002', '8910002'],
    ['translated-b', 'Vents du nord', 2024, 'tt8910002', '8910002'],
    ['namesake-a', 'Lighthouse', 2022, 'tt8910003', '8910003'],
    ['namesake-b', 'Lighthouse', 2022, 'tt8910004', '8910004'],
    ['local-a', 'Island tides', 2021],
    ['local-b', 'Island tides', 2021],
    ['edition', 'Sunlit quay', 2020, 'tt8910005', '8910005'],
    ['solo', 'Old harbour', 2019, 'tt8910006', '8910006'],
  ];
  for (const [label, title, year, imdb, tmdb] of cases) {
    const stem = 'Identity ' + label + ' (' + year + ')', folder = join(media, stem);
    await mkdir(folder);
    const tags = imdb ? '<imdbid>' + imdb + '</imdbid><tmdbid>' + tmdb + '</tmdbid>' : '';
    await writeFile(join(folder, 'movie.nfo'), '<movie><title>' + title + '</title><year>' + year + '</year>' +
      tags + '<lockdata>true</lockdata></movie>');
    for (const suffix of label === 'edition' ? [' - Original', ' - Alternative'] : ['']) {
      await copyFile(file, join(folder, stem + suffix + '.mp4'));
    }
  }
  const query = { Recursive: 'true', IncludeItemTypes: 'Movie', Fields: 'ProviderIds,Path,MediaSources',
    EnableImages: 'false', SortBy: 'SortName', EnableTotalRecordCount: 'true' };
  const read = async (extra, route = 'Users/' + userId + '/Items') =>
    (await admin(route + '?' + new URLSearchParams({ ...query, ...extra }))).json();
  await admin('Library/Refresh', 'POST');
  const label = row => /Identity ([a-z-]+) \(/u.exec(row.Path ?? '')?.[1];
  const movies = await eventually('the independently scanned duplicate controls', async () => {
    const page = await read({});
    const rows = page.Items.filter(label);
    return cases.every(([key, title]) => rows.some(row => label(row) === key && row.Name === title)) && rows;
  });
  const project = rows => rows.filter(label).map(row => [label(row), row.Id, row.ProviderIds, row.MediaSources?.length]);
  t.diagnostic(JSON.stringify({ controls: project(movies) }));
  const scope = { IsDuplicate: 'true' };
  const filtered = await read(scope);
  const matched = new Set(filtered.Items.map(label));
  t.diagnostic(JSON.stringify({ matches: project(filtered.Items) }));
  assert.ok(matched.has('matched-a') && matched.has('matched-b'));
  assert.ok(!matched.has('solo'));
  assert.equal(filtered.TotalRecordCount, filtered.Items.length);
  for (const [route, options] of [['Items', { UserId: userId }], ['Items', {}],
    ['Users/' + userId + '/Items', { SearchTerm: 'North winds' }]]) {
    const page = await read({ ...scope, ...options }, route);
    t.diagnostic(JSON.stringify({ route, options, matches: project(page.Items) }));
  }
  for (const [index, item] of filtered.Items.entries()) {
    const page = await read({ ...scope, StartIndex: String(index), Limit: '1' });
    assert.equal(page.TotalRecordCount, filtered.TotalRecordCount);
    assert.equal(page.Items[0]?.Id, item.Id);
  }
  const { revision, library } = await source.presentation({ television: false });
  const view = library.views.find(row => row.name === 'Movies');
  assert.ok(view?.duplicateTabs?.includes('videos'));
  const scoped = await read({ ...scope, ParentId: view.id, GroupItemsIntoCollections: 'false' }, 'Users/' + source.userId + '/Items');
  const ids = new Set();
  let offset = 0;
  do {
    const page = await source.libraryPage(revision, { viewId: view.id, tab: 'videos', offset, limit: 2, filters: { duplicates: true } });
    for (const row of page.entries) {
      assert.ok(!ids.has(row.id));
      ids.add(row.id);
    }
    assert.ok(page.next == null || page.next > offset && page.next <= scoped.TotalRecordCount);
    offset = page.next;
  } while (offset != null);
  assert.deepEqual(ids, new Set(scoped.Items.map(row => row.Id)));
  assert.ok(ids.size >= 2);
}
