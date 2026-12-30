import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// Add these only after the other scenarios have finished with the movie
// library. Every case uses the same bytes but a separate catalog identity.
export async function verifyDuplicateFilter(t, { admin, userId, media, file, eventually, source, version }) {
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
  // The preceding books scenario can finish indexing individual items before
  // its full refresh completes. Emby coalesces overlapping library scans.
  await eventually('the previous full library scan to finish', async () => {
    const tasks = await (await admin('ScheduledTasks')).json();
    return !tasks.some(task => task.Key === 'RefreshLibrary' && ['Running', 'Cancelling'].includes(task.State));
  });
  for (const [label, title, year, imdb, tmdb] of cases) {
    // Keep the label out of the media name. Each copy belongs to a different
    // category and the two versions share one canonical movie folder.
    const stem = title + ' (' + year + ')', folder = join(media, 'Identity ' + label, stem);
    await mkdir(folder, { recursive: true });
    const tags = imdb ? '<uniqueid type="imdb">' + imdb + '</uniqueid><uniqueid type="tmdb">' + tmdb +
      '</uniqueid><imdbid>' + imdb + '</imdbid><tmdbid>' + tmdb + '</tmdbid>' : '';
    await writeFile(join(folder, 'movie.nfo'), '<movie><title>' + title + '</title><year>' + year + '</year>' +
      tags + '<tag>Control ' + label + '</tag><lockdata>true</lockdata></movie>');
    for (const suffix of label === 'edition' ? [' - Original', ' - Alternative'] : ['']) {
      await copyFile(file, join(folder, stem + suffix + '.mp4'));
    }
  }
  const query = { Recursive: 'true', IncludeItemTypes: 'Movie', Fields: 'ProviderIds,Path,MediaSources',
    EnableImages: 'false', SortBy: 'SortName', EnableTotalRecordCount: 'true' };
  const read = async (extra, route = 'Users/' + userId + '/Items') =>
    (await admin(route + '?' + new URLSearchParams({ ...query, ...extra }))).json();
  await admin('Library/Refresh', 'POST');
  // The unfiltered user grid folds films with the same provider ids into
  // a single presentation. Resolve each independently, before asking which
  // records the server considers duplicates. Names are not identities.
  let observed;
  const controls = await eventually('the ten independent movie tags', async () => {
    const page = await read({ UserId: userId, EnableUserData: 'false', Fields: 'ItemCounts', Limit: '200' }, 'Tags');
    const ids = cases.map(([key]) => page.Items.filter(row => row.Name === 'Control ' + key).map(row => row.Id));
    const progress = JSON.stringify({ tags: ids.map(row => row.length) });
    if (progress !== observed) t.diagnostic(progress);
    observed = progress;
    return ids.every(row => row.length === 1 && row[0]) && ids.flat();
  });
  assert.equal(new Set(controls).size, cases.length);
  const movies = [];
  const identities = new Map();
  for (const [index, control] of controls.entries()) {
    const sample = cases[index];
    const page = await read({ TagIds: control, GroupItemsIntoCollections: 'false' });
    assert.equal(page.TotalRecordCount, 1, sample[0]);
    assert.equal(page.Items.length, 1, sample[0]);
    const [movie] = page.Items;
    movies.push(movie);
    // A user-scoped list can omit the physical path. Use the complete admin
    // item for identification, then compare only server ids on later pages.
    const detail = await (await admin('Users/' + userId + '/Items/' + movie.Id)).json();
    const paths = [detail.Path, ...(detail.MediaSources ?? []).map(source => source.Path)];
    const key = paths.map(path => /(?:^|[\\/])Identity ([a-z-]+)[\\/]/u.exec(path ?? '')?.[1]).find(Boolean);
    assert.equal(detail.Id, movie.Id);
    assert.equal(key, sample[0], 'Unexpected movie location for ' + movie.Name);
    assert.equal(movie.Name, sample[1]);
    if (sample[3]) {
      const providers = new Map(Object.entries(detail.ProviderIds ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
      assert.equal(providers.get('imdb'), sample[3], key);
      assert.equal(providers.get('tmdb'), sample[4], key);
    }
    if (key === 'edition') assert.equal(detail.MediaSources.length, 2);
    identities.set(movie.Id, key);
  }
  assert.equal(identities.size, cases.length);
  assert.deepEqual(new Set(identities.values()), new Set(cases.map(([key]) => key)));
  const label = row => identities.get(row.Id);
  const project = rows => rows.filter(label).map(row => [label(row), row.Id, row.ProviderIds, row.MediaSources?.length]);
  const ordinary = (await read({})).Items;
  t.diagnostic(JSON.stringify({ controls: project(movies), ordinary: project(ordinary) }));
  // The representative of each shared identity depends on scan order. It
  // must be the same movie on the ordinary grid and every duplicate page.
  const family = row => label(row)?.replace(/^(matched|translated)-[ab]$/u, '$1');
  const groups = rows => rows.filter(label).map(family).sort();
  assert.deepEqual(groups(ordinary), ['edition', 'local-a', 'local-b', 'matched', 'namesake-a', 'namesake-b',
    'solo', 'translated']);
  const duplicates = ['edition', 'matched', 'translated'];
  const expected = ordinary.filter(row => duplicates.includes(family(row))).map(row => row.Id);
  const scope = { IsDuplicate: 'true' };
  const filtered = await read(scope);
  t.diagnostic(JSON.stringify({ matches: project(filtered.Items) }));
  assert.deepEqual(groups(filtered.Items), duplicates);
  assert.deepEqual(filtered.Items.filter(label).map(row => row.Id), expected);
  assert.equal(filtered.TotalRecordCount, filtered.Items.length);
  for (const [route, options] of [['Items', { UserId: userId }], ['Items', {}],
    ['Users/' + userId + '/Items', { SearchTerm: 'North winds' }],
    ['Users/' + userId + '/Items', { IsDuplicate: 'false' }]]) {
    const page = await read({ ...scope, ...options }, route);
    t.diagnostic(JSON.stringify({ route, options, matches: project(page.Items) }));
    if (options.IsDuplicate === 'false') {
      assert.deepEqual(page.Items.map(row => row.Id), ordinary.map(row => row.Id));
      assert.equal(page.TotalRecordCount, ordinary.length);
    } else if (route === 'Items' && !options.UserId && /^4\.9\./u.test(version)) {
      // The 4.9 global route without UserId returns individual library
      // records, including both provider matches and all controls.
      assert.deepEqual(page.Items.filter(label).map(row => row.Id).sort(), [...identities.keys()].sort());
    } else if (options.SearchTerm) {
      assert.deepEqual(groups(page.Items), []);
    } else {
      assert.deepEqual(groups(page.Items), duplicates);
    }
  }
  for (const [index, item] of filtered.Items.entries()) {
    const page = await read({ ...scope, StartIndex: String(index), Limit: '1' });
    assert.equal(page.TotalRecordCount, filtered.TotalRecordCount);
    assert.equal(page.Items[0]?.Id, item.Id);
  }
  const { revision, library } = await source.presentation({ television: false });
  const view = library.views.find(row => row.name === 'Movies');
  assert.ok(view?.duplicateTabs?.includes('videos'));
  const viewerRoute = 'Users/' + source.userId + '/Items';
  const parent = { ParentId: view.id, GroupItemsIntoCollections: 'false' };
  const libraryGrid = await read(parent, viewerRoute);
  assert.deepEqual(groups(libraryGrid.Items), groups(ordinary));
  // Emby can exclude secondary files from a library-scoped search while
  // counting them for the same viewer across all libraries. Keep the two
  // provider matches mandatory and verify every identity against that scope.
  const viewerGrid = await read(scope, viewerRoute);
  const inLibrary = await read({ ...scope, ...parent }, viewerRoute);
  t.diagnostic(JSON.stringify({ viewer: project(viewerGrid.Items), scoped: project(inLibrary.Items) }));
  const families = groups(inLibrary.Items);
  assert.deepEqual(families.filter(name => name !== 'edition'), ['matched', 'translated']);
  assert.deepEqual(inLibrary.Items.filter(label).map(row => row.Id),
    libraryGrid.Items.filter(row => families.includes(family(row))).map(row => row.Id));
  for (const sort of ['title', 'release']) {
    const order = sort === 'title' ? { SortBy: 'SortName', SortOrder: 'Ascending' } :
      { SortBy: 'PremiereDate,SortName', SortOrder: 'Ascending,Ascending' };
    const scoped = await read({ ...scope, ...order, ...parent }, viewerRoute);
    t.diagnostic(JSON.stringify({ sort, scoped: project(scoped.Items) }));
    // The 4.11.0.28 server chooses different representatives in premiere
    // order and excludes the alternate file from that duplicate count.
    // Compare each page to the server's *ordered* grid, including its IDs.
    const expectedFamilies = sort === 'release' && version === '4.11.0.28'
      ? ['matched', 'translated'] : families;
    assert.deepEqual(groups(scoped.Items), expectedFamilies, sort);
    assert.equal(scoped.TotalRecordCount, scoped.Items.length);
    const ids = new Set();
    let offset = 0;
    do {
      const page = await source.libraryPage(revision, { viewId: view.id, tab: 'videos', sort, offset, limit: 2, filters: { duplicates: true } });
      assert.deepEqual(page.entries.map(row => row.id), scoped.Items.slice(offset, offset + 2).map(row => row.Id), sort);
      for (const row of page.entries) {
        assert.ok(!ids.has(row.id));
        ids.add(row.id);
      }
      assert.equal(page.next, ids.size < scoped.TotalRecordCount ? ids.size : null);
      offset = page.next;
    } while (offset != null);
    assert.deepEqual([...ids], scoped.Items.map(row => row.Id), sort);
    assert.equal(ids.size, scoped.TotalRecordCount);
  }
}
