import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { supportedLocaleCatalog } from '../../packages/i18n/src/index.ts';

const id = 'a'.repeat(32);
const schedule = 'policy.AccessSchedules', tags = 'policy.BlockedTags', unrated = 'policy.BlockUnratedItems';

function fixture(dayGroups = true) {
  const row = { DayOfWeek: 'Monday', StartHour: 8.25, EndHour: 16, UserId: id };
  const policy = { AccessSchedules: [{ ...row, Private: 'opaque-a' }, { ...row, Private: 'opaque-b' }],
    BlockedTags: ['Restricted'], AllowedTags: ['All ages'], BlockUnratedItems: ['Book'], EnableAudioPlaybackTranscoding: false };
  const writes: unknown[] = [];
  const source = adminOperations(async (path, init) => {
    if (!init?.method) {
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
