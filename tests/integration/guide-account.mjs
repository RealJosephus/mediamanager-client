import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

// Keep paid subscription traffic inside this fixture. The client talks only
// to the actual server and its installed guide plugin.
export function guideAccount() {
  const account = 'subscriber-' + randomUUID(), credential = randomUUID(), token = randomUUID();
  const subscriptions = [];
  const postal = 'K1A 0B1';
  async function service(input, init) {
    const url = new URL(input);
    assert.equal(url.origin, 'https://json.schedulesdirect.org');
    const endpoint = url.pathname.slice('/20141201'.length);
    if (endpoint === '/available/countries') return Response.json({
      ZZZ: [{ shortName: 'OLD', fullName: 'Out of service' }],
      North: [{ shortName: 'CAN', fullName: 'Canada' }],
    });
    if (endpoint === '/token') {
      const body = JSON.parse(init.body);
      assert.ok(body.username === account && body.password === createHash('sha1').update(credential).digest('hex'));
      return Response.json({ message: 'OK', token });
    }
    assert.ok(new Headers(init.headers).get('token') === token);
    if (endpoint === '/status') return Response.json({ systemStatus: [{ status: 'Online' }], lineups: [] });
    if (endpoint === '/headends') {
      assert.equal(url.searchParams.get('country'), 'CAN');
      assert.equal(url.searchParams.get('postalcode'), postal);
      return Response.json([{ lineups: [{ lineup: 'private-id', name: 'Local' }] }]);
    }
    if (endpoint === '/lineups') return Response.json({ lineups: subscriptions.map(lineup => ({ lineup })) });
    if (endpoint === '/lineups/private-id') {
      if (init.method !== 'PUT') return Response.json({ map: [], stations: [] });
      subscriptions.push('private-id');
      return Response.json({ code: 0 });
    }
    throw Error('Unexpected guide provider request.');
  }
  async function verify(owner, read) {
    const check = state => {
      assert.ok(validateUiSchema(state.schema).valid);
      for (const value of [credential, account, token, 'private-id', 'Out of service', postal]) {
        assert.ok(!JSON.stringify(state).includes(value), 'The plugin must keep account data private.');
      }
      return state;
    };
    const list = async () => check(await owner.loadAdminState('live-sources'));
    const page = (await list()).pages.find(item => item.label === 'Add Schedules Direct').value;
    const load = async () => check(await owner.loadAdminState(page));
    const act = async (view, id, inputs) => {
      const result = await owner.performAdminAction(id, inputs, view.baselineSnapshot);
      assert.equal(result.outcome, 'completed');
      assert.ok(!JSON.stringify(result).includes(credential));
    };
    const login = await load();
    await act(login, 'verifyAccount', { username: account, password: credential });
    const [saved] = (await read()).ListingProviders;
    assert.ok(saved.Username === account && saved.Password === credential);
    assert.deepEqual(subscriptions, []);
    const search = await load();
    await act(search, 'findLineups', { country: 'CAN', postal });
    const choice = await load();
    const field = choice.schema.sections.flatMap(section => section.fields).find(field => field.id === 'lineup');
    const lineup = field.options.find(choice => choice.label === 'Local').value;
    await act(choice, 'saveLineup', { lineup });
    await assert.rejects(act(choice, 'saveLineup', { lineup }), /configuration-changed/);
    const [guide] = (await read()).ListingProviders;
    assert.equal(guide.Id, saved.Id);
    assert.equal(guide.ListingsId, 'private-id');
    assert.equal(guide.Country, 'CAN');
    assert.equal(guide.ZipCode, postal);
    assert.deepEqual(subscriptions, ['private-id']);
    const index = await list();
    const edit = index.pages.find(item => item.label.startsWith('Schedules Direct')).value;
    const current = check(await owner.loadAdminState(edit));
    assert.equal(current.values.lineup, lineup);
    assert.equal(current.values.postal, '');
    assert.equal(current.values.password, '');
    await act(await list(), 'remove:ListingProviders:0', {});
    assert.deepEqual((await read()).ListingProviders, []);
  }
  return { service, verify };
}
