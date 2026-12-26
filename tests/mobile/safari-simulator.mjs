import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { serveMobileFixture } from './mobile-fixture.mjs';

const listing = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
const runtimes = Object.keys(listing.devices).filter(id => id.includes('.iOS-')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
function deviceFor(family) {
  for (const runtime of runtimes) {
    const device = listing.devices[runtime].find(item => item.name.startsWith(family) && item.isAvailable);
    if (device) return { ...device, runtime, family };
  }
  throw Error('No available ' + family + ' in ' + runtimes.join(', '));
}

const families = process.argv[2] ? [process.argv[2]] : ['iPhone', 'iPad'];
assert.ok(families.every(family => family === 'iPhone' || family === 'iPad'));
const devices = families.map(deviceFor);
const certs = await mkdtemp(join(tmpdir(), 'mediamanager-safari-'));
const openssl = (...args) => execFileSync('openssl', args, { cwd: certs, stdio: ['ignore', 'ignore', 'pipe'] });
let fixture;
try {
  // Give Safari and its separately installed web app the same trusted HTTPS origin.
  await writeFile(join(certs, 'ca.conf'), '[req]\ndistinguished_name=dn\nprompt=no\nx509_extensions=ca\n[dn]\nCN=MediaManager Simulator CA\n[ca]\nbasicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
  await writeFile(join(certs, 'server.ext'), 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\nsubjectAltName=IP:127.0.0.1,DNS:localhost\n');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-x509', '-days', '2', '-sha256',
    '-config', 'ca.conf', '-keyout', 'ca.key', '-out', 'ca.pem');
  openssl('x509', '-in', 'ca.pem', '-outform', 'der', '-out', 'ca.cer');
  openssl('req', '-new', '-newkey', 'rsa:2048', '-nodes', '-subj', '/CN=localhost', '-keyout', 'server.key', '-out', 'server.csr');
  openssl('x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial',
    '-days', '2', '-sha256', '-extfile', 'server.ext', '-out', 'server.pem');
  fixture = await serveMobileFixture(process.env.LIBMEDIA_DIST, 17853, {
    key: await readFile(join(certs, 'server.key')), cert: await readFile(join(certs, 'server.pem')),
  });
  for (const device of devices) {
    console.log('Starting ' + device.name + ' (' + device.runtime + ')');
    const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { stdio: 'inherit', timeout: 240000 });
    const id = execFileSync('xcrun', ['simctl', 'create', 'MM Playback ' + device.family,
      device.deviceTypeIdentifier, device.runtime], { encoding: 'utf8' }).trim();
    try {
      simctl('bootstatus', id, '-b');
      simctl('keychain', id, 'add-root-cert', join(certs, 'ca.cer'));
      // Warm Safari without starting the worker deadline while XCTest builds and launches its host.
      try {
        await promisify(execFile)('xcrun', ['simctl', 'openurl', id, 'https://127.0.0.1:' + fixture.port + '/launch?device=' + device.family],
          { timeout: 120000 });
      } catch (error) {
        if (error.code !== 60 || !error.stderr?.includes('domain=NSPOSIXErrorDomain, code=60')) throw error;
        console.warn('SpringBoard timed out opening the URL. The UI test will navigate from Safari.');
      }
      const process = spawn('xcodebuild', ['test', '-project', 'tests/mobile/ios/PlaybackTests.xcodeproj', '-scheme', 'SafariTests',
        '-destination', 'id=' + id, '-derivedDataPath', '.test-output/ios-build', '-parallel-testing-enabled', 'NO',
        '-resultBundlePath', '.test-output/' + device.family + '.xcresult'], { stdio: 'inherit' });
      await new Promise((resolve, reject) => {
        process.on('error', reject); process.on('exit', code => code === 0 ? resolve() : reject(Error('XCUITest exited with ' + code)));
      });
      for (const home of [false, true]) {
        const result = fixture.receipts.get(device.family + (home ? '-home' : ''));
        console.log(JSON.stringify({ simulator: device.name, runtime: device.runtime, sha256: fixture.sha256, requests: fixture.requests(), ...result }));
        assert.ok(result);
        assert.deepEqual(result.errors, []);
        assert.equal(result.done, true); assert.equal(result.completed, 20); assert.equal(result.directHeaps, 0);
        assert.ok(result.replayed.time > 0 && result.replayed.time < result.replayed.duration);
        assert.ok(result.replayEvents.filter(([name]) => name === 'emptied').length <= 1);
        assert.equal(result.audioSession, 'playback'); assert.equal(result.mediaState, 'playing');
        assert.equal(result.workerState, 'activated', result.workerError);
        assert.ok(result.offlineIconBytes > 0);
        assert.equal(result.standaloneIDL, true); assert.equal(result.orientationIDL, true); assert.equal(result.managedSource, true);
        assert.ok(result.heap.maximum >= 8192 && result.heap.maximum <= 16384);
        assert.ok(result.heap.initial >= 256 && result.heap.initial <= 512);
        assert.equal(result.heap.bytes, result.heap.initial * 65536);
        assert.equal(result.standalone, home); assert.equal(result.displayStandalone, home);
        const managed = result.managedPlayback;
        assert.ok(managed); assert.equal(managed.error, undefined);
        assert.equal(managed.managed, true); assert.equal(managed.localSource, true);
        assert.equal(managed.remoteDisabled, !home); assert.deepEqual(managed.frame, [128, 72]);
        assert.ok(managed.time > 0.1 && managed.updates > 0);
        for (const name of ['sourceopen', 'startstreaming', 'bufferedchange']) assert.ok(managed.events.includes(name), name);
        assert.ok(managed.released && managed.revoked);
        assert.equal(managed.hlsPath, home ? '/receiver/movie.m3u8' : null);
        if (home) {
          assert.deepEqual(managed.hlsFrame, [96, 54]);
          assert.ok(managed.hlsTime > 0.1 && managed.hlsReleased);
          for (const path of ['/receiver/movie.m3u8', '/receiver/segment.ts']) assert.ok(fixture.requests()[path] > 0, path);
        }
      }
    } catch (error) {
      console.error(JSON.stringify({ requests: fixture.requests(), receipts: Object.fromEntries(fixture.receipts) }));
      await mkdir('.test-output', { recursive: true });
      simctl('io', id, 'screenshot', '.test-output/safari-failure.png');
      try {
        const { stdout } = await promisify(execFile)('xcrun', ['simctl', 'spawn', id, 'log', 'show', '--style', 'compact',
          '--last', '10m', '--info', '--predicate',
          'subsystem BEGINSWITH[c] "com.apple.WebKit" AND (category CONTAINS[c] "ServiceWorker" OR eventMessage CONTAINS[c] "ServiceWorker")'],
          { timeout: 30000, maxBuffer: 8 * 1024 * 1024 });
        await writeFile('.test-output/safari-worker.log', stdout);
      } catch (logError) { console.warn('Cannot collect the WebKit service worker log:', logError.message); }
      throw error;
    } finally { simctl('delete', id); }
  }
} finally {
  await fixture?.close();
  await rm(certs, { recursive: true, force: true });
}
