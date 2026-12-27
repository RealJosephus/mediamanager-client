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
    return new Response(null, { status: 204 });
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
  const saved = await admin.saveAdminState({ mode: 'manual', address: 'https://proxy.test:3128', username: 'secret-user',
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
