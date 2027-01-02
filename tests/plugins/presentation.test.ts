import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as mediaManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as emby } from '../../packages/plugins/source-emby/catalog.mjs';

const user = '1'.repeat(32), a = '2'.repeat(32), b = '3'.repeat(32), song = '4'.repeat(32), set = '5'.repeat(32);
const show = '6'.repeat(32), episode = '7'.repeat(32);
const showCard = { Type: 'Episode', Id: episode, Name: 'A new beginning', SeriesId: show, Overview: 'The secret ending.',
  ParentThumbItemId: show, ParentThumbImageTag: 'safe-show', ImageTags: { Primary: 'ending-frame' }, UserData: { Played: false } };
type Row = Record<string, any>;
const defaults = [{ Id: b, Name: 'B', CollectionType: 'movies' }, { Id: a, Name: 'A', CollectionType: 'movies' },
  { Id: song, Name: 'Sound', CollectionType: 'music' }, { Id: set, Name: 'Sets', CollectionType: 'boxsets' }];

async function fixture(connect: typeof mediaManager | typeof jellyfin | typeof emby, initial: {
  views?: Row[]; groups?: Row[]; prefs?: Row; config?: Row; policy?: Row; version?: string; sections?: Row[];
  readViews?(signal?: AbortSignal | null): Promise<void>;
  languages?: Row[]; storage?: ReturnType<typeof createScopedStorage>;
  configurationWrite?(headers: Headers): Response | void;
  download?(address: URL, init: RequestInit): Response;
  historyWrite?(path: string): Promise<Response>;
  refreshWrite?(headers: Headers): Response;
  moveSection?(body: Row): void;
  collectionWrite?(): Promise<Response>;
  membershipWrite?(method: string, query: URLSearchParams): void;
  deleteItem?(path: string, method: string, headers: Headers): Response;
  playlistWrite?(path: string, body: Row, headers: Headers): Response | void;
  pager?: (path: string, query: URLSearchParams, signal?: AbortSignal | null) => Promise<Response> | Response;
} = {}) {
  const calls: { path: string; query: URLSearchParams; method: string; body: Row }[] = [];
  const config: Row = { LatestItemsExcludes: [b], HidePlayedInLatest: true, ProfilePin: 'private-value', ...initial.config };
  const views = initial.views ?? defaults;
  const prefs: Row = { ...initial.prefs };
  const prefix = connect === emby ? '/base/emby/' : '/base/';
  const session: SourceSession = await connect({ address: 'https://home.invalid/base', username: 'viewer', password: 'pass' },
    { deviceId: 'home-test', appVersion: '1', locale: 'en-US',
      storage: initial.storage ?? createScopedStorage(createMemoryBackend(), 'source-test', 'one'),
      async fetch(input, init) {
        const url = new URL(String(input)), path = url.pathname.substring(prefix.length);
        assert.ok(url.pathname.startsWith(prefix));
        const query = url.searchParams, body = JSON.parse(String(init?.body || '{}')), method = init?.method ?? 'GET';
        calls.push({ path, query, method, body });
        if (initial.download && path.endsWith('/Download')) return initial.download(url, init ?? {});
        if (path === 'Users/AuthenticateByName') return Response.json({ AccessToken: 'test-token', ServerId: 'server',
          User: { Id: user, Name: 'Viewer' } });
        if (method === 'POST' || method === 'DELETE') {
          if (initial.historyWrite && (path.endsWith('/SearchedItems') || path.endsWith('/RecentlySearched/Delete')))
            return initial.historyWrite(path);
          if (initial.refreshWrite && path.endsWith('/Refresh')) return initial.refreshWrite(new Headers(init?.headers));
          if (initial.deleteItem && path.startsWith('Items/')) return initial.deleteItem(path, method, new Headers(init?.headers));
          if (path.endsWith('/HomeSections/Move')) initial.moveSection?.(body);
          if (path === 'Playlists') return Response.json({ Id: set });
          if (path.startsWith('Playlists/') || path.startsWith('emby/Playlists/')) {
            const result = initial.playlistWrite?.(path, body, new Headers(init?.headers));
            if (result) return result;
          }
          if (path === 'Collections') return initial.collectionWrite ? initial.collectionWrite() : Response.json({ Id: set });
          if (path.startsWith('Collections/')) initial.membershipWrite?.(method, query);
          if (path === 'DisplayPreferences/usersettings') Object.assign(prefs, body.CustomPrefs);
          if (path === 'usersettings/' + user + '/Partial') Object.assign(prefs, body);
          if (path === 'Users/' + user + '/Configuration') {
            const rejected = initial.configurationWrite?.(new Headers(init?.headers));
            if (rejected) return rejected;
            Object.assign(config, body);
          }
          return new Response(null, { status: 204 });
        }
        if (path === 'Users/' + user) return Response.json({ Id: user, Configuration: config, Policy: initial.policy },
          { headers: { ETag: '"account-12"' } });
        if (path === 'Users/' + user + '/GroupingOptions' || path === 'UserViews/GroupingOptions') {
          if (path === 'UserViews/GroupingOptions') assert.equal(query.get('UserId'), user);
          return Response.json(initial.groups ?? defaults.slice(0, 2));
        }
        if (path === 'Localization/Cultures') return Response.json(initial.languages ?? [
          { DisplayName: 'English', ThreeLetterISOLanguageName: 'eng', TwoLetterISOLanguageName: 'en' },
        ]);
        if (path === 'System/Info/Public') return Response.json({ Version: initial.version ?? (connect === emby ? '4.9.5.0' : '10.11.0') });
        if (path === 'UserViews' || path === 'Users/' + user + '/Views') {
          await initial.readViews?.(init?.signal);
          return Response.json({ Items: views });
        }
        if (path === 'DisplayPreferences/usersettings') return Response.json({ Id: 'display', CustomPrefs: prefs, Client: 'emby' });
        if (path === 'usersettings/' + user) return Response.json(prefs);
        if (path.endsWith('/HomeSections')) return Response.json(initial.sections);
        if (initial.pager) return initial.pager(path, query, init?.signal);
        if (path.endsWith('/Latest')) return Response.json([{ Id: episode, Type: 'Movie', Name: 'Feature' }]);
        return Response.json({ Items: [{ ...showCard, TopParentId: a }], TotalRecordCount: 1 });
      } });
  return { session, calls, prefs, config };
}

test('opening All movies while Home initializes discards the old page and reads once with the loaded policy', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let reads = 0;
    const { session } = await fixture(connect, {
      policy: { EnableMediaPlayback: false },
      async pager(path, query) {
        if (path !== 'Users/' + user + '/Items' || query.get('IncludeItemTypes') !== 'Movie')
          return Response.json({ Items: [], TotalRecordCount: 0 });
        const first = ++reads === 1;
        if (first) { started.resolve(); await finish.promise; }
        return Response.json({ Items: [{ Id: first ? a : b, Type: 'Movie', Name: first ? 'Old' : 'Fresh' }], TotalRecordCount: 1 });
      },
    });
    const opened = session.browseMovies!('', 0);
    await started.promise;
    await session.presentation!({ television: false });
    finish.resolve();
    const page = await opened;
    assert.equal(reads, 2);
    assert.deepEqual(page.entries.map(row => row.id), [b]);
    const film = page.entries[0]!;
    assert.ok('playable' in film && film.playable === false);
    await session.signOut();
  }
});

test('a later configuration change or leaving the catalog cannot replay a listing request', async () => {
  for (const cancelled of [false, true]) {
    const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let reads = 0;
    const { session } = await fixture(mediaManager, {
      async pager(_, query) {
        if (query.get('IncludeItemTypes') === 'Movie') {
          reads++;
          started.resolve();
          await finish.promise;
        }
        return Response.json({ Items: [], TotalRecordCount: 0 });
      },
    });
    const owner = new AbortController();
    if (!cancelled) await session.presentation!({ television: false });
    const opened = session.browseMovies!('', 0, false, undefined, undefined, owner.signal);
    await started.promise;
    await session.presentation!({ television: false });
    if (cancelled) owner.abort();
    finish.resolve();
    await assert.rejects(opened, cancelled ? /forbidden/ : /configuration-changed/);
    assert.equal(reads, 1);
    await session.signOut();
  }
});

test('typed title lookups advance past hidden, virtual and unrelated entries on the original server cursor', async () => {
  for (const connect of [jellyfin, emby]) {
    const { session } = await fixture(connect, { pager(_path, query) {
      const Type = query.get('IncludeItemTypes');
      assert.equal(query.get('SearchTerm'), 'Harbour');
      assert.ok(Type === 'Movie' || Type === 'Series');
      const row = { Type, Name: 'Harbour', ProviderIds: { Tmdb: '51' } };
      const start = Number(query.get('StartIndex'));
      const Items = start === 0 ? [
        { ...row, Id: a, PlayAccess: 'None' }, { ...row, Id: b, LocationType: 'Virtual' },
        { ...row, Id: set, Type: 'BoxSet' }, { ...row, Id: song, Type: Type === 'Movie' ? 'Series' : 'Movie' },
      ] : [{ ...row, Id: show, IsFolder: Type === 'Series' }];
      return Response.json({ Items, StartIndex: start, TotalRecordCount: 5 });
    } });
    for (const browse of [session.browseMovies!, session.browseSeries!]) {
      const first = await browse('Harbour', 0);
      assert.deepEqual(first, { entries: [], next: 4, total: 5 });
      const tail = await browse('Harbour', first.next!);
      assert.deepEqual(tail.entries.map(entry => entry.id), [show]);
      assert.equal(tail.next, null);
    }
    await session.signOut();
  }
});

test('movie and series lookups preserve all shared identifiers and isolate conflicting aliases', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const { session } = await fixture(connect, { pager(_path, query) {
      const Type = query.get('IncludeItemTypes');
      const row = { Type, Name: 'Harbour', IsFolder: Type === 'Series' };
      return Response.json({ Items: [
        { ...row, Id: a, ProviderIds: { TMDb: ' 51 ', AniList: ' 777 ', TVDB: ' 012 ',
          Imdb: 'TT123', IMDB: ' tt123 ', MusicBrainz: ' A-B ', MusicBrainzArtist: 'Artist' } },
        { ...row, Id: b, ProviderIds: { Tmdb: '51', AniList: '777', ANILIST: '888' } },
        { ...row, Id: set, ProviderIds: { anilist: '888', Tmdb: ' ', MusicBrainzAlbum: 'Release' } },
        { ...row, Id: song, ProviderIds: { ANILIST: '888', AniList: '777', TMDB: '51' } },
      ], StartIndex: 0, TotalRecordCount: 4 });
    } });
    for (const browse of [session.browseMovies!, session.browseSeries!]) {
      const { entries } = await browse('Harbour', 0);
      assert.deepEqual(entries.map(entry => entry.providerIds), [
        { tmdb: '51', anilist: '777', tvdb: '012', imdb: 'tt123', musicbrainz: 'a-b' },
        {}, { anilist: '888' }, {},
      ]);
    }
    await session.signOut();
  }
});

test('a zero-count server can end a full title page with an empty page without changing totals', async () => {
  for (const connect of [jellyfin, emby]) {
    const { session } = await fixture(connect, { pager(_path, query) {
      const start = Number(query.get('StartIndex'));
      const limit = Number(query.get('Limit'));
      assert.equal(limit, 40);
      const Type = query.get('IncludeItemTypes');
      const Items = start ? [] : Array.from({ length: limit }, (_, index) => ({
        Id: String(100 + index).padStart(32, '1'), Name: 'Harbour', Type, IsFolder: Type === 'Series',
        ProviderIds: { Imdb: 'tt0000' + index },
      }));
      return Response.json({ Items, StartIndex: start, TotalRecordCount: 0 });
    } });
    for (const browse of [session.browseMovies!, session.browseSeries!]) {
      const first = await browse('Harbour', 0);
      assert.deepEqual([first.entries.length, first.next, first.total], [40, 40, undefined]);
      assert.deepEqual(await browse('Harbour', first.next!), { entries: [], next: null });
    }
    await session.signOut();
  }
});

test('typed title lookups reject a shifted, empty or overrun source page before presenting any matches', async () => {
  for (const connect of [jellyfin, emby]) {
    const row = { Id: a, Name: 'Harbour', Type: 'Movie' };
    let reply: Record<string, unknown> = {};
    const { session } = await fixture(connect, { pager() { return Response.json(reply); } });
    for (reply of [
      { Items: [row], StartIndex: 0, TotalRecordCount: 6 },
      { Items: [], StartIndex: 4, TotalRecordCount: 6 },
      { Items: [row, { ...row, Id: b }], StartIndex: 4, TotalRecordCount: 5 },
      { Items: Array(41).fill(row), StartIndex: 4, TotalRecordCount: 45 },
    ]) await assert.rejects(session.browseMovies!('Harbour', 4), /response/);
    reply = { Items: [row], TotalRecordCount: 0 };
    const page = await session.browseMovies!('Harbour', 4);
    assert.equal(page.total, undefined);
    assert.deepEqual(page.entries.map(item => item.id), [a]);
    await session.signOut();
  }
});

test('library cards reauthorize scans against one visible, unchanged view and the current administrator', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const policy = { IsAdministrator: true };
    const view = { ...defaults[1]! };
    const { session, calls } = await fixture(connect, {
      views: [view], policy,
      pager(path) {
        assert.equal(connect, mediaManager);
        assert.equal(path, 'Items/' + a + '/MetadataEditor');
        return Response.json({}, { headers: { ETag: '"folder-state"' } });
      },
      refreshWrite(headers) {
        assert.equal(headers.get('if-match'), connect === mediaManager ? '"folder-state"' : null);
        return new Response(null, { status: 204 });
      },
    });
    const { revision } = await session.presentation!({ television: false });
    const refresh = (id = a, signal?: AbortSignal) => session.refreshItem!(revision, id, { mode: 'scan' }, signal);
    await assert.rejects(refresh(b), /forbidden/);
    await assert.rejects(refresh(a, AbortSignal.abort()), /forbidden/);
    await assert.rejects(session.refreshItem!(revision, a, { mode: 'scan', replaceAllImages: true }), /forbidden/);
    policy.IsAdministrator = false;
    await assert.rejects(refresh(), /forbidden/);
    policy.IsAdministrator = true;
    view.Name = 'Renamed';
    await assert.rejects(refresh(), /configuration-changed/);
    view.Name = 'A';
    await refresh();
    await session.refreshItem!(revision, a, { mode: 'all', replaceAllImages: true });
    await session.presentation!({ television: false });
    await assert.rejects(refresh(), /configuration-changed/);
    const writes = calls.filter(row => row.path.endsWith('/Refresh'));
    assert.deepEqual(writes.map(row => [row.method, row.path, row.query.get('MetadataRefreshMode'), row.query.get('ReplaceAllImages')]),
      [['POST', 'Items/' + a + '/Refresh', 'Default', 'false'], ['POST', 'Items/' + a + '/Refresh', 'FullRefresh', 'true']]);
  }
});

test('on-now home sections keep native channel rank and do not page by the candidate count', async () => {
  for (const connect of [mediaManager, jellyfin]) {
    const { session } = await fixture(connect, { prefs: { homesection0: 'livetv' }, pager(path, query) {
      assert.equal(path, 'LiveTv/Programs/Recommended');
      assert.equal(query.get('IsAiring'), 'true');
      assert.equal(query.get('StartIndex'), '0');
      const Items = Array.from({ length: 13 }, (_, index) => ({ Type: 'LiveTvProgram', Id: String(index + 1).padStart(32, '0'),
        Name: 'Show ' + (13 - index), ChannelId: show }));
      return Response.json({ Items: Items.slice(0, Number(query.get('Limit'))), TotalRecordCount: 200 });
    } });
    const model = await session.presentation!({ television: false });
    const section = model.home.sections.find(row => row.kind === 'on-now')!;
    const titles: string[] = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page = await session.fetchPage!(model.revision, section.id, offset);
      assert.ok(page.entries.every(row => row.kind === 'program' && row.channelId === show));
      titles.push(...page.entries.map(row => row.title));
      assert.ok(titles.length <= 13 && (page.next === null || page.next > offset));
      offset = page.next;
    }
    assert.deepEqual(titles, Array.from({ length: 13 }, (_, index) => 'Show ' + (13 - index)));
  }
});

function mediaMenu(path: string, query: URLSearchParams) {
  const choices: Record<string, [string, string][]> = {
    Containers: [['mkv', 'Matroska']], VideoCodecs: [['hevc', 'HEVC'], ['h264', 'H.264']],
    AudioCodecs: [['aac', 'AAC']], AudioLayouts: [['5.1(side)', '5.1']],
    ExtendedVideoTypes: [['None', 'SDR'], ['Hdr10', 'HDR10']], SubtitleCodecs: [['subrip', 'SRT']],
    StreamLanguages: query.get('StreamType') === 'Audio' ? [['fra', 'French']] : [['jpn', 'Japanese']],
  };
  const items = choices[path];
  if (!items) return;
  assert.equal(query.get('Recursive'), 'true');
  assert.equal(query.get('EnableImages'), 'false');
  if (path === 'StreamLanguages') assert.ok(['Audio', 'Subtitle'].includes(query.get('StreamType')!));
  return Response.json({ Items: items.map(([Id, Name]) => ({ Id, Name })), TotalRecordCount: items.length });
}

test('legacy and current library controllers bind their own facet identifiers and scoped media types', async () => {
  for (const [connect, version, modern] of [[jellyfin, '10.11.11', false], [jellyfin, '12.4', true], [mediaManager, '', true]] as const) {
    const { session, calls } = await fixture(connect, { version, pager(path, query) {
      assert.equal(query.get('ParentId'), b);
      assert.equal(query.get('UserId'), user);
      assert.equal(query.get('IncludeItemTypes'), 'Movie');
      if (path === 'Studios') {
        assert.equal(query.get('EnableImages'), 'false');
        const index = Number(query.get('StartIndex'));
        assert.ok(index === 0 || index === 1);
        const studios = [{ Name: 'A & B', Id: song }, { Name: 'C, D', Id: set }];
        return Response.json({ Items: [studios[index]], StartIndex: index, TotalRecordCount: 2 });
      }
      if (version === '12.4' && path === 'Items/Filters') return Response.json({
        Genres: ['Drama'], Tags: ['Alpine', 'Tour'], OfficialRatings: ['PG', 'R'], Years: [2020, 2021],
      });
      if (path === (modern ? 'Items/Filters2' : 'Items/Filters')) return Response.json({
        Genres: modern ? [{ Name: 'Drama', Id: a }] : ['Drama'], Tags: ['Alpine', 'Tour'],
        ...(version !== '12.4' && { OfficialRatings: ['PG', 'R'], Years: [2020, 2021] }),
        AudioLanguages: ['und', { Name: 'French', Value: 'fra' }], SubtitleLanguages: ['jpn'],
      });
      if (connect === mediaManager && path.startsWith('emby/')) {
        const page = mediaMenu(path.slice(5), query);
        if (page) return page;
      }
      assert.equal(path, connect === mediaManager ? 'emby/Items' : modern ? 'Items' : 'Users/' + user + '/Items');
      for (const [field, ids] of Object.entries({ Containers: 'mkv', AudioCodecs: 'aac', AudioLayouts: '5.1(side)',
        VideoCodecs: 'hevc,h264', ExtendedVideoTypes: 'None,Hdr10', SubtitleCodecs: 'subrip' }))
        assert.equal(query.get(field), connect === mediaManager ? ids : null);
      assert.equal(query.get(modern ? 'GenreIds' : 'Genres'), modern ? a : 'Drama');
      assert.equal(query.get('StudioIds'), song + ',' + set);
      assert.equal(query.get('VideoTypes'), 'Dvd,BluRay,Iso');
      assert.equal(query.get('CollapseBoxSetItems'), 'false');
      assert.equal(query.get('SortBy'), 'PremiereDate,SortName');
      assert.equal(query.get('MaxPremiereDate'), null);
      assert.equal(query.get('Years'), '2020,2021');
      assert.equal(query.get('Tags'), 'Alpine|Tour');
      assert.equal(query.get('OfficialRatings'), 'PG|R');
      assert.equal(query.get('AudioLanguages'), modern ? 'und,fra' : null);
      assert.equal(query.get('SubtitleLanguages'), modern ? 'jpn' : null);
      return Response.json({ Items: [], TotalRecordCount: 0 });
    } });
    const { revision } = await session.presentation!({ television: false });
    const scope = { viewId: b, tab: 'movies' as const };
    const filters = await session.libraryFilters!(revision, scope);
    assert.deepEqual(filters.genres, [{ label: 'Drama', value: modern ? a : 'Drama' }]);
    assert.deepEqual(filters.studios, [{ label: 'A & B', value: song }, { label: 'C, D', value: set }]);
    const selected = Object.fromEntries(Object.entries(filters).map(([field, rows]) => [field, rows.map(row => row.value)]));
    const request = { ...scope, offset: 0, limit: 48, filters: selected, sort: 'release' as const };
    await session.libraryPage!(revision, request);
    const count = calls.length;
    await assert.rejects(session.libraryFilters!(revision, { ...scope, viewId: episode }), /forbidden/);
    await assert.rejects(session.libraryPage!(revision, { ...request, filters: { ratings: ['PG|TV'] } }), /request/);
    await assert.rejects(session.libraryPage!(revision, { ...request, filters: { studioId: set, studios: [song] } }), /request/);
    await assert.rejects(session.libraryPage!(revision, { ...request, filters: { studios: [set + ',' + song] } }), /request/);
    for (const discFormats of [['VideoFile'], ['Dvd', 'Dvd'], ['Iso,Dvd'], []]) {
      await assert.rejects(session.libraryPage!(revision, { ...request, filters: { discFormats } }), /request/);
    }
    await assert.rejects(session.libraryPage!(revision, { ...request, filters: { audioLayouts: ['mono,stereo'] } }), /request/);
    if (connect === jellyfin) await assert.rejects(session.libraryPage!(revision, { ...request, filters: { videoCodecs: ['hevc'] } }), /request/);
    assert.equal(calls.length, count);
  }
});

test('movie recommendations preserve the order of each reason and each edition on all three sources', async () => {
  for (const connect of [jellyfin, mediaManager, emby]) {
    const first = { Id: show, Type: 'Movie', Name: 'First', MediaSourceId: a };
    const other = { ...first, MediaSourceId: b };
    const second = { Id: episode, Type: 'Movie', Name: 'Second' };
    const director = { RecommendationType: 'HasDirectorFromRecentlyPlayed', CategoryId: song,
      BaselineItemName: 'Alex', Items: [second, first, first, other, { ...second, Id: a, PlayAccess: 'None' },
        { ...second, Id: b, UserData: { Played: true } }, { ...second, Id: set, IsMissing: true }, showCard] };
    let response: unknown = [director,
      { ...director, RecommendationType: 'HasActorFromRecentlyPlayed', Items: [first, second] },
      { ...director, Items: [other] },
      { RecommendationType: 'SimilarToLikedItem', BaselineItemName: 'A & B', Items: [second] },
      { RecommendationType: 'Future', Items: [{ ...first, Id: song }] }];
    const { session, calls } = await fixture(connect, { config: { HidePlayedInSuggestions: true },
      pager: path => Response.json(path === 'Movies/Recommendations' ? response : path.endsWith('/Latest') ? [] : { Items: [] }) });
    const { revision, library } = await session.presentation!({ television: false, locale: 'zh-CN' });
    assert.equal(library.views.find(view => view.id === a)?.suggestionScope, connect === emby ? 'mixed' : 'library');
    const input = { viewId: a, tab: 'suggestions' as const, offset: 0, limit: 48 };
    const page = await session.libraryPage!(revision, input);
    const { query, path } = calls.findLast(row => row.path === 'Movies/Recommendations')!;
    assert.equal(path, 'Movies/Recommendations');
    assert.equal(query.get('ParentId'), connect === emby ? null : a);
    assert.equal(query.get('UserId'), user);
    assert.equal(query.get('GroupProgramsBySeries'), connect === emby ? 'true' : null);
    assert.equal(query.get('CategoryLimit'), '6');
    assert.equal(query.get('ItemLimit'), connect === emby ? '12' : '20');
    assert.equal(query.has('SortBy'), false);
    assert.deepEqual(page.entries.map(row => [row.id, row.versionId]), [[episode, undefined], [show, a], [show, b], [song, a]]);
    assert.equal(page.next, null);
    assert.equal(page.total, 4);
    const groups = page.suggestionGroups!;
    assert.equal(new Set(groups.map(row => row.id)).size, 4);
    assert.deepEqual(groups.map(row => row.label), ['Alex 导演的作品', 'Alex 主演的作品', 'Alex 导演的作品', '因为你喜欢《A & B》']);
    assert.deepEqual(groups.map(row => row.items), [[{ id: episode }, { id: show, versionId: a }, { id: show, versionId: b }],
      [{ id: show, versionId: a }, { id: episode }], [{ id: show, versionId: b }], [{ id: episode }]]);
    response = [];
    assert.deepEqual(await session.libraryPage!(revision, { ...input, limit: 2 }),
      { entries: [], start: 0, total: 0, next: null, suggestionGroups: [] });
    const small = calls.findLast(row => row.path === 'Movies/Recommendations')!;
    assert.equal(small.query.get('ItemLimit'), '2');
    assert.equal(small.query.get('CategoryLimit'), '2');
    for (response of [{ Items: [] }, [{ Items: {} }], [director, director]]) {
      await assert.rejects(session.libraryPage!(revision, { ...input, limit: 1 }), /response/);
    }
    const count = calls.length;
    for (const invalid of [{ offset: 1 }, { parentId: song }, { search: 'title' }, { filters: { played: true } }])
      await assert.rejects(session.libraryPage!(revision, { ...input, ...invalid }), /request/);
    assert.equal(calls.length, count);
  }
});

test('movie history and new releases keep library progress while account suggestions are requested only once', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const movie = { Id: show, Type: 'Movie', Name: 'Film', RunTimeTicks: 900000000, MediaSourceId: b };
    const recent = { ...movie, Id: episode, Name: 'Premiere', MediaSourceId: a };
    const recommendation = [{ RecommendationType: 'SimilarToRecentlyPlayed', BaselineItemName: 'First', Items: [recent, movie] }];
    const { session, calls } = await fixture(connect, { config: { HidePlayedInLatest: true }, pager(path) {
      if (path === 'Movies/Recommendations') return Response.json(recommendation);
      if (path.endsWith('/Latest')) return Response.json([recent, movie, { ...movie, Id: song, UserData: { Played: true } }]);
      if (path.endsWith('/Resume'))
        return Response.json({ Items: [{ ...movie, UserData: { PlaybackPositionTicks: 250000000 } }] });
      return Response.json({ Items: [] });
    } });
    const { revision } = await session.presentation!({ television: false, locale: 'en-US' });
    const request = { viewId: a, tab: 'suggestions' as const, offset: 0, limit: 48 };
    const start = calls.length;
    const page = await session.libraryPage!(revision, request);
    const reads = calls.slice(start);
    assert.equal(reads.length, 3);
    const resume = reads.find(row => row.path === (connect === emby ? 'Users/' + user + '/Items/Resume' : 'UserItems/Resume'))!.query;
    assert.equal(resume.get('IncludeItemTypes'), 'Movie');
    assert.equal(resume.get('ParentId'), a);
    assert.equal(resume.get('EnableTotalRecordCount'), 'false');
    assert.ok(!resume.has('Filters') && !resume.has('Limit') && !resume.has('CollapseBoxSetItems'));
    const latest = reads.find(row => row.path === (connect === emby ? 'Users/' + user + '/Items/Latest' : 'Items/Latest'))!.query;
    assert.equal(latest.get('ParentId'), a);
    assert.equal(latest.get('IsPlayed'), 'false');
    assert.equal(latest.get('Limit'), connect === emby ? '24' : null);
    assert.deepEqual(page.suggestionGroups?.map(row => [row.label, row.items.map(item => item.id)]),
      [['Continue watching', [show]], ['Recently added', [episode, show]], ['Because you watched First', [episode, show]]]);
    assert.deepEqual(page.entries.map(row => [row.id, row.versionId]), [[show, b], [episode, a]]);
    assert.equal(page.entries[0]!.position, 25);
    const before = calls.length;
    if (connect === emby) {
      const personal = await session.libraryPage!(revision, { ...request, suggestionScope: 'account' });
      assert.deepEqual(personal.suggestionGroups?.map(row => row.label), ['Because you watched First']);
      assert.deepEqual(calls.slice(before).map(row => row.path), ['Movies/Recommendations']);
      const local = await session.libraryPage!(revision, { ...request, suggestionScope: 'library' });
      assert.deepEqual(local.suggestionGroups?.map(row => row.id), ['resume', 'latest']);
      assert.equal(calls.length, before + 3);
      assert.ok(calls.slice(before + 1).every(row => row.query.get('ParentId') === a));
    } else {
      await assert.rejects(session.libraryPage!(revision, { ...request, suggestionScope: 'account' }), /request/);
      assert.equal(calls.length, before);
    }
  }
});

test('series suggestions request the current library and keep episode art, progress and next-up order', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const views = [{ Id: a, Name: 'Shows', CollectionType: 'tvshows' }];
    const resume = { ...showCard, Id: b, UserData: { PlaybackPositionTicks: 210000000, Played: false } };
    const second = { ...showCard, Id: song, Name: 'Second' };
    const { session, calls } = await fixture(connect, { views, prefs: { hideEpisodeSpoilerInfo: 'true' },
      pager(path) {
        if (path === 'Shows/NextUp') return Response.json({ Items: [showCard, second] });
        if (path.endsWith('/Latest')) return Response.json([second, { ...showCard, Id: set, UserData: { Played: true } }, showCard]);
        if (path.endsWith('/Resume')) return Response.json({ Items: [resume] });
        return Response.json({ Items: [] });
      } });
    const { revision } = await session.presentation!({ television: false });
    const input = { viewId: a, tab: 'suggestions' as const, offset: 0, limit: 48 };
    const start = calls.length;
    const page = await session.libraryPage!(revision, input);
    const reads = calls.slice(start);
    assert.equal(reads.length, 3);
    assert.ok(reads.every(({ query }) => query.get('ParentId') === a && query.get('UserId') === user));
    const resumeRead = reads.find(row => row.path === (connect === emby ? 'Users/' + user + '/Items/Resume' : 'UserItems/Resume'))!;
    assert.equal(resumeRead.query.get('IncludeItemTypes'), 'Episode');
    assert.equal(resumeRead.query.get('Filters'), null);
    assert.equal(resumeRead.query.get('IncludeNextUp'), connect === emby ? 'false' : null);
    const upcoming = reads.find(row => row.path === 'Shows/NextUp')!.query;
    assert.equal(upcoming.get('LegacyNextUp'), connect === emby ? 'true' : null);
    assert.equal(upcoming.get('Limit'), connect === emby ? '48' : '25');
    const latest = reads.find(row => row.path.endsWith('/Latest'))!.query;
    assert.equal(latest.get('IsPlayed'), 'false');
    assert.equal(latest.get('GroupItems'), connect === emby ? 'false' : null);
    const nextGroup = ['Next up', [episode, song]], latestGroup = ['Recently added', [song, episode]];
    assert.deepEqual(page.suggestionGroups?.map(row => [row.label, row.items.map(item => item.id)]),
      [['Continue watching', [b]], ...(connect === emby ? [nextGroup, latestGroup] : [latestGroup, nextGroup])]);
    assert.deepEqual(page.entries.map(row => row.id), connect === emby ? [b, episode, song] : [b, song, episode]);
    assert.equal(page.entries[0]!.position, 21);
    if (connect === emby) assert.ok(page.entries.every(row => row.spoilerHidden && !row.overview));
    const small = await session.libraryPage!(revision, { ...input, limit: 2 });
    assert.deepEqual(small.entries.map(row => row.id), [b, connect === emby ? episode : song]);
    assert.ok(small.suggestionGroups!.every(row => row.items.every(item => small.entries.some(card => item.id === card.id))));
  }
});

test('listening suggestions distinguish latest albums, played tracks and favorites without losing a shelf to duplicates', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const track = { Type: 'Audio', Id: a, Name: 'First', UserData: { Played: true } };
    const other = { ...track, Id: b, Name: 'Second' };
    const album = { Type: 'MusicAlbum', Id: show, Name: 'Concert' };
    const artist = { Type: 'MusicArtist', Id: episode, Name: 'Artist' };
    const { session, calls } = await fixture(connect, { pager(path, query) {
      if (path.endsWith('/Latest')) return Response.json([album]);
      if (path === 'Artists') return Response.json({ Items: [artist] });
      const recent = query.get('SortBy') === 'DatePlayed';
      return Response.json({ Items: query.get('Filters') === 'IsPlayed' ? recent ? [track, other] : [other, track]
        : query.get('IncludeItemTypes') === 'MusicAlbum' ? [album] : [other] });
    } });
    const { revision } = await session.presentation!({ television: true });
    const start = calls.length;
    const page = await session.libraryPage!(revision, { viewId: song, tab: 'suggestions', offset: 0, limit: 48 });
    const reads = calls.slice(start);
    assert.equal(reads.length, 6);
    assert.ok(reads.every(row => row.query.get('ParentId') === song && !row.query.has('IsPlayed')));
    assert.deepEqual(reads.filter(row => row.query.get('Filters') === 'IsPlayed').map(row => row.query.get('SortBy')),
      ['DatePlayed', 'PlayCount']);
    assert.equal(reads.filter(row => row.query.get('Filters') === 'IsFavorite').length, 3);
    assert.deepEqual(page.entries.map(row => [row.id, row.kind]), [[show, 'album'], [a, 'track'], [b, 'track'], [episode, 'artist']]);
    assert.deepEqual(page.suggestionGroups?.map(row => [row.label, row.items.map(item => item.id)]), [
      ['Recently added', [show]], ['Recently played', [a, b]], ['Frequently played', [b, a]],
      ['Favorite artists', [episode]], ['Favorite albums', [show]], ['Favorite songs', [b]],
    ]);
  }
});

test('reading suggestions keep chapters and reject a partial response if one shelf is unavailable', async () => {
  const views = [{ Id: a, Name: 'Books', CollectionType: 'books' }];
  let outage = true;
  const { session, calls } = await fixture(mediaManager, { views, pager(path) {
    if (path.endsWith('/Latest')) return outage ? new Response(null, { status: 503 }) : Response.json([]);
    return Response.json({ Items: [{ Id: b, Type: 'Book', Name: 'Directory' }] });
  } });
  const { revision } = await session.presentation!({ television: false });
  const query = { viewId: a, tab: 'suggestions' as const, offset: 0, limit: 48 };
  await assert.rejects(session.libraryPage!(revision, query));
  outage = false;
  const start = calls.length;
  const page = await session.libraryPage!(revision, query);
  assert.ok(calls.slice(start).every(row => row.query.get('IncludeItemTypes') === 'Book,AudioBook'
    && row.query.get('Fields')?.includes('Chapters')));
  assert.deepEqual(page.suggestionGroups?.map(row => row.label), ['Continue reading', 'Favorites']);
  assert.equal(page.total, 1);
});

test('a late recommendation cannot repopulate the previous viewer settings', async () => {
  let release!: (response: Response) => void, begin!: () => void;
  const pending = new Promise<Response>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { begin = resolve; });
  const { session } = await fixture(jellyfin, { pager: (path) => {
    if (path !== 'Movies/Recommendations') return Response.json(path.endsWith('/Latest') ? [] : { Items: [] });
    begin();
    return pending;
  } });
  const { revision } = await session.presentation!({ television: false });
  const read = session.libraryPage!(revision, { viewId: a, tab: 'suggestions', offset: 0, limit: 48 });
  await started;
  await session.presentation!({ television: true });
  release(Response.json([{ RecommendationType: 'SimilarToRecentlyPlayed', BaselineItemName: 'First',
    Items: [{ Type: 'Movie', Name: 'Second', Id: b }] }]));
  await assert.rejects(read, /configuration-changed/);
});

test('administrators can combine required and missing metadata with an explicit lock state on every page', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const policy = { IsAdministrator: true };
    const views = [...defaults, { Id: show, Name: 'Series', CollectionType: 'tvshows' }];
    const { session, calls } = await fixture(connect, { views, policy, pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const model = await session.presentation!({ television: false, locale: 'zh-CN' });
    const tab = connect === emby ? 'videos' as const : 'movies' as const;
    const info = model.library.views.find(row => row.id === a)!.metadataFilters![tab]!;
    assert.ok(info.lock);
    assert.equal(info.fields[0]!.label, '简介');
    assert.equal(info.fields.some(row => row.value === 'official-rating'), connect !== emby);
    assert.equal(info.fields.some(row => row.value === 'tvdb'), false);
    const request = { tab, viewId: a, sort: 'release' as const, offset: 0, limit: 6 };
    const filters = { hasMetadata: ['overview', 'imdb'], missingMetadata: ['tmdb'], metadataLocked: false };
    for (const offset of [0, 6]) {
      await session.libraryPage!(model.revision, { ...request, filters, offset });
      const { query } = calls.at(-1)!;
      assert.equal(query.has('MaxPremiereDate'), false);
      assert.equal(query.get('SortBy'), 'PremiereDate,SortName');
      assert.deepEqual(['HasOverview', 'HasImdbId', 'HasTmdbId', 'HasTvdbId', 'IsLocked',
        connect === emby ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems', 'StartIndex'].map(key => query.get(key)),
      ['true', 'true', 'false', null, 'false', 'false', String(offset)]);
    }
    await session.libraryPage!(model.revision, { ...request, tab: 'series', viewId: show, filters: {
      hasMetadata: connect === emby ? ['tvdb'] : ['tvdb', 'official-rating'], metadataLocked: true,
    } });
    const { query } = calls.at(-1)!;
    assert.deepEqual(['HasOfficialRating', 'HasTvdbId', 'IsLocked', 'HasOverview'].map(key => query.get(key)),
      [connect === emby ? null : 'true', 'true', 'true', null]);
    const count = calls.length;
    for (const invalid of [{ hasMetadata: [] }, { missingMetadata: ['tvdb'] }, { missingMetadata: ['overview', 'overview'] },
      { hasMetadata: ['IsLocked'] }, { hasMetadata: ['overview'], missingMetadata: ['overview'] }]) {
      await assert.rejects(session.libraryPage!(model.revision, { ...request, filters: invalid }), /request/);
    }
    await assert.rejects(session.libraryPage!(model.revision, { ...request, tab: 'persons', filters }), /request/);
    assert.equal(calls.length, count);
    policy.IsAdministrator = false;
    const downgraded = await session.presentation!({ television: true });
    assert.ok(downgraded.library.views.every(row => !row.metadataFilters));
    const refreshed = calls.length;
    await assert.rejects(session.libraryPage!(model.revision, { ...request, filters }), /configuration-changed/);
    await assert.rejects(session.libraryPage!(downgraded.revision, { ...request, filters }), /request/);
    assert.equal(calls.length, refreshed);
  }
});

test('legacy provider filters retain empty external IDs, page across holes and count overlapping requirements', async () => {
  const rows = Array.from({ length: 270 }, (_, index) => {
    const ProviderIds = { ...index % 2 === 0 && { ImDb: 'tt' + index }, ...index % 3 === 0 && { Tmdb: String(index) },
      ...index % 5 === 0 && { Tvdb: String(index) } };
    return { Id: (index + 200).toString(16).padStart(32, '0'), Type: 'Series', Name: 'Series ' + index,
      ProviderIds: Object.keys(ProviderIds).length ? ProviderIds : index % 4 === 1 ? undefined : null };
  });
  const wanted = rows.filter(row => !row.ProviderIds).map(row => row.Id);
  for (const version of ['10.9.11', '10.10.7']) {
    let repeat = false, change = false;
    const { session, calls } = await fixture(jellyfin, {
      version, policy: { IsAdministrator: true }, views: [{ Id: show, Name: 'Shows', CollectionType: 'tvshows' }],
      pager(path, query) {
        assert.equal(path, 'Users/' + user + '/Items');
        assert.equal(query.get('ParentId'), show);
        assert.equal(query.get('IsLocked'), 'false');
        assert.equal(query.get('HasOverview'), 'true');
        assert.equal(query.get('CollapseBoxSetItems'), null);
        const predicates = [['HasImdbId', 'ImDb'], ['HasTmdbId', 'Tmdb'], ['HasTvdbId', 'Tvdb']] as const;
        const active = predicates.filter(([param]) => query.get(param) === 'true');
        if (!active.length) {
          for (const [param] of predicates) assert.equal(query.has(param), false);
          assert.ok(query.get('Fields')?.includes('ProviderIds'));
        }
        const selected = rows.filter(row => active.every(([, name]) => row.ProviderIds?.[name]));
        const offset = Number(query.get('StartIndex')), limit = Number(query.get('Limit'));
        const start = repeat ? 0 : offset;
        return Response.json({ Items: selected.slice(start, start + limit), TotalRecordCount: selected.length + (change && offset ? 1 : 0) });
      },
    });
    const { revision } = await session.presentation!({ television: false });
    const read = (offset: number, limit: number, sort: 'title' | 'random' = 'title') => session.libraryPage!(revision,
      { viewId: show, tab: 'series', offset, limit, sort, filters: { hasMetadata: ['overview'], metadataLocked: false,
        missingMetadata: ['imdb', 'tmdb', 'tvdb'] } });
    const first = await read(0, 9);
    assert.equal(first.next, 9);
    assert.deepEqual(first.entries.map(row => row.id), wanted.slice(0, 9));
    assert.equal(first.total, wanted.length);
    assert.equal(calls.filter(call => call.query.get('Limit') === '1').length, 7);
    const last = await read(wanted.length - 4, 9);
    assert.equal(last.next, null);
    assert.equal(last.total, wanted.length);
    assert.deepEqual(last.entries.map(row => row.id), wanted.slice(-4));
    const all = await read(0, 0);
    assert.deepEqual(all.entries.map(row => row.id), wanted);
    const random = await read(0, 15, 'random');
    assert.equal(new Set(random.entries.map(row => row.id)).size, 15);
    assert.ok(random.entries.every(row => wanted.includes(row.id)));
    assert.equal(random.total, wanted.length);
    assert.equal(random.next, null);
    repeat = true;
    await assert.rejects(read(0, 0), /configuration-changed/);
    repeat = false; change = true;
    await assert.rejects(read(0, 0), /configuration-changed/);
  }
});

test('movie grouping uses the selected protocol and preserves the server default on every page', async () => {
  for (const connect of [jellyfin, mediaManager, emby]) {
    const { session, calls } = await fixture(connect, { pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const { revision, library } = await session.presentation!({ television: false });
    const tab = connect === emby ? 'videos' as const : 'movies' as const;
    const view = library.views.find(view => view.id === b)!;
    assert.equal(view.collectionGrouping, 'optional');
    const scope = { viewId: b, tab, limit: 24, offset: 0 };
    for (const groupCollections of [true, false, undefined]) {
      await session.libraryPage!(revision, { ...scope, filters: { groupCollections } });
      const { query } = calls.at(-1)!;
      assert.equal(query.get(connect === emby ? 'GroupItemsIntoCollections' : 'CollapseBoxSetItems'),
        groupCollections === undefined ? null : String(groupCollections));
      assert.equal(query.has(connect === emby ? 'CollapseBoxSetItems' : 'GroupItemsIntoCollections'), false);
    }
    const count = calls.length;
    await assert.rejects(session.libraryPage!(revision, { ...scope, tab: 'collections', filters: { groupCollections: true } }), /request/);
    assert.equal(calls.length, count);
  }
});

test('only servers that can override collection policy offer forced grouping', async () => {
  for (const [version, restricted] of [['10.11.2', false], ['10.11.3', true], ['10.11.11', true],
    ['12.0', false], ['12.4', false]] as const) {
    const { session, calls } = await fixture(jellyfin, { version, pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const { revision, library } = await session.presentation!({ television: false });
    const view = library.views.find(view => view.id === b)!;
    assert.equal(view.collectionGrouping, restricted ? 'ungroup' : 'optional', version);
    const films = (groupCollections?: boolean) => session.libraryPage!(revision, {
      viewId: b, tab: 'movies', limit: 24, offset: 0, filters: { groupCollections },
    });
    await films();
    assert.equal(calls.at(-1)!.query.has('CollapseBoxSetItems'), false);
    await films(false);
    assert.equal(calls.at(-1)!.query.get('CollapseBoxSetItems'), 'false');
    if (restricted) {
      const count = calls.length;
      await assert.rejects(films(true), /request/);
      assert.equal(calls.length, count);
    } else {
      await films(true);
      assert.equal(calls.at(-1)!.query.get('CollapseBoxSetItems'), 'true');
    }
  }
});

test('duplicate queries target the current library and never regroup copies as collections', async () => {
  for (const [connect, version, supported] of [[mediaManager, '', true], [jellyfin, '12.4', false],
    [emby, '4.9.0.41', false], [emby, '4.9.0.42', true]] as const) {
    const { session, calls } = await fixture(connect, { version, pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const { revision, library } = await session.presentation!({ television: false });
    const tab = connect === emby ? 'videos' as const : 'movies' as const;
    const view = library.views.find(view => view.id === b)!;
    assert.equal(!!view.duplicateTabs?.includes(tab), supported);
    const query = { viewId: b, tab, sort: 'release' as const, offset: 0, limit: 12, filters: { duplicates: true, groupCollections: true } };
    const before = calls.length;
    if (!supported) {
      await assert.rejects(session.libraryPage!(revision, query), /request/);
      assert.equal(calls.length, before);
      continue;
    }
    await session.libraryPage!(revision, query);
    const last = calls.at(-1)!;
    assert.equal(last.path, (connect === mediaManager ? 'emby/' : '') + 'Users/' + user + '/Items');
    assert.equal(last.query.get('IsDuplicate'), 'true');
    assert.equal(last.query.has('MaxPremiereDate'), false);
    assert.equal(last.query.has('IsMissing'), false);
    assert.equal(last.query.get('GroupItemsIntoCollections'), 'false');
    assert.equal(last.query.get('ParentId'), b);
    await assert.rejects(session.libraryPage!(revision, { ...query, tab: 'collections' }), /request/);
    await session.libraryPage!(revision, { ...query, filters: {} });
    assert.equal(calls.at(-1)?.path, 'Users/' + user + '/Items');
    assert.equal(calls.at(-1)?.query.has('IsDuplicate'), false);
    assert.equal(calls.at(-1)?.query.has('MaxPremiereDate'), true);
    assert.equal(calls.at(-1)?.query.get('IsMissing'), 'false');
  }
});

test('song lists preserve the distinction between absent lyrics and an unset filter', async () => {
  for (const connect of [mediaManager, emby, jellyfin]) {
    const { session, calls } = await fixture(connect, { pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const { revision, library } = await session.presentation!({ television: true });
    const music = library.views.find(view => view.id === song)!;
    assert.equal(!!music.canFilterLyrics, connect !== jellyfin);
    const scope = { viewId: song, tab: 'songs' as const, offset: 0, limit: 24 };
    for (const lyrics of [false, true, undefined]) {
      const request = session.libraryPage!(revision, { ...scope, filters: { lyrics } });
      if (lyrics !== undefined && connect === jellyfin) {
        await assert.rejects(request, /request/);
        continue;
      }
      await request;
      const { path, query } = calls.at(-1)!;
      assert.equal(path, (connect === mediaManager && lyrics !== undefined ? 'emby/' : '') + 'Users/' + user + '/Items');
      assert.equal(query.get('IncludeItemTypes'), 'Audio');
      assert.equal(query.get('HasSubtitles'), lyrics === undefined ? null : String(lyrics));
    }
    await assert.rejects(session.libraryPage!(revision, { ...scope, tab: 'albums', filters: { lyrics: false } }), /request/);
  }
});

test('movie features are conjunctive and resolution uses each source’s own boundaries', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const { session, calls } = await fixture(connect, { pager: () => Response.json({ Items: [], TotalRecordCount: 0 }) });
    const { revision, library } = await session.presentation!({ television: false });
    const view = library.views.find(view => view.id === b)!;
    const scope = { viewId: b, tab: connect === emby ? 'videos' as const : 'movies' as const, offset: 0, limit: 48 };
    const dimensions = { sd: [null, '1199'], hd: ['1200', '2200'], '720p': ['1200', '1799'],
      '1080p': ['1800', '2200'], '4k': ['3800', null] };
    assert.deepEqual(view.resolutions, connect === emby ? Object.keys(dimensions) : ['sd', 'hd', '4k']);
    for (const resolution of view.resolutions!) {
      await session.libraryPage!(revision, { ...scope, filters: { resolution, videoFeatures: view.videoFeatures } });
      const { query } = calls.at(-1)!;
      for (const key of ['HasSubtitles', 'HasTrailer', 'HasSpecialFeature', 'HasThemeSong', 'HasThemeVideo', 'Is3D'])
        assert.equal(query.get(key), 'true', key);
      assert.equal(query.get('Is4K'), connect !== emby && resolution === '4k' ? 'true' : null);
      assert.equal(query.get('IsHD'), connect === emby || resolution === '4k' ? null : String(resolution === 'hd'));
      assert.deepEqual([query.get('MinWidth'), query.get('MaxWidth')], connect === emby ? dimensions[resolution] : [null, null]);
    }
    if (connect !== emby) await assert.rejects(session.libraryPage!(revision, { ...scope, filters: { resolution: '720p' } }), /request/);
    await session.libraryPage!(revision, scope);
    assert.ok(![...calls.at(-1)!.query.keys()].some(key => /^(Has|Is3D|IsHD|Is4K|MinWidth|MaxWidth)/.test(key)));
  }
});

test('Jellyfin disc pages include typed images before counting, even when missing IDs and images overlap', async () => {
  const rows = Array.from({ length: 331 }, (_, index) => ({
    Id: (index + 900).toString(16).padStart(32, '0'), Name: 'Film ' + index, Type: 'Movie',
    VideoType: ['Dvd', 'BluRay', 'Iso', 'Iso', 'Iso'][index % 5]!,
    IsoType: index % 5 === 2 ? 'Dvd' : index % 5 === 3 ? 'BluRay' : undefined,
    ProviderIds: index % 4 === 0 ? { Imdb: 'tt' + index } : undefined,
  }));
  for (const version of ['10.9.11', '10.10.7', '10.11.11', '12.4']) {
    const nativeImages = version === '12.4', nullable = ['10.9.11', '10.10.7'].includes(version);
    const { session, calls } = await fixture(jellyfin, { version, policy: { IsAdministrator: true }, pager(path, query) {
      assert.equal(path, 'Users/' + user + '/Items');
      assert.equal(query.get('ParentId'), b);
      assert.equal(query.get('CollapseBoxSetItems'), 'false');
      assert.equal(query.get('NameStartsWith'), 'F');
      const formats = query.get('VideoTypes')!.split(',');
      const field = query.get('HasImdbId');
      if (nullable) assert.notEqual(field, 'false');
      const selected = rows.filter(row => (formats.includes(row.VideoType) ||
        nativeImages && row.IsoType && formats.includes(row.IsoType)) && (field == null || String(!!row.ProviderIds) === field));
      const start = Number(query.get('StartIndex')), limit = Number(query.get('Limit'));
      if (query.get('EnableUserData') === 'false') {
        assert.deepEqual(formats, ['Iso']);
        assert.equal(query.get('EnableImages'), 'false');
        assert.equal(query.get('Fields'), nullable ? 'ProviderIds' : null);
      }
      return Response.json({ Items: selected.slice(start, start + limit), TotalRecordCount: selected.length });
    } });
    const { revision } = await session.presentation!({ television: false });
    const read = (offset: number, discFormats: string[]) => session.libraryPage!(revision, {
      viewId: b, tab: 'movies', sort: 'title', letter: 'F', offset, limit: 7,
      filters: { discFormats, missingMetadata: ['imdb'] },
    });
    for (const formats of [['Dvd'], ['BluRay'], ['BluRay', 'Dvd'], ['Dvd', 'Iso']]) {
      const wanted = rows.filter(row => !row.ProviderIds && (formats.includes(row.VideoType)
        || row.IsoType && formats.includes(row.IsoType))).map(row => row.Id);
      const before = calls.length;
      const first = await read(0, formats);
      assert.equal(first.next, 7);
      assert.equal(first.total, wanted.length);
      assert.deepEqual(first.entries.map(row => row.id), wanted.slice(0, 7));
      if (nativeImages || !nullable && formats.includes('Iso')) assert.equal(calls.length, before + 1);
      if (!nativeImages && !formats.includes('Iso')) assert.ok(calls.slice(before).some(call =>
        call.query.get('VideoTypes') === 'Iso' && call.query.get('EnableImages') === 'false'));
      const last = await read(wanted.length - 4, formats);
      assert.equal(last.next, null);
      assert.equal(last.total, wanted.length);
      assert.deepEqual(last.entries.map(row => row.id), wanted.slice(-4));
    }
  }
});

test('Emby disc options require scoped matches and reject replies ignoring a previously supported filter', async () => {
  for (const mode of ['supported', 'ignored', 'rejected', 'offline']) {
    let ignore = mode === 'ignored';
    const disc = { Id: show, Name: 'Disc', Type: 'Movie', VideoType: 'Iso', IsoType: 'BluRay' };
    const { session } = await fixture(emby, { pager(path, query) {
      if (path !== 'Users/' + user + '/Items') return mediaMenu(path, query) ?? Response.json({ Items: [] });
      assert.equal(query.get('ParentId'), b);
      assert.equal(query.get('IncludeItemTypes'), 'Movie');
      assert.equal(query.get('GroupItemsIntoCollections'), 'false');
      if (mode === 'rejected' || mode === 'offline') return new Response(null, { status: mode === 'rejected' ? 400 : 503 });
      const types = query.get('VideoTypes');
      if (types === 'BluRay,Iso') {
        assert.equal(query.get('Limit'), '20');
        assert.equal(query.has('MaxPremiereDate'), false);
      } else {
        assert.equal(query.get('Limit'), '1');
        assert.equal(query.get('EnableImages'), 'false');
        assert.equal(query.get('EnableUserData'), 'false');
      }
      const Items = ignore ? [{ ...disc, VideoType: 'VideoFile' }] : types === 'Dvd' ? [] : [disc];
      return Response.json({ Items, TotalRecordCount: Items.length });
    } });
    const { revision } = await session.presentation!({ television: false });
    const scope = { viewId: b, tab: 'videos' as const };
    if (mode === 'offline') {
      await assert.rejects(session.libraryFilters!(revision, scope), /request/);
      continue;
    }
    const filters = await session.libraryFilters!(revision, scope);
    if (mode !== 'supported') {
      assert.equal(filters.discFormats, undefined);
      continue;
    }
    assert.deepEqual(filters.discFormats, [{ value: 'BluRay', label: 'Blu-ray' }, { value: 'Iso', label: 'ISO' }]);
    const query = { ...scope, limit: 20, offset: 0, sort: 'release' as const,
      filters: { discFormats: ['BluRay', 'Iso'], groupCollections: true } };
    assert.deepEqual((await session.libraryPage!(revision, query)).entries.map(row => row.title), ['Disc']);
    ignore = true;
    await assert.rejects(session.libraryPage!(revision, query), /response/);
  }
});

for (const version of ['4.9.1.0', '4.11.0.28'])
test('Emby ' + version + ' intersects genre and studio scopes before counting, jumping and loading posters', async () => {
  const rows = Array.from({ length: 225 }, (_, index) => ({
    Id: String(index + 1), Type: 'Movie',
    Name: (index < 106 ? 'A' : index < 115 ? 'B' : index < 203 ? 'D' : '雪') + String(index).padStart(3, '0'),
  }));
  const hasStudio = (row: typeof rows[number]) => Number(row.Id) % 4 !== 0;
  const hasGenre = (row: typeof rows[number]) => !row.Name.startsWith('B') && Number(row.Id) % 5 !== 0;
  const matching = rows.filter(row => hasStudio(row) && hasGenre(row));
  const loaded: string[] = [];
  let changed = false, disjoint = false;
  const { session } = await fixture(emby, { version, sections: [], pager(path, query) {
    assert.equal(query.get('ParentId'), a);
    assert.equal(query.get('UserId'), user);
    assert.equal(query.get('Years'), '2026');
    assert.equal(query.get('TagIds'), '4,5');
    assert.notEqual(query.has('StudioIds'), query.has('GenreIds'));
    const studios = query.has('StudioIds');
    assert.equal(query.get(studios ? 'StudioIds' : 'GenreIds'), studios ? '2,3' : '1');
    const selected = query.get('Ids')?.split(',');
    const lower = query.get('NameStartsWithOrGreater') ?? '';
    const filtered = rows.filter(studios ? hasStudio : disjoint ? row => !hasStudio(row) : hasGenre)
      .filter(row => row.Name >= lower && (!selected || selected.includes(row.Id)));
    if (path === 'Items/Prefixes') return Response.json([...new Set(filtered.map(row => row.Name[0]))].map(Name => ({ Name })));
    assert.equal(path, 'Users/' + user + '/Items');
    const offset = Number(query.get('StartIndex')), limit = Number(query.get('Limit'));
    if (selected) {
      assert.equal(query.get('EnableImages'), 'true');
      assert.ok(selected.length <= 96);
      loaded.push(...selected);
      filtered.reverse(); // Explicit ids need not come back in the requested order.
      if (changed) filtered.pop();
    } else if (limit) {
      assert.equal(query.get('EnableImages'), 'false');
      assert.equal(query.get('EnableUserData'), 'false');
      if (query.get('SortOrder') === 'Descending') filtered.reverse();
    }
    return Response.json({ Items: filtered.slice(offset, offset + Math.min(limit, 31)), TotalRecordCount: filtered.length });
  } });
  const { revision } = await session.presentation!({ television: false });
  const request = { viewId: a, tab: 'videos' as const, sort: 'title' as const, offset: 0, limit: 3, prefixThreshold: 0,
    filters: { years: ['2026'], genres: ['1'], studios: ['2', '3'], tags: ['4', '5'] } };
  for (const descending of [false, true]) {
    const ordered = descending ? matching.slice().reverse() : matching;
    const start = ordered.findIndex(row => row.Name.startsWith('D'));
    const page = await session.libraryPage!(revision, { ...request, descending, letter: 'D' });
    const expected = ordered.slice(start, start + request.limit).map(row => row.Id);
    assert.equal(page.start, start);
    assert.equal(page.next, start + request.limit);
    assert.equal(page.total, matching.length);
    assert.deepEqual(page.prefixes, ['A', 'D', '雪']);
    assert.deepEqual(page.entries.map(row => row.id), expected);
    assert.deepEqual(loaded.splice(0), expected);
  }
  const acrossCaps = await session.libraryPage!(revision, { ...request, offset: 2, limit: 108 });
  assert.deepEqual(acrossCaps.entries.map(row => row.id), matching.slice(2, 110).map(row => row.Id));
  assert.equal(acrossCaps.next, 110);
  const tail = await session.libraryPage!(revision, { ...request, offset: matching.length - 1 });
  assert.deepEqual(tail.entries.map(row => row.id), [matching.at(-1)!.Id]);
  assert.equal(tail.next, null);
  loaded.length = 0;
  disjoint = true;
  const empty = await session.libraryPage!(revision, request);
  assert.deepEqual([empty.entries, empty.total, empty.next, loaded], [[], 0, null, []]);
  disjoint = false;
  changed = true;
  await assert.rejects(session.libraryPage!(revision, request), /configuration-changed/);
});

test('Emby retrieves every page of scoped choices and intersects HDR with selected dynamic ranges', async () => {
  const offsets: number[] = [];
  const facets: (string | null)[][] = [];
  const { session, calls } = await fixture(emby, { version: '4.11.0.28', sections: [], pager(path, query) {
    assert.equal(query.get('IncludeItemTypes'), 'Movie');
    assert.equal(query.get('ParentId'), b);
    if (query.has('VideoTypes')) return Response.json({ Items: [] });
    if (path === 'Tags') {
      const start = Number(query.get('StartIndex'));
      offsets.push(start);
      const Items = Array.from({ length: 201 }, (_, i) => ({ Name: 'Tag ' + i, Id: String(i + 11) }));
      return Response.json({ Items: Items.slice(start, start + Number(query.get('Limit'))), TotalRecordCount: 0 });
    }
    if (path === 'Genres') return Response.json({ Items: [{ Id: '72', Name: 'Railways' }], TotalRecordCount: 1 });
    if (path === 'Studios') return Response.json({ Items: [{ Id: '83', Name: 'Station films' }], TotalRecordCount: 1 });
    if (path === 'Years') return Response.json({ Items: [{ Name: '2025' }], TotalRecordCount: 1 });
    if (path === 'OfficialRatings') return Response.json({ Items: [{ Name: 'PG' }], TotalRecordCount: 1 });
    // The original Emby server returns bare tokens except for options
    // whose display names differ from their wire values (such as SDR).
    if (path === 'VideoCodecs') return Response.json({ Items: [{ Name: 'hevc' }, { Name: 'h264' }], TotalRecordCount: 2 });
    if (path === 'StreamLanguages') {
      assert.ok(['Audio', 'Subtitle'].includes(query.get('StreamType')!));
      return Response.json({ Items: [{ Name: query.get('StreamType') === 'Audio' ? 'fra' : 'jpn' }], TotalRecordCount: 1 });
    }
    const page = mediaMenu(path, query);
    if (page) return page;
    assert.equal(path, 'Users/' + user + '/Items');
    assert.equal(query.get('UserId'), user);
    facets.push(['GenreIds', 'StudioIds', 'Ids', 'ExtendedVideoTypes'].map(name => query.get(name)));
    assert.equal(query.get('TagIds'), '11,211');
    assert.equal(query.get('OfficialRatings'), 'PG');
    assert.equal(query.get('VideoCodecs'), 'hevc,h264');
    assert.equal(query.get('AudioLanguages'), 'fra');
    assert.equal(query.get('SubtitleLanguages'), 'jpn');
    assert.equal(query.has('IsHDR'), false);
    const selected = query.has('Ids');
    assert.equal(query.get('EnableImages'), String(selected));
    const items = selected ? [{ Id: '301', Type: 'Movie', Name: 'Night train' }]
      : [{ Id: '301' }, { Id: query.has('GenreIds') ? '302' : '303' }];
    return Response.json({ Items: items, TotalRecordCount: items.length });
  } });
  const { revision } = await session.presentation!({ television: false });
  const scope = { viewId: b, tab: 'videos' as const };
  const filters = await session.libraryFilters!(revision, scope);
  assert.deepEqual(offsets, [0, 200]);
  assert.equal(filters.tags?.length, 201);
  assert.equal(filters.tags?.at(-1)?.value, '211');
  const request = { ...scope, offset: 0, limit: 1 };
  const selected = { tags: ['11', '211'], genres: ['72'], studios: filters.studios!.map(row => row.value), ratings: ['PG'], hdr: true,
    videoCodecs: filters.videoCodecs!.map(row => row.value), audioLanguages: filters.audioLanguages!.map(row => row.value),
    subtitleLanguages: filters.subtitleLanguages!.map(row => row.value) };
  for (const [options, types] of [
    [selected, 'DolbyVision,Hdr10,Hdr10Plus,HyperLogGamma'],
    [{ ...selected, videoRanges: filters.videoRanges!.map(row => row.value) }, 'Hdr10'],
  ] as const) {
    const result = await session.libraryPage!(revision, { ...request, filters: options });
    assert.deepEqual(result.entries.map(row => row.id), ['301']);
    assert.equal(result.total, 1);
    assert.equal(result.next, null);
    assert.deepEqual(facets.splice(0), [
      [null, '83', null, types], ['72', null, null, types], [null, '83', '301', types],
    ]);
  }
  const before = calls.length;
  assert.deepEqual(await session.libraryPage!(revision, { ...request, filters: { ...selected, videoRanges: ['None'] } }),
    { entries: [], next: null });
  assert.equal(calls.length, before);
});

test('older Emby libraries never request or apply dynamic ranges', async () => {
  const { session, calls } = await fixture(emby, { version: '4.8.0.46', pager(path, query) {
    assert.notEqual(path, 'ExtendedVideoTypes');
    return mediaMenu(path, query) ?? Response.json({ Items: [], TotalRecordCount: 0 });
  } });
  const { revision, library } = await session.presentation!({ television: true });
  const scope = { viewId: b, tab: 'videos' as const };
  assert.equal(library.views.find(view => view.id === b)?.canFilterHdr, false);
  const choices = await session.libraryFilters!(revision, scope);
  assert.equal(choices.videoRanges, undefined);
  assert.equal(choices.videoCodecs?.length, 2);
  const before = calls.length;
  await assert.rejects(session.libraryPage!(revision, { ...scope, offset: 0, limit: 1, filters: { hdr: true } }), /request/);
  assert.equal(calls.length, before);
});

test('filter scopes follow photo, album, collection, playlist and trailer pages across sources and offsets', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const pictures = { Id: a, Name: 'Pictures', CollectionType: 'photos' };
    const { session, calls } = await fixture(connect, {
      views: [pictures, defaults[0]!], version: connect === emby ? '4.9.5.0' : '12.4',
      pager(path, query) {
        const type = query.get('IncludeItemTypes');
        assert.equal(query.get('ParentId'), type === 'Photo' || type === 'PhotoAlbum' ? a : b);
        assert.equal(query.get('UserId'), user);
        assert.equal(query.get('Recursive'), 'true');
        if (path === 'Items/Filters2') return Response.json({ Genres: [], Years: [2018], Tags: ['Lake'], OfficialRatings: [] });
        if (type === 'Trailer') {
          if (query.has('VideoTypes')) return Response.json({ Items: [] });
          const page = mediaMenu(path, query);
          if (page) return page;
        }
        if (path === 'Years' || path === 'Tags' || path === 'Genres' || path === 'Studios' || path === 'OfficialRatings') {
          const Items = path === 'Years' ? [{ Name: '2018' }] : path === 'Tags' ? [{ Name: 'Lake', Id: '42' }] : [];
          return Response.json({ Items, TotalRecordCount: Items.length });
        }
        assert.equal(path, 'Users/' + user + '/Items');
        assert.equal(query.get('Years'), '2018');
        assert.equal(query.get(connect === emby ? 'TagIds' : 'Tags'), connect === emby ? '42' : 'Lake');
        assert.equal(query.get('IsFavorite'), 'true');
        assert.equal(query.get('IsPlayed'), null);
        return Response.json({ Items: [], TotalRecordCount: 0 });
      },
    });
    const { revision } = await session.presentation!({ television: false });
    for (const [viewId, tab, type] of [[a, 'photos', 'Photo'], [a, 'photo-albums', 'PhotoAlbum'],
      [b, 'collections', 'BoxSet'], [b, 'playlists', 'Playlist'], [b, 'trailers', 'Trailer']] as const) {
      if (tab === 'trailers' && connect !== emby) continue;
      const start = calls.length;
      const choices = await session.libraryFilters!(revision, { viewId, tab });
      assert.equal(choices.tags?.[0]?.label, 'Lake');
      const filters = { favorite: true, years: choices.years!.map(row => row.value), tags: choices.tags!.map(row => row.value) };
      for (const offset of [0, 40]) await session.libraryPage!(revision, { viewId, tab, offset, limit: 40, filters });
      assert.ok(calls.slice(start).every(row => row.query.get('IncludeItemTypes') === type));
      assert.deepEqual(calls.slice(-2).map(row => row.query.get('StartIndex')), ['0', '40']);
    }
  }
});

test('playback language menus use the native codes and keep legacy selections scoped to their original field', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const french = { DisplayName: 'French', ThreeLetterISOLanguageName: 'fra', TwoLetterISOLanguageName: 'fr',
      ThreeLetterISOLanguageNames: ['fra', 'fre'] };
    const english = { DisplayName: 'English', ThreeLetterISOLanguageName: 'eng', TwoLetterISOLanguageName: 'en' };
    const languages = [english, french, { ...french, DisplayName: 'French (France)' }];
    const eng = connect === emby ? 'en' : 'eng', fra = connect === emby ? 'fr' : 'fra';
    const legacy = connect === emby ? 'eng' : 'en';
    const { session, config, calls } = await fixture(connect, { languages,
      config: { AudioLanguagePreference: legacy, SubtitleLanguagePreference: 'old', OtherSetting: true } });
    const { revision } = await session.presentation!({ television: false });
    assert.ok(!calls.some(row => row.path === 'Localization/Cultures'));
    const { trackLanguages } = await session.homeEditor!(revision);
    assert.deepEqual(trackLanguages?.audioLanguage?.map(row => row.value), [eng, fra, legacy]);
    assert.deepEqual(trackLanguages?.subtitleLanguage?.map(row => row.value), [eng, fra, 'old']);
    assert.match(trackLanguages?.audioLanguage?.[1]?.keywords ?? '', /fre/);
    const set = (value: string) => session.updatePresentation!(revision, { settings: { audioLanguage: value, subtitleLanguage: eng } });
    await assert.rejects(set('old'), /request/);
    french.DisplayName = 'Changed';
    await assert.rejects(set(fra), /configuration-changed/);
    assert.equal(config.AudioLanguagePreference, legacy);
    french.DisplayName = 'French';
    const next = await set(fra);
    assert.equal(config.AudioLanguagePreference, fra);
    assert.equal(config.SubtitleLanguagePreference, eng);
    assert.equal(config.OtherSetting, true);
    await session.updatePresentation!(next.revision, { settings: { audioLanguage: '', subtitleLanguage: '' } });
    assert.equal(config.AudioLanguagePreference, '');
    assert.equal(config.SubtitleLanguagePreference, '');
  }
});

test('Emby ranked playback languages preserve the first preference, fallback order and legacy values', async () => {
  const languages = [['fr', 'French'], ['pt', 'Portuguese'], ['es', 'Spanish']].map(([code, label]) => ({
    TwoLetterISOLanguageName: code, DisplayName: label,
  }));
  const { session, calls, config } = await fixture(emby, { languages, config: {
    AudioLanguagePreference: 'fr,old,es', SubtitleLanguagePreference: 'pt,fr',
    SubtitleMode: 'HearingImpaired', ShowSubtitlesOnSkipBack: true,
  } });
  const first = await session.presentation!({ television: false });
  assert.equal(first.settings.audioLanguage, 'fr');
  assert.deepEqual(first.settings.audioLanguageFallbacks, ['old', 'es']);
  assert.equal(first.settings.subtitleLanguage, 'pt');
  assert.deepEqual(first.settings.subtitleLanguageFallbacks, ['fr']);
  assert.equal(first.settings.subtitleMode, 'HearingImpaired');
  const editor = await session.homeEditor!(first.revision);
  assert.ok(editor.subtitleModes?.includes('HearingImpaired'));
  assert.ok(editor.trackLanguages?.audioLanguage?.some(option => option.value === 'old'));
  assert.ok(!editor.trackLanguages?.subtitleLanguage?.some(option => option.value === 'old'));
  const save = (settings: Partial<typeof first.settings>) => session.updatePresentation!(first.revision, { settings });
  for (const settings of [
    { audioLanguageFallbacks: ['fr'] }, { subtitleLanguageFallbacks: ['es', 'es'] },
    { audioLanguage: '', audioLanguageFallbacks: ['pt'] }, { subtitleLanguage: 'es,pt' },
    { audioLanguageFallbacks: ['pt,es'] }, { subtitleLanguageFallbacks: ['old'] },
    { subtitleLanguageFallbacks: [' fr'] }, { subtitleLanguageFallbacks: [''] },
    { audioLanguageFallbacks: 'es' } as unknown as Partial<typeof first.settings>,
  ]) await assert.rejects(save(settings), /request/);
  const old = languages[2]!.DisplayName;
  languages[2]!.DisplayName = 'Renamed';
  await assert.rejects(save({ audioLanguage: 'pt' }), /configuration-changed/);
  languages[2]!.DisplayName = old;
  config.AudioLanguagePreference = 'fr,es';
  await assert.rejects(save({ audioLanguageFallbacks: ['old'] }), /configuration-changed/);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
  config.AudioLanguagePreference = 'fr,old,es';
  const next = await save({ audioLanguage: 'pt', audioLanguageFallbacks: ['es', 'old', 'fr'],
    subtitleLanguageFallbacks: ['es', 'fr'], subtitleMode: 'Smart' });
  assert.equal(config.AudioLanguagePreference, 'pt,es,old,fr');
  assert.equal(config.SubtitleLanguagePreference, 'pt,es,fr');
  assert.equal(config.ShowSubtitlesOnSkipBack, true);
  assert.equal(next.settings.subtitleMode, 'Smart');
  assert.deepEqual(next.settings.audioLanguageFallbacks, ['es', 'old', 'fr']);
  const cleared = await session.updatePresentation!(next.revision, { settings: {
    audioLanguage: '', subtitleLanguage: '', subtitleMode: 'HearingImpaired', showSubtitlesOnSkipBack: false,
  } });
  assert.equal(config.AudioLanguagePreference, '');
  assert.equal(config.SubtitleLanguagePreference, '');
  assert.equal(config.SubtitleMode, 'HearingImpaired');
  assert.equal(config.ShowSubtitlesOnSkipBack, false);
  assert.deepEqual(cleared.settings.audioLanguageFallbacks, []);
});

test('ranked language preferences require a capable source and an exact server readback', async () => {
  for (const [version, supported] of [['4.8.0.66', false], ['4.8.0.67', true]] as const) {
    const { session } = await fixture(emby, { version });
    const { revision } = await session.presentation!({ television: false });
    assert.equal(!!(await session.homeEditor!(revision)).subtitleModes?.includes('HearingImpaired'), supported);
    const save = session.updatePresentation!(revision, { settings: { subtitleMode: 'HearingImpaired' } });
    if (supported) assert.equal((await save).settings.subtitleMode, 'HearingImpaired');
    else await assert.rejects(save, /unsupported/);
  }
  for (const connect of [mediaManager, jellyfin]) {
    const { session, calls } = await fixture(connect);
    const { revision, settings } = await session.presentation!({ television: true });
    assert.equal(settings.audioLanguageFallbacks, undefined);
    assert.equal((await session.homeEditor!(revision)).subtitleModes, undefined);
    await assert.rejects(session.updatePresentation!(revision, { settings: { audioLanguageFallbacks: ['eng'] } }), /unsupported/);
    await assert.rejects(session.updatePresentation!(revision, { settings: { subtitleMode: 'HearingImpaired' } }), /request/);
    assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
  }
  const { session } = await fixture(emby, {
    config: { AudioLanguagePreference: 'en', SubtitleLanguagePreference: 'en,old' },
    configurationWrite: () => new Response(null, { status: 204 }),
  });
  const { revision } = await session.presentation!({ television: true });
  await session.homeEditor!(revision);
  await assert.rejects(session.updatePresentation!(revision, { settings: { subtitleLanguageFallbacks: [] } }), /configuration-changed/);
});

test('rewind captions require the Emby preference or the release that introduced it', async () => {
  for (const [version, initial, expected] of [
    ['4.9.1.0', undefined, undefined], ['4.11.0.4', 'false', undefined],
    ['4.11.0.5', undefined, false], ['4.9.5.0', false, false], ['4.9.5.0', true, true],
  ] as const) {
    const { session, calls } = await fixture(emby, { version, sections: [], config: { ShowSubtitlesOnSkipBack: initial } });
    const { revision, settings } = await session.presentation!({ television: false });
    assert.equal(settings.showSubtitlesOnSkipBack, expected);
    assert.equal(Object.hasOwn(settings, 'showSubtitlesOnSkipBack'), expected !== undefined);
    const save = session.updatePresentation!(revision, { settings: { showSubtitlesOnSkipBack: !expected } });
    if (expected !== undefined) {
      assert.equal((await save).settings.showSubtitlesOnSkipBack, !expected);
    } else {
      await assert.rejects(save, /unsupported/);
      assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
    }
  }
});

test('Jellyfin 13 keeps device settings editable without submitting a restricted account change', async () => {
  const { session, calls } = await fixture(jellyfin, {
    version: '13.0.0', policy: { IsAdministrator: false }, config: { AudioLanguagePreference: 'eng' },
  });
  const model = await session.presentation!({ television: false });
  const { revision, settings } = model;
  assert.equal(model.libraryOrganizationReadOnly, true);
  assert.ok(model.readOnlySettings?.includes('audioLanguage'));
  const form = await session.homeEditor!(revision);
  assert.deepEqual(form.readOnlySettings, model.readOnlySettings);
  assert.ok(!form.readOnlySettings?.includes('useEpisodeImages'));
  assert.equal(form.libraryOrganizationReadOnly, true);
  await assert.rejects(session.updatePresentation!(revision, { groupedViews: [a] }), /forbidden/);
  await assert.rejects(session.updatePresentation!(revision, { settings: {
    audioLanguage: '', useEpisodeImages: !settings.useEpisodeImages,
  } }), /forbidden/);
  assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
  const next = await session.updatePresentation!(revision, { settings: { useEpisodeImages: !settings.useEpisodeImages } });
  assert.equal(next.settings.useEpisodeImages, !settings.useEpisodeImages);
  assert.equal(next.settings.audioLanguage, 'eng');
  assert.equal(next.libraryOrganizationReadOnly, true);
  assert.deepEqual(next.readOnlySettings, model.readOnlySettings);
});

test('Jellyfin 13 loads and rechecks grouping candidates through the user views controller', async () => {
  const { session, calls, config } = await fixture(jellyfin, {
    version: '13.0.0', groups: [{ Id: a, Name: 'Movies' }], policy: { IsAdministrator: true },
  });
  const { revision } = await session.presentation!({ television: false });
  assert.deepEqual((await session.homeEditor!(revision)).groupingOptions, [{ id: a, name: 'Movies', grouped: false }]);
  await session.updatePresentation!(revision, { groupedViews: [a] });
  assert.deepEqual(config.GroupedFolders, [a]);
  assert.deepEqual(calls.filter(call => call.path.endsWith('/GroupingOptions')).map(call => call.path),
    ['UserViews/GroupingOptions', 'UserViews/GroupingOptions']);
});

test('home settings can split merged views using the original libraries without losing inaccessible selections', async () => {
  for (const connect of [mediaManager, jellyfin]) {
    const groups = [{ Id: a, Name: 'Family movies', PrivatePath: 'server-only' }, { Id: b, Name: 'Cinema' }];
    const writes: (string | null)[] = [];
    const { session, config, calls } = await fixture(connect, {
      groups, views: [{ Id: show, Name: 'Movies', CollectionType: 'movies' }], config: { GroupedFolders: [a, b, song] },
      configurationWrite(headers) { writes.push(headers.get('if-match')); },
    });
    const { revision } = await session.presentation!({ television: false });
    await assert.rejects(session.updatePresentation!(revision, { groupedViews: [] }), /configuration-changed/);
    assert.ok(!calls.some(call => call.path.endsWith('/GroupingOptions')));
    const editor = await session.homeEditor!(revision);
    assert.deepEqual(editor.views.map(view => view.id), [show]);
    assert.deepEqual(editor.groupingOptions, [
      { id: a, name: 'Family movies', grouped: true }, { id: b, name: 'Cinema', grouped: true },
    ]);
    await assert.rejects(session.updatePresentation!(revision, { groupedViews: [show] }), /forbidden/);
    await assert.rejects(session.updatePresentation!(revision, { groupedViews: [b, b] }), /request/);
    groups[0]!.Name = 'New name';
    await assert.rejects(session.updatePresentation!(revision, { groupedViews: [b] }), /configuration-changed/);
    groups[0]!.Name = 'Family movies';
    config.GroupedFolders = [a, song];
    await assert.rejects(session.updatePresentation!(revision, { groupedViews: [b] }), /configuration-changed/);
    config.GroupedFolders = [a, b, song];
    const next = await session.updatePresentation!(revision, { groupedViews: [b], excludedViews: [show] });
    assert.deepEqual(config.GroupedFolders, [b, song]);
    assert.deepEqual(config.LatestItemsExcludes, [show, b]);
    assert.equal(config.ProfilePin, 'private-value');
    assert.deepEqual(writes, [connect === mediaManager ? '"account-12"' : null]);
    const restored = await session.homeEditor!(next.revision);
    assert.deepEqual(restored.groupingOptions?.map(row => row.grouped), [false, true]);
    groups.pop();
    await assert.rejects(session.updatePresentation!(next.revision, { groupedViews: [] }), /configuration-changed/);
    assert.equal(writes.length, 1);
  }
});

test('grouping refuses stale native writes, duplicate server IDs and unsupported sources', async () => {
  const { session, config } = await fixture(mediaManager, { configurationWrite: () => new Response(null, { status: 412 }) });
  const { revision } = await session.presentation!({ television: true });
  await session.homeEditor!(revision);
  await assert.rejects(session.updatePresentation!(revision, { groupedViews: [a, b] }), /configuration-changed/);
  assert.equal(config.GroupedFolders, undefined);
  const duplicate = await fixture(jellyfin, { groups: [{ Id: 'a'.repeat(32), Name: 'A' }, { Id: 'A'.repeat(32), Name: 'B' }] });
  const model = await duplicate.session.presentation!({ television: false });
  await assert.rejects(duplicate.session.homeEditor!(model.revision), /response/);
  const other = await fixture(emby);
  const account = await other.session.presentation!({ television: false });
  assert.equal((await other.session.homeEditor!(account.revision)).groupingOptions, undefined);
  await assert.rejects(other.session.updatePresentation!(account.revision, { groupedViews: [] }), /unsupported/);
  assert.ok(!other.calls.some(call => call.path.endsWith('/GroupingOptions') || call.path.endsWith('/Configuration')));
});

test('video shelves request download rights per item and respect a stricter account policy', async () => {
  for (const connect of [jellyfin, mediaManager, emby]) {
    const policy = { EnableContentDownloading: true };
    const { session } = await fixture(connect, {
      policy,
      pager(path, query) {
        const row = query.get('IncludeItemTypes')?.includes('Movie') || path.endsWith('/Similar')
          ? { Type: 'Movie', Name: 'Film' } : showCard;
        const requested = query.get('Fields')?.split(',').includes('CanDownload');
        return Response.json({ Items: [true, false, undefined].map((allowed, index) => ({
          ...row, Id: [episode, song, set][index], ParentId: a, CanDownload: requested ? allowed : undefined,
        })), TotalRecordCount: 3 });
      },
    });
    for (const allowed of [true, false]) {
      policy.EnableContentDownloading = allowed;
      const model = await session.presentation!({ television: false });
      const resume = model.home.sections.find(section => section.kind === 'resume-video')!;
      const lists = [
        (await session.fetchPage!(model.revision, resume.id, 0)).entries,
        (await session.browseMovies!('', 0)).entries,
        (await session.browseMovies!('', 0, true)).entries,
        (await session.nextUp!(0)).entries,
        await session.seasonEpisodes!(show, a),
        (await session.videoExtras!(a, 'similar')).entries,
        (await session.videoExtras!(a, 'genre', 0, { name: 'Drama', domain: 'movie' })).entries,
      ];
      for (const cards of lists) assert.deepEqual(cards.map(card => card.canDownload), [allowed, false, false]);
    }
  }
});

test('only the Emby source asks for the standalone Next Up feed on each library page', async () => {
  for (const connect of [jellyfin, mediaManager, emby]) {
    const { session, calls } = await fixture(connect, {});
    for (const offset of [0, 24]) {
      await session.nextUp!(offset);
      const { path, query } = calls.at(-1)!;
      assert.equal(path, 'Shows/NextUp');
      assert.equal(query.get('LegacyNextUp'), connect === emby ? 'true' : null);
      assert.equal(query.get('UserId'), user);
      assert.equal(query.get('StartIndex'), String(offset));
    }
  }
});

test('Emby jumps to the first card of a whole prefix group in either order without reading other pages', async () => {
  const names = ['Archive', 'Dawn', 'Dusk', '雪山', '雪景'];
  const { session, calls } = await fixture(emby, {
    pager(path, query) {
      assert.equal(query.get('IncludeItemTypes'), 'Movie');
      assert.equal(query.get('ParentId'), a);
      if (path === 'Items/Prefixes') {
        assert.equal(query.get('SortOrder'), 'Ascending');
        assert.equal(query.has('Limit'), false);
        return Response.json([{ Name: 'A' }, { Name: 'D' }, { Name: '雪' }]);
      }
      assert.equal(path, 'Users/' + user + '/Items');
      const lower = query.get('NameStartsWithOrGreater') ?? '';
      const rows = names.filter(name => name >= lower);
      const limit = Number(query.get('Limit')), start = Number(query.get('StartIndex'));
      if (limit === 0) assert.equal(query.get('SortOrder'), 'Ascending');
      else {
        assert.equal(lower, '');
        assert.equal(limit, 1);
      }
      if (query.get('SortOrder') === 'Descending') rows.reverse();
      return Response.json({ Items: rows.slice(start, start + limit).map(Name => ({
        Name, Type: 'Movie', Id: String(names.indexOf(Name) + 1).repeat(32),
      })), TotalRecordCount: rows.length });
    },
  });
  const { revision, library } = await session.presentation!({ television: false });
  const view = library.views.find(item => item.id === a)!;
  assert.equal(view.defaultLandingTab, 'videos');
  await assert.rejects(session.libraryPage!(revision, {
    viewId: a, tab: 'movies', sort: 'title', offset: 0, limit: 1, letter: 'D',
  }), /forbidden/);
  for (const [letter, descending, start, title] of [
    ['D', false, 1, 'Dawn'], ['D', true, 2, 'Dusk'], ['雪', true, 0, '雪景'], ['A', true, 4, 'Archive'],
  ] as const) {
    const before = calls.length;
    const page = await session.libraryPage!(revision, {
      viewId: a, tab: view.defaultLandingTab, sort: 'title', offset: 0, limit: 1, letter, descending, prefixThreshold: 0,
    });
    assert.equal(page.start, start);
    assert.equal(page.entries[0]!.title, title);
    assert.equal(page.total, names.length);
    assert.deepEqual(page.prefixes, ['A', 'D', '雪']);
    const sent = calls.slice(before);
    assert.equal(sent.filter(item => item.path === 'Items/Prefixes').length, 1);
    assert.equal(sent.filter(item => item.query.get('Limit') === '1').length, 1);
  }
});

test('movie grids keep their shelf sort, tie breaker and rating on subsequent pages', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const { session, calls } = await fixture(connect, {
      views: [{ Id: a, Name: 'Films', CollectionType: 'movies', Subviews: ['movies'] }],
      pager(path, query) {
        assert.equal(path, 'Users/' + user + '/Items');
        const rating = connect !== emby || query.get('Fields')?.split(',').includes('CommunityRating');
        return Response.json({ Items: [{ Id: b, Type: 'Movie', Name: 'Upland', TopParentId: a,
          ...(rating && { CommunityRating: 7.5 }) }], TotalRecordCount: 52 });
      },
    });
    const model = await session.presentation!({ television: false });
    const section = model.home.sections.find(row => row.releaseCategory === 'movies' && row.libraryId === a)!;
    const tab = model.library.views[0]!.defaultLandingTab;
    assert.equal(tab, connect === emby ? 'videos' : 'movies');
    for (const [sort, descending, order] of [['rating', true, 'CommunityRating,SortName'],
      ['release', false, 'PremiereDate,SortName'], ['date-added', true, 'DateCreated,SortName'], ['title', true, 'SortName']] as const) {
      await session.fetchPage!(model.revision, section.id, 0, sort, descending);
      const shelf = calls.at(-1)!.query;
      const page = await session.libraryPage!(model.revision, { viewId: a, tab, sort, descending, offset: 48, limit: 4 });
      const grid = calls.at(-1)!.query;
      assert.equal(grid.get('StartIndex'), '48');
      assert.equal(grid.get('Limit'), '4');
      assert.equal(grid.get('SortBy'), order);
      for (const field of ['IncludeItemTypes', 'ParentId', 'SortBy', 'SortOrder', 'IsMissing']) {
        assert.equal(grid.get(field), shelf.get(field), field);
      }
      assert.equal(grid.get('Fields')?.split(',').includes('CommunityRating'), connect === emby && sort === 'rating');
      if (sort === 'rating') assert.equal(page.entries[0]!.communityRating, 7.5);
    }
  }
});

test('series status and episode filters use the advertised source and viewer capabilities', async () => {
  const views = [{ Id: a, Name: 'Shows', CollectionType: 'tvshows' }];
  const series = { viewId: a, tab: 'series', sort: 'release', descending: true, offset: 0, limit: 48 } as const;
  const episodes = { ...series, tab: 'episodes' } as const;
  for (const connect of [jellyfin, mediaManager, emby]) {
    const { session, calls } = await fixture(connect, {
      views, version: connect === emby ? '4.8.11.0' : undefined, config: { DisplayMissingEpisodes: true },
      pager(_path, query) {
        const Items = query.get('IsMissing') === 'true'
          ? [{ ...showCard, ParentIndexNumber: 1, IndexNumber: 2, LocationType: 'Virtual' }] : [];
        return Response.json({ Items, TotalRecordCount: Items.length });
      },
    });
    const { revision, library } = await session.presentation!({ television: false });
    const view = library.views.find(view => view.id === a)!;
    assert.equal(view.multipleSeriesStatuses, connect !== emby);
    await session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['ended'] } });
    assert.equal(calls.at(-1)!.query.get('SeriesStatus'), 'Ended');
    assert.equal(calls.at(-1)!.query.has('MaxPremiereDate'), false);
    assert.equal(calls.at(-1)!.query.get('SortBy'), 'PremiereDate,SortName');
    await session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['continuing'] } });
    assert.equal(calls.at(-1)!.query.get('SeriesStatus'), 'Continuing');
    assert.equal(calls.at(-1)!.query.has('MaxPremiereDate'), false);
    await session.libraryPage!(revision, series);
    assert.ok(calls.at(-1)!.query.has('MaxPremiereDate'));
    await assert.rejects(session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['ended', 'ended'] } }), /request/);
    await assert.rejects(session.libraryPage!(revision, { ...episodes, filters: { seriesStatuses: ['ended'] } }), /request/);
    await assert.rejects(session.libraryPage!(revision, { ...series, filters: { episodeFilters: ['specials'] } }), /request/);
    if (connect === emby) {
      assert.equal(view.episodeFilters, undefined);
      await assert.rejects(session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['ended', 'continuing'] } }), /request/);
      await assert.rejects(session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['unreleased'] } }), /request/);
      await assert.rejects(session.libraryPage!(revision, { ...episodes, filters: { episodeFilters: ['missing'] } }), /request/);
      continue;
    }
    await session.libraryPage!(revision, { ...series, filters: { seriesStatuses: ['continuing', 'unreleased'] } });
    assert.equal(calls.at(-1)!.query.get('SeriesStatus'), 'Continuing,Unreleased');
    assert.equal(calls.at(-1)!.query.has('MaxPremiereDate'), false);
    assert.deepEqual(view.episodeFilters, ['specials', 'missing', 'unaired']);
    for (const [episodeFilters, missing, unaired, season, capped] of [
      [['specials'], 'false', null, '0', true], [['missing'], 'true', 'false', null, true],
      [['unaired'], null, 'true', null, false], [['missing', 'unaired', 'specials'], 'true', null, '0', false],
    ] as const) {
      const page = await session.libraryPage!(revision, { ...episodes, filters: { episodeFilters: [...episodeFilters] } });
      const { query } = calls.at(-1)!;
      assert.deepEqual(['IncludeItemTypes', 'IsMissing', 'IsUnaired', 'ParentIndexNumber'].map(key => query.get(key)),
        ['Episode', missing, unaired, season]);
      assert.equal(query.has('MaxPremiereDate'), capped);
      if (missing === 'true') {
        assert.equal(page.entries[0]!.missing, true);
        assert.equal(page.entries[0]!.playable, false);
      }
    }
  }
  const { session, calls } = await fixture(jellyfin, { views, config: { DisplayMissingEpisodes: false },
    pager: () => Response.json({ Items: [{ ...showCard, LocationType: 'Virtual' }], TotalRecordCount: 1 }) });
  const { revision } = await session.presentation!({ television: false });
  await assert.rejects(session.libraryPage!(revision, { ...episodes, filters: { episodeFilters: ['missing'] } }), /request/);
  const page = await session.libraryPage!(revision, { ...episodes, filters: { episodeFilters: ['unaired'] } });
  assert.equal(calls.at(-1)!.query.get('IsMissing'), 'false');
  assert.deepEqual(page.entries, []);
});

test('a series shelf queries whole shows and shares each library ordering with the grid', async () => {
  for (const connect of [jellyfin, mediaManager, emby]) {
    const { session, calls } = await fixture(connect, {
      version: connect === emby ? '4.8.11.0' : undefined,
      views: [{ Id: a, Name: 'Shows', CollectionType: 'tvshows' }, ...defaults.slice(0, 1)],
      pager(path) {
        return path.endsWith('/Latest') ? Response.json([]) : Response.json({ Items: [
          { Id: show, Type: 'Series', Name: 'A new beginning', TopParentId: a, PremiereDate: '2025-04-04T00:00:00Z', DateCreated: '2025-04-11T08:13:00Z' },
        ], TotalRecordCount: 18 });
      },
    });
    const model = await session.presentation!({ television: false });
    const sections = model.home.sections.filter(s => s.releaseCategory);
    assert.deepEqual(sections.map(s => [s.releaseCategory, s.libraryId]), [['series', a]]);
    assert.equal(model.library.views.find(v => v.id === a)?.defaultLandingTab, 'episodes');
    const page = await session.fetchPage!(model.revision, sections[0]!.id, 0, 'release');
    const { query, path } = calls.at(-1)!;
    assert.ok(path.endsWith('/Items'));
    assert.equal(query.get('ParentId'), a);
    assert.equal(query.get('IncludeItemTypes'), 'Series');
    assert.equal(page.entries[0]!.kind, 'series');
    assert.equal(query.get('SortBy'), 'PremiereDate,SortName');
    assert.equal(query.get('SortOrder'), 'Descending,Ascending');
    assert.equal(query.get('IsMissing'), 'false');
    assert.equal(query.get('IsPlayed'), 'false');
    assert.ok(Math.abs(Date.parse(query.get('MaxPremiereDate')!) - Date.now()) < 10000);
    assert.equal(page.entries[0]!.premiereDate, '2025-04-04T00:00:00Z');
    assert.equal(page.entries[0]!.dateAdded, '2025-04-11T08:13:00Z');
    await session.fetchPage!(model.revision, sections[0]!.id, 12, 'release');
    assert.equal(calls.at(-1)!.query.get('StartIndex'), '12');
    await session.fetchPage!(model.revision, sections[0]!.id, 0, 'date-added');
    assert.equal(calls.at(-1)!.query.get('SortBy'), 'DateCreated,SortName');
    for (const [sort, descending] of [['release', false], ['title', false], ['title', true], ['rating', true], ['date-added', true]] as const) {
      await session.fetchPage!(model.revision, sections[0]!.id, 0, sort, descending);
      const shelf = calls.at(-1)!.query;
      assert.equal(shelf.get('IncludeItemTypes'), 'Series');
      assert.equal(shelf.get('SortOrder')?.split(',')[0], descending ? 'Descending' : 'Ascending');
      await session.libraryPage!(model.revision, { viewId: a, tab: 'series', offset: 0, limit: 48, sort, descending });
      for (const page of [shelf, calls.at(-1)!.query]) {
        assert.equal(page.get('Fields')?.split(',').includes('CommunityRating'), connect === emby && sort === 'rating');
      }
      for (const field of ['IncludeItemTypes', 'ParentId', 'SortBy', 'SortOrder', 'IsMissing']) {
        assert.equal(calls.at(-1)!.query.get(field), shelf.get(field));
      }
    }
    await session.libraryPage!(model.revision, { viewId: a, tab: 'episodes', offset: 0, limit: 48, sort: 'release', descending: true });
    assert.ok(calls.at(-1)!.query.has('MaxPremiereDate'));
    assert.equal(calls.at(-1)!.query.get('IsMissing'), 'false');
    await session.libraryPage!(model.revision, { viewId: a, tab: 'upcoming', offset: 0, limit: 48 });
    assert.equal(calls.at(-1)!.query.has('MaxPremiereDate'), false);
    const merged = await session.presentation!({ television: false, videoShelfLimit: 48 });
    const shelf = merged.home.sections.find(section => section.releaseCategory === 'series')!;
    await session.fetchPage!(merged.revision, shelf.id, 0, 'title', false);
    assert.equal(calls.at(-1)!.query.get('Limit'), '48');
    assert.equal(calls.at(-1)!.query.get('IsPlayed'), 'false');
  }
});

test('folder navigation uses the account preference and requests only direct children', async () => {
  for (const [connect, pref, jump] of [[emby, undefined, true], [emby, false, false], [emby, 'false', false],
    [jellyfin, 'true', false], [mediaManager, 'true', false]] as const) {
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Archive', CollectionType: 'folders' }],
      prefs: { enableAutoFolderJumpThrough: pref },
      pager(_path, query) {
        assert.equal(query.get('ParentId'), a);
        assert.equal(query.has('Recursive'), false);
        const fields = query.get('Fields')!.split(',');
        assert.ok(fields.includes('ChildCount') && !fields.includes('RecursiveItemCount') && !fields.includes('Path'));
        const folder = { Name: 'Cameras', IsFolder: true, Type: 'Folder' };
        return Response.json({ Items: [{ ...folder, Id: b, ChildCount: 0 }, { ...folder, Id: song, ChildCount: 17 },
          { ...folder, Id: show }, { ...folder, Id: episode, ChildCount: -1 }], TotalRecordCount: 4 });
      } });
    const model = await session.presentation!({ television: false });
    assert.equal(model.library.autoJumpSingleFolder, jump);
    const page = await session.libraryPage!(model.revision, { viewId: set, parentId: a, tab: 'folders', offset: 0, limit: 48 });
    assert.deepEqual(page.entries.map(item => [item.kind, item.id, item.childCount]), [
      ['folder', b, 0], ['folder', song, 17], ['folder', show, undefined], ['folder', episode, undefined],
    ]);
    assert.equal(page.total, 4);
    assert.equal(page.next, null);
  }
});

for (const [name, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin]] as const) {
  test(name + ' scopes Next Up to the device account and keeps older shows in the full list', async () => {
    const backend = createMemoryBackend(), storage = createScopedStorage(backend, 'source-test', 'one');
    const { session, calls } = await fixture(connect, { storage, config: { DisplayMissingEpisodes: false } });
    const before = await session.presentation!({ television: false });
    assert.equal(before.settings.maxDaysForNextUp, 365);
    assert.equal(before.settings.enableRewatching, false);
    assert.equal(before.settings.showMissingEpisodes, false);
    assert.equal(before.settings.showSpecialsWithinSeasons, undefined);
    assert.equal(before.library.hideMissingEpisodes, true);
    for (const days of [-1, 0.1, 1001, NaN, Infinity]) {
      await assert.rejects(session.updatePresentation!(before.revision, { settings: { maxDaysForNextUp: days, showMissingEpisodes: true } }), /request/);
    }
    const stale = (await fixture(connect, { storage })).session;
    const original = await stale.presentation!({ television: false });
    const updated = await session.updatePresentation!(before.revision, { settings: { enableRewatching: true, maxDaysForNextUp: 0 } });
    assert.deepEqual(calls.filter(call => call.method === 'POST').map(call => call.path), ['Users/AuthenticateByName']);
    const shelf = updated.home.sections.find(section => section.kind === 'next-up')!;
    const earliest = new Date().toISOString().slice(0, 10);
    await session.fetchPage!(updated.revision, shelf.id, 0);
    const { query } = calls.at(-1)!;
    assert.equal(query.get('EnableRewatching'), 'true');
    const cutoff = query.get('NextUpDateCutoff');
    assert.ok(cutoff === earliest || cutoff === new Date().toISOString().slice(0, 10));
    await session.nextUp!(0);
    assert.equal(calls.at(-1)?.query.get('EnableRewatching'), 'true');
    assert.equal(calls.at(-1)?.query.has('NextUpDateCutoff'), false);
    await assert.rejects(stale.updatePresentation!(original.revision, { settings: { maxDaysForNextUp: 22 } }), /configuration-changed/);
    const restored = await (await fixture(connect, { storage })).session.presentation!({ television: true });
    assert.equal(restored.settings.maxDaysForNextUp, 0);
    assert.equal(restored.settings.enableRewatching, true);
    const other = await (await fixture(connect, { storage: createScopedStorage(backend, 'source-test', 'two') })).session.presentation!({ television: false });
    assert.equal(other.settings.maxDaysForNextUp, 365);
    assert.equal(other.settings.enableRewatching, false);
    const saved = await session.updatePresentation!(updated.revision, { settings: { showMissingEpisodes: true, maxDaysForNextUp: 1000 } });
    assert.equal(saved.library.hideMissingEpisodes, false);
    assert.equal(saved.settings.maxDaysForNextUp, 1000);
    const writes = calls.filter(call => call.path.endsWith('/Configuration') && call.method === 'POST');
    assert.equal(writes.length, 1);
    assert.deepEqual(writes[0]!.body, { DisplayMissingEpisodes: true, LatestItemsExcludes: [b], HidePlayedInLatest: true, ProfilePin: 'private-value' });
  });

  test(name + ' separates ordered navigation, incomplete items, next up and explicit latest parents', async () => {
    const { session, calls } = await fixture(connect);
    const model = await session.presentation!({ television: false });
    assert.deepEqual(model.library.views.map(v => v.id), [b, a, song, set]);
    assert.deepEqual(model.home.sections.filter(s => s.kind === 'latest').map(s => s.libraryId), [a, song]);
    assert.equal(calls.some(req => req.path.endsWith('/Items')), false);
    assert.ok(!JSON.stringify(model).includes('private-value'));
    for (const section of model.home.sections) {
      const page = await session.fetchPage!(model.revision, section.id, 0);
      const { path, query } = calls.at(-1)!;
      if (section.kind === 'resume-video' || section.kind === 'resume-audio' || section.kind === 'resume-book') {
        assert.ok(path.endsWith('/Items/Resume'));
        assert.equal(query.get('MediaTypes'), { 'resume-video': 'Video', 'resume-audio': 'Audio', 'resume-book': 'Book' }[section.kind]);
        assert.equal(query.has('IncludeItemTypes'), false);
        assert.match(query.get('EnableImageTypes')!, /Thumb/);
        if (section.kind === 'resume-video') assert.match(page.entries[0]!.thumbUrl!, /safe-show/);
      } else if (section.kind === 'next-up') {
        assert.equal(query.get('EnableResumable'), 'false');
        assert.equal(query.get('EnableRewatching'), 'false');
        const cutoff = new Date();
        cutoff.setDate(cutoff.getDate() - 365);
        assert.equal(query.get('NextUpDateCutoff'), cutoff.toISOString().slice(0, 10));
      } else if (section.kind === 'latest') {
        assert.equal(page.entries[0]?.title, 'Feature');
        assert.equal(query.get('ParentId'), section.libraryId);
        assert.equal(query.get('IsPlayed'), section.libraryId === a ? 'false' : null);
      }
    }
    await session.libraryPage!(model.revision, { viewId: b, tab: 'movies', offset: 0, limit: 0 });
    assert.equal(calls.at(-1)?.query.get('ParentId'), b);
    assert.equal(calls.at(-1)?.query.has('Limit'), false);
    assert.equal(session.hideFromResume, undefined);
  });

  test(name + ' preserves custom values and all ten slots when editing a single option', async () => {
    const { session, calls, prefs } = await fixture(connect, { prefs: {
      homesection0: 'resume', homesection1: 'resume', homesection3: 'unknown', skipBackLength: 'bad', skipForwardLength: '23500', extra: 'retain',
    } });
    const model = await session.presentation!({ television: true });
    assert.equal(model.settings.skipBackSeconds, 10);
    assert.equal(model.settings.skipForwardSeconds, 23.5);
    assert.equal(model.home.sections[0]?.temporary, true);
    const changed = await session.updatePresentation!(model.revision, { settings: { skipBackSeconds: 12.5 } });
    assert.equal(changed.settings.skipBackSeconds, 12.5);
    assert.equal(prefs.skipBackLength, '12500');
    assert.equal(prefs.skipForwardLength, '23500');
    assert.equal(Object.keys(prefs).filter(key => key.startsWith('homesection')).length, 10);
    assert.equal(prefs.homesection3, 'unknown');
    assert.equal(prefs.extra, 'retain');
    assert.equal(calls.filter(r => r.method === 'POST' && !r.path.includes('Authenticate')).length, 1);
    const edit = await session.homeEditor!(changed.revision);
    assert.equal(edit.blocks.length, 10);
    assert.equal(edit.blocks[3]?.value, 'unknown');
    const output = await session.editHome!(edit.revision, { action: 'replace', values: edit.blocks.map(() => 'none') });
    assert.ok(output.home.allDisabled);
    assert.equal(output.home.sections.length, 1);
    assert.equal(prefs.homesection0, 'none');
    await assert.rejects(session.fetchPage!(model.revision, model.home.sections[0]!.id, 0), /configuration-changed/);
  });
}

for (const [name, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(name + ' saves implicit section defaults once and rejects incomplete or superseded layouts', async () => {
    const { session, calls, prefs } = await fixture(connect, { prefs: {
      homesection0: 'folders', homesection1: 'resume', homesection2: 'experimental', homesection3: 'none',
    } });
    const initial = await session.presentation!({ television: false });
    const edit = await session.homeEditor!(initial.revision);
    assert.deepEqual(edit.blocks.slice(0, 4).map(block => block.value), ['default', 'default', 'unknown', 'none']);
    assert.ok(edit.blocks.every(block => block.implicitDefault));
    const values = edit.blocks.map(row => row.value);
    values[3] = 'default';
    const incomplete = [...values];
    delete incomplete[2];
    await assert.rejects(session.editHome!(edit.revision, { action: 'replace', values: incomplete }), /request/);
    const saved = await session.editHome!(edit.revision, { action: 'replace', values });
    assert.deepEqual([prefs.homesection0, prefs.homesection1, prefs.homesection2, prefs.homesection3], ['', '', 'experimental', '']);
    const reopened = await session.homeEditor!(saved.revision);
    assert.deepEqual(reopened.blocks.map(row => row.value), values);
    prefs.homesection01 = 'future';
    await assert.rejects(session.editHome!(saved.revision, { action: 'replace', values }), /configuration-changed/);
    assert.equal(calls.filter(r => r.method === 'POST' && !r.path.includes('Authenticate')).length, 1);
  });
}

test('older layouts honor aliases and enabled tabs without leaking unplayed episode art or overwriting other preferences', async () => {
  const { session, calls, config } = await fixture(emby, { views: [
    { Id: '8', Guid: b, Name: 'Hidden from latest', CollectionType: 'movies', Subviews: ['movies', 'tags'] },
    { Id: '7', Guid: a, Name: 'Series', CollectionType: 'tvshows', Subviews: ['series', 'episodes'] },
  ], prefs: { ['landing-' + b]: 'studios', 'landing-8': 'tags', ['landing-' + a]: 'shows',
    hideEpisodeSpoilerInfo: 'true', homesection4: 'nextup' } });
  const result = await session.presentation!({ television: false });
  assert.equal(result.home.format, 'fixed');
  assert.equal(result.settings.skipForwardSeconds, 10);
  assert.deepEqual(result.library.views.map(row => row.defaultLandingTab), ['tags', 'series']);
  assert.deepEqual(result.home.sections.filter(row => row.kind === 'latest').map(row => row.libraryId), ['7']);
  const resume = result.home.sections.find(row => row.kind === 'resume-video')!;
  const cards = await session.fetchPage!(result.revision, resume.id, 0);
  assert.equal(calls.at(-1)?.query.get('IncludeNextUp'), 'false');
  assert.doesNotMatch(JSON.stringify(cards), /secret ending|ending-frame/);
  assert.match(cards.entries[0]?.thumbUrl ?? '', /safe-show/);
  assert.equal(cards.entries[0]?.canHideFromResume, true);
  await session.hideFromResume!(episode, true);
  assert.ok(calls.at(-1)?.path.endsWith('/' + episode + '/HideFromResume'));
  assert.equal(calls.at(-1)?.query.get('Hide'), 'true');
  const next = result.home.sections.find(row => row.kind === 'next-up')!;
  await session.fetchPage!(result.revision, next.id, 0);
  assert.equal(calls.at(-1)?.query.get('LegacyNextUp'), 'true');
  const edit = await session.homeEditor!(result.revision);
  assert.equal(edit.blocks.length, 7);
  await session.updatePresentation!(result.revision, { excludedViews: ['7'], landing: { '8': 'videos' } });
  assert.deepEqual(config.LatestItemsExcludes, [a]);
  assert.deepEqual(calls.find(row => row.path.endsWith('/Partial'))?.body, { ['landing-' + b]: 'videos' });
});

test('spoken views round-trip the server tab names and queue only the signed-in album continuation', async () => {
  const album = { Id: '20', Type: 'MusicAlbum', Name: 'Over the passes', SupportsResume: true };
  const part = { Id: '23', Type: 'Audio', Name: 'Pass 1', AlbumId: album.Id, SupportsResume: true, IndexNumber: 1,
    RunTimeTicks: 7_200_000_000, Chapters: [{ StartPositionTicks: 3_600_000_000, Name: 'Descent' }] };
  const second = { ...part, Id: '24', Name: 'Pass 2', IndexNumber: 2 };
  const song = { ...part, Id: '25', AlbumId: '26', SupportsResume: false };
  let next: Row[] = [{ ...second, UserData: { PlaybackPositionTicks: 3_700_000_000 } }];
  const { session, calls, prefs } = await fixture(emby, {
    views: [{ Id: '17', Guid: a, Name: 'Spoken', CollectionType: 'audiobooks', Subviews: ['albums', 'artists', 'genres', 'folders'] },
      { Id: '3', Name: 'Records', CollectionType: 'music' }], prefs: { ['landing-' + a]: 'artists' },
    pager(path, query) {
      const items = path === 'AudioBooks/NextUp' ? next : path === 'Artists' ? [{ Id: '7', Name: 'A. Reader', Type: 'MusicArtist' }]
        : query.has('SearchTerm') ? [part, album, song] : query.get('ParentId') === album.Id ? [part, second]
          : query.get('ParentId') === song.AlbumId ? [song] : query.get('IncludeItemTypes') === 'MusicAlbum,Audio'
            ? [album, part, second, { ...part, Id: '27', AlbumId: undefined, Name: 'A separate book' }] : [part];
      return Response.json({ Items: items, TotalRecordCount: items.length });
    },
  });
  const { revision, library } = await session.presentation!({ television: false });
  const view = library.views.find(view => view.id === '17')!;
  assert.deepEqual(view.tabs, ['audiobooks', 'authors', 'genres', 'folders']);
  assert.equal(view.defaultLandingTab, 'authors');
  const page = (tab: typeof view.tabs[number]) => session.libraryPage!(revision, { viewId: '17', tab, offset: 0, limit: 30 });
  const titles = await page('audiobooks');
  assert.deepEqual(titles.entries.map(item => [item.kind, item.id]), [['album', '20'], ['audiobook', '27']]);
  assert.equal(calls.at(-1)?.query.get('IncludeItemTypes'), 'MusicAlbum,Audio');
  assert.equal((await page('authors')).entries[0]?.kind, 'artist');
  assert.equal(calls.at(-1)?.path, 'Artists');
  assert.equal(calls.at(-1)?.query.get('PersonTypes'), null);
  await page('genres');
  assert.equal(calls.at(-1)?.path, 'MusicGenres');
  const card = (await page('folders')).entries[0]!;
  assert.equal(card.kind, 'audiobook');
  assert.deepEqual(card.chapters, [{ start: 360, title: 'Descent' }]);
  const query = { text: 'Pass', offset: 0, limit: 30 };
  const books = await session.searchCatalog!(revision, { ...query, group: 'books' });
  assert.equal(calls.at(-1)?.query.get('IncludeItemTypes'), 'Book,Audio,MusicAlbum');
  assert.deepEqual(books.entries.map(entry => entry.id), ['23', '20']);
  assert.deepEqual((await session.searchCatalog!(revision, { ...query, excludeGroups: ['books'] })).entries.map(row => row.id), ['25']);
  assert.deepEqual((await session.searchCatalog!(revision, { ...query, excludeGroups: ['songs', 'albums'] })).entries.map(row => row.id), ['23', '20']);
  const tracks = await session.albumTracks!(album.Id);
  assert.deepEqual(tracks.map(track => [track.id, !!track.continueHere, track.position]), [['23', false, 0], ['24', true, 370]]);
  assert.deepEqual(tracks[1]?.chapters, card.chapters);
  const cursor = calls.at(-1)!;
  assert.equal(cursor.path, 'AudioBooks/NextUp');
  assert.equal(cursor.query.get('UserId'), user);
  assert.equal(cursor.query.get('AlbumId'), album.Id);
  assert.equal(cursor.query.get('Limit'), '1');
  next = [song];
  await assert.rejects(session.albumTracks!(album.Id), /response/);
  next = [{ ...part, AlbumId: '26' }];
  await assert.rejects(session.albumTracks!(album.Id), /response/);
  next = [];
  assert.ok(!(await session.albumTracks!(album.Id)).some(track => track.continueHere));
  assert.ok(!(await session.albumTracks!(song.AlbumId))[0]?.isAudiobook);
  assert.notEqual(calls.at(-1)?.path, 'AudioBooks/NextUp');
  await session.updatePresentation!(revision, { landing: { '17': 'audiobooks' } });
  assert.equal(prefs['landing-' + a], 'albums');
});

test('spoken pagination skips long runs of album parts without skipping an independent book or accepting repeated pages', async () => {
  const album = { Id: '20', Type: 'MusicAlbum', Name: 'Sailing', SupportsResume: true };
  const parts = Array.from({ length: 200 }, (_, index) => ({ Id: String(100 + index), Name: 'Part ' + index,
    Type: 'Audio', AlbumId: album.Id, SupportsResume: true }));
  const data = [album, ...parts, { Id: '21', Name: 'Tides', Type: 'Audio', SupportsResume: true },
    { ...album, Id: '22', Name: 'Winter' }];
  const requests: number[][] = [];
  let repeat = false;
  const { session } = await fixture(emby, {
    views: [{ Id: '17', Guid: a, Name: 'Spoken', CollectionType: 'audiobooks', Subviews: ['albums'] }],
    pager(_path, query) {
      const start = Number(query.get('StartIndex')), size = Number(query.get('Limit'));
      requests.push([start, size]);
      return Response.json({ Items: repeat ? parts.slice(0, size) : data.slice(start, start + size), TotalRecordCount: data.length });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const page = (offset: number) => session.libraryPage!(revision, { viewId: '17', tab: 'audiobooks', offset, limit: 2 });
  const first = await page(0);
  assert.deepEqual(first.entries.map(row => row.id), ['20', '21']);
  assert.equal(first.next, 202);
  assert.equal(first.total, undefined);
  assert.deepEqual(requests, Array.from({ length: 7 }, (_, index) => [index * 32, 32]));
  const last = await page(first.next!);
  assert.deepEqual(last.entries.map(row => row.id), ['22']);
  assert.equal(last.next, null);
  repeat = true;
  await assert.rejects(page(0), /response/);
});

test('book views expose playable spoken chapters separately from printed works', async () => {
  for (const connect of [jellyfin, mediaManager]) {
    const { session, calls } = await fixture(connect, { views: [{ Id: a, Name: 'Reading', CollectionType: 'books' }],
      pager: () => Response.json({ Items: [{ Id: b, Type: 'AudioBook', Name: 'Reading', RunTimeTicks: 7_200_000_000,
        UserData: { PlaybackPositionTicks: 3_700_000_000 }, Chapters: [{ StartPositionTicks: 3_600_000_000, Name: 'Return' }] }], TotalRecordCount: 1 }) });
    const model = await session.presentation!({ television: false });
    const [item] = (await session.libraryPage!(model.revision, { viewId: a, tab: 'audiobooks', offset: 0, limit: 24 })).entries;
    assert.equal(calls.at(-1)?.query.get('IncludeItemTypes'), 'AudioBook');
    assert.ok(calls.at(-1)?.query.get('Fields')?.split(',').includes('Chapters'));
    assert.equal(item?.kind, 'audiobook');
    assert.equal(item?.position, 370);
    assert.deepEqual(item?.chapters, [{ start: 360, title: 'Return' }]);
  }
});

test('home media respects excluded parent aliases without hiding explicitly opened libraries', async () => {
  const hidden = 'ABCD1234-FEDC-4321-8888-901234567890';
  const items = [
    { ParentId: b }, { TopParentId: a, CollectionFolderId: b }, { TopParentId: a, ParentId: b },
    { TopParentId: hidden.replaceAll('-', '').toLowerCase() }, { AncestorIds: [show, b] }, { ParentId: a },
  ].map((parent, i) => ({ ...showCard, ...parent, Id: String(i + 10).padStart(32, '0') }));
  for (const connect of [mediaManager, jellyfin]) {
    const { session } = await fixture(connect, {
      config: { LatestItemsExcludes: [b, hidden] },
      pager: () => Response.json({ Items: items, TotalRecordCount: 20 }),
    });
    const model = await session.presentation!({ television: false });
    const resume = model.home.sections.find(section => section.kind === 'resume-video')!;
    const page = await session.fetchPage!(model.revision, resume.id, 0);
    assert.deepEqual(page.entries.map(item => item.id), [items[5]!.Id]);
    assert.equal(page.next, items.length);
    const catalog = await session.libraryPage!(model.revision, { viewId: b, tab: 'movies', offset: 0, limit: 48 });
    assert.equal(catalog.entries.length, items.length);
  }
});

test('home resolves ambiguous parentage before mapping art, without changing pagination or probing known roots', async () => {
  const nested = '8'.repeat(32), unknown = '9'.repeat(32), absent = 'a'.repeat(32);
  const items = [episode, nested, unknown, absent].map(Id => ({ ...showCard, Id, ParentId: show }));
  items.push({ ...showCard, Id: 'b'.repeat(32), ParentId: a }, { ...showCard, Id: 'c'.repeat(32), ParentId: b });
  for (const connect of [mediaManager, jellyfin, emby]) {
    const { session, calls } = await fixture(connect, {
      pager(path, query) {
        if (path.endsWith('/Ancestors')) {
          assert.equal(query.get('UserId'), user);
          const id = path.split('/')[1];
          if (id === absent) return new Response(null, { status: 404 });
          if (id === unknown) return Response.json([{ Id: show }]);
          return Response.json([{ Id: show }, { Id: id === nested ? b : a }]);
        }
        return Response.json({ Items: items, TotalRecordCount: 22 });
      },
    });
    const model = await session.presentation!({ television: false });
    const resume = model.home.sections.find(section => section.kind === 'resume-video')!;
    const page = await session.fetchPage!(model.revision, resume.id, 0);
    assert.deepEqual(page.entries.map(item => item.id), [episode, 'b'.repeat(32)]);
    assert.equal(page.next, items.length);
    assert.deepEqual(calls.filter(call => call.path.endsWith('/Ancestors')).map(call => call.path).sort(),
      [episode, nested, unknown, absent].map(id => 'Items/' + id + '/Ancestors').sort());
  }
});

test('revocation after one preference write prevents all remaining account, display and device changes', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const controller = new AbortController();
    const { session, calls } = await fixture(connect, { configurationWrite() { controller.abort(); } });
    const { revision } = await session.presentation!({ television: false });
    const patch = { settings: { hidePlayedInLatest: false, skipBackSeconds: 15, introSkip: 'automatic' as const } };
    await assert.rejects(session.updatePresentation!(revision, patch, controller.signal), /forbidden|aborted/);
    assert.deepEqual(calls.filter(row => row.method === 'POST' && !row.path.endsWith('/AuthenticateByName')).map(row => row.path),
      ['Users/' + user + '/Configuration']);
    const refreshed = await session.presentation!({ television: false });
    assert.equal(refreshed.settings.hidePlayedInLatest, false);
    assert.equal(refreshed.settings.skipBackSeconds, 10);
    if (connect !== emby) assert.notEqual(refreshed.settings.introSkip, 'automatic');
  }
});

test('dynamic home sections apply their own exclusions independently of account recommendations', async () => {
  const { session } = await fixture(emby, { version: '4.10.0.4',
    views: [{ Id: '7', Guid: a, Name: 'Allowed', CollectionType: 'movies' },
      { Id: '8', Guid: b, Name: 'Excluded', CollectionType: 'movies' }],
    sections: [{ Id: 'first', SectionType: 'items', ExcludedFolders: [a] }, { Id: 'second', SectionType: 'items' }],
    pager: () => Response.json({ Items: [{ ...showCard, ParentId: '7' }, { ...showCard, Id: show, ParentId: '8' }],
      TotalRecordCount: 2 }),
  });
  const model = await session.presentation!({ television: false });
  const [first, second] = model.home.sections;
  assert.deepEqual((await session.fetchPage!(model.revision, first!.id, 0)).entries, []);
  assert.deepEqual((await session.fetchPage!(model.revision, second!.id, 0)).entries.map(item => item.id), [episode]);
});

test('server sections keep stable paging seeds, omit unknown queries and edit only original blocks', async () => {
  const sections = [
    { Id: '0', SectionType: 'items', ViewType: 'spotlight', ScrollDirection: 'Vertical' },
    { Id: '1', SectionType: 'future', ViewType: 'text', TextInfo: { Text: 'Maintenance' } },
    { Id: '2', SectionType: 'future' }, { Id: '3', SectionType: 'latestmedia', ParentId: b },
  ];
  const { session, calls } = await fixture(emby, { version: '4.10.0.4', sections, moveSection(body) {
    sections.splice(body.NewIndex, 0, ...sections.splice(sections.findIndex(row => row.Id === body.Ids[0]), 1));
  } });
  const result = await session.presentation!({ television: false });
  assert.equal(result.home.format, 'dynamic');
  assert.deepEqual(result.home.sections.map(row => row.viewType), ['spotlight', 'text']);
  assert.equal(calls.at(-1)?.query.get('displayMode'), 'mobile,desktop');
  const first = result.home.sections[0]!;
  assert.equal(first.direction, 'vertical');
  await session.fetchPage!(result.revision, first.id, 0);
  await session.fetchPage!(result.revision, first.id, 12);
  await session.fetchPage!(result.revision, result.home.sections[1]!.id, 0);
  const pages = calls.filter(req => req.path.includes('/Sections/'));
  assert.equal(pages.length, 2);
  assert.equal(pages[0]?.query.get('RandomSeed'), pages[1]?.query.get('RandomSeed'));
  const edit = await session.homeEditor!(result.revision);
  assert.equal(edit.blocks.length, 4);
  const moved = await session.editHome!(result.revision, { action: 'move', id: '0', index: 2 });
  assert.deepEqual(calls.find(req => req.path.endsWith('/Move'))?.body, { Ids: ['0'], NewIndex: 2 });
  assert.deepEqual((await session.homeEditor!(moved.revision)).blocks.map(row => row.id), ['1', '2', '0', '3']);
});

test('a successful move response requires the full requested order including unsupported home rows', async () => {
  for (const race of ['ignored', 'missing', 'reordered']) {
    const sections = ['a', 'b', 'c'].map(Id => ({ Id, SectionType: Id === 'b' ? 'future' : 'items' }));
    const { session } = await fixture(emby, { version: '4.10.1.0', sections, moveSection() {
      if (race === 'missing') sections.splice(1, 1);
      if (race === 'reordered') sections.reverse();
    } });
    const { revision } = await session.presentation!({ television: false });
    await session.homeEditor!(revision);
    await assert.rejects(session.editHome!(revision, { action: 'move', id: 'a', index: 2 }), /configuration-changed/);
  }
});

test('editing one dynamic home property preserves provider-owned metadata and exact representations', async () => {
  const saved = { Id: '42', Name: 'My picks', SectionType: 'items', DisplayMode: 'desktop', ViewType: 'banner',
    ImageType: 'Backdrop', ScrollDirection: 'Horizontal', SortBy: 'Random', ItemTypes: ['Audio', 'Movie'],
    CustomName: 'My picks', Query: { TagIds: ['18'], IsFavorite: false, FutureFlag: 'opaque' },
    Monitor: ['markplayed'], ExcludedFolders: [a, 'unlisted'], CardSizeOffset: -1 };
  const primary = { Id: '1', Name: 'My media', SectionType: 'userviews', CardSizeOffset: -1 };
  const { session, calls } = await fixture(emby, { version: '4.10.1.0', sections: [saved, primary] });
  const model = await session.presentation!({ television: false });
  const edit = await session.homeEditor!(model.revision);
  const first = edit.blocks[0]!;
  const writes = () => calls.filter(row => row.method === 'POST' && row.path.endsWith('/HomeSections'));
  const renamed = await session.editHome!(model.revision, { action: 'save', block: { ...first, title: 'Weekend' } });
  assert.deepEqual(writes()[0]?.body, { ...saved, CustomName: 'Weekend' });
  const reopened = await session.homeEditor!(renamed.revision);
  assert.equal(reopened.blocks[1]?.title, undefined);
  await assert.rejects(session.editHome!(reopened.revision, { action: 'save',
    block: { ...reopened.blocks[1]!, excludedLibraries: ['unlisted'] } }), /forbidden/);
  const changed = await session.editHome!(reopened.revision, { action: 'save',
    block: { ...reopened.blocks[1]!, direction: 'vertical' } });
  assert.deepEqual(writes()[1]?.body, { ...primary, ScrollDirection: 'Vertical' });
  const last = await session.homeEditor!(changed.revision);
  await session.editHome!(changed.revision, { action: 'save', block: { ...last.blocks[0]!, excludedLibraries: [b] } });
  assert.deepEqual(writes()[2]?.body, { ...saved, ExcludedFolders: [b, 'unlisted'] });
});

test('server latest sections page past a full first page even when the reported total is the page length', async () => {
  const { session, calls } = await fixture(emby, { version: '4.10.1.0', config: { LatestItemsExcludes: [] },
    sections: [{ Id: 'latestmedia_10', SectionType: 'latestmedia', ParentId: a }], pager(path, query) {
      assert.match(path, /Sections\/latestmedia_10\/Items$/);
      const start = Number(query.get('StartIndex')), count = start === 0 ? 12 : 1;
      return Response.json({ Items: Array.from({ length: count }, (_, i) =>
        ({ Name: 'Film ' + (start + i), Id: String(start + i + 100), Type: 'Movie' })), TotalRecordCount: count });
    } });
  const model = await session.presentation!({ television: false }), row = model.home.sections[0]!;
  const first = await session.fetchPage!(model.revision, row.id, 0);
  assert.equal(first.next, 12);
  assert.equal(first.total, undefined);
  const final = await session.fetchPage!(model.revision, row.id, first.next);
  assert.equal(final.entries[0]!.title, 'Film 12');
  assert.equal(final.next, null);
  const pages = calls.filter(r => r.path.includes('/Sections/'));
  assert.equal(pages[0]?.query.get('RandomSeed'), pages[1]?.query.get('RandomSeed'));
});

test('dynamic home candidates are paged by account, type and editor revision without requiring collection edit rights', async () => {
  const late = Promise.withResolvers<Response>();
  const { session, calls } = await fixture(emby, { version: '4.10.1.0', sections: [], policy: { IsAdministrator: false },
    pager(path, query) {
      if (path === 'MusicGenres') return late.promise;
      assert.equal(path, 'Users/' + user + '/Items');
      assert.equal(query.get('CanEditItems'), null);
      assert.equal(query.get('IncludeItemTypes'), 'BoxSet');
      assert.equal(query.get('SearchTerm'), 'winter');
      return Response.json({ Items: [{ Id: '72', Name: 'Winter stories', Type: 'BoxSet' }], TotalRecordCount: 52, StartIndex: 48 });
    } });
  const { revision } = await session.presentation!({ television: false });
  const browse = () => session.homeCandidates!(revision, { group: 'collection', offset: 48, search: ' winter ' });
  await assert.rejects(browse(), /configuration-changed/);
  await session.homeEditor!(revision);
  const stale = session.homeCandidates!(revision, { group: 'genres', offset: 0, types: ['songs'] });
  assert.equal(calls.at(-1)?.path, 'MusicGenres');
  assert.deepEqual(await browse(), { entries: [{ value: '72', label: 'Winter stories' }], next: 49 });
  await session.homeEditor!(revision);
  late.resolve(Response.json({ Items: [{ Id: '37', Name: 'Jazz' }] }));
  await assert.rejects(stale, /configuration-changed/);
  const save = () => session.editHome!(revision, { action: 'save', block: { id: '', value: 'collection', parentId: '72' } });
  await assert.rejects(save(), /forbidden/);
  await browse();
  await assert.rejects(session.editHome!(revision, { action: 'save', block: { id: '', value: 'playlist', parentId: '72' } }), /forbidden/);
  await save();
  const writes = calls.filter(r => r.method === 'POST' && r.path.endsWith('/HomeSections'));
  assert.deepEqual(writes.map(r => [r.body.SectionType, r.body.ParentId]), [['boxset', '72']]);
});

test('saved label requests are scoped to the current editor and cannot authorize a different block', async () => {
  const sections = [
    { Id: '88', SectionType: 'items', ItemTypes: ['Audio'], Query: { GenreIds: ['6', '7'] } },
    { Id: '89', SectionType: 'playlist', ParentId: '23' },
  ];
  const { session } = await fixture(emby, { version: '4.10.1.0', sections, pager(path, query) {
    assert.equal(query.get('UserId'), user);
    if (path === 'MusicGenres') {
      assert.equal(query.get('IncludeItemTypes'), 'Audio');
      assert.equal(query.has('Ids'), false);
      assert.ok(query.get('OuterIds'));
      return Response.json({ Items: [{ Id: '6', Name: 'Swing' }], TotalRecordCount: 1 });
    }
    assert.equal(path, 'Users/' + user + '/Items');
    assert.equal(query.get('Ids'), '23');
    assert.equal(query.has('OuterIds'), false);
    assert.equal(query.get('IncludeItemTypes'), 'Playlist');
    return Response.json({ Items: [{ Id: '23', Name: 'Morning', Type: 'Playlist' }], TotalRecordCount: 1 });
  } });
  const { revision } = await session.presentation!({ television: false });
  await session.homeEditor!(revision);
  const saved = (ids: string[]) => session.homeCandidates!(revision, { group: 'genres', offset: 0, types: ['songs'], saved: ids });
  await assert.rejects(saved(['23']), /forbidden/);
  await assert.rejects(saved(['6', '6']), /request/);
  await assert.rejects(saved(['7']), /response/);
  assert.deepEqual(await saved(['6', '7']), { entries: [{ value: '6', label: 'Swing' }], next: null });
  assert.deepEqual(await session.homeCandidates!(revision, { group: 'playlist', offset: 0, saved: ['23'] }),
    { entries: [{ value: '23', label: 'Morning' }], next: null });
  await assert.rejects(session.editHome!(revision, { action: 'save', block: { id: '', value: 'playlist', parentId: '23' } }), /forbidden/);
  await assert.rejects(session.editHome!(revision, { action: 'save', block: {
    id: '', value: 'items', criteria: { genres: ['6'] },
  } }), /forbidden/);
  await session.presentation!({ television: true });
  await assert.rejects(saved(['6']), /configuration-changed/);
});

test('dynamic criteria edit only known fields and accept prior selections or a freshly authorized option', async () => {
  const raw = { Id: '94', SectionType: 'items', ItemTypes: ['Audio', 'FutureKind'], SortBy: 'DateCreated', SortOrder: 'Descending',
    Query: { CollectionTypes: ['music', 'other'], TagIds: ['6'], IsPlayed: true, IsFavorite: false, FutureFilter: 'opaque' } };
  const { session, calls } = await fixture(emby, { version: '4.10.1.0', sections: [raw], pager(path, query) {
    assert.equal(path, 'Tags');
    assert.equal(query.get('UserId'), user);
    assert.equal(query.get('IncludeItemTypes'), 'Audio,Movie');
    return Response.json({ Items: [{ Id: '8', Name: 'Rain' }], TotalRecordCount: 1 });
  } });
  const { revision } = await session.presentation!({ television: false });
  const editor = await session.homeEditor!(revision), block = editor.blocks[0]!;
  assert.deepEqual(block.criteria?.types, ['songs']);
  assert.deepEqual(block.criteria?.libraries, ['music']);
  assert.equal(block.criteria?.sort, 'date-added');
  assert.equal(block.criteria?.favorite, false);
  assert.doesNotMatch(JSON.stringify(editor), /FutureKind|FutureFilter|opaque/);
  const save = () => session.editHome!(revision, { action: 'save', block: {
    ...block, criteria: { ...block.criteria, types: ['songs', 'movies'], libraries: ['music', 'movies'], tags: ['6', '8'],
      played: undefined, resumable: true, sort: 'release', descending: false },
  } });
  await assert.rejects(save(), /forbidden/);
  assert.deepEqual(await session.homeCandidates!(revision, { group: 'tags', offset: 0, types: ['songs', 'movies'] }),
    { entries: [{ value: '8', label: 'Rain' }], next: null });
  await save();
  const writes = calls.filter(r => r.method === 'POST' && r.path.endsWith('/HomeSections'));
  assert.deepEqual(writes.map(row => row.body), [{ ...raw, SortBy: 'PremiereDate', SortOrder: 'Ascending',
    ItemTypes: ['FutureKind', 'Audio', 'Movie'], Query: { CollectionTypes: ['other', 'music', 'movies'], TagIds: ['6', '8'],
      IsResumable: true, IsFavorite: false, FutureFilter: 'opaque' } }]);
});

test('late row responses cannot cross a layout revision even when the row ID is reused', async () => {
  const delayed = Promise.withResolvers<Response>();
  const { session } = await fixture(mediaManager, { pager: () => delayed.promise });
  const layout = await session.presentation!({ television: false });
  const first = session.fetchPage!(layout.revision, layout.home.sections[1]!.id, 0);
  await session.presentation!({ television: true });
  delayed.resolve(Response.json({ Items: [showCard] }));
  await assert.rejects(first, /configuration-changed/);
});

test('a retired layout never reads preferences or replaces the next presentation', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const started = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
    let first = true;
    const { session, calls } = await fixture(connect, { async readViews(signal) {
      if (!first) return;
      first = false;
      assert.ok(signal);
      started.resolve(signal);
      await release.promise;
    } });
    const controller = new AbortController();
    const retired = assert.rejects(session.presentation!({ television: false }, controller.signal));
    const transport = await started.promise;
    controller.abort();
    assert.ok(transport.aborted);
    release.resolve();
    await retired;
    assert.equal(calls.some(row => /^(DisplayPreferences|usersettings)\//.test(row.path)), false);
    const current = await session.presentation!({ television: true });
    const count = calls.length;
    await assert.rejects(session.presentation!({ television: false }, controller.signal), /forbidden/);
    assert.equal(calls.length, count);
    await session.fetchPage!(current.revision, current.home.sections[0]!.id, 0);
  }
});

test('home, filter and recommendation cancellation reaches every active read without invalidating the revision', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const transports: AbortSignal[] = [];
    let gate: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    let began: ReturnType<typeof Promise.withResolvers<void>> | undefined;
    const { session } = await fixture(connect, { async pager(path, _query, signal) {
      if (gate) {
        assert.ok(signal);
        transports.push(signal);
        began!.resolve();
        await gate.promise;
      }
      return Response.json(path === 'Movies/Recommendations' || path.endsWith('/Latest') ? [] : { Items: [], TotalRecordCount: 0 });
    } });
    const { revision, home } = await session.presentation!({ television: false });
    const resume = home.sections.find(section => section.kind === 'resume-video')!;
    const scope = { viewId: a, tab: connect === emby ? 'videos' as const : 'movies' as const };
    const operations: ((signal: AbortSignal) => Promise<unknown>)[] = [
      signal => session.fetchPage!(revision, resume.id, 0, undefined, undefined, signal),
      signal => session.libraryFilters!(revision, scope, signal),
      signal => session.libraryPage!(revision, { ...scope, limit: 48, offset: 0 }, signal),
      signal => session.libraryPage!(revision, { viewId: a, tab: 'suggestions', limit: 48, offset: 0 }, signal),
    ];
    for (const read of operations) {
      gate = Promise.withResolvers<void>();
      began = Promise.withResolvers<void>();
      transports.length = 0;
      const owner = new AbortController();
      const cancelled = assert.rejects(read(owner.signal));
      await began.promise;
      await new Promise(resolve => setImmediate(resolve));
      if (read === operations.at(-1)) assert.equal(transports.length, 3);
      owner.abort();
      assert.ok(transports.every(signal => signal.aborted));
      gate.resolve();
      await cancelled;
      gate = undefined;
      assert.deepEqual((await session.fetchPage!(revision, resume.id, 0)).entries, []);
      await assert.rejects(read(owner.signal), /forbidden/);
    }
  }
});

test('cancelling a search reaches each source transport and never authorizes a late history selection', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const started = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
    const { session } = await fixture(connect, { version: connect === emby ? '4.10.1.0' : undefined, sections: [],
      async pager(_path, query, signal) {
        const old = query.get('SearchTerm') === 'Previous';
        if (old) {
          assert.ok(signal);
          started.resolve(signal);
          await release.promise;
        }
        return Response.json({ Items: [{ Id: old ? a : b, Type: 'Movie', Name: 'Film' }], TotalRecordCount: 1 });
      } });
    const { revision } = await session.presentation!({ television: false });
    const search = (text: string, signal?: AbortSignal) =>
      session.searchCatalog!(revision, { text, offset: 0, limit: 20 }, signal);
    const controller = new AbortController();
    const cancelled = assert.rejects(search('Previous', controller.signal));
    const transport = await started.promise;
    controller.abort();
    assert.equal(transport.aborted, true);
    assert.equal((await search('Next')).entries[0]?.id, b);
    release.resolve();
    await cancelled;
    if (connect === emby) {
      await assert.rejects(session.recordSearch!(revision, [a]), /forbidden/);
      await session.recordSearch!(revision, [b]);
    }
  }
});

test('search suggestions and recent selections are scoped to a confirmed revision', async () => {
  const local = await fixture(mediaManager), server = await fixture(emby, { version: '4.10.0.5', sections: [] });
  const a = await local.session.presentation!({ television: false });
  await local.session.searchCatalog!(a.revision, { text: '', offset: 0, limit: 48 });
  assert.equal(local.calls.at(-1)?.query.get('Limit'), '20');
  assert.equal(local.calls.at(-1)?.query.get('SortBy'), 'IsFavoriteOrLiked,Random');
  await assert.rejects(local.session.recordSearch!(a.revision, [episode]), /forbidden/);
  assert.equal(local.session.clearSearchHistory, undefined);
  const b = await server.session.presentation!({ television: false });
  assert.equal(b.search?.empty, 'recent');
  const search = (text = '') => server.session.searchCatalog!(b.revision, { text, offset: 0, limit: 48 });
  const recent = await search();
  assert.equal(server.calls.at(-1)?.query.get('WasSearched'), 'true');
  assert.ok(recent.historyRevision);
  await assert.rejects(server.session.recordSearch!(b.revision, [episode]), /forbidden/);
  assert.equal((await search('beginning')).historyRevision, undefined);
  await server.session.recordSearch!(b.revision, [episode]);
  assert.equal(server.calls.at(-1)?.path, 'Users/' + user + '/SearchedItems');
  assert.deepEqual(server.calls.at(-1)?.body, { Ids: [episode] });
  await assert.rejects(server.session.recordSearch!(b.revision, [show]), /forbidden/);
  const clear = (revision: string, signal?: AbortSignal) => server.session.clearSearchHistory!(b.revision, revision, signal);
  await assert.rejects(clear(recent.historyRevision), /configuration-changed/);
  const previous = await search(), next = await search();
  await assert.rejects(clear(previous.historyRevision!), /configuration-changed/);
  await assert.rejects(clear(next.historyRevision!, AbortSignal.abort()), /forbidden/);
  const actions = await Promise.allSettled([clear(next.historyRevision!), clear(next.historyRevision!)]);
  assert.equal(actions.filter(outcome => outcome.status === 'fulfilled').length, 1);
  await assert.rejects(clear(next.historyRevision!), /configuration-changed/);
  const writes = server.calls.filter(call => call.method === 'POST' && call.path !== 'Users/AuthenticateByName');
  assert.deepEqual(writes.map(row => row.path), ['Users/' + user + '/SearchedItems', 'Users/' + user + '/RecentlySearched/Delete']);
  assert.deepEqual(writes[1]!.body, {});
  const before = server.calls.length;
  await assert.rejects(server.session.searchCatalog!(b.revision, { text: 'https://private.invalid/?key=secret', offset: 0, limit: 48 }), /request/);
  assert.equal(server.calls.length, before);
});

test('reopening Search observes pending changes without replaying a lost clear or blocking typed queries', async () => {
  const clearing = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const pending = Promise.withResolvers<Response>(), reading = Promise.withResolvers<void>();
  const rows = { Items: [showCard], TotalRecordCount: 1 };
  let saved = false, reads = 0;
  const { session, calls } = await fixture(emby, { version: '4.10.0.5', sections: [],
    async historyWrite(path) {
      if (path.endsWith('/SearchedItems')) {
        saved = true;
        return new Response(null, { status: 204 });
      }
      clearing.resolve();
      await finish.promise;
      saved = false;
      throw new TypeError('Connection closed after commit');
    },
    pager(_path, query) {
      if (!query.has('WasSearched')) return Response.json(rows);
      if (++reads === 1) { reading.resolve(); return pending.promise; }
      return Response.json(saved ? rows : { Items: [], TotalRecordCount: 0 });
    } });
  const { revision } = await session.presentation!({ television: false });
  const search = (text = '') => session.searchCatalog!(revision, { text, offset: 0, limit: 20 });
  await search('beginning');
  const opening = search();
  await reading.promise;
  await session.recordSearch!(revision, [episode]);
  pending.resolve(Response.json({ Items: [], TotalRecordCount: 0 }));
  const page = await opening;
  assert.equal(page.entries[0]?.id, episode);
  assert.ok(page.historyRevision);
  const lost = assert.rejects(session.clearSearchHistory!(revision, page.historyRevision), /request/);
  await clearing.promise;
  const reopened = search();
  assert.equal((await search('beginning')).entries[0]?.id, episode);
  assert.equal(reads, 2);
  finish.resolve();
  await lost;
  const empty = await reopened;
  assert.deepEqual(empty.entries, []);
  assert.equal(empty.historyRevision, undefined);
  assert.equal(reads, 3);
  assert.equal(calls.filter(row => row.path.endsWith('/RecentlySearched/Delete')).length, 1);
});

test('only the latest nonempty history page on the same personal session authorizes a clear', async () => {
  const late = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  const rows = { Items: [showCard], TotalRecordCount: 1 };
  let read = 0;
  const options = { version: '4.10.0.5', sections: [] };
  const first = await fixture(emby, { ...options, pager() {
    if (++read === 1) { started.resolve(); return late.promise; }
    return Response.json(read === 2 ? { Items: [], TotalRecordCount: 0 } : rows);
  } });
  const other = await fixture(emby, options);
  const model = () => first.session.presentation!({ television: false });
  const { revision } = await model();
  const query = { text: '', offset: 0, limit: 20 };
  const search = () => first.session.searchCatalog!(revision, query);
  const delayed = search();
  await started.promise;
  assert.equal((await search()).historyRevision, undefined);
  late.resolve(Response.json(rows));
  assert.equal((await delayed).historyRevision, undefined);
  const grant = (await search()).historyRevision!;
  assert.ok(grant);
  const tv = await other.session.presentation!({ television: true });
  await other.session.searchCatalog!(tv.revision, query);
  await assert.rejects(other.session.clearSearchHistory!(tv.revision, grant), /configuration-changed/);
  const updated = await model();
  await assert.rejects(first.session.clearSearchHistory!(updated.revision, grant), /configuration-changed/);
  for (const { calls } of [first, other]) assert.ok(!calls.some(row => row.path.endsWith('/RecentlySearched/Delete')));
});

function originalFile(path: string) {
  if (path === 'Users/' + user + '/Items/' + a) return Response.json({ Id: a, Type: 'Movie', Name: 'Film',
    CanDownload: false, MediaSources: [{ Id: a }, { Id: b }, { Id: episode }] });
  assert.equal(path, 'Users/' + user + '/Items/' + b);
  return Response.json({ Id: b, Type: 'Movie', Name: 'Cut', CanDownload: true });
}

for (const [label, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(label + ' limits metadata editor links to administrators and the requested edition', async () => {
    const film = { Id: a, Name: 'Film', Type: 'Movie', MediaSources: [{ Id: a }, { Id: b }, { Id: set }] };
    for (const IsAdministrator of [false, true]) {
      const { session } = await fixture(connect, { policy: { IsAdministrator }, pager(path) {
        if (path.endsWith('/' + a)) return Response.json(film);
        if (path.endsWith('/' + b)) return Response.json({ ...film, Id: b, Name: 'Edition' });
        if (path.endsWith('/' + set)) return new Response(null, { status: 404 });
        return Response.json({ Items: [film], TotalRecordCount: 1 });
      } });
      await session.presentation!({ television: false });
      assert.equal((await session.details!(a, a)).metadataPage, IsAdministrator ? 'metadata:' + a : undefined);
      const alternate = await session.details!(a, b);
      assert.equal(alternate.metadataPage, IsAdministrator ? 'metadata:' + b : undefined);
      assert.equal(alternate.versionItemId, b);
      const missing = await session.details!(a, set);
      assert.equal(missing.metadataPage, undefined);
      assert.equal(missing.versionItemId, undefined);
    }
  });

  test(label + ' sends the resume validator and credentials only to the original file route', async () => {
    const control = new AbortController();
    let transfers = 0;
    const { session } = await fixture(connect, { pager: originalFile, download(url, init) {
      transfers++;
      assert.equal(url.origin, 'https://home.invalid');
      assert.equal(url.pathname, (connect === emby ? '/base/emby/' : '/base/') + 'Items/' + b + '/Download');
      assert.equal(url.search, '');
      const headers = new Headers(init.headers);
      assert.equal(headers.get('Range'), 'bytes=4096-');
      assert.equal(headers.get('If-Range'), '"v1"');
      assert.ok(headers.get(connect === emby ? 'x-emby-authorization' : 'authorization')?.includes('Token="test-token"'));
      assert.equal(init.redirect, 'error');
      assert.equal(init.cache, 'no-store');
      assert.equal(init.credentials, 'omit');
      assert.equal(init.referrerPolicy, 'no-referrer');
      assert.equal(init.signal, control.signal);
      return new Response('tail', { status: 206 });
    } });
    const request = { signal: control.signal, resume: { offset: 4096, validator: '"v1"' } };
    const response = await session.openDownload!(a, b, request);
    assert.equal(response.status, 206);
    assert.equal(await response.text(), 'tail');
    control.abort();
    await assert.rejects(session.openDownload!(a, b, request), { name: 'AbortError' });
    assert.equal(transfers, 1);
  });

  test(label + ' rechecks the exact stream, file and permission on each grant without reading adjacent cuts', async () => {
    const edition = { Id: set, ItemId: b, Container: 'mp4' };
    const root = { Id: a, Type: 'Movie', Name: 'Original', CanDownload: false };
    const file = { Id: b, Type: 'Movie', Name: 'Alternate', CanDownload: true };
    let sources: Row[] = [edition], current: Row = file, parent: Row = root;
    let transfers = 0, backingReads = 0;
    const controller = new AbortController();
    const { session } = await fixture(connect, {
      pager(path, query, signal) {
        assert.equal(query.size, 0);
        if (path === 'Users/' + user + '/Items/' + a) return Response.json({ ...parent, MediaSources: [{ Id: a }, ...sources, { Id: episode }] });
        assert.equal(path, 'Users/' + user + '/Items/' + b);
        backingReads++;
        if (controller.signal.aborted) assert.fail('Read after cancellation');
        if (current.abort) { controller.abort(); assert.ok(signal?.aborted); }
        return Response.json(current);
      },
      download() { transfers++; return new Response('edition'); },
    });
    const key = connect === emby ? JSON.stringify([b, set]) : b;
    const native = () => session.downloadSource!(a, key, set);
    const resume = () => session.openDownload!(a, key, { signal: controller.signal, mediaSourceId: set,
      resume: { offset: 45, validator: '"cut"' } });
    assert.ok((await native()).url.includes('/Items/' + b + '/Download'));
    assert.equal(await (await resume()).text(), 'edition');
    assert.equal(backingReads, 2);
    for (sources of [[], [{ ...edition, Id: song }], [{ ...edition, ItemId: show }], [edition, { ...edition, Type: 2 }],
      [{ ...edition, RequiresOpening: true }], [{ ...edition, IsInfiniteStream: true }], [{ ...edition, IsEncrypted: true }]]) {
      await assert.rejects(native(), /forbidden/);
      await assert.rejects(resume(), /forbidden/);
    }
    sources = [edition];
    for (const change of [{ CanDownload: false }, { IsRecording: true }, { IsPlaceholder: true }, { IsMissing: true },
      { LocationType: 'Virtual' }, { IsEncrypted: true }, { Id: show }, { PlayAccess: 'None' }]) {
      current = { ...file, ...change };
      await assert.rejects(native(), /forbidden/);
      await assert.rejects(resume(), /forbidden/);
    }
    current = file;
    const reads = backingReads;
    for (const change of [{ Id: show }, { IsRecording: true }, { IsMissing: true }, { Type: 'MusicAlbum' }]) {
      parent = { ...root, ...change };
      await assert.rejects(resume(), /forbidden/);
    }
    assert.equal(backingReads, reads);
    parent = root;
    assert.equal(await (await resume()).text(), 'edition');
    current = { ...file, abort: true };
    await assert.rejects(resume(), { name: 'AbortError' });
    assert.equal(transfers, 2);
  });

  test(label + ' excludes tuner leases, growing files and ambiguous editions from original downloads', async () => {
    const original = { Id: a, RunTimeTicks: 99_000_000, Container: 'mkv' };
    let sources: Row[] = [];
    const { session } = await fixture(connect, { pager(path) {
      assert.ok(path.endsWith('/' + a));
      return Response.json({ Type: 'Movie', Id: a, Name: 'Film', RunTimeTicks: 99_000_000,
        CanDownload: true, MediaSources: sources });
    } });
    for (const flag of [{ IsInfiniteStream: true }, { RequiresOpening: true }, { RequiresClosing: true },
      { LiveStreamId: 'other' }, { Type: 2 }, { Type: 'placeholder' }, { IsPlaceHolder: true }, { IsPlaceholder: true },
      { ItemId: show }, { ItemId: '../other' }, { CanDownload: false }]) {
      sources = [{ ...original, ...flag }];
      const detail = await session.details!(a);
      assert.equal(detail.versions[0]?.downloadable, false, JSON.stringify(flag));
      await assert.rejects(session.downloadSource!(a, a, a), /forbidden/);
    }
    sources = [original, { ...original, Type: 'Placeholder' }];
    assert.equal((await session.details!(a)).versions[0]?.downloadable, false);
    for (sources of [[], [original], [{ ...original, Type: 1 }]]) {
      assert.equal((await session.details!(a)).versions[0]?.downloadable, true);
    }
  });

  test(label + ' keeps the stack and duration bound to the backing item for each edition', async () => {
    const film = { Type: 'Movie', Id: a, Name: 'Film', RunTimeTicks: 2_700_000_000, PartCount: 3,
      MediaSources: [{ Id: a, RunTimeTicks: 900_000_000 }, { Id: set, ItemId: b }, { Id: episode }] };
    const part = { Type: 'Video', Name: 'Continuation', Id: song };
    let response: Row = { Items: [part], TotalRecordCount: 1, StartIndex: 0 };
    const { session, calls } = await fixture(connect, { pager(path) {
      if (path.endsWith('/' + a)) return Response.json(film);
      if (path === 'MediaSegments/' + b) return Response.json({ Items: [{ Type: 'Intro', ItemId: b, StartTicks: 1e7, EndTicks: 6e7 }] });
      if (path.endsWith('/' + b)) return Response.json({ Type: 'Movie', Name: 'Release', Id: b, PartCount: 2, RunTimeTicks: 700_000_000,
        HasSegments: true, CanDownload: true });
      if (path.endsWith('/' + episode)) return Response.json({ Type: 'Movie', Name: 'Single', Id: episode });
      if (path === 'Videos/' + b + '/AdditionalParts') return Response.json(response);
      throw Error('Unexpected request');
    } });
    const movie = await session.details!(a, set);
    assert.equal(movie.versionItemId, b);
    assert.equal(movie.versionId, set);
    if (connect !== emby) assert.deepEqual(movie.segments, [{ kind: 'intro', start: 1, end: 6 }]);
    const edition = movie.versions[1]!;
    assert.equal(edition.downloadable, true);
    assert.equal(movie.versions[0]!.downloadable, false);
    assert.equal(movie.versions[2]!.downloadable, false);
    assert.equal(edition.downloadId, connect === emby ? JSON.stringify([b, set]) : b);
    const grant = await session.downloadSource!(a, edition.downloadId!);
    assert.equal(grant.url, 'https://home.invalid/base/' + (connect === emby ? 'emby/' : '') + 'Items/' + b + '/Download'
      + (connect === emby ? '?mediaSourceId=' + set : ''));
    assert.ok(new Headers(grant.headers).get(connect === emby ? 'x-emby-authorization' : 'authorization')?.includes('Token="test-token"'));
    if (connect === emby) assert.equal(new Headers(grant.headers).get('x-emby-token'), 'test-token');
    await assert.rejects(session.downloadSource!(a, '../other'), /forbidden/);
    await assert.rejects(session.downloadSource!(a, JSON.stringify([b, '../other'])), /forbidden/);
    assert.deepEqual(movie.versions.map(row => [row.partCount, row.duration]), [[3, 90], [2, 70], [undefined, 0]]);
    assert.equal((await session.details!(a, a)).duration, 90);
    assert.equal(calls.some(row => row.path.endsWith('/' + set)), false);
    assert.equal((await session.videoExtras!(b, 'parts')).entries[0]?.id, song);
    for (response of [{ Items: [part], TotalRecordCount: 2 }, { Items: [part], StartIndex: 1 },
      { Items: [{ ...part, Id: b }] }, { Items: [{ ...part, Type: 'Audio' }] }]) {
      await assert.rejects(session.videoExtras!(b, 'parts'), /parts-incomplete/);
    }
  });

  test(label + ' exposes edition tracks and extras without playback and distinguishes unavailable progress', async () => {
    const item = { Type: 'Movie', Id: a, Name: 'Film', PartCount: 2, SpecialFeatureCount: 1, LocalTrailerCount: 1,
      People: [{ Id: show, Name: 'Director', Type: 'Director', PrimaryImageTag: 'portrait' }],
      UserData: { PlaybackPositionTicks: 0, MediaSourceId: b },
      MediaSources: [{ Id: a, Name: 'Main' }, { Id: b, Name: 'Alt', DefaultAudioStreamIndex: 2, DefaultSubtitleStreamIndex: -1, MediaStreams: [
        { Index: 0, Type: 'Video', Width: 3840, Height: 2160, VideoRangeType: 'DOVI', Codec: 'hevc' },
        { Index: 2, Type: 'Audio', Language: 'jpn', Codec: 'ac3', Channels: 6, ChannelLayout: '5.1', Title: 'Audio Media Handler' },
        { Index: 4, Type: 'Subtitle', Language: 'zho', Title: 'zh-Hant.Traditional', Codec: 'ass', IsExternal: true, IsDefault: true },
        { Index: 5, Type: 'Subtitle', Language: 'eng', Title: 'en', Codec: 'srt', IsHearingImpaired: true },
        { Index: 6, Type: 'Subtitle', Language: 'eng', Title: ' en.Team A ', DisplayTitle: 'English (ASS)' },
        { Index: 7, Type: 'Subtitle', Language: 'eng', Title: ' ', DisplayTitle: 'English · Team B' },
        { Index: 8, Type: 'Audio', Codec: 'aac', ChannelLayout: 'stereo', IsDefault: true, DisplayTitle: 'AAC - Stereo - Default' },
        { Index: 9, Type: 'Audio', Codec: 'eac3', ChannelLayout: '5.1', DisplayTitle: 'Dolby Digital Plus + Dolby Atmos - 5.1' },
        { Index: 10, Type: 'Audio', Codec: 'aac', Title: 'Interview - AAC', DisplayTitle: 'Interview - AAC - Stereo' },
      ] }, { Id: set, Name: 'Archive' }] };
    const { session, calls } = await fixture(connect, { pager(path, query) {
      if (path.endsWith('/' + a)) return Response.json(item);
      if (path.endsWith('/' + b)) return Response.json({ ...item, Id: b, UserData: { PlaybackPositionTicks: 150_000_000 } });
      if (path.endsWith('/' + set)) return new Response(null, { status: 404 });
      const video = { Type: 'Video', Id: song, Name: 'Second' };
      if (path === 'Videos/' + b + '/AdditionalParts' || path.endsWith('/Intros')) return Response.json({ Items: [video] });
      if (path.endsWith('/SpecialFeatures') || path.endsWith('/LocalTrailers'))
        return Response.json([{ ...video, Id: episode, PlayAccess: 'None' }, video]);
      if (path.endsWith('/ThemeMedia')) {
        assert.equal(query.get('InheritFromParent'), 'true');
        return Response.json({ ThemeVideosResult: { Items: [video] } });
      }
      throw Error('Unexpected request');
    } });
    const detail = await session.details!(a);
    assert.equal(detail.versionId, b);
    assert.equal(detail.people?.[0]?.role, 'Director');
    assert.equal(detail.versions[1]?.dynamicRange, 'DOVI');
    assert.equal(detail.versions[1]?.partCount, 2);
    assert.deepEqual(detail.versions[1]?.tracks?.map(track => [track.index, track.kind, track.language, track.title,
      track.default, track.channelLayout, track.hearingImpaired]), [
      [2, 'audio', 'jpn', undefined, true, '5.1', false],
      [4, 'subtitle', 'zh-Hant', 'zh-Hant.Traditional', false, undefined, false],
      [5, 'subtitle', 'eng', 'en', false, undefined, true],
      [6, 'subtitle', 'eng', 'en.Team A', false, undefined, false],
      [7, 'subtitle', 'eng', 'English · Team B', false, undefined, false],
      [8, 'audio', undefined, undefined, false, 'stereo', false],
      [9, 'audio', undefined, 'Dolby Digital Plus + Dolby Atmos', false, '5.1', false],
      [10, 'audio', undefined, 'Interview - AAC', false, undefined, false],
    ]);
    assert.deepEqual(detail.versions.map(v => [v.position, v.positionKnown]), [[0, true], [15, true], [0, false]]);
    for (const kind of ['parts', 'intros', 'features', 'trailers', 'themes'] as const) {
      assert.equal((await session.videoExtras!(b, kind)).entries[0]?.id, song);
    }
    assert.equal(calls.some(call => call.path.includes('PlaybackInfo')), false);
    await assert.rejects(session.details!(a, episode), /version-unavailable/);
  });
}

test('supplementary video details keep trailers and features out of the cinema pre-roll', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const { session } = await fixture(connect, { pager(path) {
      if (path.endsWith('/' + a)) return Response.json({ Type: 'Trailer', Id: a, Name: 'Preview' });
      if (path.endsWith('/' + b)) return Response.json({ Type: 'Video', ExtraType: 'BehindTheScenes', Id: b, Name: 'On set' });
      if (path.endsWith('/' + song)) return Response.json({ Type: 'Video', Id: song, Name: 'Film' });
      throw Error('Unexpected request');
    } });
    for (const id of [a, b]) assert.equal((await session.details!(id)).isSupplement, true);
    assert.equal((await session.details!(song)).isSupplement, undefined);
  }
});

test('unsupported sources omit device options and only account-owned episodes settings can be edited', async () => {
  for (const connect of [jellyfin, emby]) {
    const { session, calls } = await fixture(connect, {
      version: connect === jellyfin ? '10.8.13' : '4.9.5.0', config: { DisplaySpecialsWithinSeasons: false },
    });
    const initial = await session.presentation!({ television: false });
    assert.equal(initial.settings.maxDaysForNextUp, undefined);
    assert.equal(initial.settings.enableRewatching, undefined);
    assert.equal(initial.settings.showMissingEpisodes, undefined);
    for (const settings of [{ maxDaysForNextUp: 0 }, { enableRewatching: true }, { showMissingEpisodes: true }]) {
      await assert.rejects(session.updatePresentation!(initial.revision, { settings }), /unsupported/);
    }
    const settings = { showSpecialsWithinSeasons: true };
    if (connect === jellyfin) {
      await assert.rejects(session.updatePresentation!(initial.revision, { settings }), /unsupported/);
      assert.equal(calls.some(row => row.path.endsWith('/Configuration')), false);
    } else {
      const saved = await session.updatePresentation!(initial.revision, { settings });
      assert.equal(saved.library.inlineSpecials, true);
      assert.equal(calls.find(row => row.path.endsWith('/Configuration'))?.body.DisplaySpecialsWithinSeasons, true);
    }
    await session.nextUp!(0);
    const query = calls.at(-1)!.query;
    assert.equal(query.has('EnableRewatching'), false);
    assert.equal(query.has('NextUpDateCutoff'), false);
    assert.equal(query.get('LegacyNextUp'), connect === emby ? 'true' : null);
  }
});

test('missing episode reports retain raw offsets and never grant playback identities or expose hidden artwork', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const report = connect !== jellyfin;
    const { session } = await fixture(connect, { prefs: { hideEpisodeSpoilerInfo: 'true' },
      config: { DisplayMissingEpisodes: !report }, pager(path, query) {
        if (path.endsWith('/' + show)) return Response.json({ Id: show, Type: 'Series', Name: 'Orbit' });
        if (path.endsWith('/Seasons')) return Response.json({ Items: [{ Id: a, Type: 'Season', IndexNumber: 1, Name: 'One' }] });
        assert.equal(path, connect === mediaManager ? 'emby/Shows/Missing' : report ? 'Shows/Missing' : 'Shows/' + show + '/Episodes');
        assert.equal(query.get(report ? 'ParentId' : 'SeasonId'), a);
        assert.equal(query.get('UserId'), user);
        assert.equal(query.get('StartIndex'), '3');
        assert.equal(query.get('Fields'), 'Overview');
        assert.equal(query.get('IncludeSpecials'), report ? 'false' : null);
        assert.equal(query.get('IncludeUnaired'), report ? 'false' : null);
        assert.equal(query.get('IsMissing'), report ? null : 'true');
        assert.equal(query.has('IsUnaired'), false);
        return Response.json({ Items: [
          ...(report ? [] : [{ ...showCard, LocationType: 'Virtual', ParentIndexNumber: 0, IndexNumber: 1 },
            { ...showCard, LocationType: 'Virtual', ParentIndexNumber: 1, IndexNumber: 10, PremiereDate: '2099-12-01T00:00:00Z' }]),
          { ...showCard, Id: report ? undefined : episode, LocationType: 'Virtual', ParentIndexNumber: 1, IndexNumber: 2,
            IndexNumberEnd: 3, PremiereDate: '2002-03-04T00:00:00Z' },
        ], TotalRecordCount: 7 });
      } });
    await session.presentation!({ locale: 'en-US', television: true });
    assert.equal((await session.seriesSeasons!(show)).missingEpisodeScope, 'series-and-season');
    const options = { seasonId: a, includeSpecials: false, includeUnaired: false, offset: 3 };
    const page = await session.missingEpisodes!(show, options);
    assert.equal(page.next, report ? 4 : 6);
    assert.equal(page.entries.length, 1);
    assert.equal(page.entries[0]?.episodeNumberEnd, 3);
    assert.equal(page.entries[0]?.premiereDate, '2002-03-04T00:00:00Z');
    assert.equal(Object.hasOwn(page.entries[0]!, 'id'), false);
    assert.doesNotMatch(JSON.stringify(page), /test-token/);
    if (connect === emby) assert.doesNotMatch(JSON.stringify(page), /ending-frame|secret ending/);
    else assert.equal(page.entries[0]?.overview, showCard.Overview);
    await assert.rejects(session.missingEpisodes!(show, { ...options, offset: -1 }), /request/);
    await assert.rejects(session.missingEpisodes!(show, { ...options, seasonId: '../other' }), /response/);
  }
  const initial = await fixture(emby, { version: '4.8.0.59', pager(path, query) {
    if (path.endsWith('/' + show)) return Response.json({ Id: show, Type: 'Series', Name: 'Orbit' });
    if (path.endsWith('/Seasons')) return Response.json({ Items: [{ Id: a, Type: 'Season', IndexNumber: 1, Name: 'One' }] });
    assert.equal(path, 'Shows/Missing');
    assert.equal(query.get('ParentId'), show);
    return Response.json({ Items: [], TotalRecordCount: 0 });
  } });
  await initial.session.presentation!({ locale: 'en-US', television: false });
  assert.equal((await initial.session.seriesSeasons!(show)).missingEpisodeScope, 'series');
  const all = { includeSpecials: true, includeUnaired: true, offset: 0 };
  await assert.rejects(initial.session.missingEpisodes!(show, { ...all, seasonId: a }), /unsupported/);
  assert.deepEqual(await initial.session.missingEpisodes!(show, all), { entries: [], next: null });
  const legacy = await fixture(emby, { version: '4.8.0.58' });
  await legacy.session.presentation!({ locale: 'en-US', television: false });
  await assert.rejects(legacy.session.missingEpisodes!(show, { includeSpecials: true, includeUnaired: true, offset: 0 }), /unsupported/);
  const hidden = await fixture(jellyfin, { config: { DisplayMissingEpisodes: false } });
  await hidden.session.presentation!({ locale: 'en-US', television: false });
  await assert.rejects(hidden.session.missingEpisodes!(show, { includeSpecials: true, includeUnaired: true, offset: 0 }), /unsupported/);
});

test('specials and multi-episode files retain their order and spoilers require explicit per-request consent', async () => {
  const special = { ...showCard, Id: song, ParentIndexNumber: 0, IndexNumber: 4, AirsBeforeSeasonNumber: 1, AirsBeforeEpisodeNumber: 1 };
  const entry = { ...showCard, ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, SeriesPrimaryImageTag: 'show-poster',
    Chapters: [{ StartPositionTicks: 0, Name: 'secret ending' }], HasThumbnailSet: true };
  let preordered = false;
  const { session } = await fixture(emby, { prefs: { hideEpisodeSpoilerInfo: 'true' },
    config: { DisplaySpecialsWithinSeasons: true }, pager(path, query) {
      if (path.endsWith('/' + episode)) return Response.json(entry);
      if (path.endsWith('/ThumbnailSet')) return Response.json({});
      if (path.endsWith('/' + show)) return Response.json({ Id: show, Type: 'Series', Name: 'Show' });
      assert.match(query.get('EnableImageTypes')!, /Thumb/);
      assert.equal(query.get('EnableImages'), 'true');
      if (path.endsWith('/Seasons')) {
        assert.match(query.get('Fields')!, /ChildCount/);
        assert.match(query.get('Fields')!, /RecursiveItemCount/);
        return Response.json({ Items: [
          { Id: a, Name: 'First', IndexNumber: 1, RecursiveItemCount: 24, UserData: { UnplayedItemCount: 7 } },
          { Id: b, Name: 'Specials', IndexNumber: 0, ChildCount: 2 },
        ] });
      }
      if (path.endsWith('/Episodes')) return Response.json({ Items: query.get('SeasonId') === b ? [special]
        : preordered ? [entry, special] : [entry] });
      if (path.endsWith('/Resume')) {
        assert.equal(query.get('MediaTypes'), 'Video');
        assert.equal(query.has('IncludeItemTypes'), false);
      }
      return Response.json({ Items: [entry], TotalRecordCount: 1 });
    } });
  await session.presentation!({ locale: 'en-US', television: false });
  const series = await session.seriesSeasons!(show);
  assert.deepEqual(series.seasons.map(season => season.episodeCount), [24, 2]);
  assert.equal(series.seasons[0]?.unplayedCount, 7);
  const first = await session.seasonEpisodes!(show, a);
  assert.deepEqual(first.map(row => row.id), [song, episode]);
  assert.equal(first[1]?.episodeNumberEnd, 2);
  preordered = true;
  assert.deepEqual((await session.seasonEpisodes!(show, a)).map(row => row.id), [episode, song]);
  for (const result of [first, await session.nextUp!(0), await session.browseMovies!('', 0, true), await session.details!(episode)]) {
    assert.doesNotMatch(JSON.stringify(result), /secret ending|ending-frame/);
    assert.match(JSON.stringify(result), /safe-show/);
  }
  const revealed = await session.details!(episode, undefined, true);
  assert.equal(revealed.overview, entry.Overview);
  assert.match(revealed.posterUrl!, /ending-frame/);
  assert.doesNotMatch(revealed.posterUrl!, /show-poster/);
  assert.match(revealed.thumbUrl!, /ending-frame/);
  assert.match(revealed.backdropUrl!, /safe-show/);
  assert.equal((await session.details!(episode)).overview, '');
});

test('Jellyfin waits for a consistent membership beyond the first page without replaying the write', async () => {
  const members = Array.from({ length: 41 }, (_, i) => ({ Id: (i + 1).toString(16).padStart(32, '0'), Type: 'Movie', Name: 'Film ' + i }));
  const keep = members[40]!, discard = { Id: b, Type: 'Movie', Name: 'Old' };
  const box = { Id: set, Name: 'Archive', Type: 'BoxSet' };
  let wrote = false, checks = 0;
  const { session, calls } = await fixture(jellyfin, { policy: { IsAdministrator: true },
    membershipWrite() { wrote = true; },
    pager(path, params) {
      if (path.endsWith('/' + set)) {
        if (wrote) checks++;
        return Response.json({ ...box, Etag: checks < 4 ? 'earlier' : 'settled' });
      }
      assert.equal(params.get('ParentId'), set);
      assert.equal(params.has('Ids'), false);
      const offset = Number(params.get('StartIndex'));
      const rows = !wrote || checks === 2 ? [...members, discard] : members;
      return Response.json({ Items: rows.slice(offset, offset + 40), TotalRecordCount: rows.length, StartIndex: offset });
    } });
  const { revision } = await session.presentation!({ television: false });
  await session.editCollection!(revision, { type: 'remove', id: set, index: 41, itemId: b });
  assert.equal(checks, 5);
  assert.equal(calls.filter(item => item.method === 'DELETE').length, 1);
  assert.deepEqual((await session.mediaList!(revision, set, 40)).entries.map(row => row.card.id), [keep.Id]);
});

test('Jellyfin lets a new library settle before committing the first links once', async () => {
  const films = [a, b].map(Id => ({ Id, Name: 'Film', Type: 'Movie' }));
  const box = { Id: set, Name: 'Archive', Type: 'BoxSet', LockData: true };
  let checks = 0, links = false;
  const { session, calls } = await fixture(jellyfin, { version: '10.9.11', views: defaults.slice(0, 3),
    policy: { EnableCollectionManagement: true },
    membershipWrite(method, params) {
      assert.equal(method, 'POST');
      assert.equal(checks, 3);
      assert.equal(params.get('Ids'), a + ',' + b);
      links = true;
    },
    pager(path, params) {
      if (params.get('Ids')) return Response.json({ Items: films });
      if (path.endsWith('/' + set)) {
        return Response.json({ ...box, Etag: ++checks === 1 ? 'before-scan' : 'visible', ChildCount: links ? 2 : 0 });
      }
      assert.equal(params.get('ParentId'), set);
      return Response.json({ Items: links ? films : [], TotalRecordCount: links ? 2 : 0 });
    } });
  const { revision } = await session.presentation!({ television: false });
  assert.deepEqual(await session.editCollection!(revision, { type: 'create', name: box.Name, itemIds: [a, b] }), { id: set });
  assert.equal(checks, 5);
  const writes = calls.filter(item => item.method === 'POST' && item.path.startsWith('Collections'));
  assert.deepEqual(writes.map(item => item.path), ['Collections', 'Collections/' + set + '/Items']);
  assert.deepEqual(Object.fromEntries(writes[0]!.query), { Name: box.Name, IsLocked: 'true' });
  assert.equal(calls.filter(item => item.query.get('Ids') && item.method === 'GET').length, 2);
});

for (const conflict of ['revoked', 'occupied', 'renamed', 'missing-item'] as const) {
  test('Jellyfin leaves the first collection untouched after ' + conflict + ' during creation', async () => {
    const policy = { EnableCollectionManagement: true };
    const film = { Id: a, Name: 'Film', Type: 'Movie' };
    let created = false;
    const { session, calls } = await fixture(jellyfin, { views: defaults.slice(0, 3), policy,
      async collectionWrite() {
        created = true;
        if (conflict === 'revoked') policy.EnableCollectionManagement = false;
        return Response.json({ Id: set });
      },
      pager(path, params) {
        if (params.get('Ids')) return Response.json({ Items: created && conflict === 'missing-item' ? [] : [film] });
        if (path.endsWith('/' + set)) return Response.json({ Id: set, Type: 'BoxSet', Etag: 'active', LockData: true,
          Name: conflict === 'renamed' ? 'Other' : 'Archive' });
        return Response.json({ Items: conflict === 'occupied' ? [film] : [] });
      } });
    const { revision } = await session.presentation!({ television: true });
    await assert.rejects(session.editCollection!(revision, { type: 'create', name: 'Archive', itemIds: [a] }),
      conflict === 'revoked' ? /forbidden/ : /configuration-changed/);
    assert.deepEqual(calls.filter(item => item.method === 'POST').map(item => item.path),
      ['Users/AuthenticateByName', 'Collections']);
  });
}

test('Jellyfin abandons a collection confirmation on revocation and rejects overlapping edits', async () => {
  const abort = new AbortController();
  const reading = Promise.withResolvers<void>();
  const { session, calls } = await fixture(jellyfin, { policy: { IsAdministrator: true },
    pager(path, params) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Type: 'BoxSet', Etag: 'old' });
      if (params.get('Ids') === a) return Response.json({ Items: [{ Id: a, Name: 'Film', Type: 'Movie' }] });
      reading.resolve();
      return Response.json({ Items: [], TotalRecordCount: 0 });
    } });
  const { revision } = await session.presentation!({ television: false });
  const change = { type: 'create' as const, name: 'Archive', itemIds: [a] };
  const pending = session.editCollection!(revision, change, abort.signal);
  await reading.promise;
  await assert.rejects(session.editCollection!(revision, change), /configuration-changed/);
  abort.abort();
  await assert.rejects(pending, /forbidden/);
  assert.deepEqual(calls.filter(item => item.method !== 'GET').map(item => [item.method, item.path]),
    [['POST', 'Users/AuthenticateByName'], ['POST', 'Collections']]);
});

for (const version of ['10.9.11', '10.10.0', '10.10.1']) test('Jellyfin ' + version + ' uses linked entry UUIDs', async () => {
  const { session, calls } = await fixture(jellyfin, { version, pager(path) {
    if (path === 'Users/' + user + '/Items/' + set) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist' });
    if (path.endsWith('/Users/' + user)) return Response.json({ UserId: user, CanEdit: true });
    assert.equal(path, 'Playlists/' + set + '/Items');
    return Response.json({ Items: [{ Type: 'Audio', Name: 'Live', Id: a, PlaylistItemId: b }], TotalRecordCount: 1 });
  } });
  const { revision } = await session.presentation!({ television: false });
  const { entries } = await session.mediaList!(revision, set, 0);
  assert.equal(entries[0]?.canMove, true);
  assert.equal(entries[0]?.removal, 'single');
  const remove = { type: 'remove' as const, id: set, index: 0, entryId: a, itemId: a, confirmAllCopies: false };
  await assert.rejects(session.editPlaylist!(revision, remove), /configuration-changed/);
  await session.editPlaylist!(revision, { ...remove, entryId: b });
  assert.equal(calls.at(-1)?.query.get('EntryIds'), b);
  assert.equal(calls.at(-1)?.method, 'DELETE');
  assert.ok(calls.every(call => call.path !== 'Playlists/' + set));
});

test('list removal requires the displayed standalone target and a single-use account review', async () => {
  for (const connect of [mediaManager, jellyfin, emby]) {
    const conditional = connect === mediaManager, variant = connect === emby;
    const item = { Id: set, Name: 'Travel', Type: 'Playlist', Etag: 'edition', CanDelete: true, Path: 'private' };
    const target = { id: set, title: item.Name, kind: 'playlist' as const, membershipRevision: item.Etag };
    const writes: string[] = [];
    let deleted = false, reject = false, tag = '"one"';
    const { session, calls } = await fixture(connect, {
      pager(path) {
        if (path === 'Users/' + user + '/Items/' + set) return deleted ? new Response(null, { status: 404 }) : Response.json(item);
        assert.equal(path, 'Items/' + set + '/DeleteInfo');
        return Response.json({ Paths: variant ? ['/lists/travel.m3u'] : [] }, { headers: { ETag: tag } });
      },
      deleteItem(path, method, headers) {
        assert.equal(path, 'Items/' + set + (variant ? '/Delete' : ''));
        assert.equal(method, variant ? 'POST' : 'DELETE');
        assert.equal(headers.get('if-match'), conditional ? tag : null);
        writes.push(method);
        if (reject) return new Response(null, { status: 412 });
        deleted = true;
        return new Response(null, { status: 204 });
      },
    });
    const { revision } = await session.presentation!({ television: false });
    const preview = () => session.reviewListDeletion!(revision, target);
    const commit = (review: Awaited<ReturnType<typeof preview>>) => session.deleteMediaList!(revision, review);
    const initial = await preview();
    assert.ok(!JSON.stringify(initial).includes('private'));
    assert.ok(!initial.review.includes(tag));
    if (variant) assert.deepEqual(initial.paths, ['/lists/travel.m3u']);
    await assert.rejects(commit({ ...initial, id: b }), /configuration-changed/);
    await assert.rejects(commit({ ...initial, kind: 'collection' }), /configuration-changed/);
    await assert.rejects(commit({ ...initial, paths: ['other'] }), /configuration-changed/);
    item.Name = 'Replacement';
    await assert.rejects(commit(initial), /configuration-changed/);
    item.Name = 'Travel';
    await assert.rejects(commit(initial), /configuration-changed/);
    const denied = await preview();
    item.CanDelete = false;
    await assert.rejects(commit(denied), /forbidden/);
    item.CanDelete = true;
    const changed = await preview();
    if (conditional) tag = '"two"';
    else item.Path = 'changed';
    await assert.rejects(commit(changed), /configuration-changed/);
    assert.equal(writes.length, 0);
    if (conditional) {
      reject = true;
      const stale = await preview();
      await assert.rejects(commit(stale), /configuration-changed/);
      await assert.rejects(commit(stale), /configuration-changed/);
      assert.equal(writes.length, 1);
      reject = false;
    }
    const current = await preview();
    await commit(current);
    await assert.rejects(commit(current), /configuration-changed/);
    assert.deepEqual(writes, conditional ? ['DELETE', 'DELETE'] : [variant ? 'POST' : 'DELETE']);
    assert.equal(calls.some(row => row.path.endsWith('/DeleteInfo')), connect !== jellyfin);
  }
});

test('playlist settings preserve unlisted grants and never clear hidden or repeated media', async () => {
  const hidden = { UserId: song, CanEdit: false }, other = { UserId: b, CanEdit: true };
  const path = 'Playlists/' + set, profile = 'Users/' + user;
  let grants = [hidden, other, hidden, { ...other, CanEdit: false }], published = false, name = 'Saturday', token = '"one"';
  let reject = false, lost = false, owner = true, writable = true, conflict = false;
  const writes: Row[] = [];
  const { session, calls } = await fixture(mediaManager, {
    playlistWrite(target, body, headers) {
      assert.equal(target, path);
      assert.equal(headers.get('if-match'), token);
      assert.ok(!('Ids' in body));
      writes.push(body);
      if (reject) return new Response(null, { status: 412 });
      if (lost) return new Response(null, { status: 204 });
      grants = body.Users ?? grants;
      published = body.IsPublic ?? published;
      name = body.Name ?? name;
      token = '"' + writes.length + '"';
      return new Response(null, { status: 204 });
    },
    pager(route, query) {
      if (route === profile + '/Items/' + set) return Response.json({ Name: name, Type: 'Playlist', Id: set });
      if (route === path + '/Users/' + user) return Response.json({ UserId: user, CanEdit: writable });
      if (route === path + '/Users') return owner ? Response.json(grants) : new Response(null, { status: 403 });
      if (route === path) return Response.json({ Shares: conflict ? [] : grants, OpenAccess: published, ItemIds: [a, b, a] },
        { headers: { ETag: token } });
      assert.equal(route, 'Users');
      assert.equal(query.get('IsDisabled'), 'false');
      assert.equal(query.has('IsHidden'), false);
      return Response.json([{ Id: user, Name: 'Self' }, { Id: a, Name: 'Chris', Policy: { AuthenticationProviderId: 'private' } },
        { Id: b, Name: 'Rue', Policy: { IsHidden: true } }, { Id: show, Name: 'Disabled', Policy: { IsDisabled: true } }]);
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const read = () => session.playlistSettings!(revision, set);
  const first = await read();
  assert.deepEqual(first, { id: set, revision: '"one"', title: name, public: false,
    recipients: [{ id: song, access: 'read' }, { id: b, name: 'Rue', access: 'edit' }, { id: a, name: 'Chris', access: 'none' }] });
  for (const id of [song, show, user]) await assert.rejects(session.savePlaylistSettings!(revision, {
    expected: first, permissions: [{ id, access: 'edit' }] }), /forbidden/);
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: first,
    permissions: [{ id: a, access: 'edit' }, { id: a, access: 'none' }] }), /forbidden/);
  assert.equal(writes.length, 0);
  const changed = await session.savePlaylistSettings!(revision, { expected: first, public: true, name: '  Encore  ',
    permissions: [{ id: b, access: 'none' }, { id: a, access: 'edit' }] });
  assert.deepEqual(writes, [{ Name: 'Encore', IsPublic: true, Users: [hidden, hidden, { UserId: a, CanEdit: true }] }]);
  assert.equal(changed.revision, '"1"');
  assert.equal(changed.title, 'Encore');
  assert.equal(changed.public, true);
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: first, name: 'Stale' }), /configuration-changed/);
  const changedAgain = await session.savePlaylistSettings!(revision, { expected: changed, permissions: [{ id: song, access: 'none' }] });
  assert.deepEqual(writes[1], { Users: [{ UserId: a, CanEdit: true }] });
  reject = true;
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: changedAgain, public: false }), /configuration-changed/);
  assert.equal(writes.length, 3);
  assert.deepEqual(writes[2], { IsPublic: false });
  reject = false; lost = true;
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: changedAgain, name: 'Lost' }), /configuration-changed/);
  assert.equal(writes.length, 4);
  lost = false; conflict = true;
  await assert.rejects(read(), /configuration-changed/);
  conflict = false; owner = false;
  calls.length = 0;
  const delegated = await read();
  assert.deepEqual(delegated, { id: set, title: 'Encore', revision: '"2"' });
  assert.ok(calls.every(call => call.path !== 'Users'));
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: changedAgain, public: false }), /configuration-changed/);
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: delegated, public: true }), /forbidden/);
  writable = false;
  await assert.rejects(session.savePlaylistSettings!(revision, { expected: delegated, name: 'Changed' }), /forbidden/);
  assert.equal(writes.length, 4);
  writable = true; token = 'W/"weak"';
  await assert.rejects(read(), /response/);
});

for (const version of ['10.10.2', '10.10.7']) test('Jellyfin ' + version + ' reorders without clearing a playlist', async () => {
  const media = [a, b, song, '6'.repeat(32), '7'.repeat(32)];
  let order = [...media], writes = 0, conflict = false, revoke = false;
  const { session } = await fixture(jellyfin, { version, playlistWrite(path) {
    const match = new RegExp('^Playlists/' + set + '/Items/([a-f0-9]+)/Move/(\\d+)$').exec(path);
    assert.ok(match);
    ++writes;
    const source = order.indexOf(match[1]!), index = Number(match[2]);
    assert.ok(source >= 0);
    const before = index > source ? index : Math.max(index - 1, 0);
    const adjusted = order.indexOf(order[before]!) + 1;
    const [item] = order.splice(source, 1);
    if (index >= order.length) order.push(item!);
    else order.splice(adjusted, 0, item!);
    if (conflict) order.reverse();
  }, pager(path, params) {
    if (path.endsWith('/Items/' + set)) return Response.json({ Type: 'Playlist', Id: set, Name: 'Programme' });
    if (path.endsWith('/Users/' + user)) return Response.json({ UserId: user, CanEdit: !revoke || !writes });
    if (path === 'Playlists/' + set) return Response.json({ ItemIds: order });
    assert.equal(path, 'Playlists/' + set + '/Items');
    const start = Number(params.get('StartIndex'));
    return Response.json({ Items: order.slice(start, start + 40).map(Id => ({ Id, Name: 'Song', Type: 'Audio', PlaylistItemId: Id })),
      TotalRecordCount: order.length, StartIndex: start });
  } });
  const { revision } = await session.presentation!({ television: false });
  const move = (index: number, to: number) => session.editPlaylist!(revision,
    { type: 'move', id: set, itemId: order[index]!, index, entryId: order[index]!, to });
  for (const sequence of [media.slice(0, 2), media, Array.from({ length: 44 }, (_, i) => (i + 1).toString(16).padStart(32, '0'))]) {
    const indices = sequence.length > 40 ? [0, 1, 39, 40, 41, 43] : sequence.map((_, i) => i);
    for (const from of indices) for (const to of indices) {
      if (from === to) continue;
      writes = 0;
      order = [...sequence];
      const expected = [...order];
      expected.splice(to, 0, ...expected.splice(from, 1));
      await move(from, to);
      assert.deepEqual(order, expected);
      assert.ok(writes > 0 && writes <= 3);
    }
  }
  order = [...media];
  writes = 0;
  conflict = true;
  await assert.rejects(move(1, 0), /configuration-changed/);
  assert.equal(writes, 1);
  order = [...media];
  writes = 0;
  conflict = false;
  revoke = true;
  await assert.rejects(move(1, 0), /forbidden/);
  assert.equal(writes, 1);
});

test('a reviewed MediaManager addition requires the same strong tag and never retries a refused append', async () => {
  let tag = 'W/"weak"', writes = 0;
  const { session } = await fixture(mediaManager, {
    pager(path) {
      if (path === 'Users/' + user + '/Items/' + set) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist' });
      if (path.endsWith('/Users/' + user)) return Response.json({ UserId: user, CanEdit: true });
      if (path.endsWith('/AddToPlaylistInfo')) return Response.json({ ContainsDuplicates: false, ItemCount: 1 },
        { headers: { ETag: tag } });
      assert.equal(path, 'emby/Playlists/' + set + '/Items');
      return Response.json({ Items: [], TotalRecordCount: 0 });
    },
    playlistWrite(path, body, headers) {
      assert.equal(path, 'emby/Playlists/' + set + '/Items');
      assert.equal(headers.get('if-match'), tag);
      assert.deepEqual(body, { Ids: a, userId: user, SkipDuplicates: true });
      writes++;
      return new Response(null, { status: 412 });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const review = async () => {
    const result = await session.reviewPlaylistAddition!(revision, { id: set, title: 'Encore', itemIds: [a] });
    assert.ok(result && !result.containsDuplicates);
    return result.review;
  };
  const submit = (review: string) => session.editPlaylist!(revision, { type: 'add', id: set,
    itemIds: [a], decision: { review, duplicates: 'skip' } });
  await assert.rejects(review(), /response/);
  tag = '"one"';
  const stale = await review();
  tag = '"two"';
  await assert.rejects(submit(stale), /configuration-changed/);
  assert.equal(writes, 0);
  const current = await review();
  await assert.rejects(submit(current), /configuration-changed/);
  await assert.rejects(submit(current), /configuration-changed/);
  assert.equal(writes, 1);
});

test('a playlist duplicate decision is scoped to the selection, edit grant and current membership', async () => {
  const contents = [a], writes: Row[] = [];
  let allowed = true, edition = 'first';
  const { session } = await fixture(emby, {
    playlistWrite(path, body) {
      assert.equal(path, 'Playlists/' + set + '/Items');
      writes.push(body);
      contents.push(b);
      return Response.json({ ItemAddedCount: 1 });
    },
    pager(path, params) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist', Etag: edition, CanEditItems: allowed });
      if (path.endsWith('/AddToPlaylistInfo')) {
        assert.equal(params.get('Ids'), [a, b].join(','));
        assert.equal(params.get('userId'), user);
        return Response.json({ ContainsDuplicates: true, ItemCount: 2 });
      }
      assert.equal(params.get('ParentId'), set);
      return Response.json({ Items: contents.map((Id, index) => ({ Id, Name: 'Live', Type: 'Audio', ListItemEntryId: 'p' + index })),
        TotalRecordCount: contents.length });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const target = { title: 'Encore', id: set, itemIds: [a, b] };
  const prepare = async () => {
    const summary = await session.reviewPlaylistAddition!(revision, target);
    assert.ok(summary?.containsDuplicates);
    assert.equal(summary.itemCount, 2);
    return { type: 'add' as const, id: set, itemIds: [a, b], decision: { review: summary.review, duplicates: 'skip' as const } };
  };
  const save = (change: Awaited<ReturnType<typeof prepare>>) => session.editPlaylist!(revision, change);
  const swapped = await prepare();
  await assert.rejects(save({ ...swapped, itemIds: [b, a] }), /configuration-changed/);
  const stale = await prepare();
  edition = 'second';
  await assert.rejects(save(stale), /configuration-changed/);
  const revoked = await prepare();
  allowed = false;
  await assert.rejects(save(revoked), /forbidden/);
  allowed = true;
  const older = await prepare();
  await prepare();
  await assert.rejects(save(older), /configuration-changed/);
  assert.equal(writes.length, 0);
  const confirmed = await prepare();
  assert.deepEqual(await save(confirmed), { id: set, addedCount: 1 });
  await assert.rejects(save(confirmed), /configuration-changed/);
  assert.deepEqual(writes, [{ Ids: [a, b].join(','), userId: user, SkipDuplicates: true }]);
});

test('Emby checks every appended occurrence across pages, including album and season expansion, without repeating the write', async () => {
  const existing = Array.from({ length: 39 }, (_, index) => ({ Id: String(100 + index), Type: 'Audio', Name: 'Track ' + index }));
  const song = { Id: '401', AlbumId: '400', Type: 'Audio', Name: 'Overture' };
  const episode = { Id: '501', SeasonId: '500', SeriesId: '499', Type: 'Episode', Name: 'Pilot' };
  let writes = 0, firstPages = 0, secondPages = 0;
  const { session } = await fixture(emby, {
    playlistWrite(path, body) {
      writes++;
      assert.equal(path, 'Playlists/' + set + '/Items');
      assert.equal(body.Ids, '400,401,401,500');
      assert.equal(body.SkipDuplicates, false);
    },
    pager(path, params) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Live', Type: 'Playlist', Etag: writes ? 'new' : 'old', CanEditItems: true });
      assert.ok(params.get('Fields')?.includes('ParentId'));
      const start = Number(params.get('StartIndex'));
      if (writes && start === 0) firstPages++;
      if (start === 40) secondPages++;
      // The first read has only part of the batch. The next one has the
      // correct length but a different song in the second page.
      const suffix = !writes ? [] : firstPages === 1 ? [song] : [
        song, { ...song, Id: '402' }, song, { ...song, Id: firstPages === 2 ? '999' : '401' },
        episode, { ...episode, Id: '502' },
      ];
      // The first complete order still has provisional occurrence IDs,
      // even though all IDs on the first page have already settled.
      const generation = start === 40 && firstPages === 3 ? 2000 : 1000;
      const rows = [...existing, ...suffix].map((row, i) => ({ ...row, ListItemEntryId: String(generation + i) }));
      return Response.json({ Items: rows.slice(start, start + 40), TotalRecordCount: rows.length, StartIndex: start });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  await session.editPlaylist!(revision, { type: 'add', id: set, itemIds: ['400', '401', '401', '500'] });
  assert.equal(firstPages, 5);
  assert.equal(secondPages, 4);
  assert.equal(writes, 1);
});

test('Emby waits for positional playlist handles that change after the first two matching projections', async () => {
  let writes = 0, reads = 0;
  const { session } = await fixture(emby, {
    playlistWrite() { writes++; },
    pager(path) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist', CanEditItems: true });
      if (writes) reads++;
      const items = (writes ? [a, b, a] : [a]).map((Id, index) => ({
        Type: 'Movie', Id, Name: 'Film', PlaylistItemId: String((reads <= 2 ? 501 : 701) + index),
      }));
      return Response.json({ Items: items, TotalRecordCount: items.length });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  await session.editPlaylist!(revision, { type: 'add', id: set, itemIds: [b, a] });
  assert.equal(reads, 5);
  assert.equal(writes, 1);
  await assert.rejects(session.editPlaylist!(revision, {
    type: 'move', id: set, index: 1, entryId: '502', itemId: b, to: 0,
  }), /configuration-changed/);
  assert.equal(writes, 1);
});

test('Emby 4.9 reassigns positional playlist handles after moving a film between duplicates', async () => {
  let writes = 0, reads = 0, grants = 0;
  const { session } = await fixture(emby, {
    playlistWrite(path) {
      writes++;
      assert.equal(path, 'Playlists/' + set + '/Items/502/Move/0');
    },
    pager(path, params) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist', CanEditItems: true });
      if (params.get('Fields') === 'CanDelete') {
        grants++;
        return Response.json({ Items: [{ Id: set, Name: 'Encore', Type: 'Playlist', CanDelete: false }] });
      }
      if (writes) reads++;
      const items = (writes ? [b, a, a] : [a, b, a]).map((Id, index) => ({
        Type: 'Movie', Id, Name: 'Film', PlaylistItemId: String(reads === 1 ? [502, 501, 503][index] : 501 + index),
      }));
      return Response.json({ Items: items, TotalRecordCount: items.length });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const move = { type: 'move' as const, id: set, index: 1, entryId: '502', itemId: b, to: 0 };
  assert.deepEqual(await session.editPlaylist!(revision, move), { id: set });
  assert.equal(reads, 3);
  assert.equal(grants, 0);
  const list = await session.mediaList!(revision, set, 0);
  assert.equal(grants, 1);
  assert.equal(list.canDelete, undefined);
  assert.deepEqual(list.entries.map(row => [row.card.id, row.entryId]), [[b, '501'], [a, '502'], [a, '503']]);
  await assert.rejects(session.editPlaylist!(revision, move), /configuration-changed/);
  assert.equal(grants, 1);
  assert.equal(writes, 1);
});

test('unchanged handles on two copies cannot confirm an Emby playlist move', async () => {
  let writes = 0, reads = 0;
  const { session } = await fixture(emby, {
    playlistWrite() { writes++; },
    pager(path) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Encore', Type: 'Playlist', CanEditItems: true });
      if (writes) reads++;
      const handles = reads < 3 ? ['501', '502'] : ['502', '501'];
      return Response.json({ Items: handles.map(PlaylistItemId => ({
        Id: a, Name: 'Film', Type: 'Movie', PlaylistItemId,
      })), TotalRecordCount: 2 });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  await session.editPlaylist!(revision, { type: 'move', id: set, index: 1, entryId: '502', itemId: a, to: 0 });
  assert.equal(reads, 4);
  assert.equal(writes, 1);
});

test('Emby checks the destination page and rejects a replaced edition before a cross-page move', async () => {
  const ids = Array.from({ length: 42 }, (_, index) => String(100 + index));
  const members = ids.map((Id, index) => ({ Type: 'Audio', Id, Name: 'Track ' + index, ListItemEntryId: String(500 + index) }));
  let edited = false, changeDuringReview = true, reads = 0, writes = 0;
  const { session } = await fixture(emby, {
    playlistWrite(path) {
      writes++;
      assert.equal(path, 'Playlists/' + set + '/Items/539/Move/40');
      edited = true;
      members.splice(40, 0, ...members.splice(39, 1));
    },
    pager(path, params) {
      if (path.endsWith('/' + set)) {
        const Etag = edited || changeDuringReview && reads > 0 ? 'revised' : 'initial';
        return Response.json({ Id: set, Name: 'Live', Type: 'Playlist', Etag, CanEditItems: true });
      }
      reads++;
      const start = Number(params.get('StartIndex'));
      return Response.json({ Items: members.slice(start, start + 40), TotalRecordCount: members.length, StartIndex: start });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const move = { type: 'move' as const, id: set, index: 39, itemId: '139', entryId: '539', to: 40 };
  await assert.rejects(session.editPlaylist!(revision, move), /configuration-changed/);
  assert.equal(writes, 0);
  changeDuringReview = false;
  assert.deepEqual(await session.editPlaylist!(revision, move), { id: set });
  assert.equal(writes, 1);
  assert.equal(members[40]?.Id, '139');
});

test('revoking a slot stops delayed Emby readback and releases its write lock without another request', async t => {
  const controller = new AbortController();
  const checking = Promise.withResolvers<void>();
  let writes = 0, visible = false;
  const { session, calls } = await fixture(emby, {
    playlistWrite() { writes++; },
    pager(path) {
      if (path.endsWith('/' + set)) return Response.json({ Id: set, Name: 'Live', Type: 'Playlist', CanEditItems: true });
      if (writes === 1) checking.resolve();
      const items = visible && writes === 2 ? [{ Id: a, Name: 'Prelude', Type: 'Audio', ListItemEntryId: '101' }] : [];
      return Response.json({ Items: items, TotalRecordCount: items.length });
    },
  });
  const { revision } = await session.presentation!({ television: false });
  const add = { type: 'add' as const, id: set, itemIds: [a] };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const result = session.editPlaylist!(revision, add, controller.signal);
  await checking.promise;
  await new Promise<void>(resolve => setImmediate(resolve));
  const count = calls.length;
  controller.abort();
  await assert.rejects(result, /forbidden/);
  t.mock.timers.tick(10000);
  assert.equal(calls.length, count);
  assert.equal(writes, 1);
  t.mock.timers.reset();
  visible = true;
  await session.editPlaylist!(revision, add);
  assert.equal(writes, 2);
});

test('only an exact Emby playlist permission projection can supply an omitted delete flag', async () => {
  const item: { Id: string; Name: string; Type: string; Etag: string; CanDelete?: boolean; CanEditItems: boolean; LocationType: string } =
    { Id: set, Name: 'Encore', Type: 'Playlist', Etag: 'one', CanEditItems: true, LocationType: 'Virtual' };
  const projected = { ...item, CanDelete: true };
  let queries = 0;
  const { session } = await fixture(emby, { pager(path, params) {
    if (path.endsWith('/Items/' + set)) return Response.json(item);
    if (params.get('Fields') === 'CanDelete') {
      queries++;
      assert.equal(params.get('Ids'), set);
      assert.equal(params.get('IncludeItemTypes'), 'Playlist');
      return Response.json({ Items: [projected] });
    }
    if (path.endsWith('/DeleteInfo')) return Response.json({ Paths: [] });
    return Response.json({ Items: [], TotalRecordCount: 0 });
  } });
  const { revision } = await session.presentation!({ television: false });
  const open = () => session.mediaList!(revision, set, 0);
  const list = await open();
  assert.equal(list.canDelete, true);
  const review = await session.reviewListDeletion!(revision, list);
  projected.Etag = 'two';
  await assert.rejects(session.deleteMediaList!(revision, review), /forbidden/);
  projected.Etag = 'one';
  projected.Id = b;
  assert.ok(!(await open()).canDelete);
  projected.Id = set;
  item.CanDelete = false;
  const previous = queries;
  assert.ok(!(await open()).canDelete);
  assert.equal(queries, previous);
});

test('Emby requires a matching editable playlist when item details omit the write flag', async () => {
  let allowed = true;
  const { session, calls } = await fixture(emby, { pager(path, params) {
    const item = { Id: set, Name: 'Encore', Type: 'Playlist' };
    if (path.endsWith('/Items/' + set)) return Response.json(item);
    if (params.get('IncludeItemTypes') === 'Playlist') {
      assert.equal(params.get('Ids'), set);
      if (params.get('Fields') === 'CanDelete') return Response.json({ Items: [] });
      assert.equal(params.get('CanEditItems'), 'true');
      return Response.json({ Items: [{ ...item, Id: allowed ? set : b }] });
    }
    return Response.json({ Items: [{ Type: 'Audio', Name: 'Live', Id: a, PlaylistItemId: '37' }], TotalRecordCount: 1 });
  } });
  const { revision } = await session.presentation!({ television: false });
  assert.equal((await session.mediaList!(revision, set, 0)).entries[0]?.canRemove, true);
  allowed = false;
  await assert.rejects(session.editPlaylist!(revision, { type: 'add', id: set, itemIds: [a] }), /forbidden/);
  assert.ok(calls.every(call => call.method === 'GET' || call.path === 'Users/AuthenticateByName'));
});

for (const [name, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(name + ' authorizes playlist writes and addresses repeated tracks using provider membership semantics', async () => {
    const native = connect === mediaManager, variant = connect === emby, precise = native || variant;
    const members = (native ? 'emby/' : '') + 'Playlists/' + set + '/Items';
    const handle = (index: number) => native ? 'p' + String(index).padStart(32, '0') : String(index);
    let writable = true, stale = false, missing = false, entryGeneration = 0;
    let order = precise ? [0] : [0, 1, 2], after: number[] | undefined;
    const writes: string[] = [];
    const { session, calls } = await fixture(connect, { playlistWrite(path, body, headers) {
      writes.push(path);
      if (precise) after = body.Ids ? [0, 1, 2] : path.includes('/Move/') ? [0, 2, 1] : [0, 1];
      assert.equal(headers.get('if-match'), native && body.Ids ? '"append-1"' : null);
      if (native && body.Ids) return Response.json({ ItemAddedCount: 2 });
    }, pager(path, params) {
      const accountItems = 'Users/' + user + '/Items', list = 'Playlists/' + set;
      const row = { Id: set, Name: 'Encore', Type: 'Playlist', Etag: 'edition-11', CanEditItems: precise && writable };
      if (path === accountItems + '/' + set) return Response.json(row);
      if (path === accountItems && params.has('IncludeItemTypes')) return Response.json({ Items: [row] });
      if (path === list + '/Users/' + user) return Response.json({ UserId: user, CanEdit: writable });
      if (path === list) return missing ? new Response(null, { status: 404 }) : Response.json({ ItemIds: [a, b, a] });
      if (native && path === 'emby/' + list + '/AddToPlaylistInfo') {
        return Response.json({ ContainsDuplicates: true, ItemCount: 2 }, { headers: { ETag: '"append-1"' } });
      }
      assert.equal(path, variant ? accountItems : members);
      if (variant) { assert.equal(params.get('ParentId'), set); assert.equal(params.get('SortBy'), 'ListItemOrder'); }
      const entries = [a, b, stale ? b : a].map((item, index) => ({ Type: 'Audio', Name: 'Live', Id: item,
        PlaylistItemId: native && !missing ? handle(10 + entryGeneration + index) : item,
        ListItemEntryId: variant ? handle(10 + entryGeneration + index) : undefined }));
      const items = order.map(index => entries[index]);
      if (after) {
        if (after[1] === 2) entryGeneration += 100;
        order = after;
        after = undefined;
      }
      return Response.json({ Items: items, TotalRecordCount: items.length });
    } });
    const { revision } = await session.presentation!({ television: false });
    assert.equal((await session.playlistDirectory!(revision, 0)).entries[0]?.id, set);
    assert.deepEqual(await session.editPlaylist!(revision, { type: 'create', name: ' Encore ', itemIds: [a] }), { id: set });
    const created = calls.at(-1)!;
    assert.equal(variant ? created.query.get('Name') : created.body.Name, 'Encore');
    assert.equal(variant ? created.query.get('Ids') : created.body.Ids[0], a);
    const add = { type: 'add' as const, id: set, itemIds: [b, a] };
    if (native) {
      await assert.rejects(session.editPlaylist!(revision, add), /configuration-changed/);
      const summary = await session.reviewPlaylistAddition!(revision, { ...add, title: 'Encore' });
      assert.ok(summary?.containsDuplicates);
      await session.editPlaylist!(revision, { ...add, decision: { review: summary.review, duplicates: 'keep' } });
    } else await session.editPlaylist!(revision, add);
    const lastWrite = () => calls.findLast(call => call.method !== 'GET')!;
    const added = lastWrite();
    assert.equal(precise ? added.body.Ids : added.query.get('Ids'), b + ',' + a);
    if (precise) assert.equal(added.body.SkipDuplicates, false);
    const list = await session.mediaList!(revision, set, 0);
    assert.deepEqual(list.entries.map(row => row.card.id), [a, b, a]);
    assert.equal(!!list.canMix, !variant);
    assert.deepEqual(list.entries.map(row => row.canMove), [true, true, precise]);
    assert.equal(list.entries[2]?.firstCopyOnly, !precise);
    assert.equal(list.entries[2]?.removal, precise ? 'single' : 'all-copies');
    const beforePlayback = calls.length;
    const playing = await session.mediaList!(revision, set, 0, { playback: true });
    assert.equal(playing.membershipRevision, 'edition-11');
    assert.equal(playing.editable, false);
    assert.deepEqual(playing.entries.map(row => row.entryId), list.entries.map(row => row.entryId));
    assert.ok(playing.entries.every(row => !row.canRemove && !row.canMove));
    assert.deepEqual(calls.slice(beforePlayback).map(call => [call.method, call.path]), [
      ['GET', 'Users/' + user + '/Items/' + set],
      ['GET', variant ? 'Users/' + user + '/Items' : members],
    ]);
    const chosen = { id: set, index: 2, entryId: precise ? handle(12) : a, itemId: a };
    const remove = { ...chosen, type: 'remove' as const, confirmAllCopies: false };
    const move = { ...chosen, type: 'move' as const, to: 1 };
    if (!precise) {
      await assert.rejects(session.editPlaylist!(revision, remove), /configuration-changed/);
      await assert.rejects(session.editPlaylist!(revision, move), /forbidden/);
    }
    await session.editPlaylist!(revision, { ...move, index: precise ? 2 : 0 });
    assert.equal(lastWrite().path, members + '/' + chosen.entryId + '/Move/1');
    const moved = precise ? { ...remove, index: 1, entryId: handle(112) } : remove;
    if (precise) await assert.rejects(session.editPlaylist!(revision, { ...remove, index: 1 }), /configuration-changed/);
    await session.editPlaylist!(revision, { ...moved, confirmAllCopies: !precise });
    assert.equal(lastWrite().query.get('EntryIds'), moved.entryId);
    assert.equal(lastWrite().method, variant ? 'POST' : 'DELETE');
    assert.equal(lastWrite().path, members + (variant ? '/Delete' : ''));
    assert.equal(writes.length, 3);
    if (precise) assert.deepEqual(order, [0, 1]);
    const count = calls.filter(call => call.method !== 'GET').length;
    stale = true;
    await assert.rejects(session.editPlaylist!(revision, { ...remove, confirmAllCopies: true }), /configuration-changed/);
    stale = false; missing = true;
    if (native) {
      const unsafe = await session.mediaList!(revision, set, 0);
      assert.ok(unsafe.entries.every(member => !member.canMove && !member.canRemove));
      assert.ok(calls.every(call => call.path !== 'Playlists/' + set));
    }
    if (!precise) {
      const unknown = await session.mediaList!(revision, set, 0);
      assert.equal(unknown.entries[0]?.canMove, false);
      assert.equal(unknown.entries[0]?.removal, 'possibly-all');
    }
    writable = false;
    await assert.rejects(session.editPlaylist!(revision, { type: 'add', id: set, itemIds: [song] }), /forbidden/);
    await assert.rejects(session.editPlaylist!(revision, { ...remove, confirmAllCopies: true }), /forbidden/);
    await assert.rejects(session.editPlaylist!('expired', { type: 'create', name: 'Outdated', itemIds: [a] }), /configuration-changed/);
    assert.equal(calls.filter(call => call.method !== 'GET').length, count);
  });

  test(name + ' keeps collection writes separate from playlist operations and checks the current visible membership', async () => {
    const variant = connect === emby;
    const policy = { IsAdministrator: variant, EnableCollectionManagement: !variant, IsDisabled: false };
    const films = [a, b].map((Id, index) => ({ Id, Name: 'Film ' + index, Type: 'Movie' }));
    const box = { Id: set, Name: 'Winter & Summer', Type: 'BoxSet', CanEditItems: true };
    let members = films, missing = false;
    const { session, calls } = await fixture(connect, { policy, membershipWrite(method, params) {
      if (method === 'DELETE') members = members.filter(row => row.Id !== params.get('Ids'));
    }, pager(path, params) {
      const base = 'Users/' + user + '/Items';
      if (path === base + '/' + set) return Response.json(box);
      assert.equal(path, base);
      if (params.has('Ids')) {
        const filter = params.get('Ids')!.split(',');
        return Response.json({ Items: missing ? [] : films.filter(row => filter.includes(row.Id)) });
      }
      if (params.has('IncludeItemTypes')) {
        assert.equal(params.get('IncludeItemTypes'), 'BoxSet');
        assert.equal(params.get('SortBy'), 'SortName');
        assert.equal(params.get('Recursive'), 'true');
        assert.equal(params.get('CanEditItems'), variant ? 'true' : null);
        assert.equal(params.get('StartIndex'), '40');
        return Response.json({ Items: [box], TotalRecordCount: 41, StartIndex: 40 });
      }
      assert.equal(params.get('ParentId'), set);
      return Response.json({ Items: members, TotalRecordCount: members.length });
    } });
    const { revision, collectionEditing } = await session.presentation!({ television: false });
    assert.deepEqual(collectionEditing, { onlineMetadata: !variant });
    assert.deepEqual((await session.collectionDirectory!(revision, 40)).entries.map(row => row.id), [set]);
    const create = { type: 'create' as const, itemIds: [a], name: ' Winter & Summer ' };
    const edit = session.editCollection!;
    const lastWrite = () => calls.findLast(call => call.method !== 'GET')!;
    assert.deepEqual(await edit(revision, create), { id: set });
    const created = lastWrite();
    assert.equal(created.path, 'Collections');
    assert.equal(created.method, 'POST');
    assert.equal(created.query.get('Ids'), a);
    assert.equal(created.query.get('Name'), box.Name);
    assert.equal(created.query.get('IsLocked'), variant ? null : 'true');
    assert.equal(created.query.get('userId'), variant ? user : null);
    if (!variant) {
      await edit(revision, { ...create, allowOnlineMetadata: true });
      assert.equal(lastWrite().query.get('IsLocked'), 'false');
    } else await assert.rejects(edit(revision, { ...create, allowOnlineMetadata: true }), /unsupported/);
    const add = { type: 'add' as const, id: set, itemIds: [b] };
    assert.deepEqual(await edit(revision, add), { id: set });
    const added = lastWrite();
    assert.equal(added.path, 'Collections/' + set + '/Items');
    assert.equal(added.method, 'POST');
    if (variant) assert.deepEqual(added.body, { Ids: b, userId: user, SkipDuplicates: null });
    else assert.equal(added.query.get('Ids'), b);
    const opened = await session.mediaList!(revision, set, 0);
    assert.equal(opened.kind, 'collection');
    assert.ok(opened.editable && opened.entries.every(member => !member.canMove && member.canRemove
      && !member.entryId && member.card.canAddToCollection && member.removal === 'single'));
    const remove = { type: 'remove' as const, id: set, itemId: b, index: 1 };
    await edit(revision, remove);
    const removed = lastWrite();
    assert.equal(removed.path, added.path + (variant ? '/Delete' : ''));
    assert.equal(removed.method, variant ? 'POST' : 'DELETE');
    assert.equal(removed.query.get('Ids'), b);
    assert.ok(!removed.query.has('EntryIds'));
    const writes = () => calls.filter(call => call.method !== 'GET').length;
    const count = writes();
    members = [films[1]!, films[0]!];
    await assert.rejects(edit(revision, remove), /configuration-changed/);
    await assert.rejects(session.editPlaylist!(revision, add), /forbidden/);
    await assert.rejects(session.editPlaylist!(revision, { ...remove, entryId: b, confirmAllCopies: true }), /forbidden/);
    await assert.rejects(edit(revision, { ...add, itemIds: [set] }), /forbidden/);
    await assert.rejects(edit(revision, { ...create, itemIds: [a + ',' + b] }), /response/);
    await assert.rejects(edit(revision, { ...create, itemIds: [a, a] }), /response/);
    missing = true;
    await assert.rejects(edit(revision, create), /configuration-changed/);
    missing = false;
    if (variant) {
      box.CanEditItems = false;
      await assert.rejects(edit(revision, add), /forbidden/);
    }
    policy.IsAdministrator = false;
    policy.EnableCollectionManagement = false;
    for (const change of [create, add, remove]) await assert.rejects(edit(revision, change), /forbidden/);
    const denied = await session.presentation!({ television: true });
    assert.equal(denied.collectionEditing, undefined);
    await assert.rejects(session.collectionDirectory!(denied.revision, 0), /forbidden/);
    assert.equal((await session.mediaList!(denied.revision, set, 0)).editable, false);
    await assert.rejects(edit(revision, create), /configuration-changed/);
    assert.equal(writes(), count);
  });

  test(name + ' never submits overlapping list writes or credits the replacement profile for an old collection', async () => {
    const receipt = Promise.withResolvers<Response>(), submitted = Promise.withResolvers<void>();
    const { session, calls } = await fixture(connect, { policy: { IsAdministrator: true },
      pager: () => Response.json({ Items: [{ Id: a, Name: 'Alpine', Type: 'Movie' }] }),
      collectionWrite() { submitted.resolve(); return receipt.promise; } });
    const { revision } = await session.presentation!({ television: false });
    const create = { type: 'create' as const, name: 'Trips', itemIds: [a] };
    const pending = session.editCollection!(revision, create);
    await submitted.promise;
    await assert.rejects(session.editPlaylist!(revision, create), /configuration-changed/);
    await assert.rejects(session.editCollection!(revision, create), /configuration-changed/);
    await session.presentation!({ television: true });
    receipt.resolve(Response.json({ Id: set }));
    await assert.rejects(pending, /configuration-changed/);
    assert.equal(calls.filter(call => call.path === 'Collections').length, 1);
  });
}

for (const [name, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(name + ' excludes individual seasons and episodes without removing shows or changing page offsets', async () => {
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Shows', CollectionType: 'tvshows' }],
      pager(_path, query) {
        assert.equal(query.get('ExcludeItemTypes'), 'Season,Episode');
        return Response.json({ Items: [
          { Id: show, Name: 'Northbound', Type: 'Series' }, { Id: a, Name: 'Winter', Type: 'Season' },
          { Id: episode, Name: 'First snow', Type: 'Episode' },
        ], TotalRecordCount: 6 });
      } });
    const model = await session.presentation!({ television: false });
    const page = await session.searchCatalog!(model.revision, { text: 'North', excludeGroups: ['seasons', 'episodes'], offset: 0, limit: 3 });
    assert.deepEqual(page.entries.map(item => item.kind), ['series']);
    assert.equal(page.next, 3);
  });

  test(name + ' continues full search pages with a zero total and stops on a short page', async () => {
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Shows', CollectionType: 'tvshows' }],
      pager(_path, query) {
        const items = query.get('StartIndex') === '0'
          ? [{ Id: show, Name: 'Northbound', Type: 'Series' }, { Id: a, Name: 'Northbound season', Type: 'Season' }]
          : [{ Id: b, Name: 'Northern lights', Type: 'Series' }];
        return Response.json({ Items: items, TotalRecordCount: 0 });
      } });
    const model = await session.presentation!({ television: false });
    const query = { text: 'North', excludeGroups: ['seasons'], limit: 2 } as const;
    const first = await session.searchCatalog!(model.revision, { ...query, offset: 0 });
    assert.deepEqual(first.entries.map(item => item.id), [show]);
    assert.equal(first.total, undefined);
    assert.equal(first.next, 2);
    const last = await session.searchCatalog!(model.revision, { ...query, offset: first.next });
    assert.deepEqual(last.entries.map(item => item.id), [b]);
    assert.equal(last.next, null);
  });

  test(name + ' keeps the series order and external identity on search cards', async () => {
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Shows', CollectionType: 'tvshows' }],
      pager(_path, query) {
        assert.ok(query.get('Fields')?.split(',').includes('ProviderIds'));
        return Response.json({ Items: [
          { Id: a, Name: 'Winter', Type: 'Series', DisplayOrder: 'dvd', ProviderIds: { Tvdb: '123' } },
          { Id: b, Name: 'Spring', Type: 'Series', ProviderIds: { Tvdb: '234', TmdbEpisodeGroup: 'spring' } },
        ], TotalRecordCount: 2 });
      } });
    const model = await session.presentation!({ television: false });
    const page = await session.searchCatalog!(model.revision, { group: 'series', text: 'in', offset: 0, limit: 48 });
    assert.deepEqual(page.entries.map(item => [item.kind, item.providerIds?.tvdb, item.episodeOrder]), [
      ['series', '123', { kind: 'dvd' }], ['series', '234', { kind: 'group', id: 'spring' }],
    ]);
  });

  test(name + ' uses only the entity-specific MusicBrainz identifier on music cards', async () => {
    const ids = { MusicBrainzArtist: 'Artist', MusicBrainzAlbumArtist: 'Group', MusicBrainzAlbum: 'Release',
      MusicBrainzReleaseGroup: 'Collection', MusicBrainzTrack: 'Track', MusicBrainzRecording: 'Recording' };
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Audio', CollectionType: 'music' }],
      pager(_path, query) {
        assert.ok(query.get('Fields')?.split(',').includes('ProviderIds'));
        return Response.json({ Items: [
          { Id: a, Name: 'Artist', Type: 'MusicArtist', ProviderIds: ids },
          { Id: b, Name: 'Album', Type: 'MusicAlbum', ProviderIds: ids },
          { Id: song, Name: 'Track', Type: 'Audio', ProviderIds: ids },
          { Id: set, Name: 'No track ID', Type: 'Audio', ProviderIds: { MusicBrainzAlbum: 'Release' } },
          { Id: user, Name: 'Conflict', Type: 'MusicAlbum', ProviderIds: { ...ids, MusicBrainz: 'Other' } },
        ], TotalRecordCount: 5 });
      } });
    const model = await session.presentation!({ television: false });
    const page = await session.searchCatalog!(model.revision, { text: 'music', offset: 0, limit: 48 });
    assert.deepEqual(page.entries.map(item => [item.kind, item.providerIds?.musicbrainz]), [
      ['artist', 'artist'], ['album', 'release'], ['track', 'track'], ['track', undefined], ['album', undefined],
    ]);
  });

  test(name + ' searches airings by title and binds program details to the original channel', async () => {
    const row = { Id: a, Name: 'Studio bulletin', Type: 'Program', ChannelId: show, IsNews: true,
      StartDate: '2027-01-03T08:30:00+01:00', EndDate: '2027-01-03T09:30:00+01:00' };
    const channel = { Id: show, Name: 'City station', Type: 'LiveTvChannel', Number: '42' };
    const kind = connect === emby ? 'Program' : 'LiveTvProgram';
    let replaced = false;
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Stations', CollectionType: 'livetv' }],
      pager(path, query) {
        assert.equal(query.get('UserId'), user);
        if (path === 'LiveTv/Programs/' + a) return Response.json({ ...row, Overview: 'The latest local reports.' });
        if (path === 'LiveTv/Channels/' + show) return Response.json(replaced ? { ...channel, Id: b } : channel);
        assert.equal(path, 'Users/' + user + '/Items');
        assert.equal(query.get('SearchTerm'), 'Studio');
        assert.equal(query.get('Recursive'), 'true');
        if (query.has('ExcludeItemTypes')) {
          assert.equal(query.get('ExcludeItemTypes'), kind + ',TvChannel');
          return Response.json({ Items: [{ ...row, Type: 'LiveTvProgram' }, channel], TotalRecordCount: 6 });
        }
        assert.equal(query.get('IncludeItemTypes'), kind);
        assert.equal(query.get('GroupProgramsBySeries'), connect === emby ? 'true' : null);
        return Response.json({ Items: [row, channel], TotalRecordCount: 6 });
      } });
    const model = await session.presentation!({ television: false });
    assert.ok(model.search?.groups.includes('programs'));
    const query = { text: ' Studio ', offset: 0, limit: 2 };
    const page = await session.searchCatalog!(model.revision, { ...query, group: 'programs' });
    assert.deepEqual(page.entries.map(item => [item.kind, item.id, item.channelId]), [['program', a, show]]);
    assert.equal(page.next, 2);
    const entry = await session.programDetails!(a);
    assert.deepEqual(page.entries[0]!.broadcast, { startIso: entry.startIso, endIso: entry.endIso });
    assert.deepEqual(entry.channel, { id: show, name: 'City station', number: '42' });
    assert.equal(entry.overview, 'The latest local reports.');
    assert.equal(entry.category, 'news');
    const excluded = await session.searchCatalog!(model.revision, { ...query, excludeGroups: ['programs', 'channels'] });
    assert.deepEqual([excluded.entries, excluded.next], [[], 2]);
    replaced = true;
    await assert.rejects(session.programDetails!(a), /broadcast-changed/);
    await assert.rejects(session.programDetails!('../elsewhere'), /response/);
  });

  test(name + ' searches photo libraries and keeps album navigation separate from live photo clips', async () => {
    const { session } = await fixture(connect, { views: [{ Id: set, Name: 'Pictures', CollectionType: 'photos' }],
      pager(path, query) {
        assert.equal(path, 'Users/' + user + '/Items');
        assert.equal(query.get('SearchTerm'), 'spring');
        assert.equal(query.get('IncludeItemTypes'), 'Photo,PhotoAlbum');
        assert.equal(query.get('StartIndex'), '4');
        assert.equal(query.get('Limit'), '4');
        return Response.json({ Items: [
          { Id: a, Name: 'Spring', Type: 'PhotoAlbum', IsFolder: true },
          { Id: b, Name: 'Spring lake', Type: 'Photo', MediaType: 'Photo' },
          { Id: episode, Name: 'Spring lake', Type: 'Photo', MediaType: 'Video' },
          { Id: show, Name: 'Spring lake', Type: 'Video' },
        ], TotalRecordCount: 12 });
      } });
    const model = await session.presentation!({ television: false });
    assert.ok(model.search?.groups.includes('photos'));
    const page = await session.searchCatalog!(model.revision, { group: 'photos', text: ' spring ', offset: 4, limit: 4 });
    assert.deepEqual(page.entries.map(item => [item.kind, item.id]), [['photo-album', a], ['photo', b]]);
    assert.equal(page.next, 8);
  });

  test(name + ' keeps photo and album administration scoped to the current account', async () => {
    const album = { Id: set, Name: 'Spring', Type: 'PhotoAlbum' };
    const photo = { Id: a, Name: 'Lake', Type: 'Photo' };
    for (const IsAdministrator of [false, true]) {
      const { session } = await fixture(connect, { policy: { IsAdministrator, EnableSubtitleManagement: true },
        pager: path => Response.json(path.endsWith('/' + a) ? photo :
          { Items: [album, photo, { ...photo, Id: b, IsPlaceHolder: true }], TotalRecordCount: 3 }) });
      await session.presentation!({ television: false });
      const page = await session.browsePhotos!('', 0);
      assert.deepEqual(page.entries.map(item => item.metadataPage),
        IsAdministrator ? ['metadata:' + set, 'metadata:' + a, undefined] : [undefined, undefined, undefined]);
      assert.equal((await session.photo!(a)).metadataPage, IsAdministrator ? 'metadata:' + a : undefined);
    }
  });

  test(name + ' preserves the still image identity, page offset and available exposure data', async () => {
    const still = { Id: a, Name: 'Lake', Type: 'Photo', CameraMake: 'Camera', CameraModel: 'Model', Latitude: 45,
      Longitude: 2, DateCreated: '2021-01-05T05:23:00Z', ShutterSpeed: -1, ExposureTime: 2, Aperture: 0,
      Software: ' ', IsoSpeedRating: 50, FocalLength: 0, Path: 'private', ImageTags: { Primary: 'night & light' } };
    const { session, calls } = await fixture(connect, { pager: (path, query) => {
      if (path === 'Users/' + user + '/Items/' + a || path.endsWith('/' + b)) return Response.json(still);
      assert.equal(query.get('ParentId'), set);
      assert.equal(query.get('Recursive'), 'false');
      assert.equal(query.get('SearchTerm'), 'spring');
      return Response.json({ Items: [still, { ...still, Id: b, MediaType: 'Video' }, { ...still, Id: song, Type: 'Video' }],
        TotalRecordCount: 6 });
    } });
    const page = await session.browsePhotos!(' spring ', 0, set);
    assert.equal(page.next, 3);
    assert.equal(page.entries.length, 1);
    const photo = await session.photo!(a);
    assert.deepEqual(photo, page.entries[0]);
    assert.equal(photo.createdAt, still.DateCreated);
    assert.equal(photo.takenAt, undefined);
    assert.equal(photo.software, undefined);
    assert.equal(photo.focalLengthMm, undefined);
    assert.equal(photo.exposureSeconds, 2);
    assert.equal(photo.shutterSpeedValue, -1);
    assert.equal(photo.apertureValue, 0);
    assert.equal(photo.iso, 50);
    assert.doesNotMatch(JSON.stringify(photo), /private|Latitude|Longitude/);
    const query = new URL(photo.imageUrl).searchParams;
    assert.equal(query.get('MaxWidth'), '4096');
    assert.equal(query.get('tag'), still.ImageTags.Primary);
    assert.equal(new URL(photo.thumbnailUrl!).searchParams.get('tag'), still.ImageTags.Primary);
    still.ImageTags.Primary = 'dawn';
    const updated = await session.photo!(a);
    assert.notEqual(updated.imageUrl, photo.imageUrl);
    assert.notEqual(updated.thumbnailUrl, photo.thumbnailUrl);
    assert.equal(query.get(connect === emby ? 'api_key' : 'ApiKey'), 'test-token');
    await assert.rejects(session.photo!(b), /response/);
    const count = calls.length;
    await assert.rejects(session.photo!('../x'), /request/);
    assert.equal(calls.length, count);
  });
}

test('native transfer credentials target the selected backing original and never enter a playback URL', async () => {
  const { session } = await fixture(mediaManager, { pager: originalFile });
  const grant = await session.downloadSource!(a, b);
  assert.equal(session.downloadRangeHeaders?.removedBytes, 'X-Stream-Stripped-Bytes');
  assert.equal(grant.url, 'https://home.invalid/base/Items/' + b + '/Download');
  assert.match(grant.headers.authorization!, /Token="test-token"/);
  assert.deepEqual(Object.keys(grant.headers), ['authorization']);
  await assert.rejects(session.downloadSource!(a, '../other'), /forbidden/);
  const other = await fixture(jellyfin, { pager: originalFile });
  const granted = await other.session.downloadSource!(a, b, b);
  assert.equal(granted.url, 'https://home.invalid/base/Items/' + b + '/Download');
  assert.match(granted.headers.authorization!, /Token="test-token"/);
  await assert.rejects(other.session.downloadSource!(a, b, a), /forbidden/);
});

for (const [label, connect] of [['MediaManager', mediaManager], ['Jellyfin', jellyfin], ['Emby', emby]] as const) {
  test(label + ' applies segment choices at the correct scope and binds them to the selected edition', async () => {
    const { session, calls, config } = await fixture(connect, {
      pager(path) {
        if (path === 'Users/' + user + '/Items/' + a) return Response.json({ Id: a, Name: 'Film', Type: 'Movie', RunTimeTicks: 1e9,
          HasSegments: true, MediaSources: [{ Id: a }], Chapters: [
            { MarkerType: 'Chapter', Name: 'Opening', StartPositionTicks: 1e7 },
            { MarkerType: 'IntroStart', Name: 'IntroStart#SA', StartPositionTicks: 1e7 },
            { MarkerType: 'Chapter', Name: 'Intro', StartPositionTicks: 3e7 },
            { MarkerType: 'IntroEnd', StartPositionTicks: 6e7 },
            { MarkerType: 'IntroStart', StartPositionTicks: 8e7 },
            { MarkerType: 'Chapter', Name: 'Act one', StartPositionTicks: 12e7 },
            { MarkerType: 'CreditsStart', StartPositionTicks: 7e8 },
          ] });
        if (path.includes('/MediaSegments/') || path.startsWith('MediaSegments/')) return Response.json({ Items: [
          { Type: 'Intro', StartTicks: 1e7, EndTicks: 6e7 }, { Type: 'Outro', StartTicks: 7e8, EndTicks: 12e8 },
          { Type: 'Chapter', StartTicks: 1e8, EndTicks: 2e8 }, { Type: 'Intro', StartTicks: 3e8 },
          { Type: 'Intro', StartTicks: 5e8, EndTicks: 13e8 },
        ] });
        throw Error(path);
      },
    });
    const first = await session.presentation!({ television: false });
    const server = connect === emby;
    assert.equal(first.settings.segmentStorage, server ? 'account' : 'device');
    assert.equal(first.settings.introSkip, 'ask');
    assert.equal(first.settings.outroSkip, server ? 'never' : 'ask');
    assert.equal(first.settings.previewSkip, server ? undefined : 'never');
    await assert.rejects(session.updatePresentation!(first.revision, { settings: { introSkip: 'invalid' as 'never' } }), /request/);
    const updated = await session.updatePresentation!(first.revision, { settings: { introSkip: 'automatic', commercialSkip: 'ask' } });
    assert.equal(updated.settings.introSkip, 'automatic');
    assert.equal(config.IntroSkipMode, server ? 'AutoSkip' : undefined);
    assert.equal(config.CommercialsSkipMode, server ? 'ShowButton' : undefined);
    assert.equal(config.CreditsSkipMode, undefined);
    assert.deepEqual(calls.filter(call => call.method === 'POST' && !call.path.includes('Authenticate')).map(call => call.path),
      server ? ['Users/' + user + '/Configuration'] : []);
    const detail = await session.details!(a);
    assert.equal(detail.playbackSettings?.introSkip, 'automatic');
    if (server) {
      assert.deepEqual(detail.chapters, [{ start: 1, title: 'Opening' }, { start: 3, title: 'Intro' }, { start: 12, title: 'Act one' }]);
      assert.deepEqual(detail.versions[0]?.chapters, detail.chapters);
    }
    assert.deepEqual(detail.segments, [{ kind: 'intro', start: 1, end: 6 },
      { kind: 'outro', start: 70, end: 100, ...(server && { inferredEnd: true }) }]);
  });
}
