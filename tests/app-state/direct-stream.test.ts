import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDirectStreamUrl, resolveDirectStream } from '../../apps/web/src/direct-stream.ts';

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
