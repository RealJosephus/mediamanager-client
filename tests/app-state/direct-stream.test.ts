import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import test from 'node:test';
import { confirmHls, parseDirectStreamUrl, resolveDirectStream } from '../../apps/web/src/direct-stream.ts';

test('parseDirectStreamUrl accepts HTTP(S) media and adaptive stream URLs and rejects unsafe schemes', () => {
  assert.equal(parseDirectStreamUrl(''), null);
  assert.equal(parseDirectStreamUrl('   '), null);
  assert.equal(parseDirectStreamUrl('not-a-url'), null);
  assert.equal(parseDirectStreamUrl('file:///C:/Movies/film.mkv'), null);
  assert.equal(parseDirectStreamUrl('javascript:alert(1)'), null);
  assert.equal(parseDirectStreamUrl('data:video/mp4;base64,AAAA'), null);
  for (const address of ['https://user:pass@example.org/live', 'https://user@example.org/live',
    'http://example.org:0/movie.mp4', 'https://example.org/movie#time', 'https:host/live',
    'https://example.org/\nmovie.mp4', 'http://example.org\\video']) assert.equal(parseDirectStreamUrl(address), null);
  assert.equal(parseDirectStreamUrl('https://example.org/live%2Em3u8')?.isHls, true);

  const hls = parseDirectStreamUrl(' https://cdn.example.com/live/master.m3u8?token=abc ', type => type === 'video/mp4');
  assert.deepEqual(hls, {
    url: 'https://cdn.example.com/live/master.m3u8?token=abc',
    title: 'master.m3u8',
    extension: 'm3u8',
    isHls: true,
    contentType: undefined,
  });

  const mp4 = parseDirectStreamUrl('http://192.168.1.10:8096/media/My%20Film.mp4', type => type === 'video/mp4');
  assert.deepEqual(mp4, {
    url: 'http://192.168.1.10:8096/media/My%20Film.mp4',
    title: 'My Film.mp4',
    extension: 'mp4',
    isHls: false,
    contentType: 'video/mp4',
  });

  const bareHost = parseDirectStreamUrl('https://streams.example.org/');
  assert.deepEqual(bareHost, {
    url: 'https://streams.example.org/',
    title: 'streams.example.org',
    extension: undefined,
    isHls: false,
    contentType: undefined,
  });
});

test('identifies signed streams by MIME type or bounded prefix without forwarding page credentials', async t => {
  const url = 'https://example.org/play?token=test';
  const stream = parseDirectStreamUrl(url)!;
  for (const [type, body, format] of [
    ['video/webm', '', 'webm'], ['application/dash+xml', '', 'mpd'], ['video/x-matroska', '', 'mkv'],
    ['text/plain', '\ufeff#EXTM3U\n#EXT-X-VERSION:3\n', 'm3u8'], ['text/xml', '<?xml version="1.0"?>\n<MPD type="static">', 'mpd'],
    ['application/octet-stream', 'fLaC', 'flac'], ['text/html', '<html>Sign in</html>', undefined],
  ] as const) {
    let cancelled = false;
    const resolved = await resolveDirectStream(stream, t.signal, async (input, init) => {
      assert.equal(input, url);
      assert.equal(init?.credentials, 'omit');
      assert.equal(init?.referrerPolicy, 'no-referrer');
      assert.equal(new Headers(init?.headers).get('Range'), 'bytes=0-4095');
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(body.slice(0, 3)));
          controller.enqueue(new TextEncoder().encode(body.slice(3).padEnd(8192)));
        },
        cancel() { cancelled = true; },
      }), { headers: { 'Content-Type': type + '; charset=utf-8' } });
    }, mime => mime === 'video/webm');
    assert.equal(cancelled, true);
    assert.equal(resolved?.extension, format);
    if (resolved) {
      assert.equal(resolved.url, url);
      assert.equal(resolved.isHls, format === 'm3u8');
      assert.equal(resolved.contentType, format === 'webm' ? 'video/webm' : undefined);
    }
  }
  assert.equal(await resolveDirectStream(stream, t.signal, async () => new Response(null,
    { status: 206, headers: { 'Content-Range': 'bytes 10-19/20', 'Content-Type': 'video/mp4' } })), undefined);
  const known = parseDirectStreamUrl('https://example.org/movie.mkv')!;
  assert.equal(await resolveDirectStream(known, t.signal, async () => { throw Error('Unexpected request'); }), known);
  await assert.rejects(resolveDirectStream(stream, AbortSignal.abort()), { name: 'AbortError' });
});

test('direct stream probes release failed responses and report only the HTTP status', async t => {
  const stream = parseDirectStreamUrl('https://example.org/play?token=test')!;
  for (const status of [403, 503]) {
    let cancelled = false;
    await assert.rejects(resolveDirectStream(stream, t.signal, async () =>
      new Response(new ReadableStream({ cancel() { cancelled = true; } }),
        { status, statusText: 'Private error', headers: { 'Content-Type': 'video/mp4' } })),
      { message: 'media-http-' + status });
    assert.ok(cancelled);
  }
});

test('direct probes disconnect an origin that ignores Range as soon as the format is known', { timeout: 8000 }, async t => {
  const closed = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const server = createServer((request, response) => {
    assert.equal(request.headers.range, 'bytes=0-4095');
    const playlist = request.url === '/playlist';
    const end = closed[playlist ? 0 : 1]!;
    response.once('close', () => end.resolve());
    response.writeHead(200, { 'Content-Type': playlist ? 'application/octet-stream' : 'video/mp4' });
    response.write(playlist ? '#EXTM3U\n' : 'movie');
  });
  server.listen(0, '127.0.0.1');
  t.after(() => { server.closeAllConnections(); server.close(); });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = 'http://127.0.0.1:' + address.port;
  assert.equal(await confirmHls(base + '/playlist', t.signal), true);
  await closed[0]!.promise;
  const stream = parseDirectStreamUrl(base + '/movie')!;
  assert.equal((await resolveDirectStream(stream, t.signal))?.extension, 'mp4');
  await closed[1]!.promise;
  assert.equal(t.signal.aborted, false);
});

test('caller cancellation and the probe deadline stop a partial prefix despite stalled body cleanup', { timeout: 5000 }, async t => {
  const stream = parseDirectStreamUrl('https://media.example/play')!;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const ownerCancelled of [true, false]) {
    const owner = new AbortController();
    const waiting = Promise.withResolvers<void>();
    let cancelled = 0;
    const body = new ReadableStream<Uint8Array<ArrayBuffer>>({
      start(controller) { controller.enqueue(new TextEncoder().encode('#EX')); },
      pull() { waiting.resolve(); },
      cancel() { cancelled++; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 });
    const stalled = async () => new Response(body);
    const pending = ownerCancelled ? confirmHls(stream.url, owner.signal, stalled)
      : resolveDirectStream(stream, owner.signal, stalled);
    await waiting.promise;
    if (ownerCancelled) owner.abort();
    else t.mock.timers.tick(15000);
    await assert.rejects(pending, { name: ownerCancelled ? 'AbortError' : 'TimeoutError' });
    assert.equal(cancelled, 1);
    assert.equal(body.locked, false);
  }
});

test('an aborted direct probe rejects before late headers and discards the eventual body', { timeout: 5000 }, async () => {
  const headers = Promise.withResolvers<Response>();
  const owner = new AbortController();
  let discarded = false;
  const pending = confirmHls('https://media.example/play', owner.signal, () => headers.promise);
  owner.abort(Error('new selection'));
  await assert.rejects(pending, /new selection/);
  headers.resolve(new Response(new ReadableStream({ cancel() { discarded = true; } })));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(discarded, true);
});
