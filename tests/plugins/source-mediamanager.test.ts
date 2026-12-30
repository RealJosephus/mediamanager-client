import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import test from 'node:test';
import { connectCatalog, playbackTypes } from '../../packages/plugins/source-mediamanager/catalog.mjs';

interface RecordedRequest {
  method: string;
  url: URL;
  auth?: string;
  body?: Record<string, unknown>;
}

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

test('a provider lookup requests only identifiers and checks the account, domain, page and returned identity', async () => {
  const id = '1'.repeat(32);
  const record = { Id: id, Type: 'Series', Name: 'La laguna', ProviderIds: { Tmdb: '401', Imdb: 'TT001', TmdbEpisodeGroup: 'coast' } };
  let response: unknown = { Items: [record], StartIndex: 40, TotalRecordCount: 41 };
  let calls = 0;
  const connect = (enabled: boolean) => connectCatalog({
    address: 'https://library.example/sub', username: 'Kim', password: '', version: '1', deviceId: 'player',
    loginSnapshot: { AccessToken: 'media-token', User: { Id: '2'.repeat(32), Policy: { EnableMediaPlayback: enabled } } },
    async transport(input, init) {
      calls++;
      const url = new URL(String(input));
      assert.equal(url.pathname, '/sub/Users/Me/Items/ByProviderIds');
      assert.deepEqual(Object.fromEntries(url.searchParams), { Domain: 'series', StartIndex: '40', Limit: '40', tmdb: '401', imdb: 'tt001' });
      assert.match(new Headers(init?.headers).get('Authorization') ?? '', /Token="media-token"/);
      assert.equal(init?.cache, 'no-store');
      return Response.json(response);
    },
  });
  const ids = { tmdb: '401', imdb: 'tt001' };
  await assert.rejects((await connect(false)).matchCatalog('series', ids, 40), /forbidden/);
  const session = await connect(true);
  await assert.rejects(session.matchCatalog('series', {}, 40), /request/);
  await assert.rejects(session.matchCatalog('series', ids, -1), /request/);
  assert.equal(calls, 0);
  const read = () => session.matchCatalog('series', ids, 40);
  assert.deepEqual(await read(), { entries: [{ id, title: record.Name, providerIds: ids,
    episodeOrder: { kind: 'group', id: 'coast' } }], next: null, total: 41 });
  for (const change of [{ Type: 'Movie' }, { ProviderIds: { Tmdb: '401', Imdb: 'tt002' } }, { ProviderIds: {} },
    { ProviderIds: { Tmdb: '401', IMDB: 'tt002', Imdb: 'TT001' } },
    { ProviderIds: { Tmdb: '401', AniList: '77', anilist: '88' } }]) {
    response = { Items: [{ ...record, ...change }], StartIndex: 40, TotalRecordCount: 41 };
    await assert.rejects(read(), /response/);
  }
  response = { Items: [record], StartIndex: 40, TotalRecordCount: 42 };
  await assert.rejects(read(), /response/);
  response = { Items: [record, record], StartIndex: 40, TotalRecordCount: 42 };
  await assert.rejects(read(), /response/);
  response = { Items: [record], StartIndex: 0, TotalRecordCount: 1 };
  await assert.rejects(read(), /response/);
});

test('loads multi-version details with independent resume positions and negotiates the selected MediaSourceId', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const primaryId = 'a'.repeat(32);
  const alternateId = 'b'.repeat(32);
  const unbackedId = 'c'.repeat(32);
  const saved = new Map<string, number>([[primaryId, 0], [alternateId, 150000000]]);
  const requests: RecordedRequest[] = [];
  let sessionCount = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    requests.push({ method: req.method ?? 'GET', url, auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/sub/Users/AuthenticateByName') {
      json(200, { User: { Id: userId, Name: 'Viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === `/sub/Users/${userId}/Items/${primaryId}`) {
      json(200, {
        Id: primaryId, Name: 'Twin Cuts', Type: 'Movie', ProductionYear: 2026, Overview: 'Two versions.',
        RunTimeTicks: 300000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Theatrical Open' }, { StartPositionTicks: 100000000, Name: 'Theatrical Mid' }],
        UserData: { PlaybackPositionTicks: saved.get(primaryId) ?? 0 },
        MediaSources: [
          { Id: alternateId, Name: 'Director Cut', RunTimeTicks: 400000000, Container: 'webm', Bitrate: 5000000 },
          { Id: primaryId, Name: 'Theatrical', RunTimeTicks: 300000000, Container: 'mp4', Bitrate: 4000000 },
          { Id: unbackedId, Name: 'Archive Copy', RunTimeTicks: 320000000, Container: 'mkv' },
        ],
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${alternateId}`) {
      json(200, {
        Id: alternateId, Name: 'Twin Cuts', Type: 'Movie', RunTimeTicks: 400000000,
        Chapters: [{ StartPositionTicks: 0, Name: 'Director Open' }, { StartPositionTicks: 250000000, Name: 'Director End' }],
        UserData: { PlaybackPositionTicks: saved.get(alternateId) ?? 0 },
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${unbackedId}`) {
      json(404, {});
      return;
    }
    if (url.pathname === `/sub/Items/${primaryId}/PlaybackInfo`) {
      const requested = String(body?.MediaSourceId ?? primaryId);
      const isAlt = requested === alternateId;
      json(200, {
        PlaySessionId: String(++sessionCount).padStart(32, 'e'),
        MediaSources: [{
          Id: requested, Container: isAlt ? 'webm' : 'mp4', SupportsDirectPlay: true,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: isAlt ? 'vp8' : 'h264' },
            { Type: 'Audio', Index: 1, Codec: isAlt ? 'opus' : 'aac', IsDefault: true },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/sub/Sessions/Playing')) {
      if (url.pathname.endsWith('/Stopped')) saved.set(String(body?.MediaSourceId), Number(body?.PositionTicks ?? 0));
      res.writeHead(204).end();
      return;
    }
    if (url.pathname === '/sub/Sessions/Logout') { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const catalog = await connectCatalog({
    address: `http://127.0.0.1:${address.port}/sub`,
    username: 'Viewer', password: '', deviceId: 'd'.repeat(32), version: '1',
  });
  try {
    const initial = await catalog.details(primaryId);
    assert.equal(initial.versionId, alternateId);
    assert.equal(initial.duration, 40);
    assert.equal(initial.position, 15);
    assert.deepEqual(initial.chapters, [{ start: 0, title: 'Director Open' }, { start: 25, title: 'Director End' }]);
    assert.equal(initial.versions.length, 3);
    assert.deepEqual(initial.versions.map(v => [v.id, v.name, v.duration, v.position]), [
      [alternateId, 'Director Cut', 40, 15],
      [primaryId, 'Theatrical', 30, 0],
      [unbackedId, 'Archive Copy', 32, 0],
    ]);

    const altStream = await catalog.prepare(primaryId, 15, playbackTypes, false, { mediaSourceId: alternateId });
    assert.equal(new URL(altStream.url).searchParams.get('MediaSourceId'), alternateId);
    await catalog.update(altStream.id, 'start', 15, false);
    await catalog.update(altStream.id, 'stop', 26, true);

    const theatrical = await catalog.details(primaryId, primaryId);
    assert.equal(theatrical.versionId, primaryId);
    assert.equal(theatrical.duration, 30);
    assert.equal(theatrical.position, 0);
    assert.deepEqual(theatrical.chapters, [{ start: 0, title: 'Theatrical Open' }, { start: 10, title: 'Theatrical Mid' }]);
    assert.equal(theatrical.versions[0]?.position, 26);

    const priStream = await catalog.prepare(primaryId, 0, playbackTypes, false, { mediaSourceId: primaryId });
    assert.equal(new URL(priStream.url).searchParams.get('MediaSourceId'), primaryId);
    await catalog.update(priStream.id, 'start', 0, false);
    await catalog.update(priStream.id, 'stop', 12, true);

    const refreshed = await catalog.details(primaryId, primaryId);
    assert.equal(refreshed.position, 12);
    assert.equal(refreshed.versions.find(v => v.id === alternateId)?.position, 26);

    const stops = requests.filter(r => r.url.pathname.endsWith('/Stopped'));
    assert.equal(stops.length, 2);
    assert.equal(stops[0]?.body?.ItemId, primaryId);
    assert.equal(stops[0]?.body?.MediaSourceId, alternateId);
    assert.equal(stops[1]?.body?.ItemId, primaryId);
    assert.equal(stops[1]?.body?.MediaSourceId, primaryId);
  } finally {
    await catalog.signOut();
  }
});

test('negotiates controlled HLS DirectStream and Transcode under a base path and deletes active encodings', async t => {
  const userId = '3'.repeat(32);
  const token = '4'.repeat(32);
  const itemId = '5'.repeat(32);
  const deviceId = '6'.repeat(32);
  const requests: RecordedRequest[] = [];
  let sessionCount = 0;
  let transcodeMode: 'directstream' | 'transcode' | 'cross-origin' = 'directstream';

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    requests.push({ method: req.method ?? 'GET', url, auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/sub/Users/AuthenticateByName') {
      json(200, { User: { Id: userId, Name: 'HLS Viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === `/sub/Items/${itemId}/PlaybackInfo`) {
      const sessionId = String(++sessionCount).padStart(32, 'a');
      const allowDirect = body?.EnableDirectPlay !== false;
      const selectedAudio = body?.MediaSourceId === itemId && body.AudioStreamIndex === 2 ? 2 : 1;
      const reasons = transcodeMode === 'directstream' ? 'ContainerNotSupported,AudioCodecNotSupported' : 'ContainerBitrateExceedsLimit';
      const transcodeUrl = transcodeMode === 'cross-origin'
        ? 'https://untrusted.example/videos/' + itemId + '/master.m3u8?PlaySessionId=' + sessionId
        : `/videos/${itemId}/master.m3u8?MediaSourceId=${itemId}&PlaySessionId=${sessionId}&AudioStreamIndex=${selectedAudio}&TranscodeReasons=${reasons}&ApiKey=${token}`;
      json(200, {
        PlaySessionId: sessionId,
        MediaSources: [{
          Id: itemId, Container: 'mkv', Bitrate: 12000000, DefaultAudioStreamIndex: selectedAudio,
          SupportsDirectPlay: allowDirect && transcodeMode !== 'directstream',
          SupportsTranscoding: true, TranscodingSubProtocol: 'hls', TranscodingContainer: 'mp4',
          TranscodingUrl: transcodeUrl,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'h264' },
            { Type: 'Audio', Index: 1, Codec: 'dts', Language: 'eng', Title: 'Main', IsDefault: true },
            { Type: 'Audio', Index: 2, Codec: 'aac', Language: 'jpn', Title: 'Japanese' },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/sub/Sessions/Playing') || url.pathname === '/sub/Videos/ActiveEncodings' || url.pathname === '/sub/Sessions/Logout') {
      res.writeHead(204).end();
      return;
    }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const catalog = await connectCatalog({
    address: `http://127.0.0.1:${address.port}/sub`,
    username: 'HLS Viewer', password: '', deviceId, version: '1',
  });
  try {
    // DirectStream (video stream copy, container/audio remux only) with leading slash resolved under /sub/.
    const directStream = await catalog.prepare(itemId, 10, playbackTypes, true);
    assert.equal(directStream.playMethod, 'DirectStream');
    assert.equal(directStream.isHls, true);
    assert.equal(directStream.extension, 'm3u8');
    assert.ok(directStream.url.startsWith(`http://127.0.0.1:${address.port}/sub/videos/${itemId}/master.m3u8?`));
    assert.equal(directStream.audioTracks.length, 2);

    const firstPlan = requests.find(r => r.url.pathname.endsWith('/PlaybackInfo'))?.body;
    const transcodingProfiles = (firstPlan?.DeviceProfile as { TranscodingProfiles?: Record<string, unknown>[] })?.TranscodingProfiles;
    assert.equal(transcodingProfiles?.[0]?.Protocol, 'hls');
    assert.equal(transcodingProfiles?.[0]?.Container, 'mp4');
    assert.equal(transcodingProfiles?.[0]?.VideoCodec, 'h264');
    assert.equal(transcodingProfiles?.[0]?.AudioCodec, 'aac');

    // Stopping BEFORE 'start' was reported still deletes the active server encoding.
    await catalog.update(directStream.id, 'stop', 10, true);
    assert.equal(requests.filter(r => r.url.pathname.endsWith('/Stopped')).length, 0);
    const firstDelete = requests.filter(r => r.method === 'DELETE' && r.url.pathname === '/sub/Videos/ActiveEncodings');
    assert.equal(firstDelete.length, 1);
    assert.equal(firstDelete[0]?.url.searchParams.get('deviceId'), deviceId);
    assert.equal(firstDelete[0]?.url.searchParams.get('playSessionId'), directStream.id);

    // Bitrate-capped transcode request disables DirectPlay and includes quality options below source bitrate.
    transcodeMode = 'transcode';
    const capped = await catalog.prepare(itemId, 20, playbackTypes, true, { qualityId: 'bitrate:4000000', audioStreamIndex: 2 });
    assert.equal(capped.playMethod, 'Transcode');
    assert.equal(capped.selectedQualityId, 'bitrate:4000000');
    assert.equal(capped.audioIndex, 2);
    assert.deepEqual(capped.qualities.map(q => q.id), ['original', 'auto', 'bitrate:10000000', 'bitrate:4000000', 'bitrate:1500000', 'bitrate:720000']);
    assert.equal(capped.qualities[0]?.bitrate, 12000000);
    assert.equal(capped.qualities[0]?.codec, 'h264');
    assert.equal(capped.qualities[1]?.auto, true);
    assert.equal(capped.qualities[3]?.tierHint, 'medium');
    assert.equal(capped.qualities[3]?.deliveryKind, 'transcode');
    const offers = requests.filter(r => r.url.pathname.endsWith('/PlaybackInfo')).slice(1);
    assert.deepEqual(offers.map(row => row.body?.MediaSourceId), [undefined, itemId]);
    const cappedPlan = offers[1]?.body;
    const rendition = new URL(capped.url);
    assert.equal(rendition.searchParams.get('AudioStreamIndex'), '2');
    assert.equal(rendition.searchParams.get('PlaySessionId'), capped.id);
    assert.equal(capped.id, String(sessionCount).padStart(32, 'a'));
    assert.equal(cappedPlan?.EnableDirectPlay, false);
    assert.equal(cappedPlan?.MaxStreamingBitrate, 4000000);
    assert.equal(cappedPlan?.AudioStreamIndex, 2);
    await catalog.update(capped.id, 'start', 20, false, { audio: 2, subtitle: -1 });

    // Switching back to Original stops the active transcode session and deletes ActiveEncodings first.
    const original = await catalog.prepare(itemId, 25, playbackTypes, true);
    assert.equal(original.playMethod, 'DirectPlay');
    assert.equal(original.selectedQualityId, 'original');
    const stops = requests.filter(r => r.url.pathname.endsWith('/Stopped'));
    assert.equal(stops.length, 1);
    assert.equal(stops[0]?.body?.PlayMethod, 'Transcode');
    assert.equal(stops[0]?.body?.PlaySessionId, capped.id);
    const deletes = requests.filter(r => r.method === 'DELETE' && r.url.pathname === '/sub/Videos/ActiveEncodings');
    assert.equal(deletes.length, 2);
    assert.equal(deletes[1]?.url.searchParams.get('playSessionId'), capped.id);

    // Reject cross-origin TranscodingUrl responses.
    transcodeMode = 'cross-origin';
    await assert.rejects(catalog.prepare(itemId, 0, playbackTypes, true, { qualityId: 'bitrate:720000' }), /response/);

    transcodeMode = 'directstream';
    const start = requests.length;
    const copy = await catalog.prepare(itemId, 0, playbackTypes, true, { audioStreamIndex: 2 });
    assert.equal(copy.playMethod, 'DirectStream');
    await catalog.update(copy.id, 'start', 0, false);
    await catalog.update(copy.id, 'progress', 15, false);
    await catalog.update(copy.id, 'stop', 21, true);
    const reports = requests.slice(start).filter(r => r.url.pathname.startsWith('/sub/Sessions/Playing'));
    assert.equal(reports.length, 3);
    for (const { body } of reports) {
      assert.equal(body?.PlayMethod, 'Transcode');
      assert.equal(body?.PlaySessionId, copy.id);
      assert.equal(body?.AudioStreamIndex, 2);
    }
  } finally {
    await catalog.signOut();
  }
});

test('a single-embed MediaManager remux negotiates a pair before opening and reads both selected edition deliveries', async t => {
  const item = '1'.repeat(32), edition = '2'.repeat(32), user = '3'.repeat(32), token = '4'.repeat(32);
  const first = '5'.repeat(32), second = '6'.repeat(32);
  const plans: Record<string, unknown>[] = [], reports: Record<string, unknown>[] = [];
  const routes = new Map([
    ['/Videos/' + item + '/' + edition + '/Subtitles/7/0/Stream.ass', '[Script Info]\nTitle: Seven'],
    ['/Videos/' + item + '/' + edition + '/Subtitles/13/0/Stream.srt', '1\n00:00:00,000 --> 00:00:01,000\nThirteen'],
  ]);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    const resource = routes.get(url.pathname.slice('/base'.length));
    if (resource && url.searchParams.get('ApiKey') === token) { res.end(resource); return; }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { res.writeHead(401).end(); return; }
    if (url.pathname === '/base/Items/' + item + '/PlaybackInfo' && body) {
      plans.push(body);
      const separate = body.SubtitleStreamIndex === -1;
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({
        PlaySessionId: separate ? second : first,
        MediaSources: [{ Id: edition, Container: 'mkv', SupportsDirectPlay: false, SupportsDirectStream: true,
          DefaultSubtitleStreamIndex: separate ? -1 : 7,
          MediaStreams: [{ Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 2, Codec: 'aac' },
            ...[...routes.keys()].map((path, i) => ({ Type: 'Subtitle', Codec: i ? 'subrip' : 'ass', Index: i ? 13 : 7,
              DeliveryMethod: separate ? 'External' : 'Embed', DeliveryUrl: separate ? path : undefined })),
          ] }],
      }));
      return;
    }
    if (url.pathname.startsWith('/base/Sessions/Playing') && body) reports.push(body);
    res.writeHead(204).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const catalog = await connectCatalog({
    address: 'http://127.0.0.1:' + address.port + '/base', username: 'viewer', password: '', deviceId: 'player', version: '1',
    loginSnapshot: { AccessToken: token, User: { Id: user } },
  });
  try {
    const stream = await catalog.prepare(item, 12, [], true, { audioStreamIndex: 2 });
    assert.equal(plans.length, 2);
    assert.equal(plans[0]?.MediaSourceId, undefined);
    assert.equal(plans[1]?.MediaSourceId, edition);
    assert.equal(plans[1]?.StartTimeTicks, 120000000);
    assert.equal(plans[1]?.AudioStreamIndex, 2);
    assert.equal(plans[1]?.SubtitleStreamIndex, -1);
    const profile = plans[1]?.DeviceProfile as { SubtitleProfiles: { Method: string }[] };
    assert.ok(profile.SubtitleProfiles.length && profile.SubtitleProfiles.every(track => track.Method === 'External'));
    assert.equal(stream.id, second);
    assert.equal(stream.subtitleIndex, 7);
    assert.equal(stream.playMethod, 'DirectStream');
    assert.equal(new URL(stream.url).searchParams.get('SubtitleStreamIndex'), '-1');
    assert.deepEqual(stream.subtitleIndices, [7, 13]);
    assert.deepEqual(stream.externalSubtitles.map(track => track.index), [7, 13]);
    assert.deepEqual(await Promise.all(stream.externalSubtitles.map(async track => (await fetch(track.url)).text())), [...routes.values()]);
    await catalog.update(stream.id, 'start', 12, false, { audio: 2, subtitle: 7 });
    assert.equal(reports[0]?.PlaySessionId, second);
    assert.equal(reports[0]?.SubtitleStreamIndex, 7);
    assert.doesNotMatch(JSON.stringify([plans, reports]), /secondary|preferSeparate/i);
  } finally { await catalog.signOut(); }
});

test('collects external subtitle deliveries under base paths and skips untrusted URLs or MKV duplicates', async t => {
  const userId = '7'.repeat(32);
  const token = '8'.repeat(32);
  const itemId = '9'.repeat(32);
  let lastProfile: Record<string, unknown> | undefined;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/sub/Users/AuthenticateByName') {
      json(200, { User: { Id: userId, Name: 'Sub Viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === `/sub/Items/${itemId}/PlaybackInfo`) {
      lastProfile = body?.DeviceProfile as Record<string, unknown>;
      json(200, {
        PlaySessionId: 'f'.repeat(32),
        MediaSources: [{
          Id: itemId, Container: 'mkv', SupportsDirectPlay: true, SupportsTranscoding: false,
          MediaStreams: [
            { Type: 'Video', Index: 0, Codec: 'h264' },
            { Type: 'Audio', Index: 1, Codec: 'aac', IsDefault: true },
            { Type: 'Subtitle', Index: 2, Codec: 'ass', IsExternal: false, DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/2/0/Stream.ass` },
            { Type: 'Subtitle', Index: 3, Codec: 'srt', IsExternal: true, Language: 'eng', Title: 'English SRT', DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/3/0/Stream.srt?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 4, Codec: 'ass', IsExternal: true, Language: 'jpn', DisplayTitle: 'Japanese ASS', DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/4/0/Stream.ass?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 5, Codec: 'vtt', IsExternal: true, DeliveryMethod: 'External', DeliveryUrl: 'https://evil.example/track.vtt' },
            { Type: 'Subtitle', Index: 6, Codec: 'dvdsub', IsExternal: true, Language: 'fra', DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/6/0/Stream.mks?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 7, Codec: 'sami', IsExternal: true, Language: 'fr', DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/7/0/Stream.smi?ApiKey=${token}` },
            { Type: 'Subtitle', Index: 8, Codec: 'ttml', IsExternal: true, DeliveryMethod: 'External', DeliveryUrl: `/Videos/${itemId}/${itemId}/Subtitles/8/0/Stream.dfxp?ApiKey=${token}` },
          ],
        }],
      });
      return;
    }
    if (url.pathname.startsWith('/sub/Sessions/')) { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const catalog = await connectCatalog({
    address: `http://127.0.0.1:${address.port}/sub`,
    username: 'Sub Viewer', password: '', deviceId: 'e'.repeat(32), version: '1',
  });
  try {
    const stream = await catalog.prepare(itemId, 0, playbackTypes, true);
    const profiles = lastProfile?.SubtitleProfiles as Record<string, unknown>[];
    assert.ok(profiles.some(p => p.Method === 'Embed' && p.Format === 'ass'));
    assert.ok(profiles.some(p => p.Method === 'External' && p.Format === 'vtt'));
    assert.ok(profiles.some(p => p.Method === 'External' && p.Format === 'dvdsub' && p.Container === 'mks'));
    assert.ok(profiles.some(p => p.Method === 'External' && p.Format === 'dvdsub' && !p.Container));
    for (const format of ['sami', 'smi', 'ttml', 'dfxp'])
      assert.ok(profiles.some(p => p.Method === 'External' && p.Format === format));
    // Embedded MKV index 2 is handled by AVPlayer (not duplicated); cross-origin index 5 is rejected.
    assert.deepEqual(stream.externalSubtitles.map(s => [s.index, s.format, s.title, s.language]), [
      [3, 'srt', 'English SRT', 'eng'],
      [4, 'ass', 'Japanese ASS', 'jpn'],
      [6, 'mks', undefined, 'fra'],
      [7, 'sami', undefined, 'fr'],
      [8, 'ttml', undefined, undefined],
    ]);
    assert.ok(stream.externalSubtitles[0]?.url.startsWith(`http://127.0.0.1:${address.port}/sub/Videos/${itemId}/`));
    assert.deepEqual(stream.subtitleIndices, [2, 3, 4, 6, 7, 8]);
  } finally {
    await catalog.signOut();
  }
});

test('browses TV series, seasons, multi-episode ranges and next up items', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const seriesId = 'a'.repeat(32);
  const season1Id = 'b'.repeat(32);
  const season2Id = 'c'.repeat(32);
  const ep1Id = 'd'.repeat(32);
  const ep2Id = 'e'.repeat(32);
  const requests: RecordedRequest[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const body = await readJson(req);
    requests.push({ method: req.method ?? 'GET', url, auth: req.headers.authorization, body });
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/sub/Users/AuthenticateByName') {
      json(200, { User: { Id: userId, Name: 'Show Viewer' }, AccessToken: token });
      return;
    }
    if (!req.headers.authorization?.includes('Token="' + token + '"')) { json(401, {}); return; }
    if (url.pathname === `/sub/Users/${userId}/Items` && url.searchParams.get('IncludeItemTypes') === 'Series') {
      json(200, {
        Items: [{ Id: seriesId, Type: 'Series', Name: 'Horizon Watch', ProductionYear: 2025, Overview: 'Space drama.', UserData: { UnplayedItemCount: 3 } }],
        TotalRecordCount: 1, StartIndex: 0,
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${seriesId}`) {
      json(200, { Id: seriesId, Type: 'Series', Name: 'Horizon Watch', ProductionYear: 2025, Overview: 'Space drama.' });
      return;
    }
    if (url.pathname === `/sub/Shows/${seriesId}/Seasons`) {
      json(200, {
        Items: [
          { Id: season1Id, Type: 'Season', SeriesId: seriesId, Name: 'Season 1', IndexNumber: 1, UserData: { Played: false, UnplayedItemCount: 2 } },
          { Id: season2Id, Type: 'Season', SeriesId: '9'.repeat(32), Name: 'Season 2', IndexNumber: 2, UserData: { Played: false, UnplayedItemCount: 1 } },
        ],
      });
      return;
    }
    if (url.pathname === `/sub/Shows/${seriesId}/Episodes`) {
      const season = url.searchParams.get('SeasonId');
      json(200, {
        Items: season === season2Id ? [
          { Id: ep2Id, Type: 'Episode', Name: 'Return', SeriesId: seriesId, SeriesName: 'Horizon Watch', SeasonId: season2Id,
            ParentIndexNumber: 2, IndexNumber: 1, RunTimeTicks: 2400000000, UserData: { PlaybackPositionTicks: 600000000, Played: false } },
        ] : [
          { Id: ep1Id, Type: 'Episode', Name: 'Pilot', SeriesId: seriesId, SeriesName: 'Horizon Watch', SeasonId: season1Id,
            ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, Overview: 'Two-part opener.', RunTimeTicks: 3600000000,
            UserData: { PlaybackPositionTicks: 120000000, Played: false } },
        ],
      });
      return;
    }
    if (url.pathname === '/sub/Shows/NextUp') {
      json(200, {
        Items: [{ Id: ep2Id, Type: 'Episode', Name: 'Return', SeriesId: seriesId, SeriesName: 'Horizon Watch', SeasonId: season2Id,
          ParentIndexNumber: 2, IndexNumber: 1, RunTimeTicks: 2400000000, UserData: { PlaybackPositionTicks: 600000000 } }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/sub/Users/${userId}/Items/${ep1Id}`) {
      json(200, {
        Id: ep1Id, Type: 'Episode', Name: 'Pilot', SeriesId: seriesId, SeriesName: 'Horizon Watch',
        ParentIndexNumber: 1, IndexNumber: 1, IndexNumberEnd: 2, Overview: 'Two-part opener.',
        RunTimeTicks: 3600000000, UserData: { PlaybackPositionTicks: 120000000 },
      });
      return;
    }
    if (url.pathname === '/sub/Sessions/Logout') { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const catalog = await connectCatalog({
    address: `http://127.0.0.1:${address.port}/sub`,
    username: 'Show Viewer', password: '', deviceId: 'f'.repeat(32), version: '1',
  });
  try {
    const shows = await catalog.browseSeries('Horizon', 0);
    assert.deepEqual(shows.entries.map(s => [s.id, s.title, s.unplayedCount]), [[seriesId, 'Horizon Watch', 3]]);
    const show = await catalog.seriesSeasons(seriesId);
    assert.deepEqual(show.seasons.map(s => [s.id, s.name, s.number]), [
      [season1Id, 'Season 1', 1],
      [season2Id, 'Season 2', 2],
    ]);
    assert.deepEqual(show.seasons.map(s => s.canSetPlayed), [true, false]);
    const s1Episodes = await catalog.seasonEpisodes(seriesId, season1Id);
    assert.equal(s1Episodes[0]?.episodeNumber, 1);
    assert.equal(s1Episodes[0]?.episodeNumberEnd, 2);
    assert.equal(s1Episodes[0]?.position, 12);
    const detail = await catalog.details(ep1Id);
    assert.equal(detail.type, 'episode');
    assert.equal(detail.seriesName, 'Horizon Watch');
    assert.equal(detail.seasonNumber, 1);
    assert.equal(detail.episodeNumberEnd, 2);
    const upcoming = await catalog.nextUp(0);
    assert.deepEqual(upcoming.entries.map(e => [e.id, e.seriesName, e.seasonNumber, e.episodeNumber, e.position]), [
      [ep2Id, 'Horizon Watch', 2, 1, 60],
    ]);
    assert.ok(requests.some(r => r.url.pathname === `/sub/Users/${userId}/Items` && r.url.searchParams.get('SearchTerm') === 'Horizon'));
  } finally {
    await catalog.signOut();
  }
});

test('Matroska push refreshes only the connected decoder and scopes redirects to the current account', async () => {
  const item = '1'.repeat(32), user = '2'.repeat(32);
  let policy: unknown = { Mode: 'Disabled' };
  let fetches = 0;
  let pending: Promise<Response> | undefined;
  const connect = (capable: boolean, enabled = true) => connectCatalog({
    address: 'https://library.invalid/base', username: 'viewer', password: '', deviceId: 'player', version: '1',
    supportsMatroskaWindows: capable,
    loginSnapshot: { AccessToken: 'sample', User: { Id: user, Policy: { EnableMediaPlayback: enabled } } },
    transport: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === '/base/Playback/MatroskaProxy') {
        assert.match(new Headers(init?.headers).get('Authorization') ?? '', /Token="sample"/);
        assert.equal(url.search, '');
        assert.equal(init?.redirect, 'error');
        assert.equal(init?.cache, 'no-store');
        fetches++;
        return pending ?? (policy ? Response.json(policy) : new Response(null, { status: 404 }));
      }
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({
        PlaySessionId: 'b'.repeat(32), MediaSources: [{
          Id: item, Container: 'mkv', SupportsDirectPlay: true, DefaultAudioStreamIndex: 1,
          MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 },
            { Type: 'Audio', Codec: 'aac', Index: 2 }],
        }],
      });
      if (init?.method === 'HEAD') return new Response(null, { headers: { 'X-Stream-Strip-Mode': 'server' } });
      return new Response(null, { status: 204 });
    },
  });
  for (const other of [await connect(false), await connect(true, false)]) {
    assert.equal(new URL(other.realtime.url).searchParams.has('matroskaWindows'), false);
    assert.equal(other.realtime.invalidationTypes.MatroskaProxyChanged, undefined);
    assert.equal(other.refreshPlaybackSettings, undefined);
    await other.signOut();
  }
  const catalog = await connect(true);
  assert.equal(new URL(catalog.realtime.url).searchParams.get('matroskaWindows'), '1');
  assert.equal(catalog.realtime.invalidationTypes.MatroskaProxyChanged, 'playback-settings');
  const refresh = catalog.refreshPlaybackSettings;
  assert.ok(refresh);
  async function watch(supportsMatroskaWindows = true) {
    const stream = await catalog.prepare(item, 0, [], true, { supportsMatroskaWindows });
    await catalog.update(stream.id, 'stop', 0, true);
    assert.equal(new URL(stream.url).hostname, 'library.invalid');
    return 'matroskaWindows' in stream ? stream.matroskaWindows : undefined;
  }
  assert.equal(await watch(false), undefined);
  assert.equal(fetches, 0);
  assert.equal(await watch(), undefined);
  assert.equal(fetches, 1);
  policy = { Mode: 'BuiltIn' };
  await refresh();
  assert.equal((await watch())?.windowRedirect, null);
  assert.equal(fetches, 2);
  policy = { Mode: 'External', ProxyUrl: 'https://edge.invalid/strip' };
  await refresh();
  const external = await watch();
  assert.equal(external?.windowRedirect, 'https://edge.invalid/strip/stream');
  assert.equal(new URL(external!.endpoint).host, 'library.invalid');
  assert.equal(new URL(external!.endpoint).searchParams.get('streamDelivery'), 'auto');
  assert.equal(new URL(external!.fallbackEndpoint!).searchParams.get('streamDelivery'), 'server');
  assert.equal(new URL(external!.fallbackEndpoint!).host, 'library.invalid');
  const second = await connect(true);
  assert.ok(second.refreshPlaybackSettings);
  policy = { Mode: 'Disabled' };
  await second.refreshPlaybackSettings();
  assert.equal((await watch())?.windowRedirect, external?.windowRedirect);
  await second.signOut();
  const late = Promise.withResolvers<Response>();
  pending = late.promise;
  const old = refresh();
  pending = undefined;
  await refresh();
  late.resolve(Response.json({ Mode: 'BuiltIn' }));
  await old;
  assert.equal(await watch(), undefined);
  for (policy of [null, { Mode: 'BuiltIn', ProxyUrl: 'https://edge.invalid' }, { Mode: 'Unknown' },
    ...['http://edge.invalid', 'https://edge.invalid/?token=sample', 'https://key@edge.invalid',
      'https://edge.invalid/#key', 'file:///local', '/relative'].map(ProxyUrl => ({ Mode: 'External', ProxyUrl }))]) {
    await refresh();
    assert.equal(await watch(), undefined);
  }
  await catalog.signOut();
  const before = fetches;
  await refresh();
  assert.equal(fetches, before);
});

test('MediaManager probes the delivery route only once a multi-track recording has a stable original', async () => {
  const item = '1'.repeat(32), user = '2'.repeat(32);
  let live = true;
  const probes: URL[] = [];
  const catalog = await connectCatalog({
    address: 'https://library.invalid', username: 'viewer', password: '', deviceId: 'player', version: '1',
    loginSnapshot: { AccessToken: 'sample', User: { Id: user } },
    transport: async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({
        PlaySessionId: (live ? 'a' : 'b').repeat(32), MediaSources: [{
          Id: item, Container: 'mkv', IsInfiniteStream: live, SupportsDirectPlay: true, DefaultAudioStreamIndex: 1,
          MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 },
            { Type: 'Audio', Codec: 'aac', Index: 2 }],
        }],
      });
      if (url.pathname === '/Playback/MatroskaProxy') return Response.json({ Mode: 'BuiltIn' });
      if (init?.method === 'HEAD') {
        probes.push(url);
        return new Response(null, { headers: { 'X-Stream-Strip-Mode': 'server' } });
      }
      return new Response(null, { status: 204 });
    },
  });
  const watch = () => catalog.prepare(item, 0, [], true, { growingRecording: true, supportsMatroskaWindows: true });
  const growing = await watch();
  assert.ok(growing.isLive);
  assert.equal(new URL(growing.url).searchParams.has('streamDelivery'), false);
  assert.ok(!('matroskaWindows' in growing) || !growing.matroskaWindows);
  assert.equal(probes.length, 0);
  await catalog.update(growing.id, 'stop', 0, true);
  live = false;
  const archived = await watch();
  assert.ok(!archived.isLive && 'matroskaWindows' in archived && archived.matroskaWindows);
  assert.equal(probes[0]?.href, archived.matroskaWindows.endpoint);
  assert.equal(probes[0]?.searchParams.get('streamDelivery'), 'server');
  assert.equal(probes.length, 1);
  await catalog.update(archived.id, 'stop', 0, true);
});

test('only a confirmed server route restores multi-audio windows after both redirected probes fail', async () => {
  const item = '1'.repeat(32), user = '2'.repeat(32);
  for (const result of ['confirmed', 'partial', 'unknown', 'redirected', 'wrong-mode', 'single', 'login', 'transformed', 'partial-header']) {
    const probes: URL[] = [];
    const catalog = await connectCatalog({
      address: 'https://library.invalid/base', username: 'viewer', password: '', deviceId: 'player', version: '1',
      loginSnapshot: { AccessToken: 'sample', User: { Id: user } },
      transport: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({
          PlaySessionId: 'b'.repeat(32), MediaSources: [{
            Id: item, Container: 'mkv', SupportsDirectPlay: true, DefaultAudioStreamIndex: 1,
            MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 },
              ...(result === 'single' ? [] : [{ Type: 'Audio', Codec: 'aac', Index: 2 }])],
          }],
        });
        if (url.pathname === '/base/Playback/MatroskaProxy') return Response.json({ Mode: 'External', ProxyUrl: 'https://edge.invalid' });
        if (init?.method !== 'HEAD') return new Response(null, { status: 204 });
        probes.push(url);
        const route = url.searchParams.get('streamDelivery');
        if (route === 'auto' || route === 'proxy') throw new TypeError('Cross-origin redirect denied');
        const headers = new Headers();
        if (result !== 'unknown') headers.set('X-Stream-Strip-Mode', result === 'wrong-mode' ? 'redirect-proxy' : 'server');
        if (result === 'login') headers.set('Content-Type', 'text/html; charset=utf-8');
        if (result === 'transformed') headers.set('X-Stream-Stripped-Bytes', '12');
        if (result === 'partial-header') headers.set('Content-Range', 'bytes 0-7/12');
        const reply = new Response(null, { status: result === 'partial' ? 206 : 200, headers });
        if (result === 'redirected') Object.defineProperty(reply, 'redirected', { value: true });
        return reply;
      },
    });
    const stream = await catalog.prepare(item, 0, [], true, { supportsMatroskaWindows: true });
    assert.deepEqual(probes.map(url => url.searchParams.get('streamDelivery')),
      result === 'single' ? ['auto', 'proxy'] : ['auto', 'proxy', 'server']);
    assert.equal(new URL(stream.url).searchParams.get('streamDelivery'), 'server');
    assert.equal(new URL(stream.url).searchParams.get('MediaSourceId'), item);
    assert.ok('matroskaWindows' in stream);
    if (result === 'confirmed') {
      assert.equal(stream.matroskaWindows?.endpoint, probes[2]?.href);
      assert.equal(stream.matroskaWindows?.fallbackEndpoint, undefined);
      assert.equal(stream.streamStripStats?.deliveryMode, 'server');
    } else assert.equal(stream.matroskaWindows, undefined);
    await catalog.update(stream.id, 'stop', 0, true);
  }
});

test('MediaManager resolves an unlisted channel source and keeps it pinned through remux and HLS', async () => {
  const item = '1'.repeat(32), user = '2'.repeat(32), sourceId = 'plugin-source-ab-01';
  const base = 'https://library.invalid/sub/', calls: RecordedRequest[] = [];
  let listed = false, sessions = 0;
  const catalog = await connectCatalog({
    address: base, username: 'viewer', password: '', deviceId: 'player', version: '1',
    loginSnapshot: { AccessToken: 'sample', User: { Id: user } },
    transport: async (input, init) => {
      const url = new URL(String(input)), method = init?.method ?? 'GET';
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ method, url, body });
      if (url.pathname.endsWith('/Items/' + item)) return Response.json({
        Id: item, Name: 'Channel video', Type: 'Video', CanDownload: true, UserData: { PlaybackPositionTicks: 150000000 },
        MediaSources: listed ? [{ Id: sourceId, Container: 'mkv' }] : [],
      });
      if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({
        PlaySessionId: String(++sessions).padStart(32, 'f'), MediaSources: [{
          Id: sourceId, Container: 'mkv', SupportsDirectPlay: true, SupportsDirectStream: true, SupportsTranscoding: true,
          TranscodingUrl: '/Videos/' + item + '/master.m3u8?ApiKey=sample&TranscodeReasons=DirectPlayError',
          MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 },
            { Type: 'Audio', Codec: 'aac', Index: 2 }],
        }],
      });
      if (method === 'HEAD') return new Response(null, { headers: { 'X-Stream-Strip-Mode': 'server' } });
      return new Response(null, { status: 204 });
    },
  });
  const unlisted = await catalog.details(item);
  assert.equal(unlisted.versionIdIsPlaceholder, true);
  const original = await catalog.prepare(item, 15, [], true);
  assert.equal(original.mediaSourceId, sourceId);
  assert.deepEqual(original.audioIndices, [1, 2]);
  assert.equal(original.playMethod, 'DirectPlay');
  assert.equal(new URL(original.url).searchParams.get('MediaSourceId'), sourceId);
  assert.deepEqual(original.recovery?.alternatives, ['remux', 'transcode']);
  listed = true;
  const resolved = await catalog.details(item, sourceId);
  assert.equal(resolved.versionId, sourceId);
  assert.equal(resolved.position, 15);
  assert.equal(resolved.versions[0]?.downloadable, false);
  assert.equal(calls.some(c => c.url.pathname.endsWith('/Items/' + sourceId)), false);
  const options = { mediaSourceId: sourceId, subtitleStreamIndex: -1, audioStreamIndex: 2 };
  const copy = await catalog.prepare(item, 18.5, [], true, { ...options, recoveryId: 'remux' });
  assert.equal(copy.playMethod, 'DirectStream');
  assert.deepEqual(copy.audioIndices, [2]);
  assert.deepEqual(copy.audioTracks.map(track => track.index), [1, 2]);
  assert.ok(!('matroskaWindows' in copy) || copy.matroskaWindows === undefined);
  const url = new URL(copy.url);
  assert.equal(url.pathname, '/sub/Videos/' + item + '/stream.mkv');
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    MediaSourceId: sourceId, PlaySessionId: copy.id, DeviceId: 'player', ApiKey: 'sample',
    AudioStreamIndex: '2', SubtitleStreamIndex: '-1',
  });
  assert.equal(calls.filter(c => c.method === 'HEAD').length, 1);
  assert.deepEqual(copy.recovery?.alternatives, ['transcode']);
  await catalog.update(copy.id, 'start', 18.5, true, { audio: 2, subtitle: -1 });
  const encoded = await catalog.prepare(item, 18.5, [], true, { ...options, recoveryId: 'transcode' });
  assert.equal(encoded.isHls, true);
  assert.equal(encoded.selectedQualityId, 'auto');
  assert.deepEqual(encoded.recovery?.alternatives, []);
  const plans = calls.filter(c => c.url.pathname.endsWith('/PlaybackInfo')).map(c => c.body!);
  assert.deepEqual(plans.map(b => [b.MediaSourceId, b.EnableDirectPlay, b.EnableDirectStream]),
    [[undefined, true, true], [sourceId, false, true], [sourceId, false, false]]);
  assert.ok(plans.slice(1).every(b => b.AudioStreamIndex === 2 && b.SubtitleStreamIndex === -1 && b.StartTimeTicks === 185000000));
  assert.equal(calls.find(c => c.url.pathname.endsWith('/Stopped'))?.body?.PlayMethod, 'DirectStream');
  await catalog.update(encoded.id, 'stop', 18.5, true);
  assert.deepEqual(calls.filter(c => c.method === 'DELETE').map(c => c.url.searchParams.get('playSessionId')), [copy.id, encoded.id]);
  const locked = await catalog.prepare(item, 0, [], true, { ...options, qualityId: 'original' });
  assert.deepEqual(locked.recovery?.alternatives, []);
  await assert.rejects(catalog.prepare(item, 0, [], true, { ...options, qualityId: 'original', recoveryId: 'transcode' }), /unsupported/);
  await assert.rejects(catalog.prepare(item, 0, [], true, { mediaSourceId: '../private' }), /response/);
  await assert.rejects(catalog.prepare(item, 0, [], true, { mediaSourceId: 'pluginsourceab01' }), /unsupported/);
});
