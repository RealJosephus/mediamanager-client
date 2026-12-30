import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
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

test('direct subtitle attachments copy initialized decoder windows and fetch only gaps without moving either cursor', async t => {
  const { Input } = network();
  const ranges: string[] = [];
  const sample = (start: number, size: number) => Uint8Array.from({ length: size }, (_, i) => (start + i) % 251);
  const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
    const range = new Headers(options?.headers).get('Range')!;
    const [start, end] = range.slice(6).split('-').map(Number) as [number, number];
    ranges.push(range);
    const count = end + 1 - start > 4 * MiB ? 16 : end + 1 - start;
    return new Response(sample(start, count), { status: 206, headers: {
      ETag: '"movie"', 'Content-Range': 'bytes ' + start + '-' + (start + count - 1) + '/' + length,
    } });
  });
  assert.ok(source?.readAttachmentRange);
  const video = source.createLoader(class {}), audio = source.createLoader(class {});
  const bytes = new Uint8Array(8);
  assert.equal(await video.read(bytes), 8);
  for (const offset of [MiB, 2 * MiB]) {
    await audio.seek(BigInt(offset));
    assert.equal(await audio.read(bytes), 8);
  }
  assert.equal(ranges.length, 3);
  ranges.length = 0;
  const font = await source.readAttachmentRange(4, 2 * MiB + 31, t.signal);
  assert.deepEqual(font, sample(4, 2 * MiB + 28));
  assert.deepEqual(ranges, ['bytes=16-1048575', 'bytes=1048592-2097151', 'bytes=2097168-2097183']);
  font.fill(0);
  assert.deepEqual(await source.readAttachmentRange(MiB, MiB + 15, t.signal), sample(MiB, 16));
  assert.equal(await video.read(bytes), 8);
  assert.deepEqual(bytes, sample(8, 8));
  assert.equal(await audio.read(bytes), 8);
  assert.deepEqual(bytes, sample(2 * MiB + 8, 8));
  for (const [start, end] of [[-1, 1], [1, 0], [1.5, 2], [0, NaN], [0, 8 * MiB], [length, length]] as const) {
    await assert.rejects(source.readAttachmentRange(start, end, t.signal), /Invalid attachment/);
  }
  assert.equal(ranges.length, 3);
  source.close();
  await assert.rejects(source.readAttachmentRange(0, 2, t.signal), { name: 'AbortError' });
});

test('a direct font must match the playing edition and its recovery cannot switch video or disable previews', async t => {
  const { Input } = network(), backup = url + '?server';
  const calls: string[] = [];
  const date = 'Wed, 21 Oct 2015 07:28:00 GMT';
  let fault = '', switched = 0;
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, init) => {
    calls.push(String(entry));
    const start = Number(/^bytes=(\d+)-/u.exec(new Headers(init?.headers).get('Range')!)![1]);
    const primary = entry === url;
    if (fault === 'denied' && primary) return new Response(null, { status: 403 });
    if (fault && fault !== 'hidden-primary' && primary) throw Error('Temporary redirect unavailable');
    const headers = new Headers({ ETag: fault === 'tag' ? '"other"' : '"movie"', 'Last-Modified': date,
      'Content-Range': 'bytes ' + start + '-' + (start + 15) + '/' + (length + Number(fault === 'size')),
    });
    if (fault === 'date') headers.delete('Last-Modified');
    if (fault.startsWith('hidden')) headers.delete('Content-Range');
    if (fault === 'filtered') headers.set('X-Stream-Window-Layout', 'sparse');
    return new Response(new Uint8Array(fault === 'short' ? 15 : 16).fill(primary ? 1 : 2), { status: 206, headers });
  }, { url: backup, selected: () => { switched++; } }, rangeHeaders);
  assert.ok(source?.readAttachmentRange && source.previewRange);
  const video = source.createLoader(class {});
  assert.equal(await video.read(new Uint8Array(8)), 8);
  assert.deepEqual(calls.splice(0), [url]);
  const read = source.readAttachmentRange;
  const font = () => read(MiB, MiB + 15, t.signal);
  for (fault of ['tag', 'date', 'size', 'filtered', 'hidden-backup', 'short']) {
    await assert.rejects(font(), /attachment/i);
    assert.deepEqual(calls.splice(0), [url, backup]);
  }
  fault = 'denied';
  await assert.rejects(font(), /media-http-403/);
  assert.deepEqual(calls.splice(0), [url]);
  fault = 'hidden-primary';
  assert.deepEqual(await font(), new Uint8Array(16).fill(1));
  assert.deepEqual(calls.splice(0), [url]);
  fault = 'recover';
  assert.deepEqual(await font(), new Uint8Array(16).fill(2));
  assert.deepEqual(calls.splice(0), [url, backup]);
  fault = '';
  assert.equal((await source.previewRange(MiB, MiB + 15, t.signal)).bytes[0], 1);
  assert.deepEqual(calls, [url]);
  assert.equal(switched, 0);
  source.close();
});

test('a stalled attachment releases its own request on timeout or track change while playback stays open',
  { timeout: 5000 }, async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    for (const action of ['timeout', 'switch']) {
      const { Input } = network();
      const ready = Promise.withResolvers<void>(), font = new AbortController();
      let releases = 0;
      const source = await openDirectMatroska(url, Input, t.signal, async (_, init) => {
        const start = Number(/^bytes=(\d+)-/u.exec(new Headers(init?.headers).get('Range')!)![1]);
        const bytes = new Uint8Array(16).fill(42);
        const body = start ? new ReadableStream<Uint8Array>({
          start(controller) { controller.enqueue(bytes); },
          pull() { ready.resolve(); },
          cancel() { releases++; return new Promise<void>(() => {}); },
        }, { highWaterMark: 0 }) : bytes;
        return new Response(body, { status: 206, headers: { ETag: '"movie"',
          'Content-Range': 'bytes ' + start + '-' + (start + 15) + '/' + length } });
      });
      assert.ok(source?.readAttachmentRange);
      const video = source.createLoader(class {}), sample = new Uint8Array(8);
      assert.equal(await video.read(sample), 8);
      const pending = source.readAttachmentRange(MiB, MiB + 15, font.signal);
      await ready.promise;
      t.mock.timers.tick(14999);
      assert.equal(releases, 0);
      if (action === 'switch') font.abort();
      else t.mock.timers.tick(1);
      await assert.rejects(pending, { name: action === 'switch' ? 'AbortError' : 'TimeoutError' });
      assert.equal(releases, 1);
      assert.equal(await video.read(sample), 8);
      assert.deepEqual(sample, new Uint8Array(8).fill(42));
      source.close();
    }
  });

test('indexed playback pins the first GET validators without another size probe or cursor movement', async t => {
  const { Input, ranges, reads, live } = network();
  const requests: string[] = [];
  const modified = 'Wed, 21 Oct 2015 07:28:00 GMT';
  const normal = { ETag: 'W/"cut,a"', 'Last-Modified': modified };
  let headers = new Headers(normal);
  const request: typeof fetch = async (target, options) => {
    assert.equal(target, url);
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.referrerPolicy, 'no-referrer');
    const sent = new Headers(options?.headers);
    const range = sent.get('Range')!;
    assert.deepEqual([...sent.keys()], ['range']);
    requests.push(range);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/u.exec(range)!;
    const start = Number(from), end = Number(to), count = end + 1 - start;
    if (count < MiB) assert.equal(options?.redirect, 'error');
    const reply = new Headers(headers);
    reply.set('Content-Range', 'bytes ' + start + '-' + end + '/' + length);
    reply.set('Content-Length', String(count));
    return new Response(new Uint8Array(count).fill(34), { status: 206, headers: reply });
  };
  const changed = [
    new Headers({ ...normal, ETag: 'W/"cut,b"' }), new Headers({ ETag: normal.ETag }),
    new Headers({ 'Last-Modified': modified }), new Headers({ ...normal, 'Last-Modified': 'Wed, 21 Oct 2015 07:28:01 GMT' }),
    new Headers({ ...normal, ETag: 'W/"cut,a", W/"cut,a"' }), new Headers({ ...normal, 'X-Stream-Window-Layout': 'sparse' }),
  ];
  for (const mismatch of changed) {
    requests.length = 0;
    headers = new Headers(normal);
    const opened = await openDirectMatroska(url, Input, t.signal, request, undefined, rangeHeaders);
    assert.ok(opened?.previewRange);
    const a = opened.createLoader(class {}), b = opened.createLoader(class {});
    await assert.rejects(opened.previewRange(0, 9, t.signal), /Unavailable/);
    assert.equal(requests.length, 0);
    assert.deepEqual(await Promise.all([a.read(new Uint8Array(12)), b.read(new Uint8Array(12))]), [12, 12]);
    assert.deepEqual(requests, ['bytes=0-5242879']);
    const start = 10 * MiB, end = start + 512 * 1024 - 1;
    const preview = await opened.previewRange(start, end, t.signal);
    assert.equal(preview.bytes.length, 512 * 1024);
    assert.equal(preview.bytes[0], 34);
    assert.equal(opened.bufferedRange(start, end), undefined);
    headers = mismatch;
    await assert.rejects(opened.previewRange(start + 1, end + 1, t.signal), /Changed/);
    headers = new Headers(normal);
    await assert.rejects(opened.previewRange(start, end, t.signal), /Unavailable/);
    assert.equal(await b.read(new Uint8Array(7)), 7);
    assert.equal(requests.length, 3);
    opened.close();
    assert.equal(live.size, 0);
  }
  assert.equal(reads.length, 0);
  assert.equal(ranges.length, changed.length, 'only the initial seekability check goes to the generic input');
});

test('a preview follows only an observed movie redirect and verifies the returned storage origin', async t => {
  for (const [location, tag, allowed] of [
    ['https://store.example/signed/1', '"original"', true],
    ['https://store.example/signed/1', 'W/"weak"', false],
    ['https://store.example/signed/1', '', false],
    ['http://store.example/downgrade', '"original"', false],
    ['https://user@store.example/signed', '"original"', false],
    ['', '"original"', false],
  ] as const) {
    const { Input } = network();
    let calls = 0;
    const source = await openDirectMatroska(url, Input, t.signal, async (entry, init) => {
      assert.equal(entry, url);
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.referrerPolicy, 'no-referrer');
      assert.deepEqual([...new Headers(init?.headers).keys()], ['range']);
      const range = new Headers(init?.headers).get('Range')!;
      const start = Number(/^bytes=(\d+)-/u.exec(range)![1]);
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 15) + '/' + length });
      if (tag) headers.set('ETag', tag);
      const response = new Response(new Uint8Array(16).fill(91), { status: 206, headers });
      calls++;
      if (calls > 1) assert.equal(init?.redirect, 'follow');
      const target = calls === 1 ? location : calls === 2 ? 'https://store.example/signed/2' : 'https://other.example/signed/3';
      return Object.defineProperties(response, { redirected: { value: true }, url: { value: target } });
    });
    assert.ok(source?.previewRange);
    assert.equal(await source.createLoader(class {}).read(new Uint8Array(8)), 8);
    if (allowed) {
      assert.equal((await source.previewRange(5 * MiB, 5 * MiB + 15, t.signal)).bytes[0], 91);
      await assert.rejects(source.previewRange(6 * MiB, 6 * MiB + 15, t.signal), /Changed/);
    }
    await assert.rejects(source.previewRange(7 * MiB, 7 * MiB + 15, t.signal), /Unavailable/);
    assert.equal(calls, allowed ? 3 : 1);
    source.close();
  }
});

test('a stalled seekability probe releases its input and a late open cannot revive it', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { Input, live } = network();
  const finish = Promise.withResolvers<void>();
  class Delayed extends Input {
    override async open(...args: Parameters<InstanceType<typeof Input>['open']>) {
      await finish.promise;
      return super.open(...args);
    }
  }
  const opening = openDirectMatroska(url, Delayed, t.signal);
  t.mock.timers.tick(15000);
  await assert.rejects(opening, { name: 'TimeoutError' });
  finish.resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(live.size, 0);
});

test('a stalled origin resumes the exact suffix while a paused decoder keeps its current route', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const phase of ['headers', 'body']) {
    const { Input } = network();
    const backup = url + '?server';
    const calls: [string, number][] = [];
    const ready = Promise.withResolvers<void>(), delayed = Promise.withResolvers<Response>();
    const attempts: AbortSignal[] = [];
    let switched = 0, releases = 0;
    const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
      assert.ok(options?.signal);
      attempts.push(options.signal);
      const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options?.headers).get('Range')!)![1]);
      calls.push([String(entry), start]);
      const headers = { 'Content-Range': 'bytes ' + start + '-' + (start + 15) + '/' + length, ETag: '"cut"' };
      if (entry === backup) return new Response(new Uint8Array(16).fill(42), { status: 206, headers });
      if (phase === 'headers') { ready.resolve(); return delayed.promise; }
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(8).fill(17)); },
        pull() { ready.resolve(); },
        cancel() { releases++; return new Promise(() => {}); },
      }, { highWaterMark: 0 }), { status: 206, headers });
    }, { url: backup, selected: () => { switched++; } }, rangeHeaders);
    assert.ok(source);
    const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
    if (phase === 'body') {
      assert.equal(await decoder.read(sample), 8);
      assert.deepEqual(sample, new Uint8Array(8).fill(17));
      t.mock.timers.tick(120000);
      assert.equal(releases, 0);
      assert.equal(switched, 0);
      assert.equal(attempts[0]!.aborted, false);
    }
    const read = decoder.read(sample);
    await ready.promise;
    t.mock.timers.tick(15000);
    assert.equal(await read, 8);
    assert.deepEqual(sample, new Uint8Array(8).fill(42));
    assert.equal(switched, 1);
    if (phase === 'headers') {
      delayed.resolve(new Response(new ReadableStream({ cancel() { releases++; } })));
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(releases, 1);
    assert.deepEqual(calls, [[url, 0], [backup, phase === 'body' ? 8 : 0]]);
    assert.equal(attempts[0]!.reason.name, 'TimeoutError');
    assert.equal(attempts[1]!.aborted, false);
    source.close();
  }
});

test('a reset during pause retires only that request and drains verified bytes before reopening', { timeout: 5000 }, async t => {
  const { Input } = network();
  const backup = url + '?server', block = 64 * 1024;
  const calls: [string, number][] = [], attempts: AbortSignal[] = [];
  let reset!: (error: Error) => void, switches = 0;
  const original = new ReadableStream<Uint8Array>({
    start(controller) {
      reset = reason => controller.error(reason);
      const bytes = new Uint8Array(block + 8).fill(17);
      bytes.fill(28, block);
      controller.enqueue(bytes);
    },
    pull() { assert.fail('Paused playback cannot pull another chunk.'); },
  }, { highWaterMark: 0 });
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
    assert.ok(options?.signal);
    attempts.push(options.signal);
    const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options.headers).get('Range')!)![1]);
    calls.push([String(entry), start]);
    const headers = { 'Content-Range': 'bytes ' + start + '-' + (block + 15) + '/' + length, ETag: '"cut"' };
    return new Response(entry === backup ? new Uint8Array(8).fill(42) : original, { status: 206, headers });
  }, { url: backup, selected: () => { switches++; } }, rangeHeaders);
  assert.ok(source);
  t.after(() => source.close());
  const decoder = source.createLoader(class {}), first = new Uint8Array(block), tail = new Uint8Array(8);
  assert.equal(await decoder.read(first), first.length);
  assert.deepEqual(first, new Uint8Array(block).fill(17));
  const failure = new Error('Storage closed while paused');
  reset(failure);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(original.locked, false);
  assert.equal(attempts[0]!.reason, failure);
  assert.equal(await decoder.read(tail), 8);
  assert.deepEqual(tail, new Uint8Array(8).fill(28));
  assert.deepEqual(calls, [[url, 0]]);
  assert.equal(switches, 0);
  assert.equal(await decoder.read(tail), 8);
  assert.deepEqual(tail, new Uint8Array(8).fill(42));
  assert.deepEqual(calls, [[url, 0], [backup, block + 8]]);
  assert.equal(switches, 1);
  assert.equal(attempts[1]!.aborted, false);
  assert.equal(t.signal.aborted, false);
});

test('capped reads pin validators first exposed after an unversioned range', { timeout: 5000 }, async t => {
  const prefix = '"' + 'x'.repeat(1024);
  for (const [current, next] of [
    ['"second"', null], ['"second"', '"third"'], ['"second"', prefix + 'b"'],
    [prefix + 'a"', prefix + 'b"'], [prefix + 'a"', null],
  ] as const) {
    const { Input } = network();
    const starts: number[] = [];
    let releases = 0;
    const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
      const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options?.headers).get('Range')!)![1]);
      starts.push(start);
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
      if (start === 8) headers.set('ETag', current);
      if (start < 16) return new Response(new Uint8Array(8).fill(start), { status: 206, headers });
      if (next) headers.set('ETag', next);
      return new Response(new ReadableStream({ cancel() { releases++; } }), { status: 206, headers });
    });
    assert.ok(source);
    const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    assert.equal(await decoder.read(sample), 8);
    assert.ok(await decoder.read(sample) < 0);
    assert.deepEqual(starts, [0, 8, 16]);
    assert.deepEqual(sample, new Uint8Array(8).fill(8));
    assert.equal(releases, 1);
    source.close();
  }
});

test('capped reads reject a disappearing version even through the same URL', async t => {
  for (const [key, value] of [['ETag', '"cut"'], ['Last-Modified', 'Wed, 21 Oct 2015 07:28:00 GMT']] as const) {
    const { Input } = network();
    let releases = 0;
    const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
      const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options?.headers).get('Range')!)![1]);
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
      if (start === 0) {
        headers.set(key, value);
        return new Response(new Uint8Array(8).fill(19), { status: 206, headers });
      }
      return new Response(new ReadableStream({ cancel() { releases++; } }), { status: 206, headers });
    });
    assert.ok(source);
    const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    assert.ok(await decoder.read(sample) < 0);
    assert.equal(releases, 1);
    assert.deepEqual(sample, new Uint8Array(8).fill(19));
    source.close();
  }
});

test('a direct route needs a strong tag or date before resuming the same movie at a different address', { timeout: 5000 }, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const backup = url + '?server';
  for (const date of [false, true]) for (const weak of [false, true]) {
    const { Input } = network(), calls: string[] = [];
    let switched = 0, interrupted = false;
    const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
      const start = Number(new Headers(options?.headers).get('Range')!.slice(6).split('-')[0]);
      calls.push(String(entry));
      if (entry === url && start === MiB) throw Error('Attachment unavailable');
      if (entry === url && start && !interrupted) { interrupted = true; throw Error('Interrupted'); }
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
      if (date) headers.set('Last-Modified', 'Sun, 06 Nov 1994 08:49:37 GMT');
      if (weak) headers.set('ETag', 'W/"cut"');
      return new Response(new Uint8Array(8).fill(entry === url ? 1 : 2), { status: 206, headers });
    }, { url: backup, selected: () => { switched++; } }, rangeHeaders);
    assert.ok(source?.readAttachmentRange);
    const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    const font = source.readAttachmentRange(MiB, MiB + 7, t.signal);
    if (date) assert.deepEqual(await font, new Uint8Array(8).fill(2));
    else await assert.rejects(font, /Attachment unavailable/);
    assert.equal(switched, 0);
    assert.deepEqual(calls.splice(0), date ? [url, url, backup] : [url, url]);
    const resume = decoder.read(sample);
    await new Promise(resolve => setImmediate(resolve));
    t.mock.timers.tick(1000);
    assert.equal(await resume, 8);
    assert.deepEqual(sample, new Uint8Array(8).fill(date ? 2 : 1));
    assert.deepEqual(calls, [url, date ? backup : url]);
    assert.equal(switched, Number(date));
    source.close();
  }
});

test('a failed first response cannot bind the edition before any media bytes arrive', async t => {
  const { Input } = network(), backup = url + '?server', calls: string[] = [];
  let switched = 0;
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
    const start = Number(new Headers(options?.headers).get('Range')!.slice(6).split('-')[0]);
    calls.push(String(entry));
    const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
    if (entry === url) headers.set('ETag', '"unused"');
    return new Response(new Uint8Array(entry === url ? 0 : 8).fill(start), { status: 206, headers });
  }, { url: backup, selected: () => { switched++; } }, rangeHeaders);
  assert.ok(source);
  const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
  for (const start of [0, 8]) {
    assert.equal(await decoder.read(sample), 8);
    assert.deepEqual(sample, new Uint8Array(8).fill(start));
  }
  assert.deepEqual(calls, [url, backup, backup]);
  assert.equal(switched, 1);
  source.close();
});

test('parallel cursors pin the first delivered bytes and recheck delayed bodies before copying', { timeout: 5000 }, async t => {
  for (const cancel of [true, false]) {
    const { Input } = network(), ready = Promise.withResolvers<void>();
    let release!: () => void, cancelled = false;
    const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
      const start = Number(new Headers(options?.headers).get('Range')!.slice(6).split('-')[0]);
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
      if (start) {
        headers.set('ETag', '"active"');
        return new Response(new Uint8Array(8).fill(13), { status: 206, headers });
      }
      if (cancel) headers.set('ETag', '"unused"');
      return new Response(new ReadableStream<Uint8Array>({
        pull(controller) {
          release = () => controller.enqueue(new Uint8Array(8).fill(91));
          ready.resolve();
        },
        cancel() { cancelled = true; },
      }, { highWaterMark: 0 }), { status: 206, headers });
    });
    assert.ok(source);
    const a = source.createLoader(class {}), b = source.createLoader(class {});
    const old = new Uint8Array(8).fill(47), sample = new Uint8Array(8);
    const pending = a.read(old);
    await ready.promise;
    if (cancel) await a.stop();
    await b.seek(BigInt(MiB));
    assert.equal(await b.read(sample), 8);
    assert.deepEqual(sample, new Uint8Array(8).fill(13));
    if (!cancel) release();
    assert.equal(await pending, -(1 << 20) + (cancel ? 4 : 3));
    assert.deepEqual(old, new Uint8Array(8).fill(47));
    assert.equal(cancelled, true);
    source.close();
  }
});

test('an unchanged movie URL cannot join unversioned redirects to different storage hosts', async t => {
  const { Input } = network();
  const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
    const start = Number(new Headers(options?.headers).get('Range')!.slice(6).split('-')[0]);
    const response = new Response(new Uint8Array(8).fill(start), { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length,
    } });
    return Object.defineProperties(response, { redirected: { value: true }, url: { value: 'https://storage-' + start + '.example/movie' } });
  });
  assert.ok(source);
  const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
  assert.equal(await decoder.read(sample), 8);
  assert.ok(await decoder.read(sample) < 0);
  assert.deepEqual(sample, new Uint8Array(8));
  source.close();
});

test('a relay can rotate signed links but cannot splice unversioned cuts from different storage origins', async t => {
  const first = 'A'.repeat(43), second = 'E'.repeat(43);
  const fields = { ...rangeHeaders, storageOrigin: 'Alternate-Storage' };
  for (const [before, after, tag, accepted] of [
    [first, first, undefined, true], [first, second, undefined, false], [first, null, undefined, false],
    [null, first, undefined, false], [first, second, 'W/"weak"', false], [first, second, '"same"', true],
    [first, 'B'.repeat(43), '"same"', false],
  ] as const) {
    const { Input } = network();
    let active = before;
    const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
      const start = Number(new Headers(options?.headers).get('Range')!.slice(6).split('-')[0]);
      const headers = new Headers({ 'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length });
      if (active) headers.set(fields.storageOrigin, active);
      if (tag) headers.set('ETag', tag);
      return new Response(new Uint8Array(8).fill(start), { status: 206, headers });
    }, undefined, fields);
    assert.ok(source?.readAttachmentRange && source.previewRange);
    const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    assert.equal((await source.previewRange(5 * MiB, 5 * MiB + 7, t.signal)).bytes.length, 8);
    active = after;
    if (!accepted) {
      await assert.rejects(source.readAttachmentRange(6 * MiB, 6 * MiB + 7, t.signal), /changed|unexpected/i);
      await assert.rejects(source.previewRange(7 * MiB, 7 * MiB + 7, t.signal), /changed/i);
    }
    assert.equal(await decoder.read(sample) === 8, accepted);
    assert.deepEqual(sample, new Uint8Array(8).fill(accepted ? 8 : 0));
    source.close();
  }
});

test('a rotated redirect resumes the missing suffix and shares the validated route with audio and previews', async t => {
  const { Input } = network();
  const backup = url + '?server';
  const etag = '"' + 'edition-'.repeat(160) + '"';
  let switched = 0;
  const calls: [string, number][] = [];
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
    const headers = new Headers(options?.headers);
    const [, from, to] = /^bytes=(\d+)-(\d+)$/u.exec(headers.get('Range')!)!;
    const start = Number(from), end = Number(to);
    calls.push([String(entry), start]);
    assert.deepEqual([...headers.keys()], ['range']);
    assert.equal(options?.credentials, 'omit');
    assert.equal(options?.referrerPolicy, 'no-referrer');
    assert.equal(options?.cache, 'no-store');
    if (entry === url && start) throw TypeError('Cross-origin redirect denied');
    const limit = Math.min(end, start + 15);
    const body = new Uint8Array(entry === url ? 8 : limit + 1 - start).fill(start % 251);
    return new Response(body, { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + limit + '/' + length, ETag: etag,
    } });
  }, { url: backup, selected: () => { switched++; } }, rangeHeaders);
  assert.ok(source?.previewRange);
  const a = source.createLoader(class {}), b = source.createLoader(class {}), sample = new Uint8Array(8);
  assert.equal(await a.read(sample), 8);
  await assert.rejects(source.previewRange(5 * MiB, 5 * MiB + 15, t.signal), /denied/);
  assert.equal(switched, 0);
  assert.equal(await a.read(sample), 8);
  assert.deepEqual(sample, new Uint8Array(8).fill(8));
  assert.equal(switched, 1);
  await b.seek(BigInt(8 * MiB));
  assert.equal(await b.read(sample), 8);
  assert.equal(sample[0], (8 * MiB) % 251);
  assert.equal((await source.previewRange(6 * MiB, 6 * MiB + 15, t.signal)).bytes.length, 16);
  assert.ok(source.readAttachmentRange);
  const font = await source.readAttachmentRange(7 * MiB, 7 * MiB + 15, t.signal);
  assert.deepEqual(font, new Uint8Array(16).fill((7 * MiB) % 251));
  assert.deepEqual(calls, [[url, 0], [url, 5 * MiB], [backup, 8], [backup, 8 * MiB], [backup, 6 * MiB], [backup, 7 * MiB]]);
  assert.equal(switched, 1);
  source.close();
});

test('a seek abandons a pending fallback body and keeps the original playback route', { timeout: 5000 }, async t => {
  const { Input } = network(), backup = url + '?server';
  const fallbackStarted = Promise.withResolvers<void>();
  let switched = false, cancelled = false;
  const calls: [string, number][] = [];
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
    const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options?.headers).get('Range')!)![1]);
    calls.push([String(entry), start]);
    if (entry === url && start === 10 * MiB) throw TypeError('Cross-origin redirect denied');
    const body = entry === url ? new Uint8Array(8) : new ReadableStream<Uint8Array>({
      pull() { fallbackStarted.resolve(); },
      cancel() { cancelled = true; },
    });
    return new Response(body, { status: 206, headers: {
      'Content-Range': 'bytes ' + start + '-' + (start + 7) + '/' + length, ETag: '"cut"',
    } });
  }, { url: backup, selected: () => { switched = true; } }, rangeHeaders);
  assert.ok(source);
  const decoder = source.createLoader(class {}), sample = new Uint8Array(8);
  assert.equal(await decoder.read(sample), 8);
  await decoder.seek(BigInt(10 * MiB));
  const pending = decoder.read(sample);
  await fallbackStarted.promise;
  await decoder.seek(BigInt(20 * MiB));
  assert.ok(await pending < 0);
  assert.equal(await decoder.read(sample), 8);
  assert.equal(switched, false);
  assert.equal(cancelled, true);
  assert.deepEqual(calls, [[url, 0], [url, 10 * MiB], [backup, 10 * MiB], [url, 20 * MiB]]);
  source.close();
});

test('a late HTTP response from a superseded seek cannot interrupt its replacement', async t => {
  const { Input } = network();
  const pending = Promise.withResolvers<Response>(), requested = Promise.withResolvers<void>();
  const errors: string[] = [];
  const source = await openDirectMatroska(url, Input, t.signal, async (_, init) => {
    const range = new Headers(init?.headers).get('Range');
    if (range?.startsWith('bytes=0-')) { requested.resolve(); return pending.promise; }
    return new Response(new Uint8Array(4), { status: 206, headers: {
      'Content-Range': 'bytes 10485760-10485763/' + length,
    } });
  });
  assert.ok(source);
  const decoder = source.createLoader(class {}, error => errors.push(error.message));
  const sample = new Uint8Array(4), previous = decoder.read(sample);
  await requested.promise;
  await decoder.seek(BigInt(10 * MiB));
  pending.resolve(new Response(null, { status: 401 }));
  assert.equal(await previous, -(1 << 20) + 4);
  assert.equal(await decoder.read(sample), 4);
  assert.deepEqual(errors, []);
  source.close();
});

test('authorization failures and changed fallback bytes cannot silently reroute a movie', async t => {
  const backup = url + '?server';
  for (const problem of [401, 403, 408, 429, 503, 'size', 'etag', 'layout', 'range', 'length', 'missing']) {
    const { Input } = network();
    let switched = false;
    const calls: string[] = [];
    const source = await openDirectMatroska(url, Input, t.signal, async (entry, options) => {
      const start = Number(/^bytes=(\d+)-/u.exec(new Headers(options?.headers).get('Range')!)![1]);
      calls.push(String(entry));
      if (start && entry === url) {
        if (typeof problem === 'number') return new Response(null, { status: problem });
        throw TypeError('Cross-origin redirect denied');
      }
      const fail = entry === backup;
      const size = fail && problem === 'size' ? length + 1 : length;
      const headers = new Headers({
        'Content-Range': 'bytes ' + (fail && problem === 'range' ? start + 1 : start) + '-' + (start + 7) + '/' + size,
        'Content-Length': fail && problem === 'length' ? '7' : '8',
        ETag: fail && problem === 'etag' ? '"other"' : '"cut"',
      });
      if (fail && problem === 'layout') headers.set('X-Stream-Window-Layout', 'sparse');
      if (fail && problem === 'missing') headers.delete('Content-Range');
      return new Response(new Uint8Array(8), { status: 206, headers });
    }, { url: backup, selected: () => { switched = true; } }, rangeHeaders);
    assert.ok(source);
    const errors: string[] = [];
    const decoder = source.createLoader(class {}, error => errors.push(error.message)), sample = new Uint8Array(8);
    assert.equal(await decoder.read(sample), 8);
    await decoder.seek(BigInt(10 * MiB));
    assert.ok(await decoder.read(sample) < 0);
    assert.equal(switched, false);
    assert.deepEqual(errors, typeof problem === 'number' ? ['media-http-' + problem] : []);
    assert.deepEqual(calls, typeof problem === 'number' ? [url, url] : [url, url, backup]);
    source.close();
  }
});

test('a capped window and an interrupted transfer resume at the next byte and invalidate stale cues', async t => {
  const { Input } = network();
  const starts: number[] = [];
  const source = await openDirectMatroska(url, Input, t.signal, async (_, options) => {
    const range = new Headers(options?.headers).get('Range')!;
    const start = Number(/^bytes=(\d+)-/u.exec(range)![1]);
    starts.push(start);
    // The second response ends early. A later request changes representation.
    return new Response(new Uint8Array(8).fill(start), { status: 206, headers: {
      'Content-Range': 'Bytes ' + start + '-' + (start === 8 ? 23 : start + 7) + '/' + length,
      ETag: start === 24 ? '"b"' : '"a"',
    } });
  });
  assert.ok(source?.previewRange);
  const decoder = source.createLoader(class {}), output = new Uint8Array(8);
  for (const byte of [0, 8, 16]) {
    assert.equal(await decoder.read(output), 8);
    assert.deepEqual(output, new Uint8Array(8).fill(byte));
  }
  assert.ok(await decoder.read(output) < 0);
  assert.deepEqual(output, new Uint8Array(8).fill(16), 'never stitch a replacement into a live cursor');
  await assert.rejects(source.previewRange(100, 199, t.signal), /Unavailable/);
  assert.deepEqual(starts, [0, 8, 16, 24]);
  source.close();
});

test('a direct decoder rejects transformed or inconsistently framed responses before consuming their bodies', async t => {
  const normal = { 'Content-Range': 'bytes 0-7/' + length, 'Content-Length': '8' };
  for (const [status, headers] of [
    [206, { ...normal, 'Content-Type': 'video/webm, MULTIPART/byteranges; boundary=a' }],
    [206, { ...normal, 'Content-Type': 'video/webm; codecs="vp9,opus", video/mp4' }],
    [200, { 'Content-Length': String(length), 'Content-Type': 'video/x-matroska, video/x-matroska' }],
    [206, { ...normal, 'Content-Type': 'video/x-matroska, text/html; charset=utf-8' }],
    [206, { ...normal, 'Content-Type': 'application/problem+json' }],
    [200, { 'Content-Length': String(length), 'Content-Type': 'application/xml' }],
    [206, { ...normal, 'Content-Encoding': 'gzip' }],
    [206, { ...normal, 'Content-Length': '7' }],
    [206, { ...normal, 'X-Stream-Window-Layout': 'sparse' }],
    [206, { ...normal, 'X-Stream-Stripped-Bytes': '4' }],
    [206, { ...normal, 'X-Stream-Retained-Bytes': '8' }],
    [200, { 'Content-Length': String(length), 'X-Stream-Raw-Bytes': String(length + 4) }],
    [200, { 'Content-Length': String(length), 'X-Stream-Stripped-Tracks': '3' }],
    [206, { 'Content-Length': '6000000' }],
    [200, normal],
    [200, { 'Content-Length': String(length + 1) }],
  ] as const) {
    let cancelled = false;
    const { Input } = network();
    const source = await openDirectMatroska(url, Input, t.signal, async () => new Response(new ReadableStream<Uint8Array>({
      pull() { assert.fail('Unexpected media body read'); },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 }), { status, headers }), undefined, rangeHeaders);
    assert.ok(source);
    const out = new Uint8Array(4).fill(42);
    assert.ok(await source.createLoader(class {}).read(out) < 0);
    assert.deepEqual(out, new Uint8Array(4).fill(42));
    assert.equal(cancelled, true);
    source.close();
  }
});

test('capped CORS reads with only a visible length continue without a transport retry', async t => {
  const { Input } = network(), starts: number[] = [];
  const source = await openDirectMatroska(url, Input, t.signal, async (entry, init) => {
    assert.equal(entry, url);
    const start = Number(new Headers(init?.headers).get('Range')!.slice(6).split('-')[0]);
    starts.push(start);
    return new Response(new Uint8Array(8).fill(start), { status: 206, headers: { 'Content-Length': '8' } });
  }, { url: url + '?server', selected() { assert.fail('No transport failure'); } });
  assert.ok(source?.previewRange);
  const loader = source.createLoader(class {}), output = new Uint8Array(8);
  for (const value of [0, 8, 16]) {
    assert.equal(await loader.read(output), 8);
    assert.deepEqual(output, new Uint8Array(8).fill(value));
  }
  await assert.rejects(source.previewRange(100, 199, t.signal), /Unavailable/);
  assert.deepEqual(starts, [0, 8, 16]);
  source.close();
});

test('cross-origin playback with a hidden byte range never sends an unverifiable preview', async t => {
  for (const contentRange of [null, 'bytes 0-5242879/*']) {
    const { Input } = network();
    let calls = 0, closed = false;
    const source = await openDirectMatroska(url, Input, t.signal, async () => {
      ++calls;
      const headers = new Headers();
      if (contentRange) headers.set('Content-Range', contentRange);
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new Uint8Array(16)); },
        cancel() { closed = true; },
      }), { status: 206, headers });
    });
    assert.ok(source?.previewRange);
    const decoder = source.createLoader(class {});
    assert.equal(await decoder.read(new Uint8Array(4)), 4);
    await assert.rejects(source.previewRange(100, 199, t.signal), /Unavailable/);
    assert.equal(calls, 1);
    source.close();
    assert.ok(closed);
  }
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
