import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import test from 'node:test';
import { MediaHttpError } from '../../packages/host-core/src/media-range.ts';
import { readRemoteSubtitle } from '../../packages/libmedia-custom/src/remote-subtitle.ts';

const address = 'https://media.example/subtitles?token=private';
const step = 1024 * 1024;
const date = 'Sun, 06 Nov 1994 08:49:37 GMT';
const live = () => new AbortController().signal;
function part(offset: number, size: number, headers: Record<string, string>, fill = 1) {
  const end = Math.min(offset + step, size) - 1;
  return new Response(new Uint8Array(end - offset + 1).fill(fill), { status: 206, headers: {
    'Content-Range': 'bytes ' + offset + '-' + end + '/' + size, ...headers,
  } });
}

test('VobSub reads its index once and limits the data windows to the remaining budget', async () => {
  const index = await readRemoteSubtitle(address, 'idx', live(), rangeHeaders, undefined, async (_, options) => {
    assert.equal(options?.headers, undefined);
    return new Response('id: fr, index: 1');
  });
  assert.equal(index.name, 'subtitle.idx');
  await assert.rejects(readRemoteSubtitle(address, 'sub', live(), rangeHeaders, undefined, async () => part(0, 9, {}), 8), /window/);
  const data = await readRemoteSubtitle(address, 'sub', live(), rangeHeaders, undefined, async (_, options) => {
    assert.equal(new Headers(options?.headers).get('Range'), 'bytes=0-1048575');
    return part(0, 8, {});
  }, 8);
  assert.equal(data.size, 8);
  assert.equal(data.name, 'subtitle.sub');
});

test('bitmap ranges stream in order, keep the same representation and produce a reusable file', async () => {
  for (const tag of [true, false]) {
    const calls: string[] = [], lengths: number[] = [];
    const size = step * 2 + 19;
    const result = await readRemoteSubtitle(address, tag ? 'sup' : 'mks', live(), rangeHeaders, block => lengths.push(block.length),
      async (url, init) => {
        assert.equal(url, address);
        assert.equal(init?.credentials, 'omit');
        assert.equal(init?.referrerPolicy, 'no-referrer');
        const headers = new Headers(init?.headers);
        assert.equal(headers.has('If-Range'), false);
        const offset = calls.length * step;
        // A consumer can render the first display before the next request.
        assert.equal(lengths.length, calls.length);
        calls.push(headers.get('Range')!);
        return part(offset, size, tag ? { ETag: '"video-1"' } : { 'Last-Modified': date }, calls.length);
      });
    assert.deepEqual(calls, ['bytes=0-1048575', 'bytes=1048576-2097151', 'bytes=2097152-2097170']);
    assert.deepEqual(lengths, [step, step, 19]);
    assert.equal(result.size, size);
    assert.equal(result.name, tag ? 'subtitle.sup' : 'subtitle.mks');
    const bytes = new Uint8Array(await result.arrayBuffer());
    for (const [i, offset] of [0, step, step * 2].entries()) {
      assert.ok(bytes.subarray(offset, offset + step).every(v => v === i + 1));
    }
  }
});

test('an unversioned partial response is discarded and never mixed into a replacement body', async () => {
  for (const hidden of [true, false]) {
    let cancelled = false;
    const ranges: (string | null)[] = [], pieces: number[] = [];
    const result = await readRemoteSubtitle(address, 'sup', live(), rangeHeaders, bytes => pieces.push(...bytes), async (_, init) => {
      ranges.push(new Headers(init?.headers).get('Range'));
      if (ranges.length > 1) return new Response(Uint8Array.of(3, 5, 7));
      const headers = new Headers({ ETag: 'W/"weak"' });
      if (!hidden) headers.set('Content-Range', 'bytes 0-1048575/2097152');
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }), { status: 206, headers });
    });
    assert.ok(cancelled);
    assert.deepEqual(ranges, ['bytes=0-1048575', null]);
    assert.deepEqual(pieces, [3, 5, 7]);
    assert.equal(result.size, 3);
  }
  const small = await readRemoteSubtitle(address, 'mks', live(), rangeHeaders, undefined, async () => part(0, 7, {}));
  assert.equal(small.size, 7);
});

test('a late version change, a bad coordinate, a transformed body or a short read stops indexing', async () => {
  const total = step + 3;
  const valid = { ETag: '"one"' };
  for (const last of [
    () => part(step, total, { ETag: '"two"' }), () => part(step, total, {}),
    () => part(step, total, { ...valid, 'Last-Modified': date + ', ' + date }),
    () => part(step, total + 1, valid), () => part(step + 1, total, valid),
    () => part(step, total, { ...valid, 'X-Stream-Stripped-Bytes': '1' }),
    () => part(step, total, { ...valid, 'Content-Encoding': 'gzip' }),
    () => new Response(new Uint8Array(2), { status: 206, headers: part(step, total, valid).headers }),
    () => new Response(new Uint8Array(total)),
  ]) {
    let read = 0, calls = 0;
    await assert.rejects(readRemoteSubtitle(address, 'sup', live(), rangeHeaders, block => { read += block.length; },
      async () => ++calls === 1 ? part(0, total, valid) : last()), /byte range/);
    assert.equal(read, step);
    assert.equal(calls, 2);
  }
  let dated = 0;
  await assert.rejects(readRemoteSubtitle(address, 'mks', live(), rangeHeaders, undefined, async () =>
    dated++ ? part(step, total, { 'Last-Modified': 'Mon, 07 Nov 1994 08:49:37 GMT' }) :
      part(0, total, { 'Last-Modified': date })), /byte range/);
});

test('whole subtitle bodies are bounded while streaming and respect HTTP content coding', async () => {
  for (const declared of [true, false]) {
    let cancelled = false, chunks = 0;
    const block = new Uint8Array(step);
    const body = new ReadableStream({ pull(controller) { chunks++; controller.enqueue(block); }, cancel() { cancelled = true; } },
      { highWaterMark: 0 });
    await assert.rejects(readRemoteSubtitle(address, 'ass', live(), rangeHeaders, undefined, async (_, init) => {
      assert.equal(new Headers(init?.headers).has('Range'), false);
      return new Response(body, { headers: declared ? { 'Content-Length': String(step * 16 + 1) } : {} });
    }), /Invalid subtitle|maximum allowed/);
    assert.ok(cancelled);
    assert.equal(chunks, declared ? 0 : 17);
  }
  await assert.rejects(readRemoteSubtitle(address, 'srt', live(), rangeHeaders, undefined, async () =>
    new Response('abc', { headers: { 'Content-Length': '5' } })), /Incomplete/);
  const decoded = await readRemoteSubtitle(address, 'vtt', live(), rangeHeaders, undefined, async () =>
    new Response('WEBVTT\n', { headers: { 'Content-Length': '25', 'Content-Encoding': 'gzip' } }));
  assert.equal(await decoded.text(), 'WEBVTT\n');
  await assert.rejects(readRemoteSubtitle(address, 'sup', live(), rangeHeaders, undefined, async () =>
    part(0, step * 256 + 1, { ETag: '"large"' })), /Invalid subtitle window/);
});

test('a successful storage error response cannot enter the subtitle decoder or trigger a full retry', async () => {
  for (const [format, type] of [['sup', 'video/mp4, text/html'], ['srt', 'application/xml'],
    ['ass', 'application/problem+json'], ['ttml', 'application/problem+xml'],
    ['ttml', 'application/vnd.api+json'], ['sup', 'video/mp4, text/json'],
    ['ttml', 'application/xml, application/ttml+xml'], ['vtt', 'text/vtt; charset=utf-8, text/plain']] as const) {
    let cancelled = false, calls = 0, bytes = 0;
    await assert.rejects(readRemoteSubtitle(address, format, live(), rangeHeaders, block => { bytes += block.length; }, async () => {
      calls++;
      const body = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
      return new Response(body, { status: format === 'sup' ? 206 : 200, headers: { 'Content-Type': type } });
    }), /Invalid subtitle response/);
    assert.equal(calls, 1);
    assert.equal(bytes, 0);
    assert.equal(cancelled, true);
  }
  for (const type of ['application/xml', 'text/xml; charset=utf-8', 'application/ttml+xml']) {
    const text = '<tt xmlns="http://www.w3.org/ns/ttml"><body/></tt>';
    const file = await readRemoteSubtitle(address, 'ttml', live(), rangeHeaders, undefined, async () =>
      new Response(text, { headers: { 'Content-Type': type } }));
    assert.equal(await file.text(), text);
  }
});

test('a refused download is never retried and exposes no credential in its error', async () => {
  for (const status of [401, 403, 429]) {
    let calls = 0;
    await assert.rejects(readRemoteSubtitle(address, 'sup', live(), rangeHeaders, undefined, async () => {
      calls++;
      return new Response('private', { status });
    }), (e: unknown) => e instanceof MediaHttpError && e.status === status && !String(e).includes('private'));
    assert.equal(calls, 1);
  }
});

test('a track switch releases a stalled whole body even when cancellation never resolves', { timeout: 5000 }, async () => {
  const waiting = Promise.withResolvers<void>(), owner = new AbortController();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull() { waiting.resolve(); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  }, { highWaterMark: 0 });
  const pending = readRemoteSubtitle(address, 'ssa', owner.signal, rangeHeaders, undefined, async () => new Response(body));
  await waiting.promise;
  owner.abort(new Error('changed selection'));
  await assert.rejects(pending, /changed selection/);
  assert.ok(cancelled);
  assert.equal(body.locked, false);
});
