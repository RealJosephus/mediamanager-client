import assert from 'node:assert/strict';
import test from 'node:test';
import { confirmedAudio, deviceTrack, receiverTrackOptions, restoreLibraryAudio, sourceTracks, switchReceiverTrack, trackReports } from '../../apps/tv/source-tracks.ts';
import { nativeCompanionAudio, nativeLibraryAudio } from '../../apps/tauri/playback/library-audio.ts';
import { audioFileIndex, companionSubtitleBase, decoderAudioRows, mapSourceTracks, sameDecoderFiles, validDecoderTracks } from '../../packages/host-core/src/decoder-tracks.ts';
import type { SourcePreparedStream } from '../../packages/plugin-sdk/src/index.ts';
import { embeddedSubtitles, samiChoice, samiOwner, subtitleSource, type PlaybackTrack } from '../../apps/tauri/playback/tracks.ts';
import { confirmedSubtitleChoice, openDecoderChoice } from '../../apps/tv/subtitle-choice.ts';
import type { TrackDelays } from '../../apps/tv/stream-playback.ts';
import { manifestSubtitle, resolveManifestSubtitle, type SubtitlePair } from '../../packages/app-state/src/subtitle-layout.ts';

function track(kind: PlaybackTrack['kind'], id: number, selected: boolean, sourceIndex?: number): PlaybackTrack {
  return { kind, id, selected, title: null, language: null, sourceIndex };
}
const edition = {
  playMethod: 'DirectPlay' as const, audioIndices: [1, 2], subtitleIndices: [3, 5, 6],
  externalSubtitles: [{ index: 5, url: 'https://example.test/5.srt', format: 'srt' as const, isDefault: false, isForced: false }],
};

test('manifest subtitles follow the edition and both languages through a reordered decoder load', () => {
  const first = { isHls: true, mediaSourceId: 'film' };
  const next = { isHls: false, extension: 'mpd', mediaSourceId: 'film' };
  const english = { ...track('subtitle', 1, true), language: 'en-US', sourceIndex: 2 };
  const french = { ...track('subtitle', 2, false), language: 'fr', selectedSecondary: true };
  const list = { revision: 1, tracks: [english, french, { ...english, id: 8, sami: { group: 4, channel: 0 } },
    { ...french, id: 9 }, { ...english, kind: 'audio' as const }] };
  const embedded = embeddedSubtitles(list, new Map([[3, 9]]));
  assert.deepEqual(embedded, [english, french]);
  const primary = manifestSubtitle(first, embedded, 1)!;
  const secondary = manifestSubtitle(first, embedded, 2)!;
  const fresh = [{ ...french, id: 1 }, { ...english, id: 2, language: 'EN_us', sourceIndex: 9 }, { ...english, id: 4, forced: true }];
  assert.equal(resolveManifestSubtitle(next, fresh, primary), 2);
  assert.equal(resolveManifestSubtitle(next, fresh, secondary), 1);
  assert.equal(resolveManifestSubtitle({ ...next, mediaSourceId: 'other' }, fresh, secondary), undefined);
  assert.equal(resolveManifestSubtitle({ ...next, extension: 'mkv' }, fresh, secondary), undefined);
  assert.equal(resolveManifestSubtitle(next, [{ ...french, external: true }], secondary), undefined);
  assert.equal(resolveManifestSubtitle(next, [{ ...french, hearingImpaired: true }], secondary), undefined);
  assert.equal(manifestSubtitle(first, [french], -1), undefined);
});

test('neither manifest may contain an ambiguous selection and no playback URL participates in a choice', () => {
  const stream = { isHls: true, mediaSourceId: 'item' };
  const one = { id: 1, language: 'fr', title: 'French' };
  const two = { ...one, id: 2 };
  const selected = manifestSubtitle(stream, [one], 1)!;
  assert.equal(resolveManifestSubtitle(stream, [one, two], selected), undefined);
  assert.equal(resolveManifestSubtitle(stream, [one], manifestSubtitle(stream, [one, two], 1)!), undefined);
  assert.equal(resolveManifestSubtitle(stream, [{ ...one, title: 'Commentary' }], selected), undefined);
  assert.equal(manifestSubtitle(stream, [{ ...one, title: 'https://library.invalid/path?token=session' }], 1)?.identity, undefined);
  assert.equal(manifestSubtitle(stream, [{ id: 1, language: 'und' }], 1)?.identity, undefined);
  const services = [{ id: 1, captionService: 'CC1' }, { id: 2, captionService: 'SERVICE9' }];
  assert.equal(resolveManifestSubtitle(stream, [{ id: 5, captionService: 'SERVICE9' }], manifestSubtitle(stream, services, 2)!), 5);
});

test('TV restores both SAMI channels by file and ordinal without publishing decoder IDs as provider streams', () => {
  const file = { ...edition.externalSubtitles[0]!, format: 'sami' as const, language: 'fr', url: 'https://example.test/5.smi' };
  const stream = { ...edition, subtitleIndices: [3, 5], externalSubtitles: [file] };
  const list = (group: number) => ({ revision: group, tracks: [track('subtitle', 1, false),
    { ...track('subtitle', group, true), sami: { group, channel: 0 } },
    { ...track('subtitle', group + 1, false), selectedSecondary: true, sami: { group, channel: 1 } }] });
  const first = list(8), attached = new Map([[5, 9]]);
  const selection = sourceTracks(first, stream, attached).subtitle;
  assert.equal(selection.id(3), 1);
  assert.equal(selection.selected, undefined);
  assert.equal(selection.secondary, 5);
  assert.deepEqual(receiverTrackOptions(first, stream, attached).subtitle, [3, 5]);
  const saved = samiChoice(first, attached, 8);
  assert.deepEqual(saved, { index: 5, channel: 0, defaultChannel: 1 });
  assert.deepEqual(JSON.parse(subtitleSource(file, saved.channel)), { url: file.url, sami: { language: 'fr', channel: 0 } });
  assert.equal(samiOwner(list(12), 12, saved), 13);
  assert.throws(() => samiOwner(list(12), 13, saved), /channel unavailable/);
  assert.throws(() => subtitleSource(edition.externalSubtitles[0]!, saved.channel), /format changed/);
});

test('a recreated TV decoder finds local tracks by stream index and never guesses missing or duplicate indices', () => {
  const first = { revision: 1, tracks: [track('audio', 1, true, 0), track('subtitle', 2, true, 3)] };
  const next = { revision: 2, tracks: [
    track('audio', 1, true, 1), track('audio', 7, false, 0),
    track('subtitle', 9, false, 3), track('subtitle', 2, false, 4), track('subtitle', 10, false, 4),
  ] };
  assert.equal(deviceTrack(next, 'audio').id(deviceTrack(first, 'audio').selected!), 7);
  assert.equal(deviceTrack(next, 'subtitle').id(deviceTrack(first, 'subtitle').selected!), 9);
  assert.equal(deviceTrack(next, 'audio').id(3), undefined);
  assert.equal(deviceTrack(next, 'subtitle').id(4), undefined);
  assert.equal(deviceTrack(next, 'subtitle').selected, -1);
  assert.equal(deviceTrack(first, 'subtitle').id(-1), 0);
});

test('TV keeps the two subtitle stream indices separate across a directly rendered surface restart and a sidecar swap', () => {
  const first = { revision: 70, tracks: [track('audio', 1, true, 2),
    track('subtitle', 1, true, 3), track('subtitle', 2, false, 6),
    { ...track('subtitle', 8, false), selectedSecondary: true }] };
  const pair = sourceTracks(first, edition, new Map([[5, 8]])).subtitle;
  assert.equal(pair.selected, 3);
  assert.equal(pair.secondary, 5);
  const next = { revision: 71, tracks: [
    { ...track('subtitle', 7, false, 3), selectedSecondary: true },
    track('subtitle', 8, false, 6), track('subtitle', 9, true)] };
  const restored = sourceTracks(next, edition, new Map([[5, 9]])).subtitle;
  assert.equal(restored.id(pair.selected!), 7);
  assert.equal(restored.id(pair.secondary!), 9);
  assert.equal(restored.selected, 5);
  assert.equal(restored.secondary, 3);
  assert.equal(deviceTrack(next, 'subtitle').secondary, 3);
  assert.equal(sourceTracks(first, edition, new Map()).subtitle.secondary, undefined);
  assert.equal(sourceTracks({ ...first, tracks: first.tracks.slice(0, 3) }, edition, new Map()).subtitle.secondary, -1);
});

test('only confirmed TV subtitle pairs are remembered and explicit changes override the saved edition', async () => {
  const stream = { id: 'active', mediaSourceId: 'edition', subtitleIndices: [3, 5, 6] };
  const saved: SubtitlePair = { primary: 3, secondary: 6, primaryDelay: 30, secondaryDelay: -50,
    layout: { mode: 'bar', lock: 'primary', primaryMargin: 8, secondaryMargin: -3 } };
  const updates: Array<SubtitlePair | null> = [];
  const hub = {
    async subtitlePair(id: string, value?: SubtitlePair | null) {
      assert.equal(id, stream.id);
      if (value === undefined) return saved;
      if (value) await new Promise(resolve => setImmediate(resolve));
      updates.push(value);
      return value ?? undefined;
    },
  };
  const initial = await openDecoderChoice(hub, stream, { subtitleStreamIndex: 5 });
  assert.ok(initial.saveSubtitlePair);
  assert.equal(initial.restoreSubtitle, saved.primary);
  assert.equal(initial.delays?.secondaryIndex, saved.secondary);
  assert.deepEqual(initial.delays?.layout, saved.layout);
  for (const primary of [-1, 5]) {
    const explicit = await openDecoderChoice(hub, stream, { subtitleExplicit: true, subtitleStreamIndex: primary });
    assert.equal(explicit.restoreSubtitle, primary);
    assert.equal(explicit.delays, undefined);
  }
  const current: TrackDelays = { audio: 0, subtitle: 30, secondary: -50, secondaryIndex: 6, layout: saved.layout };
  assert.equal(confirmedSubtitleChoice(current, 3, false), undefined);
  assert.equal(confirmedSubtitleChoice(current, undefined, true), undefined);
  assert.equal(confirmedSubtitleChoice(current, 6, true), undefined);
  assert.deepEqual(confirmedSubtitleChoice(current, 3, true), saved);
  current.secondary = -300;
  const write = initial.saveSubtitlePair(confirmedSubtitleChoice(current, 3, false)!);
  current.secondaryIndex = -1;
  const clear = confirmedSubtitleChoice(current, 3, true);
  assert.equal(clear, null);
  await Promise.all([write, initial.saveSubtitlePair(clear)]);
  assert.deepEqual(updates, [{ ...saved, secondaryDelay: -300 }, null]);
  assert.equal(confirmedSubtitleChoice(current, 3, false), undefined);
  const reopening = await openDecoderChoice(hub, stream, { delays: current, mediaSourceId: 'edition', subtitleStreamIndex: 3 });
  assert.equal(reopening.delays?.secondaryIndex, -1);
  const changed = await openDecoderChoice({ subtitlePair: async () => undefined }, stream,
    { delays: initial.delays, mediaSourceId: 'previous', subtitleStreamIndex: 3 });
  assert.equal(changed.restoreSubtitle, undefined);
  assert.equal(changed.delays?.secondaryIndex, undefined);
});

test('TV decoder restoration binds every explicit track and rendition to the same negotiated cut', async () => {
  const stream = { id: 'active', mediaSourceId: 'Film-B', subtitleIndices: [3, 5, 6] };
  const rendition = { id: 'variant:4', deliveryKind: 'rendition' as const, original: false, height: 480, label: '480p' };
  const request = { audioStreamIndex: 2, subtitleStreamIndex: -1, subtitleExplicit: true, rendition,
    delays: { audio: 70, subtitle: 50, secondaryIndex: -1 } };
  for (const mediaSourceId of [undefined, 'Film-B']) {
    const current = await openDecoderChoice(undefined, stream, { ...request, mediaSourceId });
    assert.equal(current.restoreAudio, 2);
    assert.equal(current.restoreSubtitle, -1);
    assert.equal(current.restoreRendition, rendition);
    assert.equal(current.delays, request.delays);
    assert.equal(current.saveSubtitlePair, undefined);
  }
  const saved: SubtitlePair = { primary: 5, secondary: 6, primaryDelay: 30, secondaryDelay: -50,
    layout: { mode: 'bar', lock: 'primary', primaryMargin: 8, secondaryMargin: -3 } };
  const next = await openDecoderChoice({ subtitlePair: async id => { assert.equal(id, stream.id); return saved; } },
    stream, { ...request, mediaSourceId: 'film-b' });
  assert.equal(next.restoreAudio, undefined);
  assert.equal(next.restoreRendition, undefined);
  assert.equal(next.restoreSubtitle, saved.primary);
  assert.deepEqual(next.delays, { audio: 70, subtitle: 30, secondaryIndex: 6, secondary: -50, confirmedPrimary: 5, layout: saved.layout });
});

test('only consistent ordinals can fill missing decoder indices, including sparse and reordered editions', () => {
  const resolve = (rows: [number, number?][], indices?: number[]) => [...mapSourceTracks(
    rows.map(([id, index]) => ({ id, index })), indices, track => track.index)];
  assert.deepEqual(resolve([[0], [1]], [3, 5]), [[3, 0], [5, 1]]);
  assert.deepEqual(resolve([[3, 7], [4], [6, 12]], [7, 9, 12]), [[7, 3], [9, 4], [12, 6]]);
  assert.deepEqual(resolve([[3, 7], [4], [6, 12]], [9, 7, 12]), [[7, 3], [12, 6]]);
  assert.deepEqual(resolve([[3, 12], [4, 7]], [7, 12]), [[12, 3], [7, 4]]);
  assert.deepEqual(resolve([[3, 1], [4]], [2, 9]), []);
  assert.deepEqual(resolve([[4], [5, 9]], [3, 7, 9]), [[9, 5]]);
  assert.deepEqual(resolve([[1, 1], [1, 8], [2, 9]], [1, 8, 9]), [[9, 2]]);
  assert.deepEqual(resolve([[1, 8], [2, 8], [3, 9]], [1, 8, 9]), [[9, 3]]);
  assert.deepEqual(resolve([[1, 8], [2, 9]], [8, 8]), []);
  assert.deepEqual(resolve([[1], [2, -1], [3, 2.5], [4, 8]]), [[8, 4]]);
});

test('direct-play HLS indices belong to segments, while conflicting file indices prevent remote selection', () => {
  const list = { revision: 1, tracks: [track('audio', 8, true, 2), track('audio', 9, false, 0),
    track('subtitle', 2, false, 6), track('subtitle', 7, true, 5)] };
  const attached = new Map<number, number>();
  const hls = sourceTracks(list, { ...edition, isHls: true }, attached);
  assert.equal(hls.audio.selected, 1);
  assert.equal(hls.subtitle.selected, 6);
  assert.deepEqual(receiverTrackOptions(list, edition, attached), { audio: [], subtitle: [] });
  assert.equal(sourceTracks(list, edition, attached).audio.selected, 2);
  assert.equal(sourceTracks(list, edition, attached).subtitle.selected, undefined);
});

test('TV receiver maps source choices to the live decoder, reads back attachments and rejects a replaced load', async () => {
  const external = new Map<number, number>();
  const list = { revision: 3, tracks: [track('audio', 8, true, 2), track('audio', 9, false, 1),
    track('subtitle', 3, false, 3), track('subtitle', 4, true, 6)] };
  const selected: [boolean, number][] = [];
  let manual = 0, mounted = true;
  const select = async (subtitle: boolean, id: number) => {
    selected.push([subtitle, id]);
    for (const row of list.tracks) if ((row.kind === 'subtitle') === subtitle) row.selected = row.id === id;
  };
  const options: Parameters<typeof switchReceiverTrack>[1] = {
    stream: edition, revision: 3, external, active: () => mounted, read: async () => structuredClone(list),
    select, manualSubtitle() { manual++; }, replacesStream: false,
    async attach(entry) {
      assert.equal(entry.url, edition.externalSubtitles[0]!.url);
      external.set(entry.index, 11);
      list.tracks.push(track('subtitle', 11, false));
      await select(true, 11);
      return 11;
    },
  };
  assert.deepEqual(receiverTrackOptions(list, edition, external), { audio: [1, 2], subtitle: [3, 5, 6] });
  const audio = (index: number) => switchReceiverTrack({ type: 'audio-track', index }, options);
  const subtitle = (index: number) => switchReceiverTrack({ type: 'subtitle-track', index }, options);
  await assert.rejects(audio(8), /forbidden/);
  await assert.rejects(subtitle(4), /forbidden/);
  await audio(1);
  await subtitle(3);
  await subtitle(5);
  await subtitle(-1);
  assert.equal(manual, 3);
  assert.deepEqual(selected, [[false, 9], [true, 3], [true, 11], [true, 0]]);
  mounted = false;
  await assert.rejects(audio(2), /configuration-changed/);
  mounted = true;
  list.revision++;
  await assert.rejects(subtitle(6), /configuration-changed/);
  assert.equal(selected.length, 4);
  list.revision--;
  options.select = async () => {};
  await assert.rejects(audio(2), /track/);
});

test('a remote audio change on a reduced stream reopens the requested source track through the library', async () => {
  const list = { revision: 4, tracks: [track('audio', 1, true, 1)] };
  const stream = { ...edition, playMethod: 'Transcode' as const };
  const external = new Map<number, number>();
  assert.deepEqual(receiverTrackOptions(list, stream, external), { audio: [], subtitle: [] });
  assert.deepEqual(receiverTrackOptions(list, { ...stream, subtitleIndices: [5] }, external), { audio: [], subtitle: [5] });
  assert.deepEqual(receiverTrackOptions({ ...list, tracks: [...list.tracks, track('audio', 4, false, 2)] },
    { ...edition, audioIndices: [1, 2, 8] }, external), { audio: [], subtitle: [] });
  const changed: number[] = [];
  await switchReceiverTrack({ type: 'audio-track', index: 2 }, {
    stream, external, revision: 4, active: () => true, read: async () => list,
    select: async () => assert.fail('Unexpected local selection'), manualSubtitle: () => assert.fail('Subtitle state must be retained'),
    attach: async () => assert.fail('Unexpected attachment'), replacesStream: true,
    audio: { rows: () => [{ index: 1 }, { index: 2 }], selected: () => 1, select: async index => { changed.push(index); } },
  });
  assert.deepEqual(changed, [2]);
});

test('TV menus and remote audio commands confirm the selected decoder ID even when mpv publishes it later', async () => {
  let reads = 0, writes = 0, revision = 3;
  const read = async () => {
    const switched = ++reads >= 3;
    return { revision, tracks: [track('audio', 8, !switched, 1), track('audio', 9, switched, 2)] };
  };
  const selected = await switchReceiverTrack({ type: 'audio-track', index: 2 }, {
    stream: edition, external: new Map(), revision, active: () => true, read, replacesStream: false,
    manualSubtitle: () => assert.fail('Unexpected subtitle change'), attach: async () => assert.fail('Unexpected attachment'),
    select: async (subtitle, id) => { assert.equal(subtitle, false); assert.equal(id, 9); writes++; },
  });
  assert.equal(writes, 1);
  assert.equal(reads, 3);
  assert.equal(selected?.tracks.find(row => row.selected)?.id, 9);
  reads = 0;
  await assert.rejects(confirmedAudio(3, () => true, async () => {
    const list = await read();
    revision++;
    return list;
  }, list => list.tracks[1]!.selected), /configuration-changed/);
  assert.equal(reads, 2);
  await assert.rejects(confirmedAudio(3, () => false, read, () => true), /configuration-changed/);
  assert.equal(reads, 2);
});

test('delayed reports never overwrite the latest confirmed TV track selection after detachment', async () => {
  const history = trackReports(7);
  const before = { revision: 7, tracks: [track('audio', 9, true, 1), track('audio', 10, false, 2), track('subtitle', 18, true)] };
  const map = (list: typeof before) => {
    const mapped = sourceTracks(list, edition, new Map([[5, 18]]));
    return { audio: mapped.audio.selected, subtitle: mapped.subtitle.selected };
  };
  const unavailable = async () => { throw Error('Detached'); };
  await assert.rejects(history.read(() => true, unavailable, map), /configuration-changed/);
  const first = await history.read(() => true, async () => before, map);
  assert.deepEqual(first, { audio: 1, subtitle: 5 });
  const pending = Promise.withResolvers<typeof before>();
  const delayed = history.read(() => true, () => pending.promise, () => assert.fail('Outdated list mapped'));
  history.confirm('audio', 2);
  history.confirm('subtitle', -1);
  pending.resolve(before);
  const confirmed = { audio: 2, subtitle: -1 };
  assert.deepEqual(await delayed, confirmed);
  assert.deepEqual(await history.read(() => true, unavailable, map), confirmed);
  assert.deepEqual(await history.read(() => false, async () => assert.fail('Retired output read'), map), confirmed);
  assert.deepEqual(await history.read(() => true, async () => ({ ...before, revision: 8 }), map), confirmed);
  assert.deepEqual(first, { audio: 1, subtitle: 5 }, 'the already issued start report remains immutable');
  const next = trackReports(8);
  await assert.rejects(next.read(() => true, async () => before, map), /configuration-changed/);
  assert.equal(next.selected, undefined);
});

test('TV reports ignore reads overtaken by a newer decoder list or a replacement attachment map', async () => {
  const history = trackReports(2);
  const first = Promise.withResolvers<{ revision: number; tracks: PlaybackTrack[] }>();
  const late = history.read(() => true, () => first.promise, () => assert.fail('Stale companion mapping'));
  const selected = { audio: audioFileIndex(0, 3), subtitle: 5 };
  const list = { revision: 2, tracks: [] };
  await history.read(() => true, async () => list, () => selected);
  first.resolve(list);
  assert.deepEqual(await late, selected);
  let attached = true;
  const retired = history.read(() => attached, async () => { attached = false; return list; },
    () => assert.fail('Mapped old IDs through a replacement decoder'));
  assert.deepEqual(await retired, selected);
});

test('TV restores the edition indices against the current decoder and distinguishes attached subtitles', () => {
  const first = sourceTracks({ revision: 1, tracks: [
    track('audio', 8, true, 2), track('audio', 9, false, 1),
    track('subtitle', 3, false), track('subtitle', 4, true), track('subtitle', 5, false),
  ] }, edition, new Map([[5, 5]]));
  assert.equal(first.audio.selected, 2);
  assert.equal(first.subtitle.selected, 6);
  const next = sourceTracks({ revision: 2, tracks: [
    track('audio', 4, false, 1), track('audio', 7, true, 2),
    track('subtitle', 10, true), track('subtitle', 11, false), track('subtitle', 12, false),
  ] }, edition, new Map([[5, 10]]));
  assert.equal(next.audio.id(first.audio.selected!), 7);
  assert.equal(next.subtitle.id(first.subtitle.selected!), 12);
  assert.equal(next.subtitle.selected, 5);
  assert.equal(next.subtitle.id(-1), 0);
});

test('TV does not mistake a reduced HLS track list for the original edition', () => {
  const mapped = sourceTracks({ revision: 4, tracks: [track('audio', 1, true, 1), track('subtitle', 1, false, 3)] },
    { ...edition, playMethod: 'Transcode' }, new Map());
  assert.equal(mapped.audio.selected, undefined);
  assert.equal(mapped.subtitle.id(3), undefined);
  assert.equal(mapped.subtitle.selected, -1);
});

const audioFiles = [
  { title: 'Spanish', format: 'mka', url: 'https://media.test/video.es.mka' },
  { title: 'Commentary', format: 'flac', url: 'https://media.test/video.flac' },
] as const;

test('a stale track list between attachment and decoder restart does not cause a second companion load', async () => {
  let reads = 0, loads = 0;
  const writes: number[] = [];
  const audio = nativeCompanionAudio(audioFiles, async () => { loads++; return '[8]'; });
  const index = audioFileIndex(0, 0);
  const read = async () => {
    const attached = ++reads > 2;
    return { revision: 3, tracks: [track('audio', 1, !attached, 0), ...(attached ? [track('audio', 8, true)] : [])] };
  };
  await restoreLibraryAudio(index, 3, audio, () => true, read, async id => { writes.push(id); });
  assert.equal(loads, 1);
  assert.deepEqual(writes, [8]);
  assert.equal(audio.selected(await read()), index);
});

test('TV restoration verifies a companion track after a paused subtitle restart and never writes through a retired attachment', async () => {
  const index = audioFileIndex(0, 0), writes: number[] = [];
  let selected = 1, active = true;
  const audio = nativeCompanionAudio(audioFiles, async () => '[8]');
  const read = async () => ({ revision: 3, tracks: [track('audio', 1, selected === 1, 0), track('audio', 8, selected === 8)] });
  const select = async (id: number) => {
    writes.push(id);
    if (writes.length > 1) selected = id;
  };
  await restoreLibraryAudio(index, 3, audio, () => active, read, select);
  assert.deepEqual(writes, [8, 8]);
  assert.equal(audio.selected(await read()), index);
  await assert.rejects(restoreLibraryAudio(index, 2, audio, () => active, read, select), /configuration-changed/);
  selected = 1;
  const retired = nativeCompanionAudio(audioFiles, async () => { active = false; return '[9]'; });
  await restoreLibraryAudio(index, 3, retired, () => active, read, select);
  assert.deepEqual(writes, [8, 8]);
  await assert.rejects(restoreLibraryAudio(index, 3, audio, () => true, read, async () => {}), /track-unavailable/);
});

test('TV waits for a delayed audio selection and stops polling when a decoder is replaced', async () => {
  const index = audioFileIndex(0, 0), writes: number[] = [];
  let revision = 3, reads = 0, active = true;
  const audio = nativeCompanionAudio(audioFiles, async () => '[8]');
  const read = async () => {
    const selected = ++reads >= 4;
    return { revision, tracks: [track('audio', 1, !selected, 0), track('audio', 8, selected)] };
  };
  await restoreLibraryAudio(index, 3, audio, () => active, read, async id => { writes.push(id); });
  assert.deepEqual(writes, [8]);
  assert.equal(reads, 4);
  reads = 0;
  await assert.rejects(restoreLibraryAudio(index, 3, audio, () => active, read, async () => { revision++; }), /configuration-changed/);
  assert.equal(reads, 2);
  reads = 0;
  revision = 3;
  await restoreLibraryAudio(index, 3, audio, () => active, read, async () => { active = false; });
  assert.equal(reads, 1);
  await restoreLibraryAudio(index, 3, audio, () => active, read, async () => assert.fail('retired attachment'));
  assert.equal(reads, 1);
});

test('indexed native audio rebinds by stream, shares pending files and drops obsolete decoder IDs', async () => {
  const files = [{ ...audioFiles[0], tracks: [{ index: 10 }, { index: 11 }] },
    { ...audioFiles[1], tracks: [{ index: 12 }] }];
  const list = { revision: 3, tracks: [track('audio', 4, true, 7), track('audio', 3, false, 2)] };
  const tracks = [2, 7, 10, 11, 12].map(index => ({ index }));
  const calls: string[] = [];
  const pending = Promise.withResolvers<string>();
  const audio = nativeLibraryAudio(files, [2, 7], tracks, async ({ revision, url }) => {
    calls.push(url);
    if (revision === 4) return pending.promise;
    return url === files[0]!.url ? '[8,9]' : '[9]';
  });
  assert.equal(await audio.resolve(7, list), 4);
  assert.equal(audio.selected(list), 7);
  const reduced = { ...list, tracks: list.tracks.slice(1) };
  assert.deepEqual(audio.rows(reduced).map(track => track.index), [2, 10, 11, 12]);
  await assert.rejects(audio.resolve(7, reduced), /unavailable/);
  assert.deepEqual(await Promise.all([audio.resolve(11, list), audio.resolve(10, list)]), [9, 8]);
  assert.deepEqual(calls, [files[0]!.url]);
  // The menu still has the pre-attachment list while select is pending.
  assert.equal(audio.selected(list), 7);
  const attached = { ...list, tracks: [...list.tracks.map(row => ({ ...row, selected: false })),
    track('audio', 8, false), track('audio', 9, true)] };
  assert.equal(audio.selected(attached), 11);
  await assert.rejects(audio.resolve(12, attached), /list changed/);
  const reused = { ...list, tracks: [track('audio', 9, true, 2)] };
  assert.equal(audio.selected(reused), 2);
  await assert.rejects(audio.resolve(11, reused), /list changed/);
  const changing = audio.resolve(10, { ...list, revision: 4 });
  audio.rows({ ...list, revision: 5 });
  pending.resolve('[13,14]');
  await assert.rejects(changing, /list changed/);
});
const raw: SourcePreparedStream = {
  id: 'one', url: 'https://media.test/video.mkv', hasAudio: false, playMethod: 'DirectPlay',
  decoderTracks: { audioFiles }, audioIndices: [], audioTracks: [], subtitleIndices: [companionSubtitleBase],
  isHls: false, selectedQualityId: 'original', qualities: [{ id: 'original', label: 'Original', original: true }],
  externalSubtitles: [{ index: companionSubtitleBase, url: 'https://media.test/video.en.srt', format: 'srt', isDefault: false, isForced: false }],
};

test('raw direct play rejects conflicting negotiation, unrelated resources and changed renewal order', () => {
  assert.ok(validDecoderTracks(raw));
  assert.ok(!validDecoderTracks({ ...raw, isHls: true }));
  assert.ok(!validDecoderTracks({ ...raw, audioIndices: [4] }));
  assert.ok(!validDecoderTracks({ ...raw, externalAudio: [] }));
  assert.ok(!validDecoderTracks({ ...raw, protectedContent: true }));
  for (const url of ['file:///private', 'https://other.test/audio', 'https://user@media.test/video', 'https://media.test/video#clip']) {
    assert.ok(!validDecoderTracks({ ...raw, decoderTracks: { audioFiles: [{ ...audioFiles[0], url }] } }));
    assert.ok(!validDecoderTracks({ ...raw, externalSubtitles: [{ ...raw.externalSubtitles[0]!, url }] }));
  }
  assert.ok(!validDecoderTracks({ ...raw, subtitleIndices: [2], externalSubtitles: [{ ...raw.externalSubtitles[0]!, index: 2 }] }));
  assert.ok(sameDecoderFiles(raw, { ...raw, decoderTracks: { audioFiles: audioFiles.map(file => ({ ...file, url: file.url + '?new' })) } }));
  assert.ok(!sameDecoderFiles(raw, { ...raw, url: 'https://other.test/video.mkv' }));
  assert.ok(!sameDecoderFiles(raw, { ...raw, url: 'https://media.test/other.mkv' }));
  assert.ok(!sameDecoderFiles(raw, { ...raw, decoderTracks: {
    audioFiles: audioFiles.map(file => ({ ...file, url: file.url.replace('video.', 'other.') })),
  } }));
  assert.ok(!sameDecoderFiles(raw, { ...raw, decoderTracks: { audioFiles: [...audioFiles].reverse() } }));
  assert.ok(!sameDecoderFiles(raw, { ...raw, decoderTracks: undefined }));
  const mapped = sourceTracks({ revision: 1, tracks: [track('audio', 4, true, 3), track('subtitle', 9, true, 5)] }, raw, new Map());
  assert.equal(mapped.audio.selected, 3);
  assert.equal(mapped.subtitle.selected, 5);
});

test('paired subtitles keep their own ticket and nonempty section across transport, selection and renewal', () => {
  const url = 'https://media.test/movie.idx?sign=first';
  const vobSub = { url: 'https://media.test/movie.sub?sign=second', track: 1 };
  const subtitle = { ...raw.externalSubtitles[0]!, url, format: 'idx' as const, vobSub };
  const pair = { ...raw, externalSubtitles: [subtitle] };
  assert.ok(validDecoderTracks(pair));
  assert.deepEqual(JSON.parse(subtitleSource(subtitle)), { url, vobSub });
  for (const data of [undefined, { ...vobSub, url }, { ...vobSub, url: 'https://other.test/movie.sub' },
    ...[-1, 0.3, 32].map(track => ({ ...vobSub, track }))]) {
    assert.ok(!validDecoderTracks({ ...raw, externalSubtitles: [{ ...subtitle, vobSub: data }] }));
  }
  assert.ok(!validDecoderTracks({ ...raw, externalSubtitles: [{ ...subtitle, format: 'srt' }] }));
  assert.ok(!validDecoderTracks({ ...pair, subtitleIndices: [companionSubtitleBase, companionSubtitleBase + 1],
    externalSubtitles: [subtitle, { ...subtitle, index: companionSubtitleBase + 1 }] }));
  assert.ok(!sameDecoderFiles(pair, { ...pair, externalSubtitles: [{ ...subtitle, vobSub: { ...vobSub, track: 0 } }] }));
  assert.ok(!sameDecoderFiles(pair, { ...pair, externalSubtitles: [{ ...subtitle, url: url.replace('movie.', 'other.') }] }));
  assert.ok(!sameDecoderFiles(pair, { ...pair, externalSubtitles: [{ ...subtitle,
    vobSub: { ...vobSub, url: vobSub.url.replace('movie.', 'other.') } }] }));
  assert.ok(sameDecoderFiles(pair, { ...pair, externalSubtitles: [{ ...subtitle, url: url + '2',
    vobSub: { ...vobSub, url: vobSub.url + '2' } }] }));
  const list = { revision: 1, tracks: [track('subtitle', 5, false, 2), track('subtitle', 7, false), track('subtitle', 8, true)] };
  const mapping = sourceTracks(list, pair, new Map([[companionSubtitleBase, 8]]));
  assert.equal(mapping.subtitle.selected, companionSubtitleBase);
  assert.equal(mapping.subtitle.id(2), 5);
});

test('a decoder expands the selected companion without losing the original tracks or renumbering other files', async () => {
  const list = { revision: 2, tracks: [track('audio', 4, false, 1), track('audio', 5, true, 4)] };
  const attached: string[] = [];
  const audio = nativeCompanionAudio(audioFiles, async ({ revision, url }) => {
    attached.push(url);
    assert.equal(revision, 2);
    return '[7,8]';
  });
  const last = audioFileIndex(1, 0), second = audioFileIndex(0, 1);
  assert.deepEqual(audio.rows(list).map(row => row.index), [1, 4, audioFileIndex(0, 0), last]);
  assert.equal(audio.selected(list), 4);
  assert.equal(await audio.resolve(4, list), 5);
  assert.deepEqual(attached, []);
  assert.deepEqual(await Promise.all([audio.resolve(second, list), audio.resolve(audioFileIndex(0, 0), list)]), [8, 7]);
  assert.deepEqual(attached, [audioFiles[0].url]);
  assert.equal(audio.selected(list), 4);
  audio.rows(list);
  const active = { ...list, tracks: [track('audio', 4, false, 1), track('audio', 5, false, 4),
    track('audio', 7, false), { ...track('audio', 8, true), language: 'es', title: 'Stereo' }] };
  assert.equal(audio.selected(active), second);
  const rows = audio.rows(active);
  assert.deepEqual(rows.map(row => row.index), [1, 4, audioFileIndex(0, 0), second, last]);
  assert.equal(rows[3]?.title, 'Spanish · Stereo');
  assert.equal(rows[3]?.language, 'es');
  await assert.rejects(audio.resolve(audioFileIndex(0, 2), active), /changed/);
  assert.equal(await audio.resolve(second, active), 8);
  assert.deepEqual(attached, [audioFiles[0].url]);
  // A fresh decoder list for an explicit command really did drop the file.
  assert.equal(await audio.resolve(second, list), 8);
  assert.deepEqual(attached, [audioFiles[0].url, audioFiles[0].url]);
  assert.deepEqual(audio.rows({ ...list, revision: 3 }).map(row => row.index), [1, 4, audioFileIndex(0, 0), last]);
  assert.throws(() => decoderAudioRows(audioFiles, [{ index: 1 }, { index: 1 }], () => []), /Duplicate/);
  assert.throws(() => audioFileIndex(0, 65536), RangeError);
});

test('a late native attachment cannot select a track from the previous load and indexed sources stay strict', async () => {
  const attachment = Promise.withResolvers<string>();
  const audio = nativeCompanionAudio(audioFiles, () => attachment.promise);
  const pending = audio.resolve(audioFileIndex(0, 0), { revision: 2, tracks: [] });
  audio.rows({ revision: 3, tracks: [] });
  attachment.resolve('[7,8]');
  await assert.rejects(pending, /Invalid companion/);
  const indexed = nativeLibraryAudio([{ ...audioFiles[0], tracks: [{ index: 6 }] }], [1], [{ index: 6 }], async () => '[7,8]');
  await assert.rejects(indexed.resolve(6, { revision: 3, tracks: [] }), /list changed/);
});
