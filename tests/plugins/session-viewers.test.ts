import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, type AdminRequest } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';
import { accountProfile } from '../../packages/plugins/media-browser-profile.mjs';

const server = 'library', owner = 'a'.repeat(32), guest = 'b'.repeat(32), other = 'c'.repeat(32);
const pair = 'Sessions/room/User/' + guest;

function personalSetup(native: boolean) {
  const self = { Id: guest, Name: 'Pat', ServerId: server, Policy: { EnableUserPreferenceAccess: true, IsDisabled: false } };
  const screen = { Id: 'room', DeviceId: 'private-device', DeviceName: 'Lounge', Client: 'Panel', UserId: owner,
    ServerId: server, UserName: 'Host', IsActive: true, SupportsRemoteControl: true,
    AdditionalUsers: [{ UserId: other, UserName: 'Private guest' }],
    NowPlayingItem: { Id: 'movie', Name: 'Film' }, PlayState: { MediaSourceId: 'original', PositionTicks: 7 } };
  const state = { allowed: true, duplicate: false, revision: '"review"', reads: 0, ignoreLeave: false };
  const writes: [string, string | null][] = [];
  const request: AdminRequest = async (path, init) => {
    if (path === 'Users/' + guest) return Response.json(self);
    if (path === 'Sessions?deviceId=private-device') return Response.json(
      screen.AdditionalUsers.some(member => member.UserId === guest) ? [screen] : []);
    if (path === 'Sessions?controllableByUserId=' + guest) {
      state.reads++;
      return Response.json([...(state.allowed ? [screen] : []), ...(state.duplicate ? [screen] : []),
        { ...screen, Id: 'own', UserId: guest }, { ...screen, Id: 'local', DeviceId: 'phone' },
        { ...screen, Id: 'unknown', ServerId: 'other' }, { ...screen, Id: 'inactive', IsActive: false },
        { ...screen, Id: 'denied', SupportsRemoteControl: false }]);
    }
    assert.equal(path, pair);
    if (!init?.method || init.method === 'GET') {
      assert.equal(native, true);
      return Response.json({ Session: { ...screen, AdditionalUsers: screen.AdditionalUsers.filter(user => user.UserId === guest) },
        User: self }, { headers: { ETag: state.revision } });
    }
    writes.push([init.method, new Headers(init.headers).get('if-match')]);
    if (init.method === 'POST') screen.AdditionalUsers.push({ UserId: guest, UserName: self.Name });
    else if (!state.ignoreLeave) screen.AdditionalUsers = screen.AdditionalUsers.filter(user => user.UserId !== guest);
    return new Response(null, { status: 204 });
  };
  const profile = accountProfile(request, guest, server, { viewingDevice: 'phone',
    ...(native && { reviewConfiguration: configurationEditor(request) }) })!;
  const load = (page?: string, locale = 'en-US') => profile.loadAccountState!(page, locale);
  async function review() {
    const directory = await load('watch-together');
    assert.equal(directory.pages!.length, 1);
    const choice = directory.pages![0]!;
    const form = await load(choice.value);
    for (const page of [directory, form]) {
      assert.ok(validateUiSchema(page.schema).valid);
      assert.deepEqual(Object.keys(page.baselineSnapshot), ['revision']);
      for (const value of [guest, other, owner, 'private-device', 'Private guest', state.revision]) {
        assert.ok(!JSON.stringify(page).includes(value));
      }
    }
    const field = form.schema.sections[0]!.fields.find(field => field.kind === 'danger-action')!;
    assert.match(field.confirmMessage!, /Lounge.*Host.*Pat/);
    const submit = (values = {}) => profile.performAccountAction!(field.id, values, form.baselineSnapshot);
    return { field, submit, choice };
  }
  return { self, state, screen, writes, load, review, profile };
}

test('a personal viewer binds only their own history to a controllable screen without an account directory', async () => {
  for (const native of [true, false]) {
    const { state, screen, writes, load, review } = personalSetup(native);
    assert.deepEqual((await load()).pages, [{ value: 'watch-together', label: 'Watch together' }]);
    assert.equal(state.reads, 0);
    await assert.rejects(load('viewers:1'), /forbidden/);
    const join = await review();
    assert.equal(join.field.id, 'addViewer');
    await assert.rejects(join.submit({ userId: other }), /forbidden/);
    screen.PlayState.PositionTicks++;
    assert.equal((await join.submit()).outcome, 'completed');
    await assert.rejects(join.submit(), /configuration-changed/);
    assert.deepEqual(screen.AdditionalUsers.map(user => user.UserId), [other, guest]);
    const leave = await review();
    assert.match(leave.choice.label, /Sharing playback history/);
    assert.equal(leave.field.id, 'removeViewer');
    assert.equal((await leave.submit()).outcome, 'completed');
    assert.deepEqual(screen.AdditionalUsers.map(user => user.UserId), [other]);
    const tag = native ? state.revision : null;
    assert.deepEqual(writes, [['POST', tag], ['DELETE', tag]]);
    state.allowed = false;
    assert.deepEqual((await load('watch-together')).pages, []);
    await assert.rejects(load(join.choice.value), /configuration-changed/);
  }
});

test('changing language refreshes a personal confirmation and retires the previous review', async () => {
  const { load, review, writes, profile } = personalSetup(true);
  const { choice, submit } = await review();
  const form = await load(choice.value, 'zh-CN');
  const fields = form.schema.sections[0]!.fields;
  assert.equal(fields[0]!.label, '主观看账号');
  const action = fields.find(field => field.kind === 'danger-action')!;
  assert.equal(action.label, '加入此会话 · Pat');
  assert.ok(action.confirmMessage?.includes('Lounge'));
  assert.ok(action.confirmMessage?.includes('Pat'));
  await assert.rejects(submit(), /configuration-changed/);
  assert.deepEqual(writes, []);
  const result = await profile.performAccountAction!(action.id, {}, form.baselineSnapshot);
  assert.equal(result.message, '已添加观众。');
});

test('a successful leave without a change in the personal directory is never reported as verified', async () => {
  const { state, review, writes } = personalSetup(true);
  await (await review()).submit();
  state.ignoreLeave = true;
  const leave = await review();
  await assert.rejects(leave.submit(), /configuration-unverified/);
  await assert.rejects(leave.submit(), /configuration-changed/);
  assert.equal(writes.length, 2);
});

test('personal watch history changes stop after revocation, session replacement or a superseded review', async () => {
  for (const change of ['user', 'disable', 'grant', 'revision', 'duplicate', 'device', 'edition', 'page']) {
    const { state, self, screen, writes, review, load } = personalSetup(true);
    const { submit } = await review();
    if (change === 'user') self.Name = 'Replacement';
    if (change === 'disable') self.Policy.IsDisabled = true;
    if (change === 'grant') state.allowed = false;
    if (change === 'revision') state.revision = '"another"';
    if (change === 'duplicate') state.duplicate = true;
    if (change === 'device') screen.DeviceId = 'new';
    if (change === 'edition') screen.PlayState.MediaSourceId = 'alternate';
    if (change === 'page') await load();
    await assert.rejects(submit(), /configuration-changed|forbidden/, change);
    assert.deepEqual(writes, []);
  }
});

function setup(mode: 'native' | 'shared' | 'unavailable' = 'shared', local = false) {
  const people = ['Host', 'Pat', 'Cooper'].map((Name, i) => ({
    Id: [owner, guest, other][i]!, Name, ServerId: server, Policy: { IsDisabled: false, IsAdministrator: !i },
  }));
  const row = { Id: 'room', UserId: owner, UserName: 'Host', Client: 'Screen', DeviceId: 'private-device', DeviceName: 'Room',
    IsActive: true, ServerId: server, SupportsRemoteControl: !local,
    AdditionalUsers: [{ UserId: other, UserName: 'Cooper' }], NowPlayingItem: { Id: 'film', Name: 'Film' },
    PlayState: { MediaSourceId: 'cut', PlaySessionId: 'private-playback', PositionTicks: 10 } };
  const fixture = { allowed: true, duplicate: false, acknowledgeOnly: false, revision: '"v1"', lost: false, reads: 0 };
  const writes: [string, string, string | null][] = [];
  const request: AdminRequest = async (path, init) => {
    if (path === 'Sessions') return Response.json(fixture.duplicate ? [row, row] : [row]);
    if (path === 'Sessions?controllableByUserId=' + owner) return Response.json(fixture.allowed ? [row] : []);
    if (path === 'Users') { fixture.reads++; return Response.json(people); }
    assert.equal(path, pair);
    if (!init?.method || init.method === 'GET') {
      assert.equal(mode, 'native');
      return Response.json({ Session: row, User: people.find(p => p.Id === guest) }, { headers: { ETag: fixture.revision } });
    }
    writes.push([path, init.method, new Headers(init.headers).get('if-match')]);
    if (!fixture.acknowledgeOnly) {
      if (init.method === 'POST') row.AdditionalUsers.push({ UserId: guest, UserName: 'Pat' });
      else row.AdditionalUsers = row.AdditionalUsers.filter(p => p.UserId !== guest);
    }
    if (fixture.lost) throw Error('offline');
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, 'https://library.invalid/', {
    currentUser: owner, deviceId: local ? row.DeviceId : 'controller',
    viewerOptions: mode === 'unavailable' ? undefined : { server, review: mode === 'native' ? configurationEditor(request) : undefined },
  });
  async function open() {
    const list = await admin.loadAdminState('sessions');
    const group = await admin.loadAdminState(list.pages![0]!.value);
    assert.ok(validateUiSchema(group.schema).valid);
    assert.ok(!group.pages?.some(entry => entry.label.includes('Host')));
    const page = group.pages!.find(entry => entry.label.includes('Pat'))!;
    const form = await admin.loadAdminState(page.value);
    assert.ok(validateUiSchema(form.schema).valid);
    for (const hidden of [guest, row.DeviceId, row.PlayState.PlaySessionId, fixture.revision]) {
      assert.ok(!JSON.stringify([list, group, form]).includes(hidden));
    }
    const action = form.schema.sections[0]!.fields.find(field => field.kind === 'danger-action')!;
    assert.match(action.confirmMessage!, /Room.*Pat/);
    return { form, action: action.id, submit: () => admin.performAdminAction(action.id, {}, form.baselineSnapshot) };
  }
  return { admin, row, people, fixture, writes, open };
}

test('only a source supporting additional viewers offers the editor and loads accounts on demand', async () => {
  for (const mode of ['unavailable', 'shared'] as const) {
    const { admin, row, fixture } = setup(mode);
    assert.equal((await admin.loadAdminState('sessions')).pages?.length, mode === 'shared' ? 1 : undefined);
    fixture.duplicate = true;
    assert.equal((await admin.loadAdminState('sessions')).pages, undefined);
    fixture.duplicate = false;
    row.ServerId = 'other';
    assert.equal((await admin.loadAdminState('sessions')).pages, undefined);
    row.ServerId = server;
    fixture.allowed = false;
    assert.equal((await admin.loadAdminState('sessions')).pages, undefined);
    assert.equal(fixture.reads, 0);
    await assert.rejects(admin.loadAdminState('viewers:123'), /configuration-changed/);
  }
});

test('a session refresh preserves the destination only while it identifies the same viewer and device', async () => {
  const { admin, row, fixture } = setup();
  const sessions = async () => (await admin.loadAdminState('sessions')).pages?.[0]?.value;
  const page = await sessions();
  assert.ok(page);
  row.PlayState.PositionTicks++;
  assert.equal(await sessions(), page);
  assert.ok((await admin.loadAdminState(page)).pages?.length);
  row.DeviceName = 'New room';
  const renamed = await sessions();
  assert.ok(renamed && renamed !== page);
  await assert.rejects(admin.loadAdminState(page), /configuration-changed/);
  fixture.allowed = false;
  assert.equal(await sessions(), undefined);
  fixture.allowed = true;
  assert.notEqual(await sessions(), renamed);
  await assert.rejects(admin.loadAdminState(renamed), /configuration-changed/);
});

test('viewer actions bind one account to one device and preserve the other members on local and remote sessions', async () => {
  for (const mode of ['native', 'shared'] as const) for (const local of [false, true]) {
    const { admin, row, people, fixture, writes, open } = setup(mode, local);
    const { action, submit, form } = await open();
    assert.equal(action, 'addViewer');
    await assert.rejects(admin.performAdminAction(action, { userId: other }, form.baselineSnapshot), /forbidden/);
    await assert.rejects(admin.performAdminAction('removeViewer', {}, form.baselineSnapshot), /forbidden/);
    people.reverse();
    row.PlayState.PositionTicks++;
    const outcomes = await Promise.allSettled([submit(), submit()]);
    assert.equal(outcomes.filter(item => item.status === 'fulfilled').length, 1);
    await assert.rejects(submit(), /configuration-changed/);
    assert.deepEqual(row.AdditionalUsers.map(user => user.UserId), [other, guest]);
    const remove = await open();
    assert.equal(remove.action, 'removeViewer');
    assert.equal((await remove.submit()).outcome, 'completed');
    assert.deepEqual(row.AdditionalUsers.map(user => user.UserId), [other]);
    const header = mode === 'native' ? fixture.revision : null;
    assert.deepEqual(writes, [[pair, 'POST', header], [pair, 'DELETE', header]]);
  }
});

test('stale device, account, permission, playback or server revisions cannot share history', async () => {
  for (const change of ['user', 'disable', 'demote', 'switch', 'grant', 'revision', 'join', 'duplicate', 'device', 'page']) {
    const { admin, row, people, fixture, writes, open } = setup('native');
    const { submit } = await open();
    if (change === 'user') people[1]!.Name = 'New';
    if (change === 'disable') people[1]!.Policy.IsDisabled = true;
    if (change === 'demote') people[0]!.Policy.IsAdministrator = false;
    if (change === 'switch') row.PlayState.PlaySessionId += '2';
    if (change === 'grant') fixture.allowed = false;
    if (change === 'revision') fixture.revision = '"v2"';
    if (change === 'join') row.AdditionalUsers = [];
    if (change === 'duplicate') fixture.duplicate = true;
    if (change === 'device') row.DeviceId += '2';
    if (change === 'page') await admin.loadAdminState('sessions');
    await assert.rejects(submit(), /configuration-changed|forbidden/, change);
    assert.deepEqual(writes, []);
  }
});

test('a lost reply and a successful response without a membership change are both unverified and never replayed', async () => {
  for (const lost of [false, true]) {
    const { fixture, writes, open } = setup();
    const { submit } = await open();
    fixture.acknowledgeOnly = !lost;
    fixture.lost = lost;
    await assert.rejects(submit(), /configuration-unverified/);
    await assert.rejects(submit(), /configuration-changed/);
    assert.equal(writes.length, 1);
  }
});
