import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { checkedActionDraftKeys } from '../../packages/app-state/src/admin-draft.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const base = 'LiveTv/ListingProviders';
const credentials = { username: 'secret-user', password: ' secret-password ' };
const postal = 'K1A 0B1';
const selection = { lineup: '1', all: false, tuners: ['0'] };
const location = { country: 'CAN', postal };
const hosts = [{ Id: 'private-tuner', Type: 'm3u', Url: 'https://private-host/secret-playlist', FriendlyName: 'Antenna' }];
const mapping = [{ Name: 'private-channel', Value: 'private-guide' }];

function setup(jellyfin = false) {
  const sources: Record<string, unknown>[] = [];
  const controls = { enabled: true, fail: '', countries: true, listings: true, stale: false };
  const writes: string[] = [];
  const calls: string[] = [];
  let version = 0;
  const request: import('../../packages/plugins/media-browser-admin.mjs').AdminRequest = async (path, init) => {
    calls.push(path);
    if (path === 'System/Info/Public') return Response.json({ Version: '10.11.0' });
    if (path === 'System/Configuration/livetv') return Response.json({ TunerHosts: hosts, ListingProviders: sources },
      { headers: { ETag: '"' + version + '"' } });
    if (path === 'LiveTv/TunerHosts/Types') return Response.json([{ Id: 'm3u' }]);
    if (path === base + '/Available') {
      assert.equal(jellyfin, false);
      return Response.json(controls.enabled ? [{ Id: 'SchedulesDirect' }] : []);
    }
    if (path === base + '/SchedulesDirect/Countries') {
      if (!controls.countries) throw Error('request');
      return Response.json({ ZZZ: [{ shortName: 'OLD', fullName: 'Not available' }],
        North: [{ shortName: 'USA', fullName: 'United States' }, { shortName: 'CAN', fullName: 'Canada' }] });
    }
    if (path.startsWith(base + '/Lineups?')) {
      const query = new URL(path, 'https://example.test/').searchParams;
      assert.equal(query.get('Id'), 'private-id');
      assert.equal(query.get('Country'), 'CAN');
      assert.equal(query.get('Location'), postal);
      if (controls.stale) sources[0]!.Extra = 17;
      return Response.json(controls.listings ? [
        { Id: 'private-A', Name: 'Cable' }, { Id: 'private-A', Name: 'Cable' }, { Id: 'private-B', Name: 'Local' },
      ] : []);
    }
    assert.ok([base + '?ValidateLogin=true', base + '?ValidateListings=true'].includes(path), path);
    assert.ok(init);
    assert.equal(init.method, 'POST');
    assert.equal(new Headers(init.headers).get('if-match'), jellyfin ? null : '"' + version + '"');
    writes.push(path);
    if (controls.fail === 'credentials') throw Object.assign(Error('unauthorized'), { status: 401 });
    if (controls.fail === 'conflict') throw Object.assign(Error('request'), { status: 412 });
    const data = JSON.parse(String(init.body));
    assert.equal(data.Type, 'SchedulesDirect');
    if (!data.Id) assert.equal(sources.length, 0);
    sources[0] = { ChannelMappings: mapping, Extra: 5, EnabledTuners: [], ...data, Id: 'private-id' };
    version++;
    if (controls.fail === 'lost') throw Error('interrupted');
    return Response.json(sources[0]);
  };
  const admin = adminOperations(request, 'https://example.test/', jellyfin ? {} :
    { listingCatalog: true, reviewConfiguration: configurationEditor(request) });
  const list = () => admin.loadAdminState('live-sources');
  async function load(page: string) {
    const view = await admin.loadAdminState(page);
    assert.ok(validateUiSchema(view.schema).valid);
    assert.deepEqual(checkedActionDraftKeys(view, true), view.actionDraftKeys);
    assert.deepEqual(Object.keys(view.baselineSnapshot), ['page', 'revision']);
    assert.doesNotMatch(JSON.stringify(view), /private-|secret-|K1A|Not available/);
    return view;
  }
  const act = (view: SourceAdminState, action: string, values: Record<string, unknown> = {}) =>
    admin.performAdminAction(action, values, view.baselineSnapshot);
  async function create() {
    const page = (await list()).pages!.find(item => item.label === 'Add Schedules Direct')!.value;
    const view = await load(page);
    assert.ok(view.schema.sections[0]!.fields.filter(field => field.kind === 'secret').length === 2);
    return { page, view };
  }
  return { sources, controls, writes, calls, list, load, act, create };
}

for (const jellyfin of [false, true]) test((jellyfin ? 'Jellyfin' : 'MediaManager') +
  ' uses native guide login and lineup actions without returning credentials, addresses or provider parameters', async () => {
  const { sources, calls, writes, create, load, act, list } = setup(jellyfin);
  const { page, view } = await create();
  await assert.rejects(act(view, 'verifyAccount', { ...credentials, Id: 'another' }), /forbidden/);
  await assert.rejects(act(view, 'verifyAccount', { username: '', password: 'test' }), /invalid-setting/);
  assert.equal((await act(view, 'verifyAccount', credentials)).outcome, 'completed');
  assert.equal(sources[0]!.Password, credentials.password);
  assert.equal(sources[0]!.Username, credentials.username);
  await assert.rejects(act(view, 'verifyAccount', credentials), /configuration-changed/);
  const search = await load(page);
  assert.equal(search.schema.sections[0]!.id, 'region');
  await assert.rejects(act(search, 'findLineups', { country: 'OLD', postal }), /invalid-setting/);
  assert.equal((await act(search, 'findLineups', location)).outcome, 'completed');
  const results = await load(page);
  assert.equal(results.values.country, 'CAN');
  assert.equal(results.values.postal, '');
  assert.equal(results.schema.sections[0]!.id, 'lineups');
  assert.deepEqual(results.schema.sections[0]!.fields[0]!.options?.map(option => option.label), ['Choose a lineup', 'Cable', 'Local']);
  await assert.rejects(act(results, 'saveLineup', { ...selection, lineup: 'private-B' }), /invalid-setting/);
  await assert.rejects(act(results, 'saveLineup', { ...selection, tuners: [] }), /invalid-setting/);
  await assert.rejects(act(results, 'saveLineup', { ...selection, all: true }), /forbidden/);
  assert.equal((await act(results, 'saveLineup', selection)).outcome, 'completed');
  assert.deepEqual(writes, [base + '?ValidateLogin=true', base + '?ValidateListings=true']);
  const saved = sources[0]!;
  assert.equal(saved.Country, 'CAN');
  assert.equal(saved.ZipCode, postal);
  assert.equal(saved.ListingsId, 'private-B');
  assert.deepEqual(saved.EnabledTuners, ['private-tuner']);
  assert.deepEqual(saved.ChannelMappings, mapping);
  assert.equal(saved.Extra, 5);
  assert.equal(calls.some(path => /secret-|[?&]pw=/i.test(path)), false);
  const reopened = (await list()).pages!.find(item => item.label.startsWith('Schedules Direct'))!.value;
  await assert.rejects(load(page), /configuration-changed/);
  const current = await load(reopened);
  assert.equal(current.values.lineup, '1');
  assert.deepEqual(current.values.tuners, ['0']);
  await assert.rejects(act(current, 'findLineups', { country: 'USA', postal: '' }), /invalid-setting/);
  await act(current, 'findLineups', { country: 'CAN', postal: '' });
  await act(await load(reopened), 'verifyAccount', { ...credentials, password: 'secret-replacement' });
  assert.deepEqual([...sources], [{ ...saved, Password: 'secret-replacement' }]);
  await act(await load(reopened), 'saveLineup', { lineup: '0', all: true });
  assert.equal(sources[0]!.ListingsId, 'private-A');
  assert.deepEqual(sources[0]!.EnabledTuners, []);
});

test('guide actions recheck source changes, lineup membership, active providers and the final configuration revision', async () => {
  const { controls, writes, create, load, act, list } = setup();
  const { page, view } = await create();
  controls.fail = 'credentials';
  assert.equal((await act(view, 'verifyAccount', credentials)).outcome, 'blocked');
  controls.fail = '';
  await act(view, 'verifyAccount', credentials);
  controls.countries = false;
  const outage = await load(page);
  assert.deepEqual(outage.schema.sections.map(section => section.id), ['directory', 'credentials']);
  controls.countries = true;
  await act(outage, 'retryCountries');
  const results = async () => {
    await act(await load(page), 'findLineups', location);
    return load(page);
  };
  const first = await results();
  controls.listings = false;
  await assert.rejects(act(first, 'saveLineup', selection), /configuration-changed/);
  const empty = await results();
  assert.ok(!empty.schema.sections.some(section => section.id === 'lineups'));
  controls.listings = true;
  const changed = await results();
  controls.stale = true;
  await assert.rejects(act(changed, 'saveLineup', selection), /configuration-changed/);
  controls.stale = false;
  const conflict = await results();
  controls.fail = 'conflict';
  await assert.rejects(act(conflict, 'saveLineup', selection), /configuration-changed/);
  await assert.rejects(act(conflict, 'saveLineup', selection), /configuration-changed/);
  const disabled = await results();
  controls.enabled = false;
  await assert.rejects(act(disabled, 'saveLineup', selection), /configuration-changed/);
  await assert.rejects(load(page), /configuration-changed/);
  assert.deepEqual((await list()).pages?.map(item => item.value), ['live-discover']);
  assert.equal(writes.length, 3);
});

test('losing a login response requires reopening the guide list before another create', async () => {
  const { controls, writes, create, load, act, list } = setup();
  const { page, view } = await create();
  controls.fail = 'lost';
  await assert.rejects(act(view, 'verifyAccount', credentials), /interrupted/);
  await assert.rejects(act(view, 'verifyAccount', credentials), /configuration-changed/);
  await assert.rejects(load(page), /configuration-changed/);
  const recovered = (await list()).pages!.find(item => item.label.startsWith('Schedules Direct'))!.value;
  assert.equal((await load(recovered)).schema.sections[0]!.id, 'region');
  assert.equal(writes.length, 1);
});
