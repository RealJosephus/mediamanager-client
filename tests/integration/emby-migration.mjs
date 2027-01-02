import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, realpath, rm, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { chromium } from 'playwright';
import { createMemoryBackend, createScopedStorage, defaultValuesForSchema, pluginInputValues,
  validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { beginConnectionFlow } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { migrationServer, privateWatchHistory, verifyRemoval } from './migration-server.mjs';
import { metadataScreen, resumeMovie, reviewLine, setupScreen } from './setup-screens.mjs';
import { librarySettings } from '../browser/library-controls.mjs';
import { watchHandoff } from './handoff-space.mjs';
import { artworkSamples, assertArtwork } from './artwork.mjs';
import { nativeEmby } from './native-emby.mjs';
import { probeVobSub } from './library-vobsub.mjs';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

const image = 'emby/embyserver:latest';
// Keep identifiers, paths, account settings and raw comparison data in
// the private report. A field and status are enough to locate a regression.
function issueSummary(report) {
  const fields = new Set(['type', 'system root', 'ParentId', 'identity', 'Data', 'Images', 'ProviderIds',
    'LockedFields', 'user/key', 'PhysicalFolders', 'Chapters3.MarkerType', 'Chapters3.MarkerMetadata',
    'SortName', 'ForcedSortName', 'OriginalTitle', 'Streams', 'People', 'Providers']);
  const categories = [...new Set(report.issues.map(issue => fields.has(issue.field) ? issue.field : 'other'))];
  return { categories, records: report.sourceRecords, changes: report.changes,
    issueCounts: report.issueCounts, loginReviews: report.loginReviews };
}

function docker(...args) {
  return execFileSync('docker', args, { timeout: 120000, encoding: 'utf8' }).trim();
}
async function visitEmby(root, name, run, info, owner) {
  let token;
  const client = 'MediaBrowser Client="Migration", Device="CI", DeviceId="' + name + '", Version="1"';
  async function request(route, body) {
    const headers = { 'X-Emby-Authorization': client + (token ? ', Token="' + token + '"' : '') };
    if (token) headers['X-Emby-Token'] = token;
    const upload = Buffer.isBuffer(body);
    if (body) headers['Content-Type'] = upload ? 'image/png' : 'application/json';
    const response = await fetch(root + route, { headers, signal: AbortSignal.timeout(10000),
      method: body === undefined ? 'GET' : 'POST', body: upload ? body.toString('base64') : JSON.stringify(body) });
    assert.ok(response.ok, route + ' returned ' + response.status);
    if (route === 'Users/AuthenticateByName') {
      const result = await response.json();
      token = result.AccessToken;
      assert.ok(token);
      return result.User;
    }
    return response;
  }
  if (info) {
    await run(request, info);
    // The last account checked by the scenario is a reader. A second
    // sign-in on this device can retire the earlier administrator session.
    const user = await request('Users/AuthenticateByName', owner);
    assert.equal(user.Policy.IsAdministrator, true);
    await request('System/Shutdown', {});
    return;
  }
  for (let attempt = 0; attempt < 90; attempt++) {
    const ready = await request('System/Info/Public').catch(() => undefined);
    if (ready) return run(request, await ready.json());
    await sleep(500);
  }
  assert.fail('Emby did not open the isolated volume.');
}

async function withEmby(folder, run, { movies, artwork, mediaPath, native, owner }, mount = '/config/metadata') {
  const name = 'exchange-' + randomUUID();
  if (native) return native(folder, (root, info) => visitEmby(root, name, run, info, owner));
  docker('run', '-d', '--rm', '--name', name, '-p', '127.0.0.1::8096', '--mount', 'type=bind,source=' + folder + ',target=/config',
    ...movies ? ['--mount', 'type=bind,source=' + movies + ',target=' + mediaPath + ',readonly'] : [],
    ...artwork ? ['--mount', 'type=bind,source=' + artwork + ',target=' + mount] : [],
    '--env', 'UID=' + process.getuid(), '--env', 'GID=' + process.getgid(), image);
  try {
    const root = 'http://' + docker('port', name, '8096/tcp') + '/emby/';
    return await visitEmby(root, name, run);
  } finally {
    docker('stop', '--time', '60', name);
    await verifyRemoval(docker, name);
  }
}

function managerImage(t) {
  const runtime = execFileSync('docker', ['build', '--quiet', '-'], {
    encoding: 'utf8', timeout: 180000, input: [
      'FROM node:24.16.0-bookworm-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core',
      '',
    ].join('\n'),
  }).trim();
  assert.match(runtime, /^sha256:[a-f0-9]{64}$/);
  t.diagnostic('MediaManager container runtime ' + runtime);
  return runtime;
}

function screens(t, folder) {
  const output = process.env.MM_SETUP_SCREENSHOTS;
  if (!output) return;
  process.env.MM_SETUP_SCREENSHOTS = join(output, folder);
  t.after(() => { process.env.MM_SETUP_SCREENSHOTS = output; });
}

if (process.env.MM_EMBY_DEPLOYMENT === 'native') {
  for (const [label, release] of [['fixed', process.env.MEDIAMANAGER_EMBY_ALTERNATE_ROOT],
    ['latest', process.env.MEDIAMANAGER_EMBY_REFERENCE_ROOT]]) {
    for (const docker of [false, true]) {
      const manager = docker ? 'docker' : 'native';
      test('native Emby ' + label + ' hands off to ' + manager + ' MediaManager and reopens its returned catalog',
        { timeout: 420000 }, async t => {
          assert.ok(release, label + ' Emby installation is required');
          screens(t, label + '-' + manager);
          await roundTrip(t, true, docker ? managerImage(t) : undefined, false, release);
        });
    }
  }
} else {
  test('the selected server imports stopped Emby data and returns it to a new official container',
    { timeout: 300000 }, t => roundTrip(t, false));
  test('an Emby movie keeps its NFO, poster and playback position through the wizard, playback and return to Emby',
    { timeout: 300000 }, t => roundTrip(t, true));
  for (const separate of [false, true]) test(separate
    ? 'recreated containers report a separate volatile artwork volume throughout both Emby handoffs'
    : 'recreated Emby and MediaManager containers share artwork and remap read-only movies across both handoffs',
    { timeout: 420000 }, async t => {
      screens(t, separate ? 'docker-two-volumes' : 'docker');
      await roundTrip(t, true, managerImage(t), separate);
    });
}

const filmTitle = 'Crête & Soleil';
const originalTitle = 'La crête en hiver';
const revisedTitle = 'La crête en hiver · édition longue';
const revisedSort = 'Hiver 03 · Crête';
const imdbId = 'tt0000510';
const plot = 'A winter walk above the lake.';
const startingTicks = 120 * 10_000_000;
const returningTicks = 150 * 10_000_000;
async function createFilm(movies, bitmapWork) {
  const folder = join(movies, 'Winter (2026)');
  await mkdir(folder, { recursive: true });
  const film = join(folder, 'Winter (2026).webm'), nfo = join(folder, 'movie.nfo');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=320x180:rate=6',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-t', '360', '-c:v', 'libvpx', '-deadline', 'realtime',
    '-cpu-used', '5', '-b:v', '128k', '-g', '12', '-c:a', 'libopus', film]);
  await writeFile(nfo, '\ufeff<?xml version="1.0" encoding="UTF-8"?>\r\n<movie><title>Crête &amp; Soleil</title>' +
    '<originaltitle>' + originalTitle + '</originaltitle><imdbid>' + imdbId + '</imdbid><mpaa>PG</mpaa>' +
    '<year>2026</year><plot>' + plot + '</plot><lockdata>true</lockdata><extra keep="true">private</extra></movie>\r\n');
  const captions = join(folder, 'Winter (2026).eng.srt');
  await writeFile(captions, '1\r\n00:01:59,000 --> 00:02:12,000\r\nAbove the lake.\r\n\r\n' +
    '2\r\n00:02:29,000 --> 00:02:42,000\r\nOver the ridge.\r\n');
  const files = [film, nfo, captions];
  if (bitmapWork) {
    const english = join(bitmapWork, 'dialogue.sup'), french = join(bitmapWork, 'commentary.sup');
    await writeFile(english, presentationGraphics());
    await writeFile(french, presentationGraphics({ x: 120, y: 120 }));
    const idx = join(folder, 'Winter (2026).idx'), sub = join(folder, 'Winter (2026).sub');
    await writeBilingualVobSub(english, french, idx, sub);
    files.push(idx, sub);
  }
  return files;
}

const dvdCodec = /^(?:dvd_?sub(?:title)?|vobsub)$/iu;
function bitmapStreams(tracks) {
  return tracks.filter(track => track.IsExternal && track.Type === 'Subtitle' && dvdCodec.test(track.Codec))
    .map(({ Index, Language, Codec }) => ({ Index, Language, Codec }));
}

function embyBitmapCatalog(item) {
  const source = bitmapStreams(item.MediaSources[0].MediaStreams ?? item.MediaStreams);
  const listing = item.MediaStreams && bitmapStreams(item.MediaStreams);
  assert.ok(source.length > 0, 'Emby did not publish the external VobSub pair');
  return { source, listing };
}

function storedBitmapTracks(db, moviePath) {
  const records = db.prepare(`SELECT s.StreamIndex, s.Language, s.Codec
    FROM MediaStreams2 s JOIN MediaItems m ON m.Id = s.ItemId
    WHERE m.Path = ? AND s.StreamType = 3 AND s.IsExternal = 1 ORDER BY s.StreamIndex`).all(moviePath);
  return records.filter(row => dvdCodec.test(row.Codec));
}

async function verifyBitmapStreams(request, item, tracks, packets) {
  assert.deepEqual(bitmapStreams(item.MediaSources[0].MediaStreams), tracks);
  assert.deepEqual(bitmapStreams(item.MediaStreams), tracks);
  assert.equal(new Set(tracks.map(track => track.Index)).size, tracks.length);
  const source = item.MediaSources[0].Id;
  assert.ok(source);
  for (const [position, track] of tracks.entries()) {
    assert.ok(Number.isInteger(track.Index) && track.Index >= 0);
    const response = await request('Videos/' + item.Id + '/' + source + '/Subtitles/' + track.Index + '/0/Stream.dvdsub');
    assert.equal(response.status, 200);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.deepEqual(probeVobSub('pipe:0', bytes), [packets[position]]);
  }
}

// Emby can publish a single catalog entry for the whole IDX. Compare that
// entry across handoffs before asking the new server to probe the files.
// Only the probe is expected to enumerate every language in the index.
async function verifyProbedSubtitles(base, login, id, packets, signal) {
  const headers = { Authorization: 'MediaBrowser Token="' + login.AccessToken + '"' };
  const request = async (route, method = 'GET') => {
    const response = await fetch(base + '/' + route, { headers, method, signal });
    assert.ok(response.ok, 'Subtitle probe request returned ' + response.status);
    return response;
  };
  const query = new URLSearchParams({ UserId: login.User.Id, Ids: id, Recursive: 'true', Fields: 'Etag,MediaSources,MediaStreams' });
  const read = async () => {
    const { Items } = await (await request('Items?' + query)).json();
    assert.equal(Items.length, 1);
    assert.equal(Items[0].Id, id);
    assert.ok(Items[0].Etag);
    return Items[0];
  };
  const before = await read();
  const response = await request('Items/' + id + '/Refresh?metadataRefreshMode=FullRefresh&imageRefreshMode=None&replaceAllMetadata=false', 'POST');
  assert.equal(response.status, 204);
  for (let attempt = 0; attempt < 75; attempt++) {
    const item = await read();
    const tracks = bitmapStreams(item.MediaSources[0].MediaStreams);
    if (item.Etag !== before.Etag && tracks.length === packets.length) {
      assert.deepEqual(tracks.map(track => track.Language?.slice(0, 2)), ['en', 'fr']);
      await verifyBitmapStreams(request, item, tracks, packets);
      return;
    }
    if (attempt === 74) assert.fail('Expected a new item revision with both probed VobSub languages, got ' +
      JSON.stringify({ changed: item.Etag !== before.Etag, tracks }));
    await sleep(400, undefined, { signal });
  }
}
async function movieItem(request, user) {
  for (let attempt = 0; attempt < 75; attempt++) {
    const response = await request('Items?' + new URLSearchParams({ UserId: user.Id, Recursive: 'true',
      IncludeItemTypes: 'Movie', Fields: 'Overview,Path,MediaSources,MediaStreams', EnableUserData: 'true' }));
    const { Items } = await response.json();
    const film = Items.find(item => item.Name === filmTitle && item.MediaSources?.some(source => source.RunTimeTicks > startingTicks));
    if (film) {
      assert.equal(film.Overview, plot);
      assert.ok([...(film.MediaStreams ?? []), ...film.MediaSources.flatMap(source => source.MediaStreams ?? [])]
        .some(stream => stream.Type === 'Subtitle' && stream.IsExternal), 'Missing external subtitle');
      return film;
    }
    if (attempt === 74) assert.fail('Movie scan returned ' + JSON.stringify(Items.map(({ Name, Path }) => ({ Name, Path }))));
    await sleep(400);
  }
}
async function filmMetadata(request, user, item, edited, locked = edited) {
  const detail = await (await request('Users/' + user.Id + '/Items/' + item.Id)).json();
  assert.equal(detail.Id, item.Id);
  assert.equal(detail.Name, filmTitle);
  assert.equal(detail.OriginalTitle, edited ? revisedTitle : originalTitle);
  if (edited) assert.equal(detail.ForcedSortName, revisedSort);
  else assert.notEqual(detail.ForcedSortName, revisedSort);
  assert.equal(detail.Overview, plot);
  assert.equal(detail.ProductionYear, 2026);
  assert.equal(detail.OfficialRating, 'PG');
  assert.equal(detail.ProviderIds.Imdb, imdbId);
  assert.equal(detail.LockData, true);
  assert.deepEqual((detail.LockedFields ?? []).toSorted(), locked ? ['Name', 'Overview'] : []);
}

async function editFilm(page, step, request, user, item) {
  const previous = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 640 });
  const sheet = page.locator('.detail-sheet[open]');
  await sheet.getByRole('button', { name: 'Edit metadata', exact: true }).click();
  const panel = page.locator('.admin-panel');
  const original = panel.getByLabel('Original title', { exact: true });
  assert.equal(await original.inputValue(), originalTitle);
  await original.fill(revisedTitle);
  await panel.getByLabel('Sort title', { exact: true }).fill(revisedSort);
  await panel.locator('.admin-picker button').click();
  await page.getByRole('option', { name: 'Metadata settings', exact: true }).click();
  assert.equal(await panel.getByRole('switch', { name: 'Lock metadata' }).getAttribute('aria-checked'), 'true');
  await panel.getByRole('button', { name: /^Locked fields/ }).click();
  for (const name of ['Title', 'Overview']) {
    const option = page.getByRole('option', { name, exact: true });
    await option.click();
    assert.equal(await option.getAttribute('aria-selected'), 'true');
  }
  await page.getByRole('button', { name: 'Apply', exact: true }).click();
  await panel.getByRole('button', { name: 'Apply to this section', exact: true }).click();
  // The settings section commits the locks alone. The pending title must
  // survive the new revision until the user confirms it on exit.
  const pending = panel.getByRole('region', { name: 'Review changes' });
  await pending.getByRole('status').filter({ hasText: 'Section saved. Other changes are still pending.' }).waitFor();
  assert.equal(await panel.getByText('Changes saved.', { exact: true }).count(), 0);
  assert.equal(await pending.getByRole('button', { name: /^Apply/ }).count(), 0);
  await pending.getByRole('button', { name: 'Original title', exact: true }).waitFor();
  await pending.getByRole('button', { name: 'Sort title', exact: true }).waitFor();
  assert.equal(await pending.getByRole('listitem').count(), 2);
  await filmMetadata(request, user, item, false, true);
  await setupScreen(page, step + '-field-locks', 'Review saved field locks');
  await panel.locator('.mm-topbar-end').getByRole('button', { name: 'Back to library' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Save changes before leaving?' });
  await confirm.getByRole('button', { name: 'Apply changes', exact: true }).click();
  await panel.waitFor({ state: 'detached' });
  await sheet.getByRole('heading', { name: filmTitle, exact: true }).waitFor();
  await filmMetadata(request, user, item, true);
  await page.setViewportSize(previous);
}

async function imagePixels(request, path, width, height) {
  const response = await request(path + '?format=Png');
  assert.match(response.headers.get('content-type'), /^image\//iu);
  const ppm = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1',
    '-threads', '1', '-pix_fmt', 'rgb24', '-c:v', 'ppm', '-f', 'image2pipe', 'pipe:1'],
    { input: Buffer.from(await response.arrayBuffer()) });
  const header = Buffer.from('P6\n' + width + ' ' + height + '\n255\n');
  assert.equal(ppm.subarray(0, header.length).toString('ascii'), header.toString('ascii'), path + ' changed dimensions');
  assert.equal(ppm.length, header.length + width * height * 3);
  return ppm.subarray(header.length);
}
async function posterPixels(request, film) {
  return imagePixels(request, 'Items/' + film.Id + '/Images/Primary', 240, 360);
}
// Check the public index, decoded original and a scaled copy at the same
// URL before and after the edit. The original Emby API can omit ImageTag.
async function backdrops(request, film, expected) {
  const path = 'Items/' + film.Id + '/Images';
  const entries = (await (await request(path)).json()).filter(row => row.ImageType === 'Backdrop');
  assert.deepEqual(entries.map(row => row.ImageIndex), expected.map((_, i) => i));
  const result = [];
  for (const [i, { color, width, height, pixels }] of expected.entries()) {
    const url = path + '/Backdrop/' + i;
    const row = entries[i];
    if (row.Width || row.Height) assert.deepEqual([row.Width, row.Height], [width, height], url);
    const actual = await imagePixels(request, url, width, height);
    if (pixels) assert.ok(actual.equals(pixels), url + ' changed pixels');
    await assertArtwork(await request(url + '?maxWidth=80&format=Png'), color);
    result.push({ color, width, height, pixels: actual });
  }
  return result;
}
function makePoster(reversed = false) {
  return execFileSync('ffmpeg', ['-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=240x360',
    ...reversed ? ['-vf', 'hflip'] : [], '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'png', 'pipe:1']);
}
async function setEmbyPosition(request, user, item, ticks) {
  const play = { ItemId: item.Id, MediaSourceId: item.MediaSources[0].Id, PlaySessionId: randomUUID(),
    PlayMethod: 'DirectPlay', CanSeek: true, IsPaused: false };
  await request('Sessions/Playing', { ...play, PositionTicks: 0 });
  await request('Sessions/Playing/Progress', { ...play, PositionTicks: ticks });
  await request('Sessions/Playing/Stopped', { ...play, PositionTicks: ticks });
  assert.equal((await movieItem(request, user)).UserData.PlaybackPositionTicks, ticks);
}
async function seedLibrary(request, user, movies) {
  await request('Library/VirtualFolders?name=Movies&collectionType=movies&refreshLibrary=false', {
    LibraryOptions: { PathInfos: [{ Path: movies }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      TypeOptions: [{ Type: 'Movie', MetadataFetchers: [], ImageFetchers: [] }] },
  });
  const scan = async () => (await (await request('ScheduledTasks')).json()).find(task => task.Key === 'RefreshLibrary');
  const previous = (await scan())?.LastExecutionResult?.EndTimeUtc;
  await request('Library/Refresh', {});
  // The movie is queryable before the scan has finished indexing sidecars.
  for (let attempt = 0; attempt < 75; attempt++) {
    const task = await scan();
    const result = task?.LastExecutionResult;
    if (task?.State === 'Idle' && result?.EndTimeUtc && result.EndTimeUtc !== previous) {
      assert.equal(result.Status, 'Completed');
      break;
    }
    if (attempt === 74) assert.fail('Emby library scan did not finish: ' + task?.State);
    await sleep(400);
  }
  const item = await movieItem(request, user);
  await filmMetadata(request, user, item, false);
  await request('Items/' + item.Id + '/Images/Primary', makePoster());
  for (const sample of artworkSamples()) await request('Items/' + item.Id + '/Images/Backdrop', sample);
  const images = await backdrops(request, item, [
    { color: 'red', width: 160, height: 96 }, { color: 'blue', width: 192, height: 128 },
  ]);
  await setEmbyPosition(request, user, item, startingTicks);
  return { id: item.Id, poster: await posterPixels(request, item), images };
}

async function roundTrip(t, populated, runtime, separate = false, release) {
  const cwd = process.env.MEDIAMANAGER_SERVER_ROOT;
  assert.ok(cwd && process.env.MEDIAMANAGER_TEST_POSTGRES);
  const read = file => import(pathToFileURL(resolve(cwd, file)).href);
  const { runEmby } = await read('tools/database/emby.ts');
  const { prepareInstance } = await read('tools/database/prepare-instance.ts');
  const { startProductionInstance } = await read('src/main.js');
  const { PostgresDatabase } = await read('src/database/postgres.js');
  const { dropPostgresTestDatabase } = await read('tests/database/postgres-fixture.ts');
  const { fileHash, inventory } = await read('src/migration/emby/files.js');
  const { assertStoppedEmby, stoppedEmbyReader } = await read('src/migration/emby/handoff.js');
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'mm-emby-')));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const original = join(workspace, 'native'), media = join(workspace, 'media'), returned = join(workspace, 'returned');
  const stoppedCatalogs = { originalLibrary: join(original, 'data/library.db'), originalUsers: join(original, 'data/users.db'),
    setupSeed: join(workspace, 'setup/data/data/jellyfin.db') };
  const deliveredCatalogs = { ...stoppedCatalogs, returnedLibrary: join(returned, 'data/library.db'),
    returnedUsers: join(returned, 'data/users.db') };
  // Keep the native library outside the writable workspace. Its host path
  // must be absent in Docker until the operator maps it to the media mount.
  const movies = release ? await realpath(await mkdtemp(join(tmpdir(), 'mm-native-films-')))
    : populated ? join(workspace, 'movies') : undefined;
  if (release) t.after(async () => {
    await chmod(movies, 0o755);
    await chmod(join(movies, 'Winter (2026)'), 0o755).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rm(movies, { recursive: true, force: true });
  });
  const artwork = populated ? join(workspace, 'artwork/metadata') : undefined;
  if (artwork) await mkdir(artwork, { recursive: true });
  // The host directory backs both containers at their own configured path.
  // Use a real second filesystem without mounting over the runner workspace.
  const artworkSource = separate ? await realpath(await mkdtemp('/dev/shm/mm-emby-')) : artwork;
  if (separate) {
    t.after(() => rm(artworkSource, { recursive: true, force: true }));
    assert.notEqual((await stat(artworkSource)).dev, (await stat(workspace)).dev);
  }
  // Keep the text-only case on every release too. Exercise the original
  // bilingual sidecars on both native releases and the split Docker mounts.
  const bitmap = separate || !!release && !runtime;
  const resources = populated ? await createFilm(movies, bitmap ? workspace : undefined) : [];
  const bitmapIndex = resources.find(file => file.endsWith('.idx'));
  const packets = bitmapIndex && probeVobSub(bitmapIndex);
  if (packets) {
    assert.equal(packets.length, 2);
    assert.notDeepEqual(packets[0], packets[1]);
  }
  if (release) {
    for (const file of resources) await chmod(file, 0o444);
    await chmod(dirname(resources[0]), 0o555);
    await chmod(movies, 0o555);
  }
  const mediaPath = runtime && !release ? '/srv/emby-films' : movies;
  const movieTarget = runtime && release ? '/srv/manager-films' : movies;
  const moviePath = populated && mediaPath + resources[0].slice(movies.length);
  const container = runtime && { image: runtime, movies, movieTarget, artwork, artworkSource, catalogs: [original] };
  let sourceMovie, played, managerId, updatedPoster, reopenedMovie;
  await mkdir(original);
  const native = release && await nativeEmby(t, release, original, artwork);
  const name = 'Owner', oldPassword = randomUUID(), managerPassword = randomUUID(), readerPassword = randomUUID();
  const reviewClient = 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1"';
  async function checkRetiredPassword(url) {
    const response = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: reviewClient },
      body: JSON.stringify({ Username: name, Pw: oldPassword }) });
    assert.equal(response.status, 401, 'MediaManager must not fall back to the original Emby password after a local change');
    await response.body?.cancel();
  }
  const deployment = { movies, artwork: artworkSource, mediaPath, native, owner: { Username: name, Pw: oldPassword } };
  const serverSettings = { ServerName: 'Cinema & TV', UICulture: 'de-DE',
    PreferredMetadataLanguage: 'it', MetadataCountryCode: 'IT' };
  function checkServerSettings(config) {
    for (const [key, value] of Object.entries(serverSettings)) assert.equal(config[key], value, key);
  }
  const choices = { AudioLanguagePreference: 'fr', SubtitleLanguagePreference: 'ja', SubtitleMode: 'Smart',
    PlayDefaultAudioTrack: false, RememberSubtitleSelections: false, EnableNextEpisodeAutoPlay: false };
  function checkPlayback(user) {
    for (const [key, value] of Object.entries(choices)) assert.equal(user.Configuration[key], value, key);
  }
  // Exercise the two independent boundaries on both original Emby builds.
  // A reader may see the film without playing it, or have no library grant.
  const mayBrowse = !runtime;
  const restrictions = { IsAdministrator: false, EnableMediaPlayback: !mayBrowse,
    EnableAllFolders: mayBrowse, EnabledFolders: [], EnableContentDownloading: false, EnableContentDeletion: false };
  let originalId, account, readerId, managerReaderId, managerFilmId;
  const history = privateWatchHistory(t.signal);
  async function checkReaderLibrary(request, reader, filmId) {
    for (const [key, expected] of Object.entries(restrictions)) {
      if (key !== 'EnabledFolders') assert.equal(reader.Policy[key], expected, key);
    }
    if (!mayBrowse) assert.deepEqual(reader.Policy.EnabledFolders ?? [], []);
    const response = await request('Items?' + new URLSearchParams({ UserId: reader.Id,
      IncludeItemTypes: 'Movie', Recursive: 'true', EnableUserData: 'true' }));
    assert.equal(response.status, 200);
    const { Items } = await response.json();
    assert.deepEqual(Items.map(row => row.Id), mayBrowse ? [filmId] : []);
    if (mayBrowse) {
      assert.equal(Items[0].Name, filmTitle);
      assert.equal(Items[0].UserData.IsFavorite, false);
      assert.equal(Items[0].UserData.PlaybackPositionTicks, 0);
    }
  }
  async function checkManagerReader(url, expectedId) {
    const client = 'MediaBrowser Client="Review", Device="CI", DeviceId="reader", Version="1"';
    const login = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: client },
      body: JSON.stringify({ Username: 'Reader', Pw: readerPassword }) });
    assert.equal(login.status, 200);
    const { User, AccessToken } = await login.json();
    assert.equal(User.Id, expectedId);
    assert.equal(User.Policy.IsAdministrator, false);
    checkPlayback(User);
    await history(url, { User, AccessToken }, 'absent');
    if (!populated) return;
    const headers = { Authorization: client + ', Token="' + AccessToken + '"' };
    const request = route => fetch(url + '/' + route, { headers, signal: t.signal });
    await checkReaderLibrary(request, User, managerFilmId);
    // A known movie ID must not bypass either restriction, even for the
    // first byte of a static stream or a playlist before encoding begins.
    for (const path of ['stream?Static=true', 'master.m3u8?MediaSourceId=' + managerFilmId]) {
      const response = await fetch(url + '/Videos/' + managerFilmId + '/' + path,
        { headers: { ...headers, Range: 'bytes=0-0' }, redirect: 'manual', signal: t.signal });
      await response.body?.cancel();
      assert.equal(response.status, mayBrowse ? 403 : 404);
    }
  }
  await withEmby(original, async (request, info) => {
    originalId = info.Id;
    assert.ok(originalId);
    await request('Startup/User');
    await request('Startup/User', { Name: name, Password: oldPassword });
    await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    await request('Startup/Configuration', { UICulture: serverSettings.UICulture });
    await request('Startup/Complete', {});
    account = await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    assert.ok(account.Policy.IsAdministrator);
    // Startup settings cover only a subset of the full dashboard settings.
    // Read back the source before stopping it so we compare persisted values.
    const config = await (await request('System/Configuration')).json();
    await request('System/Configuration', { ...config, ...serverSettings });
    checkServerSettings(await (await request('System/Configuration')).json());
    if (populated) sourceMovie = await seedLibrary(request, account, mediaPath);
    if (packets) {
      sourceMovie.bitmap = embyBitmapCatalog(await movieItem(request, account));
      t.diagnostic('Original Emby VobSub ' + JSON.stringify({ version: info.Version, ...sourceMovie.bitmap, languages: packets.length }));
      assert.ok(sourceMovie.bitmap.source.length <= packets.length);
    }
    const reader = await (await request('Users/New', { Name: 'Reader' })).json();
    readerId = reader.Id;
    await request('Users/' + reader.Id + '/Password', { NewPw: readerPassword });
    if (populated) await request('Users/' + reader.Id + '/Policy', { ...reader.Policy, ...restrictions });
    const signedIn = await request('Users/AuthenticateByName', { Username: 'Reader', Pw: readerPassword });
    assert.equal(signedIn.Id, reader.Id);
    assert.equal(signedIn.Policy.IsAdministrator, false);
    await request('Users/' + readerId + '/Configuration', { ...signedIn.Configuration, ...choices });
    checkPlayback(await (await request('Users/' + readerId)).json());
    if (populated) await checkReaderLibrary(request, signedIn, sourceMovie.id);
  }, deployment);
  // Both stopped generations remain independent of the live artwork volume.
  // Inspect the native pair without creating WAL or shared memory files.
  // The byte inventory includes existing side files even on writable mounts.
  async function readStopped(root, inspect) {
    const reader = await stoppedEmbyReader(root);
    const db = new DatabaseSync(reader.library, { readOnly: true });
    try { return inspect(db); }
    finally { db.close(); await reader.verify(); }
  }
  async function stoppedSnapshot(root) {
    const generation = await assertStoppedEmby(root);
    const files = await inventory(root);
    for (const name of ['data/library.db', 'data/users.db']) assert.ok(files.members[name]);
    if (root === returned) assert.ok(files.members['.mediamanager-exchange/report.json']);
    assert.equal(await assertStoppedEmby(root), generation);
    return { generation, files };
  }
  const initial = await stoppedSnapshot(original);
  if (packets) {
    const stored = await readStopped(original, db => storedBitmapTracks(db, moviePath));
    assert.deepEqual(stored.map(row => row.StreamIndex), sourceMovie.bitmap.source.map(row => row.Index));
    sourceMovie.stored = stored;
  }
  const mediaHashes = () => Promise.all(resources.map(file => fileHash(file)));
  const mediaBefore = await mediaHashes();
  let latest;
  async function checkSources() {
    assert.ok(isDeepStrictEqual(await stoppedSnapshot(original), initial), 'The original Emby installation changed');
    if (latest) assert.ok(isDeepStrictEqual(await stoppedSnapshot(returned), latest), 'The returned Emby installation changed');
    assert.deepEqual(await mediaHashes(), mediaBefore);
  }
  const environment = { ...process.env, MEDIAMANAGER_POSTGRES: process.env.MEDIAMANAGER_TEST_POSTGRES,
    MEDIAMANAGER_INSTANCE: media };
  // Compare actual keys on the stopped installations. Only classifications
  // and counts may leave the test process, even on a failed conversion.
  const savedTitles = new Map();
  async function checkSortTitles(report) {
    const { toBlob } = await read('src/migration/emby/format.js');
    const postgres = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES,
      schema: environment.MEDIAMANAGER_POSTGRES_SCHEMA, deferRuntimeSchemaInitialization: true });
    const columns = ['Id', 'Type', 'Data', 'Name', 'SortName', 'ForcedSortName', 'IsLocked'];
    const rows = await postgres.rows('BaseItems', { columns }).finally(() => postgres.close());
    const flagged = new Set(report.issues.filter(issue => ['SortName', 'ForcedSortName'].includes(issue.field))
      .map(issue => String(issue.id).replaceAll('-', '').toLowerCase()));
    await readStopped(returned, database => {
      const byId = database.prepare('SELECT Name,SortName FROM MediaItems WHERE guid=?');
      const movie = rows.find(row => row.Type === 'MediaBrowser.Controller.Entities.Movies.Movie' && row.Name === filmTitle);
      assert.equal(movie?.ForcedSortName, revisedSort);
      assert.ok(movie.SortName && movie.SortName !== revisedSort);
      assert.equal(flagged.has(movie.Id.replaceAll('-', '').toLowerCase()), false);
      assert.equal(byId.get(toBlob(movie.Id)).SortName, revisedSort);
      savedTitles.set(movie.Id, [movie.Name, movie.SortName, movie.ForcedSortName]);
      const kinds = [];
      for (const row of rows) {
        const view = row.Type === 'MediaBrowser.Controller.Entities.UserView';
        const live = view && JSON.parse(row.Data || '{}').ViewType === 'livetv';
        const label = !!row.ForcedSortName && row.ForcedSortName === row.Name;
        const flaggedSort = flagged.has(row.Id.replaceAll('-', '').toLowerCase());
        if (row.ForcedSortName || flaggedSort) kinds.push({ live, view, label, locked: !!row.IsLocked,
          movie: row.Type === 'MediaBrowser.Controller.Entities.Movies.Movie', flagged: flaggedSort });
        if (!live || !label || row.IsLocked) continue;
        const target = byId.get(toBlob(row.Id));
        assert.ok(target && target.Name === row.Name && target.SortName === row.SortName, 'The returned TV view lost its label or sort key');
        savedTitles.set(row.Id, [row.Name, row.SortName, row.ForcedSortName]);
      }
      t.diagnostic(JSON.stringify({ sortTitles: kinds, flagged: flagged.size }));
    });
  }
  async function checkRestoredTitles() {
    const postgres = await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES,
      schema: environment.MEDIAMANAGER_POSTGRES_SCHEMA, deferRuntimeSchemaInitialization: true });
    try {
      for (const [Id, title] of savedTitles) {
        const [row] = await postgres.rows('BaseItems', { where: { Id }, columns: ['Name', 'SortName', 'ForcedSortName'] });
        assert.ok(row && isDeepStrictEqual([row.Name, row.SortName, row.ForcedSortName], title),
          'Reimport changed a title or its normalized sort key');
      }
    } finally { await postgres.close(); }
  }
  async function currentPort() {
    const xml = await readFile(join(environment.MEDIAMANAGER_INSTANCE, 'config/network.xml'), 'utf8');
    const port = Number(xml.match(/<InternalHttpPort>(\d+)<\/InternalHttpPort>/)?.[1]);
    assert.ok(port > 0);
    return port;
  }
  async function importInBrowser(base, again = false) {
    const prefix = again ? 'emby-return' : populated ? 'emby-movie' : 'emby';
    const destination = again ? 'Second import' : 'Browser import';
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
      page.setDefaultTimeout(15000);
      const steps = page.locator('.connection-steps');
      const button = name => steps.getByRole('button', { name, exact: true });
      const operations = [];
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/Startup/Import' && request.method() === 'POST')
          operations.push(request.postDataJSON().action);
      });
      await page.goto(base);
      await button('Import from Emby').click();
      const sourceType = steps.getByRole('button', { name: /Source.*Emby.*Native installation/ });
      await sourceType.waitFor();
      if (!native) {
        await sourceType.click();
        await page.getByRole('option', { name: 'Docker container' }).click();
      }
      if (container) {
        await steps.getByRole('button', { name: /Destination.*MediaManager.*Native installation/ }).click();
        await page.getByRole('option', { name: 'Docker container' }).click();
      }
      await button('Continue').click();
      const reuse = steps.getByRole('switch', { name: 'Reuse the original metadata folder' });
      if (again) await steps.getByRole('button', { name: /Source.*returned/ }).waitFor();
      assert.equal(await reuse.getAttribute('aria-checked'), 'true');
      if (!populated) await reuse.click(); // Also cover an explicitly independent installation.
      // The native installation declares its absolute MetadataPath. Only
      // the original container requires an operator to locate the bind.
      if (artwork && !again && !native) {
        await steps.getByRole('switch', { name: 'My metadata is in a separate folder' }).click();
        await steps.getByRole('textbox', { name: 'Metadata folder in the workspace' }).fill('artwork/metadata');
        await setupScreen(page, 'emby-movie-volume');
      }
      await steps.getByLabel('New folder', { exact: true }).fill(destination);
      await steps.getByRole('switch', { name: 'The other server is stopped' }).click();
      await setupScreen(page, prefix + '-source');
      const review = [];
      const observe = async response => {
        if (new URL(response.url()).pathname !== '/Startup/Import' || response.request().method() !== 'POST') return;
        const { action } = response.request().postDataJSON();
        const body = await response.json().catch(() => undefined);
        review.push({ action, status: response.status(), problem: body?.problem });
      };
      page.on('response', observe);
      try {
        await button('Review').click();
        await steps.getByRole('heading', { name: /^(Media folders|Review migration)$/ }).waitFor();
        if (container) {
          const path = steps.getByRole('textbox', { name: mediaPath });
          assert.equal(await path.inputValue(), mediaPath);
          await path.fill(movieTarget);
          await setupScreen(page, prefix + '-mount');
          await button('Review').click();
        } else if (await steps.getByRole('heading', { name: 'Media folders', exact: true }).count()) await button('Review').click();
        await steps.getByRole('heading', { name: 'Review migration' }).waitFor();
      } catch (error) {
        t.diagnostic(JSON.stringify({ operations, review, step: (await steps.innerText()).slice(0, 700) }));
        await setupScreen(page, prefix + '-review-blocked', 'Review Emby', '.connection-steps');
        throw error;
      } finally { page.off('response', observe); }
      assert.match(await steps.innerText(), again ? /previous MediaManager password/ : /original Emby account/);
      assert.match(await steps.innerText(), /SQLite · /);
      assert.match(await steps.innerText(), /Metadata · /);
      assert.match(await steps.innerText(), /Before uninstalling/);
      if (populated) {
        assert.match(await steps.innerText(), /Reuse the original metadata folder/);
        assert.match(await steps.innerText(), /No extra copy of the original database or artwork/);
        assert.ok((await steps.innerText()).includes(artwork));
        assert.match(await steps.innerText(), /temporary SQLite database/);
        assert.match(await steps.innerText(), again ? /PostgreSQL setup databases \(2\) · [\d.]+ [KMG]iB/
          : /PostgreSQL setup databases \(1\) · [\d.]+ [KMG]iB/);
        if (!again) assert.doesNotMatch(await steps.innerText(), /Keep the previous PostgreSQL database/);
        if (again) {
          assert.match(await steps.innerText(), /Already on disk\s+PostgreSQL · [\d.]+ [KMG]iB/);
          assert.match(await steps.innerText(), /new schema alongside it/);
        }
        assert.doesNotMatch(await steps.innerText(), /working copy/);
      } else {
        assert.match(await steps.innerText(), /Convert references and preserve original files/);
        assert.match(await steps.innerText(), /Includes the Emby databases and metadata kept for return/);
      }
      assert.equal(await steps.locator('input[type=password]').count(), 0);
      await setupScreen(page, prefix + '-review');
      await steps.locator('details summary').click();
      const details = await steps.innerText();
      assert.match(details, /Storage on this server/);
      assert.match(details, /Storage volume 1\s+Free space · /);
      assert.match(details, /SQLite · File size [^\n]+ · Size on disk /);
      if (again && populated) {
        assert.match(details, /Earlier SQLite catalogs \(1\)/);
        assert.match(details, /Emby · Earlier SQLite catalogs · File size [^\n]+ · Size on disk /);
        assert.doesNotMatch(details, /Unverified catalogs excluded/);
        await reviewLine(page, prefix + '-earlier-catalogs', 'Emby · Earlier SQLite catalogs');
      } else assert.doesNotMatch(details, /Earlier SQLite catalogs/);
      assert.doesNotMatch(details, /MediaManager program folder/);
      if (container) {
        for (const role of ['Program data', 'Configuration', 'SQLite', 'New folder'])
          assert.ok(details.includes(role + ' · Mounted storage'), details);
        assert.doesNotMatch(details, /Container filesystem/);
        if (separate) {
          assert.match(details, /Metadata · Temporary memory/);
          assert.match(details, /Verify persistent storage before removing the program or container/);
          const volumes = details.split(/Storage volume \d+\s+Free space · /).slice(1);
          assert.equal(volumes.length, 2);
          const catalog = volumes.findIndex(row => row.includes('SQLite · File size'));
          assert.notEqual(catalog, -1);
          assert.doesNotMatch(volumes[catalog], /Metadata · File size/);
          assert.match(volumes[1 - catalog], /Metadata · File size/);
        } else {
          assert.match(details, /Metadata · Mounted storage/);
          assert.doesNotMatch(details, /Temporary memory/);
        }
      }
      if (container) assert.ok(details.includes(mediaPath + ' → ' + movieTarget));
      assert.ok(details.includes(artwork ?? join(original, 'metadata')));
      assert.equal(details.includes(join(workspace, destination, 'data/metadata')), !populated);
      if (populated) {
        assert.match(details, /Metadata files · [1-9]\d*/);
        assert.match(details, /Metadata · File size [^\n]+ · Size on disk /);
        assert.match(details, /(?:PNG|JPE?G|WEBP) × [1-9]\d*/);
        assert.match(details, /PostgreSQL needs additional space/);
      }
      await metadataScreen(page, prefix, separate);
      await steps.locator('details summary').click();
      if (populated) await steps.getByRole('switch', { name: /allow only one server/ }).click();
      await steps.getByRole('switch', { name: /I approve a brief outage/ }).click();
      await button('Start migration').click();
      try { await button('Switch and sign in').waitFor({ timeout: 60000 }); }
      catch (error) {
        await setupScreen(page, prefix + '-interrupted');
        const report = await readFile(join(workspace, destination, '.mediamanager-exchange/report.json'), 'utf8').catch(() => undefined);
        if (report) t.diagnostic(JSON.stringify(issueSummary(JSON.parse(report))));
        throw error;
      }
      await setupScreen(page, prefix + '-switch');
      if (populated) {
        const { exists } = await read('src/migration/emby/files.js');
        assert.equal(await exists(join(workspace, destination, '.mediamanager-exchange/origin')), false);
        assert.equal(await exists(join(workspace, destination, 'data/metadata')), false);
        assert.equal(await exists(join(workspace, destination, 'data/data/jellyfin.db')), false);
      }
      assert.ok((await steps.innerText()).includes(new URL(base).port));
      await button('Switch and sign in').click();
      const login = page.getByRole('button', { name: 'Sign in', exact: true });
      await login.waitFor({ timeout: 40000 });
      const target = JSON.parse(await readFile(join(workspace, 'current.json'), 'utf8'));
      assert.equal(target.instancePath, join(workspace, destination));
      assert.match(target.postgresSchema, /^media_[a-f0-9]{32}$/);
      t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({
        connectionString: environment.MEDIAMANAGER_POSTGRES, schema: target.postgresSchema })));
      assert.equal(operations.filter(action => action === 'execute').length, 1);
      assert.equal(operations.filter(action => action === 'activate').length, 1);
      const secret = page.getByLabel('Password', { exact: true });
      assert.equal(await secret.inputValue(), '');
      await page.getByLabel('Username', { exact: true }).fill(name);
      const credential = again ? managerPassword : oldPassword;
      if (again) await checkRetiredPassword(base);
      await secret.fill(credential);
      const [response] = await Promise.all([page.waitForResponse(item =>
        new URL(item.url()).pathname === '/Users/AuthenticateByName' && item.request().method() === 'POST'), login.click()]);
      assert.equal(response.status(), 200);
      const result = await response.json();
      assert.equal(result.User.Name, name);
      assert.equal(result.User.Policy.IsAdministrator, true);
      assert.equal(result.ServerId, (await (await fetch(base + '/System/Info/Public')).json()).Id);
      if (again) await history(base, result, 'restored');
      if (populated) {
        const request = async route => {
          const response = await fetch(base + '/' + route, { headers: { Authorization: 'MediaBrowser Token="' + result.AccessToken + '"' } });
          assert.ok(response.ok, route + ' returned ' + response.status);
          return response;
        };
        const item = await movieItem(request, result.User);
        if (again) assert.equal(item.Id, managerFilmId);
        else managerFilmId = item.Id;
        assert.equal(item.Path, moviePath);
        await filmMetadata(request, result.User, item, again);
        if (packets) {
          assert.deepEqual(probeVobSub(bitmapIndex), packets);
          await verifyBitmapStreams(request, item, sourceMovie.bitmap.source, packets);
        }
        if (container) {
          const definition = JSON.parse(await readFile(target.storageConfigurationPath, 'utf8'));
          assert.equal(definition.prefixes[0].identityRoot, mediaPath);
          assert.deepEqual(definition.instances[0].config, { root: movieTarget, writable: false });
        }
        assert.ok((await posterPixels(request, item)).equals(again ? updatedPoster : sourceMovie.poster), 'The imported poster changed');
        await backdrops(request, item, again ? [sourceMovie.images[1]] : sourceMovie.images);
        if (again) {
          assert.equal(result.ServerId, managerId);
          assert.equal(item.UserData.IsFavorite, true);
          reopenedMovie = { Id: item.Id, Name: item.Name };
        } else managerId = result.ServerId;
        environment.MEDIAMANAGER_INSTANCE = target.instancePath;
        environment.MEDIAMANAGER_POSTGRES_SCHEMA = target.postgresSchema;
        environment.MEDIAMANAGER_STORAGE = target.storageConfigurationPath;
        await page.close();
        played = await resumeMovie(browser, base, credential, result.User, item, again ? returningTicks : startingTicks,
          prefix, {
            caption: again ? 'Over the ridge.' : 'Above the lake.',
            async inspectDetails(tab) {
              const sheet = tab.locator('.detail-sheet[open]');
              await sheet.getByRole('heading', { name: filmTitle, exact: true }).waitFor();
              await sheet.locator('.detail-summary .detail-synopsis').getByText(plot, { exact: true }).waitFor();
              await tab.waitForFunction(() => document.querySelector('.detail-sheet[open] .detail-poster')?.naturalWidth > 0);
              if (!again) {
                await editFilm(tab, prefix, request, result.User, item);
                await backdrops(request, item, sourceMovie.images);
                await sheet.getByRole('button', { name: 'Favorite', exact: true }).click();
              }
              await sheet.getByRole('button', { name: 'Remove from favorites', exact: true }).waitFor();
              await sheet.getByRole('button', { name: /^Subtitles / }).click();
              await tab.getByRole('option', { name: packets ? /\b(?:SRT|SubRip)\b/i : /English|\beng\b|\bSRT\b/i }).click();
            },
          });
        if (!again) {
          const replaced = await fetch(base + '/Items/' + item.Id + '/Images/Primary', { method: 'POST',
            headers: { Authorization: 'MediaBrowser Token="' + result.AccessToken + '"', 'Content-Type': 'image/png' },
            body: makePoster(true).toString('base64') });
          assert.ok(replaced.ok, 'Poster update returned ' + replaced.status);
          updatedPoster = await posterPixels(request, item);
          assert.ok(!updatedPoster.equals(sourceMovie.poster));
          await backdrops(request, item, sourceMovie.images);
          const swap = await fetch(base + '/Items/' + item.Id + '/Images/Backdrop/0/Index?newIndex=1', {
            method: 'POST', headers: { Authorization: 'MediaBrowser Token="' + result.AccessToken + '"' },
          });
          assert.equal(swap.status, 204);
          await backdrops(request, item, sourceMovie.images.toReversed());
        }
      }
      await checkSources();
    } finally { await browser.close(); }
  }
  async function handBackInBrowser(base) {
    const browser = await chromium.launch();
    const tab = await browser.newPage({ locale: 'en-US', viewport: { width: 360, height: 640 } });
    tab.setDefaultTimeout(20000);
    const button = label => tab.getByRole('button', { name: label, exact: true });
    const steps = tab.locator('.connection-steps');
    const requests = [];
    tab.on('request', request => {
      if (new URL(request.url()).pathname === '/System/Migrations' && request.method() === 'POST')
        requests.push(request.postDataJSON().action);
    });
    try {
      await tab.goto(base);
      await tab.getByLabel('Username', { exact: true }).fill(name);
      await tab.getByLabel('Password', { exact: true }).fill(managerPassword);
      await button('Sign in').click();
      await librarySettings(tab, 1).click();
      await tab.getByRole('region', { name: 'Sources', exact: true }).getByRole('button', { name: 'Manage server', exact: true }).click();
      await button('Create or migrate a server').click();
      await tab.locator('[data-topic="to-emby"]').click();
      await button('Review on this server').click();
      if (container) {
        await steps.getByRole('button', { name: /Source.*MediaManager.*Native installation/ }).click();
        await tab.getByRole('option', { name: 'Docker container' }).click();
      }
      const destinationType = steps.getByRole('button', { name: /Destination.*Emby.*Native installation/ });
      await destinationType.waitFor();
      if (!native) {
        await destinationType.click();
        await tab.getByRole('option', { name: 'Docker container' }).click();
      }
      await button('Continue').click();
      await steps.getByLabel('New folder', { exact: true }).fill('returned');
      assert.match(await steps.innerText(), /original Emby data folder/);
      const source = steps.getByRole('button', { name: /Emby program data folder/ });
      assert.ok((await source.innerText()).includes(original));
      assert.doesNotMatch(await steps.innerText(), /Create the matching users/);
      await steps.getByRole('switch', { name: 'The other server is stopped' }).click();
      await setupScreen(tab, 'emby-handoff-folders');
      await button('Review').click();
      await steps.getByRole('heading', { name: 'Review migration' }).waitFor();
      assert.match(await steps.innerText(), /After handover/);
      assert.match(await steps.innerText(), /MediaManager program folder/);
      assert.match(await steps.innerText(), /Emby SQLite · File size [^\n]+ · Size on disk /);
      assert.doesNotMatch(await steps.innerText(), /Earlier SQLite catalogs/);
      assert.equal((await steps.innerText()).match(/Metadata · File size /g)?.length, 1);
      if (container) {
        assert.match(await steps.innerText(), /MediaManager program folder\s+\/server\b/);
        assert.match(await steps.innerText(), /Emby SQLite · Mounted storage/);
        if (separate) {
          assert.match(await steps.innerText(), /Metadata · Temporary memory/);
          assert.match(await steps.innerText(), /Storage volume 2\s+Free space · /);
        }
      }
      assert.match(await steps.innerText(), /Already on disk\s+PostgreSQL · [\d.]+ [KMG]iB\s+Emby SQLite · [\d.]+ [KMG]iB/);
      assert.match(await steps.innerText(), /PostgreSQL setup databases \(1\) · [\d.]+ [KMG]iB/);
      assert.ok((await steps.innerText()).includes(artwork));
      await setupScreen(tab, 'emby-handoff-review');
      const approval = steps.getByRole('switch', { name: /Stop MediaManager and hand over/ });
      assert.equal(await approval.getAttribute('aria-checked'), 'false');
      await steps.getByRole('switch', { name: /allow only one server/ }).click();
      await approval.click();
      await setupScreen(tab, 'emby-handoff-confirm');
      const [sealed] = await Promise.all([
        tab.waitForResponse(async response => {
          if (new URL(response.url()).pathname !== '/System/Migrations' || response.request().method() !== 'POST' ||
            response.request().postDataJSON().action !== 'status' || !response.ok()) return false;
          return (await response.json().catch(() => undefined))?.receipt?.handedOff === true;
        }, { timeout: 60000 }),
        button('Start migration').click(),
        steps.getByRole('heading', { name: /^(Verification complete|Review on the server|Restore media paths)$/ }).waitFor({ timeout: 60000 }),
      ]);
      const { receipt } = await sealed.json();
      assert.equal(receipt.output, returned);
      assert.equal(receipt.loginReviews, 0);
      assert.ok(!('loginAccountIds' in receipt) && !('administratorIds' in receipt));
      assert.equal(requests.filter(action => action === 'execute').length, 1);
      const result = await steps.innerText();
      assert.match(result, /MediaManager has stopped writing/);
      assert.match(result, /--setup-after-handoff/);
      assert.match(result, /keep their Emby passwords and access rules/);
      assert.doesNotMatch(result, /MEDIAMANAGER_MIGRATION_PREVIOUS_SCHEMA/);
      assert.ok(result.includes(returned) && result.includes(artwork));
      if (container) {
        assert.ok(result.includes(mediaPath) && result.includes(movieTarget));
        assert.match(result, /Restore the original path before scanning/);
        const warning = steps.getByRole('alert').filter({ hasText: 'Restore the original path before scanning' });
        const paths = await warning.innerText();
        assert.ok(paths.includes(mediaPath) && paths.includes(movieTarget));
        assert.ok(await warning.evaluate(node => {
          const viewport = node.closest('.connection-body').getBoundingClientRect();
          const box = node.getBoundingClientRect();
          return box.top >= viewport.top - 1 && box.bottom <= Math.min(viewport.bottom, innerHeight) + 1;
        }), 'The first phone screen must identify both paths and the required remount');
      }
      assert.equal((await fetch(base + '/System/Info/Public')).status, 503);
      const { exists } = await read('src/migration/emby/files.js');
      assert.equal(await exists(join(returned, 'metadata')), false);
      assert.equal(await exists(join(returned, '.mediamanager-exchange/origin/data/data/jellyfin.db')), false);
      const report = JSON.parse(await readFile(join(returned, '.mediamanager-exchange/report.json'), 'utf8'));
      t.diagnostic(JSON.stringify({ direction: 'to-emby', ...issueSummary(report) }));
      await checkSortTitles(report);
      assert.equal(report.issues.length, 0, 'A managed library must return without manual steps.');
      assert.equal(await steps.getByRole('heading', { name: container ? 'Restore media paths' : 'Verification complete',
        exact: true }).count(), 1);
      await setupScreen(tab, 'emby-handoff-complete');
      await button('Done').click();
    } catch (error) {
      if (await steps.isVisible()) {
        await setupScreen(tab, 'emby-handoff-interrupted', 'Return to Emby', '.connection-steps');
        t.diagnostic(JSON.stringify({ requests, step: (await steps.innerText()).slice(0, 750) }));
      }
      throw error;
    } finally { await browser.close(); }
  }
  async function perform(direction, folder) {
    const inbound = direction === 'from-emby';
    const again = inbound && folder === 'again';
    const selected = { ...environment, MEDIAMANAGER_MIGRATION_WORKSPACE: workspace,
      MEDIAMANAGER_MIGRATION_EMBY: again || populated && !inbound ? undefined : original };
    if (inbound && !again) {
      delete selected.MEDIAMANAGER_STORAGE;
      selected.MEDIAMANAGER_INSTANCE = join(workspace, 'setup');
      selected.MEDIAMANAGER_POSTGRES_SCHEMA = 'setup_' + randomUUID().replaceAll('-', '').slice(0, 20);
      await prepareInstance(['--new', selected.MEDIAMANAGER_INSTANCE, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES',
        '--schema', selected.MEDIAMANAGER_POSTGRES_SCHEMA], selected);
      t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: selected.MEDIAMANAGER_POSTGRES,
        schema: selected.MEDIAMANAGER_POSTGRES_SCHEMA })));
    }
    const server = await migrationServer(t, selected, inbound || populated ? workspace : undefined,
      populated && !inbound ? await currentPort() : 0,
      again ? 'after-handoff' : populated && !inbound, container);
    const deviceId = randomUUID();
    async function performRequest(path, body) {
      const result = await fetch(server.base + '/' + path, { method: body ? 'POST' : 'GET', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="CI", Device="Mobile", DeviceId="' + deviceId + '", Version="1"' },
        body: JSON.stringify(body) });
      assert.ok(result.ok, path + ' ' + result.status);
      return result;
    }
    let flow, ticket;
    try {
      if (populated) {
        let catalogs = inbound && !again ? stoppedCatalogs : deliveredCatalogs;
        if (again) {
          // Use the installer entry point against the real previous selection.
          // Never substitute a hand-built second wizard for a reinstall.
          const current = JSON.parse(await readFile(join(workspace, 'current.json'), 'utf8'));
          catalogs = { ...catalogs, reinstallSeed: join(current.instancePath, 'data/data/jellyfin.db') };
          assert.notEqual(current.postgresSchema, selected.MEDIAMANAGER_POSTGRES_SCHEMA);
          t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({
            connectionString: selected.MEDIAMANAGER_POSTGRES, schema: current.postgresSchema })));
          const old = JSON.parse(await readFile(join(selected.MEDIAMANAGER_INSTANCE, '.mediamanager-handoff/previous-target.json'), 'utf8'));
          assert.equal(old.postgresSchema, selected.MEDIAMANAGER_POSTGRES_SCHEMA);
          assert.equal(old.instancePath, selected.MEDIAMANAGER_INSTANCE);
          assert.equal(server.info.StartupWizardCompleted, false);
        }
        const stop = await watchHandoff(workspace, artworkSource, again ? 'emby-reinstall' : inbound ? 'emby-in' : 'emby-out',
          { catalogs, sameSchemas: !inbound });
        let completed = false;
        try {
          if (inbound) await importInBrowser(server.base, again);
          else await handBackInBrowser(server.base);
          completed = true;
        } finally { await stop(completed); }
        return;
      }
      const login = !inbound && await (await performRequest('Users/AuthenticateByName', { Username: name, Pw: managerPassword })).json();
      const storage = createScopedStorage(createMemoryBackend(), 'source-mediamanager', randomUUID());
      if (login) await storage.set('session', JSON.stringify({ address: server.base, login }));
      flow = await beginConnectionFlow({ address: server.base, ...!inbound && { guideTopic: direction },
        async fetch(url, init) {
          const route = new URL(url).pathname;
          if (!inbound || route === '/System/Info/Public') return fetch(url, init);
          assert.equal(route, '/Startup/Import');
          assert.equal(init.method, 'POST');
          assert.equal(new URL(url).search, '');
          assert.doesNotMatch(new Headers(init.headers).get('Authorization'), /Token=/);
          const body = JSON.parse(init.body);
          assert.equal(body.startupServerId, server.info.Id);
          assert.equal(body.direction, direction);
          for (const key of ['username', 'owner', 'users', 'password', 'repeat', 'keepOwner', 'useEmbyLogin', 'verifier'])
            assert.ok(!Object.hasOwn(body, key));
          assert.ok(body.ticket === ticket);
          const response = await fetch(url, init);
          if (!ticket) {
            assert.equal(body.action, 'status');
            ticket = (await response.clone().json()).ticket;
            assert.ok(ticket);
          }
          if (body.action === 'review') {
            const { plan } = await response.clone().json();
            assert.ok(plan?.originalLogins);
            assert.deepEqual(plan.embyAccounts, []);
            assert.deepEqual(plan.managerAccounts, []);
            environment.MEDIAMANAGER_POSTGRES_SCHEMA = plan.schema;
          }
          return response;
        },
        deviceId, appVersion: '1.0', locale: 'en-US', storage });
      let page = flow.page;
      async function submit(input) {
        assert.ok(page.submitLabel);
        if (page.schema) assert.ok(validateUiSchema(page.schema).valid, 'Invalid ' + page.title + ' schema');
        const values = page.schema ? pluginInputValues(page.schema, { ...defaultValuesForSchema(page.schema), ...input }) : {};
        page = await flow.submit(values, AbortSignal.timeout(40000));
        const serialized = JSON.stringify(page);
        for (const secret of [ticket, oldPassword, managerPassword, readerPassword, login?.AccessToken, environment.MEDIAMANAGER_POSTGRES])
          if (secret) assert.ok(!serialized.includes(secret));
      }
      if (inbound) {
        assert.equal(page.title, 'Set up server');
        assert.equal(server.info.StartupWizardCompleted, false);
        assert.equal(page.choiceButtons, true);
        assert.deepEqual(page.schema.sections[0].fields[0].options.map(option => option.label),
          ['Set up a new server', 'Import from Jellyfin', 'Import from Emby', 'Restore from a backup']);
        await submit({ initialLibrary: direction });
        assert.equal(page.title, 'Deployment');
        assert.equal(await storage.get('session'), null);
      }
      await submit({ source: inbound ? 'docker' : 'host', target: inbound ? 'host' : 'docker' });
      assert.equal(page.schema.sections[0].fields.some(f => f.id === 'stopped'), inbound);
      await submit({ name: folder, ...inbound && { reuse: false, stopped: true } });
      if (page.title === 'Media folders') await submit({});
      assert.equal(page.title, 'Review migration', page.description);
      if (inbound) {
        const fields = page.schema.sections[0].fields;
        assert.ok(!fields.some(field => ['ownerLogin', 'owner', 'password', 'repeat', 'username'].includes(field.id)));
        assert.match(page.description, /original Emby account/);
      }
      await submit({ confirm: true });
      for (let attempt = 0; attempt < 240 && page.title === 'Migration in progress'; attempt++) {
        await sleep(250);
        await submit({});
      }
      const location = inbound ? page.details?.text : page.description;
      assert.ok(location?.includes(join(workspace, folder)), page.description);
      const report = JSON.parse(await readFile(join(workspace, folder, '.mediamanager-exchange/report.json'), 'utf8'));
      for (const [status, count] of Object.entries(report.issueCounts))
        assert.equal(count, report.issues.filter(row => row.status === status).length);
      if (inbound) {
        assert.equal(report.loginReviews, 0, page.description);
        assert.equal(page.title, 'Verification complete', page.description);
        assert.doesNotMatch(page.description, /Set passwords/);
        const seed = await PostgresDatabase.open({ connectionString: selected.MEDIAMANAGER_POSTGRES,
          schema: selected.MEDIAMANAGER_POSTGRES_SCHEMA, deferRuntimeSchemaInitialization: true });
        try { assert.deepEqual(await seed.rows('Users', { columns: ['Id'] }), []); }
        finally { await seed.close(); }
        assert.equal((await (await performRequest('System/Info/Public')).json()).StartupWizardCompleted, false);
        assert.deepEqual(await storage.listKeys(), []);
        assert.ok(page.choiceButtons);
        assert.equal(page.schema.sections[0].fields[0].options[0].label, 'Switch and sign in');
        await submit({ decision: 'stay' });
        assert.match(page.description, /current server is unchanged/);
        assert.equal(JSON.parse(await readFile(join(workspace, 'current.json'), 'utf8')).instancePath,
          selected.MEDIAMANAGER_INSTANCE);
        await importInBrowser(server.base);
      }
      t.diagnostic(JSON.stringify({ direction, ...issueSummary(report) }));
      if (!inbound) {
        assert.equal(report.issues.length, 0, 'A managed library must return without manual steps.');
        assert.equal(page.title, 'Verification complete', page.description);
        assert.match(page.description, /keep their Emby passwords and access rules/);
      }
    } finally {
      await flow?.dispose?.();
      await server.close();
    }
  }
  await perform('from-emby', 'media');
  const schema = environment.MEDIAMANAGER_POSTGRES_SCHEMA;
  assert.match(schema, /^media_[a-f0-9]{32}$/);
  if (!populated) t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: environment.MEDIAMANAGER_POSTGRES, schema })));
  async function startIsolated(selected) {
    const network = join(selected.MEDIAMANAGER_INSTANCE, 'config/network.xml');
    let xml = (await readFile(network, 'utf8')).replace(/<InternalHttpPort>\d+<\/InternalHttpPort>/, '<InternalHttpPort>0</InternalHttpPort>');
    if (!xml.includes('<LocalNetworkAddresses>')) xml = xml.replace('</NetworkConfiguration>',
      '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>');
    await writeFile(network, xml);
    return startProductionInstance({ environment: selected });
  }
  const server = populated ? await migrationServer(t, environment, workspace, await currentPort(), true, container)
    : await startIsolated(environment);
  try {
    const url = server.base ?? 'http://127.0.0.1:' + server.networkHost.listeners.find(listener => listener.scheme === 'http').port;
    const login = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: reviewClient },
      body: JSON.stringify({ Username: name, Pw: oldPassword }) });
    assert.equal(login.status, 200);
    const auth = await login.json();
    assert.ok(auth.User.Policy.IsAdministrator);
    for (const key of ['EnableAudioPlaybackTranscoding', 'EnableVideoPlaybackTranscoding', 'EnablePlaybackRemuxing'])
      assert.equal(auth.User.Policy[key], account.Policy[key], key);
    const config = await fetch(url + '/Startup/Configuration', { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1", Token="' + auth.AccessToken + '"' } });
    assert.deepEqual(await config.json(), serverSettings);
    const accounts = await fetch(url + '/Users', { signal: t.signal, headers: {
      Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="handoff", Version="1", Token="' + auth.AccessToken + '"' } });
    assert.equal(accounts.status, 200);
    const reader = (await accounts.json()).find(user => user.Name === 'Reader');
    assert.equal(reader.Policy.IsDisabled, false);
    assert.equal(reader.Policy.IsAdministrator, false);
    managerReaderId = reader.Id;
    await history(url, auth, 'record');
    await checkManagerReader(url, managerReaderId);
    // A real local change makes the two credential stores distinguishable.
    // Handback must still sign in to Emby with its original password.
    const changed = await fetch(url + '/Users/Password', { method: 'POST', signal: t.signal,
      headers: { 'Content-Type': 'application/json', Authorization: reviewClient + ', Token="' + auth.AccessToken + '"' },
      body: JSON.stringify({ CurrentPw: oldPassword, NewPw: managerPassword }) });
    assert.equal(changed.status, 204);
    await checkRetiredPassword(url);
  } finally { await server.close(); }
  await perform('to-emby', 'returned');
  await checkSources();
  async function checkReturnedServer(request, info) {
    assert.equal(info.Id, originalId);
    const user = await request('Users/AuthenticateByName', { Username: name, Pw: oldPassword });
    checkServerSettings(await (await request('System/Configuration')).json());
    assert.equal(user.Id, account.Id);
    assert.equal(user.Policy.IsAdministrator, true);
    if (populated) {
      const item = await movieItem(request, user);
      assert.equal(item.Id, sourceMovie.id);
      assert.equal(item.Path, moviePath);
      await filmMetadata(request, user, item, true);
      if (packets) {
        assert.deepEqual(embyBitmapCatalog(item), sourceMovie.bitmap);
        assert.deepEqual(probeVobSub(bitmapIndex), packets);
      }
      assert.ok((await posterPixels(request, item)).equals(updatedPoster), 'The returned poster changed');
      await backdrops(request, item, sourceMovie.images.toReversed());
      await request('Items/' + item.Id + '/Images/Backdrop/1/Delete', {});
      await backdrops(request, item, [sourceMovie.images[1]]);
      assert.equal(item.UserData.IsFavorite, true);
      assert.ok(played > startingTicks && Math.abs(played - item.UserData.PlaybackPositionTicks) < 10_000_000);
      await setEmbyPosition(request, user, item, returningTicks);
    }
    assert.ok((await (await request('Users')).json()).some(row => row.Name === 'Reader' && !row.Policy.IsAdministrator));
    const reader = await request('Users/AuthenticateByName', { Username: 'Reader', Pw: readerPassword });
    assert.equal(reader.Id, readerId);
    assert.equal(reader.Policy.IsAdministrator, false);
    checkPlayback(reader);
    if (populated) await checkReaderLibrary(request, reader, sourceMovie.id);
  }
  const stopColdStart = populated && await watchHandoff(workspace, artworkSource, 'emby-cold-start',
    { catalogs: deliveredCatalogs, sameSchemas: true });
  try {
    await withEmby(returned, checkReturnedServer, deployment, artwork);
    latest = await stoppedSnapshot(returned);
  } finally {
    if (stopColdStart) await stopColdStart(!!latest);
  }
  if (packets) assert.deepEqual(await readStopped(returned, db => storedBitmapTracks(db, moviePath)), sourceMovie.stored);
  if (populated) {
    if (container) container.catalogs.push(returned);
    await perform('from-emby', 'again');
    await checkRestoredTitles();
    assert.ok(played > returningTicks);
    // Reopen the actual selector in another process. A fresh browser with
    // the original account must see the latest stop without any local state.
    const reopened = await migrationServer(t, environment, workspace, await currentPort(), true, container);
    try {
      assert.equal(reopened.info.Id, managerId);
      assert.equal(reopened.info.StartupWizardCompleted, true);
      await checkManagerReader(reopened.base, managerReaderId);
      const signedIn = await fetch(reopened.base + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: reviewClient },
        body: JSON.stringify({ Username: name, Pw: managerPassword }) });
      assert.equal(signedIn.status, 200);
      const owner = await signedIn.json();
      await history(reopened.base, owner, 'restored');
      const browser = await chromium.launch();
      try {
        await checkRetiredPassword(reopened.base);
        await resumeMovie(browser, reopened.base, managerPassword, account, reopenedMovie, played, 'emby-reopened', {
          play: false,
          async inspectDetails(page, request) {
            const sheet = page.locator('.detail-sheet[open]');
            await sheet.getByRole('heading', { name: filmTitle, exact: true }).waitFor();
            await sheet.locator('.detail-summary .detail-synopsis').getByText(plot, { exact: true }).waitFor();
            await sheet.getByRole('button', { name: 'Remove from favorites', exact: true }).waitFor();
            await page.waitForFunction(() => document.querySelector('.detail-sheet[open] .detail-poster')?.naturalWidth > 0);
            const item = await movieItem(request, account);
            assert.equal(item.Id, reopenedMovie.Id);
            await filmMetadata(request, account, item, true);
            if (packets) await verifyBitmapStreams(request, item, sourceMovie.bitmap.source, packets);
            assert.equal(item.Path, moviePath);
            assert.equal(item.UserData.IsFavorite, true);
            assert.equal(item.UserData.PlaybackPositionTicks, played);
            assert.ok((await posterPixels(request, item)).equals(updatedPoster), 'The updated poster did not survive restart');
            await backdrops(request, item, [sourceMovie.images[1]]);
          },
        });
      } finally { await browser.close(); }
      if (packets) await verifyProbedSubtitles(reopened.base, owner, managerFilmId, packets, t.signal);
    } finally { await reopened.close(); }
    await checkSources();
    return;
  }
  // First import can use Emby's original local login. A later return to
  // MediaManager uses the previous MediaManager password and server ID.
  for (const [source, folder, credential] of [[original, 'direct', oldPassword], [returned, 'again', managerPassword]]) {
    const cli = { ...environment, MEDIAMANAGER_INSTANCE: join(workspace, folder),
      MEDIAMANAGER_POSTGRES_SCHEMA: 'direct_' + randomUUID().replaceAll('-', '').slice(0, 20) };
    const accounts = await runEmby('inspect', ['--source', source, '--accounts', 'list'], cli);
    assert.equal(!!accounts.restoredServerId, source === returned);
    const direct = await runEmby('import', ['--source', source, '--output', cli.MEDIAMANAGER_INSTANCE,
      '--schema', cli.MEDIAMANAGER_POSTGRES_SCHEMA, '--postgres-url-env', 'MEDIAMANAGER_POSTGRES',
      ...accounts.restoredServerId ? [] : ['--admin-user', name]], cli);
    t.after(async () => dropPostgresTestDatabase(await PostgresDatabase.open({ connectionString: cli.MEDIAMANAGER_POSTGRES,
      schema: cli.MEDIAMANAGER_POSTGRES_SCHEMA })));
    assert.equal(direct.loginReviews, 0);
    const fromCli = await startIsolated(cli);
    try {
      const url = 'http://127.0.0.1:' + fromCli.networkHost.listeners.find(listener => listener.scheme === 'http').port;
      if (source === returned) await checkRetiredPassword(url);
      const login = await fetch(url + '/Users/AuthenticateByName', { method: 'POST', signal: t.signal,
        headers: { 'Content-Type': 'application/json', Authorization: 'MediaBrowser Client="Review", Device="CI", DeviceId="direct", Version="1"' },
        body: JSON.stringify({ Username: name, Pw: credential }) });
      assert.equal(login.status, 200);
      const signedIn = await login.json();
      const { User } = signedIn;
      assert.equal(User.Id, account.Id);
      assert.equal(User.Policy.IsAdministrator, true);
      if (source === returned) assert.equal(User.ServerId, accounts.restoredServerId);
      await history(url, signedIn, 'absent');
    } finally { await fromCli.close(); }
  }
  await checkSources();
}
