import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { createVideoShaderCatalog, shaderHardwareTier } from '../../packages/host-core/src/video-shaders.ts';
import type { RawDiscoveredPlugin } from '../../packages/host-core/src/index.ts';
import type { SourcePluginFieldValues } from '../../packages/plugin-sdk/src/index.ts';

const root = new URL('../../packages/plugins/shader-pack/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', root), 'utf8'));
const raw: RawDiscoveredPlugin = { manifest, loadModule: () => import(new URL(manifest.entry, root).href) };

test('shader pack is disabled, declares both real backends and pins every redistributed kernel', async () => {
  const registry = createPluginRuntimeRegistry([raw], { availableHostCapabilities: new Set(['videoShader']) });
  assert.equal(registry.listPlugins('video-shader')[0]?.enabled, false);
  await assert.rejects(registry.listVideoShaderPasses(manifest.id), /forbidden/);
  const lock = JSON.parse(await readFile(new URL('sources.json', root), 'utf8'));
  for (const [file, hash] of Object.entries(lock.sha256)) {
    assert.equal(createHash('sha256').update(await readFile(new URL(file, root))).digest('hex'), hash, file);
  }
  for (const source of Object.values(lock.upstream) as { revision: string; notice: string; sources: object }[]) {
    assert.match(source.revision, /^[a-f0-9]{40}$/);
    assert.ok(lock.sha256[source.notice]);
    for (const hash of Object.values(source.sources)) assert.match(hash, /^[a-f0-9]{64}$/);
  }
  const used = new Set(['sources.json']);
  const catalog = createVideoShaderCatalog([raw], 'webgpu', new Set(['webgpu']));
  const plans = await catalog.passes(manifest.id, 'hq');
  assert.equal(plans.length, 8);
  for (const pass of plans) for (const stage of pass.stages) { assert.ok(lock.sha256[stage.asset]); used.add(stage.asset); }
  const native = await createVideoShaderCatalog([raw], 'mpv', new Set()).passes(manifest.id, 'hq');
  assert.deepEqual(plans.map(p => p.id), native.map(p => p.id));
  for (const pass of native) for (const asset of pass.glsl) { assert.ok(lock.sha256[asset]); used.add(asset); }
  assert.deepEqual(used, new Set(manifest.assets));
  assert.deepEqual((await catalog.passes(manifest.id, 'fast')).map(p => p.id), ['anime4k-fast', 'fsr1', 'deband']);
  assert.equal((await catalog.passes(manifest.id, 'medium')).length, 4);
});

test('discovery and asset validation apply equally to other shader providers', async () => {
  const manifest = { id: 'alternate-filter', slot: 'video-shader', version: '1.0.0', name: 'Alternate', entry: 'index.mjs',
    requiredHostCapabilities: ['webgpu'], assets: ['filter.wgsl'] };
  const descriptor = { name: 'Alternate', category: 'deband' as const, tier: 'fast' as const };
  const plugin = { manifest, loadModule: async () => ({ listVideoShaderPasses: () => [
    { ...descriptor, id: 'ok', wgslAsset: 'filter.wgsl' },
    { ...descriptor, id: 'outside', wgslAsset: '../other/filter.wgsl' },
    { ...descriptor, id: 'cycle', stages: [{ asset: 'filter.wgsl', inputs: [0] }] },
  ] }) };
  assert.deepEqual(createVideoShaderCatalog([plugin], 'mpv', new Set()).providers, []);
  const web = createVideoShaderCatalog([raw, plugin], 'webgpu', new Set(['webgpu']));
  assert.equal(web.providers.length, 2);
  assert.deepEqual((await web.passes(manifest.id, 'fast')).map(p => p.id), ['ok']);
  assert.equal(shaderHardwareTier('NVIDIA', false, false), 'medium');
  assert.equal(shaderHardwareTier('Apple M3', true, false), 'hq');
  assert.equal(shaderHardwareTier('apple common-3', true, false), 'hq');
  assert.equal(shaderHardwareTier('apple common-3', false, false), 'medium');
  assert.equal(shaderHardwareTier('Apple M4', false, false), 'hq');
  assert.equal(shaderHardwareTier('NVIDIA', true, true), 'fast');
  assert.equal(shaderHardwareTier('Radeon RX 780M', true, false), 'medium');
});

test('shader catalogs expose declared settings and deliver the selected options to either backend', async () => {
  const schema = { version: 1, sections: [{ id: 'options', title: 'Options', fields: [
    { id: 'passes', label: 'Passes', kind: 'multiselect', defaultValue: ['detail'],
      options: [{ value: 'detail', label: 'Detail' }, { value: 'edge,soft', label: 'Soft edge' }] },
    { id: 'status', label: 'Renderer', kind: 'status-card' },
  ] }] };
  const received: SourcePluginFieldValues[] = [];
  const provider: RawDiscoveredPlugin = { manifest: { id: 'configurable-pass', name: 'Configurable', slot: 'video-shader',
    version: '1.0.0', entry: 'index.mjs', uiSchema: schema }, loadModule: async () => ({
    listVideoShaderPasses(values) { received.push(values); return []; },
  }) };
  for (const backend of ['mpv', 'webgpu'] as const) {
    const catalog = createVideoShaderCatalog([provider], backend, new Set());
    assert.deepEqual(catalog.providers[0]?.uiSchema, schema);
    await catalog.passes('configurable-pass', 'fast');
    await catalog.passes('configurable-pass', 'fast', { passes: ['edge,soft'], status: true, extra: 'ignored' });
    await assert.rejects(catalog.passes('configurable-pass', 'fast', { passes: 'edge,soft' }), /listed/);
  }
  assert.deepEqual(received, [{ passes: ['detail'] }, { passes: ['edge,soft'] }, { passes: ['detail'] }, { passes: ['edge,soft'] }]);
});
