import assert from 'node:assert/strict';
import test from 'node:test';
import { connectEmby, playbackTypes } from '../../packages/plugins/source-emby/catalog.mjs';

const root = 'https://library.invalid/prefix/emby/';
const movie = '123', session = 'ps-1', token = 'TESTKEY';
const file = {
  Id: 'src-1', Protocol: 'File', Container: 'mkv', ETag: 'tag-7', SupportsDirectPlay: true, SupportsDirectStream: true,
  MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 }],
};
const stream = { ...file, SupportsDirectPlay: false };
const signed = { DirectStreamUrl: '/Videos/123/custom.mkv?sig=test%2bkey%20value' };
const hls = { SupportsTranscoding: true, TranscodingSubProtocol: 'hls', TranscodingUrl: '/Videos/123/master.m3u8?sig=test' };
const encode = { ...stream, ...hls, Id: 'first', SupportsDirectStream: false };
const staticQuery = '?Static=true&mediaSourceId=src-1&deviceId=dev-1&api_key=TESTKEY&Tag=tag-7';

async function fixture(sources: object[], policy?: { EnablePlaybackRemuxing?: boolean; EnableAudioPlaybackTranscoding?: boolean; EnableVideoPlaybackTranscoding?: boolean }) {
  const calls: { url: URL; method: string; body: Record<string, unknown> }[] = [];
  const client = await connectEmby({
    address: root, username: 'viewer', password: '', deviceId: 'dev-1', version: '1.0.0',
    loginSnapshot: { AccessToken: token, User: { Id: 'viewer', Policy: policy } },
    transport: async (input, init) => {
      const url = new URL(String(input));
      assert.ok(url.href.startsWith(root));
      assert.equal(new Headers(init?.headers).get('X-Emby-Token'), token);
      assert.ok(!url.href.includes(token));
      calls.push({ url, body: JSON.parse(String(init?.body ?? '{}')), method: init?.method ?? 'GET' });
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({ PlaySessionId: session, MediaSources: sources });
      return new Response(null, { status: 204 });
    },
  });
  return { client, calls };
}

test('Emby reports Transcode for a remux delivered via TranscodingUrl and retains local video copy', async () => {
  const { client, calls } = await fixture([{ ...encode, TranscodeReasons: 5 }]);
  const plan = await client.prepare(movie, 0, [], true);
  assert.equal(plan.playMethod, 'DirectStream');
  await client.update(plan.id, 'start', 0, false);
  await client.update(plan.id, 'progress', 15, false);
  await client.update(plan.id, 'stop', 21, true);
  const reports = calls.filter(r => r.url.pathname.includes('/Sessions/Playing'));
  assert.deepEqual(reports.map(r => [r.body.PlaySessionId, r.body.PlayMethod]), Array(3).fill([session, 'Transcode']));
  assert.equal(calls.at(-1)?.method, 'DELETE');
});

test('empty part metadata is resolved only by matching read-only media information', async () => {
  const paths: string[] = [];
  let probe: object[] = [];
  const entry = { ...file, ItemId: movie, Size: 0, RunTimeTicks: 0 };
  const client = await connectEmby({
    address: root, username: 'viewer', password: '', deviceId: 'dev-1', version: '1.0.0',
    loginSnapshot: { AccessToken: token, User: { Id: 'viewer' } },
    async transport(input, init) {
      const url = new URL(String(input));
      paths.push((init?.method ?? 'GET') + ' ' + url.pathname + url.search);
      if (url.pathname.endsWith('/Users/viewer/Items/' + movie)) return Response.json({
        Id: movie, Type: 'Movie', Name: 'A second part', MediaType: 'Video', MediaSources: [entry],
      });
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({ MediaSources: probe });
      return new Response(null, { status: 404 });
    },
  });
  const measured = { ...entry, Size: 10000, RunTimeTicks: 6600000000, CanDownload: true };
  probe = [{ ...measured, Id: 'unrelated', RunTimeTicks: 1800000000 }, measured];
  const part = await client.details(movie);
  assert.equal(part.duration, 660);
  assert.equal(part.versions[0]!.duration, 660);
  assert.equal(part.versions[0]!.downloadable, false);
  assert.deepEqual(paths.filter(path => path.includes('PlaybackInfo')), ['GET /prefix/emby/Items/123/PlaybackInfo?UserId=viewer']);
  for (const mismatch of [[{ ...measured, Id: 'other' }], [{ ...measured, ItemId: 'other' }],
    [{ ...measured, ETag: 'changed' }], [{ ...measured, RequiresOpening: true }], [measured, measured]]) {
    probe = mismatch;
    assert.equal((await client.details(movie)).duration, 0);
  }
  const prior = paths.length;
  entry.RunTimeTicks = 1200000000;
  assert.equal((await client.details(movie)).duration, 120);
  assert.ok(paths.every(path => path.startsWith('GET ')));
  assert.ok(!paths.slice(prior).some(path => path.includes('PlaybackInfo')));
});

// PlaybackInfo variants compared with the Android 3.5.82 video player.
// Keep wire PlayMethod separate from the host's track-selection strategy.
for (const [label, sources, path, sourceId, method] of [
  ['static MKV', [file], 'Videos/123/stream.mkv' + staticQuery, file.Id, 'DirectStream'],
  ['signed direct URL', [{ ...file, ...signed }], signed.DirectStreamUrl.slice(1), file.Id, 'DirectStream'],
  ['signed direct stream only', [{ ...stream, ...signed }], signed.DirectStreamUrl.slice(1), file.Id, 'DirectStream'],
  ['direct stream only', [stream], 'Videos/123/stream.mkv' + staticQuery, file.Id, 'DirectStream'],
  ['HLS only', [encode], hls.TranscodingUrl.slice(1), encode.Id, 'Transcode'],
  ['direct stream before HLS', [{ ...stream, ...signed, ...hls }], signed.DirectStreamUrl.slice(1), file.Id, 'DirectStream'],
  ['later direct edition', [encode, { ...file, ...signed }], signed.DirectStreamUrl.slice(1), file.Id, 'DirectStream'],
  ['M4V uses MP4', [{ ...file, Container: 'm4v' }], 'Videos/123/stream.mp4' + staticQuery, file.Id, 'DirectStream'],
  ['preselected StreamUrl', [{ ...file, StreamUrl: 'https://cdn.invalid/movie?sig=test' }], 'https://cdn.invalid/movie?sig=test', file.Id, 'Transcode'],
] as const) {
  test('Emby Android video negotiation: ' + label, async () => {
    const { client, calls } = await fixture([...sources]);
    const result = await client.prepare(movie, 10, [], true);
    assert.equal(result.url, new URL(path, root).href);
    assert.equal(result.id, session);
    assert.equal(result.mediaSourceId, sourceId);
    assert.equal(result.playMethod, label === 'static MKV' || label === 'M4V uses MP4' ? 'DirectPlay' : method);
    await client.update(result.id, 'start', 10, false, undefined, false, 300, { volume: 46, muted: false });
    await client.update(result.id, 'progress', 12, false, undefined, false, 300, { volume: 42, muted: true });
    await client.update(result.id, 'stop', 17, true);
    assert.equal(calls[0]?.url.searchParams.get('StartTimeTicks'), '100000000');
    assert.equal(calls[0]?.url.searchParams.has('MediaSourceId'), false);
    assert.deepEqual(calls.slice(1, 4).map(c => c.url.pathname.slice(new URL(root).pathname.length)),
      ['Sessions/Playing', 'Sessions/Playing/Progress', 'Sessions/Playing/Stopped']);
    for (const { body } of calls.slice(1, 4)) {
      assert.equal(body.PlayMethod, method);
      assert.equal(body.PlaySessionId, session);
      assert.equal(body.MediaSourceId, sourceId);
      assert.equal(body.AudioStreamIndex, 1);
    }
    assert.equal(calls[3]?.body.PositionTicks, 170000000);
    assert.deepEqual(calls.slice(1, 4).map(({ body }) => body.RunTimeTicks), [3000000000, 3000000000, undefined]);
    assert.deepEqual(calls.slice(1, 4).map(({ body }) => [body.VolumeLevel, body.IsMuted]), [[46, false], [42, true], [42, true]]);
    if (method === 'DirectStream') assert.equal(calls.length, 4);
    else {
      assert.equal(calls[4]?.method, 'DELETE');
      assert.equal(calls[4]?.url.searchParams.get('PlaySessionId'), session);
    }
  });
}

test('Emby retains only the current on-demand session clock and updates an initial estimate', async () => {
  const { client, calls } = await fixture([file]);
  const play = async () => client.prepare(movie, 0, playbackTypes, true);
  const first = await play();
  await client.update(first.id, 'start', 0, false, undefined, false, Infinity);
  await client.update(first.id, 'progress', 1, false, undefined, false, 600);
  await client.update(first.id, 'progress', 2, false, undefined, false, 660.125);
  await client.update(first.id, 'progress', 3, true);
  await client.update(first.id, 'stop', 3, true);
  const second = await play();
  await client.update(second.id, 'start', 4, false, undefined, false, 1);
  await client.update(second.id, 'stop', 4, true);
  assert.deepEqual(calls.filter(call => call.url.pathname.includes('/Sessions/Playing')).map(call => call.body.RunTimeTicks),
    [undefined, 6000000000, 6601250000, 6601250000, undefined, undefined, undefined]);
});

test('Emby keeps explicit versions, requested bitrates and decoder support ahead of source preference', async () => {
  const { client, calls } = await fixture([encode, { ...file, ...signed, ...hls }]);
  const pinned = await client.prepare(movie, 0, [], true, { mediaSourceId: encode.Id });
  assert.equal(pinned.mediaSourceId, encode.Id);
  assert.equal(pinned.playMethod, 'Transcode');
  assert.equal(calls[0]?.url.searchParams.get('MediaSourceId'), encode.Id);
  const lower = await client.prepare(movie, 0, [], true, { mediaSourceId: file.Id, qualityId: 'bitrate:720000' });
  assert.equal(lower.url, new URL(hls.TranscodingUrl.slice(1), root).href);
  assert.equal(lower.selectedQualityId, 'bitrate:720000');
  await assert.rejects(client.prepare(movie, 0, [], true, { mediaSourceId: 'missing' }), /unsupported/);
  const limited = await fixture([{ ...file, Id: 'incompatible', MediaStreams: [{ Type: 'Video', Codec: 'unsupported' }] }, stream]);
  assert.equal((await limited.client.prepare(movie, 0, [], true)).mediaSourceId, stream.Id);
});

test('Emby preserves signed paths, rebases proxy prefixes and rejects invalid playback addresses', async () => {
  const path = '/emby/Videos/123/custom.mkv';
  const local = await fixture([{ ...stream, DirectStreamUrl: path }]);
  assert.equal((await local.client.prepare(movie, 0, [], true)).url, root + 'Videos/123/custom.mkv?api_key=' + token);
  const remote = await fixture([{ ...stream, DirectStreamUrl: 'https://cdn.invalid/Videos/123/index.m3u8?key=opaque' }]);
  const playlist = await remote.client.prepare(movie, 0, [], true);
  assert.equal(playlist.url, 'https://cdn.invalid/Videos/123/index.m3u8?key=opaque');
  assert.equal(playlist.isHls, true);
  assert.equal(playlist.extension, 'm3u8');
  const adaptive = await fixture([{ ...stream, StreamUrl: 'https://cdn.invalid/auto.m3u8?sig=server' }]);
  const auto = await adaptive.client.prepare(movie, 0, [], true, { qualityId: 'auto' });
  assert.equal(auto.selectedQualityId, 'auto');
  assert.equal(auto.playMethod, 'Transcode');
  assert.equal(auto.url, 'https://cdn.invalid/auto.m3u8?sig=server');
  for (const DirectStreamUrl of ['../../outside', '//cdn.invalid/a', 'file:///path', 'https://u:p@cdn.invalid/a']) {
    const { client, calls } = await fixture([{ ...stream, DirectStreamUrl }]);
    await assert.rejects(client.prepare(movie, 0, [], true), /response/);
    assert.equal(calls.length, 1);
  }
});

test('Emby recognizes original container routes without changing signed bytes or the wire play method', async () => {
  const path = '/emby/Videos/123/original.mkv?MediaSourceId=src-1&api_key=TESTKEY&Tag=a%2bb';
  const { client, calls } = await fixture([{ ...file, DirectStreamUrl: path }]);
  const result = await client.prepare(movie, 0, [], true);
  assert.equal(result.playMethod, 'DirectPlay');
  assert.equal(result.url, root + path.slice('/emby/'.length));
  await client.update(session, 'start', 1, false);
  assert.equal(calls[1]?.body.PlayMethod, 'DirectStream');
});

test('Emby ignores undelivered source indices and limits rewind captions to the chosen stream', async () => {
  const sparse = await fixture([{ Id: file.Id, SupportsDirectPlay: true, FullSubtitleStreamIndex: 4, MediaStreams: [
    { Type: 'Subtitle', Index: 3, IsForced: true }, { Type: 'Subtitle', Index: 4, Language: 'fra' },
  ] }]);
  // A URL with no track-capable decoder or sidecars must not enable rewind captions.
  await assert.rejects(sparse.client.prepare(movie, 0, [], false), /unsupported/);
  assert.equal(sparse.calls.length, 0);
  const system = await sparse.client.prepare(movie, 0, playbackTypes, false);
  assert.deepEqual(system.subtitleIndices, []);
  assert.equal(system.rewindSubtitles, undefined);
  const media = { ...file, FullSubtitleStreamIndex: 5, MediaStreams: [...file.MediaStreams,
    { Type: 'Subtitle', Codec: 'srt', Index: 5, DeliveryMethod: 'Embed' },
    { Type: 'Subtitle', Codec: 'pgssub', Index: 8, DeliveryMethod: 'Embed', IsForced: true },
    { Type: 'Subtitle', Codec: 'ass', Index: 11, IsExternal: true, IsForced: true,
      DeliveryUrl: '/emby/Videos/123/src-1/Subtitles/11/0/Stream.ass' },
  ] };
  const original = await fixture([media]);
  const raw = await original.client.prepare(movie, 0, [], true, { preferSeparateSubtitles: true });
  assert.deepEqual(raw.subtitleIndices, [5, 8, 11]);
  assert.deepEqual(raw.rewindSubtitles, { fullIndex: 5, forcedIndices: [8, 11] });
  assert.equal(raw.externalSubtitles[0]?.url, root + 'Videos/123/src-1/Subtitles/11/0/Stream.ass?api_key=' + token);
  assert.equal(original.calls.length, 1);
  const DirectStreamUrl = '/Videos/123/stream.mkv?Static=false&SubtitleStreamIndex=8&SubtitleMethod=Embed&sig=a%2bb';
  const remux = await fixture([{ ...media, DirectStreamUrl }]);
  const result = await remux.client.prepare(movie, 0, [], true, { subtitleStreamIndex: 8 });
  assert.equal(result.url, root + DirectStreamUrl.slice(1));
  assert.deepEqual(result.subtitleIndices, [8, 11]);
  assert.equal(result.rewindSubtitles, undefined);
  assert.equal(result.subtitleIndex, 8);
  assert.equal(remux.calls.length, 1);
  const offered = media.MediaStreams.map(track => track.Index === 8 ? {
    ...track, DeliveryMethod: 'External', DeliveryUrl: '/Videos/123/src-1/Subtitles/8/0/Stream.sup',
  } : track);
  const supplied = await fixture([{ ...media, MediaStreams: offered, DirectStreamUrl: DirectStreamUrl.replace('Static=false&', '') }]);
  const selected = await supplied.client.prepare(movie, 0, [], true);
  assert.equal(selected.playMethod, 'DirectStream');
  assert.equal(selected.subtitleIndex, 8);
  assert.deepEqual(selected.subtitleIndices, [8, 11]);
  assert.deepEqual(selected.externalSubtitles.map(track => track.index), [11]);
  const progressive = await fixture([{ ...media, MediaStreams: offered, DirectStreamUrl: '/Videos/123/stream.mkv?SubtitleStreamIndex=8' }]);
  const baked = await progressive.client.prepare(movie, 0, [], true);
  assert.deepEqual(baked.subtitleIndices, []);
  assert.deepEqual(baked.externalSubtitles, []);
  const encoded = await fixture([{ ...media, StreamUrl: '/Videos/123/master.m3u8?SubtitleStreamIndex=8&SubtitleMethod=Encode&sig=a%2bb' }]);
  const fixed = await encoded.client.prepare(movie, 0, [], true, { subtitleStreamIndex: 8, preferSeparateSubtitles: true });
  assert.deepEqual(fixed.subtitleIndices, []);
  assert.deepEqual(fixed.externalSubtitles, []);
  assert.equal(encoded.calls.length, 2);
  const retry = encoded.calls[1]!.url.searchParams;
  assert.equal(retry.get('MediaSourceId'), file.Id);
  assert.equal(retry.get('SubtitleStreamIndex'), '-1');
  assert.equal(retry.get('AlwaysBurnInSubtitleWhenTranscoding'), 'false');
  assert.doesNotMatch(retry.toString(), /secondary|preferSeparate/i);
});

test('Emby moves from original to copy, video encode and full encode, with no edition or seek drift', async () => {
  const { client, calls } = await fixture([{ ...file, ...signed, ...hls }]);
  const options = { mediaSourceId: file.Id, audioStreamIndex: 1, subtitleStreamIndex: -1 };
  let result = await client.prepare(movie, 17.25, [], true, options);
  assert.deepEqual(result.recovery?.alternatives, ['remux', 'video', 'full']);
  for (const [id, video, audio, remaining] of [
    ['remux', null, null, ['video', 'full']], ['video', 'false', null, ['full']], ['full', 'false', 'false', []],
  ] as const) {
    await client.update(result.id, 'start', 17.25, true);
    result = await client.prepare(movie, 17.25, [], true, { ...options, recoveryId: id });
    const query = calls.at(-1)!.url.searchParams;
    assert.equal(query.get('MediaSourceId'), file.Id);
    assert.equal(query.get('AudioStreamIndex'), '1');
    assert.equal(query.get('SubtitleStreamIndex'), '-1');
    assert.equal(query.get('StartTimeTicks'), '172500000');
    assert.equal(query.get('EnableDirectPlay'), 'false');
    assert.equal(query.get('EnableDirectStream'), 'false');
    assert.equal(query.get('AllowVideoStreamCopy'), video);
    assert.equal(query.get('AllowAudioStreamCopy'), audio);
    assert.deepEqual(result.recovery?.alternatives, remaining);
    assert.equal(result.url, root + hls.TranscodingUrl.slice(1));
  }
  await client.update(result.id, 'stop', 17.25, true);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 3);
  assert.equal(calls.filter(call => call.url.pathname.endsWith('/Stopped')).length, 3);
});

test('Emby honors server copy exclusions, policy, selected quality and stream protection', async () => {
  for (const [extra, expected] of [['', ['video', 'full']], ['&AllowVideoStreamCopy=false', ['full']],
    ['&allowaudiostreamcopy=0', ['full']], ['&AllowVideoStreamCopy=false&allowAudioStreamCopy=false', []]] as const) {
    const { client } = await fixture([{ ...encode, TranscodingUrl: hls.TranscodingUrl + extra }]);
    const prepared = await client.prepare(movie, 0, [], true, { qualityId: 'bitrate:720000' });
    assert.deepEqual(prepared.recovery?.alternatives, expected);
    assert.equal(prepared.selectedQualityId, 'bitrate:720000');
  }
  const sources = [{ ...file, ...hls }];
  const locked = await fixture(sources);
  assert.deepEqual((await locked.client.prepare(movie, 0, [], true, { qualityId: 'original' })).recovery?.alternatives, []);
  await assert.rejects(locked.client.prepare(movie, 0, [], true, { recoveryId: 'unknown' }), /unsupported/);
  const restricted = await fixture(sources, { EnablePlaybackRemuxing: false });
  assert.deepEqual((await restricted.client.prepare(movie, 0, [], true)).recovery?.alternatives, []);
  await assert.rejects(restricted.client.prepare(movie, 0, [], true, { recoveryId: 'video' }), /unsupported/);
  const noAudio = await fixture(sources, { EnableAudioPlaybackTranscoding: false });
  assert.deepEqual((await noAudio.client.prepare(movie, 0, [], true)).recovery?.alternatives, ['remux', 'video']);
  const live = await fixture([{ ...file, ...hls, IsInfiniteStream: true }]);
  assert.equal((await live.client.prepare(movie, 0, [], true)).recovery, undefined);
});

test('Emby retains MOV originals and normalizes GUIDs only for matching supplied original routes', async () => {
  for (const [fileName, extension] of [['film.mp4', 'mp4'], ['film.mov', 'mov'], ['film.m4v', 'mp4']]) {
    const { client } = await fixture([{ ...file, Container: 'mov,mp4,m4a,3gp', Path: '/library/' + fileName }]);
    assert.equal(new URL((await client.prepare(movie, 0, [], true)).url).pathname, '/prefix/emby/Videos/123/stream.' + extension);
  }
  const compact = 'a'.repeat(32), dashed = 'AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA';
  const path = '/Videos/' + compact + '/stream.mkv?Static=true&MediaSourceId=' + compact + '&api_key=TESTKEY&Tag=a%2bb';
  const { client } = await fixture([{ ...file, Id: dashed, DirectStreamUrl: path }]);
  const prepared = await client.prepare(dashed, 0, [], true, { mediaSourceId: compact });
  assert.equal(prepared.playMethod, 'DirectPlay');
  assert.equal(prepared.url, root + path.slice(1));
  assert.equal(prepared.mediaSourceId, dashed);
});
