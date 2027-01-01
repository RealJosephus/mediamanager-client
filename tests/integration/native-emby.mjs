import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

// The installed server must boot the returned data without editing its
// configuration. Reserve a loopback port only for the initial installation.
export async function nativeEmby(t, release, original, artwork) {
  assert.ok(release, 'A verified Emby package is required for the native handoff');
  const receipt = JSON.parse(await readFile(join(release, 'receipts/reference-input.json'), 'utf8'));
  assert.equal(receipt.status, 'prepared');
  assert.equal(receipt.sha256, receipt.expectedSha256);
  assert.equal(receipt.commit, process.env.GITHUB_SHA);
  assert.equal(receipt.runId, process.env.GITHUB_RUN_ID);
  t.diagnostic('Native Emby ' + receipt.version + ' ' + receipt.sha256);
  const listener = createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const { port } = listener.address();
  await new Promise(resolve => listener.close(resolve));
  await mkdir(join(original, 'config'));
  const parent = dirname(artwork).replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  await writeFile(join(original, 'config/system.xml'), [
    '<ServerConfiguration><IsStartupWizardCompleted>false</IsStartupWizardCompleted>',
    '<HttpServerPortNumber>' + port + '</HttpServerPortNumber><PublicPort>' + port + '</PublicPort>',
    '<MetadataPath>' + parent + '</MetadataPath>',
    '<EnableRemoteAccess>false</EnableRemoteAccess><EnableHttps>false</EnableHttps>',
    '<EnableUPnP>false</EnableUPnP><EnableAutoUpdate>false</EnableAutoUpdate><AutoRunWebApp>false</AutoRunWebApp>',
    '<LocalNetworkAddresses><string>127.0.0.1</string></LocalNetworkAddresses></ServerConfiguration>',
  ].join('\n'), { flag: 'wx' });
  return async (folder, visit) => {
    const child = spawn('dotnet', [
      join(release, 'package/system/EmbyServer.dll'), '-programdata', folder, '-noautorunwebapp',
      '-ffmpeg', '/usr/bin/ffmpeg', '-ffprobe', '/usr/bin/ffprobe',
    ], { cwd: dirname(original), stdio: 'ignore' });
    const exit = new Promise(resolve => child.once('exit', (...result) => resolve(result)));
    const base = 'http://127.0.0.1:' + port + '/emby/';
    try {
      await once(child, 'spawn');
      const deadline = Date.now() + 90000;
      let info;
      do {
        assert.equal(child.exitCode, null, 'Emby exited before becoming ready');
        assert.equal(child.signalCode, null);
        const response = await fetch(base + 'System/Info/Public', { signal: AbortSignal.timeout(2500) }).catch(() => undefined);
        if (response?.ok) {
          info = await response.json();
          break;
        }
        await sleep(250);
      } while (Date.now() < deadline);
      assert.equal(info?.Version, receipt.version, 'The selected native Emby release must start');
      // visit requests a graceful shutdown with the original administrator.
      await visit(base, info);
      assert.deepEqual(await Promise.race([exit, once(AbortSignal.timeout(30000), 'abort').then(() => {
        throw new Error('Emby did not stop after the handoff');
      })]), [0, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null && child.pid) {
        child.kill('SIGKILL');
        await exit;
      }
    }
  };
}
