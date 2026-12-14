import assert from 'node:assert/strict';
import test from 'node:test';
import { PlaybackRecovery } from '../../packages/app-state/src/playback-recovery.ts';
import { confirmHls } from '../../apps/web/src/direct-stream.ts';

const original = { isHls: false, recovery: { alternatives: ['a', 'b', 'c'] } };
const terminal = { isHls: true, recovery: { alternatives: [] } };
const alive = () => false;
const id = async (value?: string) => value;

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
