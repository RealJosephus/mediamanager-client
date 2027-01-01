import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { join } from 'node:path';

// Like OpenSSH's own regression harness, use sshd in inetd mode. Each
// connection has real host and user authentication without opening a port.
export async function receiverFixture(t, serverId, libraries) {
  // StrictModes checks every ancestor of authorized_keys back to the
  // account's home. A private subdirectory of world-writable /tmp fails.
  const root = await mkdtemp(join(userInfo().homedir, '.mm-receiver-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cli = join(process.env.MEDIAMANAGER_SERVER_ROOT, 'tools/database/stream-jellyfin.ts');
  const volume = join(root, 'incoming');
  await mkdir(volume, { mode: 0o700 });
  const output = join(volume, libraries ? 'returned-server' : 'returned.db'), config = join(root, 'config');
  for (const value of [root, cli, process.execPath, serverId, userInfo().username]) assert.match(value, /^[a-zA-Z0-9_./-]+$/);
  for (const name of ['host', 'transfer'])
    execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', join(root, name)]);
  const key = name => readFile(join(root, name + '.pub'), 'utf8');
  await writeFile(join(root, 'authorized_keys'), 'restrict ' + await key('transfer'), { mode: 0o600 });
  await writeFile(join(root, 'known_hosts'), 'isolated-receiver ' + await key('host'), { mode: 0o600 });
  const approved = join(root, 'mounts.json');
  if (libraries) await writeFile(approved, JSON.stringify(libraries), { mode: 0o600 });
  const receiver = [process.execPath, cli, libraries ? 'instance-receiver' : 'receiver',
    '--expect-server-id', serverId, '--output', output, ...libraries ? ['--libraries', approved] : []].join(' ');
  await writeFile(join(root, 'sshd_config'), [
    'HostKey ' + join(root, 'host'), 'AuthorizedKeysFile ' + join(root, 'authorized_keys'),
    'AllowUsers ' + userInfo().username, 'StrictModes yes', 'AuthenticationMethods publickey', 'PasswordAuthentication no',
    'KbdInteractiveAuthentication no', 'UsePAM no', 'PermitTTY no', 'AllowAgentForwarding no',
    'DisableForwarding yes', 'PermitUserRC no', 'ForceCommand ' + receiver, '',
  ].join('\n'), { mode: 0o600 });
  await writeFile(config, [
    'Host isolated-receiver', 'HostName isolated-receiver', 'User ' + userInfo().username,
    'ProxyCommand /usr/sbin/sshd -i -e -f ' + join(root, 'sshd_config'),
    'IdentityFile ' + join(root, 'transfer'), 'IdentitiesOnly yes',
    'UserKnownHostsFile ' + join(root, 'known_hosts'), 'RemoteCommand ' + receiver, '',
  ].join('\n'), { mode: 0o600 });
  // Fail early with SSH diagnostics if the runner cannot start the isolated
  // receiver. No source bytes or credentials are passed during this check.
  const preview = execFileSync('ssh', ['-a', '-T', '-F', config, '-o', 'BatchMode=yes',
    '-o', 'StrictHostKeyChecking=yes', 'isolated-receiver'], { input: '', encoding: 'utf8', timeout: 15000 });
  const [hello, closed] = preview.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(hello.output, output);
  assert.equal(hello.serverId, serverId);
  assert.match(hello.destination, /^[0-9a-f]{64}$/);
  assert.equal(closed.review, true);
  if (libraries) assert.deepEqual(hello.libraries, libraries.map(row => row.root));
  else assert.equal(closed.destination, hello.destination);
  return { output, volume, destination: hello.destination, wholeInstance: !!libraries, environment: { MEDIAMANAGER_MIGRATION_SSH_CONFIG: config,
    [libraries ? 'MEDIAMANAGER_MIGRATION_SSH_INSTANCE_RECEIVER' : 'MEDIAMANAGER_MIGRATION_SSH_RECEIVER']: 'isolated-receiver' } };
}
