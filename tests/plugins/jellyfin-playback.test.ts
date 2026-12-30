import assert from 'node:assert/strict';
import test from 'node:test';
import { connectJellyfin, playbackTypes } from '../../packages/plugins/source-jellyfin/catalog.mjs';

const movie = 'a'.repeat(32), edition = 'b'.repeat(32), session = 'c'.repeat(32);
const address = 'https://library.invalid/prefix', token = 'fixture.key';
const file = {
  Id: movie, Protocol: 'File', Container: 'mkv', SupportsDirectPlay: true, SupportsDirectStream: true,
  MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 }],
};
const remux = { ...file, SupportsDirectPlay: false };
const hls = { SupportsTranscoding: true, TranscodingSubProtocol: 'hls',
  TranscodingUrl: '/Videos/' + movie + '/master.m3u8?sig=Keep%2bthis%20query' };

function segmentLength(body: Record<string, unknown>) {
  const profile = body.DeviceProfile as { TranscodingProfiles: { SegmentLength: number }[] };
  return profile.TranscodingProfiles[0]?.SegmentLength;
}

async function fixture(sources: object[], listed: object[] = sources, alternate?: object, pinned?: object) {
  const calls: { url: URL; method: string; body: Record<string, unknown> }[] = [];
  const client = await connectJellyfin({
    address, username: 'viewer', password: '', deviceId: 'player', version: '1.0.0',
    loginSnapshot: { AccessToken: token, User: { Id: 'd'.repeat(32) } },
    transport: async (input, init) => {
      const url = new URL(String(input));
      assert.ok(url.href.startsWith(address + '/'));
      assert.ok(new Headers(init?.headers).get('Authorization')?.includes('Token="' + token + '"'));
      assert.ok(!url.href.includes(token));
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ url, body, method: init?.method ?? 'GET' });
      if (url.pathname.endsWith('/Items/' + movie)) return Response.json({
        Id: movie, Name: 'Film', Type: 'Movie', MediaSources: listed, UserData: { PlaybackPositionTicks: 150000000 },
      });
      if (url.pathname.endsWith('/Items/' + edition)) return Response.json({ Id: edition, Name: 'Alternate' });
      if (url.pathname.endsWith('/PlaybackInfo')) {
        if (alternate && body.AlwaysBurnInSubtitleWhenTranscoding === false) return Response.json(alternate);
        if (pinned && body.MediaSourceId === edition) return Response.json(pinned);
        return Response.json({ PlaySessionId: session, MediaSources: sources });
      }
      return new Response(null, { status: 204 });
    },
  });
  return { client, calls };
}

test('Jellyfin keeps the server job attached on every report for a video copy through TranscodingUrl', async () => {
  const url = hls.TranscodingUrl + '&transcodeReasons=ContainerNotSupported&TranscodeReasons=AudioCodecNotSupported';
  const { client, calls } = await fixture([{ ...remux, ...hls, SupportsDirectStream: false, TranscodingUrl: url }]);
  const plan = await client.prepare(movie, 0, [], true);
  assert.equal(plan.playMethod, 'DirectStream');
  assert.ok(plan.url.includes('sig=Keep%2bthis%20query'));
  await client.update(plan.id, 'start', 0, false);
  await client.update(plan.id, 'progress', 15, false);
  await client.update(plan.id, 'stop', 21, true);
  const reports = calls.filter(r => r.url.pathname.includes('/Sessions/Playing'));
  assert.deepEqual(reports.map(r => [r.body.PlaySessionId, r.body.PlayMethod]), Array(3).fill([session, 'Transcode']));
  assert.equal(calls.at(-1)?.method, 'DELETE');
  for (const suffix of ['&AllowVideoStreamCopy=false', '&TranscodeReasons=VideoLevelNotSupported', '&SubtitleMethod=Encode&SubtitleStreamIndex=3', '&TranscodeReasons=UnknownReason']) {
    const forced = await fixture([{ ...remux, ...hls, SupportsDirectStream: false, TranscodingUrl: url + suffix }]);
    assert.equal((await forced.client.prepare(movie, 0, [], true)).playMethod, 'Transcode');
  }
});

const dialogue = { Type: 'Subtitle', Codec: 'ass', Index: 5, Title: 'Dialogue' };
const signs = { Type: 'Subtitle', Codec: 'pgssub', Index: 12, Title: 'Signs' };
const tracks = [dialogue, signs].map(track => ({ ...track, DeliveryMethod: 'External',
  DeliveryUrl: '/Videos/' + movie + '/' + edition + '/Subtitles/' + track.Index + '/0/Stream.' +
    (track.Codec === 'ass' ? 'ass' : 'pgssub') + '?sig=One%2btwo%20three' }));

test('Jellyfin requests the SAMI document reader only for ordinary session URLs', async () => {
  const uri = (i: number) => '/Videos/' + movie + '/' + edition + '/Subtitles/' + i + '/0/Stream.';
  const captions = ['Show.smi', 'Show.SAMI', 'Signed.smi', 'Direct.smi', 'Other.smi'].map((Path, i) => ({
    Type: 'Subtitle', Codec: 'sami', Index: i + 2, Path, IsExternal: true, IsExternalUrl: i === 3,
    DeliveryMethod: 'External', DeliveryUrl: uri(i + 2) + 'sami' +
      (i === 2 ? '?sig=a%2bb%20c' : i === 4 ? '?ApiKey=different' : '?ApiKey=' + token),
  }));
  const { client } = await fixture([{ ...file, Id: edition, MediaStreams: [...file.MediaStreams, ...captions] }]);
  const stream = await client.prepare(movie, 0, [], true, { subtitleStreamIndex: 2 });
  assert.deepEqual(stream.externalSubtitles.map(t => [t.format, t.url]), [
    ['sami', address + uri(2) + 'smi?ApiKey=' + token],
    ['vtt', address + uri(3) + 'vtt?ApiKey=' + token],
    ...captions.slice(2).map(t => ['sami', address + t.DeliveryUrl]),
  ]);
  assert.equal(stream.subtitleIndex, 2);
});

test('subtitle URLs cannot override the negotiated item, edition, track or format through query aliases', async () => {
  const prefix = '/Videos/' + movie + '/' + edition + '/Subtitles/';
  const captions = ['?ItemId=' + edition, '?inDex=3&index=2', '?Format=srt', '?MediaSourceId=' + movie,
    '?format=', '?Index=7&Format=vtt&ItemId=' + movie].map((query, i) => ({
    Type: 'Subtitle', Index: i + 2, Codec: 'vtt', IsExternal: true, DeliveryMethod: 'External',
    DeliveryUrl: prefix + (i + 2) + '/Stream.vtt' + query,
  }));
  captions.push({ ...captions[0]!, Index: 8, DeliveryUrl: '/Items/' + movie + '/' + movie + '/Subtitles/8/Stream.vtt' });
  const { client } = await fixture([{ ...file, Id: edition, MediaStreams: [...file.MediaStreams, ...captions] }]);
  const stream = await client.prepare(movie, 0, [], true);
  assert.deepEqual(stream.subtitleIndices, [7]);
});

test('Jellyfin reuses original streams and sends no local subtitle preferences on the wire', async () => {
  const { client, calls } = await fixture([{ ...file, Id: edition, MediaStreams: [...file.MediaStreams, ...tracks] }]);
  const stream = await client.prepare(movie, 0, [], true, { preferSeparateSubtitles: true, subtitleStreamIndex: 12 });
  assert.equal(stream.playMethod, 'DirectPlay');
  assert.deepEqual(stream.subtitleIndices, [5, 12]);
  assert.deepEqual(stream.externalSubtitles, []);
  assert.equal(stream.subtitleIndex, 12);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.SubtitleStreamIndex, 12);
  assert.doesNotMatch(JSON.stringify(calls[0]?.body), /secondary|preferSeparate/i);
});

test('manifest-only subtitles keep the first authorization on an adaptive reopen', async () => {
  const { client, calls } = await fixture([{ ...remux, ...hls, Id: edition, SupportsDirectStream: false }]);
  const stream = await client.prepare(movie, 13.5, [], true, { mediaSourceId: edition, preferSeparateSubtitles: true });
  assert.equal(stream.id, session);
  assert.equal(stream.isHls, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.body.MediaSourceId, edition);
  assert.equal(calls[0]?.body.SubtitleStreamIndex, undefined);
});

test('an untyped sidecar index alone never replaces direct playback or its account-selected audio', async () => {
  const placeholder = { Type: 'Subtitle', IsExternal: true, Index: 12 };
  const first = { ...file, Id: edition, DefaultAudioStreamIndex: 2, MediaStreams: [...file.MediaStreams,
    { Type: 'Audio', Index: 2, Codec: 'aac' }, dialogue, placeholder] };
  const alternate = { PlaySessionId: 'e'.repeat(32), MediaSources: [{ ...first,
    MediaStreams: [...first.MediaStreams.slice(0, -1), { ...tracks[1], IsExternal: true }] }] };
  const { client, calls } = await fixture([first], [], alternate);
  const stream = await client.prepare(movie, 20, [], true);
  assert.equal(stream.id, session);
  assert.equal(stream.audioIndex, 2);
  assert.equal(stream.subtitlePairLimit, 'delivery');
  assert.deepEqual(stream.subtitleIndices, [5]);
  assert.equal(calls.length, 1);
  for (const options of [{ preferSeparateSubtitles: true }, { subtitleStreamIndex: 12 }]) {
    const restored = await fixture([first], [], alternate);
    const paired = await restored.client.prepare(movie, 20, [], true, options);
    assert.deepEqual(paired.subtitleIndices, [5, 12]);
    assert.equal(paired.id, alternate.PlaySessionId);
    assert.equal(restored.calls.length, 2);
    assert.equal(restored.calls[1]?.body.MediaSourceId, edition);
  }
});

test('Jellyfin only exposes the selected Embed in a remux, and never burns a separately loaded track', async () => {
  const source = { ...remux, Id: edition, DefaultSubtitleStreamIndex: 12, MediaStreams: [
    ...file.MediaStreams, { ...dialogue, DeliveryMethod: 'Embed' }, { ...signs, DeliveryMethod: 'Embed' },
  ] };
  const { client } = await fixture([source]);
  const embedded = await client.prepare(movie, 0, [], true);
  const query = new URL(embedded.url).searchParams;
  assert.equal(query.get('SubtitleStreamIndex'), '12');
  assert.equal(query.get('SubtitleMethod'), 'Embed');
  assert.equal(query.get('SubtitleCodec'), 'pgssub');
  assert.deepEqual(embedded.subtitleIndices, [12]);
  assert.deepEqual(embedded.subtitleTracks, [{ index: 12, title: 'Signs' }]);
  const external = await fixture([{ ...source, MediaStreams: [...file.MediaStreams, ...tracks] }]);
  const separate = await external.client.prepare(movie, 0, [], true, { subtitleStreamIndex: 5 });
  assert.equal(new URL(separate.url).searchParams.get('SubtitleStreamIndex'), '-1');
  assert.deepEqual(separate.subtitleIndices, [5, 12]);
  assert.equal(separate.subtitleIndex, 5);
  assert.equal(external.calls.length, 1);
});

const burned = { ...remux, ...hls, Id: edition, SupportsDirectStream: false, DefaultSubtitleStreamIndex: 12,
  TranscodingUrl: hls.TranscodingUrl + '&subtitleMethod=Encode&subtitleStreamIndex=12',
  MediaStreams: [...file.MediaStreams, ...tracks] };
const secondSession = 'e'.repeat(32);
const unburned = { ...burned, DefaultSubtitleStreamIndex: -1, TranscodingUrl: hls.TranscodingUrl };

test('Jellyfin resolves an unknown edition before accepting a server-side subtitle override', async () => {
  const pinned = { PlaySessionId: secondSession, MediaSources: [unburned] };
  const { client, calls } = await fixture([burned], [], undefined, pinned);
  const stream = await client.prepare(movie, 3.5, [], true, { subtitleStreamIndex: -1 });
  assert.deepEqual(calls.map(({ body }) => [body.MediaSourceId, body.SubtitleStreamIndex, body.StartTimeTicks]),
    [[undefined, -1, 35000000], [edition, -1, 35000000]]);
  assert.equal(stream.id, secondSession);
  assert.equal(stream.mediaSourceId, edition);
  assert.equal(stream.url, address + unburned.TranscodingUrl);
  await client.update(stream.id, 'start', 3.5, false, { subtitle: -1 });
  assert.equal(calls.at(-1)?.body.PlaySessionId, secondSession);
  const changed = await fixture([burned], [], undefined, { ...pinned, MediaSources: [file] });
  await assert.rejects(changed.client.prepare(movie, 3.5, [], true, { subtitleStreamIndex: -1 }), /unsupported/);
  assert.equal(changed.calls.length, 2);
});

test('Jellyfin can recover an explicitly paired edition when no burner is available for the first profile', async () => {
  const second = { PlaySessionId: secondSession, MediaSources: [unburned] };
  const { client, calls } = await fixture([], [], second);
  const request = { preferSeparateSubtitles: true, subtitleStreamIndex: 5 };
  const stream = await client.prepare(movie, 3, [], true, { ...request, mediaSourceId: edition });
  assert.equal(stream.id, secondSession);
  assert.equal(stream.subtitleIndex, 5);
  assert.deepEqual(stream.subtitleIndices, [5, 12]);
  assert.deepEqual(calls.map(call => [call.body.MediaSourceId, call.body.SubtitleStreamIndex]), [[edition, 5], [edition, -1]]);
  const unpinned = await fixture([], [], second);
  await assert.rejects(unpinned.client.prepare(movie, 3, [], true, request), /unsupported/);
  assert.equal(unpinned.calls.length, 1);
});

test('Jellyfin retries an automatic burn with one pinned, unburned session and two authorized resources', async () => {
  const { client, calls } = await fixture([burned], [], { PlaySessionId: secondSession, MediaSources: [file, unburned] });
  const stream = await client.prepare(movie, 17.5, [], true);
  assert.equal(stream.subtitlePairLimit, undefined);
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.body.MediaSourceId, undefined);
  const second = calls[1]!.body;
  assert.equal(second.MediaSourceId, edition);
  assert.equal(second.StartTimeTicks, 175000000);
  assert.equal(second.SubtitleStreamIndex, -1);
  assert.equal(second.AlwaysBurnInSubtitleWhenTranscoding, false);
  const profile = second.DeviceProfile as { SubtitleProfiles: { Method: string }[] };
  assert.ok(profile.SubtitleProfiles.length && profile.SubtitleProfiles.every(track => track.Method === 'External'));
  assert.deepEqual(profile.SubtitleProfiles.filter(track => 'Format' in track && track.Format === 'dvdsub'),
    [{ Format: 'dvdsub', Method: 'External', Container: 'mks' }]);
  assert.equal(stream.id, secondSession);
  assert.equal(stream.mediaSourceId, edition);
  assert.equal(stream.url, address + hls.TranscodingUrl);
  assert.deepEqual(stream.subtitleIndices, [5, 12]);
  assert.equal(stream.subtitleIndex, 12);
  assert.deepEqual(stream.externalSubtitles.map(track => track.format), ['ass', 'sup']);
  assert.deepEqual(stream.externalSubtitles.map(track => track.url), tracks.map(track => address + track.DeliveryUrl));
  await client.update(stream.id, 'start', 17.5, false, { subtitle: 5 });
  assert.equal(calls[2]?.body.SubtitleStreamIndex, 5);
  assert.equal(calls[2]?.body.PlaySessionId, secondSession);
  assert.doesNotMatch(JSON.stringify(calls), /secondary|preferSeparate/i);
});

test('Jellyfin retains an unavoidable burn and never pairs a different version or a rejected delivery', async () => {
  const deliveries = [
    'https://other.invalid/signs.sup', '/Videos/' + movie + '/' + movie + '/Subtitles/12/0/Stream.sup',
    '/Videos/' + movie + '/' + edition + '/Subtitles/5/0/Stream.sup', '/signs.sub', '/signs.idx',
    'https://library.invalid/elsewhere/12.sup', '/signs.sup?MediaSourceId=' + movie,
  ];
  const invalid = deliveries.map(DeliveryUrl => ({ ...unburned, MediaStreams: [...file.MediaStreams, tracks[0], { ...tracks[1], DeliveryUrl }] }));
  for (const alternate of [file, burned, ...invalid]) {
    const { client, calls } = await fixture([burned], [], { PlaySessionId: secondSession, MediaSources: [alternate] });
    const stream = await client.prepare(movie, 0, [], true, { preferSeparateSubtitles: true, subtitleStreamIndex: 12 });
    assert.equal(calls.length, 2);
    assert.equal(stream.id, session);
    assert.deepEqual(stream.subtitleIndices, []);
    assert.deepEqual(stream.externalSubtitles, []);
    assert.equal(stream.url, address + burned.TranscodingUrl);
    assert.equal(stream.subtitlePairLimit, 'burned');
    await client.update(stream.id, 'start', 0, false, { subtitle: -1 });
    assert.equal(calls[2]?.body.SubtitleStreamIndex, 12);
  }
  const denied = await fixture([burned], [], { ErrorCode: 'NotAllowed' });
  await assert.rejects(denied.client.prepare(movie, 0, [], true), /forbidden/);
});

test('Jellyfin distinguishes a catalogue fallback from a selected edition before PlaybackInfo', async () => {
  const alt = { ...file, Id: edition };
  const { client } = await fixture([alt], []);
  const detail = await client.details(movie);
  assert.equal(detail.versionIdIsPlaceholder, true);
  const selected = await client.prepare(movie, detail.position, [], true, {
    mediaSourceId: detail.versionIdIsPlaceholder ? undefined : detail.versionId,
  });
  assert.equal(selected.mediaSourceId, edition);
  const multi = await fixture([alt, file]);
  assert.equal((await multi.client.details(movie)).versionId, movie);
  assert.equal((await multi.client.details(movie, edition)).versionId, edition);
  const opaque = await fixture([{ ...file, Id: 'remote-file' }]);
  const remote = await opaque.client.details(movie);
  assert.equal(remote.versionId, 'remote-file');
  assert.equal(remote.position, 15);
  assert.ok(!remote.versionIdIsPlaceholder);
  assert.equal(opaque.calls.length, 1);
});

test('Jellyfin leaves the default edition unfiltered, prefers the item and honours explicit choices', async () => {
  const other = { ...file, Id: edition };
  const { client, calls } = await fixture([other, file]);
  const preferred = await client.prepare(movie, 12.5, [], true);
  assert.equal(preferred.mediaSourceId, movie);
  assert.equal(preferred.playMethod, 'DirectPlay');
  assert.equal(calls[0]?.body.StartTimeTicks, 125000000);
  assert.ok(!Object.hasOwn(calls[0]!.body, 'MediaSourceId'));
  const media = new URL(preferred.url);
  assert.equal(media.pathname, '/prefix/Videos/' + movie + '/stream');
  assert.deepEqual(Object.fromEntries(media.searchParams), {
    Static: 'true', MediaSourceId: movie, DeviceId: 'player', PlaySessionId: session, ApiKey: token,
  });
  assert.equal((await client.prepare(movie, 0, [], true, { mediaSourceId: edition })).mediaSourceId, edition);
  assert.equal(calls[1]?.body.MediaSourceId, edition);
  const fallback = await fixture([{ ...file, Id: 'remote-file' }]);
  assert.equal((await fallback.client.prepare(movie, 0, [], true)).mediaSourceId, 'remote-file');
  await assert.rejects(fallback.client.prepare(movie, 0, [], true, { mediaSourceId: edition }), /unsupported/);
  await assert.rejects(fallback.client.prepare(movie, 0, [], true, { mediaSourceId: '../other' }), /response/);
  await assert.rejects(fallback.client.prepare(movie, 0, [], true, { audioStreamIndex: 1 }), /unsupported/);
  assert.equal(fallback.calls.at(-1)?.body.MediaSourceId, movie);
});

test('Jellyfin direct stream uses the container endpoint, carries track selection and closes the same remux', async () => {
  const { client, calls } = await fixture([remux]);
  const stream = await client.prepare(movie, 11, [], true, { audioStreamIndex: 1 });
  assert.equal(stream.playMethod, 'DirectStream');
  assert.equal(stream.extension, 'mkv');
  assert.equal(stream.isHls, false);
  assert.equal(calls[0]?.body.MediaSourceId, movie);
  assert.equal(calls[0]?.body.AudioStreamIndex, 1);
  const url = new URL(stream.url);
  assert.equal(url.pathname, '/prefix/Videos/' + movie + '/stream.mkv');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    MediaSourceId: movie, DeviceId: 'player', PlaySessionId: session, ApiKey: token, AudioStreamIndex: '1',
  });
  await client.update(stream.id, 'start', 11, false, undefined, false, 300, { volume: 39, muted: false });
  await client.update(stream.id, 'progress', 16, false, undefined, false, 300, { volume: 40, muted: true });
  await client.update(stream.id, 'stop', 21, true);
  await client.update(stream.id, 'stop', 23, true);
  assert.deepEqual(calls.slice(1).map(c => [c.method, c.url.pathname]), [
    ['POST', '/prefix/Sessions/Playing'], ['POST', '/prefix/Sessions/Playing/Progress'],
    ['POST', '/prefix/Sessions/Playing/Stopped'], ['DELETE', '/prefix/Videos/ActiveEncodings'],
  ]);
  for (const { body } of calls.slice(1, 4)) {
    assert.equal(body.PlayMethod, 'DirectStream');
    assert.equal(body.MediaSourceId, movie);
    assert.equal(body.PlaySessionId, stream.id);
    assert.equal(body.AudioStreamIndex, 1);
  }
  assert.equal(calls[3]?.body.PositionTicks, 210000000);
  assert.deepEqual(calls.slice(1, 4).map(({ body }) => [body.VolumeLevel, body.IsMuted]), [[39, false], [40, true], [40, true]]);
  assert.equal(calls[4]?.url.searchParams.get('playSessionId'), stream.id);
});

test('Jellyfin prioritizes playable remux, preserving explicit quality and server-signed fallback', async () => {
  const { client, calls } = await fixture([{ ...remux, ...hls }]);
  assert.equal((await client.prepare(movie, 0, [], true)).playMethod, 'DirectStream');
  for (const qualityId of ['bitrate:720000', 'auto']) {
    const stream = await client.prepare(movie, 0, [], true, { qualityId });
    assert.equal(stream.playMethod, 'Transcode');
    assert.equal(stream.selectedQualityId, qualityId);
    assert.equal(stream.url, address + hls.TranscodingUrl);
    assert.equal(segmentLength(calls.filter(call => call.url.pathname.endsWith('/PlaybackInfo')).at(-1)!.body), 3);
  }
  const browser = await client.prepare(movie, 0, playbackTypes, false);
  assert.equal(browser.playMethod, 'Transcode');
  assert.equal(browser.isHls, true);
  const mp4 = await fixture([{ ...remux, Container: 'mp4' }]);
  const direct = await mp4.client.prepare(movie, 0, playbackTypes.filter(type => !type.includes('mpegurl')));
  assert.equal(mp4.calls[0]?.body.EnableDirectStream, true);
  assert.equal(direct.contentType, 'video/mp4');
  assert.equal(new URL(direct.url).pathname, '/prefix/Videos/' + movie + '/stream.mp4');
  const malformed = await fixture([{ ...remux, Container: '../mpegts?Static=true' }]);
  await assert.rejects(malformed.client.prepare(movie, 0, [], true), /unsupported/);
});

test('Jellyfin HTTP playback preserves external addresses and authenticates only local media resources', async () => {
  const path = 'https://cdn.invalid/movie.m3u8?sig=Keep%20this%2bvalue';
  const delivery = '/prefix/Videos/' + movie + '/subtitles/2/0/stream.vtt';
  const { client, calls } = await fixture([{ ...file, Protocol: 'Http', Path: path, MediaStreams: [
    ...file.MediaStreams, { Index: 2, Type: 'Subtitle', Codec: 'vtt', IsExternal: true, DeliveryUrl: delivery },
  ] }]);
  const stream = await client.prepare(movie, 0, [], true);
  assert.equal(stream.url, path);
  assert.equal(stream.playMethod, 'DirectPlay');
  assert.equal(stream.isHls, true);
  assert.equal(stream.extension, 'm3u8');
  assert.equal(stream.externalSubtitles[0]?.url, 'https://library.invalid' + delivery + '?ApiKey=' + token);
  assert.equal(calls.length, 1);
  const local = await fixture([{ ...remux, ...hls, SupportsDirectStream: false,
    TranscodingUrl: '/Videos/' + movie + '/master.m3u8?note=keep%20encoding' }]);
  assert.equal((await local.client.prepare(movie, 0, [], true)).url,
    address + '/Videos/' + movie + '/master.m3u8?note=keep%20encoding&ApiKey=' + token);
  for (const Path of ['file:///private', 'https://name:secret@cdn.invalid/a', '//other.invalid/a', 'http://other.invalid/a']) {
    const bad = await fixture([{ ...file, Protocol: 'Http', Path }]);
    await assert.rejects(bad.client.prepare(movie, 0, [], true), /response/);
  }
});

test('Jellyfin retries the same edition before remux and terminal transcode, preserving selections and bitrate', async () => {
  const { client, calls } = await fixture([{ ...file, ...hls, Id: edition }]);
  const options = { mediaSourceId: edition, audioStreamIndex: 1, subtitleStreamIndex: -1, preferredTier: 'high' as const };
  const direct = await client.prepare(movie, 18.5, [], true, options);
  assert.deepEqual(direct.recovery?.alternatives, ['remux', 'transcode']);
  const budget = calls[0]!.body.MaxStreamingBitrate;
  assert.ok(Number(budget) > 0 && Number(budget) < 2147483647);
  const copy = await client.prepare(movie, 18.5, [], true, { ...options, recoveryId: 'remux' });
  assert.equal(copy.playMethod, 'DirectStream');
  assert.equal(new URL(copy.url).searchParams.get('SubtitleStreamIndex'), '-1');
  assert.deepEqual(copy.recovery?.alternatives, ['transcode']);
  const encoded = await client.prepare(movie, 18.5, [], true, { ...options, recoveryId: 'transcode' });
  assert.equal(encoded.playMethod, 'Transcode');
  assert.deepEqual(encoded.recovery?.alternatives, []);
  assert.equal(encoded.selectedQualityId, 'bitrate:' + budget);
  const bodies = calls.filter(c => c.url.pathname.endsWith('/PlaybackInfo')).map(c => c.body);
  assert.deepEqual(bodies.map(b => [b.EnableDirectPlay, b.EnableDirectStream]), [[true, true], [false, true], [false, false]]);
  for (const body of bodies) {
    assert.equal(body.MediaSourceId, edition);
    assert.equal(body.AudioStreamIndex, 1);
    assert.equal(body.SubtitleStreamIndex, -1);
    assert.equal(body.StartTimeTicks, 185000000);
    assert.equal(body.MaxStreamingBitrate, budget);
  }
  await client.update(encoded.id, 'stop', 18.5, true);
  assert.equal(calls.filter(call => call.method === 'DELETE').length, 2);
});

test('Jellyfin never escalates a user-locked original or retries an unrecognized route', async () => {
  const { client, calls } = await fixture([{ ...file, ...hls }]);
  assert.deepEqual((await client.prepare(movie, 0, [], true, { qualityId: 'original' })).recovery?.alternatives, []);
  await assert.rejects(client.prepare(movie, 0, [], true, { recoveryId: 'other' }), /unsupported/);
  await assert.rejects(client.prepare(movie, 0, [], true, { recoveryId: 'transcode', preferredTier: 'original' }), /unsupported/);
  assert.equal(calls.length, 1);
});

test('Jellyfin keeps indexed M4A choices when the server delivers all audio', async () => {
  const row = { Type: 'Audio', IsExternal: true, Codec: 'aac', Title: 'Audio Media Handler' };
  const source = { ...remux, ...hls, SupportsDirectStream: false, Path: '/library/Film.mkv',
    DefaultAudioStreamIndex: 33, MediaStreams: [file.MediaStreams[0],
      { ...row, Index: 32, Path: '/library/Film.de.m4a', Language: 'deu' },
      { ...row, Index: 33, Path: '/library/Film.en.m4a', Language: 'eng' },
      { ...row, Index: 34, Path: '/library/Other.fr.m4a' },
      { ...row, Index: 35, Path: '/library/Film.ja.m4a' },
      { ...row, Index: 35, Path: '/library/Film.fr.m4a' },
      { ...row, Index: 36, Path: '/elsewhere/Film.it.m4a' },
    ] };
  const { client, calls } = await fixture([source]);
  const result = await client.prepare(movie, 0, playbackTypes, true, { audioStreamIndex: 32 });
  const body = calls.find(call => call.url.pathname.endsWith('/PlaybackInfo'))!.body;
  assert.equal(body.AudioStreamIndex, 32);
  assert.equal(segmentLength(body), 10);
  assert.equal(result.url, address + hls.TranscodingUrl);
  assert.equal(result.audioIndex, 32);
  assert.deepEqual(result.audioIndices, []);
  assert.deepEqual(result.audioTracks.map(track => [track.index, track.language]), [[32, 'deu'], [33, 'eng']]);
  assert.ok(result.audioTracks.every(track => !track.title));
  assert.equal(result.serverAudioSelection, true);
  assert.equal('externalAudio' in result, false);
  const encrypted = await fixture([{ ...source, MediaStreams: [...source.MediaStreams,
    { ...row, Index: 37, Path: '/library/Film.es.m4a', IsEncrypted: true }] }]);
  const protectedStream = await encrypted.client.prepare(movie, 0, playbackTypes, true);
  assert.equal(protectedStream.protectedContent, true);
  assert.deepEqual(protectedStream.audioTracks, []);
});

test('Jellyfin uses a supported copy container and the server-selected audio on an unpinned direct stream', async () => {
  const { client } = await fixture([{ ...remux, Container: 'mov,mp4,m4a,3gp', Path: '/library/movie.mov', DefaultAudioStreamIndex: 2,
    MediaStreams: [...file.MediaStreams, { Type: 'Audio', Codec: 'aac', Index: 2 }] }]);
  const result = await client.prepare(movie, 0, [], true, { directVideoProfiles: [
    { extension: 'mp4', containers: ['mp4'], videoCodecs: ['h264'], audioCodecs: ['aac'] },
  ] });
  const url = new URL(result.url);
  assert.ok(url.pathname.endsWith('/stream.mp4'));
  assert.equal(url.searchParams.get('AudioStreamIndex'), '2');
  assert.deepEqual(result.audioIndices, [2]);
  assert.deepEqual(result.audioTracks.map(track => track.index), [1, 2]);
});
