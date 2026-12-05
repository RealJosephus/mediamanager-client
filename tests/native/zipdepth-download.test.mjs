import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { deflateRawSync } from 'node:zlib';
import { fetchDepthModel } from '../../tools/fetch-depth-model.mjs';
import model from '../../packages/plugins/zipdepth/model.json' with { type: 'json' };

test('uses verified cached models without a network request', async () => {
  for (const [format, asset] of Object.entries(model.artifacts)) {
    const root = '.test-input/models';
    const file = await fetchDepthModel(format, root, () => { throw new Error('Unexpected request'); });
    assert.equal(file, join(root, model.id, asset.file));
  }
  const graph = await fetchDepthModel('ncnn', '.test-input/models', () => { throw new Error('Unexpected request'); });
  assert.equal(graph, join('.test-input/models', model.id, model.ncnn.graph.file));
});

test('retains the previous file and cleans up interrupted and corrupt downloads', async t => {
  const root = await mkdtemp(join(tmpdir(), 'zipdepth-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const dir = join(root, model.id);
  const asset = model.artifacts.tflite;
  await mkdir(dir);
  await writeFile(join(dir, asset.file), 'old cache');
  for (const failed of [() => new Response('short'), () => new Response(new Uint8Array(asset.bytes)),
    () => new Response(null, { status: 503 })]) {
    await assert.rejects(() => fetchDepthModel('tflite', root, failed), /Model download failed/);
    assert.equal(await readFile(join(dir, asset.file), 'utf8'), 'old cache');
    assert.deepEqual((await readdir(dir)).sort(), ['LICENSE', asset.file]);
  }
  const published = await readFile(join('.test-input/models', model.id, asset.file));
  const files = await Promise.all([1, 2].map(() => fetchDepthModel('tflite', root, () => new Response(published))));
  assert.equal(files[0], files[1]);
  assert.deepEqual(await readFile(files[0]), published);
  assert.deepEqual((await readdir(dir)).sort(), ['LICENSE', asset.file]);
});

test('reads the Vulkan files when a server returns the whole ZIP and preserves both on an invalid range', async t => {
  const root = await mkdtemp(join(tmpdir(), 'zipdepth-vulkan-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const { graph, weights } = model.ncnn;
  const start = weights.offset, end = graph.offset + graph.deflateBytes - 1;
  const packed = Buffer.alloc(end + 1 - start);
  for (const asset of [weights, graph]) {
    const data = await readFile(join('.test-input/models', model.id, asset.file));
    const compressed = deflateRawSync(data, { level: 9 });
    assert.ok(compressed.byteLength <= asset.deflateBytes);
    packed.set(compressed, asset.offset - start);
  }
  const dir = join(root, model.id);
  const part = Buffer.alloc(65536);
  // Simulate the unused prefix without allocating a full copy of the archive.
  let prefix = start;
  const complete = new ReadableStream({
    pull(controller) {
      if (prefix > 0) {
        const n = Math.min(prefix, part.length);
        controller.enqueue(part.subarray(0, n));
        prefix -= n;
      } else {
        controller.enqueue(packed);
        controller.close();
      }
    },
  });
  const path = await fetchDepthModel('ncnn', root, (url, request) => {
    assert.equal(url, model.ncnn.archiveUrl);
    assert.equal(request.headers.Range, `bytes=${start}-${end}`);
    return new Response(complete);
  });
  assert.equal(path, join(dir, graph.file));
  assert.deepEqual(await readFile(path), await readFile(join('.test-input/models', model.id, graph.file)));
  assert.deepEqual(await readFile(join(dir, weights.file)), await readFile(join('.test-input/models', model.id, weights.file)));

  await writeFile(path, 'old graph');
  for (const bad of [() => new Response(packed, { status: 206, headers: { 'Content-Range': 'bytes 0-3/4' } }),
    () => new Response('short'), () => new Response(packed.fill(0), {
      status: 206, headers: { 'Content-Range': `bytes ${start}-${end}/${model.ncnn.archiveBytes}` },
    })]) {
    await assert.rejects(() => fetchDepthModel('ncnn', root, bad));
    assert.equal(await readFile(path, 'utf8'), 'old graph');
    assert.deepEqual((await readdir(dir)).sort(), ['LICENSE', weights.file, graph.file]);
  }
});
