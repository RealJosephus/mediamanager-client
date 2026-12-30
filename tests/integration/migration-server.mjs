import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

// Use a stable port through the production lifecycle's cold restart. Only
// ephemeral fixture instances and private Docker mounts are passed here.
export async function migrationServer(t, environment, managed, requestedPort = 0, reopen = false) {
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
    const target = JSON.parse(await readFile(join(managed, 'current.json'), 'utf8'));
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
  const child = spawn(process.execPath, ['src/main.js', ...reinstall ? ['--setup-after-handoff'] : []], { cwd: process.env.MEDIAMANAGER_SERVER_ROOT,
    env, stdio: ['ignore', 'ignore', 'pipe'] });
  const done = once(child, 'close');
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', line => {
    const names = line.match(/\b(?:[A-Za-z]+Error|E[A-Z_]{3,})\b/g);
    if (names) t.diagnostic('Server ' + names.join(', '));
  });
  async function close() {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    await done;
  }
  try {
    for (let tries = 0; tries < 120; tries++) {
      if (child.exitCode !== null) assert.fail('Server exit ' + child.exitCode);
      const response = await fetch(base + '/System/Info/Public', { signal: t.signal }).catch(() => undefined);
      if (response?.ok) return { base, close, info: await response.json() };
      await sleep(250, undefined, { signal: t.signal });
    }
    assert.fail('Server did not start');
  } catch (error) { await close(); throw error; }
}
