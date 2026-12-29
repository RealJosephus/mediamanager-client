import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';
import { libraryEditor } from '../../packages/plugins/source-mediamanager/library-admin.mjs';

const endpoint = 'Library/VirtualFolders';
const page = 'library:Films%3Atype%3A1';
const detail = page + ':type:Movie';
const id = 'a'.repeat(32);
const paths = [{ Path: '/media', Extension: 'retain' }];
const provider = (Name: string, DefaultEnabled = true) => ({ Name, DefaultEnabled });
const getRows = (view: SourceAdminState, id: string) => view.values[id] as Record<string, string>[];

function fixture(initial: Record<string, unknown> = {}, short = false) {
  const options: Record<string, unknown> = { TypeOptions: [], PathInfos: paths, EnableRealtimeMonitor: false,
    MetadataSavers: null, AllowEmbeddedSubtitles: 'AllowAll', DisabledLocalMetadataReaders: [], DisabledSubtitleFetchers: ['Unavailable', 'Two'],
    SubtitleFetcherOrder: ['Two', 'Removed', 'One'], CustomTagDelimiters: [' / '], DelimiterWhitelist: [], ...initial };
  const catalog = {
    MetadataSavers: [provider('NFO'), provider('Extra', false)], MetadataReaders: [provider('NFO')],
    SubtitleFetchers: [provider('One'), provider('Two')], MediaSegmentProviders: [provider('Chapters')],
    ...(short ? { LyricsFetchers: [provider('Local')] } : { LyricFetchers: [provider('Local')] }),
    TypeOptions: [{ Type: 'Movie', MetadataFetchers: [provider('Movie A'), provider('Movie B', false)],
      ImageFetchers: [provider('Image A', false), provider('Image B')], SimilarItemProviders: [provider('Local')],
      SupportedImageTypes: ['Primary', 'Backdrop'], DefaultImageOptions: [{ Type: 'Backdrop', Limit: 5, MinWidth: 1280 }] }],
  };
  const writes: Record<string, unknown>[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (path === endpoint) return Response.json([{ Name: 'Films:type:1', ItemId: id, CollectionType: 'movies',
      Locations: ['/media'], LibraryOptions: options }], { headers: { ETag: '"folders"' } });
    if (path === 'System/Configuration') return Response.json({ MinResumePct: 8 });
    if (path === 'Libraries/AvailableOptions?LibraryContentType=movies&IsNewLibrary=false') return Response.json(catalog);
    if (path === 'Localization/Cultures') return Response.json([
      { TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'ENG', DisplayName: 'English' },
      { TwoLetterISOLanguageName: 'it', ThreeLetterISOLanguageNames: ['ita'], DisplayName: 'Italian' },
    ]);
    if (path === 'Localization/Countries') return Response.json([{ TwoLetterISORegionName: 'IT', DisplayName: 'Italy' }]);
    assert.equal(path, endpoint + '/LibraryOptions');
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), '"folders"');
    const body = JSON.parse(String(init.body));
    assert.equal(body.Id, id);
    assert.deepEqual(body.LibraryOptions.PathInfos, paths);
    writes.push(body.LibraryOptions);
    Object.assign(options, body.LibraryOptions);
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, 'https://library.example/', { reviewConfiguration: configurationEditor(request),
    libraryEditor: libraryEditor(request), shortLibraryLanguages: short });
  return { admin, catalog, options, writes };
}

for (const kind of ['MediaManager', 'Jellyfin', 'Emby']) {
  test(kind + ' admits one reviewed library scan with the native folder identity and refresh profile', async () => {
    const linked = kind === 'Emby', checked = kind === 'MediaManager', user = '4'.repeat(32);
    const item = linked ? '27' : id;
    const folder = { Name: 'Films:type:1', ItemId: item, ...linked && { Id: item }, CollectionType: 'movies',
      Locations: ['/media'], LibraryOptions: { PathInfos: paths, EnableRealtimeMonitor: false } };
    const writes: URLSearchParams[] = [];
    let enabled = true, tag = '"first"', calls = 0;
    const request = async (path: string, init?: RequestInit) => {
      if (path === endpoint) return Response.json(linked ? { Items: [folder] } : [folder], { headers: { ETag: '"folders"' } });
      if (path === 'System/Info/Public') return Response.json({ Version: linked ? '4.10.1.0' : '10.10.7' });
      if (path === 'Users/' + user) {
        calls++;
        return Response.json({ Id: user, Policy: { IsAdministrator: enabled } });
      }
      if (checked && path === 'Items/' + item + '/MetadataEditor') return Response.json({}, { headers: { ETag: tag } });
      const url = new URL(path, 'https://library.example/');
      assert.equal(url.pathname, '/Items/' + item + '/Refresh');
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init.headers).get('if-match'), checked ? tag : null);
      writes.push(url.searchParams);
      return new Response(null, { status: 204 });
    };
    const admin = adminOperations(request, 'https://library.example/', { currentUser: user, postDeletes: linked,
      reviewConfiguration: checked ? configurationEditor(request) : undefined });
    const control = await admin.loadAdminState(page);
    const scan = page + ':refresh';
    assert.ok(control.pages?.some(target => target.value === scan));
    const open = async () => {
      const view = await admin.loadAdminState(scan);
      assert.ok(validateUiSchema(view.schema).valid);
      assert.equal(view.values.refreshMode, 'scan');
      const section = view.schema.sections.find(group => group.fields.some(field => field.id === 'queueRefresh'));
      assert.equal(section?.title, folder.Name);
      assert.equal(section?.fields[0]?.id, 'locations');
      assert.deepEqual(view.values.locations, folder.Locations.join('\n'));
      assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
      assert.ok(!JSON.stringify(view).includes('PathInfos'));
      return view.baselineSnapshot;
    };
    const initial = await open();
    const submit = (values: Record<string, unknown>, snapshot = initial) => admin.performAdminAction('queueRefresh', values, snapshot);
    await assert.rejects(submit({ refreshMode: 'scan', refreshImages: true }), /forbidden/);
    await assert.rejects(submit({ refreshMode: 'all', libraryPath: '/private' }), /forbidden/);
    await assert.rejects(admin.browseAdminDirectory(initial, 'libraryPath'), /forbidden/);
    await assert.rejects(admin.performAdminAction('addPath', {}, initial), /forbidden/);
    enabled = false;
    await assert.rejects(submit({ refreshMode: 'scan' }), /forbidden/);
    enabled = true;
    folder.Locations.push('/new');
    await assert.rejects(submit({ refreshMode: 'scan' }), /configuration-changed/);
    folder.Locations.pop();
    if (checked) {
      tag = '"changed"';
      await assert.rejects(submit({ refreshMode: 'scan' }), /configuration-changed/);
    }
    const fresh = await open();
    assert.equal(writes.length, 0);
    const before = calls;
    await submit({ refreshMode: 'scan' }, fresh);
    assert.equal(calls, before + 2);
    await assert.rejects(submit({ refreshMode: 'scan' }, fresh), /configuration-changed/);
    assert.deepEqual(Object.fromEntries(writes[0]!), {
      Recursive: 'true', MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default',
      ReplaceAllMetadata: 'false', ReplaceAllImages: 'false', [linked ? 'ReplaceThumbnailImages' : 'RegenerateTrickplay']: 'false',
    });
    const next = await open();
    await submit({ refreshMode: 'all', refreshImages: true, refreshPreviews: true }, next);
    assert.deepEqual(Object.fromEntries(writes[1]!), {
      Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh',
      ReplaceAllMetadata: 'true', ReplaceAllImages: 'true', [linked ? 'ReplaceThumbnailImages' : 'RegenerateTrickplay']: 'true',
    });
    const stale = await open();
    await admin.loadAdminState(page);
    await assert.rejects(submit({ refreshMode: 'scan' }, stale), /configuration-changed/);
    folder.CollectionType = 'livetv';
    assert.ok(!(await admin.loadAdminState(page)).pages?.some(link => link.value === scan));
    await assert.rejects(admin.loadAdminState(scan), /configuration-changed/);
    assert.equal(writes.length, 2);
  });
}

test('ordered provider controls keep disabled and unavailable names while changing only the selected library settings', async () => {
  const { admin, options, writes } = fixture({ SubtitleDownloadLanguages: ['legacy'] });
  const view = await admin.loadAdminState(page);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(view.pages?.[0]?.value, detail);
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.ok(!fields.some(field => field.kind === 'rule-io'));
  const key = 'options.SubtitleFetchers';
  const [two, one] = getRows(view, key);
  assert.deepEqual([two?.name, two?.enabled, one?.name, one?.enabled], ['Two', 'no', 'One', 'yes']);
  const save = (changes: Record<string, unknown>) => admin.saveAdminState(changes, view.baselineSnapshot);
  for (const changed of [[one], [one, one], [one, { ...two, row: 'new' }], [{ ...one, name: 'Two' }, two], [one, { ...two, enabled: 'other' }]]) {
    await assert.rejects(save({ [key]: changed }), /invalid-setting/);
  }
  for (const name of ['DisabledSubtitleFetchers', 'TypeOptions', 'PathInfos', 'SubtitleFetcherOrder']) {
    await assert.rejects(save({ ['options.' + name]: '[]' }), /forbidden/);
  }
  await assert.rejects(save({ 'options.SubtitleDownloadLanguages': ['en'] }), /invalid-setting/);
  await assert.rejects(save({ 'options.MetadataSavers': ['NFO'] }), /invalid-setting/);
  assert.equal(writes.length, 0);
  options.PrivateSetting = 'concurrent';
  const saved = await save({ [key]: [{ ...one, enabled: 'no' }, { ...two, enabled: 'yes' }],
    'options.PreferredMetadataLanguage': 'it', 'options.MetadataCountryCode': 'IT', 'options.SubtitleDownloadLanguages': ['eng', 'ita', 'legacy'],
    'options.CustomTagDelimiters': [{ entry: ' + ' }], 'options.DelimiterWhitelist': [{ entry: 'A + B' }],
    'options.inheritMetadataSavers': false, 'options.MetadataSavers': ['Extra'], 'options.AllowEmbeddedSubtitles': 'AllowText',
    'options.MinResumePct': 10, 'options.EnableRealtimeMonitor': true });
  assert.equal(writes.length, 1);
  assert.deepEqual(options.SubtitleFetcherOrder, ['One', 'Removed', 'Two']);
  assert.deepEqual(options.DisabledSubtitleFetchers, ['One', 'Unavailable']);
  assert.deepEqual(options.SubtitleDownloadLanguages, ['eng', 'ita', 'legacy']);
  assert.deepEqual(options.MetadataSavers, ['Extra']);
  assert.deepEqual(options.CustomTagDelimiters, [' + ']);
  assert.deepEqual(options.DelimiterWhitelist, ['A + B']);
  assert.equal(options.PreferredMetadataLanguage, 'it');
  assert.equal(options.MetadataCountryCode, 'IT');
  assert.equal(options.MinResumePct, 10);
  assert.equal(options.PrivateSetting, 'concurrent');
  assert.equal(options.EnableRealtimeMonitor, true);
  assert.equal(options.AllowEmbeddedSubtitles, 'AllowText');
  assert.deepEqual(getRows(saved, key).map(row => row.name), ['One', 'Two']);
  await admin.saveAdminState({ 'options.inheritMetadataSavers': true, 'options.MetadataCountryCode': '' }, saved.baselineSnapshot);
  assert.equal(options.MetadataSavers, null);
  assert.equal(options.MetadataCountryCode, '');
});

test('type pages initialize unedited groups from advertised defaults and preserve all other types and images', async () => {
  const series = { Type: 'Series', Nested: { Secret: 'private' } };
  const { admin, options, writes } = fixture({ TypeOptions: [series] });
  const view = await admin.loadAdminState(detail);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.doesNotMatch(JSON.stringify(view), /private/);
  const width = 'options.image.Backdrop.MinWidth', limit = 'options.image.Backdrop.Limit';
  assert.equal(view.values[width], 1280);
  assert.equal(view.values[limit], 5);
  assert.equal(view.values['options.image.Primary.Limit'], 1);
  for (const bad of [1.01, -1, 2147483648, '2', '', 1.000000001]) {
    await assert.rejects(admin.saveAdminState({ [limit]: bad }, view.baselineSnapshot), /invalid-setting/);
  }
  await assert.rejects(admin.saveAdminState({ 'options.EnableRealtimeMonitor': false }, view.baselineSnapshot), /forbidden/);
  const images = await admin.saveAdminState({ [width]: 1920, [limit]: 2 }, view.baselineSnapshot);
  assert.equal(writes.length, 1);
  assert.deepEqual(options.TypeOptions, [series, { Type: 'Movie', MetadataFetchers: ['Movie A'], ImageFetchers: ['Image B'],
    SimilarItemProviders: ['Local'], ImageOptions: [{ Type: 'Backdrop', Limit: 2, MinWidth: 1920 }] }]);
  const groups = options.TypeOptions as Record<string, unknown>[];
  groups[1]!.Extension = 'concurrent';
  groups[1]!.ImageOptions = [{ Type: 'Backdrop', Limit: 4, MinWidth: 1920, Crop: true }, { Type: 'Future', Version: 2 }];
  const metadata = getRows(images, 'options.MetadataFetchers');
  await assert.rejects(admin.saveAdminState({ [limit]: 3 }, images.baselineSnapshot), /configuration-changed/);
  const changed = await admin.saveAdminState({ [width]: 2048,
    'options.MetadataFetchers': [{ ...metadata[1], enabled: 'yes' }, metadata[0]] }, images.baselineSnapshot);
  assert.deepEqual(options.TypeOptions, [series, { Type: 'Movie', Extension: 'concurrent', MetadataFetchers: ['Movie B', 'Movie A'],
    MetadataFetcherOrder: ['Movie B', 'Movie A'], ImageFetchers: ['Image B'], SimilarItemProviders: ['Local'],
    ImageOptions: [{ Type: 'Backdrop', Limit: 4, MinWidth: 2048, Crop: true }, { Type: 'Future', Version: 2 }] }]);
  assert.equal(changed.values[limit], 4);
  assert.equal(changed.values[width], 2048);
});

test('similarity ranking inherits the enabled sequence and keeps absent providers in place across edits', async () => {
  const previous = { Type: 'Movie', SimilarItemProviders: ['B', 'Removed', 'A', 'Local'], SimilarItemProviderOrder: [] };
  const { admin, catalog, options, writes } = fixture({ TypeOptions: [previous] });
  catalog.TypeOptions[0]!.SimilarItemProviders.push(provider('A', false), provider('B', false), provider('New', false));
  const key = 'options.SimilarItemProviders';
  const view = await admin.loadAdminState(detail);
  const initial = getRows(view, key);
  assert.deepEqual(initial.map(({ name, enabled }) => [name, enabled]),
    [['B', 'yes'], ['A', 'yes'], ['Local', 'yes'], ['New', 'no']]);
  const activate = initial.map(row => ({ ...row, enabled: 'yes' }));
  const enabled = await admin.saveAdminState({ [key]: activate }, view.baselineSnapshot);
  const members = ['B', 'Removed', 'A', 'Local', 'New'];
  assert.deepEqual(options.TypeOptions, [{ ...previous, SimilarItemProviders: members }]);
  const reversed = getRows(enabled, key).reverse();
  const updated = await admin.saveAdminState({ [key]: reversed }, enabled.baselineSnapshot);
  assert.deepEqual(options.TypeOptions, [{ ...previous, SimilarItemProviders: members,
    SimilarItemProviderOrder: ['New', 'Removed', 'Local', 'A', 'B'] }]);
  assert.deepEqual(getRows(updated, key), reversed);
  catalog.TypeOptions[0]!.SimilarItemProviders.pop();
  await assert.rejects(admin.saveAdminState({ [key]: initial }, updated.baselineSnapshot), /configuration-changed/);
  assert.equal(writes.length, 2);
});

test('disabling a provider in an inherited ranking preserves its visible position and the order on re-enable', async () => {
  const previous = { Type: 'Movie', SimilarItemProviders: ['B', 'Local', 'A'] };
  const { admin, catalog, options } = fixture({ TypeOptions: [previous] });
  catalog.TypeOptions[0]!.SimilarItemProviders.push(provider('A', false), provider('B', false));
  const key = 'options.SimilarItemProviders';
  const first = await admin.loadAdminState(detail);
  const initial = getRows(first, key);
  const disabled = initial.map(row => row.name === 'B' ? { ...row, enabled: 'no' } : row);
  const updated = await admin.saveAdminState({ [key]: disabled }, first.baselineSnapshot);
  assert.deepEqual(getRows(updated, key), disabled);
  assert.deepEqual(options.TypeOptions, [{ Type: 'Movie', SimilarItemProviders: ['Local', 'A'],
    SimilarItemProviderOrder: ['B', 'Local', 'A'] }]);
  const restored = await admin.saveAdminState({ [key]: initial }, updated.baselineSnapshot);
  assert.deepEqual(getRows(restored, key), initial);
});

test('catalog changes invalidate affected provider edits and short download codes follow the source contract', async () => {
  const { admin, catalog, options, writes } = fixture({ LyricsDownloadLanguages: ['ita'] }, true);
  const view = await admin.loadAdminState(page);
  const key = 'options.SubtitleFetchers';
  catalog.SubtitleFetchers.pop();
  await assert.rejects(admin.saveAdminState({ [key]: getRows(view, key).reverse() }, view.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.saveAdminState({ 'options.SubtitleDownloadLanguages': ['eng'] }, view.baselineSnapshot), /invalid-setting/);
  assert.equal(writes.length, 0);
  const changed = await admin.saveAdminState({ 'options.SubtitleDownloadLanguages': ['en'], 'options.LyricsDownloadLanguages': ['it'],
    'options.LyricsFetchers': [{ ...getRows(view, 'options.LyricsFetchers')[0], enabled: 'no' }] }, view.baselineSnapshot);
  assert.deepEqual(changed.values['options.SubtitleDownloadLanguages'], ['en']);
  assert.deepEqual(options.LyricsDownloadLanguages, ['it']);
  assert.deepEqual(options.DisabledLyricsFetchers, ['Local']);
  assert.deepEqual(options.SubtitleFetcherOrder, ['Two', 'Removed', 'One']);
  catalog.TypeOptions = [];
  await assert.rejects(admin.loadAdminState(detail), /configuration-changed/);
});
