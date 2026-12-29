import assert from 'node:assert/strict';

const commonDirector = '<director>Sam Riviera</director>';
export const otherClassification = commonDirector + '<studio>Harbor Films</studio>';
export const filmClassification = commonDirector + '<studio>Mountain Pictures</studio><mpaa>PG</mpaa><genre>Travel</genre><tag>Alpine</tag><tag>Railway</tag>';

export async function verifyMovieResume(source, id, position) {
  const { revision, library } = await source.presentation({ television: false, locale: 'en-US' });
  const movies = library.views.find(view => view.kind === 'movies' && view.name === 'Movies');
  assert.ok(movies);
  const page = await source.libraryPage(revision, { viewId: movies.id, tab: 'suggestions', offset: 0, limit: 48,
    ...(movies.suggestionScope === 'mixed' && { suggestionScope: 'library' }) });
  const row = page.suggestionGroups.find(group => group.id === 'resume');
  assert.deepEqual(row?.items.map(item => item.id), [id]);
  const card = page.entries.find(entry => entry.id === id && entry.versionId === row.items[0].versionId);
  assert.equal(card?.position, position);
}

export async function verifyMovieRecommendations(t, source, watchedTitle, otherTitle, emby = false) {
  const { revision, library } = await source.presentation({ television: false, locale: 'en-US' });
  const view = library.views.find(view => view.name === 'Movies');
  assert.equal(view.suggestionScope, emby ? 'mixed' : 'library');
  const scope = { viewId: view.id, offset: 0, limit: 48 };
  const list = () => source.libraryPage(revision, { ...scope, tab: emby ? 'videos' : 'movies' });
  const movies = (await list()).entries;
  const watched = movies.find(item => item.title === watchedTitle);
  const other = movies.find(item => item.title === otherTitle);
  assert.ok(watched && other && !watched.played && !other.played);
  try {
    await source.setPlayed(watched.id, true);
    const result = await source.libraryPage(revision, { ...scope, tab: 'suggestions' });
    t.diagnostic(JSON.stringify(result.suggestionGroups.map(group => [group.label, group.items.length])));
    assert.equal(result.next, null);
    assert.equal(result.total, result.entries.length);
    assert.ok(result.entries.some(item => item.id === other.id && item.title === otherTitle));
    assert.ok(result.suggestionGroups.some(group => group.id === 'latest' && group.items.length));
    const matching = result.suggestionGroups.filter(group => !['latest', 'resume'].includes(group.id)
      && group.items.some(item => item.id === other.id));
    assert.ok(matching.some(group => group.label === 'Directed by Sam Riviera'));
    assert.ok(!matching.some(group => group.items.some(item => item.id === watched.id)));
  } finally {
    await source.setPlayed(watched.id, false);
  }
  assert.equal((await list()).entries.find(item => item.id === watched.id)?.played, false);
}

// emby-select uses Name for token-only entries (for example audio codecs)
// and the explicit Id for localized choices such as ExtendedVideoTypes.
const selectionValue = row => row.Id ?? row.Name;
export async function verifyStreamFilters(t, request, userId, title, layoutTitle) {
  const scope = { UserId: userId, IncludeItemTypes: 'Movie', Recursive: 'true', EnableUserData: 'false',
    EnableImages: 'false', SortBy: 'SortName', SortOrder: 'Ascending' };
  const read = async (endpoint, extra = {}) => {
    const result = await (await request(endpoint + '?' + new URLSearchParams({ ...scope, ...extra }))).json();
    assert.ok(Array.isArray(result.Items), endpoint);
    return result.Items;
  };
  const films = await read('Items', { Fields: 'MediaStreams,MediaSources' });
  const movie = films.find(row => row.Name === title);
  const mono = films.find(row => row.Name === layoutTitle);
  assert.ok(movie && mono);
  const audio = row => (row.MediaStreams ?? row.MediaSources?.[0]?.MediaStreams ?? [])
    .filter(stream => stream.Type === 'Audio').map(({ Codec, Channels, ChannelLayout }) => [Codec, Channels, ChannelLayout]);
  t.diagnostic(JSON.stringify({ matroskaAudio: audio(movie), mp4Audio: audio(mono) }));
  const known = new Set(films.map(row => row.Id));
  const cases = [
    ['Containers'], ['AudioCodecs'], ['AudioLayouts'], ['VideoCodecs'], ['ExtendedVideoTypes'],
    ['SubtitleCodecs'], ['AudioLanguages', 'Audio'], ['SubtitleLanguages', 'Subtitle'],
  ];
  for (const [field, stream] of cases) await t.test(field, async scenario => {
    const endpoint = stream ? 'StreamLanguages' : field;
    const options = stream ? { StreamType: stream } : {};
    const choices = await read(endpoint, { ...options, StartIndex: '0', Limit: '200' });
    scenario.diagnostic(JSON.stringify({ field, choices: choices.map(({ Id, Name }) => [Id, Name]) }));
    const values = choices.map(selectionValue);
    assert.equal(new Set(values).size, choices.length, field);
    const selected = new Set();
    for (const choice of choices) {
      const value = selectionValue(choice);
      assert.ok(typeof value === 'string' && value && !value.includes(',') && typeof choice.Name === 'string' && choice.Name, field);
      const restored = await read(endpoint, { ...options, OuterIds: value });
      assert.deepEqual(restored.map(row => [selectionValue(row), row.Name]), [[value, choice.Name]], field + ' restores the saved selection');
      const matches = await read('Items', { [field]: value });
      assert.ok(matches.length && matches.every(row => known.has(row.Id)), field);
      for (const row of matches) selected.add(row.Id);
    }
    // The MP4 has an explicit AAC mono configuration. Raw PCM in Matroska
    // can declare the channel count without a corresponding speaker layout.
    if (field === 'AudioLayouts') {
      assert.ok(values.includes('mono'));
      assert.ok(selected.has(mono.Id));
      const combined = await read('Items', { Containers: 'mp4', AudioLayouts: 'mono', AudioCodecs: 'aac' });
      assert.ok(combined.some(row => row.Id === mono.Id));
      assert.ok(!combined.some(row => row.Id === movie.Id));
    } else if (field !== 'ExtendedVideoTypes') assert.ok(selected.has(movie.Id), field + ' for the Matroska movie');
    if (choices.length > 1) {
      const combined = await read('Items', { [field]: values.join(',') });
      assert.deepEqual(new Set(combined.map(row => row.Id)), selected, field + ' combines selections');
    }
  });
}

export async function verifyLibraryFilters(t, source, title, { sidecarTitle, emby, layoutTitle }) {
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
    ratings: select('ratings', 'PG'), years: select('years', '2026'), studios: select('studios', 'Mountain Pictures'),
  };
  if (sidecarTitle) {
    assert.ok(choices.audioLanguages.some(row => row.value === 'fra'));
    assert.ok(choices.subtitleLanguages.some(row => row.value === 'und'));
    filters.audioLanguages = ['fra'];
    filters.subtitleLanguages = ['und'];
  }
  const browse = async (selection, sort) => {
    const result = await source.libraryPage(model.revision, { ...scope, filters: selection, sort, offset: 0, limit: 48 });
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
  const both = select('studios', 'Mountain Pictures', 'Harbor Films');
  assert.notEqual(both[0], both[1]);
  if (emby) assert.equal(choices.discFormats?.length ?? 0, 0, 'No disc structures in this library');
  else {
    const allDiscs = select('discFormats', 'DVD', 'Blu-ray', 'ISO');
    for (const value of allDiscs) assert.deepEqual(await browse({ discFormats: [value] }), []);
    assert.deepEqual(await browse({ ...filters, discFormats: allDiscs }), []);
  }
  assert.deepEqual((await browse({ studios: both, years: filters.years }, 'release')).sort(), [title, layoutTitle].sort());
  assert.deepEqual(await browse({ studios: [both[1]] }), [layoutTitle]);
  assert.deepEqual(await browse({ ...filters, studios: both }), [title]);
  assert.deepEqual(await browse(filters), [title]);
  assert.deepEqual(await browse({ ...filters, resolution: 'sd', videoFeatures: ['subtitles'] }), [title]);
  for (const resolution of movies.resolutions.filter(value => value !== 'sd'))
    assert.deepEqual(await browse({ ...filters, resolution }), [], resolution + ' excludes the low-resolution sample');
  for (const feature of movies.videoFeatures.filter(value => value !== 'subtitles'))
    assert.deepEqual(await browse({ ...filters, videoFeatures: ['subtitles', feature] }), [], feature + ' is also required');
  if (sidecarTitle || emby) {
    const formats = {};
    for (const field of ['containers', 'videoCodecs', 'audioCodecs', 'audioLayouts', 'subtitleCodecs', 'videoRanges']) {
      const options = choices[field];
      assert.ok(Array.isArray(options), field);
      if (emby && field === 'audioLayouts') {
        assert.ok(options.some(row => row.value === 'mono'));
        const mono = await browse({ audioLayouts: ['mono'] });
        assert.ok(mono.includes(layoutTitle));
        const aac = await browse({ audioLayouts: ['mono'], audioCodecs: ['aac'], containers: ['mp4'] });
        assert.ok(aac.includes(layoutTitle) && !aac.includes(title));
        continue;
      }
      if (emby && field === 'videoRanges' && !options.length) continue;
      for (const { value } of options) {
        if ((await browse({ [field]: [value] })).includes(title)) {
          formats[field] = [value];
          break;
        }
      }
      assert.ok(formats[field], field + ' matches the scanned sample');
    }
    assert.deepEqual(await browse({ ...filters, ...formats }), [title]);
  } else {
    assert.equal(choices.containers, undefined);
  }
  const next = await source.presentation({ television: true });
  assert.notEqual(model.revision, next.revision);
  await assert.rejects(source.libraryFilters(model.revision, scope), /configuration-changed/);
}
