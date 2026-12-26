import assert from 'node:assert/strict';
import test from 'node:test';
import { isInputField, isUiFieldVisible, validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { checkedActionDraftKeys } from '../../packages/app-state/src/admin-draft.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';

function inputs(state: SourceAdminState, id: string, changes: Record<string, unknown> = {}) {
  const section = state.schema.sections.find(section => section.id === id)!;
  const draft = { ...state.values, ...Object.fromEntries(Object.entries(changes).map(([field, value]) => [id + ':' + field, value])) };
  return Object.fromEntries(section.fields.filter(field => isInputField(field) && isUiFieldVisible(field, draft))
    .map(field => [field.id, draft[field.id]]));
}

test('Jellyfin creation fields follow each version of TunerHostInfo', async () => {
  for (const [Version, shared, nativeRate] of [
    ['10.9.11', false, false], ['10.10.0', true, false], ['10.11.0', true, true], ['13.0.0', true, true],
  ] as const) {
    const session = adminOperations(async path => {
      if (path === 'System/Info/Public') return Response.json({ Version });
      if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [] });
      assert.equal(path, 'LiveTv/TunerHosts/Types');
      return Response.json([{ Id: 'm3u' }, { Id: 'hdhomerun' }]);
    }, 'https://library.example/');
    const state = await session.loadAdminState('live-sources');
    assert.ok(validateUiSchema(state.schema).valid);
    for (const key of ['AllowFmp4TranscodingContainer', 'AllowStreamSharing', 'FallbackMaxStreamingBitrate']) {
      assert.equal(Object.hasOwn(state.values, 'TunerHosts:m3u:' + key), shared);
    }
    assert.equal(Object.hasOwn(state.values, 'TunerHosts:hdhomerun:FallbackMaxStreamingBitrate'), shared);
    assert.equal(Object.hasOwn(state.values, 'TunerHosts:m3u:ReadAtNativeFramerate'), nativeRate);
    assert.equal(state.values['TunerHosts:m3u:IgnoreDts'], true);
  }
});

test('live sources revalidate files by editor, path type and form revision before changing private locations', async () => {
  const file = '/TV/News & film.m3u';
  const row = { Id: 'tuner', Type: 'm3u', Url: 'https://private.example/?key=secret', UserAgent: 'private-agent', TunerCount: 1 };
  let present = true, writes = 0, invalidate = false;
  const session = adminOperations(async (path, init) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: [row] });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }, { Id: 'hdhomerun' }]);
    if (path === 'Environment/Drives') return Response.json([{ Type: 'Directory', Path: '/TV' }]);
    if (path.startsWith('Environment/DirectoryContents?')) {
      assert.deepEqual(Object.fromEntries(new URLSearchParams(path.split('?')[1])), {
        path: '/TV', includeFiles: 'true', includeDirectories: 'true',
      });
      return Response.json([{ Type: 'File', Name: 'News & film.m3u', Path: file }]);
    }
    if (path === 'Environment/ValidatePath') {
      assert.deepEqual(JSON.parse(String(init?.body)), { Path: file, IsFile: true, ValidateWritable: false });
      if (invalidate) row.TunerCount++;
      return new Response(null, { status: present ? 204 : 404 });
    }
    assert.equal(path, 'LiveTv/TunerHosts');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { ...row, Url: file });
    writes++;
    Object.assign(row, body);
    return Response.json(row);
  }, 'https://library.example/');
  const key = 'TunerHosts:0', field = key + ':serverFile';
  const load = async () => {
    const view = await session.loadAdminState('live-sources');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.doesNotMatch(JSON.stringify(view), /private|secret[=]|News & film/);
    const keys = checkedActionDraftKeys(view, true);
    assert.ok(keys?.[key + ':useServerFile']);
    assert.ok(keys?.[field]);
    assert.equal(keys?.[key + ':Url'], undefined);
    return view;
  };
  let view = await load();
  const browse = (id: string, parent?: string) => session.browseAdminDirectory(view.baselineSnapshot, id, parent);
  const submit = (value: string, extra = {}) => session.performAdminAction('save:' + key,
    { ...inputs(view, key, { useServerFile: true, serverFile: value }), ...extra }, view.baselineSnapshot);
  await assert.rejects(browse('TunerHosts:hdhomerun:serverFile'), /forbidden/);
  await assert.rejects(browse(key + ':Url'), /forbidden/);
  await assert.rejects(submit(''), /invalid-setting/);
  await assert.rejects(submit(file), /forbidden/);
  await browse('ListingProviders:xmltv:serverFile');
  await browse('ListingProviders:xmltv:serverFile', '/TV');
  await assert.rejects(submit(file), /forbidden/);
  await browse(field);
  await assert.rejects(submit('/TV'), /forbidden/);
  await browse(field, '/TV');
  await assert.rejects(submit(file, { [key + ':Url']: 'https://private.example/' }), /forbidden/);
  present = false;
  await assert.rejects(submit(file), /file-unavailable/);
  present = true;
  invalidate = true;
  await assert.rejects(submit(file), /configuration-changed/);
  invalidate = false;
  const old = view.baselineSnapshot;
  view = await load();
  await assert.rejects(session.browseAdminDirectory(old, field), /configuration-changed/);
  await assert.rejects(submit(file), /forbidden/);
  assert.equal(writes, 0);
  await browse(field);
  await browse(field, '/TV');
  assert.equal((await submit(file)).outcome, 'completed');
  assert.equal(row.Url, file);
  await assert.rejects(submit(file), /configuration-changed/);
  await assert.rejects(browse(field), /configuration-changed/);
  await load();
  assert.equal(writes, 1);
});

test('discovery deduplicates responses and checks the physical device again before posting', async () => {
  const device = { Type: 'hdhomerun', DeviceId: 'private-id', Url: 'http://private-host/', FriendlyName: 'North',
    TunerCount: 2, Id: 'untrusted-id', AllowHWTranscoding: true, ImportFavoritesOnly: false, FallbackMaxStreamingBitrate: 35000000 };
  const duplicate = { ...device, DeviceId: 'PRIVATE-ID' };
  const other = { ...device, DeviceId: 'private-alt', Url: 'http://private-alt/', FriendlyName: 'http://private-alt/' };
  let scan = [device, duplicate, other];
  const tuners: Record<string, unknown>[] = [];
  let active = true;
  const session = adminOperations(async (path, init) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: tuners, ListingProviders: [] });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json(active ? [{ Id: 'hdhomerun' }] : []);
    if (path === 'LiveTv/Tuners/Discover?NewDevicesOnly=true') return Response.json(scan);
    assert.equal(path, 'LiveTv/TunerHosts');
    const body = JSON.parse(String(init?.body));
    assert.deepEqual(body, { Type: 'hdhomerun', DeviceId: device.DeviceId, Url: device.Url, FriendlyName: 'Roof',
      TunerCount: 2, ImportFavoritesOnly: true, AllowHWTranscoding: true, FallbackMaxStreamingBitrate: 35000000 });
    const saved = { ...body, Id: 'server-assigned' };
    tuners.push(saved);
    return Response.json(saved);
  }, 'https://library.example/');
  const discover = async () => {
    const view = await session.loadAdminState('live-discover');
    assert.doesNotMatch(JSON.stringify(view), /private-|untrusted/);
    assert.ok(validateUiSchema(view.schema).valid);
    assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
    return view;
  };
  const key = 'TunerHosts:device-0';
  const save = (view: SourceAdminState, extra = {}) => session.performAdminAction('save:' + key,
    { ...inputs(view, key, { FriendlyName: 'Roof', ImportFavoritesOnly: true }), ...extra }, view.baselineSnapshot);
  const index = await session.loadAdminState('live-sources');
  assert.equal(index.values['TunerHosts:hdhomerun:AllowHWTranscoding'], false);
  assert.ok(index.pages?.some(page => page.value === 'live-discover'));
  const view = await discover();
  assert.equal(view.schema.sections.length, 2);
  assert.match(view.schema.sections[0]!.title!, /North/);
  const draftKey = view.actionDraftKeys![key + ':FriendlyName'];
  await assert.rejects(save(view, { [key + ':Url']: 'https://different.example/' }), /forbidden/);
  scan = [{ ...device, Url: 'http://different.example/' }];
  await assert.rejects(save(view), /configuration-changed/);
  scan = [other, device];
  const reordered = await discover();
  assert.equal(reordered.actionDraftKeys!['TunerHosts:device-1:FriendlyName'], draftKey);
  active = false;
  await assert.rejects(save(reordered), /configuration-changed/);
  active = true;
  scan = [device];
  const current = await discover();
  tuners.push({ ...device, Id: 'existing', DeviceId: 'PRIVATE-ID' });
  await assert.rejects(save(current), /configuration-changed/);
  tuners.length = 0;
  const last = await discover();
  await save(last);
  await assert.rejects(save(last), /configuration-changed/);
  assert.equal((await discover()).schema.sections[0]!.fields[0]!.statusKey, 'server:noEntries');
  assert.equal(tuners.length, 1);
});

test('native templates, legacy discovery and referrer edits keep request headers private', async () => {
  const tuners: Record<string, unknown>[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: tuners });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }]);
    if (path === 'LiveTv/Tuners/Discvover?NewDevicesOnly=true') return Response.json([]);
    if (path === 'LiveTv/TunerHosts/Default/m3u') return Response.json({ Type: 'm3u', Referrer: null,
      ReadAtNativeFramerate: false, TunerCount: 3, FallbackMaxStreamingBitrate: 28000000 });
    assert.equal(path, 'LiveTv/TunerHosts');
    const saved = { Id: 'saved', ...JSON.parse(String(init?.body)) };
    tuners[0] = saved;
    return Response.json(saved);
  }, 'https://library.example/', { tunerDefaults: true, legacyDiscovery: true });
  const load = async () => {
    const state = await session.loadAdminState('live-sources');
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /private-/);
    return state;
  };
  assert.equal((await session.loadAdminState('live-discover')).schema.sections[0]!.id, 'empty');
  const create = await load();
  const key = 'TunerHosts:m3u';
  assert.equal(create.values[key + ':TunerCount'], 3);
  assert.equal(create.values[key + ':ReadAtNativeFramerate'], false);
  assert.equal(create.values[key + ':FallbackMaxStreamingBitrate'], 28000000);
  const Referrer = 'https://example.test/?access=private-referrer';
  await session.performAdminAction('save:' + key, inputs(create, key, { Url: 'private-path', Referrer }), create.baselineSnapshot);
  assert.equal(tuners[0]!.Referrer, Referrer);
  const edit = async (changes: Record<string, unknown>) => {
    const state = await load();
    return session.performAdminAction('save:TunerHosts:0', inputs(state, 'TunerHosts:0', changes), state.baselineSnapshot);
  };
  await edit({ TunerCount: 4 });
  assert.equal(tuners[0]!.Referrer, Referrer);
  await assert.rejects(edit({ clearReferrer: true, Referrer }), /invalid-setting/);
  await edit({ clearReferrer: true });
  assert.equal(tuners[0]!.Referrer, null);
  assert.equal(tuners[0]!.Url, 'private-path');
  assert.equal(tuners[0]!.TunerCount, 4);
});
