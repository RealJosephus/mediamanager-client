import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { supportedLocaleCatalog } from '../../packages/i18n/src/index.ts';

const id = 'a'.repeat(32);
const schedule = 'policy.AccessSchedules', tags = 'policy.BlockedTags', unrated = 'policy.BlockUnratedItems';

test('folder, channel, deletion and device choices bind to the identifiers accepted by each account API', async () => {
  for (const reported of [false, true]) {
    const folder = 'b'.repeat(32), channel = 'c'.repeat(32), site = 'd'.repeat(32);
    const library = { Id: reported ? '7' : folder, Guid: folder, Name: 'Cinema', SubFolders: [
      { Id: '71', Guid: site, Path: 'North' }, { Id: '72', Path: 'South' },
    ] };
    const policy = { EnableAllFolders: true, EnabledFolders: [] as string[], EnableAllChannels: true, EnabledChannels: [] as string[],
      EnableAllDevices: true, EnabledDevices: ['previous-device'], EnableContentDeletion: false, EnableContentDeletionFromFolders: [] as string[],
      ...(reported && { ExcludedSubFolders: [folder + '_' + site] }) };
    const device = { Name: 'A device', CustomName: 'Lounge', AppName: 'TV', Id: 'device-key', ReportedDeviceId: 'original-key' };
    const writes: unknown[] = [];
    const source = adminOperations(async (path, init) => {
      if (path === 'Users/' + id) return Response.json({ Id: id, Name: 'Reader', Policy: policy, Configuration: { PlayDefaultAudioTrack: true } });
      if (reported && path === 'Library/SelectableMediaFolders') return Response.json([library, { IsUserAccessConfigurable: false }]);
      if (path === 'Library/MediaFolders?IsHidden=false') return Response.json({ Items: [library] });
      if (path === 'Channels') return Response.json({ Items: [{ Id: reported ? '8' : channel, Guid: channel, Name: 'Radio' }] });
      if (path === 'Devices') return Response.json({ Items: [device, { ...device, LastUserName: 'Second user' }] });
      assert.equal(path, 'Users/' + id + '/Policy');
      assert.equal(init?.method, 'POST');
      const body = JSON.parse(String(init.body));
      writes.push(body);
      Object.assign(policy, body);
      return new Response(null, { status: 204 });
    }, 'https://library.invalid', { access: { reportedIds: reported, subfolders: reported } });
    const edit = await source.loadAdminState('user:' + id);
    assert.ok(validateUiSchema(edit.schema).valid);
    assert.doesNotMatch(JSON.stringify(edit), /device-key|original-key|previous-device|LastUserName/);
    const field = (name: string) => edit.schema.sections.flatMap(group => group.fields).find(row => row.id === 'policy.' + name)!;
    assert.deepEqual(field('EnabledDevices').options?.map(row => row.label), ['Lounge · TV', 'Unavailable']);
    assert.deepEqual(field('EnableContentDeletionFromFolders').options?.map(row => row.label), ['Cinema', 'Radio']);
    if (reported) {
      assert.deepEqual(field('ExcludedSubFolders').options?.map(row => row.label), ['Cinema · North', 'Cinema · South']);
      assert.deepEqual(edit.values['policy.ExcludedSubFolders'], ['entry.0']);
    }
    const save = (extra: Record<string, unknown> = {}) => source.saveAdminState({
      'policy.EnableAllFolders': false, 'policy.EnabledFolders': [folder], 'policy.EnabledChannels': [channel],
      'policy.EnableAllChannels': false, 'policy.EnableContentDeletionFromFolders': [channel, folder],
      'policy.EnableAllDevices': false, 'policy.EnabledDevices': ['entry.0', 'entry.1'],
      ...(reported && { 'policy.ExcludedSubFolders': ['entry.0', 'entry.1'] }), ...extra,
    }, edit.baselineSnapshot);
    await assert.rejects(save({ 'policy.EnabledFolders': [channel] }), /invalid-setting/);
    await assert.rejects(save({ 'policy.EnabledDevices': ['original-key'] }), /invalid-setting/);
    await assert.rejects(save({ 'policy.EnabledDevices': ['entry.0', 'entry.0'] }), /invalid-setting/);
    policy.EnableAllFolders = false;
    await assert.rejects(save(), /configuration-changed/);
    policy.EnableAllFolders = true;
    device.CustomName = 'Study';
    await assert.rejects(save(), /configuration-changed/);
    device.CustomName = 'Lounge';
    assert.equal(writes.length, 0);
    const reviewed = await save();
    assert.equal(writes.length, 1);
    assert.deepEqual(policy.EnabledFolders, [folder]);
    assert.deepEqual(policy.EnabledChannels, [channel]);
    assert.deepEqual(policy.EnableContentDeletionFromFolders, [channel, folder]);
    assert.deepEqual(policy.EnabledDevices, [reported ? 'original-key' : 'device-key', 'previous-device']);
    if (reported) assert.deepEqual(policy.ExcludedSubFolders, [folder + '_' + site, folder + '_72']);
    assert.deepEqual(reviewed.values['policy.EnabledDevices'], ['entry.0', 'entry.1']);
  }
});

function fixture(dayGroups = true) {
  const row = { DayOfWeek: 'Monday', StartHour: 8.25, EndHour: 16, UserId: id };
  const policy = { AccessSchedules: [{ ...row, Private: 'opaque-a' }, { ...row, Private: 'opaque-b' }],
    BlockedTags: ['Restricted'], AllowedTags: ['All ages'], BlockUnratedItems: ['Book'], EnableAudioPlaybackTranscoding: false };
  const writes: unknown[] = [];
  const source = adminOperations(async (path, init) => {
    if (!init?.method) {
      if (path === 'Localization/ParentalRatings') return Response.json([{ Name: 'PG', Value: 8 }]);
      assert.equal(path, 'Users/' + id);
      return Response.json({ Id: id, Name: 'Reader', Policy: policy, Configuration: { PlayDefaultAudioTrack: true } });
    }
    assert.equal(path, 'Users/' + id + '/Policy');
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body));
    writes.push(body);
    Object.assign(policy, body);
    return new Response(null, { status: 204 });
  }, 'https://library.example/', { policy: { dayGroups, ...!dayGroups && { unrated: ['Movie', 'Book', 'Game'] } } });
  const load = (locale = 'en-US', hourCycle: 'h12' | 'h23' = 'h23') =>
    source.loadAdminState('user:' + id, undefined, locale, { hourCycle, formatLocale: 'en-US' });
  return { policy, load, writes, save: source.saveAdminState };
}

test('permission list updates retain the original server attributes through reordering and deletion', async () => {
  const { policy, load, writes, save } = fixture();
  const view = await load();
  const first = { row: 'row.0', day: 'Monday', start: '8.25', end: '16' };
  const second = { ...first, row: 'row.1' };
  assert.deepEqual(view.values[schedule], [first, second]);
  assert.doesNotMatch(JSON.stringify(view), /opaque-a|opaque-b|Private/);
  const commit = (input: unknown) => save({ [schedule]: input }, view.baselineSnapshot);
  for (const invalid of [[second, second], [{ ...first, row: 'row.2' }], [{ ...first, UserId: id }],
    [{ ...first, end: '8.25' }], [{ ...first, start: '20' }], [{ ...first, day: 'Unknown' }],
    [{ ...first, start: '-1' }], [{ ...first, end: '25' }], '[]']) await assert.rejects(commit(invalid), /invalid-setting/);
  await assert.rejects(save({ [tags]: [{ tag: ' ' }] }, view.baselineSnapshot), /invalid-setting/);
  await assert.rejects(save({ [unrated]: ['Game'] }, view.baselineSnapshot), /invalid-setting/);
  assert.equal(writes.length, 0);
  const original = structuredClone(policy.AccessSchedules[1]);
  const next = await save({ [schedule]: [{ ...second, day: 'Weekday' }, { row: '', day: 'Weekend', start: '0', end: '24' }],
    [tags]: [{ tag: ' New ' }], [unrated]: ['Movie', 'Book'] }, view.baselineSnapshot);
  assert.deepEqual(policy.AccessSchedules, [
    { ...original, DayOfWeek: 'Weekday' }, { DayOfWeek: 'Weekend', StartHour: 0, EndHour: 24 },
  ]);
  assert.deepEqual(policy.BlockedTags, ['New']);
  assert.deepEqual(policy.BlockUnratedItems, ['Movie', 'Book']);
  assert.deepEqual(policy.AllowedTags, ['All ages']);
  assert.equal(policy.EnableAudioPlaybackTranscoding, false);
  assert.doesNotMatch(JSON.stringify(next), /opaque-b/);
  policy.AccessSchedules[0]!.Private = 'someone-else';
  await assert.rejects(save({ [schedule]: [] }, next.baselineSnapshot), /configuration-changed/);
  assert.equal(writes.length, 1);
});

test('named rating levels and installed providers are bound to the reviewed account and catalog', async () => {
  const rating = 'policy.MaxParentalRating', login = 'policy.AuthenticationProviderId', reset = 'policy.PasswordResetProviderId';
  const policy = { MaxParentalRating: 12, MaxParentalSubRating: 1, AuthenticationProviderId: 'native.auth',
    PasswordResetProviderId: 'previous.reset', Custom: { Preserve: 1 } };
  const providers = [{ Id: 'native.auth', Name: 'Default' }, { Id: 'directory.auth', Name: 'Directory' }];
  const levels = [
    { Name: 'Unrated', RatingScore: null, Value: null },
    { Name: 'PG', RatingScore: { score: 12, subScore: 1 } },
    { Name: '12A', RatingScore: { score: 12, subScore: 2 } },
    { Name: 'Family', RatingScore: { score: 12, subScore: 1 } },
  ];
  let writes = 0;
  const session = adminOperations(async (path, init) => {
    if (path === 'Auth/Providers') return Response.json(providers);
    if (path === 'Auth/PasswordResetProviders') return Response.json([{ Name: 'New recovery', Id: 'replacement.reset' }]);
    if (path === 'Localization/ParentalRatings') return Response.json(levels);
    if (init?.method !== 'POST') {
      assert.equal(path, 'Users/' + id);
      return Response.json({ Name: 'Reader', Id: id, Configuration: { PlayDefaultAudioTrack: true }, Policy: policy });
    }
    assert.equal(path, 'Users/' + id + '/Policy');
    Object.assign(policy, JSON.parse(String(init.body)));
    writes++;
    return new Response(null, { status: 204 });
  }, 'https://library.example/');
  const load = (locale = 'en-US') => session.loadAdminState('user:' + id, undefined, locale);
  for (const { value } of supportedLocaleCatalog) {
    const form = await load(value);
    assert.ok(validateUiSchema(form.schema).valid);
    assert.doesNotMatch(JSON.stringify(form), /native\.auth|directory\.auth|previous\.reset|replacement\.reset/);
    assert.ok(!Object.hasOwn(form.values, 'policy.MaxParentalSubRating'));
    const fields = form.schema.sections.flatMap(section => section.fields);
    const options = fields.find(field => field.id === rating)?.options;
    assert.equal(options?.length, 3);
    assert.equal(options?.find(option => option.value === form.values[rating])?.label, 'PG / Family');
    if (!value.startsWith('en')) assert.notEqual(options?.[0]?.label, 'No rating limit');
    assert.equal(form.values[reset], 'current');
  }
  const form = await load();
  const save = (changes: Record<string, unknown>) => session.saveAdminState(changes, form.baselineSnapshot);
  await assert.rejects(save({ [login]: 'directory.auth' }), /invalid-setting/);
  await assert.rejects(save({ [rating]: 'rating.12.3' }), /invalid-setting/);
  await assert.rejects(save({ 'policy.MaxParentalSubRating': 2 }), /forbidden/);
  providers.reverse();
  await assert.rejects(save({ [login]: 'provider.1' }), /configuration-changed/);
  providers.reverse();
  policy.MaxParentalSubRating = 0;
  await assert.rejects(save({ [rating]: 'none' }), /configuration-changed/);
  policy.MaxParentalSubRating = 1;
  levels[2]!.Name = 'New scope';
  await assert.rejects(save({ [rating]: 'rating.12.2' }), /configuration-changed/);
  levels[2]!.Name = '12A';
  assert.equal(writes, 0);
  policy.Custom.Preserve = 2;
  const applied = await save({ [rating]: 'rating.12.2', [login]: 'provider.1', [reset]: 'provider.0' });
  assert.deepEqual(policy, { MaxParentalRating: 12, MaxParentalSubRating: 2, AuthenticationProviderId: 'directory.auth',
    PasswordResetProviderId: 'replacement.reset', Custom: { Preserve: 2 } });
  assert.equal(applied.values[rating], 'rating.12.2');
  assert.equal(applied.values[reset], 'New recovery');
  assert.ok(!applied.editableFields?.includes(reset));
  const cleared = await session.saveAdminState({ [rating]: 'none' }, applied.baselineSnapshot);
  assert.equal(cleared.values[rating], 'none');
  assert.equal(policy.MaxParentalRating, null);
  assert.equal(policy.MaxParentalSubRating, null);
  assert.equal(writes, 2);
});

test('score-only policies keep omission and do not invent subratings or unsupported provider endpoints', async () => {
  const policy: Record<string, unknown> = { BlockUnratedItems: [], IsAdministrator: true, AuthenticationProviderId: 'basic',
    PasswordResetProviderId: 'hidden', EnableRemoteAccess: true };
  const source = adminOperations(async (path, init) => {
    if (path === 'Auth/Providers') return Response.json([{ Name: 'Basic', Id: 'basic' }, { Name: 'Custom', Id: 'other' }]);
    if (path === 'Localization/ParentalRatings') return Response.json([{ Name: 'General', Value: 0 }, { Name: 'PG', Value: 8 }]);
    if (init?.method === 'POST') {
      assert.equal(path, 'Users/' + id + '/Policy');
      Object.assign(policy, JSON.parse(String(init.body)));
      return new Response(null, { status: 204 });
    }
    assert.equal(path, 'Users/' + id);
    return Response.json({ Id: id, Name: 'Operator', Configuration: { PlayDefaultAudioTrack: true }, Policy: policy });
  }, 'https://library.example/', { policy: { resetProviders: false, restrictAdminLogin: true } });
  const view = await source.loadAdminState('user:' + id);
  assert.equal(view.values['policy.MaxParentalRating'], 'none');
  assert.equal(view.values['policy.AuthenticationProviderId'], 'Basic');
  assert.ok(!view.editableFields?.includes('policy.AuthenticationProviderId'));
  assert.ok(!Object.hasOwn(view.values, 'policy.PasswordResetProviderId'));
  const fresh = await source.saveAdminState({ 'policy.EnableRemoteAccess': false }, view.baselineSnapshot);
  assert.ok(!Object.hasOwn(policy, 'MaxParentalRating'));
  const saved = await source.saveAdminState({ 'policy.MaxParentalRating': 'rating.0' }, fresh.baselineSnapshot);
  assert.equal(saved.values['policy.MaxParentalRating'], 'rating.0');
  assert.equal(policy.MaxParentalRating, 0);
  assert.ok(!Object.hasOwn(policy, 'MaxParentalSubRating'));
  assert.equal(policy.PasswordResetProviderId, 'hidden');
});

test('server days and local clock display stay independent of locale and device time zone', async () => {
  for (const full of [true, false]) {
    const { load } = fixture(full);
    for (const { value } of supportedLocaleCatalog) {
      for (const clock of ['h12', 'h23'] as const) {
        const view = await load(value, clock);
        assert.ok(validateUiSchema(view.schema).valid);
        const fields = view.schema.sections.flatMap(section => section.fields);
        const [days, start, end] = fields.find(field => field.id === schedule)!.columns!;
        assert.equal(days!.options?.length, full ? 10 : 7);
        assert.equal(start!.options?.find(item => item.value === '8.25')?.label, clock === 'h12' ? '08:15 AM' : '08:15');
        assert.equal(end!.options?.[0]?.value, '24');
        assert.equal(fields.find(field => field.id === unrated)?.options?.some(item => item.value === 'Game'), !full);
      }
    }
  }
});

test('server-generated schedule keys do not conceal a dropped interval, changed day or different owner', async () => {
  for (const result of ['renumber', 'duplicate', 'shift', 'reassign']) {
    const policy = { AccessSchedules: [] as Array<{ Id: number, UserId: string, DayOfWeek: string, StartHour: number, EndHour: number }> };
    const source = adminOperations(async (path, init) => {
      if (init?.method !== 'POST') {
        assert.equal(path, 'Users/' + id);
        return Response.json({ Id: id, Name: 'Reader', Policy: policy, Configuration: { PlayDefaultAudioTrack: true } });
      }
      assert.equal(path, 'Users/' + id + '/Policy');
      const [a, b] = JSON.parse(String(init.body)).AccessSchedules;
      policy.AccessSchedules = [{ ...b, Id: 125, UserId: id }, { ...a, Id: 126, UserId: id }];
      if (result === 'duplicate') policy.AccessSchedules[1] = { ...b, Id: 126, UserId: id };
      if (result === 'shift') policy.AccessSchedules[0]!.StartHour = 9;
      if (result === 'reassign') policy.AccessSchedules[1]!.UserId = 'c'.repeat(32);
      return new Response(null, { status: 204 });
    }, 'https://library.invalid');
    const form = await source.loadAdminState('user:' + id);
    const hours = { row: '', start: '8.5', end: '19' };
    const save = source.saveAdminState({ [schedule]: [{ ...hours, day: 'Monday' }, { ...hours, day: 'Friday' }] }, form.baselineSnapshot);
    if (result === 'renumber') {
      assert.deepEqual((await save).values[schedule], [
        { ...hours, day: 'Friday', row: 'row.0' }, { ...hours, day: 'Monday', row: 'row.1' },
      ]);
    } else await assert.rejects(save, /configuration-unverified/);
  }
});
