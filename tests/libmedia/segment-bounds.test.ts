import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import test from 'node:test';
import { openMatroskaWindows, readMatroskaRange } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { parseMatroskaCues, parseMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { boundedBody } from '../../packages/libmedia-custom/src/media-range.ts';
import { compactFrame, concat, ebmlElement, ebmlUint, indexedMovie } from './ebml.ts';

const header = ebmlElement([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array());
const segment = [0x18, 0x53, 0x80, 0x67];
const cues = [0x1c, 0x53, 0xbb, 0x6b];
const time = ebmlElement([0xb3], ebmlUint(0));
const track = ebmlElement([0xf7], ebmlUint(1));
const position = ebmlElement([0xf1], ebmlUint(30));
const relative = ebmlElement([0xf0], ebmlUint(0));
const point = (...fields: Uint8Array[]) => ebmlElement([0xbb], concat(time, ebmlElement([0xb7], concat(...fields))));

test('finite and live Segments distinguish a prefix read from actual EOF', () => {
  const file = indexedMovie();
  const prefix = file.subarray(0, 65536);
  const index = parseMatroskaHeaderIndex(prefix, file.length)!;
  assert.equal(index.segmentEnd, file.length);
  assert.equal(parseMatroskaHeaderIndex(prefix, file.length - 1), undefined);
  const live = file.slice();
  live.set([0x3f, 0xff, 0xff], index.segmentDataOffset - 3);
  assert.equal(parseMatroskaHeaderIndex(live, live.length)?.segmentEnd, live.length);
  assert.equal(parseMatroskaHeaderIndex(live.subarray(0, 65536))?.segmentEnd, undefined);
  const overrun = file.slice();
  overrun.set([0x3f, 0xff, 0xfe], index.firstCluster! + 4);
  assert.equal(parseMatroskaHeaderIndex(overrun.subarray(0, 65536)), undefined);
  const children = file.subarray(index.segmentDataOffset);
  assert.equal(parseMatroskaHeaderIndex(concat(header, ebmlElement(segment, concat(children, Uint8Array.of(0xff))))), undefined);
});

test('SeekHead cannot reference a different Segment or supply two Cues positions', () => {
  const id = ebmlElement([0x53, 0xab], Uint8Array.from(cues));
  const seek = (...at: number[]) => ebmlElement([0x4d, 0xbb],
    concat(id, ...at.map(pos => ebmlElement([0x53, 0xac], ebmlUint(pos)))));
  const movie = (...entries: Uint8Array[]) => concat(header, ebmlElement(segment, concat(
    ebmlElement([0x11, 0x4d, 0x9b, 0x74], concat(...entries)), ebmlElement([0xec], new Uint8Array(100)))));
  const first = ebmlElement([0x11, 0x4d, 0x9b, 0x74], seek(0)).length;
  const valid = concat(header, ebmlElement(segment, concat(
    ebmlElement([0x11, 0x4d, 0x9b, 0x74], seek(first)), ebmlElement(cues, point(track, position)))));
  const index = parseMatroskaHeaderIndex(valid)!;
  assert.equal(index.cuesOffset, index.segmentDataOffset + first);
  for (const bad of [movie(seek(200)), movie(seek(70, 75)), movie(seek(70), seek(75)), movie(seek(Number.MAX_SAFE_INTEGER))]) {
    assert.equal(parseMatroskaHeaderIndex(concat(bad, indexedMovie())), undefined);
  }
});

test('corrupt cue points invalidate the entire map, including incomplete trailing fields', () => {
  const good = point(track, position, relative);
  const parse = (data: Uint8Array) => parseMatroskaCues(data, 10, 1_000_000, 100);
  assert.deepEqual(parse(good), [{ timeSeconds: 0, trackNumber: 1, clusterOffset: 40, relativePosition: 0 }]);
  for (const bad of [good.subarray(0, -1), point(position), point(track), point(track, track, position),
    point(track, position, position), point(track, position, relative, relative),
    point(track, position, Uint8Array.of(0xf0)), point(track, ebmlElement([0xf1], ebmlUint(Number.MAX_SAFE_INTEGER))),
    point(track, ebmlElement([0xf1], ebmlUint(90))), point(track, position, ebmlElement([0xf0], ebmlUint(55))),
    point(ebmlElement([0xf7], ebmlUint(0)), position), ebmlElement([0xbb], concat(time, time, ebmlElement([0xb7], concat(track, position))))]) {
    assert.deepEqual(parse(concat(good, bad)), []);
  }
  assert.deepEqual(parse(concat(ebmlElement(cues, good), Uint8Array.of(0))), []);
});

test('a trailing file cannot supply an indexed Cluster for an earlier track table', async t => {
  const movie = indexedMovie(compactFrame);
  const index = parseMatroskaHeaderIndex(movie)!;
  const linked = concat(movie, movie);
  const altered = linked.slice();
  altered[index.firstCluster! - 1] = movie.length - index.segmentDataOffset;
  const otherTrack = movie.slice();
  otherTrack[index.firstCluster! - 4] = 9;
  for (const file of [altered, otherTrack, movie.slice(0, -1), linked]) {
    const calls: string[] = [];
    const stream = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: 'https://library.example/media',
      windowParameter: 'extent', tracksParameter: 'retain' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        calls.push(String(input));
        assert.equal(new Headers(init?.headers).get('Range'), 'bytes=0-65535');
        return new Response(file.slice(), { status: 206, headers: { 'Content-Range': 'bytes 0-' + (file.length - 1) + '/' + file.length } });
      } });
    if (file === linked) {
      assert.ok(stream);
      const reader = stream.createLoader(class {});
      await reader.seek(BigInt(movie.length));
      const data = new Uint8Array(movie.length);
      assert.equal(await reader.read(data), movie.length);
      assert.deepEqual(data, movie);
      await reader.stop();
    } else assert.equal(stream, undefined);
    assert.deepEqual(calls, ['https://library.example/media']);
  }
});

test('bounded media reads copy reusable transport buffers and stop at the byte limit', async () => {
  const buffer = new Uint8Array(1);
  let count = 0, received = 0;
  const source = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (count === 5000) return controller.close();
      if (count % 3 === 0) controller.enqueue(new Uint8Array());
      buffer[0] = count++;
      controller.enqueue(buffer);
    },
  }, { highWaterMark: 0 });
  const result = await boundedBody(new Response(source), 6000, length => { received += length; });
  assert.deepEqual(result, Uint8Array.from({ length: 5000 }, (_, i) => i));
  assert.equal(result.buffer.byteLength, received);
  assert.equal(source.locked, false);
  const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
  const response = new Response(Uint8Array.of(1), { status: 206, headers: { 'Content-Range': 'bytes 0-0/1', 'Last-Modified': date } });
  await assert.rejects(readMatroskaRange(response, 0, 0, { size: 1, etag: null, modified: undefined }), /expected byte range/);
});
