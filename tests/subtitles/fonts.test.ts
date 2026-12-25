import assert from 'node:assert/strict';
import test from 'node:test';
import { readRemoteSubtitleFonts, readSubtitleFontFaces } from '../../packages/libmedia-custom/src/subtitle-fonts.ts';

function attachment(attachmentOffset: number, attachmentLength: number) {
  return { mediaType: 'Attachment', metadata: { attachmentOffset, attachmentLength } };
}

test('batches adjacent subsets, removes intervening MKV metadata and splits large fonts at the proxy limit', async t => {
  const max = 8 * 1024 * 1024;
  const ranges: number[][] = [];
  const fonts = await readRemoteSubtitleFonts(async (start, end) => {
    ranges.push([start, end]);
    if (start === 100) return Uint8Array.of(1, 2, 0xee, 0xff, 3, 4, 5);
    return new Uint8Array(end - start + 1).fill(start === 9000 ? 6 : 7);
  }, [attachment(100, 2), attachment(104, 3), attachment(9000, max + 1),
    attachment(Number.MAX_SAFE_INTEGER, 4)], t.signal);
  assert.deepEqual(ranges, [[100, 106], [9000, 8999 + max], [9000 + max, 9000 + max]]);
  assert.deepEqual(fonts.slice(0, 2).map(bytes => [...bytes]), [[1, 2], [3, 4, 5]]);
  assert.equal(fonts[2]?.length, max + 1);
  assert.equal(fonts[2]?.[max - 1], 6);
  assert.equal(fonts[2]?.[max], 7);
});

test('cancels ignored, misaddressed and oversized responses but accepts an exact CORS-hidden range', async t => {
  const cancelled: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const start = Number(new Headers(init.headers).get('Range')?.match(/bytes=(\d+)/)?.[1]);
    const headers = new Headers();
    if (start === 10000) headers.set('Content-Range', 'bytes 1-3/50000');
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.from(start === 20000 ? [1, 2, 3, 4] : [1, 2, 3]));
        if (start === 30000) controller.close();
      },
      cancel() { cancelled.push(start); },
    }), { status: start === 0 ? 200 : 206, headers });
  });
  const fonts = await readRemoteSubtitleFonts('https://library.example/movie.mkv',
    [0, 10000, 20000, 30000].map(start => attachment(start, 3)), t.signal);
  assert.deepEqual(cancelled, [0, 10000, 20000]);
  assert.deepEqual(fonts, [Uint8Array.of(1, 2, 3)]);
});

test('font reads reject transformed bodies, malformed lengths and cross-edition attachment data', async t => {
  const variants: Record<string, string>[] = [
    { 'Content-Encoding': 'gzip' }, { 'Content-Type': 'multipart/byteranges' }, { 'Content-Length': '3e0' },
    { 'X-Stream-Window-Range': 'bytes 30000-30002/100000' }, { 'X-Stream-Stripped-Bytes': '1' },
    {}, { ETag: '"other"' }, { 'Content-Range': 'bytes 70000-70002/99999' }, {},
  ];
  const cancelled: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const start = Number(new Headers(init.headers).get('Range')?.match(/bytes=(\d+)/)?.[1]);
    const index = start / 10000;
    const headers = { 'Content-Range': 'bytes ' + start + '-' + (start + 2) + '/100000', ETag: '"same"', ...variants[index] };
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(Uint8Array.of(1, 2, index));
        if (index === 5 || index === 8) controller.close();
      },
      cancel() { cancelled.push(index); },
    }), { status: 206, headers });
  });
  const fonts = await readRemoteSubtitleFonts('https://library.example/movie.mkv',
    variants.map((_, i) => attachment(10000 * i, 3)), t.signal);
  assert.deepEqual(fonts, [Uint8Array.of(1, 2, 5), Uint8Array.of(1, 2, 8)]);
  assert.deepEqual(cancelled, [0, 1, 2, 3, 4, 6, 7]);
});

test('an aborted subtitle selection stops a non-cooperative font response and never starts another request', { timeout: 5000 }, async t => {
  const request = new AbortController();
  const reading = Promise.withResolvers<void>();
  let fetches = 0, cancellations = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetches++;
    return new Response(new ReadableStream({
      pull() { reading.resolve(); },
      cancel() { cancellations++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 }), { status: 206 });
  });
  const pending = readRemoteSubtitleFonts('https://library.example/movie.mkv', [attachment(10, 5), attachment(9000, 3)], request.signal);
  await reading.promise;
  request.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(fetches, 1);
  assert.equal(cancellations, 1);
});

test('cancelling an ASS selection never starts the next attachment chunk', async () => {
  const request = new AbortController();
  let reads = 0;
  await assert.rejects(readRemoteSubtitleFonts(async (start, end) => {
    reads++;
    request.abort();
    return new Uint8Array(end - start + 1);
  }, [attachment(100, 10 * 1024 * 1024)], request.signal), { name: 'AbortError' });
  assert.equal(reads, 1);
});

function collection(version = 1) {
  const bytes = Buffer.alloc(512);
  bytes.write('ttcf');
  bytes.writeUInt32BE(version * 0x10000, 4);
  bytes.writeUInt32BE(2, 8);
  bytes.writeUInt32BE(32, 12);
  bytes.writeUInt32BE(96, 16);
  for (const [i, at] of [32, 96].entries()) {
    bytes.writeUInt32BE(i ? 0x4f54544f : 0x10000, at);
    bytes.writeUInt16BE(3, at + 4);
    const os2 = 256 + i * 64;
    for (const [j, [tag, offset, length]] of ([['name', 180, 34], ['OS/2', os2, 64], ['head', 390, 54]] as const).entries()) {
      const record = at + 12 + j * 16;
      bytes.write(tag, record);
      bytes.writeUInt32BE(offset, record + 8);
      bytes.writeUInt32BE(length, record + 12);
    }
    bytes.writeUInt16BE(4, os2);
    bytes.writeUInt16BE(i ? 700 : 400, os2 + 4);
    bytes.writeUInt16BE(i ? 0x201 : 0, os2 + 62);
  }
  bytes.writeUInt16BE(1, 182);
  bytes.writeUInt16BE(18, 184);
  bytes.writeUInt16BE(3, 186);
  bytes.writeUInt16BE(1, 188);
  bytes.writeUInt16BE(0x409, 190);
  bytes.writeUInt16BE(16, 192);
  bytes.writeUInt16BE(16, 194);
  Buffer.from('Test CJK', 'utf16le').swap16().copy(bytes, 198);
  return bytes;
}

for (const version of [1, 2]) {
  test(`TTC v${version} shares tables and reconstructs independently selectable fonts`, () => {
    const source = Buffer.concat([Buffer.alloc(7), collection(version)]).subarray(7);
    const faces = readSubtitleFontFaces(source);
    assert.deepEqual(faces.map(({ names, weight, style }) => [names, weight, style]),
      [[['Test CJK'], '400', 'normal'], [['Test CJK'], '700', 'oblique']]);
    for (const face of faces) {
      const [single] = readSubtitleFontFaces(face.bytes);
      assert.deepEqual(single?.names, face.names);
      assert.equal(single?.weight, face.weight);
      const view = new DataView(face.bytes.buffer);
      let sum = 0;
      for (let at = 0; at < view.byteLength; at += 4) sum = (sum + view.getUint32(at)) >>> 0;
      assert.equal(sum, 0xb1b0afba);
    }
  });
}

test('rejects invalid collection counts, face offsets and name strings outside their table', () => {
  for (const [at, value] of [[8, 0xffffffff], [12, 0xffffffff], [52, 0xffffffff]] as const) {
    const input = collection();
    input.writeUInt32BE(value, at);
    assert.throws(() => readSubtitleFontFaces(input), RangeError);
  }
  const input = collection();
  input.writeUInt16BE(100, 196);
  assert.throws(() => readSubtitleFontFaces(input), RangeError);
});
