import assert from 'node:assert/strict';
import { fileRuntime } from '../../packages/plugins/source-emby/file-runtime.mjs';
import { otherClassification, filmClassification, makeDiscLibrary, verifyLibraryFilters, verifyMovieRecommendations, verifyMovieResume, verifyStreamFilters } from './library-filters.mjs';
import { verifyDuplicateFilter } from './emby-duplicate-filter.mjs';
import { verifyEpisodePreferences, verifyFixedLayout, verifyServerLayout } from './home-layout.mjs';
import { editionFontArgs, observeEditionFonts, verifyFallbackFonts } from './library-fonts.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { makeLibraryAudioFixture } from './library-audio-fixture.mjs';
import { makeHeadsetMovies, observeHeadset } from './headset-movies.mjs';
import { provisionFirstAccount } from './first-run.mjs';
import { verifyJellyfinPackages } from './jellyfin-packages.mjs';
import { makeMusicFixture, verifyMusicQuality } from './music-quality.mjs';
import { makePhotoFixture, verifyPhotoEditing, verifyPhotos } from './photos.mjs';
import { makeSeriesFixture, observeNextUp, seriesOptions, verifySeries } from './series.mjs';
import { verifyUpstreamAudio } from './upstream-audio.mjs';
import { verifyRemoteSession } from './remote-session.mjs';
import { verifyAudioReceiver } from './remote-audio.mjs';
import { verifyUpstreamBooks } from './upstream-books.mjs';
import * as emby from '../../packages/plugins/source-emby/catalog.mjs';
import { verifyEmbyAdmin } from './upstream-emby-admin.mjs';
import { verifyCollections, verifyListDeletion, verifyPlaylist, verifyPlaylistSettings } from './collections.mjs';
import { verifyFolderClassification, verifyIdentification, verifyMetadata, verifyMetadataRefresh } from './metadata.mjs';
import { verifyUpstreamOriginals, verifyVersions } from './video-versions.mjs';
import { makeMovieParts, verifyMovieParts } from './video-parts.mjs';
import { verifyAccountCopy, verifyAccountTemplate } from './account-copy.mjs';
import { verifyArtwork, verifyArtworkProtocol } from './artwork.mjs';
import { subtitleSample, verifyLinkedSubtitleGrants, verifySamiDocument, verifySubtitles, verifySubtitleGrant } from './subtitles.mjs';
import { verifyLinkedLyrics, verifyLyrics } from './lyrics.mjs';
import { verifyAccountOperations, verifyBranding, verifyEncoding, verifyLibraryOptions, verifyLiveSources, verifyNetworkSettings, verifyNfoAccount, verifyProviderDefaults, verifyServerLists, verifyTimelinePreviews } from './server-admin.mjs';
import * as jellyfin from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { verifyClusterCoverage } from './cluster-coverage.mjs';

const { SOURCE_KIND: kind, SOURCE_VERSION: version, SOURCE_ADDRESS: address, SOURCE_MEDIA: media } = process.env;
const plugins = { emby, jellyfin };
const title = 'The Observatory';
const mkvTitle = 'Mountain Soundtracks';

async function eventually(description, read) {
  const deadline = Date.now() + 120_000;
  do {
    const result = await read();
    if (result) return result;
    await delay(500);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

test('upstream source plays real media and persists per-account sessions', { timeout: 330_000 }, async t => {
  assert.ok(Object.hasOwn(plugins, kind) && version && media, 'Expected a server kind, version and media directory');
  const root = new URL(address);
  assert.equal(root.hostname, '127.0.0.1', 'Provision only a disposable loopback server');
  if (kind === 'emby') root.pathname = '/emby/';
  const plugin = plugins[kind];
  await makeDiscLibrary(media, kind === 'emby' || version.startsWith('10.'));
  const panoramas = await makeHeadsetMovies(media);
  const headset = observeHeadset();
  await makeLibraryAudioFixture(media);
  const parts = await makeMovieParts(media);
  const songFile = process.env.SOURCE_MUSIC && await makeMusicFixture(process.env.SOURCE_MUSIC, true);
  const lyricsFile = kind === 'emby' && songFile && songFile.replace(/\.flac$/iu, '.lrc');
  if (lyricsFile) await writeFile(lyricsFile, '[00:00.50]Evening begins\r\n[00:02.30]The train is here\r\n', { flag: 'wx' });
  const photos = process.env.SOURCE_PHOTOS;
  assert.ok(photos, 'Expected a separate directory for the photo library');
  await makePhotoFixture(photos);
  const folder = join(media, title + ' (2026)');
  await mkdir(folder, { recursive: true });
  const file = join(folder, title + ' (2026).mp4');
  const sidecar = join(folder, title + ' (2026).eng.srt');
  if (kind === 'emby') await writeFile(sidecar, subtitleSample);
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=96x64:r=1',
    '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '600', '-c:v', 'libx264', '-profile:v', 'baseline',
    '-c:a', 'aac', '-b:a', '16k', '-movflags', '+faststart', file]);
  await writeFile(join(folder, 'movie.nfo'), '<movie><title>' + title + '</title><year>2026</year>' + otherClassification + '<lockdata>true</lockdata></movie>');
  const discard = 'Coastline Study', leaf = discard + ' (2026)';
  const disposable = join(media, 'Removal', leaf), disposableFile = join(disposable, leaf + '.mp4');
  await mkdir(disposable, { recursive: true });
  await copyFile(file, disposableFile);
  await writeFile(join(disposable, 'movie.nfo'), '<movie><title>' + discard + '</title><year>2026</year><lockdata>true</lockdata></movie>');
  assert.ok(process.env.SOURCE_SERIES, 'Expected a separate directory for the series library');
  await makeSeriesFixture(process.env.SOURCE_SERIES, file);
  const mkvFolder = join(media, mkvTitle + ' (2026)');
  await mkdir(mkvFolder);
  const mkv = join(mkvFolder, mkvTitle + ' (2026).mkv');
  execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=8',
    '-f', 'lavfi', '-i', 'sine=frequency=480:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=960:sample_rate=48000',
    '-f', 'srt', '-i', 'pipe:0', '-t', '6', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-g', '8', '-c:a', 'pcm_s16le', '-c:s', kind === 'emby' ? 'ass' : 'srt', '-cluster_time_limit', '300',
    ...(kind === 'emby' ? ['-metadata:s:a:0', 'language=eng', '-metadata:s:a:1', 'language=jpn', '-metadata:s:s:0', 'language=zho'] : []),
    ...editionFontArgs, mkv],
    { input: '1\n00:00:00,000 --> 00:00:03,000\nMountain opening\n\n2\n00:00:03,000 --> 00:00:06,000\nMountain ending\n' });
  await writeFile(join(mkvFolder, 'movie.nfo'), '<movie><title>' + mkvTitle + '</title><year>2026</year>' + filmClassification + '<lockdata>true</lockdata></movie>');

  const waitForServer = () => eventually('startup', async () => {
    try {
      const response = await fetch(new URL('System/Info/Public', root), { signal: AbortSignal.timeout(3000) });
      if (response.ok) {
        const info = await response.json();
        // Jellyfin's temporary setup listener uses a different response format before the API starts.
        if (typeof info.Version === 'string') return info;
      }
    } catch (error) {
      if (!(error instanceof TypeError || error.name === 'TimeoutError')) throw error;
    }
  });
  const info = await waitForServer();
  assert.ok(info.Version === version || info.Version?.startsWith(version + '.'), 'Unexpected server version ' + info.Version);
  t.diagnostic('Running the official ' + kind + ' server ' + info.Version);

  let token;
  const client = 'MediaBrowser Client="Integration fixture", Device="CI", DeviceId="' + randomUUID() + '", Version="1"';
  async function admin(path, method = 'GET', body) {
    const headers = { [kind === 'jellyfin' ? 'Authorization' : 'X-Emby-Authorization']: client + (token ? ', Token="' + token + '"' : '') };
    if (token) headers['X-Emby-Token'] = token;
    const upload = Buffer.isBuffer(body);
    if (body !== undefined) headers['Content-Type'] = upload ? 'image/png' : 'application/json';
    const response = await fetch(new URL(path, root), { method, headers,
      body: upload ? body.toString('base64') : JSON.stringify(body), signal: AbortSignal.timeout(15_000) });
    assert.ok(response.ok, method + ' ' + path.split('?')[0] + ' returned HTTP ' + response.status);
    return response;
  }
  const username = 'Fixture admin', password = randomUUID();
  await provisionFirstAccount({ begin: plugin.beginConnectionFlow, address, kind, username, password });
  if (kind === 'emby') {
    await admin('Startup/User');
    await admin('Startup/User', 'POST', { Name: username, Password: password });
    await admin('Startup/Complete', 'POST');
  }
  const login = await (await admin('Users/AuthenticateByName', 'POST', { Username: username, Pw: password })).json();
  token = login.AccessToken;
  assert.ok(token);
  const guest = 'Library reader';
  await admin('Users/New', 'POST', { Name: guest });
  await admin('Library/VirtualFolders?name=Movies&collectionType=movies&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: process.env.SOURCE_SERVER_MEDIA ?? '/media' }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      // Jellyfin 12 saves only to the configured destination. Use its writable metadata store for this read-only library.
      ...(kind === 'jellyfin' && { SaveSubtitlesWithMedia: false }),
      TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] },
  });
  if (songFile) await admin('Library/VirtualFolders?name=Music&collectionType=music&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: process.env.SOURCE_SERVER_MUSIC ?? '/music' }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      ...(kind === 'jellyfin' && { SaveLyricsWithMedia: false }),
      TypeOptions: ['MusicArtist', 'MusicAlbum', 'Audio'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) },
  });
  await admin('Library/VirtualFolders?name=Series&collectionType=tvshows&refreshLibrary=false', 'POST',
    seriesOptions(process.env.SOURCE_SERVER_SERIES ?? '/series'));
  // The folder creation enum calls this "homevideos", even on servers
  // that also recognize "photos" as a collection type when reading.
  await admin('Library/VirtualFolders?name=Pictures&collectionType=homevideos&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: process.env.SOURCE_SERVER_PHOTOS ?? '/photos' }], EnablePhotos: true,
      EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  await admin('Library/Refresh', 'POST');
  const indexed = await eventually('the indexed movie', async () => {
    const query = new URLSearchParams({ UserId: login.User.Id, Recursive: 'true', IncludeItemTypes: 'Movie', Fields: 'MediaSources' });
    const page = await (await admin('Items?' + query)).json();
    return page.Items.find(item => item.Name === title && item.MediaSources?.some(source => source.RunTimeTicks > 0));
  });

  if (kind === 'emby') await t.test('recording destinations refer to individual library locations', async child => {
    const options = await (await admin('LiveTV/AvailableRecordingOptions')).json();
    const live = await (await admin('System/Configuration/livetv')).json();
    const folders = (await (await admin('Library/VirtualFolders/Query')).json()).Items;
    child.diagnostic('DVR settings ' + JSON.stringify(Object.keys(live).filter(key => /record|wake|buffer/i.test(key))));
    for (const [prefix, library] of [['', undefined], ['Movie', 'Movies'], ['Series', 'Series']]) {
      const key = prefix + 'RecordingFolders';
      const rows = options[key];
      assert.ok(Array.isArray(rows), key);
      const folder = folders.find(item => item.Name === library);
      child.diagnostic(key + ' ' + JSON.stringify(rows.map(item => ({
        fields: Object.keys(item), name: item.Name, type: item.Type, idType: typeof item.Id,
        libraryId: item.Id === folder?.ItemId, physicalId: folder?.PhysicalFolderIds?.includes(item.Id),
      }))));
      assert.ok(rows.every(item => item.Id && typeof item.Name === 'string'));
      assert.equal(new Set(rows.map(item => item.Id)).size, rows.length);
      if (library) {
        assert.ok(folder);
        assert.ok(rows.some(item => item.Name.includes(library)), library);
      }
    }
  });

  // Exercise the first viewer session before other devices, playback or configuration changes.
  const writes = [];
  const musicResponses = new Map();
  const fonts = observeEditionFonts();
  const fontSettings = { media, root: '/media',
    read: async () => (await admin('System/Configuration/encoding')).json(),
    write: value => admin('System/Configuration/encoding', 'POST', value) };
  const observe = observeNextUp(t);
  const context = {
    appVersion: '1.0', locale: 'en-US', deviceId: randomUUID(),
    storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'reader'),
    async fetch(input, options) {
      const url = new URL(input);
      assert.equal(url.origin, root.origin);
      const method = options.method ?? 'GET';
      const path = url.pathname.slice(root.pathname.length);
      if (method !== 'GET' && method !== 'HEAD') writes.push(path);
      const response = await fetch(url, options);
      await observe(url, response);
      if (response.ok && method === 'GET' && (/^Users\/[^/]+\/Items\/[^/]+$/u.test(path) || path.endsWith('/InstantMix'))) {
        const dto = await response.clone().json();
        if (dto.Type === 'Playlist') musicResponses.set(dto.Id, { type: dto.MediaType });
        if (path.endsWith('/InstantMix')) musicResponses.set(path, { user: url.searchParams.get('UserId'), ids: dto.Items.map(item => item.Id) });
      }
      if (!response.ok) t.diagnostic(method + ' ' + path + ' returned HTTP ' + response.status);
      if (path.endsWith('/PlaybackInfo') && response.ok && method === 'GET') {
        const { MediaSources } = await response.clone().json();
        t.diagnostic(JSON.stringify({ operation: 'readMediaInfo', sources: MediaSources?.map(media => ({
          ticks: media.RunTimeTicks, size: media.Size, container: media.Container, streams: media.MediaStreams?.length,
        })) }));
      }
      if (path.endsWith('/PlaybackInfo') && response.ok && method === 'POST') {
        const { ErrorCode, MediaSources, PlaySessionId } = await response.clone().json();
        fonts.observe(options, { MediaSources, PlaySessionId });
        headset.observe(options, MediaSources);
        t.diagnostic(JSON.stringify({ operation: 'PlaybackInfo', status: response.status,
          isPlayback: url.searchParams.get('IsPlayback'), directPlay: url.searchParams.get('EnableDirectPlay'),
          transcoding: url.searchParams.get('EnableTranscoding'), edition: url.searchParams.has('MediaSourceId'),
          error: ErrorCode ?? null, sources: MediaSources?.length ?? 0, session: Boolean(PlaySessionId),
          videoRoutes: MediaSources?.filter(source => source.MediaStreams?.some(track => track.Type === 'Video')).map(source => ({
            file: source.SupportsDirectPlay, direct: source.SupportsDirectStream,
            ...kind === 'emby' && { fullSubtitle: source.FullSubtitleStreamIndex, subtitle: source.DefaultSubtitleStreamIndex },
            supplied: Boolean(source.DirectStreamUrl), preselected: Boolean(source.StreamUrl),
            static: /[?&]static=true(?:&|$)/i.test(source.DirectStreamUrl ?? ''),
            original: /\/original(?:\.|[?]|$)/i.test(source.DirectStreamUrl ?? ''),
            stream: /\/stream(?:\.|[?]|$)/i.test(source.DirectStreamUrl ?? ''),
            itemRoute: new URL(source.DirectStreamUrl || '.', root).pathname.toLowerCase().includes('/videos/' + path.split('/')[1] + '/'),
            matchingSource: [...new URL(source.DirectStreamUrl || '.', root).searchParams]
              .every(([key, value]) => key.toLowerCase() !== 'mediasourceid' || value === source.Id),
          })) }));
      }
      return response;
    },
  };
  const initial = await plugin.connectSource({ address, username: guest, password: '' }, context);
  const reader = await plugin.restoreSource(context);
  t.after(() => reader.signOut());
  assert.equal(initial.userId, reader.userId);
  assert.notEqual(reader.userId, login.User.Id);
  if (kind === 'emby') {
    const { Policy } = await (await admin('Users/' + reader.userId)).json();
    t.diagnostic(JSON.stringify({ administrator: Policy.IsAdministrator, mediaPlayback: Policy.EnableMediaPlayback,
      simultaneousStreams: Policy.SimultaneousStreamLimit, remoteAccess: Policy.EnableRemoteAccess }));
    assert.equal(Policy.IsAdministrator, false);
    assert.equal(Policy.EnableMediaPlayback, true);
    if (process.env.SOURCE_EMBY_RESTART === '1') {
      const sessions = await (await admin('Sessions')).json();
      const viewer = sessions.find(session => session.DeviceId === context.deviceId);
      const playing = sessions.filter(session => session.NowPlayingItem);
      t.diagnostic(JSON.stringify({ client: viewer?.Client, local: viewer?.IsLocal,
        activeStreams: playing.length, viewerStreams: playing.filter(session => session.UserId === reader.userId).length }));
      assert.equal(playing.length, 0);
    }
  }
  await t.test('direct range bytes, progress and per-account resume', child =>
    verifyDirectPlayback(child, { root, plugin, reader, file, writes, admin, ownerId: login.User.Id, fontSettings }));
  if (kind === 'emby') await t.test('read original MP4 and Matroska clocks through bounded account ranges', async () => {
    for (const [name, expected] of [[title, 600], [mkvTitle, 6]]) {
      const card = await eventually('indexed ' + name, async () =>
        (await reader.browseMovies(name, 0)).entries.find(item => item.title === name));
      const detail = await reader.details(card.id);
      const version = detail.versions.find(row => row.id === detail.versionId);
      assert.ok(version.downloadable);
      const grant = await reader.downloadSource(card.id, version.downloadId ?? version.id);
      assert.equal(new URL(grant.url).origin, root.origin);
      let requests = 0;
      const duration = await fileRuntime((url, init) => {
        assert.ok(++requests <= 4);
        assert.equal(init.redirect, 'error');
        const range = /^bytes=(\d+)-(\d+)$/.exec(init.headers.get('Range'));
        assert.ok(range && Number(range[2]) - Number(range[1]) < 16384);
        return fetch(url, init);
      }, grant);
      assert.ok(Math.abs(duration - expected) < 0.25, 'Expected ' + name + ' to last ' + expected + 's, got ' + duration);
    }
  });
  await t.test('two-part movies retain separate playback and resume state', async child => {
    const readItem = async id => (await admin('Users/' + reader.userId + '/Items/' + id)).json();
    // Emby 4.9 can index cd2 as the main item. Establish the upstream
    // order independently of the plugin, playback response and downloads.
    async function readStack(id) {
      const extra = await (await admin('Videos/' + id + '/AdditionalParts?UserId=' + reader.userId)).json();
      assert.equal(extra.Items.length, 1);
      const rows = await Promise.all([readItem(id), readItem(extra.Items[0].Id)]);
      assert.deepEqual(rows.map(row => row.Id), [id, extra.Items[0].Id]);
      const names = parts.map(path => join(process.env.SOURCE_SERVER_MEDIA ?? '/media', relative(media, path)).replaceAll('\\', '/'));
      return rows.map(row => {
        const path = row.Path ?? row.MediaSources?.find(source => source.Id === row.Id)?.Path;
        assert.ok(path, 'Expected a file identity from the upstream catalog');
        return { id: row.Id, index: names.indexOf(path.replaceAll('\\', '/')) };
      });
    }
    await verifyMovieParts(child, reader, parts, plugin.playbackTypes, root.origin,
      readItem, kind === 'emby' ? readStack : undefined);
  });
  if (kind === 'emby') await t.test('forced-only playback offers the English rewind sidecar on compatible Emby releases', async child => {
    const path = 'Users/' + reader.userId;
    const initial = (await (await admin(path)).json()).Configuration;
    const rewind = info.Version.localeCompare('4.11.0.5', 'en', { numeric: true }) >= 0;
    if (!rewind) assert.equal(initial.ShowSubtitlesOnSkipBack, undefined);
    const settings = { SubtitleLanguagePreference: 'ja,en', SubtitleMode: 'OnlyForced', RememberSubtitleSelections: false,
      ...rewind && { ShowSubtitlesOnSkipBack: true } };
    try {
      await admin(path + '/Configuration/Partial', 'POST', settings);
      const current = (await (await admin(path)).json()).Configuration;
      for (const [field, expected] of Object.entries(settings)) assert.equal(current[field], expected, field);
      const stream = await reader.prepare(indexed.Id, 135, plugin.playbackTypes);
      try {
        const tracks = stream.externalSubtitles;
        child.diagnostic(JSON.stringify({ kind, version, rewind: stream.rewindSubtitles ?? null, indices: stream.subtitleIndices,
          external: tracks.map(track => ({ index: track.index, language: track.language, forced: track.isForced })) }));
        assert.equal(tracks.length, 1);
        assert.equal(tracks[0].language, 'en');
        if (rewind) {
          assert.equal(stream.rewindSubtitles?.fullIndex, tracks[0].index);
          assert.deepEqual(stream.rewindSubtitles.forcedIndices, []);
        } else {
          assert.equal(stream.rewindSubtitles, undefined);
        }
        await verifyRange(root, stream, file);
      } finally { await reader.update(stream.id, 'stop', 135, true); }
    } finally {
      await admin(path + '/Configuration', 'POST', initial);
      const restored = (await (await admin(path)).json()).Configuration;
      for (const field of Object.keys(settings)) assert.equal(restored[field], initial[field], field);
    }
  });
  if (kind === 'jellyfin') await t.test('a viewer pairs a new device, restores the account and signs it out independently', async child => {
    const storage = createScopedStorage(createMemoryBackend(), 'source-jellyfin', 'paired-device');
    const requests = [];
    const pairing = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US', storage, nativeApi: true,
      async fetch(input, options) {
        const url = new URL(input);
        assert.equal(url.origin, root.origin);
        const operation = url.pathname.slice(root.pathname.length);
        requests.push(operation);
        const response = await fetch(url, options);
        child.diagnostic([options.method ?? 'GET', operation, response.status].join(' '));
        return response;
      } };
    const challenge = await plugin.beginDeviceSignIn({ address }, pairing);
    const signal = AbortSignal.timeout(20000);
    assert.ok(/^\d{6}$/.test(challenge.code));
    assert.equal(await challenge.poll(signal), undefined);
    assert.equal(await storage.get('session'), null);
    await reader.approveDeviceSignIn(challenge.code.slice(0, 3) + ' ' + challenge.code.slice(3), signal);
    const paired = await challenge.poll(signal);
    assert.ok(paired);
    try {
      assert.equal(paired.userId, reader.userId);
      assert.equal(paired.serverId, reader.serverId);
      const restored = await plugin.restoreSource(pairing);
      assert.equal(restored.userId, reader.userId);
      assert.equal((await restored.details(indexed.Id)).title, title);
      assert.equal(requests.includes('Users/AuthenticateByName'), false);
      assert.deepEqual(requests.slice(0, 4), ['QuickConnect/Initiate', 'QuickConnect/Connect', 'QuickConnect/Connect',
        'Users/AuthenticateWithQuickConnect']);
      await assert.rejects(challenge.poll(signal), /device-sign-in-expired/);
    } finally { await paired.signOut(); }
    assert.equal((await reader.details(indexed.Id)).title, title);
  });
  await headset.verify(t, reader, panoramas, name => eventually('indexed ' + name, async () =>
    (await reader.browseMovies(name, 0)).entries.find(row => row.title === name)), root.origin);
  if (songFile) await t.test('FLAC and MP3 quality changes preserve the audible cue and the exact edition', child =>
    verifyMusicQuality(child, { catalog: reader, file: songFile, origin: root.origin, eventually, kind, musicResponses }));
  if (kind === 'emby') await t.test('restore and apply format and stream selections from the Web filter menu', child =>
    verifyStreamFilters(child, admin, login.User.Id, mkvTitle, title));
  if (kind === 'emby') await t.test('index the visible media, artists, users and guide tags for the Web alphabet picker', async child => {
    const movies = { Recursive: 'true', IncludeItemTypes: 'Movie' };
    const results = new Map();
    for (const [label, resource, filters] of [
      ['movies', 'Items', movies],
      ['page', 'Items', { ...movies, StartIndex: '1', Limit: '1' }],
      ['descending', 'Items', { ...movies, SortOrder: 'Descending' }],
      ['single', 'Items', { ...movies, Ids: indexed.Id }],
      ['unmatched', 'Items', { ...movies, SearchTerm: 'no-such-title-829315' }],
      ['music', 'Items', { Recursive: 'true', IncludeItemTypes: 'Audio' }],
      ['artists', 'Artists', { Recursive: 'true', ArtistType: 'Artist,AlbumArtist' }],
      ['users', 'Users', {}],
      ['channels', 'LiveTv/ChannelTags', {}],
    ]) {
      const options = new URLSearchParams({ UserId: login.User.Id, ...filters });
      const list = await (await admin(resource + '/Prefixes?' + options)).json();
      assert.ok(Array.isArray(list), label);
      assert.ok(list.every(row => typeof row.Name === 'string'), label);
      const names = list.map(row => row.Name);
      assert.equal(new Set(names).size, names.length, label);
      results.set(label, names);
      child.diagnostic(JSON.stringify({ version, label, keys: Object.keys(list[0] ?? {}), names }));
    }
    assert.ok(results.get('movies').length);
    assert.ok(results.get('users').length);
  });
  if (songFile && kind === 'emby') await t.test('the Emby Web song queue and source plugin select the same tracks', async child => {
    const user = 'Users/' + login.User.Id + '/';
    const { Items: views } = await (await admin(user + 'Views')).json();
    const folder = views.find(row => row.CollectionType === 'music');
    assert.ok(folder);
    const query = async options => (await admin(user + 'Items?' + new URLSearchParams(options))).json();
    const selected = { ParentId: folder.Id, Recursive: 'true', IsFolder: 'false', IncludeItemTypes: 'Audio',
      ProjectToMedia: 'true', SortBy: 'SortName', SortOrder: 'Ascending', StartIndex: '0', Limit: '100',
      Fields: 'MediaSources,MediaStreams', EnableImageTypes: 'Primary', ImageTypeLimit: '1' };
    const queue = await query(selected);
    const songs = (await reader.browseTracks('', 0)).entries.filter(track => ['Clock change', 'Clock return'].includes(track.title));
    assert.equal(songs.length, 2);
    assert.deepEqual(queue.Items.map(row => row.Id), songs.map(row => row.id));
    assert.ok(queue.Items.every(row => row.Type === 'Audio' && !row.IsFolder && row.MediaType === 'Audio'));
    const tail = await query({ ...selected, StartIndex: '1', Limit: '1' });
    assert.deepEqual(tail.Items.map(row => row.Id), [songs[1].id]);
    const { Items: albums } = await query({ ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicAlbum' });
    const album = albums.find(row => row.Name === 'Live');
    assert.ok(album);
    const artist = (await query({ ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicArtist' })).Items
      .find(row => row.Name === 'Test Orchestra');
    const legacy = version.startsWith('4.9.');
    const cases = {
      ...(artist ? { artist: { Ids: artist.Id } } : {}),
      grouped: { Ids: [indexed.Id, album.Id].join(',') },
      typedOrdered: { ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicAlbum', SortBy: 'SortName', SortOrder: 'Descending' },
      album: { Ids: album.Id }, albumChildren: { ParentId: album.Id },
      typedAlbum: { ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicAlbum' },
      typedNotFolder: { ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicAlbum', IsFolder: 'false' },
      typedPage: { ParentId: folder.Id, Recursive: 'true', IncludeItemTypes: 'MusicAlbum', Limit: '1', StartIndex: '1' },
      reverse: { Ids: [indexed.Id, songs[1].id, album.Id].join(',') },
      scoped: { ParentId: folder.Id, Recursive: 'true', IsFolder: 'false' },
      folder: { Ids: folder.Id }, mixed: { Ids: [songs[1].id, album.Id, indexed.Id].join(',') },
      direct: { Ids: [songs[1].id, songs[0].id].join(',') },
    };
    for (const [scenario, parameters] of Object.entries(cases)) {
      const { Items, TotalRecordCount } = await query({ ...parameters, ProjectToMedia: 'true' });
      const describe = row => songs.findIndex(song => song.id === row.Id);
      child.diagnostic(JSON.stringify({ scenario, types: Items.map(row => row.Type), tracks: Items.map(describe), count: TotalRecordCount }));
      const ids = Items.map(row => row.Id);
      const [first, second] = songs.map(song => song.id);
      const expected = { album: [first, second], direct: [second, first], albumChildren: [first, second],
        typedAlbum: legacy ? [album.Id] : [first, second], folder: [], artist: [first, second], scoped: [first, second],
        typedPage: legacy ? [] : [second], typedOrdered: legacy ? [album.Id] : [second, first],
        grouped: legacy ? [indexed.Id, first, second] : [first, second, indexed.Id],
        reverse: legacy ? [indexed.Id, second, first] : [first, indexed.Id, second],
        mixed: legacy ? [second, first, indexed.Id] : [first, second, indexed.Id] };
      if (scenario === 'typedNotFolder' && legacy) {
        assert.ok(ids.includes(album.Id));
        assert.deepEqual(ids.filter(id => id === first || id === second), [first, second]);
      } else assert.deepEqual(ids, scenario === 'typedNotFolder' ? [first, second] : expected[scenario]);
      assert.equal(TotalRecordCount, scenario === 'typedPage' && !legacy ? 2 : ids.length);
    }
  });
  await t.test('watched state advances the viewer to the next scanned episode', child =>
    verifySeries(child, { catalog: reader, source: reader, setPlayed: reader.setPlayed, eventually,
      legacyProjection: version.startsWith('4.9.'),
      inspect: async path => (await admin(path.slice(1))).json(),
      projection: kind === 'emby' ? async params => (await admin('Users/' + login.User.Id + '/Items?' +
        new URLSearchParams({ ...params, ProjectToMedia: 'true' }))).json() : undefined }));
  await t.test('the photo album serves decoded stills across pages without its video', child =>
    verifyPhotos(child, { catalog: reader, origin: root.origin, kind, eventually,
      query: async path => (await admin(path)).json() }));
  await t.test('Matroska playback and per-track proxy delivery', child =>
    checkProfileWindows(child, root, plugin, reader, guest, mkv));
  await t.test('sidecar choices follow the edition playback grant', child => verifyUpstreamAudio(child, {
    root, plugin, guest, eventually, kind, version, storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'sidecars'),
  }));
  if (kind === 'emby' && process.env.SOURCE_EMBY_WEB === '1') {
    await t.test('bundled Emby Web negotiates and renders the same movie for the same viewer', async child => {
      const { verifyEmbyWeb } = await import('./upstream-emby-web.mjs');
      await verifyEmbyWeb(child, root, guest, reader.userId, info.Id, indexed.Id);
    });
  }
  if (kind === 'emby' && process.env.SOURCE_EMBY_RESTART === '1') {
    await t.test('stored viewer session can direct play a specific edition after a server restart', async child => {
      assert.equal(root.origin, 'http://127.0.0.1:18096');
      execFileSync('docker', ['restart', 'upstream'], { timeout: 45_000 });
      const restarted = await waitForServer();
      assert.equal(restarted.Id, info.Id);
      assert.equal(restarted.Version, info.Version);
      const restored = await plugin.restoreSource(context);
      assert.equal(restored.userId, reader.userId);
      const { position } = await restored.details(indexed.Id);
      const mediaSourceId = indexed.MediaSources[0].Id;
      assert.ok(mediaSourceId);
      const direct = plugin.playbackTypes.filter(type => type.startsWith('video/mp4') || type.startsWith('audio/mp4'));
      const stream = await restored.prepare(indexed.Id, position, direct, false, { mediaSourceId });
      try {
        assert.equal(stream.mediaSourceId, mediaSourceId);
        assert.equal(stream.playMethod, 'DirectPlay');
        await verifyRange(root, stream, file);
        await restored.update(stream.id, 'start', position, false);
        child.diagnostic('Read the original MP4 with direct play only after restart.');
      } finally { await restored.update(stream.id, 'stop', position, true); }
    });
  }
  await t.test('the restored administrator edits an account through the common settings forms', async child => {
    assert.equal(reader.loadAdminState, undefined);
    let observeMembership;
    const refreshes = [];
    const transport = {
      appVersion: '1.0', locale: 'en-US', deviceId: randomUUID(),
      storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'admin'),
      async fetch(input, options) {
        const url = new URL(input);
        assert.equal(url.origin, root.origin);
        const path = url.pathname.replace(/(\/Auth\/Keys)\/.+$/i, '$1/[redacted]');
        assert.doesNotMatch(path, /\/Storage\//i);
        const response = await fetch(url, options);
        child.diagnostic([options.method ?? 'GET', path, response.status].join(' '));
        if (path.endsWith('/Items/' + indexed.Id + '/Refresh')) {
          assert.equal(options.method, 'POST');
          assert.ok(!new Headers(options.headers).has('If-Match'));
          refreshes.push(url.searchParams);
        }
        observeMembership?.(url, options.method ?? 'GET', response);
        return response;
      },
    };
    const opened = await plugin.connectSource({ address, username, password }, transport);
    const account = await plugin.restoreSource(transport);
    child.after(() => account.signOut());
    assert.equal(account.userId, opened.userId);
    await child.test('session controls reach an authenticated playback device through the server', async t => {
      const movie = await eventually('indexed multitrack movie', async () =>
        (await account.browseMovies(mkvTitle, 0)).entries.find(entry => entry.title === mkvTitle));
      const edition = await account.details(movie.id);
      assert.ok(edition.versionId);
      await verifyRemoteSession(t, { root, kind, version: info.Version, plugin, username, password, itemId: movie.id, sourceId: edition.versionId,
        controller: account, titles: new Map([[movie.id, movie.title], [indexed.Id, title]]),
        load: () => account.loadAdminState('sessions'),
        perform: (view, key, values) => account.performAdminAction(key, values, view.baselineSnapshot) });
    });
    if (songFile) await child.test('two independent logins cast and review the selected audio recording', t =>
      verifyAudioReceiver(t, { root, kind, version: info.Version, plugin, username, password, controller: account, file: songFile }));
    await child.test('measure an authenticated transfer after restoring the session', async () => {
      assert.equal((await account.sampleTransfer(131072, AbortSignal.timeout(15000))).bytes, 131072);
    });
    const index = await account.loadAdminState();
    assert.ok(validateUiSchema(index.schema).valid);
    assert.ok(index.pages.some(entry => entry.value === 'users'));
    assert.ok(index.pages.some(entry => entry.value === 'tasks'));
    await child.test('filter the scanned library by its available genres, tags, ratings and years', scenario =>
      verifyLibraryFilters(scenario, account, mkvTitle, { emby: kind === 'emby', studioTitle: title, monoTitle: title }));
    await child.test('movie recommendations use the viewer history and scanned director credits', async scenario => {
      // Stopping the short remote-control sample can legitimately mark it
      // played. Build the recommendation history on a separate account.
      const name = 'Recommendation viewer ' + randomUUID().slice(0, 8);
      await admin('Users/New', 'POST', { Name: name });
      const user = (await (await admin('Users')).json()).find(row => row.Name === name);
      assert.ok(user?.Id && user.Id !== account.userId);
      try {
        const responses = [];
        const viewer = await plugin.connectSource({ address, username: name, password: '' }, {
          ...transport, deviceId: randomUUID(), storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'recommendations'),
          async fetch(input, options) {
            const response = await transport.fetch(input, options);
            const url = new URL(input);
            if (url.pathname.endsWith('/Movies/Recommendations')) {
              assert.equal(url.searchParams.get('UserId'), user.Id);
              responses.push(await response.clone().json());
            }
            return response;
          },
        });
        try {
          assert.equal(viewer.userId, user.Id);
          await verifyMovieRecommendations(scenario, viewer, mkvTitle, title, {
            kind, version, responses, hidePlayed: user.Configuration?.HidePlayedInSuggestions === true,
          });
        } finally { await viewer.signOut(); }
      } finally { await admin('Users/' + encodeURIComponent(user.Id), 'DELETE'); }
    });
    if (kind === 'emby') await child.test('jump through an indexed movie list from a single-card window', async () => {
      const { revision, library } = await account.presentation({ television: true });
      const view = library.views.find(item => item.name === 'Movies');
      assert.ok(view?.tabs.includes('videos'));
      const query = { viewId: view.id, tab: 'videos', sort: 'title', offset: 0, limit: 1 };
      for (const descending of [false, true]) {
        const page = await account.libraryPage(revision, { ...query, descending, prefixThreshold: 0 });
        assert.equal(page.entries.length, 1);
        assert.equal(page.alphabet, 'jump');
        const letter = page.prefixes?.find(name => name.toUpperCase() === 'M');
        assert.ok(letter, JSON.stringify(page.prefixes));
        const selected = await account.libraryPage(revision, { ...query, descending, letter });
        assert.equal(selected.entries[0].title, mkvTitle);
        assert.equal(selected.total, page.total);
        assert.equal(selected.prefixes, undefined);
      }
    });
    await child.test('save and reopen the account home layout on desktop and TV', () =>
      kind === 'emby' && !version.startsWith('4.9.') ? verifyServerLayout(account, mkvTitle)
        : verifyFixedLayout(account, kind === 'emby' ? 7 : 10));
    if (kind === 'jellyfin') await child.test('reopen Next Up and missing episode preferences in the same slot', () =>
      verifyEpisodePreferences(account, () => plugin.restoreSource(transport)));
    if (kind === 'jellyfin') await child.test('edit the original grouping candidates exposed by the home settings API', async () => {
      const initial = await account.presentation({ television: false });
      const { groupingOptions } = await account.homeEditor(initial.revision);
      const path = 'Users/' + account.userId;
      const groups = await (await admin(Number(version.split('.')[0]) >= 13
        ? 'UserViews/GroupingOptions?UserId=' + account.userId : path + '/GroupingOptions')).json();
      assert.deepEqual(groupingOptions, groups.map(row => ({ id: row.Id, name: row.Name, grouped: false })));
      const selected = ['Movies', 'Series'].map(name => groupingOptions.find(row => row.name === name).id);
      const changed = await account.updatePresentation(initial.revision, { groupedViews: selected });
      const readGroups = async () => (await (await admin(path)).json()).Configuration.GroupedFolders;
      assert.deepEqual((await readGroups()).sort(), [...selected].sort());
      const reopened = await account.homeEditor(changed.revision);
      assert.deepEqual(reopened.groupingOptions.filter(row => row.grouped).map(row => row.id).sort(), [...selected].sort());
      await account.updatePresentation(changed.revision, { groupedViews: [] });
      assert.deepEqual(await readGroups(), []);
    });
    await child.test('the metadata editor supplies item-specific choices and the original movie values', async scenario => {
      const read = async path => (await admin(path)).json();
      const detail = await read('Users/' + account.userId + '/Items/' + indexed.Id);
      const editor = await read('Items/' + indexed.Id + '/MetadataEditor');
      const shape = value => Array.isArray(value) && value.length ? Object.keys(value[0]).sort() : [];
      scenario.diagnostic(JSON.stringify({ kind, version, fields: Object.keys(detail).sort(), choices:
        Object.fromEntries(Object.entries(editor).map(([field, value]) => [field, shape(value)])),
        locked: detail.LockData, genres: shape(detail.Genres), credits: shape(detail.People) }));
      assert.equal(detail.Id, indexed.Id);
      assert.equal(detail.Name, title);
      assert.equal(detail.Type, 'Movie');
      assert.equal(detail.ProductionYear, 2026);
      assert.ok(editor.Cultures.some(row => row.TwoLetterISOLanguageName === 'en'));
      assert.ok(editor.Countries.some(row => row.TwoLetterISORegionName === 'US'));
      assert.ok(editor.ExternalIdInfos.some(row => row.Key.toLowerCase() === 'imdb'));
    });
    await child.test('edit ordered server lists and restore the original settings', () =>
      verifyServerLists(account, async () => (await admin('System/Configuration')).json(),
        original => admin('System/Configuration', 'POST', original), kind));
    if (kind === 'jellyfin') await child.test('change transcoding parameters and restore the original encoding configuration', () =>
      verifyEncoding(account, async path => (await admin(path)).json(), original => admin('System/Configuration/encoding', 'POST', original), '/media'));
    if (kind === 'jellyfin') await child.test('select the NFO user from server accounts and clear the selection', () =>
      verifyNfoAccount(account, async path => (await admin(path)).json(), original => admin('System/Configuration/xbmcmetadata', 'POST', original)));
    if (kind === 'jellyfin') await child.test('change provider defaults and verify their effect on available library options', () =>
      verifyProviderDefaults(account, async path => (await admin(path)).json(), original => admin('System/Configuration', 'POST', original)));
    if (kind === 'jellyfin') await child.test('configure timeline previews and verify the restored document', () =>
      verifyTimelinePreviews(account, async () => (await admin('System/Configuration')).json(),
        original => admin('System/Configuration', 'POST', original)));
    await child.test('save network rules through the native settings page and restore the original document', () => {
      const path = kind === 'emby' ? 'System/Configuration' : 'System/Configuration/network';
      return verifyNetworkSettings(account, async () => (await admin(path)).json(), original => admin(path, 'POST', original), kind,
        media, process.env.SOURCE_SERVER_MEDIA ?? '/media');
    });
    await child.test('edit multiline branding and restore the original settings', () =>
      verifyBranding(account, async () => (await admin('System/Configuration/branding')).json(),
        original => admin('System/Configuration/branding', 'POST', original), kind, version));
    await child.test('review accounts and physical folders with administrator access only', async () => {
      const inventory = await account.loadAdminState('migration-inventory');
      assert.ok(validateUiSchema(inventory.schema).valid);
      assert.deepEqual(inventory.editableFields, []);
      assert.match(String(inventory.values.overview), /uninstaller.*persistent storage/);
      const volumes = Object.keys(inventory.values).filter(id => id.startsWith('volume.'));
      if (kind === 'emby') assert.equal(volumes.length, 0);
      if (kind === 'jellyfin' && ['10.11.11', '12.4', '13.0.0'].includes(version)) {
        assert.ok(volumes.some(id => String(inventory.values[id]).includes('Program data')));
        assert.ok(volumes.some(id => String(inventory.values[id]).includes('Media library')));
      }
      assert.ok(Object.values(inventory.values).includes(process.env.SOURCE_SERVER_MEDIA ?? '/media'));
      assert.ok(!JSON.stringify(inventory).includes(token));
    });
    const tasks = await account.loadAdminState('tasks');
    assert.ok(tasks.pages.length > 0);
    const schedule = await account.loadAdminState(tasks.pages[0].value);
    assert.ok(validateUiSchema(schedule.schema).valid);
    assert.equal(schedule.values['trigger:new:type'], 'DailyTrigger');
    const logs = await account.loadAdminState('logs');
    assert.ok(validateUiSchema(logs.schema).valid);
    if (logs.pages.length) {
      const log = await account.loadAdminState(logs.pages[0].value);
      assert.ok(validateUiSchema(log.schema).valid);
      assert.equal(typeof log.values.content, 'string');
    }
    const shelves = await account.loadAdminState('libraries');
    assert.ok(validateUiSchema(shelves.schema).valid);
    const movies = await account.loadAdminState(shelves.pages.find(entry => entry.label === 'Movies').value);
    assert.ok(validateUiSchema(movies.schema).valid);
    assert.equal(movies.values['path:0'], process.env.SOURCE_SERVER_MEDIA ?? '/media');
    assert.equal(movies.values['options.EnableRealtimeMonitor'], false);
    assert.ok(!movies.editableFields.includes('options.PathInfos'));
    await child.test('submit a reviewed scan only to the selected library item', async () => {
      const link = movies.pages.find(row => row.value.endsWith(':refresh'));
      assert.ok(link);
      const form = await account.loadAdminState(link.value);
      assert.ok(validateUiSchema(form.schema).valid);
      assert.equal(form.values.refreshMode, 'scan');
      const result = await account.performAdminAction('queueRefresh', { refreshMode: 'scan' }, form.baselineSnapshot);
      assert.equal(result.outcome, 'completed');
      await assert.rejects(account.performAdminAction('queueRefresh', { refreshMode: 'scan' }, form.baselineSnapshot),
        /configuration-changed/);
    });
    await child.test('edit subtitle languages and per-type providers using the server catalog', () =>
      verifyLibraryOptions(account, shelves.pages.find(entry => entry.label === 'Movies').value, async () => {
        const folders = await (await admin('Library/VirtualFolders')).json();
        return (folders.Items ?? folders).find(folder => folder.Name === 'Movies');
      }, original => admin('Library/VirtualFolders/LibraryOptions', 'POST', original), kind));
    if (kind === 'jellyfin') {
      if (index.schema.sections.some(section => section.id === 'create')) {
        await child.test('create a backup and compare the selected archive with its native manifest', async () => {
          const reviewed = await account.loadAdminState();
          const create = () => account.performAdminAction('createBackup',
            { Database: true, Metadata: false, Subtitles: false, Trickplay: false }, reviewed.baselineSnapshot);
          const result = await create();
          assert.equal(result.outcome, 'completed');
          await assert.rejects(create(), /configuration-changed/);
          const state = await account.loadAdminState();
          assert.ok(validateUiSchema(state.schema).valid);
          const name = state.values.archive;
          assert.match(name, /^jellyfin-backup-.*\.zip$/i);
          const manifest = await (await admin('Backup/Manifest?' + new URLSearchParams({ path: name }))).json();
          assert.equal(manifest.Options.Database, true);
          assert.equal(manifest.Options.Metadata, false);
          assert.ok(state.values['manifest.0'].includes('Server ' + manifest.ServerVersion));
          assert.ok(state.values['manifest.0'].includes('Backup engine ' + manifest.BackupEngineVersion));
          assert.ok(state.values['manifest.0'].includes('Database'));
          assert.deepEqual(Object.keys(state.baselineSnapshot), ['page', 'revision']);
          assert.equal(state.baselineSnapshot.page, 'overview');
          const choices = state.schema.sections.find(section => section.id === 'restore').fields.find(field => field.id === 'archive');
          assert.deepEqual(choices.options[0], { value: name, label: name });
          assert.ok(Number.isFinite(Date.parse(manifest.DateCreated)));
          assert.equal(state.values['manifest.0'].split('\n').at(-1), 'Database');
        });
      } else assert.match(version, /^10\.(9|10)\./);
      const installed = await account.loadAdminState('installed');
      assert.ok(validateUiSchema(installed.schema).valid);
      const repositories = await account.loadAdminState('repositories');
      const original = await (await admin('Repositories')).json();
      assert.deepEqual(Object.keys(repositories.baselineSnapshot).sort(), ['page', 'revision']);
      assert.equal(repositories.schema.sections.length, original.length + 1);
      const inputs = { newName: 'Disabled test repository', newUrl: 'https://disabled.invalid/index.json', newEnabled: false };
      try {
        assert.equal((await account.performAdminAction('repository:add', inputs, repositories.baselineSnapshot)).outcome, 'completed');
        const updated = await account.loadAdminState('repositories');
        const last = original.length;
        assert.equal(updated.values['name:' + last], inputs.newName);
        assert.equal(updated.values['url:' + last], inputs.newUrl);
        assert.equal(updated.values['enabled:' + last], false);
        assert.deepEqual((await (await admin('Repositories')).json())[last], { Name: inputs.newName, Url: inputs.newUrl, Enabled: false });
        const signed = inputs.newUrl + '?token=private-test-value';
        const replacement = await account.performAdminAction('repository:update:' + last, {
          ['replacement:' + last]: signed, ['name:' + last]: 'Rotated', ['enabled:' + last]: false,
        }, updated.baselineSnapshot);
        assert.equal(replacement.outcome, 'completed');
        const rotated = await account.loadAdminState('repositories');
        assert.equal(rotated.values['url:' + last], inputs.newUrl + '…');
        assert.doesNotMatch(JSON.stringify({ rotated, replacement }), /private-test-value/);
        assert.deepEqual(await (await admin('Repositories')).json(), [...original, { Name: 'Rotated', Url: signed, Enabled: false }]);
        const second = { Name: 'Temporary', Url: inputs.newUrl + '?token=second-private-value', Enabled: false };
        assert.equal((await account.performAdminAction('repository:add', {
          newName: second.Name, newUrl: second.Url, newEnabled: false, newPosition: 1,
        }, rotated.baselineSnapshot)).outcome, 'completed');
        const inserted = await account.loadAdminState('repositories');
        const row = { Name: 'Rotated', Url: signed, Enabled: false };
        assert.deepEqual(await (await admin('Repositories')).json(), [second, ...original, row]);
        assert.doesNotMatch(JSON.stringify(inserted), /private-test-value|second-private-value/);
        assert.equal((await account.performAdminAction('repository:update:0', {
          'name:0': second.Name, 'enabled:0': false, 'position:0': last + 2,
        }, inserted.baselineSnapshot)).outcome, 'completed');
        assert.deepEqual(await (await admin('Repositories')).json(), [...original, row, second]);
        for (const index of [last + 1, last]) {
          const current = await account.loadAdminState('repositories');
          assert.equal((await account.performAdminAction('repository:remove:' + index, {}, current.baselineSnapshot)).outcome, 'completed');
        }
        assert.deepEqual(await (await admin('Repositories')).json(), original);
      } finally {
        await admin('Repositories', 'POST', original);
      }
      if (process.env.SOURCE_PACKAGE_GATEWAY) await child.test('install and remove distinct versions from a private test repository',
        scenario => verifyJellyfinPackages(scenario, { account, admin, root, gateway: process.env.SOURCE_PACKAGE_GATEWAY }));
    }
    const list = await account.loadAdminState('users');
    const selected = list.pages.find(item => item.label === guest);
    assert.equal(selected.value, 'user:' + reader.userId);
    const settings = await account.loadAdminState(selected.value);
    assert.ok(validateUiSchema(settings.schema).valid);
    const key = 'preferences.EnableNextEpisodeAutoPlay';
    const before = settings.values[key];
    assert.equal(typeof before, 'boolean');
    const changed = await account.saveAdminState({ [key]: !before }, settings.baselineSnapshot);
    assert.equal(changed.values[key], !before);
    const actual = await (await admin('Users/' + reader.userId)).json();
    assert.equal(actual.Configuration.EnableNextEpisodeAutoPlay, !before);
    assert.equal(actual.Policy.IsAdministrator, false);
    const reverted = await account.saveAdminState({ [key]: before }, changed.baselineSnapshot);
    assert.equal(reverted.values[key], before);
    await child.test('create, rename, protect and remove an isolated account', () =>
      verifyAccountOperations(account, address, plugin.connectSource, kind, info.Version, plugin.beginDeviceSignIn,
        { host: account, movieId: indexed.Id, receiver: { root, plugin, username, password } }));
    if (kind === 'emby') {
      await child.test('create from a reviewed account without changing the source', scenario =>
        verifyAccountTemplate(scenario, account, indexed.Id, admin, false));
      if (info.Version === '4.9.1.0') {
        await child.test('legacy account settings exclude unsupported copy operations', async () => {
          const copy = 'user-copy:' + reader.userId;
          assert.ok(!settings.pages?.some(page => page.value === copy));
          await assert.rejects(account.loadAdminState(copy), /forbidden/);
          assert.equal((await account.loadAdminState(selected.value)).values[key], before);
        });
      } else {
        await child.test('review and copy all advertised user data between temporary accounts', scenario =>
          verifyAccountCopy(scenario, account, indexed.Id, admin));
      }
    }
    await child.test('manage live TV sources and verify the actual configuration', () =>
      verifyLiveSources(account, async () => (await admin('System/Configuration/livetv')).json(),
        media, process.env.SOURCE_SERVER_MEDIA ?? '/media', kind));
    const queue = async (scenario, first, second, itemId, kind) => {
      for (const [parameter, extra] of [['Ids', {}], ['ParentId', {}], ['ParentId', { Recursive: 'true', IsFolder: 'false' }]]) {
        const { Items, TotalRecordCount } = await (await admin('Users/' + login.User.Id + '/Items?' +
          new URLSearchParams({ [parameter]: itemId, ...extra, ProjectToMedia: 'true' }))).json();
        scenario.diagnostic(JSON.stringify({ kind, parameter, ...extra, count: TotalRecordCount,
          items: Items.map(row => row.Id === first ? 1 : row.Id === second ? 2 : row.Type) }));
        const expected = kind === 'collection' ? [second] : parameter === 'Ids' ? [] : [first, second, first];
        assert.deepEqual(Items.map(row => row.Id), expected);
        assert.equal(TotalRecordCount, expected.length);
      }
    };
    await child.test('move a playlist member and remove a duplicate with the actual entry semantics', async scenario => {
      const film = async name => (await account.browseMovies(name, 0)).entries.find(row => row.title === name).id;
      const first = await film(title), second = await film(mkvTitle);
      // The Jellyfin Web play button requests children through Items. The
      // editable member list is a separate endpoint with occurrence IDs.
      async function playback(id, expected) {
        const parameters = { UserId: login.User.Id, ParentId: id, Limit: '300', Fields: 'Chapters,MediaSources,Trickplay',
          ExcludeLocationTypes: 'Virtual', EnableTotalRecordCount: 'false', CollapseBoxSetItems: 'false' };
        for (const extra of [{}, { StartIndex: '1', Limit: '1' }, { SortBy: 'SortName', SortOrder: 'Ascending' }]) {
          const { Items, TotalRecordCount } = await (await admin('Items?' + new URLSearchParams({ ...parameters, ...extra }))).json();
          scenario.diagnostic(JSON.stringify({ kind, version, ...extra, count: TotalRecordCount,
            items: Items.map(row => row.Id === first ? 1 : row.Id === second ? 2 : row.Type) }));
          assert.deepEqual(Items.map(row => row.Id), extra.SortBy ? [second, first] : extra.StartIndex ? expected.slice(1) : expected);
          assert.ok(Items.every(row => row.MediaSources?.length > 0));
        }
      }
      // Compare occurrence lifetimes across actual responses without storing
      // any item IDs, user IDs, validators, query strings or media URLs.
      const handles = new Map(), events = [], writes = [], start = Date.now();
      let playlist, verified;
      function handle(value) {
        if (value == null) return null;
        if (!handles.has(value)) handles.set(value, handles.size + 1);
        return handles.get(value);
      }
      const project = items => items.map(row => [row.Id === first ? 1 : row.Id === second ? 2 : 0,
        handle(row.ListItemEntryId), handle(row.PlaylistItemId)]);
      if (kind === 'emby') observeMembership = (url, method, response) => {
        const elapsed = Date.now() - start;
        if (method === 'POST' && /\/Playlists(?:\/|$)/iu.test(url.pathname)) {
          const action = url.pathname.includes('/Move/') ? 'move' : url.pathname.endsWith('/Delete') ? 'remove'
            : url.pathname.endsWith('/Items') ? 'append' : 'create';
          writes.push(action);
          events.push({ elapsed, action, status: response.status });
        }
        if (url.searchParams.get('SortBy') !== 'ListItemOrder') return;
        playlist = url.searchParams.get('ParentId');
        events.push(response.clone().json().then(result => ({ elapsed, order: project(result.Items) }))
          .catch(() => ({ elapsed, unreadable: true })));
      };
      try {
        verified = await verifyPlaylist(scenario, account, kind, first, second, { version,
          playback: kind === 'jellyfin' ? playback : undefined,
          probe: kind === 'emby' ? id => queue(scenario, first, second, id, 'playlist') : undefined });
        if (kind === 'emby') assert.deepEqual(writes, ['create', 'append', 'append', 'move', 'remove']);
      } catch (error) {
        if (playlist) for (const order of [{}, { SortBy: 'ListItemOrder', SortOrder: 'Ascending' }]) {
          try {
            const params = new URLSearchParams({ ParentId: playlist, ...order });
            const response = await admin('Users/' + login.User.Id + '/Items?' + params);
            events.push({ sort: order.SortBy ?? 'default', order: project((await response.json()).Items) });
          } catch { events.push({ sort: order.SortBy ?? 'default', unreadable: true }); }
        }
        throw error;
      } finally {
        observeMembership = undefined;
        if (events.length) scenario.diagnostic(JSON.stringify({ version, events: await Promise.all(events) }));
      }
      const { id, revision } = verified;
      if (kind === 'jellyfin' && version.startsWith('10.10.')) {
        const { Items } = await (await admin('Users/' + login.User.Id + '/Items?Recursive=true&IncludeItemTypes=Episode&Limit=1')).json();
        const third = Items[0].Id;
        await account.editPlaylist(revision, { type: 'add', id, itemIds: [first, third] });
        const members = async (expected) => {
          const list = await account.mediaList(revision, id, 0);
          assert.deepEqual(list.entries.map(row => row.card.id), expected);
          return list.entries;
        };
        const original = await members([second, first, third]);
        const move = (item, to) => account.editPlaylist(revision, { type: 'move', id, index: item.index,
          entryId: item.entryId, itemId: item.card.id, to });
        await move(original[2], 0);
        const changed = await members([third, second, first]);
        await move(changed[0], 1);
        await members([second, third, first]);
      }
      if (kind === 'jellyfin') await verifyPlaylistSettings(scenario, { owner: account, revision, id,
        member: reader, memberId: reader.userId, memberName: guest, kind, version });
      let removalGranted = true;
      if (kind === 'emby') {
        const path = 'Users/' + account.userId + '/Items';
        const row = await (await admin(path + '/' + id)).json();
        const { Items } = await (await admin(path + '?' + new URLSearchParams({ Ids: id, Fields: 'CanDelete',
          Recursive: 'true', IncludeItemTypes: 'Playlist', EnableImages: 'false', EnableUserData: 'false', Limit: '1' }))).json();
        assert.equal(row.Type, 'Playlist');
        assert.equal(Items.length, 1);
        assert.equal(Items[0].Id, row.Id);
        assert.equal(Items[0].Name, row.Name);
        assert.equal(typeof row.CanDelete, 'boolean');
        assert.equal(Items[0].CanDelete, row.CanDelete);
        removalGranted = row.CanDelete;
        scenario.diagnostic(JSON.stringify({ kind, version, resource: 'playlist', removalGranted }));
      }
      if (removalGranted) {
        await verifyListDeletion(scenario, account, revision, id, 'playlist');
      } else {
        // Emby Web uses the item's explicit CanDelete, independent of the
        // owner's permission to move, append and remove individual entries.
        const writes = [];
        observeMembership = (_, method) => { if (method !== 'GET') writes.push(method); };
        try {
          const retained = await account.mediaList(revision, id, 0);
          assert.equal(retained.editable, true);
          assert.equal(retained.canDelete, undefined);
          await assert.rejects(account.reviewListDeletion(revision, retained), /forbidden/);
          await assert.rejects(account.deleteMediaList(revision, { ...retained, review: 'unissued' }), /configuration-changed/);
          const current = await account.mediaList(revision, id, 0);
          assert.deepEqual(current.entries.map(row => row.card.id), [second, first]);
          assert.deepEqual(writes, []);
        } finally { observeMembership = undefined; }
      }
      assert.equal((await admin('Users/' + login.User.Id + '/Items/' + second)).status, 200);
    });
    await child.test('create a collection, add a second film and remove only the first', async scenario => {
      const film = async name => (await account.browseMovies(name, 0)).entries.find(row => row.title === name).id;
      const first = await film(title), second = await film(mkvTitle);
      // Observe the actual responses without delaying the next edit. Keep
      // identities, metadata, validators and signed URLs out of this trace.
      const start = Date.now(), tags = new Map(), observations = [], writes = [];
      let collection;
      function project(item) {
        if (item.Items) return { count: item.TotalRecordCount, first: item.Items.some(row => row.Id === first),
          second: item.Items.some(row => row.Id === second) };
        if (item.Etag && !tags.has(item.Etag)) tags.set(item.Etag, tags.size + 1);
        return { version: tags.get(item.Etag), children: item.ChildCount, locked: item.LockData };
      }
      if (kind === 'jellyfin') observeMembership = (url, method, response) => {
        const path = url.pathname, elapsed = Date.now() - start;
        if (method !== 'GET' && /\/Collections(?:\/[^/]+\/Items)?$/iu.test(path)) {
          const member = url.searchParams.get('Ids');
          writes.push([method, path.endsWith('/Collections') ? 'create' : 'links',
            member === null ? 'none' : member === first ? 'first' : member === second ? 'second' : 'other']);
        }
        if (!response.ok || response.status === 204) return;
        const create = path.endsWith('/Collections') && method === 'POST';
        if (!create && !url.searchParams.has('ParentId') && !/\/Items\/[a-f0-9-]+$/iu.test(path)) return;
        observations.push(response.clone().json().then(item => {
          if (create) collection = item.Id;
          return { elapsed, ...create ? { created: !!collection } : project(item) };
        }, () => ({ elapsed, unreadable: true })));
      };
      try {
        const restricted = kind === 'jellyfin' && /^10\.11\.(\d+)/.exec(info.Version);
        const result = await verifyCollections(account, kind, first, second,
          restricted && Number(restricted[1]) >= 3 ? admin : undefined);
        if (kind === 'emby') await queue(scenario, first, second, result.id, 'collection');
        await verifyListDeletion(scenario, account, result.revision, result.id, 'collection');
        assert.equal((await admin('Users/' + login.User.Id + '/Items/' + second)).status, 200);
        if (kind === 'jellyfin') {
          assert.deepEqual(writes, [
            ['POST', 'create', 'none'],
            ['POST', 'links', 'first'],
            ['POST', 'links', 'second'],
            ['DELETE', 'links', 'first'],
          ]);
        }
      } catch (error) {
        await Promise.all(observations);
        if (collection) {
          // A lost member and a slow scan need different fixes. Read only,
          // preserve the failed operation and never retry a collection write.
          for (const wait of [0, 2000, 8000]) {
            await delay(wait);
            try {
              const [members, tasks] = await Promise.all([
                admin('Users/' + login.User.Id + '/Items?' + new URLSearchParams({ ParentId: collection })),
                admin('ScheduledTasks'),
              ]);
              const refresh = (await tasks.json()).find(task => task.Key === 'RefreshLibrary');
              scenario.diagnostic(JSON.stringify({ elapsed: Date.now() - start, ...project(await members.json()),
                scan: refresh?.State, lastScan: refresh?.LastExecutionResult?.Status }));
            } catch { scenario.diagnostic('Collection or task status unavailable'); break; }
          }
        }
        throw error;
      } finally {
        observeMembership = undefined;
        if (writes.length) scenario.diagnostic(JSON.stringify(writes));
        if (observations.length) scenario.diagnostic(JSON.stringify(await Promise.all(observations)));
      }
    });
    await child.test('the official server supplies external identity fields and accepts the scoped movie search', scenario =>
      verifyIdentification(scenario, account, indexed.Id));
    if (kind === 'jellyfin') await child.test('change and remove a folder type through the movie editor', () =>
      verifyFolderClassification(account, indexed.Id, admin));
    await child.test('edit photo and album captions without touching the camera original', () =>
      verifyPhotoEditing(account, photos, admin));
    await child.test('edit and restore a movie, its external identity, locks and people', scenario =>
      verifyMetadata(scenario, account, kind, indexed.Id,
        async () => (await admin('Users/' + account.userId + '/Items/' + indexed.Id)).json()));
    if (kind === 'emby') await child.test('linked tags and genres survive whole-item edits and resolve through the library', async scenario => {
      const read = async path => (await admin(path)).json();
      const base = 'Users/' + account.userId + '/Items', detail = base + '/' + indexed.Id;
      const before = await read(detail + '?Fields=ChannelMappingInfo&ExcludeFields=Chapters,MediaSources,MediaStreams,Subviews');
      const path = 'Items/' + indexed.Id;
      const genre = 'Cross country', names = ['Dawn hills', 'Dawn country'];
      const tagList = async (term, offset, limit, count, order = 'Ascending') => read('Tags?' + new URLSearchParams({
        UserId: account.userId, SearchTerm: term, StartIndex: String(offset), Limit: String(limit),
        SortBy: 'SortName', SortOrder: order,
        ...(count === undefined ? {} : { EnableTotalRecordCount: String(count) }),
      }));
      try {
        await admin(path, 'POST', { ...before, TagItems: names.map(Name => ({ Name })), GenreItems: [{ Name: genre }] });
        const after = await read(detail);
        const first = await tagList('Dawn', 0, 1), second = await tagList('Dawn', 1, 1);
        const filtered = await tagList('hills', 0, 5, false);
        const counted = await tagList('Dawn', 0, 1, true), beyond = await tagList('Dawn', 2, 1, true);
        const whole = await tagList('Dawn', 0, 2, true);
        const descending = await tagList('Dawn', 0, 2, true, 'Descending');
        // Paged 4.9 tag searches report zero. The newer endpoint counts a
        // nonempty page unless disabled, including when a page has only one hit.
        const total = version.startsWith('4.9.') ? 0 : names.length;
        scenario.diagnostic(JSON.stringify({ version, counts: [first, second, filtered, counted, beyond].map(row => row.TotalRecordCount) }));
        assert.deepEqual(after.TagItems.map(row => row.Name).sort(), [...names].sort());
        assert.deepEqual(after.GenreItems.map(row => row.Name), [genre]);
        assert.deepEqual(after.Genres, [genre]);
        assert.equal(first.TotalRecordCount, total);
        assert.equal(second.TotalRecordCount, total);
        assert.equal(filtered.TotalRecordCount, 0);
        // Both releases ignore SortOrder here. Compare to the full page in
        // this library, where linked record IDs depend on insertion order.
        assert.deepEqual(whole.Items, [...first.Items, ...second.Items]);
        assert.deepEqual(descending, whole);
        assert.equal(whole.TotalRecordCount, total);
        if (version.startsWith('4.9.')) {
          const unpaged = await read('Tags?' + new URLSearchParams({ UserId: account.userId,
            SearchTerm: 'Dawn', EnableTotalRecordCount: 'false' }));
          assert.deepEqual(unpaged.Items, whole.Items);
          assert.equal(unpaged.TotalRecordCount, names.length);
          assert.deepEqual((await tagList('D', 0, 10)).Items, []);
          assert.deepEqual((await tagList('Dawn h', 0, 10)).Items, filtered.Items);
        }
        const byName = (a, b) => a.Name.localeCompare(b.Name);
        assert.deepEqual(whole.Items.slice().sort(byName),
          after.TagItems.map(({ Name, Id }) => ({ Name, Id: String(Id) })).sort(byName));
        assert.deepEqual(whole.Items.map(row => row.Name).sort(), [...names].sort());
        assert.deepEqual(filtered.Items.map(row => row.Name), [names[0]]);
        const tag = after.TagItems.find(row => row.Name === names[0]);
        assert.ok(Number.isSafeInteger(tag.Id) && tag.Id > 0);
        assert.equal(filtered.Items[0].Id, String(tag.Id));
        for (const [ids, expected] of [[tag.Id, true], ['99999999', false]]) {
          const result = await read(base + '?' + new URLSearchParams({ TagIds: String(ids), Recursive: 'true', IncludeItemTypes: 'Movie' }));
          assert.equal(result.Items.some(item => item.Id === indexed.Id), expected);
        }
        assert.deepEqual(counted.Items, first.Items);
        assert.deepEqual(beyond.Items, []);
        assert.equal(counted.TotalRecordCount, total);
        assert.equal(beyond.TotalRecordCount, 0);
      } finally {
        await admin(path, 'POST', before);
        const restored = await read(detail);
        assert.deepEqual(restored.TagItems, before.TagItems);
        assert.deepEqual(restored.GenreItems, before.GenreItems);
      }
    });
    await child.test('find missing metadata through the item editor and read the queued changes', async scenario => {
      const readItem = async () => (await admin('Users/' + account.userId + '/Items/' + indexed.Id)).json();
      if (kind === 'jellyfin') {
        // Jellyfin skips metadata providers for locked items, even in FullRefresh.
        // Explicitly save the unlock. The original NFO restores the lock on import.
        const page = (await account.details(indexed.Id)).metadataPage;
        const before = await account.loadAdminState(page);
        assert.equal(before.values.locked, true);
        await account.saveAdminState({ locked: false }, before.baselineSnapshot);
        assert.equal((await readItem()).LockData, false);
      }
      const updated = await verifyMetadataRefresh(scenario, account, indexed.Id, join(folder, 'movie.nfo'), readItem);
      if (kind === 'jellyfin') assert.equal(updated.values.locked, true);
      assert.equal(refreshes.length, 1);
      const [query] = refreshes;
      assert.equal(query.get('MetadataRefreshMode'), 'FullRefresh');
      assert.equal(query.get('ImageRefreshMode'), 'FullRefresh');
      assert.equal(query.get('ReplaceAllMetadata'), 'false');
      assert.equal(query.get('ReplaceAllImages'), 'false');
      assert.equal(query.get('RegenerateTrickplay'), kind === 'jellyfin' && !version.startsWith('10.9.') ? 'false' : null);
      assert.equal(query.get('ReplaceThumbnailImages'), kind === 'emby' && !version.startsWith('4.9.1.0') ? 'false' : null);
    });
    await child.test('item artwork upload, replacement, backdrop order and removal in the original API', scenario =>
      verifyArtworkProtocol(scenario, kind, indexed.Id, admin));
    await child.test('edit images from the source plugin with decoded PNG and JPEG readback', scenario =>
      verifyArtwork(scenario, account, kind, indexed.Id));
    if (kind === 'emby') await child.test('a restored delegate honors independent download and removal grants', scenario =>
      verifyLinkedSubtitleGrants(scenario, { admin, owner: account, plugin, address, id: indexed.Id }));
    await child.test('subtitle management reads the actual source, streams the sidecar and verifies removal', async scenario => {
      const before = await readFile(file);
      if (kind === 'emby') assert.equal(await readFile(sidecar, 'utf8'), subtitleSample);
      await verifySubtitles(scenario, account, kind, indexed.Id,
        async () => (await admin('Users/' + account.userId + '/Items/' + indexed.Id)).json(), admin);
      if (kind === 'emby') await assert.rejects(readFile(sidecar), { code: 'ENOENT' });
      assert.ok(before.equals(await readFile(file)), 'Subtitle management changed the movie');
    });
    if (kind === 'jellyfin') await child.test('a negotiated SAMI document keeps independent language classes', scenario =>
      verifySamiDocument(scenario, { editor: account, viewer: reader, id: indexed.Id, types: plugin.playbackTypes, extension: 'smi',
        read: async () => (await admin('Users/' + account.userId + '/Items/' + indexed.Id)).json() }));
    if (kind === 'jellyfin' && songFile) await child.test('the original server saves and removes timed lyrics for a scanned song', scenario =>
      verifyLyrics(scenario, account));
    if (lyricsFile) await child.test('the original server serves and removes a lyric track from the selected source', async () => {
      const before = await readFile(songFile);
      const track = (await account.browseTracks('', 0)).entries.find(track => track.title === 'Clock change');
      assert.ok(track);
      await verifyLinkedLyrics(account, reader, track.id, 'Evening begins');
      await assert.rejects(readFile(lyricsFile), { code: 'ENOENT' });
      assert.deepEqual(await readFile(songFile), before);
    });
    if (kind === 'jellyfin') await child.test('a subtitle manager can upload without elevation and loses access on revocation', scenario =>
      verifySubtitleGrant(scenario, { kind, plugin, address, account, id: indexed.Id,
        provision: (path, body) => admin(path.slice(1), 'POST', body),
        read: async () => (await admin('Users/' + account.userId + '/Items/' + indexed.Id)).json() }));
    await child.test('group two library records, select each edition and restore both records', scenario =>
      verifyVersions(scenario, account, indexed.Id, mkvTitle, async id =>
        (await admin('Users/' + account.userId + '/Items/' + id)).json(),
        async editions => {
          await scenario.test('viewer can save the original file for each selected edition', subtest =>
            verifyUpstreamOriginals(subtest, reader, editions, [file, mkv], root.origin));
          await scenario.test('viewer reads font attachments only from the selected edition', async subtest => {
            const selection = { ...editions, source: reader, types: plugin.playbackTypes };
            if (kind === 'jellyfin') return fonts.verify(subtest, { ...selection, settings: fontSettings });
            const original = await fontSettings.read();
            const enable = original.EnableOnTheFlyAttachmentExtraction === false;
            if (enable) await fontSettings.write({ ...original, EnableOnTheFlyAttachmentExtraction: true });
            try { await fonts.verifyLinked(subtest, { ...selection, origin: root.origin }); }
            finally { if (enable) await fontSettings.write(original); }
          });
        }));
    await child.test('review and delete a disposable movie with the native media action', async () => {
      const target = (await account.browseMovies(discard, 0)).entries.find(item => item.title === discard);
      assert.ok(target);
      const wire = await (await admin('Users/' + account.userId + '/Items/' + target.id)).json();
      const base = (process.env.SOURCE_SERVER_MEDIA ?? '/media').replaceAll('\\', '/');
      assert.equal(wire.Path.replaceAll('\\', '/'), base + '/Removal/' + leaf + '/' + leaf + '.mp4');
      assert.equal(wire.CanDelete, true);
      const details = await account.loadAdminState('metadata:' + target.id);
      const page = details.pages.find(link => link.value === 'metadata:delete:' + target.id);
      assert.ok(page);
      const reviewed = await account.loadAdminState(page.value);
      const action = reviewed.schema.sections.flatMap(section => section.fields).find(field => field.id === 'deleteMedia');
      assert.ok(action.confirmMessage.includes(discard));
      const result = await account.performAdminAction(action.id, {}, reviewed.baselineSnapshot);
      assert.equal(result.itemRemoved, true);
      await assert.rejects(readFile(disposableFile), { code: 'ENOENT' });
      assert.ok((await readFile(file)).length && (await readFile(mkv)).length);
    });
  });
  if (kind === 'emby') await t.test('declarative administration on the official server', child =>
    verifyEmbyAdmin(child, { root, admin, eventually, username, password, guest }));
  if (process.env.SOURCE_BOOKS) {
    await t.test('book ranges and reading state stay with the originating account', child => verifyUpstreamBooks(child, {
      kind, version, root, serverId: info.Id, plugin, admin, eventually, username, password, guest, directory: process.env.SOURCE_BOOKS,
      serverDirectory: process.env.SOURCE_SERVER_BOOKS,
    }));
  }
  if (kind === 'emby') await t.test('compare duplicate movie identities and multi-version films in the user library',
    child => verifyDuplicateFilter(child, { admin, userId: login.User.Id, media, file, eventually, source: reader, version: info.Version }));
});

async function verifyRange(root, stream, file) {
  const url = new URL(stream.url);
  assert.equal(url.origin, root.origin);
  const range = await fetch(url, { headers: { Range: 'bytes=8-47' }, redirect: 'error' });
  assert.equal(range.status, 206);
  assert.deepEqual(Buffer.from(await range.arrayBuffer()), (await readFile(file)).subarray(8, 48));
}

async function verifyDirectPlayback(t, { root, plugin, reader, file, writes, admin, ownerId, fontSettings }) {
  const { entries, next } = await reader.browseMovies(title, 0);
  assert.equal(next, null);
  assert.deepEqual(entries.map(row => row.title), [title]);
  const { id } = entries[0];
  const movie = await reader.details(id);
  assert.equal(movie.position, 0);
  assert.ok(Math.abs(movie.duration - 600) < 1);
  const stream = await reader.prepare(id, 0, plugin.playbackTypes);
  assert.equal(stream.playMethod, 'DirectPlay');
  if (kind === 'jellyfin') await t.test('viewer reads only enabled fonts for the current video', child =>
    verifyFallbackFonts(child, { source: reader, stream, ...fontSettings }));
  else assert.deepEqual(await reader.subtitleFonts(stream.id), [], 'The MP4 has no embedded fonts');
  await verifyRange(root, stream, file);
  await reader.update(stream.id, 'start', 0, false);
  await reader.update(stream.id, 'progress', 99, false);
  await reader.update(stream.id, 'stop', 135, true);
  assert.deepEqual(await reader.subtitleFonts(stream.id), [], 'Stopped sessions must not retain font access');
  try {
    await eventually('server-side resume', async () => (await reader.details(id)).position === 135);
  } catch (error) {
    const item = await (await admin('Users/' + reader.userId + '/Items/' + id)).json();
    t.diagnostic(JSON.stringify({ readerTicks: item.UserData?.PlaybackPositionTicks, item: item.Id,
      sources: item.MediaSources?.map(source => ({ id: source.Id, item: source.ItemId })) }));
    throw error;
  }
  const continuing = await reader.browseMovies('', 0, true);
  assert.deepEqual(continuing.entries.map(row => [row.id, row.position]), [[id, 135]]);
  const untouched = await (await admin('Users/' + ownerId + '/Items/' + id)).json();
  assert.equal(untouched.UserData.PlaybackPositionTicks, 0);
  assert.deepEqual(writes, ['Users/AuthenticateByName', 'Items/' + id + '/PlaybackInfo',
    'Sessions/Playing', 'Sessions/Playing/Progress', 'Sessions/Playing/Stopped']);
  await verifyMovieResume(reader, id, 135);
}

async function checkProfileWindows(t, root, plugin, reader, username, mkv) {
  const { createNodeProxyServer } = await import(pathToFileURL(resolve(process.env.MEDIAMANAGER_PROXY_ROOT ?? '.test-input/proxy', 'src/node-server.mjs')).href);
  const work = await mkdtemp(join(tmpdir(), 'upstream-mkv-'));
  t.after(() => rm(work, { recursive: true, force: true }));
  async function listen(server) {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
    return 'http://127.0.0.1:' + server.address().port;
  }
  const origin = 'https://player.example';
  const env = { PROXY_SIGNING_SECRET: randomUUID(), PROXY_SEALING_SECRET: randomUUID(), ALLOW_PRIVATE_UPSTREAM: true,
    ALLOWED_ORIGINS: origin };
  const proxy = createNodeProxyServer({ env });
  env.CLIENT_PROXY_PUBLIC_URL = await listen(proxy);
  // Mount the issuer at the media API origin as in a self-hosted reverse proxy.
  let issued = 0, forwarded = 0;
  const approvals = [];
  const gateway = await listen(createServer((req, res) => {
    if (req.url === root.pathname + 'mediamanager-proxy/tickets') {
      issued++;
      proxy.emit('request', req, res);
      return;
    }
    forwarded++;
    const upstream = request({ host: root.hostname, port: root.port, path: req.url, method: req.method,
      headers: { ...req.headers, host: root.host } }, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  }));
  const api = gateway + root.pathname;
  function rotateProfile() {
    env.CLIENT_PROXY_PROFILES = JSON.stringify([{ kind, source: api, userId: reader.userId, revision: randomUUID() }]);
  }
  rotateProfile();
  const context = { deviceId: randomUUID(), appVersion: '1.0', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'opt-in'),
    async fetch(input, init) {
      const url = new URL(input);
      assert.equal(url.origin, gateway);
      const headers = new Headers(init.headers);
      headers.set('Origin', origin);
      const response = await fetch(url, { ...init, headers });
      if (url.pathname.endsWith('/mediamanager-proxy/tickets')) {
        assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
        if (!response.ok) t.diagnostic('Proxy ticket issuer returned HTTP ' + response.status);
        else approvals.push((await response.clone().json()).audioStreamIndices);
      }
      return response;
    } };
  await plugin.connectSource({ address: gateway, username, password: '', externalProxy: true, externalProxyUrl: env.CLIENT_PROXY_PUBLIC_URL }, context);
  const opted = await plugin.restoreSource(context);
  try {
    const item = await eventually('indexed Matroska', async () => (await opted.browseMovies(mkvTitle, 0)).entries.find(e => e.title === mkvTitle));
    const options = { supportsMatroskaWindows: true };
    const off = await reader.prepare(item.id, 0, plugin.playbackTypes, true, options);
    assert.equal(off.matroskaWindows, undefined);
    await reader.update(off.id, 'stop', 0, true);
    const native = await opted.prepare(item.id, 0, plugin.playbackTypes, true);
    assert.equal(native.matroskaWindows, undefined);
    await opted.update(native.id, 'stop', 0, true);
    assert.equal(issued, 0);
    for (const ordinal of [0, 1]) {
      const audioStreamIndex = native.audioIndices[ordinal];
      const stream = await opted.prepare(item.id, 0, plugin.playbackTypes, true, { ...options, audioStreamIndex });
      assert.equal(stream.playMethod, 'DirectPlay');
      assert.equal(new URL(stream.url).origin, gateway);
      assert.equal(approvals.length, ordinal + 1);
      assert.deepEqual(approvals[ordinal], native.audioIndices, 'The issuer must confirm the complete embedded track order');
      assert.ok(stream.matroskaWindows, 'The same-origin issuer must authorize the actual server response');
      assert.equal(new URL(stream.matroskaWindows.endpoint).origin, env.CLIENT_PROXY_PUBLIC_URL);
      await opted.update(stream.id, 'start', 0, false, { audio: audioStreamIndex });
      const layouts = [], windowsRead = [];
      let replay;
      const windows = await openMatroskaWindows({ rangeHeaders: stream.rangeHeaders, descriptor: stream.matroskaWindows, originalUrl: stream.url, signal: t.signal,
        audioIndices: stream.audioIndices, selectedAudioIndex: audioStreamIndex,
        renew: () => opted.renewMatroskaWindows(stream.id, stream.matroskaWindows.endpoint),
        async fetcher(input, init) {
          const headers = new Headers(init.headers);
          headers.set('Origin', origin);
          const response = await fetch(input, { ...init, headers });
          const extent = new URL(input).searchParams.get('window');
          if (extent) windowsRead.push(extent);
          if (new URL(input).searchParams.get('layout') === 'sparse') {
            assert.equal(response.headers.get('Cache-Control'), 'private, no-store');
            assert.equal(response.headers.get('Access-Control-Allow-Origin'), origin);
            replay ??= () => fetch(input, { headers, signal: t.signal, redirect: 'error' });
            const condition = headers.get('If-Range');
            if (condition) {
              const header = condition.startsWith('"') ? 'X-Stream-Source-ETag' : 'X-Stream-Source-Last-Modified';
              assert.equal(response.headers.get(header), condition);
              assert.ok(response.headers.get('Access-Control-Expose-Headers')?.includes(header));
            }
            layouts.push([response.status, response.headers.get('X-Stream-Window-Layout'),
              response.headers.get('X-Stream-Keep-Tracks')]);
          }
          return response;
        } });
      assert.ok(windows);
      const io = windows.createLoader(class {}), buffer = Buffer.alloc(32768);
      const output = join(work, 'audio-' + ordinal + '.mkv'), file = await open(output, 'w');
      try {
        assert.equal(await io.open(), 0);
        const size = Number(await io.size());
        for (let position = 0; position < size;) {
          const n = await io.read(buffer);
          assert.ok(n > 0);
          await file.writeFile(buffer.subarray(0, n));
          position += n;
        }
      } finally { await file.close(); await io.stop(); }
      assert.ok(layouts.length > 0);
      for (const received of layouts) assert.deepEqual(received, [200, 'sparse', '1,' + (ordinal + 2) + ',4']);
      assert.equal(windows.stats().deliveryMode, 'client-proxy', JSON.stringify(windows.stats()));
      assert.ok(windows.stats().strippedBytes > 0);
      await verifyClusterCoverage(mkv, output, windowsRead, ordinal);
      const captions = file => execFileSync('ffmpeg', ['-v', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-'], { encoding: 'utf8' });
      const recovered = captions(output);
      assert.match(recovered, /Mountain opening[\s\S]+Mountain ending/u);
      assert.equal(recovered, captions(mkv));
      const current = await opted.renewMatroskaWindows(stream.id, stream.matroskaWindows.endpoint);
      assert.equal(current?.endpoint, stream.matroskaWindows.endpoint);
      // Local withdrawal immediately stops renewal, including for a lease
      // still inside its validity window. Server revocation independently
      // invalidates an already issued URL before it reaches the upstream.
      assert.equal(await opted.matroskaProxyBase(null), null);
      assert.equal(await opted.renewMatroskaWindows(stream.id, stream.matroskaWindows.endpoint), undefined);
      rotateProfile();
      const before = forwarded;
      assert.ok(replay);
      const denied = await replay();
      assert.equal(denied.status, 403);
      assert.equal(denied.headers.get('Access-Control-Allow-Origin'), origin);
      assert.equal(denied.headers.get('Cache-Control'), 'private, no-store');
      assert.equal((await denied.arrayBuffer()).byteLength, 0);
      assert.equal(forwarded, before);
      await opted.matroskaProxyBase(env.CLIENT_PROXY_PUBLIC_URL);
      assert.equal(await opted.renewMatroskaWindows(stream.id, stream.matroskaWindows.endpoint), undefined);
      assert.equal(issued, ordinal + 1);
      await opted.update(stream.id, 'stop', 1, true, { audio: audioStreamIndex });
      assert.equal(await opted.renewMatroskaWindows(stream.id, stream.matroskaWindows.endpoint), undefined);
    }
  } finally { await opted.signOut(); }
}
