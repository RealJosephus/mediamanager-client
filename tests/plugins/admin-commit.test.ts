import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const address = 'https://library.example/subpath';
const id = 'a'.repeat(32);

test('overview and full server settings require a matching readback even after a successful HTTP response', async () => {
  for (const page of [undefined, 'server']) {
    let writes = 0;
    const config = { ServerName: 'Cinema', MinResumePct: 5, MaxResumePct: 90, EnableMetrics: false };
    const request = async (path: string, init?: RequestInit) => {
      assert.equal(path, 'System/Configuration');
      if (init?.method !== 'POST') return Response.json(config, { headers: { ETag: '"' + writes + '"' } });
      assert.equal(new Headers(init.headers).get('if-match'), '"' + writes + '"');
      writes++;
      const received = JSON.parse(String(init.body));
      // Simulate a partial write and then an unrelated concurrent edit.
      config.ServerName = received.ServerName;
      if (writes > 1) {
        Object.assign(config, received);
        config.MinResumePct = 10;
      }
      return new Response(null, { status: 204 });
    };
    const admin = adminOperations(request, address, { backups: 'none', reviewConfiguration: configurationEditor(request) });
    const changes = { ServerName: 'Screening room', EnableMetrics: true };
    const first = await admin.loadAdminState(page);
    await assert.rejects(admin.saveAdminState(changes, first.baselineSnapshot), /configuration-unverified/);
    await assert.rejects(admin.saveAdminState(changes, first.baselineSnapshot), /configuration-changed/);
    assert.equal(writes, 1);
    const next = await admin.loadAdminState(page);
    const saved = await admin.saveAdminState({ EnableMetrics: true }, next.baselineSnapshot);
    assert.equal(saved.values.EnableMetrics, true);
    assert.equal(config.MinResumePct, 10);
    assert.equal(writes, 2);
  }
});

test('plugin receipts compare credentials privately and distinguish unordered members from ordered lists', async () => {
  const page = 'plugin:' + id;
  const config = { ApiKey: 'private-original', Rules: [{ a: 1, b: 2 }] };
  let writes = 0;
  const admin = adminOperations(async (route, init) => {
    if (route === 'web/ConfigurationPages') return Response.json([]);
    assert.equal(route, 'Plugins/' + id + '/Configuration');
    if (init?.method !== 'POST') return Response.json(config);
    writes++;
    // The first save ignores the changed credential. Subsequent writes
    // reorder object properties, then also reorder the actual rule list.
    const next = JSON.parse(String(init.body));
    if (writes > 1) {
      config.ApiKey = next.ApiKey;
      config.Rules = next.Rules.map(({ a, b }: { a: number; b: number }) => ({ b, a }));
      if (writes === 3) config.Rules.reverse();
    }
    return new Response(null, { status: 204 });
  }, address);
  const first = await admin.loadAdminState(page);
  assert.doesNotMatch(JSON.stringify(first), /private-/);
  await assert.rejects(admin.saveAdminState({ ApiKey: 'private-new' }, first.baselineSnapshot),
    { message: 'configuration-unverified' });
  const second = await admin.loadAdminState(page);
  const rules = [{ a: 3, b: 4 }, { a: 5, b: 6 }];
  const saved = await admin.saveAdminState({ Rules: JSON.stringify(rules), ApiKey: 'private-new' }, second.baselineSnapshot);
  assert.doesNotMatch(JSON.stringify(saved), /private-/);
  assert.equal(config.ApiKey, 'private-new');
  await assert.rejects(admin.saveAdminState({ Rules: JSON.stringify([...rules].reverse()) }, saved.baselineSnapshot),
    { message: 'configuration-unverified' });
  assert.equal(writes, 3);
});

test('a replaced form cannot write, publish a late response or retry an uncertain commit', async () => {
  for (const block of ['check', 'write', 'confirm', 'disconnect'] as const) {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let saved = 'Original', pending = false, writes = 0;
    const admin = adminOperations(async (path, init) => {
      assert.equal(path, 'System/Configuration');
      const send = init?.method === 'POST';
      if (send) {
        writes++;
        saved = JSON.parse(String(init.body)).ServerName;
        if (block === 'disconnect' && pending) throw Error('socket closed after writing');
      }
      const response = Response.json({ ServerName: saved });
      if (pending && block === (send ? 'write' : writes ? 'confirm' : 'check')) {
        pending = false;
        entered.resolve();
        await finish.promise;
      }
      return response;
    }, address);
    const first = await admin.loadAdminState('server');
    pending = true;
    const change = () => admin.saveAdminState({ ServerName: 'First' }, first.baselineSnapshot);
    const attempted = assert.rejects(change(), block === 'check' ? /configuration-changed/ : /configuration-unverified/);
    if (block === 'disconnect') {
      await attempted;
      pending = false;
    } else {
      await entered.promise;
      if (block !== 'check') await assert.rejects(change(), /configuration-changed/);
    }
    const next = await admin.loadAdminState('server');
    finish.resolve();
    await attempted;
    await assert.rejects(change(), /configuration-changed/);
    assert.equal(writes, block === 'check' ? 0 : 1);
    const receipt = await admin.saveAdminState({ ServerName: 'Second' }, next.baselineSnapshot);
    assert.equal(receipt.values.ServerName, 'Second');
  }
});
