import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { beginDeviceSignIn, connectCatalog, connectSource, playbackTypes, restoreSource } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { makeLibraryAudioFixture, sidecarTitle } from './library-audio-fixture.mjs';
import { musicProfiles } from '../../packages/app-state/src/music-playback.ts';
import { timelineFrame } from '../../packages/app-state/src/timeline.ts';

async function listen(t, server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return `http://127.0.0.1:${server.address().port}`;
}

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
  const root = await mkdtemp(join(tmpdir(), 'mm-library-integration-'));
  let runtime, database;
  t.after(async () => {
    try { await runtime?.close(); } finally {
      try { await dropPostgresTestDatabase(database); } finally { await rm(root, { recursive: true, force: true }); }
    }
  });
  const media = join(root, 'media'), title = 'Library playback', dir = join(media, title + ' (2026)');
  await mkdir(dir, { recursive: true });
  const sidecars = await makeLibraryAudioFixture(media);
  const music = join(root, 'music'), album = join(music, 'Test Orchestra', 'Live');
  await mkdir(album, { recursive: true });
  const trackTitle = 'Clock change';
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=5',
    '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=11',
    '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[out]', '-map', '[out]', '-ac', '2', '-c:a', 'flac',
    '-metadata', 'title=' + trackTitle, '-metadata', 'artist=Test Orchestra', '-metadata', 'album=Live',
    join(album, trackTitle + '.flac')]);
  const filename = join(dir, title + ' (2026).mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=128x72:rate=4',
    '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:v', '-map_chapters', '1', '-t', '60', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', '-movflags', '+faststart', filename], {
    input: [';FFMETADATA1', '[CHAPTER]', 'TIMEBASE=1/1', 'START=0', 'END=30', 'title=Opening',
      '[CHAPTER]', 'TIMEBASE=1/1', 'START=30', 'END=60', 'title=Finale'].join('\n'),
  });
  await writeFile(join(dir, 'movie.nfo'), '<movie><title>Library playback</title><year>2026</year><plot>A library integration fixture.</plot></movie>');
  const mkvTitle = 'Container playback', mkvDir = join(media, mkvTitle + ' (2026)');
  await mkdir(mkvDir);
  const mkvFile = join(mkvDir, mkvTitle + ' (2026).mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', filename, '-f', 'lavfi', '-i', 'sine=frequency=480',
    '-f', 'lavfi', '-i', 'sine=frequency=960', '-f', 'srt', '-i', 'pipe:0', '-map', '0:v:0', '-map', '1:a:0', '-map', '2:a:0',
    '-map', '3:s:0', '-c:v', 'copy', '-c:a', 'aac', '-c:s', 'srt', '-metadata:s:a:0', 'language=eng', '-disposition:a:0', 'default',
    '-metadata:s:a:1', 'language=fra', '-disposition:a:1', '0', '-t', '60', mkvFile],
  { input: '1\n00:00:00,000 --> 00:01:00,000\nLibrary dialogue\n' });
  await writeFile(join(mkvDir, 'movie.nfo'), '<movie><title>Container playback</title><year>2026</year></movie>');
  const delegatedTitle = 'Delegated playback', delegatedLibrary = join(root, 'delegated-library');
  const delegatedFile = join(root, 'delegated.mkv');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-i', mkvFile, '-map', '0:v', '-map', '0:a', '-c', 'copy', '-cluster_time_limit', '1000', delegatedFile]);
  const remoteBytes = await readFile(delegatedFile);
  const upstreamReads = [];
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
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), remoteBytes.length - 1) : remoteBytes.length - 1;
    if (start > end) return res.writeHead(416, { 'Content-Range': `bytes */${remoteBytes.length}` }).end();
    const headers = { 'Content-Type': 'video/x-matroska', 'Accept-Ranges': 'bytes', 'Content-Length': end + 1 - start, ETag: '"delegated-fixture"' };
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
  const secret = randomUUID(), sealing = randomUUID();
  const proxy = await listen(t, createNodeProxyServer({ env: {
    PROXY_SIGNING_SECRET: secret, PROXY_SEALING_SECRET: sealing, ALLOW_PRIVATE_UPSTREAM: true,
  } }));
  const storageConfiguration = await writeLocalFixtureStorage(join(root, 'storage.json'), media);
  const storage = JSON.parse(await readFile(storageConfiguration, 'utf8'));
  storage.instances.push({ id: 'music-fixture', type: 'local', config: { root: music, writable: true } });
  storage.mounts.push({ path: '/music-fixture', instanceId: 'music-fixture', root: '/', capabilities: {} });
  storage.prefixes.push({ ...storage.prefixes[0], identityRoot: music, accessRoot: '/music-fixture' });
  storage.instances.push({ id: 'media-alist', type: 'alist', config: { baseUrl: origin } });
  storage.mounts.push({ path: '/media-alist', instanceId: 'media-alist', root: '/', capabilities: {},
    streamDelivery: [{ pathPrefix: '/', mode: 'redirect-proxy' }] });
  storage.prefixes.push({ identityRoot: delegatedLibrary, accessRoot: '/media-alist',
    style: process.platform === 'win32' ? 'windows' : 'posix', caseSensitive: process.platform !== 'win32',
    returnAccess: 'The configured test library serves its Matroska file through AList.' });
  await writeFile(storageConfiguration, JSON.stringify(storage));
  database = await createPostgresTestDatabase(null, 'client_library');
  runtime = await createTestRuntime({ database, importedMarkerReader: true, serverId: randomUUID().replaceAll('-', ''),
    programDataPath: join(root, 'program'), configurationDirectoryPath: join(root, 'config'), storageConfiguration,
    environment: { ...process.env, MEDIAMANAGER_STREAM_PROXY_URL: proxy,
      MEDIAMANAGER_STREAM_PROXY_SIGNING_SECRET: secret, MEDIAMANAGER_STREAM_PROXY_SEALING_SECRET: sealing },
    onError: error => t.diagnostic(String(error)),
    configuration: { UICulture: 'en-US', IsStartupWizardCompleted: true, MinResumePct: 1, MaxResumePct: 95, MinResumeDurationSeconds: 1 },
  });
  const address = 'http://127.0.0.1:' + runtime.networkHost.listeners.find(listener => listener.scheme === 'http').port;
  const admin = (await runtime.apiKeys.create('Fixture provisioning')).AccessToken;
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
  const scan = waitForLibraryScan(runtime.tasks, { signal: AbortSignal.timeout(90000) });
  await provision('/Library/Refresh');
  const [{ Result }] = await scan;
  assert.equal(Result.Status, 'Completed', Result.ErrorMessage);
  await runtime.metadata.drain();
  async function createViewer(username, audioLanguage) {
    const password = randomUUID();
    const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
    await provision('/Users/' + user.Id + '/Configuration', { ...user.Configuration, AudioLanguagePreference: audioLanguage, PlayDefaultAudioTrack: false });
    return connectCatalog({ address, username, password, deviceId: randomUUID(), version: '1' });
  }
  const catalog = await createViewer('Movie viewer', 'fra');
  try {
    await t.test('an indexed FLAC can switch to a real timed MP3 stream and return to the same edition', async () => {
      const song = (await catalog.browseTracks('', 0)).entries.find(track => track.title === trackTitle);
      assert.ok(song, 'scanned audio track');
      const original = await catalog.prepareTrack(song.id, musicProfiles);
      assert.equal(original.playMethod, 'DirectPlay');
      assert.ok(original.qualities.some(option => option.id === 'mp3:128000'));
      assert.equal(original.qualities.some(option => option.id === 'mp3:320000'), false, 'stereo MP3 ceiling');
      await catalog.update(original.id, 'start', 0, false);
      await catalog.update(original.id, 'stop', 6.125, true);
      const encoded = await catalog.prepareTrack(song.id, musicProfiles,
        { positionMs: 6125, qualityId: 'mp3:128000', mediaSourceId: original.mediaSourceId });
      assert.notEqual(encoded.id, original.id);
      assert.equal(encoded.mediaSourceId, original.mediaSourceId);
      assert.equal(encoded.selectedQualityId, 'mp3:128000');
      assert.equal(encoded.playMethod, 'Transcode');
      assert.equal(encoded.timelineStartMs, 6125);
      const rate = [...new URL(encoded.url).searchParams].find(([key]) => key.toLowerCase() === 'audiobitrate');
      assert.equal(Number(rate?.[1]), 128000);
      const response = await fetch(encoded.url, { signal: AbortSignal.timeout(20000) });
      assert.equal(response.status, 200);
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'],
        { input: Buffer.from(await response.arrayBuffer()), maxBuffer: 2 * 1024 * 1024 });
      const duration = pcm.length / 96000;
      assert.ok(Math.abs(duration - 9.875) < 0.15, 'MP3 duration ' + duration);
      let cycles = 0;
      for (let i = 24000; i < 120000; i += 2)
        if (pcm.readInt16LE(i) <= 0 && pcm.readInt16LE(i + 2) > 0) cycles++;
      assert.ok(Math.abs(cycles - 880) <= 3, 'expected the second passage, measured ' + cycles + ' Hz');
      await catalog.update(encoded.id, 'start', 6.125, false);
      await catalog.update(encoded.id, 'stop', 8, true);
      const tail = await catalog.prepareTrack(song.id, musicProfiles,
        { positionMs: 14500, qualityId: 'mp3:96000', mediaSourceId: original.mediaSourceId });
      assert.equal(tail.timelineStartMs, 11000);
      const tailResponse = await fetch(tail.url, { signal: AbortSignal.timeout(20000) });
      assert.equal(tailResponse.status, 200);
      const last = execFileSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'],
        { input: Buffer.from(await tailResponse.arrayBuffer()) });
      assert.ok(Math.abs(last.length / 96000 - 5) < 0.15, 'seek clamp must be reflected in the timeline origin');
      await catalog.update(tail.id, 'stop', 14.5, true);
      const resumed = await catalog.prepareTrack(song.id, musicProfiles,
        { positionMs: 14500, qualityId: 'original', mediaSourceId: original.mediaSourceId });
      assert.equal(resumed.mediaSourceId, original.mediaSourceId);
      assert.equal(resumed.playMethod, 'DirectPlay');
      await catalog.update(resumed.id, 'stop', 8, true);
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
    } finally { await paired.signOut(); }

    const [mkv] = (await catalog.browse(mkvTitle, 0)).entries;
    assert.equal(mkv.title, mkvTitle);
    const transcoded = await catalog.prepare(mkv.id, 0, playbackTypes, false);
    assert.equal(transcoded.isHls, true);
    assert.equal(transcoded.extension, 'm3u8');
    const master = await fetch(transcoded.url);
    assert.equal(master.status, 200);
    assert.match(await master.text(), /#EXTM3U/);
    await catalog.update(transcoded.id, 'stop', 0, true);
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
    execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:size=320x180',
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
    assert.equal(movie.position, 0);
    assert.equal(movie.duration, 60);
    assert.deepEqual(movie.chapters, [{ start: 0, title: 'Opening' }, { start: 30, title: 'Finale' }]);
    assert.deepEqual((await catalog.browse('', 0, true)).entries, []);
    const stream = await catalog.prepare(movie.id, 0, playbackTypes);
    const response = await fetch(stream.url, { headers: { Range: 'bytes=8-47' } });
    assert.equal(response.status, 206);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), (await readFile(filename)).subarray(8, 48));
    await catalog.update(stream.id, 'start', 0, false);
    await catalog.update(stream.id, 'progress', 12.5, true);
    await catalog.update(stream.id, 'stop', 21.75, true);
    const saved = await catalog.details(movie.id);
    assert.equal(saved.position, 21.75);
    const continuing = await catalog.browse('', 0, true);
    assert.deepEqual(continuing.entries.map(item => [item.id, item.position]), [[movie.id, saved.position]]);
    const resumed = await catalog.prepare(movie.id, saved.position, playbackTypes);
    assert.notEqual(resumed.id, stream.id);
    await catalog.update(resumed.id, 'start', saved.position, false);
    await catalog.update(resumed.id, 'stop', 24, true);
    const other = await createViewer('Second viewer', 'eng');
    try {
      assert.equal((await other.prepare(mkv.id, 0, playbackTypes, true)).audioIndex, 1);
      assert.equal((await other.details(movie.id)).position, 0);
      assert.deepEqual((await other.browse('', 0, true)).entries, []);
      const separate = await other.prepare(movie.id, 0, playbackTypes);
      await other.update(separate.id, 'start', 0, false);
      await other.update(separate.id, 'stop', 15, true);
      assert.equal((await other.details(movie.id)).position, 15);
    } finally { await other.signOut(); }
    assert.equal((await catalog.details(movie.id)).position, 24);
    const final = await catalog.prepare(movie.id, 24, playbackTypes);
    await catalog.update(final.id, 'start', 24, false);
    await catalog.update(final.id, 'stop', movie.duration, true);
    assert.equal((await catalog.details(movie.id)).position, 0);
    assert.deepEqual((await catalog.browse('', 0, true)).entries, []);
    const [remote] = (await catalog.browse(delegatedTitle, 0)).entries;
    assert.equal(remote?.title, delegatedTitle);
    const negotiated = await catalog.prepare(remote.id, 0, playbackTypes, true);
    assert.equal(negotiated.streamStripStats.deliveryMode, 'redirect-proxy');
    assert.ok(negotiated.matroskaWindows);
    const raw = await fetch(negotiated.url, { headers: { Range: 'bytes=8-47' } });
    assert.equal(new URL(raw.url).origin, proxy);
    assert.deepEqual(Buffer.from(await raw.arrayBuffer()), remoteBytes.subarray(8, 48));
    const windows = await openMatroskaWindows({ descriptor: negotiated.matroskaWindows, audioIndices: negotiated.audioIndices,
      selectedAudioIndex: negotiated.audioIndex, signal: t.signal });
    assert.ok(windows, 'The client must read the real Matroska Cues through the external proxy');
    const io = windows.createLoader(class {});
    try {
      assert.equal(await io.open(), 0);
      assert.equal(await io.size(), BigInt(remoteBytes.length));
      const buffer = Buffer.alloc(32768);
      const readsBeforeWindows = upstreamReads.length;
      let total = 0;
      while (total < remoteBytes.length) {
        const n = await io.read(buffer);
        assert.ok(n > 0);
        total += n;
      }
      assert.equal(total, remoteBytes.length);
      assert.ok(upstreamReads.length > readsBeforeWindows);
      assert.equal(windows.stats().deliveryMode, 'redirect-proxy');
      assert.equal(windows.stats().strippedTracks, 1);
      assert.ok(windows.stats().strippedBytes > 0);
    } finally { await io.stop(); }
    const stale = await fetch(raw.url, { headers: { Range: 'bytes=8-47', 'If-Range': '"other-edition"' } });
    assert.equal(stale.status, 502);
    await stale.body?.cancel();
    const eof = await fetch(raw.url, { headers: { Range: 'bytes=' + remoteBytes.length + '-' } });
    assert.equal(eof.status, 416);
    assert.equal(eof.headers.get('Content-Range'), 'bytes */' + remoteBytes.length);
    assert.equal((await eof.arrayBuffer()).byteLength, 0);
    for (const fault of ['misaligned', 'false-eof']) {
      prefixFault = fault;
      const retry = await openMatroskaWindows({ descriptor: negotiated.matroskaWindows, audioIndices: negotiated.audioIndices,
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
    await catalog.update(negotiated.id, 'stop', 0, true);

    const adminContext = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
      storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'admin-backup') };
    const adminSession = await connectSource({ address, loginMethod: 'api-key', apiKey: admin }, adminContext);
    assert.equal(adminSession.accountKind, 'admin-api-key');
    assert.equal(adminSession.playable, false);
    assert.equal(adminSession.realtime, undefined);
    const reopenedAdmin = await restoreSource(adminContext);
    assert.equal(reopenedAdmin.serverId, adminSession.serverId);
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
    const policyChange = { 'policy.EnableMediaPlayback': true };
    await assert.rejects(reopenedAdmin.saveAdminState(policyChange, changedAccount.baselineSnapshot), /lyric-permission-required/);
    await reopenedAdmin.saveAdminState({ ...policyChange, 'policy.EnableLyricManagement': 'allow' }, changedAccount.baselineSnapshot);
    const storedViewer = await runtime.users.getUser(catalog.userId);
    const { permissionNames } = await load('src/users/native.js');
    assert.equal(storedViewer.Permissions.find(row => row.Kind === permissionNames.indexOf('EnableLyricManagement')).Value, true);
    const encoder = await reopenedAdmin.loadAdminState('encoding');
    assert.equal(encoder.schema.sections[0].fields.find(field => field.id === 'HardwareAccelerationType').kind, 'select');
    const tasks = await reopenedAdmin.loadAdminState('tasks');
    assert.ok(tasks.pages.length > 0);
    const task = await reopenedAdmin.loadAdminState(tasks.pages[0].value);
    assert.ok(Array.isArray(JSON.parse(task.values.Triggers)));
    const settings = await reopenedAdmin.loadAdminState();
    const edited = await reopenedAdmin.saveAdminState({ ServerName: 'Validated library' }, settings.baselineSnapshot);
    assert.equal(edited.values.ServerName, 'Validated library');
    assert.equal(edited.baselineSnapshot.configuration.UICulture, settings.baselineSnapshot.configuration.UICulture);
    const deliveryField = 'streamDelivery./media-alist';
    const deliveryRules = [...edited.values[deliveryField], { path: '/test-fixture', value: 'server' }];
    const configured = await reopenedAdmin.saveAdminState({ [deliveryField]: deliveryRules }, edited.baselineSnapshot);
    assert.deepEqual(configured.values[deliveryField], deliveryRules);
    assert.deepEqual(await reopenedAdmin.performAdminAction('createBackup', { Database: false }),
      { outcome: 'completed', message: 'Backup created.' });
    const afterBackup = await reopenedAdmin.loadAdminState();
    assert.match(afterBackup.values.archive, /^jellyfin-backup-.*\.zip$/);
    await reopenedAdmin.signOut();
    assert.equal((await fetch(address + '/Backup', {
      headers: { Authorization: 'MediaBrowser Token="' + admin + '"' },
    })).status, 200);
  } finally { await catalog.signOut(); }
});
