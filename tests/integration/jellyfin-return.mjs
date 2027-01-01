import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { assertArtwork } from './artwork.mjs';
import { verifyRemoval } from './migration-server.mjs';

const docker = (...args) => execFileSync('docker', args, { timeout: 45000, encoding: 'utf8' }).trim();

// Use the original login, never a token copied out of a stopped database.
// The second process must see the first one's committed writes on the same
// two mounts. Neither process receives MediaManager database credentials.
async function visit(t, server, { root, port, movies, artwork, image, account, serverId, userId }, inspect) {
  const { stopNativeReference } = await server('tools/compat/native-shutdown.ts');
  const { prepareNativeApplicationData } = await server('tools/validation/native-application-data.ts');
  const { runtimeEnvironment } = await prepareNativeApplicationData(root);
  const { MM_JELLYFIN_DLL: dll, MM_JELLYFIN_DOTNET: dotnet, MEDIAMANAGER_FFMPEG: ffmpeg } = process.env;
  assert.ok(dll && dotnet && ffmpeg);
  const args = [dll, '--nowebclient', '--datadir', join(root, 'data'), '--configdir', join(root, 'config'),
    '--cachedir', join(root, 'cache'), '--logdir', join(root, 'log'), '--ffmpeg', ffmpeg];
  const name = 'jellyfin-return-' + randomUUID();
  const env = { PATH: process.env.PATH, DOTNET_ROOT: dirname(dotnet), HOME: '/tmp', ...runtimeEnvironment };
  const mounts = [root, artwork, movies, dirname(dll), dirname(dotnet), dirname(ffmpeg)];
  const child = image ? spawn('docker', ['run', '--name', name, '--init', '--rm', '--network=host', '--read-only',
    '--user', process.getuid() + ':' + process.getgid(), '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--tmpfs', '/tmp:rw,nosuid,nodev', '--workdir', root, '--env', 'HOME', '--env', 'DOTNET_ROOT', '--env', 'XDG_CONFIG_HOME',
    ...mounts.flatMap(folder => ['--mount', 'type=bind,source=' + folder + ',target=' + folder +
      (folder === root || folder === artwork ? '' : ',readonly')]), image, dotnet, ...args],
  { env, stdio: ['ignore', 'pipe', 'pipe'] }) :
    spawn(dotnet, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '', launchError, token;
  child.once('error', error => { launchError = error; });
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { log += chunk; });
  const base = 'http://127.0.0.1:' + port + '/';
  const client = 'MediaBrowser Client="Return", Device="CI", DeviceId="' + name + '", Version="1"';
  async function request(route, body, extra) {
    const upload = Buffer.isBuffer(body);
    const response = await fetch(base + route, {
      headers: { Authorization: client + (token ? ', Token="' + token + '"' : ''), ...extra,
        ...body && { 'Content-Type': upload ? 'image/png' : 'application/json' } },
      signal: AbortSignal.timeout(10000), method: body === undefined ? 'GET' : 'POST',
      body: upload ? body.toString('base64') : JSON.stringify(body),
    });
    assert.ok(response.ok, route + ' returned ' + response.status);
    return response;
  }
  const deployment = image ? 'docker' : 'native';
  try {
    const deadline = Date.now() + 60000;
    while (!log.includes('Main: Startup complete')) {
      if (launchError) throw launchError;
      if (child.exitCode !== null || child.signalCode || Date.now() >= deadline) {
        const causes = log.match(/\b[A-Za-z.]+Exception\b/g) ?? [];
        assert.fail('Jellyfin ' + deployment + ' failed to start, exit=' + child.exitCode + ', errors=' + [...new Set(causes)]);
      }
      await sleep(100, undefined, { signal: t.signal });
    }
    if (image) {
      const actual = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name));
      for (const folder of mounts) {
        const mount = actual.find(row => row.Destination === folder);
        assert.equal(mount?.Source, folder);
        assert.equal(mount.RW, folder === root || folder === artwork);
      }
    }
    const info = await (await request('System/Info/Public')).json();
    assert.equal(info.Id, serverId);
    assert.equal(info.StartupWizardCompleted, true);
    assert.equal(info.Version, '13.0.0');
    const login = await (await request('Users/AuthenticateByName', account)).json();
    token = login.AccessToken;
    assert.ok(token);
    assert.equal(login.ServerId, serverId);
    assert.equal(login.User.Id, userId);
    assert.equal(login.User.Policy.IsAdministrator, true);
    await inspect(request);
  } finally {
    try {
      if (token) {
        await stopNativeReference(child, async () => {
          const response = await request('System/Shutdown', {});
          await response.body?.cancel();
          return response.status;
        }, receipt => t.diagnostic(JSON.stringify({ deployment, shutdown: receipt })));
      } else if (child.pid && child.exitCode === null && !child.signalCode) {
        const ended = new Promise(resolve => child.once('close', resolve));
        child.kill('SIGKILL');
        await ended;
      }
    } finally {
      if (image) {
        if (docker('ps', '-q', '--filter', 'name=^/' + name + '$')) docker('stop', '--time', '15', name);
        await verifyRemoval(docker, name);
      }
    }
  }
}

export async function verifyJellyfinReturn(t, server, state) {
  const { root, serverId, movies, artwork, film, subtitle, movie, episode, ticks, episodeTicks, image } = state;
  const { inspectInstanceConfiguration } = await server('src/configuration.js');
  const { fileHash, inventory } = await server('src/migration/emby/files.js');
  const { startOwnedMediaProxy } = await server('tests/helpers/library-exchange-media-proxy.ts');
  const config = await inspectInstanceConfiguration(root);
  assert.equal(config.serverId, serverId);
  assert.equal(config.metadataPath, artwork);
  const port = Number(config.networkConfiguration.InternalHttpPort);
  assert.ok(port > 0);
  const original = await inventory(movies);
  const database = join(root, 'data/data/jellyfin.db');
  const before = await fileHash(database);
  const media = (await readdir(movies, { recursive: true })).filter(file => /\.(webm|srt)$/i.test(file))
    .map(file => join(movies, file));
  assert.ok(media.includes(film) && media.includes(subtitle) && media.includes(episode.Path));
  // The designated server reads local media through its loopback HTTP
  // adapter. Only the exact, pre-hashed test files are exposed to it.
  const proxy = await startOwnedMediaProxy(await Promise.all(media.map(async filename => ({
    filename, contentType: filename === subtitle ? 'application/x-subrip' : 'video/webm',
    expected: { bytes: (await stat(filename)).size, sha256: await fileHash(filename) },
  }))));
  const updated = { ticks: 155 * 10000000, episodeTicks: 95 * 10000000 };
  const inspect = async (request, changed) => {
    const positions = changed ? updated : { ticks, episodeTicks };
    for (const [item, expected] of [[movie, positions.ticks], [episode, positions.episodeTicks]]) {
      const record = await (await request('Items/' + item.Id)).json();
      assert.equal(record.Id, item.Id);
      assert.equal(record.UserData.PlaybackPositionTicks, expected);
      assert.equal(record.UserData.Played, false);
      if (item === movie) {
        assert.equal(record.UserData.IsFavorite, !changed);
        assert.ok(record.MediaStreams.some(row => row.Type === 'Subtitle' && row.IsExternal));
      }
    }
    await assertArtwork(await request('Items/' + movie.Id + '/Images/Primary'), changed ? 'red' : 'blue');
    const stream = await request('Videos/' + movie.Id + '/stream?Static=true&MediaSourceId=' + movie.Id,
      undefined, { Range: 'bytes=1024-2047' });
    assert.equal(stream.status, 206);
    assert.deepEqual(Buffer.from(await stream.arrayBuffer()), (await readFile(film)).subarray(1024, 2048));
  };
  try {
    await visit(t, server, { ...state, port, image: undefined }, async request => {
      await inspect(request, false);
      const red = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=red:size=180x270',
        '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
      await (await request('Items/' + movie.Id + '/Images/Primary', red)).arrayBuffer();
      for (const [item, value] of [[movie, updated.ticks], [episode, updated.episodeTicks]]) {
        await (await request('UserItems/' + item.Id + '/UserData', {
          IsFavorite: false, Played: false, PlaybackPositionTicks: value,
        })).arrayBuffer();
      }
      await inspect(request, true);
    });
    assert.notEqual(await fileHash(database), before);
    await visit(t, server, { ...state, port, image }, request => inspect(request, true));
    assert.deepEqual(proxy.report.errors, []);
    assert.deepEqual(await inventory(movies), original);
    const stopped = await inventory(root);
    return { ...updated, verifyStopped: async () => {
      assert.deepEqual(await inventory(root), stopped, 'Reinstallation modified the stopped Jellyfin installation');
      assert.deepEqual(await inventory(movies), original, 'Reinstallation modified the media files');
    } };
  } finally { await proxy.close(); }
}
