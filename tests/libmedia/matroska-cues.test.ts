import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import test from 'node:test';
import { openMatroskaWindows, readMatroskaRange } from '../../packages/libmedia-custom/src/cluster-window.ts';
import {
  createCuesThumbnailScheduler, lookupCueByteRange, matroskaCuePacket, maxEncodedClusterBytes, parseMatroskaCues, parseMatroskaHeaderIndex, validateClusterPayload,
} from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { compactWindow, concat, ebmlElement, ebmlUint, ebmlVintSize, indexedMovie } from './ebml.ts';

test('out-of-range Matroska numbers and ambiguous source stream indices cannot select a different track', async t => {
  const descriptor = { endpoint: 'https://library.example/media', windowParameter: 'extent', tracksParameter: 'retain' };
  for (const [numbers, indices, expectedReads] of [
    [[1, 257, 4294967296], [3, 5], 1], [[1, 257, 257], [3, 5], 1], [[1, 257, 65540], [3, 3], 0],
    [[1, 257, 65540], [-1, 3], 0], [[1, 257, 65540], [3, 7.5], 0],
  ] as const) {
    const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(...numbers.map((n, i) =>
      ebmlElement([0xae], concat(ebmlElement([0xd7], ebmlUint(n)), ebmlElement([0x83], ebmlUint(i ? 2 : 1)))))));
    const cues = (start: number) => ebmlElement([0x1c, 0x53, 0xbb, 0x6b], ebmlElement([0xbb], concat(
      ebmlElement([0xb3], ebmlUint(0)), ebmlElement([0xb7], concat(ebmlElement([0xf7], ebmlUint(1)), ebmlElement([0xf1], ebmlUint(start)))))));
    const file = concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), ebmlElement([0x18, 0x53, 0x80, 0x67],
      concat(tracks, cues(tracks.length + cues(0).length), compactWindow)));
    let reads = 0;
    const result = await openMatroskaWindows({ rangeHeaders, descriptor, audioIndices: indices, selectedAudioIndex: indices[0], signal: t.signal,
      async fetcher() {
        reads++;
        return new Response(file.slice(), { status: 206, headers: { 'Content-Range': 'bytes 0-' + (file.length - 1) + '/' + file.length } });
      } });
    assert.equal(result, undefined);
    assert.equal(reads, expectedReads);
  }
});

test('extended headers serve playback and font slices even when the track table precedes the large header field', async t => {
  const limit = 1024 * 1024;
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(...[1, 2, 2].map((type, i) =>
    ebmlElement([0xae], concat(ebmlElement([0xd7], ebmlUint(i + 1)), ebmlElement([0x83], ebmlUint(type)))))));
  const padding = ebmlElement([0xec], new Uint8Array(70000).fill(17));
  const cues = (offset: number) => ebmlElement([0x1c, 0x53, 0xbb, 0x6b], ebmlElement([0xbb], concat(
    ebmlElement([0xb3], ebmlUint(0)), ebmlElement([0xb7], concat(ebmlElement([0xf7], ebmlUint(1)),
      ebmlElement([0xf1], Uint8Array.of(offset >>> 16, offset >>> 8, offset)))))));
  const attachments = ebmlElement([0x19, 0x41, 0xa4, 0x69], ebmlElement([0x61, 0xa7],
    ebmlElement([0x46, 0x5c], Uint8Array.from({ length: limit }, (_, i) => i % 251))));
  for (const fields of [concat(tracks, padding), concat(padding, tracks)]) {
    const file = concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()), ebmlElement([0x18, 0x53, 0x80, 0x67],
      concat(fields, cues(fields.length + cues(0).length), ebmlElement([0x1f, 0x43, 0xb6, 0x75], compactWindow.subarray(5)), attachments)));
    const ranges: string[] = [];
    let replaced = false;
    const windows = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
      windowParameter: 'extent', tracksParameter: 'retain' }, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(_, init) {
        const headers = new Headers(init?.headers), range = headers.get('Range')!;
        assert.equal(headers.get('If-Range'), ranges.length ? '"movie"' : null);
        ranges.push(range);
        const [start, end] = range.slice(6).split('-').map(Number) as [number, number];
        return new Response(file.slice(start, end + 1), { status: 206, headers: {
          'Content-Range': range.replace('=', ' ') + '/' + file.length, ETag: replaced ? '"other"' : '"movie"',
        } });
      } });
    assert.ok(windows);
    const video = windows.createLoader(class {});
    await video.seek(65536n);
    const sample = new Uint8Array(20);
    assert.equal(await video.read(sample), 20);
    assert.deepEqual(sample, file.slice(65536, 65556));
    const cached = await windows.readAttachmentRange(80000, 80300, t.signal);
    assert.deepEqual(cached, file.slice(80000, 80301));
    cached.fill(0);
    assert.deepEqual(await windows.readAttachmentRange(80000, 80300, t.signal), file.slice(80000, 80301));
    assert.deepEqual(ranges, ['bytes=0-65535', 'bytes=65536-1048575']);
    assert.deepEqual(await windows.readAttachmentRange(limit - 17, limit + 31, t.signal), file.slice(limit - 17, limit + 32));
    assert.equal(ranges.at(-1), 'bytes=1048576-1048607');
    assert.equal(windows.stats().retainedBytes, limit + 32);
    replaced = true;
    await assert.rejects(windows.readAttachmentRange(limit - 17, limit + 31, t.signal), /expected byte range/);
    assert.equal(windows.stats().fallbackReason, undefined);
    await video.stop();
  }
});

test('a cued keyframe within a partial playback prefix needs no additional timeline read', async t => {
  const file = indexedMovie();
  const ranges: string[] = [];
  const windows = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
    windowParameter: 'extent', tracksParameter: 'retain' }, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(_, init) {
      ranges.push(new Headers(init?.headers).get('Range')!);
      return new Response(file.slice(0, 65536), { status: 206, headers: { 'Content-Range': 'bytes 0-65535/' + file.length } });
    } });
  assert.ok(windows);
  const start = parseMatroskaHeaderIndex(file)!.firstCluster!, end = file.length - 1;
  const bytes = windows.bufferedRange(start, end);
  assert.ok(bytes);
  assert.equal(bytes.length, 65536 - start);
  assert.deepEqual(matroskaCuePacket(bytes, { start, end, timeSeconds: 0 }, 1, 1_000_000), Uint8Array.of(55));
  bytes.fill(0);
  assert.deepEqual(windows.bufferedRange(start, end), file.slice(start, 65536));
  assert.deepEqual(ranges, ['bytes=0-65535']);
});

test('relative subtitle and video Cues survive sparse audio removal, arbitrary reads and malformed gap fallback', async t => {
  const tracks = ebmlElement([0x16, 0x54, 0xae, 0x6b], concat(...[1, 2, 2, 17].map((type, i) =>
    ebmlElement([0xae], concat(ebmlElement([0xd7], ebmlUint(i + 1)), ebmlElement([0x83], ebmlUint(type)))))));
  const timestamp = ebmlElement([0xe7], ebmlUint(0));
  const removed = ebmlElement([0xa3], concat(Uint8Array.of(0x82, 0, 0, 0x80), new Uint8Array(76000).fill(0xab)));
  const video = ebmlElement([0xa3], Uint8Array.of(0x81, 0, 0, 0x80, 66));
  const subtitle = ebmlElement([0xa0], concat(ebmlElement([0xec], Uint8Array.of(1, 2)),
    ebmlElement([0xa1], Uint8Array.of(0x84, 0, 0, 0, 72, 105)), ebmlElement([0x9b], ebmlUint(1000))));
  const position = (track: number, offset: number, relative: number) => ebmlElement([0xb7], concat(
    ebmlElement([0xf7], ebmlUint(track)), ebmlElement([0xf1], Uint8Array.of(offset)), ebmlElement([0xf0], ebmlUint(relative))));
  const before = timestamp.length + removed.length, after = before + video.length + removed.length;
  const cues = (offset: number) => ebmlElement([0x1c, 0x53, 0xbb, 0x6b], ebmlElement([0xbb], concat(
    ebmlElement([0xb3], ebmlUint(0)), position(1, offset, before), position(4, offset, after))));
  const body = concat(timestamp, removed, video, removed, subtitle);
  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], body);
  const file = concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()),
    ebmlElement([0x18, 0x53, 0x80, 0x67], concat(tracks, cues(tracks.length + cues(0).length), cluster)));
  const start = file.length - cluster.length, headerSize = cluster.length - body.length;
  const gap = (length: number) => Uint8Array.of(0xec, 0x84, length >>> 24, length >>> 16, length >>> 8, length);
  const padding = ebmlElement([0xec], new Uint8Array(removed.length - 4));
  assert.equal(removed.length, padding.length);
  const expected = concat(cluster.subarray(0, headerSize), timestamp, padding, video, padding, subtitle);
  for (const fault of ['', 'missing-layout', 'short', 'misplaced', 'oversize', 'truncated', 'track', 'wrong-time', 'invalid-header', 'lace',
    'gap-limit', 'relay-cutoff', 'small-declaration', 'excess-body']) {
    let filtered = 0, raw = 0, pulls = 0, cancelled = 0;
    const validators: (string | null)[] = [];
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
      windowParameter: 'extent', tracksParameter: 'retain', layoutParameter: 'layout' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), request = new Headers(init?.headers);
        const window = url.searchParams.get('extent');
        if (!window) {
          raw++;
          validators.push(request.get('If-Range'));
          const [lo, hi] = request.get('Range')!.slice(6).split('-').map(Number) as [number, number];
          return new Response(file.slice(lo, hi + 1), { status: 206, headers: {
            'Content-Range': 'bytes ' + lo + '-' + hi + '/' + file.length, ETag: '"mkv"' } });
        }
        assert.equal(window, start + '-' + (file.length - 1));
        assert.equal(url.searchParams.get('layout'), 'sparse');
        assert.equal(url.searchParams.get('retain'), '1,3,4');
        assert.equal(request.get('If-Range'), '"mkv"');
        filtered++;
        const headers = new Headers({ 'X-Stream-Window-Range': 'bytes ' + window + '/' + file.length, 'X-Stream-Source-ETag': '"mkv"',
          'X-Stream-Raw-Bytes': String(cluster.length), 'X-Stream-Keep-Tracks': '1,3,4', 'X-Stream-Window-Layout': 'sparse' });
        if (fault === 'missing-layout') headers.delete('X-Stream-Window-Layout');
        const sample = video.slice();
        if (fault === 'track') sample[2] = 0x82;
        if (fault === 'lace') sample[5] = 0x84;
        if (fault === 'wrong-time') sample[4] = 1;
        const delta = fault === 'misplaced' ? 1 : 0;
        let first = gap(fault === 'oversize' ? 0xffffffff : removed.length - delta);
        if (fault === 'gap-limit') {
          // Exactly the right source extent and cue positions, one record
          // over the limit when the second audio block is included.
          const records = new Uint8Array(16384 * 6);
          for (let i = 0; i < 16383; i++) records.set(gap(2), i * 6);
          records.set(gap(removed.length - 16383 * 2), 16383 * 6);
          first = records;
        }
        if (fault === 'invalid-header') first[1] = 0xff;
        const result = concat(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff), timestamp, first, sample,
          gap(removed.length + delta - (fault === 'short' ? 1 : 0)), subtitle);
        if (['relay-cutoff', 'small-declaration', 'excess-body'].includes(fault)) {
          if (fault !== 'relay-cutoff') headers.set('Content-Length', fault === 'small-declaration' ? '6' : String(result.length - 1));
          return new Response(new ReadableStream<Uint8Array>({
            pull(controller) {
              if (++pulls === 1) controller.enqueue(fault === 'relay-cutoff' ? result.subarray(0, -1) : result);
              else controller.error(Error('Relay ended mid-window'));
            },
            cancel() { cancelled++; },
          }, { highWaterMark: 0 }), { headers });
        }
        return new Response(result.slice(0, fault === 'truncated' ? -1 : result.length), { headers });
      } });
    assert.ok(stream);
    const io = stream.createLoader(class {});
    await io.open();
    const reference = fault ? cluster : expected;
    for (const [offset, length] of [[headerSize + after, subtitle.length], [0, cluster.length],
      [headerSize + before - 2, video.length + 5], [70000, 137], [headerSize + timestamp.length + 1, 2]] as const) {
      await io.seek(BigInt(start + offset));
      const data = new Uint8Array(length);
      for (let at = 0; at < data.length;) {
        const n = await io.read(data.subarray(at));
        assert.ok(n > 0);
        at += n;
      }
      assert.deepEqual(data, reference.slice(offset, offset + length), fault);
    }
    assert.equal(filtered, 1, fault);
    assert.deepEqual(validators, [null, ...Array(raw - 1).fill('"mkv"')], fault);
    if (fault === 'small-declaration') assert.deepEqual([pulls, cancelled], [0, 1]);
    if (fault === 'excess-body') assert.deepEqual([pulls, cancelled], [1, 1]);
    if (fault === 'relay-cutoff') assert.equal(pulls, 2);
    if (!fault) {
      assert.deepEqual(stream.bufferedRange(start, file.length - 1), expected);
      assert.equal(raw, 2, 'The prefix and Cluster header are the only raw reads');
      assert.ok(stream.stats().strippedBytes > 150000);
    } else assert.equal(stream.stats().strippedBytes, 0);
    await io.stop();
  }
});

test('sparse transport growth is bounded by the number and minimum size of omitted elements', () => {
  const timestamp = Uint8Array.of(0xe7, 0x81, 0);
  const frame = Uint8Array.of(0xa3, 0x85, 0x81, 0, 0, 0x80, 66);
  const gap = Uint8Array.of(0xec, 0x84, 0, 0, 0, 2);
  const pair = concat(gap, frame);
  const count = 16384;
  const sourceSize = timestamp.length + (2 + frame.length) * count;
  const compactLimit = maxEncodedClusterBytes(sourceSize, false);
  const encoded = new Uint8Array(timestamp.length + pair.length * count);
  encoded.set(timestamp);
  for (let offset = timestamp.length; offset < encoded.length; offset += pair.length) encoded.set(pair, offset);
  assert.equal(compactLimit, 12 + sourceSize);
  assert.equal(maxEncodedClusterBytes(sourceSize, true), encoded.length + 12);
  assert.equal(maxEncodedClusterBytes(15, true), 12 + 15 + 6 * 4);
  assert.equal(maxEncodedClusterBytes(2, true), 14);
  assert.equal(validateClusterPayload(encoded, sourceSize, new Map(), new Set([1])).length, count);
  assert.throws(() => validateClusterPayload(concat(encoded, pair), sourceSize + 2 + frame.length, new Map(), new Set([1])),
    /Invalid sparse Cluster gap/);
});

test('compact validation matches every indexed video time by track, including negative deltas and late timestamps', () => {
  const timestamp = ebmlElement([0xe7], ebmlUint(300));
  const early = ebmlElement([0xa3], Uint8Array.of(0x81, 255, 246, 0x80, 11));
  const late = ebmlElement([0xa0], ebmlElement([0xa1], Uint8Array.of(0x81, 0, 20, 0, 12)));
  const alternate = late.slice();
  alternate[4] = 0x83;
  const times = new Map([[1, new Set([290, 320])]]);
  const check = (payload: Uint8Array) => validateClusterPayload(payload, 1024, undefined, new Set([1, 3]), times);
  assert.deepEqual(check(concat(early, timestamp, late)), []);
  assert.throws(() => check(concat(timestamp, early, alternate)), /indexed video/);
  assert.throws(() => check(concat(timestamp, early, early)), /indexed video/);
  assert.throws(() => check(concat(timestamp, early, late, timestamp)), /timestamp/);
  assert.deepEqual(check(concat(timestamp, early, late)), []);
});

test('sparse video cues bind each signed frame time to its own outer or inner position before a late Timestamp', () => {
  const first = ebmlElement([0xa3], Uint8Array.of(0x81, 255, 246, 0x80, 11));
  const block = ebmlElement([0xa1], Uint8Array.of(0x81, 0, 20, 0, 12));
  const second = ebmlElement([0xa0], concat(ebmlElement([0xec], Uint8Array.of(0)), block));
  const timestamp = ebmlElement([0xe7], ebmlUint(300));
  const payload = concat(first, second, timestamp);
  const keep = new Set([1]);
  const clocks = new Map([[1, { scale: 1.5, delayTicks: 3 }]]);
  const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], payload);
  const check = (at: number, a: number, b: number) => validateClusterPayload(payload, payload.length, new Map([
    [0, { track: 1, time: a }], [at, { track: 1, time: b }],
  ]), keep, undefined, clocks);
  for (const at of [first.length, first.length + second.length - block.length]) {
    assert.deepEqual(check(at, 282, 327), []);
    assert.throws(() => check(at, 327, 282), /indexed video/);
    assert.throws(() => check(at, 281, 326), /indexed video/);
    const range = { start: 0, end: cluster.length - 1, relativePosition: at, timeSeconds: 0.327 };
    assert.deepEqual(matroskaCuePacket(cluster, range, 1, 1e6, clocks.get(1)), Uint8Array.of(12));
    assert.equal(matroskaCuePacket(cluster, { ...range, timeSeconds: 0.282 }, 1, 1e6, clocks.get(1)), undefined);
    assert.equal(matroskaCuePacket(cluster.subarray(0, -timestamp.length), range, 1, 1e6, clocks.get(1)), undefined);
  }
  assert.deepEqual(validateClusterPayload(payload, payload.length, undefined, keep, new Map([[1, new Set([282, 327])]]), clocks), []);
  for (const bad of [first, second, timestamp, ebmlElement([0xaf], block), ebmlElement([0xa2], block)]) {
    for (const children of [concat(bad, block), concat(block, bad)]) {
      assert.throws(() => validateClusterPayload(concat(timestamp, ebmlElement([0xa0], children)), 256, undefined, keep), /BlockGroup/);
    }
  }
  for (const bad of [block, ebmlElement([0xa2], block), ebmlElement([0xaf], block)]) {
    assert.throws(() => validateClusterPayload(concat(timestamp, bad), 256, undefined, keep), /Cluster child/);
  }
});

test('Matroska track clocks read finite positive big-endian floats and nanosecond codec delay', () => {
  const header = (scale: Uint8Array) => concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()),
    ebmlElement([0x18, 0x53, 0x80, 0x67], ebmlElement([0x16, 0x54, 0xae, 0x6b], ebmlElement([0xae], concat(
      ebmlElement([0xd7], ebmlUint(1)), ebmlElement([0x83], ebmlUint(1)),
      ebmlElement([0x23, 0x31, 0x4f], scale), ebmlElement([0x56, 0xaa], ebmlUint(3e6)))))));
  for (const width of [4, 8]) {
    const bytes = new Uint8Array(width);
    for (const scale of [1.5, 0, -1, Infinity, NaN]) {
      const view = new DataView(bytes.buffer);
      if (width === 4) view.setFloat32(0, scale);
      else view.setFloat64(0, scale);
      const data = header(bytes);
      const index = parseMatroskaHeaderIndex(concat(Uint8Array.of(12), data).subarray(1));
      if (scale === 1.5) assert.deepEqual(index?.tracks, [{ number: 1, type: 1, timestampScale: scale, codecDelayNs: 3e6 }]);
      else assert.equal(index, undefined);
    }
  }
  assert.equal(parseMatroskaHeaderIndex(header(Uint8Array.of(1))), undefined);
});

test('unknown-size Clusters stop at indexed siblings and malformed compact responses fall back to source bytes', async t => {
  const timestamp = ebmlElement([0xe7], ebmlUint(0));
  const removed = ebmlElement([0xa3], concat(Uint8Array.of(0x82, 0, 0, 0x80), new Uint8Array(90000).fill(42)));
  const video = ebmlElement([0xa3], Uint8Array.of(0x81, 0, 0, 0x80, 55));
  const body = concat(timestamp, removed, video);
  const file = indexedMovie(body);
  const start = parseMatroskaHeaderIndex(file)!.firstCluster!;
  const header = file.length - body.length - start;
  const gap = Uint8Array.of(0xec, 0x84, 0, removed.length >>> 16, removed.length >>> 8, removed.length);
  const tags = ebmlElement([0x12, 0x54, 0xc3, 0x67], new Uint8Array());
  const unexpected = new Map([
    ['position', ebmlElement([0xa7], ebmlUint(start))], ['previous', ebmlElement([0xab], ebmlUint(8192))],
    ['checksum', ebmlElement([0xbf], new Uint8Array(4))], ['unmarked-gap', gap],
    ['misplaced-duration', ebmlElement([0x9b], ebmlUint(1000))],
    ['reserved-simple', ebmlElement([0xa3], Uint8Array.of(0x83, 0, 0, 0x90, 1))],
    ['reserved-group', ebmlElement([0xa0], ebmlElement([0xa1], Uint8Array.of(0x83, 0, 0, 0x80, 1)))],
    ['unsafe-duration', ebmlElement([0xa0], concat(ebmlElement([0x9b], Uint8Array.of(32, 0, 0, 0, 0, 0, 0)),
      ebmlElement([0xa1], Uint8Array.of(0x83, 0, 0, 0, 1))))],
    ['duplicate-duration', ebmlElement([0xa0], Uint8Array.of(0x9b, 0x81, 8, 0xa1, 0x85, 0x83, 0, 0, 0, 1, 0x9b, 0x81, 4))],
  ]);
  for (const fault of ['track', 'cut', 'sibling', 'unknown', 'missing-gap', 'extra-section', 'lost-frame', 'shifted', 'no-time',
    'wrong-length', 'fraction', 'combined', 'unsafe-ticks', ...unexpected.keys(), 'sparse-checksum']) {
    const sparse = ['unknown', 'missing-gap', 'extra-section', 'sparse-checksum'].includes(fault);
    const original = concat(file, tags);
    if (sparse) original.set([0x3f, 0xff, 0xff], start + 4);
    let requested = 0;
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
      windowParameter: 'extent', tracksParameter: 'retain', layoutParameter: 'layout' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), window = url.searchParams.get('extent');
        const [lo, hi] = (window ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const range = 'bytes ' + lo + '-' + hi + '/' + original.length;
        if (!window) return new Response(original.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': range } });
        assert.equal(window, start + '-' + (file.length - 1));
        assert.equal(url.searchParams.get('layout'), sparse ? 'sparse' : null);
        requested++;
        const frame = video.slice();
        if (fault === 'track') frame[2] = 0x82;
        if (fault === 'shifted') frame[4] = 1;
        const extra = fault === 'extra-section' ? tags : fault === 'sparse-checksum' ? unexpected.get('checksum') : undefined;
        const remainder = removed.length - (extra?.length ?? 0);
        const clock = fault === 'unsafe-ticks' ? ebmlElement([0xe7], Uint8Array.of(0, 0x20, 0, 0, 0, 0, 0, 1)) : timestamp;
        const encoded = concat(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff), fault === 'no-time' ? new Uint8Array() : clock,
          fault === 'unknown' ? gap : extra ? concat(extra, Uint8Array.of(0xec, 0x84, 0, remainder >>> 16, remainder >>> 8, remainder))
            : unexpected.get(fault) ?? new Uint8Array(),
          fault === 'sibling' ? tags : fault === 'cut' ? frame.subarray(0, -1) : fault === 'lost-frame' ? new Uint8Array() : frame);
        const length = String(hi - lo + 1);
        const rawBytes = fault === 'fraction' ? length + '.0' : fault === 'combined' ? length + ', ' + length : '000' + length;
        return new Response(encoded.slice(), { headers: { 'X-Stream-Window-Range': range,
          'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': rawBytes,
          ...(fault === 'wrong-length' && { 'Content-Length': String(encoded.length + 1) }),
          ...(sparse && { 'X-Stream-Window-Layout': 'sparse' }) } });
      } });
    assert.ok(stream);
    const io = stream.createLoader(class {}), sample = new Uint8Array(8);
    await io.seek(70000n);
    assert.equal(await io.read(sample), 8);
    assert.equal(requested, 1, fault);
    assert.deepEqual(sample, fault === 'unknown' ? new Uint8Array(8) : original.slice(70000, 70008), fault);
    assert.equal(stream.stats().strippedBytes > 0, fault === 'unknown', fault);
    if (fault === 'unknown') {
      const cached = stream.bufferedRange(start, file.length - 1)!;
      assert.deepEqual(cached.slice(0, header), original.slice(start, start + header));
      assert.deepEqual(cached.slice(-video.length), video);
    }
    await io.stop();
  }
});

test('seeking or stopping one decoder releases its pending reads without consuming a shared Cluster', { timeout: 5000 }, async t => {
  const timestamp = ebmlElement([0xe7], ebmlUint(0));
  const skipped = ebmlElement([0xa3], concat(Uint8Array.of(0x82, 0, 0, 0x80), new Uint8Array(120000).fill(42)));
  const keyframe = ebmlElement([0xa3], Uint8Array.of(0x81, 0, 0, 0x80, 0x56));
  const file = indexedMovie(concat(timestamp, skipped, keyframe));
  const start = parseMatroskaHeaderIndex(file)!.firstCluster!;
  const aborted = -(1 << 20) + 4, endOfFile = -(1 << 20);
  let release!: () => void, entered!: () => void, windows = 0;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { entered = resolve; });
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
    windowParameter: 'extent', tracksParameter: 'retain' }, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(input, init) {
      const request = new Headers(init?.headers);
      const window = new URL(String(input)).searchParams.get('extent');
      const [lo, hi] = (window ?? request.get('Range')!.slice(6)).split('-').map(Number) as [number, number];
      const extent = 'bytes ' + lo + '-' + hi + '/' + file.length;
      if (!window) return new Response(file.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': extent } });
      windows++;
      entered();
      await delayed;
      assert.equal(init?.signal?.aborted, false);
      return new Response(concat(Uint8Array.of(0x1f, 0x43, 0xb6, 0x75, 0xff), timestamp, keyframe).slice(), { headers: {
        'X-Stream-Window-Range': extent, 'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': String(hi - lo + 1) } });
    } });
  assert.ok(stream);
  const video = stream.createLoader(class {}), audio = stream.createLoader(class {}), old = stream.createLoader(class {});
  const mark = new Uint8Array(8).fill(99), tail = new Uint8Array(8).fill(77);
  await Promise.all([video.seek(70000n), old.seek(72000n), audio.seek(BigInt(file.length - 4))]);
  const stale = [video.read(mark), video.read(mark), old.read(mark)];
  const active = [audio.read(tail), audio.read(tail)];
  await started;
  await video.seek(0n);
  await old.stop();
  assert.deepEqual(await Promise.all(stale), [aborted, aborted, aborted]);
  assert.equal(await old.read(mark), aborted);
  const head = new Uint8Array(8);
  assert.equal(await video.read(head), 8);
  assert.deepEqual(head, file.slice(0, 8));
  release();
  assert.deepEqual(await Promise.all(active), [4, endOfFile]);
  assert.deepEqual(tail, Uint8Array.of(0, 0, 0, 0, 77, 77, 77, 77));
  assert.equal(await video.read(head), 8);
  assert.deepEqual(head, file.slice(8, 16));
  assert.deepEqual(mark, new Uint8Array(8).fill(99));
  for (const end of [start + 31, file.length - 1]) {
    const bytes = stream.bufferedRange(start, end);
    assert.ok(bytes);
    assert.deepEqual(matroskaCuePacket(bytes, { start, end, timeSeconds: 0 }, 1, 1_000_000), Uint8Array.of(0x56));
  }
  assert.equal(windows, 1);
  assert.equal(stream.stats().fallbackReason, undefined);
  await Promise.all([audio.stop(), video.stop()]);
});

test('slow continuous prefix, probe, Cluster and preview reads keep their route through EOF', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = indexedMovie();
  const requests: AbortSignal[] = [];
  let windows = 0;
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
    fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'retain' },
    audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(input, init) {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/auto');
      requests.push(init!.signal!);
      const window = url.searchParams.get('extent');
      const range = window ?? new Headers(init?.headers).get('Range')!.slice(6);
      const [start, end] = range.split('-').map(Number) as [number, number];
      const bytes = window ? compactWindow : file.slice(start, end + 1);
      const span = 'bytes ' + range + '/' + file.length;
      if (window) windows++;
      let step = 0;
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          t.mock.timers.tick(10000);
          if (step === 0) controller.enqueue(bytes.slice(0, 5));
          else if (step === 1) controller.enqueue(bytes.slice(5));
          else controller.close();
          step++;
        },
      }, { highWaterMark: 0 });
      return window ? new Response(body, { headers: {
        'X-Stream-Window-Range': span, 'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': String(end - start + 1),
      } }) : new Response(body, { status: 206, headers: { 'Content-Range': span } });
    } });
  assert.ok(stream);
  const decoder = stream.createLoader(class {}), output = new Uint8Array(8).fill(99);
  await decoder.seek(70000n);
  assert.equal(await decoder.read(output), output.length);
  assert.deepEqual(output, new Uint8Array(8));
  assert.equal(windows, 1);
  const preview = await stream.previewRange(66000, 66511, t.signal);
  assert.equal(preview.status, 206);
  assert.deepEqual(preview.bytes, file.slice(66000, 66512));
  assert.equal(stream.stats().fallbackReason, undefined);
  assert.equal(stream.stats().retainedBytes, 65536 + 12 + compactWindow.length + 512);
  t.mock.timers.tick(60000);
  assert.ok(requests.every(signal => !signal.aborted));
  await decoder.stop();
});

test('late headers, empty chunks and missing EOF cannot keep a window open', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const file = indexedMovie();
  for (const phase of ['headers', 'first-byte', 'eof']) {
    const late = Promise.withResolvers<Response>(), ready = Promise.withResolvers<void>();
    let cancelled = 0, pulls = 0;
    const open = openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
      windowParameter: 'extent', tracksParameter: 'retain' }, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher() {
        if (phase === 'headers') { ready.resolve(); return late.promise; }
        t.mock.timers.tick(14000);
        const body = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (pulls++ === 0) controller.enqueue(phase === 'eof' ? file.slice(0, 65536) : new Uint8Array());
            else ready.resolve();
          },
          cancel() { cancelled++; return new Promise(() => {}); },
        }, { highWaterMark: 0 });
        return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes 0-65535/' + file.length } });
      } });
    await ready.promise;
    t.mock.timers.tick(phase === 'first-byte' ? 999 : 14999);
    assert.equal(cancelled, 0);
    t.mock.timers.tick(1);
    await assert.rejects(open, { name: 'TimeoutError' });
    if (phase === 'headers') {
      late.resolve(new Response(new ReadableStream({ cancel() { cancelled++; } })));
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(cancelled, 1);
  }
});

test('only the last reader cancels a shared probe or Cluster body and the next seek reopens it', { timeout: 5000 }, async t => {
  const file = indexedMovie();
  for (const phase of ['probe', 'headers', 'body']) {
    const entered = Promise.withResolvers<void>();
    let cancellations = 0, probes = 0, windows = 0, fallbacks = 0;
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
      fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'retain' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), request = init!.signal!;
        if (url.pathname !== '/auto') fallbacks++;
        const window = url.searchParams.get('extent');
        const range = window ?? new Headers(init?.headers).get('Range')!.slice(6);
        const [start, end] = range.split('-').map(Number) as [number, number];
        const span = 'bytes ' + range + '/' + file.length;
        if (window) windows++;
        else if (start > 0) probes++;
        if (probes === 1 && (window ? phase === 'headers' : phase === 'probe')) {
          entered.resolve();
          return new Promise<Response>((_, reject) => {
            request.addEventListener('abort', () => { cancellations++; reject(request.reason); }, { once: true });
          });
        }
        if (!window) return new Response(file.slice(start, end + 1), { status: 206, headers: { 'Content-Range': span } });
        const bytes = compactWindow;
        const body = phase === 'body' && windows === 1 ? new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(bytes.slice(0, 5));
            request.addEventListener('abort', () => { cancellations++; controller.error(request.reason); }, { once: true });
            entered.resolve();
          },
        }) : bytes;
        return new Response(body, { headers: {
          'X-Stream-Window-Range': span, 'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': String(end - start + 1) } });
      } });
    assert.ok(stream);
    const a = stream.createLoader(class {}), b = stream.createLoader(class {});
    await Promise.all([a.seek(70000n), b.seek(71000n)]);
    const old = new Uint8Array(8).fill(99), current = new Uint8Array(8).fill(77);
    const reads = [a.read(old), b.read(old)];
    await entered.promise;
    await b.stop();
    assert.equal(cancellations, 0, phase);
    await a.seek(71000n);
    assert.equal(cancellations, 1, phase);
    const fresh = a.read(current);
    assert.deepEqual(await Promise.all(reads), Array(2).fill(-(1 << 20) + 4));
    assert.equal(await fresh, current.length);
    assert.deepEqual(old, new Uint8Array(8).fill(99));
    assert.deepEqual(current, new Uint8Array(8));
    assert.equal(probes, 2);
    assert.equal(windows, phase === 'probe' ? 1 : 2);
    assert.equal(fallbacks, 0);
    assert.equal(stream.stats().fallbackReason, undefined);
    await a.stop();
  }
});

test('a refused media range reaches only the active decoder and cannot start another route', async t => {
  const file = indexedMovie();
  const descriptor = { endpoint: 'https://library.example/auto', fallbackEndpoint: 'https://library.example/server',
    windowParameter: 'extent', tracksParameter: 'retain' };
  for (const phase of ['prefix', 'probe', 'compact', 'raw']) {
    const requested: string[] = [], failures: string[] = [];
    const opened = openMatroskaWindows({ rangeHeaders, descriptor, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), compact = url.searchParams.get('extent');
        const range = compact ?? new Headers(init?.headers).get('Range')!.slice(6);
        const [start, end] = range.split('-').map(Number) as [number, number];
        const step = !start ? 'prefix' : compact ? 'compact' : end - start === 11 ? 'probe' : 'raw';
        requested.push(url.pathname + '/' + step);
        if (phase === step) return new Response('private response', { status: 429, statusText: 'private message' });
        const body = phase === 'raw' && step === 'probe' ? new Uint8Array(12) : file.slice(start, end + 1);
        return new Response(body, { status: 206, headers: { 'Content-Range': 'bytes ' + range + '/' + file.length } });
      } });
    if (phase === 'prefix') await assert.rejects(opened, { message: 'media-http-429' });
    else {
      const source = await opened;
      assert.ok(source);
      const decoder = source.createLoader(class {}, error => failures.push(error.message));
      await decoder.seek(phase === 'raw' ? 66000n : 70000n);
      assert.equal(await decoder.read(new Uint8Array(8)), -(1 << 20) + 3);
      assert.deepEqual(failures, ['media-http-429']);
      await decoder.stop();
    }
    assert.equal(requested.at(-1), '/auto/' + phase);
    assert.equal(requested.some(request => request.startsWith('/server')), false);
  }
});

test('a transient Cluster probe failure is not cached for the rest of the session', async t => {
  const file = indexedMovie();
  let probes = 0;
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
    windowParameter: 'extent', tracksParameter: 'retain' }, audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(input, init) {
      const window = new URL(String(input)).searchParams.get('extent');
      const range = window ?? new Headers(init?.headers).get('Range')!.slice(6);
      const [start, end] = range.split('-').map(Number) as [number, number];
      const span = 'bytes ' + range + '/' + file.length;
      if (window) return new Response(compactWindow, { headers: {
        'X-Stream-Window-Range': span, 'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': String(end - start + 1) } });
      if (start && ++probes === 1) throw Error('Disconnected');
      return new Response(file.slice(start, end + 1), { status: 206, headers: { 'Content-Range': span } });
    } });
  assert.ok(stream);
  const io = stream.createLoader(class {}), bytes = new Uint8Array(8).fill(42);
  await io.seek(70000n);
  assert.equal(await io.read(bytes), -(1 << 20) + 3);
  assert.equal(await io.read(bytes), 8);
  assert.equal(probes, 2);
  assert.deepEqual(bytes, new Uint8Array(8));
  await io.stop();
});

test('a superseded raw read cancels HTTP without retiring the preferred route', { timeout: 5000 }, async t => {
  const file = indexedMovie();
  let started!: () => void, cancelled = false;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const routes: string[] = [];
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
    fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'retain' },
    audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
    async fetcher(input, init) {
      const url = new URL(String(input));
      routes.push(url.pathname);
      if (url.searchParams.has('extent')) {
        // A valid but too short saving to fit even a Void header requires a raw read.
        const range = url.searchParams.get('extent')!;
        const [start, end] = range.split('-').map(Number) as [number, number];
        const payload = ebmlElement([0xa3], concat(Uint8Array.of(0x83, 0, 0, 0x80), new Uint8Array(119995)));
        return new Response(concat(compactWindow, payload).slice(), { headers: {
          'X-Stream-Window-Range': 'bytes ' + range + '/' + file.length,
          'X-Stream-Keep-Tracks': '1,3', 'X-Stream-Raw-Bytes': String(end - start + 1) } });
      }
      const [lo, hi] = new Headers(init?.headers).get('Range')!.slice(6).split('-').map(Number) as [number, number];
      if (lo === 70000) {
        started();
        return new Promise<Response>((_, reject) => {
          init!.signal!.addEventListener('abort', () => { cancelled = true; reject(init!.signal!.reason); }, { once: true });
        });
      }
      return new Response(file.slice(lo, hi + 1), { status: 206, headers: { 'Content-Range': 'bytes ' + lo + '-' + hi + '/' + file.length } });
    } });
  assert.ok(stream);
  const io = stream.createLoader(class {});
  await io.seek(70000n);
  const cancelledRead = io.read(new Uint8Array(7));
  await waiting;
  await io.seek(71000n);
  assert.equal(await cancelledRead, -(1 << 20) + 4);
  assert.equal(cancelled, true);
  const out = new Uint8Array(7);
  assert.equal(await io.read(out), 7);
  assert.deepEqual(out, file.slice(71000, 71007));
  assert.deepEqual(routes, Array(5).fill('/auto'));
  assert.equal(stream.stats().fallbackReason, undefined);
  await io.stop();
});

test('a seek during fallback cannot move another cursor to an unverified server route', { timeout: 5000 }, async t => {
  const file = indexedMovie();
  for (const stage of ['probe', 'window', 'after-probe', 'original']) {
    const calls: string[] = [];
    const waiting = Promise.withResolvers<void>();
    let restored = false, cancelled = false;
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
      fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'retain' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), server = url.pathname === '/server';
        const window = url.searchParams.get('extent');
        const [start, end] = (window ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const request = window ? 'window' : start === 0 ? 'prefix' : end - start === 11 ? 'probe' : 'original';
        calls.push(url.pathname + '/' + request);
        if (!restored && !server && (window || request === 'probe' && ['probe', 'after-probe'].includes(stage)))
          throw TypeError('Storage unavailable');
        if (server && (request === stage || request === 'window' && stage === 'after-probe')) {
          waiting.resolve();
          return new Promise<Response>((_, reject) => {
            init!.signal!.addEventListener('abort', () => { cancelled = true; reject(init!.signal!.reason); }, { once: true });
          });
        }
        const extent = 'bytes ' + start + '-' + end + '/' + file.length;
        if (window) return new Response(compactWindow, { headers: {
          'X-Stream-Window-Range': extent, 'X-Stream-Keep-Tracks': '1,3',
          'X-Stream-Raw-Bytes': String(end - start + 1), 'X-Stream-Strip-Mode': 'redirect-proxy',
          'X-Stream-Source-ETag': server ? '"different"' : '"movie"',
        } });
        return new Response(file.slice(start, end + 1), { status: 206, headers: { 'Content-Range': extent, ETag: '"movie"' } });
      } });
    assert.ok(stream);
    const video = stream.createLoader(class {}), audio = stream.createLoader(class {});
    await video.seek(70000n);
    const pending = video.read(new Uint8Array(8));
    await waiting.promise;
    assert.equal(stream.stats().fallbackReason, undefined, stage);
    await video.seek(71000n);
    assert.equal(await pending, -(1 << 20) + 4);
    assert.ok(cancelled, stage);
    assert.equal(stream.stats().fallbackReason, undefined, stage);
    restored = true;
    const before = calls.length;
    await audio.seek(70000n);
    const out = new Uint8Array(8).fill(99);
    assert.equal(await audio.read(out), 8);
    assert.deepEqual(out, new Uint8Array(8));
    assert.deepEqual(calls.slice(before), ['/auto/probe', '/auto/window']);
    assert.equal(stream.stats().deliveryMode, 'redirect-proxy');
    await video.stop();
    await audio.stop();
  }
});

test('a failed origin read or mismatched compact edition switches to the validated server route', async () => {
  const bytes = indexedMovie();
  const descriptor = { endpoint: 'https://library.example/media?route=auto', fallbackEndpoint: 'https://library.example/media?route=server',
    windowParameter: 'window', tracksParameter: 'tracks' };
  for (const fault of ['blocked-prefix', 'blocked-probe', 'different-edition', 'missing-tag', 'wrong-size', 'raw-validator',
    'duplicate-prefix', 'duplicate-date', 'login',
    'X-Stream-Retained-Bytes', 'X-Stream-Stripped-Tracks', 'X-Stream-Stripped-Bytes', 'encoded', 'multipart', 'both-replaced']) {
    const calls: string[] = [];
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor, audioIndices: [3, 7], selectedAudioIndex: 7,
      signal: new AbortController().signal,
      async fetcher(input, init) {
        const url = new URL(String(input)), request = new Headers(init?.headers);
        const preferred = url.searchParams.get('route') === 'auto';
        const window = url.searchParams.get('window');
        const [start, end] = (window ?? request.get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const op = window ? 'window' : start ? 'probe' : 'prefix';
        if (start) assert.equal(request.get('If-Range'), '"v1"');
        calls.push(url.searchParams.get('route') + '-' + op);
        if (preferred && fault === 'blocked-' + op) throw new TypeError('Cross-origin request refused');
        const extent = 'bytes ' + start + '-' + end + '/' + bytes.length;
        if (preferred && !window && !start && fault === 'duplicate-prefix') {
          return new Response(bytes.slice(start, end + 1), { status: 206,
            headers: { ETag: '"v1", "v2"', 'Content-Range': extent } });
        }
        if (!window) return new Response(bytes.slice(start, end + 1), { status: 206, headers: { ETag: '"v1"', 'Content-Range': extent } });
        const headers = new Headers({ 'X-Stream-Window-Range': extent, 'X-Stream-Keep-Tracks': '1,3',
          'X-Stream-Strip-Mode': preferred ? 'redirect-proxy' : 'server',
          'X-Stream-Raw-Bytes': String(end - start + (preferred && fault === 'wrong-size' ? 0 : 1)),
          'X-Stream-Source-ETag': fault === 'both-replaced' || preferred && fault === 'different-edition' ? '"v2"' : '"v1"' });
        if (preferred && fault === 'raw-validator') headers.set('ETag', '"v1"');
        if (preferred && fault === 'duplicate-date') {
          const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
          headers.set('X-Stream-Source-Last-Modified', date + ', ' + date);
        }
        if (preferred && fault.startsWith('X-Stream-')) headers.set(fault, '1');
        if (preferred && fault === 'encoded') headers.set('Content-Encoding', 'gzip');
        if (preferred && fault === 'multipart') headers.set('Content-Type', 'Multipart/byteranges; boundary=multi');
        if (preferred && fault === 'login') headers.set('Content-Type', 'text/html; charset=UTF-8');
        if (preferred && fault === 'missing-tag') headers.delete('X-Stream-Source-ETag');
        return new Response(compactWindow, { headers });
      } });
    assert.ok(stream);
    const io = stream.createLoader(class {}), output = new Uint8Array(64);
    await io.seek(70000n);
    assert.equal(await io.read(output), output.length);
    const raw = fault === 'both-replaced';
    assert.deepEqual(output, raw ? bytes.slice(70000, 70064) : new Uint8Array(64), fault);
    assert.equal(stream.stats().deliveryMode, 'server');
    assert.equal(stream.stats().strippedTracks, raw ? 0 : 1);
    assert.ok(stream.stats().fallbackReason);
    assert.ok(calls.includes('server-window'));
    const hover = new AbortController();
    const before = calls.length;
    assert.deepEqual(stream.bufferedRange(0, 511), bytes.slice(0, 512));
    await assert.rejects(stream.previewRange(66000, 66511, AbortSignal.abort()));
    assert.equal(calls.length, before, 'Cached or cancelled previews must not fetch');
    assert.deepEqual((await stream.previewRange(66000, 66511, hover.signal)).bytes, bytes.slice(66000, 66512));
    assert.deepEqual(calls.slice(before), ['server-probe']);
    assert.ok(calls.slice(calls.findIndex(call => call.startsWith('server-'))).every(call => call.startsWith('server-')));
    await io.stop();
  }
});

test('unversioned windows retain their original route and reject storage changes behind the same URL', async t => {
  const bytes = indexedMovie();
  for (const weak of [true, false]) {
    const calls: string[] = [];
    const source = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
      fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'tracks' },
      signal: t.signal, audioIndices: [3, 7], selectedAudioIndex: 7,
      async fetcher(input, init) {
        const url = new URL(String(input)), request = new Headers(init?.headers);
        const span = url.searchParams.get('extent');
        const [start, end] = (span ?? request.get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        calls.push(url.pathname + (span ? '/window' : '/' + start));
        if (span) return new Response(null, { status: 502 });
        if (start === 71234 && url.pathname === '/auto') throw Error('Attachment unavailable');
        const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length });
        if (weak) headers.set('ETag', 'W/"cut"');
        const body = url.pathname === '/auto' ? bytes.slice(start, end + 1) : new Uint8Array(end - start + 1);
        const response = new Response(body, { status: 206, headers });
        const host = start === 72345 ? 'other' : 'first';
        return Object.defineProperties(response, { redirected: { value: true }, url: { value: 'https://' + host + '.example/movie' } });
      } });
    assert.ok(source);
    const io = source.createLoader(class {}), sample = new Uint8Array(8);
    await io.seek(70000n);
    assert.equal(await io.read(sample), 8);
    assert.deepEqual(sample, bytes.slice(70000, 70008));
    await assert.rejects(source.readAttachmentRange(71234, 71249, t.signal), /Attachment unavailable/);
    await assert.rejects(source.previewRange(72345, 72360, t.signal), /storage change/);
    assert.deepEqual((await source.previewRange(73000, 73015, t.signal)).bytes, bytes.slice(73000, 73016));
    assert.ok(calls.includes('/auto/window'));
    assert.ok(calls.every(path => path.startsWith('/auto/')));
    assert.equal(source.stats().fallbackReason, undefined);
    await io.stop();
  }
});

test('filtered bytes cannot hide a storage redirect behind a stable unversioned relay', async t => {
  const bytes = indexedMovie(), origin = 'A'.repeat(43), other = 'E'.repeat(43);
  const fields = { ...rangeHeaders, storageOrigin: 'Storage-Id' };
  for (const id of [origin, other, undefined, 'B'.repeat(43), origin + ', ' + origin]) {
    let active = origin, windows = 0;
    const source = await openMatroskaWindows({ rangeHeaders: fields,
      descriptor: { endpoint: 'https://library.example/auto', windowParameter: 'extent', tracksParameter: 'tracks' },
      signal: t.signal, audioIndices: [3, 7], selectedAudioIndex: 7,
      async fetcher(input, init) {
        const span = new URL(String(input)).searchParams.get('extent');
        const [start, end] = (span ?? new Headers(init?.headers).get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const extent = 'bytes ' + start + '-' + end + '/' + bytes.length;
        if (!span) return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
          'Content-Range': extent, [fields.storageOrigin]: active,
        } });
        windows++;
        const headers = new Headers({ [fields.windowRange]: extent, [fields.tracks]: '1,3',
          [fields.rawBytes]: String(end - start + 1) });
        if (id) headers.set(fields.storageOrigin, id);
        return new Response(compactWindow, { headers });
      } });
    assert.ok(source);
    const io = source.createLoader(class {}), sample = new Uint8Array(8);
    await io.seek(70000n);
    assert.equal(await io.read(sample), 8);
    assert.equal(windows, 1);
    assert.equal(source.stats().strippedBytes > 0, id === origin);
    if (id !== origin) assert.deepEqual(sample, bytes.slice(70000, 70008));
    active = other;
    await assert.rejects(source.previewRange(72345, 72360, t.signal), /storage change/);
    await assert.rejects(source.readAttachmentRange(71234, 71249, t.signal), /storage change/);
    active = origin;
    assert.deepEqual((await source.previewRange(73000, 73015, t.signal)).bytes, bytes.slice(73000, 73016));
    await io.stop();
  }
});

test('a delegated preview cannot cross to an unversioned original, and a failed replacement cannot select its route', async t => {
  const bytes = indexedMovie();
  const descriptor = { endpoint: 'https://proxy.example/stream?ticket=temp', expiresAtMs: Date.now() + 300000,
    windowParameter: 'extent', tracksParameter: 'tracks' };
  const originalUrl = 'https://library.example/media';
  for (const versioned of [true, false]) {
    let replaced = true, originals = 0;
    const source = await openMatroskaWindows({ rangeHeaders, descriptor, originalUrl, renew: async () => descriptor,
      signal: t.signal, audioIndices: [3, 7], selectedAudioIndex: 7,
      async fetcher(input, init) {
        const [start, end] = new Headers(init?.headers).get('Range')!.slice(6).split('-').map(Number) as [number, number];
        const original = String(input) === originalUrl;
        if (original) originals++;
        if (start && !original) return new Response(null, { status: 403 });
        const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length });
        if (versioned) headers.set('ETag', original && replaced ? '"other"' : '"cut"');
        return new Response(bytes.slice(start, end + 1), { status: 206, headers });
      } });
    assert.ok(source);
    if (!versioned) await assert.rejects(source.previewRange(66000, 66511, t.signal), /No preview origin/);
    const io = source.createLoader(class {}), sample = new Uint8Array(8).fill(59);
    await io.seek(70000n);
    assert.ok(await io.read(sample) < 0);
    assert.deepEqual(sample, new Uint8Array(8).fill(59));
    assert.equal(source.stats().fallbackReason, undefined);
    assert.equal(source.stats().deliveryMode, 'client-proxy');
    assert.equal(originals, Number(versioned));
    if (versioned) {
      replaced = false;
      assert.equal(await io.read(sample), 8);
      assert.deepEqual(sample, bytes.slice(70000, 70008));
      assert.equal(source.stats().deliveryMode, 'server');
      assert.equal(originals, 2);
    }
    await io.stop();
  }
});

test('each route verifies dates even alongside strong tags, counts rejected bodies and refuses stale previews', async t => {
  const bytes = indexedMovie(), date = 'Sun, 06 Nov 1994 08:49:37 GMT', next = 'Sun, 06 Nov 1994 08:49:38 GMT';
  for (const tag of [undefined, '"cut"']) for (const fault of ['stale', 'missing', 'incomplete', 'appearing-tag']) {
    let replaced = false, windowLength = 0;
    const calls: (string | null)[] = [];
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/auto',
      fallbackEndpoint: 'https://library.example/server', windowParameter: 'extent', tracksParameter: 'tracks' },
      signal: t.signal, audioIndices: [3, 7], selectedAudioIndex: 7,
      async fetcher(input, init) {
        const url = new URL(String(input)), request = new Headers(init?.headers);
        calls.push(request.get('If-Range'));
        const span = url.searchParams.get('extent');
        const [start, end] = (span ?? request.get('Range')!.slice(6)).split('-').map(Number) as [number, number];
        const extent = 'bytes ' + start + '-' + end + '/' + bytes.length;
        if (!span) {
          const headers = new Headers({ 'Content-Range': extent, 'Last-Modified': replaced ? next : date });
          if (tag) headers.set('ETag', tag);
          return new Response(bytes.slice(start, end + 1), { status: 206, headers });
        }
        windowLength = end - start + 1;
        const headers = new Headers({ 'X-Stream-Window-Range': extent, 'X-Stream-Keep-Tracks': '1,3',
          'X-Stream-Source-Last-Modified': date, 'X-Stream-Raw-Bytes': String(windowLength) });
        if (tag) headers.set('X-Stream-Source-ETag', tag);
        if (url.pathname === '/auto') {
          if (fault === 'missing') headers.delete('X-Stream-Source-Last-Modified');
          if (fault === 'appearing-tag') headers.set('X-Stream-Source-ETag', '"new-edition"');
          if (fault === 'stale') headers.set('X-Stream-Source-Last-Modified', next);
          if (fault === 'incomplete') return new Response(Uint8Array.of(0x1f, 0x43), { headers });
        }
        return new Response(compactWindow, { headers });
      } });
    assert.ok(stream);
    const io = stream.createLoader(class {});
    await io.seek(70000n);
    assert.equal(await io.read(new Uint8Array(64)), 64);
    assert.equal(stream.stats().deliveryMode, 'server');
    const cost = 12 + compactWindow.length + (fault === 'incomplete' ? 2 : 0);
    assert.equal(stream.stats().retainedBytes, 65536 + cost);
    assert.equal(stream.stats().strippedBytes, windowLength - cost);
    replaced = true;
    await assert.rejects(stream.previewRange(66000, 66511, t.signal), /expected byte range/);
    assert.deepEqual(calls, [null, ...Array(4).fill(tag ?? date)]);
    await io.stop();
  }
});

for (const delegated of [true, false]) test('subtitle attachment fallback keeps the ' +
  (delegated ? 'delegated proxy' : 'preferred server route') + ' active for playback', async () => {
  const bytes = indexedMovie();
  const originalUrl = 'https://library.example/media?route=server';
  const descriptor = { endpoint: delegated ? 'https://proxy.example/stream?ticket=temp' : 'https://library.example/media?route=auto',
    windowParameter: 'extent', tracksParameter: 'retain', ...(delegated ? { expiresAtMs: Date.now() + 300000 } : { fallbackEndpoint: originalUrl }) };
  const calls: string[] = [];
  const cursor = new AbortController();
  let state = 'refuse';
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor, originalUrl, audioIndices: [3, 7], selectedAudioIndex: 7,
    signal: new AbortController().signal, renew: async () => descriptor,
    async fetcher(input, init) {
      const url = new URL(String(input)), headers = new Headers(init?.headers);
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      assert.ok(range);
      const start = Number(range[1]), end = Number(range[2]);
      if (start > 0) {
        assert.equal(headers.get('If-Range'), '"edition"');
        assert.equal(url.searchParams.has('retain') || url.searchParams.has('extent'), false);
        calls.push(url.href);
        if (url.href === descriptor.endpoint && state !== 'recover') {
          if (state === 'cancel') cursor.abort();
          return new Response(null, { status: 403 });
        }
      }
      return new Response(bytes.slice(start, end + 1), { status: 206, headers: {
        'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length, ETag: state === 'changed' ? '"other"' : '"edition"',
      } });
    } });
  assert.ok(stream);
  const previous = stream.stats();
  const read = () => stream.readAttachmentRange(70000, 70031, cursor.signal);
  assert.deepEqual(await read(), bytes.slice(70000, 70032));
  assert.deepEqual(calls.splice(0), [descriptor.endpoint, originalUrl]);
  state = 'changed';
  await assert.rejects(read(), /expected byte range/);
  assert.deepEqual(calls.splice(0), [descriptor.endpoint, originalUrl]);
  state = 'recover';
  assert.deepEqual(await read(), bytes.slice(70000, 70032));
  assert.deepEqual(calls.splice(0), [descriptor.endpoint]);
  state = 'cancel';
  await assert.rejects(read(), { name: 'AbortError' });
  assert.deepEqual(calls, [descriptor.endpoint]);
  assert.deepEqual(stream.stats(), { ...previous, retainedBytes: previous.retainedBytes + 64 });
});

test('cancelling a font while waiting for consent leaves a shared renewal usable by another reader', { timeout: 5000 }, async () => {
  const bytes = indexedMovie();
  const descriptor = { endpoint: 'https://proxy.example/stream?ticket=first', expiresAtMs: Date.now() + 300000,
    tracksParameter: 'keepTracks', windowParameter: 'window' };
  const owner = new AbortController(), font = new AbortController();
  const lease = Promise.withResolvers<typeof descriptor>();
  const calls: string[] = [];
  let renewals = 0, opening = true;
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor, audioIndices: [3, 7], selectedAudioIndex: 7,
    signal: owner.signal, originalUrl: 'https://library.example/media',
    async renew() {
      if (opening) return descriptor;
      renewals++;
      return lease.promise;
    },
    async fetcher(input, init) {
      const range = new Headers(init?.headers).get('Range')!;
      const [, first, last] = /^bytes=(\d+)-(\d+)$/u.exec(range)!;
      if (!opening) calls.push(String(input) + ' ' + range);
      return new Response(bytes.slice(Number(first), Number(last) + 1), { status: 206, headers: {
        'Content-Range': range.replace('=', ' ') + '/' + bytes.length, ETag: '"edition"',
      } });
    } });
  assert.ok(stream);
  opening = false;
  const cancelled = stream.readAttachmentRange(70000, 70031, font.signal);
  const active = stream.readAttachmentRange(70100, 70131, owner.signal);
  font.abort();
  await assert.rejects(cancelled, { name: 'AbortError' });
  assert.deepEqual(calls, []);
  const endpoint = 'https://proxy.example/stream?ticket=next';
  lease.resolve({ ...descriptor, endpoint });
  assert.deepEqual(await active, bytes.slice(70100, 70132));
  assert.equal(renewals, 1);
  assert.deepEqual(calls, [endpoint + ' bytes=70100-70131']);
  assert.equal(stream.stats().fallbackReason, undefined);
});

test('ending playback releases the opening probe even if the source ignores its cancellation', { timeout: 5000 }, async () => {
  const owner = new AbortController();
  const descriptor = { endpoint: 'https://proxy.example/stream?ticket=old', expiresAtMs: Date.now() + 100,
    tracksParameter: 'keepTracks', windowParameter: 'window' };
  const lease = Promise.withResolvers<typeof descriptor>();
  let reads = 0;
  const opening = openMatroskaWindows({ rangeHeaders, descriptor, signal: owner.signal, audioIndices: [3, 7], selectedAudioIndex: 7,
    renew: () => lease.promise, fetcher: async () => { reads++; return new Response(null, { status: 403 }); } });
  owner.abort();
  await assert.rejects(opening, { name: 'AbortError' });
  lease.resolve(descriptor);
  await lease.promise;
  assert.equal(reads, 0);
});

test('renews a window lease, retires a refused endpoint and validates raw source coordinates on fallback', async () => {
  const bytes = indexedMovie();
  const descriptor = { endpoint: 'https://proxy.example/stream?ticket=old', expiresAtMs: Date.now() + 100,
    tracksParameter: 'keepTracks', windowParameter: 'window' };
  const originalUrl = 'https://library.example/media?key=source';
  assert.equal(await openMatroskaWindows({ rangeHeaders, descriptor, originalUrl, audioIndices: [3, 7], selectedAudioIndex: 7,
    signal: new AbortController().signal, fetcher: () => assert.fail('A delegated read requires the owning slot') }), undefined);
  let approvalChecks = 0, proxyReads = 0, originalReads = 0, refused = false, etag = '"edition"';
  const stream = await openMatroskaWindows({ rangeHeaders, descriptor, originalUrl, audioIndices: [3, 7], selectedAudioIndex: 7,
    signal: new AbortController().signal,
    async renew() {
      approvalChecks++;
      return { ...descriptor, endpoint: 'https://proxy.example/stream?ticket=renewed', expiresAtMs: Date.now() + 300000 };
    },
    async fetcher(input, init) {
      const url = new URL(String(input)), headers = new Headers(init?.headers);
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.redirect, 'error');
      if (url.origin === 'https://proxy.example') {
        assert.equal(refused, false, 'A refused endpoint must be retired for the rest of the session');
        assert.equal(url.searchParams.get('ticket'), 'renewed');
        proxyReads++;
        if (url.searchParams.has('window')) {
          assert.equal(url.searchParams.get('keepTracks'), '1,3');
          refused = true;
          return new Response(null, { status: 403 });
        }
      } else {
        assert.equal(url.href, originalUrl);
        assert.equal(headers.get('If-Range'), '"edition"');
        originalReads++;
      }
      const range = /^bytes=(\d+)-(\d+)$/.exec(headers.get('Range') ?? '');
      assert.ok(range);
      const start = Number(range[1]), end = Math.min(Number(range[2]), bytes.length - 1);
      return new Response(bytes.slice(start, end + 1), { status: 206, headers: { ETag: etag,
        'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length } });
    } });
  assert.ok(stream);
  const io = stream.createLoader(class {}), output = new Uint8Array(512);
  await io.seek(70000n);
  assert.equal(await io.read(output), 512);
  assert.deepEqual(output, bytes.subarray(70000, 70512));
  assert.equal(approvalChecks, proxyReads);
  assert.equal(refused, true);
  assert.ok(proxyReads > 1 && originalReads === 1);
  assert.equal(stream.stats().deliveryMode, 'server');
  assert.ok(stream.stats().fallbackReason);
  const before = approvalChecks;
  const hover = new AbortController();
  assert.deepEqual((await stream.previewRange(66000, 66511, hover.signal)).bytes, bytes.slice(66000, 66512));
  assert.equal(approvalChecks, before);
  assert.equal(originalReads, 2);
  etag = '"replaced"';
  await assert.rejects(stream.previewRange(66000, 66511, hover.signal), /expected byte range/);
  assert.equal(approvalChecks, before);
  await io.seek(66000n);
  assert.ok(await io.read(output) < 0, 'A changed source entity cannot be spliced into this edition');
  await io.stop();
});

test('parses Matroska SeekHead, Info TimestampScale and Cues into bounded keyframe byte ranges', () => {
  const ebmlHeader = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], Uint8Array.of());
  const seekEntry = ebmlElement([0x4d, 0xbb], concat(
    ebmlElement([0x53, 0xab], Uint8Array.of(0x1c, 0x53, 0xbb, 0x6b)),
    ebmlElement([0x53, 0xac], ebmlUint(900_000)),
  ));
  const seekHead = ebmlElement([0x11, 0x4d, 0x9b, 0x74], seekEntry);
  const info = ebmlElement([0x15, 0x49, 0xa9, 0x66], ebmlElement([0x2a, 0xd7, 0xb1], ebmlUint(1_000_000)));
  // Only the prefix of this two-megabyte Segment is available initially.
  const segment = concat(Uint8Array.of(0x18, 0x53, 0x80, 0x67), ebmlVintSize(2_000_000), seekHead, info);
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
  assert.equal(lookupCueByteRange(cues, 7.2, 2_000_000, { preferredTrack: 2 }), undefined);
});

test('extracts the cued video block when multiple tracks and keyframes share a partial Cluster', () => {
  const track = 130, scale = 1_000_000;
  const timestamp = ebmlElement([0xe7], ebmlUint(1000));
  const packet = (id: number, number: number, delta: number, flags: number, data: number) =>
    ebmlElement([id], concat(ebmlVintSize(number), Uint8Array.of(0, delta, flags, data)));
  const other = packet(0xa3, 1, 0, 0x80, 1), delta = packet(0xa3, track, 10, 0, 2);
  const first = packet(0xa3, track, 10, 0x80, 3), second = packet(0xa1, track, 20, 0, 4);
  const dependent = ebmlElement([0xa0], concat(second, ebmlElement([0xfb], Uint8Array.of(255))));
  const padding = ebmlElement([0xec], Uint8Array.of(0));
  const independent = ebmlElement([0xa0], concat(padding, second));
  const prefix = concat(timestamp, other, delta, first, dependent);
  const bytes = ebmlElement([0x1f, 0x43, 0xb6, 0x75], concat(prefix, independent, packet(0xa3, track, 30, 0x82, 5)));
  const range = { start: 100, end: 100 + bytes.length - 1, timeSeconds: 1.02 };
  assert.deepEqual(matroskaCuePacket(bytes, range, track, scale), Uint8Array.of(4));
  assert.deepEqual(matroskaCuePacket(bytes.subarray(0, -2), { ...range, relativePosition: prefix.length }, track, scale), Uint8Array.of(4));
  const inner = prefix.length + independent.length - second.length;
  assert.deepEqual(matroskaCuePacket(bytes, { ...range, relativePosition: inner }, track, scale), Uint8Array.of(4));
  for (const relativePosition of [inner - 1, inner + 1, prefix.length + 2, prefix.length - dependent.length + 2]) {
    assert.equal(matroskaCuePacket(bytes, { ...range, relativePosition }, track, scale), undefined);
  }
  for (const sibling of [second, ebmlElement([0xa4], ebmlUint(1)), ebmlElement([0xfb], ebmlUint(1)),
    ebmlElement([0x9b], new Uint8Array(9)), Uint8Array.of(0x9b, 0x80, 0x9b, 0x80)]) {
    for (const fields of [concat(second, sibling), concat(sibling, second)]) {
      const invalid = ebmlElement([0x1f, 0x43, 0xb6, 0x75], concat(timestamp, ebmlElement([0xa0], fields)));
      assert.equal(matroskaCuePacket(invalid, range, track, scale), undefined);
    }
  }
  assert.deepEqual(matroskaCuePacket(bytes, { ...range, timeSeconds: 1.01 }, track, scale), Uint8Array.of(3));
  assert.equal(matroskaCuePacket(bytes, { ...range, relativePosition: prefix.length - dependent.length }, track, scale), undefined);
  assert.equal(matroskaCuePacket(bytes.subarray(0, -9), range, track, scale), undefined);
  assert.equal(matroskaCuePacket(bytes, { ...range, timeSeconds: 1.03 }, track, scale), undefined);
});

test('rejects ignored, mismatched and oversized Range responses without consuming a whole file', async () => {
  for (const [status, extent] of [[200, ''], [429, ''], [503, ''], [206, 'bytes 1-3/10'], [206, 'bytes 2-4/20']] as const) {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull() { assert.fail('Invalid response body was read'); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    await assert.rejects(readMatroskaRange(new Response(body, { status, headers: { 'Content-Range': extent } }), 2, 4, { size: 10 }));
    assert.equal(cancelled, true);
  }
  for (const [key, value] of [['Content-Encoding', 'gzip'], ['Content-Length', '3.0'],
    ['Content-Type', 'video/x-matroska, multipart/mixed; boundary=multi'],
    ['X-Stream-Raw-Bytes', '5'], ['X-Stream-Retained-Bytes', '3'], ['X-Stream-Stripped-Bytes', '2'],
    ['X-Stream-Stripped-Bytes', '0, 2'], ['X-Stream-Stripped-Tracks', '3'],
    ['X-Stream-Keep-Tracks', '1,2'], ['X-Stream-Window-Layout', 'sparse'], ['X-Stream-Window-Range', 'bytes 2-4/10']] as const) {
    const headers = { 'Content-Range': 'bytes 2-4/10', [key]: value };
    await assert.rejects(readMatroskaRange(new Response(new Uint8Array(3), { status: 206, headers }), 2, 4, undefined, undefined, undefined, rangeHeaders));
  }
  const response = (bytes: number) => new Response(new Uint8Array(bytes), {
    status: 206, headers: { 'Content-Range': 'bytes 2-4/10', 'X-Stream-Stripped-Bytes': '0' },
  });
  await assert.rejects(readMatroskaRange(response(4), 2, 4, undefined, undefined, undefined, rangeHeaders), /exceeded/);
  await assert.rejects(readMatroskaRange(response(2), 2, 4, undefined, undefined, undefined, rangeHeaders), /incomplete/);
  assert.equal((await readMatroskaRange(response(3), 2, 4, undefined, undefined, undefined, rangeHeaders)).bytes.length, 3);
});

test('extracts only the first packet of fixed, Xiph and EBML laces', () => {
  const first = Uint8Array.of(10, 11), timestamp = ebmlElement([0xe7], Uint8Array.of(0));
  const range = { start: 0, end: 100, timeSeconds: 0 };
  for (const [mode, sizes, remaining] of [
    [2, [], [12, 13, 14, 15]],
    [1, [2, 1], [12, 13, 14]],
    [3, [0x82, 0xbe], [12, 13, 14]], // Two bytes followed by a one-byte frame (delta -1).
    [3, [0x82, 1, 0x7f, 255, 255, 255, 255, 255, 254], [12, 13, 14]],
  ] as const) {
    const block = ebmlElement([0xa3], concat(Uint8Array.of(0x81, 0, 0, 0x80 | (mode << 1), 2, ...sizes), first, Uint8Array.from(remaining)));
    const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], concat(timestamp, block));
    assert.deepEqual(matroskaCuePacket(cluster, range, 1, 1_000_000), first);
    const track = { scale: 1, delayTicks: 0, lacing: false };
    const payload = concat(timestamp, block);
    assert.deepEqual(validateClusterPayload(payload, payload.length, undefined, new Set([1])), []);
    assert.throws(() => validateClusterPayload(payload, payload.length, undefined, new Set([1]), undefined, new Map([[1, track]])), /lacing/);
    assert.equal(matroskaCuePacket(cluster, range, 1, 1_000_000, track), undefined);
  }
});

test('only visible keyframes can supply thumbnails while invisible blocks still reach playback', () => {
  const timestamp = ebmlElement([0xe7], ebmlUint(0));
  const visible = ebmlElement([0xa3], Uint8Array.of(0x81, 0, 0, 0x81, 7));
  const range = { start: 0, end: 100, timeSeconds: 0 };
  for (const grouped of [false, true]) {
    const block = (flags: number) => {
      const bytes = Uint8Array.of(0x81, 0, 0, flags, 9);
      return grouped ? ebmlElement([0xa0], ebmlElement([0xa1], bytes)) : ebmlElement([0xa3], bytes);
    };
    const invisible = block(grouped ? 8 : 0x88);
    const payload = concat(timestamp, invisible, visible);
    const cluster = ebmlElement([0x1f, 0x43, 0xb6, 0x75], payload);
    const pinned = { ...range, relativePosition: timestamp.length };
    assert.equal(matroskaCuePacket(cluster, pinned, 1, 1e6), undefined);
    assert.deepEqual(matroskaCuePacket(cluster, range, 1, 1e6), Uint8Array.of(7));
    for (const index of [undefined, new Map([[timestamp.length, { track: 1, time: 0 }]])]) {
      assert.deepEqual(validateClusterPayload(payload, payload.length, index, new Set([1])), []);
      for (const flags of grouped ? [0x80, 0x40, 0x20, 0x10] : [0xc0, 0xa0, 0x90]) {
        const bad = concat(timestamp, block(flags));
        assert.throws(() => validateClusterPayload(bad, bad.length, index, new Set([1])), /Reserved Cluster block flags/);
        assert.equal(matroskaCuePacket(ebmlElement([0x1f, 0x43, 0xb6, 0x75], bad), range, 1, 1e6), undefined);
      }
    }
  }
});

test('invalid laces cannot reach the decoder in compact or sparse Clusters', () => {
  const timestamp = ebmlElement([0xe7], ebmlUint(0));
  for (const data of [[2, 1, 255], [2, 1, 2, 1, 2], [4, 0, 1], [4, 1, 1, 2, 3], [6, 1, 0x20, 1], [6, 2, 0x81, 0xbe, 1, 2, 3]]) {
    const bytes = Uint8Array.of(0x81, 0, 0, ...data);
    for (const element of [ebmlElement([0xa3], bytes), ebmlElement([0xa0], ebmlElement([0xa1], bytes))]) {
      const payload = concat(timestamp, element);
      for (const index of [undefined, new Map([[timestamp.length, { track: 1, time: 0 }]])]) {
        assert.throws(() => validateClusterPayload(payload, payload.length, index, new Set([1])), /lacing/);
      }
    }
  }
});

test('the header records explicit lacing restrictions and rejects conflicting track flags', () => {
  const header = (...flags: number[]) => concat(ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()),
    ebmlElement([0x18, 0x53, 0x80, 0x67], ebmlElement([0x16, 0x54, 0xae, 0x6b], ebmlElement([0xae], concat(
      ebmlElement([0xd7], ebmlUint(1)), ebmlElement([0x83], ebmlUint(1)),
      ...flags.map(flag => ebmlElement([0x9c], ebmlUint(flag))))))));
  for (const flag of [0, 1]) assert.equal(parseMatroskaHeaderIndex(header(flag))?.tracks?.[0]?.lacing, !!flag);
  assert.equal(parseMatroskaHeaderIndex(header(2)), undefined);
  assert.equal(parseMatroskaHeaderIndex(header(0, 1)), undefined);
});

test('checks buffering again before dispatch and caches each keyframe in a shared Cluster separately', async () => {
  const requests: number[] = [];
  let dispatch!: () => void, buffered = false;
  const scheduler = createCuesThumbnailScheduler<number>({
    cues: [0, 4, 8, 12].map(timeSeconds => ({ timeSeconds, trackNumber: 1, clusterOffset: 500 })),
    fileSize: 1_000_000, isBuffered: () => buffered,
    schedule(fn) { dispatch = fn; return fn; }, cancelSchedule() {},
    async fetchRange({ timeSeconds }) {
      requests.push(timeSeconds);
      return { status: timeSeconds === 12 ? 429 : 206, frame: timeSeconds === 8 ? null : timeSeconds };
    },
    onFrame() {},
  });
  scheduler.hover(1);
  buffered = true;
  await dispatch();
  assert.equal(requests.length, 0);
  buffered = false;
  for (const seconds of [1, 5, 9]) { scheduler.hover(seconds); await dispatch(); }
  assert.equal(scheduler.hover(1), 0);
  assert.equal(scheduler.hover(5), 4);
  assert.equal(scheduler.hover(9), undefined); // A frame that did not fit does not trigger a retry.
  scheduler.hover(13);
  await dispatch();
  assert.deepEqual(requests, [0, 4, 8, 12]);
  assert.equal(scheduler.isCircuitBroken(), true);
  assert.equal(scheduler.hover(5), 4);
  scheduler.close();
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
  await advance(449);
  assert.equal(pendingFetches.length, 0);
  await advance(1);
  assert.equal(pendingFetches.length, 1);
  scheduler.cancel();
  pendingFetches.shift();
  await flushMicrotasks();
  assert.deepEqual(aborted, [400_000]);

  // Slow response (> 800 ms) silently trips the circuit breaker; further hovers make zero requests.
  scheduler.hover(12);
  await advance(500);
  assert.equal(pendingFetches.length, 1);
  await advance(801);
  assert.equal(pendingFetches.shift()!.signal.aborted, true);
  assert.equal(scheduler.isCircuitBroken(), true);
  const countBefore = scheduler.getRequestCount();
  scheduler.hover(15);
  await advance(50);
  assert.equal(scheduler.getRequestCount(), countBefore);
  scheduler.close();
});

test('motion inside a cue shares one local read, one range and the original deadline, delivering to the latest position', async () => {
  let time = 0, reads = 0;
  const timers = new Map<number, () => void>();
  const local = Promise.withResolvers<string | undefined>();
  const response = Promise.withResolvers<{ status: number; frame: string }>();
  const delivered: [number, string, number][] = [];
  const signals: AbortSignal[] = [];
  const scheduler = createCuesThumbnailScheduler<string>({
    cues: [0, 5].map(timeSeconds => ({ timeSeconds, trackNumber: 1, clusterOffset: 500 })),
    fileSize: 1_000_000, now: () => time,
    schedule(fn, delay) { const due = time + delay; timers.set(due, fn); return due; },
    cancelSchedule(id) { timers.delete(Number(id)); },
    readBuffered() { reads++; return local.promise; },
    fetchRange(_, signal) { signals.push(signal); return response.promise; },
    onFrame(...args) { delivered.push(args); },
  });
  scheduler.hover(1);
  time = 50;
  scheduler.hover(2);
  local.resolve(undefined);
  await Promise.resolve();
  assert.deepEqual([...timers.keys()], [270]);
  time = 150;
  scheduler.hover(3);
  time = 200;
  scheduler.hover(3);
  assert.equal(reads, 1);
  assert.deepEqual([...timers.keys()], [370]);
  time = 370;
  const dispatch = timers.get(time)!;
  timers.delete(time);
  dispatch();
  await Promise.resolve();
  assert.equal(reads, 2);
  time = 500;
  scheduler.hover(4);
  assert.equal(signals.length, 1);
  assert.equal(signals[0]!.aborted, false);
  assert.deepEqual([...timers.keys()], [1170]);
  response.resolve({ status: 206, frame: 'from remote' });
  await Promise.resolve();
  assert.deepEqual(delivered, [[0, 'from remote', 4]]);
  assert.equal(scheduler.hover(1), 'from remote');
  assert.equal(timers.size, 0);
  assert.equal(scheduler.getRequestCount(), 1);
  scheduler.close();
});

test('a packet reaching the decoder during the hover delay avoids a second transfer', async () => {
  for (const result of ['frame', null] as const) {
    let time = 0, reads = 0;
    const timers = new Map<number, () => void>();
    const delivered: string[] = [];
    const scheduler = createCuesThumbnailScheduler<string>({
      cues: [{ timeSeconds: 0, trackNumber: 1, clusterOffset: 500 }], fileSize: 1_000_000,
      now: () => time,
      schedule(fn, delay) { const due = time + delay; timers.set(due, fn); return due; },
      cancelSchedule(id) { timers.delete(Number(id)); },
      async readBuffered() { return ++reads === 1 ? undefined : result; },
      async fetchRange() { throw new Error('Already buffered'); },
      onFrame(_, frame) { delivered.push(frame); },
    });
    scheduler.hover(1);
    await Promise.resolve();
    time = 220;
    const dispatch = timers.get(time)!;
    timers.delete(time);
    dispatch();
    await Promise.resolve();
    assert.equal(reads, 2);
    assert.deepEqual(delivered, result ? [result] : []);
    assert.equal(scheduler.getRequestCount(), 0);
    assert.equal(scheduler.isCircuitBroken(), false);
    assert.equal(timers.size, 0);
    scheduler.close();
  }
});

test('moving to a different cue in the same cluster discards a late buffered frame', async () => {
  const packets = [Promise.withResolvers<string>(), Promise.withResolvers<string>()];
  const delivered: number[] = [];
  const signals: AbortSignal[] = [];
  const scheduler = createCuesThumbnailScheduler<string>({
    cues: [0, 5].map(timeSeconds => ({ timeSeconds, trackNumber: 1, clusterOffset: 500 })),
    fileSize: 1_000_000,
    readBuffered(range, signal) { signals.push(signal); return packets[range.timeSeconds / 5]!.promise; },
    async fetchRange() { throw new Error('Already buffered'); },
    onFrame(_, __, target) { delivered.push(target); },
  });
  scheduler.hover(1);
  scheduler.hover(2);
  scheduler.hover(6);
  scheduler.hover(7);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false]);
  packets[0]!.resolve('superseded');
  packets[1]!.resolve('in memory');
  await Promise.resolve();
  assert.deepEqual(delivered, [7]);
  assert.equal(scheduler.getRequestCount(), 0);
  scheduler.close();
});

test('local thumbnail lookup runs immediately and only an unbuffered miss waits for a remote probe', async () => {
  let clock = 0;
  let delay: number | undefined, fetches = 0;
  const frames: number[] = [];
  const scheduler = createCuesThumbnailScheduler<number>({
    cues: [0, 5, 10].map(timeSeconds => ({ timeSeconds, trackNumber: 1, clusterOffset: 500 })),
    fileSize: 1_000_000, now: () => clock,
    schedule(fn, ms) { delay = ms; return fn; }, cancelSchedule() { delay = undefined; },
    async readBuffered({ timeSeconds }) { clock += 35; return timeSeconds === 0 ? 1 : timeSeconds === 5 ? null : undefined; },
    async fetchRange() { fetches++; return { status: 206, frame: 2 }; },
    onFrame(_, frame) { frames.push(frame); },
  });
  scheduler.hover(2);
  await Promise.resolve();
  assert.deepEqual(frames, [1]);
  assert.equal(delay, undefined);
  scheduler.hover(6);
  await Promise.resolve();
  assert.equal(delay, undefined);
  scheduler.hover(11);
  await Promise.resolve();
  assert.equal(delay, 185);
  scheduler.cancel();
  assert.equal(delay, undefined);
  assert.equal(fetches, 0);
  scheduler.close();
});
