import assert from 'node:assert/strict';
import test from 'node:test';
import { companionAudioFiles, openCompanionAudio, seekMedia } from '../../packages/libmedia-custom/src/companion-audio.ts';

test('engine seek codes do not acknowledge failed, cancelled or stale audio and video jumps', async () => {
  for (const result of [-1n, -22, -2147483648n]) {
    await assert.rejects(seekMedia({ async seek(time) { assert.equal(time, 2600n); return result; } }, 2600n), /media-decoder/);
  }
  for (const result of [0n, 2500n, 2600]) await seekMedia({ async seek() { return result; } }, 2600n);
  const controller = new AbortController();
  const pending = Promise.withResolvers<bigint>();
  const seek = seekMedia({ seek: () => pending.promise }, 100n, controller.signal);
  controller.abort();
  pending.resolve(100n);
  await assert.rejects(seek, { name: 'AbortError' });
  let started = false;
  await assert.rejects(seekMedia({ async seek() { started = true; } }, 0n, controller.signal), { name: 'AbortError' });
  assert.equal(started, false);
});

const file = { directoryKey: 'film-a', pathKey: 'film-a/audio.mka', input: '/audio/2' };
const stream = (index: number, id: number, mediaType: string) => ({ index, id, mediaType, metadata: { language: 'eng' },
  codecparProxy: { codecId: 7, sampleRate: 48000, chLayout: { nbChannels: 2 } } });

test('coalesces associated audio paths and fingerprints within one physical directory', () => {
  const other = { ...file, pathKey: 'film-a/commentary.flac', input: '/audio/5' };
  assert.deepEqual(companionAudioFiles('film-a', [file, { ...file, input: '/audio/3', fingerprint: 'same' },
    { ...file, pathKey: 'film-a/alias.mka', fingerprint: 'same' }, other, { ...file, directoryKey: 'film-b' }]), [file, other]);
  assert.deepEqual(companionAudioFiles('', [file]), []);
});

test('enumerates all audio streams, selects the requested first stream and serializes subsequent changes', async () => {
  const played: number[] = [], changed: number[] = [];
  let selected = -1, closed = 0;
  const session = await openCompanionAudio(file, {
    async load(input) { assert.equal(input, file.input); },
    getStreams: () => [stream(0, 3, 'Video'), stream(1, 4, 'Audio'), stream(2, 8, 'Audio')],
    getSelectedAudioStreamId: () => selected,
    async play(options) { assert.equal(options.video, false); played.push(options.audioStreamId); selected = options.audioStreamId; },
    async selectAudio(id) { changed.push(id); selected = id; },
    async destroy() { closed++; },
  });
  assert.deepEqual(session.tracks.map(track => [track.index, track.id]), [[1, 4], [2, 8]]);
  await assert.rejects(session.select(3), RangeError);
  await Promise.all([session.select(8), session.select(4), session.select(4)]);
  assert.deepEqual(played, [8]);
  assert.deepEqual(changed, [4]);
  await Promise.all([session.destroy(), session.destroy()]);
  await assert.rejects(session.select(4), /closed/);
  assert.equal(closed, 1);
});

test('releases failed and empty inputs without starting a decoder', async () => {
  for (const readable of [true, false]) {
    let closed = false;
    await assert.rejects(openCompanionAudio(file, {
      async load() { if (!readable) throw new Error('Read failed'); },
      getStreams: () => [stream(0, 2, 'Subtitle')], getSelectedAudioStreamId: () => -1,
      async play() { assert.fail(); }, async selectAudio() { assert.fail(); },
      async destroy() { closed = true; },
    }), readable ? /no audio tracks/ : /Read failed/);
    assert.ok(closed);
  }
});
