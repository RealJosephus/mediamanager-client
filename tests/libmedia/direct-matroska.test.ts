import assert from 'node:assert/strict';
import test from 'node:test';
import { openDirectMatroska } from '../../packages/libmedia-custom/src/direct-matroska.ts';

const MiB = 1024 * 1024;
const length = 32 * MiB;
const url = 'https://library.example/video.mkv';

function network(size = length, seekable = true) {
  const ranges: { from: number; to: number }[] = [];
  const reads: number[] = [];
  const live = new Set<Input>();
  class Input {
    position = 0;
    async open(info: { url: string; httpOptions: RequestInit }, range = { from: 0, to: size - 1 }) {
      assert.equal(info.url, url);
      assert.equal(info.httpOptions.credentials, 'omit');
      assert.equal(info.httpOptions.referrerPolicy, 'no-referrer');
      this.position = range.from;
      ranges.push(range);
      live.add(this);
      return 0;
    }
    async read(bytes: Uint8Array) {
      reads.push(this.position);
      const n = Math.min(16384, bytes.length);
      for (let i = 0; i < n; i++) bytes[i] = (this.position + i) % 251;
      this.position += n;
      return n;
    }
    async seek(position: bigint) { this.position = Number(position); return seekable ? 0 : -1; }
    async size() { return BigInt(size); }
    async stop() { live.delete(this); }
  }
  return { Input, ranges, reads, live };
}

test('direct previews take immutable contiguous bytes without moving the playback cursor or reading ahead', async t => {
  const { Input, ranges, reads } = network();
  const source = await openDirectMatroska(url, Input, t.signal);
  assert.ok(source);
  const decoder = source.createLoader(class {});
  const readAt = async (position: number) => {
    await decoder.seek(BigInt(position));
    const sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    assert.equal(sample[0], position % 251);
  };
  assert.equal(source.bufferedRange(0, 7), undefined);
  // Start the right window first, then seek back to fill its left neighbor.
  await readAt(5 * MiB);
  await readAt(5 * MiB - 16_384);
  await readAt(5 * MiB);
  const count = reads.length;
  const snapshot = source.bufferedRange(5 * MiB - 123, 5 * MiB + 4095);
  assert.ok(snapshot);
  assert.equal(snapshot.length, 123 + 4096);
  for (let i = 0; i < snapshot.length; ++i) assert.equal(snapshot[i], (5 * MiB - 123 + i) % 251);
  snapshot.fill(0);
  assert.equal(source.bufferedRange(5 * MiB, 5 * MiB)![0], 5 * MiB % 251);
  assert.equal(source.bufferedRange(5 * MiB - 1, 5 * MiB + 256 * 1024)?.length, 16_385);
  assert.equal(source.bufferedRange(5 * MiB + 16_384, 5 * MiB + 256 * 1024), undefined);
  for (const [start, end] of [[-1, 1], [1, 0], [1.5, 2], [0, NaN], [5 * MiB, 5 * MiB + 512 * 1024],
    [length, length]] as const) assert.equal(source.bufferedRange(start, end), undefined);
  const next = new Uint8Array(2);
  assert.equal(await decoder.read(next), 2);
  assert.equal(next[0], (5 * MiB + 8) % 251);
  assert.equal(reads.length, count);
  assert.equal(ranges.length, 3);
  source.close();
  assert.equal(source.bufferedRange(5 * MiB, 5 * MiB), undefined);
});

test('direct MKV shares the header, end index and resume range between independent decoders', async t => {
  const { Input, ranges, reads, live } = network();
  const source = await openDirectMatroska(url, Input, t.signal);
  assert.ok(source);
  const a = source.createLoader(class {}), b = source.createLoader(class {});
  const output = new Uint8Array(100);
  for (const pos of [0, length - 808, 8801, length - 8000, 7 * MiB + 100]) {
    const second = new Uint8Array(100);
    await Promise.all([a.seek(BigInt(pos)), b.seek(BigInt(pos + 4))]);
    assert.deepEqual(await Promise.all([a.read(output), b.read(second)]), [100, 100]);
    assert.equal(output[0], pos % 251);
    assert.deepEqual(output.slice(4), second.slice(0, 96));
  }
  assert.equal(ranges.length, 3);
  assert.equal(reads.filter(x => x === 0).length, 1);
  assert.equal(ranges[1]!.to, length - 1);
  assert.ok(length - ranges[1]!.from <= 65536);
  assert.equal(ranges[2]!.from, 7 * MiB + 100);
  await a.stop();
  assert.equal(await b.read(output), 100);
  for (const pos of [9, 15, 21, 28]) {
    await b.seek(BigInt(pos * MiB));
    assert.equal(await b.read(output), 100);
    assert.equal(output[0], pos * MiB % 251);
    assert.ok(live.size <= 3);
  }
  assert.equal(ranges.at(-4)!.from, 9 * MiB);
  await b.seek(BigInt(length));
  assert.equal(await b.read(output), -(1 << 20));
  source.close();
  assert.equal(live.size, 0);
  assert.ok(await b.seek(0n) < 0);
});

test('one direct MKV reader can seek away while the other waits for the same bytes', async () => {
  const { Input, reads, live } = network();
  const controller = new AbortController();
  const hold = Promise.withResolvers<void>();
  class Slow extends Input {
    override async read(bytes: Uint8Array) { await hold.promise; return super.read(bytes); }
  }
  const source = await openDirectMatroska(url, Slow, controller.signal);
  assert.ok(source);
  const a = source.createLoader(class {}), b = source.createLoader(class {});
  const first = a.read(new Uint8Array(64));
  const second = b.read(new Uint8Array(64));
  await a.seek(6n * BigInt(MiB));
  assert.equal(await first, -(1 << 20) + 4);
  hold.resolve();
  assert.equal(await second, 64);
  assert.deepEqual(reads, [0]);
  controller.abort();
  assert.ok(await b.read(new Uint8Array(64)) < 0);
  assert.equal(live.size, 0);
});

test('an unfinished direct read survives cache churn until its last reader leaves', { timeout: 5000 }, async t => {
  const { Input, ranges, live } = network();
  const waiting = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let stalls = 1;
  class Slow extends Input {
    override async read(bytes: Uint8Array) {
      if (!this.position && stalls) {
        stalls--;
        started.resolve();
        await waiting.promise;
      }
      return super.read(bytes);
    }
    override async stop() {
      if (!this.position) waiting.resolve();
      await super.stop();
    }
  }
  const source = await openDirectMatroska(url, Slow, t.signal);
  assert.ok(source);
  const a = source.createLoader(class {}), b = source.createLoader(class {});
  const mark = new Uint8Array(64).fill(99), out = new Uint8Array(64);
  const first = a.read(mark), second = b.read(mark);
  await started.promise;
  for (const pos of [6, 12, 18, 24]) {
    await b.seek(BigInt(pos * MiB));
    assert.equal(await b.read(out), 64);
    assert.equal(out[0], pos * MiB % 251);
    assert.ok(live.size <= 3);
    assert.ok([...live].some(input => input.position === 0));
  }
  await a.stop();
  assert.deepEqual(await Promise.all([first, second]), Array(2).fill(-(1 << 20) + 4));
  assert.deepEqual(mark, new Uint8Array(64).fill(99));
  assert.equal(live.size, 2);
  await b.seek(0n);
  assert.equal(await b.read(out), 64);
  assert.equal(out[5], 5);
  assert.equal(ranges.filter(range => range.from === 0).length, 2);
  source.close();
  assert.equal(live.size, 0);
});

test('a failed direct input is closed and retried from the unconsumed offset', async t => {
  const { Input, ranges, live } = network();
  let failures = 1;
  class Interrupted extends Input {
    override async read(bytes: Uint8Array) {
      const count = await super.read(bytes);
      if (failures) { failures--; return -1; }
      return count;
    }
  }
  const source = await openDirectMatroska(url, Interrupted, t.signal);
  assert.ok(source);
  const loader = source.createLoader(class {}), out = new Uint8Array(64).fill(99);
  await loader.seek(12345n);
  assert.equal(await loader.read(out), -(1 << 20) + 3);
  assert.equal(live.size, 0);
  assert.equal(await loader.read(out), out.length);
  assert.equal(ranges.at(-1)?.from, 12345);
  assert.equal(out[0], 12345 % 251);
  source.close();
});

test('unknown size and non-seekable sources use the original playback path', async t => {
  for (const { Input, live } of [network(0), network(length, false)]) {
    assert.equal(await openDirectMatroska(url, Input, t.signal), undefined);
    assert.equal(live.size, 0);
  }
});
