import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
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

const devices = ['iPhone', 'iPad'].map(deviceFor);
const fixture = await serveMobileFixture(process.env.LIBMEDIA_DIST, 17853);
try {
  for (const device of devices) {
    console.log('Starting ' + device.name + ' (' + device.runtime + ')');
    const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { stdio: 'inherit', timeout: 240000 });
    try {
      simctl('bootstatus', device.udid, '-b');
      const process = spawn('xcodebuild', ['test', '-project', 'tests/mobile/ios/PlaybackTests.xcodeproj', '-scheme', 'SafariTests',
        '-destination', 'id=' + device.udid, '-derivedDataPath', '.test-output/ios-build', '-parallel-testing-enabled', 'NO',
        '-resultBundlePath', '.test-output/' + device.family + '.xcresult'], { stdio: 'inherit' });
      await new Promise((resolve, reject) => {
        process.on('error', reject); process.on('exit', code => code === 0 ? resolve() : reject(Error('XCUITest exited with ' + code)));
      });
      const result = fixture.receipts.get(device.family);
      console.log(JSON.stringify({ simulator: device.name, runtime: device.runtime, sha256: fixture.sha256, requests: fixture.requests(), ...result }));
      assert.ok(result);
      assert.deepEqual(result.errors, []);
      assert.equal(result.done, true); assert.equal(result.completed, 20); assert.equal(result.directHeaps, 0);
      assert.equal(result.audioSession, 'playback'); assert.equal(result.mediaState, 'playing');
      assert.equal(result.standaloneIDL, true); assert.equal(result.orientationIDL, true); assert.equal(result.managedSource, true);
      assert.ok(result.heap.maximum >= 8192 && result.heap.maximum <= 16384);
      assert.ok(result.heap.initial >= 256 && result.heap.initial <= 512);
      assert.equal(result.heap.bytes, result.heap.initial * 65536);
      assert.equal(fixture.requests()['/scenario'], devices.indexOf(device) + 1);
    } catch (error) {
      console.error(JSON.stringify({ requests: fixture.requests(), receipts: Object.fromEntries(fixture.receipts) }));
      await mkdir('.test-output', { recursive: true });
      simctl('io', device.udid, 'screenshot', '.test-output/safari-failure.png');
      throw error;
    } finally { if (device.state !== 'Booted') simctl('shutdown', device.udid); }
  }
} finally { await fixture.close(); }
