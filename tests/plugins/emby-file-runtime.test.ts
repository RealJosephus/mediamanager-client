import assert from 'node:assert/strict';
import test from 'node:test';
import { connectEmby } from '../../packages/plugins/source-emby/catalog.mjs';
import { fileRuntime } from '../../packages/plugins/source-emby/file-runtime.mjs';

const grant = { url: 'https://server.invalid/prefix/Items/12/Download', headers: { 'X-Emby-Token': 'test-token' } };
function box(name: string, payload: Buffer) {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(payload.length + 8);
  header.write(name, 4);
  return Buffer.concat([header, payload]);
}
function movie(wide = false, fragmented = false) {
  const header = Buffer.alloc(wide ? 112 : 100);
  header[0] = Number(wide);
  header.writeUInt32BE(10000, wide ? 20 : 12);
  if (!fragmented) header.writeUInt32BE(6601250, wide ? 28 : 16);
  const fragments = Buffer.alloc(12);
  fragments[0] = 1;
  fragments.writeUInt32BE(6601250, 8);
  return box('moov', Buffer.concat([box('mvhd', header),
    ...(fragmented ? [box('mvex', box('mehd', fragments))] : [])]));
}
function range(bytes: Buffer, init?: RequestInit, etag = '"first"') {
  const requested = /^bytes=(\d+)-(\d+)$/.exec(new Headers(init?.headers).get('Range') ?? '');
  assert.ok(requested);
  const start = Number(requested[1]), end = Math.min(Number(requested[2]), bytes.length - 1);
  assert.ok(start <= end && end - start < 16384);
  return new Response(new Uint8Array(bytes.subarray(start, end + 1)), { status: 206, headers: {
    ETag: etag, 'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
    'Content-Length': String(end - start + 1),
  } });
}

test('movie headers can follow large data boxes and must belong to one file generation', async () => {
  for (const [wide, fragmented] of [[true, false], [false, true], [false, false]] as const) {
    const bytes = Buffer.concat([box('mdat', Buffer.alloc(1024 * 1024)), movie(wide, fragmented)]);
    let reads = 0;
    const duration = await fileRuntime(async (url, init) => {
      assert.equal(String(url), grant.url);
      assert.equal(init?.redirect, 'error');
      const headers = new Headers(init?.headers);
      assert.equal(headers.get('X-Emby-Token'), 'test-token');
      assert.equal(headers.get('If-Range'), ++reads === 1 ? null : '"first"');
      return range(bytes, init);
    }, grant);
    assert.equal(duration, 660.125);
    assert.equal(reads, 2);
    reads = 0;
    await assert.rejects(fileRuntime(async (_, init) => range(bytes, init, ++reads === 1 ? '"first"' : '"changed"'), grant), /response/);
  }
});

test('WebM and Matroska segment clocks honor float widths, default scale and reordered elements', async () => {
  for (const name of ['matroska', 'webm']) {
    const wide = name === 'matroska';
    const clock = Buffer.alloc(wide ? 8 : 4);
    if (wide) clock.writeDoubleBE(330062.5);
    else clock.writeFloatBE(660125);
    const info = Buffer.concat([Buffer.from([0x44, 0x89, 0x80 + clock.length]), clock,
      wide ? Buffer.from('2ad7b1831e8480', 'hex') : Buffer.alloc(0)]);
    const bytes = Buffer.concat([
      Buffer.from('1a45dfa3', 'hex'), Buffer.from([0x83 + name.length, 0x42, 0x82, 0x80 + name.length]), Buffer.from(name),
      Buffer.from('1853806701ffffffffffffff1549a966', 'hex'), Buffer.from([0x80 + info.length]), info,
    ]);
    assert.equal(await fileRuntime(async (_, init) => range(bytes, init), grant), 660.125);
  }
});

test('refuse transformed, oversized, short and unordered probe responses without reading a full object', async () => {
  const bytes = movie();
  for (const fields of [{ 'Content-Range': 'bytes 1-107/109' }, { 'Content-Encoding': 'gzip' },
    { 'Content-Type': 'application/problem+json' }, { 'Content-Type': 'application/xhtml+xml' },
    { 'Content-Type': 'Application/Storage.Error+JSON' }, { 'Content-Type': 'text/json' },
    { 'Content-Length': '107' }, { 'X-Stream-Stripped-Tracks': '2' }, { 'X-Stream-Stripped-Bytes': '4' }]) {
    await assert.rejects(fileRuntime(async (_, init) => {
      const response = range(bytes, init);
      for (const [key, value] of Object.entries(fields)) response.headers.set(key, value);
      return response;
    }, grant), /response/, Object.keys(fields).join(', '));
  }
  for (const count of [bytes.length - 1, bytes.length + 1]) {
    await assert.rejects(fileRuntime(async () => new Response(new Uint8Array(count), { status: 206, headers: {
      'Content-Range': 'bytes 0-' + (bytes.length - 1) + '/' + bytes.length,
    } }), grant), /response/);
  }
  let cancelled = false;
  await assert.rejects(fileRuntime(async () => new Response(new ReadableStream({
    cancel() { cancelled = true; },
  })), grant), /response/);
  assert.ok(cancelled);
});

test('file inspection is limited to the authorized active edition and fails closed on revocation', async () => {
  const source = { Id: 'edition', Size: 0, Protocol: 'File', Container: 'mp4', ItemId: '12' };
  const metadata = { Id: '12', Name: 'Part', Type: 'Movie', CanDownload: true, IsRecording: false, IsEncrypted: false,
    MediaSources: [source, { ...source, Id: 'selected' }] };
  const downloads: string[] = [];
  let revoked = false;
  const connect = (allowed: boolean) => connectEmby({
    address: 'https://server.invalid/prefix/emby/', deviceId: 'test', username: 'viewer', password: '', version: '1.0',
    loginSnapshot: { AccessToken: 'test-token', User: { Id: 'viewer', Policy: { EnableContentDownloading: allowed } } },
    async transport(input, init) {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/Users/viewer/Items/12')) return Response.json(metadata);
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({ MediaSources: metadata.MediaSources });
      if (!url.pathname.endsWith('/Items/12/Download')) return new Response(null, { status: 404 });
      assert.equal(new Headers(init?.headers).get('x-emby-token'), 'test-token');
      downloads.push(url.searchParams.get('mediaSourceId')!);
      return revoked ? new Response(null, { status: 403 }) : range(movie(), init);
    },
  });
  const denied = await connect(false), allowed = await connect(true);
  assert.equal((await denied.details('12', 'selected')).duration, 0);
  for (const [key, value] of [['CanDownload', false], ['IsRecording', true], ['IsEncrypted', true]] as const) {
    const original = metadata[key];
    metadata[key] = value;
    const restricted = await allowed.details('12', 'selected');
    assert.equal(restricted.duration, 0);
    assert.ok(restricted.versions.every(row => !row.downloadable));
    if (key === 'IsEncrypted') assert.equal(restricted.protectedContent, true);
    metadata[key] = original;
  }
  assert.deepEqual(downloads, []);
  const detail = await allowed.details('12', 'selected');
  assert.equal(detail.duration, 660.125);
  assert.deepEqual(detail.versions.map(row => row.duration), [0, 660.125]);
  assert.deepEqual(downloads, ['selected']);
  revoked = true;
  await assert.rejects(allowed.details('12', 'selected'), /forbidden/);
});
