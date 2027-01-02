import assert from 'node:assert/strict';
import test from 'node:test';
import { musicProfiles } from '../../packages/app-state/src/music-playback.ts';
import { createMemoryBackend, createScopedStorage, type SourcePlugin, type SourceSession } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource as connectEmby } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectSource as connectJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { connectSource as connectMediaManager } from '../../packages/plugins/source-mediamanager/catalog.mjs';

const sources: { name: string; connect: SourcePlugin['connect'] }[] = [
  { name: 'MediaManager', connect: connectMediaManager }, { name: 'Jellyfin', connect: connectJellyfin }, { name: 'Emby', connect: connectEmby },
];

test('Jellyfin 13 merges paged music genres under authorized collections and resumes without replaying pages', async () => {
  const user = '1'.repeat(32), first = '2'.repeat(32), second = '3'.repeat(32);
  const reads: [string, number][] = [];
  let versionReads = 0, legacy = 0;
  const session: SourceSession = await connectJellyfin({ address: 'https://music.example', username: 'Listener', password: '' }, {
    locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'merged'),
    async fetch(input) {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/Users/AuthenticateByName') return Response.json({ AccessToken: 'secret',
        User: { Id: user, Name: 'Listener' }, ServerId: 'server' });
      if (pathname === '/System/Info/Public') { versionReads++; return Response.json({ Version: '13.0.0' }); }
      assert.equal(searchParams.get('UserId'), user);
      if (pathname === '/MusicGenres') { legacy++; return new Response(null, { status: 404 }); }
      if (pathname === '/UserViews') return Response.json({ Items: [
        { Id: first, CollectionType: 'music' }, { Id: '4'.repeat(32), CollectionType: 'movies' },
        { Id: second, CollectionType: 'music' },
      ] });
      assert.equal(pathname, '/Genres');
      const parent = searchParams.get('ParentId')!, offset = Number(searchParams.get('StartIndex'));
      assert.ok([first, second].includes(parent));
      assert.equal(searchParams.get('SearchTerm'), 'song');
      assert.equal(searchParams.get('IncludeItemTypes'), 'Audio');
      reads.push([parent, offset]);
      const all = Array.from({ length: 60 }, (_, i) => i).filter(i => i % 3 !== (parent === first ? 2 : 1));
      const Items = all.slice(offset, offset + 13).map(i => ({ Id: (i + 1).toString(16).padStart(32, '0'),
        Name: 'Song ' + String(i).padStart(2, '0'), Type: 'MusicGenre' }));
      return Response.json({ Items, StartIndex: offset, TotalRecordCount: all.length });
    },
  });
  assert.equal(session.accountKind, 'user');
  const a = await session.browseMusicGenres!('song', 0);
  assert.equal(a.next, 40);
  reads.length = 0;
  const b = await session.browseMusicGenres!('song', 40);
  assert.equal(b.next, null);
  assert.deepEqual(reads.slice(0, 2), [[first, 27], [second, 27]]);
  const all = [...a.entries, ...b.entries];
  assert.deepEqual(all.map(item => item.title), Array.from({ length: 60 }, (_, i) => 'Song ' + String(i).padStart(2, '0')));
  assert.ok(all.every(item => item.canMix));
  assert.equal(legacy, 1);
  assert.equal(versionReads, 1);
});

test('the administrator API key session exposes no personal music operations', async () => {
  const session: SourceSession = await connectMediaManager({ address: 'https://music.example', loginMethod: 'api-key', apiKey: 'fixture-key' }, {
    locale: 'en-US', deviceId: 'music-device', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'admin'),
    fetch: async input => {
      const path = new URL(String(input)).pathname;
      if (path === '/Auth/Keys') return Response.json([]);
      if (path === '/System/Info/Public') return Response.json({ Id: 'music-server' });
      throw new Error('Unexpected request ' + path);
    },
  });
  assert.equal(session.accountKind, 'admin-api-key');
  for (const method of ['browseArtists', 'browseAlbums', 'browseTracks', 'browseAudiobooks', 'browseMusicGenres', 'browseGenreTracks',
    'albumTracks', 'instantMix', 'prepareTrack', 'lyrics']) assert.equal(method in session, false);
});

test('Emby audiobook search pages across authorized views without including ordinary songs', async () => {
  const calls: string[] = [];
  const session: SourceSession = await connectEmby({ address: 'https://music.example', username: 'Listener', password: '' }, {
    locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'slot'),
    fetch: async input => {
      const url = new URL(String(input)), params = url.searchParams;
      if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'secret',
        User: { Id: '42', Name: 'Listener' }, ServerId: 'server' });
      if (url.pathname.endsWith('/Users/42/Views')) return Response.json({ Items: [
        { Id: '10', CollectionType: 'music' }, { Id: '11', CollectionType: 'audiobooks' },
        { Id: '../other', CollectionType: 'audiobooks' }, { Id: '12', CollectionType: 'audiobooks' },
      ] });
      assert.equal(url.pathname, '/emby/Users/42/Items');
      assert.equal(params.get('IncludeItemTypes'), 'Audio');
      assert.equal(params.get('EnableImages'), 'true');
      assert.equal(params.get('Fields'), 'Chapters');
      assert.equal(params.get('SearchTerm'), 'winter');
      const parent = params.get('ParentId')!;
      assert.ok(['11', '12'].includes(parent));
      const total = parent === '11' ? 39 : 2;
      const start = Number(params.get('StartIndex'));
      calls.push([parent, start, params.get('Limit')].join('/'));
      const count = Math.max(0, Math.min(Number(params.get('Limit')), total - start));
      return Response.json({ TotalRecordCount: total, Items: Array.from({ length: count }, (_, i) => ({
        Type: 'Audio', Id: parent + (start + i), Name: 'Winter', ImageTags: { Primary: 'cover' }, NormalizationGain: 4.5,
        RunTimeTicks: 7_200_000_000, Chapters: [{ Name: 'Return', StartPositionTicks: 3_600_000_000 }],
      })) });
    },
  });
  const first = await session.browseAudiobooks!(' winter ', 0);
  assert.equal(first.next, 40);
  assert.equal(first.entries.length, 40);
  const last = first.entries[39]!;
  assert.ok(last.isAudiobook);
  assert.equal(last.id, '120');
  assert.equal(last.replayGainDb, 4.5);
  assert.equal(new URL(last.posterUrl!).pathname, '/emby/Items/120/Images/Primary');
  assert.deepEqual(last.chapters, [{ start: 360, title: 'Return' }]);
  const second = await session.browseAudiobooks!('winter', first.next);
  assert.deepEqual(second.entries.map(book => book.id), ['121']);
  assert.equal(second.next, null);
  assert.deepEqual(calls, ['11/0/40', '12/0/1', '11/40/40', '12/1/40']);
});

for (const { name, connect } of sources) {
  test(name + ' cancels music and gallery reads before following any more pages', { timeout: 10000 }, async () => {
    const id = (n: number) => name === 'Emby' ? String(n) : String(n).repeat(32);
    const calls: string[] = [];
    let owner = new AbortController();
    const session = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'pending'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'secret',
          User: { Id: id(1), Name: 'Listener' }, ServerId: 'server' });
        const signal = init?.signal;
        assert.ok(signal && !signal.aborted);
        calls.push(url.pathname);
        if (url.pathname.endsWith('/Views')) return Response.json({ Items: [
          { Id: id(2), CollectionType: 'audiobooks' }, { Id: id(3), CollectionType: 'audiobooks' },
        ] });
        // Simulate a transport that can still deliver a complete page after cancellation.
        owner.abort();
        assert.ok(signal.aborted);
        return Response.json({ Items: [{ Id: id(4), AlbumId: id(5), Type: 'Audio', Name: 'Echo' }], TotalRecordCount: 2 });
      },
    });
    const operations: ((signal: AbortSignal) => Promise<unknown>)[] = [
      signal => session.browseArtists!('Echo', 0, signal),
      signal => session.browseMusicGenres!('Echo', 0, signal),
      signal => session.browseGenreTracks!(id(2), 'Echo', 0, signal),
      signal => session.browseAlbums!('Echo', 0, id(2), signal),
      signal => session.browseTracks!('Echo', 0, id(2), signal),
      signal => session.albumTracks!(id(5), signal),
      signal => session.instantMix!(id(4), signal),
      signal => session.browsePhotos!('Echo', 0, id(3), signal),
      signal => session.browseAudiobooks!('Echo', 0, signal),
    ];
    for (const read of operations) {
      owner = new AbortController();
      await assert.rejects(read(owner.signal), /forbidden/);
      assert.equal(owner.signal.aborted, true);
      const count = calls.length;
      await assert.rejects(read(owner.signal), /forbidden/);
      assert.equal(calls.length, count);
    }
    assert.equal(calls.length, operations.length + Number(name === 'Emby'));
  });

  test(name + ' scopes music genres, searches and track pages to the signed-in user', async () => {
    const id = (n: number) => name === 'Emby' ? String(n) : String(n).repeat(32);
    const user = id(1), genre = id(2);
    const genres = [{ Id: genre, Type: 'MusicGenre', Name: 'Soul' }];
    const session = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'genres'),
      fetch: async input => {
        const url = new URL(String(input)), params = url.searchParams;
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'secret',
          User: { Id: user, Name: 'Listener' }, ServerId: 'server' });
        if (url.pathname.endsWith('/Sessions/Logout')) return new Response(null, { status: 204 });
        assert.equal(params.get('UserId'), user);
        assert.equal(params.get('IncludeItemTypes'), 'Audio');
        if (url.pathname.endsWith('/MusicGenres')) {
          assert.equal(params.get('SearchTerm'), 'soul');
          assert.equal(params.get('StartIndex'), '4');
          return Response.json({ Items: genres, StartIndex: 4, TotalRecordCount: 6 });
        }
        assert.equal(params.get('GenreIds'), genre);
        assert.equal(params.get('StartIndex'), '1');
        assert.equal(params.get('SearchTerm'), 'blue');
        assert.ok(!params.has('ArtistIds') && !params.has('ParentId'));
        return Response.json({ Items: [{ Id: id(3), Name: 'Blue day', Type: 'Audio' }], TotalRecordCount: 2 });
      },
    });
    const read = () => session.browseMusicGenres!(' soul ', 4);
    const page = await read();
    assert.equal(page.next, 5);
    assert.equal(page.entries[0]?.canMix, true);
    const tracks = await session.browseGenreTracks!(genre, ' blue ', 1);
    assert.equal(tracks.next, null);
    assert.deepEqual(tracks.entries.map(row => row.title), ['Blue day']);
    await assert.rejects(session.browseGenreTracks!(genre + ',' + id(7), '', 0), /response/);
    genres[0]!.Type = 'Genre';
    assert.equal((await read()).entries[0]?.canMix, false);
    genres.push(genres[0]!);
    await assert.rejects(read(), /response/);
    genres.length = 0;
    await assert.rejects(read(), /response/);
  });

  test(name + ' requests the selected account mix and preserves the exact server order without exposing file paths', async () => {
    const id = (n: number) => name === 'Emby' ? String(n) : String(n).repeat(32);
    const base = name === 'Emby' ? '/base/emby/' : '/base/';
    const user = id(1), seed = id(2);
    const song = { Id: id(3), Name: 'Matinee', Type: 'Audio', RunTimeTicks: 150000000, AlbumId: id(4), Album: 'City',
      Path: '/private/music.flac', Artists: ['Orchestra', 'Quartet'], NormalizationGain: -3.2, UserData: { PlaybackPositionTicks: 5000000 } };
    const response: { Items: unknown[] } = { Items: [song, { ...song, Id: seed, Name: 'Overture' }, song] };
    let calls = 0;
    const session = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'mix'),
      fetch: async input => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'secret',
          User: { Id: user, Name: 'Listener' }, ServerId: 'server' });
        if (url.pathname.endsWith('/Sessions/Logout')) return new Response(null, { status: 204 });
        assert.equal(url.pathname, base + 'Items/' + seed + '/InstantMix');
        assert.equal(url.searchParams.get('UserId'), user);
        assert.equal(url.searchParams.get('Limit'), '200');
        calls++;
        return Response.json(response);
      },
    });
    await assert.rejects(session.instantMix!('../bad'), /response/);
    const result = await session.instantMix!(seed);
    assert.equal(calls, 1);
    assert.deepEqual(result.map(track => track.id), [song.Id, seed, song.Id]);
    assert.doesNotMatch(JSON.stringify(result), /secret|private|Path/);
    const first = result[0]!;
    assert.deepEqual([first.title, first.duration, first.position, first.albumTitle, first.artist, first.replayGainDb],
      ['Matinee', 15, 0.5, 'City', 'Orchestra, Quartet', -3.2]);
    response.Items = [];
    assert.deepEqual(await session.instantMix!(seed), []);
    for (const items of [[song, { ...song, Id: '..' }], [{ ...song, Type: 'Video' }], [null], Array(201).fill(song)]) {
      response.Items = items;
      await assert.rejects(session.instantMix!(seed), /response/);
    }
    await session.signOut();
    await assert.rejects(session.instantMix!(seed), /unauthorized/);
  });

  test(name + ' keeps placeholders and tuner handles out of direct and queued music playback', async () => {
    const id = name === 'Emby' ? '42' : '4'.repeat(32), other = name === 'Emby' ? '43' : '5'.repeat(32);
    const file = { Id: id, Container: 'flac', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Audio', Codec: 'flac', Index: 0 }] };
    const unavailable = [{ IsPlaceholder: true }, { IsPlaceHolder: true }, { Type: 2 }, { Type: 'placeholder' },
      { RequiresOpening: true }, { RequiresClosing: true }, { LiveStreamId: 'live' }, { IsInfiniteStream: true }];
    const client = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'slot'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'music',
          User: { Id: id, Name: 'Listener' }, ServerId: 'music' });
        if (init?.method === 'HEAD') return new Response(null);
        assert.ok(url.pathname.endsWith('/PlaybackInfo'));
        return Response.json({ PlaySessionId: 'listen', MediaSources: [
          ...unavailable.map(flags => ({ ...file, ...flags })), { ...file, Id: other },
        ] });
      },
    });
    const pinned = { mediaSourceId: id, positionMs: 0 };
    await assert.rejects(client.prepareTrack!(id, musicProfiles, pinned), /unsupported/);
    assert.equal((await client.prepareTrack!(id, musicProfiles)).mediaSourceId, other);
    await assert.rejects(client.prepareNextTrack!(id, musicProfiles, pinned), /unsupported/);
  });

  test(name + ' forbids forcing a music transcode under a direct-only account policy', async () => {
    const id = name === 'Emby' ? '42' : '4'.repeat(32);
    let plans = 0;
    const client = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'player', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'slot'),
      fetch: async (input, init) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith('/Users/AuthenticateByName')) return Response.json({ AccessToken: 'music',
          User: { Id: id, Name: 'Listener', Policy: { EnableAudioPlaybackTranscoding: false } }, ServerId: 'music' });
        if (init?.method === 'HEAD') return new Response(null);
        assert.ok(url.pathname.endsWith('/PlaybackInfo'));
        const body = JSON.parse(String(init?.body));
        plans++;
        assert.deepEqual(body.DeviceProfile.TranscodingProfiles, []);
        assert.equal(String(body.EnableTranscoding ?? url.searchParams.get('EnableTranscoding')), 'false');
        return Response.json({ PlaySessionId: 'listen', MediaSources: [{ Id: id, Container: 'flac',
          SupportsDirectPlay: true, SupportsTranscoding: true, MediaStreams: [{ Type: 'Audio', Codec: 'flac', Index: 0 }] }] });
      },
    });
    const direct = await client.prepareTrack!(id, musicProfiles);
    assert.deepEqual(direct.qualities.map(option => option.id), ['original']);
    await assert.rejects(client.selectQuality!('mp3:128000', 1000, { itemId: id, audioProfiles: musicProfiles,
      useDecoder: false, supported: ['audio/mpeg'], options: { mediaSourceId: id } }), /forbidden/);
    assert.equal(plans, 1);
  });

  test(name + ' pages music on demand and negotiates authenticated audio for the selected track', async () => {
    const root = name === 'Emby' ? '/base/emby/' : '/base/';
    const [user, artist, album, song, alternate, last] = Array.from({ length: 6 }, (_, index) =>
      name === 'Emby' ? String(index + 1) : String(index + 1).repeat(32)) as [string, string, string, string, string, string];
    const sessionId = 'c'.repeat(32), second = 'd'.repeat(32), token = 'music-account';
    let playbackId = sessionId, stopping = false, rejectStop = false;
    const queries: URL[] = [], reports: { path: string; body: Record<string, unknown> }[] = [];
    let response: 'direct' | 'transcode' | 'foreign' = 'direct';
    let expectedEncoderStart = 33125678;
    let expectedRate = 128000;
    let requireSavedEdition = false;
    let wrongEdition = false;
    const cueRequests: string[] = [];
    const client = await connect({ address: 'https://music.example/base', username: 'Listener', password: '' }, {
      locale: 'en-US', deviceId: 'music-device', appVersion: '1', storage: createScopedStorage(createMemoryBackend(), 'music', 'slot'),
      fetch: async (input, init) => {
        const url = new URL(String(input)), params = url.searchParams, path = url.pathname.slice(root.length);
        assert.ok(url.pathname.startsWith(root));
        if (path === 'Users/AuthenticateByName') return Response.json({ AccessToken: token, User: { Id: user, Name: 'Listener' }, ServerId: 'music' });
        if (init?.method === 'HEAD') {
          assert.equal(path, 'Audio/' + song + '/stream'); return new Response(null);
        }
        assert.match(JSON.stringify(Object.fromEntries(new Headers(init?.headers))), /music-account/);
        if (path === 'Artists') {
          queries.push(url);
          assert.equal(params.get('UserId'), user);
          assert.equal(params.get('SearchTerm'), 'singer');
          assert.equal(params.get('Limit'), '40');
          return Response.json({ Items: [{ Type: 'MusicArtist', Name: 'A singer', Id: artist, ImageTags: { Primary: 'portrait' } }], TotalRecordCount: 2 });
        }
        if (path === (name === 'Jellyfin' ? 'Items' : 'Users/' + user + '/Items')) {
          queries.push(url);
          if (params.get('IncludeItemTypes') === 'MusicAlbum') {
            assert.equal(params.get('ArtistIds'), artist);
            return Response.json({ Items: [{ Id: album, Type: 'MusicAlbum', Name: 'A release', AlbumArtist: 'A singer', ProductionYear: 2020 }], TotalRecordCount: 1 });
          }
          assert.equal(params.get('IncludeItemTypes'), 'Audio');
          if (!params.has('ParentId')) {
            assert.equal(params.get('ArtistIds'), artist);
            assert.equal(params.get('SearchTerm'), 'single');
            return Response.json({ Items: [{ Id: last, Type: 'Audio', Name: 'A single' }], TotalRecordCount: 1 });
          }
          assert.equal(params.get('ParentId'), album);
          assert.equal(params.get('SortBy'), 'ParentIndexNumber,IndexNumber,SortName');
          const track = { Id: song, Type: 'Audio', Name: 'First side', Artists: ['A singer', 'Guest'], Album: 'A release',
            ParentIndexNumber: 1, IndexNumber: 3, RunTimeTicks: 42_500_000, UserData: { PlaybackPositionTicks: 10_000_000 } };
          return Response.json({ TotalRecordCount: 3, Items: params.get('StartIndex') === '2'
            ? [{ ...track, Id: last, ParentIndexNumber: 2, IndexNumber: 1, Name: 'Second side' }]
            : [{ ...track, Type: 'MusicVideo' }, track] });
        }
        const body = init?.body ? JSON.parse(String(init.body)) : {};
        if (path === 'MediaSegments/' + alternate && name !== 'Emby') {
          cueRequests.push(path);
          return Response.json({ Items: [{ Type: 'Intro', StartTicks: 1e7, EndTicks: 4e7, ItemId: wrongEdition ? song : alternate }] });
        }
        if (path === 'Items/' + song + '/PlaybackInfo') {
          const profile = body.DeviceProfile;
          if (name === 'Emby') {
            assert.equal(params.get('IsPlayback'), 'true');
            assert.equal(params.get('UserId'), user);
            assert.deepEqual(Object.keys(body), ['DeviceProfile']);
          } else assert.equal(body.UserId, user);
          const rate = profile.MusicStreamingTranscodingBitrate;
          if (requireSavedEdition) {
            assert.equal(name === 'Emby' ? params.get('MediaSourceId') : body.MediaSourceId, alternate);
          }
          if (rate !== undefined) {
            const plan = name === 'Emby' ? Object.fromEntries(params) : body;
            assert.equal(rate, expectedRate);
            assert.equal(Number(plan.MaxStreamingBitrate), rate);
            assert.equal(Number(plan.StartTimeTicks), expectedEncoderStart);
            assert.equal(plan.MediaSourceId, alternate);
            assert.equal(String(plan.EnableDirectPlay), 'false');
            assert.equal(String(plan.AllowAudioStreamCopy), 'false');
          }
          assert.ok(profile.DirectPlayProfiles.length && profile.DirectPlayProfiles.every((p: { Type: string }) => p.Type === 'Audio'));
          assert.equal(profile.TranscodingProfiles[0].Container, 'mp3');
          const source = { Id: alternate, Container: 'flac', HasSegments: true,
            ...(name === 'Emby' && { Chapters: [{ MarkerType: 'IntroStart', StartPositionTicks: 1e7 },
              { MarkerType: 'IntroEnd', StartPositionTicks: 4e7 }] }),
            MediaStreams: [{ Type: 'Audio', Codec: 'flac', Index: 1 },
            { Type: 'Video', Codec: 'mjpeg', Index: 0, IsAttachedPic: true }] };
          return Response.json({ PlaySessionId: playbackId, MediaSources: [{ ...source, SupportsDirectPlay: response === 'direct',
            SupportsTranscoding: true, TranscodingContainer: 'mp3', TranscodingUrl: response === 'foreign'
              ? 'https://foreign.example/audio/' + song + '/stream.mp3' : '/Audio/' + song + '/stream.mp3?PlaySessionId=' + playbackId + (rate ? '&StartTimeTicks=' + expectedEncoderStart : '') }] });
        }
        if (path.startsWith('Sessions/Playing') || path === 'Videos/ActiveEncodings') {
          reports.push({ path, body });
          if (path === 'Sessions/Playing/Stopped') {
            stopping = true;
            await new Promise(resolve => setImmediate(resolve));
            stopping = false;
            if (rejectStop) return new Response(null, { status: 500 });
          }
          if (path === 'Videos/ActiveEncodings') {
            assert.equal(stopping, false, 'The stop report and cleanup must not race for one encoder');
            assert.ok([...params.values()].includes(playbackId));
          }
          return new Response(null, { status: 204 });
        }
        throw new Error('Unexpected request ' + path);
      },
    });
    assert.equal(queries.length, 0);
    const artists = await client.browseArtists!(' singer ', 0);
    assert.equal(artists.next, 1);
    assert.equal(new URL(artists.entries[0]!.posterUrl!).pathname, root + 'Items/' + artist + '/Images/Primary');
    assert.equal((await client.browseAlbums!('', 0, artist)).entries[0]?.artist, 'A singer');
    assert.equal((await client.browseTracks!('single', 0, artist)).entries[0]?.title, 'A single');
    const tracks = await client.albumTracks!(album);
    assert.deepEqual(tracks.map(track => [track.discNumber, track.trackNumber, track.id]), [[1, 3, song], [2, 1, last]]);
    assert.equal(tracks[0]?.duration, 4.25);
    assert.equal(tracks[0]?.position, 1);
    assert.equal(tracks[0]?.artist, 'A singer, Guest');
    assert.deepEqual(queries.slice(-2).map(url => url.searchParams.get('StartIndex')), ['0', '2']);
    await assert.rejects(client.albumTracks!('../outside'));

    const stream = await client.prepareTrack!(song, musicProfiles);
    const url = new URL(stream.url);
    assert.equal(stream.playMethod, 'DirectPlay');
    assert.equal(stream.contentType, 'audio/flac');
    assert.deepEqual(stream.segments, [{ kind: 'intro', start: 1, end: 4 }]);
    assert.equal(stream.segmentSettings?.introSkip, 'ask');
    assert.equal(cueRequests.length, name === 'Emby' ? 0 : 1);
    assert.deepEqual(stream.qualities.map(option => option.id),
      ['original', 'auto', 'mp3:320000', 'mp3:256000', 'mp3:192000', 'mp3:128000', 'mp3:96000', 'mp3:64000']);
    assert.deepEqual(stream.audioIndices, [1]);
    assert.equal(url.pathname, root + 'Audio/' + song + '/stream');
    assert.deepEqual([url.searchParams.get('Static'), url.searchParams.get('MediaSourceId'), url.searchParams.get('PlaySessionId')],
      ['true', alternate, sessionId]);
    const key = name === 'Emby' ? 'api_key' : 'ApiKey';
    assert.deepEqual(url.searchParams.getAll(key), [token]);
    assert.equal(url.searchParams.has('X-Emby-Token'), false);
    await client.update!(stream.id, 'start', 0, false);
    for (const invalid of [-1, NaN, Infinity, 1_000_000_000]) {
      await assert.rejects(client.prepareTrack!(song, musicProfiles, { positionMs: invalid * 1000 }), /request/);
      await assert.rejects(client.update!(stream.id, 'progress', invalid, false), /request/);
    }
    assert.deepEqual(reports.map(entry => entry.path), ['Sessions/Playing']);
    await assert.rejects(client.prepareNextTrack!(song, musicProfiles), /response/);
    playbackId = second;
    requireSavedEdition = true;
    const queued = await client.prepareNextTrack!(song, musicProfiles, { positionMs: 0, mediaSourceId: alternate });
    requireSavedEdition = false;
    assert.equal(queued.id, second);
    assert.equal(queued.mediaSourceId, alternate);
    assert.deepEqual(queued.segments, stream.segments);
    assert.equal(cueRequests.length, name === 'Emby' ? 0 : 2);
    assert.deepEqual(new URL(queued.url).searchParams.getAll(key), [token]);
    await assert.rejects(client.prepareNextTrack!(song, musicProfiles), /request/);
    await client.update!(stream.id, 'progress', 2, true);
    await client.update!(stream.id, 'stop', 4.25, true);
    assert.deepEqual(reports.map(entry => entry.path), ['Sessions/Playing', 'Sessions/Playing/Progress', 'Sessions/Playing/Stopped']);
    assert.equal(reports.at(-1)?.body.ItemId, song);
    assert.equal(reports.at(-1)?.body.MediaSourceId, alternate);
    assert.equal(reports.at(-1)?.body.PositionTicks, 42_500_000);

    await client.update!(queued.id, 'start', 0.1, false);
    assert.equal(reports.at(-1)?.body.PlaySessionId, second);
    // Cancelling a queued transcode must leave the current song playing.
    playbackId = sessionId;
    response = 'transcode';
    wrongEdition = true;
    const abandoned = await client.prepareNextTrack!(song, musicProfiles);
    if (name !== 'Emby') assert.equal(abandoned.segments, undefined);
    wrongEdition = false;
    await client.update!(abandoned.id, 'stop', 0, true);
    assert.equal(reports.at(-1)?.path, 'Videos/ActiveEncodings');
    await client.update!(queued.id, 'progress', 3.125, true);
    await client.update!(queued.id, 'stop', 1_000_000_000, true);
    assert.equal(reports.at(-1)?.body.PlaySessionId, second);
    assert.equal(reports.at(-1)?.body.PositionTicks, 31_250_000);
    assert.equal(reports.at(-1)?.path, 'Sessions/Playing/Stopped');
    const transcode = await client.prepareTrack!(song, musicProfiles);
    assert.equal(transcode.playMethod, 'Transcode');
    assert.deepEqual(transcode.recovery, { alternatives: [] });
    assert.equal(new URL(transcode.url).pathname, root + 'Audio/' + song + '/stream.mp3');
    assert.deepEqual(new URL(transcode.url).searchParams.getAll(key), [token]);
    await client.update!(transcode.id, 'stop', 0, true);
    assert.equal(reports.at(-1)?.path, 'Videos/ActiveEncodings');
    const selection = { itemId: song, audioProfiles: musicProfiles, useDecoder: false, supported: ['audio/mpeg'],
      options: { mediaSourceId: alternate } };
    const locked = await client.selectQuality!('mp3:128000', 3312.5678, selection);
    assert.equal(locked.selectedQualityId, 'mp3:128000');
    assert.deepEqual(locked.recovery, { alternatives: [] });
    assert.equal(locked.timelineStartMs, 3312.5678);
    assert.deepEqual(locked.segments, stream.segments, 'The trimmed stream uses the full track clock');
    assert.equal(locked.qualities[0]?.id, 'original');
    await client.update!(locked.id, 'stop', 3.3125678, true);
    for (const [duration, rate, start] of [
      [16000, 128000, name === 'Emby' ? 6000 : 11000],
      [16000, 96000, name === 'Emby' ? 0 : 11000],
      [16000, 64000, name === 'Emby' ? 0 : 11000],
      [36000, 96000, name === 'Emby' ? 16000 : 31000],
      [36000, 64000, name === 'Emby' ? 16000 : 31000],
      [4750, 128000, 0], [4750, 96000, 0],
    ] as const) {
      expectedEncoderStart = start * 10000;
      expectedRate = rate;
      const at = duration - 1500;
      const tail = await client.selectQuality!('mp3:' + rate, at, { ...selection, trackDurationMs: duration });
      assert.equal(tail.timelineStartMs, start);
      await client.update!(tail.id, 'start', at / 1000, true);
      assert.equal(reports.at(-1)?.body.PositionTicks, at * 10000);
      await client.update!(tail.id, 'stop', at / 1000, true);
    }
    await assert.rejects(client.selectQuality!('mp3:42', 0, selection), /unsupported/);
    await assert.rejects(client.selectQuality!('mp3:128000', 0, { ...selection,
      audioProfiles: musicProfiles.filter(entry => entry.contentType !== 'audio/mpeg') }), /forbidden/);
    const cleanup = await client.prepareTrack!(song, musicProfiles);
    await client.update!(cleanup.id, 'start', 0, false);
    rejectStop = true;
    await assert.rejects(client.update!(cleanup.id, 'stop', 0.5, true));
    assert.deepEqual(reports.slice(-2).map(row => row.path), ['Sessions/Playing/Stopped', 'Videos/ActiveEncodings']);
    response = 'foreign';
    await assert.rejects(client.prepareTrack!(song, musicProfiles), /response/);
  });
}
