import assert from 'node:assert/strict';
import test from 'node:test';
import { currentAdmin, embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { applyEdits, translateEditor, type WireObject } from '../../packages/plugins/source-emby/generic-edit.mjs';
import { isUiFieldEnabled, isUiFieldVisible, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

function property(id: string, type: string, extra: WireObject = {}): WireObject {
  return { Id: id, Name: id.split('.').at(-1), DisplayName: id, EditorType: type, AllowEmpty: true, ...extra };
}
function container() {
  const editors = [
    property('Enabled', 'Boolean'), property('Mode', 'SelectSingle', { StaticItemsSourceId: 'Supported',
      SelectOptions: [{ Name: 'Default', Value: '', IsEnabled: true }, { Name: 'One', Value: 'One', IsEnabled: true },
        { Name: 'Two', Value: 'Two', IsEnabled: false }, { Name: 'Missing', Value: 'Missing', IsEnabled: true }] }),
    property('Tuning', 'Group', { EditorItems: [
      property('Tuning.Amount', 'Numeric', { DecimalPlaces: 1, MinValue: 0, MaxValue: 10 }),
      property('Tuning.Flags', 'SelectMultiple', { ItemsSourceId: 'FlagOptions' }),
      property('Tuning.Debug', 'Text', { IsReadOnly: true }),
    ] }), property('ServerOnly', 'Group', { EditorItems: [property('ServerOnly.Private', 'Text')] }),
    property('Passphrase', 'Text', { IsPassword: true }), property('Widget', 'Custom'),
  ];
  return {
    EditorRoot: property('ROOT', 'Group', { EditorItems: editors, PostbackActions: [], PropertyConditions: [
      { AffectedPropertyId: 'Tuning', TargetPropertyId: 'Enabled', ConditionType: 'Visible', SimpleCondition: 'IsTrue' },
      { AffectedPropertyId: 'Tuning.Amount', TargetPropertyId: 'Mode', ConditionType: 'Enabled', ValueCondition: 'IsEqual', Value: 'One' },
      { AffectedPropertyId: 'ServerOnly', TargetPropertyId: 'Availability.Local', ConditionType: 'Visible', SimpleCondition: 'IsTrue' },
    ] }),
    Object: { Enabled: false, Mode: '', Supported: ['One', 'Two'], Tuning: { Amount: 0.3, Flags: 'A,B', Debug: 'Read only' },
      FlagOptions: [{ Value: 'A', Name: 'First', IsEnabled: true }, { Value: 'B', Name: 'Second', IsEnabled: true }],
      Passphrase: 'fixture-password', InternalToken: 'fixture-credential', Availability: { Local: false },
      ServerOnly: { Private: 'fixture-hidden' }, Widget: { internal: 'fixture-widget' }, Unknown: 13 },
    DefaultObject: { Tuning: { Amount: 2 }, Passphrase: 'fixture-default' }, TypeName: 'FixtureEditor',
  };
}

test('GenericEdit preserves typed options, inherited visibility, enabled conditions and private wire fields', () => {
  const raw = container(), form = translateEditor(raw, true, false, false);
  assert.equal(validateUiSchema({ version: 1, sections: [{ id: 'editor', title: 'Settings', fields: form.fields }] }).valid, true);
  const fields = Object.fromEntries(form.fields.map(f => [f.id, f]));
  const amount = fields['Tuning.Amount'];
  assert.ok(amount && fields.Mode && fields.Passphrase);
  assert.deepEqual(fields.Mode.options?.map(o => [o.value, !!o.disabled]), [['', false], ['One', false], ['Two', true]]);
  assert.equal(amount.step, 0.1);
  assert.equal(amount.defaultValue, 2);
  assert.deepEqual(form.values['Tuning.Flags'], ['A', 'B']);
  assert.equal(fields.Passphrase.kind, 'secret');
  assert.equal(form.editable.has('Tuning.Debug'), false);
  assert.equal(isUiFieldVisible(amount, form.values), false);
  assert.equal(isUiFieldEnabled(amount, { ...form.values, Enabled: true }), false);
  assert.equal(isUiFieldEnabled(amount, { ...form.values, Mode: 'One' }), true);
  assert.doesNotMatch(JSON.stringify([form.values, form.fields]), /fixture-(?:password|credential|default|hidden|widget)/);
  assert.equal(fields['ServerOnly.Private'], undefined);
  const next = container();
  next.Object.Unknown++;
  next.Object.InternalToken = 'new-fixture-credential';
  const latest = translateEditor(next, true, false, false);
  applyEdits(form, latest, { 'Tuning.Amount': 0.7, Enabled: true, Mode: 'One', 'Tuning.Flags': ['B'] });
  assert.deepEqual(next.Object.Tuning, { Amount: 0.7, Flags: 'B', Debug: 'Read only' });
  assert.equal(next.Object.Unknown, 14);
  assert.equal(next.Object.InternalToken, 'new-fixture-credential');
  assert.equal(raw.Object.Tuning.Amount, 0.3);
});

test('GenericEdit rejects stale, protected, disabled, undeclared and out-of-range edits', () => {
  const original = translateEditor(container(), true, false, false);
  const latest = () => translateEditor(container(), true, false, false);
  for (const changes of [{ Passphrase: 'x' }, { InternalToken: 'x' }, { 'ServerOnly.Private': 'x' }, { 'Tuning.Amount': 2 },
    { Mode: 'Two' }, { Enabled: true, Mode: 'One', 'Tuning.Amount': 0.12 }, { Enabled: true, 'Tuning.Debug': 'x' }]) {
    assert.throws(() => applyEdits(original, latest(), changes), /forbidden|invalid-setting/);
  }
  const stale = container();
  stale.Object.Tuning.Amount = 1;
  assert.throws(() => applyEdits(original, translateEditor(stale, true, false, false), { Enabled: true, Mode: 'One', 'Tuning.Amount': 4 }), /configuration-changed/);
  const masked = container();
  masked.Object.Passphrase = '********';
  assert.equal(translateEditor(masked, true, true, true).editable.size, 0);
  const poison = container();
  poison.EditorRoot.EditorItems = [property('Tuning.__proto__.polluted', 'Text')];
  assert.throws(() => translateEditor(poison, true, true, false), /response/);
});

test('copies to existing users require server support and the authenticated server identity', async () => {
  const owner = '1'.repeat(32), target = '2'.repeat(32);
  const info = { Id: 'server', Version: '4.9.1.0' };
  const request = async (path: string) => {
    if (path === 'System/Info/Public') return Response.json(info);
    if (path === 'Localization/Cultures') return Response.json([{ DisplayName: 'English', TwoLetterISOLanguageName: 'en' }]);
    if (path === 'Users/' + owner) return Response.json({ Id: owner, ServerId: info.Id, Policy: { IsAdministrator: true } });
    if (path === 'Users/' + target) return Response.json({ Id: target, Name: 'Reader', Policy: { IsAdministrator: false },
      Configuration: { EnableNextEpisodeAutoPlay: true } });
    throw new Error('Unexpected request: ' + path);
  };
  const admin = embyAdmin(request, owner, 'server', 'en-US', 'https://fixture.invalid/emby/');
  const page = 'user:' + target, copy = 'user-copy:' + target;
  for (const version of ['4.7.0.32', '4.7.0.33', '4.8.11.0', '4.9.1.0', '4.10.0.4', '4.10.0.5', '4.10.0.39']) {
    info.Version = version;
    const form = await admin.loadAdminState(page);
    assert.equal(form.values['preferences.EnableNextEpisodeAutoPlay'], true);
    const tracks = ['clearAudioSelections', 'clearSubtitleSelections'];
    const history = form.schema.sections.find(group => group.id === 'history');
    assert.deepEqual(history?.fields.map(field => field.id) ?? [], version === '4.7.0.32' ? [] :
      ['4.10.0.5', '4.10.0.39'].includes(version) ? [...tracks, 'clearRecentSearches'] : tracks);
    assert.ok(!form.pages?.some(entry => entry.value === copy));
    await assert.rejects(admin.loadAdminState(copy), /forbidden/);
  }
  info.Version = '4.10.0.40';
  assert.ok((await admin.loadAdminState(page)).pages?.some(entry => entry.value === copy));
  info.Id = 'different';
  await assert.rejects(admin.loadAdminState(copy), /forbidden/);
});

test('recording settings only bind current choices and preserve unseen live sources on an unrelated edit', async () => {
  const owner = '1'.repeat(32);
  let version = '4.8.0.58', writes = 0, ignore = false;
  const options = { RecordingFolders: [], MovieRecordingFolders: [{ Id: '72', Name: 'Movies - Disc' }],
    SeriesRecordingFolders: [{ Id: '88', Name: 'Series - Video' }] };
  let config: Record<string, unknown> = { GuideDays: 2, RecordingPath: '/archive', SeriesRecordingFolderId: '88',
    TunerHosts: [{ Id: 'a', Password: 'not-for-a-form' }], ListingProviders: [] };
  const request = async (path: string, init?: RequestInit) => {
    if (path === 'System/Info/Public') return Response.json({ Id: 'server', Version: version });
    if (path === 'Users/' + owner) return Response.json({ Id: owner, ServerId: 'server', Policy: { IsAdministrator: true } });
    if (path === 'LiveTV/AvailableRecordingOptions') {
      assert.equal(version, '4.8.0.58');
      return Response.json(options);
    }
    assert.equal(path, 'System/Configuration/livetv');
    if (init?.method !== 'POST') return Response.json(config);
    const body = JSON.parse(String(init.body));
    assert.deepEqual(body.TunerHosts, config.TunerHosts);
    assert.deepEqual(body.ListingProviders, config.ListingProviders);
    writes++;
    if (!ignore) config = Object.fromEntries(Object.entries(body).filter(([, value]) => value != null));
    return new Response(null, { status: 204 });
  };
  const admin = embyAdmin(request, owner, 'server', 'en-US', 'https://fixture.invalid/emby/');
  const load = () => admin.loadAdminState('LiveTv');
  const first = await load();
  assert.ok(validateUiSchema(first.schema).valid);
  assert.doesNotMatch(JSON.stringify(first), /not-for-a-form|SeriesRecordingFolderId|\/archive/);
  assert.equal(first.values.RecordingPath, 'saved');
  assert.equal(first.values.SeriesRecordingPath, 'folder:88');
  assert.equal(first.values.MovieRecordingPath, 'auto');
  const fields = first.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === 'MovieRecordingPath')?.kind, 'select');
  assert.ok(!fields.some(field => field.id.endsWith('FolderId')));
  await assert.rejects(admin.browseAdminDirectory(first.baselineSnapshot, 'MovieRecordingPath'), /forbidden/);
  const save = async (changes: Record<string, string>) => admin.saveAdminState(changes, (await load()).baselineSnapshot);
  await assert.rejects(save({ MovieRecordingPath: 'folder:88' }), /invalid-setting/);
  const stale = await load();
  options.MovieRecordingFolders[0]!.Name = 'New location';
  await assert.rejects(admin.saveAdminState({ MovieRecordingPath: 'folder:72' }, stale.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 0);
  const reviewed = await load();
  config.ListingProviders = [{ Id: 'updated' }];
  const changed = await admin.saveAdminState({ MovieRecordingPath: 'folder:72', SeriesRecordingPath: 'auto',
    GuideDays: '3' }, reviewed.baselineSnapshot);
  assert.equal(changed.values.MovieRecordingPath, 'folder:72');
  assert.equal(config.MovieRecordingFolderId, '72');
  assert.equal(config.SeriesRecordingFolderId, undefined);
  assert.equal(config.GuideDays, 3);
  assert.equal(config.RecordingPath, '/archive');
  assert.equal(config.MovieRecordingPath, undefined);
  await save({ RecordingPath: 'auto' });
  assert.equal(config.RecordingPath, undefined);
  ignore = true;
  await assert.rejects(save({ MovieRecordingPath: 'auto' }), /configuration-unverified/);
  version = '4.8.0.57';
  config = { RecordingPath: '/prior' };
  const prior = await load();
  assert.equal(prior.values.RecordingPath, '/prior');
  assert.equal(prior.schema.sections.flatMap(section => section.fields).find(field => field.id === 'RecordingPath')?.kind, 'directory-picker');
});

test('new Emby users follow the Web template choices independently of existing-account copies', async () => {
  const owner = '1'.repeat(32), target = '2'.repeat(32);
  const administrator = { Id: owner, Name: 'Owner', ServerId: 'server', Configuration: { EnableNextEpisodeAutoPlay: true },
    Policy: { IsAdministrator: true, IsDisabled: false } };
  const local = ['userpolicy', 'userconfiguration'];
  for (const [Version, expected, reads] of [
    ['4.9.0.40', local, 0],
    ['4.9.0.41', [...local, 'userdata'], 0],
    ['4.10.0.22', [...local, 'userdata'], 0],
    ['4.10.0.23', ['userconfiguration'], 1],
  ] as const) {
    let options = 0;
    const request = async (path: string) => {
      if (path === 'System/Info/Public') return Response.json({ Id: 'server', Version });
      if (path === 'Users/' + owner) return Response.json(administrator);
      if (path === 'Users') return Response.json([administrator, { Id: target, Name: 'Reader' }]);
      if (path === 'Users/CopyDataOptions') {
        options++;
        return Response.json({ DataOptions: [{ Id: 'userconfiguration' }] });
      }
      throw new Error('Unexpected request: ' + path);
    };
    const admin = embyAdmin(request, owner, 'server', 'en-US', 'https://fixture.invalid/emby/');
    const state = await admin.loadAdminState('user-template:' + target);
    const section = state.schema.sections.find(group => group.id === 'copy');
    assert.ok(section);
    const field = section.fields.find(field => field.id === 'copyOptions');
    assert.deepEqual(field?.options?.map(choice => choice.value), expected, Version);
    assert.equal(options, reads);
    await assert.rejects(admin.loadAdminState('user-copy:' + target), /forbidden/);
  }
});

test('Emby scopes confirmed commands and editor revisions to the issuing administrator session and advertised page', async () => {
  const owner = '01234567-0123-4567-89ab-0123456789ab', id = '012345:Fixture';
  let admin = true, advertised = true, allowSave = true;
  let cfg = container();
  const writes: string[] = [], views: string[] = [];
  const page = { PluginId: owner, Name: 'Fixture', Href: 'genericui?PageId=' + encodeURIComponent(id) };
  const getStage = () => ({ PageId: id, ViewId: 'settings', ViewType: 'RegularPage', EditObjectContainer: cfg,
    Commands: [{ CommandType: 'PageSave', CommandId: 'PageSave', IsVisible: true, IsEnabled: allowSave }], TabPageInfos: [] });
  const request = async (path: string, init?: RequestInit) => {
    const url = new URL(path, 'https://fixture.invalid/emby/');
    switch (url.pathname.slice(6)) {
      case 'Users/user': return Response.json({ Id: 'user', ServerId: 'server', Policy: { IsAdministrator: admin } });
      case 'web/ConfigurationPages': return Response.json([...(advertised ? [page] : []),
        { ...page, Href: 'https://elsewhere.invalid/genericui?PageId=rogue' }, { ...page, Href: 'genericui?PageId=rogue&path=/other' },
        { ...page, Href: 'genericui?PageId=..%2fother' }, { ...page, Href: undefined }]);
      case 'Encoding/CodecInformation/Video': return Response.json([]);
      case 'Encoding/FullToneMapOptions': throw Object.assign(new Error('request'), { status: 404 });
      case 'UI/View': assert.equal(url.searchParams.get('PageId'), id); views.push(id); return Response.json(getStage());
      case 'UI/Command': {
        writes.push(url.pathname);
        const body = JSON.parse(String(init?.body));
        assert.deepEqual([body.PageId, body.CommandId, body.ItemId, body.ClientLocale], [id, 'PageSave', null, 'en-US']);
        cfg.Object = JSON.parse(body.Data);
        return Response.json(getStage());
      }
      default: throw new Error('Unexpected request');
    }
  };
  const root = 'https://server.example/emby/';
  const a = embyAdmin(request, 'user', 'server', 'en-US', root), b = embyAdmin(request, 'user', 'server', 'en-US', root);
  const index = await a.loadAdminState();
  assert.equal(index.pages?.filter(page => page.value.startsWith('ui:')).length, 1);
  assert.deepEqual(index.pages?.slice(1).map(page => page.value), ['system', 'migration-inventory', 'counts', 'activity', 'logs', 'users', 'libraries', 'sessions', 'devices', 'keys', 'tasks', 'plugins', 'server', 'encoding', 'network', 'LiveTv', 'Branding']);
  assert.equal(index.pages?.find(page => page.value === 'encoding')?.labelKey, 'server:encoding');
  const translated = await b.loadAdminState(undefined, 'form', 'de-DE');
  assert.equal(translated.schema.sections[0]!.title, 'Servereinstellungen');
  assert.deepEqual(translated.pages?.map(item => item.value), index.pages?.map(item => item.value));
  assert.equal(translated.pages?.find(item => item.value === 'keys')?.label, 'API-Schlüssel');
  const key = index.pages![0]!.value;
  await b.loadAdminState(undefined, 'form', 'en-US');
  const second = await b.loadAdminState(key), first = await a.loadAdminState(key);
  const baseline = first.baselineSnapshot;
  assert.deepEqual(Object.keys(baseline), ['revision']);
  assert.doesNotMatch(JSON.stringify(first), /fixture-(?:password|credential|default|hidden|widget)/);
  await assert.rejects(a.loadAdminState('ui:rogue'), /forbidden/);
  assert.equal(views.length, 2);
  await assert.rejects(b.saveAdminState({ Enabled: true }, baseline), /configuration-changed/);
  await assert.rejects(a.performAdminAction('PageSave', {}, baseline), /forbidden/);
  await assert.rejects(a.saveAdminState({ Unknown: 9 }, baseline), /forbidden/);
  allowSave = false;
  await assert.rejects(a.saveAdminState({ Enabled: true }, baseline), /configuration-changed|forbidden/);
  allowSave = true;
  advertised = false;
  await assert.rejects(a.saveAdminState({ Enabled: true }, baseline), /configuration-changed/);
  advertised = true;
  admin = false;
  assert.equal(await currentAdmin(request, 'user', 'server'), false);
  await assert.rejects(b.saveAdminState({ Enabled: true }, second.baselineSnapshot), /forbidden/);
  await assert.rejects(a.loadAdminState(), /forbidden/);
  assert.deepEqual(writes, []);
});
