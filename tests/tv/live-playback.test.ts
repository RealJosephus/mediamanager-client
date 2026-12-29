import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { tuneTelevision, type TelevisionPlayback } from '../../apps/tv/live-playback.ts';
import { opensGuide } from '../../packages/app-state/src/video.ts';

type Hub = Parameters<typeof tuneTelevision>[0];
const replay = { id: 'episode', title: 'Studio replay', duration: 60, position: 11, overview: '', canPlay: true, inProgress: false };
const state = { time: 23, duration: 60, paused: true, ended: false };
const tracks = async () => ({ audio: 2, subtitle: -1 });
const delays = { audio: 20, subtitle: -30 }, levels = { rate: 1.25, volume: 74, muted: true };
const edition = 'Cut-B';
const quality = { id: 'low', label: 'Low', original: false, bitrate: 300000, deliveryKind: 'transcode' as const };

function setup(item: typeof replay & { hasVideoDetails?: boolean } = replay, live = false,
  details: Hub['details'] = async () => { throw Error('A standalone recording cannot use the catalog'); }) {
  const calls: Parameters<Hub['prepare']>[] = [];
  const reports: Parameters<Hub['update']>[] = [];
  const views: TelevisionPlayback[] = [];
  let ended = 0;
  let ready: Promise<void> | undefined, released: Promise<void> | undefined;
  const hub: Hub = {
    details,
    async prepare(...args) {
      calls.push(args);
      const id = 'stream-' + calls.length;
      await ready;
      const options = args[4], low = options?.qualityId === 'low';
      return { id, url: 'https://media.example/' + id, mediaSourceId: edition, hasAudio: true, ...(live && { isLive: true as const }),
        audioIndices: [1, 2], audioTracks: [{ index: 1 }, { index: 2 }], audioIndex: options?.audioStreamIndex ?? 1,
        serverAudioSelection: true, subtitleIndices: [3], externalSubtitles: [],
        playMethod: low ? 'Transcode' : 'DirectPlay', isHls: low,
        qualities: [{ id: 'original', label: 'Original', original: true }, quality],
        selectedQualityId: low ? 'low' : 'original', recovery: { alternatives: [] } };
    },
    async update(...args) { reports.push(args); if (args[1] === 'stop') await released; },
    async prepareLiveChannel() { throw Error('A recording does not own a tuner'); },
    async refreshStream() { throw Error('Unscheduled refresh'); },
  };
  const close = tuneTelevision(hub, 'slot', item, view => views.push(view), () => ended++);
  function network() {
    const view = views.at(-1);
    assert.ok(view?.kind === 'playing');
    return view.network;
  }
  return { calls, reports, views, network, close, ended: () => ended,
    holdRelease(promise: Promise<void>) { released = promise; },
    holdPrepare(promise: Promise<void>) { ready = promise; } };
}

test('a tuned channel describes its input through the bound session', async () => {
  const views: TelevisionPlayback[] = [];
  const hub: Hub = {
    async details() { throw Error('Unexpected video'); },
    async prepare() { throw Error('Unexpected recording'); },
    async refreshStream() { throw Error('Unexpected refresh'); },
    async update() {},
    async prepareLiveChannel() {
      return { id: 'bound-session', url: 'https://media.example/stream.m3u8', mediaSourceId: 'tuner',
        hasAudio: true, isLive: true, audioIndices: [], audioTracks: [], subtitleIndices: [], externalSubtitles: [],
        playMethod: 'Transcode', isHls: true, qualities: [], selectedQualityId: 'auto' };
    },
    async liveMedia(id) { assert.equal(id, 'bound-session'); return { videoCodec: 'hevc', tracks: [] }; },
  };
  const close = tuneTelevision(hub, 'slot', { id: 'station', name: 'Studio' }, view => views.push(view), () => {});
  await setImmediate();
  const view = views.at(-1);
  assert.ok(view?.kind === 'playing');
  assert.equal((await view.network.liveMedia!(view.network.stream.id))?.videoCodec, 'hevc');
  await close();
});

test('a recording that finished in the guide opens the current episode edition and its private resume point', async () => {
  assert.equal(opensGuide({ kind: 'recording', hasVideoDetails: true }), false);
  assert.equal(opensGuide({ kind: 'recording' }), true);
  const row = { ...replay, hasVideoDetails: true, inProgress: true, position: 0 };
  const detail = { id: row.id, slotId: 'slot', title: 'Archived', overview: '', type: 'episode' as const,
    versionId: edition, seasonId: 'season', seriesId: 'show', duration: 60, position: 17, chapters: [],
    versions: [{ id: edition, position: 17, duration: 60, name: 'Selected', chapters: [] }] };
  const run = setup(row, false, async (id, selected, slot) => {
    assert.deepEqual([id, selected, slot], [row.id, undefined, 'slot']);
    return detail;
  });
  await setImmediate();
  assert.equal(run.network().position, 17);
  const options = run.calls[0]![4]!;
  assert.equal(options.mediaSourceId, edition);
  assert.equal(options.watchItem?.seasonId, 'season');
  assert.equal(options.growingRecording, undefined);
  run.close();
  for (const mismatch of [{ slotId: 'other' }, { id: 'moved' }, { missing: true }, { versions: [] }]) {
    const invalid = setup(row, false, async () => ({ ...detail, ...mismatch }));
    await setImmediate();
    assert.equal(invalid.views.at(-1)?.kind, 'failed');
    assert.equal(invalid.calls.length, 0);
    invalid.close();
  }
  const pending = Promise.withResolvers<typeof detail>();
  const cancelled = setup(row, false, () => pending.promise);
  cancelled.close();
  pending.resolve(detail);
  await setImmediate();
  assert.equal(cancelled.calls.length, 0);
});

test('a growing recording negotiates again after a failure and never reports its live window as completed', async () => {
  const run = setup({ ...replay, inProgress: true }, true);
  await setImmediate();
  const first = run.network();
  assert.equal(first.position, 0);
  assert.equal(first.switchStream, undefined);
  assert.equal(run.calls[0]![4]?.growingRecording, true);
  first.observe(state, tracks);
  first.failed?.('media-decoder', delays, levels);
  await setImmediate();
  const failure = run.views.at(-1);
  assert.ok(failure?.kind === 'failed');
  failure.retry();
  await setImmediate();
  assert.equal(run.calls[1]![1], 0);
  assert.equal(run.calls[1]![4]?.mediaSourceId, undefined);
  assert.equal(run.calls[1]![4]?.growingRecording, true);
  const second = run.network();
  second.observe(state, tracks);
  second.observe({ ...state, ended: true }, tracks);
  await setImmediate();
  run.close();
  assert.equal(run.ended(), 1);
  assert.deepEqual(run.reports.filter(report => report[1] === 'stop').map(report => [report[0], report[2], report[5]]),
    [['stream-1', 23, false], ['stream-2', 23, false]]);
});

test('television recording switches audio and quality in order and reports a completed episode once', async () => {
  const run = setup();
  await setImmediate();
  const first = run.network();
  assert.equal(first.position, 11);
  assert.equal(run.calls[0]![4]!.mediaSourceId, undefined);
  const rendition = { id: 'variant:4', deliveryKind: 'rendition' as const, original: false, height: 480, label: '480p' };
  first.observe({ ...state, rendition }, tracks);
  const release = Promise.withResolvers<void>();
  run.holdRelease(release.promise);
  const pending = first.switchStream!({ qualityId: 'low' }, delays, levels);
  await first.switchStream!({ audioIndex: 1 }, delays, levels);
  await setImmediate();
  assert.equal(run.calls.length, 1);
  assert.equal(run.reports.at(-1)?.[1], 'stop');
  release.resolve();
  await pending;
  const second = run.network();
  assert.equal(second.paused, true);
  assert.equal(second.position, state.time);
  assert.deepEqual(second.delays, delays);
  assert.deepEqual(second.levels, levels);
  assert.equal(second.restoreSubtitle, -1);
  assert.equal(second.restoreAudio, 2);
  assert.equal(second.restoreRendition, undefined);
  first.failed?.('media-open');
  first.observe({ ...state, ended: true }, tracks);
  second.observe({ ...state, rendition }, tracks);
  await second.switchStream!({ audioIndex: 1 }, delays, levels);
  const third = run.network();
  assert.equal(third.stream.audioIndex, 1);
  assert.equal(third.restoreRendition, rendition);
  assert.deepEqual(run.calls.slice(1).map(([id, seconds, , , options]) => [id, seconds, options?.slotId, options?.qualityId,
    options?.mediaSourceId, options?.audioStreamIndex, options?.subtitleStreamIndex]),
  [2, 1].map(audio => ['episode', 23, 'slot', quality.id, edition, audio, -1]));
  third.observe({ ...state, time: 58 }, async () => ({ audio: 1, subtitle: -1 }));
  third.observe({ ...state, time: 59, ended: true }, async () => ({ audio: 1, subtitle: -1 }));
  await setImmediate();
  run.close();
  assert.equal(run.ended(), 1);
  assert.deepEqual(run.reports.map(([id, event]) => [id, event]), [1, 2, 3].flatMap(n => [
    ['stream-' + n, 'start'], ['stream-' + n, 'stop'],
  ]));
  assert.deepEqual(run.reports.at(-1), ['stream-3', 'stop', 60, true, { audio: 1, subtitle: -1 }, true]);
});

test('recording recovery reuses local sessions, retires failed sessions, and discards late replacement streams', async () => {
  const run = setup();
  await setImmediate();
  const initial = run.network();
  initial.observe(state, tracks);
  initial.failed?.('media-decoder', delays, levels);
  await setImmediate();
  const local = run.network();
  assert.equal(local.localRecovery, 'software');
  assert.equal(local.stream, initial.stream);
  assert.equal(run.reports.length, 1);
  local.observe(state, tracks);
  const pending = Promise.withResolvers<void>();
  run.holdPrepare(pending.promise);
  local.failed?.('media-decoder', delays, levels);
  await setImmediate();
  assert.equal(run.calls.length, 2);
  assert.equal(run.calls[1]![4]?.mediaSourceId, edition);
  assert.deepEqual(run.reports.at(-1), ['stream-1', 'stop', 23, true, await tracks(), false]);
  run.close();
  pending.resolve();
  await setImmediate();
  assert.deepEqual(run.reports.at(-1), ['stream-2', 'stop', 23, true]);
  assert.deepEqual(run.reports.map(row => row[1]), ['start', 'stop', 'stop']);
  assert.equal(run.views.filter(view => view.kind === 'playing').length, 2);
});

test('a growing recording cannot switch streams automatically, but a manual retry keeps its position and edition', async () => {
  const run = setup({ ...replay, inProgress: true });
  await setImmediate();
  const first = run.network();
  assert.equal(first.switchStream, undefined);
  first.observe(state, tracks);
  first.failed?.('media-decoder', delays, levels);
  await setImmediate();
  const failure = run.views.at(-1);
  assert.ok(failure?.kind === 'failed');
  assert.equal(failure.transcode, undefined);
  assert.equal(run.calls.length, 1);
  failure.retry();
  failure.retry();
  await setImmediate();
  assert.equal(run.calls.length, 2);
  assert.equal(run.network().position, state.time);
  assert.equal(run.calls[1]![4]?.mediaSourceId, edition);
  assert.equal(run.network().restoreAudio, 2);
  run.close();
});
