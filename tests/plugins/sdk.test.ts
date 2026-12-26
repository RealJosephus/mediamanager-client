import assert from 'node:assert/strict';
import test from 'node:test';
import {
  checkHostCapabilities, createMemoryBackend, createScopedStorage,
  validatePluginManifest, validateUiSchema,
} from '../../packages/plugin-sdk/src/index.ts';

test('only an approving source can declare bounded, declarative sign-in code rules', () => {
  const manifest = { id: 'my-source', name: 'My source', version: '1.0.0', slot: 'source', entry: 'source.mjs',
    sourceCapabilities: ['approveDeviceSignIn'] };
  const deviceApproval = { input: 'text', length: 8, ignoreWhitespace: false };
  assert.ok(validatePluginManifest(manifest).valid);
  assert.ok(validatePluginManifest({ ...manifest, deviceApproval }).valid);
  assert.ok(validatePluginManifest({ ...manifest, deviceApproval: { input: 'numeric', ignoreWhitespace: true } }).valid);
  for (const rule of [null, [], {}, { input: 'password' }, { ...deviceApproval, ignoreWhitespace: 'false' },
    { ...deviceApproval, url: 'https://other.invalid' }, ...[0, 65, 1.5, '8', null].map(length => ({ input: 'text', length }))]) {
    assert.equal(validatePluginManifest({ ...manifest, deviceApproval: rule }).valid, false, JSON.stringify(rule));
  }
  const workspace = { ...manifest, slot: 'workspace', sourceCapabilities: undefined };
  assert.ok(validatePluginManifest(workspace).valid);
  assert.equal(validatePluginManifest({ ...workspace, deviceApproval }).valid, false);
  assert.equal(validatePluginManifest({ ...manifest, deviceApproval, sourceCapabilities: ['deviceSignIn'] }).valid, false);
});

test('accepts valid portable plugin manifests and rejects native libraries or unsafe paths', () => {
  const valid = validatePluginManifest({
    id: 'source-jellyfin',
    name: 'Jellyfin Stealth Source',
    version: '1.0.0',
    slot: 'source',
    entry: 'catalog.mjs',
    sourceCapabilities: ['catalog', 'metadata', 'search', 'userState'],
    requiredHostCapabilities: ['webgl2'],
    uiSchema: {
      version: 1,
      sections: [{
        id: 'connection',
        title: 'Connection',
        fields: [
          { id: 'address', kind: 'text', label: 'Server URL', required: true },
          { id: 'externalProxy', kind: 'switch', label: 'External MKV proxy', defaultValue: false },
          { id: 'reset', kind: 'danger-action', label: 'Revoke session', confirmMessage: 'Disconnect this server?' },
        ],
      }],
    },
  });
  assert.equal(valid.valid, true);

  const nativeBinary = validatePluginManifest({
    id: 'bad-native',
    name: 'Native',
    version: '1.0.0',
    slot: 'video-shader',
    assets: ['libcustom.so'],
  });
  assert.equal(nativeBinary.valid, false);

  const traversal = validatePluginManifest({
    id: 'bad-entry',
    name: 'Traversal',
    version: '1.0.0',
    slot: 'source',
    entry: '../escape.mjs',
  });
  assert.equal(traversal.valid, false);
});

test('validates predefined UI schema controls and rejects custom widgets or unconfirmed danger actions', () => {
  const bad = validateUiSchema({
    version: 1,
    sections: [{
      id: 's1',
      title: 'Admin',
      fields: [
        { id: 'custom', kind: 'react-component', label: 'Injected' },
        { id: 'wipe', kind: 'danger-action', label: 'Wipe' },
        { id: 'mode', kind: 'select', label: 'Mode', options: [] },
      ],
    }],
  });
  assert.equal(bad.valid, false);
  if (!bad.valid) {
    assert.ok(bad.errors.some(e => e.includes('Unsupported UI field kind')));
    assert.ok(bad.errors.some(e => e.includes('confirmMessage')));
    assert.ok(bad.errors.some(e => e.includes('non-empty options')));
  }
});

test('gates host capabilities and physically isolates scoped storage by (pluginId, instanceSlotId)', async () => {
  const gate = checkHostCapabilities(
    { requiredHostCapabilities: ['vulkanFp16', 'rawHttpHeaders'] },
    new Set(['webgl2', 'rawHttpHeaders']),
  );
  assert.deepEqual(gate, { eligible: false, missing: ['vulkanFp16'] });

  const backend = createMemoryBackend();
  const slotA = createScopedStorage(backend, 'source-jellyfin', 'slot-1');
  const slotB = createScopedStorage(backend, 'source-jellyfin', 'slot-2');
  const otherPlugin = createScopedStorage(backend, 'source-emby', 'slot-1');

  await slotA.set('token', 'secret-a');
  await slotB.set('token', 'secret-b');
  await otherPlugin.set('token', 'secret-emby');

  assert.equal(await slotA.get('token'), 'secret-a');
  assert.equal(await slotB.get('token'), 'secret-b');
  assert.equal(await otherPlugin.get('token'), 'secret-emby');
  assert.deepEqual(await slotA.listKeys(), ['token']);
  await slotA.delete('token');
  assert.equal(await slotA.get('token'), null);
  assert.equal(await slotB.get('token'), 'secret-b');
});
