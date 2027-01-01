import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Docker can return from stop while removal of a detached --rm container
// is still in progress. Do not mount the volume in another writer until
// the daemon also reports that the old container is gone.
export async function verifyRemoval(docker, name) {
  const deadline = Date.now() + 15000;
  for (;;) {
    const id = docker('ps', '-aq', '--filter', 'name=^/' + name + '$');
    if (!id) return;
    if (Date.now() >= deadline) assert.fail('Container still present after shutdown: ' + name + ' (' + id + ')');
    await sleep(200);
  }
}

// Mount the same tested build in each disposable container. The volume holding
// the server is writable. Movies, stopped catalogs and SSH keys are read-only.
function containerServer(env, args, managed, { image, movies, movieTarget = movies, artwork, artworkSource = artwork, catalogs = [], ssh }) {
  const name = 'manager-setup-' + randomUUID();
  const bind = (source, target = source, readOnly = true) => ['--mount',
    'type=bind,source=' + source + ',target=' + target + (readOnly ? ',readonly' : '')];
  const variables = ['MEDIAMANAGER_POSTGRES', 'MEDIAMANAGER_HTTP_PORT', 'MEDIAMANAGER_DATA_DIR',
    'MEDIAMANAGER_MIGRATION_WORKSPACE', 'MEDIAMANAGER_MIGRATION_EMBY', ...ssh ? [
      'MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_STORAGE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_MIGRATION_SSH_CONFIG',
      'MEDIAMANAGER_MIGRATION_SSH_RECEIVER', 'MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER',
    ] : []];
  const writable = [managed ?? env.MEDIAMANAGER_MIGRATION_WORKSPACE, ...artwork ? [artwork] : []];
  const readOnly = [movies, ...catalogs, ...ssh ? [ssh] : []];
  const invoke = (...argv) => execFileSync('docker', argv, { encoding: 'utf8', timeout: 75000 }).trim();
  const child = spawn('docker', ['run', '--name', name, '--init', '--rm', '--network=host', '--read-only',
    '--user', process.getuid() + ':' + process.getgid(), '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--tmpfs', '/tmp:rw,nosuid,nodev', '--workdir', '/server', '--env', 'HOME=/tmp',
    ...bind(env.MEDIAMANAGER_SERVER_ROOT, '/server'), ...bind(env.MEDIAMANAGER_WEB_DIR, '/web'),
    '--env', 'MEDIAMANAGER_WEB_DIR=/web', ...variables.filter(key => env[key]).flatMap(key => ['--env', key]),
    ...writable.flatMap(folder => bind(folder === artwork ? artworkSource : folder, folder, false)),
    ...readOnly.flatMap(folder => bind(folder, folder === movies ? movieTarget : folder)),
    image, 'node', ...args], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  return {
    child,
    async verify() {
      const mounts = JSON.parse(invoke('inspect', '--format', '{{json .Mounts}}', name));
      for (const root of [...writable, ...readOnly]) {
        const mount = mounts.find(entry => entry.Destination === (root === movies ? movieTarget : root));
        assert.equal(mount?.Source, root === artwork ? artworkSource : root);
        assert.equal(mount.RW, writable.includes(root));
      }
      const source = env.MEDIAMANAGER_MIGRATION_EMBY;
      if (source) {
        assert.ok(catalogs.includes(source));
        const files = () => readdir(join(source, 'data')).then(names => names.sort());
        const before = await files();
        const inspection = JSON.parse(invoke('exec', name, 'node', 'tools/database/emby.ts', 'inspect', '--source', source));
        assert.ok(inspection.identity);
        assert.ok(inspection.counts.users >= 2 && inspection.counts.MediaItems > 0);
        assert.deepEqual(await files(), before, 'Emby inspection must not create SQLite sidecars');
      }
    },
    stop() { invoke('stop', '--time', '60', name); },
    removed() { return verifyRemoval(invoke, name); },
  };
}

// Use a stable port through the production lifecycle's cold restart. Only
// ephemeral fixture instances and private Docker mounts are passed here.
export async function migrationServer(t, environment, managed, requestedPort = 0, reopen = false, container) {
  const net = createServer().listen(requestedPort, '127.0.0.1');
  await once(net, 'listening');
  const { port } = net.address();
  await new Promise(resolve => net.close(resolve));
  const env = { ...environment, MEDIAMANAGER_WEB_DIR: resolve('apps/web/dist') };
  const reinstall = reopen === 'after-handoff';
  if (reinstall) {
    assert.ok(managed);
    env.MEDIAMANAGER_HTTP_PORT = String(port);
  } else if (reopen === true && managed && requestedPort) {
    // Reopen the managed installation exactly as the previous process left
    // it. The caller's environment can still point at an older sealed instance.
    const target = JSON.parse(await readFile(env.MEDIAMANAGER_TARGET ?? join(managed, 'current.json'), 'utf8'));
    const xml = await readFile(join(target.instancePath, 'config/network.xml'), 'utf8');
    assert.ok(xml.includes('<InternalHttpPort>' + port + '</InternalHttpPort>'));
  } else {
    const file = join(environment.MEDIAMANAGER_INSTANCE, 'config/network.xml');
    let xml = (await readFile(file, 'utf8')).replace(/<InternalHttpPort>\d+<\/InternalHttpPort>/,
      '<InternalHttpPort>' + port + '</InternalHttpPort>');
    if (!xml.includes('<LocalNetworkAddresses>')) xml = xml.replace('</NetworkConfiguration>',
      '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses><AutoDiscovery>false</AutoDiscovery></NetworkConfiguration>');
    assert.ok(xml.includes('<InternalHttpPort>' + port + '</InternalHttpPort>'));
    await writeFile(file, xml);
  }
  if (managed) {
    const { publishProductionTarget } = await import(pathToFileURL(
      join(process.env.MEDIAMANAGER_SERVER_ROOT, 'src/production-target.js')).href);
    if (!reopen) await publishProductionTarget(join(managed, 'current.json'), { instancePath: env.MEDIAMANAGER_INSTANCE,
      postgresSchema: env.MEDIAMANAGER_POSTGRES_SCHEMA, storageConfigurationPath: env.MEDIAMANAGER_STORAGE ?? null,
      postgresUrlEnvironment: 'MEDIAMANAGER_POSTGRES' }, { environment: env });
    env.MEDIAMANAGER_DATA_DIR = managed;
    for (const key of ['MEDIAMANAGER_INSTANCE', 'MEDIAMANAGER_POSTGRES_SCHEMA', 'MEDIAMANAGER_STORAGE']) delete env[key];
  }
  const base = 'http://127.0.0.1:' + port;
  const args = ['src/main.js', ...reinstall ? ['--setup-after-handoff'] : []];
  const runtime = container && containerServer(env, args, managed, container);
  const child = runtime?.child ?? spawn(process.execPath, args, { cwd: process.env.MEDIAMANAGER_SERVER_ROOT,
    env, stdio: ['ignore', 'ignore', 'pipe'] });
  const done = once(child, 'close');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', line => {
    const names = line.match(/\b(?:[A-Za-z]+Error|E[A-Z_]{3,})\b/g);
    if (names) t.diagnostic('Server ' + names.join(', '));
  });
  async function close() {
    if (child.exitCode === null && !child.signalCode) {
      if (runtime) runtime.stop();
      else child.kill('SIGTERM');
    }
    const [exit, signal] = await done;
    if (runtime) {
      await runtime.removed();
      assert.deepEqual([exit, signal], [0, null], 'The container must close the server cleanly');
    }
  }
  try {
    for (let tries = 0; tries < 120; tries++) {
      if (child.exitCode !== null) assert.fail('Server exit ' + child.exitCode);
      const response = await fetch(base + '/System/Info/Public', { signal: t.signal }).catch(() => undefined);
      if (response?.ok) {
        await runtime?.verify();
        return { base, close, info: await response.json() };
      }
      await sleep(250, undefined, { signal: t.signal });
    }
    assert.fail('Server did not start');
  } catch (error) { await close(); throw error; }
}
