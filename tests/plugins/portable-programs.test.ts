import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { portablePlugin, standaloneDescriptor, webPrograms } from '../../tools/portable-plugin.mjs';

test('browser and Hermes provider inputs are standalone modules exposing only SDK operations', async () => {
  const programs = await webPrograms();
  const ids = new Set(programs.keys());
  for (const id of ['source-mediamanager', 'source-jellyfin', 'source-emby', 'source-tmdb', 'danmaku-dandanplay',
    'mask-mediapipe-selfie', 'shader-pack', 'standard-playback-filters']) assert.ok(ids.has(id), id);
  for (const [id, program] of programs) {
    assert.equal(program.file, 'assets/provider-' + createHash('sha256').update(program.code).digest('hex') + '.js');
    // A data: module has no file base, so any remaining relative import is a hard failure.
    const provider = await import('data:text/javascript;base64,' + Buffer.from(program.code).toString('base64'));
    assert.deepEqual(Object.keys(provider).sort(), [...program.exports].sort());
    assert.ok(Object.values(provider).every(value => typeof value === 'function'));
    if (program.manifest.slot !== 'source') continue;
    assert.equal(provider.playbackTypes, undefined);
    assert.deepEqual(program.exports, program.manifest.sourceCapabilities?.includes('deviceSignIn')
      ? ['connectSource', 'restoreSource', 'beginDeviceSignIn'] : ['connectSource', 'restoreSource']);
    if (!program.manifest.sourceCapabilities?.includes('playback')) continue;
    const context = { storage: createScopedStorage(createMemoryBackend(), id, 'session'), locale: 'en-US',
      deviceId: 'player', appVersion: '1.2.3', fetch: async (url: string, init: RequestInit) => {
        assert.match(String(url), /^https:\/\/test\.invalid\/media\/(?:emby\/)?Users\/AuthenticateByName$/);
        const headers = new Headers(init.headers);
        assert.match(headers.get('X-Emby-Authorization') ?? headers.get('Authorization') ?? '', /Version="1.2.3"/);
        return Response.json({ AccessToken: 'approved', ServerId: 'library',
          User: { Id: '1'.repeat(32), Name: 'Reader', Policy: { SyncPlayAccess: 'None' } } });
      } };
    const first = await provider.connectSource({ address: 'https://test.invalid/media', username: 'Reader', password: '' }, context);
    const restored = await provider.restoreSource(context);
    assert.equal(first.serverId, 'library');
    assert.equal(restored.userId, first.userId);
    assert.equal(restored.accountKind, 'user');
  }
});

test('the portable builder follows helper imports and rejects sibling code, host dependencies and runtime imports', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'portable-entry-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const plugin = join(await realpath(dir), 'independent');
  await mkdir(join(plugin, 'src'), { recursive: true });
  const manifest = join(plugin, 'manifest.json');
  await writeFile(manifest, JSON.stringify({ id: 'independent', version: '1.0.0', name: 'Independent', slot: 'source', entry: 'src/main.mjs' }));
  await writeFile(join(plugin, 'src/main.mjs'), "export { connectSource } from '../helper.mjs';");
  const helper = join(plugin, 'helper.mjs');
  await writeFile(helper, 'export function connectSource() { return {}; }');
  assert.deepEqual((await portablePlugin(join(dir, 'independent/manifest.json'))).exports, ['connectSource']);
  await assert.rejects(standaloneDescriptor(manifest, join(plugin, 'src/main.mjs')), /standalone/);
  assert.equal(await standaloneDescriptor(manifest, helper), await readFile(helper, 'utf8'));
  await writeFile(join(dir, 'sibling.mjs'), 'export function connectSource() {}');
  for (const code of [
    "export { connectSource } from '../sibling.mjs';",
    "export { connectSource } from '@mediamanager/host-core';",
    'export function connectSource(value) { return import(value.module); }',
    "export function connectSource() { return require('node:fs'); }",
    "export function connectSource() { return eval('globalThis'); }",
    "export function connectSource() { return new Function('return 0'); }",
  ]) {
    await writeFile(helper, code);
    await assert.rejects(portablePlugin(manifest), /outside its package|must reference local files|cannot load code/);
  }
});
