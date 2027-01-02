import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { accountProfile } from '../../packages/plugins/media-browser-profile.mjs';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const id = '1'.repeat(32), path = 'Users/' + id, server = 'library';
const original = { Id: id, Name: 'Alex', ServerId: server, Policy: { IsAdministrator: false, EnableUserPreferenceAccess: true },
  HasConfiguredPassword: true, HasPassword: true, Configuration: { PrivatePreference: 'internal' } };
const secret = { currentPassword: 'before', newPassword: 'after', repeatPassword: 'after' };
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

test('a session-only viewer can inspect their identity without receiving profile write capabilities', async () => {
  let disabled = false;
  const profile = accountProfile(async (target, init) => {
    assert.equal(target, path);
    assert.equal(init?.method, undefined);
    return Response.json({ ...original, Policy: { IsAdministrator: false, IsDisabled: disabled, EnableUserPreferenceAccess: false } });
  }, id, server, { viewingDevice: 'tv', sharingOnly: async () => true })!;
  const state = await profile.loadAccountState!();
  assert.ok(validateUiSchema(state.schema).valid);
  assert.equal(state.values.viewer, 'Alex');
  assert.deepEqual(state.pages?.map(row => row.value), ['watch-together']);
  await assert.rejects(profile.performAccountAction!('changePassword', secret, state.baselineSnapshot), /forbidden/);
  await assert.rejects(profile.readAccountImage!(state.baselineSnapshot, 'previewProfileImage'), /forbidden/);
  disabled = true;
  await assert.rejects(profile.loadAccountState!('watch-together'), /forbidden/);
});

test('administrators clear only the reviewed account and history type, with fresh identity and conditional writes', async () => {
  const owner = '2'.repeat(32);
  let user = original, tracks = true, search = false, conflict = false;
  const writes: string[] = [];
  const request: Parameters<typeof adminOperations>[0] = async (target, init) => {
    if (target === path) return Response.json(user, { headers: { ETag: '"reviewed-target"' } });
    assert.equal(init?.method, 'POST');
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get('If-Match'), '"reviewed-target"');
    writes.push(target);
    if (conflict) throw Object.assign(new Error('request'), { status: 412 });
    return new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid/', {
    currentUser: owner, reviewConfiguration: configurationEditor(request), async history() { return { tracks, search }; },
  });
  const open = () => editor.loadAdminState('user:' + id);
  const state = await open();
  assert.ok(validateUiSchema(state.schema).valid);
  const buttons = state.schema.sections.find(section => section.id === 'history')!.fields;
  assert.deepEqual(buttons.map(field => field.id), ['clearAudioSelections', 'clearSubtitleSelections']);
  assert.ok(buttons.every(field => field.confirmMessage?.includes(original.Name)));
  assert.doesNotMatch(JSON.stringify(state), /TrackSelections|reviewed-target/);
  const clear = (action: string, inputs = {}, snapshot = state.baselineSnapshot) =>
    editor.performAdminAction(action, inputs, snapshot);
  for (const input of [{ userId: owner }, { type: 'video' }, { path: 'System/Shutdown' }]) {
    await assert.rejects(clear('clearAudioSelections', input), /forbidden/);
  }
  search = true;
  await assert.rejects(clear('clearRecentSearches'), /forbidden/);
  tracks = false;
  await assert.rejects(clear('clearSubtitleSelections'), /configuration-changed/);
  tracks = true;
  for (const changes of [{ Id: owner }, { Name: 'Other' }, { ServerId: 'other' },
    { Policy: { ...original.Policy, IsAdministrator: true } }]) {
    user = { ...original, ...changes };
    await assert.rejects(clear('clearAudioSelections'), /configuration-changed/);
  }
  assert.deepEqual(writes, []);
  user = original;
  await clear('clearAudioSelections');
  await assert.rejects(clear('clearSubtitleSelections'), /configuration-changed/);
  const latest = (await open()).baselineSnapshot;
  conflict = true;
  await assert.rejects(clear('clearSubtitleSelections', {}, latest), /configuration-changed/);
  conflict = false;
  await assert.rejects(clear('clearSubtitleSelections', {}, latest), /configuration-changed/);
  await clear('clearRecentSearches', {}, (await open()).baselineSnapshot);
  assert.deepEqual(writes, [path + '/TrackSelections/audio/Delete', path + '/TrackSelections/subtitles/Delete',
    path + '/RecentlySearched/Delete']);
});

test('a personal password form rechecks the owner and permissions, consumes the review and never opens account administration', async () => {
  let user = original;
  const writes: unknown[] = [];
  const request: Parameters<typeof accountProfile>[0] = async (target, init) => {
    if (target === path) return Response.json(user);
    assert.equal(target, path + '/Password');
    assert.equal(init?.method, 'POST');
    writes.push(JSON.parse(String(init.body)));
    return new Response(null, { status: 204 });
  };
  for (const key of ['', '../id', '0'.repeat(32)]) assert.equal(accountProfile(request, key, server), undefined);
  assert.equal(accountProfile(request, id, ''), undefined);
  const profile = accountProfile(request, id, server)!;
  const load = profile.loadAccountState!, act = profile.performAccountAction!;
  await assert.rejects(load('users'), /forbidden/);
  const page = await load(undefined, 'zh-CN');
  assert.ok(validateUiSchema(page.schema).valid);
  assert.deepEqual(page.schema.sections.map(section => section.id), ['profileImage', 'password', 'reset']);
  assert.deepEqual(page.values, { currentPassword: '', newPassword: '', repeatPassword: '' });
  assert.deepEqual(Object.keys(page.baselineSnapshot), ['revision']);
  assert.doesNotMatch(JSON.stringify(page), /internal|enableuserpreferenceaccess|renameUser|1111111111111111/i);
  const other = await accountProfile(request, id, server)!.loadAccountState!();
  await assert.rejects(act('changePassword', secret, other.baselineSnapshot), /configuration-changed/);
  const stamp = page.baselineSnapshot;
  await assert.rejects(act('changePassword', secret, { ...stamp, page: 'user:' + id }), /configuration-changed/);
  for (const action of ['renameUser', 'deleteUser', 'createUser', 'deleteProfileImage']) {
    await assert.rejects(act(action, {}, stamp), /forbidden/);
  }
  await assert.rejects(act('changePassword', { ...secret, UserId: id }, stamp), /forbidden/);
  await assert.rejects(act('changePassword', { ...secret, repeatPassword: 'typo' }, stamp), /invalid-setting/);
  for (const change of [{ Id: '2'.repeat(32) }, { ServerId: 'other' }, { Name: 'Reassigned' }, { HasPassword: false },
    { HasConfiguredPassword: false }, { Policy: { ...original.Policy, IsAdministrator: true } },
    { Policy: { ...original.Policy, IsDisabled: true } }, { Policy: { ...original.Policy, EnableUserPreferenceAccess: false } }]) {
    user = { ...original, ...change };
    await assert.rejects(act('changePassword', secret, stamp), /configuration-changed|forbidden/);
  }
  assert.equal(writes.length, 0);
  await assert.rejects(load(), /forbidden/);
  user = original;
  const fresh = await load();
  await assert.rejects(act('changePassword', secret, stamp), /configuration-changed/);
  const changed = act('changePassword', secret, fresh.baselineSnapshot);
  await assert.rejects(act('resetPassword', {}, fresh.baselineSnapshot), /forbidden|configuration-changed/);
  assert.equal((await changed).outcome, 'completed');
  await assert.rejects(act('changePassword', secret, fresh.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(writes, [{ CurrentPw: 'before', NewPw: 'after' }]);
  user = { ...original, Policy: { IsAdministrator: true, EnableUserPreferenceAccess: false } };
  const elevated = await load();
  assert.ok(!elevated.schema.sections.some(group => group.id === 'reset'));
  await assert.rejects(act('resetPassword', {}, elevated.baselineSnapshot), /forbidden/);
  user = { ...original, HasConfiguredPassword: false };
  const blank = await load();
  assert.ok(!Object.hasOwn(blank.values, 'currentPassword'));
  await assert.rejects(act('changePassword', secret, blank.baselineSnapshot), /forbidden/);
  await act('changePassword', { newPassword: 'first', repeatPassword: 'first' }, blank.baselineSnapshot);
  assert.deepEqual(writes.at(-1), { CurrentPw: '', NewPw: 'first' });
  user = original;
  await act('resetPassword', {}, (await load()).baselineSnapshot);
  assert.deepEqual(writes.at(-1), { ResetPassword: true });
});

for (const conditional of [true, false]) test('personal images guard both sides of the read and recheck ' +
  (conditional ? 'the write precondition' : 'the POST delete route'), async () => {
  let tag: string | null = 'first', allowed = true, revoke = false;
  const writes: string[] = [];
  const request: Parameters<typeof accountProfile>[0] = async (target, init) => {
    if (target === path) return Response.json({ ...original, PrimaryImageTag: tag,
      Policy: { ...original.Policy, EnableUserPreferenceAccess: allowed } }, { headers: { ETag: '"review"' } });
    const image = path + '/Images/Primary';
    if (target.startsWith(image + '?')) {
      assert.equal(new URLSearchParams(target.split('?')[1]).get('Tag'), tag);
      if (revoke) allowed = false;
      return new Response(Buffer.from(png, 'base64'));
    }
    assert.equal(new Headers(init?.headers).get('If-Match'), conditional ? '"review"' : null);
    assert.equal(target, image + (init?.body || conditional ? '' : '/Delete'));
    assert.equal(init?.method, init?.body || !conditional ? 'POST' : 'DELETE');
    if (init?.body) assert.equal(init.body, png);
    writes.push(target);
    tag = init?.body ? 'uploaded' : null;
    return new Response(null, { status: 204 });
  };
  const profile = accountProfile(request, id, server, conditional ? { reviewConfiguration: configurationEditor(request) } : { postDeletes: true })!;
  const load = profile.loadAccountState!, act = profile.performAccountAction!, image = profile.readAccountImage!;
  const first = await load();
  revoke = true;
  await assert.rejects(image(first.baselineSnapshot, 'previewProfileImage'), /forbidden/);
  await assert.rejects(act('deleteProfileImage', {}, first.baselineSnapshot), /forbidden/);
  revoke = false; allowed = true; tag = 'another';
  await assert.rejects(act('deleteProfileImage', {}, first.baselineSnapshot), /configuration-changed/);
  assert.equal(writes.length, 0);
  await act('deleteProfileImage', {}, (await load()).baselineSnapshot);
  const empty = await load();
  await assert.rejects(image(empty.baselineSnapshot, 'previewProfileImage'), /forbidden/);
  const uploadProfileImage = 'data:image/png;base64,' + png;
  await act('uploadProfileImage', { uploadProfileImage }, empty.baselineSnapshot);
  const latest = await load();
  assert.equal(await image(latest.baselineSnapshot, 'previewProfileImage'), uploadProfileImage);
  assert.equal(writes.length, 2);
});

for (const conditional of [true, false]) test('personal history actions are bound to the reviewed owner and ' +
  (conditional ? 'a fresh account precondition' : 'the available server version'), async () => {
  let user = original, tracks = true, search = !conditional, failure = 0;
  const writes: string[] = [];
  const request: Parameters<typeof accountProfile>[0] = async (target, init) => {
    if (target === path) return Response.json(user, { headers: { ETag: '"current-owner"' } });
    assert.equal(init?.method, 'POST');
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get('If-Match'), conditional ? '"current-owner"' : null);
    writes.push(target);
    if (failure) throw Object.assign(new Error('lost-reply'), { status: failure });
    return new Response(null, { status: 204 });
  };
  const profile = accountProfile(request, id, server, {
    async history() { return { tracks, search }; },
    ...conditional && { reviewConfiguration: configurationEditor(request) },
  })!;
  const load = profile.loadAccountState!, act = profile.performAccountAction!;
  const audio = 'clearAudioSelections', subtitles = 'clearSubtitleSelections', recent = 'clearRecentSearches';
  const page = await load();
  assert.ok(validateUiSchema(page.schema).valid);
  const buttons = page.schema.sections.find(section => section.id === 'history')!.fields;
  assert.deepEqual(buttons.map(field => field.id), conditional ? [audio, subtitles] : [audio, subtitles, recent]);
  for (const field of buttons) {
    assert.equal(field.kind, 'danger-action');
    assert.match(field.confirmMessage ?? '', /Alex/);
  }
  const stamp = page.baselineSnapshot;
  for (const inputs of [{ userId: '2'.repeat(32) }, { type: 'video' }, { currentPassword: 'before' }]) {
    await assert.rejects(act(audio, inputs, stamp), /forbidden/);
  }
  if (conditional) await assert.rejects(act(recent, {}, stamp), /forbidden/);
  tracks = false;
  await assert.rejects(act(subtitles, {}, stamp), /configuration-changed/);
  tracks = true;
  for (const change of [{ Id: '2'.repeat(32) }, { ServerId: 'different' }, { Name: 'Alex 2' },
    { Policy: { ...original.Policy, EnableUserPreferenceAccess: false } }]) {
    user = { ...original, ...change };
    await assert.rejects(act(audio, {}, stamp), /forbidden|configuration-changed/);
  }
  user = original;
  assert.deepEqual(writes, []);
  const first = act(audio, {}, stamp);
  await assert.rejects(act(subtitles, {}, stamp), /forbidden|configuration-changed/);
  assert.equal((await first).outcome, 'completed');
  await assert.rejects(act(audio, {}, stamp), /configuration-changed/);
  const next = await load();
  failure = conditional ? 412 : 503;
  await assert.rejects(act(subtitles, {}, next.baselineSnapshot), conditional ? /configuration-changed/ : /lost-reply/);
  await assert.rejects(act(subtitles, {}, next.baselineSnapshot), /configuration-changed/);
  failure = 0;
  if (search) await act(recent, {}, (await load()).baselineSnapshot);
  assert.deepEqual(writes, [path + '/TrackSelections/audio/Delete', path + '/TrackSelections/subtitles/Delete',
    ...search ? [path + '/RecentlySearched/Delete'] : []]);
  tracks = search = false;
  const unavailable = await load();
  assert.ok(!unavailable.schema.sections.some(section => section.id === 'history'));
  await assert.rejects(act(audio, {}, unavailable.baselineSnapshot), /forbidden/);
});
