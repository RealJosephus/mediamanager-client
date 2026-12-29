import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mergeCatalogEntries, resolveCardPresentation, resolveDetailTarget } from '../../packages/host-core/src/index.ts';
import { createMemoryBackend, createScopedStorage, validatePluginManifest, type SourcePreparedStream, type SourceRealtimeConnection, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { beginDeviceSignIn as beginEmbySignIn, connectEmby, connectSource as openEmby, playbackTypes as embyTypes, restoreSource as restoreEmby } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectJellyfin, connectSource as openJellyfin, playbackTypes as jfTypes, restoreSource as restoreJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { createTmdbSource } from '../../packages/plugins/source-tmdb/catalog.mjs';
import { connectSource as openManager, restoreSource as restoreManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { connectSource as openFiles } from '../../packages/plugins/source-alist/catalog.mjs';
import { mediaCard } from '../../packages/plugins/presentation-cards.mjs';
import { accessReview } from '../../packages/plugins/media-browser-auth.mjs';

async function readJson(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown> : undefined;
}

test('a session-wide playback denial retains browsable metadata without making blocked items playable', () => {
  const root = 'https://library.example/media/';
  const movie = { Id: 'b'.repeat(32), Name: 'Film', Type: 'Movie', PlayAccess: 'None', CanDownload: true };
  assert.equal(mediaCard(movie, { root }), undefined);
  assert.equal(mediaCard(movie, { root, playbackAllowed: true }), undefined);
  const readonly = { root, playbackAllowed: false, canDownload: true };
  const card = mediaCard(movie, readonly);
  assert.equal(card?.playable, false);
  assert.equal(card?.canDownload, true);
  assert.equal(mediaCard({ ...movie, PlayAccess: 'Full' }, readonly)?.playable, false);
  assert.equal(mediaCard({ ...movie, Type: 'Series', IsFolder: true }, readonly)?.kind, 'series');
  assert.equal(mediaCard({ ...movie, IsPlaceHolder: true }, readonly), undefined);
});

test('rechecking an ordinary login preserves the group until its actual grants change', async () => {
  const user = { Id: 'member', Name: 'Alice', Policy: { SyncPlayAccess: 'CreateAndJoinGroups' } };
  const policy = { ...user.Policy, IsAdministrator: false };
  const review = accessReview(async () => Response.json({ ...user, Policy: policy, ServerId: 'movies' }), user, 'movies');
  assert.ok(review);
  const signal = new AbortController().signal;
  assert.deepEqual(await review(signal), { username: 'Alice', reload: false });
  policy.IsAdministrator = true;
  assert.deepEqual(await review(signal), { username: 'Alice', reload: true, catalogChanged: true });
  policy.IsAdministrator = false;
  policy.SyncPlayAccess = 'JoinGroups';
  assert.deepEqual(await review(signal), { username: 'Alice', reload: true });
});

test('restoring an Emby dashboard verifies the current administrator before admitting subscriptions', async () => {
  const address = 'https://library.example/media', user = 'f'.repeat(32);
  const login = { User: { Id: user, Policy: { IsAdministrator: true } }, ServerId: 'upstream', AccessToken: 'credential' };
  const storage = createScopedStorage(createMemoryBackend(), 'source-emby', 'dashboard');
  await storage.set('session', JSON.stringify({ address, login }));
  const current = { ...login.User, ServerId: login.ServerId };
  const context = { storage, address, deviceId: 'desktop', appVersion: '1', locale: 'en-US',
    async fetch(input: Parameters<typeof fetch>[0]) {
      assert.equal(String(input), address + '/emby/Users/' + user);
      return Response.json(current);
    } };
  const session = await restoreEmby(context);
  assert.equal(session.accountKind, 'user');
  const feeds = session.realtime?.adminFeeds;
  assert.ok(feeds);
  assert.deepEqual(feeds.libraries, { event: 'RefreshProgress' });
  for (const [topic, name, options] of [['sessions', 'Sessions', '0,1500,0,true'], ['tasks', 'ScheduledTasksInfo', '0,1000'],
    ['activity', 'ActivityLogEntry', '0,1500'], ['extensions', 'ActivityLogEntry', '0,1500']] as const) {
    const feed: NonNullable<SourceRealtimeConnection['adminFeeds']>[string] = feeds[topic]!;
    assert.ok(feed.start && feed.stop);
    assert.deepEqual(JSON.parse(feed.start), { MessageType: name + 'Start', Data: options });
    assert.deepEqual(JSON.parse(feed.stop), { MessageType: name + 'Stop' });
    assert.equal(feed.event, name);
  }
});

for (const [source, restore] of [['Emby', restoreEmby], ['Jellyfin', restoreJellyfin], ['MediaManager', restoreManager]] as const) {
  test(source + ' restores grants only from a matching account, including promotions, demotions and offline use', async () => {
    const address = 'https://library.example/media', user = 'f'.repeat(32);
    const login = { User: { Id: user, Name: 'Old name', Policy: { IsAdministrator: false, EnableLiveTvAccess: false } },
      ServerId: 'upstream', AccessToken: 'credential' };
    const storage = createScopedStorage(createMemoryBackend(), 'source', 'dashboard');
    const persist = () => storage.set('session', JSON.stringify({ address, login }));
    await persist();
    const current = { Id: user, Name: 'New name', ServerId: login.ServerId, Policy: { IsAdministrator: true, EnableLiveTvAccess: true } };
    let response = () => Response.json(current);
    let requests = 0;
    const context = { storage, address, deviceId: 'desktop', appVersion: '1', locale: 'en-US',
      async fetch(input: Parameters<typeof fetch>[0], init?: RequestInit) {
        requests++;
        assert.equal(String(input), address + (source === 'Emby' ? '/emby/Users/' + user : '/Users/Me'));
        assert.match(new Headers(init?.headers).get(source === 'Emby' ? 'X-Emby-Authorization' : 'Authorization') ?? '',
          /Token="credential"/);
        return response();
      } };
    const promoted: SourceSession = await restore(context);
    assert.equal(promoted.username, 'New name');
    assert.ok(promoted.realtime?.adminFeeds);
    assert.ok(promoted.loadAdminState);
    assert.ok(promoted.scheduleRecording);
    const signal = new AbortController().signal;
    response = () => Response.json({ ...current, Name: 'Renamed', Configuration: { ProfilePin: 'private' } });
    assert.deepEqual(await promoted.reviewAccess!(signal), { username: 'Renamed', reload: false });
    response = () => Response.json({ ...current, Policy: { ...current.Policy, EnableLiveTvAccess: false } });
    assert.deepEqual(await promoted.reviewAccess!(signal), { username: 'New name', reload: true });
    const policy = { ...current.Policy, EnableAllFolders: false, EnabledFolders: ['north', 'south'],
      BlockedTags: ['Private'], AccessSchedules: [{ DayOfWeek: 'Tuesday', StartHour: 10, EndHour: 18 }] };
    response = () => Response.json({ ...current, Policy: policy });
    assert.deepEqual(await promoted.reviewAccess!(signal), { username: 'New name', reload: true, catalogChanged: true });
    const limited: SourceSession = await restore(context);
    assert.match(limited.catalogScope!, /^[0-9a-f]{64}$/);
    assert.notEqual(limited.catalogScope, promoted.catalogScope);
    response = () => Response.json({ ...current, Policy: { ...policy, EnabledFolders: ['south', 'north'],
      AccessSchedules: [{ StartHour: 10, EndHour: 18, DayOfWeek: 'Tuesday' }] } });
    assert.deepEqual(await limited.reviewAccess!(signal), { username: 'New name', reload: false });
    assert.equal((await restore(context)).catalogScope, limited.catalogScope);
    const edits = [{ BlockedTags: [] }, { EnabledFolders: ['north'] }, { BlockedMediaFolders: ['south'] },
      { AllowedTags: ['Family'] }, { ExcludedSubFolders: ['first'] }, { MaxParentalRating: 12 },
      { MaxParentalSubRating: 2 }, { BlockUnratedItems: ['Movie'] }, { EnableAllChannels: false },
      { BlockedChannels: ['station'] }, { AccessSchedules: [{ DayOfWeek: 'Tuesday', StartHour: 10, EndHour: 17 }] }];
    for (const edit of edits) {
      response = () => Response.json({ ...current, Policy: { ...policy, ...edit } });
      assert.deepEqual(await limited.reviewAccess!(signal), { username: 'New name', reload: true, catalogChanged: true });
    }
    login.User.Policy.IsAdministrator = true;
    await persist();
    for (response of [() => Response.json({ ...current, Policy: { IsAdministrator: false, EnableLiveTvAccess: false } }),
      () => new Response(null, { status: 503 }), () => Response.json({ ...current, Policy: [] })]) {
      const restored: SourceSession = await restore(context);
      assert.equal(restored.accountKind, 'user');
      assert.equal(restored.realtime?.adminFeeds, undefined);
      assert.equal('loadAdminState' in restored, false);
      assert.equal(restored.scheduleRecording, undefined);
    }
    for (const mismatch of [{ ServerId: 'unrelated' }, { Id: 'e'.repeat(32) }]) {
      response = () => Response.json({ ...current, ...mismatch });
      await assert.rejects(restore(context), /identity-mismatch/);
    }
    response = () => Response.json({ ...current, Policy: { ...current.Policy,
      EnableMediaPlayback: false, EnableContentDownloading: false } });
    const restricted: SourceSession = await restore(context);
    assert.equal(restricted.playbackAllowed, false);
    const item = 'a'.repeat(32);
    assert.ok(restricted.scheduleRecording, 'A playback restriction does not revoke DVR administration');
    await assert.rejects(restricted.prepare!(item, 0, [], true), /forbidden/);
    await assert.rejects(restricted.prepareTrack!(item, []), /forbidden/);
    await assert.rejects(restricted.prepareNextTrack!(item, []), /forbidden/);
    await assert.rejects(restricted.prepareLiveChannel!(item, [], true), /forbidden/);
    await assert.rejects(restricted.downloadSource!(item, item), /forbidden/);
    await assert.rejects(restricted.openDownload!(item, item, { signal }), /forbidden/);
    response = () => Response.json({ ...current, Policy: { IsAdministrator: true, IsDisabled: true } });
    await assert.rejects(restore(context), /unauthorized/);
    response = () => new Response(null, { status: 401 });
    await assert.rejects(restore(context), /unauthorized/);
    await assert.rejects(restore({ ...context, address: address + '/unrelated' }), /forbidden/);
    assert.equal(requests, 11 + 4 + edits.length, 'The denied sources never issue playback or download requests');
  });
}

test('source adapters reject empty query and fragment delimiters before contacting a mounted server', async () => {
  let requests = 0;
  const context = { deviceId: 'device', appVersion: '1', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source', 'slot'),
    async fetch() { requests++; return new Response(null, { status: 404 }); } };
  for (const suffix of ['?', '#', '?#']) {
    const address = 'https://media.example/api' + suffix;
    for (const connect of [openManager, openJellyfin, openEmby, openFiles]) {
      await assert.rejects(async () => connect({ address, username: 'viewer', password: 'pass' }, context), /address/);
    }
    assert.throws(() => createTmdbSource({ apiToken: 'token', baseUrl: address }), /address/);
  }
  assert.equal(requests, 0);
});

test('only the consenting slot mints a direct MKV ticket and renewal ends with that selection', async () => {
  const address = 'https://library.example/media', base = 'https://edge.example/route/';
  const id = 'a'.repeat(32), user = 'b'.repeat(32), playSession = 'c'.repeat(32);
  for (const [kind, connect, restore] of [['emby', openEmby, restoreEmby], ['jellyfin', openJellyfin, restoreJellyfin]] as const) {
    const backend = createMemoryBackend(), enabled = createScopedStorage(backend, kind, 'one'), off = createScopedStorage(backend, kind, 'two');
    let mints = 0, direct = true, resolvedBase = base;
    let directUrl: string | undefined;
    let conflict: 'edition' | 'embedded' | 'sidecar' | undefined;
    let flags: Record<string, unknown> = {};
    const context = (storage: typeof enabled) => ({ storage, deviceId: 'device', appVersion: '1', locale: 'en-US',
      fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = new URL(String(input));
        assert.equal(url.origin, new URL(address).origin);
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'session', User: {
          Id: user, Policy: { EnableMediaPlayback: true, SyncPlayAccess: 'None' } } });
        if (url.pathname.endsWith('/PlaybackInfo')) return Response.json({ PlaySessionId: playSession, MediaSources: [
          { Id: id, SupportsDirectPlay: direct, SupportsDirectStream: !!directUrl, DirectStreamUrl: directUrl, ...flags,
            Container: 'mkv', DefaultAudioStreamIndex: 1, MediaStreams: [
            { Type: 'Video', Codec: 'h264', Index: conflict === 'embedded' ? 1 : 0 }, { Type: 'Audio', Codec: 'flac', Index: 1 },
            { Type: 'Audio', Codec: 'flac', Index: 2 },
            ...conflict === 'sidecar' ? [{ Type: 'Subtitle', Codec: 'srt', Index: 2, IsExternal: true }] : [],
          ] }, ...conflict === 'edition' ? [{ Id: id.toUpperCase(), RequiresOpening: true }] : []] });
        if (url.pathname.endsWith('/mediamanager-proxy/tickets')) {
          mints++;
          assert.equal(init?.redirect, 'error');
          assert.equal(init?.credentials, 'omit');
          assert.equal(new Headers(init?.headers).get('X-Emby-Token'), 'session');
          assert.equal(JSON.parse(String(init?.body)).mediaSourceId, id);
          assert.deepEqual(JSON.parse(String(init?.body)).audioStreamIndices, [1, 2]);
          return Response.json({ endpoint: resolvedBase + 'stream?ticket=opaque.signature', audioStreamIndices: [1, 2],
            expiresAtMs: Date.now() + (mints === 1 ? 3000 : 299000) });
        }
        return new Response(null, { status: 204 });
      } });
    const values = { address, username: 'viewer', password: '' };
    await connect({ ...values, externalProxy: true, externalProxyUrl: base }, context(enabled));
    const other = await connect({ ...values, externalProxyUrl: base }, context(off));
    const opted = await restore(context(enabled));
    assert.equal(other.accountKind, 'user');
    assert.equal(opted.accountKind, 'user');
    const options = { supportsMatroskaWindows: true };
    assert.ok(!('matroskaWindows' in await other.prepare(id, 0, [], true, options)));
    await off.set('externalProxy', 'true'); // An older boolean alone grants nothing.
    const unapproved = await restore(context(off));
    assert.equal(unapproved.accountKind, 'user');
    assert.ok(!('matroskaWindows' in await unapproved.prepare(id, 0, [], true, options)));
    assert.ok(!('matroskaWindows' in await opted.prepare(id, 0, [], true))); // Native/TV raw ranges.
    direct = false;
    await assert.rejects(opted.prepare(id, 0, [], true, options), /unsupported/);
    direct = true;
    if (kind === 'emby') {
      for (const candidate of ['https://cdn.invalid/Videos/' + id + '/stream.mkv?Static=true',
        '/Videos/' + id + '/stream.mkv?Static=true&LivestreamID=other',
        '/Videos/' + id + '/original.mkv?oPentoken=tuner',
        '/Videos/' + id + '/original.mkv?Static=true&STATIC=true',
        '/Videos/' + id + '/stream.mkv?Static=true&MediaSourceId=' + id + '&mediasourceid=' + id,
        '/Videos/' + id + '/stream.mkv?Static=false', '/Videos/' + id + '/stream.mkv?Static=true&MediaSourceId=other']) {
        directUrl = candidate;
        const remote: SourcePreparedStream = await opted.prepare(id, 0, [], true, options);
        assert.equal(remote.playMethod, 'DirectStream');
        assert.ok(!('matroskaWindows' in remote));
      }
      directUrl = '/Videos/' + id + '/stream.mkv?static=true&mediaSourceId=' + id + '&api_key=session&Tag=a%2bb';
    }
    for (flags of [{ Type: 2 }, { Type: 'placeholder' }, { IsPlaceHolder: true }, { IsPlaceholder: true },
      { RequiresOpening: true }, { RequiresClosing: true }, { LiveStreamId: 'other' }]) {
      await assert.rejects(opted.prepare(id, 0, [], true, options), /unsupported/);
    }
    flags = { IsInfiniteStream: true };
    const recording: SourcePreparedStream = await opted.prepare(id, 0, [], true, { ...options, growingRecording: true });
    assert.ok(recording.isLive && !recording.matroskaWindows);
    flags = {};
    for (conflict of ['edition', 'embedded', 'sidecar'] as const) {
      const original: SourcePreparedStream = await opted.prepare(id, 0, [], true, options);
      assert.equal(original.playMethod, 'DirectPlay');
      assert.equal(original.matroskaWindows, undefined);
      assert.deepEqual(original.audioIndices, conflict === 'edition' ? [1, 2] : []);
    }
    conflict = undefined;
    assert.equal(mints, 0);
    const stream = await opted.prepare(id, 0, [], true, options);
    if (kind === 'emby') assert.equal(stream.url, address + '/emby' + directUrl);
    assert.equal(stream.playMethod, 'DirectPlay');
    assert.ok('matroskaWindows' in stream && stream.matroskaWindows?.endpoint.startsWith(base));
    assert.equal(new URL(stream.url).origin, new URL(address).origin);
    const endpoint = stream.matroskaWindows!.endpoint;
    assert.equal(await opted.renewMatroskaWindows?.('different-session', endpoint), undefined);
    assert.equal(await opted.renewMatroskaWindows?.(stream.id, 'retired-ticket'), undefined);
    assert.ok(await opted.renewMatroskaWindows?.(stream.id, endpoint));
    await (await restore(context(enabled))).matroskaProxyBase?.(null);
    assert.equal(await opted.renewMatroskaWindows?.(stream.id, endpoint), undefined);
    assert.equal(mints, 2);
    await opted.update(stream.id, 'stop', 0, true);
    await opted.matroskaProxyBase?.(base);
    assert.equal(await opted.renewMatroskaWindows?.(stream.id, endpoint), undefined);
    resolvedBase = 'https://other.example/';
    const rejected = await opted.prepare(id, 0, [], true, options);
    assert.ok('streamStripStats' in rejected && rejected.streamStripStats?.deliveryMode === 'server' && !rejected.matroskaWindows);
    await opted.signOut(); await other.signOut();
  }
});

test('all built-in source plugin manifests pass strict portable validation', async () => {
  for (const id of ['source-mediamanager', 'source-jellyfin', 'source-emby', 'source-tmdb']) {
    const path = fileURLToPath(new URL(`../../packages/plugins/${id}/manifest.json`, import.meta.url));
    const parsed = JSON.parse(await readFile(path, 'utf8'));
    const result = validatePluginManifest(parsed);
    assert.equal(result.valid, true, `${id} manifest invalid: ${result.valid ? '' : result.errors.join('; ')}`);
    if (id === 'source-tmdb') {
      assert.equal(parsed.defaultEnabled, false);
      assert.deepEqual(parsed.sourceCapabilities, ['catalog', 'metadata', 'search']);
    }
  }
});

test('source-jellyfin identifies MediaManager and reports playback to its server', async t => {
  const userId = '1'.repeat(32);
  const token = '2'.repeat(32);
  const movieId = 'a'.repeat(32);
  const deviceId = 'd'.repeat(32);
  const seen: { method: string; url: string; headers: Record<string, string | string[] | undefined> }[] = [];

  const server = createServer(async (req, res) => {
    seen.push({ method: req.method ?? 'GET', url: req.url ?? '/', headers: req.headers });
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/Users/AuthenticateByName') {
      json(200, { ServerId: 'jf-srv', AccessToken: token, User: { Id: userId, Name: 'JF User' } });
      return;
    }
    if (url.pathname === `/Users/${userId}/Items`) {
      json(200, {
        Items: [{ Id: movieId, Type: 'Movie', Name: 'Stealth Film', ProductionYear: 2026, PremiereDate: '2026-05-01',
          ProviderIds: { Tmdb: '4242', Imdb: 'TT0004242' } }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/Items/${movieId}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: 'f'.repeat(32),
        MediaSources: [{ Id: movieId, SupportsDirectPlay: false, SupportsTranscoding: true, TranscodingSubProtocol: 'hls',
          TranscodingUrl: `/videos/${movieId}/master.m3u8?ApiKey=${token}` }],
      });
      return;
    }
    if (url.pathname.startsWith('/Sessions/') || url.pathname === '/Videos/ActiveEncodings') {
      res.writeHead(204).end();
      return;
    }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const jf = await connectJellyfin({
    address: `http://127.0.0.1:${address.port}`, username: 'JF User', password: 'pw', deviceId, version: '1.2.3',
  });
  try {
    const page = await jf.browse('Movie', '', 0);
    assert.deepEqual(page.entries[0]?.providerIds, { tmdb: '4242', imdb: 'tt0004242' });
    const stream = await jf.prepare(movieId, 0, jfTypes, true);
    assert.equal(stream.isHls, true);
    await jf.update(stream.id, 'start', 0, false);
    await jf.update(stream.id, 'stop', 12, true);
  } finally {
    await jf.signOut();
  }

  assert.ok(seen.length >= 6);
  for (const req of seen) {
    const auth = String(req.headers.authorization ?? '');
    assert.match(auth, /^MediaBrowser Client="MediaManager"/);
    assert.ok(auth.includes('Version="1.2.3"'));
    assert.ok(!req.url.toLowerCase().includes('/api/danmu'), 'Must never blindly probe /api/danmu');
  }
  assert.ok(seen.some(req => req.method === 'DELETE' && req.url.startsWith('/Videos/ActiveEncodings?')));
});

test('source-emby authenticates API calls with headers and redirected direct play with api_key', async t => {
  const token = 'embytoken123';
  const userId = 'u-1';
  const movieId = 'item-77';
  const seen: { method: string; url: string; auth: string; tokenHeader: string }[] = [];
  const reads: { url: URL; range?: string; tokenHeader?: string }[] = [];

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/emby/Videos/item-77/stream' || url.pathname === '/delivery') {
      reads.push({ url, range: req.headers.range, tokenHeader: req.headers['x-emby-token']?.toString() });
      if (url.pathname === '/delivery') {
        res.writeHead(206, { 'Content-Type': 'video/x-matroska', 'Content-Range': 'bytes 0-3/17' })
          .end(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]));
      } else if (url.searchParams.get('api_key') === token) {
        res.writeHead(302, { Location: '/delivery' }).end();
      } else {
        // A successful HTTP status can conceal an authentication error from the demuxer.
        res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ code: 500, error: 'Invalid api' }));
      }
      return;
    }
    seen.push({
      method: req.method ?? 'GET',
      url: req.url ?? '/',
      auth: String(req.headers['x-emby-authorization'] ?? ''),
      tokenHeader: String(req.headers['x-emby-token'] ?? ''),
    });
    await readJson(req);
    const json = (status: number, value: unknown) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/emby/Users/AuthenticateByName') {
      json(200, { ServerId: 'emby-srv', AccessToken: token, User: { Id: userId, Name: 'Emby Viewer' } });
      return;
    }
    if (url.pathname === `/emby/Users/${userId}/Items`) {
      json(200, {
        Items: [{ Id: movieId, Type: 'Movie', Name: 'Emby Cut', ProductionYear: 2026, ProviderIds: { Tmdb: '4242' } }],
        TotalRecordCount: 1,
      });
      return;
    }
    if (url.pathname === `/emby/Items/${movieId}/PlaybackInfo`) {
      json(200, {
        PlaySessionId: 'sess-emby-1',
        MediaSources: [{ Id: 'src-1', Container: 'mkv', SupportsDirectPlay: true, FullSubtitleStreamIndex: 4, MediaStreams: [
          { Type: 'Video', Index: 0, Codec: 'h264' }, { Type: 'Audio', Index: 1, Codec: 'aac' },
          { Type: 'Subtitle', Index: 3, Codec: 'ass', IsForced: true }, { Type: 'Subtitle', Index: 4, Codec: 'srt', Language: 'fra' },
        ] }],
      });
      return;
    }
    if (url.pathname.startsWith('/emby/Sessions/')) { res.writeHead(204).end(); return; }
    json(404, {});
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const emby = await connectEmby({
    address: `http://127.0.0.1:${address.port}`, username: 'Emby Viewer', password: 'pw', deviceId: 'dev-emby', version: '2.1.0',
  });
  try {
    const page = await emby.browse('Movie', '', 0);
    assert.equal(page.entries[0]?.title, 'Emby Cut');
    const stream = await emby.prepare(movieId, 0, embyTypes, true);
    assert.equal(stream.extension, 'mkv');
    assert.deepEqual(stream.subtitleIndices, [3, 4]);
    const response = await fetch(stream.url, { headers: { Range: 'bytes=0-3' } });
    assert.equal(response.status, 206);
    assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0x1a, 0x45, 0xdf, 0xa3]);
    assert.deepEqual(reads.map(read => [read.url.pathname, read.range, read.tokenHeader]),
      [['/emby/Videos/item-77/stream', 'bytes=0-3', undefined], ['/delivery', 'bytes=0-3', undefined]]);
    assert.deepEqual(Object.fromEntries(reads[0]!.url.searchParams), {
      Static: 'true', MediaSourceId: 'src-1', DeviceId: 'dev-emby', PlaySessionId: 'sess-emby-1', api_key: token,
    });
    assert.deepEqual(reads[0]!.url.searchParams.getAll('api_key'), [token]);
    assert.equal(reads[1]!.url.search, '');
    assert.deepEqual(stream.rewindSubtitles, { fullIndex: 4, forcedIndices: [3] });
    await emby.update(stream.id, 'start', 0, false);
    await emby.update(stream.id, 'stop', 5, true);
  } finally {
    await emby.signOut();
  }

  for (const req of seen) {
    assert.ok(req.url.startsWith('/emby/'));
    assert.match(req.auth, /^MediaBrowser Client="MediaManager"/);
    assert.ok(req.auth.includes('Version="2.1.0"'));
  }
  assert.equal(seen[1]?.tokenHeader, token);
});

for (const code of ['PlanLimitExceeded', 'RateLimitExceeded']) test('Emby ' + code + ' stops before any media read, proxy ticket or session report', async () => {
  const calls: string[] = [];
  const emby = await connectEmby({
    address: 'https://library.example', username: 'viewer', password: '', deviceId: 'player', version: '1.0.0',
    async transport(input, init) {
      const { pathname } = new URL(String(input));
      calls.push((init?.method ?? 'GET') + ' ' + pathname);
      if (pathname === '/emby/Users/AuthenticateByName') {
        return Response.json({ AccessToken: 'session', User: { Id: '42', Policy: { EnableMediaPlayback: true } } });
      }
      if (pathname === '/emby/Items/77/PlaybackInfo') {
        return Response.json({ ErrorCode: code, MediaSources: [] });
      }
      return new Response(null, { status: 204 });
    },
  });
  try {
    await assert.rejects(emby.prepare('77', 0, embyTypes, true, { supportsMatroskaWindows: true }), /^Error: playback-limit$/);
    await assert.rejects(emby.prepareTrack('77', [{ contentType: 'audio/mpeg', containers: ['mp3'], audioCodecs: ['mp3'] }]),
      /^Error: playback-limit$/);
    assert.ok(emby.liveTv);
    await assert.rejects(emby.liveTv.prepareLiveChannel('77', embyTypes, true), /^Error: playback-limit$/);
  } finally { await emby.signOut(); }
  assert.deepEqual(calls, ['POST /emby/Users/AuthenticateByName', ...Array(3).fill('POST /emby/Items/77/PlaybackInfo'),
    'POST /emby/Sessions/Logout']);
});

test('Emby closes the allocated tuner when live opening returns a playback limit', async () => {
  const calls: string[] = [];
  const client = await connectEmby({
    address: 'https://library.example', username: 'viewer', password: '', deviceId: 'player', version: '1.0.0',
    async transport(input) {
      const { pathname, searchParams } = new URL(String(input));
      calls.push(pathname);
      if (pathname.endsWith('/AuthenticateByName')) return Response.json({ AccessToken: 'session', User: { Id: '42' } });
      if (pathname.endsWith('/PlaybackInfo')) return Response.json({
        PlaySessionId: 'session', MediaSources: [{ RequiresOpening: true, OpenToken: 'temporary' }],
      });
      if (pathname.endsWith('/Open')) return Response.json({ ErrorCode: 'RateLimitExceeded',
        MediaSource: { RequiresClosing: true, LiveStreamId: 'allocated' } });
      if (pathname.endsWith('/Close')) assert.equal(searchParams.get('LiveStreamId'), 'allocated');
      return new Response(null, { status: 204 });
    },
  });
  try {
    await assert.rejects(client.liveTv!.prepareLiveChannel('77', embyTypes, true), /^Error: playback-limit$/);
  } finally { await client.signOut(); }
  assert.deepEqual(calls, ['/emby/Users/AuthenticateByName', '/emby/Items/77/PlaybackInfo',
    '/emby/LiveStreams/Open', '/emby/LiveStreams/Close', '/emby/Sessions/Logout']);
});

test('Emby Connect exchanges the confirmed PIN only at an address registered for the server', async t => {
  const address = 'https://connected.example.test/base';
  const storage = createScopedStorage(createMemoryBackend(), 'source-emby', 'connect');
  let confirmed = false, registered = false, exchanges = 0;
  const cloud: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    assert.equal(url.origin, 'https://connect.emby.media');
    assert.equal(headers.get('X-Application'), 'MediaManager/1');
    if (url.pathname === '/service/pin' && init?.method === 'POST') {
      assert.equal(new URLSearchParams(String(init.body)).get('deviceId'), 'paired-device');
      return Response.json({ Pin: 'ABC12', DeviceId: 'paired-device' });
    }
    if (url.pathname === '/service/pin') return Response.json({ IsConfirmed: confirmed, IsExpired: false });
    if (url.pathname === '/service/pin/authenticate') {
      assert.equal(new URLSearchParams(String(init?.body)).get('pin'), 'ABC12');
      return Response.json({ UserId: 'connect-user', AccessToken: 'cloud-token' });
    }
    assert.equal(url.pathname, '/service/servers');
    assert.equal(headers.get('X-Connect-UserToken'), 'cloud-token');
    return Response.json([{ SystemId: 'registered-server', AccessKey: 'exchange-token',
      Url: registered ? address : 'https://registered.example.test/base' }]);
  };
  t.mock.method(globalThis, 'fetch', cloud);
  const transport: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, new URL(address).origin);
    if (url.pathname === '/base/emby/System/Info/Public') return Response.json({ Id: 'registered-server' });
    if (url.pathname === '/base/emby/Connect/Exchange') {
      exchanges++;
      assert.equal(url.searchParams.get('X-Emby-Client'), 'MediaManager');
      assert.equal(url.searchParams.get('X-Emby-Client-Version'), '1');
      assert.equal(url.searchParams.get('X-Emby-Token'), 'exchange-token');
      return Response.json({ LocalUserId: 'local-user', AccessToken: 'local-token' });
    }
    assert.equal(url.pathname, '/base/emby/Users/local-user');
    assert.equal(new Headers(init?.headers).get('X-Emby-Token'), 'local-token');
    return Response.json({ Id: 'local-user', Name: 'Paired account' });
  };
  const context = { deviceId: 'paired-device', appVersion: '1', locale: 'en-US', storage, fetch: transport };
  const pending = await beginEmbySignIn({ address }, context);
  assert.equal(pending.verificationUrl, 'https://emby.media/pin');
  const signal = AbortSignal.timeout(10000);
  assert.equal(await pending.poll(signal), undefined);
  confirmed = true;
  await assert.rejects(pending.poll(signal), /forbidden/);
  assert.equal(exchanges, 0);
  registered = true;
  const approved = await (await beginEmbySignIn({ address }, context)).poll(signal);
  assert.equal(approved?.userId, 'local-user');
  assert.equal((await restoreEmby(context)).userId, 'local-user');
  assert.doesNotMatch(await storage.get('session') ?? '', /cloud-token|exchange-token/);
  assert.equal(exchanges, 1);
});

test('TMDB API keys and bearer tokens are exclusive and the built-in credential never reaches a mirror', async t => {
  const requests: { authorization?: string; key: string | null }[] = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url!, 'http://localhost');
    requests.push({ authorization: request.headers.authorization, key: url.searchParams.get('api_key') });
    response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"results":[]}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const baseUrl = `http://127.0.0.1:${address.port}/3/`;
  for (const custom of [baseUrl, 'https://api.themoviedb.org.evil.invalid/3/', 'https://api.themoviedb.org/other/', 'http://api.themoviedb.org/3/']) {
    assert.throws(() => createTmdbSource({ baseUrl: custom }), /unauthorized/);
  }
  await createTmdbSource({ baseUrl, apiToken: 'd'.repeat(32) }).discover('movie');
  await createTmdbSource({ baseUrl, apiToken: 'custom-bearer' }).discover('series');
  assert.deepEqual(requests, [{ authorization: undefined, key: 'd'.repeat(32) }, { authorization: 'Bearer custom-bearer', key: null }]);
});

test('discovery localizes artwork, validates credits and trailers and refreshes episodes by season', async t => {
  const reads: string[] = [];
  t.mock.method(globalThis, 'fetch', async (input: URL) => {
    const url = new URL(input);
    reads.push(url.pathname);
    assert.equal(url.searchParams.get('language'), 'zh-CN');
    if (url.pathname === '/3/tv/42') {
      assert.equal(url.searchParams.get('include_image_language'), 'zh,en,null');
      assert.match(url.searchParams.get('append_to_response')!, /credits,videos,content_ratings/);
      return Response.json({ id: 42, name: 'The coast', genres: [{ name: 'Travel' }, { name: ' Travel ', id: 20 }, { id: 99 }],
        production_companies: [{ id: 9, name: 'Ocean' }, { id: -1, name: 'Other' }, { id: 2, name: ' ' }], number_of_episodes: 12,
        images: { posters: [{ iso_639_1: 'en', file_path: '/en.png' }, { iso_639_1: 'zh', file_path: '/local.jpg' }],
          backdrops: [{ iso_639_1: null, file_path: '/sky.jpg' }] },
        content_ratings: { results: [{ iso_3166_1: 'US', rating: 'TV-14' }, { iso_3166_1: 'CN', rating: 'A' }] },
        created_by: [{ name: 'Director', id: 1 }],
        credits: { cast: [{ id: 1, name: 'Director' }, { name: 'Visitor', id: 2, profile_path: '/../file.jpg' }] },
        videos: { results: [{ site: 'Vimeo', type: 'Trailer', key: '12345' },
          { site: 'YouTube', type: 'Trailer', key: '../unsafe' }, { site: 'Vimeo', type: 'Clip', key: '567' }] },
        seasons: [{ name: 'Specials', season_number: 0 }, { name: 'Coast', season_number: 1 }] });
    }
    return Response.json({ season_number: 0, episodes: [
      { id: 4, show_id: 42, episode_number: 2, runtime: 24, still_path: '/scene.jpg', name: 'Arrival' },
      { id: 5, show_id: 43, episode_number: 3 }, { id: 6, season_number: 1, episode_number: 4 },
    ] });
  });
  const client = createTmdbSource({ apiToken: 'fixture', locale: 'zh-CN' });
  const { data } = await client.details('series', '42');
  assert.equal(data.posterUrl, 'https://image.tmdb.org/t/p/w500/local.jpg');
  assert.equal(data.backdropUrl, 'https://image.tmdb.org/t/p/w1280/sky.jpg');
  assert.deepEqual(data.people?.map(person => person.name), ['Director', 'Visitor']);
  assert.equal(data.people?.[1]?.imageUrl, undefined);
  assert.equal(data.contentRating, 'A');
  assert.deepEqual(data.genres, ['Travel']);
  assert.deepEqual(data.genreItems, [{ id: '20', name: 'Travel' }]);
  assert.deepEqual(data.studios, [{ id: '9', name: 'Ocean' }, { id: undefined, name: 'Other' }]);
  assert.deepEqual(data.remoteTrailers?.map(video => video.url), ['https://vimeo.com/12345']);
  assert.deepEqual(data.seasons?.map(season => season.id), ['0', '1']);
  const [special, concurrent] = await Promise.all([client.episodes('42', '0'), client.episodes('42', '0')]);
  assert.deepEqual(special.data.map(row => [row.id, row.duration, row.thumbUrl]), [['4', 1440, 'https://image.tmdb.org/t/p/w500/scene.jpg']]);
  assert.deepEqual(concurrent, special);
  await assert.rejects(client.episodes('42', '1'), /response/);
  await assert.rejects(client.episodes('42', '../other'), /response/);
  assert.deepEqual(reads, ['/3/tv/42', '/3/tv/42/season/0', '/3/tv/42/season/1']);
});

test('TMDB coalesces only pending requests and picks up new results immediately on the next visit', async t => {
  let hits = 0;
  let version = 1;
  let status = 200;

  const server = createServer((req, res) => {
    hits++;
    if (status !== 200) { res.writeHead(status).end(); return; }
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const json = (value: unknown) => res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (url.pathname === '/3/discover/movie') {
      json({
        total_pages: 1,
        results: [{ id: 4242, title: `TMDB Film v${version}`, release_date: '2026-05-01', poster_path: '/p.jpg', overview: 'TMDB blurb' }],
      });
      return;
    }
    if (url.pathname === '/3/movie/4242') {
      json({
        id: 4242, title: `TMDB Film v${version}`, release_date: '2026-05-01', poster_path: '/p.jpg', overview: 'TMDB detail',
        external_ids: { imdb_id: 'tt0004242' },
      });
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise<void>(resolve => server.close(() => resolve())); });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const tmdb = createTmdbSource({
    apiToken: 'tmdb-token', baseUrl: `http://127.0.0.1:${address.port}/3`,
  });

  const [first, same] = await Promise.all([tmdb.discover('movie'), tmdb.discover('movie')]);
  assert.deepEqual(first, same);
  assert.equal(first.data.entries[0]?.title, 'TMDB Film v1');
  assert.equal(hits, 1);

  version = 2;
  const refreshed = await tmdb.discover('movie');
  assert.equal(refreshed.data.entries[0]?.title, 'TMDB Film v2');
  assert.equal(hits, 2);

  status = 429;
  await assert.rejects(tmdb.discover('movie'), /request/);
  assert.equal(hits, 3, 'Rate limits must not trigger automatic retries');
  status = 401;
  await assert.rejects(tmdb.discover('movie'), /unauthorized/);
  assert.equal(hits, 4);
  status = 200;
  version = 3;
  assert.equal((await tmdb.discover('movie')).data.entries[0]?.title, 'TMDB Film v3');

  // Detail lookup fetches external_ids and composes with a playable server under host-core two-level priority.
  const tmdbDetail = await tmdb.details('movie', '4242');
  const { groups } = mergeCatalogEntries([
    { ...tmdbDetail.data, slotId: 'tmdb-1', itemId: tmdbDetail.data.id },
    { slotId: 'jf-1', itemId: 'jf-item', domain: 'movie', playable: true, title: 'Rough JF Scrape', providerIds: { tmdb: '4242', imdb: 'tt0004242' } },
  ]);
  assert.equal(groups.length, 1);
  assert.equal(resolveCardPresentation(groups[0]!, ['tmdb-1', 'jf-1']).slotId, 'tmdb-1');
  assert.equal(resolveDetailTarget(groups[0]!, ['tmdb-1', 'jf-1']).target.slotId, 'jf-1');
});

test('native authentication and restored requests share the declared Android client version and the same slot device', async () => {
  for (const [name, version, header, connect, restore] of [
    ['Jellyfin for Android', '2.7.3', 'authorization', openJellyfin, restoreJellyfin],
    ['Emby for Android', '3.5.82', 'x-emby-authorization', openEmby, restoreEmby],
  ] as const) {
    const seen: Headers[] = [];
    const context = {
      nativeApi: true, deviceId: 'native-slot', appVersion: '0.1.0', locale: 'en-US',
      storage: createScopedStorage(createMemoryBackend(), 'source', 'slot'),
      fetch: async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        seen.push(new Headers(init?.headers));
        if (String(input).endsWith('/Users/AuthenticateByName')) return Response.json({
          ServerId: 'server', AccessToken: 'value', User: { Id: 'b'.repeat(32), Policy: { SyncPlayAccess: 'None' } },
        });
        return Response.json({ Items: [], TotalRecordCount: 0 });
      },
    };
    const session = await connect({ address: 'https://library.example', username: 'name', password: 'pass' }, context);
    await session.browseMovies!('', 0);
    const restored = await restore(context);
    await restored.signOut();
    assert.ok(seen.length >= 3);
    for (const headers of seen) {
      const expected = 'MediaBrowser Client="' + name + '", Device="Android", DeviceId="native-slot", Version="' + version + '"';
      assert.ok(headers.get(header)?.startsWith(expected));
      assert.equal(headers.has('user-agent'), false);
    }
  }
});
