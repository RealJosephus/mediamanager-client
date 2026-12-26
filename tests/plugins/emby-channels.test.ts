import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { checkedActionDraftKeys } from '../../packages/app-state/src/admin-draft.ts';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';
import { adminOperations, type AdminRequest } from '../../packages/plugins/media-browser-admin.mjs';
import { channelManagement } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

function fixture() {
  const stations = Array.from({ length: 49 }, (_, i) => ({
    Type: 'ChannelManagementInfo', ServerId: 'server', Id: String(i + 1), ManagementId: 'opaque + / ' + (i + 1),
    Disabled: false, Name: 'Studio ' + (i + 1), TunerName: 'https://test.invalid/feed?token=private',
    ListingsChannelName: i ? '' : 'News', ListingsChannelId: i ? '' : 'source + & 0', ListingsProviderId: i ? '' : 'opaque.provider',
    ChannelMappingStatus: i ? 'Unmapped' : 'AutoMapped',
  }));
  const channels = [{ Id: 'source + & 0', Name: 'News' }, { Id: 'source + & 1', Name: 'Arts &amp; culture' }];
  const control = { admin: true, fail: false, replace: false, hide: false, drop: false, writes: 0 };
  const page = embyAdmin(async (path, init) => {
    const { pathname, searchParams } = new URL(path, 'https://fixture.invalid/');
    if (init?.method === 'POST') {
      control.writes++;
      if (pathname === '/LiveTv/ChannelMappings') {
        assert.match(new Headers(init.headers).get('Content-Type')!, /^application\/x-www-form-urlencoded/);
        const form = new URLSearchParams(String(init.body));
        const entry = stations.find(item => item.ManagementId === form.get('tunerChannelId'))!;
        const channel = channels.find(row => row.Id === form.get('providerChannelId'));
        entry.ListingsProviderId = form.get('providerId')!;
        assert.equal(entry.ListingsProviderId, channel ? 'opaque.provider' : 'none');
        entry.ListingsChannelId = channel?.Id ?? '';
        entry.ListingsChannelName = channel?.Name ?? '';
        entry.ChannelMappingStatus = channel ? 'ManuallyMapped' : 'Unmapped';
        return Response.json(entry);
      }
      const [, item, action] = /^\/LiveTv\/Manage\/Channels\/(\d+)\/(Disabled|SortIndex)$/.exec(pathname)!;
      const index = stations.findIndex(row => row.Id === item);
      const entry = stations[index]!;
      assert.equal(searchParams.get('ManagementId'), entry.ManagementId);
      if (action === 'Disabled') {
        const disabled = searchParams.get('Disabled') === 'true';
        if (!control.drop) entry.Disabled = disabled;
        if (control.fail) throw Error('transport');
        return Response.json({ ...entry, Disabled: disabled });
      }
      stations.splice(index, 1);
      stations.splice(Number(searchParams.get('NewIndex')), 0, entry);
      return new Response(null, { status: 204 });
    }
    switch (pathname) {
      case '/Users/admin': return Response.json({ Id: 'admin', ServerId: 'server', Policy: { IsAdministrator: control.admin } });
      case '/LiveTv/TunerHosts/Types':
      case '/LiveTv/ListingProviders/Available': return Response.json([]);
      case '/System/Configuration/livetv': return Response.json({ TunerHosts: [{ Type: 'm3u', Id: 'opaque.tuner' }] });
      case '/LiveTv/Manage/Channels': {
        if (control.hide) throw Object.assign(Error('request'), { status: 404 });
        const start = Number(searchParams.get('StartIndex')), limit = Number(searchParams.get('Limit'));
        const status = searchParams.get('ChannelMappingStatus');
        assert.equal(searchParams.get('SortBy'), 'DefaultChannelOrder');
        const all = stations.map((row, i) => ({ ...row, SortIndexNumber: i })).filter(row => !status || row.ChannelMappingStatus === status);
        return Response.json({ Items: all.slice(start, start + limit), TotalRecordCount: all.length });
      }
      case '/LiveTv/ListingProviders':
        assert.ok(stations.some(item => item.Id === searchParams.get('ChannelId')));
        return Response.json([{ Id: 'opaque.provider', Name: 'Test guide', Path: 'private/guide.xml' }]);
      case '/LiveTv/ChannelMappingOptions':
        assert.equal(searchParams.get('ProviderId'), 'opaque.provider');
        return Response.json({ ProviderChannels: channels });
      default: {
        const id = /^\/Users\/admin\/Items\/(\d+)$/.exec(pathname)?.[1];
        const entry = stations.find(row => row.Id === id);
        if (!entry || entry.Disabled) throw Error('Unexpected request ' + path);
        assert.equal(searchParams.get('Fields'), 'ChannelMappingInfo');
        return Response.json({ ...entry, Type: 'TvChannel', ManagementId: control.replace ? 'other' : entry.ManagementId });
      }
    }
  }, 'admin', 'server', 'zh-CN', 'https://fixture.invalid/emby/');
  async function load(key: string, filter?: string) {
    const state = await page.loadAdminState(key, undefined, undefined, undefined, filter ? { mapping: filter } : undefined);
    const parsed = validateUiSchema(state.schema);
    assert.ok(parsed.valid, JSON.stringify(parsed));
    assert.deepEqual(Object.keys(state.baselineSnapshot), ['revision']);
    assert.doesNotMatch(JSON.stringify(state), /opaque|source \+|private|fixture\.invalid/);
    return state;
  }
  const act = (state: SourceAdminState, id: string, values = {}) => page.performAdminAction(id, values, state.baselineSnapshot);
  return { load, act, control, stations, channels };
}

test('Emby manages channel visibility, absolute order and provider assignments through detached action tickets', async () => {
  const { load, act, control, stations } = fixture();
  const sources = await load('live-sources');
  const list = sources.pages!.find(row => row.value === 'live-channels')!;
  assert.equal(list.label, '管理频道');
  const first = await load(list.value);
  assert.equal(first.values.summary, '1–48 / 49');
  assert.equal(first.query?.results, 'channels');
  const more = first.pages!.at(-1)!;
  assert.equal(more.carryQuery, true);
  const last = await load(more.value);
  assert.equal(last.values.summary, '49–49 / 49');
  const link = (await load(list.value)).pages![0]!.value;
  const row = () => load(link);
  const initial = await row();
  await act(initial, 'down');
  assert.equal(stations[1]!.Id, '1');
  await assert.rejects(act(initial, 'down'), /configuration-changed/);
  await act(await row(), 'up');
  await act(await row(), 'disable');
  const disabled = await row();
  assert.equal(disabled.pages?.length, 0);
  assert.equal(disabled.values.status, '已禁用');
  await act(disabled, 'enable');
  const guide = (await row()).pages![0]!;
  assert.ok(guide.label.includes('Test guide'));
  const selection = await load(guide.value);
  assert.equal(selection.values.guideChannel, 'option.0');
  assert.equal(selection.schema.sections[0]!.fields.find(field => field.id === 'guideChannel')?.options?.[1]?.label, 'Arts & culture');
  await act(selection, 'mapChannel', { guideChannel: 'option.1' });
  assert.equal(stations[0]!.ListingsChannelId, 'source + & 1');
  await act(await load(guide.value), 'mapChannel', { guideChannel: 'option.1' });
  assert.equal(control.writes, 5);
  const filtered = await load(list.value, 'manual');
  assert.equal(filtered.pages?.length, 1);
  const station = await load(filtered.pages![0]!.value);
  assert.ok(!station.schema.sections[0]!.fields.some(field => field.id === 'down'));
  await act(station, 'unmap');
  assert.equal(stations[0]!.ListingsProviderId, 'none');
  assert.equal(stations[0]!.ListingsChannelId, '');
  assert.equal((await load(list.value, 'manual')).pages?.length, 0);
  assert.equal((await load(list.value, 'unmapped')).values.summary, '1–48 / 49');
  await assert.rejects(load(list.value, 'forged'), /invalid-setting/);
});

test('Emby rejects changed station assignments and shifted guide choices and never repeats a lost POST', async () => {
  const { load, act, control, channels, stations } = fixture();
  control.hide = true;
  assert.ok(!(await load('live-sources')).pages?.some(page => page.value === 'live-channels'));
  control.hide = false;
  const station = (await load('live-channels')).pages![0]!.value;
  const row = () => load(station);
  const start = await row();
  control.admin = false;
  await assert.rejects(act(start, 'disable'), /forbidden/);
  control.admin = true;
  control.replace = true;
  await assert.rejects(act(start, 'disable'), /configuration-changed/);
  control.replace = false;
  const guide = (await row()).pages![0]!.value;
  const before = await load(guide);
  checkedActionDraftKeys(before, true);
  channels.reverse();
  await assert.rejects(act(before, 'mapChannel', { guideChannel: 'option.1' }), /configuration-changed/);
  const fresh = await load(guide);
  assert.notEqual(fresh.actionDraftKeys?.guideChannel, before.actionDraftKeys?.guideChannel);
  await assert.rejects(act(fresh, 'mapChannel', { guideChannel: 'source + & 1' }), /forbidden/);
  await assert.rejects(act(await row(), 'up'), /forbidden/);
  const changed = await row();
  stations[0]!.ManagementId = 'opaque new owner';
  await assert.rejects(act(changed, 'disable'), /configuration-changed/);
  stations[0]!.ManagementId = 'opaque + / 1';
  assert.equal(control.writes, 0);
  control.fail = true;
  const previous = await row();
  await assert.rejects(act(previous, 'disable'), /transport/);
  await assert.rejects(act(previous, 'disable'), /configuration-changed/);
  assert.equal(control.writes, 1);
  control.fail = false;
  control.drop = true;
  await assert.rejects(act(await row(), 'enable'), /configuration-changed/);
  assert.equal(control.writes, 2);
});

test('a management key edits channels without a user library and cannot reuse a stale guide revision', async () => {
  const station = { Id: '42', Type: 'ChannelManagementInfo', ServerId: 'server', ManagementId: 'opaque.assignment',
    Disabled: false, SortIndexNumber: 0, Name: 'Studio', ListingsProviderId: 'opaque.guide', ListingsChannelId: 'opaque.one' };
  let revision = '"live-1"';
  const attempts: string[] = [];
  const request: AdminRequest = async (path, init) => {
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [] }, { headers: { ETag: revision } });
    if (path.startsWith('emby/LiveTv/Manage/Channels?')) return Response.json({ Items: [station], TotalRecordCount: 1 });
    if (path === 'emby/LiveTv/ListingProviders?ChannelId=42') return Response.json([{ Id: 'opaque.guide', Name: 'Guide' }]);
    if (path === 'emby/LiveTv/ChannelMappingOptions?ProviderId=opaque.guide') return Response.json({ ProviderChannels: [
      { Id: 'opaque.one', Name: 'News' }, { Id: 'opaque.two', Name: 'Concerts' },
    ] });
    assert.equal(path, 'emby/LiveTv/ChannelMappings');
    assert.equal(init?.method, 'POST');
    const tag = new Headers(init.headers).get('if-match')!;
    attempts.push(tag);
    if (tag !== revision) throw Object.assign(Error('conflict'), { status: 412 });
    const value = JSON.parse(String(init.body));
    assert.deepEqual(value, { providerId: 'opaque.guide', tunerChannelId: 'opaque.assignment', providerChannelId: 'opaque.two' });
    station.ListingsChannelId = value.providerChannelId;
    return Response.json(station);
  };
  const admin = adminOperations(request, 'https://fixture.invalid/', { channelManagement: channelManagement(request, 'server') });
  const inventory = await admin.loadAdminState('live-channels');
  const item = await admin.loadAdminState(inventory.pages![0]!.value);
  const open = () => admin.loadAdminState(item.pages![0]!.value);
  const save = (state: SourceAdminState) => admin.performAdminAction('mapChannel', { guideChannel: 'option.1' }, state.baselineSnapshot);
  const initial = await open();
  assert.doesNotMatch(JSON.stringify(initial), /opaque|live-1/);
  revision = '"live-2"';
  await assert.rejects(save(initial), /configuration-changed/);
  await assert.rejects(save(initial), /configuration-changed/);
  assert.equal(station.ListingsChannelId, 'opaque.one');
  const current = await open();
  assert.equal((await save(current))?.outcome, 'completed');
  assert.deepEqual(attempts, ['"live-1"', '"live-2"']);
  assert.equal((await open()).values.guideChannel, 'option.1');
});
