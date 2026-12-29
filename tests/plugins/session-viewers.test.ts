import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, type AdminRequest } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const server = 'library', owner = 'a'.repeat(32), guest = 'b'.repeat(32), other = 'c'.repeat(32);
const pair = 'Sessions/room/User/' + guest;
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
