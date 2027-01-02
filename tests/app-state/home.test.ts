import assert from 'node:assert/strict';
import test from 'node:test';
import { createMediaCollator } from '../../packages/i18n/src/index.ts';
import { appendCards, appendEntries, artwork, cardIcon, cardKey, homeRows, homeSlots, mediaCategories, musicSource, populateRows, type AccountHome, type CatalogView, type HomePage } from '../../packages/app-state/src/home.ts';
import { musicRouteForSource } from '../../packages/app-state/src/music.ts';
import { canPlayVideo, currentVideoSources, videoSelection } from '../../packages/app-state/src/video.ts';
import { mergeCatalogCards, orderCatalogCards } from '../../packages/app-state/src/catalog-merge.ts';
import { checkSuggestionGroups, suggestionChoices } from '../../packages/app-state/src/catalog-suggestions.ts';
import { createFacetCache, mergeLibraryFilters, scopeLibraryFilters, selectLibraryFacet } from '../../packages/app-state/src/catalog-filters.ts';
import type { SourceHomeKind, SourceMediaCard } from '../../packages/plugin-sdk/src/index.ts';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { searchGroupStore, searchSources } from '../../packages/app-state/src/search-scope.ts';
import { catalogControls, catalogEmpty, catalogFilters, catalogIdentifiers, catalogLanding, catalogLyricChoices, catalogMetadataChoices, catalogQueryFilters, catalogResultTab, catalogShape, catalogTarget, catalogVideoChoices, folderAncestors, folderPath, libraryTabs, libraryTargets, searchFeed, searchLayout, searchTypeSelection, singleFolderDestination,
  type CatalogRoute, type LibraryRoute } from '../../packages/app-state/src/catalog.ts';
import { readFile } from 'node:fs/promises';
import { validatePluginManifest } from '../../packages/plugin-sdk/src/index.ts';

test('source marks accept the app symbol and monochrome paths without markup or external references', async () => {
  // The Emby and Jellyfin paths are from Simple Icons (CC0), icons/emby.svg and icons/jellyfin.svg.
  for (const id of ['source-emby', 'source-jellyfin', 'source-mediamanager']) {
    const raw = JSON.parse(await readFile('packages/plugins/' + id + '/manifest.json', 'utf8'));
    const check = validatePluginManifest(raw);
    assert.ok(check.valid && check.manifest.sourceMark);
    for (const sourceMark of ['<svg onload="x"/>', 'M0 0 url(x)', 'M' + '1'.repeat(4096), 42]) {
      assert.equal(validatePluginManifest({ ...raw, sourceMark }).valid, false);
    }
  }
});

test('filter previews and grids share one lookup until the last reader leaves and can reopen before a late reply', async () => {
  const cache = createFacetCache();
  const editor = new AbortController(), grid = new AbortController();
  const signals: AbortSignal[] = [];
  const late = Promise.withResolvers<{}>();
  const load = (signal: AbortSignal) => { signals.push(signal); return late.promise; };
  const preview = assert.rejects(cache('view', editor.signal, load), /closed/);
  const list = assert.rejects(cache('view', grid.signal, load), /moved/);
  editor.abort(Error('closed'));
  await preview;
  assert.equal(signals.length, 1);
  assert.equal(signals[0]?.aborted, false);
  grid.abort(Error('moved'));
  await list;
  assert.ok(signals[0]?.aborted);
  const reopened = new AbortController();
  const facets = { years: [{ value: '2025', label: '2025' }] };
  const fresh = cache('view', reopened.signal, async () => facets);
  late.resolve({});
  assert.equal(await fresh, facets);
  reopened.abort();
  assert.equal(await cache('view', new AbortController().signal, load), facets);
  assert.equal(signals.length, 1);
  const next = new AbortController();
  await assert.rejects(cache('other', next.signal, async () => { throw Error('unavailable'); }), /unavailable/);
  assert.equal(await cache('other', next.signal, async () => facets), facets);
});

test('studios use every matching local company ID and never widen a pinned company page', () => {
  const first = { studios: [{ label: 'A & B', value: '01' }, { label: 'A & B', value: '02' }] };
  const second = { studios: [{ label: 'A & B', value: '47' }, { label: 'C, D', value: '01' }] };
  assert.deepEqual(mergeLibraryFilters([first, second])[0]?.choices.map(row => row.value), ['A & B', 'C, D']);
  const shared = { studios: ['A & B'] };
  assert.deepEqual(scopeLibraryFilters(shared, first), { studios: ['01', '02'] });
  assert.deepEqual(scopeLibraryFilters(shared, second), { studios: ['47'] });
  assert.deepEqual(scopeLibraryFilters({ studios: ['A & B', 'C, D'] }, second), { studios: ['47', '01'] });
  assert.equal(scopeLibraryFilters({ studios: ['C, D'] }, first), undefined);
  assert.deepEqual(mergeLibraryFilters([first], { studioId: '01' }), []);
});

test('disc selection expands individual titles and resolves available formats per source', () => {
  const first = { discFormats: [{ value: 'blue', label: 'Blu-ray' }, { value: 'image', label: 'ISO' }] };
  const second = { discFormats: [{ value: 'optical', label: 'Blu-ray' }] };
  const selection = selectLibraryFacet({ groupCollections: true, favorite: true }, 'discFormats', ['Blu-ray', 'ISO']);
  const menu = catalogMetadataChoices([], (key: string, ..._args: unknown[]) => key);
  assert.equal(selection.groupCollections, undefined);
  assert.equal(menu.canGroup(selection), false);
  assert.equal(menu.canGroup(selectLibraryFacet(selection, 'discFormats', [])), true);
  assert.deepEqual(scopeLibraryFilters(selection, first)?.discFormats, ['blue', 'image']);
  assert.deepEqual(scopeLibraryFilters(selection, second)?.discFormats, ['optical']);
  assert.equal(scopeLibraryFilters(selection, {}), undefined);
  assert.deepEqual(selectLibraryFacet({ groupCollections: true }, 'containers', ['mkv']),
    { groupCollections: true, containers: ['mkv'] });
});

test('merged filter menus resolve each selection into that library alone before crossing the session boundary', () => {
  const first = { genres: [{ value: '01', label: 'History' }, { value: '02', label: 'Travel' }],
    tags: [{ value: 'Summer', label: 'Summer' }], years: [{ value: '2017', label: '2017' }],
    audioLanguages: [{ value: 'fra', label: 'Français' }] };
  const second = { genres: [{ value: 'Travel', label: 'Travel' }], tags: [{ value: '17', label: 'Personal archive' }],
    years: [{ value: '2021', label: '2021' }], audioLanguages: [{ value: 'fra', label: 'French' }] };
  const menus = mergeLibraryFilters([first, second]);
  assert.deepEqual(menus.map(group => [group.name, group.choices.map(row => row.value)]), [
    ['genres', ['History', 'Travel']], ['tags', ['Personal archive', 'Summer']], ['years', ['2021', '2017']], ['audioLanguages', ['fra']],
  ]);
  assert.ok(!mergeLibraryFilters([first], { genreId: '01' }).some(group => group.name === 'genres'));
  const selection = { genres: ['Travel', 'History'], tags: ['Personal archive', 'Summer'], audioLanguages: ['fra'], played: false };
  assert.deepEqual(scopeLibraryFilters(selection, first), { genres: ['01', '02'], tags: ['Summer'], audioLanguages: ['fra'], played: false });
  assert.deepEqual(scopeLibraryFilters(selection, second), { genres: ['Travel'], tags: ['17'], audioLanguages: ['fra'], played: false });
  assert.equal(scopeLibraryFilters({ ...selection, tags: ['Personal archive'] }, first), undefined);
  assert.equal(scopeLibraryFilters(selection, {}), undefined);
  const active = { audioLanguages: ['fra', 'und'] };
  const label = (key: string, ..._args: unknown[]) => key;
  assert.deepEqual(catalogFilters(active, label, undefined, menus),
    [{ key: 'audioLanguages', label: 'catalog:trackLanguages Français, und' }]);
  assert.deepEqual(catalogFilters(active, label, undefined, mergeLibraryFilters([second])),
    [{ key: 'audioLanguages', label: 'catalog:trackLanguages French, und' }]);
});

test('a shared format label resolves to each source value and excludes libraries without that format', () => {
  const first = { videoCodecs: [{ value: 'hevc', label: 'HEVC' }], audioLayouts: [{ value: '6', label: '5.1' }] };
  const second = { videoCodecs: [{ value: 'h265', label: 'HEVC' }, { value: 'av1', label: 'AV1' }] };
  const choices = mergeLibraryFilters([first, second]);
  assert.deepEqual(choices.map(group => [group.name, group.choices.map(row => row.value)]),
    [['audioLayouts', ['5.1']], ['videoCodecs', ['AV1', 'HEVC']]]);
  const selected = { videoCodecs: ['HEVC'] };
  assert.deepEqual(scopeLibraryFilters(selected, first), { videoCodecs: ['hevc'] });
  assert.deepEqual(scopeLibraryFilters(selected, second), { videoCodecs: ['h265'] });
  assert.equal(scopeLibraryFilters({ ...selected, audioLayouts: ['5.1'] }, second), undefined);
  assert.equal(scopeLibraryFilters(selected, {}), undefined);
});

test('switching search scope temporarily falls back to usable media types without forgetting the prior filter', () => {
  const preferred = ['photos', 'videos', 'series', 'episodes', 'seasons'] as const;
  const local = searchTypeSelection(['photos', 'videos'], preferred);
  assert.deepEqual(local.included, ['photos', 'videos']);
  assert.equal(local.filtered, false);
  assert.equal(local.narrowed, false);
  assert.equal(local.apply(local.included), preferred);
  assert.deepEqual(searchTypeSelection(['movies', 'photos', 'videos'], preferred).included, ['movies']);
  assert.deepEqual(searchTypeSelection(['movies', 'series', 'photos', 'videos'], local.apply(['photos'])).included, ['movies', 'photos']);
  const onlyEpisodes = searchTypeSelection(['episodes'], preferred);
  assert.deepEqual(onlyEpisodes.included, ['episodes']);
  assert.deepEqual(onlyEpisodes.excluded, []);
  assert.deepEqual(onlyEpisodes.defaults, ['episodes']);
});

test('overlapping search groups retain independent selections and explicit source overrides', async () => {
  const slots = ['a', 'b', 'c'].map(id => ({ ...account(id).slot, capabilities: ['search'] as const }));
  const store = createScopedStorage(createMemoryBackend(), 'client-search', 'groups');
  const open = () => searchGroupStore(() => store, () => slots);
  const group = { id: 'group-cinema', name: 'Cinema', members: ['b', 'c'] };
  await open().saveSearchGroup(group);
  const all = { id: 'libraries', name: '', members: slots.map(s => s.slotId) };
  const groups = [all, ...await open().searchGroups()];
  assert.deepEqual(groups[1], group);
  assert.deepEqual(searchSources(all.members, groups, ['libraries', group.id], {}), ['a', 'b', 'c']);
  assert.deepEqual(searchSources(all.members, groups, ['libraries'], {}), ['a', 'b', 'c']);
  assert.deepEqual(searchSources(all.members, groups, [group.id], { b: false, a: true }), ['a', 'c']);
  assert.deepEqual(searchSources(['a', 'c'], groups, [group.id], { b: true }), ['c']);
  await assert.rejects(open().saveSearchGroup({ ...group, members: ['removed'] }));
  await assert.rejects(open().saveSearchGroup({ ...group, members: ['workspace:../foreign'] }));
  const mixed = { ...group, members: ['local-files', 'workspace:site-example', 'b', 'b'] };
  await open().saveSearchGroup(mixed);
  const saved = await open().searchGroups();
  assert.deepEqual(saved[0]?.members, mixed.members.slice(0, 3));
  assert.deepEqual(searchSources(['local-files', 'b'], saved, [mixed.id], {}), ['local-files', 'b']);
  await open().removeSearchGroup(group.id);
  assert.deepEqual(await open().searchGroups(), []);
  await store.set(group.id, JSON.stringify({ ...group, members: null }));
  await assert.rejects(open().searchGroups(), /invalid-group/);
});

test('a pasted video link addresses only a selected resolver by public identifier', async () => {
  const document = JSON.parse(await readFile('packages/plugins/source-bilibili-api/manifest.json', 'utf8'));
  const check = validatePluginManifest(document);
  assert.ok(check.valid);
  const plugin = { ...check.manifest, enabled: true };
  const source = account('tv'), library = account('library');
  source.slot = { ...source.slot, pluginId: plugin.id };
  for (const row of [source, library]) row.model.search = { groups: ['videos'], empty: 'recent', shortTermHint: false };
  const home = { accounts: [library, source], views: [] };
  const link = 'https://www.bilibili.com/video/BV1abcd12345/?share=private#time';
  const options = { limit: 48, identifiers: catalogIdentifiers(link, [plugin]) };
  assert.deepEqual(options.identifiers, [{ pluginId: plugin.id, id: 'BV1abcd12345' }]);
  assert.deepEqual(catalogIdentifiers('www.bilibili.com/video/av12?key=private', [plugin]), [{ pluginId: plugin.id, id: 'av12' }]);
  const targets = libraryTargets({ type: 'search' }, home, options);
  assert.deepEqual(targets.map(t => [t.slot.slotId, t.identifier]), [['tv', 'BV1abcd12345']]);
  assert.deepEqual(libraryTargets({ type: 'search' }, home, { ...options, sourceIds: ['library'] }), []);
  assert.deepEqual(libraryTargets({ type: 'search' }, home, { limit: 48, text: link }), []);
  assert.deepEqual(catalogIdentifiers(link, [{ ...plugin, enabled: false }]), []);
  assert.deepEqual(catalogIdentifiers('av123', [plugin]), [{ pluginId: plugin.id, id: 'av123' }]);
  for (const text of ['https://b23.tv/abc', 'https://www.bilibili.com/bangumi/play/ep123', 'https://video.test/path',
    'demo.test/film?key=signed', 'Shared //stream.test/abc', '10.0.0.1:8096/Videos/id', 'localhost:8000',
    '[::1]/private', 'private.test?key=value', 'user:pass@server.test/video', 'magnet:?xt=private']) {
    const identifiers = catalogIdentifiers(text, [plugin]);
    assert.deepEqual(identifiers, []);
    assert.deepEqual(libraryTargets({ type: 'search' }, home, { limit: 48, identifiers }), []);
    assert.deepEqual(libraryTargets({ type: 'search' }, home, { limit: 48, text }), []);
  }
  for (const title of ['nature', 'Archive.2025.mkv', 'Film: A sequel', 'AC/DC', '2001: A Space Odyssey']) {
    assert.equal(catalogIdentifiers(title, [plugin]), undefined);
  }
  assert.equal(libraryTargets({ type: 'search' }, home, { limit: 48, text: 'nature' }).length, 2);
});

function account(id: string, ...kinds: SourceHomeKind[]): AccountHome {
  return {
    slot: { slotId: id, serverId: id, userId: 'u', serverName: id, pluginId: 'test', deviceId: 'd', enabled: true,
      playable: true, isApiKeyAdmin: false, capabilities: [] },
    model: { administrator: false, revision: '1',
      settings: { skipBackSeconds: 10, skipForwardSeconds: 30, autoplayNext: true, hidePlayedInLatest: false },
      library: { views: [], spoilerPolicy: 'none', inlineSpecials: false, autoJumpSingleFolder: false,
        seriesDisplay: 'seasons', hideMissingEpisodes: true },
      home: { format: 'dynamic', allDisabled: !kinds.length,
        sections: kinds.map((kind, i) => ({ id: String(i), originId: String(i), kind, viewType: i ? 'tiles' : 'spotlight',
          imagePreference: 'auto', direction: 'auto' })) },
    },
  };
}

function card(id: string, versionId = '', activityAt?: string): SourceMediaCard {
  return { kind: 'episode', id, versionId, title: id, playable: true, duration: 123, position: 11, overview: '', activityAt };
}

test('catalog controls and empty messages reflect the entries users can browse', () => {
  for (const tab of ['studios', 'genres', 'persons', 'tags', 'authors', 'artists', 'album-artists'] as const) {
    assert.deepEqual(catalogControls(tab).sorts, ['title', 'random']);
    assert.equal(catalogControls(tab).canFilter, false);
  }
  assert.ok(catalogControls('movies').sorts?.some(sort => sort === 'duration'));
  assert.equal(catalogControls('series').canFilter, true);
  for (const tab of ['photos', 'photo-albums', 'collections', 'playlists', 'trailers'] as const) {
    const controls = catalogControls(tab);
    assert.ok(controls.canFilter);
    assert.equal(controls.film, tab === 'trailers');
    assert.equal(controls.playbackFilter, tab !== 'photos' && tab !== 'photo-albums');
  }
  assert.equal(catalogControls('upcoming').sorts, undefined);
  assert.equal(catalogEmpty('upcoming').title, 'library:noNextUp');
  assert.equal(catalogEmpty('playlists').title, 'catalog:playlistNone');
  assert.deepEqual(catalogEmpty('audiobooks'), { icon: 'book-open', title: 'library:noAudiobooks' });
  assert.equal(catalogEmpty('artists').title, 'library:noArtists');
  assert.equal(catalogEmpty('albums').title, 'library:noAlbums');
  assert.equal(catalogEmpty('songs').title, 'library:noTracks');
  assert.deepEqual(catalogEmpty('favorites'), { icon: 'heart', title: 'catalog:favoritesNone' });
  assert.equal(catalogEmpty('favorites', true).title, 'home:noResults');
  assert.equal(catalogEmpty('movies', true).title, 'home:noResults');
});

test('catalog artwork follows the tab while missing images retain the item identity', () => {
  const item = { ...card('art'), posterUrl: 'primary', thumbUrl: 'thumb' };
  assert.equal(artwork(item, catalogShape('persons')), 'primary');
  assert.equal(artwork(item, catalogShape('episodes')), 'thumb');
  assert.equal(catalogShape('genres'), 'square');
  assert.equal(catalogShape('studios'), 'list');
  assert.equal(catalogShape('folders'), 'list');
  assert.equal(catalogShape('movies', 'banner'), 'banner');
  assert.equal(cardIcon.person, 'user');
  assert.equal(cardIcon.folder, 'folder');
  assert.equal(cardIcon.series, 'tv');
});

test('a recommended title cannot replace or acquire a different account’s recent search', () => {
  const item = (id: string) => ({ slot: account(id).slot, card: { ...card(id), kind: 'movie' as const, providerIds: { tmdb: '81' } } });
  const cards = ['recommendations', 'family', 'personal'].map(item);
  const history = new Set(['personal', 'family']);
  const first = searchFeed(cards, history);
  assert.equal(first.both, true);
  assert.equal(first.selected, 'recent');
  const [merged] = mergeCatalogCards(first.cards, cards.map(entry => entry.slot.slotId));
  assert.deepEqual(merged?.merged?.playableSources.map(row => row.slotId), ['family', 'personal']);
  assert.deepEqual(searchFeed(cards, history, 'suggestions').cards, [cards[0]]);
  const after = searchFeed(cards.slice(0, 1), history, 'recent');
  assert.deepEqual(after, { selected: 'suggestions', both: false, cards: [cards[0]] });
  assert.equal(searchFeed(cards.slice(1), history, 'suggestions').selected, 'recent');
});

test('resolution and required feature choices follow all active video sources', () => {
  const view: CatalogView['view'] = { id: 'cinema', name: 'Movies', kind: 'movies',
    defaultLandingTab: 'movies', tabs: ['movies'], defaultSort: 'title', defaultViewShape: 'poster',
    collectionGrouping: 'none', excludeFromHome: false, resolutions: ['sd', 'hd', '4k'], videoFeatures: ['trailers', 'extras'] };
  const t = (key: string, ..._args: unknown[]) => key;
  const menu = catalogVideoChoices([{ view }, { view: { ...view, resolutions: ['hd', '1080p', '4k'], videoFeatures: ['extras'] } }], t);
  assert.deepEqual(menu.resolutions.map(row => row.value), ['any', 'hd', '4k']);
  assert.equal(menu.resolution('any'), undefined);
  assert.equal(menu.resolution('1080p'), undefined);
  assert.deepEqual(menu.selected(['trailers', 'extras']), ['extras']);
  assert.equal(menu.selected([]), undefined);
  assert.deepEqual(catalogFilters({ resolution: menu.resolution('4k'), videoFeatures: menu.selected(['extras']) }, t),
    [{ key: 'resolution', label: 'catalog:ultra' }, { key: 'videoFeatures', label: 'catalog:featureList catalog:featureExtras' }]);
  assert.deepEqual(catalogVideoChoices([{ view }, {}], t).features, []);
});

test('merged libraries show only collection modes honored by every target', () => {
  const choices = (...modes: CatalogView['view']['collectionGrouping'][]) => catalogMetadataChoices(
    modes.map(collectionGrouping => ({ tab: 'movies', view: { id: 'cinema', name: 'Movies', kind: 'movies',
      defaultLandingTab: 'movies', tabs: ['movies'], defaultSort: 'title', defaultViewShape: 'poster',
      collectionGrouping, excludeFromHome: false } })), (key: string, ..._args: unknown[]) => key).grouping.map(choice => choice.value);
  assert.deepEqual(choices('optional'), ['auto', 'on', 'off']);
  assert.deepEqual(choices('ungroup'), ['auto', 'off']);
  assert.deepEqual(choices('optional', 'ungroup'), ['auto', 'off']);
  assert.deepEqual(choices('ungroup', 'server'), []);
  assert.deepEqual(choices('optional', 'none'), []);
  assert.deepEqual(choices(), []);
});

test('metadata conditions use only shared fields, move conflicting choices and reset at episode scope', () => {
  const fields = [{ value: 'overview', label: 'Plot' }, { value: 'external', label: 'External ID' }];
  const view: CatalogView['view'] = { id: 'cinema', name: 'Drama', kind: 'series',
    defaultLandingTab: 'series', tabs: ['series', 'episodes'], defaultSort: 'title', defaultViewShape: 'poster',
    collectionGrouping: 'none', excludeFromHome: false, metadataFilters: { series: { fields, lock: true } } };
  const targets = [{ view, tab: 'series' as const }];
  const t = (key: string, ..._args: unknown[]) => key;
  const other = { view: { ...view, metadataFilters: { series: { fields: fields.slice(1) } } }, tab: 'series' as const };
  const shared = catalogMetadataChoices([...targets, other], t);
  assert.deepEqual(shared.fields, fields.slice(1));
  assert.deepEqual(shared.locks, []);
  assert.deepEqual(catalogMetadataChoices([...targets, { tab: 'series' }], t).conditions, []);
  const menu = catalogMetadataChoices(targets, t);
  const present = menu.change({ favorite: true, groupCollections: true }, 'hasMetadata', ['external', 'overview']);
  const missing = menu.change(present, 'missingMetadata', ['overview']);
  const unlocked = menu.lock(missing, 'unlocked');
  assert.equal(unlocked.metadataLocked, false);
  assert.equal(menu.canGroup(unlocked), false);
  assert.equal(unlocked.groupCollections, undefined);
  assert.deepEqual(unlocked.hasMetadata, ['external']);
  assert.deepEqual(unlocked.missingMetadata, ['overview']);
  assert.deepEqual(catalogFilters(unlocked, t, undefined, [], targets).map(row => row.label),
    ['catalog:favorites', 'catalog:metadataLock · catalog:unlocked', 'catalog:hasMetadata · External ID', 'catalog:missingMetadata · Plot']);
  assert.equal(menu.lock(unlocked, 'any').metadataLocked, undefined);
  const episodes = catalogVideoChoices(targets, t).filterLevel(unlocked, 'episodes');
  assert.deepEqual(catalogFilters(episodes, t).map(row => row.key), ['favorite', 'allEpisodes']);
});

test('series filters switch the request type without a duplicate episode tab and respect mixed sources', () => {
  const view: CatalogView['view'] = { id: 'drama', name: 'Drama', kind: 'series',
    defaultLandingTab: 'episodes', tabs: ['series', 'episodes'], defaultSort: 'title', defaultViewShape: 'poster',
    collectionGrouping: 'none', excludeFromHome: false, seriesStatuses: ['continuing', 'ended', 'unreleased'],
    multipleSeriesStatuses: true, episodeFilters: ['specials', 'missing', 'unaired'] };
  const owner = account('viewer', 'latest');
  const home = { accounts: [owner], views: [{ ...owner, view }] };
  const t = (key: string, ..._args: unknown[]) => key;
  const route = { type: 'category', kind: 'series' } as const;
  const options = { limit: 48, tab: catalogLanding(route, home.views) };
  const targets = libraryTargets(route, home, options);
  assert.deepEqual(targets.map(target => target.tab), ['series']);
  const menu = catalogVideoChoices(targets, t);
  assert.equal(menu.multipleStatuses, true);
  const ended = menu.filterStatuses({ favorite: true }, ['ended']);
  const filters = menu.filterEpisodes(ended, ['specials', 'missing']);
  assert.equal(filters.seriesStatuses, undefined);
  assert.deepEqual(catalogFilters(filters, t).map(chip => chip.key), ['favorite', 'episodeFilters']);
  const matched = libraryTargets(route, home, { ...options, filters });
  assert.deepEqual(matched.map(target => target.tab), ['episodes']);
  const active = catalogVideoChoices(matched, t);
  assert.deepEqual(active.filterStatuses(filters, ['ended']), ended);
  assert.equal(libraryTargets(route, home, { ...options, filters: active.filterEpisodes(filters, []) })[0]!.tab, 'series');
  const both = catalogVideoChoices([...targets, { tab: 'series', view: { ...view, seriesStatuses: ['continuing', 'ended'],
    multipleSeriesStatuses: false, episodeFilters: undefined } }], t);
  assert.deepEqual(both.levels.map(row => row.value), ['series', 'episodes']);
  const all = both.filterLevel({ ...ended, years: ['1997'], tags: ['Show only'], duplicates: true }, 'episodes');
  assert.equal(catalogResultTab(options.tab, all), 'episodes');
  assert.deepEqual(catalogQueryFilters(all), { favorite: true });
  assert.deepEqual(catalogFilters(all, t).map(chip => chip.key), ['favorite', 'allEpisodes']);
  assert.equal(libraryTargets(route, home, { ...options, filters: all })[0]!.tab, 'episodes');
  const focused = menu.filterEpisodes({ ...all, resolution: 'hd', years: ['2026'] }, ['specials']);
  assert.deepEqual(focused, { favorite: true, resolution: 'hd', years: ['2026'], episodeFilters: ['specials'] });
  assert.deepEqual(menu.filterLevel(focused, 'series'), { favorite: true });
  assert.deepEqual(menu.filterStatuses(focused, ['ended']), ended);
  const showsOnly = { ...view, tabs: ['series'] as const };
  assert.deepEqual(catalogVideoChoices([...targets, { tab: 'series', view: showsOnly }], t).levels, []);
  const standalone = catalogVideoChoices(matched, t, 'episodes');
  assert.deepEqual(standalone.statuses, []);
  assert.deepEqual(standalone.levels, []);
  assert.deepEqual(standalone.filterEpisodes({ ...focused }, []).years, ['2026']);
  assert.deepEqual(libraryTabs([{ ...owner, view: { ...view, tabs: ['episodes', 'favorites'] } }]), ['episodes', 'favorites']);
  assert.equal(both.multipleStatuses, false);
  assert.deepEqual(both.singleStatus.map(row => row.value), ['any', 'continuing', 'ended']);
  assert.deepEqual(both.episodes, []);
  assert.deepEqual(catalogVideoChoices([{ view, tab: 'favorites' }], t).statuses, []);
});

test('lyric filters are restricted to supported song lists and retain an explicit negative selection', () => {
  const view: CatalogView['view'] = { id: 'music', name: 'Records', kind: 'music', defaultLandingTab: 'songs',
    tabs: ['songs', 'albums'], defaultSort: 'title', defaultViewShape: 'square', collectionGrouping: 'none',
    excludeFromHome: false, canFilterLyrics: true };
  const t = (key: string, ..._args: unknown[]) => key;
  const target = { tab: 'songs' as const, view };
  assert.deepEqual(catalogLyricChoices([target], t)?.map(row => row.present), [undefined, true, false]);
  assert.equal(catalogLyricChoices([target, { tab: 'songs' }], t), undefined);
  assert.equal(catalogLyricChoices([{ ...target, tab: 'albums' }], t), undefined);
  assert.deepEqual(catalogFilters({ lyrics: false }, t), [{ key: 'lyrics', label: 'catalog:withoutLyrics' }]);
});

test('a change of catalog visibility replaces search and library cursors even when the plugin reuses a revision', () => {
  const source = account('viewer', 'latest');
  source.model.search = { empty: 'recent', groups: ['movies'], shortTermHint: false };
  const view: CatalogView = { ...source, view: { id: 'cinema', name: 'Movies', kind: 'movies',
    defaultLandingTab: 'movies', tabs: ['movies'], defaultSort: 'title', defaultViewShape: 'poster',
    collectionGrouping: 'none', excludeFromHome: false } };
  const home = { accounts: [source], views: [view] };
  function identities() {
    return [
      homeRows([source], source, false)[0]!.sources[0]!.key,
      libraryTargets({ type: 'search' }, home, { text: 'North', limit: 48 })[0]!.id,
      libraryTargets({ type: 'library', viewId: 'cinema', slotId: 'viewer' }, home, { limit: 48 })[0]!.id,
    ];
  }
  source.model.catalogScope = 'all';
  const previous = identities();
  source.model.catalogScope = 'family';
  identities().forEach((value, i) => assert.notEqual(value, previous[i]));
});

test('search shares library shapes without forcing a mixed page into a list', () => {
  const { slot } = account('one');
  const entry = (kind: SourceMediaCard['kind']) => ({ slot, card: { ...card(kind), kind } });
  assert.equal(searchLayout([], 'studios').shape, catalogShape('studios'));
  assert.equal(searchLayout([entry('studio')]).shape, 'list');
  assert.equal(searchLayout([], 'persons').shape, catalogShape('persons'));
  assert.equal(searchLayout([entry('person')]).shape, 'square');
  assert.equal(searchLayout([], 'episodes').shape, catalogShape('episodes'));
  assert.equal(searchLayout([entry('folder')]).shape, 'list');
  assert.deepEqual(searchLayout([entry('folder'), entry('movie')]), { shape: 'poster', mixed: [] });
  assert.deepEqual(searchLayout([entry('folder'), entry('movie'), entry('person')]).mixed, ['poster', 'poster', 'square']);
  assert.deepEqual(searchLayout([entry('studio'), entry('movie'), entry('person')]).mixed, ['square', 'poster', 'square']);
});

test('recommendation coverage is scoped to the current account and each group resolves only its own editions', async () => {
  const accounts = [account('one'), account('two'), account('three')];
  const views: CatalogView[] = accounts.flatMap(item => ['local', 'extra'].map((id): CatalogView => ({
    ...item, view: { id, name: id, kind: 'movies', tabs: ['movies', 'suggestions'], defaultLandingTab: 'movies',
      defaultSort: 'title', defaultViewShape: 'poster', collectionGrouping: 'none', excludeFromHome: false,
      suggestionScope: item === accounts[2] ? 'library' : 'account' },
  })));
  const route = { type: 'category', kind: 'movies' } as const;
  const options = { limit: 48, tab: 'suggestions' as const };
  const targets = libraryTargets(route, { accounts, views }, options);
  assert.deepEqual(targets.map(({ slot, view }) => [slot.slotId, view?.id]),
    [['one', 'local'], ['two', 'local'], ['three', 'local'], ['three', 'extra']]);
  assert.equal(libraryTargets(route, { accounts, views }, { limit: 48, tab: 'movies' }).length, 6);
  const mixed = views.map(row => ({ ...row, view: { ...row.view, suggestionScope: 'mixed' as const } }));
  const split = libraryTargets(route, { accounts, views: mixed }, options);
  assert.equal(new Set(split.map(target => target.id)).size, 9);
  for (const account of accounts) {
    const requests = split.filter(target => target.slot.slotId === account.slot.slotId);
    assert.deepEqual(requests.map(target => [target.view?.id, target.suggestionScope]),
      [['local', 'library'], ['local', 'account'], ['extra', 'library']]);
  }
  const entries = [card('film', 'one'), card('film', 'two')];
  const items = [{ id: 'film', versionId: 'two' }, { id: 'film', versionId: 'one' }];
  const group = { id: 'same', label: 'Selected by viewer', items };
  const page = { entries, start: 0, next: null, suggestionGroups: [group] };
  checkSuggestionGroups(page);
  const { acceptPage, refreshVisiblePages } = await import('../../packages/app-state/src/catalog.ts');
  const { cardVersionKey } = await import('../../packages/app-state/src/home.ts');
  const refreshed = await refreshVisiblePages(async () => page, cardVersionKey, 1, () => false);
  const cursor = acceptPage(undefined, refreshed, 0, false);
  assert.deepEqual(cursor.suggestionGroups, page.suggestionGroups);
  const choices = targets.map(target => suggestionChoices(target.id, cursor,
    entries.map(card => ({ card, slot: target.slot })), target.slot.serverName)[0]!);
  assert.equal(new Set(choices.map(choice => choice.value)).size, targets.length);
  assert.deepEqual(choices[1]!.entries.map(({ slot, card }) => [slot.slotId, card.versionId]), [['two', 'two'], ['two', 'one']]);
  assert.equal(choices[1]!.label, 'Selected by viewer · two');
  for (const changes of [{ start: 1 }, { next: 2 }, { entries: entries.concat(entries) }, { suggestionGroups: [group, group] },
    ...[[], [{ id: 'foreign' }], [{ id: 'film' }], [{ id: 'film', versionId: 'three' }], items.concat(items)]
      .map(items => ({ suggestionGroups: [{ ...group, items }] }))]) {
    assert.throws(() => checkSuggestionGroups({ ...page, ...changes }), /response/);
  }
});

test('my media uses authorized home tiles and can narrow a category to an account or library', () => {
  const accounts = [account('one'), account('two')];
  const view = (id: string, index: number, kind: 'movies' | 'books' = 'movies'): CatalogView => ({
    ...accounts[index]!, view: { id, name: id, kind, tabs: [kind, 'folders'], defaultLandingTab: kind,
      defaultSort: 'title', defaultViewShape: 'poster', collectionGrouping: 'none', excludeFromHome: false },
  });
  const views = [view('same', 0), view('same', 1), view('foreign', 1), view('hidden', 0, 'books')];
  const categories = mediaCategories(views.slice(0, 3).map(({ slot, view }) =>
    ({ slot, card: { ...card(view.id), kind: 'library' } })), views);
  assert.deepEqual([...categories.keys()], ['movies']);
  assert.equal(categories.get('movies')?.length, 3);
  const route = { type: 'category', kind: 'movies', slotId: 'two' } as const;
  assert.equal(libraryTargets(route, { accounts, views }, { limit: 48 }).length, 2);
  assert.deepEqual(libraryTargets({ ...route, viewId: 'same' }, { accounts, views }, { limit: 48 })
    .map(row => [row.slot.slotId, row.view?.id]), [['two', 'same']]);
  const folder = catalogTarget({ slot: accounts[1]!.slot, viewId: 'foreign', card: { ...card('child'), kind: 'folder' } }, views, route);
  assert.ok(folder?.type === 'library' && folder.viewId === 'foreign');
  for (const kind of ['person', 'studio'] as const) {
    const credit = { slot: accounts[1]!.slot, viewId: 'foreign', card: { ...card('credit'), kind } };
    assert.equal(catalogTarget(credit, views, { type: 'search' }), undefined);
    const target = catalogTarget(credit, views, route);
    assert.ok(target?.type === 'library' && target.viewId === 'foreign' && target.slotId === 'two');
    assert.deepEqual(target.filters, { [kind + 'Id']: 'credit' });
  }
});

test('single-folder navigation skips back entries and preserves explicit breadcrumb choices', () => {
  const source: CatalogView = { ...account('one'), view: { id: 'view', name: 'Archive', kind: 'folders',
    tabs: ['folders'], defaultLandingTab: 'folders', defaultSort: 'title', defaultViewShape: 'landscape',
    collectionGrouping: 'none', excludeFromHome: false } };
  const root: LibraryRoute = { type: 'library', viewId: 'view', slotId: 'one' };
  const path: CatalogRoute[] = [{ type: 'search' }, root];
  const cursor = (id: string) => ({ entries: [{ ...card(id), kind: 'folder' as const }], next: null, total: 1 });
  const options = { tab: 'folders' as const, limit: 48 };
  const page = cursor('A');
  assert.equal(singleFolderDestination(root, source, page, options), undefined);
  source.model.library.autoJumpSingleFolder = true;
  for (const change of [{ total: 2 }, { total: undefined }, { next: 1 }, { start: 5 }, { loading: true },
    { failed: 'offline' }, { entries: [{ ...card('A'), kind: 'photo-album' as const }] }]) {
    assert.equal(singleFolderDestination(root, source, { ...page, ...change }, options), undefined);
  }
  for (const change of [{ letter: 'A' }, { filters: { played: false } }, { tab: 'movies' as const }]) {
    assert.equal(singleFolderDestination(root, source, page, { ...options, ...change }), undefined);
  }
  assert.equal(singleFolderDestination({ ...root, slotId: 'two' }, source, page, options), undefined);
  const first = singleFolderDestination(root, source, page, options);
  assert.ok(first);
  const second = singleFolderDestination(first, source, cursor('B'), options);
  assert.ok(second);
  for (const id of ['view', 'A', 'B']) assert.equal(singleFolderDestination(second, source, cursor(id), options), undefined);
  const skipped = folderPath(folderPath(path, first), second);
  assert.deepEqual(skipped, [path[0], second]);
  const child = catalogTarget({ card: cursor('C').entries[0]!, slot: source.slot }, [source], second);
  assert.ok(child?.type === 'library');
  const parents = folderAncestors(child, source.view);
  assert.deepEqual(parents.map(parent => parent.title), ['Archive', 'A', 'B']);
  const restored = folderPath([...skipped, child], parents[1]!);
  assert.deepEqual(restored, [path[0], parents[1]]);
  assert.equal(singleFolderDestination(parents[1]!, source, cursor('B'), options), undefined);
  assert.deepEqual(folderPath(['libraries', root, first, second, child], parents[2]!), ['libraries', root, first, parents[2]]);
  assert.deepEqual(folderPath(restored, parents[0]!), [path[0], parents[0]]);
});

test('the selected scope never borrows a different identity when offline', () => {
  const { slot } = account('a');
  const scope = { slots: [slot, account('b').slot, { ...slot, slotId: 'admin', isApiKeyAdmin: true },
    { ...slot, slotId: 'discovery', playable: false }], merged: false, activeSlotId: 'a', unavailable: ['a'] };
  assert.deepEqual(homeSlots(scope), [slot]);
  assert.deepEqual(homeSlots({ ...scope, activeSlotId: 'missing' }), []);
  assert.deepEqual(homeSlots({ ...scope, merged: true }).map(s => s.slotId), ['a', 'b']);
});

test('aggregate home preserves template order, section multiplicity and source-local lists', () => {
  const a = account('a', 'resume-audio', 'resume-video', 'playlist', 'resume-video');
  const b = account('b', 'playlist', 'resume-video', 'next-up', 'resume-video');
  const rows = homeRows([a, b], b, true);
  assert.deepEqual(rows.map(row => row.section.kind), ['playlist', 'resume-video', 'next-up', 'resume-video']);
  assert.deepEqual(rows.map(row => row.sources.map(source => source.slot.slotId + source.section.id)),
    [['b0'], ['a1', 'b1'], ['b2'], ['a3', 'b3']]);
  assert.equal(rows[0]?.section.viewType, 'landscape-cards');
  assert.equal(homeRows([b], b, false)[0]?.section.viewType, 'spotlight');
  assert.deepEqual(homeRows([a], account('empty'), true), []);
});

test('series use posters and a shared order for each library, independent of the combined category', () => {
  const a = account('a', 'latest', 'latest'), b = account('b', 'latest');
  for (const owner of [a, b]) {
    owner.model.library.views = owner.model.home.sections.map(section => {
      section.libraryName = section.libraryId = section.id;
      section.releaseCategory = 'series';
      return { id: section.id, kind: 'series', name: section.id, tabs: ['series', 'favorites', 'episodes'],
        defaultLandingTab: 'episodes', defaultSort: 'title', defaultViewShape: 'poster', collectionGrouping: 'none', excludeFromHome: false };
    });
  }
  const rows = homeRows([a, b], b, true);
  assert.deepEqual(rows.map(row => row.section.kind), ['latest']);
  assert.equal(rows[0]!.section.libraryName, undefined);
  assert.equal(rows[0]!.section.viewType, 'poster-cards');
  const releases = rows[0]!.sources;
  assert.deepEqual(releases.map(row => [row.slot.slotId, row.order]), [['a', 'release'], ['a', 'release'], ['b', 'release']]);
  const added = homeRows([a, b], b, true, { movies: 'release', series: 'date-added' });
  assert.equal(added[0]!.section.kind, 'latest');
  assert.notEqual(releases[0]!.key, added[0]!.sources[0]!.key);
  const pages = new Map<string, HomePage>();
  const shows = [
    { ...card('old'), premiereDate: '2002-05-01', dateAdded: '2025-03-10' },
    { ...card('unknown'), dateAdded: '2024-12-10' },
    { ...card('new'), premiereDate: '2025-02-01', dateAdded: '2025-02-10' },
  ];
  for (const source of [releases, added[0]!.sources]) source.forEach((row, i) => pages.set(row.key, { entries: [shows[i]!], next: null }));
  const entries = populateRows(rows, pages, true)[0]!.entries;
  assert.deepEqual(entries.map(row => row.card.id), ['new', 'old', 'unknown']);
  assert.deepEqual(orderCatalogCards(entries, 'release', false).map(row => row.card.id), ['old', 'new', 'unknown']);
  assert.deepEqual(populateRows(added, pages, true)[0]!.entries.map(row => row.card.id), ['old', 'new', 'unknown']);
  assert.equal(homeRows([a], a, false).length, 2);
  a.model.libraryOrders = { 'view:0': { sort: 'title', descending: false }, 'category:series': { sort: 'rating', descending: true } };
  const single = homeRows([a], a, false);
  assert.deepEqual(single.flatMap(row => row.sources.map(item => [item.order, item.descending])), [['title', false], ['release', true]]);
  const grouped = homeRows([a, b], b, true);
  assert.ok(grouped[0]!.sources.every(item => item.order === 'rating' && item.descending));
  assert.equal(homeRows([b], b, false)[0]!.sources[0]!.order, 'release');
  a.model.libraryOrders['view:0']!.descending = true;
  assert.notEqual(homeRows([a], a, false)[0]!.sources[0]!.key, single[0]!.sources[0]!.key);
  const views = [a, b].map(owner => ({ ...owner, view: owner.model.library.views[0]! }));
  const route = { type: 'category', kind: 'series' } as const;
  assert.deepEqual(libraryTabs(views), ['series', 'favorites']);
  assert.equal(catalogLanding(route, views), 'series');
  assert.equal(catalogLanding({ type: 'library', viewId: '0', slotId: 'a', tab: 'episodes' }, views), 'series');
  views[0]!.view = { ...views[0]!.view, landingConfigured: true, defaultLandingTab: 'series' };
  assert.equal(catalogLanding(route, views), 'series');
  assert.equal(catalogLanding({ type: 'library', viewId: '0', slotId: 'a', tab: 'favorites' }, views), 'favorites');
});

test('release rows use aired dates from loaded series copies without changing the owner or sorting movies by episode', () => {
  const a = account('a', 'episode-releases'), b = account('b', 'episode-releases');
  const show = { ...card('series'), kind: 'series' as const, premiereDate: '2002-05-01', providerIds: { tmdb: '45' } };
  const entries = mergeCatalogCards([
    { slot: a.slot, card: show },
    { slot: b.slot, card: { ...show, id: 'alternate', latestEpisodeAiredAt: '2023-02-01' } },
    { slot: a.slot, card: { ...card('feature'), kind: 'movie', year: 2020, latestEpisodeAiredAt: '2024-01-01' } },
    { slot: a.slot, card: { ...show, id: 'scheduled', providerIds: {}, premiereDate: '2010-01-01', latestEpisodeAiredAt: '2099-01-01' } },
    { slot: a.slot, card: { ...card('unknown'), kind: 'series' } },
  ], ['a', 'b']);
  assert.deepEqual(orderCatalogCards(entries, 'release', true).map(row => row.card.id), ['series', 'feature', 'scheduled', 'unknown']);
  assert.deepEqual(orderCatalogCards(entries, 'release').map(row => row.card.id), ['scheduled', 'feature', 'series', 'unknown']);
  assert.equal(entries[0]?.merged?.targetSlotId, 'a');
  assert.equal(entries[0]?.card.premiereDate, '2002-05-01');
});

test('multi-account catalog and release rows select a real priority owner without joining activity or distinct cuts', () => {
  const a = account('a', 'movie-releases', 'resume-video'), b = account('b', 'movie-releases', 'resume-video');
  const film = (id: string, version: string): SourceMediaCard => ({
    ...card(id, version), kind: 'movie', title: 'Film ' + id, providerIds: { tmdb: '45', imdb: 'tt102' },
  });
  a.model.catalogScope = 'scope-a';
  b.model.catalogScope = 'scope-b';
  const first = { slot: a.slot, catalogScope: 'scope-a', card: film('original', 'long') };
  const second = { slot: b.slot, catalogScope: 'scope-b', card: { ...film('local', 'short'), communityRating: 9.8 } };
  const conflict = { slot: b.slot, card: { ...film('another', ''), providerIds: { tmdb: '45', imdb: 'tt103' } } };
  const show = (owner: typeof first, order: SourceMediaCard['episodeOrder']) => ({ slot: owner.slot, catalogScope: owner.catalogScope,
    card: { ...owner.card, kind: 'series' as const, playable: false, episodeOrder: order } });
  const entries = mergeCatalogCards([second, first, conflict, show(first, { kind: 'aired' }), show(second, { kind: 'dvd' })], ['a', 'b']);
  assert.deepEqual(entries.map(row => [row.card.kind, row.card.title]), [
    ['movie', 'Film original'], ['movie', 'Film another'], ['series', 'Film original'],
  ]);
  assert.equal(entries[0]?.card.versionId, 'long');
  assert.equal(videoSelection(entries[0]?.merged)?.catalogScope, 'scope-a');
  assert.equal(videoSelection(entries[2]?.merged, 'b', 'local')?.catalogScope, 'scope-b');
  assert.equal(entries[0]?.card.communityRating, 9.8);
  assert.equal(entries[2]?.card.communityRating, 9.8);
  assert.deepEqual(entries[0]?.merged?.playableSources.map(row => [row.slotId, row.itemId]), [['a', 'original'], ['b', 'local']]);
  assert.deepEqual(mergeCatalogCards([first, second], ['a', 'b'], { duplicates: true }), [first, second]);
  assert.equal(mergeCatalogCards([first, second], ['a', 'b'], { duplicates: false }).length, 1);
  assert.deepEqual(entries[2]?.merged?.playableSources.map(row => row.episodeOrder?.kind), ['aired', 'dvd']);
  assert.equal(mergeCatalogCards([first, second, { slot: b.slot, card: film('local', 'other') }], ['a', 'b']).length, 3);
  const rows = homeRows([b, a], a, true);
  const pages = new Map<string, HomePage>();
  for (const row of rows) for (const source of row.sources)
    pages.set(source.key, { entries: [source.slot === a.slot ? first.card : second.card], next: null });
  const result = populateRows(rows, pages, true);
  assert.deepEqual(result.map(row => row.entries.map(entry => entry.slot.slotId)), [['b'], ['b', 'a']]);
  assert.equal(result[0]!.entries[0]!.merged?.targetItemId, 'local');
  assert.equal(videoSelection(result[0]!.entries[0]!.merged)?.catalogScope, 'scope-b');
  assert.equal(result[1]!.entries[1]!.merged, undefined);
});

test('a restricted video account supplies artwork but never determines the edition or playback progress', () => {
  const a = account('a').slot, b = account('b').slot;
  for (const kind of ['movie', 'series'] as const) {
    const first = { slot: { ...a, playbackAllowed: false }, card: { ...card('original', 'long'), kind,
      playable: false, providerIds: { tmdb: '45' }, posterUrl: 'https://a.test/p.jpg', titleLanguage: 'fr' } };
    const second = { slot: b, card: { ...card('local', 'short'), kind, playable: kind === 'movie',
      position: 99, providerIds: { tmdb: '45' } } };
    const entries = mergeCatalogCards([first, second], ['a', 'b']);
    assert.equal(entries.length, 1);
    const selected = entries[0]!;
    assert.equal(selected.slot.slotId, 'b');
    assert.equal(selected.card.title, 'original');
    assert.equal(selected.card.titleLanguage, 'fr');
    assert.equal(selected.card.posterUrl, first.card.posterUrl);
    assert.equal(selected.card.id, 'local');
    assert.equal(selected.card.versionId, 'short');
    assert.equal(selected.card.position, 99);
    assert.deepEqual(selected.merged?.playableSources.map(row => row.slotId), ['b']);
    assert.equal(canPlayVideo([first.slot, b], 'a'), false);
    assert.equal(canPlayVideo([first.slot, b], 'b'), true);
    assert.equal(canPlayVideo([b], 'a'), false);
    assert.deepEqual(currentVideoSources(selected.merged!, [first.slot, b]).map(row => row.slotId), ['b']);
    assert.deepEqual(currentVideoSources(selected.merged!, [a, b]).map(row => row.slotId), ['a', 'b']);
    const both = mergeCatalogCards([first, { slot: { ...b, playbackAllowed: false },
      card: { ...second.card, playable: false } }], ['a', 'b']);
    assert.equal(both.length, 1);
    assert.equal(both[0]?.merged?.playable, false);
    assert.equal(both[0]?.merged?.metadataOnlyFallback, false);
    assert.deepEqual(both[0]?.merged?.playableSources, []);
    assert.equal(both[0]?.card.playable, false);
    assert.equal(both[0]?.card.id, 'original');
    assert.equal(mergeCatalogCards([{ ...first, card: { ...first.card, missing: true } }, second], ['a', 'b']).length, 2);
  }
});

test('MusicBrainz cards honor source priority without merging entities, queues, ambiguous releases or activity', () => {
  const music = (id: string): AccountHome => {
    const source = account(id, 'latest', 'resume-audio');
    return { ...source, slot: { ...source.slot, capabilities: ['music'] } };
  };
  const a = music('a'), b = music('b');
  const record = (owner: AccountHome, kind: 'album' | 'artist' | 'track', id = owner.slot.slotId, musicbrainz = 'one') => ({
    slot: owner.slot, card: { ...card(id + '-' + kind), kind, playable: kind === 'track',
      title: id, position: owner === a ? 12 : 84, providerIds: { musicbrainz } },
  });
  const kinds = ['album', 'artist', 'track'] as const;
  const grouped = mergeCatalogCards(kinds.flatMap(kind => [record(b, kind), record(a, kind)]), ['a', 'b']);
  assert.deepEqual(grouped.map(item => [item.card.id, item.card.position]), kinds.map(kind => ['a-' + kind, 12]));
  for (const [index, item] of grouped.entries()) {
    assert.deepEqual(item.musicSources?.map(entry => entry.slot.slotId), ['a', 'b']);
    const alternate = musicSource(item, 'b')!;
    assert.equal(cardKey(alternate), cardKey(item));
    assert.equal(alternate.card.id, 'b-' + kinds[index]);
    assert.equal(alternate.card.position, 84);
    assert.equal(musicSource(item, 'outside'), undefined);
  }
  const album = grouped[0]!, artist = grouped[1]!;
  const route = { shelf: 'tracks' as const, search: '', sources: album.musicSources, album: album.card };
  assert.equal(musicRouteForSource(route, 'b')?.album?.id, 'b-album');
  assert.equal(musicRouteForSource(route, 'missing'), undefined);
  assert.equal(musicRouteForSource({ shelf: 'tracks', search: '', sources: artist.musicSources, artist: artist.card }, 'b')?.artist?.id,
    'b-artist');
  assert.equal(mergeCatalogCards([record(a, 'album'), record(b, 'album'), record(b, 'album', 'other')], []).length, 3);
  assert.equal(mergeCatalogCards([record(a, 'album'), record(b, 'album', 'other', 'two')], []).length, 2);
  assert.equal(mergeCatalogCards([record(a, 'track'), record(account('readonly'), 'track')], []).length, 2);
  const rows = homeRows([a, b], a, true), pages = new Map<string, HomePage>();
  for (const row of rows) for (const source of row.sources)
    pages.set(source.key, { entries: [record(source, 'track').card], next: null });
  assert.deepEqual(populateRows(rows, pages, true).map(row => row.entries.map(item => item.card.id)),
    [['a-track'], ['a-track', 'b-track']]);
});

test('changing media collation reorders loaded titles, release ties and filter choices without mutating sources', () => {
  const a = account('a', 'episode-releases'), b = account('b', 'episode-releases');
  const rows = homeRows([a, b], a, true);
  const first = ['Zebra 10', 'Zebra 2'], second = ['Åland'];
  const pages = new Map<string, HomePage>();
  const facets = [first, second].map((titles, index) => {
    const source = rows[0]!.sources[index]!;
    pages.set(source.key, { entries: titles.map(title => ({ ...card(title), premiereDate: '2026-02-01' })), next: null });
    return { tags: titles.map(title => ({ value: title, label: title })) };
  });
  const entries = [...first, ...second].map(id => ({ slot: a.slot, card: card(id) }));
  for (const [locale, expected] of [['sv-SE', ['Zebra 2', 'Zebra 10', 'Åland']],
    ['de-DE', ['Åland', 'Zebra 2', 'Zebra 10']]] as const) {
    const order = createMediaCollator(locale, 'en-US');
    assert.deepEqual(orderCatalogCards(entries, 'title', false, order).map(entry => entry.card.id), expected);
    assert.deepEqual(orderCatalogCards(entries, 'title', true, order).map(entry => entry.card.id), [...expected].reverse());
    assert.deepEqual(populateRows(rows, pages, true, order)[0]!.entries.map(entry => entry.card.id), expected);
    assert.deepEqual(mergeLibraryFilters(facets, undefined, order)[0]!.choices.map(row => row.value), expected);
  }
  assert.deepEqual(entries.map(row => row.card.id), [...first, ...second]);
});

test('cross-server resume sorts instants across offsets and leaves undated and invalid positions in place', () => {
  const a = account('a', 'resume-video'), b = account('b', 'resume-video');
  const rows = homeRows([a, b], a, true);
  const [first, second] = rows[0]!.sources;
  const pages = new Map<string, HomePage>([
    [first!.key, { entries: [card('old', '', '2026-07-12T03:00:00+09:00'), card('unknown'),
      card('first tie', '', '2026-07-11T21:00:00Z')], next: null }],
    [second!.key, { entries: [card('bad', '', 'unknown'), card('second tie', '', '2026-07-11T17:00:00-04:00'),
      card('recent', '', '2026-07-11T16:00:00-07:00')], next: null }],
  ]);
  assert.deepEqual(populateRows(rows, pages, true)[0]!.entries.map(entry => entry.card.id),
    ['recent', 'unknown', 'first tie', 'bad', 'second tie', 'old']);
});

test('resume wins over next up only for the same slot, item and version, even if next up comes first', () => {
  const a = account('a', 'next-up', 'resume-video', 'libraries');
  const b = account('b', 'next-up', 'resume-video');
  const rows = homeRows([a, b], a, true);
  const pages = new Map<string, HomePage>();
  function page(i: number, j: number, ...entries: SourceMediaCard[]) {
    pages.set(rows[i]!.sources[j]!.key, { entries, next: null });
  }
  page(0, 0, card('x'), card('x', 'v2')); page(0, 1, card('x'));
  page(1, 0, card('x', '', '2026-03-01'), card('no date'), card('y', '', '2026-01-01'));
  page(1, 1, card('z', '', '2026-04-01')); page(2, 0);
  const result = populateRows(rows, pages, true);
  assert.deepEqual(result.map(row => row.entries.map(({ card, slot }) => slot.slotId + card.id + card.versionId)),
    [['axv2', 'bx'], ['bz', 'ano date', 'ax', 'ay']]);
  assert.equal(appendCards([card('x')], { entries: [card('x'), card('x', 'v2')], next: 3 }).entries.length, 2);
  pages.set(rows[1]!.sources[1]!.key, { next: 0, entries: [], failed: 'network' });
  assert.equal(populateRows(rows, pages, true)[1]?.failed[0]?.slot.slotId, 'b');
});

test('overlapping pages refresh existing entries without shifting the first new result', () => {
  const page = appendEntries([{ id: 'a', title: 'Before' }, { id: 'b', title: 'Second' }], [
    { id: 'a', title: 'Updated' }, { id: 'c', title: 'Duplicate' }, { id: 'c', title: 'Third' },
  ], row => row.id);
  assert.deepEqual(page.map(row => row.title), ['Updated', 'Second', 'Third']);
});

test('saved home labels use identity matches across pages and stop on duplicates or a superseded editor', async () => {
  const { savedHomeChoices } = await import('../../packages/app-state/src/home-criteria.ts');
  const controller = new AbortController(), seen: string[] = [], offsets: number[] = [];
  const receive = (matches: readonly { label: string }[]) => seen.push(...matches.map(entry => entry.label));
  await savedHomeChoices(async ({ offset, saved }) => {
    assert.deepEqual(saved, ['later', 'gone']);
    offsets.push(offset);
    return { entries: [{ value: offset ? 'later' : 'different', label: offset ? 'Original' : 'Unrelated' }], next: offset + 1 };
  }, { group: 'tags' }, ['later', 'gone', 'later'], controller.signal, receive);
  assert.deepEqual(offsets, [0, 1, 2]);
  assert.deepEqual(seen, ['Original']);
  await assert.rejects(savedHomeChoices(async () => ({ entries: [], next: 0 }), { group: 'tags' }, ['gone'],
    controller.signal, receive), /response/);
  const requested: number[] = [];
  await savedHomeChoices(async ({ saved }) => {
    requested.push(saved!.length);
    return { entries: saved!.map(value => ({ value, label: value })), next: 50 };
  }, { group: 'genres' }, Array.from({ length: 65 }, (_, index) => String(index)), controller.signal, receive);
  assert.deepEqual(requested, [32, 32, 1]);
  assert.equal(seen.length, 66);
  await savedHomeChoices(async () => {
    controller.abort();
    return { entries: [{ value: 'later', label: 'Wrong account' }], next: 1 };
  }, { group: 'playlist' }, ['later'], controller.signal, receive);
  assert.equal(seen.length, 66);
});

test('moving default home blocks preserves their contents and moving back restores the defaults', async () => {
  const { canMoveFixed, fixedReorder } = await import('../../packages/app-state/src/home-editor.ts');
  const original = [
    { id: '0', value: 'default', defaultValue: 'libraries' }, { id: '1', value: 'default', defaultValue: 'resume-video' },
    { id: '2', value: 'unknown' },
  ] as const;
  const blocks = fixedReorder(original, 0, 1);
  assert.deepEqual(blocks.map(row => [row.id, row.value]), [['0', 'resume-video'], ['1', 'libraries'], ['2', 'unknown']]);
  assert.deepEqual(fixedReorder(blocks, 1, 0, original), original);
  const extended = [...original, { id: '3', value: 'latest' } as const];
  assert.ok(canMoveFixed(extended, 1, 0));
  assert.equal(canMoveFixed(extended, 3, 0), false);
  assert.equal(canMoveFixed(extended, 1, 2), false);
  assert.deepEqual(fixedReorder(extended, 0, 3), extended);
});

test('implicit home defaults have a single menu entry and moving onto a matching position resets it', async () => {
  const { fixedChoices, fixedReorder } = await import('../../packages/app-state/src/home-editor.ts');
  const original = [
    { id: '0', value: 'resume-video', defaultValue: 'libraries', implicitDefault: true },
    { id: '1', value: 'libraries', defaultValue: 'resume-video', implicitDefault: true },
  ] as const;
  const choices = ['default', 'libraries', 'resume-video', 'none'] as const;
  assert.deepEqual(fixedChoices(original[0], choices), ['default', 'resume-video', 'none']);
  assert.deepEqual(fixedChoices({ ...original[1], value: 'unknown' }, choices), ['unknown', 'default', 'libraries', 'none']);
  assert.deepEqual(fixedChoices({ ...original[0], implicitDefault: false }, choices), choices);
  const moved = fixedReorder(original, 1, 0);
  assert.deepEqual(moved.map(row => row.value), ['default', 'default']);
  assert.deepEqual(fixedReorder(moved, 0, 1, original), original);
});

test('track sync is available only when the preferred account accepts every track setting', async () => {
  const { trackSettingsForAccount } = await import('../../packages/app-state/src/home-editor.ts');
  const preferences = { uiLocale: 'fr-FR', audioLanguage: 'original', subtitleLanguage: 'off', subtitleMode: 'Smart' } as const;
  for (const field of ['audioLanguage', 'subtitleLanguage', 'subtitleMode', 'playDefaultAudio'] as const) {
    assert.equal(trackSettingsForAccount({ readOnlySettings: [field] }, preferences), undefined);
  }
  const expected = { audioLanguage: '', subtitleLanguage: '', subtitleMode: 'None', playDefaultAudio: true };
  assert.deepEqual(trackSettingsForAccount({ readOnlySettings: ['useEpisodeImages'] }, preferences), expected);
  assert.deepEqual(trackSettingsForAccount({}, preferences), expected);
});

test('ranked languages clear together, promote a fallback and discard a round trip through the draft', async () => {
  const { displayChanges, languageRanking } = await import('../../packages/app-state/src/home-editor.ts');
  const initial = { ...account('local').model.settings, audioLanguage: 'fr', subtitleLanguage: 'de',
    audioLanguageFallbacks: ['en', 'es'] };
  assert.equal(languageRanking(initial, 'subtitleLanguage'), undefined);
  const audio = languageRanking(initial, 'audioLanguage')!;
  assert.deepEqual(audio.selected, ['fr', 'en', 'es']);
  assert.deepEqual(audio.choose([]), { audioLanguage: '', audioLanguageFallbacks: [] });
  const promoted = audio.move(2, 0);
  assert.deepEqual(promoted, { audioLanguage: 'es', audioLanguageFallbacks: ['fr', 'en'] });
  const restored = languageRanking({ ...initial, ...promoted }, 'audioLanguage')!.move(0, 2);
  assert.deepEqual(displayChanges(initial, restored), {});
  assert.deepEqual(displayChanges(initial, audio.move(2, 1)), { audioLanguageFallbacks: ['es', 'en'] });
  assert.deepEqual(initial.audioLanguageFallbacks, ['en', 'es']);
});

test('a display patch only sends settings that still differ from the loaded account', async () => {
  const { displayChanges } = await import('../../packages/app-state/src/home-editor.ts');
  const initial = { ...account('local').model.settings, audioLanguage: '', subtitleLanguage: 'de' };
  assert.deepEqual(displayChanges(initial, { autoplayNext: true, audioLanguage: '', subtitleLanguage: 'fr' }), { subtitleLanguage: 'fr' });
  assert.deepEqual(displayChanges(initial, { autoplayNext: true, audioLanguage: '', subtitleLanguage: 'de' }), {});
});

test('refreshing a visible range follows provider offsets, retains editions and stops when cancelled', async () => {
  const { refreshVisiblePages } = await import('../../packages/app-state/src/catalog.ts');
  const { cardVersionKey } = await import('../../packages/app-state/src/home.ts');
  const calls: number[][] = [];
  const read = async (offset: number, remaining: number) => {
    calls.push([offset, remaining]);
    return { entries: offset ? [card('one'), card('one', 'extended')] : [card('one')],
      next: offset + 40, total: 130 };
  };
  const refreshed = await refreshVisiblePages(read, cardVersionKey, 2, () => false);
  assert.deepEqual(calls, [[0, 2], [40, 1]]);
  assert.deepEqual(refreshed.entries.map(item => item.versionId), ['', 'extended']);
  assert.equal(refreshed.next, 80);
  assert.equal(refreshed.total, 130);
  calls.length = 0;
  await refreshVisiblePages(read, cardVersionKey, 2, () => true);
  assert.deepEqual(calls, [[0, 2]]);
});

test('refreshes are bounded by opened pages, including filtered pages and a provider-capped letter jump', async () => {
  const { acceptPage, refreshVisiblePages } = await import('../../packages/app-state/src/catalog.ts');
  const { cardVersionKey } = await import('../../packages/app-state/src/home.ts');
  const offsets: number[] = [];
  const read = async (offset: number) => {
    offsets.push(offset);
    if (offset > 90) throw Error('Read beyond the open window');
    return { entries: offset === 80 ? [] : [card('duplicate')], next: offset + 10, start: offset,
      total: 9999, alphabet: 'jump' as const, ...(offset === 70 ? { prefixes: ['A', 'D', 'É'] } : {}) };
  };
  const page = await refreshVisiblePages(read, cardVersionKey, 3, () => false, 70);
  assert.deepEqual(offsets, [70, 80, 90]);
  assert.equal(page.entries.length, 1);
  const cursor = acceptPage(undefined, page, 70, false);
  assert.deepEqual(cursor.prefixes, ['A', 'D', 'É']);
  assert.equal(cursor.previous, 70);
  assert.equal(cursor.pageCount, 3);
  assert.equal(cursor.next, 100);
  assert.equal(cursor.manualMore, true);
  const continued = acceptPage(cursor, { entries: [card('new')], next: 110, alphabet: 'jump' }, 100, false);
  assert.deepEqual(continued.prefixes, cursor.prefixes);
  assert.equal(continued.manualMore, false);
  assert.equal(continued.pageCount, 4);
  offsets.length = 0;
  const preceding = await refreshVisiblePages(read, cardVersionKey, 20, () => false, 50, cursor.previous);
  assert.deepEqual(offsets, [50, 60]);
  const expanded = acceptPage(cursor, preceding, 50, true);
  assert.deepEqual(expanded.prefixes, cursor.prefixes);
  assert.equal(expanded.previous, 50);
  assert.equal(expanded.next, 100);
  assert.equal(expanded.pageCount, 5);
  assert.equal(expanded.manualMore, true);
  await assert.rejects(refreshVisiblePages(async start => ({ entries: [], next: start }), cardVersionKey, 3, () => false), /response/);
});

test('paging uses provider cursors after deduplication, and repeated nonadvancing pages stop auto paging', async () => {
  const { acceptPage } = await import('../../packages/app-state/src/catalog.ts');
  const first = acceptPage(undefined, { entries: [card('one')], next: 40 }, 0, false);
  const second = acceptPage(first, { entries: [card('one'), card('two')], next: 80 }, 40, false);
  assert.equal(second.entries.length, 2);
  assert.equal(second.next, 80);
  const stuck = { entries: [card('two')], next: 80 };
  const again = acceptPage(second, stuck, 80, false);
  assert.equal(again.failed, undefined);
  assert.equal(acceptPage(again, stuck, 80, false).failed, 'stalled');
});
