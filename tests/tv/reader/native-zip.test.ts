import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { readerSources } from '../../../apps/tv/reader/reader-sources.ts';

test('Apple TV reuses both CBZ originals across layout changes and never waits on an abandoned page', async () => {
  const reads: number[] = [], discarded: number[] = [];
  const slow = Promise.withResolvers<number>();
  const files = readerSources(async index => {
    reads.push(index);
    if (index === 2) return slow.promise;
    if (index === 3 && !reads.slice(0, -1).includes(index)) throw Error('offline');
    return index;
  }, index => discarded.push(index));
  files.retain([0], 1);
  assert.equal(await files.read(0), 0);
  const next = files.read(1);
  files.retain([0, 1], 2);
  assert.equal(await files.read(0), 0);
  assert.equal(files.read(1), next);
  assert.equal(await next, 1);
  const abandoned = files.read(2);
  files.retain([0], 1);
  assert.equal(await files.read(0), 0);
  assert.deepEqual(reads, [0, 1, 2]);
  slow.resolve(2);
  await abandoned;
  files.retain([3]);
  await assert.rejects(files.read(3), /offline/);
  assert.equal(await files.read(3), 3);
  await files.close();
  assert.deepEqual(discarded.sort(), [0, 1, 2, 3]);
});

test('Apple TV reflows the current chapter and turns into a pending adjacent chapter without duplicate reads', async () => {
  const reads: number[] = [];
  const next = Promise.withResolvers<string>();
  const chapters = readerSources(async index => {
    reads.push(index);
    if (index === 2 && reads.filter(value => value === index).length === 1) throw Error('offline');
    return index === 1 ? next.promise : 'chapter ' + index;
  });
  assert.equal(await chapters.read(0), 'chapter 0');
  chapters.retain([0], 1);
  const preload = chapters.prefetch(1);
  assert.equal(await chapters.read(0), 'chapter 0');
  const turn = chapters.read(1);
  next.resolve('chapter 1');
  await preload;
  assert.equal(await turn, 'chapter 1');
  chapters.retain([1], 2);
  await chapters.prefetch(2);
  assert.equal(await chapters.read(2), 'chapter 2');
  assert.deepEqual(reads, [0, 1, 2, 2]);
  await chapters.close();
});

test('Apple TV ZIP bundle decodes a ranged DEFLATE entry without browser codecs and rejects non-range responses', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'tv-book-zip-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const require = createRequire(import.meta.url);
  const bundle = require('../../../apps/tv/reader/zip-hermes.cjs')(directory);
  const original = { CompressionStream, DecompressionStream };
  t.after(() => Object.assign(globalThis, original));
  Object.assign(globalThis, { CompressionStream: undefined, DecompressionStream: undefined });
  const zip = require(bundle);
  const writer = new zip.ZipWriter(new zip.Uint8ArrayWriter(), { useWebWorkers: false });
  const text = 'A numbered paragraph on the reading page. '.repeat(40);
  await writer.add('chapter.xhtml', new zip.Uint8ArrayReader(new TextEncoder().encode(text)));
  await writer.add('padding', new zip.Uint8ArrayReader(new Uint8Array(100_000)), { level: 0 });
  await writer.add('last.xhtml', new zip.Uint8ArrayReader(new TextEncoder().encode(text)));
  const bytes: Uint8Array<ArrayBuffer> = await writer.close();

  // Match Metro's tvOS resolution for the shared EPUB/CBZ range loader.
  const hook = registerHooks({ resolve(name, context, next) {
    return next(name === '@zip.js/zip.js/external' ? pathToFileURL(bundle).href : name, context);
  } });
  t.after(() => hook.deregister());
  const { openBookZip } = await import('../../../apps/web/src/book-reader-io.ts');
  const book = { id: 'book', title: 'Book', url: 'https://reader.invalid/book', format: 'epub', durationKnown: true } as const;
  const requests: string[] = [];
  const invalidRanges = ['ignored', 'missing-header', 'wrong-end', 'wrong-size', 'wrong-length'] as const;
  let mode: 'range' | typeof invalidRanges[number] = 'range';
  let version: string | undefined, modified: string | undefined, total = bytes.length;
  let lastBody: ReadableStream | null;
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const header = new Headers(init.headers).get('Range') ?? '';
    requests.push(header);
    const match = /^bytes=(\d+)-(\d+)$/.exec(header);
    assert.ok(match, 'Every request must have a bounded byte range');
    const start = Number(match[1]), end = Number(match[2]);
    assert.ok(start >= 0 && end < bytes.length && end - start + 1 < bytes.length);
    const headers = new Headers();
    if (version) headers.set('ETag', version);
    if (modified) headers.set('Last-Modified', modified);
    if (mode !== 'missing-header') {
      headers.set('Content-Range', `bytes ${start}-${mode === 'wrong-end' ? end + 1 : end}/${mode === 'wrong-size' ? end : total}`);
    }
    if (mode === 'wrong-length') headers.set('Content-Length', String(end - start + 2));
    const response = new Response(bytes.slice(start, end + 1), { status: mode === 'ignored' ? 200 : 206, headers });
    lastBody = response.body;
    return response;
  });
  const signal = new AbortController().signal;
  for (let open = 0; open < 2; open++) {
    requests.length = 0;
    const archive = await openBookZip(book, signal);
    try {
      const read = async (name: string) => {
        const entry = archive.entries.get(name)!;
        assert.equal(entry.compressionMethod, 8);
        assert.equal(new TextDecoder().decode(await entry.getData(new zip.Uint8ArrayWriter(), { signal, checkSignature: true })), text);
      };
      await read('last.xhtml');
      assert.deepEqual(requests, ['bytes=0-0', `bytes=${bytes.length - 65557}-${bytes.length - 1}`]);
      await read('chapter.xhtml');
      assert.ok(requests.length > 2);
      const before = requests.length;
      await read('last.xhtml');
      assert.equal(requests.length, before);
    } finally { await archive.close(); }
  }
  for (const change of ['etag', 'disappearance', 'timestamp', 'size']) {
    version = change === 'timestamp' || change === 'size' ? undefined : '"first"';
    modified = change === 'timestamp' ? 'Mon, 01 Jan 2024 12:00:00 GMT' : undefined;
    const archive = await openBookZip(book, signal);
    try {
      if (change === 'etag') version = '"second"';
      if (change === 'disappearance') version = undefined;
      if (change === 'timestamp') modified = 'Tue, 02 Jan 2024 12:00:00 GMT';
      if (change === 'size') total++;
      const read = async (name: string) => archive.entries.get(name)!.getData(new zip.Uint8ArrayWriter(), { signal, checkSignature: true });
      await assert.rejects(read('chapter.xhtml'), /changed during range read/);
      assert.equal((await lastBody!.getReader().read()).done, true);
      const before = requests.length;
      await assert.rejects(read('last.xhtml'), /changed during range read/);
      assert.equal(requests.length, before, 'The old archive cannot read cached chapters or request further bytes');
      assert.equal(signal.aborted, false);
    } finally { await archive.close(); total = bytes.length; }
    const reopened = await openBookZip(book, signal);
    try {
      const data = await reopened.entries.get('last.xhtml')!.getData(new zip.Uint8ArrayWriter(), { signal, checkSignature: true });
      assert.ok(data instanceof Uint8Array);
      assert.equal(new TextDecoder().decode(data), text);
    } finally { await reopened.close(); }
  }
  for (const invalid of invalidRanges) {
    mode = invalid;
    requests.length = 0;
    await assert.rejects(openBookZip(book, signal), /range/);
    assert.deepEqual(requests, ['bytes=0-0']);
  }
});

test('a stalled cross-origin book length probe times out without cancelling the reader', async t => {
  const { bookHttpReader } = await import('../../../apps/web/src/book-reader-io.ts');
  const owner = new AbortController();
  const started = Promise.withResolvers<AbortSignal>();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const reader = bookHttpReader({
    id: 'book', title: 'Book', url: 'https://reader.invalid/book', format: 'cbz', durationKnown: true,
    async fetchRange(_url, signal, init) {
      if (new Headers(init?.headers).get('Range') === 'bytes=0-') {
        started.resolve(signal);
        return new Promise<Response>(() => {});
      }
      const firstByte = new Response(new Uint8Array(1), { status: 206, headers: { 'Content-Length': '1' } });
      return Object.defineProperty(firstByte, 'type', { value: 'cors' });
    },
  }, owner.signal);
  const failed = assert.rejects(async () => reader.init?.(), { name: 'AbortError' });
  const probe = await started.promise;
  t.mock.timers.tick(15000);
  await failed;
  assert.equal(probe.aborted, true);
  assert.equal(owner.signal.aborted, false);
});
