import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { createRequire, registerHooks } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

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
  const bytes: Uint8Array<ArrayBuffer> = await writer.close();

  // Match Metro's tvOS resolution for the shared EPUB/CBZ range loader.
  const hook = registerHooks({ resolve(name, context, next) {
    return name === '@zip.js/zip.js/external' ? { url: pathToFileURL(bundle).href, shortCircuit: true } : next(name, context);
  } });
  t.after(() => hook.deregister());
  const { openBookZip } = await import('../../../apps/web/src/book-reader-io.ts');
  const book = { id: 'book', title: 'Book', url: 'https://reader.invalid/book', format: 'epub', durationKnown: true } as const;
  const requests: string[] = [];
  let mode: 'range' | 'ignored' | 'missing-header' = 'range';
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const header = new Headers(init.headers).get('Range') ?? '';
    requests.push(header);
    const match = /^bytes=(\d+)-(\d+)$/.exec(header);
    assert.ok(match, 'Every request must have a bounded byte range');
    const start = Number(match[1]), end = Number(match[2]);
    assert.ok(start >= 0 && end < bytes.length && end - start + 1 < bytes.length);
    const headers = new Headers();
    if (mode === 'range') headers.set('Content-Range', `bytes ${start}-${end}/${bytes.length}`);
    return new Response(bytes.slice(start, end + 1), { status: mode === 'ignored' ? 200 : 206, headers });
  });
  const signal = new AbortController().signal;
  const archive = await openBookZip(book, signal);
  try {
    const entry = archive.entries.get('chapter.xhtml')!;
    assert.equal(entry.compressionMethod, 8);
    assert.equal(new TextDecoder().decode(await entry.getData(new zip.Uint8ArrayWriter(), { signal, checkSignature: true })), text);
  } finally { await archive.close(); }
  for (const invalid of ['ignored', 'missing-header'] as const) {
    mode = invalid;
    requests.length = 0;
    await assert.rejects(openBookZip(book, signal), /range/);
    assert.deepEqual(requests, ['bytes=0-0']);
  }
});
