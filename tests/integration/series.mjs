import assert from 'node:assert/strict';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const title = 'Winter crossings';
const names = ['Harbour', 'Open water', 'Landfall'];

export async function makeSeriesFixture(directory, movie) {
  const root = join(directory, title);
  const season = join(root, 'Season 01');
  await mkdir(season, { recursive: true });
  await writeFile(join(root, 'tvshow.nfo'), '<tvshow><title>' + title + '</title><year>2025</year><lockdata>true</lockdata></tvshow>');
  for (const [index, name] of names.entries()) {
    const number = index + 1;
    const episode = join(season, title + ' S01E0' + number);
    await copyFile(movie, episode + '.mp4');
    await writeFile(episode + '.nfo', '<episodedetails><title>' + name + '</title><season>1</season><episode>' + number +
      '</episode><aired>2025-01-0' + number + '</aired><lockdata>true</lockdata></episodedetails>');
  }
}

export function seriesOptions(directory) {
  return { LibraryOptions: { PathInfos: [{ Path: directory }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
    TypeOptions: ['Series', 'Season', 'Episode'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) } };
}

export async function verifySeries(t, { catalog, setPlayed, eventually, projection }) {
  const find = async () => (await catalog.browseSeries('', 0)).entries.find(item => item.title === title);
  const show = eventually ? await eventually('indexed TV series', find) : await find();
  assert.ok(show);
  const load = async () => {
    const { seasons } = await catalog.seriesSeasons(show.id);
    const season = seasons.find(item => item.number === 1);
    if (!season) return;
    const episodes = await catalog.seasonEpisodes(show.id, season.id);
    if (episodes.length === names.length) return { season, episodes };
  };
  const full = eventually ? await eventually('all TV episodes', load) : await load();
  assert.ok(full);
  const { season, episodes } = full;
  assert.deepEqual(episodes.map(row => row.episodeNumber), [1, 2, 3]);
  assert.ok(episodes.every(row => row.seriesId === show.id && row.seasonId === season.id && row.seasonNumber === 1 && row.playable));
  assert.equal(new Set(episodes.map(row => row.id)).size, names.length);
  const [first, second] = episodes;
  if (projection) {
    for (const [scenario, parameters] of Object.entries({
      series: { Ids: show.id }, season: { Ids: season.id }, next: { Ids: show.id, StartIndex: '1', Limit: '1' },
      seriesChildren: { ParentId: show.id }, seasonChildren: { ParentId: season.id },
      typedSeries: { IncludeItemTypes: 'Series', Recursive: 'true', IsFolder: 'false' },
    })) {
      const result = await projection(parameters);
      t.diagnostic(JSON.stringify({ scenario, types: result.Items.map(item => item.Type), count: result.TotalRecordCount,
        episodes: result.Items.map(item => episodes.findIndex(row => row.id === item.Id) + 1) }));
    }
  }
  assert.equal(!!first.played, false);
  await setPlayed(first.id, true);
  try {
    assert.equal((await catalog.details(first.id)).played, true);
    const next = async () => (await catalog.nextUp(0)).entries.find(item => item.seriesId === show.id);
    const upcoming = eventually ? await eventually('series in Next Up', next) : await next();
    assert.equal(upcoming?.id, second.id);
    assert.equal(upcoming?.episodeNumber, 2);
    assert.equal(!!(await catalog.details(second.id)).played, false);
  } finally { await setPlayed(first.id, false); }
  assert.equal(!!(await catalog.details(first.id)).played, false);
}
