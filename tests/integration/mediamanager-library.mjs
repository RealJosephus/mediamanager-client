import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, parse, resolve } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { beginConnectionFlow, beginDeviceSignIn, connectCatalog, connectSource, playbackTypes, restoreSource } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { verifyFirstRun } from './first-run.mjs';
import { activeRecording } from './active-recording.mjs';
import { verifyOnDemandPlayback } from './hls-playback.mjs';
import { verifySimilarProviders } from './similar-providers.mjs';
import { verifyOfflineHistory } from './offline-watch.mjs';
import { verifyCatalogLookup } from './catalog-lookup.mjs';
import { verifyAudioReceiver } from './remote-audio.mjs';
import { verifyDirectoryAccount } from './directory-account.mjs';
import { verifyWideTracks } from './wide-track-numbers.mjs';
import { provisionProxies, verifyStorageConnections } from './storage-connections.mjs';
import { connectEmby, connectSource as connectLinked, restoreSource as restoreLinked, playbackTypes as linkedTypes } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectJellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { PlaybackRecovery } from '../../packages/app-state/src/playback-recovery.ts';
import { createRealtimeSockets } from '../../packages/app-state/src/realtime-sockets.ts';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { verifyClusterCoverage } from './cluster-coverage.mjs';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { makeLibraryAudioFixture, sidecarTitle } from './library-audio-fixture.mjs';
import { makeLibraryVobSub, verifyLibraryVobSub } from './library-vobsub.mjs';
import { verifyCollections, verifyListDeletion, verifyPlaylist, verifyPlaylistSettings } from './collections.mjs';
import { otherClassification, filmClassification, makeDiscLibrary, verifyLibraryFilters, verifyMovieRecommendations, verifyMovieResume } from './library-filters.mjs';
import { verifyEpisodePreferences, verifyFixedLayout } from './home-layout.mjs';
import { editionFontArgs, observeEditionFonts, verifyFallbackFonts } from './library-fonts.mjs';
import { verifyFolderClassification, verifyIdentification, verifyMetadata, verifyMetadataRefresh } from './metadata.mjs';
import { verifyOriginals, verifyVersions } from './video-versions.mjs';
import { makeMovieParts, verifyMovieParts } from './video-parts.mjs';
import { verifyAccountCopy, verifyAccountTemplate } from './account-copy.mjs';
import { verifyShelfEditing } from './books.mjs';
import { verifySamiDocument, verifySubtitles, verifySubtitleGrant, verifySubtitleProvider } from './subtitles.mjs';
import { verifyLyricGrant, verifyLyrics } from './lyrics.mjs';
import { artworkSamples, assertArtwork, verifyArtwork } from './artwork.mjs';
import { verifyAccountOperations, verifyBranding, verifyEmbyEncoding, verifyEncoding, verifyLibraryOptions, verifyLiveSources,
  verifyNetworkSettings, verifyNfoAccount, verifyProviderDefaults, verifyRecordingSettings, verifyServerLists, verifyTimelinePreviews } from './server-admin.mjs';
import { guideAccount } from './guide-account.mjs';
import { tunerDiscovery } from './tuner-discovery.mjs';
import { makeMusicFixture, verifyMusicQuality, makeSpokenFixture, verifySpoken } from './music-quality.mjs';
import { makePhotoFixture, verifyPhotoEditing, verifyPhotos } from './photos.mjs';
import { makeSeriesFixture, observeNextUp, seriesOptions, verifySeries } from './series.mjs';
import { timelineFrame } from '../../packages/app-state/src/timeline.ts';
import { headsetProfile, makeHeadsetMovies, observeHeadset, verifyOriginalRanges } from './headset-movies.mjs';

// Node buffers the parent test's diagnostics until its cleanup finishes. Print
// the active step directly if a sign-out or a drain stalls. Never print a
// connection string, a request URL or a database query.
async function release(name, operation, runtime, database) {
  const started = Date.now();
  const slow = setInterval(() => {
    const active = {};
    for (const kind of process.getActiveResourcesInfo()) active[kind] = (active[kind] ?? 0) + 1;
    const listeners = runtime?.networkHost.listeners.map(({ server }) => server.listening);
    console.info(JSON.stringify({ releasing: name, elapsedMs: Date.now() - started, active, listeners,
      databaseClosed: database?.closed }));
  }, 10000);
  slow.unref();
  try { await operation(); }
  finally { clearInterval(slow); }
}

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => release('HTTP fixture', async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    assert.equal(server.listening, false);
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

test('a source plugin configures a fresh MediaManager instance and recovers its administrator after restart', async t => {
  const checkout = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(checkout && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const { freshInstance } = await import(pathToFileURL(resolve(checkout, 'tests/helpers/fresh-instance.ts')).href);
  await verifyFirstRun(t, freshInstance, beginConnectionFlow);
});

test('a source plugin edits authenticated storage and reopens the configured volumes after restart', async t => {
  const checkout = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(checkout && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const { freshInstance } = await import(pathToFileURL(resolve(checkout, 'tests/helpers/fresh-instance.ts')).href);
  await verifyStorageConnections(t, freshInstance, beginConnectionFlow, connectSource, listen);
});

test('streams a scanned MediaManager library, resumes per account and strips a delegated Matroska stream', async t => {
  const checkout = process.env.MEDIAMANAGER_SERVER_ROOT;
  const proxyCheckout = process.env.MEDIAMANAGER_PROXY_ROOT;
  assert.ok(checkout && proxyCheckout && process.env.MEDIAMANAGER_TEST_POSTGRES,
    'Set MEDIAMANAGER_SERVER_ROOT, MEDIAMANAGER_PROXY_ROOT and MEDIAMANAGER_TEST_POSTGRES');
  const load = path => import(pathToFileURL(resolve(checkout, path)).href);
  const { createTestRuntime } = await load('tests/helpers/runtime.ts');
  const { createPostgresTestDatabase, dropPostgresTestDatabase } = await load('tests/database/postgres-fixture.ts');
  const { pluginActivationPath } = await load('src/plugins/repository.js');
  const { nativeGuid } = await load('src/users/native.js');
  const { mediaSegmentProviderId, embyMarkerProviderName } = await load('src/library/media-segment-service.js');
  const { waitForLibraryScan } = await load('tests/helpers/wait-for-reviewed-scan.ts');
  const { writeLocalFixtureStorage } = await load('tests/helpers/local-state-storage.ts');
  const { createNodeProxyServer } = await import(pathToFileURL(resolve(proxyCheckout, 'src/node-server.mjs')).href);
  const { verifyProxyTicket } = await import(pathToFileURL(resolve(proxyCheckout, 'src/crypto-ticket.mjs')).href);
  const root = await mkdtemp(join(tmpdir(), 'mm-library-integration-'));
  let runtime, database;
  t.after(async () => {
    try {
      if (runtime) {
        const listeners = runtime.networkHost.listeners;
        await release('library service', () => runtime.close(), runtime, database);
        assert.equal(database.closed, true, 'The library closed its PostgreSQL pool');
        assert.ok(listeners.length > 0);
        for (const { server } of listeners) {
          assert.equal(server.listening, false);
          const connections = await new Promise((resolve, reject) =>
            server.getConnections((error, count) => error ? reject(error) : resolve(count)));
          assert.equal(connections, 0, 'A playback or download connection outlived the service');
        }
      }
    } finally {
      try { await release('library schemas', () => dropPostgresTestDatabase(database), runtime, database); }
      finally { await release('library files', () => rm(root, { recursive: true, force: true })); }
    }
  });
  const media = join(root, 'media'), title = 'Library playback', dir = join(media, title + ' (2026)');
  await mkdir(dir, { recursive: true });
  await makeDiscLibrary(media);
  const sidecars = await makeLibraryAudioFixture(media);
  const parts = await makeMovieParts(media);
  const dvdPackets = await makeLibraryVobSub(root, sidecars.movie);
  const stereo = [
    { title: 'Mountain viewpoint', suffix: 'mk3d', extension: 'mkv', imdb: 'tt0900101' },
    { title: 'River crossing', suffix: 'm2ts', extension: 'ts', imdb: 'tt0900102' },
  ];
  const stereoPaths = await Promise.all(stereo.map(async ({ title, suffix, imdb }) => {
    const folder = join(media, title + ' (2026)');
    await mkdir(folder);
    await writeFile(join(folder, 'movie.nfo'), `<movie><title>${title}</title><year>2026</year><imdbid>${imdb}</imdbid></movie>`);
    return join(folder, title + ' (2026).MVC.' + suffix);
  }));
  // The Android codec suite decodes the same two structures and compares every sample of both eyes.
  execFileSync('python3', ['tests/native/android-mvc.py', ...stereoPaths]);
  const panoramas = await makeHeadsetMovies(media);
  const spoken = join(root, 'spoken'), spokenFile = await makeSpokenFixture(spoken);
  const { PDFDocument } = createRequire(resolve(checkout, 'package.json'))('pdf-lib');
  const atlas = await PDFDocument.create(), atlasFile = join(spoken, 'Tidal Atlas.pdf');
  for (const width of [400, 480, 560]) atlas.addPage([width, 720]);
  await writeFile(atlasFile, await atlas.save());
  const music = join(root, 'music'), songFile = await makeMusicFixture(music, true);
  const photos = join(root, 'photos');
  await makePhotoFixture(photos);
  const filename = join(dir, title + ' (2026).mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=4',
    '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:v', '-map_chapters', '1', '-t', '60', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-movflags', '+faststart', filename], {
    input: [';FFMETADATA1', '[CHAPTER]', 'TIMEBASE=1/1', 'START=0', 'END=30', 'title=Opening',
      '[CHAPTER]', 'TIMEBASE=1/1', 'START=30', 'END=60', 'title=Finale'].join('\n'),
  });
  await writeFile(join(dir, 'movie.nfo'), '<movie><title>Library playback</title><year>2026</year><plot>A library integration fixture.</plot>' + otherClassification + '</movie>');
  const series = join(root, 'series');
  await makeSeriesFixture(series, filename);
  const mkvTitle = 'Container playback', mkvDir = join(media, mkvTitle + ' (2026)');
  await mkdir(mkvDir);
  const mkvFile = join(mkvDir, mkvTitle + ' (2026).mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', filename, '-f', 'lavfi', '-i', 'sine=frequency=480',
    '-f', 'lavfi', '-i', 'sine=frequency=960', '-f', 'srt', '-i', 'pipe:0', '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-map', '3:s:0', '-c:v', 'copy', '-c:a', 'aac', '-c:s', 'srt', '-metadata:s:a:0', 'language=eng', '-disposition:a:0', 'default',
    '-metadata:s:a:1', 'language=fra', '-disposition:a:1', '0', '-t', '60', ...editionFontArgs, mkvFile],
  { input: '1\n00:00:00,000 --> 00:01:00,000\nLibrary dialogue\n' });
  await writeFile(join(mkvDir, 'movie.nfo'), '<movie><title>Container playback</title><year>2026</year>' + filmClassification + '</movie>');
  const delegatedTitle = 'Delegated playback', delegatedLibrary = join(root, 'delegated-library');
  const delegatedFile = join(root, 'delegated.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', mkvFile, '-map', '0:v', '-map', '0:a', '-map', '0:s', '-c', 'copy',
    '-cluster_time_limit', '1000', delegatedFile]);
  const remoteBytes = await readFile(delegatedFile);
  const upstreamReads = [];
  const modified = 'Sun, 06 Nov 1994 08:49:37 GMT', dateConditions = [];
  let dateOnly = false, unversioned = false, hiddenRedirect;
  let prefixFault;
  const name = delegatedTitle + ' (2026).mkv';
  const fileEntry = { name, is_dir: false, size: remoteBytes.length, raw_url: '/delegated.mkv' };
  const directoryEntry = { name: 'Delegated', is_dir: true, size: 0 };
  const origin = await listen(t, createServer(async (req, res) => {
    if (req.url === '/api/fs/list' || req.url === '/api/fs/get') {
      const body = [];
      for await (const part of req) body.push(part);
      const path = JSON.parse(Buffer.concat(body)).path;
      const entry = path === `/${name}` ? fileEntry : path === '/' ? directoryEntry : undefined;
      const data = req.url.endsWith('/list') && path === '/' ? { content: [fileEntry], total: 1 } : entry;
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(data
        ? { code: 200, data } : { code: 404, message: 'not found' }));
    }
    if (req.url !== '/delegated.mkv') return res.writeHead(404).end();
    if (hiddenRedirect) return res.writeHead(307, { Location: hiddenRedirect }).end();
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), remoteBytes.length - 1) : remoteBytes.length - 1;
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${remoteBytes.length}` }).end();
    const headers = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start,
      ...(!unversioned && { 'Last-Modified': modified, ...(!dateOnly && { ETag: '"delegated-fixture"' }) }) };
    if (dateOnly && range) dateConditions.push(req.headers['if-range']);
    if (range) headers['Content-Range'] = `bytes ${start}-${end}/${remoteBytes.length}`;
    if (prefixFault && range && start === 0 && end === 65535) {
      const fault = prefixFault;
      prefixFault = undefined;
      if (fault === 'false-eof') return res.writeHead(416, { 'Content-Range': 'bytes */' + remoteBytes.length }).end();
      headers['Content-Range'] = 'bytes 1-65536/' + remoteBytes.length;
    }
    upstreamReads.push([req.method, start, end]);
    return res.writeHead(range ? 206 : 200, headers).end(req.method === 'HEAD' ? undefined : remoteBytes.subarray(start, end + 1));
  }));
  const secret = randomUUID(), sealing = randomUUID(), edgeSigning = randomUUID(), edgeSealing = randomUUID();
  let proxy, edge;
  const storageConfiguration = await writeLocalFixtureStorage(join(root, 'storage.json'), media);
  const storage = JSON.parse(await readFile(storageConfiguration, 'utf8'));
  // The movie library holds both editable NFOs and the DVR output tree.
  // Recording creates its own directories. Keep the other libraries read-only.
  storage.mounts.find(mount => mount.instanceId === 'media-fixture').capabilities = {
    create: true, replace: true, mkdir: true, delete: true, rename: true, atomicReplace: true,
  };
  for (const [id, folder] of [['music-fixture', music], ['spoken-fixture', spoken], ['photo-fixture', photos], ['series-fixture', series]]) {
    storage.instances.push({ id, type: 'local', config: { root: folder, writable: true } });
    storage.mounts.push({ path: '/' + id, instanceId: id, root: '/', capabilities: {} });
    storage.prefixes.push({ ...storage.prefixes[0], identityRoot: folder, accessRoot: '/' + id });
  }
  storage.instances.push({ id: 'media-alist', type: 'alist', config: { baseUrl: origin } });
  storage.mounts.push({ path: '/media-alist', instanceId: 'media-alist', root: '/', capabilities: {},
    streamDelivery: [{ pathPrefix: '/', mode: 'redirect-proxy' }] });
  storage.prefixes.push({ identityRoot: delegatedLibrary, accessRoot: '/media-alist',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
    returnAccess: 'The configured test library serves its Matroska file through AList.' });
  // Targeted library refreshes search for .ignore above the media root. Give
  // that reader its own empty ancestry without exposing the runner's drive.
  const ancestors = join(root, 'ignore-ancestors');
  await mkdir(ancestors);
  storage.instances.push({ id: 'ignore-ancestors', type: 'local', config: { root: ancestors, writable: false } });
  storage.mounts.push({ path: '/ignore-ancestors', instanceId: 'ignore-ancestors', root: '/', capabilities: {} });
  storage.ignorePrefixes = [{ identityRoot: parse(root).root, accessRoot: '/ignore-ancestors',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
    returnAccess: 'The isolated fixture has no inherited ignore files.' }];
  await writeFile(storageConfiguration, JSON.stringify(storage));
  database = await createPostgresTestDatabase(null, 'client_library');
  const guide = guideAccount();
  const tuners = await tunerDiscovery(t);
  runtime = await createTestRuntime({ database, importedMarkerReader: true, serverId: randomUUID().replaceAll('-', ''),
    pluginOptions: { options: { 'schedules-direct': { fetch: guide.service }, hdhomerun: tuners.options } },
    programDataPath: join(root, 'program'), configurationDirectoryPath: join(root, 'config'), storageConfiguration,
    onError: error => {
      t.diagnostic(String(error));
      // FFmpeg output can contain authenticated URLs. Report known causes only.
      if (typeof error?.details?.diagnostic !== 'string') return;
      const causes = ['aac_adtstoasc', 'Malformed AAC bitstream', 'Non-monotonic DTS', 'non monotonically increasing dts',
        'Could not write header', 'Invalid data found', 'Broken pipe', 'Error muxing', 'No space left on device',
        'Invalid argument', 'Error opening output', 'Permission denied', 'Connection refused'];
      t.diagnostic(JSON.stringify({ exit: Number(error.details.exitCode),
        causes: causes.filter(cause => error.details.diagnostic.toLowerCase().includes(cause.toLowerCase())) }));
    },
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true, MinResumePct: 1, MaxResumePct: 95, MinResumeDurationSeconds: 1 },
  });
  const address = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http').port;
  const admin = (await runtime.apiKeys.create('Fixture provisioning')).AccessToken;
  const adminContext = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'admin-backup') };
  const adminSession = await connectSource({ address, loginMethod: 'api-key', apiKey: admin }, adminContext);
  assert.equal(adminSession.accountKind, 'admin-api-key');
  assert.equal(adminSession.playable, false);
  assert.equal(adminSession.realtime, undefined);
  assert.equal(adminSession.sampleTransfer, undefined);
  async function registerProxies() {
    proxy = await listen(t, createNodeProxyServer({ env: {
      PROXY_SIGNING_SECRET: secret, PROXY_SEALING_SECRET: sealing, ALLOW_PRIVATE_UPSTREAM: true,
    } }));
    edge = await listen(t, createNodeProxyServer({ env: {
      PROXY_SIGNING_SECRET: edgeSigning, PROXY_SEALING_SECRET: edgeSealing, ALLOW_PRIVATE_UPSTREAM: true,
    } }));
    await provisionProxies(adminSession, [
      { name: 'PRIMARY', url: proxy, signingSecret: secret, sealingSecret: sealing },
      { name: 'EDGE', url: edge + '/edge/', signingSecret: edgeSigning, sealingSecret: edgeSealing },
      { name: 'MISMATCH', url: edge, signingSecret: edgeSigning, sealingSecret: sealing },
    ]);
  }
  async function verifyFilteredMovie(negotiated, expectedOrigin, mode, signal) {
    let firstWindow;
    const sparseReads = [], windowsRead = [];
    const windows = await openMatroskaWindows({ rangeHeaders: negotiated.rangeHeaders, descriptor: negotiated.matroskaWindows, audioIndices: negotiated.audioIndices,
      selectedAudioIndex: negotiated.audioIndex, signal,
      async fetcher(input, init) {
        const response = await fetch(input, init);
        const extent = new URL(input).searchParams.get('mkvWindow');
        if (extent) windowsRead.push(extent);
        if (new URL(input).searchParams.get('mkvLayout') === 'sparse') {
          assert.equal(new URL(response.url).origin, expectedOrigin);
          assert.equal(response.redirected, mode === 'redirect-proxy');
          firstWindow ??= { endpoint: new URL(input), extent, tracks: response.headers.get('X-Stream-Keep-Tracks') };
          assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
          assert.equal(response.headers.get('X-Stream-Source-Last-Modified'), modified);
          sparseReads.push(response.headers.get('X-Stream-Window-Range'));
        }
        return response;
      } });
    assert.ok(windows, 'The client must read the real Matroska Cues');
    const io = windows.createLoader(class {});
    try {
      assert.equal(await io.open(), 0);
      assert.equal(await io.size(), BigInt(remoteBytes.length));
      const buffer = Buffer.alloc(32768);
      const reconstructed = Buffer.alloc(remoteBytes.length);
      const readsBeforeWindows = upstreamReads.length;
      let total = 0;
      while (total < remoteBytes.length) {
        const n = await io.read(buffer);
        assert.ok(n > 0);
        buffer.copy(reconstructed, total, 0, n);
        total += n;
      }
      assert.equal(total, remoteBytes.length);
      assert.ok(upstreamReads.length > readsBeforeWindows);
      assert.equal(windows.stats().deliveryMode, mode);
      assert.equal(windows.stats().strippedTracks, 1);
      assert.ok(windows.stats().strippedBytes > 0);
      assert.equal(windows.stats().fallbackReason, undefined);
      assert.ok(sparseReads.length > 0);
      const subtitlePosition = remoteBytes.indexOf('Library dialogue');
      assert.ok(subtitlePosition > 0);
      assert.equal(reconstructed.indexOf('Library dialogue'), subtitlePosition);
      assert.ok(sparseReads.some(range => {
        const [, start, end] = /^bytes (\d+)-(\d+)\//.exec(range);
        return Number(start) <= subtitlePosition && Number(end) >= subtitlePosition;
      }));
      const recoveredFile = join(root, 'filtered-' + mode + '.mkv');
      await writeFile(recoveredFile, reconstructed);
      await verifyClusterCoverage(delegatedFile, recoveredFile, windowsRead, negotiated.audioIndices.indexOf(negotiated.audioIndex));
      const captions = file => execFileSync('ffmpeg', ['-loglevel', 'error', '-i', file, '-map', '0:s:0', '-f', 'srt', '-'], { encoding: 'utf8' });
      assert.match(captions(recoveredFile), /Library dialogue/);
      assert.equal(captions(recoveredFile), captions(delegatedFile));
    } finally { await io.stop(); }
    assert.ok(firstWindow);
    return firstWindow;
  }
  async function readConfiguration(suffix = '', prefix = '') {
    const response = await fetch(address + prefix + '/System/Configuration' + suffix, {
      headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
    });
    assert.equal(response.status, 200);
    return response.json();
  }
  async function provision(path, body) {
    const response = await fetch(address + path, { method: 'POST', headers: {
      Authorization: 'MediaBrowser Token="' + admin + '"', 'Content-Type': 'application/json',
    }, body: JSON.stringify(body) });
    assert.ok(response.ok, path + ' returned HTTP ' + response.status);
    return response;
  }
  await provision(pluginActivationPath('tmdb', runtime.plugins.get('tmdb').version, false));
  await provision('/Library/VirtualFolders?name=Movies&collectionType=movies&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: media }], EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  await provision('/Library/VirtualFolders?name=Delegated&collectionType=movies&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: delegatedLibrary }], EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  await provision('/Library/VirtualFolders?name=Music&collectionType=music&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: music }], EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  await provision('/Library/VirtualFolders?name=Series&collectionType=tvshows&refreshLibrary=false', seriesOptions(series));
  await provision('/Library/VirtualFolders?name=Reading&collectionType=books&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: spoken }], EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  await provision('/Library/VirtualFolders?name=Pictures&collectionType=homevideos&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: photos }], EnablePhotos: true, EnableRealtimeMonitor: false, EnableInternetProviders: false },
  });
  const scan = waitForLibraryScan(runtime.tasks, { signal: AbortSignal.timeout(90000) });
  await provision('/Library/Refresh');
  const [{ Result }] = await scan;
  assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
  await runtime.metadata.drain();
  async function createViewer(username, audioLanguage, transport = fetch, connect = connectCatalog) {
    const password = randomUUID();
    const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
    await provision('/Users/' + user.Id + '/Configuration', { ...user.Configuration, AudioLanguagePreference: audioLanguage, PlayDefaultAudioTrack: false });
    return connect({ address, username, password, deviceId: randomUUID(), version: '1', transport });
  }
  const headset = observeHeadset();
  const observe = observeNextUp(t);
  const fonts = observeEditionFonts();
  const fontSettings = { media, root: media, read: () => readConfiguration('/encoding'),
    write: value => provision('/System/Configuration/encoding', value) };
  const policies = [];
  const catalog = await createViewer('Movie viewer', 'fra', async (input, init) => {
    const response = await fetch(input, init);
    if (new URL(input).pathname === '/Playback/MatroskaProxy') policies.push(await response.clone().json());
    await observe(new URL(input), response);
    if (response.ok && new URL(input).pathname.endsWith('/PlaybackInfo')) {
      const { MediaSources, PlaySessionId } = await response.clone().json();
      fonts.observe(init, { MediaSources, PlaySessionId });
      headset.observe(init, MediaSources);
    }
    return response;
  }, options => connectCatalog({ ...options, supportsMatroskaWindows: true }));
  try {
    await headset.verify(t, catalog, panoramas, async name =>
      (await catalog.browse(name, 0)).entries[0], new URL(address).origin);
    for (const [i, { title, suffix, extension }] of stereo.entries()) {
      await t.test(`the headset receives every MVC byte from the scanned ${suffix} edition`, async () => {
        const [item] = (await catalog.browse(title, 0)).entries;
        assert.equal(item?.title, title);
        const detail = await catalog.details(item.id);
        const expected = { packing: 'multiview', fileName: title + ' (2026).MVC.' + suffix };
        assert.deepEqual(detail.spatialVideo, expected);
        const stream = await catalog.prepare(item.id, 0, [], true, headsetProfile);
        try {
          assert.equal(stream.playMethod, 'DirectPlay');
          assert.equal(stream.extension, extension);
          assert.deepEqual(stream.spatialVideo, expected);
          await verifyOriginalRanges(stream.url, stereoPaths[i]);
        } finally { await catalog.update(stream.id, 'stop', 0, true); }
      });
    }
    await t.test('audiobook chapters and user progress survive a real M4B playback session', async child => {
      const observer = await createViewer('Book observer', 'eng');
      try { await verifySpoken(child, { catalog, observer, file: spokenFile, origin: new URL(address).origin, kind: 'mediamanager' }); }
      finally { await observer.signOut(); }
    });
    await t.test('an indexed FLAC can switch to a real timed MP3 stream and return to the same edition', child =>
      verifyMusicQuality(child, { catalog, file: songFile, origin: new URL(address).origin, kind: 'mediamanager' }));
    await t.test('a personal account can cast music between two independent sessions', child =>
      createViewer('Audio controller', 'eng', fetch, async ({ username, password, deviceId }) => {
        const controller = await connectSource({ address, username, password }, { deviceId, appVersion: '1', locale: 'en-US',
          storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'audio-controller') });
        try {
          await verifyAudioReceiver(child, { root: new URL(address), kind: 'mediamanager', plugin: { connectSource },
            username, password, controller, file: songFile });
        } finally { await controller.signOut(); }
      }));
    await t.test('watched state advances the viewer to the next scanned episode', child =>
      verifySeries(child, { catalog, source: catalog.presentation, setPlayed: catalog.presentation.setPlayed,
        inspect: async path => (await fetch(address + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } })).json() }));
    await t.test('the photo album serves decoded stills across pages without its video', child =>
      verifyPhotos(child, { catalog, origin: new URL(address).origin, kind: 'mediamanager',
        async query(path) {
          const response = await fetch(address + '/' + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
          assert.equal(response.status, 200);
          return response.json();
        },
      }));
    await t.test('an ordinary viewer reads two independent DVD subtitle tracks alongside external audio', async child => {
      const [movie] = (await catalog.browse(sidecarTitle, 0)).entries;
      await verifyLibraryVobSub(child, catalog, movie.id, playbackTypes, dvdPackets);
    });
    await t.test('ordinary user opens three indexed physical soundtracks and reports the second MKA stream', async () => {
      const [movie] = (await catalog.browse(sidecarTitle, 0)).entries;
      const options = { supportsExternalAudio: true };
      const direct = await catalog.prepare(movie.id, 0, playbackTypes, true, options);
      assert.equal(direct.playMethod, 'DirectPlay');
      assert.deepEqual(direct.externalAudio?.map(file => file.format).sort(), ['dts', 'flac', 'mka']);
      for (const file of direct.externalAudio) {
        const url = file.url;
        const response = await fetch(url, { headers: { Range: 'bytes=8-47' }, redirect: 'error' });
        assert.equal(response.status, 206);
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), (await readFile(sidecars[file.format])).subarray(8, 48));
        const anonymous = new URL(url);
        anonymous.search = '';
        assert.ok([401, 403].includes((await fetch(anonymous)).status));
      }
      const mka = direct.externalAudio.find(file => file.format === 'mka');
      assert.equal(mka.tracks.length, 2);
      const index = mka.tracks[1].index;
      await catalog.update(direct.id, 'stop', 0, true);
      const selected = await catalog.prepare(movie.id, 3, playbackTypes, true, { ...options, audioStreamIndex: index });
      assert.equal(selected.playMethod, 'DirectPlay');
      assert.equal(selected.audioIndex, index);
      await catalog.update(selected.id, 'start', 3, false, { audio: index });
      const sessions = await (await fetch(address + '/Sessions', { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } })).json();
      assert.equal(sessions.find(s => s.NowPlayingItem?.Id === movie.id)?.PlayState.AudioStreamIndex, index);
      await catalog.update(selected.id, 'stop', 0, true, { audio: index });
    });
    const scopedStorage = createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'paired-viewer');
    const pairing = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US', storage: scopedStorage };
    const challenge = await beginDeviceSignIn({ address }, pairing);
    const pairingSignal = AbortSignal.timeout(15000);
    assert.match(challenge.code, /^\d{6}$/);
    assert.equal(await challenge.poll(pairingSignal), undefined);
    assert.equal(await scopedStorage.get('session'), null);
    await catalog.approveDeviceSignIn(challenge.code);
    const paired = await challenge.poll(pairingSignal);
    assert.equal(paired.userId, catalog.userId);
    try {
      const restored = await restoreSource(pairing);
      assert.equal(restored.userId, catalog.userId);
      assert.equal((await restored.browseMovies(title, 0)).entries[0].title, title);
      await t.test('reopen Next Up and missing episode preferences on a paired device', () =>
        verifyEpisodePreferences(restored, () => restoreSource(pairing)));
      await t.test('measure an authenticated transfer after restoring the paired viewer', async () => {
        assert.equal(restored.accountKind, 'user');
        assert.equal((await restored.sampleTransfer(131072, AbortSignal.timeout(15000))).bytes, 131072);
      });
    } finally { await paired.signOut(); }

    const [mkv] = (await catalog.browse(mkvTitle, 0)).entries;
    assert.equal(mkv.title, mkvTitle);
    // Exercise the real plugin contracts against a single scan. A server may offer
    // both a progressive copy and an HLS fallback in the same PlaybackInfo.
    for (const [name, connect] of [['MediaManager', connectCatalog], ['Jellyfin', connectJellyfin], ['Emby', connectEmby]]) {
      await t.test(name + ' plays the requested HLS track when the viewer has not chosen an edition', async child => {
        const offers = [];
        const viewer = await createViewer(name + ' audio override', 'eng', async (input, init) => {
          const response = await fetch(input, init);
          const url = new URL(input);
          if (url.pathname.endsWith('/PlaybackInfo') && init?.method === 'POST' && response.ok) {
            const body = JSON.parse(init.body);
            const { PlaySessionId, MediaSources } = await response.clone().json();
            const [selected] = MediaSources;
            offers.push({
              id: PlaySessionId,
              edition: body.MediaSourceId ?? url.searchParams.get('MediaSourceId'),
              requested: Number(body.AudioStreamIndex ?? url.searchParams.get('AudioStreamIndex')),
              selected: selected.DefaultAudioStreamIndex,
            });
          }
          return response;
        }, connect);
        try {
          // The account prefers English (480 Hz), while playback requests French
          // (960 Hz). No edition, previous session or saved track is supplied.
          const stream = await viewer.prepare(mkv.id, 0, playbackTypes, false, { audioStreamIndex: 2 });
          assert.equal(stream.mediaSourceId, mkv.id);
          assert.deepEqual(offers.map(({ edition, requested, selected }) => [edition, requested, selected]),
            name === 'MediaManager' ? [[null, 2, 1], [mkv.id, 2, 2]]
              : name === 'Jellyfin' ? [[mkv.id, 2, 2]] : [[null, 2, 2]]);
          assert.equal(new Set(offers.map(row => row.id)).size, offers.length);
          assert.equal(stream.id, offers.at(-1).id);
          assert.equal(new URL(stream.url).searchParams.get('AudioStreamIndex'), '2');
          await verifyOnDemandPlayback(child, { address, catalog: viewer, stream, admin, itemId: mkv.id });
        } finally { await viewer.signOut(); }
      });
      await t.test(name + ' plays and resumes the correct file of a scanned two-part movie', async child => {
        const viewer = await createViewer(name + ' parts', 'eng', fetch, connect);
        try { await verifyMovieParts(child, viewer, parts, playbackTypes, new URL(address).origin); }
        finally { await viewer.signOut(); }
      });
      await t.test(name + ' retains a pinned MKV and second audio through playback recovery', async () => {
        const viewer = await createViewer(name + ' recovery', 'fra', fetch, connect);
        const emby = name === 'Emby';
        const recovery = new PlaybackRecovery();
        const sessions = new Set();
        const options = { audioStreamIndex: 2, subtitleStreamIndex: -1, mediaSourceId: mkv.id };
        const steps = emby ? ['refresh', 'remux', 'video', 'full'] : ['refresh', 'remux', 'transcode'];
        try {
          let stream = await viewer.prepare(mkv.id, 0, playbackTypes, true, options);
          assert.equal(stream.playMethod, 'DirectPlay');
          assert.equal(stream.subtitleIndex, -1);
          sessions.add(stream.id);
          for (const step of steps) {
            assert.equal(recovery.next(stream, 'media-open', true)?.kind, 'source', step);
            await viewer.update(stream.id, 'stop', 18.5, true);
            stream = await recovery.prepare(stream, recoveryId => {
              assert.equal(recoveryId ?? 'refresh', step);
              return viewer.prepare(mkv.id, 18.5, playbackTypes, true, { ...options, recoveryId });
            }, () => false);
            assert.ok(!sessions.has(stream.id));
            sessions.add(stream.id);
            assert.equal(stream.mediaSourceId, mkv.id);
            assert.equal(stream.audioIndex, 2);
            const url = new URL(stream.url);
            assert.equal(url.origin, address);
            assert.ok(url.searchParams.has(emby ? 'api_key' : 'ApiKey'));
            if (step === 'refresh') {
              assert.equal(stream.playMethod, 'DirectPlay');
              const range = await fetch(url, { headers: { Range: 'bytes=64-127' } });
              assert.equal(range.status, 206);
              assert.deepEqual(Buffer.from(await range.arrayBuffer()), (await readFile(mkvFile)).subarray(64, 128));
            } else if (step === 'remux' && !emby) {
              assert.equal(stream.playMethod, 'DirectStream');
              assert.ok(url.pathname.endsWith('/stream.mkv'));
              assert.equal(url.searchParams.has('Static'), false);
              assert.equal(url.searchParams.get('AudioStreamIndex'), '2');
              const copy = await fetch(url);
              assert.equal(copy.status, 200);
              // ffmpeg finishes sampling before the end of the MKV. Pass it a file
              // so a successful early exit cannot leave pending writes on stdin.
              const copiedFile = join(root, name + '-remux.mkv');
              await writeFile(copiedFile, new Uint8Array(await copy.arrayBuffer()));
              const audio = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a', '-show_entries',
                'stream=index', '-of', 'json', copiedFile], { encoding: 'utf8' })).streams;
              assert.equal(audio.length, 1);
              assert.deepEqual(stream.audioIndices, [2]);
              assert.deepEqual(stream.audioTracks.map(track => track.index), [1, 2]);
              // Select an exact second after resampling. Timestamp-based cuts on
              // Matroska can round the duration and include AAC encoder priming.
              const pcm = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', copiedFile, '-map', '0:a:0',
                '-ac', '1', '-af', 'aresample=48000,atrim=start_sample=48000:end_sample=96000', '-f', 's16le', 'pipe:1']);
              assert.equal(pcm.length, 48000 * 2);
              let crossings = 0;
              for (let i = 2; i < pcm.length; i += 2) if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) crossings++;
              assert.ok(Math.abs(crossings - 960) < 60, 'Expected 960 Hz from the second audio track, got ' + crossings);
            } else {
              assert.equal(stream.isHls, true);
              assert.equal(url.searchParams.get('AudioStreamIndex'), '2');
              if (emby) {
                assert.equal(url.searchParams.get('allowVideoStreamCopy'), step === 'remux' ? null : 'false');
                assert.equal(url.searchParams.get('allowAudioStreamCopy'), step === 'full' ? 'false' : null);
              }
              const master = await fetch(url);
              assert.equal(master.status, 200);
              assert.match(await master.text(), /^#EXTM3U/);
            }
          }
          assert.equal(recovery.next(stream, 'media-open', true), undefined);
          await viewer.update(stream.id, 'stop', 18.5, true);
          const direct = await viewer.prepare(mkv.id, 0, playbackTypes, true, { mediaSourceId: mkv.id });
          assert.equal(direct.playMethod, 'DirectPlay');
          await viewer.update(direct.id, 'start', 0, false, { audio: 2, subtitle: -1 });
          await viewer.update(direct.id, 'progress', 12.5, true, { audio: 1, subtitle: 3 });
          await viewer.update(direct.id, 'stop', 12.5, true, { audio: 1, subtitle: 3 });
          const resumed = await viewer.prepare(mkv.id, 12.5, playbackTypes, true, { mediaSourceId: mkv.id });
          assert.equal(resumed.audioIndex, 1, name + ' remembered audio');
          assert.equal(resumed.subtitleIndex, 3, name + ' remembered subtitle');
          await viewer.update(resumed.id, 'start', 12.5, false, { audio: 1, subtitle: 3 });
          await viewer.update(resumed.id, 'progress', 14, false, { audio: 1, subtitle: -1 });
          await viewer.update(resumed.id, 'stop', 14, true, { audio: 1, subtitle: -1 });
          const disabled = await viewer.prepare(mkv.id, 14, playbackTypes, true, { mediaSourceId: mkv.id });
          assert.equal(disabled.subtitleIndex, -1, name + ' remembered off');
          await viewer.update(disabled.id, 'stop', 14, true);
        } finally { await viewer.signOut(); }
      });
    }
    await t.test('HLS preserves the selected audio and job diagnostics through start, progress and stop', async child => {
      const stream = await catalog.prepare(mkv.id, 0, playbackTypes, false);
      await verifyOnDemandPlayback(child, { address, catalog, stream, admin, itemId: mkv.id });
    });
    const original = await catalog.prepare(mkv.id, 0, playbackTypes, true);
    assert.equal(original.extension, 'mkv');
    assert.equal(original.contentType, undefined);
    assert.equal(original.hasAudio, true);
    assert.deepEqual(original.audioIndices, [1, 2]);
    assert.deepEqual(original.subtitleIndices, [3]);
    assert.equal(original.audioIndex, 2);
    const ranged = await fetch(original.url, { headers: { Range: 'bytes=64-127' } });
    assert.equal(ranged.status, 206);
    assert.deepEqual(Buffer.from(await ranged.arrayBuffer()), (await readFile(mkvFile)).subarray(64, 128));
    await catalog.update(original.id, 'start', 0, false, { audio: original.audioIndex, subtitle: -1 });
    await catalog.update(original.id, 'progress', 12.5, true, { audio: 1, subtitle: 3 });
    const sessions = await fetch(address + '/Sessions', { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
    assert.equal(sessions.status, 200);
    const playing = (await sessions.json()).find(session => session.NowPlayingItem?.Id === mkv.id);
    assert.equal(playing.PlayState.AudioStreamIndex, 1);
    assert.equal(playing.PlayState.SubtitleStreamIndex, 3);
    await catalog.update(original.id, 'stop', 0, true);
    const { entries } = await catalog.browse(title, 0);
    assert.deepEqual(entries.map(item => item.title), [title]);
    const movieId = entries[0].id;
    await database.insert('MediaSegments', { Id: randomUUID(), ItemId: nativeGuid(movieId), Type: 5, StartTicks: 10_000_000n,
      EndTicks: 70_000_000n, SegmentProviderId: mediaSegmentProviderId(embyMarkerProviderName) });
    await database.insert('TrickplayInfos', { ItemId: nativeGuid(movieId), Width: 160, Height: 90, Bandwidth: 3000,
      Interval: 5000, ThumbnailCount: 4, TileWidth: 2, TileHeight: 2 });
    const grid = join(runtime.applicationPaths.dataPath, 'trickplay', movieId.slice(0, 2), nativeGuid(movieId).toLowerCase(), '160 - 2x2');
    await mkdir(grid, { recursive: true });
    const tileFile = join(grid, '0.jpg');
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i',
      'color=c=red:size=320x180,drawbox=x=0:y=90:w=160:h=90:color=blue:t=fill',
      '-frames:v', '1', '-threads', '1', tileFile]);
    const movie = await catalog.details(entries[0].id);
    assert.deepEqual(movie.segments, [{ kind: 'intro', start: 1, end: 7 }]);
    const preview = timelineFrame(movie.timelinePreview, 12);
    assert.equal(preview.row, 1);
    assert.equal(preview.column, 0);
    const previewResponse = await fetch(preview.url);
    assert.equal(previewResponse.status, 200);
    assert.match(previewResponse.headers.get('Content-Type'), /^image\/jpeg/i);
    assert.deepEqual(Buffer.from(await previewResponse.arrayBuffer()), await readFile(tileFile));
    await t.test('the Emby source selects a single signed frame from the same timeline sheet', async () => {
      const viewer = await createViewer('Preview viewer', 'eng', fetch, connectEmby);
      let background;
      try {
        const detail = await viewer.details(movie.id);
        const set = detail.timelinePreview;
        assert.equal(set?.kind, 'images');
        assert.equal(set.aspectRatio, 16 / 9);
        assert.deepEqual(set.frames.map(frame => frame.time), [0, 5, 10, 15]);
        const frame = timelineFrame(set, 12);
        assert.deepEqual([frame.columns, frame.rows], [1, 1]);
        const url = new URL(frame.url);
        assert.equal(url.origin, address);
        assert.ok(url.searchParams.get('ApiKey'));
        assert.equal(url.searchParams.get('PositionTicks'), '100000000');
        const response = await fetch(url);
        assert.equal(response.status, 200);
        const jpeg = Buffer.from(await response.arrayBuffer());
        const rgb = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1',
          '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: jpeg });
        assert.equal(rgb.length, 160 * 90 * 3);
        const center = (45 * 160 + 80) * 3;
        assert.ok(rgb[center] < 20 && rgb[center + 1] < 20 && rgb[center + 2] > 230);
        url.searchParams.delete('ApiKey');
        background = url.href;
        const css = await fetch(background);
        assert.equal(css.status, 200);
        assert.deepEqual(Buffer.from(await css.arrayBuffer()), jpeg);
        url.searchParams.set('PositionTicks', '0');
        assert.equal((await fetch(url)).status, 404);
      } finally { await viewer.signOut(); }
      assert.equal((await fetch(background)).status, 404);
    });
    assert.equal(movie.position, 0);
    assert.equal(movie.duration, 60);
    assert.deepEqual(movie.chapters, [{ start: 0, title: 'Opening' }, { start: 30, title: 'Finale' }]);
    assert.deepEqual((await catalog.browse('', 0, true)).entries, []);
    const stream = await catalog.prepare(movie.id, 0, playbackTypes);
    await t.test('subtitle fonts use the authorized directory and the active viewer session', child =>
      verifyFallbackFonts(child, { source: catalog, stream, ...fontSettings }));
    const response = await fetch(stream.url, { headers: { Range: 'bytes=8-47' } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), (await readFile(filename)).subarray(8, 48));
    await catalog.update(stream.id, 'start', 0, false);
    await catalog.update(stream.id, 'progress', 12.5, true);
    await catalog.update(stream.id, 'stop', 21.75, true);
    assert.deepEqual(await catalog.subtitleFonts(stream.id), []);
    const saved = await catalog.details(movie.id);
    assert.equal(saved.position, 21.75);
    const continuing = await catalog.browse('', 0, true);
    assert.deepEqual(continuing.entries.map(item => [item.id, item.position]), [[movie.id, saved.position]]);
    await t.test('the signed-in library filters scanned film metadata and stream languages', scenario =>
      verifyLibraryFilters(scenario, catalog.presentation, mkvTitle, { sidecarTitle, studioTitle: title }));
    for (const [name, connect] of [['Jellyfin', connectJellyfin], ['Emby', connectEmby]]) {
      await t.test(name + ' filters the same scanned films through its own catalog contract', async scenario => {
        const viewer = await createViewer(name + ' movie filters', 'eng', fetch, connect);
        try {
          await verifyLibraryFilters(scenario, viewer.presentation, mkvTitle, {
            emby: name === 'Emby', studioTitle: title, monoTitle: sidecarTitle,
          });
        } finally { await viewer.signOut(); }
      });
    }
    await t.test('movie recommendations use the viewer history and scanned director credits', async scenario => {
      const viewer = await createViewer('Recommendation viewer', 'eng');
      try { await verifyMovieRecommendations(scenario, viewer.presentation, mkvTitle, title); }
      finally { await viewer.signOut(); }
    });
    await t.test('home exclusions respect the scanned library without hiding an explicitly opened movie', async () => {
      const home = catalog.presentation;
      const initial = await home.presentation({ television: false });
      const movies = initial.library.views.find(view => view.name === 'Movies');
      const delegated = initial.library.views.find(view => view.name === 'Delegated');
      assert.ok(movies && delegated);
      const resume = async model => {
        const row = model.home.sections.find(section => section.kind === 'resume-video');
        assert.ok(row);
        const page = await home.fetchPage(model.revision, row.id, 0);
        return page.entries.map(entry => [entry.id, entry.position]);
      };
      const visible = await home.updatePresentation(initial.revision, { excludedViews: [delegated.id] });
      assert.deepEqual(await resume(visible), [[movie.id, saved.position]]);
      const filtered = await home.updatePresentation(visible.revision, { excludedViews: [movies.id] });
      assert.deepEqual(await resume(filtered), []);
      assert.equal(filtered.home.sections.some(row => row.kind === 'latest' && row.libraryId === movies.id), false);
      const selected = await home.libraryPage(filtered.revision, { viewId: movies.id, tab: 'movies', offset: 0, limit: 48 });
      assert.ok(selected.entries.some(entry => entry.id === movie.id));
      const reset = await home.updatePresentation(filtered.revision, { excludedViews: [] });
      assert.deepEqual(await resume(reset), [[movie.id, saved.position]]);
      await verifyMovieResume(home, movie.id, saved.position);
    });
    await t.test('disable and restore the account home layout on desktop and TV', () => verifyFixedLayout(catalog.presentation, 10));
    await t.test('combine and split two scanned movie libraries without losing access to either one', async () => {
      const home = catalog.presentation, initial = await home.presentation({ television: false });
      const original = await home.homeEditor(initial.revision);
      const ids = ['Delegated', 'Movies'].map(name => original.groupingOptions.find(group => group.name === name).id);
      assert.equal(new Set(ids).size, 2);
      assert.ok(original.groupingOptions.every(option => !option.grouped));
      const combined = await home.updatePresentation(initial.revision, { groupedViews: ids });
      assert.ok(!combined.library.views.some(view => ids.includes(view.id)));
      const merged = combined.library.views.find(view => view.kind === 'movies' && !initial.library.views.some(v => v.id === view.id));
      assert.ok(merged);
      const page = await home.libraryPage(combined.revision, { viewId: merged.id, tab: 'movies', offset: 0, limit: 48 });
      assert.ok(page.entries.some(row => row.id === movie.id));
      assert.ok(page.entries.some(row => row.title === delegatedTitle));
      const active = await home.homeEditor(combined.revision);
      assert.deepEqual(active.groupingOptions.filter(option => option.grouped).map(option => option.id).sort(), [...ids].sort());
      const separate = await home.updatePresentation(combined.revision, { groupedViews: [] });
      assert.ok(!separate.library.views.some(view => view.id === merged.id));
      assert.ok(ids.every(id => separate.library.views.some(view => view.id === id)));
      assert.ok((await home.homeEditor(separate.revision)).groupingOptions.every(option => !option.grouped));
    });
    const resumed = await catalog.prepare(movie.id, saved.position, playbackTypes);
    assert.notEqual(resumed.id, stream.id);
    await catalog.update(resumed.id, 'start', saved.position, false);
    await catalog.update(resumed.id, 'stop', 24, true);
    const [remote] = (await catalog.browse(delegatedTitle, 0)).entries;
    assert.equal(remote?.title, delegatedTitle);
    const prepareWindows = () => catalog.prepare(remote.id, 0, playbackTypes, true, { supportsMatroskaWindows: true });
    const other = await createViewer('Second viewer', 'eng');
    try {
      assert.equal((await other.prepare(mkv.id, 0, playbackTypes, true)).audioIndex, 1);
      assert.equal((await other.details(movie.id)).position, 0);
      assert.deepEqual((await other.browse('', 0, true)).entries, []);
      const separate = await other.prepare(movie.id, 0, playbackTypes);
      await other.update(separate.id, 'start', 0, false);
      await other.update(separate.id, 'stop', 15, true);
      assert.equal((await other.details(movie.id)).position, 15);
      await t.test('only an opted-in account receives MKV changes and reloads the authorized selection', async child => {
        assert.equal(new URL(catalog.realtime.url).searchParams.get('matroskaWindows'), '1');
        assert.equal(new URL(other.realtime.url).searchParams.has('matroskaWindows'), false);
        assert.equal(other.refreshPlaybackSettings, undefined);
        const frames = [], refreshes = [];
        const sockets = createRealtimeSockets(notice => {
          if (notice.type === 'playback-settings' && notice.slotId === 'eligible') {
            refreshes.push(catalog.refreshPlaybackSettings());
          }
        }, undefined, undefined, url => {
          const socket = new WebSocket(url);
          socket.addEventListener('message', ({ data }) => {
            const frame = JSON.parse(data);
            if (frame.MessageType === 'MatroskaProxyChanged')
              frames.push({ eligible: url === catalog.realtime.url, data: frame.Data });
          });
          return socket;
        });
        child.after(() => sockets.close());
        const expected = [];
        async function delivered(data) {
          expected.push({ eligible: true, data });
          const until = Date.now() + 12000;
          while (Date.now() < until && (refreshes.length < expected.length || !sockets.isConnected('legacy'))) await delay(25);
          assert.ok(sockets.isConnected('eligible') && sockets.isConnected('legacy'));
          assert.deepEqual(frames, expected);
          assert.equal(refreshes.length, expected.length);
          await refreshes.at(-1);
          assert.deepEqual(policies.at(-1), data);
        }
        sockets.replace([{ ...catalog.realtime, slotId: 'eligible' }, { ...other.realtime, slotId: 'legacy' }]);
        await delivered({ Mode: 'Disabled' });
        const initial = await adminSession.loadAdminState();
        assert.equal(initial.values.matroskaProxy, 'disabled');
        const disabled = await prepareWindows();
        assert.equal(disabled.matroskaWindows, undefined);
        await catalog.update(disabled.id, 'stop', 0, true);

        // No proxy service or credentials exist yet. Exercise the complete
        // in-process reader before starting either of the independent services.
        const builtIn = await adminSession.saveAdminState({ matroskaProxy: 'built-in' }, initial.baselineSnapshot);
        assert.equal(builtIn.values.matroskaProxy, 'built-in');
        await delivered({ Mode: 'BuiltIn' });
        const local = await prepareWindows();
        assert.equal(local.matroskaWindows?.windowRedirect, null);
        assert.equal(local.streamStripStats.deliveryMode, 'server');
        const window = await verifyFilteredMovie(local, address, 'server', child.signal);
        const off = await adminSession.saveAdminState({ matroskaProxy: 'disabled' }, builtIn.baselineSnapshot);
        assert.equal(off.values.matroskaProxy, 'disabled');
        await delivered({ Mode: 'Disabled' });
        for (const method of ['GET', 'HEAD']) {
          const retired = await fetch(window.endpoint, { method, redirect: 'manual' });
          assert.equal(retired.status, 409);
          await retired.body?.cancel();
        }
        const original = await fetch(local.url, { headers: { Range: 'bytes=8-47' } });
        assert.equal(original.status, 206);
        assert.deepEqual(Buffer.from(await original.arrayBuffer()), remoteBytes.subarray(8, 48));
        await catalog.update(local.id, 'stop', 0, true);

        await registerProxies();
        const registered = await adminSession.loadAdminState();
        assert.equal(registered.values.streamProxy, 'PRIMARY');
        assert.equal(registered.values.matroskaProxy, 'disabled');
        const ordinary = await prepareWindows();
        assert.equal(ordinary.streamStripStats.deliveryMode, 'redirect-proxy');
        assert.equal(ordinary.matroskaWindows, undefined);
        await catalog.update(ordinary.id, 'stop', 0, true);
        // The same mount is allowed to redirect ordinary playback. Every
        // original range for the built-in decoder must still use server VFS.
        const pinned = await adminSession.saveAdminState({ matroskaProxy: 'built-in' }, registered.baselineSnapshot);
        await delivered({ Mode: 'BuiltIn' });
        const pinnedMovie = await prepareWindows();
        assert.equal(pinned.values.streamProxy, 'PRIMARY');
        assert.equal(new URL(pinnedMovie.url).searchParams.get('streamDelivery'), 'server');
        assert.equal(pinnedMovie.matroskaWindows?.endpoint, pinnedMovie.url);
        assert.equal(pinnedMovie.matroskaWindows?.windowRedirect, null);
        assert.equal(pinnedMovie.fallbackUrl, undefined);
        const index = await fetch(pinnedMovie.url, { headers: { Range: 'bytes=0-63' }, redirect: 'error' });
        assert.equal(index.status, 206);
        assert.deepEqual(Buffer.from(await index.arrayBuffer()), remoteBytes.subarray(0, 64));
        const pinnedWindow = new URL(pinnedMovie.url);
        for (const key of ['mkvWindow', 'mkvTracks', 'mkvLayout']) pinnedWindow.searchParams.set(key, window.endpoint.searchParams.get(key));
        const filtered = await fetch(pinnedWindow, { redirect: 'error' });
        assert.equal(filtered.status, 200);
        assert.equal(filtered.headers.get('X-Stream-Strip-Mode'), 'server');
        assert.equal(filtered.headers.get('X-Stream-Keep-Tracks'), window.tracks);
        assert.ok((await filtered.arrayBuffer()).byteLength > 0);
        await catalog.update(pinnedMovie.id, 'stop', 0, true);
        const external = await adminSession.saveAdminState({ matroskaProxy: 'external:PRIMARY' }, pinned.baselineSnapshot);
        assert.equal(external.values.matroskaProxy, 'external:PRIMARY');
        assert.equal(external.values.streamProxy, 'PRIMARY');
        await delivered({ Mode: 'External', ProxyUrl: new URL(proxy).href });
        const reads = upstreamReads.length;
        assert.equal((await adminSession.performAdminAction('checkProxy.PRIMARY', {}, external.baselineSnapshot)).outcome, 'completed');
        assert.equal(upstreamReads.length, reads);
        for (const viewer of [other, catalog]) {
          // A title that cannot use the window reader keeps ordinary VFS delivery.
          const unsupported = await viewer.prepare(remote.id, 0, playbackTypes, true);
          assert.equal(unsupported.matroskaWindows, undefined);
          assert.equal(unsupported.streamStripStats.deliveryMode, 'redirect-proxy');
          await viewer.update(unsupported.id, 'stop', 0, true);
        }
        assert.deepEqual(frames, expected);
      });
    } finally { await other.signOut(); }
    assert.equal((await catalog.details(movie.id)).position, 24);
    const final = await catalog.prepare(movie.id, 24, playbackTypes);
    await catalog.update(final.id, 'start', 24, false);
    await catalog.update(final.id, 'stop', movie.duration, true);
    assert.equal((await catalog.details(movie.id)).position, 0);
    assert.deepEqual((await catalog.browse('', 0, true)).entries, []);
    await t.test('switch large Matroska track numbers through the server and proxy without moving cues', child =>
      verifyWideTracks(child, { load, listen, proxy: { url: proxy, signingSecret: secret, sealingSecret: sealing } }));
    const negotiated = await prepareWindows();
    assert.equal(negotiated.streamStripStats.deliveryMode, 'redirect-proxy');
    assert.equal(negotiated.matroskaWindows?.windowRedirect, proxy + '/stream');
    const raw = await fetch(negotiated.url, { headers: { Range: 'bytes=8-47' } });
    assert.equal(new URL(raw.url).origin, proxy);
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), remoteBytes.subarray(8, 48));
    async function readTicket(url, version) {
      const ticket = new URL(url).searchParams.get('ticket');
      assert.ok(ticket);
      const payload = await verifyProxyTicket(ticket, secret, undefined, sealing);
      assert.equal(JSON.parse(Buffer.from(ticket.split('.')[0], 'base64url').toString()).v, version);
      return payload;
    }
    async function rejectedSelection(endpoint, method, query, headers) {
      const request = new URL(endpoint);
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined) request.searchParams.delete(key);
        else request.searchParams.set(key, value);
      }
      const response = await fetch(request, { method, redirect: 'manual', headers });
      assert.equal(response.status, 400);
      await response.body?.cancel();
    }
    const rawTicket = await readTicket(raw.url, 1);
    assert.equal(rawTicket.mediaScope, 'raw');
    assert.equal(rawTicket.keepTracks, undefined);
    const beforeInvalid = upstreamReads.length;
    for (const method of ['GET', 'HEAD']) {
      await rejectedSelection(raw.url, method, { window: '8-47', keepTracks: '1,2', layout: 'sparse' });
      await rejectedSelection(raw.url, method, { keepTracks: '1,2' });
      await rejectedSelection(raw.url, method, { strip: '1' });
      await rejectedSelection(raw.url, method, {}, { 'X-Stream-Strip-Tracks': '1,2' });
    }
    for (const [endpoint, extent, tracks] of [[negotiated.url, 'mkvWindow', 'mkvTracks'], [raw.url, 'window', 'keepTracks']]) {
      const window = new URL(endpoint);
      window.searchParams.set(extent, '8-47');
      window.searchParams.set(tracks, '1,2');
      for (const method of ['GET', 'HEAD']) {
        const mixed = await fetch(window, { method, redirect: 'manual', headers: { Range: 'bytes=8-47' } });
        assert.equal(mixed.status, 400);
        await mixed.body?.cancel();
        for (const [key, value] of [[tracks, '3'], [extent, '8-48']]) {
          const duplicate = new URL(window);
          duplicate.searchParams.append(key, value);
          const result = await fetch(duplicate, { method, redirect: 'manual' });
          assert.equal(result.status, 400);
          await result.body?.cancel();
        }
      }
    }
    assert.equal(upstreamReads.length, beforeInvalid);
    const firstWindow = await verifyFilteredMovie(negotiated, proxy, 'redirect-proxy', t.signal);
    const [windowStart, windowEnd] = firstWindow.extent.split('-').map(Number);
    async function windowGrant(method) {
      // Always ask the server for a fresh short-lived grant. A VFS route
      // change must not change the administrator's filtering destination.
      const response = await fetch(firstWindow.endpoint, { method, redirect: 'manual' });
      assert.equal(response.status, 302);
      const issued = new URL(response.headers.get('Location'));
      await response.body?.cancel();
      assert.equal(issued.origin + issued.pathname, negotiated.matroskaWindows.windowRedirect);
      assert.equal(issued.searchParams.get('window'), firstWindow.extent);
      assert.equal(issued.searchParams.get('layout'), 'sparse');
      assert.equal(issued.searchParams.has('keepTracks'), false);
      const ticket = await readTicket(issued, 2);
      assert.equal(ticket.keepTracks.join(','), firstWindow.tracks);
      const scope = ticket.mediaScope;
      assert.deepEqual([scope.start, scope.end, scope.method, scope.layout], [windowStart, windowEnd, method, 'sparse']);
      return issued;
    }
    for (const method of ['GET', 'HEAD']) {
      const issued = await windowGrant(method);
      const filtered = await fetch(issued, { method });
      assert.equal(filtered.status, 200);
      assert.equal(filtered.headers.get('X-Stream-Keep-Tracks'), firstWindow.tracks);
      assert.equal((await filtered.arrayBuffer()).byteLength === 0, method === 'HEAD');
      const reads = upstreamReads.length;
      await rejectedSelection(issued, method === 'GET' ? 'HEAD' : 'GET', {});
      await rejectedSelection(issued, method, { window: windowStart + '-' + (windowEnd - 1) });
      await rejectedSelection(issued, method, { layout: undefined });
      await rejectedSelection(issued, method, { keepTracks: '1,2' });
      await rejectedSelection(issued, method, { strip: '0' });
      await rejectedSelection(issued, method, {}, { 'X-Stream-Strip-Tracks': '1,2' });
      await rejectedSelection(issued, method, {}, { Range: 'bytes=' + firstWindow.extent });
      assert.equal(upstreamReads.length, reads);
    }
    const tunneled = new URL(firstWindow.endpoint);
    tunneled.searchParams.set('streamDelivery', 'server');
    const throughServer = await fetch(tunneled, { redirect: 'manual' });
    assert.equal(throughServer.status, 200);
    assert.equal(throughServer.headers.get('X-Stream-Strip-Mode'), 'proxy-via-server');
    assert.equal(throughServer.headers.get('X-Stream-Keep-Tracks'), firstWindow.tracks);
    assert.equal(throughServer.headers.get('X-Stream-Window-Layout'), 'sparse');
    assert.ok((await throughServer.arrayBuffer()).byteLength > 0);
    const stale = await fetch(raw.url, { headers: { Range: 'bytes=8-47', 'If-Range': '"other-edition"' } });
    assert.equal(stale.status, 502);
    await stale.body?.cancel();
    const eof = await fetch(raw.url, { headers: { Range: 'bytes=' + remoteBytes.length + '-' } });
    assert.equal(eof.status, 416);
    assert.equal(eof.headers.get('Content-Range'), 'bytes */' + remoteBytes.length);
    assert.equal((await eof.arrayBuffer()).byteLength, 0);
    for (const fault of ['misaligned', 'false-eof']) {
      prefixFault = fault;
      const retry = await openMatroskaWindows({ rangeHeaders: negotiated.rangeHeaders, descriptor: negotiated.matroskaWindows, audioIndices: negotiated.audioIndices,
        selectedAudioIndex: negotiated.audioIndex, signal: t.signal });
      assert.ok(retry);
      assert.equal(prefixFault, undefined);
      assert.equal(retry.stats().deliveryMode, 'server');
      assert.ok(retry.stats().fallbackReason);
      const recovered = retry.createLoader(class {});
      try {
        assert.equal(await recovered.open(), 0);
        const prefix = Buffer.alloc(64);
        assert.equal(await recovered.read(prefix), prefix.length);
        assert.deepEqual(prefix, remoteBytes.subarray(0, prefix.length));
      } finally { await recovered.stop(); }
    }
    dateOnly = true;
    const dated = await openMatroskaWindows({ rangeHeaders: negotiated.rangeHeaders, descriptor: negotiated.matroskaWindows, audioIndices: negotiated.audioIndices,
      selectedAudioIndex: negotiated.audioIndex, signal: t.signal });
    assert.ok(dated);
    const datedReader = dated.createLoader(class {});
    try {
      assert.equal(await datedReader.open(), 0);
      const position = remoteBytes.indexOf('Library dialogue');
      assert.equal(await datedReader.seek(BigInt(position)), 0);
      const sample = Buffer.alloc('Library dialogue'.length);
      assert.equal(await datedReader.read(sample), sample.length);
      assert.equal(sample.toString(), 'Library dialogue');
      assert.equal(dated.stats().deliveryMode, 'redirect-proxy');
      assert.equal(dated.stats().fallbackReason, undefined);
      assert.ok(dateConditions.length >= 3);
      assert.equal(dateConditions[0], undefined);
      assert.ok(dateConditions.slice(1).every(value => value === modified));
    } finally { await datedReader.stop(); dateOnly = false; }
    await t.test('a hidden storage redirect cannot substitute an equally sized unversioned library file', async child => {
      const replacement = await listen(child, createServer((req, res) => {
        const span = /^bytes=(\d+)-(\d+)$/u.exec(req.headers.range ?? '');
        if (!span) return res.writeHead(400).end();
        const start = Number(span[1]), end = Number(span[2]);
        res.writeHead(206, { 'Content-Range': 'bytes ' + start + '-' + end + '/' + remoteBytes.length,
          'Content-Type': 'video/x-matroska', 'Content-Length': end + 1 - start }).end(Buffer.alloc(end + 1 - start, 0x7f));
      }));
      const seen = [];
      let reader;
      try {
        unversioned = true;
        const movie = await openMatroskaWindows({ rangeHeaders: negotiated.rangeHeaders, descriptor: negotiated.matroskaWindows,
          audioIndices: negotiated.audioIndices, selectedAudioIndex: negotiated.audioIndex, signal: child.signal,
          async fetcher(input, init) {
            const response = await fetch(input, init);
            seen.push({ origin: new URL(response.url).origin, storage: response.headers.get('X-Stream-Storage-Origin'),
              window: response.headers.has('X-Stream-Window-Range'), exposed: response.headers.get('Access-Control-Expose-Headers') });
            return response;
          } });
        assert.ok(movie);
        reader = movie.createLoader(class {});
        assert.equal(await reader.open(), 0);
        const sample = Buffer.alloc('Library dialogue'.length);
        assert.equal(await reader.seek(BigInt(remoteBytes.indexOf('Library dialogue'))), 0);
        assert.equal(await reader.read(sample), sample.length);
        assert.equal(sample.toString(), 'Library dialogue');
        const initial = seen[0].storage;
        assert.match(initial, /^[\w-]{42}[AEIMQUYcgkosw048]$/u);
        assert.ok(seen.some(row => row.window));
        assert.ok(seen.every(row => row.storage === initial && row.origin === proxy && /X-Stream-Storage-Origin/iu.test(row.exposed)));
        const start = remoteBytes.length - 32, end = remoteBytes.length - 1;
        hiddenRedirect = replacement + '/mirror.mkv';
        await assert.rejects(movie.previewRange(start, end, child.signal), /storage change/);
        assert.equal(seen.at(-1).origin, proxy);
        assert.notEqual(seen.at(-1).storage, initial);
        await assert.rejects(movie.readAttachmentRange(start, end, child.signal), /storage change/);
        hiddenRedirect = undefined;
        const restored = await movie.previewRange(start, end, child.signal);
        assert.deepEqual(Buffer.from(restored.bytes), remoteBytes.subarray(start));
        assert.equal(seen.at(-1).storage, initial);
        assert.equal(movie.stats().fallbackReason, undefined);
      } finally {
        hiddenRedirect = undefined;
        unversioned = false;
        await reader?.stop();
      }
    });
    await catalog.update(negotiated.id, 'stop', 0, true);

    const reopenedAdmin = await restoreSource(adminContext);
    assert.equal(reopenedAdmin.serverId, adminSession.serverId);
    assert.equal(reopenedAdmin.sampleTransfer, undefined);
    await t.test('management pages and their direct links read live state and lose access with their key', async child => {
      const expected = ['system', 'migration-inventory', 'counts', 'activity', 'logs', 'users', 'libraries', 'sessions',
        'devices', 'keys', 'tasks', 'plugins', 'server', 'encoding', 'network', 'metadata', 'xbmcmetadata', 'LiveTv',
        'Branding', 'storage-connections'];
      const token = (await runtime.apiKeys.create('Page audit')).AccessToken;
      const reads = [], writes = [], report = [], details = new Map();
      let revoked = false;
      child.after(async () => { if (!revoked) await runtime.apiKeys.revoke(token); });
      const editor = await connectSource({ address, loginMethod: 'api-key', apiKey: token }, {
        ...adminContext, deviceId: randomUUID(),
        storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'review-pages'),
        async fetch(input, init) {
          const method = init?.method ?? 'GET';
          const response = await fetch(input, init);
          if (method === 'GET' || method === 'HEAD') reads.push(response.status);
          else writes.push(method);
          return response;
        },
      });
      try {
        const view = async (page, name = page ?? 'overview') => {
          const first = reads.length;
          const state = await editor.loadAdminState(page, 'form', 'en-US');
          assert.ok(reads.slice(first).some(status => status === 200), name + ' needs a successful live read');
          if (page === 'migration-inventory') {
            assert.match(String(state.values.overview), /uninstaller.*persistent storage/);
            assert.ok(Object.entries(state.values).some(([id, value]) => id.startsWith('volume.') && String(value).includes('Program data')));
          }
          assert.ok(validateUiSchema(state.schema).valid, name + ' must be a standard form');
          assert.equal(state.baselineSnapshot.page, page ?? 'overview');
          const links = (state.pages ?? []).map(row => row.value);
          assert.equal(new Set(links).size, links.length, name + ' has ambiguous navigation');
          const fields = state.schema.sections.flatMap(section => section.fields);
          assert.ok(fields.length || links.length, name + ' has no visible controls or destinations');
          const published = JSON.stringify(state);
          assert.ok([admin, token, secret, sealing, edgeSigning, edgeSealing].every(value => !published.includes(value)),
            name + ' must not expose management or delivery credentials');
          if (!page || expected.includes(page)) report.push({ name, links: links.length, sections: state.schema.sections.length,
            actions: fields.filter(field => field.kind === 'danger-action').length, edits: state.editableFields?.length ?? 0 });
          for (const field of fields) if (field.kind === 'secret')
            assert.ok(!state.values[field.id] && !field.defaultValue, name + ' must not prefill a secret');
          return state;
        };
        const overview = await view();
        const pages = overview.pages.map(entry => entry.value);
        assert.deepEqual([...pages].sort(), [...expected].sort());
        let account, schedule;
        const emptyPlugins = [];
        for (const page of pages) {
          const index = await view(page);
          // Use only server-advertised links. Keep opaque IDs, paths and
          // account names out of the evidence, including failure messages.
          for (const [i, entry] of (index.pages ?? []).entries()) {
            if (pages.includes(entry.value) || details.has(entry.value)) continue;
            const name = page + ' link ' + (i + 1);
            details.set(entry.value, name);
            const state = await view(entry.value, name);
            if (page === 'users' && entry.label === 'Movie viewer') account = entry.value;
            if (page === 'tasks' && entry.labelKey === 'server:TaskRefreshChannels') schedule = entry.value;
            if (entry.value.startsWith('plugin:') && state.schema.sections[0].fields[0]?.statusKey === 'server:noEntries') {
              assert.deepEqual(state.editableFields, []);
              emptyPlugins.push(name);
            }
          }
        }
        assert.ok(emptyPlugins.length, 'Bundled plugins without settings need a visible read-only status');
        assert.ok(account && schedule);
        // A form grant belongs to the most recently opened editor of its kind.
        const profile = await view(account, 'account before revocation');
        const autoplay = 'preferences.EnableNextEpisodeAutoPlay';
        assert.equal(typeof profile.values[autoplay], 'boolean');
        const task = await view(schedule, 'task before revocation');
        const command = task.schema.sections.flatMap(section => section.fields)
          .find(field => field.kind === 'danger-action' && field.id.startsWith('startTask:'));
        assert.ok(command);
        const lastExecution = (await runtime.tasks.get(schedule.slice(5))).LastExecutionResult;
        assert.deepEqual(writes, []);
        const originalName = (await readConfiguration()).ServerName;
        assert.equal(await runtime.apiKeys.revoke(token), 1n);
        revoked = true;
        async function denied(name, operation) {
          const before = reads.length;
          await assert.rejects(operation(), /unauthorized|forbidden/, name);
          assert.ok(reads.slice(before).some(status => status === 401 || status === 403), name);
        }
        await denied('overview save', () => editor.saveAdminState({ ServerName: 'Revoked edit' }, overview.baselineSnapshot));
        await denied('account save', () => editor.saveAdminState({ [autoplay]: !profile.values[autoplay] }, profile.baselineSnapshot));
        await denied('task start', () => editor.performAdminAction(command.id, {}, task.baselineSnapshot));
        assert.equal((await readConfiguration()).ServerName, originalName);
        assert.equal((await reopenedAdmin.loadAdminState(account)).values[autoplay], profile.values[autoplay]);
        assert.deepEqual((await runtime.tasks.get(schedule.slice(5))).LastExecutionResult, lastExecution);
        for (const page of [undefined, ...pages, ...details.keys()])
          await denied(details.get(page) ?? page ?? 'overview', () => editor.loadAdminState(page, 'form', 'en-US'));
        assert.deepEqual(writes, []);
        child.diagnostic(JSON.stringify({ directLinks: details.size, readOnlyPlugins: emptyPlugins.length,
          rejectedEdits: ['overview', 'account', 'task'], writes: writes.length }));
      } finally {
        child.diagnostic(JSON.stringify({ management: report, directLinksAttempted: details.size }));
        await editor.signOut();
      }
    });
    await t.test('publish branding and reject an edit overtaken after the conditional read', async () => {
      const path = '/System/Configuration/branding';
      const publicOptions = async () => (await fetch(address + '/Branding/Configuration')).json();
      await verifyBranding(reopenedAdmin, publicOptions, original => provision(path, original));
      const original = await readConfiguration('/branding');
      const winner = { ...original, LoginDisclaimer: 'Other editor' };
      let writes = 0;
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        if (new URL(String(input)).pathname === path && init?.method === 'POST') {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          await provision(path, winner);
          writes++;
        }
        return fetch(input, init);
      } });
      try {
        const view = await editor.loadAdminState('Branding');
        await assert.rejects(editor.saveAdminState({ LoginDisclaimer: 'Late editor' }, view.baselineSnapshot), /configuration-changed/);
        assert.equal(writes, 1);
        assert.equal((await publicOptions()).LoginDisclaimer, winner.LoginDisclaimer);
      } finally {
        editor.dispose?.();
        await provision(path, original);
      }
    });
    await t.test('manage M3U and XMLTV, stop a live capture and reject a late duplicate mapping with a restored key', async child => {
      const initial = await readConfiguration('/LiveTv');
      const directory = join(root, 'program');
      const writes = [];
      const username = 'DVR operator', password = randomUUID();
      const operator = await (await provision('/Users/New', { Name: username, Password: password })).json();
      await provision('/Users/' + operator.Id + '/Policy', { ...operator.Policy, IsAdministrator: false,
        EnableLiveTvAccess: true, EnableLiveTvManagement: true, EnableContentDownloading: true, EnableAllFolders: true,
        EnableMediaPlayback: true, EnableVideoPlaybackTranscoding: true, EnableAudioPlaybackTranscoding: true, EnablePlaybackRemuxing: true });
      const capture = await activeRecording(child, { address, username, password, file: mkvFile, media, admin: reopenedAdmin,
        sessions: async () => {
          const response = await fetch(address + '/Sessions', { signal: child.signal, headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
          assert.equal(response.status, 200);
          return response.json();
        },
        read: () => readConfiguration('/LiveTv'), save: config => provision('/System/Configuration/LiveTv', config) });
      const recorder = await connectSource({ address, username, password }, {
        deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
        fetch: capture.fetch,
        storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'dvr-operator'),
      });
      const channelLogin = { username: 'Channel manager', password: randomUUID() };
      const channelUser = await (await provision('/Users/New', { Name: channelLogin.username, Password: channelLogin.password })).json();
      await provision('/Users/' + channelUser.Id + '/Policy', { ...channelUser.Policy, IsAdministrator: true,
        EnableLiveTvAccess: true, EnableMediaPlayback: true, EnableVideoPlaybackTranscoding: true,
        EnableAudioPlaybackTranscoding: true, EnablePlaybackRemuxing: true });
      const embyChannels = await connectEmby({ address, ...channelLogin, deviceId: randomUUID(), version: '1' });
      const assignments = [];
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        const path = new URL(String(input)).pathname;
        if (path === '/emby/LiveTv/ChannelMappings' && init?.method === 'POST') {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          assignments.push(JSON.parse(init.body).providerChannelId);
        }
        if (path.startsWith('/LiveTv/') && ['POST', 'DELETE'].includes(init?.method)) {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          if (path === '/LiveTv/ChannelMappings' && !writes.includes(path)) {
            await provision(path, JSON.parse(init.body));
          }
          writes.push(path);
        }
        return fetch(input, init);
      } });
      try {
        const embySettings = () => readConfiguration('/LiveTv', '/emby');
        await verifyRecordingSettings(embyChannels.admin, embySettings, await embySettings(), 'emby', async selected => {
          const native = await readConfiguration('/LiveTv');
          for (const [field, path] of [['MovieRecordingPath', media], ['SeriesRecordingPath', series]]) {
            assert.equal(native[field] ?? null, selected ? path : initial[field] ?? null);
            assert.equal(Object.hasOwn(native, field.replace(/Path$/, 'FolderId')), false);
          }
          assert.deepEqual(native.MediaLocationsCreated, initial.MediaLocationsCreated);
          assert.deepEqual(native.TunerHosts, initial.TunerHosts);
          assert.deepEqual(native.ListingProviders, initial.ListingProviders);
        });
        await verifyLiveSources(editor, () => readConfiguration('/LiveTv'), directory, directory, 'mediamanager', true, recorder, embyChannels, capture);
        assert.deepEqual(assignments, ['c2', '', 'c1']);
        assert.deepEqual(writes, ['TunerHosts', 'TunerHosts', 'TunerHosts', 'ListingProviders', 'ListingProviders',
          'ChannelMappings', 'ChannelMappings', 'ListingProviders', 'TunerHosts'].map(name => '/LiveTv/' + name));
      } catch (reason) {
        try { await provision('/System/Configuration/LiveTv', initial); }
        catch (cleanup) { throw new AggregateError([reason, cleanup], 'Live TV test and configuration cleanup failed'); }
        throw reason;
      } finally { editor.dispose?.(); await recorder.signOut(); await embyChannels.signOut(); }
    });
    await t.test('verify and configure a subscription guide without exposing its credentials to the host', async () => {
      const operations = [];
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        const url = new URL(String(input));
        if (url.pathname === '/LiveTv/ListingProviders' && ['POST', 'DELETE'].includes(init?.method)) {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          operations.push([init.method, ...url.searchParams.keys()]);
        }
        return fetch(input, init);
      } });
      try {
        await guide.verify(editor, () => readConfiguration('/LiveTv'));
        assert.deepEqual(operations, [['POST', 'ValidateLogin'], ['POST', 'ValidateListings'], ['DELETE', 'Id']]);
      } finally { editor.dispose?.(); }
    });
    await t.test('discover a tuner by UDP, review its settings and add it only once', async () => {
      await tuners.verify(reopenedAdmin, () => readConfiguration('/LiveTv'));
    });
    await t.test('change ordered path, origin, receiver and sorting rules and restore the server configuration', () =>
      verifyServerLists(reopenedAdmin, readConfiguration, original => provision('/System/Configuration', original)));
    const readAdmin = async path => {
      const response = await fetch(address + '/' + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
      assert.equal(response.status, 200);
      return response.json();
    };
    await t.test('round-trip encoding parameters and file extensions without changing encoder paths', () =>
      verifyEncoding(reopenedAdmin, readAdmin, original => provision('/System/Configuration/encoding', original), media));
    await t.test('choose an account on the NFO settings page and clear it through the installed package', () =>
      verifyNfoAccount(reopenedAdmin, readAdmin, original => provision('/System/Configuration/xbmcmetadata', original), true));
    await t.test('change server provider defaults and read the actual library option defaults', () =>
      verifyProviderDefaults(reopenedAdmin, readAdmin, original => provision('/System/Configuration', original)));
    await t.test('change timeline preview generation settings and restore the server configuration', () =>
      verifyTimelinePreviews(reopenedAdmin, readConfiguration, original => provision('/System/Configuration', original)));
    await t.test('edit ordered network rules through the native configuration and restore the original settings', () =>
      verifyNetworkSettings(reopenedAdmin, () => readConfiguration('/network'), original => provision('/System/Configuration/network', original),
        'mediamanager', media));
    await t.test('replace and clear the certificate password without returning it to the settings view', async () => {
      const original = await readConfiguration('/network');
      assert.equal(original.CertificatePassword, '');
      const password = randomUUID();
      try {
        const view = await reopenedAdmin.loadAdminState('network');
        const changed = await reopenedAdmin.saveAdminState({ CertificatePassword: password }, view.baselineSnapshot);
        assert.ok(!JSON.stringify(changed).includes(password));
        assert.equal(changed.values.CertificatePassword, '');
        assert.equal((await readConfiguration('/network')).CertificatePassword, password);
        const cleared = await reopenedAdmin.saveAdminState({ 'clearSecret:CertificatePassword': true }, changed.baselineSnapshot);
        assert.equal(cleared.values.CertificatePassword, '');
        assert.equal((await readConfiguration('/network')).CertificatePassword, '');
      } finally { await provision('/System/Configuration/network', original); }
    });
    await t.test('stream an approved log through the shared administration pages', async () => {
      const name = 'Integration & viewer.log';
      await writeFile(join(root, 'log', name), Array.from({ length: 100 }, (_, i) => 'Event ' + i + '\n').join('') +
        'https://internal.example.test?api_key=private\nLast event');
      const list = await reopenedAdmin.loadAdminState('logs');
      const first = await reopenedAdmin.loadAdminState(list.pages.find(page => page.label === name).value);
      assert.match(first.values.content, /^Event 0\n/);
      assert.match(first.values.content, /\nEvent 99$/);
      const last = await reopenedAdmin.loadAdminState(first.pages[0].value);
      assert.doesNotMatch(last.values.content, /private|internal\.example\.test/);
      assert.match(last.values.content, /\nLast event$/);
    });
    await t.test('a concurrent repository save wins after the client has finished its preflight', async () => {
      const read = async () => (await fetch(address + '/Repositories', {
        headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
      })).json();
      const original = await read();
      const winner = [...original, { Name: 'Concurrent', Url: 'https://other.invalid/catalog.json', Enabled: false }];
      let writes = 0;
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        if (new URL(String(input)).pathname === '/Repositories' && init?.method === 'POST') {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          await provision('/Repositories', winner);
          writes++;
        }
        return fetch(input, init);
      } });
      try {
        const view = await editor.loadAdminState('repositories');
        await assert.rejects(editor.performAdminAction('repository:add', {
          newName: 'Stale', newUrl: 'https://stale.invalid/catalog.json', newEnabled: false,
        }, view.baselineSnapshot), /configuration-changed/);
        assert.equal(writes, 1);
        assert.deepEqual(await read(), winner);
      } finally {
        editor.dispose?.();
        await provision('/Repositories', original);
      }
    });
    await t.test('manage the implicit bundled catalog without disabling installed plugins', async () => {
      const original = (await readConfiguration()).PluginRepositories;
      const bundled = 'mediamanager://plugins/bundled';
      const other = { Name: 'Disabled', Url: 'https://disabled.invalid/index.json', Enabled: false };
      const installed = runtime.plugins.nativeList().map(({ Id, Version, Status }) => ({ Id, Version, Status }));
      const packages = async () => {
        const response = await fetch(address + '/Packages', {
          headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      try {
        await provision('/Repositories', [other]);
        const initial = await reopenedAdmin.loadAdminState('repositories');
        assert.equal(initial.values['url:0'], bundled);
        assert.equal(initial.values['enabled:0'], true);
        assert.equal(initial.values['url:1'], other.Url);
        assert.ok((await packages()).length > 0);
        assert.equal((await reopenedAdmin.performAdminAction('repository:update:0', {
          'name:0': 'Included', 'enabled:0': false, 'position:0': 2,
        }, initial.baselineSnapshot)).outcome, 'completed');
        assert.deepEqual((await readConfiguration()).PluginRepositories, [other, { Name: 'Included', Url: bundled, Enabled: false }]);
        assert.deepEqual(await packages(), []);
        const disabled = await reopenedAdmin.loadAdminState('repositories');
        assert.equal(disabled.values['url:1'], bundled);
        assert.equal(disabled.values['enabled:1'], false);
        assert.equal((await reopenedAdmin.performAdminAction('repository:update:1', {
          'name:1': 'Included', 'enabled:1': true, 'position:1': 1,
        }, disabled.baselineSnapshot)).outcome, 'completed');
        const restored = await packages();
        assert.ok(restored.length > 0);
        for (const pkg of restored) for (const version of pkg.versions) {
          assert.equal(version.repositoryName, 'Included');
          assert.equal(version.repositoryUrl, bundled);
        }
        assert.deepEqual(runtime.plugins.nativeList().map(({ Id, Version, Status }) => ({ Id, Version, Status })), installed);
      } finally { await provision('/Repositories', original); }
    });
    async function readMovies() {
      const response = await fetch(address + '/Library/VirtualFolders', { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
      assert.equal(response.status, 200);
      return (await response.json()).find(folder => folder.Name === 'Movies');
    }
    await t.test('manage a third-party plugin and its independent dashboard page through the restored connection', async child => {
      const directory = join(root, 'plugin repository');
      const source = join(directory, 'fixture');
      await mkdir(source, { recursive: true });
      const manifest = {
        name: '@example/dashboard-fixture', version: '1.0.0', type: 'module',
        mediamanager: { id: 'dashboard-fixture', name: 'Dashboard fixture', entry: 'index.js', imagePath: 'icon.png' },
      };
      const [icon] = artworkSamples();
      await writeFile(join(source, 'icon.png'), icon);
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      await writeFile(join(source, 'index.js'), `
      import { rename, writeFile } from 'node:fs/promises';
      import { join } from 'node:path';
      export async function activate(context) {
        for (const [index, id] of ${JSON.stringify(stereo.map(row => row.imdb))}.entries()) {
          await context.register('similar', {
            name: 'Festival ' + (index + 1), kind: 'remote', itemTypes: ['Movie'],
            getReferences(item, query) {
              if (!query.user?.Id || item.Type !== 'Movie' || item.Path != null) return [];
              return [{ ProviderName: 'Imdb', ProviderId: id, Score: 0.6 }];
            }
          });
        }
        await context.register('libraryObserver', {
          async onLibraryChanged(event, { read, signal }) {
            if (event.kind !== 'reset') return;
            const page = await read({ types: ['Movie'], limit: 1 });
            const temporary = join(context.dataPath, 'sample.tmp');
            await writeFile(temporary, JSON.stringify(page.items), { signal });
            await rename(temporary, join(context.dataPath, 'sample.json'));
          }
        });
        await context.register('itemResolver', {
          id: 'publications', types: ['Book'], collections: ['books'],
          resolveFile({ candidate }) {
            if (candidate.name.endsWith('.publication')) return { type: 'Book', primary: candidate, name: candidate.name };
          }
        });
        await context.register('configurationPage', {
          name: 'FixtureEditor', displayName: 'Fixture editor',
          content: '<div data-role="page" data-controller="__plugin/FixtureController">Plugin content</div>'
        });
        await context.register('configurationPage', {
          name: 'FixtureController', contentType: 'application/javascript', resourceOnly: true,
          content: 'export default class FixtureController {}'
        });
        await context.register('configurationPage', {
          name: 'Fixture style', contentType: 'text/css', resourceOnly: true, content: 'form { display: grid }'
        });
        await context.register('configurationPage', {
          name: 'FixturePartial', resourceOnly: true, content: '<div>Partial</div>'
        });
      }`);
      async function view(page) {
        const state = await reopenedAdmin.loadAdminState(page);
        assert.ok(validateUiSchema(state.schema).valid, page);
        return state;
      }
      async function act(state, id, inputs = {}) {
        const result = await reopenedAdmin.performAdminAction(id, inputs, state.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
        return result;
      }
      const before = await view('repositories');
      assert.deepEqual(Object.keys(before.baselineSnapshot).sort(), ['page', 'revision']);
      const url = pathToFileURL(directory).href;
      await act(before, 'repository:add', {
        newName: 'Disabled', newUrl: 'https://disabled.invalid/index?token=private-test-value', newEnabled: false,
      });
      await assert.rejects(act(before, 'repository:add', {
        newName: 'Stale', newUrl: 'https://stale.invalid/index.json', newEnabled: false,
      }), /configuration-changed/);
      const disabled = await view('repositories');
      const added = disabled.schema.sections.findIndex((_, i) => disabled.values['name:' + i] === 'Disabled');
      assert.ok(added >= 0);
      assert.doesNotMatch(JSON.stringify(disabled), /private-test-value/);
      await act(disabled, 'repository:add', {
        newName: 'Temporary', newUrl: 'https://disabled.invalid/index?token=other-secret', newEnabled: false, newPosition: 1,
      });
      const reordered = await view('repositories');
      assert.equal(reordered.values['name:0'], 'Temporary');
      assert.equal(reordered.values['name:' + (added + 1)], 'Disabled');
      assert.doesNotMatch(JSON.stringify(reordered), /private-test-value|other-secret/);
      await act(reordered, 'repository:update:0', {
        'name:0': 'Temporary', 'enabled:0': false, 'position:0': added + 2,
      });
      const moved = await view('repositories');
      assert.equal(moved.values['name:' + (added + 1)], 'Temporary');
      assert.equal(moved.values['name:' + added], 'Disabled');
      await act(moved, 'repository:remove:' + (added + 1));
      await act(await view('repositories'), 'repository:update:' + added, {
        ['name:' + added]: 'Fixture', ['replacement:' + added]: url, ['enabled:' + added]: true,
      });
      const enabled = await view('repositories');
      assert.equal(enabled.values['url:' + added], url);
      assert.equal(enabled.values['replacement:' + added], '');
      assert.equal(enabled.values['enabled:' + added], true);
      const packages = await view('packages');
      const pkg = packages.pages.find(entry => entry.label === 'Dashboard fixture');
      assert.ok(pkg);
      const detail = await view(pkg.value);
      assert.ok(detail.values['release:0'].includes(url));
      const preview = detail.schema.sections[0].fields.find(field => field.kind === 'image-preview');
      assert.ok(preview);
      assert.equal(await reopenedAdmin.readAdminImage(detail.baselineSnapshot, preview.id), 'data:image/png;base64,' + icon.toString('base64'));
      assert.doesNotMatch(JSON.stringify(detail), /data:image/);
      const admission = Promise.withResolvers();
      const originalInstall = runtime.plugins.installRelease;
      runtime.plugins.installRelease = async function (inspected, signal, installed, options) {
        assert.equal(installed, null);
        assert.equal(options.retained, false);
        admission.resolve();
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
        if (!deadline.aborted) await new Promise(resolve => deadline.addEventListener('abort', resolve, { once: true }));
        assert.ok(signal.aborted, 'The authenticated cancellation should reach the plugin host');
        return originalInstall.call(this, inspected, signal, installed, options);
      };
      try {
        const controller = new AbortController();
        const pending = reopenedAdmin.performAdminAction('install:0', {}, detail.baselineSnapshot,
          { id: randomUUID().replaceAll('-', ''), signal: controller.signal });
        await Promise.race([admission.promise, pending.then(() => assert.fail('Installation ended before admission'))]);
        controller.abort();
        const cancelled = await pending;
        assert.equal(cancelled.message, 'Installation cancelled.');
        assert.equal(cancelled.refresh, true);
        assert.ok(!runtime.plugins.nativeList().some(entry => entry.Name === 'Dashboard fixture'));
      } finally { delete runtime.plugins.installRelease; }
      await assert.rejects(act(detail, 'install:0'), /configuration-changed/);
      await act(await view(pkg.value), 'install:0');
      assert.equal(runtime.plugins.get('dashboard-fixture').enabled, true);
      await assert.rejects(reopenedAdmin.readAdminImage(detail.baselineSnapshot, preview.id), /configuration-changed/);
      const managed = await view('installed');
      const iconField = managed.schema.sections.find(section => section.title === 'Dashboard fixture 1.0.0')
        .fields.find(field => field.kind === 'image-preview');
      assert.ok(iconField);
      const iconAddress = new URL(await reopenedAdmin.readAdminImage(managed.baselineSnapshot, iconField.id));
      assert.equal(iconAddress.origin, new URL(address).origin);
      assert.equal(iconAddress.search, '');
      const downloaded = await fetch(iconAddress, { redirect: 'error' });
      await assertArtwork(downloaded.clone(), 'red');
      assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), icon);
      const sample = join(runtime.plugins.directory, 'data', 'dashboard-fixture', 'sample.json');
      const deadline = AbortSignal.timeout(15_000);
      let contents;
      while (!contents) {
        contents = await readFile(sample, 'utf8').catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!contents) await delay(50, undefined, { signal: deadline });
      }
      const items = JSON.parse(contents);
      assert.equal(items.length, 1);
      assert.equal(items[0].type, 'Movie');
      assert.equal(Object.hasOwn(items[0], 'path'), false);
      const page = (await view('plugins')).pages.find(entry => entry.label === 'Dashboard fixture');
      const editors = (await view(page.value)).pages;
      assert.deepEqual(editors.map(row => row.label), ['Fixture editor']);
      const editor = editors[0];
      assert.ok(editor.requiresHtml);
      const dashboard = await view(editor.value);
      assert.match(dashboard.document.html, /Plugin content/);
      const readAsset = (name, kind) => reopenedAdmin.readAdminResource(dashboard.baselineSnapshot,
        'configurationpage?' + new URLSearchParams({ name }), kind);
      assert.equal(await readAsset('FixtureController', 'script'), 'export default class FixtureController {}');
      assert.equal(await readAsset('Fixture style', 'style'), 'form { display: grid }');
      await assert.rejects(readAsset('Fixture style', 'script'), /unsupported/);
      await assert.rejects(readAsset('FixturePartial', 'script'), /unsupported/);
      await assert.rejects(view(editor.value.replace('FixtureEditor', 'FixturePartial')), /forbidden/);
      async function manage(verb, version, { resolvesItems = true } = {}) {
        const installed = await view('installed');
        const row = installed.schema.sections.find(section => section.title === 'Dashboard fixture ' + version);
        assert.ok(row, 'Expected version ' + version + ' among ' + installed.schema.sections.map(section => section.title).join(', '));
        const control = row.fields.find(field => field.id.startsWith('plugin:' + verb + ':'));
        const services = row.fields.find(field => field.label === 'Active extensions');
        assert.ok(services);
        const active = installed.values[services.id];
        if (verb === 'Enable') assert.equal(active, 'No active extensions');
        else {
          assert.match(active, /Configuration page/);
          if (resolvesItems) {
            assert.match(active, /Library item recognition/);
            assert.match(active, /Library changes/);
            assert.match(active, /Related items/);
          } else assert.equal(active, 'Configuration page');
          assert.ok(control.confirmMessage.includes(active));
        }
        const features = name => {
          const section = installed.schema.sections.find(group => group.title.startsWith(name + ' '));
          assert.ok(section, name);
          return installed.values[section.fields.find(field => field.label === 'Active extensions').id];
        };
        assert.equal(features('Book items'), 'Library item recognition');
        assert.match(features('Local similarity'), /Related items/);
        assert.match(features('NFO'), /Recording metadata/);
        await act(installed, control.id);
        assert.equal(runtime.plugins.configurationPages().some(item => item.name === 'FixtureEditor'), verb === 'Enable');
      }
      await child.test('rank active providers, reject a stale edit and recover the same library order after reactivation',
        () => verifySimilarProviders({ owner: reopenedAdmin, viewer: catalog, seed: movie.id, targets: stereo,
          readMovies, manage, restore: original => provision('/Library/VirtualFolders/LibraryOptions', original) }));
      await writeFile(join(source, 'package.json'), JSON.stringify({ ...manifest, version: '1.1.0' }));
      const upgrade = await view(pkg.value);
      assert.match(upgrade.values.installed, /1\.0\.0/);
      assert.deepEqual(Object.keys(upgrade.baselineSnapshot).sort(), ['page', 'revision']);
      // Another operator disables the plugin after the catalog was fetched.
      // The update must not run code or revive the previous installation.
      let held = false;
      runtime.plugins.installRelease = async function (inspected, signal, installed, options) {
        held = true;
        assert.equal(installed.enabled, true);
        await this.setEnabled('dashboard-fixture', false);
        return originalInstall.call(this, inspected, signal, installed, options);
      };
      try {
        await assert.rejects(act(upgrade, 'install:0'), /configuration-changed/);
        assert.equal(held, true);
      } finally { delete runtime.plugins.installRelease; }
      assert.equal(runtime.plugins.get('dashboard-fixture').enabled, false);
      assert.equal(runtime.plugins.get('dashboard-fixture').version, '1.0.0');
      const reviewed = await view(pkg.value);
      assert.match(reviewed.values.installed, /Disabled/);
      await act(reviewed, 'install:0');
      assert.equal(runtime.plugins.get('dashboard-fixture').version, '1.1.0');
      assert.equal(runtime.plugins.get('dashboard-fixture').enabled, false);
      assert.equal(runtime.plugins.configurationPages().some(item => item.name === 'FixtureEditor'), false);
      for (const verb of ['Enable', 'Disable', 'Enable', 'Uninstall']) await manage(verb, '1.1.0');
      assert.equal((await view('plugins')).pages.some(entry => entry.value === page.value), false);
      const reinstall = await view(pkg.value);
      assert.match(reinstall.values['release:0'], /Reinstalling will reuse the saved data and settings/);
      const confirmation = reinstall.schema.sections.flatMap(section => section.fields).find(field => field.id === 'install:0');
      assert.match(confirmation.confirmMessage, /Status after installation · Disabled/);
      const reinstalled = await act(reinstall, 'install:0');
      assert.equal(reinstalled.message, 'Dashboard fixture 1.1.0 · Disabled');
      assert.equal(runtime.plugins.get('dashboard-fixture').enabled, false);
      await manage('Enable', '1.1.0');
      await manage('Uninstall', '1.1.0');
      const username = 'Package operator', password = randomUUID();
      const operator = await (await provision('/Users/New', { Name: username, Password: password })).json();
      await provision('/Users/' + operator.Id + '/Policy', { ...operator.Policy, IsAdministrator: true });
      const session = await connectEmby({ address, username, password, deviceId: randomUUID(), version: '1' });
      try {
        const owner = session.admin;
        const options = await owner.loadAdminState('plugins');
        assert.deepEqual(options.pages.map(item => item.value), ['installed', 'packages']);
        const releases = await owner.loadAdminState('packages');
        const entry = releases.pages.find(item => item.value === pkg.value);
        assert.ok(entry);
        const action = async (state, id) => {
          assert.ok(validateUiSchema(state.schema).valid);
          assert.deepEqual(Object.keys(state.baselineSnapshot), ['revision']);
          assert.equal((await owner.performAdminAction(id, {}, state.baselineSnapshot)).outcome, 'completed');
        };
        const pages = () => runtime.plugins.configurationPages().some(item => item.name === 'FixtureEditor');
        const release = await owner.loadAdminState(entry.value);
        assert.match(release.schema.sections[1].title, /1\.1\.0 · Release/);
        await action(release, 'install:0');
        // The retained installation is intentionally disabled. The original
        // owner's activation grant must not survive removal and reinstallation.
        assert.equal(runtime.plugins.get('dashboard-fixture').enabled, false);
        assert.equal(pages(), false);
        const inactive = await owner.loadAdminState('installed');
        const disabled = inactive.schema.sections.find(section => section.title === 'Dashboard fixture 1.1.0');
        assert.ok(disabled);
        assert.equal(inactive.values[disabled.fields[0].id], 'Disabled');
        await manage('Enable', '1.1.0');
        assert.ok(pages());
        const prior = await owner.loadAdminState('installed');
        const fixtureRow = state => state.schema.sections.find(section => section.title.startsWith('Dashboard fixture '));
        const removal = state => fixtureRow(state).fields.find(field => field.id.startsWith('plugin:Uninstall:')).id;
        const policy = async allow => {
          const state = await view('installed');
          const section = fixtureRow(state);
          const control = section.fields.find(field => field.id.startsWith(allow ? 'plugin:AllowUpdates:' : 'plugin:StopUpdates:'));
          assert.ok(control);
          const updates = section.fields.find(field => field.id.startsWith('updates:'));
          assert.ok(state.values[updates.id].includes(url));
          assert.ok(state.values[updates.id].startsWith(allow ? 'Disabled' : 'Enabled'));
          if (allow) assert.ok(control.confirmMessage.includes(url));
          await act(state, control.id);
          assert.equal(runtime.plugins.manifest('dashboard-fixture').autoUpdate, allow);
        };
        await policy(true);
        await writeFile(join(source, 'package.json'), JSON.stringify({ ...manifest, version: '1.2.0' }));
        const reviewedUpgrade = await view(pkg.value);
        assert.match(reviewedUpgrade.values['release:0'], /Automatic updates · Enabled/);
        let revoked = false;
        runtime.plugins.installRelease = async function (inspected, signal, installed, options) {
          assert.equal(installed.updates.enabled, true);
          await provision('/Plugins/' + pkg.value.slice('package:'.length) + '/UpdatePolicy', {
            installedDigest: installed.digest, enabled: installed.enabled, source: installed.updates.source, autoUpdate: false,
          });
          revoked = true;
          return originalInstall.call(this, inspected, signal, installed, options);
        };
        try {
          await assert.rejects(act(reviewedUpgrade, 'install:0'), /configuration-changed/);
        } finally { delete runtime.plugins.installRelease; }
        assert.equal(revoked, true);
        assert.equal(runtime.plugins.get('dashboard-fixture').version, '1.1.0');
        assert.equal(runtime.plugins.manifest('dashboard-fixture').autoUpdate, false);
        assert.match((await view(pkg.value)).values['release:0'], /Automatic updates · Disabled/);
        await policy(true);
        const taskLink = (await view('tasks')).pages.find(entry => entry.labelKey === 'server:TaskUpdatePlugins');
        const task = await view(taskLink.value), taskId = taskLink.value.slice(5);
        const finished = Promise.withResolvers();
        const observe = ({ Result }) => { if (Result.Id === taskId) finished.resolve(Result.Status); };
        runtime.tasks.on('completed', observe);
        try {
          assert.equal((await act(task, 'startTask:' + taskId)).messageCode, 'task.start');
          const timeout = AbortSignal.timeout(20000);
          assert.equal(await Promise.race([finished.promise, once(timeout, 'abort').then(() => timeout.throwIfAborted())]), 'Completed');
        } finally { runtime.tasks.off('completed', observe); }
        assert.ok(pages());
        await policy(false);
        await assert.rejects(action(prior, removal(prior)), /configuration-changed/);
        const revised = await owner.loadAdminState('installed');
        assert.ok(revised.schema.sections.some(section => section.title === 'Dashboard fixture 1.2.0'));
        assert.equal(runtime.plugins.get('dashboard-fixture').version, '1.2.0');
        await action(revised, removal(revised));
        assert.equal(pages(), false);
        assert.equal((await view('plugins')).pages.some(item => item.value === page.value), false);
      } finally { await session.signOut(); }
      const current = await view('repositories');
      const index = current.schema.sections.findIndex((_, i) => current.values['url:' + i] === url);
      assert.ok(index >= 0);
      await act(current, 'repository:remove:' + index);
      const restored = await view('repositories');
      assert.deepEqual(restored.values, before.values);
      assert.deepEqual(Object.keys(restored.actionDraftKeys).sort(), Object.keys(before.actionDraftKeys).sort());
      for (const [field, key] of Object.entries(before.actionDraftKeys)) {
        if (field.startsWith('position:') || field === 'newPosition') assert.notEqual(restored.actionDraftKeys[field], key);
        else assert.equal(restored.actionDraftKeys[field], key);
      }
      // Local package review starts from the original release, independently of the catalog upgrade.
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      const local = (await view('plugins')).pages.find(entry => entry.value === 'local-packages');
      assert.ok(local);
      const inspect = async () => {
        await act(await view(local.value), 'inspectPackage', { packagePath: source });
        const review = await view(local.value);
        assert.ok(review.values.details.includes(source));
        assert.match(review.values.details, /SHA-256 [a-f0-9]{64}/);
        return review;
      };
      const slug = 'dashboard-fixture';
      await writeFile(join(source, 'package.json'), JSON.stringify({ ...manifest, name: '@other/dashboard-fixture' }));
      const conflict = await inspect();
      assert.match(conflict.values.details, /another package or configuration store/);
      assert.ok(!conflict.schema.sections.some(section => section.fields.some(field => field.id === 'applyPackage')));
      await act(conflict, 'cancelReview');
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      const install = await inspect();
      assert.ok(install.values.details.includes(manifest.name));
      assert.match(install.values.details, /reuse the saved data and settings/);
      assert.match(install.values.details, /Status after installation · Disabled/);
      assert.equal(runtime.plugins.get(slug).installed, false);
      await act(install, 'applyPackage');
      assert.equal(runtime.plugins.get(slug).enabled, false);
      await manage('Enable', '1.0.0');
      await runtime.plugins.configure(slug, { retained: 'before', external: 1 });
      const options = await view(page.value);
      await runtime.plugins.configure(slug, { retained: 'before', external: 2 });
      const saved = await reopenedAdmin.saveAdminState({ retained: 'after-update' }, options.baselineSnapshot);
      assert.deepEqual(runtime.plugins.get(slug).configuration, { retained: 'after-update', external: 2 });
      assert.equal(saved.values.external, 2);
      const cache = join(runtime.plugins.directory, 'cache', slug);
      await mkdir(cache, { recursive: true });
      await writeFile(join(cache, 'entry'), 'expired');
      await act(await view(local.value), 'clearCache', { cachePlugin: slug });
      await assert.rejects(readFile(join(cache, 'entry')), { code: 'ENOENT' });
      const priorPage = await view(editor.value);
      assert.match(priorPage.document.html, /Plugin content/);
      manifest.version = '1.0.1';
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      const outdated = await inspect();
      manifest.version = '1.0.2';
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      await assert.rejects(act(outdated, 'applyPackage'), /configuration-changed/);
      assert.equal(runtime.plugins.get(slug).version, '1.0.0');
      const replacement = await inspect();
      assert.match(replacement.values.details, /1\.0\.0.*Enabled/);
      await act(replacement, 'applyPackage');
      assert.equal(runtime.plugins.get(slug).version, '1.0.2');
      await assert.rejects(reopenedAdmin.saveAdminState({ configuration: '{"retained":"overwritten","external":2}' },
        priorPage.baselineSnapshot), /configuration-changed/);
      assert.deepEqual(runtime.plugins.get(slug).configuration, { retained: 'after-update', external: 2 });
      assert.match((await view(editor.value)).document.html, /Plugin content/);
      const previous = await view(editor.value);
      manifest.version = '1.1.0';
      manifest.mediamanager.settings = [
        { id: 'retained', label: 'Label', kind: 'text', multiline: true },
        { id: 'access', label: 'Private code', kind: 'secret' },
        { id: 'count', label: 'Number of copies', kind: 'number', integer: true, min: 1, max: 10 },
        { id: 'quiet', label: 'Silent operation', kind: 'switch' },
        { id: 'layout', label: 'Layout', kind: 'json', shape: 'object', nullable: true },
        { id: 'libraries', label: { 'en-US': 'Included libraries', 'en-GB': 'Selected libraries' },
          kind: 'json', shape: 'array', editor: 'media-folders' },
      ];
      await writeFile(join(source, 'package.json'), JSON.stringify(manifest));
      await writeFile(join(source, 'index.js'), `export async function activate(context) {
        await context.register('configurationPage', {
          name: 'FixtureEditor', displayName: 'Fixture editor', content: '<div data-role="page">Legacy page</div>'
        });
        return { configuration: { access: 'fixture-private-code', count: 3, quiet: true, layout: null, libraries: [],
          ...context.getConfiguration(), runtimeOnly: 'private-state' } };
      }`);
      await act(await inspect(), 'applyPackage');
      await assert.rejects(reopenedAdmin.saveAdminState({ configuration: '{}' }, previous.baselineSnapshot), /configuration-changed/);
      await assert.rejects(view(editor.value), /forbidden/);
      const declared = await view(page.value);
      assert.deepEqual(declared.values, { retained: 'after-update', 'restoreDefault:retained': false, access: '', 'clearSecret:access': false, count: 3,
        quiet: true, layout: 'null', libraries: [] });
      const picker = declared.schema.sections[0].fields.find(field => field.id === 'libraries');
      assert.equal(picker.kind, 'multiselect');
      const selectedLibrary = picker.options.find(option => option.label === 'Movies');
      assert.match(selectedLibrary.value, /^[a-f0-9]{32}$/);
      assert.equal(declared.document, undefined);
      assert.doesNotMatch(JSON.stringify(declared), /fixture-private-code|private-state|external|FixtureEditor/);
      await assert.rejects(reopenedAdmin.saveAdminState({ count: 11 }, declared.baselineSnapshot), /invalid-setting/);
      await assert.rejects(reopenedAdmin.saveAdminState({ external: 3 }, declared.baselineSnapshot), /forbidden/);
      const next = await reopenedAdmin.saveAdminState({ retained: 'first\nsecond', count: 4, layout: '{"Rows":null}',
        libraries: [selectedLibrary.value] }, declared.baselineSnapshot);
      assert.equal(next.values.count, 4);
      assert.equal(next.values.access, '');
      assert.deepEqual(next.values.libraries, [selectedLibrary.value]);
      assert.deepEqual(runtime.plugins.get(slug).configuration, { retained: 'first\nsecond', count: 4, layout: { Rows: null },
        libraries: [selectedLibrary.value], external: 2 });
      const cleared = await reopenedAdmin.saveAdminState({ 'clearSecret:access': true }, next.baselineSnapshot);
      assert.ok(!Object.hasOwn(cleared.values, 'clearSecret:access'));
      assert.equal(runtime.plugins.get(slug).configuration.access, '');
      assert.equal(runtime.plugins.get(slug).effectiveConfiguration.quiet, true);
      assert.equal(cleared.values['restoreDefault:access'], false);
      const restoredDefaults = await reopenedAdmin.saveAdminState({ 'restoreDefault:access': true, 'restoreDefault:count': true,
        'restoreDefault:libraries': true, quiet: false }, cleared.baselineSnapshot);
      assert.equal(restoredDefaults.values.count, 3);
      assert.deepEqual(restoredDefaults.values.libraries, []);
      assert.equal(restoredDefaults.values.access, '');
      assert.equal(restoredDefaults.values['clearSecret:access'], false);
      assert.doesNotMatch(JSON.stringify(restoredDefaults), /fixture-private-code|private-state|external|restoreDefault:(access|count|libraries)/);
      assert.deepEqual(runtime.plugins.get(slug).configuration, { retained: 'first\nsecond', layout: { Rows: null }, quiet: false, external: 2 });
      assert.equal(runtime.plugins.get(slug).effectiveConfiguration.access, 'fixture-private-code');
      const inherited = await reopenedAdmin.saveAdminState({ 'restoreDefault:quiet': true }, restoredDefaults.baselineSnapshot);
      assert.equal(inherited.values.quiet, true);
      // The local replacement retained its page and dropped the repository build's resolver.
      await manage('Disable', '1.1.0', { resolvesItems: false });
      const disabledForm = await view(page.value);
      assert.equal(Object.hasOwn(disabledForm.values, 'quiet'), false);
      assert.doesNotMatch(JSON.stringify(disabledForm), /restoreDefault:/);
      await manage('Enable', '1.1.0', { resolvesItems: false });
      assert.equal((await view(page.value)).values.quiet, true);
      await manage('Uninstall', '1.1.0', { resolvesItems: false });
      const m3u = (await view('plugins')).pages.find(entry => entry.label === 'M3U Tuner');
      const tuner = await view(m3u.value);
      const origins = tuner.schema.sections[0].fields.find(field => field.id === 'allowedPrivateOrigins');
      assert.equal(origins.kind, 'text');
      assert.equal(origins.format, 'http-origins');
      assert.equal(tuner.values.allowedPrivateOrigins, '');
      await assert.rejects(reopenedAdmin.saveAdminState({ allowedPrivateOrigins: 'http://user:pass@localhost' },
        tuner.baselineSnapshot), /invalid-setting/);
      const changed = await reopenedAdmin.saveAdminState({
        allowedPrivateOrigins: 'https://TV.EXAMPLE:443/\nhttp://[::1]:8554\nhttps://tv.example',
      }, tuner.baselineSnapshot);
      assert.equal(changed.values.allowedPrivateOrigins, 'https://tv.example\nhttp://[::1]:8554');
      assert.deepEqual(runtime.plugins.get('m3u').effectiveConfiguration.allowedPrivateOrigins, ['https://tv.example', 'http://[::1]:8554']);
      const reset = await reopenedAdmin.saveAdminState({ allowedPrivateOrigins: '' }, changed.baselineSnapshot);
      assert.equal(reset.values.allowedPrivateOrigins, '');
      assert.deepEqual(runtime.plugins.get('m3u').effectiveConfiguration.allowedPrivateOrigins, []);
    });
    const libraries = await reopenedAdmin.loadAdminState('libraries');
    const moviesPage = libraries.pages.find(page => page.label === 'Movies');
    const library = await reopenedAdmin.loadAdminState(moviesPage.value);
    assert.ok(validateUiSchema(library.schema).valid);
    assert.equal(library.values['path:0'], media);
    for (const page of [libraries, library]) assert.deepEqual(Object.keys(page.baselineSnapshot).sort(), ['page', 'revision']);
    const originalMovies = await readMovies();
    const option = 'options.EnableRealtimeMonitor';
    assert.equal(library.values[option], false);
    const monitored = await reopenedAdmin.saveAdminState({ [option]: true }, library.baselineSnapshot);
    assert.equal(monitored.values[option], true);
    const restoredFolder = await reopenedAdmin.saveAdminState({ [option]: false }, monitored.baselineSnapshot);
    assert.equal(restoredFolder.values[option], false);
    assert.deepEqual((await readMovies()).LibraryOptions.PathInfos, originalMovies.LibraryOptions.PathInfos);
    await t.test('library search exclusions affect a viewer and clearing resume thresholds restores inheritance', async () => {
      const min = 'options.MinResumePct', max = 'options.MaxResumePct', duration = 'options.MinResumeDurationSeconds';
      const search = 'options.ExcludeFromSearch';
      const matches = async () => (await catalog.browse(title, 0)).entries.some(row => row.id === movie.id);
      async function stopAfterSixSeconds(name) {
        const viewer = await createViewer(name, 'eng');
        try {
          const stream = await viewer.prepare(movie.id, 0, playbackTypes);
          await viewer.update(stream.id, 'start', 0, false);
          await viewer.update(stream.id, 'stop', 6, true);
          return (await viewer.details(movie.id)).position;
        } finally { await viewer.signOut(); }
      }
      assert.equal(await matches(), true);
      assert.deepEqual([min, max, duration, search].map(key => restoredFolder.values[key]), ['', '', '', false]);
      const changed = await reopenedAdmin.saveAdminState({ [min]: 25, [max]: 95, [duration]: 0, [search]: true },
        restoredFolder.baselineSnapshot);
      assert.deepEqual([min, max, duration, search].map(key => changed.values[key]), [25, 95, 0, true]);
      const stored = (await readMovies()).LibraryOptions;
      assert.deepEqual([stored.MinResumePct, stored.MaxResumePct, stored.MinResumeDurationSeconds, stored.ExcludeFromSearch], [25, 95, 0, true]);
      assert.equal(await matches(), false);
      assert.equal((await catalog.details(movie.id)).id, movie.id);
      assert.equal(await stopAfterSixSeconds('Library threshold viewer'), 0);
      const reset = await reopenedAdmin.saveAdminState({ [min]: '', [max]: '', [duration]: '', [search]: false }, changed.baselineSnapshot);
      assert.deepEqual([min, max, duration, search].map(key => reset.values[key]), ['', '', '', false]);
      const restored = (await readMovies()).LibraryOptions;
      for (const key of ['MinResumePct', 'MaxResumePct', 'MinResumeDurationSeconds']) assert.equal(Object.hasOwn(restored, key), false);
      assert.deepEqual(restored.PathInfos, originalMovies.LibraryOptions.PathInfos);
      assert.equal(await matches(), true);
      assert.equal(await stopAfterSixSeconds('Inherited threshold viewer'), 6);
    });
    await t.test('a later library options save cannot roll back a concurrent edit', async () => {
      const path = '/Library/VirtualFolders/LibraryOptions';
      const original = { Id: originalMovies.ItemId, LibraryOptions: originalMovies.LibraryOptions };
      const winner = { ...original, LibraryOptions: { ...original.LibraryOptions, PreferredMetadataLanguage: 'it' } };
      let writes = 0;
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        if (new URL(String(input)).pathname === path && init?.method === 'POST') {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          await provision(path, winner);
          writes++;
        }
        return fetch(input, init);
      } });
      try {
        const view = await editor.loadAdminState(moviesPage.value);
        await assert.rejects(editor.saveAdminState({ [option]: true }, view.baselineSnapshot), /configuration-changed/);
        assert.equal(writes, 1);
        const { LibraryOptions } = await readMovies();
        assert.equal(LibraryOptions.PreferredMetadataLanguage, 'it');
        assert.equal(LibraryOptions.EnableRealtimeMonitor, false);
        assert.deepEqual(LibraryOptions.PathInfos, original.LibraryOptions.PathInfos);
      } finally {
        editor.dispose?.();
        await provision(path, original);
      }
    });
    await t.test('select subtitle languages and movie providers without rewriting library paths', () =>
      verifyLibraryOptions(reopenedAdmin, moviesPage.value, readMovies, original => provision('/Library/VirtualFolders/LibraryOptions', original)));
    await t.test('manage an account with an API key and share watched history only while attached to a session', async () => {
      const username = 'Viewing host', password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      await provision('/Users/' + user.Id + '/Policy', { ...user.Policy, IsAdministrator: true });
      const changes = [];
      const host = await connectSource({ address, username, password }, {
        deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
        storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'shared-viewing'),
        fetch(input, init) {
          if (/\/Sessions\/[^/]+\/User\//.test(new URL(input).pathname) && ['POST', 'DELETE'].includes(init.method)) {
            assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
            changes.push(init.method);
          }
          return fetch(input, init);
        },
      });
      try {
        await verifyAccountOperations(reopenedAdmin, address, connectSource, 'mediamanager', undefined, beginDeviceSignIn,
          { host, movieId: movie.id, receiver: { root: new URL(address), plugin: { connectSource }, username, password } });
        assert.deepEqual(changes, ['POST', 'DELETE']);
      } finally { await host.signOut(); }
    });
    await t.test('assign a directory, change credentials and explicitly restore local sign-in after removal', () =>
      verifyDirectoryAccount({ root, runtime, session: reopenedAdmin, address, provision }));
    const accountRequest = async (resource, method, body) => {
      if (method === 'POST') return provision('/' + resource, body);
      const reply = await fetch(address + '/' + resource, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
      assert.equal(reply.status, 200);
      return reply;
    };
    await t.test('the management key creates a protected account from a reviewed template', scenario =>
      verifyAccountTemplate(scenario, reopenedAdmin, movie.id, accountRequest, true));
    await t.test('the management key reviews and copies settings and favorites between isolated accounts', scenario =>
      verifyAccountCopy(scenario, reopenedAdmin, movie.id, accountRequest));
    const accounts = await reopenedAdmin.loadAdminState('users');
    const accountPage = accounts.pages.find(page => page.label === 'Movie viewer');
    assert.ok(accountPage);
    const account = await reopenedAdmin.loadAdminState(accountPage.value);
    const language = 'preferences.AudioLanguagePreference';
    const autoplay = 'preferences.EnableNextEpisodeAutoPlay';
    const originalAutoplay = account.values[autoplay];
    const changedAccount = await reopenedAdmin.saveAdminState({ [autoplay]: !originalAutoplay }, account.baselineSnapshot);
    assert.equal(changedAccount.values[language], 'fra');
    assert.equal(changedAccount.values[autoplay], !originalAutoplay);
    await assert.rejects(reopenedAdmin.saveAdminState({ [autoplay]: originalAutoplay }, account.baselineSnapshot), /configuration-changed/);
    assert.deepEqual(Object.keys(changedAccount.baselineSnapshot).sort(), ['page', 'revision']);
    const lyric = 'policy.EnableLyricManagement', blocked = 'policy.BlockedMediaFolders';
    assert.equal(changedAccount.values[lyric], false);
    const folders = changedAccount.schema.sections.flatMap(group => group.fields).find(field => field.id === blocked);
    assert.equal(folders.kind, 'multiselect');
    const moviesId = folders.options.find(entry => entry.label === 'Movies').value;
    const names = async () => (await catalog.presentation.presentation({ television: false })).library.views.map(view => view.name);
    assert.ok((await names()).includes('Movies'));
    const limited = await reopenedAdmin.saveAdminState({ [blocked]: [moviesId], [lyric]: true }, changedAccount.baselineSnapshot);
    assert.equal(limited.values[lyric], true);
    assert.deepEqual(limited.values[blocked], [moviesId]);
    const visible = await names();
    assert.ok(!visible.includes('Movies') && visible.includes('Delegated'));
    const unrestricted = await reopenedAdmin.saveAdminState({ [blocked]: [] }, limited.baselineSnapshot);
    assert.equal(unrestricted.values[lyric], true);
    assert.deepEqual(unrestricted.values[blocked], []);
    assert.ok((await names()).includes('Movies'));
    const storedViewer = await runtime.users.getUser(catalog.userId);
    const { permissionNames } = await load('src/users/native.js');
    assert.equal(storedViewer.Permissions.find(row => row.Kind === permissionNames.indexOf('EnableLyricManagement')).Value, true);
    const originalEncoding = await readConfiguration('/encoding');
    const encoder = await reopenedAdmin.loadAdminState('encoding');
    assert.deepEqual(Object.keys(encoder.baselineSnapshot).sort(), ['page', 'revision']);
    assert.equal(encoder.schema.sections[0].fields.find(field => field.id === 'HardwareAccelerationType').kind, 'select');
    await t.test('Emby editors operate on the running MediaManager encoder and the same native configuration', async () => {
      const username = 'Transcoding operator', password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      await provision('/Users/' + user.Id + '/Policy', { ...user.Policy, IsAdministrator: true });
      const session = await connectEmby({ address, username, password, deviceId: randomUUID(), version: '1' });
      const headers = { Authorization: 'MediaBrowser Token="' + admin + '"' };
      try {
        const owner = session.admin;
        const index = await owner.loadAdminState();
        assert.ok(index.pages.some(page => page.value === 'codec:V-E-libx264'));
        assert.ok(index.pages.some(page => page.value === 'tone-mapping'));
        const networkPath = '/emby/System/Configuration';
        await verifyNetworkSettings(owner, async () => {
          const response = await fetch(address + networkPath, { headers });
          assert.equal(response.status, 200);
          return response.json();
        }, original => provision(networkPath, original), 'emby', media, media, async (password, emby) => {
          assert.equal(Object.hasOwn(emby, 'CertificatePassword'), false);
          const native = await readConfiguration('/network');
          assert.ok(native.CertificatePassword === password, 'The certificate secret was not committed to network settings.');
        });
        const directory = join(media, 'transcode-check');
        await mkdir(directory);
        await verifyEmbyEncoding(owner, async () => {
          const response = await fetch(address + '/emby/System/Configuration/encoding', { headers });
          assert.equal(response.status, 200);
          return response.json();
        }, original => provision('/emby/System/Configuration/encoding', original), directory, 'mediamanager');
        const tone = await owner.loadAdminState('tone-mapping');
        assert.ok(validateUiSchema(tone.schema).valid);
        assert.ok(!tone.editableFields.includes('EnableSoftwareToneMapping'));
        assert.equal(typeof tone.values.EnableSoftwareToneMapping, 'boolean');
        const codec = await owner.loadAdminState('codec:V-E-libx264');
        assert.ok(validateUiSchema(codec.schema).valid);
        assert.equal(codec.values.ConstantRateFactor, encoder.values.H264Crf);
        const next = codec.values.ConstantRateFactor === 22 ? 23 : 22;
        const saved = await owner.saveAdminState({ ConstantRateFactor: next }, codec.baselineSnapshot);
        assert.equal(saved.values.ConstantRateFactor, next);
        assert.equal((await reopenedAdmin.loadAdminState('encoding')).values.H264Crf, next);
      } finally {
        await provision('/System/Configuration/encoding', originalEncoding);
        // The isolated database owns this account until teardown. It may be the only administrator.
        await session.signOut();
      }
    });
    const tasks = await reopenedAdmin.loadAdminState('tasks');
    await t.test('bind a dashboard task command to the execution seen before confirmation', async () => {
      const page = tasks.pages.find(entry => entry.labelKey === 'server:TaskRefreshChannels');
      const id = page.value.slice(5);
      const results = [];
      const complete = Promise.withResolvers();
      const onTask = ({ Result }) => {
        if (Result.Id !== id) return;
        results.push(Result.Status);
        if (results.length === 2) complete.resolve();
      };
      runtime.tasks.on('completed', onTask);
      let writes = 0;
      const editor = await restoreSource({ ...adminContext, async fetch(input, init) {
        if (new URL(String(input)).pathname === '/ScheduledTasks/Running/' + id && init?.method === 'POST') {
          assert.match(new Headers(init.headers).get('if-match'), /^"[a-f0-9]{64}"$/);
          // A separate administrator finishes one full run between the second
          // read and submission. Both dashboards now see Idle.
          if (++writes === 1) assert.equal((await runtime.tasks.execute(id)).Status, 'Completed');
        }
        return fetch(input, init);
      } });
      const start = view => editor.performAdminAction('startTask:' + id, {}, view.baselineSnapshot);
      try {
        const view = await editor.loadAdminState(page.value);
        assert.doesNotMatch(JSON.stringify(view), /ExecutionRevision/);
        await assert.rejects(start(view), /configuration-changed/);
        await assert.rejects(start(view), /configuration-changed/);
        assert.equal(writes, 1);
        assert.deepEqual(results, ['Completed']);
        assert.equal((await start(await editor.loadAdminState(page.value))).messageCode, 'task.start');
        const signal = AbortSignal.timeout(15000);
        await Promise.race([complete.promise, once(signal, 'abort').then(() => signal.throwIfAborted())]);
        assert.equal(writes, 2);
        assert.deepEqual(results, ['Completed', 'Completed']);
        assert.equal((await runtime.tasks.get(id)).LastExecutionResult.Status, 'Completed');
      } finally {
        runtime.tasks.off('completed', onTask);
        editor.dispose?.();
      }
    });
    for (const key of ['TaskExtractMediaSegments', 'TaskRefreshChannels', 'TaskUpdatePlugins']) {
      const page = tasks.pages.find(entry => entry.labelKey === 'server:' + key);
      assert.ok(page, key);
      const task = await reopenedAdmin.loadAdminState(page.value);
      const fields = task.schema.sections[0].fields;
      assert.equal(fields[0].labelKey, page.labelKey);
      assert.ok(fields[0].statusKey.startsWith('server:taskStatus.' + key + '.'));
      assert.ok(fields.at(-1).confirmMessageKey.endsWith('.' + key));
      assert.ok(validateUiSchema(task.schema).valid);
      assert.equal(task.values['trigger:new:type'], 'DailyTrigger');
      assert.deepEqual(Object.keys(task.baselineSnapshot).sort(), ['page', 'revision']);
      const readTriggers = async () => {
        const response = await fetch(address + '/ScheduledTasks/' + page.value.slice(5), {
          headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get('etag'), /^"[^"]*"$/);
        return (await response.json()).Triggers;
      };
      const before = await readTriggers();
      assert.ok(Array.isArray(before));
      const index = before.length;
      const maximum = '256204778:48:05.4775807';
      await reopenedAdmin.performAdminAction('setTrigger:new', { 'trigger:new:type': 'StartupTrigger', 'trigger:new:limit': maximum }, task.baselineSnapshot);
      const changed = await reopenedAdmin.loadAdminState(page.value);
      assert.equal(changed.values['trigger:' + index + ':type'], 'StartupTrigger');
      assert.equal(changed.values['trigger:' + index + ':limit'], maximum);
      await reopenedAdmin.performAdminAction('removeTrigger:' + index, {}, changed.baselineSnapshot);
      const restored = await reopenedAdmin.loadAdminState(page.value);
      assert.equal(restored.values['trigger:' + index + ':type'], undefined);
      assert.deepEqual(await readTriggers(), before);
    }
    await t.test('preserve the complete response threshold through a server name edit', async () => {
      const original = await readConfiguration();
      const maximum = '9223372036854775807';
      try {
        const page = await reopenedAdmin.loadAdminState('server');
        const updated = await reopenedAdmin.saveAdminState({ SlowResponseThresholdMs: maximum }, page.baselineSnapshot);
        assert.equal(updated.values.SlowResponseThresholdMs, maximum);
        const summary = await reopenedAdmin.loadAdminState();
        await reopenedAdmin.saveAdminState({ ServerName: 'Threshold test' }, summary.baselineSnapshot);
        const response = await fetch(address + '/System/Configuration', { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
        assert.equal(response.status, 200);
        assert.match(await response.text(), /"SlowResponseThresholdMs":9223372036854775807[,}]/);
      } finally { await provision('/System/Configuration', original); }
    });
    const originalSettings = await readConfiguration();
    const settings = await reopenedAdmin.loadAdminState();
    assert.deepEqual(Object.keys(settings.baselineSnapshot), ['page', 'revision']);
    assert.equal(settings.baselineSnapshot.page, 'overview');
    assert.ok(!Object.hasOwn(settings.values, 'PluginRepositories'));
    assert.ok(!Object.hasOwn(settings.values, 'instances'));
    const edited = await reopenedAdmin.saveAdminState({ ServerName: 'Validated library' }, settings.baselineSnapshot);
    assert.equal(edited.values.ServerName, 'Validated library');
    const storedSettings = await readConfiguration();
    assert.equal(storedSettings.UICulture, originalSettings.UICulture);
    assert.deepEqual(storedSettings.PluginRepositories, originalSettings.PluginRepositories);
    const deliveryField = 'streamDelivery./media-alist';
    const deliveryRules = [...edited.values[deliveryField], { path: '/test-fixture', value: 'server' }];
    const mountField = edited.schema.sections.flatMap(section => section.fields)
      .find(field => field.label === '/music-fixture' && field.id.startsWith('mountStatus.'));
    assert.ok(mountField);
    const mountIndex = mountField.id.slice('mountStatus.'.length);
    assert.match(edited.values['mountStatus.' + mountIndex], /Read only/);
    assert.deepEqual(await reopenedAdmin.performAdminAction('checkMount.' + mountIndex, {}, edited.baselineSnapshot),
      { outcome: 'completed', message: '/music-fixture · Directory reached.', refresh: false });
    const beforeDelivery = runtime.storage.configuration();
    const verifyDelivery = async origin => {
      const response = await fetch(negotiated.url, { headers: { Range: 'bytes=8-47' } });
      assert.equal(response.status, 206);
      assert.equal(new URL(response.url).origin, origin);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), remoteBytes.subarray(8, 48));
    };
    const checkProxy = name => reopenedAdmin.performAdminAction('checkProxy.' + name, {}, edited.baselineSnapshot);
    const beforeCheck = upstreamReads.length;
    assert.equal((await checkProxy('EDGE')).outcome, 'completed');
    assert.equal((await checkProxy('MISMATCH')).outcome, 'blocked');
    assert.equal(upstreamReads.length, beforeCheck);
    assert.equal(edited.values.streamProxy, 'PRIMARY');
    assert.equal(edited.values.matroskaProxy, 'external:PRIMARY');
    const configured = await reopenedAdmin.saveAdminState({ [deliveryField]: deliveryRules, streamProxy: 'EDGE' }, edited.baselineSnapshot);
    assert.equal(configured.values.streamProxy, 'EDGE');
    assert.equal(configured.values.matroskaProxy, 'external:PRIMARY');
    const savedStorage = await readFile(storageConfiguration, 'utf8');
    for (const key of [secret, sealing, edgeSigning, edgeSealing]) {
      assert.ok(!JSON.stringify(configured).includes(key));
      assert.ok(!savedStorage.includes(key));
    }
    await assert.rejects(checkProxy('EDGE'), /configuration-changed/);
    await verifyDelivery(edge);
    await windowGrant('GET');
    assert.deepEqual(configured.values[deliveryField], deliveryRules);
    assert.deepEqual(runtime.storage.configuration().instances, beforeDelivery.instances);
    await assert.rejects(reopenedAdmin.saveAdminState({ [deliveryField]: [] }, edited.baselineSnapshot), /configuration-changed/);
    await assert.rejects(reopenedAdmin.performAdminAction('checkMount.' + mountIndex, {}, edited.baselineSnapshot), /configuration-changed/);
    const disabled = await reopenedAdmin.saveAdminState({ streamProxy: 'disabled' }, configured.baselineSnapshot);
    assert.equal(disabled.values.streamProxy, 'disabled');
    assert.equal(disabled.values.matroskaProxy, 'external:PRIMARY');
    await verifyDelivery(address);
    const restored = await reopenedAdmin.saveAdminState({ [deliveryField]: edited.values[deliveryField], streamProxy: 'PRIMARY' }, disabled.baselineSnapshot);
    await verifyDelivery(proxy);
    assert.deepEqual(restored.values[deliveryField], edited.values[deliveryField]);
    assert.deepEqual(runtime.storage.configuration(), beforeDelivery);
    assert.deepEqual(await reopenedAdmin.performAdminAction('createBackup', { Database: false }, restored.baselineSnapshot),
      { outcome: 'completed', message: 'Backup created.', messageCode: 'backup.created' });
    await assert.rejects(reopenedAdmin.performAdminAction('createBackup', { Database: false }, restored.baselineSnapshot), /configuration-changed/);
    const afterBackup = await reopenedAdmin.loadAdminState();
    assert.match(afterBackup.values.archive, /^jellyfin-backup-.*\.zip$/);
    assert.ok(validateUiSchema(afterBackup.schema).valid);
    assert.match(afterBackup.values['manifest.0'], /Backup engine 1\.0\.0/);
    assert.match(afterBackup.values['manifest.0'], /No optional data included/);
    const originalBackup = join(runtime.backups.directory, afterBackup.values.archive);
    await copyFile(originalBackup, originalBackup + '.replacement');
    await rename(originalBackup + '.replacement', originalBackup);
    const staleRestore = await reopenedAdmin.performAdminAction('restoreBackup', { archive: afterBackup.values.archive }, afterBackup.baselineSnapshot);
    assert.equal(staleRestore.outcome, 'blocked');
    assert.equal(staleRestore.messageCode, 'backup.conflict');
    assert.equal(staleRestore.refresh, true);
    await assert.rejects(reopenedAdmin.performAdminAction('restoreBackup', { archive: afterBackup.values.archive },
      afterBackup.baselineSnapshot), /configuration-changed/);
    await assert.rejects(readFile(join(runtime.backups.pending, 'request.json')), { code: 'ENOENT' });
    await writeFile(join(runtime.backups.directory, 'broken.zip'), 'truncated');
    const invalid = await reopenedAdmin.performAdminAction('restoreBackup', { archive: 'broken.zip' });
    assert.equal(invalid.outcome, 'blocked');
    assert.equal(invalid.messageCode, 'backup.invalid_archive');
    assert.doesNotMatch(JSON.stringify(invalid), /broken\.zip/);
    await t.test('a viewer exchanges duplicate occurrences, removes just one and manages sharing', async child => {
      const owner = catalog.presentation, memberName = 'Matinee guest';
      const viewer = await createViewer(memberName, 'eng');
      child.after(() => viewer.signOut());
      const { id, revision } = await verifyPlaylist(child, owner, 'mediamanager', movie.id, mkv.id);
      await verifyPlaylistSettings(child, { owner, revision, id, member: viewer.presentation,
        memberId: viewer.userId, memberName, kind: 'mediamanager' });
      await verifyListDeletion(child, owner, revision, id, 'playlist');
      assert.ok(await runtime.library.itemCreation.getItemById(mkv.id));
    });
    await t.test('Emby clients address individual copies and lose edit access immediately after revocation', async child => {
      let owner, guest;
      const writes = [];
      const session = role => async (input, init) => {
        const url = new URL(input);
        assert.equal(url.origin, address);
        assert.ok(url.pathname.startsWith('/emby/'));
        const headers = new Headers(init.headers);
        if (headers.has('X-Emby-Token')) {
          if (role === 'owner') owner = headers;
          else guest = headers;
        }
        const method = init.method ?? 'GET';
        if (role === 'guest' && method !== 'GET' && /\/Playlists\//u.test(url.pathname)) writes.push(method);
        const response = await fetch(url, init);
        if (!response.ok) child.diagnostic([role, method, url.pathname, response.status].join(' '));
        return response;
      };
      const editor = await createViewer('Playlist owner', 'eng', session('owner'), connectEmby);
      child.after(() => editor.signOut());
      const visitor = await createViewer('Playlist guest', 'eng', session('guest'), connectEmby);
      child.after(() => visitor.signOut());
      const { id } = await verifyPlaylist(child, editor.presentation, 'emby', movie.id, mkv.id);
      const base = address + '/emby/Playlists/' + encodeURIComponent(id);
      async function share(CanEdit) {
        const headers = new Headers(owner);
        headers.set('Content-Type', 'application/json');
        const result = await fetch(base + '/Users/' + encodeURIComponent(visitor.userId),
          { method: 'POST', headers, body: JSON.stringify({ CanEdit }) });
        assert.equal(result.status, 204);
      }
      await share(true);
      const source = visitor.presentation;
      const { revision } = await source.presentation({ television: false });
      const list = () => source.mediaList(revision, id, 0);
      const editable = await list();
      assert.equal(editable.editable, true);
      assert.deepEqual(editable.entries.map(item => item.card.id), [mkv.id, movie.id]);
      await source.editPlaylist(revision, { type: 'add', id, itemIds: [mkv.id] });
      const copies = await list();
      assert.deepEqual(copies.entries.map(item => item.card.id), [mkv.id, movie.id, mkv.id]);
      assert.notEqual(copies.entries[0].entryId, copies.entries[2].entryId);
      assert.deepEqual(writes, ['POST']);
      const entryId = copies.entries[2].entryId;
      const remove = { type: 'remove', id, index: 2, entryId, itemId: mkv.id, confirmAllCopies: false };
      await share(false);
      await assert.rejects(source.editPlaylist(revision, remove), /forbidden/);
      await assert.rejects(source.editPlaylist(revision, { type: 'add', id, itemIds: [movie.id] }), /forbidden/);
      assert.deepEqual(writes, ['POST']);
      const denied = await fetch(base + '/Items/Delete?' + new URLSearchParams({ EntryIds: entryId }),
        { method: 'POST', headers: guest });
      assert.equal(denied.status, 403);
      const readOnly = await list();
      assert.equal(readOnly.editable, false);
      assert.deepEqual(readOnly.entries.map(item => item.card.id), [mkv.id, movie.id, mkv.id]);
      assert.ok(readOnly.entries.every(item => !item.canRemove && !item.canMove));
    });
    await t.test('a delegated collection manager can edit membership until the administrator revokes the grant', async child => {
      const username = 'Collection manager', password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      const grant = enabled => provision('/Users/' + user.Id + '/Policy',
        { ...user.Policy, IsAdministrator: false, EnableCollectionManagement: enabled });
      await grant(true);
      const manager = await connectCatalog({ address, username, password, deviceId: randomUUID(), version: '1' });
      try {
        const source = manager.presentation;
        const { id, revision } = await verifyCollections(source, 'mediamanager', movie.id, mkv.id);
        const review = await source.reviewListDeletion(revision, await source.mediaList(revision, id, 0));
        await grant(false);
        await assert.rejects(source.deleteMediaList(revision, review), /forbidden/);
        await assert.rejects(source.editCollection(revision, { type: 'add', id, itemIds: [movie.id] }), /forbidden/);
        const refreshed = await source.presentation({ television: false });
        assert.equal(refreshed.collectionEditing, undefined);
        const list = await source.mediaList(refreshed.revision, id, 0);
        assert.equal(list.editable, false);
        assert.ok(!list.canDelete);
        assert.deepEqual(list.entries.map(row => [row.card.id, row.canRemove]), [[mkv.id, false]]);
        await grant(true);
        const restored = await source.presentation({ television: false });
        await verifyListDeletion(child, source, restored.revision, id, 'collection');
        assert.ok(await runtime.library.itemCreation.getItemById(mkv.id));
      } finally { await manager.signOut(); }
    });
    await t.test('a metadata editor respects concurrent changes, credit order and loss of elevation', async child => {
      const username = 'Metadata manager', password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      const grant = enabled => provision('/Users/' + user.Id + '/Policy',
        { ...user.Policy, IsAdministrator: enabled, EnableAllFolders: true });
      await grant(true);
      const writes = [];
      const target = '/Items/' + movie.id;
      const refreshes = [], imageWrites = [], subtitleWrites = [];
      const read = async () => {
        const reply = await fetch(address + '/Users/' + user.Id + target, {
          headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
        });
        assert.equal(reply.status, 200);
        return reply.json();
      };
      let race = false;
      const manager = await connectSource({ address, username, password }, {
        deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
        storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'metadata'),
        async fetch(input, init) {
          if (new URL(input).pathname === '/Videos/MergeVersions') {
            assert.equal(init.method, 'POST');
            assert.match(new Headers(init.headers).get('if-match'), /^"[0-9a-f]{64}", "[0-9a-f]{64}"$/);
          }
          if (new URL(input).pathname.endsWith('/AlternateSources')) {
            assert.equal(init.method, 'DELETE');
            assert.match(new Headers(init.headers).get('if-match'), /^"[0-9a-f]{64}"$/);
          }
          if (new URL(input).pathname === '/Items/RemoteSearch/Apply/' + mkv.id || new URL(input).pathname === target + '/ContentType') {
            assert.equal(init.method, 'POST');
            assert.match(new Headers(init.headers).get('if-match'), /^"[0-9a-f]{64}"$/);
          }
          if (new URL(input).pathname.startsWith('/Videos/' + movie.id + '/Subtitles') && ['POST', 'DELETE'].includes(init.method)) {
            const tag = new Headers(init.headers).get('if-match');
            assert.match(tag, /^"[0-9a-f]{64}"$/);
            subtitleWrites.push(tag);
          }
          if (new URL(input).pathname.startsWith(target + '/Images/') && ['POST', 'DELETE'].includes(init.method)) {
            const tag = new Headers(init.headers).get('if-match');
            assert.match(tag, /^"[0-9a-f]{64}"$/);
            imageWrites.push(tag);
          }
          if (new URL(input).pathname === target + '/Refresh') {
            assert.equal(init.method, 'POST');
            const tag = new Headers(init.headers).get('if-match');
            assert.match(tag, /^"[0-9a-f]{64}"$/);
            refreshes.push(tag);
          }
          if (new URL(input).pathname === target && init.method === 'POST') {
            const tag = new Headers(init.headers).get('if-match');
            assert.match(tag, /^"[0-9a-f]{64}"$/);
            writes.push(tag);
            if (race) {
              race = false;
              const { Name, ProductionYear, LockData } = await read();
              await provision(target, { Name, ProductionYear, LockData, Overview: 'Another editor saved first' });
            }
          }
          return fetch(input, init);
        },
      });
      child.after(() => manager.signOut());
      await child.test('book details and a restored page survive a reviewed shelf edit', async scenario => {
        const name = 'Atlas reader', secret = randomUUID();
        await provision('/Users/New', { Name: name, Password: secret });
        const context = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US', fetch,
          storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'book-reader') };
        const reader = await connectSource({ address, username: name, password: secret }, context);
        scenario.after(() => reader.signOut());
        const [card] = (await reader.browseBooks('Atlas', 0)).entries;
        assert.equal(card.title, 'Tidal Atlas');
        assert.equal(card.metadataPage, undefined);
        const book = await reader.bookManifest(card.id);
        assert.equal(book.durationKnown, true);
        assert.equal(book.format, 'pdf');
        await verifyOriginalRanges(book.url, atlasFile);
        await reader.reportBookProgress(card.id, { page: 1, finished: true });
        await verifyShelfEditing({ manager, reader, observer: catalog, id: card.id, file: atlasFile,
          reopen: () => restoreSource(context), read: async path => {
            const response = await fetch(address + '/' + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
            assert.equal(response.status, 200);
            return response.json();
          } });
      });
      await child.test('change and remove a reviewed folder type through the movie editor', () =>
        verifyFolderClassification(manager, movie.id, (path, method) => fetch(address + '/' + path, {
          method, headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
        })));
      await child.test('edit photo and album captions without touching the camera original', () =>
        verifyPhotoEditing(manager, photos, path => fetch(address + '/' + path, {
          headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
        })));
      await child.test('the manager and Emby image editors operate on the same film', async artwork => {
        const poster = async () => {
          const response = await fetch(address + target + '/Images/Primary', {
            headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
          });
          assert.equal(response.status, 200);
          const type = response.headers.get('content-type').split(';')[0];
          return 'data:' + type + ';base64,' + Buffer.from(await response.arrayBuffer()).toString('base64');
        };
        // The local video image extractor has already generated a poster.
        // Capture the original file, not the editor's size-limited preview.
        const original = await poster();
        await verifyArtwork(artwork, manager, 'mediamanager', movie.id, original);
        assert.ok(await poster() === original, 'The image manager restored the original bytes');
        assert.equal(imageWrites.length, 9);
        assert.equal(new Set(imageWrites).size, imageWrites.length);
        const emby = await connectEmby({ address, username, password, deviceId: randomUUID(), version: '1' });
        try { await verifyArtwork(artwork, emby.admin, 'emby', movie.id, original); }
        finally { await emby.signOut(); }
        assert.ok(await poster() === original, 'The Emby editor restored the original bytes');
      });
      const requestSubtitle = async path => {
        const stream = await fetch(address + '/' + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
        assert.equal(stream.status, 200);
        return stream;
      };
      await child.test('subtitle uploads and deletions bind to the reviewed edition', async scenario => {
        await verifySubtitles(scenario, manager, 'mediamanager', movie.id, read, requestSubtitle);
        assert.equal(subtitleWrites.length, 2);
        assert.notEqual(subtitleWrites[0], subtitleWrites[1]);
      });
      await child.test('the editor lists both DVD languages before offering to remove their shared file', async () => {
        const [film] = (await catalog.browse(sidecarTitle, 0)).entries;
        const view = await manager.loadAdminState('metadata:subtitles:' + film.id, 'form');
        const removals = view.schema.sections.flatMap(section => section.fields).filter(field => field.id.startsWith('removeTrack'));
        assert.equal(removals.length, 1);
        assert.match(removals[0].confirmMessage, /\ben(?:g)?\b.*\n.*\bfr(?:a|e)?\b/i);
        assert.ok(!JSON.stringify(view).includes(sidecars.movie));
      });
      for (const extension of ['smi', 'sami']) await child.test('a viewer receives both language classes of an uploaded .' + extension, scenario =>
        verifySamiDocument(scenario, { editor: manager, viewer: catalog, types: playbackTypes, id: movie.id, read, extension }));
      await child.test('a restored subtitle manager loses write access after revocation', scenario =>
        verifySubtitleGrant(scenario, { kind: 'mediamanager', plugin: { connectSource, restoreSource }, address,
          linked: { connectSource: connectLinked, restoreSource: restoreLinked }, provision, account: manager, id: movie.id, read }));
      await child.test('an independent subtitle provider serves both clients and respects concurrent edits', async scenario => {
        const emby = await connectEmby({ address, username, password, deviceId: randomUUID(), version: '1' });
        scenario.after(() => emby.signOut());
        await verifySubtitleProvider(scenario, { runtime, root, id: movie.id, read, request: requestSubtitle,
          provision, manager, emby: emby.admin, address, connectLinked, restoreLinked });
      });
      await child.test('timed lyrics round trip through a scanned track and an independent provider', async scenario => {
        const emby = await connectEmby({ address, username, password, deviceId: randomUUID(), version: '1' });
        scenario.after(() => emby.signOut());
        await verifyLyrics(scenario, manager, { runtime, root, emby, request: requestSubtitle, provision });
      });
      await child.test('a lyric editor loses and regains access in the same restored account', scenario =>
        verifyLyricGrant(scenario, { plugin: { connectSource, restoreSource }, address, provision, account: manager, runtime }));
      await child.test('group and separate indexed films with a validator for each selected item', scenario =>
        verifyVersions(scenario, manager, movie.id, mkvTitle, async id => {
          const response = await fetch(address + '/Users/' + user.Id + '/Items/' + id, {
            headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
          });
          assert.equal(response.status, 200);
          return response.json();
        }, async editions => {
          const checkDownloads = async (subtest, viewer) => {
            const path = '/Users/' + viewer.userId;
            const response = await fetch(address + path, { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
            assert.equal(response.status, 200);
            const { Policy } = await response.json();
            assert.equal(Policy.EnableContentDownloading, true);
            await verifyOriginals(subtest, viewer, editions, [filename, mkvFile], allowed =>
              provision(path + '/Policy', { ...Policy, EnableContentDownloading: allowed }));
          };
          await scenario.test('viewer resumes each original only after download permission is restored', subtest =>
            checkDownloads(subtest, catalog));
          for (const [name, connect] of [['Jellyfin', connectJellyfin], ['Emby', connectEmby]]) {
            await scenario.test(name + ' viewer downloads both originals through the standard item route', async subtest => {
              const viewer = await createViewer(name + ' downloads', 'eng', fetch, connect);
              try { await checkDownloads(subtest, viewer); }
              finally { await viewer.signOut(); }
            });
          }
          await scenario.test('viewer reads font attachments only from the selected edition', subtest =>
            fonts.verify(subtest, { ...editions, source: catalog, types: playbackTypes, settings: fontSettings }));
          await scenario.test('an Emby viewer loads the attached font through the negotiated video stream', async subtest => {
            const linked = observeEditionFonts();
            const viewer = await createViewer('Attachment viewer', 'eng', async (input, init) => {
              const response = await fetch(input, init);
              if (response.ok && new URL(input).pathname.endsWith('/PlaybackInfo')) linked.observe(init, await response.clone().json());
              return response;
            }, connectEmby);
            subtest.after(() => viewer.signOut());
            await linked.verifyLinked(subtest, { ...editions, source: viewer, types: linkedTypes, origin: new URL(address).origin });
          });
        }));
      await child.test('an independent metadata provider identifies the selected film and refreshes the persistent record', scenario =>
        verifyIdentification(scenario, manager, mkv.id, { runtime, root, read: async () => {
          const response = await fetch(address + '/Users/' + user.Id + '/Items/' + mkv.id, {
            headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
          });
          assert.equal(response.status, 200);
          return response.json();
        } }));
      await child.test('find a renamed film through a metadata identifier without sending a title', async () => {
        const found = await manager.matchCatalog('movie', { imdb: 'TT0000510' }, 0);
        assert.deepEqual(found.entries.map(row => [row.id, row.title, row.providerIds.imdb]),
          [[mkv.id, 'Evening concert', 'tt0000510']]);
        assert.equal(found.next, null);
        assert.equal(found.total, 1);
        assert.deepEqual(await manager.matchCatalog('series', { imdb: 'tt0000510' }, 0), { entries: [], next: null, total: 0 });
        assert.deepEqual(await manager.matchCatalog('movie', { imdb: 'tt0000510' }, 1), { entries: [], next: null, total: 1 });
      });
      await child.test('discovery reopens a film across three accounts and follows playback revocation', scenario =>
        verifyCatalogLookup(scenario, { provision, address, movie: mkv.id, title: 'Evening concert', imdb: 'tt0000510',
          resumeMovie: movie.id, file: filename, schema: database.schemaName,
          postgres: createRequire(resolve(checkout, 'package.json'))('pg') }));
      await child.test('offline progress reaches only the selected account on another server', async scenario => {
        const { freshInstance } = await load('tests/helpers/fresh-instance.ts');
        await verifyOfflineHistory(scenario, { freshInstance, provision, address, movie: mkv.id, file: mkvFile });
      });
      const saved = await verifyMetadata(child, manager, 'mediamanager', movie.id, read, async () => {
        const nfo = await readFile(join(dir, 'movie.nfo'), 'utf8');
        assert.match(nfo, /<title>Ridge walk \(revised\)<\/title>/);
        assert.match(nfo, /Riley Story/);
        assert.match(nfo, /Jordan Archer/);
        const locks = nfo.match(/<lockedfields>([^<]*)<\/lockedfields>/i)?.[1].split('|');
        assert.deepEqual(locks?.sort(), ['Name', 'Tags', ...Array.from({ length: 7 }, (_, i) => String(0x454d0001 + i))].sort());
      });
      assert.equal(writes.length, 2);
      assert.match(await readFile(join(dir, 'movie.nfo'), 'utf8'), /<title>Library playback<\/title>/);
      assert.notEqual(writes[0], writes[1]);
      race = true;
      await assert.rejects(manager.saveAdminState({ overview: 'Lost race' }, saved.baselineSnapshot), /configuration-changed/);
      assert.equal(writes.length, 3);
      assert.equal((await read()).Overview, 'Another editor saved first');
      assert.match(await readFile(join(dir, 'movie.nfo'), 'utf8'), /Another editor saved first/);
      const current = await verifyMetadataRefresh(child, manager, movie.id, join(dir, 'movie.nfo'), read);
      assert.equal(refreshes.length, 1);
      assert.ok(!writes.includes(refreshes[0]));
      await grant(false);
      await assert.rejects(manager.performAdminAction('queueRefresh', { refreshMode: 'scan' }, current.baselineSnapshot), /forbidden|unauthorized/);
      assert.equal(refreshes.length, 1);
      await assert.rejects(manager.saveAdminState({ overview: 'Lost access' }, current.baselineSnapshot), /forbidden|unauthorized/);
      assert.equal(writes.length, 3);
      assert.equal((await read()).Overview, 'Another editor saved first');
    });
    await t.test('a restored content manager can remove exactly one reviewed file without accessing server settings', async child => {
      const username = 'Content manager', password = randomUUID();
      const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
      const grant = enabled => provision('/Users/' + user.Id + '/Policy', { ...user.Policy, IsAdministrator: false,
        EnableAllFolders: true, EnableContentDeletion: enabled, EnableContentDeletionFromFolders: [] });
      await grant(true);
      const [item] = (await catalog.browse(stereo[0].title, 0)).entries;
      assert.equal(item.title, stereo[0].title);
      const writes = [], privileged = [];
      const context = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
        storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'content'),
        async fetch(input, init) {
          const path = new URL(input).pathname;
          if (path.endsWith('/MetadataEditor') || path.startsWith('/System/Configuration')) privileged.push(path);
          if (init?.method === 'DELETE' && path.startsWith('/Items/')) {
            assert.equal(path, '/Items/' + item.id);
            writes.push(new Headers(init.headers).get('if-match'));
          }
          return fetch(input, init);
        },
      };
      await connectSource({ address, username, password }, context);
      const manager = await restoreSource(context);
      child.after(() => manager.signOut());
      assert.equal(manager.loadAdminState, undefined);
      await manager.presentation({ television: false });
      const card = await manager.details(item.id);
      assert.equal(card.metadataPage, 'metadata:manage:' + item.id);
      const entry = await manager.loadItemAdminState(card.metadataPage);
      const page = entry.pages.find(link => link.value === 'metadata:delete:' + item.id);
      assert.ok(page);
      const open = () => manager.loadItemAdminState(page.value);
      const commit = snapshot => manager.performAdminAction('deleteMedia', {}, snapshot.baselineSnapshot);
      const first = await open();
      assert.equal(first.schema.sections[0].fields.find(field => field.id === 'mediaPath0').description, stereoPaths[0]);
      await grant(false);
      await assert.rejects(commit(first), /forbidden/);
      assert.deepEqual(writes, []);
      assert.ok((await readFile(stereoPaths[0])).length);
      await grant(true);
      const result = await commit(await open());
      assert.equal(result.itemRemoved, true);
      assert.equal(writes.length, 1);
      assert.match(writes[0], /^"[0-9a-f]{64}"$/);
      assert.deepEqual(privileged, []);
      await assert.rejects(readFile(stereoPaths[0]), { code: 'ENOENT' });
      for (const path of [stereoPaths[1], filename, mkvFile]) assert.ok((await readFile(path)).length);
      assert.equal((await catalog.browse(stereo[0].title, 0)).entries.length, 0);
    });
    await t.test('a reviewed single-library scan imports only the selected physical tree', async () => {
      await runtime.metadata.drain();
      const first = 'Observatory', second = 'River expedition';
      const folder = join(media, first + ' (2026)');
      await mkdir(folder);
      await copyFile(filename, join(folder, first + ' (2026).mp4'));
      await writeFile(join(folder, 'movie.nfo'), '<movie><title>Observatory</title><year>2026</year></movie>');
      await copyFile(filename, join(photos, second + '.mp4'));
      async function matches(title) {
        const reply = await fetch(address + '/Items?' + new URLSearchParams({
          Recursive: 'true', SearchTerm: title, MediaTypes: 'Video',
        }), { headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
        assert.equal(reply.status, 200);
        const page = await reply.json();
        return page.Items.filter(item => item.Name === title);
      }
      async function scan(name) {
        const index = await reopenedAdmin.loadAdminState('libraries');
        const detail = await reopenedAdmin.loadAdminState(index.pages.find(row => row.label === name).value);
        const page = detail.pages.find(row => row.value.endsWith(':refresh'));
        const form = await reopenedAdmin.loadAdminState(page.value);
        assert.ok(validateUiSchema(form.schema).valid);
        assert.equal(form.values.refreshMode, 'scan');
        const send = () => reopenedAdmin.performAdminAction('queueRefresh', { refreshMode: 'scan' }, form.baselineSnapshot);
        assert.equal((await send()).outcome, 'completed');
        await assert.rejects(send(), /configuration-changed/);
        await runtime.metadata.drain();
      }
      assert.equal((await matches(first)).length, 0);
      assert.equal((await matches(second)).length, 0);
      await scan('Movies');
      assert.equal((await matches(first)).length, 1);
      assert.equal((await matches(second)).length, 0);
      await scan('Pictures');
      assert.equal((await matches(second)).length, 1);
      assert.equal((await matches(first)).length, 1);
    });
    await release('administrator session', () => reopenedAdmin.signOut(), runtime, database);
    await release('backup authorization check', async () => {
      const response = await fetch(address + '/Backup', {
        headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
      });
      assert.equal(response.status, 200);
      assert.ok(Array.isArray(await response.json()));
    }, runtime, database);
  } finally { await release('viewer session', () => catalog.signOut(), runtime, database); }
});
