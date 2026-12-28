import assert from 'node:assert/strict';
import test from 'node:test';
import { broadcastRecording, ioAbort, ioEnd, ioInvalidOperation } from '../../packages/libmedia-custom/src/seekable-input.ts';

class Loader {}

class FileReader {
  file!: File;
  position = 0;
  async open({ file }: { file: File }) { this.file = file; return 0; }
  async read(buffer: { length: number; set(bytes: Uint8Array, offset?: number): void }) {
    if (this.position === this.file.size) return ioEnd;
    const bytes = await this.file.slice(this.position, this.position + buffer.length).arrayBuffer();
    buffer.set(new Uint8Array(bytes), 0);
    this.position += bytes.byteLength;
    return bytes.byteLength;
  }
  async seek(position: bigint) { this.position = Number(position); return 0; }
  async stop() {}
}

test('only local transport streams opt into timed prefetch and preserve exact byte seeks', async () => {
  const { signal } = new AbortController();
  const open = (name: string) => broadcastRecording(new File(['012345'], name), Loader, FileReader, signal);
  assert.equal(open('a.ts.mkv'), undefined);
  for (const ext of ['ts', 'mts', 'm2ts', 'ssif']) {
    const source = open('movie.' + ext.toUpperCase());
    assert.ok(source instanceof Loader);
    assert.equal(source.ext, ext);
    assert.equal(source.flags, 0);
    assert.equal(source.minBuffer, 4);
    assert.equal(await source.open(), 0);
    assert.equal(await source.size(), 6n);
    const bytes = new Uint8Array(2);
    const stale = source.read(bytes);
    assert.equal(await source.seek(4n), 0);
    assert.equal(await stale, ioAbort);
    assert.deepEqual([...bytes], [0, 0]);
    assert.equal(await source.seek(7n), ioInvalidOperation);
    assert.equal(await source.read(bytes), 2);
    assert.deepEqual([...bytes], [52, 53]);
    assert.equal(await source.read(bytes), ioEnd);
    assert.equal(await source.seek(0n), 0);
    const last = source.read(bytes);
    await source.stop();
    assert.equal(await last, ioAbort);
    assert.deepEqual([...bytes], [52, 53]);
    assert.equal(await source.open(), ioAbort);
  }
});

test('cancelling the playback owner cannot publish a pending slice to the decoder', async () => {
  const owner = new AbortController();
  const source = broadcastRecording(new File(['test'], 'recording.ts'), Loader, FileReader, owner.signal)!;
  await source.open();
  const output = new Uint8Array(4);
  const pending = source.read(output);
  owner.abort();
  assert.equal(await pending, ioAbort);
  assert.deepEqual([...output], [0, 0, 0, 0]);
  assert.equal(await source.seek(1n), ioAbort);
  await source.stop();
});
