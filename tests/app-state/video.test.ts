import assert from 'node:assert/strict';
import { accountChoices, sourceAlias, sourceBadge, sourceLabels, sourceNames, sourceRemovalReview } from '../../packages/app-state/src/accounts.ts';
import test from 'node:test';
import { searchChoices, trackMenuOptions } from '../../packages/app-state/src/choice-search.ts';
import { audioTrackLabels, describeTrack, displayTrack, episodeTitle, firstSeasonId, finishTime, followingEpisode, watchHistoryTarget, mediaBadges, mediaFacts, mediaTrackGroups, playbackSourceChoices, resolveEpisodeSource, resolveVideoStep, trailerLinks, videoPlan, videoStartFailure, type VideoClient } from '../../packages/app-state/src/video.ts';
import { applyLocaleEnvironment, diagnosticValue, i18n, message } from '../../packages/i18n/src/index.ts';
import { listMemberCaption, nextPlaylistVideo, playlistSequence, playlistVideoDetail } from '../../packages/app-state/src/playlists.ts';
import type { SourceListMember, SourceMediaList } from '../../packages/plugin-sdk/src/index.ts';
import type { LibraryEpisode, LibraryMovie } from '../../packages/app-state/src/library.ts';
import { acceptsVideoChoices, diagnosticId, initialVideoTracks, mediaFailureCode, playbackFailure, playbackFailureText, retryTranscode, serverStreamFallback, streamMetrics, subtitleTrackLabels } from '../../packages/app-state/src/video.ts';
import { discoveryVideo, discoveryWork, episodeHeading, episodeLabels, episodeSeasons, mediaHeading, playbackEpisodes, refreshEditedVideo, seasonHeading, seasonPlayedAction, videoActions, workTerms } from '../../packages/app-state/src/video.ts';

test('opening a video prefers explicit choices and limits account defaults to the current edition', () => {
  const stream = { playMethod: 'DirectPlay' as const, audioIndex: 5, audioIndices: [1, 5], subtitleIndex: 7, subtitleIndices: [2, 7] };
  assert.deepEqual(initialVideoTracks(stream), { audio: 5, subtitle: 7 });
  assert.deepEqual(initialVideoTracks(stream, { audio: 1, subtitle: -1 }), { audio: 1, subtitle: -1 });
  assert.deepEqual(initialVideoTracks({ ...stream, subtitleIndex: -1 }), { audio: 5, subtitle: -1 });
  assert.deepEqual(initialVideoTracks({ ...stream, audioIndices: [1, 2], subtitleIndices: [3] }), { audio: undefined, subtitle: undefined });
  assert.deepEqual(initialVideoTracks({ ...stream, playMethod: 'Transcode' }), { audio: undefined, subtitle: 7 });
  assert.deepEqual(initialVideoTracks({ ...stream, playMethod: 'DirectStream' }, { subtitle: 2 }), { audio: undefined, subtitle: 2 });
  const explicit = { audio: 1, subtitle: -1 };
  for (const id of ['cut-B', 'CUT-A', 'cutA', undefined]) {
    assert.deepEqual(initialVideoTracks(stream, acceptsVideoChoices('cut-A', id) ? explicit : undefined),
      { audio: 5, subtitle: 7 });
  }
  for (const requested of ['cut-A', undefined]) {
    assert.deepEqual(initialVideoTracks(stream, acceptsVideoChoices(requested, 'cut-A') ? explicit : undefined), explicit);
  }
});

test('returning from a split follows only the verified alternate, on the same connection and stream', async () => {
  const movie = { ...feature, versionItemId: 'independent' };
  const calls: unknown[] = [];
  const read: VideoClient['details'] = async (id, version, slot) => {
    calls.push([id, version, slot]);
    if (id === 'film') throw Error('version-unavailable');
    return { ...feature, id };
  };
  const detail = await refreshEditedVideo(movie, read);
  assert.equal(detail.id, 'independent');
  assert.deepEqual(calls, [['film', 'edition', 'owner'], ['independent', 'edition', 'owner']]);
  await assert.rejects(refreshEditedVideo(feature, read), /version-unavailable/);
  assert.equal(calls.length, 3);
  await assert.rejects(refreshEditedVideo(movie, async id => ({ ...await read(id), slotId: 'other' })), /version-unavailable/);
  await assert.rejects(refreshEditedVideo(movie, async id => ({ ...await read(id), versionId: 'other' })), /version-unavailable/);
  await assert.rejects(refreshEditedVideo(movie, async id => {
    assert.equal(id, 'film');
    throw Error('forbidden');
  }), /forbidden/);
});

test('detail actions keep the same order and toggle state across media and playback surfaces', () => {
  const item = { id: 'x', slotId: 's', title: 'Title', overview: '', seasons: [], played: false, favorite: true };
  const handlers = { add() {}, played() {}, favorite() {} };
  assert.deepEqual(videoActions(item, handlers).map(a => [a.key, a.icon, a.pressed]), [
    ['add', 'queue-add', undefined], ['favorite', 'heart-filled', true], ['played', 'check', false],
  ]);
  assert.deepEqual(videoActions(item, handlers, true).map(a => a.key), ['favorite']);
  assert.deepEqual(videoActions({ ...item, canSetPlayed: false }, handlers).map(a => a.key), ['add', 'favorite']);
  assert.deepEqual(videoActions({ ...item, missing: true }, handlers), []);
  assert.deepEqual(videoActions({ ...item, slotId: undefined }, handlers), []);
});

test('only a season with a known state and a server write target offers a played action', () => {
  const season = { id: 'real', name: 'Season 2', number: 2, played: true, canSetPlayed: true };
  const show = { id: 'show', title: 'The lagoon', slotId: 'viewer', overview: '', seasons: [season] };
  const action = seasonPlayedAction(show, 'real');
  assert.deepEqual([action?.slotId, action?.id, action?.played], ['viewer', 'real', true]);
  assert.equal(action?.label, message('home:markUnplayed'));
  assert.equal(seasonPlayedAction({ ...show, seasons: [{ ...season, played: false }] }, 'real')?.label, message('home:markPlayed'));
  assert.equal(seasonPlayedAction({ ...show, display: 'episodes' }, '2'), undefined);
  assert.equal(seasonPlayedAction({ ...show, canSetPlayed: false }, 'real'), undefined);
  assert.equal(seasonPlayedAction({ ...show, slotId: undefined }, 'real'), undefined);
  assert.equal(seasonPlayedAction({ ...show, seasons: [{ ...season, canSetPlayed: undefined }] }, 'real'), undefined);
  assert.equal(seasonPlayedAction({ ...show, seasons: [{ ...season, played: undefined }] }, 'real'), undefined);
});

test('work links keep provider identity, language and domain for both discovery and library details', () => {
  const provider = { slotId: 'discover', itemId: '7', pluginId: 'source-tmdb', serverName: 'Catalog', playable: false };
  const entry = {
    key: 'film', domain: 'movie' as const, title: 'The lagoon', overview: '', providerIds: { tmdb: '7' },
    cardSlotId: provider.slotId, cardServerName: provider.serverName, targetSlotId: provider.slotId, targetItemId: provider.itemId,
    playable: false, metadataOnlyFallback: true, playableSources: [], allSources: [provider],
    discoveryDetail: { id: '7', title: 'The lagoon', overview: '', duration: 0, position: 0, genres: ['Drama', 'Unknown'],
      genreItems: [{ name: 'Drama', id: '18' }], studios: [{ name: 'Ocean', id: '8' }] },
  };
  const detail = discoveryVideo(entry);
  assert.deepEqual(workTerms(detail).flatMap(group => group.terms.map(({ term, available }) => [term.kind, term.name, term.id, available])), [
    ['genre', 'Drama', '18', true], ['genre', 'Unknown', undefined, false], ['studio', 'Ocean', '8', true],
  ]);
  assert.ok(workTerms({ ...entry.discoveryDetail, slotId: 'library', seasons: [] }).every(group => group.terms.every(term => term.available)));
  const work = { kind: 'series' as const, id: '7', title: 'La côte', titleLanguage: 'fr-FR', overview: '', duration: 0, position: 0,
    providerIds: { tmdb: '7' }, playable: false };
  const next = discoveryWork(entry, work);
  assert.equal(next?.domain, 'series');
  assert.equal(next?.titleLanguage, 'fr-FR');
  assert.equal(next?.targetSlotId, provider.slotId);
  assert.notEqual(next?.key, discoveryWork(entry, { ...work, kind: 'movie' })?.key);
  assert.equal(discoveryWork(entry, { ...work, kind: 'track' }), undefined);
  assert.equal(discoveryWork({ ...entry, allSources: [] }, work), undefined);
});

test('cards, episode rows and the player share localized episode ranges and spoiler rules', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'zh-CN' });
  const item = { title: 'Winter', seasonNumber: 1, episodeNumber: 7, episodeNumberEnd: 8 };
  assert.deepEqual(episodeLabels(item), { number: '第 7–8 集', tag: '第 1 季 第 7–8 集', title: 'Winter' });
  assert.equal(episodeLabels({ ...item, seasonNumber: undefined }).tag, '第 7–8 集');
  assert.equal(episodeLabels({ ...item, title: '第7–8集' }).title, '');
  assert.equal(episodeLabels({ ...item, spoilerHidden: true }).title, '');
  assert.equal(episodeLabels({ ...item, episodeNumberEnd: 6 }).number, '第 7 集');
  const series = { ...item, seriesName: 'Horizon' };
  assert.equal(episodeHeading(series).text, 'Horizon · 第 1 季 第 7–8 集 Winter');
  assert.equal(episodeHeading({ ...series, spoilerHidden: true }).text, 'Horizon · 第 1 季 第 7–8 集');
  assert.equal(episodeHeading({ ...series, title: series.seriesName }).subtitle, '第 1 季 第 7–8 集');
  assert.equal(episodeHeading({ ...item, title: 'S01E07' }).text, '第 1 季 第 7–8 集');
  assert.equal(episodeHeading({ title: 'Winter' }).text, 'Winter');
  const card = { ...series, kind: 'episode' as const, id: 'one', overview: '', position: 0, duration: 123, playable: true, spoilerHidden: true };
  const caption = listMemberCaption({ card, index: 1, canMove: false, canRemove: true, firstCopyOnly: true, removal: 'all-copies' }, message);
  assert.equal(caption.text, 'Horizon · 第 1 季 第 7–8 集');
  assert.equal(caption.info, '2:03');
  assert.equal(caption.note, message('catalog:firstCopy'));
  assert.equal(JSON.stringify(caption).includes('Winter'), false);
  const detail = { ...series, id: 'one', type: 'episode' as const, overview: '', position: 0, duration: 123,
    versionId: 'v', chapters: [], versions: [], spoilerHidden: true };
  assert.deepEqual(mediaHeading(detail), mediaHeading(card));
  assert.equal(mediaHeading({ ...card, kind: 'movie' }).text, 'Winter');
});

test('only identical episode identifiers disappear beside the localized episode number', () => {
  const episode = { seasonNumber: 1, episodeNumber: 7 };
  const title = (title: string) => episodeTitle({ ...episode, title }, '第 7 集', '第 1 季 第 7 集');
  assert.equal(title('S01E07'), '');
  assert.equal(title('第1季 第7集'), '');
  assert.equal(title('第7集'), '');
  assert.equal(title('S01E07 · Winter'), 'S01E07 · Winter');
  assert.equal(title('S02E07'), 'S02E07');
  assert.equal(episodeTitle({ title: 'S01E07' }), 'S01E07');
});

test('playback recovery keeps plain identities and only offers a declared server transcode', () => {
  for (const id of ['cut_1', 'slot-2', 'bitrate:720000']) assert.equal(diagnosticId(id), id);
  for (const id of [null, 33, 'a'.repeat(129), 'https://server/video?token=secret', 'a\nb', '../private', 'User: secret', 'a.b.c', 'x\u202ee'])
    assert.equal(diagnosticId(id), undefined);
  const automatic = { id: 'adaptive', label: '', original: false, auto: true } as const;
  const abr = { ...automatic, deliveryKind: 'rendition' } as const;
  const transcode = { ...automatic, id: 'server-auto', deliveryKind: 'transcode' } as const;
  const stream = { playMethod: 'DirectPlay', qualities: [abr, transcode] };
  assert.equal(retryTranscode(stream, playbackFailure('media-format')), transcode);
  for (const reason of ['media-http-403', 'media-http-429', 'forbidden', 'unauthorized', 'playback-limit', 'expired'])
    assert.equal(retryTranscode(stream, playbackFailure(reason)), undefined);
  for (const patch of [{ qualities: [abr] }, { playMethod: 'Transcode' }, { protectedContent: true }, { isLive: true }])
    assert.equal(retryTranscode({ ...stream, ...patch }, playbackFailure('media-open')), undefined);
});

test('stream statistics distinguish the active server fallback from measured savings', () => {
  assert.deepEqual(streamMetrics(undefined), []);
  const fallback = streamMetrics(serverStreamFallback());
  assert.equal(fallback.length, 2);
  assert.match(fallback[0]![1], /server/);
  const measured = streamMetrics({ deliveryMode: 'client-proxy', retainedBytes: 640, strippedBytes: 360, strippedTracks: 2 }, 'en-US');
  assert.deepEqual(measured.slice(1).map(([, value]) => value), ['360', '640', '2', '36.0%']);
  const zeros = streamMetrics({ deliveryMode: 'server', retainedBytes: 0, strippedBytes: 0 }, 'en-US');
  assert.deepEqual(zeros.slice(1).map(([, value]) => value), ['0', '0']);
});

test('playback errors separate server refusals from decoder failures without exposing a URL or reason phrase', () => {
  assert.deepEqual(playbackFailure(new Error('media-http-403')), { status: '403' });
  assert.deepEqual(playbackFailure('plugin rejected: media-http-503'), { status: '503' });
  assert.equal(playbackFailure('media-http-200'), 'library:playError');
  assert.equal(playbackFailure('media-video-output'), 'diagnostics:videoFailed');
  assert.equal(playbackFailure(new RangeError('WebAssembly.Memory(): Out of memory')), 'player:memoryUnavailable');
  assert.equal(playbackFailure(new Error('Out of memory')), 'player:memoryUnavailable');
  assert.equal(playbackFailure(new Error('Failed to load', { cause: 'media-decoder-load' })), 'player:decoderUnavailable');
  assert.equal(playbackFailure(new Error('https://example.test/memory')), 'library:playError');
  assert.equal(playbackFailure('media-format'), 'library:unsupported');
  assert.equal(playbackFailure(new Error('forbidden')), 'library:forbidden');
  assert.equal(playbackFailure(new Error('unauthorized')), 'library:expired');
  assert.equal(playbackFailure('expired'), 'diagnostics:streamExpired');
  assert.equal(mediaFailureCode('media-http-403 reason'), undefined);
  assert.equal(mediaFailureCode('https://example.test/?token=media-http-401'), undefined);
  assert.doesNotMatch(playbackFailureText(new Error('https://example.test/?token=private'), true), /token|private/);
  assert.doesNotMatch(playbackFailureText(new Error('engine/src/player.ts taskId: private'), false), /player\.ts|private/);
  assert.notEqual(playbackFailureText('media-open', false), playbackFailureText('media-open', true));
  assert.match(playbackFailureText(new Error('media-http-429'), true), /HTTP 429/);
});

test('technical details localize ISO languages while keeping track names and transport identifiers intact', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'de-DE' });
  assert.equal(displayTrack({ kind: 'audio', index: 2, language: 'fre', codec: 'aac', channels: 6 }), 'Französisch · AAC · 6 Kanäle');
  assert.equal(displayTrack({ kind: 'subtitle', index: 4, title: 'Editorial {cut}', language: 'ja' }), 'Editorial {cut} · Japanisch');
  assert.equal(diagnosticValue('decoder', 'no'), 'Softwaredekodierung');
  assert.equal(diagnosticValue('color', 'limited'), 'Begrenzt');
  assert.deepEqual(mediaFacts({ ...feature.versions[0]!, container: 'mkv', videoCodec: 'hevc', bitrate: 2500000, dynamicRange: 'limited' }, 'de-DE'),
    ['MKV · HEVC', '3840 × 2160', '2,5 Mbps', 'Begrenzt']);
  assert.equal(diagnosticValue('color', 'bt.2020'), 'bt.2020');
  assert.equal(diagnosticValue('delivery', 'client-proxy'), 'Externer Proxy · client-proxy');
});

test('only actual tracks unlock search, with localized names, titles, native digits and full format metadata', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'zh-CN' });
  const tracks = Array.from({ length: 10 }, (_, n) => ({
    kind: 'subtitle' as const, index: n + 3, title: 'Narrátion ' + (n + 3),
    language: n === 9 ? 'ger' : 'fre', codec: n === 9 ? 'subrip' : 'srt', default: n === 9,
  }));
  const small = mediaTrackGroups(tracks.slice(1))[0]!;
  assert.equal(small.choices.length, 11);
  assert.equal(trackMenuOptions(small.choices, small.rows).searchKeywords, undefined);
  const group = mediaTrackGroups(tracks)[0]!;
  const menu = trackMenuOptions(group.choices, group.rows);
  assert.equal(menu.panelHint, 'SRT');
  assert.equal(displayTrack(menu.choices.find(row => row.value === 12)!), 'Narrátion 12 · 德语 · 默认');
  const hits = (query: string) => searchChoices(menu.choices, query, menu.searchKeywords).results.map(row => row.value);
  for (const query of ['Narration １２', 'ger ١٢', 'German SRT', '德语 ۱۲', '默认']) assert.deepEqual(hits(query), [12], query);
  assert.deepEqual(hits('2'), []);
  assert.deepEqual(hits('français 3'), [3]);
  assert.deepEqual(hits('French 3'), [3]);
  assert.equal(searchChoices(menu.choices, '  ', menu.searchKeywords).searching, false);
  assert.equal(searchChoices(menu.choices, '3').results, menu.choices);
  const unknown = mediaTrackGroups(tracks.map(track => ({ ...track, language: 'ger', codec: undefined })))[0]!;
  assert.equal(trackMenuOptions(unknown.choices, unknown.rows).panelHint, undefined);
  const surround = mediaTrackGroups(tracks.map(track => ({ ...track, kind: 'audio', codec: 'aac', channels: 6 })))[0]!;
  assert.equal(trackMenuOptions(surround.choices, surround.rows).panelHint, 'AAC · 6 声道');
  const partial = mediaTrackGroups(tracks.map(track => ({ ...track, kind: 'audio', codec: 'aac' })))[0]!;
  assert.equal(trackMenuOptions(partial.choices, partial.rows).panelHint, undefined);
});

test('track labels localize server defaults without losing named editions', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'zh-CN' });
  const audio = { kind: 'audio' as const, index: 1, language: 'ger', title: 'German', codec: 'eac3', channelLayout: '5.1' };
  assert.deepEqual(describeTrack(audio), { label: '德语', detail: 'EAC3 · 5.1' });
  const [sound, captions] = mediaTrackGroups([
    { ...audio, index: 33 }, { ...audio, index: 34, default: true },
    { kind: 'subtitle', index: 8, language: 'es-419', title: 'es-419.Latin American', codec: 'srt', default: true },
    { kind: 'subtitle', index: 12, language: 'pt-BR', title: 'pt-BR.Brazilian', codec: 'ass', external: true },
  ]);
  assert.equal(sound!.shared, 'EAC3 · 5.1');
  assert.deepEqual(sound!.rows.map(row => [row.label, row.note]), [['德语 · 轨道 33', ''], ['德语 · 轨道 34', '默认']]);
  assert.equal(displayTrack(sound!.choices[0]!), '自动 · 德语 · 轨道 34');
  assert.equal(displayTrack(sound!.choices[2]!), '德语 · 轨道 34 · EAC3 · 5.1 · 默认');
  assert.equal(captions!.shared, undefined);
  assert.deepEqual(captions!.choices.map(row => row.value), [-2, -1, 8, 12]);
  assert.equal(displayTrack(captions!.choices[0]!), '自动');
  assert.deepEqual(captions!.rows.map(row => row.note), ['SRT · 默认', 'ASS · 外挂']);
  const [longList] = mediaTrackGroups(['jpn', 'eng', 'ger', 'fre', 'spa', 'kor', 'cht', 'chs'].map((language, index) =>
    ({ kind: 'subtitle', index: index + 10, language })), {
    uiLocale: 'zh-CN', audioLanguage: 'original', subtitleLanguage: 'follow-ui', subtitleMode: 'Default',
  });
  assert.deepEqual(longList!.choices.map(row => row.value), [-2, -1, 17, 16, 10, 11, 12, 13, 14, 15]);
  assert.deepEqual(longList!.rows.map(row => row.value), [10, 11, 12, 13, 14, 15, 16, 17]);
  const edition = {
    ...feature.versions[0]!, tracks: [
      { ...audio, index: 33 }, { ...audio, index: 34, default: true }, { ...audio, index: 45 },
      { kind: 'subtitle' as const, index: 7, language: 'eng' },
    ],
  };
  // An unrecognized decoder track prevents advertising one format for the entire menu.
  const labels = audioTrackLabels([{ index: 34 }, { index: 33 }, { index: 7 }], edition);
  assert.deepEqual([...labels.keys()], [34, 33]);
  assert.deepEqual(labels.get(34), { label: '德语 · 轨道 34', subtitle: 'EAC3 · 5.1 · 默认' });
  const known = audioTrackLabels([{ index: 34 }, { index: 33 }], edition);
  assert.deepEqual(known.get(34), { label: '德语 · 轨道 34', subtitle: 'EAC3 · 5.1 · 默认', shared: 'EAC3 · 5.1', note: '默认' });
  assert.equal(describeTrack({ ...audio, title: 'German Commentary' }).label, '德语 · German Commentary');
  assert.deepEqual(describeTrack({ kind: 'audio', index: 1, codec: 'aac', channelLayout: 'stereo' }),
    { label: 'AAC · 2 声道', detail: '' });
  assert.deepEqual(describeTrack({ ...audio, title: '5.1ch Audio' }), { label: '德语 · 5.1', detail: 'EAC3' });
  assert.deepEqual(describeTrack({ ...audio, title: '2.0ch Audio', channelLayout: 'stereo' }),
    { label: '德语 · 2 声道', detail: 'EAC3' });
  assert.equal(describeTrack({ ...audio, title: '5.1ch Audio · Director' }).label, '德语 · 5.1ch Audio · Director');
  const sub = { kind: 'subtitle' as const, index: 3, language: 'chi', codec: 'subrip' };
  for (const title of ['Simplified', 'Chinese Simplified', 'zh-Hans.Simplified', '简体']) {
    assert.deepEqual(describeTrack({ ...sub, title }), { label: '简体中文', detail: 'SRT' });
  }
  assert.equal(describeTrack({ ...sub, title: 'Traditional' }).label, '繁体中文');
  assert.deepEqual(describeTrack({ ...sub, title: 'CHS', language: undefined }), { label: '简体中文', detail: 'SRT' });
  assert.deepEqual(describeTrack({ ...sub, title: 'cht (SRT)' }), { label: '繁体中文', detail: 'SRT' });
  assert.equal(describeTrack({ ...sub, title: '繁體' }).label, '繁体中文');
  assert.equal(describeTrack({ ...sub, title: '简日双语' }).label, '简日双语');
  assert.equal(describeTrack({ ...sub, title: 'Traditional · Team A' }).label, 'Traditional · Team A');
  assert.equal(describeTrack({ ...sub, language: 'ara', title: 'Arabic (SUBRIP)' }).label, '阿拉伯语');
  assert.equal(describeTrack({ ...sub, language: 'ara', title: 'Team B (SUBRIP)' }).label, 'Team B (SUBRIP)');
  assert.equal(describeTrack({ ...sub, language: 'jpn', title: 'Forced', forced: true }).label, '日语 · 强制');
  assert.equal(describeTrack({ ...sub, language: 'und', title: 'Simplified' }).label, 'Simplified');
});

const feature: LibraryMovie = { id: 'film', slotId: 'owner', versionId: 'edition', type: 'movie', title: 'Feature',
  overview: '', position: 0, duration: 300, chapters: [], versions: [{ id: 'edition', name: 'Festival', position: 0, duration: 300,
    chapters: [], partCount: 3, width: 3840, height: 2160, dynamicRange: 'HDR10' }] };
const part = (id: string) => ({ id, kind: 'video' as const, playable: true, title: id, overview: '', position: 0, duration: 30 });
test('ordered video playback filters mixed pages and reauthorizes the exact next occurrence', async () => {
  const member = (index: number, patch: Partial<SourceListMember['card']>): SourceListMember => ({
    card: { ...part('film'), ...patch }, index, entryId: 'film', canMove: false, canRemove: false,
    firstCopyOnly: false, removal: 'single',
  });
  const choice = member(3, { versionId: 'edition' });
  const page: SourceMediaList = { id: 'list', kind: 'playlist', title: 'Order', editable: false, next: 4, total: 9,
    entries: [member(0, { kind: 'movie', versionId: 'first' }), member(1, { kind: 'track' }), choice] };
  const tail = { ...page, next: null, entries: [member(4, { versionId: 'edition' }), member(5, { missing: true }),
    member(6, { kind: 'channel' }), member(7, { playable: false }), member(8, { kind: 'episode', id: 'second' })] };
  const result = await playlistSequence(page, choice, async n => n ? tail : page, () => true, 'video');
  assert.ok(result);
  assert.equal(result.start, 1);
  assert.deepEqual(result.cards.map(card => card.id), ['film', 'film', 'film', 'second']);
  const order = { slotId: 'owner', index: result.start, entries: result.cards };
  const repeated = nextPlaylistVideo(order)!;
  assert.equal(repeated.index, 2);
  assert.equal(order.index, 1);
  assert.equal(await playlistVideoDetail(repeated, async (...request) => {
    assert.deepEqual(request, ['film', 'edition', 'owner']);
    return feature;
  }), feature);
  for (const patch of [{ id: 'other' }, { versionId: 'different' }, { slotId: 'guest' }, { missing: true }]) {
    await assert.rejects(playlistVideoDetail(repeated, async () => ({ ...feature, ...patch })), /configuration-changed/);
  }
  const last = nextPlaylistVideo(repeated)!;
  assert.equal(nextPlaylistVideo(last), undefined);
  await assert.rejects(playlistVideoDetail(last, async (...request) => {
    assert.deepEqual(request, ['second', undefined, 'owner']);
    throw new Error('forbidden');
  }), /forbidden/);
});
test('sound badges follow the chosen audio stream and fall back to the edition default', () => {
  const edition = { ...feature.versions[0]!, tracks: [
    { kind: 'audio', index: 0, codec: 'aac' },
    { kind: 'subtitle', index: 1, codec: 'srt' },
    { kind: 'audio', index: 4, title: 'Dolby Atmos', codec: 'truehd', default: true },
    { kind: 'audio', index: 9, language: 'eng' },
  ] as const };
  assert.deepEqual(mediaBadges(edition, 0), ['4K', 'HDR10', 'AAC']);
  assert.deepEqual(mediaBadges(edition, 9), ['4K', 'HDR10']);
  for (const index of [undefined, 1, 23]) assert.deepEqual(mediaBadges(edition, index), ['4K', 'HDR10', 'Atmos']);
});

test('subtitle titles follow the edition and the exact available stream indices', () => {
  const movie: LibraryMovie = { ...feature, versions: [{ ...feature.versions[0]!, tracks: [
    { kind: 'subtitle', index: 4, title: 'Team A' }, { kind: 'subtitle', index: 5, title: 'Team B', hearingImpaired: true, codec: 'subrip' },
    { kind: 'subtitle', index: 7, language: 'ger', forced: true }, { kind: 'subtitle', index: 8, language: 'eng' },
  ] }] };
  const stream = { mediaSourceId: 'edition', subtitleIndices: [5, 6, 7, 8],
    subtitleTracks: [{ index: 6, title: 'Team C' }, { index: 9, title: 'Unavailable' }] };
  const labels = subtitleTrackLabels(movie, stream);
  assert.deepEqual([...labels.keys()], [6, 5, 7]);
  assert.equal(displayTrack(labels.get(5)!), 'Team B · SDH · SRT');
  assert.equal(labels.get(7)!.label, describeTrack(movie.versions[0]!.tracks![2]!).label);
  const other = subtitleTrackLabels(movie, { ...stream, mediaSourceId: 'other' });
  assert.deepEqual([...other.keys()], [6]);
  assert.equal(other.get(6)!.label, 'Team C');
});

test('external trailers have distinct actions and only accept credential-free HTTPS URLs', () => {
  assert.deepEqual(trailerLinks([
    { url: 'https://Example.test:443/one' }, { url: 'https://example.test/one' },
    { url: 'https://example.test/two', title: '   ' }, { url: 'https://example.test/three', title: ' Full preview ' },
    { url: 'http://example.test/unsafe' }, { url: 'https://name:secret@example.test/private' }, { url: '/unresolved' },
  ], 'Preview'), [
    { url: 'https://example.test/one', title: 'Preview 1' }, { url: 'https://example.test/two', title: 'Preview 2' },
    { url: 'https://example.test/three', title: 'Full preview' },
  ]);
  assert.deepEqual(trailerLinks([{ url: 'https://example.test' }], 'Preview'), [{ url: 'https://example.test/', title: 'Preview' }]);
});

test('cinema planning requests only continuation metadata and resolves each step on its own turn', async () => {
  const calls: string[] = [];
  const client: VideoClient = {
    videoExtras: async (slot, id, kind) => {
      calls.push([slot, id, kind].join('/'));
      return { entries: kind === 'intros' ? [part('bumper')] : [part('second'), part('third')], next: null };
    },
    details: async (id, _, slotId) => { calls.push(id); return { ...feature, slotId, id }; },
  };
  const plan = await videoPlan(client, feature, 0, true);
  assert.deepEqual(calls, ['owner/edition/parts', 'owner/film/intros']);
  assert.deepEqual(plan.map(step => step.id), ['bumper', 'film', 'second', 'third']);
  assert.equal((await resolveVideoStep(client, feature, plan[0]!)).id, 'bumper');
  assert.equal((await resolveVideoStep(client, feature, plan[1]!)).versionId, 'edition');
  assert.deepEqual(calls.slice(2), ['bumper']);
  const resume = await videoPlan(client, feature, 38, true);
  assert.deepEqual(resume.map(step => step.position), [38, 0, 0]);
  assert.deepEqual(calls.slice(3), ['owner/edition/parts']);
  const clip = await videoPlan(client, { ...feature, isSupplement: true }, 0, true);
  assert.deepEqual(clip.map(step => step.id), ['film', 'second', 'third']);
  assert.deepEqual(calls.slice(4), ['owner/edition/parts']);
  assert.deepEqual(mediaBadges(feature.versions[0]), ['4K', 'HDR10']);
});

test('continuations use the selected catalog record and recheck the requested edition when opened', async () => {
  const movie = { ...feature, versionItemId: 'independent' };
  const entries = [{ ...part('second'), versionId: 'second-cut' }, part('third')];
  const client: VideoClient = {
    videoExtras: async (...args) => {
      assert.deepEqual(args, ['owner', 'independent', 'parts']);
      return { entries, next: null };
    },
    details: async id => ({ ...feature, id, versionId: 'other' }),
  };
  const steps = await videoPlan(client, movie, 42, true);
  assert.deepEqual(steps.map(step => [step.id, step.version, step.position]),
    [['film', 'edition', 42], ['second', 'second-cut', 0], ['third', undefined, 0]]);
  await assert.rejects(resolveVideoStep(client, movie, steps[1]!), /unsupported/);
  for (const page of [{ entries, next: 2 }, { entries, total: 3, next: null },
    { entries: [part('independent'), part('third')], next: null }]) {
    await assert.rejects(videoPlan({ ...client, videoExtras: async () => page }, movie, 0, false), /parts/);
  }
});

test('a standard source can page both ordered lists without preauthorizing later playback', async () => {
  const calls: string[] = [];
  const client: VideoClient = {
    async videoExtras(slot, id, kind, offset = 0) {
      calls.push([slot, id, kind, offset].join('/'));
      return { entries: [part(kind + offset)], start: offset, total: 2, next: offset ? null : 1 };
    },
    async details() { return assert.fail('A playback plan must not authorize later steps'); },
  };
  const steps = await videoPlan(client, feature, 0, true);
  assert.deepEqual(steps.map(row => row.id), ['intros0', 'intros1', 'film', 'parts0', 'parts1']);
  assert.deepEqual(calls, ['owner/edition/parts/0', 'owner/edition/parts/1', 'owner/film/intros/0', 'owner/film/intros/1']);
  for (const invalid of [{ start: 0 }, { total: 3 }, { next: 1 }, { next: 3 }, { entries: [] }]) {
    await assert.rejects(videoPlan({ ...client, async videoExtras(...args) {
      const page = await client.videoExtras(...args);
      return page.start ? { ...page, ...invalid } : page;
    } }, feature, 0, true), /parts/);
  }
  calls.length = 0;
  await assert.rejects(videoPlan(client, feature, 0, true, false, () => !calls.length), /cancelled/);
  assert.deepEqual(calls, ['owner/edition/parts/0']);
});

test('a failed continuation retries in place without offering to replay the first file', () => {
  const intro = { role: 'intro' as const, id: 'leader', position: 0 };
  const later = { role: 'part' as const, id: 'second', position: 0 };
  assert.equal(videoStartFailure(Error('parts')).fallback, 'main');
  assert.equal(videoStartFailure(Error('request'), intro).fallback, 'skip');
  assert.equal(videoStartFailure(Error('parts'), later).fallback, undefined);
  assert.equal(videoStartFailure(Error('request'), later).problem, 'diagnostics:networkFailed');
  for (const step of [intro, later]) {
    assert.equal(videoStartFailure(Error('forbidden'), step).problem, 'library:forbidden');
    assert.equal(videoStartFailure(Error('unauthorized'), step).problem, 'library:expired');
    assert.equal(videoStartFailure(Error('configuration-changed'), step).fallback, undefined);
  }
});

test('missing parts require a decision and a fallback plays exactly the selected edition', async () => {
  const client: VideoClient = { videoExtras: async () => ({ entries: [part('only')], next: null }), details: async () => feature };
  await assert.rejects(videoPlan(client, feature, 30, true), /parts/);
  assert.deepEqual(await videoPlan(client, feature, 30, true, true), [{ role: 'main', id: 'film', version: 'edition', position: 30 }]);
  assert.equal(finishTime(0, 0, 'en-US', 0), undefined);
  assert.equal(finishTime(50, 50, 'en-US', 0), undefined);
  const show = { id: 'show', title: 'A', overview: '', seasons: [{ id: 'specials', name: 'Extras', number: 0 }, { id: 'first', name: 'One', number: 1 }] };
  assert.equal(firstSeasonId(show), 'first');
  assert.equal(firstSeasonId({ ...show, display: 'episodes' }), undefined);
});

test('alias editors only save changes to the effective server name', () => {
  const initial = sourceAlias({ serverName: 'Media Center' });
  assert.equal(initial.value, '');
  assert.equal(initial.changed('  '), false);
  assert.equal(initial.changed(' Media Center '), false);
  assert.equal(initial.changed('Home'), true);
  const edited = sourceAlias({ serverName: 'Home', reportedServerName: 'Media Center' });
  assert.equal(edited.value, 'Home');
  assert.equal(edited.original, 'Media Center');
  assert.equal(edited.changed(' Home  '), false);
  assert.equal(edited.changed(''), true);
  assert.equal(edited.changed(' Media Center '), true);
});

test('account pickers keep identities distinct even when a server name already contains the ordinal', () => {
  const slots = [{ slotId: 'private-a', serverName: 'Home', username: 'Ava' },
    { slotId: 'private-b', serverName: 'Home', username: 'Ava' },
    { slotId: 'private-c', serverName: 'Home · Ava · 1' }];
  const choices = accountChoices(slots, 'en-US');
  assert.deepEqual(choices.map(choice => choice.value), slots.map(slot => slot.slotId));
  assert.deepEqual(choices.map(choice => choice.label), ['Home · Ava · 2', 'Home · Ava · 3', 'Home · Ava · 1']);
  assert.deepEqual(sourceLabels(slots, 'en-US'), choices.map(choice => choice.label));
  const target = { kind: 'slot', slotId: 'private-b', discovery: false } as const;
  assert.deepEqual(sourceRemovalReview(target, slots, 'en-US').accounts, [{ ...choices[1], index: 1 }]);
  assert.deepEqual(sourceRemovalReview('all', slots, 'en-US').accounts.map(account => account.label), choices.map(choice => choice.label));
  const name = sourceNames(slots, 'en-US');
  assert.equal(name({ ...slots[1]! }), 'Home · Ava · 3');
  assert.equal(name(slots[1]!, 'badge'), '2');
  assert.equal(name(slots[2]!, 'badge'), '3');
  assert.deepEqual(sourceBadge([slots[0]!, slots[0]!, slots[2]!], name), {
    marks: [{ rank: '1', symbol: undefined }, { rank: '3', symbol: undefined }], stacked: false,
    title: '1 · Home · Ava · 2\n3 · Home · Ava · 1',
  });
  const many = sourceBadge(slots, name);
  assert.equal(many.stacked, true);
  assert.deepEqual(many.marks.map(mark => mark.rank), ['1', '2', '3']);
  assert.equal(many.title.split('\n').length, 3);
  const numbered = Array.from({ length: 12 }, (_, i) => ({ slotId: String(i), serverName: 'Media ' + i,
    pluginId: i % 2 ? 'one' : 'two' }));
  const labels = sourceNames(numbered, 'en-US', [{ id: 'one', sourceMark: 'app' }]);
  assert.deepEqual(sourceBadge([numbered[1]!, numbered[11]!], labels).marks,
    [{ rank: '2', symbol: 'app' }, { rank: '12', symbol: 'app' }]);
  assert.equal(sourceNames([...slots].reverse())(slots[2]!, 'badge'), '1');
  assert.equal(name({ slotId: 'other', serverName: 'Cinema' }), 'Cinema');
  const automatic = { slotId: 'auto', serverName: 'Gallery (example.org)', address: 'https://example.org/' };
  const aliased = { ...automatic, slotId: 'named', serverName: 'Studio (example.org)', reportedServerName: automatic.serverName };
  const badges = sourceNames([automatic, aliased]);
  assert.equal(badges(automatic, 'compact'), 'Gallery');
  assert.equal(badges(automatic), 'Gallery (example.org)');
  assert.equal(badges(aliased, 'compact'), aliased.serverName);
  const another = { ...automatic, slotId: 'other', serverName: 'Gallery (other.org)', address: 'https://other.org/' };
  assert.equal(sourceNames([automatic, another])(automatic, 'badge'), '1');
  assert.equal(sourceNames([automatic, another])(another, 'badge'), '2');
  assert.deepEqual(accountChoices(slots.slice(0, 2), 'ar-EG').map(choice => choice.label),
    ['Home · Ava · ١', 'Home · Ava · ٢']);
});

test('playback source choices distinguish accounts, separate records and the parent of an episode', () => {
  const first = { slotId: 'owner', pluginId: 'test', serverName: 'Home', username: 'Ava', title: 'Original', itemId: 'series', playable: true };
  const alternate = { ...first, itemId: 'other', title: 'Broadcast' };
  const second = { ...first, slotId: 'guest', username: 'Bob' };
  const menu = playbackSourceChoices([first, alternate, second], { ...feature, type: 'episode', seriesId: alternate.itemId });
  assert.deepEqual(menu.choices.map(option => option.label), ['Home · Ava · Original', 'Home · Ava · Broadcast', 'Home · Bob']);
  assert.equal(menu.selected, menu.choices[1]!.value);
  assert.equal(menu.target(menu.selected!), undefined);
  assert.equal(menu.target(menu.choices[0]!.value), first);
  assert.equal(menu.target(menu.choices[2]!.value), second);
  const duplicates = playbackSourceChoices([first, { ...alternate, title: first.title }], {
    slotId: 'owner', id: 'series', title: 'Series', overview: '', seasons: [],
  }, 'en-US');
  assert.deepEqual(duplicates.choices.map(option => option.label), ['Home · Ava · Original · 1', 'Home · Ava · Original · 2']);
  assert.equal(duplicates.selected, duplicates.choices[0]!.value);
});

test('season labels are localized once and a flat queue keeps its order beyond the current season', async t => {
  const original = i18n.language;
  t.after(async () => { await i18n.changeLanguage(original); });
  await applyLocaleEnvironment({ uiLocale: 'en-US' });
  const seasons = [{ id: 'one', name: '第 1 季', number: 1 }, { id: 'two', name: 'Horizon · 第 2 季（Winter）', number: 2 }];
  const detail = { id: 'show', title: 'Horizon', overview: '', seasons, display: 'episodes' as const };
  assert.equal(seasonHeading(seasons[0]!, detail.title).text, 'Season 1');
  assert.deepEqual(seasonHeading(seasons[1]!, detail.title), {
    label: 'Season 2', caption: 'Winter', text: 'Season 2 · Winter',
  });
  assert.equal(seasonHeading({ id: 'arc', name: 'Horizon · Origin' }, detail.title).text, 'Origin');
  assert.equal(seasonHeading({ id: 'one', name: 'Special Ops', number: 1 }, 'Starlight').text, 'Season 1 · Special Ops');
  assert.equal(seasonHeading({ id: 'two', name: 'Starlightfall', number: 2 }, 'Starlight').caption, 'Starlightfall');
  assert.equal(seasonHeading({ id: 'arc', name: 'Special Ops', number: 0 }, 'Starlight').caption, 'Special Ops');
  assert.equal(seasonHeading({ id: 'arc', name: 'Specials · Behind the Scenes', number: 0 }, 'Starlight').caption, 'Behind the Scenes');
  assert.equal(seasonHeading({ id: 'one', name: 'Season 10', number: 1 }, 'Starlight').caption, 'Season 10');
  const movie: LibraryMovie = { ...feature, id: 'a', type: 'episode', seriesId: detail.id, seasonId: 'one', episodeNumber: 1 };
  const first = { ...movie, seriesName: detail.title };
  const second = { ...first, id: 'b', seasonId: 'two' };
  const episodes = [first, second];
  const reads: (string | undefined)[] = [];
  const client = {
    seriesSeasons: async () => detail,
    seasonEpisodes: async (_: string, season?: string) => { reads.push(season); return episodes; },
  };
  const context = await playbackEpisodes(client, movie);
  assert.ok(context);
  assert.deepEqual(episodeSeasons(context, movie).current?.rows, [first]);
  assert.deepEqual(episodeSeasons(context, second).current?.rows, [second]);
  assert.equal((await followingEpisode(client, movie, context))?.next.id, second.id);
  await playbackEpisodes({ ...client, seriesSeasons: async () => ({ ...detail, display: 'seasons' as const }) }, movie);
  assert.deepEqual(reads, [undefined, 'one']);
});

test('autoplay discards another account’s queue and stops scanning empty seasons when dismissed', async () => {
  const current: LibraryMovie = { ...feature, id: 'one', type: 'episode', seriesId: 'show', seasonId: 's1', seasonNumber: 1 };
  const entry = { ...current, seriesName: 'Horizon' };
  const detail = { id: 'show', slotId: 'owner', title: 'Horizon', overview: '',
    seasons: [1, 2, 3].map(number => ({ id: 's' + number, name: String(number), number })) };
  const other = { detail: { ...detail, slotId: 'other' }, seasonId: 's1',
    episodes: [entry, { ...entry, id: 'other-only' }] };
  const owner = new AbortController();
  const reads: string[] = [];
  const client = {
    async seriesSeasons(id: string, slot?: string, _selection?: unknown, signal?: AbortSignal) {
      assert.equal(slot, 'owner');
      assert.equal(signal, owner.signal);
      reads.push(id);
      return detail;
    },
    async seasonEpisodes(_id: string, season?: string, slot?: string, signal?: AbortSignal) {
      assert.equal(slot, 'owner');
      assert.equal(signal, owner.signal);
      reads.push(season!);
      if (season === 's1') return [entry];
      if (season === 's2') owner.abort(Error('dismissed'));
      return [];
    },
  };
  await assert.rejects(followingEpisode(client, current, other, owner.signal), /dismissed/);
  assert.deepEqual(reads, ['show', 's1', 's2']);
  await assert.rejects(followingEpisode(client, current, other, owner.signal), /dismissed/);
  assert.deepEqual(reads, ['show', 's1', 's2']);
  await assert.rejects(playbackEpisodes({ ...client, seriesSeasons: async () => other.detail }, current), /response/);
});

test('episode transitions skip unavailable files and resolve the target season before changing provider', async () => {
  const movie: LibraryMovie = { ...feature, id: 'one', type: 'episode', seriesId: 'home', seasonNumber: 1, episodeNumber: 1 };
  const entry = { ...movie, seriesName: 'Show' };
  const show = { id: 'away', title: 'Show', overview: '', seasons: [
    { id: 'first', name: 'One', number: 1 }, { id: 'second', name: 'Two', number: 2 },
  ] };
  const client = {
    seriesSeasons: async () => show,
    seasonEpisodes: async (_: string, season?: string) => season === 'second'
      ? [{ ...entry, seriesId: show.id, seasonNumber: 2, id: 'next' }] : [{ ...entry, seriesId: show.id, id: 'copy' }],
    details: async (id: string, _: string | undefined, slotId?: string) => ({ ...movie, id, slotId, seriesId: show.id }),
  };
  const target = { itemId: show.id, slotId: 'other', pluginId: 'test', serverName: 'Two', playable: true };
  const resolved = await resolveEpisodeSource(client, movie, target);
  assert.ok(resolved.movie);
  assert.equal(resolved.movie.id, 'copy');
  assert.equal(resolved.movie.slotId, target.slotId);
  const missing = await resolveEpisodeSource(client, { ...movie, episodeNumber: 3 }, target);
  assert.equal(missing.movie, undefined);
  assert.equal(missing.detail.id, 'away');
  assert.equal(missing.episodes[0]?.id, 'copy');
  const result = await followingEpisode(client, movie, {
    detail: show, seasonId: 'first', episodes: [entry, { ...entry, id: 'unavailable', missing: true, episodeNumber: 2 }],
  });
  assert.equal(result?.next.id, 'next');
  assert.equal(result?.seasonId, 'second');
  const hubs = [{ slotId: 'owner', capabilities: ['crossSourceSyncHub'] }];
  assert.equal(watchHistoryTarget({ ...movie, providerIds: { tmdb: '1' } }, hubs, []), 'owner');
  assert.equal(watchHistoryTarget({ ...movie, providerIds: { anilist: '1' } }, hubs, []), undefined);
  assert.equal(watchHistoryTarget({ ...movie, providerIds: { imdb: 'tt221' } }, [], []), undefined);
  const origin = { ...movie, slotId: 'owner', providerIds: { imdb: 'tt221' } };
  const available = [{ slotId: origin.slotId, capabilities: [] }, { slotId: 'hub', capabilities: ['crossSourceSyncHub'] }];
  for (const unavailable of [true, false]) {
    const route = { originSlotId: origin.slotId, targetSlotId: 'hub', candidates: [{ slotId: 'hub', label: 'Home', unavailable }] };
    assert.equal(watchHistoryTarget(origin, available, [route]), unavailable ? undefined : 'hub');
    assert.equal(watchHistoryTarget(origin, available.slice(1), [route]), undefined);
    assert.equal(watchHistoryTarget(origin, available.slice(0, 1), [route]), undefined);
    assert.equal(watchHistoryTarget(origin, available, [{ ...route, candidates: [] }]), undefined);
  }
});

test('switching episode order follows a unique external ID and the target edition bookmark', async () => {
  const target = { itemId: 'target', slotId: 'alternate', pluginId: 'test', serverName: 'Alt', playable: true };
  const movie: LibraryMovie = { ...feature, type: 'episode', seriesId: 'origin', seasonNumber: 1, episodeNumber: 3,
    providerIds: { tmdb: '30', imdb: 'tt30' } };
  const show = { id: 'target', title: 'Target', overview: '', seasons: [
    { id: 'one', name: 'One', number: 1 }, { id: 'arc', name: 'Story arc', number: 5 },
  ] };
  const conflicting = { ...movie, id: 'same-number', seriesName: 'Target', seriesId: 'target', seasonId: 'one',
    providerIds: { tmdb: '30', imdb: 'tt31' } };
  const grouped = { ...conflicting, id: 'grouped', seasonNumber: 5, seasonId: 'arc', episodeNumber: 37,
    providerIds: { tmdb: '30', imdb: 'TT30' } };
  const requests: (string | undefined)[] = [];
  let rows: LibraryEpisode[] = [conflicting, grouped];
  const client = {
    seriesSeasons: async () => show,
    seasonEpisodes: async (_: string, season?: string) => {
      requests.push(season);
      return rows.filter(row => !season || row.seasonId === season);
    },
    details: async (id: string, _: string | undefined, slotId?: string) => {
      requests.push(id);
      return { ...movie, id, slotId, seriesId: show.id, providerIds: rows.find(row => row.id === id)?.providerIds,
        position: 58, versionId: 'target-cut' };
    },
  };
  const result = await resolveEpisodeSource(client, movie, target);
  assert.deepEqual(requests, [undefined, 'arc', 'grouped']);
  assert.deepEqual(result.episodes, [grouped]);
  assert.equal(result.movie?.position, 58);
  assert.equal(result.movie?.versionId, 'target-cut');
  // A cancelled server switch cannot start its next request or publish a
  // bookmark, even if the previous source method ignores cancellation.
  for (let stop = 0; stop <= 4; stop++) {
    const owner = new AbortController();
    let reads = 0;
    function observe(signal?: AbortSignal) {
      assert.equal(signal, owner.signal);
      if (++reads === stop) owner.abort(Error('left edition'));
    }
    if (!stop) owner.abort(Error('left edition'));
    await assert.rejects(resolveEpisodeSource({
      async seriesSeasons(_id, _slot, _selection, signal) { observe(signal); return show; },
      async seasonEpisodes(_id, season, _slot, signal) { observe(signal); return season ? [grouped] : rows; },
      async details(_id, _version, _slot, _reveal, _selection, signal) { observe(signal); return result.movie!; },
    }, movie, target, undefined, [], undefined, owner.signal), /left edition/);
    assert.equal(reads, stop);
  }
  rows = [conflicting, { ...grouped, missing: true }];
  assert.equal((await resolveEpisodeSource(client, movie, target)).movie, undefined);
  rows = [grouped, { ...grouped, id: 'duplicate' }];
  assert.equal((await resolveEpisodeSource(client, movie, target)).movie, undefined);
  assert.deepEqual(requests.slice(3), [undefined, 'one', undefined, 'one']);
  const episode = { ...movie, providerIds: undefined };
  rows = [conflicting];
  const dvd = { ...target, episodeOrder: { kind: 'dvd' as const } };
  const changedOrder = await resolveEpisodeSource(client, episode, dvd, { kind: 'absolute' });
  assert.equal(changedOrder.movie, undefined);
  assert.equal(changedOrder.episodes[0]?.id, conflicting.id);
  assert.equal((await resolveEpisodeSource(client, episode, dvd)).movie, undefined);
  assert.equal((await resolveEpisodeSource(client, episode, target, { kind: 'dvd' })).movie, undefined);
  const origin = { ...dvd, slotId: 'first', itemId: 'origin' };
  const from = { ...episode, slotId: origin.slotId };
  assert.equal((await resolveEpisodeSource(client, from, dvd, undefined, [origin])).movie?.id, conflicting.id);
  assert.equal((await resolveEpisodeSource(client, from, dvd, undefined, [{ ...origin, itemId: 'different' }])).movie, undefined);
  assert.equal((await resolveEpisodeSource(client, from, dvd, { kind: 'absolute' }, [origin])).movie, undefined);
  assert.equal((await resolveEpisodeSource(client, movie, { ...target, episodeOrder: { kind: 'group', id: 'other' } },
    { kind: 'group', id: 'mine' })).movie, undefined);
  const combined = { ...conflicting, episodeNumber: 2, episodeNumberEnd: 3, id: 'double' };
  rows = [combined];
  assert.equal((await resolveEpisodeSource(client, episode, target)).movie?.id, 'double');
  rows = [conflicting, { ...conflicting, episodeNumber: 2, id: 'first-half' }];
  assert.equal((await resolveEpisodeSource(client, { ...episode, episodeNumber: 2, episodeNumberEnd: 3 }, target)).movie?.id, 'first-half');
  rows = [conflicting, combined];
  assert.equal((await resolveEpisodeSource(client, episode, target)).movie?.id, 'same-number');
  const changed = await resolveEpisodeSource({ ...client, details: async (...args: Parameters<typeof client.details>) =>
    ({ ...await client.details(...args), providerIds: { imdb: 'tt97' } }) }, episode, target);
  assert.equal(changed.movie, undefined);
  assert.equal(changed.episodes[0]?.id, 'same-number');
  const transferred = await resolveEpisodeSource({ ...client, details: async (...args: Parameters<typeof client.details>) =>
    ({ ...await client.details(...args), seriesId: 'another-series' }) }, episode, target);
  assert.equal(transferred.movie, undefined);
  rows = [grouped];
  const refreshed = await resolveEpisodeSource({ ...client, seasonEpisodes: async (_: string, season?: string) =>
    season ? [{ ...grouped, providerIds: { tmdb: '31' } }] : rows }, movie, target);
  assert.equal(refreshed.movie, undefined);
  assert.equal(refreshed.seasonId, 'arc');
  assert.equal(refreshed.episodes[0]?.providerIds?.tmdb, '31');
});
