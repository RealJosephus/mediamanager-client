import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { startGroupSession, type GroupStream } from '../../apps/tv/group-session.ts';
import { videoTrackRequest } from '../../apps/tv/video-context.ts';
import { openDecoderChoice } from '../../apps/tv/subtitle-choice.ts';
import { updateReceiverQueue } from '../../packages/app-state/src/playback-receiver.ts';
import { GroupPlayback } from '../../packages/app-state/src/sync-player.ts';
import type { SyncAction } from '../../packages/plugin-sdk/src/index.ts';
import type { LibraryMovie } from '../../packages/app-state/src/library.ts';

type Hub = Parameters<typeof startGroupSession>[0];
const movie: LibraryMovie = {
  id: 'm', type: 'movie', title: 'The lake', slotId: 'private', position: 0, duration: 450, versionId: 'part-a',
  chapters: [{ start: 5, title: 'Arrival' }], overview: '', canReadDanmakuSidecar: true,
  timelinePreview: { kind: 'images', aspectRatio: 1.6, frames: [{ time: 5, url: 'https://media.test/frame.jpg' }] },
  segments: [{ start: 5, end: 9, kind: 'intro' }],
  versions: [{ id: 'part-a', name: 'Festival cut', duration: 450, position: 0, chapters: [], tracks: [
    { kind: 'audio', index: 1, language: 'eng' }, { kind: 'audio', index: 2, language: 'spa' },
    { kind: 'subtitle', index: 3, title: 'World premiere' }, { kind: 'subtitle', index: 4, title: 'Translation' },
  ] }],
};
const tracks = async () => ({ audio: 2, subtitle: 3 });
const levels = { volume: 70, muted: true }, state = { time: 37, paused: false, ended: false, duration: 450, levels };
const pair = { primary: 3, secondary: 4, primaryDelay: 10, secondaryDelay: -50,
  layout: { mode: 'bar' as const, lock: 'primary' as const, primaryMargin: 8, secondaryMargin: -3 } };
const delays = { audio: 0, subtitle: pair.primaryDelay, secondary: pair.secondaryDelay, secondaryIndex: pair.secondary,
  confirmedPrimary: pair.primary, layout: pair.layout };

function setup(options: { stop?: Promise<void>; prepare?: Promise<void>; pair?: Promise<void>; buffering?: Promise<void>;
  movie?: LibraryMovie; edition?: string } = {}) {
  const sent: SyncAction[] = [], failures: string[] = [], calls: Parameters<Hub['prepare']>[] = [];
  const events: Parameters<Hub['update']>[] = [], views: (GroupStream | undefined)[] = [], fonts: string[] = [];
  const group = new GroupPlayback({ queueId: 'occurrence', itemId: movie.id }, 18, 1, () => 550,
    async action => { sent.push(action); await options.buffering; },
    () => failures.push('ended'), () => failures.push('failed'));
  const grant = new AbortController();
  const hub: Hub = {
    async prepare(...args) {
      calls.push(args);
      const quality = args[4]?.qualityId ?? 'original';
      if (calls.length > 1) await options.prepare;
      return { id: 'stream-' + calls.length, mediaSourceId: options.edition ?? movie.versionId, slotId: movie.slotId,
        accessSignal: calls.length === 1 ? grant.signal : new AbortController().signal,
        url: 'https://media.test/video', hasAudio: true, isHls: quality !== 'original', playMethod: quality === 'original' ? 'DirectPlay' : 'Transcode',
        audioIndex: args[4]?.audioStreamIndex ?? 1, audioIndices: [1, 2], audioTracks: [{ index: 1 }, { index: 2 }],
        subtitleIndices: [3, 4], externalSubtitles: [], selectedQualityId: quality,
        qualities: [{ id: 'original', label: 'Original', original: true }, { id: 'mid', label: '720p', original: false }] };
    },
    async update(...args) { events.push(args); if (args[1] === 'stop') await options.stop; },
    async refreshStream() { throw Error('Unexpected refresh'); },
    async subtitleFonts(id) { fonts.push(id); return []; },
    async subtitlePair() { await options.pair; return pair; },
    async readDanmakuSidecar(slot, reference) { return slot + '/' + reference; },
  };
  const close = startGroupSession(hub, options.movie ?? movie, group, view => views.push(view), {
    uiLocale: 'en-US', audioLanguage: 'es', subtitleLanguage: 'off', subtitleMode: 'Default', preferAudio: true,
  });
  return { close, group, calls, events, failures, sent, views, grant, fonts,
    current: () => { const view = views.at(-1); assert.ok(view); return view; } };
}

test('a remote TV Play can disable a saved subtitle pair for one occurrence without changing the next one', async () => {
  const title: LibraryMovie = { ...movie, versions: [{ ...movie.versions[0]!, tracks: [
    { kind: 'audio', index: 1, language: 'eng' }, { kind: 'audio', index: 2, language: 'spa' },
    { kind: 'subtitle', index: 3, language: 'spa' }, { kind: 'subtitle', index: 4, language: 'eng' },
  ] }] };
  const preference = { uiLocale: 'en-US', audioLanguage: 'en', subtitleLanguage: 'es',
    subtitleMode: 'Smart' as const, preferAudio: true, preferSubtitles: true };
  let serial = 0;
  const queue = updateReceiverQueue({ type: 'play', itemId: movie.id, versionId: movie.versionId, position: 0,
    audio: 2, subtitle: -1, queue: { itemIds: [movie.id, movie.id], index: 0 } }, undefined, () => String(++serial))!;
  const stream = { id: 'network', mediaSourceId: movie.versionId, subtitleIndices: [3, 4] };
  const hub = { async subtitlePair() { return pair; } };
  const explicit = videoTrackRequest(title, preference, queue.entries[0]);
  assert.deepEqual(explicit, { audioStreamIndex: 2, subtitleStreamIndex: -1, subtitleExplicit: true });
  const first = await openDecoderChoice(hub, stream, explicit);
  assert.equal(first.restoreSubtitle, -1);
  assert.equal(first.delays, undefined);
  assert.deepEqual(videoTrackRequest(title, preference, { audio: 2 }),
    { audioStreamIndex: 2, subtitleStreamIndex: -1, subtitleExplicit: false });
  const next = updateReceiverQueue({ type: 'next' }, queue)!;
  const automatic = videoTrackRequest(title, preference, next.entries[next.index]);
  assert.deepEqual(automatic, { audioStreamIndex: 1, subtitleStreamIndex: 3, subtitleExplicit: false });
  const second = await openDecoderChoice(hub, stream, automatic);
  assert.equal(second.restoreSubtitle, pair.primary);
  assert.equal(second.delays?.secondaryIndex, pair.secondary);
});

test('a TV room buffers before changing quality, waits for Stopped and restores the negotiated audio and subtitle pair', async () => {
  const stop = Promise.withResolvers<void>(), buffering = Promise.withResolvers<void>();
  const run = setup({ stop: stop.promise, buffering: buffering.promise });
  await flush();
  const one = run.current();
  assert.equal(run.calls[0]![1], 18);
  assert.equal(run.calls[0]![4]!.audioStreamIndex, 2);
  assert.equal(run.calls[0]![4]!.supportsExternalAudio, true);
  assert.deepEqual(one.delays, delays);
  assert.equal(one.restoreSubtitle, pair.primary);
  assert.equal(one.timelinePreview, movie.timelinePreview);
  assert.equal(await one.comments?.readSidecar?.(new AbortController().signal), 'private/m');
  await one.subtitleFonts();
  one.observe(state, tracks);
  await one.switchStream!({ qualityId: 'unknown' }, delays);
  const pending = one.switchStream!({ qualityId: 'mid' }, delays);
  await one.switchStream!({ audioIndex: 1 }, delays);
  one.observe({ ...state, time: 400, ended: true }, tracks);
  await flush();
  assert.deepEqual(run.sent, [{ type: 'buffering', playing: true, position: 37, queueId: 'occurrence', serverTimeMs: 550 }]);
  assert.equal(run.views.at(-1), undefined);
  assert.deepEqual(run.events.at(-1), ['stream-1', 'stop', 37, false, await tracks(), false, 450, levels]);
  stop.resolve();
  await flush();
  assert.equal(run.calls.length, 1);
  buffering.resolve();
  await pending;
  const two = run.current();
  assert.equal(two.position, 37);
  assert.deepEqual(two.levels, levels);
  assert.equal(run.calls[1]![4]?.preferSeparateSubtitles, true);
  await two.subtitleFonts();
  assert.deepEqual(run.fonts, ['stream-1', 'stream-2']);
  two.observe({ ...state, paused: true }, tracks);
  await two.switchStream!({ audioIndex: 1 }, delays, levels);
  assert.deepEqual(run.calls.slice(1).map(call => {
    const request = call[4]!;
    return [call[0], call[1], request.slotId, request.qualityId, request.mediaSourceId, request.audioStreamIndex, request.subtitleStreamIndex];
  }), [2, 1].map(audio => ['m', 37, 'private', 'mid', 'part-a', audio, 3]));
  assert.equal(run.sent.at(-1)?.type, 'buffering');
  const three = run.current();
  three.observe({ ...state, time: 449, ended: true }, async () => ({ audio: 1, subtitle: -1 }));
  run.close();
  run.close();
  await flush();
  assert.deepEqual(run.events.map(event => event[1]), ['start', 'stop', 'start', 'stop', 'start', 'stop']);
  assert.deepEqual(run.events.at(-1), ['stream-3', 'stop', 450, false, { audio: 1, subtitle: -1 }, true, 450, levels]);
  assert.deepEqual(run.failures, []);
});

test('a paused room reports a short settled seek once and never buffers a replacement at a synthetic timestamp', async () => {
  const run = setup();
  await flush();
  const first = run.current();
  const paused = { ...state, paused: true };
  first.observe(paused, tracks);
  first.observe({ ...paused, time: 37.25 }, tracks);
  first.observe({ ...paused, time: 37.25 }, tracks);
  first.observe({ ...paused, time: 88, buffering: true, duration: 0 }, tracks);
  first.observe({ ...paused, time: 0, timeAvailable: false, duration: 0 }, tracks);
  await first.switchStream!({ qualityId: 'mid' }, delays);
  assert.deepEqual(run.events.map(([, event, time, , , , duration]) => [event, time, duration]),
    [['start', 37, 450], ['progress', 37.25, 450], ['stop', 37.25, 450]]);
  assert.deepEqual(run.sent, [{ type: 'buffering', playing: false, position: 37.25, queueId: 'occurrence', serverTimeMs: 550 }]);
  assert.equal(run.calls[1]![1], 37.25);
  run.close();
});

test('a room reopening on a different cut restores its own subtitle pair and releases the previous rendition', async () => {
  const offer = { edition: movie.versionId };
  const run = setup(offer);
  await flush();
  const first = run.current();
  const rendition = { id: 'variant:4', deliveryKind: 'rendition' as const, original: false, height: 480, label: '480p' };
  first.observe({ ...state, rendition }, async () => ({ audio: 2, subtitle: -1 }));
  offer.edition = 'part-b';
  await first.switchStream!({ audioIndex: 1 }, { audio: 60, subtitle: 100, secondaryIndex: -1 });
  const next = run.current();
  assert.equal(next.restoreAudio, undefined);
  assert.equal(next.restoreRendition, undefined);
  assert.equal(next.restoreSubtitle, pair.primary);
  assert.deepEqual(next.delays, { ...delays, audio: 60 });
  assert.equal(next.timelinePreview, undefined);
  run.close();
});

test('leaving a TV room retires both pending subtitle restoration and delayed replacement sessions exactly once', async () => {
  const pair = Promise.withResolvers<void>();
  const initial = setup({ pair: pair.promise });
  await flush();
  initial.close();
  pair.resolve();
  await flush();
  assert.deepEqual(initial.views, []);
  assert.deepEqual(initial.events.map(event => event.slice(0, 3)), [['stream-1', 'stop', 18]]);
  const prepare = Promise.withResolvers<void>();
  const run = setup({ prepare: prepare.promise });
  await flush();
  const one = run.current();
  one.observe(state, tracks);
  const pending = one.switchStream!({ qualityId: 'mid' }, delays);
  await flush();
  assert.equal(run.calls.length, 2);
  run.group.close();
  run.close();
  prepare.resolve();
  await pending;
  assert.deepEqual(run.events.map(event => event.slice(0, 3)),
    [['stream-1', 'start', 37], ['stream-1', 'stop', 37], ['stream-2', 'stop', 37]]);
  assert.equal(run.views.at(-1), undefined);
  assert.deepEqual(run.failures, []);
});

test('a TV room cannot reuse previews from another cut or continue switching after authorization is revoked', async () => {
  const stop = Promise.withResolvers<void>();
  const run = setup({ edition: 'other', stop: stop.promise });
  await flush();
  const view = run.current();
  assert.equal(view.edition, undefined);
  assert.equal(view.chapters, undefined);
  assert.equal(view.timelinePreview, undefined);
  assert.equal(view.segments, undefined);
  assert.equal(view.restoreAudio, undefined);
  view.observe(state, tracks);
  const pending = view.switchStream!({ qualityId: 'mid' }, delays);
  run.grant.abort();
  stop.resolve();
  await pending;
  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.failures, ['failed']);
  run.close();
  const hidden = setup({ movie: { ...movie, spoilerHidden: true, protectedContent: true } });
  await flush();
  assert.equal(hidden.current().switchStream, undefined);
  assert.equal(hidden.current().hideChapters, true);
  assert.equal(hidden.current().timelinePreview, undefined);
  assert.equal(hidden.current().chapters, undefined);
  hidden.close();
});

test('a late TV room replacement cannot inherit new authorization after its requesting account was revoked', async () => {
  const pending = Promise.withResolvers<void>();
  const run = setup({ prepare: pending.promise });
  await flush();
  const first = run.current();
  first.observe(state, tracks);
  const changing = first.switchStream!({ qualityId: 'mid' }, delays);
  await flush();
  assert.equal(run.calls.length, 2);
  run.grant.abort();
  pending.resolve();
  await changing;
  run.close();
  await flush();
  assert.deepEqual(run.failures, ['failed']);
  assert.equal(run.views.at(-1), undefined);
  assert.deepEqual(run.events.map(event => event.slice(0, 3)),
    [['stream-1', 'start', 37], ['stream-1', 'stop', 37], ['stream-2', 'stop', 37]]);
});

test('a room reaching the current end of a growing file never promotes it to a completed movie', async () => {
  const run = setup({ movie: { ...movie, growingRecording: true } });
  await flush();
  const view = run.current();
  assert.equal(view.switchStream, undefined);
  assert.equal(view.saveSubtitlePair, undefined);
  assert.equal(run.calls[0]?.[4]?.growingRecording, true);
  assert.equal(run.calls[0]?.[4]?.watchItem, undefined);
  view.observe({ ...state, ended: true }, tracks);
  run.close();
  await flush();
  assert.deepEqual(run.events.at(-1), ['stream-1', 'stop', 37, false, await tracks(), false, undefined, levels]);
});
