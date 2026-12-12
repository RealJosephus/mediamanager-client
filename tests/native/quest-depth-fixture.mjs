import { createHash } from 'node:crypto';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stageDepthPackages } from '../../tools/quest-depth-plugins.mjs';

const published = fileURLToPath(new URL('../../packages/plugins/zipdepth', import.meta.url));
const digest = data => createHash('sha256').update(data).digest('hex');
export const fixtureId = 'studio-depth';
export const fixtureDescriptor = {
  modelMetadataAsset: 'models/profile.json', preprocessShaderAsset: 'compute/channels.glsl',
  sceneShaderAsset: 'passes/cut.frag', normalizeShaderAsset: 'passes/range.frag', dibrShaderAsset: 'passes/eyes.frag',
  inputWidth: 256, inputHeight: 192, inputLayout: 'nchw', outputLayout: 'nchw-direct',
  relativeInverseDepth: true, sceneCutReset: true, targetDelayFrames: 1,
};

/** Stage a second standard package through the APK packager. Both plugins are installed in the same inventory. */
export async function makeDepthFixture(work) {
  const root = join(work, 'packages'), plugin = join(root, fixtureId);
  const assets = join(work, 'assets');
  await cp(published, join(root, 'zipdepth'), { recursive: true });
  const files = [];
  async function put(name, data) {
    await mkdir(dirname(join(plugin, name)), { recursive: true });
    await writeFile(join(plugin, name), data);
    files.push(name);
  }
  const d = fixtureDescriptor;
  for (const [from, to] of [['scene.frag', d.sceneShaderAsset], ['normalize.frag', d.normalizeShaderAsset], ['dibr.frag', d.dibrShaderAsset]]) {
    await put(to, await readFile(join(published, from)));
  }
  // A distinct compute shader and a real one-layer ncnn graph with a direct scalar output.
  await put(d.preprocessShaderAsset, (await readFile(join(published, 'rgb.comp'), 'utf8'))
    .replace('uint offset =', 'color = 255.0 * color.bgr;\n    uint offset ='));
  const graph = Buffer.from('7767517\n2 2\nInput input 0 1 rgb\nConvolution select 1 1 rgb map 0=1 1=1 6=3\n');
  const weights = Buffer.alloc(16);
  weights.writeFloatLE(1, 4);
  const notice = Buffer.from('Depth fixture model and coefficients released under CC0-1.0.\n');
  const graphAsset = 'models/files/picture.ncnn.param', weightAsset = 'models/files/picture.ncnn.bin';
  await put(graphAsset, graph); await put(weightAsset, weights); await put('legal/NOTICE.txt', notice);
  await put(d.modelMetadataAsset, JSON.stringify({
    id: 'zipdepth-wide-512x288', // Deliberately reuse a published model ID across package boundaries.
    licenseAsset: 'legal/NOTICE.txt', licenseSha256: digest(notice),
    input: { width: d.inputWidth, height: d.inputHeight, color: 'BGR', dtype: 'float32', range: [0, 255] },
    output: { quantity: 'relative-inverse-depth', nearer: 'larger', temporalState: false },
    ncnn: {
      inputName: 'rgb', outputName: 'map',
      graph: { asset: graphAsset, file: 'picture.param', bytes: graph.length, sha256: digest(graph) },
      weights: { asset: weightAsset, file: 'picture.bin', bytes: weights.length, sha256: digest(weights) },
    },
  }));
  const entry = 'code/describe.js';
  const manifest = { id: fixtureId, name: 'Studio Depth', version: '1.0.0', slot: 'spatial-depth',
    defaultEnabled: false, requiredHostCapabilities: ['vulkanFp16'], entry, assets: [...files].reverse(),
    uiSchema: { version: 1, sections: [{ id: 'timing', title: 'Timing', fields: [
      { id: 'delay', label: 'Model frame delay', kind: 'number', min: 1, max: 3, step: 1, defaultValue: d.targetDelayFrames },
    ] }] } };
  await put(entry, 'if (!(self instanceof DedicatedWorkerGlobalScope) || typeof document !== "undefined" || self.__TAURI_INTERNALS__) throw Error("Expected an isolated worker");\n'
    + 'if ([self.indexedDB, self.caches, self.fetch, self.Worker, self.WebSocket, navigator.storage, self.postMessage].some(v => v !== undefined)) throw Error("Unexpected ambient access");\n'
    + 'export async function describeSpatialDepth(values, context) { await context.storage.set("delay", String(values.delay)); const descriptor = ' + JSON.stringify(d) + ';\n'
    + '  return { ...descriptor, targetDelayFrames: values.delay ?? descriptor.targetDelayFrames }; }\n');
  await put('manifest.json', JSON.stringify(manifest));
  await stageDepthPackages(root, assets);
  // Expected descriptor for the JVM installation test. Plugin JS only runs in the browser worker.
  await writeFile(join(work, 'request.json'), JSON.stringify({ ...d, pluginId: fixtureId }));
  return assets;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await makeDepthFixture(process.argv[2]);
