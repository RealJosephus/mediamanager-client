import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { tvSources } from '../../apps/tv/source-runtime.ts';
import { tvShaderCatalog } from '../../apps/tv/shader-runtime.ts';
import { tvFilterCatalog } from '../../apps/tv/filter-runtime.ts';
import { tvPlaybackPrograms } from '../../apps/tv/plugin-capabilities.ts';
import { commentPort } from '../../apps/tv/danmaku-port.ts';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { tvPlaybackPolicy } from '../../apps/tv/playback-policy.ts';
import { ClientMediaStore } from '../../packages/sqlite-engine/src/index.ts';
import { bilibiliEndpoints, bvid, key } from '../plugins/bilibili-endpoints.ts';
import { directoryFixture } from './directory-fixture.mjs';
import { homeFixture } from './home-fixture.mjs';
import { exercisePackageUpdates } from './package-lifecycle.mjs';
import publishCatalog from '../../apps/tv/plugins/catalog.cjs';

// The executable embeds DanmakuVM.h from the production TV module. No source interpreter fallback.
const [, , executable, imageDirectory] = process.argv;
assert.ok(executable, 'Pass the standalone TV Hermes driver');
const driver = path.resolve(executable);
const root = fileURLToPath(new URL('../../', import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), 'tv-plugin-test-'));
const compiled = path.join(temp, 'danmaku');
const images = imageDirectory ?? compiled;
const files = new Map(), calls = [];
let opens = 0, releases = 0;
const processVMs = spawn(driver, ['--instances'], { stdio: ['pipe', 'pipe', 'inherit'] });
const lines = createInterface({ input: processVMs.stdout })[Symbol.asyncIterator]();
const exited = once(processVMs, 'exit');
let queue = Promise.resolve();
function send(method, id, payload = '') {
  const next = queue.then(async () => {
    processVMs.stdin.write([method, id, payload].join('\t') + '\n');
    const line = await lines.next();
    assert.equal(line.done, false, 'Native Hermes driver exited during ' + method);
    return line.value;
  });
  queue = next.catch(() => {});
  return next;
}
async function program(dir, output) {
  const manifest = JSON.parse(await readFile(path.join(dir, 'manifest.json')));
  const file = path.join(output, path.basename(dir) + '.hbc');
  const bytes = await readFile(file);
  assert.equal(bytes.readBigUInt64LE(), 0x1f1903c103bc1fc6n);
  const image = bytes.toString('base64');
  files.set(image, file);
  return { manifest, bytecode: () => image };
}
async function open(image) {
  const file = files.get(image);
  assert.ok(file);
  const id = ++opens;
  await send('open', id, file);
  return { exchange: input => send('exchange', id, input),
    async release() { await send('release', id); releases++; } };
}

const user = '1'.repeat(32), movie = '2'.repeat(32), group = '3'.repeat(32), playback = '4'.repeat(32);
const audience = [{ Id: user, Name: 'Viewer' }, { Id: '8'.repeat(32), Name: 'Zoe' }].map(account =>
  ({ ...account, ServerId: 'server', Policy: { IsDisabled: false } }));
const sharedScreen = { Id: 'panel', ServerId: 'server', UserId: user, UserName: 'Viewer', DeviceId: 'private-panel',
  DeviceName: 'Lounge', Client: 'Screen', SupportsRemoteControl: true, IsActive: true, AdditionalUsers: [] };
const watchRequests = [];
const channel = '5'.repeat(32);
const installStarted = Promise.withResolvers(), installCancelled = Promise.withResolvers();
const attempt = '6'.repeat(32);
const schedule = '7'.repeat(32);
const scheduleTag = '"' + 'd'.repeat(64) + '"';
const portrait = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const picturePath = 'Users/' + user + '/Images/Primary';
let portraitPresent = false;
let captionAccess = false;
const captionSamples = [
  ['euc-kr', 'c7d1b1db', '\ud55c\uae00'],
  ['shift_jis', '93fa967b', '\u65e5\u672c'],
  ['gb18030', 'd6d0cec4', '\u4e2d\u6587'],
];
const originalTriggers = '[{"Type":"IntervalTrigger","IntervalTicks":9223372036854775807,"MaxRuntimeTicks":-9223372036854775808}]';
let triggers = originalTriggers;
const binary = Uint8Array.from({ length: 192 * 1024 + 19 }, (_, i) => i % 251);
const directory = directoryFixture(binary, binary);
const home = homeFixture();
let address, pollMode = 'waiting', stallStarted, stallClosed, negotiation;
const server = createServer(async (req, res) => {
  const url = new URL(req.url, address), route = url.pathname.replace(/^\/base\/(?:emby\/)?/, '');
  const pieces = [];
  for await (const bytes of req) pieces.push(bytes);
  const body = Buffer.concat(pieces);
  const json = (value, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
  calls.push({ path: url.pathname, method: req.method, headers: req.headers, body });
  if (route.startsWith('home/emby/')) {
    return home(req, res, route.slice('home/emby/'.length), url.searchParams, body.length ? JSON.parse(body) : undefined,
      () => {}, (status, data) => json(data, status));
  }
  if (route.startsWith('directory/')) {
    return directory(req, res, route.slice('directory/'.length), body.length ? JSON.parse(body) : undefined, () => {});
  }
  const login = { User: { Id: user, Name: 'Viewer', Policy: { SyncPlayAccess: 'JoinGroups' } }, AccessToken: 'viewer-token', ServerId: 'server' };
  if (route === 'Playback/BitrateTest') {
    assert.equal(req.method, 'GET');
    if (url.pathname === '/base/emby/Playback/BitrateTest') {
      assert.match(req.headers['x-emby-authorization'], /Token="viewer-token"/);
      assert.equal(req.headers['x-emby-token'], 'viewer-token');
    } else assert.match(req.headers.authorization, /Token="viewer-token"/);
    const size = Number(url.searchParams.get('Size'));
    assert.ok([131072, 524288, 1048576, 2097152].includes(size));
    return res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': size }).end(Buffer.alloc(size));
  }
  if (route === 'Sessions' && req.headers.authorization?.includes('Token="admin-test-key"')) return json([sharedScreen]);
  if (route === 'Sessions/panel/User/' + audience[1].Id) {
    assert.match(req.headers.authorization, /Token="admin-test-key"/);
    if (req.method === 'GET') {
      res.setHeader('ETag', '"shared-' + watchRequests.length + '"');
      return json({ Session: sharedScreen, User: audience[1] });
    }
    watchRequests.push([req.method, req.headers['if-match']]);
    sharedScreen.AdditionalUsers = req.method === 'POST' ? [{ UserId: audience[1].Id, UserName: audience[1].Name }] : [];
    return res.writeHead(204).end();
  }
  if (route === 'Sessions') {
    assert.equal(url.searchParams.get('controllableByUserId'), user);
    return json([{ Id: 'monitor', UserId: user, DeviceId: 'other', DeviceName: 'Living room',
      SupportsRemoteControl: true, PlayableMediaTypes: ['Video'],
      SupportedCommands: ['SetAudioStreamIndex', 'SetSubtitleStreamIndex'],
      NowPlayingItem: { Id: movie, Name: 'Film', MediaStreams: [
        { Type: 'Audio', Index: 1 }, { Type: 'Audio', Index: 8, Title: 'Narration' }, { Type: 'Subtitle', Index: 11 },
      ] }, PlayState: { MediaSourceId: movie, AudioStreamIndex: 1, SubtitleStreamIndex: 11 } }]);
  }
  if (route === 'Users/AuthenticateByName' || route === 'Users/AuthenticateWithQuickConnect') return json(login);
  if (route === 'QuickConnect/Initiate') return json({ Code: '123456', Secret: 'private' });
  if (route === 'QuickConnect/Connect') {
    if (pollMode !== 'stall') return json({ Authenticated: pollMode === 'confirmed' });
  }
  if (route === 'stall' || route === 'QuickConnect/Connect') {
    res.on('close', () => stallClosed.resolve());
    stallStarted.resolve();
    return;
  }
  if (route === 'forward') return res.writeHead(302, { Location: '/outside' }).end();
  if (route === 'binary' && req.method === 'POST') return res.end(body);
  if (route === 'binary') return res.end(binary);
  if (route === 'drip') {
    res.on('close', () => stallClosed.resolve());
    res.write(Buffer.from([63]));
    return;
  }
  if (route.endsWith('/Download')) return res.writeHead(206, { 'Content-Range': 'bytes 4-7/8', ETag: '"v1"' }).end(Buffer.from([0, 255, 128, 10]));
  if (route === 'Items/' + movie + '/PlaybackInfo') {
    return json({ PlaySessionId: playback, MediaSources: [
    { Id: movie, Container: 'mp4', SupportsDirectPlay: true, MediaStreams: [{ Type: 'Video', Codec: 'h264' }] },
    ] });
  }
  if (route === 'Items/' + channel + '/PlaybackInfo') return json({
    PlaySessionId: playback, MediaSources: [{ Id: 'candidate', RequiresOpening: true, OpenToken: 'lease' }],
  });
  if (route === 'LiveStreams/Open') {
    if (negotiation) { negotiation.entered.resolve(); await negotiation.resume.promise; }
    return json({ MediaSource: { Id: movie, LiveStreamId: 'live-lease', RequiresClosing: true, SupportsTranscoding: true,
      TranscodingUrl: new URL('Videos/channel/master.m3u8', address).href, TranscodingSubProtocol: 'hls' } });
  }
  if (route === 'LiveStreams/Close') return res.writeHead(204).end();
  if (route === 'SyncPlay/List') return json([{ GroupId: group, GroupName: 'Sunday', State: 'Waiting', Participants: [] }]);
  if (route === 'Users/Me/ExternalWatchHistory') return json(req.method === 'POST' ? { Accepted: 1 } : { Items: [], NextStartIndex: null });
  if (route === 'System/Info/Public') return json({ Id: 'server', Version: '4.9.1.0' });
  if (route === 'Plugins' && url.searchParams.get('includeNodeDetails') === 'true') return json([]);
  if (route === 'Packages') {
    assert.equal(url.searchParams.get('includeNodeDetails'), 'true');
    const repositoryUrl = 'https://repository.example/index.json';
    return json([{ name: 'Fixture', guid: movie, owner: 'Publisher', NodePackage: { id: 'fixture', retained: true }, versions: [{
      name: 'Fixture', owner: 'Publisher', version: '1.0.0', checksum: 'a'.repeat(64), repositoryUrl,
      source: createHash('sha256').update(repositoryUrl).digest('hex'),
    }] }]);
  }
  if (route === 'Packages/Installed/Fixture') {
    assert.equal(req.method, 'POST');
    assert.equal(url.searchParams.get('installationId'), attempt);
    assert.equal(url.searchParams.get('assemblyGuid'), movie);
    assert.equal(url.searchParams.get('installOnly'), 'true');
    assert.equal(url.searchParams.get('retained'), 'true');
    assert.equal(url.searchParams.has('installedSource'), false);
    assert.equal(url.searchParams.has('installedAutoUpdate'), false);
    assert.equal(url.searchParams.get('catalogOwner'), 'Publisher');
    assert.equal(url.searchParams.get('includeNodeDetails'), 'true');
    installStarted.resolve();
    await Promise.race([installCancelled.promise, new Promise(resolve => AbortSignal.timeout(15_000).addEventListener('abort', resolve))]);
    return json({}, 409);
  }
  if (route === 'Packages/Installing/' + movie) {
    assert.equal(req.method, 'DELETE');
    assert.equal(url.searchParams.get('installationId'), attempt);
    installCancelled.resolve();
    return res.writeHead(204).end();
  }
  if (route === 'Auth/Keys' || route === 'Users') {
    if (!req.headers.authorization?.includes('Token="admin-test-key"')) return json({}, 403);
    return json(route === 'Users' ? audience : { Items: [] });
  }
  if (req.headers.authorization?.includes('Token="admin-test-key"')) {
    if (route === 'System/Info') return json({ Id: 'server', ServerName: 'Home', Version: '12.4' });
    if (route === 'System/ActivityLog/Entries') {
      assert.equal(url.searchParams.get('Username'), 'Viewer');
      assert.deepEqual(url.searchParams.getAll('SortBy'), ['Username', 'DateCreated']);
      return json({ TotalRecordCount: 1, Items: [{ Name: 'Viewer connected', Type: 'SessionStarted' }] });
    }
    if (route === 'Channels') return json({ Items: [] });
    if (route === 'Library/SelectableMediaFolders') return json([{ Id: movie, Name: 'Cinema' }]);
    if (route === 'Library/MediaFolders') return json({ Items: [{ Id: movie, Name: 'Cinema' }] });
    if (route === 'Devices') return json({ Items: [{ Id: 'private-registration', Name: 'Living room', AppName: 'Player' }] });
    if (route === 'Users/' + user) {
      res.setHeader('ETag', portraitPresent ? '"profile-with-picture"' : '"empty-profile"');
      return json({ ...login.User, PrimaryImageTag: portraitPresent ? 'picture-1' : null,
        Configuration: { PlayDefaultAudioTrack: true }, Policy: { EnableLyricManagement: false,
          EnabledFolders: [], BlockedMediaFolders: [], EnabledChannels: [], BlockedChannels: [],
          EnabledDevices: ['private-registration'], EnableContentDeletionFromFolders: [movie] } });
    }
    if (route === picturePath || route === 'UserImage') {
      if (route === 'UserImage') assert.equal(url.searchParams.get('UserId'), user);
      if (req.method === 'GET') {
        assert.ok(portraitPresent);
        assert.equal(url.searchParams.get('Tag'), 'picture-1');
        return res.writeHead(200, { 'Content-Type': 'image/png' }).end(Buffer.from(portrait, 'base64'));
      }
      if (req.method === 'POST') {
        assert.equal(req.headers['content-type'], 'image/png');
        assert.equal(body.toString(), portrait);
        portraitPresent = true;
      } else {
        assert.equal(req.method, 'DELETE');
        assert.ok(portraitPresent);
        portraitPresent = false;
      }
      return res.writeHead(204).end();
    }
  }
  if (route === 'ScheduledTasks/' + schedule || route === 'ScheduledTasks/' + schedule + '/Triggers') {
    if (!req.headers.authorization?.includes('Token="admin-test-key"')) return json({}, 403);
    if (route.endsWith('/Triggers')) {
      assert.equal(req.method, 'POST');
      triggers = body.toString('utf8');
      return res.writeHead(204).end();
    }
    const execution = url.searchParams.get('includeExecutionRevision') === 'true'
      ? '"ExecutionRevision":' + JSON.stringify('"' + 'b'.repeat(64) + '"') + ',' : '';
    return res.writeHead(200, { 'Content-Type': 'application/json', ETag: scheduleTag })
      .end('{' + execution + '"Id":"' + schedule + '","Name":"Refresh","State":"Idle","Triggers":' + triggers + '}');
  }
  if (route === 'Connect/Exchange') return json({ LocalUserId: user, AccessToken: 'local-token' });
  if (route === 'Users/' + user + '/Items/' + movie) return json({
    Id: movie, Type: 'Movie', Name: 'Harbor', CanDownload: true, MediaSources: [{ Id: movie, MediaStreams: [] }],
  });
  if (captionAccess && route === 'Localization/Cultures') return json([
    { ThreeLetterISOLanguageName: 'kor', TwoLetterISOLanguageName: 'ko', DisplayName: 'Korean' },
  ]);
  if (captionAccess && route === 'Items/' + movie + '/RemoteSearch/Subtitles/kor') {
    return json(captionSamples.map(([name], i) => ({ Id: 'opaque-caption-' + i, Name: name, Format: 'smi' })));
  }
  if (captionAccess && route.startsWith('Providers/Subtitles/Subtitles/opaque-caption-')) {
    assert.equal(req.method, 'GET');
    assert.match(req.headers.authorization, /Token="viewer-token"/);
    const [encoding, hex] = captionSamples[Number(route.split('-').at(-1))];
    const bytes = Buffer.concat([Buffer.from('<SAMI><HEAD><meta charset="' + encoding + '"></HEAD>\r\n'),
      Buffer.from('<BODY><SYNC Start=1000><P Class=CC>'), Buffer.from(hex, 'hex'), Buffer.from('</P></BODY></SAMI>')]);
    return res.writeHead(200, { 'Content-Type': 'application/x-sami', 'Content-Length': bytes.length }).end(bytes);
  }
  if (route === 'Users/' + user || route === 'Users/Me') return json({ ...login.User,
    ServerId: login.ServerId, Policy: { ...login.User.Policy, IsAdministrator: false,
      ...(captionAccess && { EnableSubtitleManagement: true }) },
    HasConfiguredPassword: true, Configuration: { ProfilePin: '0168' } });
  if (url.pathname === '/metadata/discover/movie') return json({ total_pages: 1, results: [{ id: 8, title: 'Metadata result' }] });
  if (url.pathname === '/metadata/movie/8') return json({ id: 8, title: 'Metadata result', overview: 'Unabridged discovery synopsis',
    runtime: 92, backdrop_path: '/landscape.jpg', credits: { cast: [{ id: 52, name: 'Sally', character: 'Visitor' }] } });
  if (url.pathname === '/metadata/tv/88/season/1') return json({ season_number: 1,
    episodes: [{ id: 81, episode_number: 1, name: 'Arrival', runtime: 27 }] });
  if (route.startsWith('api/danmu/')) return res.end('<i>Captions 🌙</i>');
  if (route.startsWith('Sessions/') || req.method === 'HEAD') return res.writeHead(204).end();
  return json({ route }, 404);
});
const sqlite = new DatabaseSync(':memory:');
sqlite.exec(await readFile(path.join(root, 'packages/sqlite-engine/schema/schema.sql'), 'utf8'));
const store = new ClientMediaStore({ query: (sql, params = []) => sqlite.prepare(sql).all(...params),
  run(sql, params = []) { sqlite.prepare(sql).run(...params); } });
let cloudConfirmed = false;
const bilibili = bilibiliEndpoints();
const host = { open, sha256: b => crypto.subtle.digest('SHA-256', b),
  async fetch(input, init) {
    const url = new URL(input);
    assert.equal(init.redirect, 'manual'); assert.equal(init.credentials, 'omit');
    if (url.origin === 'https://passport.bilibili.com' || url.origin === 'https://api.bilibili.com') {
      const headers = new Headers(init.headers);
      assert.equal(init.sessionCookies, undefined);
      const cookie = headers.get('cookie');
      const cookies = cookie ? Object.fromEntries(cookie.split('; ').map(pair => pair.split('='))) : undefined;
      return bilibili.respond(url, cookies);
    }
    if (url.origin === 'https://connect.emby.media') {
      if (url.pathname === '/service/pin') return Response.json(init.method === 'POST' ? { Pin: 'ABC12' } : { IsConfirmed: cloudConfirmed });
      if (url.pathname === '/service/pin/authenticate') return Response.json({ UserId: 'cloud-user', AccessToken: 'cloud-token' });
      assert.equal(url.pathname, '/service/servers');
      assert.equal(new Headers(init.headers).get('X-Connect-UserToken'), 'cloud-token');
      return Response.json([{ SystemId: 'server', AccessKey: 'exchange-token', Url: address }]);
    }
    assert.equal(url.origin, new URL(address).origin);
    return fetch(url.href, init);
  } };
const context = (id, slot) => ({ storage: store.scopedPluginStorage(id, slot), deviceId: 'tv', locale: 'en-US', appVersion: '1', address });
const sources = [], effects = [];
const owners = [];
function sandbox() { const owner = tvSources(sources, host); owners.push(owner); return owner; }
try {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  address = 'http://127.0.0.1:' + server.address().port + '/base/';
  const dirs = path.join(root, 'packages/plugins');
  const fixture = path.join(import.meta.dirname, 'plugin-fixtures/alternate-source');
  const raw = spawnSync(driver, [path.join(fixture, 'provider.mjs')], { encoding: 'utf8' });
  assert.equal(raw.status, 1); assert.match(raw.stderr, /Invalid plugin bytecode/);
  const assets = path.join(temp, 'library-assets.cjs');
  const compile = directory => publishCatalog(assets, directory, []);
  const discovered = [];
  for (const dir of await readdir(dirs, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const location = path.join(dirs, dir.name);
    const file = path.join(location, 'manifest.json');
    const manifest = JSON.parse(await readFile(file));
    if (!['source', 'danmaku', 'video-shader', 'playback-filter', 'video-mask'].includes(manifest.slot)) continue;
    discovered.push({ location, slot: manifest.slot });
  }
  if (!imageDirectory) {
    assert.deepEqual(compile(dirs).map(record => record.id), discovered.map(item => path.basename(item.location)).sort());
  }
  for (const { location, slot } of discovered) {
    if (slot === 'source') sources.push(await program(location, images));
    else if (slot !== 'danmaku') effects.push(await program(location, images));
  }
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'verify-danmaku.mjs'), path.join(images, 'danmaku-dandanplay.hbc'), driver],
    { stdio: 'inherit' });
  // Use Metro's actual package inventory, including the independent source and playback slots.
  const installed = path.join(temp, 'packages');
  await mkdir(installed);
  for (const name of ['alternate-source', 'alternate-shader', 'alternate-filter', 'direct-comments']) {
    const dir = path.join(import.meta.dirname, 'plugin-fixtures', name);
    const { id } = JSON.parse(await readFile(path.join(dir, 'manifest.json')));
    await cp(dir, path.join(installed, id), { recursive: true });
  }
  const inventory = compile(installed);
  assert.deepEqual(inventory.map(record => record.id), ['alternate-source', 'direct-comments', 'stateful-filter', 'stateful-shader']);
  for (const metadata of inventory) {
    const item = await program(path.join(installed, metadata.id), compiled);
    assert.deepEqual(item.manifest, metadata);
    (metadata.slot === 'source' ? sources : effects).push(item);
  }

  const owner = sandbox(), hub = createLibraryHub(owner.plugins, '1', { mediaStore: store });
  const input = (pluginId, values = {}) => ({ pluginId, deviceId: 'tv', values: { address, username: 'Alice', ...values } });
  const manager = await hub.connectSlot(input('source-mediamanager'));
  {
    const pluginId = 'source-alist';
    const credentials = input(pluginId, { address: address + 'directory/', username: 'viewer', password: 'tv-files' });
    await assert.rejects(hub.connectSlot(credentials), /forbidden/);
    await hub.setPluginEnabled(pluginId, true);
    const { slotId, capabilities } = await hub.connectSlot(credentials);
    assert.ok(capabilities.includes('vfs'));
    const top = await hub.browseFiles(slotId);
    assert.deepEqual(top.entries.map(item => item.name), ['Café']);
    const folder = await hub.browseFiles(slotId, { revision: top.revision, directory: 0 });
    assert.deepEqual(folder.trail, ['/', 'Café']);
    assert.deepEqual(folder.entries[0].companions, {
      audio: ['Sea #2.fr.flac'], subtitles: ['Sea #2.es.srt'], comments: ['Sea #2.xml'], artwork: [],
    });
    const detail = await hub.openFileVideo(slotId, folder.revision, 0);
    assert.equal(detail.title, 'Sea #2');
    const comments = await hub.readDanmakuSidecar(slotId, detail.danmakuSidecars[0].id);
    assert.match(comments, />Tide</);
    const play = await hub.prepare(detail.id, 0, [], true, { slotId, mediaSourceId: detail.versionId, supportsExternalAudio: true });
    assert.equal(decodeURIComponent(new URL(play.url).pathname), '/base/directory/d/Viewer #1/Café/Sea #2.mkv');
    assert.equal(new URL(play.decoderTracks.audioFiles[0].url).searchParams.get('sign'), 'file_1:0');
    assert.equal(play.externalSubtitles[0].language, 'es');
    await hub.update(play.id, 'start', 0, false);
    await hub.update(play.id, 'stop', 21.75, true);
    assert.equal((await hub.openFileVideo(slotId, folder.revision, 0)).position, 21.75);
    await hub.closeFiles(slotId);
    await assert.rejects(hub.openFileVideo(slotId, folder.revision, 0), /configuration-changed/);
    await hub.removeSlot(slotId);
    assert.equal(calls.at(-1).path, '/base/directory/api/auth/logout');
    assert.deepEqual(await store.scopedPluginStorage(pluginId, slotId).listKeys(), []);
  }
  const jelly = await hub.connectSlot(input('source-jellyfin', { danmuProbe: true }));
  async function checkTransfer({ slotId, capabilities }) {
    assert.ok(capabilities.includes('transferTest'));
    const transfer = await hub.testTransfer(slotId, 'manual');
    assert.ok(transfer.bytes >= 131072 && transfer.bytes <= 5898240);
    assert.ok(transfer.bitsPerSecond > 0);
    assert.equal(transfer.videoTier, undefined);
  }
  await checkTransfer(manager);
  await checkTransfer(jelly);
  assert.deepEqual((await hub.listSyncGroups(manager.slotId)).groups.map(g => g.name), ['Sunday']);
  assert.equal(hub.realtimeSlots().find(s => s.slotId === jelly.slotId).syncMessageTypes.length > 0, true);
  assert.deepEqual(await hub.decodeSyncEvent(jelly.slotId, { MessageType: 'SyncPlayGroupUpdate',
    Data: { GroupId: group, Type: 'GroupDoesNotExist', Data: '' } }), { type: 'error', reason: 'missing' });
  assert.equal(await hub.decodeSyncEvent(jelly.slotId, {}), undefined);
  for (const { slotId } of [manager, jelly]) {
    await hub.setPlaybackReceiver(slotId, true, { volume: false, mute: false, audioTracks: true, subtitleTracks: true });
    assert.deepEqual(JSON.parse(calls.at(-1).body).SupportedCommands, ['SetAudioStreamIndex', 'SetSubtitleStreamIndex']);
    const [target] = await hub.playbackDevices(slotId);
    assert.equal(target.name, 'Living room');
    assert.equal(target.playing.tracks[1].title, 'Narration');
    for (const [type, index, Name] of [['audio-track', 8, 'SetAudioStreamIndex'], ['subtitle-track', -1, 'SetSubtitleStreamIndex']]) {
      await hub.controlDevice({ ...target, revision: target.playing.revision }, { type, index });
      assert.equal(calls.at(-1).path, '/base/Sessions/monitor/Command');
      const body = JSON.parse(calls.at(-1).body);
      assert.deepEqual(body, { Name, Arguments: { Index: String(index) } });
      assert.deepEqual(await hub.decodeDeviceCommand(slotId, { MessageType: 'GeneralCommand',
        Data: { ControllingUserId: user, ...body } }), { type, index });
    }
    await hub.playOnDevice(target, { slotId, id: movie, versionId: movie }, 2.5);
    assert.equal(calls.at(-1).path, '/base/Sessions/monitor/Playing');
    assert.equal(target.playing.queueControls, true);
    await hub.enqueueOnDevice({ ...target, revision: target.playing.revision }, { slotId, id: movie }, 'next');
    assert.equal(calls.at(-1).path, '/base/Sessions/monitor/Playing');
    assert.deepEqual(await hub.decodeDeviceCommand(slotId, { MessageType: 'Play',
      Data: { ControllingUserId: user, PlayCommand: 'PlayNext', ItemIds: [movie, movie] } }),
    { type: 'enqueue', placement: 'next', itemIds: [movie, movie] });
    assert.deepEqual(await hub.decodeDeviceCommand(slotId, { MessageType: 'Playstate',
      Data: { ControllingUserId: user, Command: 'Seek', SeekPositionTicks: 25000000 } }), { type: 'seek', position: 2.5 });
    await hub.setPlaybackReceiver(slotId, false);
  }
  assert.equal(await hub.readDanmakuSidecar(jelly.slotId, movie), '<i>Captions 🌙</i>');
  const stream = await hub.prepare(movie, 0, [], true, { slotId: manager.slotId });
  assert.equal(stream.playMethod, 'DirectPlay');
  await hub.update(stream.id, 'start', 1, false);
  await hub.selectSlot(jelly.slotId);
  await hub.update(stream.id, 'stop', 5, true);
  assert.ok(calls.some(r => r.path.endsWith('Sessions/Playing/Stopped') && JSON.parse(r.body).PlaySessionId === playback));
  const continuation = { resume: { offset: 4, validator: '"v1"' }, signal: new AbortController().signal };
  await assert.rejects(hub.openDownload(manager.slotId, movie, movie, { ...continuation, mediaSourceId: '9'.repeat(32) }), /forbidden/);
  assert.ok(!calls.some(r => r.path.endsWith('/Download')));
  const response = await hub.openDownload(manager.slotId, movie, movie, { ...continuation, mediaSourceId: movie });
  assert.equal(response.status, 206); assert.equal(response.headers.get('etag'), '"v1"');
  assert.deepEqual([...new Uint8Array(await response.arrayBuffer())], [0, 255, 128, 10]);
  assert.equal(calls.find(r => r.path.endsWith('/Download')).headers.range, 'bytes=4-');
  assert.equal((await hub.listWatchStates({ slotId: manager.slotId, id: movie, type: 'movie', providerIds: { tmdb: '8' }, versions: [] })).next, null);
  const api = id => owner.plugins.find(p => p.manifest.id === id);
  const restored = await api('source-mediamanager').restore(context('source-mediamanager', manager.slotId));
  assert.deepEqual(await restored.ingestCrossSourceWatchEvents([{ eventId: 'test-event' }]), { accepted: 1 });
  await restored.dispose();
  captionAccess = true;
  const captions = await api('source-jellyfin').restore(context('source-jellyfin', jelly.slotId));
  try {
    const open = () => captions.loadItemAdminState('metadata:subtitles:' + movie, 'form', 'en-US');
    const act = (view, action) => captions.performAdminAction(action, {
      queryLanguage: 'kor', exactMatch: false, queryForced: 'any', queryImpaired: 'any',
    }, view.baselineSnapshot);
    await act(await open(), 'searchSubtitles');
    for (const [index, [, , expected]] of captionSamples.entries()) {
      await act(await open(), 'previewSubtitle' + index);
      const preview = await open();
      const row = preview.schema.sections.flatMap(section => section.fields).find(field => field.id === 'line1');
      assert.equal(row.description, '<BODY><SYNC Start=1000><P Class=CC>' + expected + '</P></BODY></SAMI>');
      assert.doesNotMatch(JSON.stringify(preview), /opaque-caption-|viewer-token/);
      await act(preview, 'subtitleResults');
    }
    const results = await open();
    captionAccess = false;
    await assert.rejects(act(results, 'previewSubtitle0'), /forbidden/);
  } finally {
    captionAccess = false;
    await captions.dispose();
  }
  for (const pluginId of ['source-mediamanager', 'source-jellyfin']) {
    const adminContext = context(pluginId, 'admin-key');
    const connected = await api(pluginId).connect({ address, loginMethod: 'api-key', apiKey: 'admin-test-key' }, adminContext);
    assert.equal(connected.accountKind, 'admin-api-key');
    assert.equal(connected.playable, false);
    assert.equal(connected.sampleTransfer, undefined);
    const activity = await connected.loadAdminState('activity', 'form', 'en-US', undefined, {
      Username: 'Viewer', Order: [{ by: 'Username', direction: 'Ascending' }, { by: 'DateCreated', direction: 'Descending' }],
    });
    assert.equal(activity.query.section, 'filters');
    assert.equal(activity.values['event:0'], 'Viewer connected');
    const screens = await connected.loadAdminState('sessions', 'form', 'en-US');
    const lounge = screens.pages.find(row => row.label === 'Watch together · Lounge · Viewer');
    assert.ok(lounge);
    for (const [label, command, method] of [['Add viewer', 'addViewer', 'POST'], ['Remove viewer', 'removeViewer', 'DELETE']]) {
      const users = await connected.loadAdminState(lounge.value, 'form', 'en-US');
      const link = users.pages.find(row => row.label === label + ' · Zoe');
      const screen = await connected.loadAdminState(link.value, 'form', 'en-US');
      assert.doesNotMatch(JSON.stringify(screen), /private-panel|admin-test-key|shared-\d/);
      assert.equal(screen.schema.sections[0].fields.at(-1).id, command);
      const tag = '"shared-' + watchRequests.length + '"';
      assert.equal((await connected.performAdminAction(command, {}, screen.baselineSnapshot)).outcome, 'completed');
      assert.deepEqual(watchRequests.at(-1), [method, pluginId === 'source-mediamanager' ? tag : undefined]);
    }
    assert.deepEqual(sharedScreen.AdditionalUsers, []);
    assert.equal((await connected.loadAdminState('users')).pages[0].label, 'Viewer');
    const profile = await connected.loadAdminState('user:' + user);
    const policy = profile.schema.sections.find(section => section.id === 'policy.');
    assert.equal(policy.fields.find(field => field.id === 'policy.EnableContentDeletionFromFolders').options[0].label, 'Cinema');
    assert.equal(policy.fields.find(field => field.id === 'policy.EnabledDevices').options[0].label, 'Living room · Player');
    assert.deepEqual(profile.values['policy.EnabledDevices'], ['entry.0']);
    assert.ok(!JSON.stringify(profile).includes('private-registration'));
    const image = 'data:image/png;base64,' + portrait;
    const uploaded = await connected.performAdminAction('uploadProfileImage', { uploadProfileImage: image }, profile.baselineSnapshot);
    assert.equal(uploaded.outcome, 'completed');
    const pictureWrite = () => calls.findLast(call =>
      call.path.endsWith('/' + (pluginId === 'source-jellyfin' ? 'UserImage' : picturePath)) && call.method !== 'GET');
    assert.equal(pictureWrite().headers['if-match'], pluginId === 'source-mediamanager' ? '"empty-profile"' : undefined);
    const refreshed = await connected.loadAdminState('user:' + user);
    assert.doesNotMatch(JSON.stringify(refreshed), /admin-test-key|picture-1|data:image/);
    assert.equal(await connected.readAdminImage(refreshed.baselineSnapshot, 'previewProfileImage'), image);
    const removed = await connected.performAdminAction('deleteProfileImage', {}, refreshed.baselineSnapshot);
    assert.equal(removed.outcome, 'completed');
    assert.equal(pictureWrite().headers['if-match'], pluginId === 'source-mediamanager' ? '"profile-with-picture"' : undefined);
    assert.equal(portraitPresent, false);
    const task = await connected.loadAdminState('task:' + schedule);
    assert.equal(task.values['trigger:0:interval'], '256204778:48:05.4775807');
    assert.equal(task.values['trigger:0:limit'], '-256204778:48:05.4775808');
    assert.deepEqual(Object.keys(task.baselineSnapshot).sort(), ['page', 'revision']);
    const submitted = await connected.performAdminAction('setTrigger:new', {
      'trigger:new:type': 'StartupTrigger', 'trigger:new:limit': '256204778:48:05.4775806',
    }, task.baselineSnapshot);
    assert.equal(submitted.outcome, 'completed');
    const write = calls.findLast(call => call.path.endsWith('/' + schedule + '/Triggers'));
    assert.equal(write.headers['if-match'], pluginId === 'source-mediamanager' ? scheduleTag : undefined);
    assert.match(triggers, /"IntervalTicks":9223372036854775807,"MaxRuntimeTicks":-9223372036854775808/);
    assert.match(triggers, /"MaxRuntimeTicks":9223372036854775806/);
    const reread = await connected.loadAdminState('task:' + schedule);
    assert.equal(reread.values['trigger:1:limit'], '256204778:48:05.4775806');
    assert.equal(reread.actionDraftKeys['trigger:0:limit'], task.actionDraftKeys['trigger:0:limit']);
    await connected.performAdminAction('removeTrigger:1', {}, reread.baselineSnapshot);
    assert.equal(triggers, originalTriggers);
    if (pluginId === 'source-mediamanager') {
      const detail = await connected.loadAdminState('package:' + movie);
      const controller = new AbortController();
      assert.match(detail.values['release:0'], /Reinstalling will reuse the saved data and settings/);
      assert.match(detail.values['release:0'], /Status after installation · Disabled/);
      assert.match(detail.values['release:0'], /Automatic updates · Disabled/);
      const install = detail.schema.sections.flatMap(section => section.fields).find(field => field.id === 'install:0');
      assert.match(install.confirmMessage, /Automatic updates · Disabled/);
      const pending = connected.performAdminAction('install:0', {}, detail.baselineSnapshot, { id: attempt, signal: controller.signal });
      await Promise.race([installStarted.promise, pending.then(() => assert.fail('Installation ended before admission'))]);
      controller.abort();
      assert.equal((await pending).outcome, 'blocked');
    }
    await connected.dispose();
    const resumed = await api(pluginId).restore(adminContext);
    const state = await resumed.loadAdminState('users');
    assert.equal(state.pages[0].value, 'user:' + user);
    assert.ok(!JSON.stringify(state).includes('admin-test-key'));
    await resumed.signOut();
    assert.deepEqual(await adminContext.storage.listKeys(), []);
  }

  {
    const pluginId = 'source-bilibili-api';
    await hub.setPluginEnabled(pluginId, true);
    const count = opens;
    const pending = await hub.beginDeviceSignIn({ pluginId, deviceId: 'tv', values: { codec: 'hevc' } });
    assert.equal(pending.code, '');
    assert.equal(new URL(pending.qrUrl).searchParams.get('qrcode_key'), key);
    assert.equal(await hub.pollDeviceSignIn(pending.id), undefined);
    assert.equal(await hub.pollDeviceSignIn(pending.id), undefined);
    const paired = await hub.pollDeviceSignIn(pending.id);
    assert.equal(paired.userId, '42');
    assert.equal(opens, count + 1);
    const delivery = await hub.prepare(bvid, 0, [], true, { slotId: paired.slotId, mediaSourceId: '2' });
    assert.equal(delivery.renewable, true);
    assert.equal(delivery.mediaReferrer, 'https://www.bilibili.com');
    assert.equal(delivery.selectedQualityId, 'dash:80:hevc');
    assert.equal(delivery.separateVideo.length, 3);
    assert.equal(JSON.stringify(delivery).includes('private'), false);
    await hub.update(delivery.id, 'start', 0, false);
    bilibili.state.deadline += 900;
    const renewed = await hub.refreshStream(delivery.id, delivery.expiresAtMs);
    assert.equal(renewed.id, delivery.id);
    assert.equal(renewed.mediaReferrer, delivery.mediaReferrer);
    assert.notEqual(renewed.url, delivery.url);
    assert.notEqual(renewed.separateVideo[0].url, delivery.separateVideo[0].url);
    assert.equal(bilibili.state.signed, 2);
    await hub.update(renewed.id, 'stop', 35, true);
    await hub.removeSlot(paired.slotId);
    assert.deepEqual(await store.scopedPluginStorage(pluginId, paired.slotId).listKeys(), []);
  }

  for (const id of ['source-mediamanager', 'source-jellyfin', 'source-emby']) {
    pollMode = 'waiting'; cloudConfirmed = false;
    const count = opens, pending = await hub.beginDeviceSignIn(input(id));
    assert.equal(pending.code, id === 'source-emby' ? 'ABC12' : '123456');
    assert.equal(await hub.pollDeviceSignIn(pending.id), undefined);
    pollMode = 'confirmed'; cloudConfirmed = true;
    const paired = await hub.pollDeviceSignIn(pending.id);
    assert.equal(paired.userId, user);
    assert.equal(opens, count + 1, 'Pairing must transfer the same VM to the session');
    await hub.removeSlot(paired.slotId);
  }
  const cancelled = await hub.beginDeviceSignIn(input('source-jellyfin'));
  pollMode = 'stall'; stallStarted = Promise.withResolvers(); stallClosed = Promise.withResolvers();
  const polling = assert.rejects(hub.pollDeviceSignIn(cancelled.id));
  await stallStarted.promise; await hub.cancelDeviceSignIn(cancelled.id); await polling; await stallClosed.promise;
  assert.deepEqual(await store.scopedPluginStorage('source-jellyfin', cancelled.id).listKeys(), []);
  const embyMount = await hub.connectSlot(input('source-emby', { address: new URL('emby/', address).href }));
  assert.equal(new URL(hub.realtimeSlots().find(s => s.slotId === embyMount.slotId).url).pathname, '/base/embywebsocket');
  await checkTransfer(embyMount);
  assert.equal(await hub.setProfileLock(embyMount.slotId, '0168'), 'accepted');
  await hub.lockProfiles();
  assert.equal(hub.realtimeSlots().some(s => s.slotId === embyMount.slotId), false);
  await assert.rejects(hub.playbackDevices(embyMount.slotId));
  await assert.rejects(hub.testTransfer(embyMount.slotId, 'locked'));
  assert.equal(await hub.unlockProfile(embyMount.slotId, '168'), 'rejected');
  assert.equal(await hub.unlockProfile(embyMount.slotId, '0168'), 'accepted');
  assert.equal(hub.realtimeSlots().some(s => s.slotId === embyMount.slotId), true);
  await hub.removeSlot(embyMount.slotId);

  {
    const { slotId } = await hub.connectSlot(input('source-emby', {
      address: new URL('home/', address).href, username: 'reader', password: 'tv-sections',
    }));
    const { revision } = await hub.presentation(slotId, { television: true });
    const editor = await hub.homeEditor(slotId, revision);
    assert.deepEqual(editor.trackLanguages.audioLanguage.map(choice => choice.value), ['en', 'ja']);
    assert.deepEqual(editor.blocks.map(row => row.title), ['Hiking', 'Watch later']);
    const lookup = (group, saved) => hub.homeCandidates(slotId, revision, { group, offset: 0, types: ['movies'], saved });
    assert.deepEqual(await lookup('tags', ['91']), { entries: [{ value: '91', label: 'Quiet' }], next: null });
    assert.deepEqual(await lookup('playlist', ['51']), { entries: [{ value: '51', label: 'Evening' }], next: null });
    await hub.removeSlot(slotId);
  }

  await hub.setPluginEnabled('source-tmdb', true);
  const metadata = await hub.connectSlot({ pluginId: 'source-tmdb', deviceId: 'tv',
    values: { baseUrl: new URL('/metadata/', address).href, apiToken: 'metadata-token' } });
  assert.equal(metadata.playable, false);
  assert.equal(calls.find(r => r.path.endsWith('/discover/movie')).headers.authorization, 'Bearer metadata-token');
  const discovery = (await hub.browseMerged('movie')).entries.find(entry => entry.cardSlotId === metadata.slotId);
  assert.ok(discovery);
  const publicDetail = await hub.resolveMergedEntry(discovery);
  assert.equal(publicDetail.metadataOnlyFallback, true);
  assert.equal(publicDetail.overview, 'Unabridged discovery synopsis');
  assert.equal(publicDetail.discoveryDetail?.duration, 92 * 60);
  assert.match(publicDetail.discoveryDetail?.backdropUrl, /landscape.jpg$/);
  assert.equal(publicDetail.discoveryDetail?.people[0].role, 'Visitor');
  assert.equal((await hub.discoveryEpisodes(metadata.slotId, '88', '1'))[0]?.duration, 27 * 60);
  assert.deepEqual(publicDetail.playableSources, []);
  negotiation = { entered: Promise.withResolvers(), resume: Promise.withResolvers() };
  const tunerCloses = () => calls.filter(r => r.path.endsWith('LiveStreams/Close')).length;
  const beforeClose = tunerCloses();
  const late = assert.rejects(hub.prepareLiveChannel(manager.slotId, channel, ['application/vnd.apple.mpegurl'], false), /request/);
  await negotiation.entered.promise;
  const closing = hub.close().then(() => owner.close());
  negotiation.resume.resolve();
  await Promise.all([closing, late]);
  assert.equal(tunerCloses(), beforeClose + 1, 'Closing a library must return a late tuner allocation in its owning VM');
  negotiation = undefined;
  const second = sandbox(), reopened = createLibraryHub(second.plugins, '1', { mediaStore: store });
  await reopened.restorePersistedState();
  assert.deepEqual((await reopened.listSlots()).slots.map(s => s.slotId).sort(), [manager.slotId, jelly.slotId, metadata.slotId].sort());
  assert.equal((await reopened.listSyncGroups(manager.slotId)).groups[0].name, 'Sunday');

  const alternate = second.plugins.find(p => p.manifest.id === 'alternate-source');
  const a = await alternate.connect({ username: 'one' }, context('alternate-source', 'first'));
  const b = await alternate.connect({ username: 'two' }, context('alternate-source', 'second'));
  assert.deepEqual(await a.browseMovies(), { entries: [{ id: '1', title: 'one' }], next: null });
  assert.deepEqual(await b.browseMovies(), { entries: [{ id: '1', title: 'two' }], next: null });
  assert.equal(a.privateValue, undefined); assert.equal(a.listSyncGroups, undefined);
  assert.equal(await a.readDanmakuSidecar('combined-signals', new AbortController().signal), 'TimeoutError');
  const request = { signal: new AbortController().signal };
  const empty = await a.openDownload(movie, 'no-content', request);
  assert.equal(empty.body, null); assert.equal(await empty.text(), ''); assert.equal((await empty.arrayBuffer()).byteLength, 0);
  assert.equal(await (await a.openDownload(movie, 'text', request)).text(), 'Hello 🌙');
  const copied = await a.openDownload(movie, 'copy', request), clone = copied.clone();
  assert.deepEqual([...new Uint8Array(await clone.arrayBuffer())], [91, 255]);
  assert.equal(copied.bodyUsed, false);
  assert.deepEqual([...new Uint8Array(await copied.arrayBuffer())], [91, 255]);
  assert.equal(await a.readDanmakuSidecar('binary'), '0,255,128');
  await assert.rejects(a.readDanmakuSidecar('/outside'));
  await assert.rejects(a.readDanmakuSidecar('forward'));
  await assert.rejects(a.readDanmakuSidecar('https://outside.invalid'));
  assert.ok(!calls.some(r => r.path === '/outside'));
  const transformed = await b.openDownload(movie, 'inverted', { signal: new AbortController().signal });
  assert.equal(transformed.headers.get('x-transform'), 'invert');
  assert.deepEqual(new Uint8Array(await transformed.arrayBuffer()), binary.map(n => n ^ 255));
  const controller = new AbortController();
  const large = await a.openDownload(movie, 'original', { signal: controller.signal });
  const reader = large.body.getReader();
  assert.ok((await reader.read()).value.length <= 65536);
  controller.abort(); await assert.rejects(reader.read());
  stallClosed = Promise.withResolvers();
  const slow = await a.openDownload(movie, 'self-cancel', request), reading = slow.body.getReader();
  assert.deepEqual([...(await reading.read()).value], [63]);
  const rejected = assert.rejects(reading.read());
  await a.readDanmakuSidecar('cancel-download'); await rejected; await stallClosed.promise;
  stallStarted = Promise.withResolvers(); stallClosed = Promise.withResolvers();
  const signal = new AbortController(), stalled = assert.rejects(b.readDanmakuSidecar('stall', signal.signal));
  await stallStarted.promise; signal.abort(); await stalled; await stallClosed.promise;
  await a.dispose(); await assert.rejects(a.browseMovies(), /closed/);
  assert.equal(await context('alternate-source', 'first').storage.get('disposed'), 'one');
  assert.equal((await b.browseMovies()).entries[0].title, 'two');
  await b.signOut();
  stallStarted = Promise.withResolvers(); stallClosed = Promise.withResolvers();
  const connecting = assert.rejects(reopened.connectSlot(input('alternate-source', { stall: true })));
  await stallStarted.promise; await reopened.setPluginEnabled('alternate-source', false);
  await connecting; await stallClosed.promise;
  await reopened.close(); await second.close();

  const programs = tvPlaybackPrograms(effects);
  const [comments] = programs.danmaku;
  const direct = commentPort(await open(comments.bytecode()), async () => { throw Error('Unexpected service'); }, () => {});
  try {
    const info = await direct.call('initialize', { appVersion: '1', locale: 'en-US', deviceId: 'player' });
    assert.equal(info.canFindMatches, false);
    const fp = { title: 'Moon', episodeNumber: 7, prefixMd5: 'a'.repeat(32) };
    const rules = [{ id: 'hide', kind: 'keyword', enabled: true, pattern: 'blocked' }];
    assert.equal(await direct.call('load', fp, {}, undefined, rules), 1);
    assert.deepEqual((await direct.call('window', 3)).map(row => row.text), ['Moon 7 aaaa en-US']);
    assert.equal(await direct.call('filter', []), 2);
  } finally { await direct.close(); }
  const shaderOwner = scope => tvShaderCatalog(programs['video-shader'], scope, host, (id, slot) => store.scopedPluginStorage(id, slot), '1', 'en-US');
  const shaders = shaderOwner('first'), otherShaders = shaderOwner('second');
  const passes = await shaders.passes('shader-pack', 'hq');
  assert.ok(passes.some(p => p.glsl.includes('glsl/FSR.glsl')));
  const name = async catalog => (await catalog.passes('stateful-shader', 'hq'))[0].name;
  assert.equal(await name(shaders), 'Heap 1, storage 1');
  assert.equal(await name(otherShaders), 'Heap 1, storage 1');
  assert.equal(await name(shaders), 'Heap 2, storage 2');
  await shaders.release();
  assert.equal(await name(shaders), 'Heap 1, storage 3');
  await Promise.all([shaders.close(), otherShaders.close()]);
  await assert.rejects(shaders.passes('shader-pack', 'hq'), /closed/);
  const filters = tvFilterCatalog(programs['playback-filter'], host), otherFilters = tvFilterCatalog(programs['playback-filter'], host);
  const filter = 'standard-playback-filters';
  const [preset] = await filters.plans(filter, ['crop']);
  assert.deepEqual(await filters.detect(filter, preset.id, { width: 10, height: 10, rows: [0,0,90,90,90,90,90,90,0,0],
    columns: Array(10).fill(90), pts: 1, epoch: 0 }), { left: 0, top: 2, right: 0, bottom: 2 });
  const filterName = async f => (await f.plans('stateful-filter', ['resample']))[0].name;
  assert.equal(await filterName(filters), 'Heap 1');
  assert.equal(await filterName(otherFilters), 'Heap 1');
  assert.equal(await filterName(filters), 'Heap 2');
  const stale = assert.rejects(filterName(filters), /closed/);
  await filters.close(); await stale; await otherFilters.close();
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const opening = tvFilterCatalog(programs['playback-filter'], { async open(image) { entered.resolve(); await gate.promise; return open(image); } });
  const interrupted = assert.rejects(filterName(opening), /closed/);
  await entered.promise;
  const retired = opening.close(); gate.resolve(); await retired; await interrupted;
  // Disable while the native constructor is still running. Re-enabling the same ID
  // must not dispatch the previous call into the late heap or strand the VM.
  const policy = tvPlaybackPolicy(Object.values(programs).flat(), async () => store);
  const held = Promise.withResolvers(), started = Promise.withResolvers(), disposed = Promise.withResolvers();
  await policy.activate('playback-filter', 'stateful-filter');
  let first = true, exchanged = 0;
  const revoked = tvFilterCatalog(programs['playback-filter'], { async open(image) {
    if (!first) return open(image);
    first = false; started.resolve(); await held.promise;
    const vm = await open(image);
    return { exchange(message) { exchanged++; return vm.exchange(message); },
      async release() { await vm.release(); disposed.resolve(); } };
  } }, policy.grant);
  const rejectedPlan = assert.rejects(filterName(revoked), /forbidden/);
  await started.promise;
  await policy.set('stateful-filter', false);
  await rejectedPlan;
  await assert.rejects(filterName(revoked), /forbidden/);
  await policy.set('stateful-filter', true);
  await policy.resume('playback-filter', 'stateful-filter');
  assert.equal(await filterName(revoked), 'Heap 1');
  held.resolve(); await disposed.promise;
  assert.equal(exchanged, 0);
  await revoked.close();
  // Resetting to on-demand must leave the saved shader data in SQLite, but
  // neither a recreated surface nor the old catalog can run that package.
  const restoredShader = tvShaderCatalog(programs['video-shader'], 'first', host, (id, slot) => store.scopedPluginStorage(id, slot),
    '1', 'en-US', policy.grant);
  const grant = await policy.activate('video-shader', 'stateful-shader');
  assert.equal(await name(restoredShader), 'Heap 1, storage 4');
  await policy.set('stateful-shader', 'on-demand');
  assert.ok(grant.aborted);
  const before = opens;
  await assert.rejects(policy.resume('video-shader', 'stateful-shader'), /forbidden/);
  await assert.rejects(name(restoredShader), /forbidden/);
  assert.equal((await store.listPluginEnabledStates()).has('stateful-shader'), false);
  assert.equal(opens, before, 'A stale preset must not open another VM');
  await policy.activate('video-shader', 'stateful-shader');
  assert.equal(await name(restoredShader), 'Heap 1, storage 5');
  await restoredShader.close();
  const [mask] = programs['video-mask'];
  const maskPort = commentPort(await open(mask.bytecode()), async () => null, () => {});
  try { await maskPort.call('initialize', { appVersion: '1', locale: 'en-US' }); assert.ok(await maskPort.call('describe', {})); }
  finally { await maskPort.close(); }
  assert.equal(releases, opens);
  await rm(installed, { recursive: true });
  await mkdir(installed);
  assert.deepEqual(compile(installed), [], 'retired packages must not return from the bytecode cache');
  const require = createRequire(import.meta.url);
  await exercisePackageUpdates(installed, async () => {
    const before = await readFile(assets);
    try { compile(installed); }
    catch (error) {
      assert.deepEqual(await readFile(assets), before);
      assert.ok(!(await readdir(compiled)).some(name => name.startsWith('.compile-')));
      throw error;
    }
    delete require.cache[require.resolve(assets)];
    return require(assets).playbackFilters;
  }, entries => tvFilterCatalog(entries, { async open(image) {
    const file = path.join(temp, createHash('sha256').update(image).digest('hex') + '.hbc');
    await writeFile(file, Buffer.from(image, 'base64'));
    files.set(image, file);
    return open(image);
  } }));
  assert.equal(releases, opens);
  await cp(fixture, path.join(installed, 'alias'), { recursive: true });
  assert.throws(() => compile(installed), /Invalid plugin directory: alias/);
  processVMs.stdin.end();
  assert.equal((await exited)[0], 0);
  console.log(`Verified ${opens} isolated Hermes VMs, scoped sessions, pairing, playback, sync, binary streams, cancellation and release.`);
} finally {
  await Promise.all(owners.map(owner => owner.close()));
  if (processVMs.exitCode === null) processVMs.kill();
  server.closeAllConnections(); server.close(); sqlite.close();
  await rm(temp, { recursive: true, force: true });
}
