import assert from 'node:assert/strict';
import test from 'node:test';
import { nativeStartupFallback, PlaybackRecovery, serverFallbackUrl } from '../../packages/app-state/src/playback-recovery.ts';
import { confirmHls } from '../../apps/web/src/direct-stream.ts';

const original = { isHls: false, recovery: { alternatives: ['a', 'b', 'c'] } };
const terminal = { isHls: true, recovery: { alternatives: [] } };
const alive = () => false;
const id = async (value?: string) => value;

test('only an authorized VOD media-open or media-format failure can try the same session through its server', () => {
  const grant = new AbortController();
  const stream = { ...original, url: 'https://proxy.invalid/file', fallbackUrl: 'https://origin.invalid/file',
    accessSignal: grant.signal, expiresAtMs: Date.now() + 60_000 };
  for (const reason of ['media-open', Error('native: media-format')]) {
    assert.equal(nativeStartupFallback(stream, reason, false), stream.fallbackUrl);
    assert.equal(nativeStartupFallback(stream, reason, true), undefined);
    assert.equal(nativeStartupFallback(stream, reason, false, true), undefined);
    for (const invalid of [{ fallbackUrl: undefined }, { fallbackUrl: stream.url }, { protectedContent: true },
      { isLive: true }, { separateVideo: [] }, { expiresAtMs: Date.now() }, { expiresAtMs: NaN }]) {
      assert.equal(nativeStartupFallback({ ...stream, ...invalid }, reason, false), undefined);
    }
  }
  for (const reason of ['media-decoder', 'media-video-output', 'media-audio-output', 'media-decoder-load', 'media-memory',
    'expired', 'configuration-changed', 'forbidden', 'unauthorized', 'playback-limit', 'cancelled', 'native-playback-unavailable',
    'request', 'unsupported', Error('unrecognized network failure'), Error('media-open', { cause: 'media-decoder-load' })]) {
    assert.equal(nativeStartupFallback(stream, reason, false), undefined);
  }
  for (const status of [401, 403, 404, 408, 429, 500, 503]) {
    assert.equal(nativeStartupFallback(stream, 'media-http-' + status, false), undefined);
    assert.equal(nativeStartupFallback(stream, Object.assign(Error('media-open'), { status }), false), undefined);
  }
  const recovery = new PlaybackRecovery();
  assert.deepEqual(recovery.next(stream, 'media-decoder', true), { kind: 'local', mode: 'software' });
  assert.deepEqual(recovery.next(stream, 'media-audio-output', true), { kind: 'local', mode: 'stereo' });
  assert.deepEqual(recovery.next(stream, 'media-http-503', true), { kind: 'source' });
  assert.equal(recovery.next(stream, 'media-http-503', true), undefined);
  grant.abort();
  assert.equal(serverFallbackUrl(stream, false), undefined);
  assert.equal(nativeStartupFallback(stream, 'media-open', false), undefined);
});

test('a transient audio error can only refresh the same opt-in transcode once per stable interval', () => {
  const music = { ...original, playMethod: 'Transcode' as const, mediaSourceId: 'live-edition',
    selectedQualityId: 'quiet', qualities: [{ id: 'quiet', label: 'Quiet', original: false }] };
  const refresh = { mediaSourceId: 'live-edition', qualityId: 'quiet' };
  for (const reason of [{ status: 408 }, { status: 500 }, 'media-http-502', Error('native: media-http-503')]) {
    const recovery = new PlaybackRecovery();
    for (const invalid of [{ recovery: undefined }, { isLive: true }, { protectedContent: true },
      { playMethod: 'DirectPlay' as const }, { mediaSourceId: '' }, { qualities: [] }]) {
      assert.equal(recovery.nextMusic({ ...music, ...invalid }, reason), undefined);
    }
    for (const terminal of ['media-decoder', 'media-http-401', Error('media-http-403'), { status: 429 },
      { status: 404 }, { status: 500.5 }, 'playback-limit', undefined]) {
      assert.equal(recovery.nextMusic(music, terminal), undefined);
    }
    assert.deepEqual(recovery.nextMusic(music, reason), refresh);
    assert.equal(recovery.nextMusic(music, reason), undefined);
    for (let i = 0; i < 30; i++) recovery.observe(i, false, i * 1000);
    assert.equal(recovery.nextMusic(music, 'media-http-429'), undefined);
    recovery.observe(30, false, 30000);
    assert.deepEqual(recovery.nextMusic(music, reason), refresh);
  }
});

test('only opt-in VOD playback errors may spend a recovery attempt', () => {
  const recovery = new PlaybackRecovery();
  for (const stream of [{ isHls: false }, { ...original, protectedContent: true }, { ...original, isLive: true }]) {
    assert.equal(recovery.next(stream, 'media-decoder', true), undefined);
  }
  for (const value of ['unauthorized', 'forbidden', 'playback-limit', 'configuration-changed', 'tuner-busy', 'cancelled',
    'media-http-401', 'media-http-403', 'media-http-404', 'media-http-429', 'https://private.invalid/?key=secret']) {
    assert.equal(recovery.next(original, new Error(value), true), undefined);
  }
  assert.equal(recovery.next(original, Object.assign(Error('request'), { status: 429 }), true), undefined);
  assert.deepEqual(recovery.next(original, new Error('native: media-decoder'), true), { kind: 'local', mode: 'software' });
  assert.deepEqual(recovery.next(original, 'media-video-output', true), { kind: 'source' });
  assert.deepEqual(recovery.next(original, 'media-audio-output', true), { kind: 'local', mode: 'stereo' });
  assert.deepEqual(recovery.next(original, 'media-format', true), { kind: 'local', mode: 'hls' });
  assert.deepEqual(new PlaybackRecovery().next(terminal, 'media-format', false), { kind: 'source' });
  assert.deepEqual(new PlaybackRecovery().next(original, 'media-audio-output', false), { kind: 'source' });
});

test('retry budget stays bounded even if the plugin repeats or changes its plan', async () => {
  const recovery = new PlaybackRecovery();
  const stream = { isHls: false, recovery: { alternatives: ['https://signed.invalid/url', 'a', 'a'] } };
  for (const [plan, expected] of [[stream, undefined], [stream, 'a'], [original, 'b'], [original, 'c']] as const) {
    assert.deepEqual(recovery.next(plan, 'media-open', false), { kind: 'source' });
    assert.equal(await recovery.prepare(plan, id, alive), expected);
  }
  assert.equal(recovery.next({ isHls: false, recovery: { alternatives: ['d'] } }, 'media-open', false), undefined);
  for (const reason of ['media-http-503', 'media-http-408', 'request', 'expired']) {
    const temporary = new PlaybackRecovery();
    assert.deepEqual(temporary.next(original, reason, false), { kind: 'source' });
    assert.equal(temporary.next(original, reason, false), undefined);
  }
});

test('skip unsupported negotiations, never skip a refusal or reopen after cancellation', async () => {
  const recovery = new PlaybackRecovery();
  const calls: (string | undefined)[] = [];
  recovery.next(original, 'playback', true);
  await recovery.prepare(original, async stage => {
    calls.push(stage);
    if (stage !== 'b') throw Error('unsupported');
  }, alive);
  assert.deepEqual(calls, [undefined, 'a', 'b']);
  await assert.rejects(recovery.prepare(original, async stage => { calls.push(stage); throw Error('forbidden'); }, alive), /forbidden/);
  assert.equal(calls.length, 4);
  let stopped = false;
  await assert.rejects(recovery.prepare(original, async stage => {
    calls.push(stage);
    stopped = true;
    throw Error('unsupported');
  }, () => stopped), /unsupported/);
  await assert.rejects(recovery.prepare(original, async stage => { calls.push(stage); }, () => stopped), /cancelled/);
  assert.equal(calls.length, 5);
});

test('only sustained playback resets retries, and a fresh prepare retains the working route', async () => {
  const recovery = new PlaybackRecovery();
  recovery.next(original, 'playback', true);
  recovery.next(original, 'playback', true);
  assert.equal(await recovery.prepare(original, id, alive), 'a');
  for (let i = 0; i < 80; i++) recovery.observe(5, i < 40, i * 1000);
  recovery.observe(3600, false, 200000);
  assert.equal(recovery.next(terminal, 'playback', true), undefined);
  for (let i = 0; i <= 30; i++) recovery.observe(3600 + i, false, 300000 + i * 1000);
  assert.deepEqual(recovery.next(terminal, 'playback', true), { kind: 'source' });
  assert.equal(await recovery.prepare(terminal, id, alive), 'a');
  assert.equal(recovery.next(terminal, 'playback', true), undefined);
});

test('HTTP refusals never select another decoder or transport even when a plugin reports unsupported', async () => {
  for (const status of [401, 403, 408, 429, 500, 503]) {
    const recovery = new PlaybackRecovery();
    const failure = Object.assign(Error('media-decoder'), { status });
    const transient = status === 408 || status >= 500;
    assert.deepEqual(recovery.next(original, failure, true), transient ? { kind: 'source' } : undefined);
    assert.equal(recovery.next(original, failure, true), undefined);
    const stages: (string | undefined)[] = [];
    const refused = Object.assign(Error('unsupported'), { status });
    await assert.rejects(recovery.prepare(original, async stage => { stages.push(stage); throw refused; }, alive), error => error === refused);
    assert.deepEqual(stages, [undefined]);
    assert.equal(await recovery.prepare(original, id, alive), undefined);
  }
});

test('forward jumps, overlapping seeks and buffered time cannot refill the recovery budget', () => {
  for (const rate of [0.5, 1, 2, 4]) {
    const recovery = new PlaybackRecovery();
    assert.deepEqual(recovery.next(terminal, 'playback', true), { kind: 'source' });
    for (let i = 0; i <= 80; i++) recovery.observe(i * 10, false, i * 1000, rate);
    const first = recovery.beginSeek(), second = recovery.beginSeek();
    first();
    for (let i = 0; i <= 40; i++) recovery.observe(900 + i * rate, false, 81000 + i * 1000, rate);
    second();
    for (let i = 0; i <= 40; i++) recovery.observe(1024 + i * rate, true, 122000 + i * 1000, rate);
    for (let i = 0; i <= 29; i++) recovery.observe(2048 + i * rate, false, 163000 + i * 1000, rate);
    assert.equal(recovery.next(terminal, 'playback', true), undefined);

    const old = recovery.beginSeek();
    assert.equal(recovery.next(terminal, 'playback', true), undefined);
    const pending = recovery.beginSeek();
    old();
    for (let i = 0; i <= 30; i++) recovery.observe(i * rate, false, 200000 + i * 1000, rate);
    pending();
    assert.equal(recovery.next(terminal, 'playback', true), undefined);
    for (let i = 0; i <= 15; i++) recovery.observe(i * rate, false, 231000 + i * 1000, rate);
    recovery.observe(15 * rate, true, 247000, rate);
    for (let i = 0; i <= 15; i++) recovery.observe(4096 + i * rate, false, 250000 + i * 1000, rate);
    assert.deepEqual(recovery.next(terminal, 'playback', true), { kind: 'source' });
  }
});

test('HLS recovery inspects only the prefix and propagates concrete HTTP denials', async () => {
  const signal = new AbortController().signal;
  const url = 'https://media.invalid/stream';
  let cancelled = false;
  const detected = await confirmHls(url, signal, async (input, init) => {
    assert.equal(input, url);
    assert.equal(new Headers(init?.headers).get('Range'), 'bytes=0-4095');
    assert.equal(init?.credentials, 'omit');
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode('#EXTM3U\n#EXT-X-VERSION:3\n')); },
      cancel() { cancelled = true; },
    }));
  });
  assert.ok(detected && cancelled);
  assert.equal(await confirmHls(url, signal, async () => new Response(new Uint8Array(8192))), false);
  await assert.rejects(confirmHls(url, signal, async () => new Response(null, { status: 403 })), /media-http-403/);
});
