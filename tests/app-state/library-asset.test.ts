import assert from 'node:assert/strict';
import test from 'node:test';
import { InvalidLibraryAsset, readLibraryAsset, readLibraryImage, routesLibraryAsset, setLibraryAssetTransport } from '../../apps/web/src/library-asset.ts';
import { fetchBook } from '../../apps/web/src/book-reader-io.ts';

test('native metadata rejection retires a book while private transport diagnostics remain hidden', async t => {
  const url = 'https://library.invalid/book?key=private';
  let failure = 'Invalid library asset', cancelled = 0;
  setLibraryAssetTransport(async <T>(name: string) => {
    if (name === 'cancel_library_http') { cancelled++; return undefined as T; }
    throw failure;
  });
  t.after(() => setLibraryAssetTransport());
  const read = () => fetchBook(url, new AbortController().signal, { headers: { Range: 'bytes=1-2' } });
  await assert.rejects(read, InvalidLibraryAsset);
  failure += ' at ' + url;
  await assert.rejects(read, { message: 'Library asset unavailable' });
  assert.equal(cancelled, 2);
});

test('native books pull on demand, preserve validators and cancel ignored byte ranges without buffering', async t => {
  const calls: string[] = [];
  const chunks = [Uint8Array.of(10, 11), Uint8Array.of(12), new Uint8Array()];
  const url = 'https://library.invalid/book?key=private';
  assert.equal(routesLibraryAsset(url), false);
  setLibraryAssetTransport(async <T>(name: string, args: Record<string, unknown>) => {
    calls.push(name);
    if (name === 'library_asset_open') {
      assert.equal(args.url, url);
      assert.equal(args.range, 'bytes=10-12');
      assert.equal(args.image, false);
      assert.equal('headers' in args, false);
      return { status: 206, headers: [['etag', '"example"'], ['content-range', 'bytes 10-12/100']] } as T;
    }
    if (name === 'library_asset_read') return chunks.shift()!.buffer as T;
    if (name === 'cancel_library_http') return undefined as T;
    throw Error('Unexpected request');
  });
  t.after(() => setLibraryAssetTransport());
  assert.equal(routesLibraryAsset(url), true);
  assert.equal(routesLibraryAsset('blob:local'), false);
  const controller = new AbortController();
  const init = { headers: { Range: 'bytes=10-12', Cookie: 'must not cross IPC' } };
  const response = await fetchBook(url, controller.signal, init);
  assert.equal(response.status, 206);
  assert.equal(response.headers.get('etag'), '"example"');
  assert.equal(response.headers.get('content-range'), 'bytes 10-12/100');
  assert.deepEqual(calls, ['library_asset_open']);
  assert.deepEqual(new Uint8Array(await response.arrayBuffer()), Uint8Array.of(10, 11, 12));
  assert.equal(chunks.length, 0);
  const probe = await fetchBook(url, controller.signal, init);
  await probe.body!.cancel();
  assert.deepEqual(calls.slice(-2), ['library_asset_open', 'cancel_library_http']);
  const aborted = await fetchBook(url, controller.signal, init);
  controller.abort();
  await assert.rejects(aborted.arrayBuffer(), { name: 'AbortError' });
  assert.equal(calls.filter(name => name === 'cancel_library_http').length, 2);
});

test('native artwork honors byte limits, ignores active MIME types and never retries through the page', async t => {
  const src = 'https://images.invalid/image?private';
  let type = 'image/png', length = 2, fail = false, cancels = 0;
  let blocks: number[] = [];
  setLibraryAssetTransport(async <T>(name: string, args: Record<string, unknown>) => {
    if (name === 'library_asset_open') {
      assert.equal(args.image, true);
      assert.equal(args.url, src);
      if (fail) throw Error(src);
      blocks = [2, 0];
      return { status: 200, headers: [['content-type', type], ['content-length', String(length)]] } as T;
    }
    if (name === 'cancel_library_http') { cancels++; return undefined as T; }
    assert.equal(name, 'library_asset_read');
    return new ArrayBuffer(blocks.shift()!) as T;
  });
  t.after(() => setLibraryAssetTransport());
  const signal = new AbortController().signal;
  assert.equal((await readLibraryImage(src, signal)).type, 'image/png');
  type = 'text/html';
  assert.equal((await readLibraryImage(src, signal)).type, 'application/octet-stream');
  length = 70 * 1024 * 1024;
  await assert.rejects(readLibraryImage(src, signal), /Invalid library image/);
  assert.deepEqual(blocks, [2, 0]);
  assert.equal(cancels, 1);
  fail = true;
  await assert.rejects(readLibraryAsset(src, true, signal), { message: 'Library asset unavailable' });
});
