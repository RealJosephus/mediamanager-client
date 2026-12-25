import assert from 'node:assert/strict';
import test from 'node:test';
import { directRanges } from '../../packages/libmedia-custom/src/direct-ranges.ts';
import { boundedBody, fetchMediaResponse, readMediaRange } from '../../packages/libmedia-custom/src/media-range.ts';

const address = 'https://media.example/movie.mkv';
const headers = { 'Content-Range': 'bytes 0-3/4', ETag: '"one"' };

test('a late response is discarded when a transport ignores an aborted header request', { timeout: 5000 }, async () => {
  const lifetime = new AbortController();
  const ready = Promise.withResolvers<Response>();
  const cancelled = Promise.withResolvers<void>();
  const pending = fetchMediaResponse(() => ready.promise, address, { signal: lifetime.signal });
  lifetime.abort(Error('seek'));
  await assert.rejects(pending, /seek/);
  ready.resolve(new Response(new ReadableStream({ cancel() { cancelled.resolve(); } })));
  await cancelled.promise;
  await assert.rejects(fetchMediaResponse(async () => { throw Error('unexpected network request'); }, address,
    { signal: lifetime.signal }), /seek/);
});

test('a stalled range body releases its lock on cancellation, including after the final expected byte', { timeout: 5000 }, async () => {
  for (const size of [0, 3, 4]) {
    const lifetime = new AbortController();
    const waiting = Promise.withResolvers<void>();
    let cancellations = 0, pulls = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (size && !pulls++) controller.enqueue(new Uint8Array(size));
        else waiting.resolve();
      },
      cancel() { cancellations++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 });
    const response = new Response(stream, { status: 206, headers });
    let downloaded = 0;
    const pending = readMediaRange(response, 0, 3, { size: 4 }, count => { downloaded += count; }, lifetime.signal);
    await waiting.promise;
    lifetime.abort(new Error('superseded'));
    await assert.rejects(pending, /superseded/);
    assert.equal(downloaded, size);
    assert.equal(cancellations, 1);
    assert.equal(stream.locked, false);
  }
});

test('a transport cleanup failure cannot mask invalid coordinates or a bounded body overrun', { timeout: 5000 }, async () => {
  for (const stuck of [false, true]) {
    let calls = 0;
    const response = () => new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new Uint8Array(8)); },
      cancel() { calls++; return stuck ? new Promise<void>(() => {}) : Promise.reject(Error('transport closed')); },
    }), { status: 206, headers });
    await assert.rejects(readMediaRange(response(), 1, 3), /expected byte range/);
    await assert.rejects(boundedBody(response(), 4), /exceeded/);
    assert.equal(calls, 2);
  }
});

test('stopping a direct reader or its parent closes stalled data without retrying another route', { timeout: 5000 }, async () => {
  for (const scope of ['reader', 'owner', 'preview']) {
    const owner = new AbortController(), hover = new AbortController();
    const waiting = Promise.withResolvers<void>();
    let requests = 0, releases = 0, switches = 0;
    const ranges = directRanges(address, 4, async () => {
      requests++;
      const source = scope === 'preview' && requests === 1 ? Uint8Array.of(1, 2, 3, 4) : new ReadableStream<Uint8Array>({
        pull() { waiting.resolve(); },
        cancel() { releases++; return new Promise<void>(() => {}); },
      }, { highWaterMark: 0 });
      return new Response(source, { status: 206, headers });
    }, owner.signal, { url: 'https://media.example/alternate', selected() { switches++; } });
    const cursor = ranges.stream(0, 3);
    const output = new Uint8Array(4).fill(7);
    const playback = cursor.read(output);
    if (scope === 'preview') assert.equal(await playback, 4);
    const pending = scope === 'preview' ? ranges.previewRange(0, 3, hover.signal) : playback;
    await waiting.promise;
    if (scope === 'reader') cursor.stop();
    else if (scope === 'preview') hover.abort();
    else owner.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    cursor.stop();
    assert.equal(switches, 0);
    assert.equal(requests, scope === 'preview' ? 2 : 1);
    assert.equal(releases, 1);
    assert.deepEqual([...output], scope === 'preview' ? [1, 2, 3, 4] : [7, 7, 7, 7]);
  }
});
