import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';

const title = 'Winter crossings';
const episodeNames = [['Harbour', 'Open water', 'Landfall'], ['The lighthouse']];

export async function makeSeriesFixture(directory, movie) {
  const root = join(directory, title);
  await mkdir(root, { recursive: true });
  // Keep the year without a premiere date. An explicit series status must
  // still match when the grid orders this show by PremiereDate.
  await writeFile(join(root, 'tvshow.nfo'), '<tvshow><title>' + title + '</title><year>2025</year><status>Ended</status><lockdata>true</lockdata></tvshow>');
  for (const [index, names] of episodeNames.entries()) {
    const season = index + 1;
    const folder = join(root, 'Season 0' + season);
    await mkdir(folder, { recursive: true });
    for (const [position, name] of names.entries()) {
      const number = position + 1;
      const episode = join(folder, title + ' S0' + season + 'E0' + number);
      await copyFile(movie, episode + extname(movie));
      await writeFile(episode + '.nfo', '<episodedetails><title>' + name + '</title><season>' + season +
        '</season><episode>' + number + '</episode><aired>2025-0' + season + '-0' + number +
        '</aired><lockdata>true</lockdata></episodedetails>');
    }
  }
}

export function seriesOptions(directory) {
  return { LibraryOptions: { PathInfos: [{ Path: directory }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
    TypeOptions: ['Series', 'Season', 'Episode'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } };
}

export function observeNextUp(t) {
  const seen = new Set();
  return async (url, response) => {
    if (!response.ok || !/\/(?:Shows\/NextUp|PlayedItems\/[^/]+)$/i.test(url.pathname)) return;
    const data = await response.clone().json();
    const results = data.Items ?? [data];
    const evidence = JSON.stringify({ operation: data.Items ? 'NextUp' : 'PlayedItems', total: data.TotalRecordCount,
      results: results.map(({ Type, Id, ItemId, SeriesId, IndexNumber, Played, LastPlayedDate, UserData }) =>
        ({ Type, Id, ItemId, SeriesId, IndexNumber, Played: Played ?? UserData?.Played, playedDate: !!(LastPlayedDate ?? UserData?.LastPlayedDate) })) });
    if (!seen.has(evidence)) t.diagnostic(evidence);
    seen.add(evidence);
  };
}

export async function verifySeries(t, { catalog, source, setPlayed, eventually, projection, inspect, legacyProjection }) {
  const find = async () => (await catalog.browseSeries('', 0)).entries.find(item => item.title === title);
  const show = eventually ? await eventually('indexed TV series', find) : await find();
  assert.ok(show);
  const load = async () => {
    const { seasons } = await catalog.seriesSeasons(show.id);
    const season = seasons.find(item => item.number === 1);
    const sibling = seasons.find(item => item.number === 2);
    if (!season || !sibling) return;
    const episodes = await catalog.seasonEpisodes(show.id, season.id);
    const more = await catalog.seasonEpisodes(show.id, sibling.id);
    if (episodes.length === episodeNames[0].length && more.length === episodeNames[1].length)
      return { season, episodes, sibling, more };
  };
  const full = eventually ? await eventually('all TV episodes', load) : await load();
  assert.ok(full);
  const { season, episodes, sibling, more } = full;
  const entire = [...episodes, ...more];
  if (typeof catalog.presentation === 'function') await catalog.presentation({ television: false, locale: 'en-US' });
  const detail = await catalog.seriesSeasons(show.id);
  if (detail.missingEpisodeScope) {
    for (const seasonId of detail.missingEpisodeScope === 'series' ? [undefined] : [undefined, season.id]) {
      const gaps = await catalog.missingEpisodes(show.id, { seasonId, includeSpecials: false, includeUnaired: false, offset: 0 });
      assert.deepEqual(gaps, { entries: [], next: null });
    }
    assert.deepEqual((await catalog.seasonEpisodes(show.id, season.id)).map(row => row.id), episodes.map(row => row.id));
  }
  assert.deepEqual(episodes.map(row => row.episodeNumber), [1, 2, 3]);
  assert.ok(episodes.every(row => row.seriesId === show.id && row.seasonId === season.id && row.seasonNumber === 1 && row.playable));
  assert.ok(more.every(row => row.seriesId === show.id && row.seasonId === sibling.id && row.seasonNumber === 2 && row.playable));
  assert.equal(new Set(entire.map(row => row.id)).size, episodeNames.flat().length);
  await t.test('scanned series status and episode availability filter the same library', async () => {
    const model = await source.presentation({ television: false });
    const view = model.library.views.find(v => v.kind === 'series');
    assert.ok(view?.seriesStatuses.includes('ended'));
    const grid = async (tab, filters) => (await source.libraryPage(model.revision,
      { viewId: view.id, tab, offset: 0, limit: 48, sort: 'release', descending: true, filters })).entries;
    const titles = await source.libraryPage(model.revision,
      { viewId: view.id, tab: 'series', offset: 0, limit: 48, sort: 'title', filters: { seriesStatuses: ['ended'] } });
    assert.ok(titles.entries.some(item => item.id === show.id), 'ended by title');
    for (const [status, found] of [['ended', true], ['continuing', false]]) {
      const entries = await grid('series', { seriesStatuses: [status] });
      assert.equal(entries.some(item => item.id === show.id), found, status);
    }
    if (view.multipleSeriesStatuses) {
      const entries = await grid('series', { seriesStatuses: ['continuing', 'ended'] });
      assert.ok(entries.some(item => item.id === show.id));
    }
    if (view.tabs.includes('episodes')) {
      const entries = await grid('episodes', {});
      assert.ok(entire.every(item => entries.some(row => row.id === item.id)));
      const sd = await grid('episodes', { resolution: 'sd' });
      assert.ok(entire.every(item => sd.some(row => row.id === item.id)));
      const ultra = await grid('episodes', { resolution: '4k' });
      assert.ok(!ultra.some(row => row.seriesId === show.id));
      for (const flag of ['specials', 'unaired'].filter(value => view.episodeFilters?.includes(value))) {
        const filtered = await grid('episodes', { episodeFilters: [flag] });
        assert.ok(!filtered.some(row => row.seriesId === show.id), flag);
      }
    }
  });
  const [first, second] = episodes;
  if (projection) {
    for (const [scenario, parameters] of Object.entries({
      series: { Ids: show.id }, season: { Ids: season.id }, next: { Ids: show.id, StartIndex: '1', Limit: '1' },
      seriesChildren: { ParentId: show.id }, seasonChildren: { ParentId: season.id },
      typedSeries: { IncludeItemTypes: 'Series', Recursive: 'true', IsFolder: 'false' },
    })) {
      const result = await projection(parameters);
      const selected = result.Items.map(item => item.Id);
      t.diagnostic(JSON.stringify({ scenario, types: [...new Set(result.Items.map(item => item.Type))],
        count: result.TotalRecordCount, episodes: selected.map(id => entire.findIndex(row => row.id === id) + 1).filter(Boolean) }));
      if (scenario === 'typedSeries' && legacyProjection) {
        assert.ok(selected.includes(show.id));
        assert.deepEqual(selected.filter(id => entire.some(row => row.id === id)), entire.map(row => row.id));
      } else {
        const children = scenario === 'seriesChildren' ? [season.id, sibling.id] :
          (scenario === 'season' || scenario === 'seasonChildren' ? episodes : entire).map(row => row.id);
        assert.deepEqual(selected, scenario === 'next' ? [second.id] : children);
        assert.equal(result.TotalRecordCount, children.length);
      }
    }
  }
  assert.equal(!!first.played, false);
  await setPlayed(first.id, true);
  try {
    assert.equal((await catalog.details(first.id)).played, true);
    t.diagnostic(JSON.stringify({ show: show.id, premiere: first.id, expected: second.id }));
    if (inspect) {
      for (const [scope, suffix] of [['series', '&SeriesId=' + show.id], ['all', '']]) {
        const result = await inspect('/Shows/NextUp?UserId=' + catalog.userId + suffix);
        t.diagnostic(JSON.stringify({ scope, total: result.TotalRecordCount,
          items: result.Items.map(({ Id, SeriesId, IndexNumber }) => ({ Id, SeriesId, IndexNumber })) }));
      }
    }
    const next = async () => (await catalog.nextUp(0)).entries.find(item => item.seriesId === show.id);
    const upcoming = eventually ? await eventually('series in Next Up', next) : await next();
    assert.equal(upcoming?.id, second.id);
    assert.equal(upcoming?.episodeNumber, 2);
    assert.equal(!!(await catalog.details(second.id)).played, false);
    const model = await source.presentation({ television: false, locale: 'en-US' });
    const view = model.library.views.find(v => v.kind === 'series');
    const page = await source.libraryPage(model.revision, { viewId: view.id, tab: 'suggestions', offset: 0, limit: 48 });
    const recommended = page.suggestionGroups.find(row => row.label === 'Next up');
    assert.ok(recommended?.items.some(item => item.id === second.id));
    assert.ok(page.entries.some(row => row.seriesId === show.id && row.id === second.id && row.playable));
    assert.ok(page.suggestionGroups.some(row => row.label === 'Recently added'));
    assert.equal(page.next, null);
  } finally { await setPlayed(first.id, false); }
  assert.equal(!!(await catalog.details(first.id)).played, false);
  assert.equal(season.canSetPlayed, true);
  assert.equal(sibling.canSetPlayed, true);
  async function checkSeasons(firstPlayed, secondPlayed) {
    const updated = await catalog.seriesSeasons(show.id);
    for (const [target, children, played] of [[season, episodes, firstPlayed], [sibling, more, secondPlayed]]) {
      const current = await catalog.seasonEpisodes(show.id, target.id);
      assert.deepEqual(current.map(row => [row.id, !!row.played]), children.map(row => [row.id, played]));
      assert.equal(updated.seasons.find(row => row.id === target.id)?.played, played);
    }
  }
  await checkSeasons(false, false);
  try {
    await setPlayed(season.id, true);
    await checkSeasons(true, false);
    await setPlayed(sibling.id, true);
    await checkSeasons(true, true);
    await setPlayed(season.id, false);
    await checkSeasons(false, true);
  } finally { await setPlayed(show.id, false); }
  await checkSeasons(false, false);
}
