import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { tuneTelevision, type TelevisionPlayback } from '../../apps/tv/live-playback.ts';
import { protectedStream, startupFallback } from '../../apps/tv/stream-playback.ts';
import { opensGuide } from '../../packages/app-state/src/video.ts';

type Hub = Parameters<typeof tuneTelevision>[0];
const replay = { id: 'episode', title: 'Studio replay', duration: 60, position: 11, overview: '', canPlay: true, inProgress: false };
const state = { time: 23, duration: 60, paused: true, ended: false };
const tracks = async () => ({ audio: 2, subtitle: -1 });
const delays = { audio: 20, subtitle: -30 }, levels = { rate: 1.25, volume: 74, muted: true };
const edition = 'Cut-B';
const quality = { id: 'low', label: 'Low', original: false, bitrate: 300000, deliveryKind: 'transcode' as const };
const unused = {
  async readDanmakuSidecar() { throw Error('Unexpected comments'); },
  async subtitleFonts() { throw Error('Unexpected fonts'); },
  async subtitlePair() { throw Error('Unexpected subtitle preference'); },
};

function setup(item: typeof replay & { hasVideoDetails?: boolean } = replay, live = false,
  details: Hub['details'] = async () => { throw Error('A standalone recording cannot use the catalog'); },
  settings?: Parameters<typeof tuneTelevision>[5], preferences?: Parameters<typeof tuneTelevision>[6]) {
  const calls: Parameters<Hub['prepare']>[] = [];
  const reports: Parameters<Hub['update']>[] = [];
  const views: TelevisionPlayback[] = [];
  const resources: string[] = [];
  const grants: AbortController[] = [];
  let ended = 0;
  let source = edition;
  let ready: Promise<void> | undefined, released: Promise<void> | undefined;
  const hub: Hub = {
    details,
    async readDanmakuSidecar(slot, reference) { return slot + '/' + reference; },
    async subtitleFonts(id) { resources.push('fonts/' + id); return []; },
    async subtitlePair(id, value) {
      resources.push((value === undefined ? 'read/' : 'save/') + id);
      return { primary: 4, secondary: 3, primaryDelay: 100, secondaryDelay: -50,
        layout: { mode: 'bar', lock: 'primary', primaryMargin: 8, secondaryMargin: -3 } };
    },
    async prepare(...args) {
      calls.push(args);
      const id = 'stream-' + calls.length;
      const grant = new AbortController();
      grants.push(grant);
      await ready;
      const options = args[4], low = options?.qualityId === 'low';
      return { id, url: 'https://media.example/' + id, mediaSourceId: source, accessSignal: grant.signal,
        hasAudio: true, ...(live && { isLive: true as const }),
        audioIndices: [1, 2], audioTracks: [{ index: 1 }, { index: 2 }],
        audioIndex: options?.mediaSourceId === source ? options?.audioStreamIndex ?? 1 : 1,
        serverAudioSelection: true, subtitleIndices: [3, 4], externalSubtitles: [],
        playMethod: low ? 'Transcode' : 'DirectPlay', isHls: low,
        qualities: [{ id: 'original', label: 'Original', original: true }, quality],
        selectedQualityId: low ? 'low' : 'original', recovery: { alternatives: [] } };
    },
    async update(...args) { reports.push(args); if (args[1] === 'stop') await released; },
    async prepareLiveChannel() { throw Error('A recording does not own a tuner'); },
    async refreshStream() { throw Error('Unscheduled refresh'); },
  };
  const close = tuneTelevision(hub, 'slot', item, view => views.push(view), () => ended++, settings, preferences);
  function network() {
    const view = views.at(-1);
    assert.ok(view?.kind === 'playing');
    return view.network;
  }
  return { calls, reports, views, network, resources, grants, close, ended: () => ended,
    offerEdition(id: string) { source = id; },
    holdRelease(promise: Promise<void>) { released = promise; },
    holdPrepare(promise: Promise<void>) { ready = promise; } };
}

test('leaving a recording during its edition lookup cancels the read before negotiation', async () => {
  for (const background of [false, true]) {
    let owner: AbortSignal | undefined;
    const opening = setup({ ...replay, inProgress: true, hasVideoDetails: true }, true,
      async (_id, _version, _slot, _spoilers, _selection, signal) => {
        owner = signal;
        return new Promise<never>((_, reject) => signal?.addEventListener('abort', () => reject(signal.reason), { once: true }));
      });
    assert.equal(owner?.aborted, false);
    if (background) opening.close.background();
    else opening.close();
    assert.equal(owner?.aborted, true);
    await setImmediate();
    assert.deepEqual(opening.views, [{ kind: 'opening' }]);
    assert.deepEqual(opening.calls, []);
    assert.deepEqual(opening.reports, []);
    assert.equal(opening.ended(), Number(background));
  }
});

test('a tuned channel retains one bound input behind the home screen only while AVKit owns the picture', async () => {
  let tuning: AbortSignal | undefined;
  const views: TelevisionPlayback[] = [];
  const reports: Parameters<Hub['update']>[] = [];
  let ended = 0;
  const hub: Hub = {
    ...unused,
    async details() { throw Error('Unexpected video'); },
    async prepare() { throw Error('Unexpected recording'); },
    async refreshStream() { throw Error('Unexpected refresh'); },
    async update(...args) { reports.push(args); },
    async prepareLiveChannel(_slot, _channel, _supported, _decoder, signal) {
      tuning = signal;
      return { id: 'bound-session', url: 'https://media.example/stream.m3u8', mediaSourceId: 'tuner',
        hasAudio: true, isLive: true, audioIndices: [], audioTracks: [], subtitleIndices: [], externalSubtitles: [],
        playMethod: 'Transcode', isHls: true, qualities: [], selectedQualityId: 'auto' };
    },
    async liveMedia(id) { assert.equal(id, 'bound-session'); return { videoCodec: 'hevc', tracks: [] }; },
  };
  const close = tuneTelevision(hub, 'slot', { id: 'station', name: 'Studio' }, view => views.push(view), () => ended++);
  await setImmediate();
  const view = views.at(-1);
  assert.ok(view?.kind === 'playing');
  assert.equal((await view.network.liveMedia!(view.network.stream.id))?.videoCodec, 'hevc');
  view.network.observe({ ...state, paused: false }, tracks);
  view.network.pictureActive!(true);
  close.background();
  view.network.observe({ ...state, time: 52 }, tracks);
  await setImmediate();
  assert.equal(ended, 0);
  assert.equal(tuning?.aborted, false);
  assert.deepEqual(reports.map(row => row[1]), ['opening', 'start', 'progress']);
  view.network.pictureActive!(false);
  close.background();
  close.background();
  close();
  await setImmediate();
  assert.equal(ended, 1);
  assert.equal(tuning?.aborted, true);
  assert.deepEqual(reports.filter(row => row[1] === 'stop'), [['bound-session', 'stop', 52, true, await tracks(), false, undefined, undefined]]);
});

test('a recording ending in the background commits completion once without advancing the guide', async () => {
  const run = setup();
  await setImmediate();
  const network = run.network();
  network.observe(state, tracks);
  network.pictureActive!(true);
  run.close.background();
  network.pictureActive!(false);
  network.observe({ ...state, ended: true, pictureClosed: true }, tracks);
  run.close();
  await setImmediate();
  assert.equal(run.ended(), 0);
  assert.deepEqual(run.reports.map(row => row[1]), ['start', 'stop']);
  assert.deepEqual(run.reports.at(-1), ['stream-1', 'stop', 60, true, await tracks(), true, 60, undefined]);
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

test('a guide retry reauthorizes the archived version and applies its playback, language and dual subtitle settings', async () => {
  const row = { ...replay, hasVideoDetails: true, inProgress: true };
  const detail = { id: row.id, slotId: 'slot', title: 'Archived', overview: '', type: 'episode' as const,
    versionId: edition, seasonId: 'season', seriesId: 'show', duration: 60, position: 17,
    chapters: [{ start: 5, title: 'Opening' }], segments: [{ start: 20, end: 29, kind: 'commercial' as const }],
    timelinePreview: { kind: 'images' as const, aspectRatio: 1.5, frames: [{ time: 4, url: 'https://media.example/sheet.jpg' }] },
    canReadDanmakuSidecar: true, playbackSettings: { skipBackSeconds: 7, skipForwardSeconds: 42, commercialSkip: 'ask' as const },
    versions: [{ id: edition, position: 17, duration: 60, name: 'Selected', chapters: [], tracks: [
      { kind: 'audio' as const, index: 1, language: 'ja' }, { kind: 'audio' as const, index: 2, language: 'zh' },
      { kind: 'subtitle' as const, index: 3, language: 'ja', title: 'Dialog' },
      { kind: 'subtitle' as const, index: 4, language: 'zh', title: 'Translated' },
    ] }] };
  let queries = 0;
  const run = setup(row, false, async () => ++queries === 1 ? { ...detail, growingRecording: true } : detail,
    { ...detail.playbackSettings, autoplayNext: false, hidePlayedInLatest: false, resumeRewindSeconds: 5 },
    { uiLocale: 'en-US', audioLanguage: 'zh', subtitleLanguage: 'ja', subtitleMode: 'Always', preferAudio: true, preferSubtitles: true });
  await setImmediate();
  const loading = run.network();
  assert.equal(loading.position, 0);
  assert.equal(loading.growingRecording, true);
  assert.equal(run.calls[0]![4]!.growingRecording, true);
  assert.equal(run.calls[0]![4]!.watchItem, undefined);
  assert.deepEqual(run.resources, []);
  loading.observe(state, async () => ({ audio: 1, subtitle: -1 }));
  loading.failed?.('media-decoder', delays, levels);
  await setImmediate();
  const failure = run.views.at(-1);
  assert.ok(failure?.kind === 'failed');
  failure.retry();
  await setImmediate();
  const archived = run.network(), request = run.calls[1]![4]!;
  assert.equal(queries, 2);
  assert.equal(archived.growingRecording, false);
  assert.equal(archived.position, 12);
  assert.equal(archived.paused, true);
  assert.equal(request.growingRecording, undefined);
  assert.equal(request.watchItem?.seasonId, 'season');
  assert.equal(request.audioStreamIndex, 2);
  assert.equal(request.subtitleStreamIndex, 3);
  assert.equal(archived.restoreSubtitle, 4);
  assert.equal(archived.delays?.secondaryIndex, 3);
  assert.equal(archived.delays?.secondary, -50);
  assert.equal(archived.subtitleLabels?.get(4)?.title, 'Translated');
  assert.equal(archived.playbackSettings, detail.playbackSettings);
  assert.equal(archived.chapters, detail.chapters);
  assert.equal(archived.timelinePreview, detail.timelinePreview);
  assert.equal(archived.segments, detail.segments);
  assert.equal(await archived.comments?.readSidecar?.(new AbortController().signal), 'slot/episode');
  await archived.subtitleFonts!();
  await archived.saveSubtitlePair!(null);
  assert.deepEqual(run.resources, ['read/stream-2', 'fonts/stream-2', 'save/stream-2']);
  archived.observe({ ...state, levels, ended: true }, tracks);
  await setImmediate();
  assert.deepEqual(run.reports.at(-1), ['stream-2', 'stop', 60, true, await tracks(), true, 60, levels]);
  run.close();
});

test('the current EOF of a seekable growing file is not an archived completion', async () => {
  const run = setup({ ...replay, inProgress: true });
  await setImmediate();
  run.network().observe({ ...state, ended: true }, tracks);
  await setImmediate();
  assert.deepEqual(run.reports, [['stream-1', 'stop', 23, true, await tracks(), false, undefined, undefined]]);
  run.close();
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
  assert.deepEqual(run.reports.at(-1), ['stream-3', 'stop', 60, true, { audio: 1, subtitle: -1 }, true, 60, undefined]);
});

test('TV recordings report a paused seek immediately and keep the last settled timestamp through renegotiation', async () => {
  const run = setup();
  await setImmediate();
  const first = run.network();
  first.observe(state, tracks);
  first.observe({ ...state, time: 47, duration: 0, buffering: true }, tracks);
  first.observe({ ...state, time: 0, duration: 0, timeAvailable: false }, tracks);
  first.observe({ ...state, time: 47 }, tracks);
  first.observe({ ...state, time: 47 }, tracks);
  first.observe({ ...state, time: 0, timeAvailable: true }, tracks);
  first.observe({ ...state, time: 41, duration: 0, buffering: true }, tracks);
  await first.switchStream!({ qualityId: 'low' }, delays);
  assert.deepEqual(run.reports.map(([, event, time, paused, , , duration]) => [event, time, paused, duration]), [
    ['start', 23, true, 60], ['progress', 47, true, 60], ['progress', 0, true, 60], ['stop', 0, true, 60],
  ]);
  assert.equal(run.calls[1]![1], 0);
  const replacement = run.network();
  replacement.observe({ ...state, time: NaN, duration: 0, timeAvailable: false }, tracks);
  replacement.observe({ ...state, time: 10, levels }, tracks);
  replacement.observe({ ...state, time: 10, levels: { ...levels, muted: false } }, tracks);
  replacement.observe({ ...state, time: 0, duration: 0, timeAvailable: false, ended: true }, tracks);
  await setImmediate();
  assert.deepEqual(run.reports.slice(4).map(([, event, time, , , completed, , output]) => [event, time, completed, output?.muted]), [
    ['start', 0, false, undefined], ['progress', 10, false, true], ['progress', 10, false, false], ['stop', 60, true, undefined],
  ]);
  assert.equal(run.ended(), 1);
  run.close();
});

test('a replaced stand-alone recording drops stale track IDs and renditions before the next retry', async () => {
  const run = setup();
  await setImmediate();
  const first = run.network();
  const rendition = { id: 'variant:4', deliveryKind: 'rendition' as const, original: false, height: 480, label: '480p' };
  first.observe({ ...state, rendition }, async () => ({ audio: 1, subtitle: 3 }));
  run.offerEdition('Cut-C');
  await first.switchStream!({ audioIndex: 2 }, { ...delays, secondaryIndex: 4, confirmedPrimary: 3 }, levels);
  const replacement = run.network();
  assert.equal(replacement.stream.mediaSourceId, 'Cut-C');
  assert.equal(replacement.restoreAudio, undefined);
  assert.equal(replacement.restoreSubtitle, undefined);
  assert.equal(replacement.restoreRendition, undefined);
  assert.deepEqual(replacement.delays, { audio: 20, subtitle: 0 });
  assert.equal(replacement.saveSubtitlePair, undefined);
  assert.equal(replacement.levels, levels);
  replacement.observe(state, async () => { throw Error('Decoder detached'); });
  await replacement.switchStream!({ qualityId: 'low' }, replacement.delays!);
  const request = run.calls[2]![4]!;
  assert.equal(request.mediaSourceId, 'Cut-C');
  assert.equal(request.audioStreamIndex, 1);
  assert.equal(request.subtitleStreamIndex, undefined);
  assert.equal(request.preferSeparateSubtitles, undefined);
  assert.deepEqual(run.resources, []);
  run.close();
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
  assert.deepEqual(run.reports.at(-1), ['stream-1', 'stop', 23, true, await tracks(), false, 60, undefined]);
  run.close();
  pending.resolve();
  await setImmediate();
  assert.deepEqual(run.reports.at(-1), ['stream-2', 'stop', 23, true]);
  assert.deepEqual(run.reports.map(row => row[1]), ['start', 'stop', 'stop']);
  assert.equal(run.views.filter(view => view.kind === 'playing').length, 2);
});

test('losing recording access while waiting on Stopped cancels the quality switch and closes the guide player once', async () => {
  const run = setup();
  await setImmediate();
  const released = Promise.withResolvers<void>();
  const first = run.network();
  first.observe(state, tracks);
  run.holdRelease(released.promise);
  const changing = first.switchStream!({ qualityId: 'low' }, delays);
  await setImmediate();
  assert.equal(run.reports.at(-1)?.[1], 'stop');
  run.grants[0]!.abort();
  released.resolve();
  await changing;
  run.close.background();
  run.close();
  assert.equal(run.calls.length, 1);
  assert.equal(run.ended(), 1);
  assert.deepEqual(run.reports.map(row => row[1]), ['start', 'stop']);
});

test('a revoked guide grant retires late server audio results and cannot close a completed replacement', async () => {
  for (const late of [false, true]) {
    const run = setup();
    await setImmediate();
    const first = run.network();
    first.observe(state, async () => ({ audio: 1, subtitle: -1 }));
    const prepared = Promise.withResolvers<void>();
    run.holdPrepare(prepared.promise);
    const changing = first.switchStream!({ audioIndex: 2 }, delays);
    await setImmediate();
    assert.equal(run.calls.length, 2);
    if (late) run.grants[0]!.abort();
    prepared.resolve();
    await changing;
    if (!late) {
      run.grants[0]!.abort();
      assert.equal(run.ended(), 0);
      assert.equal(run.network().stream.id, 'stream-2');
      run.grants[1]!.abort();
    }
    await setImmediate();
    assert.equal(run.views.filter(view => view.kind === 'playing').length, late ? 1 : 2);
    assert.equal(run.ended(), 1);
    assert.deepEqual(run.reports.map(row => row.slice(0, 2)),
      [['stream-1', 'start'], ['stream-1', 'stop'], ['stream-2', 'stop']]);
    run.close();
  }
});

test('revocation during a recording track read never retries the same decoder under another session', async () => {
  const run = setup();
  await setImmediate();
  const read = Promise.withResolvers<Awaited<ReturnType<typeof tracks>>>();
  const first = run.network();
  first.observe(state, () => read.promise);
  first.failed!('media-decoder', delays, levels);
  run.grants[0]!.abort();
  read.resolve(await tracks());
  await setImmediate();
  assert.equal(run.ended(), 1);
  assert.equal(run.views.filter(view => view.kind === 'playing').length, 1);
  assert.deepEqual(run.reports.map(row => row[1]), ['start', 'stop']);
  run.close();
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

test('an archive with no decoded duration reports the last clock at EOF', async () => {
  const run = setup();
  await setImmediate();
  run.network().observe({ ...state, ended: true, duration: 0 }, tracks);
  await setImmediate();
  run.close();
  assert.deepEqual(run.reports, [['stream-1', 'stop', state.time, true, await tracks(), true, undefined, undefined]]);
});

test('the protected flag on an authorized edition also blocks decoder retries and server changes', async () => {
  const row = { ...replay, hasVideoDetails: true };
  const run = setup(row, false, async () => ({
    id: row.id, slotId: 'slot', title: row.title, overview: '', type: 'movie', versionId: edition, protectedContent: true,
    duration: 60, position: 11, chapters: [], versions: [{ id: edition, name: row.title, duration: 60, position: 11, chapters: [] }],
  }));
  await setImmediate();
  const network = run.network();
  assert.equal(network.switchStream, undefined);
  assert.equal(network.stream.protectedContent, true);
  const renewed = { ...network.stream, url: 'https://media.example/renewed', protectedContent: false };
  assert.equal(protectedStream(renewed, network.stream.protectedContent).protectedContent, true);
  assert.equal(run.calls[0]?.[4]?.supportsExternalAudio, false);
  network.observe(state, tracks);
  network.failed!('media-decoder', delays, levels);
  await setImmediate();
  const failure = run.views.at(-1);
  assert.ok(failure?.kind === 'failed');
  assert.equal(failure.transcode, undefined);
  assert.equal(run.calls.length, 1);
  assert.deepEqual(run.reports.at(-1), ['stream-1', 'stop', state.time, true, await tracks(), false, 60, undefined]);
  run.close();
});

test('a TV startup route fallback must not replay HTTP failures or bypass the owner of the input', async () => {
  const run = setup();
  await setImmediate();
  const grant = new AbortController();
  const stream = { ...run.network().stream, fallbackUrl: 'https://media.example/original', accessSignal: grant.signal };
  assert.equal(startupFallback(stream, 'media-open', false), stream.fallbackUrl);
  assert.equal(startupFallback(stream, Error('Native: media-format'), false), stream.fallbackUrl);
  for (const status of [401, 403, 404, 408, 429, 500, 503]) {
    assert.equal(startupFallback(stream, Error('Native: media-http-' + status), false), undefined);
    assert.equal(startupFallback(stream, Object.assign(Error('media-open'), { status }), false), undefined);
  }
  for (const reason of ['expired', 'configuration-changed', 'forbidden', 'media-decoder', 'media-video-output'])
    assert.equal(startupFallback(stream, reason, false), undefined);
  assert.equal(startupFallback(stream, 'media-open', true), undefined);
  assert.equal(startupFallback(stream, 'media-open', false, true), undefined);
  assert.equal(startupFallback({ ...stream, isLive: true }, 'media-open', false), undefined);
  assert.equal(startupFallback(protectedStream(stream, true), 'media-open', false), undefined);
  grant.abort();
  assert.equal(startupFallback(stream, 'media-open', false), undefined);
  run.close();
});
