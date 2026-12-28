import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import test from 'node:test';
import { readFallbackSubtitleFonts, readRemoteSubtitleFonts, readSubtitleFontFaces, webFontBudget } from '../../packages/libmedia-custom/src/subtitle-fonts.ts';

function font(weight = 400) {
  const file = collection();
  file.writeUInt16BE(weight, 260);
  return Uint8Array.from(file);
}

function original(url: string, fileName?: string) {
  return { url, attachment: true as const, fileName };
}

test('fallback fonts respect attachment priority, exact lengths and the remaining budget', async t => {
  const calls: [string, RequestInit][] = [];
  const good = font(), size = good.length;
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    calls.push([url, init]);
    const body = url === 'short' ? good.slice(0, -1) : url === 'oversized' ? new Uint8Array(size + 1) : good;
    return new Response(body, { status: url === 'partial' ? 206 : 200 });
  });
  const embedded = Uint8Array.of(9, 8, 7);
  const list = async () => ['short', 'oversized', 'partial', 'good', 'good', 'next', 'last']
    .map(url => ({ url, size }));
  const fonts = await readFallbackSubtitleFonts([embedded], list, t.signal, embedded.length + 4 * size);
  assert.deepEqual(fonts, [embedded, good]);
  assert.deepEqual(calls.map(([url]) => url), ['short', 'oversized', 'partial', 'good', 'next']);
  for (const [, init] of calls) {
    assert.deepEqual([init.credentials, init.redirect, init.referrerPolicy, init.cache], ['omit', 'error', 'no-referrer', 'no-store']);
  }
  assert.deepEqual(await readFallbackSubtitleFonts([embedded], async () => { throw Error('Disconnected'); }, t.signal), [embedded]);
});

test('original attachments precede configured fallbacks and only byte-identical subsets are deduplicated', async t => {
  const calls: string[] = [];
  const embedded = font(300), source = font(400), fallback = font(500);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === 'expired') return new Response(null, { status: 401 });
    if (url === 'broken') return new Response('Not a font');
    if (url === 'duplicate') return new Response(embedded);
    if (url === 'fallback') return new Response(fallback, { headers: { 'Content-Length': String(fallback.length) } });
    return new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(source.subarray(0, 9));
        controller.enqueue(source.subarray(9));
        controller.close();
      },
    }));
  });
  const fonts = await readFallbackSubtitleFonts([embedded, embedded.slice()], async () => [
    { url: 'fallback', size: fallback.length }, original('expired'), original('broken'),
    original('duplicate'), original('source'), original('source'), { url: 'copy', size: source.length },
  ], t.signal);
  assert.deepEqual(calls, ['expired', 'broken', 'duplicate', 'source', 'fallback', 'copy']);
  assert.deepEqual(fonts, [embedded, source, fallback]);
});

test('only direct reads of a usable, unambiguous original file attachment can skip its URL', async t => {
  const names = ['direct.ttc', 'missing.ttc', 'bad.ttc', 'shared.ttc', 'shared.ttc', 'alias.ttc'];
  const streams = names.map((title, i) => ({ mediaType: 'Attachment',
    metadata: { title, attachmentOffset: i * 10000, attachmentLength: 512 } }));
  const embedded = await readRemoteSubtitleFonts(async start => {
    if (start === 10000 || start === 40000) throw Error('Range unavailable');
    if (start === 20000) return new Uint8Array(512);
    return font();
  }, streams, t.signal);
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return new Response(font());
  });
  const list = async () => [
    original('direct', 'direct.ttc'), original('missing', 'missing.ttc'), original('bad', 'bad.ttc'),
    original('shared', 'shared.ttc'), original('a1', 'alias.ttc'), original('a2', 'alias.ttc'),
    original('unnamed'), { url: 'fallback', size: 512 },
  ];
  await readFallbackSubtitleFonts(embedded, list, t.signal, undefined, true);
  assert.deepEqual(calls, ['missing', 'bad', 'shared', 'a1', 'a2', 'unnamed', 'fallback']);
  calls.length = 0;
  await readFallbackSubtitleFonts(embedded, async () => [{ ...original('mismatch', 'direct.ttc'), size: 513 }],
    t.signal, undefined, true);
  await readFallbackSubtitleFonts(embedded, async () => [original('remux', 'direct.ttc')], t.signal);
  assert.deepEqual(calls, ['mismatch', 'remux']);
});

test('a size-less font stream cannot exceed the remaining bytes or follow a redirect', async t => {
  const reads: string[] = [], cancelled: string[] = [];
  const headers: Record<string, Record<string, string>> = {
    changed: { [rangeHeaders.windowRange]: 'bytes 1-512/1024' }, filtered: { [rangeHeaders.removedBytes]: '2' },
    large: { 'Content-Length': '513' }, malformed: { 'Content-Length': '5e2' },
    range: { 'Content-Range': 'bytes 0-511/1000' }, partial: { 'Content-Length': '511' },
  };
  t.mock.method(globalThis, 'fetch', async (url: string, init: RequestInit) => {
    assert.equal(init.redirect, 'error');
    assert.equal(init.credentials, 'omit');
    reads.push(url);
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(font()); if (url === 'limit') controller.enqueue(Uint8Array.of(1)); },
      cancel() { cancelled.push(url); },
    }), { headers: headers[url] });
    if (url === 'redirect') Object.defineProperty(response, 'redirected', { value: true });
    return response;
  });
  const embedded = font(600);
  const fonts = await readFallbackSubtitleFonts([embedded], async () => [
    original('redirect'), original('changed'), original('filtered'), original('large'), original('malformed'), original('range'),
    { ...original('partial'), size: 512 }, original('limit'), original('next'),
  ], t.signal, embedded.length + 512, false, rangeHeaders);
  assert.deepEqual(fonts, [embedded]);
  assert.deepEqual(reads, ['redirect', 'changed', 'filtered', 'large', 'malformed', 'range', 'partial', 'limit']);
  assert.deepEqual(cancelled, reads);
});

test('attachment and fallback requests share one count limit and deadline', async t => {
  const deadline = new AbortController();
  const timeouts: number[] = [];
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { timeouts.push(ms); return deadline.signal; });
  const calls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    return new Response(null, { status: 403 });
  });
  await readFallbackSubtitleFonts([], async () => [
    ...Array.from({ length: 63 }, (_, i) => original('source-' + i)),
    { url: 'fallback', size: 12 }, { url: 'next', size: 12 },
  ], t.signal);
  assert.equal(calls.length, 64);
  assert.equal(calls.at(-1), 'fallback');
  assert.deepEqual(timeouts, [10000]);
});

test('the list deadline stops a stalled source body and preserves already loaded fonts', { timeout: 5000 }, async t => {
  const deadline = new AbortController(), reading = Promise.withResolvers<void>();
  const calls: string[] = [];
  let cancelled = 0;
  t.mock.method(AbortSignal, 'timeout', () => deadline.signal);
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    calls.push(url);
    if (url === 'first') return new Response(font());
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(font().subarray(0, 123)); },
      pull() { reading.resolve(); },
      cancel() { cancelled++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 }));
  });
  const pending = readFallbackSubtitleFonts([], async () => [
    original('first'), original('stalled'), { url: 'fallback', size: 512 },
  ], t.signal);
  await reading.promise;
  deadline.abort(new DOMException('Font read timed out', 'TimeoutError'));
  assert.deepEqual(await pending, [font()]);
  assert.deepEqual(calls, ['first', 'stalled']);
  assert.equal(cancelled, 1);
});

test('changing subtitle tracks cancels both a pending list and a pending font body', async t => {
  const first = new AbortController();
  const listing = readFallbackSubtitleFonts([], () => new Promise(() => {}), first.signal);
  first.abort();
  await assert.rejects(listing, error => error === first.signal.reason);
  const second = new AbortController();
  const started = Promise.withResolvers<void>(), stopped = Promise.withResolvers<void>();
  t.mock.method(globalThis, 'fetch', async () => new Response(new ReadableStream({
    pull() { started.resolve(); }, cancel() { stopped.resolve(); },
  })));
  const reading = readFallbackSubtitleFonts([], async () => [original('font')], second.signal);
  await started.promise;
  second.abort();
  await assert.rejects(reading, error => error === second.signal.reason);
  await stopped.promise;
});

test('a compressed font consumes at least its reconstructed SFNT size', () => {
  for (const tag of ['wOFF', 'wOF2']) {
    const bytes = Buffer.alloc(180);
    bytes.write(tag);
    bytes.writeUInt32BE(bytes.length, 8);
    bytes.writeUInt16BE(3, 12);
    bytes.writeUInt32BE(500, 16);
    bytes.writeUInt32BE(90, 20);
    assert.equal(webFontBudget(bytes), 500);
    bytes.writeUInt32BE(80, 16);
    assert.equal(webFontBudget(bytes), 180);
    assert.throws(() => webFontBudget(bytes.subarray(0, 60)), RangeError);
    bytes.writeUInt16BE(2, 14);
    assert.throws(() => webFontBudget(bytes), RangeError);
  }
});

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

test('ambiguous attachment versions never establish the font source for later ranges', async t => {
  const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
  const cancelled: number[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const offset = Number(new Headers(init.headers).get('Range')?.match(/bytes=(\d+)/)?.[1]);
    const headers = new Headers({ ETag: 'W/"cut,a"', 'Last-Modified': date,
      'Content-Range': 'bytes ' + offset + '-' + (offset + 2) + '/50000' });
    if (!offset) headers.append('ETag', '"b"');
    if (offset === 10000) headers.append('Last-Modified', date);
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Uint8Array.of(1, 2, offset / 10000)); if (offset === 20000) controller.close(); },
      cancel() { cancelled.push(offset); },
    }), { status: 206, headers });
  });
  const fonts = await readRemoteSubtitleFonts('https://library.example/movie.mkv',
    [0, 10000, 20000].map(start => attachment(start, 3)), t.signal);
  assert.deepEqual(cancelled, [0, 10000]);
  assert.deepEqual(fonts, [Uint8Array.of(1, 2, 2)]);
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
    variants.map((_, i) => attachment(10000 * i, 3)), t.signal, undefined, rangeHeaders);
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
