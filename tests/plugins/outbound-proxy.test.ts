import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { outboundProxyEditor } from '../../packages/plugins/source-mediamanager/outbound-proxy.mjs';
import labels from '../../packages/plugins/source-mediamanager/admin-labels.mjs';

const root = 'https://server.example/media/';

test('only the MediaManager administrator can open a separate outbound editor without exposing saved secrets', async () => {
  let tag = '"initial"', collide = false;
  let record = { Mode: 'system', Url: '', Bypass: [] as string[], HasCredentials: false };
  const writes: Record<string, unknown>[] = [];
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'System/Configuration/network') return Response.json({ HttpServerPortNumber: 8096 }, { headers: { ETag: '"network"' } });
    assert.equal(path, 'System/Configuration/OutboundProxy');
    if (init?.method !== 'POST') return Response.json(record, { headers: { ETag: tag } });
    assert.equal(new Headers(init.headers).get('if-match'), tag);
    if (collide) throw Object.assign(Error('stale'), { status: 412 });
    const data = JSON.parse(String(init.body));
    writes.push(data);
    tag = '"' + writes.length + '"';
    record = { Mode: data.Mode, Url: data.Url, Bypass: data.Bypass,
      HasCredentials: data.Credentials === undefined ? record.HasCredentials : !!data.Credentials };
    return new Response(null, { status: 204, headers: { ETag: tag } });
  };
  const other = adminOperations(request, root);
  await assert.rejects(other.loadAdminState('outbound-proxy'), /forbidden/);
  const admin = adminOperations(request, root, { labels, networkEditor: outboundProxyEditor(request) });
  const network = await admin.loadAdminState('network', undefined, 'zh-CN');
  assert.ok(network.pages?.some(p => p.value === 'outbound-proxy' && p.label === '服务端出站代理'));
  const load = () => admin.loadAdminState('outbound-proxy', undefined, 'en-US');
  const first = await load();
  assert.equal(first.values.mode, 'system');
  assert.ok(validateUiSchema(first.schema).valid);
  await assert.rejects(admin.saveAdminState({ mode: 'manual', address: 'http://user:leak@proxy.test' }, first.baselineSnapshot),
    /invalid-setting/);
  await assert.rejects(admin.saveAdminState({ mode: 'manual', address: 'http://proxy.test', raw: true }, first.baselineSnapshot),
    /forbidden/);
  for (const invalid of [{ username: ' ' }, { username: 'user:pass' }, { username: 'a'.repeat(1025) },
    { username: 'a', password: 'a'.repeat(4097) }, { username: 'a', password: 'a\u0000b' },
    { exceptions: 'a@b' }, { exceptions: 'a,'.repeat(257) }, { address: 'http://proxy.test:0' }]) {
    await assert.rejects(admin.saveAdminState({ mode: 'manual', address: 'http://proxy.test', ...invalid }, first.baselineSnapshot),
      /invalid-setting/);
  }
  const saved = await admin.saveAdminState({ mode: 'manual', address: 'https://Proxy.test:3128/', username: 'secret-user',
    password: 'secret-value', exceptions: '.example.net,  10.1.0.0/16' }, first.baselineSnapshot);
  assert.deepEqual(writes, [{ Mode: 'manual', Url: 'https://proxy.test:3128', Bypass: ['.example.net', '10.1.0.0/16'],
    Credentials: { Username: 'secret-user', Password: 'secret-value' } }]);
  assert.doesNotMatch(JSON.stringify(saved), /secret-user|secret-value|initial/);
  assert.match(JSON.stringify(saved.schema), /clears the manual proxy address/);
  assert.ok(saved.editableFields?.includes('forget'));
  await assert.rejects(admin.saveAdminState({ mode: 'direct' }, first.baselineSnapshot), /configuration-changed/);
  const kept = await admin.saveAdminState({ exceptions: 'media.example' }, saved.baselineSnapshot);
  assert.ok(!Object.hasOwn(writes[1]!, 'Credentials'));
  const moved = await admin.saveAdminState({ address: 'http://other.example' }, kept.baselineSnapshot);
  assert.equal(writes[2]?.Credentials, null);
  const again = await admin.saveAdminState({ username: 'user', password: 'pw' }, moved.baselineSnapshot);
  const cleared = await admin.saveAdminState({ forget: true }, again.baselineSnapshot);
  assert.equal(writes[4]?.Credentials, null);
  assert.equal(cleared.values.mode, 'manual');
  const direct = await admin.saveAdminState({ mode: 'direct' }, cleared.baselineSnapshot);
  assert.deepEqual(writes[5], { Mode: 'direct', Url: '', Bypass: [], Credentials: null });
  tag = '"another-admin"';
  await assert.rejects(admin.saveAdminState({ mode: 'system' }, direct.baselineSnapshot), /configuration-changed/);
  collide = true;
  await assert.rejects(admin.saveAdminState({ mode: 'system' }, (await load()).baselineSnapshot), /configuration-changed/);
  assert.equal(writes.length, 6);
});

test('a disputed write never reports success or replays credentials against the same grant', async () => {
  for (const fault of ['lost', 'missing', 'weak', 'old', 'accepted', 'offline', 'password-race', 'mode', 'address', 'rules', 'credentials']) {
    let writes = 0;
    const request: Parameters<typeof adminOperations>[0] = async (_path, init) => {
      if (init?.method === 'POST') {
        assert.equal(new Headers(init.headers).get('if-match'), '"before"');
        ++writes;
        if (fault === 'lost') throw Error('private response details');
        const tag = fault === 'weak' ? 'W/"mine"' : fault === 'old' ? '"before"' : '"mine"';
        return new Response(null, { status: fault === 'accepted' ? 202 : 204, headers: fault === 'missing' ? {} : { ETag: tag } });
      }
      if (writes && fault === 'offline') throw Error('private readback details');
      const current = writes && fault === 'password-race' ? '"theirs"' : writes ? '"mine"' : '"before"';
      return Response.json({
        Mode: writes && fault === 'mode' ? 'direct' : 'manual',
        Url: writes && fault === 'address' ? 'http://other' : 'http://proxy',
        Bypass: writes && fault === 'rules' ? ['b', 'a'] : ['a', 'b'],
        HasCredentials: !(writes && fault === 'credentials'),
      }, { headers: { ETag: current } });
    };
    const admin = adminOperations(request, root, { networkEditor: outboundProxyEditor(request) });
    const { baselineSnapshot } = await admin.loadAdminState('outbound-proxy');
    const save = () => admin.saveAdminState({ username: 'name', password: 'value' }, baselineSnapshot);
    await assert.rejects(save(), { message: 'configuration-unverified' }, fault);
    await assert.rejects(save(), { message: 'configuration-changed' }, fault);
    assert.equal(writes, 1, fault);
  }
});

test('a replaced form cannot submit after the final read and a rejected value can be corrected in place', async () => {
  let version = 0, writes = 0;
  const reading = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  let delay = false;
  const request: Parameters<typeof adminOperations>[0] = async (_path, init) => {
    if (init?.method === 'POST') {
      if (++writes === 1) throw Object.assign(Error('rejected'), { status: 400 });
      ++version;
      return new Response(null, { status: 204, headers: { ETag: '"' + version + '"' } });
    }
    if (delay) { delay = false; reading.resolve(); await finish.promise; }
    return Response.json({ Mode: 'manual', Url: 'http://proxy', Bypass: version ? ['a'] : [], HasCredentials: false },
      { headers: { ETag: '"' + version + '"' } });
  };
  const admin = adminOperations(request, root, { networkEditor: outboundProxyEditor(request) });
  const load = () => admin.loadAdminState('outbound-proxy');
  const before = await load();
  delay = true;
  const pending = admin.saveAdminState({ mode: 'direct' }, before.baselineSnapshot);
  await reading.promise;
  const after = await load();
  finish.resolve();
  await assert.rejects(pending, /configuration-changed/);
  assert.equal(writes, 0);
  await assert.rejects(admin.saveAdminState({ exceptions: 'xyz:bad' }, after.baselineSnapshot), /invalid-setting/);
  const saved = await admin.saveAdminState({ exceptions: 'a' }, after.baselineSnapshot);
  assert.equal(saved.values.exceptions, 'a');
  assert.equal(writes, 2);
});
