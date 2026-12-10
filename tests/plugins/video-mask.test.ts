import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import test from 'node:test';
import { createPluginRuntimeRegistry } from '../../packages/host-core/src/index.ts';
import { describeVideoMask } from '../../packages/plugins/mask-mediapipe-selfie/mask.mjs';
import { maskPlan } from '../../apps/web/src/video-mask-plan.ts';

const directory = new URL('../../packages/plugins/mask-mediapipe-selfie/', import.meta.url);
const manifest = JSON.parse(await readFile(new URL('manifest.json', directory), 'utf8'));

test('the shipped mask is the pinned release with attribution, matching inventory and one portable entry', async () => {
  const inventory = JSON.parse(await readFile(new URL('model.json', directory), 'utf8'));
  const data = await readFile(new URL(inventory.file, directory));
  assert.equal(data.length, 250177);
  assert.equal(inventory.bytes, data.length);
  assert.equal(data.toString('ascii', 4, 8), 'TFL3');
  assert.equal(inventory.sha256, '490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e');
  assert.equal(createHash('sha256').update(data).digest('hex'), inventory.sha256);
  assert.deepEqual(inventory.input.shape, [1, 144, 256, 3]);
  assert.deepEqual(inventory.output.shape, [1, 144, 256, 1]);
  assert.equal(inventory.license, 'Apache-2.0');
  assert.equal(createHash('sha256').update(await readFile(new URL('LICENSE', directory))).digest('hex'), inventory.licenseSha256);
  assert.match(await readFile(new URL('LICENSE', directory), 'utf8'), /END OF TERMS AND CONDITIONS/);
  assert.match(await readFile(new URL('NOTICE', directory), 'utf8'), /Tingbo Hou, Siargey Pisarchyk and Karthik Raveendran/);
  assert.deepEqual((await readdir(directory)).filter(path => /\.m?js$/.test(path)), [manifest.entry]);
});

test('mask discovery gates the model, honors settings and scopes assets to the selected manifest', async () => {
  const entry = { manifest, async loadModule() { return { describeVideoMask }; } };
  const unavailable = createPluginRuntimeRegistry([entry]);
  await assert.rejects(unavailable.setPluginEnabled(manifest.id, true), /unsupported/);
  const registry = createPluginRuntimeRegistry([entry], { availableHostCapabilities: new Set(['tfliteGpu']) });
  assert.equal(registry.listPlugins('video-mask')[0]?.enabled, false);
  await registry.setPluginEnabled(manifest.id, true);
  const descriptor = await registry.describeVideoMask(manifest.id, { desktopHz: 50, mobileHz: -1, confidenceThreshold: 0.35, featherRadiusPx: 2 });
  const plan = maskPlan(manifest, descriptor);
  assert.equal(plan.desktopHz, 12);
  assert.equal(plan.mobileHz, 6);
  assert.equal(plan.confidenceThreshold, 0.35);
  assert.equal(plan.featherRadiusPx, 2);
  assert.throws(() => maskPlan(manifest, { ...descriptor, modelAsset: '../other.tflite' }));
  assert.throws(() => maskPlan(manifest, { ...descriptor, inputWidth: Infinity }));
  await registry.setPluginEnabled(manifest.id, false);
  await assert.rejects(registry.describeVideoMask(manifest.id), /forbidden/);
});
