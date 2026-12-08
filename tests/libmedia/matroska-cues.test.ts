import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createCuesThumbnailScheduler, lookupCueByteRange, parseMatroskaCues, parseMatroskaHeaderIndex,
} from '../../packages/libmedia-custom/src/matroska-cues.ts';

function ebmlVintSize(value: number): Uint8Array {
  if (value < 0x7f) return Uint8Array.of(0x80 | value);
  if (value < 0x3fff) return Uint8Array.of(0x40 | (value >> 8), value & 0xff);
  return Uint8Array.of(0x20 | (value >> 16), (value >> 8) & 0xff, value & 0xff);
}

function ebmlUint(value: number): Uint8Array {
  if (value === 0) return Uint8Array.of(0);
  const bytes: number[] = [];
  let remaining = value;
  while (remaining > 0) { bytes.unshift(remaining & 0xff); remaining = Math.floor(remaining / 256); }
  return Uint8Array.from(bytes);
}

function ebmlElement(idBytes: readonly number[], payload: Uint8Array): Uint8Array {
  const size = ebmlVintSize(payload.length);
  const out = new Uint8Array(idBytes.length + size.length + payload.length);
  out.set(idBytes, 0);
  out.set(size, idBytes.length);
  out.set(payload, idBytes.length + size.length);
  return out;
}

function concat(...arrays: readonly Uint8Array[]): Uint8Array {
  const total = arrays.reduce((sum, a) => sum + a.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const a of arrays) { out.set(a, offset); offset += a.length; }
  return out;
}

test('parses Matroska SeekHead, Info TimestampScale and Cues into bounded keyframe byte ranges', () => {
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], Uint8Array.of());
  const seekEntry = ebmlElement([0x4d, 0xbb], concat(
    ebmlElement([0x53, 0xab], Uint8Array.of(0x1c, 0x53, 0xbb, 0x6b)),
    ebmlElement([0x53, 0xac], ebmlUint(900_000)),
  ));
  const seekHead = ebmlElement([0x11, 0x4d, 0x9b, 0x74], seekEntry);
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(1_000_000)));
  const segment = ebmlElement([0x18, 0x53, 0x80, 0x67], concat(seekHead, info));
  const header = concat(ebmlHeader, segment);

  const index = parseMatroskaHeaderIndex(header);
  assert.ok(index);
  assert.equal(index.timestampScaleNs, 1_000_000);
  assert.equal(index.cuesOffset, index.segmentDataOffset + 900_000);

  const cuePoint = (timeMs: number, track: number, clusterPos: number) => ebmlElement([0xbb], concat(
    ebmlElement([0xb3], ebmlUint(timeMs)),
    ebmlElement([0xb7], concat(
      ebmlElement([0xf7], ebmlUint(track)),
      ebmlElement([0xf1], ebmlUint(clusterPos)),
    )),
  ));
  const cuesPayload = ebmlElement([0x1c, 0x53, 0xbb, 0x6b], concat(
    cuePoint(0, 1, 1000),
    cuePoint(5000, 1, 300_000),
    cuePoint(10000, 1, 1_200_000),
  ));
  const cues = parseMatroskaCues(cuesPayload, index.segmentDataOffset, index.timestampScaleNs);
  assert.deepEqual(cues.map(c => [c.timeSeconds, c.trackNumber, c.clusterOffset - index.segmentDataOffset]), [
    [0, 1, 1000],
    [5, 1, 300_000],
    [10, 1, 1_200_000],
  ]);

  const range = lookupCueByteRange(cues, 7.2, 2_000_000, { preferredTrack: 1 });
  assert.ok(range);
  assert.equal(range.timeSeconds, 5);
  assert.equal(range.start, index.segmentDataOffset + 300_000);
  // Clamped to <= 512 KiB even though next cluster is 900 KiB away.
  assert.equal(range.end - range.start + 1, 512 * 1024);
});

test('debounces hovers, skips buffered intervals, aborts superseded ranges and silently trips circuit breaker > 800ms', async () => {
  const cues = [
    { timeSeconds: 0, trackNumber: 1, clusterOffset: 1000 },
    { timeSeconds: 10, trackNumber: 1, clusterOffset: 400_000 },
    { timeSeconds: 20, trackNumber: 1, clusterOffset: 800_000 },
  ];
  const aborted: number[] = [];
  const delivered: [number, string][] = [];
  let clock = 0;
  let nextTimerId = 1;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const pendingFetches: { start: number; timeSeconds: number; signal: AbortSignal; resolve: (value: { status: number; frame: string | null }) => void }[] = [];

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }
  async function advance(ms: number) {
    clock += ms;
    while (true) {
      let nextId: number | undefined;
      let nextDue = Infinity;
      for (const [id, entry] of timers) {
        if (entry.due <= clock && entry.due < nextDue) { nextDue = entry.due; nextId = id; }
      }
      if (nextId === undefined) break;
      const entry = timers.get(nextId)!;
      timers.delete(nextId);
      entry.fn();
      await flushMicrotasks();
    }
  }

  const scheduler = createCuesThumbnailScheduler<string>({
    cues, fileSize: 2_000_000, debounceMs: 25, maxLatencyMs: 800,
    isBuffered: seconds => seconds < 8,
    now: () => clock,
    schedule: (fn, ms) => {
      const id = nextTimerId++;
      timers.set(id, { due: clock + ms, fn });
      return id;
    },
    cancelSchedule: handle => { timers.delete(handle as number); },
    fetchRange: (range, signal) => new Promise(resolve => {
      signal.addEventListener('abort', () => {
        aborted.push(range.start);
        resolve({ status: 0, frame: null });
      }, { once: true });
      pendingFetches.push({ start: range.start, timeSeconds: range.timeSeconds, signal, resolve });
    }),
    onFrame: (t, frame) => delivered.push([t, frame]),
  });

  // Buffered range issues zero HTTP requests.
  scheduler.hover(4);
  await advance(50);
  assert.equal(scheduler.getRequestCount(), 0);

  // Rapid hover move before debounce finishes issues zero requests for the skipped target.
  scheduler.hover(12);
  await advance(10);
  scheduler.hover(22);
  await advance(25);
  assert.equal(scheduler.getRequestCount(), 1);
  assert.equal(pendingFetches.length, 1);
  clock += 50;
  pendingFetches.shift()!.resolve({ status: 206, frame: 'thumb@20' });
  await flushMicrotasks();
  assert.deepEqual(delivered, [[20, 'thumb@20']]);

  // Cached hit returns immediately with zero new requests.
  assert.equal(scheduler.hover(23), 'thumb@20');
  assert.equal(scheduler.getRequestCount(), 1);

  // Moving during an in-flight request aborts the old request (single concurrency).
  scheduler.hover(12);
  await advance(25);
  assert.equal(pendingFetches.length, 1);
  scheduler.cancel();
  pendingFetches.shift();
  await flushMicrotasks();
  assert.deepEqual(aborted, [400_000]);

  // Slow response (> 800 ms) silently trips the circuit breaker; further hovers make zero requests.
  scheduler.hover(12);
  await advance(25);
  assert.equal(pendingFetches.length, 1);
  clock += 950;
  pendingFetches.shift()!.resolve({ status: 206, frame: 'thumb@10' });
  await flushMicrotasks();
  assert.equal(scheduler.isCircuitBroken(), true);
  const countBefore = scheduler.getRequestCount();
  scheduler.hover(15);
  await advance(50);
  assert.equal(scheduler.getRequestCount(), countBefore);
  scheduler.close();
});
