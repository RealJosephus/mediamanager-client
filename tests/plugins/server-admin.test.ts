import assert from 'node:assert/strict';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage, isUiFieldEnabled, validateUiSchema, type SourcePluginConnectContext, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource, restoreSource } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { accountApprovals } from '../../packages/plugins/quick-connect.mjs';
import { storageAdmin } from '../../packages/plugins/source-mediamanager/storage-admin.mjs';
import { managedRestore } from '../../packages/plugins/source-mediamanager/backup-restore.mjs';
import { managedBackupExport } from '../../packages/plugins/source-mediamanager/backup-export.mjs';
import { nodePackages, packageGuard } from '../../packages/plugins/source-mediamanager/node-admin.mjs';
import { accountEditor } from '../../packages/plugins/source-mediamanager/account-admin.mjs';
import { libraryEditor } from '../../packages/plugins/source-mediamanager/library-admin.mjs';
import managerLabels from '../../packages/plugins/source-mediamanager/admin-labels.mjs';
import { configurationEditor, deviceReview, executionReview } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';
import { checkedActionDraftKeys, refreshDraft } from '../../packages/app-state/src/admin-draft.ts';

const address = 'https://library.example/subpath';

test('migration inventory rechecks admin rights and does not retain private accounts, URLs or access secrets', async () => {
  let allowed = false, details = 0, storageStatus = 200;
  const session = adminOperations(async (path, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    if (path.startsWith('System/ActivityLog/Entries?')) {
      if (!allowed) throw Error('forbidden');
      return Response.json({ Items: [{ Name: 'private' }], TotalRecordCount: 1 });
    }
    details++;
    if (path === 'System/Info') return Response.json({ ServerName: 'Media', Id: 'home',
      ProgramDataPath: '/config', InternalMetadataPath: '/config/metadata' });
    if (path === 'System/Info/Storage') {
      if (storageStatus !== 200) throw Object.assign(Error('request'), { status: storageStatus });
      const disk = { DeviceId: '/private', StorageType: 'Fixed', FreeSpace: 1024, UsedSpace: 2048 };
      return Response.json({
        ProgramDataFolder: { ...disk, Path: '/config' },
        InternalMetadataFolder: { ...disk, Path: '/config/metadata' },
        Libraries: [{ Name: 'private', Folders: [
          { ...disk, Path: '/movies', DeviceId: 'private/network', StorageType: 'Network' },
          { ...disk, Path: '/remote?token=private', DeviceId: 'different' },
          { ...disk, Path: '/not-reviewed', DeviceId: 'other' },
        ] }],
      });
    }
    if (path === 'Users') return Response.json([{ Name: 'private', Policy: { IsAdministrator: true, IsDisabled: false } }]);
    if (path === 'Library/VirtualFolders') return Response.json([{ Locations: ['/movies', 'smb://user:private@host/films',
      '/remote?token=private', 'https://private', '/password=private', 'R:\\Shows'] }]);
    throw Error(path);
  }, address);
  await assert.rejects(session.loadAdminState('migration-inventory'), /forbidden/);
  assert.equal(details, 0);
  allowed = true;
  const result = await session.loadAdminState('migration-inventory');
  assert.ok(validateUiSchema(result.schema).valid);
  assert.deepEqual(result.schema.sections[0]?.fields.slice(0, 3).map(({ id, label }) => [id, label]), [
    ['overview', 'Migration inventory'], ['accounts', 'User accounts'], ['folders', 'Media libraries'],
  ]);
  assert.deepEqual(result.editableFields, []);
  assert.match(String(result.values.accounts), /Administrators · 1/);
  assert.match(String(result.values['library.0']), /movies.*Verify on host.*Shows/s);
  assert.match(String(result.values.overview), /uninstaller.*persistent storage/);
  assert.match(String(result.values['volume.0']), /Program data.*Internal metadata.*1 KiB.*2 KiB/s);
  assert.match(String(result.values['volume.1']), /Media library 1/);
  assert.equal(result.values['volume.2'], undefined);
  assert.doesNotMatch(JSON.stringify(result), /private|smb:|password=|token=|not-reviewed/);
  storageStatus = 404;
  const legacy = await session.loadAdminState('migration-inventory');
  assert.equal(legacy.values.ProgramData, '/config');
  assert.equal(legacy.values['volume.0'], undefined);
  storageStatus = 403;
  await assert.rejects(session.loadAdminState('migration-inventory'), /request/);
  allowed = false;
  await assert.rejects(session.loadAdminState('migration-inventory'), /forbidden/);
});
const id = 'a'.repeat(32);

test('managed pairing reviews delegated permissions and only opts in on servers that return them', async () => {
  for (const extended of [false, true]) {
    let download = false;
    const writes: string[] = [];
    const query = 'includeSubtitlePermissions=true';
    const request: import('../../packages/plugins/media-browser-admin.mjs').AdminRequest = async (path, init) => {
      if (path === 'System/Info') return Response.json({ Id: 'home', Version: '1' });
      if (path === 'System/Configuration') return Response.json({ QuickConnectAvailable: true });
      if (path === 'Localization/Cultures') return Response.json([{ DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' }]);
      if (path === 'Users/' + id + '?' + query) return Response.json({ Id: id, ServerId: 'home', Name: 'Film club',
        Configuration: { EnableNextEpisodeAutoPlay: true }, Policy: { IsDisabled: false, IsAdministrator: false,
          EnableLyricManagement: false, ...(extended && { EnableEmbySubtitleDownloading: download, EnableEmbySubtitleDeletion: false }) },
      }, { headers: { ETag: '"reviewed"' } });
      assert.equal(init?.method, 'POST');
      assert.equal(new Headers(init.headers).get('if-match'), '"reviewed"');
      writes.push(path);
      return Response.json(true);
    };
    const session = adminOperations(request, address, { accountEditor: accountEditor(request),
      approvals: accountApprovals(request, 'home', () => true), reviewConfiguration: configurationEditor(request) });
    const form = await session.loadAdminState('user:' + id, undefined, 'en-US');
    const approve = () => session.performAdminAction('approveAccountSignIn', { signInCode: '019 725' }, form.baselineSnapshot);
    if (extended) {
      download = true;
      await assert.rejects(approve(), /configuration-changed/);
      assert.deepEqual(writes, []);
      download = false;
    }
    assert.equal((await approve()).outcome, 'completed');
    assert.deepEqual(writes, ['QuickConnect/Authorize?code=019725&userId=' + id + (extended ? '&' + query : '')]);
  }
});

test('managed pairing is bound to the reviewed account and server and never publishes or replays a device code', async () => {
  const account = { Id: id, ServerId: 'home', Name: 'Film club', Configuration: { EnableNextEpisodeAutoPlay: true },
    Policy: { IsDisabled: false, IsAdministrator: false, EnableMediaPlayback: true } };
  const writes: string[] = [];
  let enabled = true, current = 'home', version = '10.11.0', invalid = false;
  const tag = '"account-review"';
  const request: import('../../packages/plugins/media-browser-admin.mjs').AdminRequest = async (path, init) => {
    if (path === 'System/Info') return Response.json({ Id: current, Version: version });
    if (path === 'System/Configuration') return Response.json({ QuickConnectAvailable: enabled });
    if (path === 'Users/' + id) return Response.json(account, { headers: { ETag: tag } });
    if (path === 'Localization/Cultures') return Response.json([{ DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' }]);
    assert.equal(init?.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    assert.ok(init.signal && !init.signal.aborted);
    assert.equal(init.body, undefined);
    writes.push(path);
    if (invalid) throw Object.assign(Error('request'), { status: 404 });
    return Response.json(true);
  };
  const session = adminOperations(request, address, { approvals: accountApprovals(request, 'home', version => version === '10.11.0'),
    reviewConfiguration: configurationEditor(request) });
  const load = () => session.loadAdminState('user:' + id, undefined, 'en-US');
  let form = await load();
  const entry = () => form.schema.sections.find(group => group.id === 'deviceApproval');
  const approve = (signInCode = '019 725', signal = new AbortController().signal) =>
    session.performAdminAction('approveAccountSignIn', { signInCode }, form.baselineSnapshot, { id: 'command', signal });
  assert.ok(validateUiSchema(form.schema).valid);
  assert.equal(entry()!.fields[0]!.kind, 'secret');
  assert.equal(entry()!.fields[1]!.cancellable, true);
  assert.ok(entry()!.fields[1]!.confirmMessage!.includes(account.Name));
  assert.equal(form.values.signInCode, '');
  assert.ok(!form.editableFields!.includes('signInCode'));
  assert.ok(!form.actionDraftKeys?.signInCode);
  assert.deepEqual(Object.keys(form.baselineSnapshot).sort(), ['page', 'revision']);
  await assert.rejects(session.performAdminAction('approveAccountSignIn', { signInCode: '019725', userId: 'b'.repeat(32) },
    form.baselineSnapshot), /forbidden/);
  assert.equal((await approve('1234a6')).outcome, 'blocked');
  await assert.rejects(approve('019725', AbortSignal.abort()));
  enabled = false;
  await assert.rejects(approve(), /configuration-changed/);
  enabled = true;
  current = 'elsewhere';
  await assert.rejects(approve(), /configuration-changed/);
  current = 'home';
  account.Policy.IsAdministrator = true;
  await assert.rejects(approve(), /configuration-changed/);
  assert.deepEqual(writes, []);
  form = await load();
  assert.ok(entry()!.fields[1]!.confirmMessage!.includes('administer the server'));
  const outcome = await approve();
  assert.equal(outcome.outcome, 'completed');
  assert.ok(outcome.message.includes(account.Name));
  assert.doesNotMatch(JSON.stringify({ outcome, form }), /019\s?725|account-review/u);
  await assert.rejects(approve(), /configuration-changed/);
  form = await load();
  invalid = true;
  const rejected = await approve();
  assert.equal(rejected.outcome, 'blocked');
  assert.equal(rejected.refresh, true);
  await assert.rejects(approve(), /configuration-changed/);
  assert.deepEqual(writes, Array(2).fill('QuickConnect/Authorize?code=019725&userId=' + id));
  account.Policy.IsDisabled = true;
  form = await load();
  assert.equal(entry(), undefined);
  await assert.rejects(approve(), /forbidden/);
  account.Policy.IsDisabled = false;
  version = '10.8.0';
  form = await load();
  assert.equal(entry(), undefined);
  enabled = false;
  version = '10.11.0';
  form = await load();
  assert.equal(entry(), undefined);
});

test('live TV edits never echo subscriptions and merge unrelated settings without replacing the current source list', async () => {
  const url = 'https://subscriptions.example/list?token=hidden-value';
  const tuner = { Id: id, Type: 'm3u', Url: url, FriendlyName: url, TunerCount: 2, UserAgent: 'hidden-agent', Other: 7 };
  const provider = { Id: 'xmltv-01', Type: 'xmltv', Path: 'hidden-file', Password: 'hidden-password', EnabledTuners: [id],
    EnableAllTuners: false, ChannelMappings: [{ Name: 'first', Value: 'second' }] };
  const config = { TunerHosts: [tuner], ListingProviders: [provider], GuideDays: 5 };
  const writes: string[] = [];
  const session = adminOperations(async (path, options) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }]);
    if (path === 'System/Configuration/livetv' && !options?.method) return Response.json(config);
    writes.push(path);
    const body = JSON.parse(String(options?.body));
    if (path === 'System/Configuration/livetv') {
      assert.deepEqual(body.TunerHosts, [tuner]);
      assert.deepEqual(body.ListingProviders, [provider]);
      config.GuideDays = body.GuideDays;
      return new Response(null, { status: 204 });
    }
    if (path === 'LiveTv/TunerHosts') {
      assert.deepEqual(body, { ...tuner, TunerCount: 4 });
      Object.assign(tuner, body);
    } else {
      assert.equal(path, 'LiveTv/ListingProviders?ValidateListings=true');
      assert.deepEqual(body, { ...provider, EnableAllTuners: true, EnabledTuners: [] });
      Object.assign(provider, body);
    }
    return Response.json(body);
  }, address);
  async function load(page = 'live-sources') {
    const state = await session.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /hidden-|subscriptions\.example/);
    return state;
  }
  const parent = await load('LiveTv');
  assert.deepEqual(parent.editableFields, ['GuideDays', 'RecordingPath', 'MovieRecordingPath', 'SeriesRecordingPath', 'RecordingPostProcessor']);
  assert.equal(parent.pages?.[0]?.value, 'live-sources');
  const first = await load();
  assert.ok(!first.schema.sections.some(section => section.id === 'TunerHosts:hdhomerun'));
  assert.ok(!JSON.stringify(first).includes(id));
  assert.equal(first.schema.sections.find(section => section.id === 'TunerHosts:0')?.title, 'M3U · #1');
  const tunerChoices = first.schema.sections.find(section => section.id === 'ListingProviders:0')?.fields
    .find(field => field.id.endsWith(':EnabledTuners'))?.options;
  assert.equal(tunerChoices?.[0]?.label, 'M3U · #1');
  assert.deepEqual(first.values['ListingProviders:0:EnabledTuners'], [tunerChoices?.[0]?.value]);
  await assert.rejects(session.performAdminAction('save:ListingProviders:0', {
    'ListingProviders:0:EnableAllTuners': false, 'ListingProviders:0:EnabledTuners': [id],
  }, first.baselineSnapshot), /invalid-setting/);
  await assert.rejects(session.performAdminAction('save:TunerHosts:0', { 'TunerHosts:0:TunerCount': 1.5 }, first.baselineSnapshot), /invalid-setting/);
  await assert.rejects(session.performAdminAction('save:ListingProviders:0', {
    'ListingProviders:0:EnableAllTuners': false, 'ListingProviders:0:EnabledTuners': ['other'],
  }, first.baselineSnapshot), /invalid-setting/);
  tuner.Other++;
  await assert.rejects(session.performAdminAction('remove:TunerHosts:0', {}, first.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(writes, []);
  const second = await load();
  assert.deepEqual(second.values['ListingProviders:0:EnabledTuners'], first.values['ListingProviders:0:EnabledTuners']);
  await session.performAdminAction('save:TunerHosts:0', {
    'TunerHosts:0:TunerCount': 4, 'TunerHosts:0:Url': '', 'TunerHosts:0:UserAgent': '', 'TunerHosts:0:FriendlyName': '',
  }, second.baselineSnapshot);
  await assert.rejects(session.performAdminAction('remove:TunerHosts:0', {}, second.baselineSnapshot), /configuration-changed/);
  const third = await load();
  await session.performAdminAction('save:ListingProviders:0', { 'ListingProviders:0:EnableAllTuners': true }, third.baselineSnapshot);
  const saved = await session.saveAdminState({ GuideDays: '7' }, parent.baselineSnapshot);
  assert.equal(saved.values.GuideDays, '7');
  assert.equal(config.GuideDays, 7);
  assert.doesNotMatch(JSON.stringify(saved), /hidden-/);
  assert.equal(writes.length, 3);
});

test('recording settings restore omitted fields, retain private arguments and protect managed locations', async () => {
  for (const minimumPadding of [0, -900]) {
    const config: Record<string, unknown> = {
      TunerHosts: [], ListingProviders: [], PrePaddingSeconds: 0, PostPaddingSeconds: 7, MediaLocationsCreated: ['/library/news'],
      RecordingPostProcessorArguments: 'private-value', SaveRecordingNFO: false, SaveRecordingImages: true,
    };
    const paths: string[] = [];
    let writes = 0;
    const admin = adminOperations(async (path, init) => {
      assert.equal(path, 'System/Configuration/livetv');
      if (!init?.method) return Response.json(config);
      assert.equal(init.method, 'POST');
      writes++;
      Object.assign(config, JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }, address, { minimumPadding, async validateDirectory(path, write) { assert.ok(write); paths.push(path); } });
    const form = await admin.loadAdminState('LiveTv');
    assert.ok(validateUiSchema(form.schema).valid);
    assert.doesNotMatch(JSON.stringify(form), /private-value/);
    assert.equal(form.values.RecordingPostProcessorArguments, '');
    assert.equal(form.values.GuideDays, 'auto');
    const field = (id: string) => form.schema.sections.flatMap(section => section.fields).find(field => field.id === id);
    assert.deepEqual(field('GuideDays')?.options?.map(choice => choice.value),
      ['auto', ...Array.from({ length: 14 }, (_, day) => String(day + 1))]);
    assert.equal(field('PrePaddingSeconds')?.min, minimumPadding);
    assert.equal(field('RecordingPostProcessor')?.kind, 'text');
    assert.equal(field('MediaLocationsCreated')?.kind, 'status-card');
    const save = (changes: Record<string, unknown>) => admin.saveAdminState(changes, form.baselineSnapshot);
    await assert.rejects(save({ MediaLocationsCreated: '[]' }), /forbidden/);
    for (const value of ['0', '15', '01', '', '1.5', null, [], {}]) await assert.rejects(save({ GuideDays: value }), /invalid-setting/);
    for (const padding of [minimumPadding - 1, 1.5, 2147483648]) await assert.rejects(save({ PostPaddingSeconds: padding }), /invalid-setting/);
    assert.equal(writes, 0);
    config.MediaLocationsCreated = ['/library/new'];
    const saved = await save({ GuideDays: '14', SeriesRecordingPath: '/news', PrePaddingSeconds: minimumPadding,
      PostPaddingSeconds: 33, SaveRecordingNFO: true });
    assert.deepEqual(paths, ['/news']);
    assert.deepEqual(config.MediaLocationsCreated, ['/library/new']);
    assert.equal(config.RecordingPostProcessorArguments, 'private-value');
    assert.equal(config.GuideDays, 14);
    assert.equal(config.SaveRecordingNFO, true);
    assert.equal(config.SaveRecordingImages, true);
    assert.equal(Object.hasOwn(config, 'MovieRecordingPath'), false);
    assert.equal(Object.hasOwn(config, 'RecordingPostProcessor'), false);
    assert.equal(saved.values.SeriesRecordingPath, '/news');
    await assert.rejects(save({ GuideDays: '7' }), /configuration-changed/);
    config.GuideDays = 1;
    await assert.rejects(admin.saveAdminState({ GuideDays: 'auto' }, saved.baselineSnapshot), /configuration-changed/);
    config.GuideDays = -4;
    const legacy = await admin.loadAdminState('LiveTv');
    assert.equal(legacy.values.GuideDays, '-4');
    await admin.saveAdminState({ GuideDays: 'auto', 'clearSecret:RecordingPostProcessorArguments': true }, legacy.baselineSnapshot);
    assert.equal(config.GuideDays, null);
    assert.equal(config.RecordingPostProcessorArguments, '');
    assert.equal(writes, 2);
  }
});

test('branding reads and writes the same named cache as the public branding controller', async () => {
  const config = { CustomCss: '', SplashscreenLocation: '/images/active.png', SplashscreenEnabled: true };
  const session = adminOperations(async (path, options) => {
    assert.equal(path, 'System/Configuration/branding');
    if (options?.method === 'POST') {
      const body = JSON.parse(String(options.body));
      assert.deepEqual(body, { ...config, CustomCss: 'body { color: red }' });
      config.CustomCss = body.CustomCss;
      return new Response(null, { status: 204 });
    }
    return Response.json(config);
  }, address);
  const view = await session.loadAdminState('Branding');
  assert.ok(!view.editableFields?.includes('SplashscreenLocation'));
  await assert.rejects(session.saveAdminState({ SplashscreenLocation: '/other' }, view.baselineSnapshot), /forbidden/);
  const saved = await session.saveAdminState({ CustomCss: 'body { color: red }' }, view.baselineSnapshot);
  assert.equal(saved.values.CustomCss, 'body { color: red }');
  assert.ok(!JSON.stringify(saved).includes('/images/active.png'));
});

test('branding text is editable from a fresh server and preserves missing, null and concurrent fields', async () => {
  let config: Record<string, unknown> = { SplashscreenEnabled: false, CustomCss: null };
  const writes: unknown[] = [];
  const session = adminOperations(async (path, options) => {
    assert.equal(path, 'System/Configuration/branding');
    if (!options?.method) return Response.json(config);
    config = JSON.parse(String(options.body));
    writes.push(config);
    return new Response(null, { status: 204 });
  }, address);
  const view = await session.loadAdminState('Branding');
  for (const id of ['LoginDisclaimer', 'CustomCss']) {
    const field = view.schema.sections[0]?.fields.find(item => item.id === id);
    assert.equal(field?.kind, 'text');
    assert.equal(field?.multiline, true);
    assert.equal(view.values[id], '');
  }
  const enabled = await session.saveAdminState({ SplashscreenEnabled: true }, view.baselineSnapshot);
  assert.deepEqual(writes, [{ SplashscreenEnabled: true, CustomCss: null }]);
  config.LoginDisclaimer = 'Another editor';
  await assert.rejects(session.saveAdminState({ LoginDisclaimer: 'Late edit' }, enabled.baselineSnapshot), /configuration-changed/);
  const css = 'body {\n  color: green;\n}';
  const result = await session.saveAdminState({ CustomCss: css }, enabled.baselineSnapshot);
  assert.equal(result.values.CustomCss, css);
  assert.equal(config.LoginDisclaimer, 'Another editor');
  assert.equal(writes.length, 2);
});

test('live TV responds to provider activation and refuses to write through a disabled guide editor', async () => {
  let enabled = false;
  const listings = [{ Id: id, Type: 'xmltv', Path: 'hidden-file' }];
  const session = adminOperations(async (path, options) => {
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([]);
    if (path === 'LiveTv/ListingProviders/Available') return Response.json(enabled ? [{ Id: 'XmlTV' }] : []);
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [], ListingProviders: listings });
    if (path === 'LiveTv/ListingProviders?Id=' + id && options?.method === 'DELETE') {
      listings.length = 0;
      return new Response(null, { status: 204 });
    }
    throw Error('Unexpected request: ' + path);
  }, address, { listingCatalog: true });
  const load = () => session.loadAdminState('live-sources');
  const disabled = await load();
  assert.deepEqual(disabled.schema.sections.flatMap(section => section.fields.map(field => field.id)), ['remove:ListingProviders:0']);
  enabled = true;
  const active = await load();
  assert.ok(active.schema.sections.some(section => section.id === 'ListingProviders:xmltv'));
  enabled = false;
  await assert.rejects(session.performAdminAction('save:ListingProviders:0', {}, active.baselineSnapshot), /configuration-changed/);
  await session.performAdminAction('remove:ListingProviders:0', {}, (await load()).baselineSnapshot);
  const empty = await load();
  assert.ok(validateUiSchema(empty.schema).valid);
  assert.equal(empty.schema.sections[0]?.fields[0]?.statusKey, 'server:noEntries');
});

test('mapping a channel revalidates the guide and never repeats a toggle on retry or refresh', async () => {
  const provider = { Type: 'xmltv', Id: 'private-guide', Path: 'private-file', ChannelMappings: [] as { Name: string; Value: string }[] };
  const tuner = { Id: 'private-external-id', Name: 'Channel one' };
  const choices = [{ Id: 'guide/a', Name: 'Listings A' }, { Id: 'guide/b', Name: 'Listings B' }];
  const writes: string[] = [];
  let lostResponse = false;
  const session = adminOperations(async (path, options) => {
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [], ListingProviders: [provider] });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([]);
    if (path === 'LiveTv/ChannelMappingOptions?ProviderId=' + provider.Id) {
      return Response.json({ TunerChannels: [{ ...tuner, ProviderChannelId: provider.ChannelMappings[0]?.Value ?? 'guide/a' }],
        ProviderChannels: choices, Mappings: provider.ChannelMappings });
    }
    assert.equal(path, 'LiveTv/ChannelMappings');
    assert.equal(options?.method, 'POST');
    const body = JSON.parse(String(options?.body));
    assert.equal(body.ProviderId, provider.Id);
    assert.equal(body.TunerChannelId, tuner.Id);
    writes.push(body.ProviderChannelId);
    provider.ChannelMappings = body.ProviderChannelId === tuner.Id || provider.ChannelMappings[0]?.Value === body.ProviderChannelId
      ? [] : [{ Name: tuner.Id, Value: body.ProviderChannelId }];
    if (lostResponse) throw Error('interrupted');
    return Response.json(tuner);
  }, address);
  const index = await session.loadAdminState('live-sources');
  const list = await session.loadAdminState(index.pages![0]!.value);
  const page = list.pages![0]!.value;
  const load = () => session.loadAdminState(page);
  const initial = await load();
  assert.ok(validateUiSchema(initial.schema).valid);
  assert.doesNotMatch(JSON.stringify([list.pages, initial]), /private-|guide\/[ab]/);
  assert.equal(initial.values.guideChannel, 'auto');
  const save = (view: typeof initial, value: string) => session.performAdminAction('mapChannel',
    { guideChannel: value }, view.baselineSnapshot);
  await assert.rejects(save(initial, 'guide/b'), /forbidden/);
  choices.reverse();
  await assert.rejects(save(initial, '1'), /configuration-changed/);
  choices.reverse();
  assert.deepEqual(writes, []);
  const draft = await load();
  await save(draft, '1');
  await assert.rejects(save(draft, '1'), /configuration-changed/);
  const edited = await load();
  assert.equal(edited.values.guideChannel, '1');
  await save(edited, '1');
  assert.deepEqual(writes, ['guide/b']);
  await save(await load(), 'auto');
  assert.deepEqual(provider.ChannelMappings, []);
  lostResponse = true;
  const interrupted = await load();
  await assert.rejects(save(interrupted, '0'), /interrupted/);
  await assert.rejects(save(interrupted, '0'), /configuration-changed/);
  assert.equal((await load()).values.guideChannel, '0');
  assert.deepEqual(writes, ['guide/b', tuner.Id, 'guide/a']);
});

test('Jellyfin key login stays management-only and preserves unrelated changes without probing custom storage', async () => {
  const paths: string[] = [];
  let identity = 'home';
  let configuration = { ServerName: 'Home', QuickConnectAvailable: true, Other: { version: 1 } };
  const context: SourcePluginConnectContext = {
    deviceId: 'desk', appVersion: '1.0.0', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-jellyfin', 'admin'),
    async fetch(input, init) {
      const url = new URL(String(input));
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      if (url.pathname === '/subpath/System/Info/Public') assert.doesNotMatch(auth, /Token=/);
      else assert.match(auth, /Token="admin-key"/);
      assert.equal(url.origin, new URL(address).origin);
      paths.push(url.pathname);
      switch (url.pathname) {
        case '/subpath/Auth/Keys': return Response.json({ Items: [], TotalRecordCount: 0 });
        case '/subpath/System/Info/Public': return Response.json({ Id: identity });
        case '/subpath/System/Configuration':
          if (init?.method !== 'POST') return Response.json(configuration);
          configuration = JSON.parse(String(init.body));
          return new Response(null, { status: 204 });
        case '/subpath/Backup': return new Response(null, { status: 404 });
        default: throw new Error('Unrequested endpoint');
      }
    },
  };
  const first: SourceSession = await connectSource({ address, loginMethod: 'api-key', apiKey: 'admin-key' }, context);
  assert.equal(first.playable, false);
  const restored = await restoreSource(context);
  assert.equal(restored.accountKind, 'admin-api-key');
  assert.equal(restored.serverId, 'home');
  assert.deepEqual(paths, ['/subpath/System/Info/Public', '/subpath/Auth/Keys']);
  first.dispose?.();
  await assert.rejects(first.loadAdminState!(), /unauthorized/);
  identity = 'other';
  await assert.rejects(restored.loadAdminState!(), /identity-mismatch/);
  assert.deepEqual(paths.slice(2), ['/subpath/System/Info/Public']);
  identity = 'home';
  const view = await restored.loadAdminState!();
  assert.deepEqual(paths.slice(3, 5), ['/subpath/System/Info/Public', '/subpath/Auth/Keys']);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(view.schema.sections.map(section => section.id), ['configuration']);
  assert.ok(view.pages?.some(page => page.value === 'plugins'));
  configuration.Other.version++;
  const saved = await restored.saveAdminState!({ ServerName: 'Family' }, view.baselineSnapshot);
  assert.equal(saved.values.ServerName, 'Family');
  assert.equal(configuration.Other.version, 2);
  await assert.rejects(restored.saveAdminState!({ ServerName: 'Race' }, view.baselineSnapshot), /configuration-changed/);
  await assert.rejects(restored.saveAdminState!({ 'streamDelivery./': [] }, saved.baselineSnapshot), /forbidden/);
  assert.equal(paths.some(path => path.includes('/Storage/')), false);
  await restored.signOut();
  await assert.rejects(restored.loadAdminState!(), /unauthorized/);
  await assert.rejects(restoreSource(context), /unauthorized/);
  assert.equal(paths.filter(path => path.endsWith('Auth/Keys')).length, 2);
});

test('Emby shared forms require a current administrator, the current revision and a directory granted on that page', async () => {
  let authorized = true;
  const stored = { CachePath: '', ServerName: 'Library', Other: 7 };
  let writes = 0;
  const session = embyAdmin(async (path, options) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: authorized } });
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/data', Name: 'Data' }]);
    if (path === 'Environment/ValidatePath') {
      assert.deepEqual(JSON.parse(String(options?.body)), { Path: '/data', ValidateWriteable: true });
      return new Response(null, { status: 204 });
    }
    if (path === 'System/Configuration') {
      if (options?.method === 'POST') {
        Object.assign(stored, JSON.parse(String(options.body)));
        writes++;
      }
      return Response.json(stored);
    }
    throw new Error('Unexpected request');
  }, id, 'server', 'en-US', address + '/emby/');
  const view = await session.loadAdminState('server');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  await assert.rejects(session.saveAdminState({ CachePath: '/private' }, view.baselineSnapshot), /forbidden/);
  const [drive] = await session.browseAdminDirectory(view.baselineSnapshot, 'CachePath');
  const saved = await session.saveAdminState({ CachePath: drive!.value }, view.baselineSnapshot);
  assert.deepEqual(stored, { CachePath: '/data', ServerName: 'Library', Other: 7 });
  await assert.rejects(session.saveAdminState({ ServerName: 'Old' }, view.baselineSnapshot), /configuration-changed/);
  authorized = false;
  await assert.rejects(session.saveAdminState({ ServerName: 'New' }, saved.baselineSnapshot), /forbidden/);
  assert.equal(writes, 1);
});

test('a stale directory prevents the entire settings document from being written', async () => {
  const record = { TranscodingTempPath: '/old', EnableThrottling: false };
  const validations: string[] = [];
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/gone' }]);
    if (path === 'Environment/ValidatePath') {
      validations.push(JSON.parse(String(init?.body)).Path);
      throw Object.assign(new Error('request'), { status: 404 });
    }
    assert.equal(path, 'System/Configuration/encoding');
    if (init?.method === 'POST') { Object.assign(record, JSON.parse(String(init.body))); writes++; }
    return Response.json(record);
  }, address);
  const view = await session.loadAdminState('encoding');
  const [selected] = await session.browseAdminDirectory(view.baselineSnapshot, 'TranscodingTempPath');
  await assert.rejects(session.saveAdminState({ TranscodingTempPath: selected!.value, EnableThrottling: true },
    view.baselineSnapshot), /directory-unavailable/);
  assert.equal(writes, 0);
  assert.equal(record.EnableThrottling, false);
  await session.saveAdminState({ TranscodingTempPath: '', EnableThrottling: true }, view.baselineSnapshot);
  assert.equal(writes, 1);
  assert.deepEqual(validations, ['/gone']);
});

test('Jellyfin encoding controls keep executable paths read-only and validate typed edits before writing', async () => {
  const extensions = 'AllowOnDemandMetadataBasedKeyframeExtractionForExtensions';
  const stored: Record<string, unknown> = {
    EncoderAppPathDisplay: '/opt/ffmpeg', EncoderAppPath: null, EncodingThreadCount: 24,
    HardwareDecodingCodecs: ['new-codec'], [extensions]: ['mkv'], H264Crf: 21, H265Crf: 27,
    ThrottleDelaySeconds: 30, SegmentKeepSeconds: 180, MaxMuxingQueueSize: 2048, SubtitleExtractionTimeoutMinutes: 30,
    DownMixAudioBoost: 2, TonemappingPeak: 100, VppTonemappingBrightness: 16, VppTonemappingContrast: 1,
  };
  let writes = 0;
  const session = adminOperations(async (path, options) => {
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/fonts' }]);
    if (path === 'Environment/ValidatePath') {
      assert.equal(options?.method, 'POST');
      assert.deepEqual(JSON.parse(String(options?.body)), { Path: '/fonts', ValidateWritable: false, IsFile: false });
      return new Response(null, { status: 204 });
    }
    assert.equal(path, 'System/Configuration/encoding');
    if (options?.method === 'POST') {
      Object.assign(stored, JSON.parse(String(options.body)));
      writes++;
    }
    return Response.json(stored);
  }, address);
  const view = await session.loadAdminState('encoding');
  assert.ok(validateUiSchema(view.schema).valid);
  const field = (id: string) => view.schema.sections[0]?.fields.find(entry => entry.id === id);
  assert.equal(field('EncodingThreadCount')?.kind, 'select');
  assert.equal(view.values.EncodingThreadCount, '24');
  assert.equal(field('FallbackFontPath')?.kind, 'directory-picker');
  assert.equal(field('TranscodingTempPath')?.kind, 'directory-picker');
  assert.ok(field('HardwareDecodingCodecs')?.options?.some(option => option.value === 'mpeg1video'));
  assert.ok(field('HardwareDecodingCodecs')?.options?.some(option => option.value === 'new-codec'));
  assert.deepEqual(view.values[extensions], [{ extension: 'mkv' }]);
  for (const id of ['EncoderAppPathDisplay', 'EncoderAppPath']) {
    assert.equal(field(id)?.kind, 'status-card');
    assert.ok(!view.editableFields?.includes(id));
    await assert.rejects(session.saveAdminState({ [id]: '/other' }, view.baselineSnapshot), /forbidden/);
    await assert.rejects(session.browseAdminDirectory(view.baselineSnapshot, id), /forbidden/);
  }
  for (const change of [
    { H264Crf: 52 }, { H265Crf: -1 }, { ThrottleDelaySeconds: 9 }, { SegmentKeepSeconds: 3601 },
    { MaxMuxingQueueSize: 128.1 }, { SubtitleExtractionTimeoutMinutes: 71583 }, { VppTonemappingBrightness: 100.1 },
    { VppTonemappingContrast: 0.9 }, { TonemappingPeak: -1 }, { DownMixAudioBoost: 0.51 }, { EncodingThreadCount: '17' },
    { [extensions]: [{ extension: 'mkv' }, { extension: '.MKV' }] }, { [extensions]: [{ extension: 'dir/mkv' }] },
    { [extensions]: [{ extension: '' }] }, { [extensions]: ['mp4'] },
  ]) await assert.rejects(session.saveAdminState(change, view.baselineSnapshot), /invalid-setting/);
  const [fonts] = await session.browseAdminDirectory(view.baselineSnapshot, 'FallbackFontPath');
  stored.H265Crf = 19;
  await assert.rejects(session.saveAdminState({ H265Crf: 26 }, view.baselineSnapshot), /configuration-changed/);
  const result = await session.saveAdminState({ H264Crf: 51, EncodingThreadCount: '-1', FallbackFontPath: fonts!.value,
    VppTonemappingContrast: 1.23456, DownMixAudioBoost: 1.7, [extensions]: [{ extension: ' .MKV ' }, { extension: 'webm' }],
  }, view.baselineSnapshot);
  assert.equal(writes, 1);
  assert.deepEqual(stored[extensions], ['mkv', 'webm']);
  assert.equal(stored.EncodingThreadCount, -1);
  assert.equal(stored.H265Crf, 19);
  assert.equal(stored.FallbackFontPath, '/fonts');
  assert.ok(!Object.hasOwn(stored, 'TranscodingTempPath'));
  assert.equal(result.values.VppTonemappingContrast, 1.23456);
  await session.saveAdminState({ EncodingThreadCount: '0', [extensions]: [] }, result.baselineSnapshot);
  assert.equal(stored.EncodingThreadCount, 0);
  assert.deepEqual(stored[extensions], []);
});

test('Emby transcoding merges a granted directory and decimal gain without exporting encoder internals', async () => {
  const stored = { DownMixAudioBoost: 2, EnableThrottling: true, EnableHevcEncoding: true, CodecConfigurations: [{ CodecId: 'original' }] };
  let writes = 0;
  const session = embyAdmin(async (path, options) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/tmp/transcode' }]);
    if (path === 'Environment/ValidatePath') {
      assert.deepEqual(JSON.parse(String(options?.body)), { Path: '/tmp/transcode', ValidateWriteable: true });
      return new Response(null, { status: 204 });
    }
    assert.equal(path, 'System/Configuration/encoding');
    if (options?.method === 'POST') {
      Object.assign(stored, JSON.parse(String(options.body)));
      writes++;
    }
    return Response.json(stored);
  }, id, 'server', 'en-US', address + '/emby/');
  const view = await session.loadAdminState('encoding');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(view.values.TranscodingTempPath, '');
  assert.ok(!JSON.stringify(view).includes('CodecConfigurations'));
  assert.equal(view.schema.sections[0]?.fields.find(field => field.id === 'EnableHevcEncoding')?.labelKey, 'server:setting_AllowHevcEncoding');
  await assert.rejects(session.saveAdminState({ TranscodingTempPath: '/private' }, view.baselineSnapshot), /forbidden/);
  await assert.rejects(session.saveAdminState({ CodecConfigurations: [] }, view.baselineSnapshot), /forbidden/);
  for (const DownMixAudioBoost of [0.4, 3.1, 0.55]) {
    await assert.rejects(session.saveAdminState({ DownMixAudioBoost }, view.baselineSnapshot), /invalid-setting/);
  }
  const [drive] = await session.browseAdminDirectory(view.baselineSnapshot, 'TranscodingTempPath');
  stored.CodecConfigurations[0]!.CodecId = 'changed elsewhere';
  stored.EnableThrottling = false;
  await assert.rejects(session.saveAdminState({ EnableThrottling: false }, view.baselineSnapshot), /configuration-changed/);
  const saved = await session.saveAdminState({ TranscodingTempPath: drive!.value, DownMixAudioBoost: 1.7 }, view.baselineSnapshot);
  assert.equal(writes, 1);
  assert.equal(saved.values.TranscodingTempPath, '/tmp/transcode');
  assert.equal(saved.values.DownMixAudioBoost, 1.7);
  assert.equal(saved.values.EnableThrottling, false);
  assert.deepEqual(stored.CodecConfigurations, [{ CodecId: 'changed elsewhere' }]);
});

test('a plugin without settings shows a read-only status while a dashboard keeps its actual link', async () => {
  const pages: { PluginId: string; Name: string }[] = [];
  const admin = adminOperations(async (path, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    if (path === 'web/ConfigurationPages') return Response.json(pages);
    if (path === 'Plugins/' + id + '/Configuration') return Response.json({});
    throw Error('Unexpected request: ' + path);
  }, address + '/');
  const plugin = 'plugin:' + id;
  for (const page of [plugin, 'html:' + id + ':Editor']) {
    const empty = await admin.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(empty.schema).valid);
    assert.deepEqual(empty.editableFields, []);
    assert.equal(empty.schema.sections[0]?.fields[0]?.statusKey, 'server:noEntries');
    assert.equal(empty.values.empty, 'No entries available.');
    await assert.rejects(admin.saveAdminState({ empty: 'new' }, empty.baselineSnapshot), /forbidden/);
    if (page === plugin) pages.push({ PluginId: id, Name: 'Editor' });
  }
  const linked = await admin.loadAdminState(plugin);
  assert.deepEqual(linked.schema.sections[0]?.fields.map(field => field.kind), ['sandbox-html-link']);
  assert.equal(linked.values.empty, undefined);
  assert.deepEqual(linked.editableFields, []);
});

test('administrator script grants bind to a unique resource and its current plugin owner', async () => {
  const pages = [{ PluginId: id, Name: 'Editor' }, { PluginId: id, Name: 'Editor.mjs' }];
  const fetched: string[] = [];
  const admin = adminOperations(async path => {
    if (path === 'web/ConfigurationPages') return Response.json(pages);
    if (path === 'Plugins/' + id + '/Configuration') return Response.json({});
    fetched.push(path);
    return path.includes('Editor.mjs') ? new Response('export default class Editor {}', { headers: { 'Content-Type': 'application/x-javascript' } })
      : new Response('<div data-role="page" data-controller="__plugin/Editor.mjs"></div>', { headers: { 'Content-Type': 'text/html' } });
  }, address + '/');
  const view = await admin.loadAdminState('html:' + id + ':Editor');
  const module = () => admin.readAdminResource(view.baselineSnapshot, 'configurationpage?name=Editor.mjs', 'script');
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  await assert.rejects(admin.readAdminResource({ pluginId: id, resources: ['Editor.mjs'] },
    'configurationpage?name=Editor.mjs', 'script'), /forbidden/);
  assert.equal(await module(), 'export default class Editor {}');
  const other = 'e'.repeat(32);
  assert.notEqual(other, id);
  pages.push({ PluginId: other, Name: 'EDITOR.MJS' });
  await assert.rejects(module(), /forbidden/);
  pages.pop();
  pages[1]!.PluginId = other;
  await assert.rejects(module(), /forbidden/);
  await assert.rejects(admin.readAdminResource(view.baselineSnapshot, 'https://other.invalid/web/ConfigurationPage?name=Editor.mjs', 'script'), /forbidden/);
  pages[1]!.PluginId = id;
  await admin.loadAdminState('plugin:' + id);
  await assert.rejects(module(), /configuration-changed/);
  assert.deepEqual(fetched, ['web/ConfigurationPage?name=Editor', 'web/ConfigurationPage?name=Editor.mjs']);
});

test('a late script cannot enter the editor that replaced its original form', async () => {
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
  const admin = adminOperations(async path => {
    if (path === 'web/ConfigurationPages') return Response.json([{ PluginId: id, Name: 'Editor' }, { PluginId: id, Name: 'Editor.js' }]);
    if (path === 'Plugins/' + id + '/Configuration') return Response.json({});
    if (path === 'web/ConfigurationPage?name=Editor') return new Response('<form></form>', { headers: { 'Content-Type': 'text/html' } });
    assert.equal(path, 'web/ConfigurationPage?name=Editor.js');
    entered.resolve();
    return finish.promise;
  }, address + '/');
  const editor = await admin.loadAdminState('html:' + id + ':Editor');
  const script = admin.readAdminResource(editor.baselineSnapshot, 'ConfigurationPage?name=Editor.js', 'script');
  await entered.promise;
  await admin.loadAdminState('html:' + id + ':Editor');
  finish.resolve(new Response('void 0', { headers: { 'Content-Type': 'application/javascript' } }));
  await assert.rejects(script, /configuration-changed/);
});

test('plugin actions bind to the installed version, its latest status and the uninstall grant', async () => {
  const rows = [
    { Id: id, Name: 'Extensions', Version: '2.0.0.0', CanUninstall: false, Status: 'Active' },
    { Id: id, Name: 'Extensions', Version: '1.0.0.0', CanUninstall: true, Status: 'Superseded' },
  ];
  const writes: string[] = [];
  const admin = adminOperations(async (path, init) => {
    if (path === 'Plugins') return Response.json(rows);
    writes.push(init?.method + ' ' + path);
    if (path.endsWith('/Disable')) rows.find(row => row.Version === '2.0.0.0')!.Status = 'Restart';
    if (init?.method === 'DELETE') rows.find(row => row.Version === '1.0.0.0')!.Status = 'Deleted';
    return new Response(null, { status: 204 });
  }, address);
  const menu = await admin.loadAdminState('plugins');
  assert.equal(menu.pages?.filter(row => row.value === 'plugin:' + id).length, 1);
  assert.deepEqual(menu.live, { topic: 'extensions', refreshSeconds: 30 });
  const view = await admin.loadAdminState('installed');
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  assert.deepEqual(view.live, menu.live);
  assert.ok(validateUiSchema(view.schema).valid);
  const act = (verb: string) => admin.performAdminAction('plugin:' + verb, {}, view.baselineSnapshot);
  await assert.rejects(act('Uninstall:0'), /forbidden/);
  await assert.rejects(act('Disable:1'), /forbidden/);
  rows[0]!.Status = 'Disabled';
  await assert.rejects(act('Disable:0'), /configuration-changed/);
  rows[0]!.Status = 'Active';
  rows.reverse();
  await assert.rejects(admin.performAdminAction('plugin:Disable:0', { Id: id }, view.baselineSnapshot), /forbidden/);
  const pending = await Promise.allSettled([act('Disable:0'), act('Disable:0')]);
  assert.equal(pending.filter(result => result.status === 'fulfilled').length, 1);
  assert.match(String(pending.find(result => result.status === 'rejected')?.reason), /configuration-changed/);
  await assert.rejects(act('Uninstall:1'), /configuration-changed/);
  const reordered = await admin.loadAdminState('installed');
  assert.deepEqual(reordered.schema.sections.map(section => section.id), view.schema.sections.map(section => section.id).reverse());
  const remove = () => admin.performAdminAction('plugin:Uninstall:0', {}, reordered.baselineSnapshot);
  rows[0]!.CanUninstall = false;
  await assert.rejects(remove(), /configuration-changed/);
  rows[0]!.CanUninstall = true;
  await remove();
  await assert.rejects(remove(), /configuration-changed/);
  assert.deepEqual(writes, ['POST Plugins/' + id + '/2.0.0.0/Disable', 'DELETE Plugins/' + id + '/1.0.0.0']);
  rows.push({ ...rows[0]! });
  await assert.rejects(admin.loadAdminState('installed'), /response/);
});

test('an unchanged Jellyfin restart flag cannot confirm removal or reinstallation', async () => {
  const release = { version: '2.0.0.0', checksum: 'a'.repeat(32), sourceUrl: 'https://downloads.example/test.zip',
    repositoryUrl: 'https://repository.example/index.json', repositoryName: 'Stable' };
  const row = { Id: id, Name: 'Reader', Version: release.version, CanUninstall: true, Status: 'Restart' };
  const writes: string[] = [];
  const admin = adminOperations(async (path, init) => {
    if (path === 'Packages') return Response.json([{ guid: id, name: row.Name, owner: 'Example', versions: [release] }]);
    if (path === 'Plugins') return Response.json([row]);
    writes.push(init!.method!);
    return new Response(null, { status: 204 });
  }, address);
  for (const [page, action] of [['installed', 'plugin:Uninstall:0'], ['package:' + id, 'install:0']] as const) {
    const view = await admin.loadAdminState(page);
    const submit = () => admin.performAdminAction(action, {}, view.baselineSnapshot);
    const outcome = await submit();
    assert.equal(outcome.outcome, 'blocked');
    assert.equal(outcome.refresh, true);
    assert.match(outcome.message, /could not be verified/);
    await assert.rejects(submit(), /configuration-changed/);
  }
  assert.deepEqual(writes, ['DELETE', 'POST']);
});

test('Jellyfin plugin changes must be visible on the exact version or awaiting restart', async () => {
  for (const [command, initial, changed, accepted] of [
    ['Disable', 'Active', 'Active', false],
    ['Enable', 'Disabled', 'Restart', true],
    ['Enable', 'Disabled', 'Active', true],
    ['Disable', 'Active', 'Disabled', true],
    ['Disable', 'Active', undefined, false],
    ['Uninstall', 'Active', 'Active', false],
    ['Uninstall', 'Disabled', undefined, true],
    ['Uninstall', 'Active', 'Restart', true],
    ['Uninstall', 'Restart', 'Deleted', true],
    ['Uninstall', 'Restart', undefined, true],
  ] as const) {
    let submitted = false;
    const admin = adminOperations(async path => {
      if (path === 'Plugins') {
        const row = { Id: id, Name: 'Reader', Version: '2.0.0.0', CanUninstall: true, Status: submitted ? changed : initial };
        return Response.json([...(row.Status ? [row] : []), { ...row, Version: '1.0.0.0', Status: 'Restart' }]);
      }
      submitted = true;
      return new Response(null, { status: 204 });
    }, address);
    const view = await admin.loadAdminState('installed');
    const result = admin.performAdminAction('plugin:' + command + ':0', {}, view.baselineSnapshot);
    if (accepted) assert.equal((await result).outcome, 'completed');
    else await assert.rejects(result, /configuration-changed/);
    assert.equal(submitted, true);
  }
});

test('scheduled updates are scoped to a reviewed catalog, can be revoked while offline and verify the resulting policy', async () => {
  const updates: { source: string; enabled: boolean; address: string | null } = {
    source: 'a'.repeat(64), enabled: false, address: 'https://plugins.example/list.json',
  };
  const node = { id: 'reader', version: '1.0.0', enabled: true, digest: 'c'.repeat(64), extensions: [], updates };
  const writes: unknown[] = [];
  let ignore = true;
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Reader', Version: node.version,
      Status: node.enabled ? 'Active' : 'Disabled', CanUninstall: true, NodePackage: node }]);
    assert.equal(path, 'Plugins/' + id + '/UpdatePolicy');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init?.body));
    writes.push(body);
    if (!ignore) updates.enabled = body.autoUpdate;
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address, { packages: { guard: packageGuard(request) }, labels: managerLabels });
  const load = () => admin.loadAdminState('installed', 'form', 'zh-CN');
  const original = await load();
  assert.ok(validateUiSchema(original.schema).valid);
  assert.deepEqual(Object.keys(original.baselineSnapshot).sort(), ['page', 'revision']);
  const enable = 'plugin:AllowUpdates:0', stop = 'plugin:StopUpdates:0';
  const fields = original.schema.sections[0]!.fields;
  const grant = fields.find(field => field.id === enable)!;
  assert.equal(grant.label, '启用自动更新');
  assert.ok(grant.confirmMessage?.includes('https://plugins.example/list.json'));
  assert.ok(grant.confirmMessage?.includes('Reader 1.0.0'));
  assert.ok(!JSON.stringify(original).includes(updates.source));
  assert.ok(!JSON.stringify(original).includes(node.digest));
  const change = () => admin.performAdminAction(enable, {}, original.baselineSnapshot);
  await assert.rejects(admin.performAdminAction(stop, {}, original.baselineSnapshot), /forbidden/);
  updates.source = 'b'.repeat(64);
  await assert.rejects(change(), /configuration-changed/);
  assert.equal(writes.length, 0);
  updates.source = 'a'.repeat(64);
  await assert.rejects(change(), /configuration-changed/);
  assert.deepEqual(writes, [{ installedDigest: node.digest, enabled: true, source: updates.source, autoUpdate: true }]);
  ignore = false;
  assert.equal((await admin.performAdminAction(enable, {}, (await load()).baselineSnapshot)).outcome, 'completed');
  node.enabled = false;
  updates.address = null;
  const paused = await load();
  assert.match(String(paused.values['updates:0']), /暂停更新/);
  assert.equal((await admin.performAdminAction(stop, {}, paused.baselineSnapshot)).outcome, 'completed');
  assert.deepEqual(writes.at(-1), { installedDigest: node.digest, enabled: false, source: updates.source, autoUpdate: false });
  const unavailable = await load();
  assert.equal(unavailable.schema.sections[0]!.fields.some(field => field.id === enable || field.id === stop), false);
  updates.address = 'https://plugins.example/list?token=private';
  await assert.rejects(load(), /response/);
});

test('active package features are localized, counted, reviewed again and verified after a change', async () => {
  const node = { id: 'reader', version: '1.0.0', enabled: true, digest: 'c'.repeat(64),
    extensions: ['itemResolver', 'recordingNfo', 'localImage', 'itemResolver', 'newKind'] };
  let writes = 0, ignore = true;
  const request = async (url: string, init?: RequestInit) => {
    if (url === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Reader', Version: '1.0.0',
      Status: node.enabled ? 'Active' : 'Disabled', CanUninstall: true, NodePackage: node }]);
    assert.equal(url, 'Plugins/' + id + '/1.0.0/Disable?installedDigest=' + node.digest + '&enabled=true&installedSource=none');
    assert.equal(init?.method, 'POST');
    writes++;
    if (!ignore) { node.enabled = false; node.extensions = []; }
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { packages: { guard: packageGuard(request) }, labels: managerLabels });
  const load = () => session.loadAdminState('installed', 'form', 'zh-CN');
  const form = await load();
  assert.ok(validateUiSchema(form.schema).valid);
  const features = String(form.values['features:0']);
  assert.match(features, /媒体库条目识别 × 2/);
  assert.match(features, /录像元数据/);
  assert.match(features, /本地图片发现/);
  assert.match(features, /newKind/);
  const fields = form.schema.sections[0]!.fields;
  assert.equal(fields.find(field => field.id === 'features:0')?.label, '已启用的扩展功能');
  assert.ok(fields.find(field => field.id === 'plugin:Disable:0')?.confirmMessage?.includes(features));
  assert.ok(!JSON.stringify(form).includes(node.digest));
  node.extensions.pop();
  await assert.rejects(session.performAdminAction('plugin:Disable:0', {}, form.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 0);
  const change = async () => session.performAdminAction('plugin:Disable:0', {}, (await load()).baselineSnapshot);
  await assert.rejects(change(), /configuration-changed/);
  assert.equal(writes, 1);
  ignore = false;
  assert.equal((await change()).outcome, 'completed');
  assert.equal(writes, 2);
  assert.equal((await load()).values['features:0'], '无启用的扩展功能');
  node.extensions = ['private/path'];
  await assert.rejects(load(), /response/);
});

test('a same-version replacement invalidates the settings editor, script grants and installation controls', async () => {
  const node = { id: 'example', version: '1.0.0', enabled: true, digest: 'c'.repeat(64) };
  const path = 'Plugins/' + id, page = 'plugin:' + id;
  const writes: string[] = [];
  let conflict = false, removed = false;
  const request = async (url: string, init?: RequestInit) => {
    if (url === 'Plugins?includeNodeDetails=true') return Response.json(removed ? [] : [{ Id: id, Name: 'Example', Version: '1.0.0',
      Status: 'Active', CanUninstall: true, NodePackage: { extensions: [], ...node } }]);
    if (url.startsWith(path + '/ConfigurationPage')) {
      const selected = '?installedDigest=' + node.digest + '&enabled=' + node.enabled;
      if (!url.includes(selected)) throw Object.assign(Error('request'), { status: 409 });
      if (url === path + '/ConfigurationPages' + selected) return Response.json([
        { Name: 'Editor', DisplayName: 'Editor', ContentType: 'text/html', ResourceOnly: false },
        { Name: 'Editor.js', DisplayName: 'Controller', ContentType: 'application/javascript', ResourceOnly: true },
      ]);
      assert.equal(url, path + '/ConfigurationPage' + selected + '&name=Editor');
      return new Response('<form></form>', { headers: { 'Content-Type': 'text/html' } });
    }
    if (url === path + '/Configuration') {
      if (!init?.method) return Response.json({ title: 'Initial' }, { headers: { ETag: '"settings,1"' } });
      assert.equal(new Headers(init.headers).get('if-match'), '"settings,1"');
      if (conflict) throw Object.assign(new Error('request'), { status: 412 });
    }
    writes.push(init?.method + ' ' + url);
    if (init?.method === 'DELETE') removed = true;
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { packages: { guard: packageGuard(request) }, reviewConfiguration: configurationEditor(request) });
  const installed = await session.loadAdminState('installed');
  const disable = () => session.performAdminAction('plugin:Disable:0', {}, installed.baselineSnapshot);
  const editor = await session.loadAdminState('html:' + id + ':Editor');
  assert.ok(!JSON.stringify([installed, editor]).includes(node.digest));
  node.digest = 'b'.repeat(64);
  await assert.rejects(disable(), /configuration-changed/);
  await assert.rejects(session.readAdminResource(editor.baselineSnapshot, 'ConfigurationPage?name=Editor.js', 'script'), /configuration-changed/);
  await assert.rejects(session.saveAdminState({ configuration: '{"title":"New"}' }, editor.baselineSnapshot), /configuration-changed/);
  const form = await session.loadAdminState(page);
  node.enabled = false;
  await assert.rejects(session.saveAdminState({ title: 'New' }, form.baselineSnapshot), /configuration-changed/);
  node.enabled = true;
  conflict = true;
  await assert.rejects(session.saveAdminState({ title: 'New' }, form.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(writes, []);
  conflict = false;
  const current = await session.loadAdminState('installed');
  await assert.rejects(disable(), /configuration-changed/);
  await session.performAdminAction('plugin:Uninstall:0', {}, current.baselineSnapshot);
  assert.deepEqual(writes, ['DELETE ' + path + '/1.0.0?installedDigest=' + node.digest + '&enabled=true&installedSource=none']);
});

test('named NFO and declared account settings recheck the selected user and keep other account details private', async () => {
  for (const route of ['package', 'named', 'upstream']) {
    const named = route !== 'package', conditional = route !== 'upstream';
    const page = named ? 'xbmcmetadata' : 'plugin:' + id;
    const key = named ? 'UserId' : 'HistoryOwner';
    const endpoint = named ? 'System/Configuration/xbmcmetadata' : 'Plugins/' + id + '/Configuration';
    const entry = { id: key, kind: 'text', label: 'History owner', nullable: true, editor: 'user' };
    const node = { id: 'choices', version: '1.0.0', enabled: true, digest: 'c'.repeat(64), settings: [
      entry, { id: 'SaveImagePathsInNfo', label: 'Include paths', kind: 'switch' },
      { ...entry, id: 'SecondOwner' },
    ] };
    const alice = { Id: 'b'.repeat(32), Name: 'Alice', Policy: { AuthenticationProviderId: 'private-provider' } };
    const bob = { Id: 'CCCCCCCC-CCCC-CCCC-CCCC-CCCCCCCCCCCC', Name: 'Bob', Policy: alice.Policy };
    const later = { ...alice, Id: 'd'.repeat(32), Name: 'New user' };
    let users = [alice, bob], writes = 0, lists = 0;
    const selected = 'c'.repeat(32);
    const stored: Record<string, unknown> = { SaveImagePathsInNfo: true, ...(named ? {} : {
      HistoryOwner: null, SecondOwner: alice.Id.toUpperCase(), Extra: 'private-unreported',
    }) };
    const request = async (path: string, init?: RequestInit) => {
      if (path === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Choices',
        Version: '1.0.0', Status: 'Active', CanUninstall: true, NodePackage: { extensions: [], ...node } }]);
      if (path === 'Users') { lists++; return Response.json(users); }
      assert.equal(path, endpoint);
      const tag = '"settings-' + writes + '"';
      if (!init?.method) return Response.json(stored, { headers: { ETag: tag } });
      assert.equal(init.method, 'POST');
      assert.equal(new Headers(init.headers).get('if-match'), conditional ? tag : null);
      Object.assign(stored, JSON.parse(String(init.body)));
      writes++;
      return new Response(null, { status: 204 });
    };
    const session = adminOperations(request, address, {
      packages: { guard: packageGuard(request) }, reviewConfiguration: conditional ? configurationEditor(request) : undefined,
    });
    const form = await session.loadAdminState(page);
    assert.ok(validateUiSchema(form.schema).valid);
    assert.equal(lists, 1);
    assert.equal(form.values[key], '');
    assert.equal(form.schema.sections[0]!.fields[0]?.kind, 'select');
    assert.deepEqual(form.schema.sections[0]!.fields[0]?.options?.map(option => [option.value, option.label]),
      [['', 'No account'], [alice.Id, 'Alice'], [selected, 'Bob']]);
    if (!named) assert.equal(form.values.SecondOwner, alice.Id);
    assert.doesNotMatch(JSON.stringify(form), /private-|AuthenticationProviderId/);
    const save = (value: string) => session.saveAdminState({ [key]: value }, form.baselineSnapshot);
    users = [alice, later];
    await assert.rejects(save(selected), /configuration-changed/);
    await assert.rejects(save(later.Id), /invalid-setting/);
    users = [alice, { ...bob, Name: 'Someone else' }];
    await assert.rejects(save(selected), /configuration-changed/);
    users = [alice, { ...alice, Id: alice.Id.toUpperCase() }];
    await assert.rejects(save(alice.Id), /response/);
    users = [bob, alice];
    assert.equal(writes, 0);
    const saved = await save(selected);
    assert.equal(stored[key], bob.Id);
    assert.equal(saved.values[key], selected);
    if (!named) assert.equal(stored.Extra, 'private-unreported');
    await assert.rejects(save(alice.Id), /configuration-changed/);
    users = [alice];
    const unavailable = await session.loadAdminState(page);
    assert.equal(unavailable.values[key], 'missing');
    assert.ok(unavailable.schema.sections[0]!.fields[0]?.options?.find(option => option.value === 'missing')?.disabled);
    assert.doesNotMatch(JSON.stringify(unavailable), /cccccccc/i);
    await assert.rejects(session.saveAdminState({ [key]: 'missing' }, unavailable.baselineSnapshot), /invalid-setting/);
    const changed = await session.saveAdminState({ SaveImagePathsInNfo: false }, unavailable.baselineSnapshot);
    assert.equal(stored[key], bob.Id);
    const cleared = await session.saveAdminState({ [key]: '' }, changed.baselineSnapshot);
    assert.equal(cleared.values[key], '');
    assert.equal(stored[key], '');
    assert.equal(stored.SaveImagePathsInNfo, false);
    assert.equal(writes, 3);
  }
});

test('package array editors preserve unknown library entries, validate available choices and normalize only edited origins', async () => {
  const page = 'plugin:' + id;
  const first = 'b'.repeat(32), second = 'c'.repeat(32), old = 'd'.repeat(32);
  const node = { id: 'preferences', version: '1.0.0', enabled: true, digest: 'c'.repeat(64), settings: [
    { id: 'Folders', label: 'Libraries', kind: 'json', shape: 'array', editor: 'media-folders' },
    { id: 'More', label: 'Extra', kind: 'json', shape: 'array', editor: 'media-folders', nullable: true },
    { id: 'Servers', label: 'Servers', kind: 'json', shape: 'array', editor: 'http-origins', nullable: true },
  ] };
  const stored = { Folders: [first.toUpperCase(), null, 'legacy', old], More: null, Servers: ['https://LOCAL.example:443/'] };
  const movies = { Id: first, Name: 'Movies', Path: '/private/root' };
  const music = { Id: 'cccccccc-cccc-cccc-cccc-cccccccccccc', Name: 'Music', Path: '/private/audio' };
  let folders = [movies, music], reads = 0, writes = 0, swap = false;
  const request = async (url: string, init?: RequestInit) => {
    if (url === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Preferences',
      Version: '1.0.0', Status: 'Active', CanUninstall: true, NodePackage: { extensions: [], ...node } }]);
    if (url === 'Library/MediaFolders') {
      reads++;
      if (swap) node.digest = 'b'.repeat(64);
      return Response.json({ Items: folders });
    }
    assert.equal(url, 'Plugins/' + id + '/Configuration');
    const tag = '"settings-' + writes + '"';
    if (!init?.method) return Response.json(stored, { headers: { ETag: tag } });
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    Object.assign(stored, JSON.parse(String(init.body)));
    writes++;
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { packages: { guard: packageGuard(request) } });
  const form = await session.loadAdminState(page);
  assert.ok(validateUiSchema(form.schema).valid);
  assert.equal(reads, 1);
  assert.doesNotMatch(JSON.stringify(form), /private|legacy/);
  const [picker, extra, lines] = form.schema.sections[0]!.fields;
  assert.deepEqual(picker?.options, [{ value: first, label: 'Movies' }, { value: second, label: 'Music' }, { value: old, label: old }]);
  assert.equal(extra?.options?.length, 2);
  assert.equal(lines?.format, 'http-origins');
  assert.deepEqual(form.values, { Folders: [first, old], More: [], Servers: 'https://LOCAL.example:443/' });
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, form.baselineSnapshot);
  for (const bad of ['https://user:pass@local', 'https://local/path', 'https://local/..', 'http://local?', 'https://local#',
    'file://local', 'ftp://local', 'https://local\ninvalid', 'https://[::1]:99999']) {
    await assert.rejects(save({ Servers: bad }), /invalid-setting/);
  }
  await assert.rejects(save({ Folders: [first, first] }), /invalid-setting/);
  folders = [movies];
  await assert.rejects(save({ Folders: [second] }), /invalid-setting/);
  assert.equal(writes, 0);
  folders = [movies, music];
  const changed = await save({ Folders: [first, second] });
  assert.deepEqual(stored, { Folders: [first.toUpperCase(), null, 'legacy', second], More: null, Servers: ['https://LOCAL.example:443/'] });
  const origins = await session.saveAdminState({ Servers: 'https://EXAMPLE.org:443/\r\n\nhttp://[::1]:8080 \nhttps://example.org' },
    changed.baselineSnapshot);
  assert.deepEqual(stored.Servers, ['https://example.org', 'http://[::1]:8080']);
  assert.equal(origins.values.Servers, 'https://example.org\nhttp://[::1]:8080');
  folders = [];
  const none = await session.loadAdminState(page);
  assert.equal(none.schema.sections[0]?.fields[1]?.kind, 'status-card');
  assert.ok(!none.editableFields?.includes('More'));
  await assert.rejects(session.saveAdminState({ More: [first] }, none.baselineSnapshot), /forbidden/);
  folders = [movies, movies];
  await assert.rejects(session.loadAdminState(page), /response/);
  folders = [movies];
  swap = true;
  await assert.rejects(session.loadAdminState(page), /configuration-changed/);
  assert.equal(writes, 2);
});

test('declared settings keep private fields in the source, mask custom credentials and bind edits to the reviewed package', async () => {
  const options = [{ value: 'blue', label: 'Blue' }, { value: 'green', label: 'Green' }];
  const declarations = [
    { id: 'Active', kind: 'switch', label: 'Enabled' },
    { id: 'Pass', kind: 'secret', label: 'Entry code', description: 'For downloads.', defaultValue: 'untrusted-default' },
    { id: 'ServerToken', kind: 'text', label: 'Service code' },
    { id: 'Limit', kind: 'number', label: 'Concurrent operations', min: 1, max: 5, integer: true },
    { id: 'Note', kind: 'text', label: { 'en-US': 'Details', 'zh-CN': '详情' }, nullable: true, multiline: true },
    { id: 'Primary', kind: 'select', label: 'Primary palette', options },
    { id: 'Allowed', kind: 'multiselect', label: 'Allowed palettes', options },
    { id: 'Rules', kind: 'json', label: 'Overrides', shape: 'array', nullable: true },
  ];
  const node = { id: 'example', version: '1.0.0', enabled: true, digest: 'c'.repeat(64), settings: declarations,
    overriddenSettings: undefined as string[] | undefined };
  const path = 'Plugins/' + id + '/Configuration', page = 'plugin:' + id;
  const stored: Record<string, unknown> = { Active: true, Pass: 'private-original', ServerToken: 'private-service',
    Limit: 4, Note: null, Primary: 'blue', Allowed: ['blue'], Rules: null, Internal: 'private-internal' };
  let writes = 0, replace = false, conflict = false;
  const request = async (url: string, init?: RequestInit) => {
    if (url === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Example', Version: '1.0.0',
      Status: node.enabled ? 'Active' : 'Disabled', CanUninstall: true, NodePackage: { extensions: [], ...node } }]);
    assert.equal(url, path, 'A declared editor must never fetch an HTML resource');
    const tag = '"settings,' + writes + '"';
    if (!init?.method) {
      if (replace) node.digest = 'b'.repeat(64);
      return Response.json(stored, { headers: { ETag: tag } });
    }
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    if (conflict) throw Object.assign(new Error('request'), { status: 412 });
    writes++;
    const body = JSON.parse(String(init.body));
    assert.equal(body.Internal, stored.Internal);
    assert.equal(body.ServerToken, stored.ServerToken);
    Object.assign(stored, body);
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { packages: { guard: packageGuard(request) } });
  await assert.rejects(session.loadAdminState('html:' + id + ':Editor', 'form'), /forbidden/);
  const form = await session.loadAdminState(page, 'form', 'zh-CN');
  assert.ok(validateUiSchema(form.schema).valid);
  assert.equal(form.document, undefined);
  assert.equal(form.pages, undefined);
  assert.doesNotMatch(JSON.stringify(form), /private-|untrusted-default|Internal|cccccc/);
  const section = form.schema.sections[0];
  assert.ok(section);
  const fields = section.fields;
  assert.equal(fields.find(field => field.id === 'Note')?.label, '详情');
  assert.equal(fields.find(field => field.id === 'Note')?.multiline, true);
  assert.equal(fields.find(field => field.id === 'Limit')?.step, 1);
  assert.deepEqual(fields.filter(field => field.kind === 'secret').map(field => field.id), ['Pass', 'ServerToken']);
  assert.equal(form.values.Pass, '');
  assert.equal(form.values.Note, '');
  assert.equal(form.values.Rules, 'null');
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, form.baselineSnapshot);
  await assert.rejects(save({ Internal: 0 }), /forbidden/);
  for (const changes of [{ Limit: 0 }, { Limit: 1.5 }, { Limit: 6 }, { Active: 'true' }, { Allowed: ['blue', 'blue'] },
    { Primary: 'red' }, { Rules: '{}' }, { Rules: 'invalid' }, { Pass: '' }, { Pass: 'code', 'clearSecret:Pass': true }]) {
    await assert.rejects(save(changes), /invalid-setting/);
  }
  assert.equal(writes, 0);
  stored.Internal = 'private-concurrent';
  stored.Pass = 'private-rotated';
  await assert.rejects(save({ 'clearSecret:Pass': true }), /configuration-changed/);
  conflict = true;
  await assert.rejects(save({ Note: 'stale' }), /configuration-changed/);
  conflict = false;
  const changed = await save({ Active: false, Limit: 5, Note: 'Top\nBottom', Primary: 'green', Allowed: ['green', 'blue'], Rules: '[{"x":true}]' });
  assert.equal(writes, 1);
  assert.deepEqual({ ...stored }, { Active: false, Limit: 5, Note: 'Top\nBottom', Primary: 'green', Allowed: ['green', 'blue'],
    Rules: [{ x: true }], Pass: 'private-rotated', ServerToken: 'private-service', Internal: 'private-concurrent' });
  const replaced = await session.saveAdminState({ Pass: 'private-new', Rules: 'null' }, changed.baselineSnapshot);
  assert.doesNotMatch(JSON.stringify(replaced), /private-/);
  assert.equal(stored.Pass, 'private-new');
  assert.equal(stored.Rules, null);
  const cleared = await session.saveAdminState({ 'clearSecret:Pass': true }, replaced.baselineSnapshot);
  assert.equal(stored.Pass, '');
  assert.ok(!Object.hasOwn(cleared.values, 'clearSecret:Pass'));
  replace = true;
  await assert.rejects(session.loadAdminState(page), /configuration-changed/);
  await assert.rejects(session.saveAdminState({ Limit: 2 }, cleared.baselineSnapshot), /configuration-changed/);
  replace = false;
  assert.equal(writes, 3);
  const updated = await session.loadAdminState(page);
  await assert.rejects(session.saveAdminState({ 'restoreDefault:Pass': true }, updated.baselineSnapshot), /forbidden/);
  assert.equal(writes, 3);
  for (const invalid of [['Internal'], ['Pass', 'Pass']]) {
    node.overriddenSettings = invalid;
    await assert.rejects(session.loadAdminState(page), /response/);
  }
  stored.Pass = 'private-override';
  node.overriddenSettings = ['Pass'];
  const custom = await session.loadAdminState(page);
  assert.ok(validateUiSchema(custom.schema).valid);
  const restore = { 'restoreDefault:Pass': true };
  assert.doesNotMatch(JSON.stringify(custom), /private-/);
  for (const field of custom.schema.sections.flatMap(section => section.fields)) {
    if (['Pass', 'clearSecret:Pass'].includes(field.id)) {
      assert.equal(isUiFieldEnabled(field, custom.values), true);
      assert.equal(isUiFieldEnabled(field, { ...custom.values, ...restore }), false);
    }
  }
  const reset = (input = {}) => session.saveAdminState({ ...restore, ...input }, custom.baselineSnapshot);
  await assert.rejects(reset({ Pass: 'new' }), /invalid-setting/);
  await assert.rejects(reset({ 'clearSecret:Pass': true }), /invalid-setting/);
  await assert.rejects(reset({ 'restoreDefault:Pass': false }), /invalid-setting/);
  node.overriddenSettings = [];
  await assert.rejects(reset(), /configuration-changed/);
  node.overriddenSettings = ['Pass'];
  stored.Pass = 'private-concurrent';
  await assert.rejects(reset(), /configuration-changed/);
  assert.equal(writes, 3);
  stored.Pass = 'private-override';
  // The fake server accepts the write but merges the document, keeping the override.
  await assert.rejects(reset(), /configuration-unverified/);
  assert.equal(writes, 4);
  node.overriddenSettings = undefined;
  node.settings = declarations.concat(declarations.slice(0, 1));
  await assert.rejects(session.loadAdminState(page), /response/);
  node.settings = [{ id: 'Pass', label: 'Command', kind: 'danger-action' }];
  await assert.rejects(session.loadAdminState(page), /response/);
  node.settings = declarations;
  delete stored.Primary;
  await assert.rejects(session.loadAdminState(page), /response/);
  node.enabled = false;
  assert.ok(!Object.hasOwn((await session.loadAdminState(page)).values, 'Primary'));
});

test('plugin artwork is scoped to the offered version and the current private review', async () => {
  const image = 'https://catalog.example/images/reader.png';
  const pkg = { name: 'Reader', guid: id, owner: 'Example', imageUrl: image,
    versions: [{ version: '1.0.0', repositoryUrl: 'https://catalog.example/manifest.json', repositoryName: 'Catalog' }] };
  const rows = [{ Id: id, Version: '1.0.0', Name: 'Reader', Status: 'Active', HasImage: true },
    { Id: id, Version: '0.9.0', Name: 'Reader', Status: 'Superseded', HasImage: false }];
  const session = adminOperations(async path => {
    if (path === 'Plugins') return Response.json(rows);
    if (path === 'Packages') return Response.json([pkg]);
    throw new Error('Unexpected image request');
  }, address + '?token=private');
  const installed = await session.loadAdminState('installed');
  assert.ok(validateUiSchema(installed.schema).valid);
  assert.deepEqual(installed.schema.sections.flatMap(section => section.fields.filter(field => field.kind === 'image-preview')
    .map(field => field.id)), ['icon:0']);
  assert.equal(await session.readAdminImage(installed.baselineSnapshot, 'icon:0'), address + '/Plugins/' + id + '/1.0.0/Image');
  for (const field of ['icon', 'icon:1', 'icon:00', 'icon:2', 'icon:0/../1']) {
    await assert.rejects(session.readAdminImage(installed.baselineSnapshot, field), /forbidden/);
  }
  const page = 'package:' + id;
  const first = await session.loadAdminState(page);
  assert.equal(await session.readAdminImage(first.baselineSnapshot, 'icon'), image);
  for (const url of [image + '?token=private', 'file:///local.png', 'http://user:pass@catalog.example/icon', 'data:image/png;base64,AAAA']) {
    pkg.imageUrl = url;
    const changed = await session.loadAdminState(page);
    assert.ok(!changed.schema.sections.some(section => section.fields.some(field => field.kind === 'image-preview')));
    assert.doesNotMatch(JSON.stringify(changed), /private|catalog\.example\/icon|local\.png|data:image/);
    await assert.rejects(session.readAdminImage(changed.baselineSnapshot, 'icon'), /forbidden/);
    await assert.rejects(session.readAdminImage(first.baselineSnapshot, 'icon'), /configuration-changed/);
  }
});

test('a selected plugin release cannot change its checksum or silently cross repositories', async () => {
  const release = { version: '1.2.3', checksum: 'a'.repeat(64), sourceUrl: 'https://downloads.example/test.zip',
    repositoryUrl: 'https://repository.example/index.json?flavor=stable&v=1', repositoryName: 'Stable' };
  const pkg = { name: 'Plugin & Tools', guid: id, owner: 'Example', versions: [release] };
  const calls: string[] = [];
  const request = async (path: string) => {
    if (path === 'Packages') return Response.json([pkg]);
    if (path === 'Plugins') return Response.json(calls.length
      ? [{ Id: id, Name: pkg.name, Version: release.version, CanUninstall: true, Status: 'Restart' }] : []);
    calls.push(path);
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address);
  const page = 'package:' + id;
  const view = await admin.loadAdminState(page);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  assert.doesNotMatch(JSON.stringify(view), /flavor=stable/);
  const apply = () => admin.performAdminAction('install:0', {}, view.baselineSnapshot);
  release.checksum = 'b'.repeat(64);
  await assert.rejects(apply(), /configuration-changed/);
  release.checksum = 'a'.repeat(64);
  pkg.versions.push({ ...release, repositoryUrl: 'https://alternative.example/index.json' });
  await assert.rejects(apply(), /configuration-changed/);
  const ambiguous = await admin.loadAdminState(page);
  assert.ok(!ambiguous.schema.sections.some(section => section.fields.some(field => field.kind === 'danger-action')));
  const pinned = adminOperations(request, address, { packages: { pinRepository: true } });
  const selected = await pinned.loadAdminState(page);
  pkg.versions.reverse();
  await pinned.performAdminAction('install:0', {}, selected.baselineSnapshot);
  assert.deepEqual(calls, ['Packages/Installed/Plugin%20%26%20Tools?' + new URLSearchParams({
    assemblyGuid: id, version: release.version, repositoryUrl: release.repositoryUrl, checksum: release.checksum,
  })]);
  release.checksum = '';
  assert.ok(!(await pinned.loadAdminState(page)).schema.sections.some(section => section.fields.some(field => field.id === 'install:1')));
});

test('Jellyfin catalog reviews track all existing versions and reject missing installation results', async () => {
  const release = { version: '2.1.0.0', checksum: 'a'.repeat(32), sourceUrl: 'https://downloads.example/test.zip',
    repositoryUrl: 'https://repository.example/index.json', repositoryName: 'Stable' };
  const current = { Id: id, Name: 'Reader', Version: '2.0.0.0', CanUninstall: true, Status: 'Active' };
  const old = { ...current, Version: '1.0.0.0', Status: 'Superseded' };
  const rows = [current, old];
  let writes = 0;
  const admin = adminOperations(async (path, init) => {
    if (path === 'Packages') return Response.json([{ guid: id, name: current.Name, owner: 'Example', versions: [release] }]);
    if (path === 'Plugins') return Response.json(rows);
    assert.equal(init?.method, 'POST');
    writes++;
    if (writes === 2) rows.push({ ...current, Status: 'Restart', Version: release.version });
    return new Response(null, { status: 204 });
  }, address);
  const load = () => admin.loadAdminState('package:' + id);
  const review = await load();
  assert.equal(review.values.installed, 'Reader · 1.0.0.0 · Superseded\nReader · 2.0.0.0 · Active');
  const apply = () => admin.performAdminAction('install:0', {}, review.baselineSnapshot);
  old.Status = 'Deleted';
  await assert.rejects(apply(), /configuration-changed/);
  assert.equal(writes, 0);
  old.Status = 'Superseded';
  rows.reverse();
  await assert.rejects(apply(), /configuration-changed/);
  assert.equal(writes, 1);
  const next = await load();
  assert.equal((await admin.performAdminAction('install:0', {}, next.baselineSnapshot)).outcome, 'completed');
  assert.equal(writes, 2);
});

test('catalog confirmations bind each publisher and distinguish retained settings from a fresh install', async () => {
  const release = { version: '2.0.0', name: 'Audio & video', owner: 'New + team', checksum: 'a'.repeat(64),
    source: 'e'.repeat(64),
    sourceUrl: 'https://downloads.example/test.zip?access=private', repositoryUrl: 'https://repository.example/index.json',
    repositoryName: 'Stable' };
  const other = { ...release, version: '1.0.0', name: 'Old name', owner: 'Original team' };
  const pkg = { guid: id, name: other.name, owner: other.owner, description: 'First repository only',
    NodePackage: { id: 'player', retained: true }, versions: [release, other] };
  let written = false;
  const receipt = { guid: id, id: 'player', version: release.version, digest: 'c'.repeat(64), enabled: false };
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'Packages?includeNodeDetails=true') return Response.json([pkg]);
    if (path === 'Plugins?includeNodeDetails=true') return Response.json(written ? [{
      Id: id, Name: release.name, Version: release.version, Status: 'Disabled', NodePackage: { ...receipt, extensions: [],
        updates: { source: release.source, enabled: false } },
    }] : []);
    assert.equal(init?.method, 'POST');
    assert.equal(path, 'Packages/Installed/Audio%20%26%20video?' + new URLSearchParams({ assemblyGuid: id, version: release.version,
      repositoryUrl: release.repositoryUrl, checksum: release.checksum, catalogOwner: release.owner,
      installOnly: 'true', retained: 'true', includeNodeDetails: 'true' }));
    written = true;
    return Response.json(receipt);
  };
  const admin = adminOperations(request, address, { packages: { guard: packageGuard(request), pinRepository: true }, labels: managerLabels });
  const page = 'package:' + id;
  const review = await admin.loadAdminState(page);
  assert.ok(validateUiSchema(review.schema).valid);
  assert.doesNotMatch(JSON.stringify(review), /access=private|First repository only/);
  assert.equal(review.values.description, 'player');
  const confirmation = review.schema.sections.flatMap(section => section.fields).find(field => field.id === 'install:0')!.confirmMessage!;
  assert.ok(confirmation.includes(release.name));
  assert.ok(confirmation.includes(release.owner));
  assert.ok(!confirmation.includes(other.owner));
  for (const content of [confirmation, String(review.values['release:0'])]) {
    assert.match(content, /Reinstalling will reuse the saved data and settings/);
    assert.match(content, /Status after installation · Disabled/);
    assert.match(content, /Automatic updates · Disabled/);
  }
  const apply = () => admin.performAdminAction('install:0', {}, review.baselineSnapshot);
  pkg.NodePackage.retained = false;
  await assert.rejects(apply(), /configuration-changed/);
  pkg.NodePackage.retained = true;
  release.owner = 'Replaced';
  await assert.rejects(apply(), /configuration-changed/);
  assert.equal(written, false);
  release.owner = 'New + team';
  release.source = 'f'.repeat(64);
  await assert.rejects(apply(), /configuration-changed/);
  release.source = 'e'.repeat(64);
  pkg.versions.reverse();
  assert.equal((await apply()).message, 'Audio & video 2.0.0 · Disabled');
  assert.equal(written, true);
  await assert.rejects(apply(), /configuration-changed/);
  await assert.rejects(admin.loadAdminState(page), /configuration-changed/);
  Reflect.deleteProperty(pkg.NodePackage, 'retained');
  await assert.rejects(admin.loadAdminState(page), /response/);
});

test('catalog updates retain grants only for the same repository and reject a stale review before posting', async () => {
  const updates = { enabled: true, source: 'a'.repeat(64) };
  const current = { guid: id, id: 'player', enabled: true, digest: 'c'.repeat(64), version: '1.0.0' };
  const version = '2.0.0', receipt = { ...current, digest: 'd'.repeat(64), version };
  const release = { version, source: updates.source, owner: 'Example', name: 'Audio', checksum: 'a'.repeat(64),
    sourceUrl: 'https://downloads.example/test.zip', repositoryUrl: 'https://repository.example/index.json', repositoryName: 'Stable' };
  let written = false;
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'Packages?includeNodeDetails=true') return Response.json([{ guid: id, name: 'Audio', owner: 'Example',
      NodePackage: { id: current.id, retained: false }, versions: [release] }]);
    if (path === 'Plugins?includeNodeDetails=true') return Response.json([{
      Id: id, Name: 'Audio', Version: written ? version : current.version, Status: 'Active',
      NodePackage: { ...(written ? receipt : current), extensions: [], updates: written ? { source: release.source, enabled: false } : updates },
    }]);
    assert.equal(init?.method, 'POST');
    const query = new URL(path, 'https://host.example').searchParams;
    assert.equal(query.get('installedSource'), updates.source);
    assert.equal(query.get('installedAutoUpdate'), 'true');
    written = true;
    return Response.json(receipt);
  };
  const admin = adminOperations(request, address, { packages: { guard: packageGuard(request), pinRepository: true } });
  const page = 'package:' + id;
  const first = await admin.loadAdminState(page);
  assert.match(String(first.values['release:0']), /Automatic updates · Enabled/);
  updates.enabled = false;
  await assert.rejects(admin.performAdminAction('install:0', {}, first.baselineSnapshot), /configuration-changed/);
  assert.equal(written, false);
  updates.enabled = true;
  release.source = 'b'.repeat(64);
  release.repositoryUrl = 'https://another.example/index.json';
  const next = await admin.loadAdminState(page);
  assert.match(String(next.values['release:0']), /Automatic updates · Disabled/);
  const confirm = next.schema.sections.flatMap(section => section.fields).find(field => field.id === 'install:0')!.confirmMessage!;
  assert.match(confirm, /Automatic updates · Disabled/);
  assert.equal((await admin.performAdminAction('install:0', {}, next.baselineSnapshot)).outcome, 'completed');
  assert.equal(written, true);
});

test('node package lookups reject the same GUID in multiple formats even with distinct plugin names', async () => {
  const guard = packageGuard(async () => Response.json([id, 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA'].map((Id, i) => ({
    Id, Name: 'Player', Version: '1.0.0', Status: 'Active', NodePackage: { id: 'player' + i, version: '1.0.0',
      extensions: [], enabled: true, digest: 'c'.repeat(64) },
  }))));
  await assert.rejects(guard.installations(), /response/);
});

test('a replaced package review cannot authorize a delayed install and a lost receipt cannot be replayed', async () => {
  const started = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const release = { version: '1.2.3', checksum: 'a'.repeat(64), sourceUrl: 'https://downloads.example/test.zip',
    repositoryUrl: 'https://repository.example/index.json', repositoryName: 'Stable' };
  let delay = false, writes = 0;
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'Packages?includeNodeDetails=true') return Response.json([{ guid: id, name: 'Example', owner: 'Example',
      NodePackage: { id: 'example', retained: false }, versions: [{ ...release, name: 'Example', owner: 'Example', source: 'e'.repeat(64) }] }]);
    if (path === 'Plugins?includeNodeDetails=true') {
      if (delay) {
        delay = false;
        started.resolve();
        await finish.promise;
      }
      return Response.json([]);
    }
    assert.equal(init?.method, 'POST');
    writes++;
    throw new Error('connection-lost');
  };
  const admin = adminOperations(request, address, { packages: { guard: packageGuard(request), pinRepository: true } });
  const load = () => admin.loadAdminState('package:' + id);
  const first = await load();
  delay = true;
  const pending = admin.performAdminAction('install:0', {}, first.baselineSnapshot);
  await Promise.race([started.promise, pending.then(() => assert.fail('Unexpected install'))]);
  const next = await load();
  finish.resolve();
  await assert.rejects(pending, /configuration-changed/);
  assert.equal(writes, 0);
  const install = () => admin.performAdminAction('install:0', {}, next.baselineSnapshot);
  await assert.rejects(install(), /connection-lost/);
  await assert.rejects(install(), /configuration-changed/);
  assert.equal(writes, 1);
});

test('cancellation follows one reviewed installation and completion can win the race', async () => {
  for (const mode of ['cancel', 'early', 'committed', 'conflict', 'before'] as const) {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<Response>();
    const release = { version: '1.2.3', checksum: 'a'.repeat(64), sourceUrl: 'https://downloads.example/test.zip',
      repositoryUrl: 'https://repository.example/index.json', repositoryName: 'Stable' };
    const control = new AbortController();
    const operation = { id: '7'.repeat(32), signal: control.signal };
    const conflict = Object.assign(new Error('request'), { status: 409 });
    let deletes = 0;
    const request = async (path: string, init?: RequestInit) => {
      if (path === 'Packages?includeNodeDetails=true') return Response.json([{ name: 'Test', guid: id, owner: '',
        NodePackage: { id: 'test', retained: false }, versions: [{ ...release, name: 'Test', owner: '', source: 'e'.repeat(64) }] }]);
      if (path === 'Plugins?includeNodeDetails=true') return Response.json(mode === 'committed' && deletes ? [
        { Id: id, Name: 'Test', Version: release.version, Status: 'Active',
          NodePackage: { extensions: [], id: 'test', version: release.version, enabled: true, digest: 'c'.repeat(64),
            updates: { source: 'e'.repeat(64), enabled: false } } },
      ] : []);
      if (init?.method === 'POST') {
        assert.equal(path, 'Packages/Installed/Test?' + new URLSearchParams({ assemblyGuid: id, version: release.version,
          repositoryUrl: release.repositoryUrl, checksum: release.checksum, catalogOwner: '', installOnly: 'true', retained: 'false',
          includeNodeDetails: 'true', installationId: operation.id }));
        entered.resolve();
        return finish.promise;
      }
      assert.equal(init?.method, 'DELETE');
      assert.equal(path, 'Packages/Installing/' + id + '?installationId=' + operation.id);
      if (++deletes === 1 && mode === 'early') throw conflict;
      if (mode === 'committed') finish.resolve(Response.json({ id: 'test', guid: id,
        version: release.version, digest: 'c'.repeat(64), enabled: true }));
      else finish.reject(conflict);
      if (mode === 'conflict' || mode === 'committed') throw conflict;
      return new Response(null, { status: 204 });
    };
    const admin = adminOperations(request, address, { packages: { pinRepository: true, guard: packageGuard(request) } });
    const view = await admin.loadAdminState('package:' + id);
    assert.ok(validateUiSchema(view.schema).valid);
    assert.ok(view.schema.sections.some(section => section.fields.some(field => field.id === 'install:0' && field.cancellable)));
    if (mode === 'before') control.abort();
    const pending = admin.performAdminAction('install:0', {}, view.baselineSnapshot, operation);
    if (mode !== 'before') {
      await Promise.race([entered.promise, pending.then(() => assert.fail('Installation ended before admission'))]);
      control.abort();
    }
    if (mode === 'conflict') await assert.rejects(pending, /configuration-changed/);
    else assert.equal((await pending).outcome, mode === 'committed' ? 'completed' : 'blocked');
    assert.equal(deletes, mode === 'early' ? 2 : mode === 'before' ? 0 : 1);
  }
});

test('repository receipts allow disabled installs and reject replacements with the same version', async () => {
  const receipt = { guid: id, id: 'fixture', version: '1.0.0', enabled: false, digest: 'd'.repeat(64) };
  for (const mode of ['disabled', 'replaced', 'enabled', 'incorrect-status', 'extensions', 'wrong-owner',
    'missing-source', 'wrong-source', 'wrong-grant'] as const) {
    let posted = false;
    const guard = packageGuard(async (path, init) => {
      if (init?.method === 'POST') {
        assert.equal(path, 'Packages/Installed/Fixture?assemblyGuid=' + id + '&catalogOwner=&installOnly=true&retained=false&includeNodeDetails=true');
        posted = true;
        return Response.json(receipt);
      }
      assert.equal(path, 'Plugins?includeNodeDetails=true');
      return Response.json(!posted ? [] : [{
        Id: id, Name: 'Fixture', Status: mode === 'incorrect-status' || mode === 'enabled' ? 'Active' : 'Disabled',
        NodePackage: { id: mode === 'wrong-owner' ? 'other' : receipt.id, version: receipt.version,
          enabled: mode === 'enabled', digest: mode === 'replaced' ? 'c'.repeat(64) : receipt.digest,
          updates: mode === 'missing-source' ? undefined : { source: (mode === 'wrong-source' ? 'b' : 'e').repeat(64),
            enabled: mode === 'wrong-grant' },
          extensions: mode === 'extensions' ? ['playbackObserver'] : [] },
      }]);
    });
    let consumed = 0;
    const result = guard.install('Packages/Installed/Fixture?assemblyGuid=' + id, id, receipt.version, () => { consumed++; },
      { id: 'fixture', name: 'Fixture', owner: '', retained: false, source: 'e'.repeat(64) });
    if (mode === 'disabled') assert.deepEqual(await result, { name: 'Fixture', version: receipt.version, enabled: false });
    else await assert.rejects(result, /configuration-changed/);
    assert.equal(consumed, 1);
  }
});

test('switching from a repository to a directory discloses and verifies removal of the update policy', async () => {
  const path = '/opt/Server Packages/Example', updates = { enabled: true, source: 'a'.repeat(64) };
  const current = { id: 'example', version: '1.0.0', enabled: true, digest: 'c'.repeat(64) };
  const candidate = { id: current.id, guid: id, name: 'Example', owner: 'Example Org', version: '1.1.0',
    packageName: '@example/example', enabled: true, installedDigest: current.digest, retained: false, sameOwner: true,
    targetAbi: '13.0.0', digest: 'd'.repeat(64), compatible: true };
  for (const detached of [true, false]) {
    let written = false;
    const request = async (url: string, init?: RequestInit) => {
      if (url === 'Plugins?includeNodeDetails=true') return Response.json([{ Id: id, Name: 'Example', Status: 'Active',
        NodePackage: { extensions: [], ...(written ? candidate : current), updates: written && detached ? undefined : updates } }]);
      if (url === 'Plugins/Inspect') return Response.json(candidate);
      assert.equal(url, 'Plugins/example/Update');
      assert.deepEqual(JSON.parse(String(init?.body)), { path, checksum: candidate.digest, installedDigest: current.digest,
        enabled: true, installedSource: updates.source, installedAutoUpdate: true });
      written = true;
      return new Response(null, { status: 204 });
    };
    const admin = adminOperations(request, address, { packages: { local: nodePackages(request) }, labels: managerLabels });
    const load = () => admin.loadAdminState('local-packages');
    await admin.performAdminAction('inspectPackage', { packagePath: path }, (await load()).baselineSnapshot);
    const state = await load();
    assert.match(String(state.values.details), /disconnects this plugin from its update repository/);
    const field = state.schema.sections.flatMap(section => section.fields).find(row => row.id === 'applyPackage')!;
    assert.match(field.confirmMessage!, /disconnects this plugin from its update repository/);
    const apply = () => admin.performAdminAction('applyPackage', {}, state.baselineSnapshot);
    updates.enabled = false;
    await assert.rejects(apply(), /configuration-changed/);
    assert.equal(written, false);
    updates.enabled = true;
    if (detached) assert.equal((await apply()).outcome, 'completed');
    else await assert.rejects(apply(), /configuration-changed/);
    assert.equal(written, true);
  }
});

test('directory reviews and cache actions bind the inspected bytes and the installed selection to one connection', async () => {
  const path = '/opt/Server Packages/Example';
  const installed = { id: 'example', version: '1.0.0', enabled: false, digest: 'c'.repeat(64) };
  const candidate = { id: 'example', guid: id, name: 'Example', owner: 'Example Org', version: '1.1.0-rc.2',
    packageName: '@example/example', enabled: false, installedDigest: installed.digest, retained: false, sameOwner: true,
    targetAbi: '13.0.0', digest: 'd'.repeat(64), compatible: true };
  const mutations: string[] = [];
  const request = async (url: string, init?: RequestInit) => {
    if (url === 'Plugins' || url === 'Plugins?includeNodeDetails=true') {
      return Response.json([{ Id: id, Name: 'Example', NodePackage: { extensions: [], ...installed }, configuration: { secret: 'private' } }]);
    }
    if (url === 'Plugins/Inspect') {
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), { path });
      return Response.json(candidate);
    }
    mutations.push(url);
    if (url === 'Plugins/example/Update') {
      assert.deepEqual(JSON.parse(String(init?.body)), { path, checksum: candidate.digest, installedDigest: 'c'.repeat(64),
        enabled: false, installedSource: 'none' });
      throw Object.assign(new Error('request'), { status: 409 });
    }
    return new Response(null, { status: 204 });
  };
  const page = 'local-packages';
  const upstream = adminOperations(request, address);
  assert.ok(!(await upstream.loadAdminState('plugins')).pages?.some(entry => entry.value === page));
  await assert.rejects(upstream.loadAdminState(page), /forbidden/);
  const connect = () => adminOperations(request, address, { packages: { local: nodePackages(request) } });
  const admin = connect();
  const load = () => admin.loadAdminState(page);
  const initial = await load();
  assert.ok(validateUiSchema(initial.schema).valid);
  assert.doesNotMatch(JSON.stringify(initial), /private/);
  assert.deepEqual(Object.keys(initial.baselineSnapshot).sort(), ['page', 'revision']);
  const inspect = (packagePath: string) => admin.performAdminAction('inspectPackage', { packagePath }, initial.baselineSnapshot);
  await assert.rejects(inspect('https://host.example/package'), /invalid-setting/);
  await assert.rejects(inspect('../relative'), /invalid-setting/);
  await inspect(path);
  const review = await load();
  assert.ok(validateUiSchema(review.schema).valid);
  assert.match(String(review.values.details), /1\.0\.0.*Disabled/);
  assert.match(String(review.values.details), /Status after installation · Disabled/);
  assert.ok(String(review.values.details).includes(candidate.digest));
  const apply = () => admin.performAdminAction('applyPackage', {}, review.baselineSnapshot);
  await assert.rejects(connect().performAdminAction('applyPackage', {}, review.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.performAdminAction('applyPackage', { packagePath: '/elsewhere' }, review.baselineSnapshot), /forbidden/);
  installed.enabled = true;
  await assert.rejects(apply(), /configuration-changed/);
  installed.enabled = false;
  assert.equal(mutations.length, 0);
  await assert.rejects(apply(), /configuration-changed/);
  await assert.rejects(apply(), /configuration-changed/);
  assert.deepEqual(mutations, ['Plugins/example/Update']);
  const next = await load();
  installed.digest = 'e'.repeat(64);
  await assert.rejects(admin.performAdminAction('clearCache', { cachePlugin: 'example' }, next.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.performAdminAction('inspectPackage', { packagePath: path }, next.baselineSnapshot), /configuration-changed/);
  candidate.installedDigest = installed.digest;
  candidate.compatible = false;
  await admin.performAdminAction('inspectPackage', { packagePath: path }, next.baselineSnapshot);
  const blocked = await load();
  assert.ok(!blocked.schema.sections.some(section => section.fields.some(field => field.id === 'applyPackage')));
  await assert.rejects(admin.performAdminAction('applyPackage', {}, blocked.baselineSnapshot), /forbidden/);
  await admin.performAdminAction('cancelReview', {}, blocked.baselineSnapshot);
  assert.equal((await load()).values.packagePath, '');
  candidate.compatible = true;
  candidate.sameOwner = false;
  await admin.performAdminAction('inspectPackage', { packagePath: path }, (await load()).baselineSnapshot);
  const conflict = await load();
  assert.match(String(conflict.values.details), /another package or configuration store/);
  assert.ok(!conflict.schema.sections.some(section => section.fields.some(field => field.id === 'applyPackage')));
  await assert.rejects(admin.performAdminAction('applyPackage', {}, conflict.baselineSnapshot), /forbidden/);
  assert.deepEqual(mutations, ['Plugins/example/Update']);
});

test('conditional live source writes bind the last read and cannot replay a stale action', async () => {
  const tuner = { Id: id, Type: 'm3u', Url: 'https://secret.test/stream?token=hidden', TunerCount: 2 };
  let version = 1;
  const mutations: string[] = [];
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }]);
    const tag = '"' + String(version).repeat(64) + '"';
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [tuner], ListingProviders: [],
      GuideDays: version }, { headers: { ETag: tag } });
    assert.equal(new Headers(init?.headers).get('if-match'), tag);
    mutations.push(init?.method + ' ' + path);
    throw Object.assign(new Error('request'), { status: 412 });
  };
  const session = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  for (const action of ['save', 'remove']) {
    const view = await session.loadAdminState('live-sources');
    assert.doesNotMatch(JSON.stringify(view), /secret\.test|hidden|[12]{64}/);
    version++;
    const perform = () => session.performAdminAction(action + ':TunerHosts:0',
      action === 'save' ? { 'TunerHosts:0:TunerCount': 3 } : {}, view.baselineSnapshot);
    await assert.rejects(perform(), /configuration-changed/);
    await assert.rejects(perform(), /configuration-changed/);
  }
  assert.deepEqual(mutations, ['POST LiveTv/TunerHosts', 'DELETE LiveTv/TunerHosts?Id=' + id]);
});

test('configuration edits require a single strong opaque entity tag', async () => {
  for (const tag of [undefined, 'W/"weak"', 'unquoted', '"one", "two"', '"with space"']) {
    const review = configurationEditor(async () => Response.json({}, { headers: tag ? { ETag: tag } : {} }));
    await assert.rejects(review('System/Configuration'), /response/);
  }
});

test('a live settings write includes the latest private sources and cannot commit after another edit', async () => {
  const path = 'System/Configuration/livetv';
  const stored = { TunerHosts: [{ Url: 'https://guide.test/?key=private-value' }], ListingProviders: [], GuideDays: 5 };
  let version = 1;
  const request = async (resource: string, init?: RequestInit) => {
    assert.equal(resource, path);
    const tag = '"' + String(version).repeat(64) + '"';
    if (!init?.method) return Response.json(stored, { headers: { ETag: tag } });
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    const data = JSON.parse(String(init?.body));
    assert.deepEqual(data, { ...stored, GuideDays: 9 });
    if (version++ === 1) throw Object.assign(new Error('request'), { status: 412 });
    stored.GuideDays = data.GuideDays;
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  const view = await admin.loadAdminState('LiveTv');
  const save = () => admin.saveAdminState({ GuideDays: '9' }, view.baselineSnapshot);
  await assert.rejects(save(), /configuration-changed/);
  assert.equal(stored.GuideDays, 5);
  stored.TunerHosts.push({ Url: 'https://guide.test/?key=new-secret' });
  const updated = await save();
  assert.doesNotMatch(JSON.stringify(updated), /private-value|new-secret/);
  assert.equal(updated.values.GuideDays, '9');
});

test('reviewed repository writes keep signed URLs private and surface changes during the final request', async () => {
  const url = 'https://account:secret@repo.example/catalog.json?key=private-value';
  const rows = [{ Name: url, Url: url, Enabled: true }];
  const tag = '"' + 'e'.repeat(64) + '"';
  let commits = 0;
  const request = async (path: string, init?: RequestInit) => {
    assert.equal(path, 'Repositories');
    if (!init?.method) return Response.json(rows, { headers: { ETag: tag } });
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    assert.equal(init?.method, 'POST');
    assert.deepEqual(JSON.parse(String(init?.body)), [{ ...rows[0], Enabled: false }]);
    commits++;
    throw Object.assign(new Error('request'), { status: 412 });
  };
  const admin = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  const initial = await admin.loadAdminState('repositories');
  assert.doesNotMatch(JSON.stringify(initial), /private-value|account:secret/);
  assert.equal(initial.values['url:0'], 'https://repo.example/catalog.json…');
  const other = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  const updates = { 'name:0': '', 'enabled:0': false };
  await assert.rejects(other.performAdminAction('repository:update:0', updates, initial.baselineSnapshot), /configuration-changed/);
  await assert.rejects(admin.performAdminAction('repository:update:0', updates, initial.baselineSnapshot), /configuration-changed/);
  assert.equal(commits, 1);
});

test('repository edits preserve server fields and never overwrite a newer list or post a local path to a remote-only host', async () => {
  let rows = [{ Name: 'Original', Url: 'https://one.example/index.json', Enabled: true, Extension: 42 }];
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'Repositories');
    if (init?.method === 'POST') {
      writes++;
      rows = JSON.parse(String(init.body));
    }
    return Response.json(rows);
  }, address);
  const view = await session.loadAdminState('repositories');
  assert.ok(validateUiSchema(view.schema).valid);
  for (const newUrl of ['file:///private', 'https://user:password@one.example/', rows[0]!.Url]) {
    await assert.rejects(session.performAdminAction('repository:add', {
      newName: 'Extra', newEnabled: true, newUrl,
    }, view.baselineSnapshot), /invalid-setting/);
  }
  await session.performAdminAction('repository:update:0', { 'name:0': 'Renamed', 'enabled:0': false }, view.baselineSnapshot);
  await assert.rejects(session.performAdminAction('repository:remove:0', {}, view.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 1);
  assert.deepEqual(rows, [{ Name: 'Renamed', Url: 'https://one.example/index.json', Enabled: false, Extension: 42 }]);
});

test('repository URL replacements keep signed addresses in the reviewed connection and leave the bundled catalog in place', async () => {
  const bundledRepository = 'mediamanager://plugins/bundled';
  const bundled = { Name: 'Bundled', Url: bundledRepository, Enabled: true };
  const secret = 'https://repo.example/index?key=previous';
  const replacement = 'https://repo.example/index?key=rotated';
  const other = { Name: 'Another', Url: 'https://other.example/index', Enabled: false };
  let rows: unknown[] = [bundled, { Name: secret, Url: secret, Enabled: false, Private: 123 }, other];
  let writes = 0;
  const request = async (path: string, init?: RequestInit) => {
    assert.equal(path, 'Repositories?includeNodeDetails=true');
    if (init?.method === 'POST') {
      assert.equal(new Headers(init.headers).get('if-match'), '"before"');
      rows = JSON.parse(String(init.body));
      writes++;
      return new Response(null, { status: 204 });
    }
    return Response.json(rows, { headers: { ETag: '"before"' } });
  };
  const session = adminOperations(request, address, { packages: { localRepositories: true, bundledRepository, guard: packageGuard(request) },
    reviewConfiguration: configurationEditor(request) });
  const view = await session.loadAdminState('repositories');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(view.values['replacement:0'], undefined);
  assert.equal(view.values['replacement:1'], '');
  assert.equal(view.schema.sections[1]!.fields.find(field => field.id === 'replacement:1')!.kind, 'secret');
  assert.equal(view.actionDraftKeys?.['replacement:1'], undefined);
  const replace = (i: number, url: string) => session.performAdminAction('repository:update:' + i, {
    ['name:' + i]: '', ['enabled:' + i]: true, ['replacement:' + i]: url,
  }, view.baselineSnapshot);
  await assert.rejects(replace(0, replacement), /forbidden/);
  for (const url of [other.Url, 'file://host/repo', 'https://user:pass@repo.example/', 'http://host/list#fragment', bundledRepository]) {
    await assert.rejects(replace(1, url), /invalid-setting/);
  }
  assert.equal(writes, 0);
  const receipt = await replace(1, replacement);
  assert.equal(receipt.outcome, 'completed');
  await assert.rejects(replace(1, secret), /configuration-changed/);
  assert.equal(writes, 1);
  assert.deepEqual(rows, [bundled, { Name: null, Url: replacement, Enabled: true, Private: 123 }, other]);
  const refreshed = await session.loadAdminState('repositories');
  assert.equal(refreshed.values['url:1'], 'https://repo.example/index…');
  assert.doesNotMatch(JSON.stringify({ view, receipt, refreshed }), /key=|previous|rotated/);
  rows.push({ ...bundled, Name: 'Duplicate', Enabled: false });
  const duplicate = await session.loadAdminState('repositories');
  assert.ok(duplicate.schema.sections[3]!.fields.some(field => field.id === 'repository:remove:3'));
  assert.equal((await session.performAdminAction('repository:remove:3', {}, duplicate.baselineSnapshot)).outcome, 'completed');
  assert.equal(writes, 2);
  assert.deepEqual(rows[0], bundled);
  const single = await session.loadAdminState('repositories');
  assert.ok(!single.schema.sections[0]!.fields.some(field => field.id === 'repository:remove:0'));
  await assert.rejects(session.performAdminAction('repository:remove:0', {}, single.baselineSnapshot), /forbidden/);
  assert.equal(writes, 2);
});

test('repository changes require ordered readback of all private addresses, names and flags without replaying writes', async () => {
  const entry = (key: string) => ({ Name: 'Catalog', Url: 'https://repo.example/index?token=' + key, Enabled: false });
  for (const problem of ['stale', 'order', 'name', 'enabled', 'removed', 'extra', 'unreadable', 'malformed']) {
    const original = [entry('one'), entry('two')];
    let written: typeof original | undefined;
    let writes = 0;
    const session = adminOperations(async (path, init) => {
      assert.equal(path, 'Repositories');
      if (init?.method === 'POST') {
        writes++;
        written = JSON.parse(String(init.body));
        return new Response(null, { status: 204 });
      }
      if (!written || problem === 'stale') return Response.json(original);
      if (problem === 'unreadable') throw new Error('offline');
      if (problem === 'malformed') return Response.json([{}]);
      if (problem === 'order') written.reverse();
      if (problem === 'enabled') written[1]!.Enabled = true;
      if (problem === 'name') written[1]!.Name = 'Renamed';
      if (problem === 'removed') written.pop();
      if (problem === 'extra') written.push(entry('extra'));
      return Response.json(written);
    }, address);
    const view = await session.loadAdminState('repositories');
    const save = () => session.performAdminAction('repository:update:0', {
      'name:0': 'Catalog', 'enabled:0': false, 'replacement:0': entry('three').Url,
    }, view.baselineSnapshot);
    const receipt = await save();
    assert.equal(receipt.outcome, 'blocked', problem);
    assert.equal(receipt.refresh, true);
    assert.match(receipt.message, /Check the list/);
    assert.doesNotMatch(JSON.stringify(receipt), /token=/);
    await assert.rejects(save(), /configuration-changed/);
    assert.equal(writes, 1);
  }
});

test('repository order changes preserve private manifests, separate row drafts from ranks and reject stale moves', async () => {
  const entry = (key: string) => ({ Name: 'Catalog', Url: 'https://repo.example/list?token=' + key, Enabled: true, Extra: { key } });
  let rows = [entry('alpha'), entry('beta'), entry('gamma')];
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'Repositories');
    if (init?.method === 'POST') {
      rows = JSON.parse(String(init.body));
      writes++;
    }
    return Response.json(rows);
  }, address);
  const view = await session.loadAdminState('repositories');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
  assert.deepEqual(view.schema.sections.map(row => row.title), ['1 · Catalog', '2 · Catalog', '3 · Catalog', 'Add repository']);
  assert.doesNotMatch(JSON.stringify(view), /token=|alpha|beta|gamma/);
  assert.equal(view.values.newPosition, 4);
  const move = (position: unknown) => session.performAdminAction('repository:update:0',
    { 'name:0': 'Renamed', 'enabled:0': false, 'position:0': position }, view.baselineSnapshot);
  for (const invalid of [-1, 0, '2', null, 2.5, 4, Infinity]) await assert.rejects(move(invalid), /invalid-setting/);
  await assert.rejects(session.performAdminAction('repository:update:0', { 'position:2': 1 }, view.baselineSnapshot), /forbidden/);
  assert.equal(writes, 0);
  assert.equal((await move(3)).outcome, 'completed');
  const renamed = { ...entry('alpha'), Name: 'Renamed', Enabled: false };
  assert.deepEqual(rows, [entry('beta'), entry('gamma'), renamed]);
  const after = await session.loadAdminState('repositories');
  const pending = refreshDraft(view, { ...view.values, 'name:2': 'Draft', 'position:2': 1, newPosition: 2 }, after);
  assert.equal(pending.values['name:1'], 'Draft');
  assert.equal(pending.values['position:1'], 2);
  assert.equal(pending.values.newPosition, 4);
  assert.deepEqual(pending.locked.sort(), ['newPosition', 'position:2']);
  const unchanged = await session.loadAdminState('repositories');
  assert.deepEqual(unchanged.actionDraftKeys, after.actionDraftKeys);
  const add = (newPosition: number) => session.performAdminAction('repository:add', {
    newName: 'Fourth', newUrl: 'https://four.example/manifest', newEnabled: false, newPosition,
  }, unchanged.baselineSnapshot);
  await assert.rejects(add(5), /invalid-setting/);
  assert.equal((await add(2)).outcome, 'completed');
  assert.deepEqual(rows, [entry('beta'), { Name: 'Fourth', Url: 'https://four.example/manifest', Enabled: false }, entry('gamma'), renamed]);
  const reviewed = await session.loadAdminState('repositories');
  rows.reverse();
  await assert.rejects(session.performAdminAction('repository:update:2',
    { 'name:2': 'Catalog', 'enabled:2': true, 'position:2': 1 }, reviewed.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 2);
});

test('repository drafts follow unique manifests after deletion without retaining credentials or reassigning edits', async () => {
  const entry = (key: string) => ({ Name: 'Catalog', Url: 'https://repo.example/list?token=' + key, Enabled: true });
  let rows = [entry('first'), entry('second'), entry('third')];
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'Repositories');
    if (init?.method === 'POST') rows = JSON.parse(String(init.body));
    return Response.json(rows);
  }, address);
  const before = await session.loadAdminState('repositories');
  assert.deepEqual(checkedActionDraftKeys(before, true), before.actionDraftKeys);
  assert.doesNotMatch(JSON.stringify(before), /token=|first|second|third/);
  assert.equal(before.actionDraftKeys?.newUrl, undefined);
  const draft = { ...before.values, 'name:1': 'Renamed', 'enabled:2': false,
    newName: 'Another', newEnabled: false, newUrl: 'https://add.example/?secret' };
  await assert.rejects(session.performAdminAction('repository:remove:0', { 'enabled:2': false }, before.baselineSnapshot), /forbidden/);
  await session.performAdminAction('repository:remove:0', {}, before.baselineSnapshot);
  const after = await session.loadAdminState('repositories');
  const refreshed = refreshDraft(before, draft, after);
  assert.deepEqual(refreshed.locked, []);
  assert.deepEqual(refreshed.values, { ...after.values, 'name:0': 'Renamed', 'enabled:1': false,
    newName: 'Another', newEnabled: false, newUrl: '' });
  assert.deepEqual(rows, [entry('second'), entry('third')]);
  rows = [entry('second'), entry('second'), entry('replacement')];
  const ambiguous = await session.loadAdminState('repositories');
  assert.deepEqual(checkedActionDraftKeys(ambiguous, true), ambiguous.actionDraftKeys);
  const conflict = refreshDraft(after, refreshed.values, ambiguous);
  assert.deepEqual(conflict.locked.sort(), ['enabled:1', 'name:0']);
  assert.equal(conflict.values['name:0'], 'Catalog');
  assert.equal(conflict.values['enabled:1'], true);
});

test('repository actions expire after a concurrent reload and cannot be replayed after a lost response', async () => {
  const checking = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const rows = [{ Name: 'One', Url: 'https://one.example/list', Enabled: true }];
  let block = false, writes = 0;
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'Repositories');
    if (init?.method === 'POST') {
      writes++;
      throw new Error('disconnected');
    }
    if (block) {
      block = false;
      checking.resolve();
      await finish.promise;
    }
    return Response.json(rows);
  }, address);
  const before = await session.loadAdminState('repositories');
  block = true;
  const pending = session.performAdminAction('repository:remove:0', {}, before.baselineSnapshot);
  await checking.promise;
  const next = await session.loadAdminState('repositories');
  finish.resolve();
  await assert.rejects(pending, /configuration-changed/);
  assert.equal(writes, 0);
  const remove = () => session.performAdminAction('repository:remove:0', {}, next.baselineSnapshot);
  await assert.rejects(remove(), /disconnected/);
  await assert.rejects(remove(), /configuration-changed/);
  assert.equal(writes, 1);
});

test('library overrides preserve inherited settings, explicit zeroes and unrelated fields under a reviewed write', async () => {
  const endpoint = 'Library/VirtualFolders';
  const paths = [{ Path: '/movies', Other: 2 }];
  const options: Record<string, unknown> = { PathInfos: paths, EnableRealtimeMonitor: false, PrivateFlag: 'preserve' };
  const defaults = { MinResumePct: 7, MaxResumePct: 91, MinResumeDurationSeconds: 45 };
  const writes: Record<string, unknown>[] = [];
  const request: Parameters<typeof adminOperations>[0] = async (target, init) => {
    if (target === 'System/Configuration') return Response.json({ ...defaults, PrivateKey: 'server-private' });
    if (target === endpoint) return Response.json([{ ItemId: id, Name: 'Films', CollectionType: 'movies', Locations: ['/movies'],
      LibraryOptions: options }], { headers: { ETag: '"folders"' } });
    assert.equal(target, endpoint + '/LibraryOptions');
    assert.ok(init);
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), '"folders"');
    const body = JSON.parse(String(init.body));
    assert.equal(body.Id, id);
    writes.push(body.LibraryOptions);
    Object.assign(options, body.LibraryOptions);
    for (const [key, value] of Object.entries(options)) if (value === null) delete options[key];
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address, { libraryEditor: libraryEditor(request),
    reviewConfiguration: configurationEditor(request), labels: managerLabels });
  const page = 'library:Films', min = 'options.MinResumePct', max = 'options.MaxResumePct';
  const duration = 'options.MinResumeDurationSeconds', excluded = 'options.ExcludeFromSearch';
  const view = await admin.loadAdminState(page, undefined, 'zh-CN');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual([min, max, duration, excluded].map(key => view.values[key]), ['', '', '', false]);
  assert.doesNotMatch(JSON.stringify(view), /server-private/);
  const number = view.schema.sections.flatMap(section => section.fields).find(field => field.id === min)!;
  assert.equal(number.kind, 'number');
  assert.match(number.description!, /7/);
  assert.doesNotMatch(number.description!, /Leave blank/);
  for (const changes of [{ [min]: 92 }, { [max]: 6 }, { [min]: -1 }, { [duration]: 0.1 }, { [duration]: 2147483648 },
    { [max]: 101 }, { [min]: '5' }, { [excluded]: 1 }]) {
    await assert.rejects(admin.saveAdminState(changes, view.baselineSnapshot), /invalid-setting/);
  }
  assert.equal(writes.length, 0);
  const enabled = await admin.saveAdminState({ 'options.EnableRealtimeMonitor': true }, view.baselineSnapshot);
  assert.deepEqual(writes[0], { PathInfos: paths, EnableRealtimeMonitor: true, PrivateFlag: 'preserve' });
  options.PrivateFlag = 'latest';
  const updated = await admin.saveAdminState({ [min]: 7, [max]: 100, [duration]: 0, [excluded]: true }, enabled.baselineSnapshot);
  assert.deepEqual(writes[1], { PathInfos: paths, EnableRealtimeMonitor: true, PrivateFlag: 'latest',
    MinResumePct: 7, MaxResumePct: 100, MinResumeDurationSeconds: 0, ExcludeFromSearch: true });
  defaults.MinResumePct = 11;
  const reset = await admin.saveAdminState({ [min]: '', [max]: '', [duration]: '', [excluded]: false }, updated.baselineSnapshot);
  assert.deepEqual(writes[2], { PathInfos: paths, EnableRealtimeMonitor: true, PrivateFlag: 'latest',
    MinResumePct: null, MaxResumePct: null, MinResumeDurationSeconds: null, ExcludeFromSearch: false });
  assert.equal(reset.values[min], '');
  assert.match(reset.schema.sections.flatMap(section => section.fields).find(field => field.id === min)!.description!, /11/);
  options.MinResumePct = 11;
  await assert.rejects(admin.saveAdminState({ [min]: 3 }, reset.baselineSnapshot), /configuration-changed/);
  assert.equal(writes.length, 3);
});

test('empty library settings open creation with the folder connections provided by the source', async () => {
  for (const withStorage of [false, true]) {
    let populated = false;
    const request = async (path: string) => {
      assert.equal(path, 'Library/VirtualFolders');
      return Response.json(populated ? [{ Name: 'Films', ItemId: id, Locations: ['/films'] }] : []);
    };
    const session = adminOperations(request, address, withStorage ? { extension: storageAdmin(request) } : {});
    const view = await session.loadAdminState('libraries');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.deepEqual(view.schema.sections.map(section => section.id), ['createLibrary']);
    const help = view.schema.sections[0]!.fields.find(field => field.id === 'libraryPath')!.description;
    if (withStorage) {
      assert.match(help!, /Connect a folder.*Storage connections/);
      assert.deepEqual(view.pages?.map(page => page.label), ['Connect a folder', 'Storage connections']);
    } else assert.equal(help, undefined);
    await assert.rejects(session.performAdminAction('scanLibraries', {}, view.baselineSnapshot), /forbidden/);
    populated = true;
    const after = await session.loadAdminState('libraries');
    assert.equal(after.schema.sections[0]!.id, 'scan');
    assert.equal(after.schema.sections[1]!.fields.find(field => field.id === 'libraryPath')!.description, undefined);
  }
});

test('library saves keep path permissions and unrelated option changes, and reject replaced libraries', async () => {
  const folder = { Name: 'Home & Music', ItemId: id, Locations: ['/audio'], CollectionType: 'music',
    LibraryOptions: { PathInfos: [{ Path: '/audio', Extension: 'preserve' }], EnableRealtimeMonitor: false, Age: 10 } };
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    if (path === 'Library/VirtualFolders') return Response.json([folder]);
    assert.equal(path, 'Library/VirtualFolders/LibraryOptions');
    const body = JSON.parse(String(init?.body));
    assert.equal(body.Id, id);
    folder.LibraryOptions = body.LibraryOptions;
    writes++;
    return new Response(null, { status: 204 });
  }, address);
  const index = await session.loadAdminState('libraries');
  assert.ok(validateUiSchema(index.schema).valid);
  const view = await session.loadAdminState(index.pages![0]!.value);
  assert.ok(validateUiSchema(view.schema).valid);
  for (const state of [index, view]) {
    assert.deepEqual(Object.keys(state.baselineSnapshot).sort(), ['page', 'revision']);
    assert.doesNotMatch(JSON.stringify(state), /preserve|PathInfos/);
  }
  await assert.rejects(session.performAdminAction('removeLibrary:0', {}, { ...index.baselineSnapshot, revision: 'forged' }), /configuration-changed/);
  await assert.rejects(session.browseAdminDirectory({ ...view.baselineSnapshot, page: 'library:Other' }, 'libraryPath'), /configuration-changed/);
  assert.deepEqual(view.editableFields, ['options.EnableRealtimeMonitor', 'options.Age']);
  await assert.rejects(session.saveAdminState({ 'options.PathInfos': '[]' }, view.baselineSnapshot), /forbidden/);
  folder.LibraryOptions.Age++;
  const saved = await session.saveAdminState({ 'options.EnableRealtimeMonitor': true }, view.baselineSnapshot);
  assert.deepEqual(folder.LibraryOptions, { PathInfos: [{ Path: '/audio', Extension: 'preserve' }], EnableRealtimeMonitor: true, Age: 11 });
  await assert.rejects(session.saveAdminState({ 'options.Age': 42 }, view.baselineSnapshot), /configuration-changed/);
  folder.ItemId = 'c'.repeat(32);
  await assert.rejects(session.saveAdminState({ 'options.Age': 42 }, saved.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('removeLibrary:0', {}, index.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 1);
});

test('library changes use the tag of the normal virtual folder list including scan progress', async () => {
  const folder = { Name: 'Films', ItemId: id, Locations: ['/one'], RefreshStatus: 'Idle',
    LibraryOptions: { PathInfos: [{ Path: '/one' }], EnableRealtimeMonitor: false, PrivateToken: 'hidden' } };
  const endpoint = 'Library/VirtualFolders';
  const mutations: string[] = [];
  let version = 0;
  const request = async (path: string, init?: RequestInit) => {
    if (path === endpoint) return Response.json([folder], { headers: { ETag: '"scan,' + ++version + '"' } });
    if (path === 'Environment/ValidatePath') {
      assert.equal(new Headers(init?.headers).get('if-match'), null);
      assert.equal(init?.method, 'POST');
      const { Path, ...options } = JSON.parse(String(init?.body));
      assert.ok(['/two', '/shows'].includes(Path));
      assert.deepEqual(options, { ValidateWritable: false, IsFile: false });
      return new Response(null, { status: 204 });
    }
    assert.equal(new Headers(init?.headers).get('if-match'), '"scan,' + version + '"');
    mutations.push(init?.method + ' ' + path.split('?')[0]);
    throw Object.assign(new Error('request'), { status: 412 });
  };
  const session = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  const index = await session.loadAdminState('libraries');
  const detail = await session.loadAdminState(index.pages![0]!.value);
  assert.equal(detail.values.scanStatus, 'Idle');
  assert.equal(index.values['scanStatus:0'], 'Idle');
  assert.deepEqual(index.live, { topic: 'libraries', refreshSeconds: 15 });
  assert.deepEqual(detail.live, index.live);
  assert.doesNotMatch(JSON.stringify([index, detail]), /hidden/);
  await assert.rejects(session.saveAdminState({ 'options.EnableRealtimeMonitor': true }, detail.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('renameLibrary:0', { 'rename:0': 'Films 2' }, index.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('removeLibrary:0', {}, index.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('removePath:0', {}, detail.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('addPath', { libraryPath: '/two' }, detail.baselineSnapshot), /configuration-changed/);
  await assert.rejects(session.performAdminAction('createLibrary', {
    libraryName: 'Shows', libraryPath: '/shows', collection: 'tvshows',
  }, index.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(mutations, ['POST ' + endpoint + '/LibraryOptions', 'POST ' + endpoint + '/Name', 'DELETE ' + endpoint,
    'DELETE ' + endpoint + '/Paths', 'POST ' + endpoint + '/Paths', 'POST ' + endpoint]);
});

test('Emby media folder actions require the active directory grant and use the advertised virtual folder identity', async () => {
  const folder = { Name: 'Home & Music', Id: '12', Locations: ['/audio'] };
  const writes: string[] = [];
  const session = embyAdmin(async (path, options) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/new', Name: 'New' }]);
    if (path === 'Environment/ValidatePath') {
      assert.deepEqual(JSON.parse(String(options?.body)), { Path: '/new', ValidateWriteable: false });
      return new Response(null, { status: 204 });
    }
    if (path === 'Library/VirtualFolders') return Response.json([folder]);
    assert.equal(options?.method, 'POST');
    if (options?.body) assert.deepEqual(JSON.parse(String(options.body)), { Name: folder.Name, Id: '12', PathInfo: { Path: '/new' } });
    writes.push(path);
    return new Response(null, { status: 204 });
  }, id, 'server', 'en-US', address + '/emby/');
  const index = await session.loadAdminState('libraries');
  const page = index.pages![0]!.value;
  const view = await session.loadAdminState(page);
  const add = (libraryPath: string) => session.performAdminAction('addPath', { libraryPath, scanAfterAdd: false }, view.baselineSnapshot);
  await assert.rejects(add('/new'), /forbidden/);
  await session.browseAdminDirectory(view.baselineSnapshot, 'libraryPath');
  await assert.rejects(add('/hidden'), /forbidden/);
  await add('/new');
  const latest = await session.loadAdminState(page);
  await session.performAdminAction('removePath:0', {}, latest.baselineSnapshot);
  assert.deepEqual(writes, ['Library/VirtualFolders/Paths?refreshLibrary=false',
    'Library/VirtualFolders/Paths/Delete?name=Home+%26+Music&path=%2Faudio&refreshLibrary=true&Id=12']);
});

test('account creation checks a stale password flag against the same user without replaying a write', async () => {
  for (const result of ['protected', 'missing', 'renamed', 'replaced']) {
    const calls: string[] = [];
    const session = adminOperations(async (path, init) => {
      calls.push((init?.method ?? 'GET') + ' ' + path);
      if (path === 'Users') return Response.json([]);
      if (path === 'Users/New') {
        assert.deepEqual(JSON.parse(String(init?.body)), { Name: 'Reader', Password: 'test-password' });
        return Response.json({ Id: id, Name: 'Reader', HasPassword: false });
      }
      assert.equal(path, 'Users/' + id);
      assert.equal(init?.body, undefined);
      return Response.json({ Id: result === 'replaced' ? 'b'.repeat(32) : id,
        Name: result === 'renamed' ? 'Other' : 'Reader', HasPassword: result !== 'missing' });
    }, address);
    const view = await session.loadAdminState('users');
    const create = session.performAdminAction('createUser', { newUsername: 'Reader', initialPassword: 'test-password' },
      view.baselineSnapshot);
    if (result === 'renamed' || result === 'replaced') await assert.rejects(create, /configuration-changed/);
    else {
      const response = await create;
      assert.equal(response.outcome, result === 'missing' ? 'blocked' : 'completed');
      if (result === 'missing') assert.equal(response.refresh, true);
      assert.ok(!JSON.stringify(response).includes('test-password'));
    }
    assert.deepEqual(calls, ['GET Users', 'POST Users/New', 'GET Users/' + id]);
  }
});

test('account actions keep the current preferences, protect the active admin and reject stale identities and unmatched passwords', async () => {
  const owner = 'f'.repeat(32);
  const policy = { AuthenticationProviderId: 'native', PasswordResetProviderId: 'default' };
  const reader = { Id: id, Name: 'Reader', Policy: policy, HasPassword: true, Configuration: { AudioLanguagePreference: 'eng' } };
  const writes: unknown[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Users') return Response.json([{ Id: owner, Name: 'Owner' }, reader]);
    if (path === 'Localization/Cultures') return Response.json([{ DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' }]);
    if (path === 'Auth/Providers') return Response.json([{ Name: 'Default', Id: 'native' }]);
    if (path === 'Auth/PasswordResetProviders') return Response.json([{ Name: 'Default', Id: 'default' }]);
    assert.equal(path, 'Users/' + id);
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      writes.push(body);
      reader.Name = body.Name;
      return new Response(null, { status: 204 });
    }
    return Response.json(reader);
  }, address, { currentUser: 'ffffffff-ffff-ffff-ffff-ffffffffffff' });
  const list = await session.loadAdminState('users');
  assert.deepEqual(Object.keys(list.baselineSnapshot).sort(), ['page', 'revision']);
  const choices = list.schema.sections.flatMap(section => section.fields).find(field => field.id === 'deletedUser');
  assert.deepEqual(choices?.options, [{ value: id, label: 'Reader' }]);
  const remove = (deletedUser: string, confirmName: string) =>
    session.performAdminAction('deleteUser', { deletedUser, confirmName }, list.baselineSnapshot);
  await assert.rejects(remove(owner, 'Owner'), /forbidden/);
  await assert.rejects(remove(id, 'Other'), /invalid-setting/);
  const user = await session.loadAdminState('user:' + id);
  assert.ok(validateUiSchema(user.schema).valid);
  assert.ok(!user.editableFields?.includes('newPassword'));
  await assert.rejects(session.saveAdminState({ newPassword: 'new' }, user.baselineSnapshot), /forbidden/);
  await assert.rejects(session.performAdminAction('changePassword', {
    newPassword: 'different', repeatPassword: 'password',
  }, user.baselineSnapshot), /invalid-setting/);
  reader.Configuration.AudioLanguagePreference = 'fra';
  await session.performAdminAction('renameUser', { accountName: 'Listener' }, user.baselineSnapshot);
  await assert.rejects(remove(id, 'Reader'), /configuration-changed/);
  assert.deepEqual(writes, [{ Id: id, Name: 'Listener', Configuration: { AudioLanguagePreference: 'fra' }, Policy: policy }]);
});

test('only the displayed account directory grants a single write even on replacement or a lost response', async () => {
  const row = { Id: id, Name: 'Reader' };
  const duplicate = { Id: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', Name: 'Other' };
  let rows = [row];
  let replace: (() => Promise<unknown>) | undefined;
  const writes: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Users') return Response.json(rows);
    if (!init?.method) {
      assert.equal(path, 'Users/' + id);
      assert.equal(init?.cache, 'no-store');
      await replace?.();
      return Response.json(row);
    }
    writes.push(init.method + ' ' + path);
    throw new Error('lost-response');
  }, address, { initialPassword: false });
  const open = async () => (await session.loadAdminState('users')).baselineSnapshot;
  const fields = { deletedUser: id, confirmName: 'Reader' };
  const remove = (snapshot: Awaited<ReturnType<typeof open>>) => session.performAdminAction('deleteUser', fields, snapshot);
  const forged = { page: 'users', removable: [{ value: id, label: 'Reader' }] };
  await assert.rejects(remove(forged), /configuration-changed/);
  const first = await open();
  rows = [];
  replace = open;
  await assert.rejects(remove(first), /configuration-changed/);
  replace = undefined;
  const empty = await open();
  await assert.rejects(remove({ ...empty, ...forged }), /forbidden/);
  await assert.rejects(session.performAdminAction('createUser', { newUsername: 'Test', initialPassword: 'injected' }, empty), /forbidden/);
  const create = () => session.performAdminAction('createUser', { newUsername: 'Test' }, empty);
  await assert.rejects(create(), /lost-response/);
  await assert.rejects(create(), /configuration-changed/);
  rows = [row, duplicate];
  await assert.rejects(open(), /response/);
  rows = [row];
  const last = await open();
  await assert.rejects(remove(last), /lost-response/);
  await assert.rejects(remove(last), /configuration-changed/);
  assert.deepEqual(writes, ['POST Users/New', 'DELETE Users/' + id]);
});

test('an administrator can rank offered playback languages without exposing server lists or losing subtitle mode', async () => {
  const user = { Id: id, Name: 'Reader', Policy: { EnableMediaPlayback: true }, Configuration: {
    AudioLanguagePreference: 'fr,en', SubtitleLanguagePreference: 'legacy,es', SubtitleMode: 'HearingImpaired',
    ShowSubtitlesOnSkipBack: true, ServiceToken: 'internal-only',
  } };
  const languages = [['fr', 'French'], ['en', 'English'], ['es', 'Spanish']].map(([code, label]) => ({
    DisplayName: label, TwoLetterISOLanguageName: code,
  }));
  let writes = 0, drop = false;
  const admin = adminOperations(async (path, init) => {
    if (path === 'Users/' + id) return Response.json(user);
    if (path === 'Localization/Cultures') return Response.json(languages);
    assert.equal(path, 'Users/' + id + '/Configuration');
    assert.equal(init?.method, 'POST');
    user.Configuration = JSON.parse(String(init.body));
    if (drop) user.Configuration.AudioLanguagePreference = user.Configuration.AudioLanguagePreference.split(',')[0]!;
    writes++;
    return new Response(null, { status: 204 });
  }, address, { shortLibraryLanguages: true });
  const audio = 'preferences.AudioLanguagePreference', subtitle = 'preferences.SubtitleLanguagePreference';
  const form = await admin.loadAdminState('user:' + id);
  const fields = form.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === audio)?.kind, 'multiselect');
  assert.equal(fields.find(field => field.id === subtitle)?.ordered, true);
  assert.ok(fields.find(field => field.id === 'preferences.SubtitleMode')?.options?.some(x => x.value === 'HearingImpaired'));
  assert.doesNotMatch(JSON.stringify(form), /internal-only|fr,en|legacy,es/);
  assert.deepEqual(form.values[audio], ['fr', 'en']);
  assert.deepEqual(form.values[subtitle], ['legacy', 'es']);
  for (const bad of ['es', ['en', 'en'], ['en,fr'], ['legacy'], ['de']])
    await assert.rejects(admin.saveAdminState({ [audio]: bad }, form.baselineSnapshot), /invalid-setting/);
  languages[0]!.DisplayName = 'Changed';
  await assert.rejects(admin.saveAdminState({ [audio]: ['en', 'fr'] }, form.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 0);
  languages[0]!.DisplayName = 'French';
  const saved = await admin.saveAdminState({ [audio]: ['en', 'fr', 'es'], [subtitle]: ['es', 'legacy'],
    'preferences.ShowSubtitlesOnSkipBack': false }, form.baselineSnapshot);
  assert.equal(writes, 1);
  assert.deepEqual(user.Configuration, { AudioLanguagePreference: 'en,fr,es', SubtitleLanguagePreference: 'es,legacy',
    ShowSubtitlesOnSkipBack: false, SubtitleMode: 'HearingImpaired', ServiceToken: 'internal-only' });
  assert.deepEqual(saved.values[audio], ['en', 'fr', 'es']);
  const cleared = await admin.saveAdminState({ [audio]: [], [subtitle]: [] }, saved.baselineSnapshot);
  assert.equal(user.Configuration.AudioLanguagePreference, '');
  assert.deepEqual(cleared.values[subtitle], []);
  drop = true;
  await assert.rejects(admin.saveAdminState({ [audio]: ['fr', 'en'] }, cleared.baselineSnapshot), /configuration-unverified/);
  assert.equal(writes, 3);
});

test('account settings keep private fields in the source and resolve prefixed secret changes against the matching section', async () => {
  const record = { Id: id, Name: 'Listener', Private: 'internal-only', Policy: { EnableMediaPlayback: true },
    Configuration: { AudioLanguagePreference: 'eng', ServiceToken: 'original-credential' } };
  const session = adminOperations(async (path, init) => {
    if (path === 'Users/' + id) return Response.json(record);
    if (path === 'Localization/Cultures') return Response.json([
      { DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' }, { DisplayName: 'Italian', ThreeLetterISOLanguageName: 'ita' },
    ]);
    assert.equal(path, 'Users/' + id + '/Configuration');
    assert.equal(init?.method, 'POST');
    record.Configuration = JSON.parse(String(init.body));
    return new Response(null, { status: 204 });
  }, address);
  const key = 'preferences.ServiceToken', clear = 'clearSecret:' + key;
  const form = await session.loadAdminState('user:' + id);
  assert.deepEqual(Object.keys(form.baselineSnapshot).sort(), ['page', 'revision']);
  assert.doesNotMatch(JSON.stringify(form), /internal-only|original-credential/);
  assert.equal(form.values[key], '');
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, form.baselineSnapshot);
  const preferences = form.schema.sections.flatMap(section => section.fields);
  assert.equal(preferences.find(field => field.id === 'preferences.AudioLanguagePreference')?.kind, 'select');
  assert.equal(preferences.find(field => field.id === 'preferences.SubtitleLanguagePreference')?.kind, 'select');
  assert.equal(form.values['preferences.SubtitleLanguagePreference'], '');
  await assert.rejects(save({ 'preferences.AudioLanguagePreference': 'it' }), /invalid-setting/);
  await assert.rejects(save({ [key]: '' }), /invalid-setting/);
  await assert.rejects(save({ [clear]: true, [key]: 'ambiguous' }), /invalid-setting/);
  const next = await save({ 'preferences.AudioLanguagePreference': 'ita' });
  assert.equal(record.Configuration.ServiceToken, 'original-credential');
  await assert.rejects(save({ [clear]: true }), /configuration-changed/);
  const replaced = await session.saveAdminState({ [key]: 'new-credential' }, next.baselineSnapshot);
  assert.equal(record.Configuration.ServiceToken, 'new-credential');
  assert.ok(!JSON.stringify(replaced).includes('new-credential'));
  await session.saveAdminState({ [clear]: true }, replaced.baselineSnapshot);
  assert.deepEqual(record.Configuration, { AudioLanguagePreference: 'ita', ServiceToken: '' });
});

test('session output follows the selected streams and live encoder without disclosing raw diagnostics or changing control grants', async () => {
  const tracks = [
    { Type: 'Video', Index: 0, Codec: 'hevc' }, { Type: 'Video', Index: 7, IsImage: true, Codec: 'mjpeg' },
    { Type: 'Audio', Index: 1, Codec: 'truehd' }, { Type: 'Audio', Index: 2, Codec: 'aac' },
  ];
  const job = { VideoCodec: 'h264', AudioCodec: 'aac', IsVideoDirect: false, IsAudioDirect: true,
    Container: 'ts', Width: 1920, Height: 1080, AudioChannels: 2, Bitrate: 3750000, CompletionPercentage: 0,
    Framerate: 23.976, HardwareAccelerationType: 'qsv', CommandLine: '-i /private/file',
    TranscodeReasons: ['VideoCodecNotSupported', 'VideoResolutionNotSupported, VideoCodecNotSupported', 'https://private/token'] };
  const row = { Id: 'screen', DeviceName: 'Cinema', UserId: id, DeviceId: 'desk', SupportsRemoteControl: true,
    NowPlayingItem: { Id: 'item', Name: 'Film', MediaStreams: tracks },
    NowViewingItem: { Id: 'book', Name: 'Old book' },
    PlayState: { PlaySessionId: 'film', PlayMethod: 'Transcode', IsPaused: false, AudioStreamIndex: 2 },
    TranscodingInfo: job };
  const actions: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([row,
      { Id: 'idle', NowViewingItem: { Id: 'book', Name: 'Atlas', Path: '/private/atlas' }, TranscodingInfo: job },
      { Id: 'local', NowPlayingItem: row.NowPlayingItem, PlayState: { PlayMethod: 'DirectPlay' }, TranscodingInfo: job }]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json([{ ...row, TranscodingInfo: null }]);
    assert.equal(init?.method, 'POST');
    actions.push(path);
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this' });
  const first = await session.loadAdminState('sessions');
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.schema.sections[0]?.fields[1]?.label, 'Server output');
  const output = String(first.values['output:0']);
  assert.match(output, /Video · HEVC → H264 · 1920 × 1080 · Transcoding/);
  assert.match(output, /Audio · AAC · Channels 2 · Stream copy/);
  assert.match(output, /TS · 3\.75 Mb\/s · Acceleration QSV/);
  assert.match(output, /Encoding progress · 0% · 23\.98 fps/);
  assert.equal(output.match(/Unsupported video codec/g)?.length, 1);
  assert.match(output, /Unsupported resolution/);
  assert.match(output, /Other playback constraint/);
  assert.equal(first.values['session:1'], 'Last viewed Atlas');
  assert.doesNotMatch(JSON.stringify(first), /output:[12]|Old book|private|CommandLine|TranscodeReasons/);
  job.CompletionPercentage = 81.75;
  await session.performAdminAction('pause:0', {}, first.baselineSnapshot);
  assert.deepEqual(actions, ['Sessions/screen/Playing/Pause']);
  row.PlayState.AudioStreamIndex = 1;
  job.IsAudioDirect = false;
  const translated = await session.loadAdminState('sessions', undefined, 'zh-CN', { formatLocale: 'de-DE' });
  const current = String(translated.values['output:0']);
  assert.match(current, /音频 · TRUEHD → AAC · 声道数 2 · 转码/);
  assert.match(current, /81,8\s*% · 23,98 fps/);
  assert.match(current, /不支持视频编码/);
  assert.match(current, /不支持分辨率/);
  assert.doesNotMatch(current, /Unsupported|private/);
});

test('session display controls require a live video and matching device, occurrence and control grants', async () => {
  const row = { Id: 'screen', UserId: id, DeviceId: 'desk', DeviceName: 'Cinema', SupportsRemoteControl: true,
    PlaylistItemId: 'first', PlayState: { PlaySessionId: 'active' }, NowPlayingItem: { Id: 'film', MediaType: 'Video' },
    SupportedCommands: ['ToggleOsd', 'ToggleStats', 'ToggleFullscreen', 'TakeScreenshot', 'SendKey'] };
  const writes: unknown[] = [];
  let allowed = true;
  const session = adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([row]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json(allowed ? [row] : []);
    assert.equal(path, 'Sessions/screen/Command');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this' });
  const read = () => session.loadAdminState('sessions', undefined, 'zh-CN');
  for (const [command, label] of [['osd', '显示或隐藏播放控件'], ['stats', '显示或隐藏播放统计'], ['fullscreen', '切换全屏']]) {
    const view = await read();
    assert.ok(validateUiSchema(view.schema).valid);
    const field = view.schema.sections[0]?.fields.find(field => field.id === command + ':0');
    assert.equal(field?.label, label);
    await session.performAdminAction(command + ':0', {}, view.baselineSnapshot);
  }
  const first = await read();
  row.PlaylistItemId = 'second';
  await assert.rejects(session.performAdminAction('stats:0', {}, first.baselineSnapshot), /configuration-changed/);
  const second = await read();
  row.SupportedCommands = ['ToggleOsd'];
  await assert.rejects(session.performAdminAction('stats:0', {}, second.baselineSnapshot), /configuration-changed/);
  const third = await read();
  allowed = false;
  await assert.rejects(session.performAdminAction('osd:0', {}, third.baselineSnapshot), /forbidden/);
  allowed = true;
  row.NowPlayingItem.MediaType = 'Audio';
  const audio = await read();
  assert.ok(!audio.schema.sections[0]?.fields.some(field => field.id === 'osd:0'));
  await assert.rejects(session.performAdminAction('osd:0', {}, audio.baselineSnapshot), /forbidden/);
  assert.deepEqual(writes, [{ Name: 'ToggleOsd' }, { Name: 'ToggleStats' }, { Name: 'ToggleFullscreen' }]);
});

test('session delivery labels distinguish stream copy, audio conversion and video encoding from the wire method', async () => {
  const rows = [
    { VideoCodec: 'h264', IsVideoDirect: true, IsAudioDirect: true, TranscodeReasons: 5 },
    { VideoCodec: 'h264', IsVideoDirect: true, IsAudioDirect: false },
    { VideoCodec: 'h264', IsVideoDirect: false, IsAudioDirect: true },
    { AudioCodec: 'aac', IsAudioDirect: true },
    null,
  ].map((TranscodingInfo, i) => ({ Id: String(i), TranscodingInfo, NowPlayingItem: { Id: 'item', Name: 'Film' },
    PlayState: { PlayMethod: i === 4 ? 'DirectStream' : 'Transcode' } }));
  const session = adminOperations(async () => Response.json(rows), address);
  const { values } = await session.loadAdminState('sessions');
  assert.match(String(values['session:0']), /Remux/);
  assert.match(String(values['output:0']), /Unsupported container.*Unsupported audio codec/);
  assert.match(String(values['session:1']), /Direct stream/);
  assert.match(String(values['session:2']), /Transcoding/);
  assert.match(String(values['session:3']), /Remux/);
  assert.match(String(values['session:4']), /Direct play/);
  assert.equal(values['output:4'], undefined);
});

test('audio-only output tolerates absent flags and drops malformed dimensions, progress and codec fields', async () => {
  const job = { AudioCodec: 'opus', Bitrate: 128000, Width: -1, Height: 1080, AudioChannels: '6',
    CompletionPercentage: 100.01, VideoCodec: 'file:///private', Framerate: -1, HardwareAccelerationType: 'none',
    TranscodeReasons: 'AudioIsExternal, AudioCodecNotSupported, DirectPlayError' };
  const session = adminOperations(async () => Response.json([{ Id: 'speaker', NowPlayingItem: { Id: 'song' },
    TranscodingInfo: job, PlayState: { PlayMethod: 'DirectStream' } }]), address);
  const view = await session.loadAdminState('sessions');
  const output = String(view.values['output:0']);
  assert.match(output, /^Audio · OPUS\n128 kb\/s\nTranscoding reasons · External audio/);
  assert.match(output, /Unsupported audio codec/);
  assert.match(output, /Direct play failed/);
  assert.doesNotMatch(output, /Channels|Stream copy|private|Video|Encoding|Acceleration/);
});

test('session commands follow current server grants and cannot affect a replacement playback', async () => {
  const receiver = { DeviceId: 'desk', Id: 'receiver', UserId: id, DeviceName: 'Office', UserName: 'Owner',
    SupportsRemoteControl: true, SupportedCommands: ['DisplayMessage'], AccessToken: 'hidden-token',
    PlayState: { IsPaused: false, PlaySessionId: 'first' }, NowPlayingItem: { Id: 'track', Name: 'Piano', Path: '/private/audio.flac' } };
  let allowed = true;
  const writes: [string, unknown][] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([receiver, { Id: 'local', DeviceId: 'this' }]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json(allowed ? [receiver] : []);
    assert.equal(init?.method, 'POST');
    writes.push([path, init?.body ? JSON.parse(String(init.body)) : null]);
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this' });
  let view = await session.loadAdminState('sessions');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  assert.doesNotMatch(JSON.stringify(view), /hidden-token|private\/audio/);
  const act = (id: string, values = {}) => session.performAdminAction(id, values, view.baselineSnapshot);
  allowed = false;
  await assert.rejects(act('stop:0'), /forbidden/);
  assert.ok(!(await session.loadAdminState('sessions')).schema.sections.some(section => section.fields.some(field => field.kind === 'danger-action')));
  allowed = true;
  await assert.rejects(act('pause:0'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  await assert.rejects(act('resume:0'), /forbidden/);
  await act('pause:0');
  await act('notify:0', { 'message:0': 'Ready' });
  await act('notify:0', { 'message:0': 'Ready\nfor playback', 'messageTitle:0': ' Lobby ', 'messageSeconds:0': 5 });
  for (const seconds of [-1, 2147484, 0.1, '5000', NaN]) {
    await assert.rejects(act('notify:0', { 'message:0': 'Ready', 'messageSeconds:0': seconds }));
  }
  await assert.rejects(act('notify:0', { 'message:0': 'Ready', 'messageTitle:0': 'a'.repeat(257) }));
  await assert.rejects(act('notify:0', { 'message:0': 'a'.repeat(4097) }));
  receiver.PlayState.PlaySessionId = 'next';
  await assert.rejects(act('stop:0'), /configuration-changed/);
  assert.deepEqual(writes, [['Sessions/receiver/Playing/Pause', null], ['Sessions/receiver/Message', { Text: 'Ready' }],
    ['Sessions/receiver/Message', { Text: 'Ready\nfor playback', Header: 'Lobby', TimeoutMs: 5000 }]]);
});

test('session seek and audio commands bind to the reviewed transport, state and advertised capabilities', async () => {
  const receiver = { DeviceId: 'desk', Id: 'receiver', UserId: id, DeviceName: 'Office', SupportsRemoteControl: true,
    SupportedCommands: ['SetVolume', 'VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute'],
    PlayState: { IsPaused: false, PlaySessionId: 'play-first', MediaSourceId: 'version-private', CanSeek: true,
      PositionTicks: '12345678', IsMuted: false, VolumeLevel: 63 },
    NowPlayingItem: { Id: 'track', Name: 'Piano', RunTimeTicks: '30500000' } };
  const writes: [string, unknown][] = [];
  let grant = receiver;
  const session = adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([receiver]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json([grant]);
    assert.equal(init?.method, 'POST');
    writes.push([path, init?.body ? JSON.parse(String(init.body)) : null]);
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this' });
  let view = await session.loadAdminState('sessions');
  const act = (key: string, values = {}) => session.performAdminAction(key + ':0', values, view.baselineSnapshot);
  const seek = (value: unknown) => act('seek', { 'position:0': value });
  const volume = (value: unknown) => act('setVolume', { 'volume:0': value });
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
  assert.doesNotMatch(JSON.stringify(view), /version-private|play-first|receiver/);
  const fields = () => view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields().find(field => field.id === 'position:0')?.max, 3.05);
  assert.equal(view.values['volume:0'], 63);
  assert.equal(fields().find(field => field.id === 'mute:0')?.label, 'Mute');
  assert.ok(!fields().some(field => field.id === 'volumeUp:0'));
  for (const invalid of [-1, 3.051, '2', null, NaN, Infinity]) await assert.rejects(seek(invalid), /invalid-setting/);
  for (const invalid of [-1, 101, 2.5, '2', null, NaN, Infinity]) await assert.rejects(volume(invalid), /invalid-setting/);
  await assert.rejects(act('volumeUp'), /forbidden/);
  await seek(2.75);
  await volume(0);
  await volume(100);
  await act('mute');
  receiver.PlayState.IsMuted = true;
  await assert.rejects(act('mute'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  assert.equal(fields().find(field => field.id === 'mute:0')?.label, 'Unmute');
  await act('mute');
  receiver.PlayState.VolumeLevel = 42;
  await assert.rejects(volume(12), /configuration-changed/);
  receiver.PlayState.CanSeek = false;
  await assert.rejects(seek(1), /forbidden/);
  receiver.SupportedCommands = ['VolumeUp', 'VolumeDown', 'ToggleMute'];
  await assert.rejects(volume(12), /forbidden/);
  await assert.rejects(act('mute'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  assert.ok(!fields().some(field => field.id.startsWith('position') || field.id.startsWith('volume:')));
  await act('volumeUp');
  await act('volumeDown');
  await act('mute');
  grant = { ...receiver, UserId: 'different' };
  await assert.rejects(act('volumeUp'), /forbidden/);
  grant = receiver;
  receiver.PlayState.MediaSourceId = 'another';
  await assert.rejects(act('volumeUp'), /configuration-changed/);
  assert.deepEqual(writes, [
    ['Sessions/receiver/Playing/Seek?seekPositionTicks=27500000', null],
    ['Sessions/receiver/Command', { Name: 'SetVolume', Arguments: { Volume: '0' } }],
    ['Sessions/receiver/Command', { Name: 'SetVolume', Arguments: { Volume: '100' } }],
    ...['Mute', 'Unmute', 'VolumeUp', 'VolumeDown', 'ToggleMute'].map(Name => ['Sessions/receiver/Command', { Name }]),
  ]);
});

test('session queues bind navigation, order and repeat to the approved occurrence and current grants', async () => {
  const queue = ['private-a', 'private-b', 'private-c'].map(PlaylistItemId => ({ Id: 'movie', PlaylistItemId }));
  const receiver = { DeviceId: 'desk', Id: 'receiver', UserId: id, DeviceName: 'Office', SupportsRemoteControl: true,
    SupportedCommands: ['SetRepeatMode', 'SetShuffleQueue'], NowPlayingItem: { Id: 'movie' },
    NowPlayingQueue: queue, PlaylistItemId: 'private-b', PlayState: { RepeatMode: 'RepeatNone', PlaybackOrder: 'Default' } };
  let grant = receiver;
  const writes: unknown[] = [];
  const create = (orderField: 'Shuffle' | 'PlaybackOrder') => adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([receiver]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json([grant]);
    assert.equal(init?.method, 'POST');
    writes.push([path, init?.body ? JSON.parse(String(init.body)) : null]);
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this', orderField });
  const session = create('PlaybackOrder');
  let view = await session.loadAdminState('sessions');
  const act = (key: string, values = {}) => session.performAdminAction(key + ':0', values, view.baselineSnapshot);
  const field = (name: string) => view.schema.sections.flatMap(section => section.fields).find(entry => entry.id === name + ':0');
  const repeat = (mode: unknown) => act('setRepeat', { 'repeatMode:0': mode });
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
  assert.doesNotMatch(JSON.stringify(view), /private-|receiver/);
  assert.equal(view.values['session:0'], 'Queue item 2 of 3');
  assert.equal(view.values['repeatMode:0'], 'none');
  assert.deepEqual(field('repeatMode')?.options?.map(option => option.value), ['none', 'all', 'one']);
  assert.equal(field('shuffle')?.label, 'Shuffle queue');
  assert.ok(field('previous') && field('next'));
  for (const invalid of ['RepeatAll', 'ONE', '', undefined, false, 1, 'constructor']) await assert.rejects(repeat(invalid), /invalid-setting/);
  await assert.rejects(act('shuffle', { 'repeatMode:0': 'one' }), /forbidden/);
  await act('previous');
  await act('next');
  await repeat('all');
  await repeat('one');
  await act('shuffle');
  const draft = view.actionDraftKeys?.['repeatMode:0'];
  receiver.NowPlayingQueue = [...queue].reverse();
  await assert.rejects(act('next'), /configuration-changed/);
  await assert.rejects(repeat('none'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  assert.notEqual(view.actionDraftKeys?.['repeatMode:0'], draft);
  receiver.PlayState.PlaybackOrder = 'Shuffle';
  await assert.rejects(act('shuffle'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  assert.equal(field('shuffle')?.label, 'Restore queue order');
  await act('shuffle');
  grant = { ...receiver, NowPlayingQueue: queue };
  await assert.rejects(act('previous'), /forbidden/);
  grant = receiver;
  receiver.PlaylistItemId = 'private-a';
  await assert.rejects(act('previous'), /configuration-changed/);
  view = await session.loadAdminState('sessions');
  assert.ok(!field('next') && field('previous'));
  await assert.rejects(act('next'), /forbidden/);
  receiver.PlayState.RepeatMode = 'RepeatAll';
  view = await session.loadAdminState('sessions');
  assert.ok(field('next'));
  await act('next');
  await repeat('none');
  const limited = create('Shuffle');
  view = await limited.loadAdminState('sessions');
  assert.ok(!field('shuffle') && field('setRepeat'));
  await assert.rejects(limited.performAdminAction('shuffle:0', {}, view.baselineSnapshot), /forbidden/);
  receiver.SupportedCommands = ['SetRepeatMode', 'SetShuffle'];
  Object.assign(receiver.PlayState, { Shuffle: true });
  view = await limited.loadAdminState('sessions');
  assert.equal(field('shuffle')?.label, 'Restore queue order');
  await limited.performAdminAction('shuffle:0', {}, view.baselineSnapshot);
  receiver.NowPlayingQueue = queue.concat(queue);
  view = await session.loadAdminState('sessions');
  assert.ok(!field('next') && !field('previous') && !field('shuffle') && !field('setRepeat') && field('pause'));
  await assert.rejects(act('previous'), /forbidden/);
  receiver.NowPlayingQueue = [];
  receiver.SupportedCommands = [];
  view = await session.loadAdminState('sessions');
  assert.ok(!field('shuffle') && !field('setRepeat') && field('next'));
  await assert.rejects(repeat('one'), /forbidden/);
  assert.deepEqual(writes, [
    ['Sessions/receiver/Playing/PreviousTrack', null], ['Sessions/receiver/Playing/NextTrack', null],
    ['Sessions/receiver/Command', { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatAll' } }],
    ['Sessions/receiver/Command', { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatOne' } }],
    ['Sessions/receiver/Command', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Shuffle' } }],
    ['Sessions/receiver/Command', { Name: 'SetShuffleQueue', Arguments: { ShuffleMode: 'Sorted' } }],
    ['Sessions/receiver/Playing/NextTrack', null],
    ['Sessions/receiver/Command', { Name: 'SetRepeatMode', Arguments: { RepeatMode: 'RepeatNone' } }],
    ['Sessions/receiver/Command', { Name: 'SetShuffle', Arguments: { Shuffle: false } }],
  ]);
});

test('session track actions use the reviewed edition, selected indices and current grants', async () => {
  const tracks = [
    { Type: 'Audio', Index: 1, Title: 'Feature', Language: 'en', Codec: 'aac', Path: 'private-url' },
    { Type: 'Audio', Index: 7, Title: 'Director' }, { Type: 'Subtitle', Index: 11, Title: 'English' },
  ];
  const receiver = { DeviceId: 'desk', Id: 'receiver', UserId: id, DeviceName: 'Office', SupportsRemoteControl: true,
    SupportedCommands: ['SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
    PlayState: { MediaSourceId: 'private-version', AudioStreamIndex: 1, SubtitleStreamIndex: -1 },
    NowPlayingItem: { Id: 'movie', MediaStreams: [...tracks] } };
  let grant = receiver;
  const writes: unknown[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Sessions') return Response.json([receiver]);
    if (path === 'Sessions?controllableByUserId=' + id) return Response.json([grant]);
    assert.equal(path, 'Sessions/receiver/Command');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  }, address, { currentUser: id, deviceId: 'this' });
  let view = await session.loadAdminState('sessions');
  const act = (key: string, values: Record<string, unknown>) => session.performAdminAction(key + ':0', values, view.baselineSnapshot);
  const audio = (value: unknown) => act('setAudioTrack', { 'audioTrack:0': value });
  const subtitle = (value: unknown) => act('setSubtitleTrack', { 'subtitleTrack:0': value });
  const field = (name: string) => view.schema.sections.flatMap(section => section.fields).find(entry => entry.id === name + 'Track:0');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
  assert.doesNotMatch(JSON.stringify(view), /private-|receiver/);
  assert.equal(view.values['audioTrack:0'], '1');
  assert.equal(view.values['subtitleTrack:0'], '-1');
  assert.equal(view.values['session:0'], 'Unknown');
  assert.deepEqual(field('audio')?.options?.map(option => option.value), ['1', '7']);
  assert.deepEqual(field('subtitle')?.options?.map(option => option.value), ['-1', '11']);
  assert.match(field('audio')?.options?.[0]?.label ?? '', /Feature.*en.*aac/);
  for (const invalid of [7, false, undefined, '07', '7.0', ' 7', '+7', '-2', '1e1']) await assert.rejects(audio(invalid), /invalid-setting/);
  await assert.rejects(act('setAudioTrack', { 'audioTrack:0': '7', 'subtitleTrack:0': '11' }), /forbidden/);
  await assert.rejects(audio('-1'), /forbidden/);
  await assert.rejects(audio('11'), /forbidden/);
  await assert.rejects(subtitle('7'), /forbidden/);
  await audio('7');
  await subtitle('11');
  receiver.PlayState.SubtitleStreamIndex = 11;
  await assert.rejects(subtitle('-1'), /configuration-changed/);
  const before = view;
  view = await session.loadAdminState('sessions');
  assert.notEqual(before.actionDraftKeys?.['subtitleTrack:0'], view.actionDraftKeys?.['subtitleTrack:0']);
  await subtitle('-1');
  grant = { ...receiver, SupportedCommands: ['SetAudioStreamIndex'] };
  await assert.rejects(audio('7'), /forbidden/);
  grant = receiver;
  receiver.NowPlayingItem.MediaStreams[1] = { Type: 'Audio', Index: 7, Title: 'Narration' };
  await assert.rejects(audio('7'), /configuration-changed/);
  const after = await session.loadAdminState('sessions');
  assert.equal(refreshDraft(view, { ...view.values, 'audioTrack:0': '7' }, after).values['audioTrack:0'], '1');
  view = after;
  receiver.NowPlayingItem.MediaStreams.push({ Type: 'Audio', Index: 7, Title: 'Duplicate' });
  await assert.rejects(audio('7'), /forbidden/);
  view = await session.loadAdminState('sessions');
  assert.equal(field('audio'), undefined);
  assert.equal(field('subtitle')?.kind, 'select');
  receiver.DeviceName = '';
  view = await session.loadAdminState('sessions');
  assert.equal(view.schema.sections[0]?.title, 'Session 1');
  assert.doesNotMatch(JSON.stringify(view), /private-|receiver/);
  assert.deepEqual(writes, [{ Name: 'SetAudioStreamIndex', Arguments: { Index: '7' } },
    { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '11' } }, { Name: 'SetSubtitleStreamIndex', Arguments: { Index: '-1' } }]);
});

test('session commands and drafts follow a queue occurrence and live stream across both directory reads', async () => {
  const receiver = { DeviceId: 'tv', UserId: id, Id: 'receiver', DeviceName: 'Television', SupportsRemoteControl: true,
    PlaylistItemId: 'private-occurrence', PlayState: { PlaySessionId: '', LiveStreamId: '', CanSeek: true },
    NowPlayingItem: { Id: 'movie', RunTimeTicks: 900000000 } };
  let permitted = receiver;
  const session = adminOperations(async path => {
    if (path === 'Sessions') return Response.json([receiver]);
    assert.equal(path, 'Sessions?controllableByUserId=' + id);
    return Response.json([permitted]);
  }, address, { currentUser: id, deviceId: 'local' });
  const before = await session.loadAdminState('sessions');
  const seek = (snapshot: typeof before) => session.performAdminAction('seek:0', { 'position:0': 72 }, snapshot.baselineSnapshot);
  permitted = { ...receiver, PlaylistItemId: 'next-private' };
  await assert.rejects(seek(before), /forbidden/);
  receiver.PlaylistItemId = permitted.PlaylistItemId;
  permitted = receiver;
  await assert.rejects(seek(before), /configuration-changed/);
  const next = await session.loadAdminState('sessions');
  const draft = refreshDraft(before, { ...before.values, 'position:0': 72 }, next);
  assert.equal(draft.values['position:0'], 0);
  receiver.PlayState.LiveStreamId = 'private-lease';
  await assert.rejects(seek(next), /configuration-changed/);
  const live = await session.loadAdminState('sessions');
  assert.doesNotMatch(JSON.stringify([before, next, live]), /private/);
  assert.notEqual(live.actionDraftKeys?.['position:0'], next.actionDraftKeys?.['position:0']);
});

test('session inputs follow one reviewed playback across reordering and expire while a command is being checked', async () => {
  const remote = (Id: string) => ({ Id, DeviceId: Id, UserId: id, DeviceName: Id, SupportsRemoteControl: true,
    SupportedCommands: ['SetVolume', 'DisplayMessage'], PlayState: { MediaSourceId: 'one', CanSeek: true, VolumeLevel: 60 },
    NowPlayingItem: { Id: 'track', RunTimeTicks: 900000000 } });
  const first = remote('first'), second = remote('second');
  let rows = [first, second];
  const checking = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let block = false;
  const session = adminOperations(async path => {
    if (path === 'Sessions') return Response.json(rows);
    assert.equal(path, 'Sessions?controllableByUserId=' + id);
    if (block) {
      block = false;
      checking.resolve();
      await finish.promise;
    }
    return Response.json(rows);
  }, address, { currentUser: id, deviceId: 'local' });
  const before = await session.loadAdminState('sessions');
  const inputs = { ...before.values, 'position:0': 72, 'volume:1': 40, 'message:1': 'hello',
    'messageTitle:1': 'Screen 2', 'messageSeconds:1': 9 };
  rows = [second, first];
  const reordered = await session.loadAdminState('sessions');
  const draft = refreshDraft(before, inputs, reordered);
  assert.equal(draft.values['position:1'], 72);
  assert.equal(draft.values['volume:0'], 40);
  assert.equal(draft.values['message:0'], 'hello');
  assert.equal(draft.values['messageTitle:0'], 'Screen 2');
  assert.equal(draft.values['messageSeconds:0'], 9);
  assert.equal(draft.values['position:0'], 0);
  first.PlayState.MediaSourceId = 'two';
  second.PlayState.VolumeLevel = 70;
  const changed = await session.loadAdminState('sessions');
  assert.deepEqual(refreshDraft(reordered, draft.values, changed).locked.sort(), ['position:1', 'volume:0']);
  block = true;
  const sending = session.performAdminAction('notify:0', { 'message:0': 'hello' }, changed.baselineSnapshot);
  await checking.promise;
  await session.loadAdminState('sessions');
  finish.resolve();
  await assert.rejects(sending, /configuration-changed/);
  rows = [first, first, remote('local'), remote('../directory')];
  const ambiguous = await session.loadAdminState('sessions');
  assert.ok(ambiguous.schema.sections.every(section => section.fields.every(field => field.kind === 'status-card')));
  rows = [first];
  await assert.rejects(session.performAdminAction('pause:0', {}, ambiguous.baselineSnapshot), /forbidden/);
});

test('key administration keeps bearer tokens inside the session until confirmed and checks the exact key again', async () => {
  const self = { AppName: 'Manager', AccessToken: 'current-secret' };
  const player = { AppName: 'Other', AccessToken: 'player-secret', DateCreated: '2021-01-02' };
  const unsafe = { AppName: 'Invalid', AccessToken: '..' };
  let items = [self, player, unsafe];
  const writes: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Auth/Keys') return Response.json({ Items: items });
    writes.push(init?.method + ' ' + path);
    return new Response(null, { status: 204 });
  }, address, { adminToken: self.AccessToken });
  let view = await session.loadAdminState('keys');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.doesNotMatch(JSON.stringify(view), /-secret/);
  const act = (id: string, inputs = {}) => session.performAdminAction(id, inputs, view.baselineSnapshot);
  await assert.rejects(act('revokeKey:0'), /forbidden/);
  await assert.rejects(act('revokeKey:2'), /forbidden/);
  await assert.rejects(act('createKey', { application: '  ' }), /invalid-setting/);
  await act('createKey', { application: ' Movies & Music ' });
  await assert.rejects(act('createKey', { application: 'Duplicate' }), /configuration-changed/);
  view = await session.loadAdminState('keys');
  items = [player, self];
  const response = await act('revealKey:1');
  assert.equal(response.secret, player.AccessToken);
  assert.ok(!response.message.includes(player.AccessToken));
  await assert.rejects(act('revealKey:1'), /configuration-changed/);
  items = [self, player];
  view = await session.loadAdminState('keys');
  items = [player, self];
  await act('revokeKey:1');
  items = [self, player];
  view = await session.loadAdminState('keys');
  items = [self, { ...player, AccessToken: 'new-key' }];
  await assert.rejects(act('revealKey:1'), /configuration-changed/);
  await assert.rejects(act('revokeKey:1'), /configuration-changed/);
  await session.loadAdminState('keys');
  await assert.rejects(act('revokeKey:1'), /configuration-changed/);
  assert.deepEqual(writes, ['POST Auth/Keys?App=Movies+%26+Music', 'DELETE Auth/Keys/player-secret']);
});

test('key confirmations are isolated across sessions and consumed once even if the response is lost', async () => {
  const pending = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const events: string[] = [];
  let delay = false;
  const create = (token: string) => adminOperations(async (path, init) => {
    if (path === 'Auth/Keys') {
      if (delay) { delay = false; pending.resolve(); await finish.promise; }
      return Response.json({ Items: [{ AppName: 'Player', AccessToken: token }] });
    }
    events.push(init?.method + ' ' + path);
    throw new Error('request');
  }, address, { postDeletes: true });
  const first = create('player-first'), second = create('player-second');
  const saved = (await first.loadAdminState('keys')).baselineSnapshot;
  const next = (await second.loadAdminState('keys')).baselineSnapshot;
  assert.notDeepEqual(saved, next);
  await assert.rejects(second.performAdminAction('revealKey:0', {}, saved), /configuration-changed/);
  await assert.rejects(second.performAdminAction('revokeKey:0', { application: 'Player' }, next), /forbidden/);
  await assert.rejects(second.performAdminAction('revokeKey:00', {}, next), /forbidden/);
  delay = true;
  const reveal = first.performAdminAction('revealKey:0', {}, saved);
  await pending.promise;
  await first.loadAdminState('keys');
  finish.resolve();
  await assert.rejects(reveal, /configuration-changed/);
  const revoke = () => second.performAdminAction('revokeKey:0', {}, next);
  const replies = await Promise.allSettled([revoke(), revoke()]);
  assert.deepEqual(replies.map(result => result.status === 'rejected' && result.reason.message).sort(),
    ['configuration-changed', 'request']);
  await assert.rejects(revoke(), /configuration-changed/);
  assert.deepEqual(events, ['POST Auth/Keys/player-second/Delete']);
});

test('only a stored policy editor exposes saved lyric rights and writable block lists', async () => {
  const page = 'user:' + id, path = 'Users/' + id, folder = 'b'.repeat(32), channel = 'c'.repeat(32), missing = 'd'.repeat(32);
  const policy = { EnableLyricManagement: true, BlockedMediaFolders: [missing], EnabledFolders: [],
    EnabledChannels: [], BlockedChannels: [], MaxActiveSessions: 1, Other: 'unchanged' };
  const record = { Id: id, Name: 'Reader', Policy: policy, Configuration: { PlayDefaultAudioTrack: true } };
  let tag = '"account,1"';
  const writes: unknown[] = [];
  let conflict = false;
  const request = async (url: string, init?: RequestInit) => {
    if ((url === path || url === path + '?includeSubtitlePermissions=true') && !init?.method) return Response.json(record, { headers: { ETag: tag } });
    if (url === path) {
      assert.equal(new Headers(init?.headers).get('if-match'), tag);
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init.body)), { Id: id, Name: 'Renamed', Policy: policy, Configuration: record.Configuration });
      if (conflict) throw Object.assign(new Error('request'), { status: 412 });
      record.Name = 'Renamed';
      return new Response(null, { status: 204 });
    }
    if (url === 'Library/SelectableMediaFolders') return Response.json([{ Id: folder, Name: 'News' }]);
    if (url === 'Library/MediaFolders?IsHidden=false') return Response.json({ Items: [{ Id: folder, Name: 'News' }] });
    if (url === 'Channels') return Response.json({ Items: [{ Id: channel, Name: 'Radio' }] });
    assert.equal(url, path + '/Policy');
    assert.equal(new Headers(init?.headers).get('if-match'), tag);
    assert.equal(init?.method, 'POST');
    if (conflict) throw Object.assign(new Error('request'), { status: 412 });
    const body = JSON.parse(String(init?.body));
    writes.push(body);
    Object.assign(policy, body);
    tag = '"account,c"';
    return new Response(null, { status: 204 });
  };
  const plain = adminOperations(request, address);
  const jellyfin = await plain.loadAdminState(page);
  assert.equal(jellyfin.values['policy.EnableLyricManagement'], 'choose');
  const permissions = jellyfin.schema.sections.flatMap(section => section.fields);
  assert.deepEqual(permissions.find(field => field.id === 'policy.EnabledFolders')?.options, [{ label: 'News', value: folder }]);
  assert.deepEqual(permissions.find(field => field.id === 'policy.EnabledChannels')?.options, [{ label: 'Radio', value: channel }]);
  assert.ok(!jellyfin.editableFields?.includes('policy.BlockedMediaFolders'));
  await assert.rejects(plain.saveAdminState({ 'policy.MaxActiveSessions': 2 }, jellyfin.baselineSnapshot), /lyric-permission-required/);
  const admin = adminOperations(request, address, { accountEditor: accountEditor(request), reviewConfiguration: configurationEditor(request) });
  const first = await admin.loadAdminState(page);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.values['policy.EnableLyricManagement'], true);
  assert.deepEqual(Object.keys(first.baselineSnapshot).sort(), ['page', 'revision']);
  const blocked = first.schema.sections.flatMap(section => section.fields).find(field => field.id === 'policy.BlockedMediaFolders');
  assert.deepEqual(blocked?.options?.map(option => option.value), [folder, missing]);
  const save = (ids: string[]) => admin.saveAdminState({ 'policy.BlockedMediaFolders': ids, 'policy.EnabledChannels': [channel] }, first.baselineSnapshot);
  await assert.rejects(save([channel]), /invalid-setting/);
  policy.Other = 'concurrent';
  tag = '"account,e"';
  conflict = true;
  await assert.rejects(save([folder]), /configuration-changed/);
  assert.equal(writes.length, 0);
  conflict = false;
  const changed = await save([folder, missing]);
  assert.deepEqual(changed.values['policy.BlockedMediaFolders'], [folder, missing]);
  assert.deepEqual(changed.values['policy.EnabledChannels'], [channel]);
  assert.equal(policy.Other, 'concurrent');
  assert.equal(policy.EnableLyricManagement, true);
  await assert.rejects(save([]), /configuration-changed/);
  assert.deepEqual(writes, [policy]);
  let revision = changed.baselineSnapshot;
  const rename = () => admin.performAdminAction('renameUser', { accountName: 'Renamed' }, revision);
  record.Configuration.PlayDefaultAudioTrack = false;
  tag = '"account,f"';
  conflict = true;
  await assert.rejects(rename(), /configuration-changed/);
  conflict = false;
  await assert.rejects(rename(), /configuration-changed/);
  revision = (await admin.loadAdminState(page)).baselineSnapshot;
  await rename();
  assert.equal(record.Name, 'Renamed');
  await assert.rejects(rename(), /configuration-changed/);
});

test('upstream restore submits only the selected filename after checking the latest manifest', async () => {
  const archive = 'backup & files.zip';
  const entry = { Path: 'D:\\private\\' + archive, ServerVersion: '10.11.11', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: false, Subtitles: true, Trickplay: false } };
  let latest: typeof entry | undefined = entry;
  const writes: unknown[] = [];
  const admin = adminOperations(async (path, init) => {
    if (path === 'System/Configuration') return Response.json({ ServerName: 'Primary' });
    if (path === 'Backup') return Response.json([entry]);
    if (path === 'Backup/Manifest?path=backup+%26+files.zip') return latest ? Response.json(latest) : new Response(null, { status: 204 });
    assert.equal(path, 'Backup/Restore');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init?.body)));
    return new Response(null, { status: 204 });
  }, address);
  const state = await admin.loadAdminState();
  assert.ok(validateUiSchema(state.schema).valid);
  assert.deepEqual(Object.keys(state.baselineSnapshot), ['page', 'revision']);
  assert.equal(state.baselineSnapshot.page, 'overview');
  assert.doesNotMatch(JSON.stringify(state), /private/);
  assert.match(String(state.values['manifest.0']), /Database, Subtitles/);
  const restore = () => admin.performAdminAction('restoreBackup', { archive }, state.baselineSnapshot);
  await assert.rejects(admin.performAdminAction('restoreBackup', { archive: 'other.zip' }, state.baselineSnapshot), /forbidden/);
  await assert.rejects(admin.performAdminAction('restoreBackup', { archive, Database: true }, state.baselineSnapshot), /forbidden/);
  await assert.rejects(admin.performAdminAction('restoreBackup', { archive: 'other.zip' }, {
    ...state.baselineSnapshot, archives: [{ name: 'other.zip' }],
  }), /forbidden/);
  latest = { ...entry, Options: { ...entry.Options, Metadata: true } };
  await assert.rejects(restore(), /configuration-changed/);
  latest = undefined;
  await assert.rejects(restore(), /configuration-changed/);
  assert.equal(writes.length, 0);
  latest = entry;
  assert.equal((await restore()).refresh, false);
  await assert.rejects(restore(), /configuration-changed/);
  assert.deepEqual(writes, [{ ArchiveFileName: archive }]);
});

test('only the reviewed MediaManager destination can receive a selected archive and a lost receipt never resubmits', async () => {
  const archive = 'verified.zip', tag = '"archives"', destination = '"private-copy-revision"';
  const manifest = { Path: '/private/' + archive, ServerVersion: '13.0.0', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: true, Subtitles: false, Trickplay: false } };
  let available = false, copies = 0, latest = tag;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
    if (path === 'Backup') return Response.json([manifest], { headers: { ETag: tag, 'X-MediaManager-Backup-Storage': '1' } });
    assert.equal(path, 'Backup/Export');
    if (init?.method !== 'POST') return Response.json({ ArchiveTag: latest, Directory: '/private', Configured: true,
      LocalSameVolume: true, Available: available, ...available && { Target: '/mounted', SameVolume: false } }, { headers: { ETag: destination } });
    assert.deepEqual(JSON.parse(String(init.body)), { ArchiveFileName: archive });
    assert.equal(new Headers(init.headers).get('if-match'), destination);
    copies++;
    if (copies === 1) throw Error('connection lost');
    if (copies === 2) throw Object.assign(Error('conflict'), { status: 412 });
    if (copies === 4) throw Object.assign(Error('unavailable'), { status: 422 });
    if (copies === 5) throw Object.assign(Error('full'), { status: 507 });
    return Response.json({ ArchiveFileName: archive, Bytes: '721', Sha256: copies === 3 ? 'truncated' : 'a'.repeat(64), AlreadyPresent: true });
  };
  const admin = adminOperations(request, address, { backups: 'required', backupExport: managedBackupExport(request) });
  const load = () => admin.loadAdminState();
  const offline = await load();
  assert.ok(!offline.schema.sections.some(section => section.id === 'backupCopy'));
  await assert.rejects(admin.performAdminAction('copyBackup', { copyArchive: archive }, offline.baselineSnapshot), /forbidden/);
  available = true;
  const expected = [/Copy unconfirmed/, /backup or destination changed/, /Copy unconfirmed/,
    /write permissions and hard link support/, /Not enough space/, /Existing copy verified/];
  for (const [index, feedback] of expected.entries()) {
    const form = await load();
    assert.ok(validateUiSchema(form.schema).valid);
    assert.doesNotMatch(JSON.stringify(form), /private-copy-revision/);
    assert.match(String(form.values.copyTarget), /mounted/);
    const send = (values: Record<string, unknown>) => admin.performAdminAction('copyBackup', values,
      { ...form.baselineSnapshot, exportTag: '"forged"' });
    await assert.rejects(send({ copyArchive: 'other.zip' }), /forbidden/);
    await assert.rejects(send({ copyArchive: archive, copyTarget: '/elsewhere' }), /forbidden/);
    const result = await send({ copyArchive: archive });
    assert.equal(result.outcome, index === expected.length - 1 ? 'completed' : 'blocked');
    assert.match(result.message, feedback);
    await assert.rejects(send({ copyArchive: archive }), /configuration-changed/);
    assert.equal(copies, index + 1);
  }
  assert.match(String((await load()).values.copyReceipt), /a{64}/);
  latest = '"other"';
  await assert.rejects(load(), /configuration-changed/);
});

test('a lost backup export response permits one read of the reviewed archive and destination', async () => {
  const archive = '電影 + 1 & 2.zip', tag = '"archives"', destination = '"private-copy-revision"';
  const manifest = { Path: '/private/' + archive, ServerVersion: '13.0.0', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: true, Subtitles: false, Trickplay: false } };
  const receipt = { ArchiveFileName: archive, Bytes: '721', Sha256: 'a'.repeat(64), AlreadyPresent: true };
  const verified = (data: object = receipt, etag = destination) => Response.json(data, { headers: { ETag: etag } });
  async function attempt(failure: number | 'disconnect' | 'truncated', check: () => Response) {
    const calls: string[] = [];
    const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
      if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
      if (path === 'Backup') return Response.json([manifest], { headers: { ETag: tag, 'X-MediaManager-Backup-Storage': '1' } });
      if (path === 'Backup/Export' && init?.method !== 'POST') return Response.json({ ArchiveTag: tag,
        Directory: '/private', Configured: true, Available: true, LocalSameVolume: true, Target: '/mounted', SameVolume: false },
      { headers: { ETag: destination } });
      calls.push((init?.method ?? 'GET') + ' ' + path + ' ' + new Headers(init?.headers).get('if-match'));
      if (init?.method === 'POST') {
        assert.deepEqual(JSON.parse(String(init.body)), { ArchiveFileName: archive });
        if (failure === 'truncated') return new Response('{"ArchiveFileName":');
        if (failure === 'disconnect') throw Error('request');
        throw Object.assign(Error('request'), { status: failure });
      }
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.body, undefined);
      return check();
    };
    const admin = adminOperations(request, address, { backups: 'required', backupExport: managedBackupExport(request) });
    const form = await admin.loadAdminState();
    const action = () => admin.performAdminAction('copyBackup', { copyArchive: archive }, form.baselineSnapshot);
    const result = await action();
    await assert.rejects(action(), /configuration-changed/);
    assert.deepEqual(calls, ['POST Backup/Export ' + destination,
      'GET Backup/Export?' + new URLSearchParams({ ArchiveFileName: archive }) + ' ' + destination]);
    return { result, displayed: (await admin.loadAdminState()).values.copyReceipt };
  }
  for (const failure of ['disconnect', 'truncated', 408, 502, 503, 504] as const) {
    const { result, displayed } = await attempt(failure, () => verified());
    assert.equal(result.outcome, 'completed');
    assert.equal(result.message, 'Existing copy verified.');
    assert.ok(String(displayed).includes(archive) && String(displayed).includes(receipt.Sha256));
  }
  for (const check of [
    () => verified({ ...receipt, ArchiveFileName: 'different.zip' }), () => verified({ ...receipt, AlreadyPresent: false }),
    () => verified({ ...receipt, Bytes: '0' }), () => verified({ ...receipt, Sha256: 'truncated' }),
    () => verified(receipt, '"changed"'), () => Response.json(receipt), () => verified({ ArchiveTag: tag }),
    () => { throw Error('request'); }, ...[404, 409, 412].map(status => () => { throw Object.assign(Error('request'), { status }); }),
  ]) {
    const { result, displayed } = await attempt('disconnect', check);
    assert.equal(result.outcome, 'blocked');
    assert.equal(displayed, undefined);
  }
  for (const status of [401, 403]) await assert.rejects(attempt(504, () => {
    throw Object.assign(Error('revoked'), { status });
  }), /revoked/);
});

test('overview grants bind backup contents and restore confirmation to the issuing connection', async () => {
  const archive = 'verified.zip';
  const manifest = { Path: '/private/' + archive, ServerVersion: '13.0.0', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: true, Subtitles: false, Trickplay: false } };
  const writes: unknown[] = [];
  const tag = '"internal-list-tag"';
  const saved = { ...manifest, Path: 'D:\\private\\new & verified.zip' };
  const files = [manifest];
  const open = () => adminOperations(async (path, init) => {
    if (path === 'System/Configuration') return Response.json({ ServerName: 'Home', Password: 'private' });
    if (path === 'Backup') return Response.json(files, { headers: { ETag: tag } });
    if (path === 'Backup/Manifest?path=new+%26+verified.zip') {
      assert.equal(init?.cache, 'no-store');
      return Response.json(saved);
    }
    assert.equal(init?.method, 'POST');
    writes.push({ path, value: JSON.parse(String(init?.body)), tag: new Headers(init?.headers).get('if-match') });
    if (path === 'Backup/Restore') throw Object.assign(new Error('request'), { status: 422, reason: 'invalid_archive' });
    files.push(saved);
    return Response.json(saved);
  }, address, { backups: 'required' });
  const a = open(), b = open();
  const first = await a.loadAdminState();
  assert.doesNotMatch(JSON.stringify(first), /internal-list-tag|private/);
  const other = await b.loadAdminState();
  await assert.rejects(a.performAdminAction('restoreBackup', { archive }, other.baselineSnapshot), /configuration-changed/);
  await assert.rejects(a.performAdminAction('createBackup', { archive }, first.baselineSnapshot), /forbidden/);
  await assert.rejects(a.performAdminAction('createBackup', { Metadata: 'false' }, first.baselineSnapshot), /invalid-setting/);
  assert.deepEqual(writes, []);
  const restore = () => a.performAdminAction('restoreBackup', { archive }, { ...first.baselineSnapshot, backupTag: '"untrusted"' });
  const attempts = await Promise.allSettled([restore(), restore()]);
  assert.equal(attempts.filter(result => result.status === 'fulfilled' && result.value.outcome === 'blocked'
    && result.value.messageCode === 'backup.invalid_archive' && result.value.refresh).length, 1);
  assert.equal(attempts.filter(result => result.status === 'rejected' && /configuration-changed/.test(result.reason.message)).length, 1);
  await assert.rejects(restore(), /configuration-changed/);
  assert.deepEqual(writes, [{ path: 'Backup/Restore', tag, value: { ArchiveFileName: archive } }]);
  const create = () => b.performAdminAction('createBackup', { Database: true, Metadata: true }, other.baselineSnapshot);
  assert.equal((await create()).outcome, 'completed');
  await assert.rejects(create(), /configuration-changed/);
  assert.deepEqual(writes[1], { path: 'Backup/Create', tag: null, value: manifest.Options });
  const next = await b.loadAdminState();
  assert.equal(next.values.archive, 'new & verified.zip');
  assert.doesNotMatch(JSON.stringify(next), /private|internal-list-tag/);
  assert.equal((await a.loadAdminState()).values.archive, archive);
});

test('only the committed backup operation on the selected server confirms an interrupted restore', async () => {
  const operation = 'afc63e92-de02-4627-92ec-d02c6500e01e';
  const other = '91d2bff4-105f-4326-be7d-9ec0e0a594fe';
  const manifest = { Path: '/private/data.zip', ServerVersion: '13.0.0', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: false, Subtitles: false, Trickplay: false } };
  const ids = new Set<string>();
  const gateway = new Map([['timeout', 408], ['gateway', 502], ['restarting', 503], ['upstream-timeout', 504]]);
  const cases = ['missing-correlation', 'normal', 'lost', 'wrong-server', 'other-operation', 'other-request',
    'rollback', 'old-server', 'refused', 'unavailable-status', 'partial-status', ...gateway.keys()];
  await Promise.all(cases.map(async phase => {
    let writes = 0, checks = 0, client = '';
    const request: import('../../packages/plugins/media-browser-admin.mjs').AdminRequest = async (path, init) => {
      if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
      if (path === 'Backup') return Response.json([manifest], { headers: { ETag: '"reviewed"' } });
      if (path === 'Backup/Restore') {
        writes++;
        assert.equal(init?.method, 'POST');
        assert.equal(new Headers(init?.headers).get('if-match'), '"reviewed"');
        const body = JSON.parse(String(init?.body));
        client = body.MediaManagerRequestId;
        assert.match(client, /^[a-f0-9]{32}$/);
        ids.add(client);
        assert.deepEqual(body, { ArchiveFileName: 'data.zip', MediaManagerRequestId: client });
        if (phase === 'refused') throw Object.assign(Error('request'), { status: 412 });
        if (gateway.has(phase)) throw Object.assign(Error('request'), { status: gateway.get(phase) });
        if (['lost', 'old-server', 'rollback'].includes(phase)) throw Error('request');
        return new Response(null, { status: 204, headers: { 'X-MediaManager-Restore': operation } });
      }
      assert.equal(path, 'Backup/Restore/Status');
      assert.equal(init?.method ?? 'GET', 'GET');
      assert.equal(init?.cache, 'no-store');
      checks++;
      if (phase === 'unavailable-status') throw Object.assign(Error('request'), { status: 404 });
      if (gateway.has(phase) && checks === 1)
        return Response.json({ ServerId: 'home', LastCommitted: other, LastRequestId: '0'.repeat(32) });
      if (phase === 'partial-status' && checks === 1)
        return Response.json({ ServerId: 'home', LastCommitted: operation, LastRequestId: client }, { status: 206 });
      if (checks > 1 && !gateway.has(phase)) throw Error('unauthorized');
      return Response.json({ ServerId: phase === 'wrong-server' ? 'different' : 'home',
        LastCommitted: ['other-operation', 'rollback'].includes(phase) ? other : operation,
        ...!['missing-correlation', 'old-server'].includes(phase) && { LastRequestId:
          ['rollback', 'other-request'].includes(phase) ? '0'.repeat(32) : client } });
    };
    const admin = adminOperations(request, address, { backups: 'required', restoreArchive: managedRestore(request, 'home') });
    const form = await admin.loadAdminState();
    const submit = () => admin.performAdminAction('restoreBackup', { archive: 'data.zip' }, form.baselineSnapshot);
    const result = await submit();
    const success = ['normal', 'lost'].includes(phase) || gateway.has(phase);
    assert.equal(result.outcome, success ? 'completed' : 'blocked', phase);
    assert.equal(result.messageCode, success ? 'backup.restored' :
      phase === 'refused' ? 'backup.conflict' : 'backup.restore_unconfirmed', phase);
    assert.doesNotMatch(JSON.stringify(result), new RegExp(client + '|private|' + operation));
    await assert.rejects(submit(), /configuration-changed/);
    assert.equal(writes, 1);
    assert.equal(checks, phase === 'refused' ? 0 : gateway.has(phase)
      || ['rollback', 'old-server', 'partial-status'].includes(phase) ? 2 : 1, phase);
  }));
  assert.equal(ids.size, cases.length);
  let contacted = false;
  await assert.rejects(managedRestore(async () => { contacted = true; throw Error('request'); }, '')('data.zip'), /response/);
  assert.equal(contacted, false);
});

test('a successful backup POST needs a new, matching saved manifest and never repeats a write', async () => {
  const saved = { Path: '/private/finished.zip', ServerVersion: '10.11.11', BackupEngineVersion: '0.2.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: false, Subtitles: true, Trickplay: false } };
  for (const phase of ['empty', 'malformed', 'old', 'options', 'missing', 'unreadable', 'changed', 'replaced', 'offline', 'denied', 'saved']) {
    let writes = 0, checks = 0;
    const admin = adminOperations(async (path, init) => {
      if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
      if (path === 'Backup') return Response.json(phase === 'old' ? [saved] : []);
      if (path === 'Backup/Create') {
        writes++;
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init?.body)), saved.Options);
        if (phase === 'empty') return new Response(null, { status: 204 });
        if (phase === 'malformed') return new Response('<html>private path</html>');
        if (phase === 'options') return Response.json({ ...saved, Options: { ...saved.Options, Metadata: true } });
        return Response.json(saved);
      }
      checks++;
      assert.equal(path, 'Backup/Manifest?path=finished.zip');
      assert.equal(init?.cache, 'no-store');
      if (phase === 'offline') throw new TypeError('private address');
      if (phase === 'denied') throw Object.assign(new Error('unauthorized'), { status: 401 });
      if (phase === 'missing') throw Object.assign(new Error('request'), { status: 404 });
      if (phase === 'unreadable') return new Response(null, { status: 204 });
      if (phase === 'changed') return Response.json({ ...saved, Options: { ...saved.Options, Subtitles: false } });
      if (phase === 'replaced') return Response.json({ ...saved, DateCreated: '2026-03-02T10:00:00Z' });
      return Response.json(saved);
    }, address);
    const form = await admin.loadAdminState();
    const create = () => admin.performAdminAction('createBackup', saved.Options, form.baselineSnapshot);
    if (phase === 'denied') await assert.rejects(create(), /unauthorized/);
    else {
      const result = await create();
      assert.equal(result.outcome, phase === 'saved' ? 'completed' : 'blocked', phase);
      assert.equal(result.messageCode, phase === 'saved' ? 'backup.created' : 'backup.unverified');
      if (phase !== 'saved') assert.equal(result.refresh, true);
      assert.doesNotMatch(JSON.stringify(result), /private|finished\.zip/);
    }
    await assert.rejects(create(), /configuration-changed/);
    assert.equal(writes, 1);
    assert.equal(checks, ['empty', 'malformed', 'old', 'options'].includes(phase) ? 0 : 1);
  }
});

test('reopening the overview revokes an in-flight Jellyfin manifest review and configuration save', async () => {
  const archive = 'first.zip';
  const manifest = { Path: archive, ServerVersion: '10.11.11', BackupEngineVersion: '1.0',
    DateCreated: '2026-03-01T10:00:00Z', Options: { Database: true, Metadata: true, Subtitles: false, Trickplay: false } };
  for (const restore of [true, false]) {
    const reading = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let pause = false;
    const admin = adminOperations(async (path, init) => {
      assert.notEqual(init?.method, 'POST');
      if (pause && path === (restore ? 'Backup/Manifest?path=first.zip' : 'System/Configuration')) {
        pause = false;
        reading.resolve();
        await finish.promise;
      }
      if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
      if (path === 'Backup') return Response.json([manifest]);
      assert.equal(path, 'Backup/Manifest?path=first.zip');
      return Response.json(manifest);
    }, address);
    const state = await admin.loadAdminState();
    pause = true;
    const pending = restore ? admin.performAdminAction('restoreBackup', { archive }, state.baselineSnapshot)
      : admin.saveAdminState({ ServerName: 'Changed' }, state.baselineSnapshot);
    await Promise.race([reading.promise, pending.then(() => assert.fail('Unexpected write'))]);
    const next = await admin.loadAdminState();
    finish.resolve();
    await assert.rejects(pending, /configuration-changed/);
    assert.notEqual(next.baselineSnapshot.revision, state.baselineSnapshot.revision);
  }
});

test('overview checks a declared root and edits only its rules without requesting storage credentials', async () => {
  const config = { ServerName: 'Home', CertificatePassword: 'private-password', PluginRepositories: [{ Url: 'private-url' }] };
  const mount = { path: '/films', instanceId: id, available: true, caseSensitive: false, writes: ['create', 'replace'],
    streamDelivery: [] as { pathPrefix: string; mode: string }[], config: { password: 'private-storage' } };
  const storage = { revision: 'first', streamProxy: { selected: 'disabled', profiles: [] }, mounts: [mount, { ...mount, path: '/offline', available: false }] };
  const calls: string[] = [];
  const request = async (path: string, init?: { method?: string; body?: unknown }) => {
    if (path === 'System/Configuration') return Response.json(config);
    if (path === 'Storage/Status') return Response.json({ instances: [{ available: true, error: 'private-error' }], delivery: storage });
    calls.push(path);
    if (path === 'Storage/Status?checkMount=%2Ffilms&revision=first')
      return Response.json({ path: '/films', revision: 'first', result: 'permission-denied', error: 'private-detail' });
    assert.equal(path, 'Storage/Configuration');
    assert.equal(init?.method, 'PATCH');
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body, { revision: 'first', mounts: [{ path: '/films', streamDelivery: [{ pathPrefix: '/live', mode: 'server' }] }] });
    if (body.revision !== storage.revision) throw Object.assign(Error('request'), { status: 409 });
    storage.revision = 'second';
    mount.streamDelivery = body.mounts[0]!.streamDelivery;
    return Response.json(storage);
  };
  const session = adminOperations(request, address, { extension: storageAdmin(request), backups: 'none' });
  const view = await session.loadAdminState();
  assert.ok(validateUiSchema(view.schema).valid);
  assert.match(String(view.values['mountStatus.0']), /Create files, Replace files/);
  assert.match(String(view.values['mountStatus.1']), /unavailable/);
  assert.doesNotMatch(JSON.stringify(view), /private-/);
  const check = (index: number) => session.performAdminAction('checkMount.' + index, {}, view.baselineSnapshot);
  await assert.rejects(check(1), /forbidden/);
  await assert.rejects(check(2), /forbidden/);
  const save = (...paths: string[]) => session.saveAdminState({
    'streamDelivery./films': paths.map(path => ({ path, value: 'server' })),
  }, view.baselineSnapshot);
  await assert.rejects(save('/Live', '/live/'), /invalid-path-rule/);
  await assert.rejects(save('/bad\0path'), /invalid-path-rule/);
  assert.deepEqual(calls, []);
  assert.deepEqual(await check(0), { outcome: 'blocked', message: '/films · Access denied.', refresh: false });
  mount.config.password = 'private-rotated';
  const next = await save('/live');
  assert.doesNotMatch(JSON.stringify(next), /private-/);
  assert.equal(mount.config.password, 'private-rotated');
  assert.deepEqual(next.values['streamDelivery./films'], [{ path: '/live', value: 'server' }]);
  await assert.rejects(save('/live'), /configuration-changed/);
});

test('storage exposes only approved proxy addresses and verifies the checked and saved profile', async () => {
  const profile = { id: 'EDGE', url: 'https://proxy.example/edge/', separateKey: true, signingSecret: 'private-test' };
  const storage = { revision: 'one', mounts: [], streamProxy: { selected: 'disabled', profiles: [profile] } };
  const calls: string[] = [];
  let result = 'verified', match = true;
  const request = async (path: string, init?: { method?: string; body?: unknown }) => {
    if (path === 'System/Configuration') return Response.json({ ServerName: 'Home' });
    if (path === 'Storage/Status') return Response.json({ instances: [], delivery: storage });
    calls.push(path);
    if (path === 'Storage/Status?checkProxy=EDGE&revision=one')
      return Response.json({ revision: 'one', id: match ? 'EDGE' : 'other', result, extra: 'private-detail' });
    assert.equal(path, 'Storage/Configuration');
    assert.equal(init?.method, 'PATCH');
    assert.deepEqual(JSON.parse(String(init.body)), { revision: 'one', streamProxy: 'EDGE', mounts: [] });
    if (match) storage.streamProxy.selected = 'EDGE';
    return Response.json({ ...storage, revision: 'two' });
  };
  const session = adminOperations(request, address, { extension: storageAdmin(request), backups: 'none' });
  const view = await session.loadAdminState();
  assert.ok(validateUiSchema(view.schema).valid);
  assert.doesNotMatch(JSON.stringify(view), /private-/);
  assert.equal(view.values['proxyProfile.EDGE'], 'Separate encryption key set');
  const check = (id: string) => session.performAdminAction('checkProxy.' + id, {}, view.baselineSnapshot);
  const save = (streamProxy: unknown) => session.saveAdminState({ streamProxy }, view.baselineSnapshot);
  await assert.rejects(check('unknown'), /forbidden/);
  for (const value of ['unknown', { id: 'EDGE' }, 'https://unlisted.example', null]) await assert.rejects(save(value), /forbidden/);
  assert.deepEqual(calls, []);
  assert.equal((await check('EDGE')).outcome, 'completed');
  for (result of ['rejected', 'invalid-response', 'timeout', 'unavailable']) {
    const outcome = await check('EDGE');
    assert.equal(outcome.outcome, 'blocked');
    assert.doesNotMatch(outcome.message, /private-/);
  }
  match = false;
  await assert.rejects(check('EDGE'), /configuration-changed/);
  await assert.rejects(save('EDGE'), /configuration-changed/);
  match = true;
  assert.equal((await save('EDGE')).values.streamProxy, 'EDGE');
  profile.url = 'https://proxy.example/?token=private-test';
  await assert.rejects(session.loadAdminState(), /response/);
  profile.url = 'https://proxy.example/';
  storage.streamProxy.profiles.push(profile);
  await assert.rejects(session.loadAdminState(), /response/);
});

for (const emby of [false, true]) test('certificate selection checks a server file at commit time over ' +
  (emby ? 'POST directory contents' : 'typed path validation'), async () => {
  const file = '/keys/café & film.pfx', directory = '/keys';
  const config: Record<string, unknown> = { InternalHttpPort: 8096, CertificatePassword: 'server-only' };
  const updates: unknown[] = [];
  let present = true;
  async function request(path: string, init?: RequestInit) {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: directory, Name: 'Keys' }]);
    if (path.startsWith('Environment/DirectoryContents')) {
      if (emby) assert.deepEqual(JSON.parse(String(init?.body)), { path: directory, includeFiles: true, includeDirectories: true });
      else assert.deepEqual(Object.fromEntries(new URL(path, address).searchParams), {
        path: directory, includeFiles: 'true', includeDirectories: 'true',
      });
      return Response.json([{ Type: present ? 'File' : 'Directory', Path: file, Name: 'Certificate' }]);
    }
    if (path === 'Environment/ValidatePath') {
      assert.ok(!emby);
      assert.deepEqual(JSON.parse(String(init?.body)), { IsFile: true, Path: file, ValidateWritable: false });
      return new Response(null, { status: present ? 204 : 404 });
    }
    assert.equal(path, emby ? 'System/Configuration' : 'System/Configuration/network');
    if (init?.method === 'POST') {
      const body = JSON.parse(String(init.body));
      updates.push(body);
      Object.assign(config, body);
    }
    return Response.json(config);
  }
  const session = emby ? embyAdmin(request, id, 'server', 'en-US', address + '/emby/') : adminOperations(request, address);
  const view = await session.loadAdminState('network');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(view.schema.sections[0]!.fields.find(field => field.id === 'CertificatePath')?.kind, 'file-picker');
  assert.doesNotMatch(JSON.stringify(view), /server-only/);
  const browse = (parent?: string) => session.browseAdminDirectory(view.baselineSnapshot, 'CertificatePath', parent);
  const save = (CertificatePath: string) => session.saveAdminState({ CertificatePath }, view.baselineSnapshot);
  await assert.rejects(browse(directory), /forbidden/);
  await assert.rejects(save(file), /forbidden/);
  assert.deepEqual(await browse(), [{ value: directory, label: 'Keys' }]);
  await assert.rejects(save(directory), /forbidden/);
  assert.deepEqual(await browse(directory), [{ kind: 'file', value: file, label: 'Certificate' }]);
  await assert.rejects(browse(file), /forbidden/);
  present = false;
  await assert.rejects(save(file), /file-unavailable/);
  assert.deepEqual(updates, []);
  present = true;
  await browse(directory);
  const saved = await save(file);
  assert.equal(config.CertificatePath, file);
  assert.equal(saved.values.CertificatePath, file);
  assert.equal(config.CertificatePassword, 'server-only');
  assert.doesNotMatch(JSON.stringify(saved), /server-only/);
  await assert.rejects(save(file), /configuration-changed/);
  await session.saveAdminState({ CertificatePath: '' }, saved.baselineSnapshot);
  assert.equal(config.CertificatePath, emby ? null : '');
  assert.equal(updates.length, 2);
});

test('network rows preserve ordered subnets, interface names, published hosts and independent concurrent edits', async () => {
  const config = {
    InternalHttpPort: 0, InternalHttpsPort: 8920, PublicHttpPort: 80, PublicHttpsPort: 443, CertificatePassword: 'server-only',
    LocalNetworkSubnets: ['192.0.2.0/24', '!192.0.2.3'], LocalNetworkAddresses: ['Ethernet 2'], KnownProxies: ['proxy.local'],
    RemoteIPFilter: [] as string[], VirtualInterfaceNames: ['veth*'], PublishedServerUriBySubnet: ['https://legacy.example/base'],
    FutureOption: { flag: true },
  };
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'System/Configuration/network');
    if (init?.method === 'POST') {
      writes++;
      Object.assign(config, JSON.parse(String(init.body)));
    }
    return Response.json(config);
  }, address, { allowPublishedEquals: true });
  const view = await session.loadAdminState('network', undefined, 'de-DE');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.doesNotMatch(JSON.stringify(view), /server-only/);
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.filter(field => field.kind === 'record-list').length, 6);
  assert.equal(fields.find(field => field.id === 'RemoteIPFilter')?.columns?.[0]?.label, 'IP-Adresse oder Subnetz');
  assert.deepEqual(view.values.PublishedServerUriBySubnet, [{ scope: 'all', address: 'https://legacy.example/base' }]);
  const rows = (...entries: string[]) => entries.map(entry => ({ entry }));
  assert.deepEqual(view.values.LocalNetworkSubnets, rows(...config.LocalNetworkSubnets));
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, view.baselineSnapshot);
  for (const changes of [
    { LocalNetworkSubnets: rows('10.0.0.1/33') }, { LocalNetworkSubnets: rows('!::1/129') },
    { LocalNetworkSubnets: rows('192.0.2.0/24\n0.0.0.0/0') }, { RemoteIPFilter: rows('999.0.0.1') },
    { RemoteIPFilter: rows('!192.0.2.1') }, { RemoteIPFilter: rows('::ffff:192.0.2.1/64') },
    { LocalNetworkAddresses: rows('bad/24') }, { KnownProxies: rows('https://proxy.local') }, { KnownProxies: rows('x:99999') },
    { RemoteIPFilter: [{ entry: '127.0.0.1', other: 'extra' }] }, { VirtualInterfaceNames: rows('*') },
    { PublicHttpsPort: 65536 }, { InternalHttpPort: -1 }, { InternalHttpsPort: 1.5 }, { PublicHttpPort: '80' }, { PublicHttpPort: 80.000000001 },
    ...[
      [{ scope: 'all', address: 'a' }, { scope: 'internal', address: 'b' }],
      [{ scope: 'external', address: 'a' }, { scope: 'EXTERNAL', address: 'b' }],
      [{ scope: '10.0.0.0/33', address: 'b' }], [{ scope: 'internal', address: 'https://user:pw@server.example' }],
      [{ scope: 'all', address: 'file:///local' }], [{ scope: 'all', address: 'https:///bad' }],
      [{ scope: 'all=x', address: 'server.example' }], [{ scope: 'all', address: '' }],
    ].map(PublishedServerUriBySubnet => ({ PublishedServerUriBySubnet })),
  ]) await assert.rejects(save(changes), /invalid-setting/);
  assert.equal(writes, 0);
  config.FutureOption.flag = false;
  config.CertificatePassword = 'new-server-only';
  const changed = await save({
    PublicHttpsPort: 65535, LocalNetworkSubnets: rows(' !192.0.2.3 ', '192.0.2.0/24', 'fd00::/8'),
    KnownProxies: rows('proxy.example:8443', '[2001:db8::1]', '192.0.2.17/32'), RemoteIPFilter: rows('::ffff:192.0.2.1/120'),
    VirtualInterfaceNames: rows('veth*', 'net dev'), LocalNetworkAddresses: rows('Réseau 2', 'fe80::1%eth0'),
    PublishedServerUriBySubnet: [{ scope: 'Ethernet 2', address: 'https://proxy.example/a?b=c' },
      { scope: 'external', address: '[2001:db8::2]:8920' }, { scope: '192.0.2.0/24', address: '192.0.2.1' }],
  });
  assert.deepEqual(config.PublishedServerUriBySubnet, ['Ethernet 2=https://proxy.example/a?b=c', 'external=[2001:db8::2]:8920', '192.0.2.0/24=192.0.2.1']);
  assert.deepEqual(config.LocalNetworkSubnets, ['!192.0.2.3', '192.0.2.0/24', 'fd00::/8']);
  assert.deepEqual(config.LocalNetworkAddresses, ['Réseau 2', 'fe80::1%eth0']);
  assert.deepEqual(config.KnownProxies, ['proxy.example:8443', '[2001:db8::1]', '192.0.2.17/32']);
  assert.deepEqual(config.RemoteIPFilter, ['::ffff:192.0.2.1/120']);
  assert.equal(config.PublicHttpsPort, 65535);
  assert.equal(config.FutureOption.flag, false);
  assert.equal(config.CertificatePassword, 'new-server-only');
  assert.doesNotMatch(JSON.stringify(changed), /server-only/);
  config.LocalNetworkAddresses = ['other'];
  await assert.rejects(session.saveAdminState({ LocalNetworkAddresses: [] }, changed.baselineSnapshot), /configuration-changed/);
  await session.saveAdminState({ KnownProxies: [], PublishedServerUriBySubnet: [] }, changed.baselineSnapshot);
  assert.deepEqual(config.KnownProxies, []);
  assert.deepEqual(config.PublishedServerUriBySubnet, []);
  assert.equal(writes, 2);
});

test('published URL parsing keeps older data intact and refuses a new separator on servers that split every equals sign', async () => {
  const config = { PublishedServerUriBySubnet: ['internal=https://server.example/a?b=c'], EnableHttps: false };
  const session = adminOperations(async (path, init) => {
    if (init?.method === 'POST') Object.assign(config, JSON.parse(String(init.body)));
    return Response.json(config);
  }, address);
  const view = await session.loadAdminState('network');
  assert.deepEqual(view.values.PublishedServerUriBySubnet, [{ scope: 'internal', address: 'https://server.example/a?b=c' }]);
  await assert.rejects(session.saveAdminState({ PublishedServerUriBySubnet: [{ scope: 'all', address: 'https://new.example/?a=b' }] },
    view.baselineSnapshot), /invalid-setting/);
  await session.saveAdminState({ EnableHttps: true }, view.baselineSnapshot);
  assert.equal(config.PublishedServerUriBySubnet[0], 'internal=https://server.example/a?b=c');
  const other = await session.loadAdminState('server');
  assert.equal(other.schema.sections[0]?.fields[0]?.kind, 'rule-io');
});

test('Emby projects network settings from the full server document without disclosing or overwriting other settings', async () => {
  const stored = { ServerName: 'Private server', HttpServerPortNumber: 8096, HttpsPortNumber: 8920, PublicPort: 80, PublicHttpsPort: 443,
    EnableHttps: true, RequireHttps: false, IsBehindProxy: true, RemoteIPFilter: ['192.0.2.1'], CertificatePassword: 'stored-password',
    SimultaneousStreamLimit: '2', Other: { Private: true } };
  let writes = 0;
  const session = embyAdmin(async (path, init) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    assert.equal(path, 'System/Configuration');
    if (init?.method === 'POST') {
      writes++;
      Object.assign(stored, JSON.parse(String(init.body)));
    }
    return Response.json(stored);
  }, id, 'server', 'en-US', address + '/emby/');
  const general = await session.loadAdminState('server');
  assert.equal(general.values.HttpServerPortNumber, undefined);
  await assert.rejects(session.saveAdminState({ HttpServerPortNumber: 8080 }, general.baselineSnapshot), /forbidden/);
  const view = await session.loadAdminState('network');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.doesNotMatch(JSON.stringify(view), /Private|stored-password/);
  assert.equal(view.values.InternalHttpPort, 8096);
  assert.equal(view.values.PublicHttpPort, 80);
  assert.equal(view.values.HttpsMode, 'proxy');
  assert.equal(view.values.SimultaneousStreamLimit, 2);
  assert.deepEqual(view.values.RemoteIPFilter, [{ entry: '192.0.2.1' }]);
  await assert.rejects(session.saveAdminState({ ServerName: 'other' }, view.baselineSnapshot), /forbidden/);
  await assert.rejects(session.saveAdminState({ InternalHttpPort: 0 }, view.baselineSnapshot), /invalid-setting/);
  await assert.rejects(session.saveAdminState({ HttpsMode: 'other' }, view.baselineSnapshot), /invalid-setting/);
  stored.ServerName = 'Concurrent change';
  stored.Other.Private = false;
  stored.HttpServerPortNumber++;
  await assert.rejects(session.saveAdminState({ InternalHttpPort: 8080 }, view.baselineSnapshot), /configuration-changed/);
  let latest = await session.saveAdminState({ PublicHttpPort: 8080, SimultaneousStreamLimit: 3, RemoteIPFilter: [] }, view.baselineSnapshot);
  assert.equal(stored.PublicPort, 8080);
  assert.equal(stored.HttpServerPortNumber, 8097);
  assert.equal(stored.SimultaneousStreamLimit, '3');
  assert.deepEqual(stored.RemoteIPFilter, []);
  assert.equal(stored.CertificatePassword, 'stored-password');
  for (const [mode, enabled, required, proxy] of [['required', true, true, false], ['disabled', false, false, false],
    ['enabled', true, false, false], ['proxy', true, false, true]] as const) {
    latest = await session.saveAdminState({ HttpsMode: mode }, latest.baselineSnapshot);
    assert.equal(latest.values.HttpsMode, mode);
    assert.deepEqual([stored.EnableHttps, stored.RequireHttps, stored.IsBehindProxy], [enabled, required, proxy]);
  }
  await session.saveAdminState({ 'clearSecret:CertificatePassword': true }, latest.baselineSnapshot);
  assert.equal(stored.CertificatePassword, null);
  assert.equal(stored.ServerName, 'Concurrent change');
  assert.equal(stored.Other.Private, false);
  for (const omitted of ['InternalHttpPort', 'HttpsMode', 'WanDdns', 'CertificatePath', 'LocalNetworkSubnets']) assert.ok(!Object.hasOwn(stored, omitted));
  assert.equal(writes, 6);
});

test('network passwords and plugin API keys stay write-only and reject conflicting or stale changes', async () => {
  for (const [page, key, path] of [['network', 'CertificatePassword', 'System/Configuration/network'],
    ['plugin:' + id, 'ApiKey', 'Plugins/' + id + '/Configuration']] as const) {
    const config: Record<string, string> = { [key]: 'private-initial', Name: 'Home' };
    const session = adminOperations(async (route, init) => {
      if (route === 'web/ConfigurationPages') return Response.json([]);
      assert.equal(route, path);
      if (init?.method === 'POST') Object.assign(config, JSON.parse(String(init.body)));
      return Response.json(config);
    }, address);
    const clear = 'clearSecret:' + key;
    const view = await session.loadAdminState(page);
    assert.ok(validateUiSchema(view.schema).valid);
    assert.doesNotMatch(JSON.stringify(view), /private-/);
    assert.equal(view.values[key], '');
    assert.equal(view.values[clear], false);
    const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, view.baselineSnapshot);
    await assert.rejects(save({ [key]: '' }), /invalid-setting/);
    await assert.rejects(save({ [key]: 'other', [clear]: true }), /invalid-setting/);
    assert.equal(config[key], 'private-initial');
    config[key] = 'private-rotated';
    await assert.rejects(save({ [clear]: true }), /configuration-changed/);
    const renamed = await save({ Name: 'Family' });
    assert.equal(config[key], 'private-rotated');
    await assert.rejects(save({ [key]: 'private-old' }), /configuration-changed/);
    const changed = await session.saveAdminState({ [key]: 'private-new' }, renamed.baselineSnapshot);
    assert.doesNotMatch(JSON.stringify(changed), /private-/);
    assert.equal(config[key], 'private-new');
    const cleared = await session.saveAdminState({ [clear]: true }, changed.baselineSnapshot);
    assert.deepEqual(config, { [key]: '', Name: 'Family' });
    assert.equal(Object.hasOwn(cleared.values, clear), false);
  }
});

test('server provider defaults check live choices per media type without rewriting library policies or sibling rules', async () => {
  for (const conditional of [true, false]) {
    let writes = 0, missing = false, templates = 0;
    const tag = '"' + '9'.repeat(64) + '"';
    const defaults = (ItemType: string) => ({ ItemType, MetadataFetcherOrder: ['Offline', 'One'],
      DisabledMetadataFetchers: ['Two', 'Offline'], LocalMetadataReaderOrder: ['Reader'], DisabledMetadataSavers: [],
      DisabledImageFetchers: [] as string[], ImageFetcherOrder: [] as string[], Secret: 'private-' + ItemType });
    let config = { ServerName: 'Home', MetadataOptions: [defaults('Movie'), defaults('Series')] };
    const request = async (path: string, init?: RequestInit) => {
      if (path === 'System/Configuration/MetadataOptions/Default') {
        templates++;
        return Response.json({ DisabledMetadataSavers: [], LocalMetadataReaderOrder: [], DisabledMetadataFetchers: [],
          MetadataFetcherOrder: [], DisabledImageFetchers: [], ImageFetcherOrder: [], Secret: 'private-template' });
      }
      if (path === 'Libraries/AvailableOptions?LibraryContentType=books&IsNewLibrary=false') return Response.json({ TypeOptions: [] });
      if (path === 'Libraries/AvailableOptions?LibraryContentType=movies&IsNewLibrary=false') return Response.json({
        TypeOptions: [{ Type: 'Movie', MetadataFetchers: [{ Name: 'One' }, ...missing ? [] : [{ Name: 'Two' }]],
          ImageFetchers: [{ Name: 'Covers' }] }], MetadataReaders: [{ Name: 'Reader' }, { Name: 'Other' }],
        MetadataSavers: [{ Name: 'Nfo' }],
      });
      assert.equal(path, 'System/Configuration');
      if (init?.method !== 'POST') return Response.json(config, { headers: { ETag: tag } });
      assert.equal(new Headers(init.headers).get('if-match'), conditional ? tag : null);
      config = JSON.parse(String(init.body));
      writes++;
      return new Response(null, { status: 204 });
    };
    const editor = adminOperations(request, address, conditional ? { reviewConfiguration: configurationEditor(request) } : {});
    const start = await editor.loadAdminState('server');
    assert.ok(!start.editableFields!.includes('MetadataOptions'));
    assert.doesNotMatch(JSON.stringify(start), /private-/);
    await assert.rejects(editor.saveAdminState({ MetadataOptions: '[]' }, start.baselineSnapshot), /forbidden/);
    const page = start.pages!.find(page => page.value === 'provider-defaults')!.value;
    const index = await editor.loadAdminState(page);
    assert.ok(validateUiSchema(index.schema).valid);
    const rows = [{ row: 't.0', type: 'Movie' }, { row: 't.1', type: 'Series' }];
    assert.deepEqual(index.values.types, rows);
    for (const item of [{ row: '', type: 'Series' }, { row: '', type: 'Unspecified' }, { row: 't.9', type: 'Book' }]) {
      await assert.rejects(editor.saveAdminState({ types: [...rows, item] }, index.baselineSnapshot), /invalid-setting/);
    }
    const detail = await editor.loadAdminState(index.pages![0]!.value);
    assert.ok(validateUiSchema(detail.schema).valid);
    assert.doesNotMatch(JSON.stringify(detail), /private-/);
    assert.deepEqual(detail.values.DisabledMetadataFetchers, ['Two', 'Offline']);
    const priority = detail.schema.sections[0]!.fields.find(field => field.id === 'MetadataFetcherOrder');
    assert.equal(priority?.columns?.[0]?.options?.find(item => item.value === 'Offline')?.label, 'Offline (unavailable)');
    const save = (changes: Record<string, unknown>) => editor.saveAdminState(changes, detail.baselineSnapshot);
    await assert.rejects(save({ DisabledImageFetchers: ['One'] }), /invalid-setting/);
    await assert.rejects(save({ MetadataFetcherOrder: [{ name: 'Two' }, { name: 'Two' }] }), /invalid-setting/);
    await assert.rejects(save({ LocalMetadataReaderOrder: [{ name: 'Injected' }] }), /invalid-setting/);
    await assert.rejects(save({ ItemType: 'Series' }), /forbidden/);
    config.MetadataOptions[0]!.DisabledMetadataFetchers = [];
    await assert.rejects(save({ DisabledMetadataFetchers: ['Offline'] }), /configuration-changed/);
    config.MetadataOptions[0]!.DisabledMetadataFetchers = ['Two', 'Offline'];
    missing = true;
    await assert.rejects(save({ DisabledMetadataFetchers: ['Offline'] }), /configuration-changed/);
    missing = false;
    assert.equal(writes, 0);
    config.ServerName = 'Outside change';
    config.MetadataOptions[1]!.MetadataFetcherOrder = ['Other'];
    config.MetadataOptions[0]!.ImageFetcherOrder = ['Covers'];
    const updated = await save({ DisabledMetadataFetchers: ['Offline'], MetadataFetcherOrder: [{ name: 'Two' }, { name: 'Offline' }],
      DisabledMetadataSavers: ['Nfo'], LocalMetadataReaderOrder: [{ name: 'Other' }, { name: 'Reader' }] });
    assert.deepEqual(updated.values.DisabledMetadataFetchers, ['Offline']);
    assert.deepEqual(config.MetadataOptions[0], { ...defaults('Movie'), DisabledMetadataFetchers: ['Offline'],
      MetadataFetcherOrder: ['Two', 'Offline'], ImageFetcherOrder: ['Covers'], DisabledMetadataSavers: ['Nfo'],
      LocalMetadataReaderOrder: ['Other', 'Reader'] });
    assert.deepEqual(config.MetadataOptions[1], { ...defaults('Series'), MetadataFetcherOrder: ['Other'] });
    assert.equal(config.ServerName, 'Outside change');
    await assert.rejects(save({ DisabledMetadataSavers: [] }), /configuration-changed/);
    const again = await editor.loadAdminState(page);
    const added = await editor.saveAdminState({ types: [rows[1], { row: '', type: 'Book' }, rows[0]] }, again.baselineSnapshot);
    assert.equal(templates, 1);
    assert.equal(added.pages![1]!.value, page + ':Book');
    assert.deepEqual({ ...config.MetadataOptions[1] }, { ItemType: 'Book', DisabledMetadataSavers: [], LocalMetadataReaderOrder: [],
      DisabledMetadataFetchers: [], MetadataFetcherOrder: [], DisabledImageFetchers: [], ImageFetcherOrder: [], Secret: 'private-template' });
    assert.equal(config.MetadataOptions[2]!.Secret, 'private-Movie');
    config.MetadataOptions[1]!.ImageFetcherOrder = ['Concurrent'];
    await assert.rejects(editor.saveAdminState({ types: [] }, added.baselineSnapshot), /configuration-changed/);
    assert.equal(writes, 2);
    const newest = await editor.loadAdminState(page);
    const exchanged = await editor.saveAdminState({ types: [
      { row: 't.0', type: 'Movie' }, { row: 't.1', type: 'Episode' }, { row: 't.2', type: 'Series' }, { row: '', type: 'Book' },
    ] }, newest.baselineSnapshot);
    assert.equal(templates, 2);
    assert.deepEqual(config.MetadataOptions.map(item => item.Secret), ['private-Movie', 'private-template', 'private-Series', 'private-template']);
    assert.deepEqual(config.MetadataOptions[1]!.ImageFetcherOrder, []);
    assert.deepEqual(config.MetadataOptions[3]!.ImageFetcherOrder, ['Concurrent']);
    assert.doesNotMatch(JSON.stringify(exchanged), /private-/);
    const book = await editor.loadAdminState(page + ':Book');
    assert.ok(!book.editableFields!.includes('MetadataFetcherOrder'));
    assert.deepEqual(book.values.ImageFetcherOrder, [{ name: 'Concurrent' }]);
    await assert.rejects(editor.saveAdminState({ MetadataFetcherOrder: [{ name: 'Unsupported' }] }, book.baselineSnapshot), /forbidden/);
    config.MetadataOptions[0]!.ItemType = 'movie';
    config.MetadataOptions[0]!.DisabledMetadataFetchers = ['two', 'TWO', 'offline'];
    const movie = await editor.loadAdminState(page + ':Movie');
    assert.deepEqual(movie.values.DisabledMetadataFetchers, ['Two', 'offline']);
    assert.deepEqual(movie.values.MetadataFetcherOrder, [{ name: 'Two' }, { name: 'offline' }]);
    assert.equal(writes, 3);
  }
});

test('global settings resolve server locales and recheck both limits of the resume window during a merge', async () => {
  let french = true, writes = 0;
  const config = { ServerName: 'Cinema', UICulture: 'custom-locale', PreferredMetadataLanguage: 'en', MetadataCountryCode: 'US',
    PreviousVersionStr: '10.10.7', MinResumePct: 5, MaxResumePct: 90, MinResumeDurationSeconds: 100,
    MinAudiobookResume: 1, MaxAudiobookResume: 5, ActivityLogRetentionDays: 30, ParallelImageEncodingLimit: 2,
    LibraryScanFanoutConcurrency: 0 };
  const session = adminOperations(async (path, init) => {
    if (path === 'Localization/Options') return Response.json([{ Value: 'fr-FR', Name: 'French' }]);
    if (path === 'Localization/Cultures') return Response.json([
      { TwoLetterISOLanguageName: 'en', DisplayName: 'English' },
      ...french ? [{ TwoLetterISOLanguageName: 'fr', DisplayName: 'French' }] : [],
    ]);
    if (path === 'Localization/Countries') return Response.json([{ TwoLetterISORegionName: 'CA', DisplayName: 'Canada' }]);
    assert.equal(path, 'System/Configuration');
    if (init?.method === 'POST') {
      Object.assign(config, JSON.parse(String(init.body)));
      writes++;
    }
    return Response.json(config);
  }, address);
  const first = await session.loadAdminState('server');
  assert.ok(validateUiSchema(first.schema).valid);
  const fields = first.schema.sections[0]!.fields;
  assert.equal(fields.find(field => field.id === 'CachePath')?.kind, 'directory-picker');
  assert.equal(fields.find(field => field.id === 'MetadataPath')?.kind, 'directory-picker');
  assert.deepEqual(fields.find(field => field.id === 'UICulture')?.options?.map(option => option.value), ['fr-FR', 'custom-locale']);
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, first.baselineSnapshot);
  await assert.rejects(save({ PreviousVersionStr: '1' }), /forbidden/);
  for (const change of [
    { MinResumePct: 91 }, { MinResumePct: 5, MaxResumePct: 4 }, { MaxResumePct: 101 }, { MinResumeDurationSeconds: 1.5 },
    { MinAudiobookResume: 101 }, { MaxAudiobookResume: 0 }, { ParallelImageEncodingLimit: -1 }, { ActivityLogRetentionDays: -1 },
    { LibraryScanFanoutConcurrency: 2147483648 }, { MetadataCountryCode: 'ZZ' }, { PreferredMetadataLanguage: 'de' },
  ]) await assert.rejects(save(change), /invalid-setting/);
  config.MaxResumePct = 85;
  await assert.rejects(save({ MinResumePct: 15 }), /configuration-changed/);
  french = false;
  await assert.rejects(save({ PreferredMetadataLanguage: 'fr' }), /invalid-setting/);
  assert.equal(writes, 0);
  french = true;
  const saved = await save({ MinAudiobookResume: 7, MaxAudiobookResume: 3, ActivityLogRetentionDays: 0,
    PreferredMetadataLanguage: 'fr', UICulture: 'fr-FR', MetadataCountryCode: 'CA', MinResumeDurationSeconds: 0 });
  assert.equal(saved.values.MaxResumePct, 85);
  assert.equal(saved.values.ActivityLogRetentionDays, 0);
  assert.equal(config.MinAudiobookResume, 7);
  assert.equal(config.MaxAudiobookResume, 3);
  assert.equal(config.MetadataCountryCode, 'CA');
  assert.equal(config.PreferredMetadataLanguage, 'fr');
  assert.equal(config.UICulture, 'fr-FR');
  assert.equal(config.PreviousVersionStr, '10.10.7');
  assert.ok(!Object.hasOwn(config, 'CachePath'));
  assert.equal(writes, 1);
});

test('ordered server rules preserve unknown row data privately and bind changes to a reviewed list', async () => {
  let config = { ServerName: 'Current', SortRemoveWords: ['the', 'a'], SortReplaceCharacters: ['.'], SortRemoveCharacters: ['-'],
    CodecsUsed: ['hevc'], CorsHosts: ['*'], CastReceiverApplications: [{ Name: 'Kitchen', Id: 'aa', AppToken: 'private-cast' }],
    ContentTypes: [{ Name: '/media/books', Value: 'books' }],
    PathSubstitutions: [{ From: '/mnt', To: 'M:\\', Service: 'private-1' }, { From: '/mnt/tv', To: 'T:\\', Service: 'private-2' }] };
  let writes = 0;
  const editor = adminOperations(async (path, init) => {
    assert.equal(path, 'System/Configuration');
    if (init?.method !== 'POST') return Response.json(config);
    config = JSON.parse(String(init.body));
    writes++;
    return new Response(null, { status: 204 });
  }, address);
  const start = await editor.loadAdminState('server');
  assert.ok(validateUiSchema(start.schema).valid);
  assert.doesNotMatch(JSON.stringify(start), /private-/);
  for (const key of Object.keys(config).slice(1)) {
    const field = start.schema.sections[0]!.fields.find(field => field.id === key);
    assert.equal(field?.kind, 'record-list', key);
    assert.equal(field?.labelKey, 'server:setting_' + key);
  }
  const save = (fields: Record<string, unknown>) => editor.saveAdminState(fields, start.baselineSnapshot);
  const first = { row: 'row.0', From: '/mnt', To: 'M:\\' };
  const second = { row: 'row.1', From: '/mnt/tv', To: 'T:\\' };
  assert.deepEqual(start.values.PathSubstitutions, [first, second]);
  for (const paths of [[first, first], [{ ...second, row: 'row.8' }], [{ ...first, From: ' ' }], [{ ...first, Other: 'no' }]]) {
    await assert.rejects(save({ PathSubstitutions: paths }), /invalid-setting/);
  }
  for (const list of [['*', 'https://client.test'], ['https://a', 'https://a:443/'], ['https://name@a'],
    ['https://site.test/ui'], ['https://site.test?key'], ['https://site.test#fragment'], ['https://site.test\n'], ['file:///tmp']]) {
    await assert.rejects(save({ CorsHosts: list.map(entry => ({ entry })) }), /invalid-setting/);
  }
  config.PathSubstitutions[1]!.Service = 'private-other';
  await assert.rejects(save({ PathSubstitutions: [first] }), /configuration-changed/);
  assert.equal(writes, 0);
  config.PathSubstitutions[1]!.Service = 'private-2';
  config.ServerName = 'Updated elsewhere';
  const after = await save({ PathSubstitutions: [{ ...second, To: 'U:\\' }, first, { row: '', From: '/home', To: '\\\\nas\\media' }],
    ContentTypes: [], SortRemoveWords: [{ entry: 'an' }, { entry: 'a' }], CodecsUsed: [{ entry: 'av1' }],
    CorsHosts: [{ entry: 'HTTPS://Bücher.example:443/' }, { entry: 'tauri://localhost' }, { entry: 'http://[::1]:9090' }],
    CastReceiverApplications: [{ row: 'row.0', Name: 'Hall', Id: 'bb' }] });
  assert.equal(config.ServerName, 'Updated elsewhere');
  assert.deepEqual(config.PathSubstitutions, [{ From: '/mnt/tv', To: 'U:\\', Service: 'private-2' },
    { From: '/mnt', To: 'M:\\', Service: 'private-1' }, { From: '/home', To: '\\\\nas\\media' }]);
  assert.deepEqual(config.CastReceiverApplications, [{ Name: 'Hall', Id: 'bb', AppToken: 'private-cast' }]);
  assert.deepEqual(config.SortRemoveWords, ['an', 'a']);
  assert.deepEqual(config.ContentTypes, []);
  assert.deepEqual(config.CodecsUsed, ['av1']);
  assert.deepEqual(config.CorsHosts, ['https://xn--bcher-kva.example', 'tauri://localhost', 'http://[::1]:9090']);
  assert.equal(writes, 1);
  assert.doesNotMatch(JSON.stringify(after), /private-/);
  await assert.rejects(save({ ContentTypes: [] }), /configuration-changed/);
});

test('native configuration retains Int64 thresholds across unrelated edits and distinguishes adjacent revisions', async () => {
  for (const conditional of [true, false]) {
    let value = '9223372036854775807', name = 'Original', writes = 0;
    const tag = '"' + 'd'.repeat(64) + '"';
    const request = async (path: string, init?: RequestInit) => {
      assert.equal(path, 'System/Configuration');
      if (init?.method === 'POST') {
        assert.equal(new Headers(init.headers).get('if-match'), conditional ? tag : null);
        const body = String(init.body);
        const literal = /^\{"SlowResponseThresholdMs":(-?\d+),/.exec(body);
        assert.ok(literal);
        value = literal[1]!;
        name = JSON.parse(body).ServerName;
        writes++;
        return new Response(null, { status: 204 });
      }
      const other = JSON.stringify({ ServerName: name, Message: '"SlowResponseThresholdMs":1',
        Nested: { SlowResponseThresholdMs: 99 } });
      return new Response(other.slice(0, -1) + ',"SlowResponseThresholdMs":' + value + '}', { headers: { ETag: tag } });
    };
    const admin = adminOperations(request, address, conditional ? { reviewConfiguration: configurationEditor(request) } : {});
    const start = await admin.loadAdminState('server');
    assert.equal(start.values.SlowResponseThresholdMs, value);
    const edited = await admin.saveAdminState({ ServerName: 'Changed' }, start.baselineSnapshot);
    assert.equal(edited.values.ServerName, 'Changed');
    assert.equal(value, '9223372036854775807');
    const save = (next: string) => admin.saveAdminState({ SlowResponseThresholdMs: next }, edited.baselineSnapshot);
    for (const invalid of ['9223372036854775808', '-9223372036854775809', '3.2', '1e10', '1,"ServerName":"Other"']) {
      await assert.rejects(save(invalid), /invalid-setting/);
    }
    value = '9223372036854775806';
    await assert.rejects(save('10'), /configuration-changed/);
    assert.equal(writes, 1);
    value = '9223372036854775807';
    const signed = await save('-9223372036854775808');
    assert.equal(signed.values.SlowResponseThresholdMs, '-9223372036854775808');
    assert.equal(writes, 2);
  }
});

test('server settings preserve the live repository list and prohibit bypassing the repository editor', async () => {
  let config = { ServerName: 'Home', PluginRepositories: [{ Name: 'Old' }] };
  const session = adminOperations(async (path, init) => {
    assert.equal(path, 'System/Configuration');
    if (init?.method === 'POST') config = JSON.parse(String(init.body));
    return Response.json(config);
  }, address);
  const view = await session.loadAdminState('server');
  assert.ok(!Object.hasOwn(view.values, 'PluginRepositories'));
  assert.doesNotMatch(JSON.stringify(view), /PluginRepositories/);
  await assert.rejects(session.saveAdminState({ PluginRepositories: '[]' }, view.baselineSnapshot), /forbidden/);
  config.PluginRepositories = [{ Name: 'New' }];
  await session.saveAdminState({ ServerName: 'Family' }, view.baselineSnapshot);
  assert.deepEqual(config, { ServerName: 'Family', PluginRepositories: [{ Name: 'New' }] });
});

test('library statistics resolve the selected account on each read and preserve zero counts and localized numbers', async () => {
  const user = { Name: 'Reader', Id: '12345678-9ABC-DEF0-1234-56789ABCDEF0', Private: 'hidden' };
  const accounts = [user], requests: string[] = [];
  let movies = 12345;
  const session = adminOperations(async (path, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    if (path === 'Users') return Response.json(accounts);
    requests.push(path);
    return Response.json({ MovieCount: path.endsWith('IsFavorite=true') ? 3 : movies, EpisodeCount: 0, Extra: 'hidden' });
  }, address);
  const view = await session.loadAdminState('counts', undefined, 'de-DE');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(view.values, { 'counts:MovieCount': '12.345', 'counts:EpisodeCount': '0' });
  assert.doesNotMatch(JSON.stringify(view), /hidden/);
  const page = view.pages![0]!;
  assert.equal(page.label, user.Name);
  const scoped = await session.loadAdminState(page.value, undefined, 'zh-CN');
  assert.ok(validateUiSchema(scoped.schema).valid);
  assert.equal(scoped.values['counts:MovieCount'], '12,345');
  assert.equal(scoped.values['favorites:MovieCount'], '3');
  assert.equal(scoped.schema.sections[1]!.title, 'Reader · 收藏');
  assert.deepEqual(requests, ['Items/Counts', 'Items/Counts?UserId=' + user.Id, 'Items/Counts?UserId=' + user.Id + '&IsFavorite=true']);
  accounts.length = 0;
  await assert.rejects(session.loadAdminState(page.value), /forbidden/);
  assert.equal(requests.length, 3);
  movies = -1;
  await assert.rejects(session.loadAdminState('counts'), /response/);
});

test('Emby shows real category counts without claiming an empty library or an unsupported favorite count', async () => {
  const reads: string[] = [];
  const session = embyAdmin(async path => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Users') return Response.json([{ Id: id, Name: 'Owner' }]);
    reads.push(path);
    return Response.json({ ItemCount: 0, EpisodeCount: 10, SongCount: 11, GameCount: 4, GameSystemCount: 2 });
  }, id, 'server', 'en-US', address + '/emby/');
  const summary = await session.loadAdminState('counts');
  const account = await session.loadAdminState(summary.pages![0]!.value);
  assert.ok(validateUiSchema(account.schema).valid);
  assert.deepEqual(account.values, { 'counts:EpisodeCount': '10', 'counts:SongCount': '11',
    'counts:GameCount': '4', 'counts:GameSystemCount': '2' });
  assert.deepEqual(summary.values, account.values);
  assert.deepEqual(reads, ['Items/Counts', 'Items/Counts?UserId=' + id]);
});

test('activity queries use typed native filters and repeated sort keys without copying criteria into links', async () => {
  const reads: URLSearchParams[] = [];
  const source = adminOperations(async (path, init) => {
    assert.equal(init?.method ?? 'GET', 'GET');
    const url = new URL(path, address);
    assert.equal(url.pathname, '/System/ActivityLog/Entries');
    reads.push(url.searchParams);
    return Response.json({ TotalRecordCount: 2, Items: [{ Type: 'Test', Severity: 'Debug', Name: 'Example',
      ShortOverview: 'Test', Overview: 'api_key=private-value' }] });
  }, address, { activityMode: 'full' });
  const query = { HasUserId: 'true', Name: 'A & B', Type: 'Test', ItemId: '01234567-89ab-cdef-0123-456789abcdef',
    MinDate: '2024-02-29T04:30:01.1234567+08:00', MaxDate: '2024-02-29', Username: 'Élodie', Severity: 'Debug',
    Overview: 'test', ShortOverview: 'login',
    Order: [{ by: 'Overiew', direction: 'Ascending' }, { by: 'DateCreated', direction: 'Descending' }] };
  const first = await source.loadAdminState('activity', 'form', 'zh-CN', undefined, query);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.query?.applyLabel, '应用筛选');
  assert.equal(first.values.ItemId, '0123456789abcdef0123456789abcdef');
  assert.deepEqual(first.values.Order, query.Order);
  assert.doesNotMatch(JSON.stringify(first), /private-value/);
  assert.doesNotMatch(JSON.stringify([first.pages, first.baselineSnapshot]), /Élodie|A & B/);
  assert.equal(first.pages?.[0]?.carryQuery, true);
  const next = await source.loadAdminState(first.pages![0]!.value, undefined, 'en-US', undefined, query);
  assert.equal(next.query, undefined);
  assert.equal(next.pages?.length, 0);
  assert.equal(reads.length, 2);
  for (const [index, read] of reads.entries()) {
    assert.deepEqual(read.getAll('SortBy'), ['Overiew', 'DateCreated']);
    assert.deepEqual(read.getAll('SortOrder'), ['Ascending', 'Descending']);
    assert.equal(read.get('StartIndex'), String(index));
    assert.equal(read.get('MinDate'), '2024-02-28T20:30:01.1234567Z');
    assert.equal(read.get('MaxDate'), '2024-02-29T23:59:59.9999999Z');
    assert.equal(read.get('ItemId'), first.values.ItemId);
    for (const key of ['HasUserId', 'Username', 'Name', 'Type', 'Severity', 'Overview', 'ShortOverview'] as const) {
      assert.equal(read.get(key), query[key]);
    }
  }
  for (const invalid of [{ Order: [query.Order[0], query.Order[0]] }, { SortOrder: 'forged' }, { Order: [null] },
    { Order: [{ by: 'Overview', direction: 'Descending' }] }, { Severity: 'Other' }, { HasUserId: true },
    { MinDate: '2026-02-29' }, { MaxDate: '2025-01-01T00:00' }, { MinDate: '2025-01-02', MaxDate: '2025-01-01' },
    { ItemId: '0'.repeat(32) }, { Username: { value: 'bad' } }]) {
    await assert.rejects(source.loadAdminState('activity', undefined, undefined, undefined, invalid), /invalid-setting/);
  }
  await assert.rejects(source.loadAdminState('users', undefined, undefined, undefined, query), /forbidden/);
  assert.equal(reads.length, 2);
  await source.loadAdminState('activity');
  assert.equal(reads.at(-1)?.toString(), 'StartIndex=0&Limit=50');
  for (const activityMode of ['since', 'user'] as const) {
    const legacy = adminOperations(async () => Response.json({ TotalRecordCount: 0, Items: [] }), address, { activityMode });
    const state = await legacy.loadAdminState('activity');
    assert.deepEqual(state.schema.sections[1]?.fields.map(field => field.id), activityMode === 'user' ? ['HasUserId'] : ['HasUserId', 'MinDate']);
    await assert.rejects(legacy.loadAdminState('activity', undefined, undefined, undefined, query), /invalid-setting/);
  }
});

test('system controls recheck elevation and identity, skip refresh after a stop and page the activity feed', async () => {
  const info = { Id: 'one', ServerName: 'Media', CanSelfRestart: true, HasPendingRestart: true, ProgramDataPath: '/config' };
  let allowed = true, status = 200;
  const writes: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'System/Info') return Response.json(info);
    if (path === 'System/Info/Storage') {
      if (status !== 200) throw Object.assign(Error('request'), { status });
      return Response.json({ Libraries: [{ Name: 'Movies', Folders: [{ Path: '/films', FreeSpace: 1024, UsedSpace: 0 }] }] });
    }
    if (path.startsWith('System/ActivityLog/Entries?')) {
      if (!allowed) throw Error('forbidden');
      const start = Number(new URL(path, address).searchParams.get('StartIndex'));
      return Response.json({ Items: [{ Name: 'Login ' + start, Severity: 'Information', Date: '2021-01-02', Private: 'ignored' }], TotalRecordCount: 2 });
    }
    writes.push(init?.method + ' ' + path);
    return new Response(null, { status: 204 });
  }, address);
  const events = await session.loadAdminState('activity');
  assert.ok(validateUiSchema(events.schema).valid);
  assert.equal(events.values['event:0'], 'Login 0');
  assert.doesNotMatch(JSON.stringify(events), /ignored/);
  const more = await session.loadAdminState(events.pages![0]!.value);
  assert.equal(more.values['event:0'], 'Login 1');
  assert.equal(more.pages?.length, 0);
  const view = await session.loadAdminState('system');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  await assert.rejects(session.performAdminAction('shutdown', {}, { page: 'system', id: info.Id, name: info.ServerName }), /configuration-changed/);
  assert.equal(view.values['storage:0'], '/config');
  assert.match(String(view.values['storage:1']), /1 KiB/);
  const run = (id: string) => session.performAdminAction(id, {}, view.baselineSnapshot);
  allowed = false;
  await assert.rejects(run('restart'), /forbidden/);
  allowed = true;
  info.Id = 'two';
  await assert.rejects(run('shutdown'), /configuration-changed/);
  info.Id = 'one';
  info.CanSelfRestart = false;
  await assert.rejects(run('restart'), /forbidden/);
  assert.deepEqual(writes, []);
  info.CanSelfRestart = true;
  assert.equal((await run('restart')).refresh, false);
  await assert.rejects(run('shutdown'), /configuration-changed/);
  info.CanSelfRestart = false;
  const stopped = await session.loadAdminState('system');
  info.CanSelfRestart = true;
  await assert.rejects(session.performAdminAction('restart', {}, stopped.baselineSnapshot), /forbidden/);
  await assert.rejects(session.performAdminAction('shutdown', { id: 'two' }, stopped.baselineSnapshot), /forbidden/);
  assert.equal((await session.performAdminAction('shutdown', {}, stopped.baselineSnapshot)).refresh, false);
  assert.deepEqual(writes, ['POST System/Restart', 'POST System/Shutdown']);
  status = 404;
  assert.equal((await session.loadAdminState('system')).values['storage:0'], '/config');
  status = 403;
  await assert.rejects(session.loadAdminState('system'), /request/);
});

test('log pages select advertised files, mask credentials, handle split UTF-8 and cancel an unread file tail', async () => {
  const reads: string[] = [];
  let removed = false, cancelled = 0;
  const session = adminOperations(async path => {
    if (path === 'System/Logs') return Response.json(removed ? [] : [
      { Name: 'Example & log.txt' }, { Name: '../nested.log' }, { Name: 'unsafe.xml' }, { Name: 'duplicate.log' }, { Name: 'Duplicate.LOG' },
    ]);
    reads.push(path);
    const raw = new TextEncoder().encode('abc\r\n測試\n\nhttps://user:private@example.test/?api_key=private\nX-Emby-Token: private\n' +
      Array.from({ length: 95 }, (_, i) => String(i) + '\n').join('') + 'last\n/Auth/Keys/private/Delete');
    let start = 0;
    return new Response(new ReadableStream<Uint8Array>({
      pull(controller) {
        if (start >= raw.length) controller.close();
        else { controller.enqueue(raw.slice(start, start + 2)); start += 2; }
      },
      cancel() { cancelled++; },
    }));
  }, address);
  const index = await session.loadAdminState('logs');
  assert.deepEqual(index.pages?.map(page => page.label), ['Example & log.txt']);
  await assert.rejects(session.loadAdminState('log:0:other.txt'), /forbidden/);
  const first = await session.loadAdminState(index.pages![0]!.value);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(cancelled, 1);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.match(String(first.values.content), /^abc\n測試\n\n/);
  assert.match(String(first.values.content), /\n94$/);
  const last = await session.loadAdminState(first.pages![0]!.value);
  assert.equal(last.values.content, 'last\n/Auth/Keys/[redacted]/Delete');
  assert.equal(last.pages?.length, 0);
  removed = true;
  await assert.rejects(session.loadAdminState(index.pages![0]!.value), /forbidden/);
  assert.deepEqual(reads, Array(2).fill('System/Logs/Log?name=Example+%26+log.txt'));
});

test('task commands bind a single reviewed run without binding progress or disclosing the execution tag', async () => {
  const task = { Id: id, Name: 'Refresh', State: 'Running', Triggers: [], CurrentProgressPercentage: 10,
    ExecutionRevision: '"' + 'e'.repeat(64) + '"' };
  const writes: string[] = [];
  let conflicting = false;
  const request = async (target: string, init?: RequestInit) => {
    if (target === 'ScheduledTasks') return Response.json([task]);
    if (target === 'ScheduledTasks/' + id + '?includeExecutionRevision=true') return Response.json(task);
    assert.equal(target, 'ScheduledTasks/Running/' + id);
    assert.equal(new Headers(init?.headers).get('if-match'), task.ExecutionRevision);
    writes.push(String(init?.method));
    if (conflicting) throw Object.assign(Error('stale'), { status: 412 });
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { executionReview: executionReview(request) });
  const read = () => session.loadAdminState('task:' + id);
  const list = await session.loadAdminState('tasks');
  assert.deepEqual(list.live, { topic: 'tasks', refreshSeconds: 15 });
  assert.ok(validateUiSchema(list.schema).valid);
  assert.match(String(list.values['taskState:' + id]), /10%/);
  const first = await read();
  assert.deepEqual(first.live, list.live);
  assert.match(String(first.values.taskState), /10%/);
  assert.doesNotMatch(JSON.stringify(first), /ExecutionRevision|eeeeeeeeeeeeeeee/);
  const stop = (view = first) => session.performAdminAction('stopTask:' + id, {}, view.baselineSnapshot);
  await assert.rejects(session.performAdminAction('stopTask:' + id, { 'trigger:new:type': 'DailyTrigger' },
    first.baselineSnapshot), /forbidden/);
  task.ExecutionRevision = '"' + 'a'.repeat(64) + '"';
  await assert.rejects(stop(), /configuration-changed/);
  assert.deepEqual(writes, []);
  const second = await read();
  task.CurrentProgressPercentage = 50;
  const simultaneous = await Promise.allSettled([stop(second), stop(second)]);
  assert.deepEqual(simultaneous.map(row => row.status).sort(), ['fulfilled', 'rejected']);
  assert.deepEqual(writes, ['DELETE']);
  const conflict = await read();
  conflicting = true;
  await assert.rejects(stop(conflict), /configuration-changed/);
  await assert.rejects(stop(conflict), /configuration-changed/);
  assert.deepEqual(writes, ['DELETE', 'DELETE']);
  task.ExecutionRevision = 'unquoted';
  await assert.rejects(read(), /response/);
});

test('a replaced task page cannot submit an action after its last asynchronous read', async () => {
  const record = { Id: id, Name: 'Refresh', State: 'Idle', Triggers: [] };
  const pending = Promise.withResolvers<Response>();
  let reads = 0, writes = 0;
  const session = adminOperations(async (path, init) => {
    if (init?.method === 'POST') { writes++; return new Response(null, { status: 204 }); }
    assert.equal(path, 'ScheduledTasks/' + id);
    return ++reads === 2 ? pending.promise : Response.json(record);
  }, address);
  const view = await session.loadAdminState('task:' + id);
  const starting = session.performAdminAction('startTask:' + id, {}, view.baselineSnapshot);
  const current = await session.loadAdminState('task:' + id);
  pending.resolve(Response.json(record));
  await assert.rejects(starting, /configuration-changed/);
  assert.equal(writes, 0);
  await session.performAdminAction('startTask:' + id, {}, current.baselineSnapshot);
  await assert.rejects(session.performAdminAction('startTask:' + id, {}, current.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 1);
});

test('task forms preserve existing trigger fields and subsecond times and reject stale edits or redirects', async () => {
  const task = { Id: id, Name: 'Refresh', State: 'Idle', Triggers: [
    { Type: 'DailyTrigger', TimeOfDayTicks: 1, Extension: 'retain' },
    { Type: 'IntervalTrigger', IntervalTicks: 36_000_000_000 },
  ] as Record<string, unknown>[] };
  const commands: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'ScheduledTasks/' + id) return Response.json(task);
    if (path === 'ScheduledTasks/' + id + '/Triggers') task.Triggers = JSON.parse(String(init?.body));
    else commands.push(init?.method + ' ' + path);
    return new Response(null, { status: 204 });
  }, address, { postDeletes: true, wakeTrigger: true });
  const view = () => session.loadAdminState('task:' + id);
  const first = await view();
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.values['trigger:0:time'], '00:00:00.0000001');
  assert.equal(first.values['trigger:1:interval'], '01:00');
  let current = first;
  const run = (action: string, inputs = {}, snapshot = current) => session.performAdminAction(action, inputs, snapshot.baselineSnapshot);
  await assert.rejects(run('startTask:' + 'b'.repeat(32)), /forbidden/);
  await run('startTask:' + id);
  task.State = 'Running';
  await assert.rejects(run('startTask:' + id), /configuration-changed/);
  await run('stopTask:' + id, {}, await view());
  assert.deepEqual(commands, ['POST ScheduledTasks/Running/' + id, 'POST ScheduledTasks/Running/' + id + '/Delete']);
  await assert.rejects(run('removeTrigger:0', {}, first), /configuration-changed/);
  current = await view();
  await assert.rejects(run('setTrigger:new', { 'trigger:new:type': 'IntervalTrigger', 'trigger:new:interval': '00:00' }), /invalid-setting/);
  await assert.rejects(run('setTrigger:new', { 'trigger:new:type': 'DailyTrigger', 'trigger:new:time': '24:00' }), /invalid-setting/);
  await run('setTrigger:0', { 'trigger:0:type': 'WeeklyTrigger', 'trigger:0:weekday': 'Sunday',
    'trigger:0:time': first.values['trigger:0:time'], 'trigger:0:limit': '02:30' });
  assert.deepEqual(task.Triggers[0], { Type: 'WeeklyTrigger', Extension: 'retain',
    DayOfWeek: 'Sunday', TimeOfDayTicks: 1, MaxRuntimeTicks: 90_000_000_000 });
  await assert.rejects(run('removeTrigger:1'), /configuration-changed/);
  await run('setTrigger:new', { 'trigger:new:type': 'SystemEventTrigger' }, await view());
  await run('removeTrigger:0', {}, await view());
  assert.deepEqual(task.Triggers, [{ Type: 'IntervalTrigger', IntervalTicks: 36_000_000_000 },
    { Type: 'SystemEventTrigger', SystemEvent: 'WakeFromSleep' }]);
});

test('scheduled tasks preserve exact signed limits, compare adjacent long values and reject out-of-range edits', async () => {
  const path = 'ScheduledTasks/' + id;
  const tag = '"' + 'e'.repeat(64) + '"';
  const maximum = '9223372036854775807', minimum = '-9223372036854775808';
  let limit = maximum;
  const writes: string[] = [];
  const request = async (target: string, init?: RequestInit) => {
    if (target === path) return new Response('{"Id":"' + id + '","Name":"Refresh","State":"Idle","Triggers":['
      + '{"Type":"IntervalTrigger","IntervalTicks":' + maximum + ',"MaxRuntimeTicks":' + minimum + ','
      + '"Extension":{"MaxRuntimeTicks":"external","literal":"\\"IntervalTicks\\":1"}},'
      + '{"Type":"StartupTrigger","MaxRuntime\\u0054icks":' + limit + '}]}', { headers: { ETag: tag } });
    assert.equal(target, path + '/Triggers');
    assert.equal(new Headers(init?.headers).get('if-match'), tag);
    writes.push(String(init?.body));
    if (writes.length === 2) throw Object.assign(new Error('request'), { status: 412 });
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { reviewConfiguration: configurationEditor(request) });
  const view = await session.loadAdminState('task:' + id);
  assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
  assert.equal(view.values['trigger:0:interval'], '256204778:48:05.4775807');
  assert.equal(view.values['trigger:0:limit'], '-256204778:48:05.4775808');
  assert.equal(view.values['trigger:1:limit'], '256204778:48:05.4775807');
  const edit = (value: string, form = view) => session.performAdminAction('setTrigger:1', {
    'trigger:1:type': 'StartupTrigger', 'trigger:1:limit': value,
  }, form.baselineSnapshot);
  await assert.rejects(edit('256204778:48:05.4775808'), /invalid-setting/);
  await assert.rejects(edit('-256204778:48:05.4775809'), /invalid-setting/);
  limit = '9223372036854775806';
  await assert.rejects(edit('00:01'), /configuration-changed/);
  assert.deepEqual(writes, []);
  limit = maximum;
  await edit('256204778:48:05.4775806');
  assert.match(writes[0]!, /"IntervalTicks":9223372036854775807,"MaxRuntimeTicks":-9223372036854775808/);
  assert.match(writes[0]!, /"MaxRuntimeTicks":9223372036854775806/);
  assert.deepEqual(JSON.parse(writes[0]!)[0].Extension, { MaxRuntimeTicks: 'external', literal: '"IntervalTicks":1' });
  await assert.rejects(edit('00:00:00.0000001'), /configuration-changed/);
  assert.equal(writes.length, 1);
  await assert.rejects(edit('00:00:00.0000001', await session.loadAdminState('task:' + id)), /configuration-changed/);
  assert.equal(writes.length, 2);
  assert.match(writes[1]!, /"MaxRuntimeTicks":1\}/);
});

test('task drafts follow only unambiguous original triggers across list changes', async () => {
  const daily = { Type: 'DailyTrigger', TimeOfDayTicks: 1 };
  const start = { Type: 'StartupTrigger' };
  const task = { Id: id, Name: 'Refresh', State: 'Idle', Triggers: [daily, start] };
  const session = adminOperations(async () => Response.json(task), address);
  const view = async () => (await session.loadAdminState('task:' + id)).actionDraftKeys!;
  const first = await view();
  task.Triggers.reverse();
  const second = await view();
  assert.ok(first['trigger:0:time']);
  assert.equal(second['trigger:1:time'], first['trigger:0:time']);
  assert.equal(second['trigger:new:type'], first['trigger:new:type']);
  task.Triggers.push(daily);
  const ambiguous = await view();
  assert.notEqual(ambiguous['trigger:1:time'], second['trigger:1:time']);
  assert.notEqual(ambiguous['trigger:1:time'], ambiguous['trigger:2:time']);
  assert.notEqual((await view())['trigger:2:time'], ambiguous['trigger:2:time']);
});

test('device administration scopes revocation to one exact device and preserves the current connection', async () => {
  const receiver = { Id: 'desk & office', Name: 'Office', LastUserId: id };
  const writes: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Devices') return Response.json({ Items: [{ Id: 'this' }, receiver, { Id: 'first,second' }] });
    writes.push(init?.method + ' ' + path);
    if (init?.body) assert.deepEqual(JSON.parse(String(init.body)), { CustomName: 'Desk' });
    return new Response(null, { status: 204 });
  }, address, { deviceId: 'this' });
  let view = await session.loadAdminState('devices');
  assert.ok(validateUiSchema(view.schema).valid);
  const remove = (index: number) => session.performAdminAction('removeDevice:' + index, {}, view.baselineSnapshot);
  await assert.rejects(remove(0), /forbidden/);
  await assert.rejects(remove(2), /forbidden/);
  await assert.rejects(session.performAdminAction('renameDevice:1', { 'name:0': 'Desk' }, view.baselineSnapshot), /forbidden/);
  await session.performAdminAction('renameDevice:1', { 'name:1': 'Desk' }, view.baselineSnapshot);
  await assert.rejects(remove(1), /configuration-changed/);
  view = await session.loadAdminState('devices');
  await remove(1);
  view = await session.loadAdminState('devices');
  receiver.LastUserId = 'another';
  await assert.rejects(remove(1), /configuration-changed/);
  assert.deepEqual(writes, ['POST Devices/Options?id=desk+%26+office', 'DELETE Devices?id=desk+%26+office']);
});

test('Emby loads only the selected name and checks both identifiers and the current option before saving', async () => {
  const screen = { Id: '7', Name: 'Studio', ReportedDeviceId: 'desk' };
  const other = { Id: '4', Name: 'Second', ReportedDeviceId: 'hall' };
  const rows = [screen, other];
  const writes: unknown[] = [];
  let custom: unknown, reads = 0;
  const session = embyAdmin(async (path, init) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Devices') return Response.json({ Items: rows, TotalRecordCount: 0 });
    assert.equal(path, 'Devices/Options?id=7');
    if (init?.method !== 'POST') {
      reads++;
      return Response.json({ CustomName: custom });
    }
    const body = JSON.parse(String(init.body));
    writes.push(body);
    custom = body.CustomName;
    screen.Name = body.CustomName || 'Studio';
    return new Response(null, { status: 204 });
  }, id, 'server', 'en-US', address + '/emby/', 'desk');
  const directory = await session.loadAdminState('devices');
  assert.equal(reads, 0);
  const link = directory.pages!.find(page => page.label === 'Studio · desk')!;
  const open = () => session.loadAdminState(link.value);
  await assert.rejects(session.loadAdminState('device:9000'), /forbidden/);
  rows.reverse();
  let form = await open();
  const rename = (name: string) => session.performAdminAction('renameDevice:0', { 'name:0': name }, form.baselineSnapshot);
  assert.equal(reads, 1);
  assert.ok(validateUiSchema(form.schema).valid);
  assert.equal(form.values['name:0'], '');
  assert.equal(form.schema.sections.length, 1);
  assert.ok(form.schema.sections[0]!.fields.every(field => !field.id.startsWith('removeDevice:')));
  custom = 'Studio';
  await assert.rejects(rename('Conflicting change'), /configuration-changed/);
  form = await open();
  screen.ReportedDeviceId = 'replacement';
  await assert.rejects(rename('Reassigned'), /configuration-changed/);
  await assert.rejects(open(), /configuration-changed/);
  screen.ReportedDeviceId = 'desk';
  form = await open();
  await rename('  Upstairs & TV  ');
  await assert.rejects(rename('Replayed'), /configuration-changed/);
  form = await open();
  assert.equal(form.values['name:0'], 'Upstairs & TV');
  await rename(' ');
  assert.deepEqual(writes, [{ CustomName: 'Upstairs & TV' }, { CustomName: '' }]);
  assert.equal((await open()).schema.sections[0]!.title, 'Studio');
  custom = 42;
  await assert.rejects(open(), /response/);
  await session.loadAdminState('devices');
  await assert.rejects(open(), /forbidden/);
});

test('Emby displays and protects the reported device but revokes the exact reviewed Web registration', async () => {
  const current = { Id: '1', Name: 'Here', ReportedDeviceId: 'current' };
  const remote = { Id: '4', Name: 'Reading room', ReportedDeviceId: 'remote' };
  const rows = [current, remote];
  const writes: string[] = [];
  const session = embyAdmin(async (path, init) => {
    if (path === 'Users/' + id) return Response.json({ Id: id, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'Devices') return Response.json({ Items: rows, TotalRecordCount: 0 });
    writes.push(init?.method + ' ' + path);
    return new Response(null, { status: 204 });
  }, id, 'server', 'en-US', address + '/emby/', 'current');
  const load = () => session.loadAdminState('devices');
  let view = await load();
  const remove = (index: number) => session.performAdminAction('removeDevice:' + index, {}, view.baselineSnapshot);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.equal(String(view.values['info:1']).split('\n')[0], 'remote');
  assert.deepEqual(view.schema.sections[0]!.fields.map(field => field.id), ['info:0']);
  await assert.rejects(remove(0), /forbidden/);
  remote.ReportedDeviceId = 'replacement';
  await assert.rejects(remove(1), /configuration-changed/);
  view = await load();
  rows.push({ ...remote, Id: '5' });
  await assert.rejects(remove(1), /configuration-changed/);
  view = await load();
  assert.ok(view.schema.sections.every(section => section.fields.every(field => field.kind === 'status-card')));
  rows[2]!.ReportedDeviceId = remote.Id;
  view = await load();
  await assert.rejects(remove(1), /forbidden/);
  rows.pop();
  view = await load();
  rows.reverse();
  await remove(1);
  assert.deepEqual(writes, ['POST Devices/Delete?id=4']);
});

test('a device review binds the original registration across ordering, concurrent writes and rejected responses', async () => {
  const receiver = { Id: 'remote', AppName: 'Player', Name: 'Office', LastUserId: id, DateLastActivity: 'previous',
    Revision: '"' + 'a'.repeat(64) + '"' };
  const records = [receiver, { ...receiver, Id: 'other', Revision: '"' + 'b'.repeat(64) + '"' }];
  const writes: string[] = [];
  let stale = false, committed = false;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'Devices?includeDeviceRevisions=true') return Response.json({ Items: records });
    const tag = new Headers(init?.headers).get('if-match');
    assert.equal(tag, receiver.Revision);
    writes.push(init?.method + ' ' + path);
    if (stale) throw Object.assign(new Error('request'), { status: 412 });
    if (init?.body) assert.deepEqual(JSON.parse(String(init.body)), { CustomName: 'New name' });
    committed = true;
    return new Response(null, { status: 204 });
  };
  const session = adminOperations(request, address, { deviceId: 'this', deviceReview: deviceReview(request) });
  const open = async () => {
    const view = await session.loadAdminState('devices');
    assert.ok(!JSON.stringify(view).includes(receiver.Revision.slice(1, -1)));
    const index = records.indexOf(receiver);
    return { key: view.actionDraftKeys!['name:' + index], remove: () =>
      session.performAdminAction('removeDevice:' + index, {}, view.baselineSnapshot),
      rename: () => session.performAdminAction('renameDevice:' + index, { ['name:' + index]: 'New name' }, view.baselineSnapshot) };
  };
  const original = await open();
  records.reverse();
  receiver.DateLastActivity = 'updated';
  await original.rename();
  assert.ok(committed);
  const moved = await open();
  assert.equal(moved.key, original.key);
  receiver.Revision = '"' + 'c'.repeat(64) + '"';
  await assert.rejects(moved.remove(), /configuration-changed/);
  const current = await open();
  assert.notEqual(current.key, original.key);
  stale = true;
  await assert.rejects(current.remove(), /configuration-changed/);
  await assert.rejects(current.remove(), /configuration-changed/);
  stale = false;
  const fresh = await open();
  const result = await Promise.allSettled([fresh.remove(), fresh.remove()]);
  assert.deepEqual(result.map(row => row.status).sort(), ['fulfilled', 'rejected']);
  const rejected = result.find(row => row.status === 'rejected');
  assert.match(rejected?.reason.message, /configuration-changed/);
  assert.deepEqual(writes, ['POST Devices/Options?id=remote', 'DELETE Devices?id=remote', 'DELETE Devices?id=remote']);
  for (const invalid of ['', 'W/"weak"', '"changed"\r\nIf-Match: *']) {
    receiver.Revision = invalid;
    await assert.rejects(session.loadAdminState('devices'), /response/);
  }
});
