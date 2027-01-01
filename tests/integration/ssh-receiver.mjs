import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { verifyRemoval } from './migration-server.mjs';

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

function dockerReceiver(image, keys, data, libraries) {
  const name = 'manager-receiver-' + randomUUID();
  const docker = (...args) => execFileSync('docker', args, { timeout: 45000, encoding: 'utf8' }).trim();
  const mounts = [keys, data, process.env.MEDIAMANAGER_SERVER_ROOT, ...libraries.map(row => row.root)];
  docker('run', '-d', '--rm', '--init', '--name', name, '-p', '127.0.0.1::2222', '--user', process.getuid() + ':' + process.getgid(),
    '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges', '--tmpfs', '/tmp:rw,nosuid,nodev',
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

export async function receiverFixture(t, serverId, libraries, image) {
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
  const volume = join(data, 'incoming');
  await mkdir(volume, { mode: 0o700 });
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
  endpoint = image ? dockerReceiver(image, keys, data, libraries ?? []) : await nativeReceiver(keys);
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
  assert.match(hello.destination, /^[0-9a-f]{64}$/);
  assert.equal(closed.review, true);
  if (libraries) assert.deepEqual(hello.libraries, libraries.map(row => row.root));
  else assert.equal(closed.destination, hello.destination);
  return { output, volume, sender, image, destination: hello.destination, wholeInstance: !!libraries, environment: { MEDIAMANAGER_MIGRATION_SSH_CONFIG: config,
    [libraries ? 'MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER' : 'MEDIAMANAGER_MIGRATION_SSH_RECEIVER']: 'isolated-receiver' } };
}
