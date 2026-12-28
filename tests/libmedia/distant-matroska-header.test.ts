import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import test from 'node:test';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { matroskaElementHeader, parseMatroskaHeaderIndex, readMatroskaHeaderIndex } from '../../packages/libmedia-custom/src/matroska-cues.ts';
import { compactWindow, concat, ebmlElement as element, ebmlUint as uint } from './ebml.ts';

const root = (body: Uint8Array) => concat(element([0x1a, 0x45, 0xdf, 0xa3], new Uint8Array()),
  element([0x18, 0x53, 0x80, 0x67], body));
const tracks = element([0x16, 0x54, 0xae, 0x6b], concat(...[1, 2, 2].map((type, i) =>
  element([0xae], concat(element([0xd7], uint(i + 1)), element([0x83], uint(type)),
    i ? new Uint8Array() : element([0x56, 0xaa], uint(4000000)))))));
const info = element([0x15, 0x49, 0xa9, 0x66], element([0x2a, 0xd7, 0xb1], uint(2000000)));
const cues = (offset: number) => element([0x1c, 0x53, 0xbb, 0x6b], element([0xbb], concat(
  element([0xb3], uint(35)), element([0xb7], concat(element([0xf7], uint(1)),
    element([0xf1], Uint8Array.of(offset >>> 16, offset >>> 8, offset)))))));
const font = new Uint8Array(1280 * 1024).fill(47);
font.set(concat(tracks, cues(123), compactWindow), 1024 * 1024);
const attachments = element([0x19, 0x41, 0xa4, 0x69], element([0x61, 0xa7], element([0x46, 0x5c], font)));
const frame = concat(element([0xe7], uint(37)), element([0xa3], Uint8Array.of(0x81, 0, 0, 0x80, 72)));
const cluster = element([0x1f, 0x43, 0xb6, 0x75], concat(frame, element([0xa3],
  concat(Uint8Array.of(0x82, 0, 0, 0x80), new Uint8Array(8192)))));

test('distant track tables and clocks use only verified segment boundaries and preserve original offsets', async t => {
  for (const before of [true, false]) {
    const records = before ? concat(attachments, info, tracks) : concat(tracks, attachments, info);
    const file = root(concat(records, cues(records.length + cues(0).length), cluster));
    const start = file.length - cluster.length;
    const requests: string[] = [];
    let filtered = 0;
    const windows = await openMatroskaWindows({ rangeHeaders,
      descriptor: { endpoint: 'https://library.example/media', windowParameter: 'extent', tracksParameter: 'retain' },
      audioIndices: [3, 7], selectedAudioIndex: 7, signal: t.signal,
      async fetcher(input, init) {
        const request = new Headers(init?.headers), url = new URL(String(input));
        assert.equal(request.get('If-Range'), requests.length ? '"cut"' : null);
        const extent = url.searchParams.get('extent');
        if (extent) {
          filtered++;
          assert.equal(extent, start + '-' + (file.length - 1));
          assert.equal(url.searchParams.get('retain'), '1,3');
          return new Response(concat(compactWindow.subarray(0, 5), frame).slice(), { headers: {
            'X-Stream-Window-Range': 'bytes ' + extent + '/' + file.length, 'X-Stream-Keep-Tracks': '1,3',
            'X-Stream-Source-ETag': '"cut"', 'X-Stream-Raw-Bytes': String(cluster.length),
          } });
        }
        const range = request.get('Range')!;
        requests.push(range);
        const [lo, hi] = range.slice(6).split('-').map(Number) as [number, number];
        return new Response(file.slice(lo, hi + 1), { status: 206, headers: {
          'Content-Range': 'bytes ' + lo + '-' + hi + '/' + file.length, ETag: '"cut"',
        } });
      },
    });
    assert.ok(windows);
    assert.equal(windows.trackClock(1)?.delayTicks, 2);
    assert.ok(requests.slice(2).every(range => Number(range.slice(6).split('-')[0]) >= font.length));
    const loader = windows.createLoader(class {});
    await loader.seek(BigInt(start));
    const bytes = new Uint8Array(cluster.length);
    assert.equal(await loader.read(bytes), cluster.length);
    assert.equal(filtered, 1);
    const retained = matroskaElementHeader(cluster)!.headerLength + frame.length;
    assert.deepEqual(bytes.slice(0, retained), cluster.slice(0, retained));
    assert.equal(bytes[retained], 0xec);
    assert.ok(windows.stats().strippedBytes > 8000);
    await loader.stop();
  }
});

test('sparse header reads reject truncated, ambiguous and over-budget metadata', async () => {
  const file = root(concat(attachments, info, tracks, cues(0), cluster));
  const prefix = file.subarray(0, 65536);
  assert.equal(parseMatroskaHeaderIndex(prefix, file.length)?.tracks, undefined);
  const truncated = await readMatroskaHeaderIndex(prefix, file.length, async (start, end) => file.slice(start, end));
  assert.equal(truncated, undefined);
  for (const records of [concat(info, info, tracks), concat(tracks, tracks), Uint8Array.of(0, 0),
    concat(...Array.from({ length: 20 }, () => element([0xec], new Uint8Array(32))), tracks)]) {
    let reads = 0;
    const damaged = root(concat(attachments, records, cues(0), cluster));
    const result = await readMatroskaHeaderIndex(damaged.subarray(0, 65536), damaged.length, async (start, end) => {
      assert.ok(++reads <= 16);
      return damaged.slice(start, end + 1);
    });
    assert.equal(result, undefined);
  }
});
