import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Writable } from 'node:stream';
import { promisify } from 'node:util';
import { verifyRemoval } from './migration-server.mjs';
import { watchHandoff } from './handoff-space.mjs';

export function transferImage() {
  const image = execFileSync('docker', ['build', '--quiet', '-'], {
    encoding: 'utf8', timeout: 180000, input: [
      'FROM node:24.16.0-bookworm-slim',
      'RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core openssh-client openssh-server',
      // ssh resolves the current numeric UID even when -F specifies all paths.
      'RUN mkdir -p /run/sshd && usermod -u ' + process.getuid() + ' node && groupmod -g ' + process.getgid() + ' node',
      '',
    ].join('\n'),
  }).trim();
  assert.match(image, /^sha256:[a-f0-9]{64}$/);
  return image;
}

function dockerReceiver(image, keys, data, libraries, limited) {
  const name = 'manager-receiver-' + randomUUID();
  const docker = (...args) => execFileSync('docker', args, { timeout: 45000, encoding: 'utf8' }).trim();
  const mounts = [keys, data, process.env.MEDIAMANAGER_SERVER_ROOT, ...libraries.map(row => row.root)];
  docker('run', '-d', '--rm', '--init', '--name', name, '-p', '127.0.0.1::2222', '--user', process.getuid() + ':' + process.getgid(),
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev',
    ...limited ? ['--tmpfs', '/delivery:rw,noexec,nosuid,nodev,size=65536,mode=1777'] : [],
    ...mounts.flatMap(folder => ['--mount', 'type=bind,source=' + folder + ',target=' + folder + (folder === data ? '' : ',readonly')]),
    image, '/usr/sbin/sshd', '-D', '-e', '-f', join(keys, 'sshd_config'));
  return {
    connection() {
      const active = JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name));
      for (const folder of mounts) {
        const mount = active.find(entry => entry.Destination === folder);
        assert.equal(mount?.Source, folder);
        assert.equal(mount.RW, folder === data);
      }
      const published = docker('port', name, '2222/tcp');
      assert.match(published, /^127\.0\.0\.1:[0-9]+$/);
      return Number(published.split(':')[1]);
    },
    async close() {
      if (docker('ps', '-q', '--filter', 'name=^/' + name + '$')) docker('stop', '--time', '15', name);
      await verifyRemoval(docker, name);
    },
  };
}

// Hand the socket to sshd in inetd mode. Neither a native sender nor a
// container with host networking needs access to the receiver's keys.
async function nativeReceiver(keys) {
  const children = new Set();
  const listener = createServer({ pauseOnConnect: true }, socket => {
    const child = spawn('/usr/sbin/sshd', ['-i', '-e', '-f', join(keys, 'sshd_config')],
      { stdio: [socket, socket, 'inherit'] });
    children.add(child);
    child.once('close', () => {
      children.delete(child);
      socket.destroy();
    });
  });
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  return {
    connection: () => listener.address().port,
    async close() {
      const closed = once(listener, 'close');
      listener.close();
      for (const child of children) child.kill('SIGTERM');
      await closed;
    },
  };
}

export async function receiverFixture(t, serverId, libraries, image, { limited = false } = {}) {
  // StrictModes checks every ancestor of authorized_keys back to the
  // account's home. A private subdirectory of world-writable /tmp fails.
  const root = await mkdtemp(join(userInfo().homedir, '.mm-receiver-'));
  let endpoint;
  t.after(async () => {
    try { await endpoint?.close(); }
    finally { await rm(root, { force: true, recursive: true }); }
  });
  const cli = join(process.env.MEDIAMANAGER_SERVER_ROOT, 'tools/database/stream-jellyfin.ts');
  const keys = join(root, 'receiver'), sender = join(root, 'sender'), data = join(root, 'data');
  for (const folder of [keys, sender, data]) await mkdir(folder, { mode: 0o700 });
  const volume = limited ? '/delivery' : join(data, 'incoming');
  if (limited) assert.ok(image);
  else await mkdir(volume, { mode: 0o700 });
  const output = join(volume, libraries ? 'returned-server' : 'returned.db'), config = join(sender, 'config');
  for (const value of [root, cli, process.execPath, serverId, userInfo().username]) assert.match(value, /^[a-zA-Z0-9_./-]+$/);
  for (const name of [join(keys, 'host'), join(sender, 'transfer')])
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', name]);
  await writeFile(join(keys, 'authorized_keys'), 'restrict ' + await readFile(join(sender, 'transfer.pub'), 'utf8'), { mode: 0o600 });
  await writeFile(join(sender, 'known_hosts'), 'isolated-receiver ' + await readFile(join(keys, 'host.pub'), 'utf8'), { mode: 0o600 });
  const approved = join(keys, 'mounts.json');
  if (libraries) await writeFile(approved, JSON.stringify(libraries), { mode: 0o600 });
  const account = image ? 'node' : userInfo().username;
  const receiver = [image ? '/usr/local/bin/node' : process.execPath, cli, libraries ? 'instance-receiver' : 'receiver',
    '--expect-server-id', serverId, '--output', output, ...libraries ? ['--libraries', approved] : []].join(' ');
  await writeFile(join(keys, 'sshd_config'), [
    'HostKey ' + join(keys, 'host'), 'AuthorizedKeysFile ' + join(keys, 'authorized_keys'),
    ...image ? ['Port 2222', 'PidFile none', 'AddressFamily inet'] : [],
    'AllowUsers ' + account, 'StrictModes yes', 'AuthenticationMethods publickey', 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'UsePAM no', 'PermitTTY no', 'AllowAgentForwarding no',
    'DisableForwarding yes', 'PermitUserRC no', 'ForceCommand ' + receiver, '',
  ].join('\n'), { mode: 0o600 });
  endpoint = image ? dockerReceiver(image, keys, data, libraries ?? [], limited) : await nativeReceiver(keys);
  await writeFile(config, [
    'Host isolated-receiver', 'User ' + account, 'HostName 127.0.0.1', 'HostKeyAlias isolated-receiver',
    'Port ' + endpoint.connection(),
    'IdentityFile ' + join(sender, 'transfer'), 'IdentitiesOnly yes',
    'UserKnownHostsFile ' + join(sender, 'known_hosts'), 'RemoteCommand ' + receiver, '',
  ].join('\n'), { mode: 0o600 });
  // Fail early with SSH diagnostics if the runner cannot start the isolated
  // receiver. No source bytes or credentials are passed during this check.
  const { stdout: preview } = await promisify(execFile)('ssh', ['-n', '-a', '-T', '-F', config, '-o', 'BatchMode=yes',
    '-o', 'ConnectionAttempts=6', '-o', 'StrictHostKeyChecking=yes', 'isolated-receiver'], { encoding: 'utf8', timeout: 15000 });
  const [hello, closed] = preview.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(hello.output, output);
  assert.equal(hello.serverId, serverId);
  if (limited) assert.equal(hello.availableBytes, '65536');
  assert.match(hello.destination, /^[0-9a-f]{64}$/);
  assert.equal(closed.review, true);
  if (libraries) assert.deepEqual(hello.libraries, libraries.map(row => row.root));
  else assert.equal(closed.destination, hello.destination);
  return { output, volume, sender, image, destination: hello.destination, wholeInstance: !!libraries, environment: { MEDIAMANAGER_MIGRATION_SSH_CONFIG: config,
    [libraries ? 'MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER' : 'MEDIAMANAGER_MIGRATION_SSH_RECEIVER']: 'isolated-receiver' } };
}

// Keep both SSH endpoints, the PostgreSQL projection and SQLite builder
// real. Interrupt only the outgoing bytes at a known file boundary.
export async function verifyTransferRecovery(t, { server, serverId, source, work, schema, libraries, image }) {
  const { PostgresDatabase } = await server('src/database/postgres.js');
  const { connectInstanceReceiver, connectReceiver } = await server('tools/database/ssh-receiver.ts');
  const { sendInstance } = await server('tools/database/instance-sender.ts');
  const { Input, send } = await server('tools/database/instance-channel.ts');
  const database = await PostgresDatabase.open({ connectionString: process.env.MEDIAMANAGER_TEST_POSTGRES,
    schema, deferRuntimeSchemaInitialization: true });
  t.after(() => database.close());
  const alias = 'isolated-receiver';
  const config = receiver => receiver.environment.MEDIAMANAGER_MIGRATION_SSH_CONFIG;
  const deliver = (receiver, review = false) => {
    const approval = review ? undefined : { database, output: receiver.output, destination: receiver.destination };
    return receiver.wholeInstance ? connectInstanceReceiver(alias, serverId, source, config(receiver), approval)
      : connectReceiver(alias, serverId, config(receiver), approval);
  };
  // The full instance must reject its manifest before asking for files.
  // The database-only receiver runs out of space while writing SQLite.
  for (const roots of [undefined, libraries]) {
    const limited = await receiverFixture(t, serverId, roots, image, { limited: true });
    await assert.rejects(deliver(limited), { problem: 'receiver-space' });
    const next = await deliver(limited, true);
    assert.equal(next.destination, limited.destination);
    assert.equal(next.partial, undefined);
    assert.equal(next.availableBytes, '65536');
  }

  const privateFile = 'data/data/extension/private.db';
  const original = await readFile(join(source, privateFile));
  const different = Buffer.from(original);
  different[0] ^= 0xff;
  const artwork = join(source, 'data/metadata');
  async function disrupt(receiver, change) {
    const child = spawn('ssh', ['-a', '-T', '-F', config(receiver), '-o', 'BatchMode=yes',
      '-o', 'StrictHostKeyChecking=yes', alias], { timeout: 30000 });
    const closed = once(child, 'close');
    child.stderr.resume();
    child.stdin.on('error', () => {});
    const input = new Input(child.stdout);
    let reachedDatabase = false;
    const writer = new Writable({ write(bytes, _encoding, done) {
      async function forward() {
        if (bytes.toString('utf8', 0, 40).startsWith('["MediaManager Jellyfin SQLite"')) {
          reachedDatabase = true;
          if (change) await writeFile(join(source, privateFile), different);
          else {
            await send(child.stdin, bytes.subarray(0, 12));
            throw Error('Interrupted database stream');
          }
        }
        await send(child.stdin, bytes);
      }
      forward().then(() => done(), done);
    } });
    writer.on('error', () => {});
    try {
      const greeting = await input.record();
      assert.equal(greeting.destination, receiver.destination);
      assert.equal(greeting.output, receiver.output);
      assert.equal(greeting.serverId, serverId);
      await assert.rejects(sendInstance(greeting, source, database, input, writer),
        change ? /Invalid or interrupted instance transfer/ : /Interrupted database stream/);
    } finally {
      child.stdin.end();
      const [code, signal] = await closed;
      assert.equal(signal, null);
      assert.notEqual(code, 0);
    }
    assert.ok(reachedDatabase);
    await assert.rejects(lstat(join(receiver.output, 'instance')), { code: 'ENOENT' });
    const saved = join(receiver.output, '.receiving', privateFile);
    assert.deepEqual(await readFile(saved), original);
    return saved;
  }
  const broken = await receiverFixture(t, serverId, libraries);
  const stop = await watchHandoff(work, artwork, 'jellyfin-ssh-resume', { receiver: broken });
  let completed = false;
  try {
    const saved = await disrupt(broken, false);
    const inode = (await lstat(saved, { bigint: true })).ino;
    const { partial } = await deliver(broken, true);
    assert.match(partial, /^[a-f0-9]{64}$/);
    await writeFile(saved, different);
    await assert.rejects(deliver(broken), /SSH receiver/);
    assert.deepEqual(await readFile(saved), different);
    await assert.rejects(lstat(join(broken.output, 'instance')), { code: 'ENOENT' });
    await writeFile(saved, original);
    const resumed = await deliver(broken);
    assert.equal(resumed.generation, partial);
    assert.equal(resumed.sent, 0);
    assert.ok(resumed.reused > 0);
    const target = join(broken.output, 'instance');
    assert.equal((await lstat(join(target, privateFile), { bigint: true })).ino, inode);
    assert.deepEqual(await readFile(join(target, privateFile)), original);
    const db = new DatabaseSync(join(target, 'data/data/jellyfin.db'), { readOnly: true });
    try { assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok'); }
    finally { db.close(); }
    t.diagnostic('SSH resume reused ' + resumed.reused + ' verified files, retransmitted ' + resumed.sent);
    completed = true;
  } finally { await stop(completed); }

  const changed = await receiverFixture(t, serverId, libraries);
  const stopChange = await watchHandoff(work, artwork, 'jellyfin-ssh-source-change', { receiver: changed });
  try {
    const saved = await disrupt(changed, true);
    await assert.rejects(deliver(changed), { problem: 'receiver-generation' });
    await assert.rejects(lstat(join(changed.output, 'instance')), { code: 'ENOENT' });
    assert.deepEqual(await readFile(saved), original);
    assert.deepEqual(await readFile(join(source, privateFile)), different);
  } finally {
    await writeFile(join(source, privateFile), original);
    await stopChange(false);
  }
}
