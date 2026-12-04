import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decoderExports, inspectModule, inspectPack } from '../../tools/decoder-pack.ts';

const inspectDecoder = (bytes: Uint8Array<ArrayBuffer>, memory64: boolean) => inspectModule(bytes, memory64, decoderExports);
const inspectDecoderPack = (directory: string, families: readonly string[]) =>
  inspectPack(directory, families, ['', '-atomic', '-simd', '-64'], decoderExports);

const name = (value: string) => [value.length, ...new TextEncoder().encode(value)];
const section = (id: number, body: number[]) => [id, body.length, ...body];

function decoderFixture(flags: number, field = 'memory', entries = ['open', 'decode', 'receive', 'flush', 'close']) {
  return Uint8Array.from([
    0, 97, 115, 109, 1, 0, 0, 0,
    ...section(1, [1, 0x60, 0, 0]),
    ...section(2, [1, ...name('env'), ...name(field), 2, flags, 1, ...(flags & 1 ? [8] : [])]),
    ...section(3, [1, 0]),
    ...section(7, [entries.length, ...entries.flatMap(entry => [...name(`decoder_${entry}`), 0, 0])]),
    ...section(10, [1, 2, 0, 0x0b]),
  ]);
}

test('records the actual memory ABI, payload size and hash of a complete decoder', async () => {
  for (const flags of [1, 5]) {
    const fixture = decoderFixture(flags);
    const backing = new Uint8Array(fixture.length + 256);
    backing.set(fixture, 128);
    const bytes = backing.subarray(128, 128 + fixture.length);
    const { memory, sha256, bytes: size } = await inspectDecoder(bytes, flags === 5);
    assert.deepEqual(memory, { flags, initialPages: 1, maximumPages: 8 });
    assert.equal(size, bytes.length);
    assert.match(sha256, /^[0-9a-f]{64}$/);
  }
});

test('rejects shared, unbounded, mislabeled and unrelated modules', async () => {
  for (const flags of [0, 3, 5]) {
    await assert.rejects(inspectDecoder(decoderFixture(flags), false), /bounded unshared wasm32/);
  }
  await assert.rejects(inspectDecoder(decoderFixture(1, 'other'), false), /env.memory/);
  await assert.rejects(inspectDecoder(decoderFixture(1, 'memory', ['open']), false), /decoder_decode/);
  await assert.rejects(inspectDecoder(Uint8Array.of(0), false), WebAssembly.CompileError);
});

test('requires every build variant and rejects stale files in the pack', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'decoder-pack-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  for (const suffix of ['', '-atomic', '-simd', '-64']) {
    await writeFile(join(directory, `aac${suffix}.wasm`), decoderFixture(suffix === '-64' ? 5 : 1));
  }
  const pack = await inspectDecoderPack(directory, ['aac']);
  assert.deepEqual(pack.map(entry => entry.file), ['aac-64.wasm', 'aac-atomic.wasm', 'aac-simd.wasm', 'aac.wasm']);
  await assert.rejects(inspectDecoderPack(directory, ['aac', 'flac']), /Missing \[flac-64/);
  await writeFile(join(directory, 'old.wasm'), decoderFixture(1));
  await assert.rejects(inspectDecoderPack(directory, ['aac']), /Unexpected \[old.wasm\]/);
});
