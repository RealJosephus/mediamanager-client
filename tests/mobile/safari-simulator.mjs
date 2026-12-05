import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { serveMobileFixture } from './mobile-fixture.mjs';

const listing = JSON.parse(execFileSync('xcrun', ['simctl', 'list', 'devices', 'available', '-j']));
const runtimes = Object.keys(listing.devices).filter(id => id.includes('.iOS-')).sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
function deviceFor(family) {
  for (const runtime of runtimes) {
    const device = listing.devices[runtime].find(item => item.name.startsWith(family) && item.isAvailable);
    if (device) return { ...device, runtime };
  }
  throw Error('No available ' + family + ' in ' + runtimes.join(', '));
}

const devices = ['iPhone', 'iPad'].map(deviceFor);
const fixture = await serveMobileFixture(process.env.LIBMEDIA_DIST);
const driver = spawn('/usr/bin/safaridriver', ['-p', '4444'], { stdio: 'inherit' });
const endpoint = 'http://127.0.0.1:4444';
async function command(path, method = 'GET', body) {
  const response = await fetch(endpoint + path, { method, headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(90000) });
  const result = await response.json();
  if (!response.ok || result.value?.error) throw Error(method + ' ' + path + ' ' + JSON.stringify(result.value));
  return result.value;
}

try {
  const ready = Date.now() + 15000;
  for (;;) {
    try { await command('/status'); break; } catch (error) {
      if (Date.now() >= ready || driver.exitCode !== null) throw error;
      await sleep(250);
    }
  }
  for (const device of devices) {
    console.log('Starting ' + device.name + ' (' + device.runtime + ')');
    const simctl = (...args) => execFileSync('xcrun', ['simctl', ...args], { stdio: 'inherit', timeout: 240000 });
    let base;
    try {
      simctl('bootstatus', device.udid, '-b');
      const session = await command('/session', 'POST', { capabilities: { alwaysMatch: { browserName: 'Safari',
        platformName: 'ios', 'safari:useSimulator': true, 'safari:deviceUDID': device.udid } } });
      base = '/session/' + session.sessionId;
      await command(base + '/timeouts', 'POST', { implicit: 10000, pageLoad: 45000 });
      await command(base + '/url', 'POST', { url: 'http://127.0.0.1:' + fixture.port + '/scenario?device=' + device.udid });
      const element = await command(base + '/element', 'POST', { using: 'css selector', value: 'button:enabled' });
      await command(base + '/element/' + element['element-6066-11e4-a52e-4f735466cecf'] + '/click', 'POST', {});
      let result;
      const end = Date.now() + 65000;
      do {
        result = await command(base + '/execute/sync', 'POST', { script: 'return window.mobilePlayback', args: [] });
        if (result?.done || result?.errors.length) break;
        await sleep(300);
      } while (Date.now() < end);
      console.log(JSON.stringify({ simulator: device.name, runtime: device.runtime, capabilities: session.capabilities,
        sha256: fixture.sha256, requests: fixture.requests(), ...result }));
      assert.deepEqual(result.errors, []);
      assert.equal(result.done, true); assert.equal(result.completed, 20); assert.equal(result.directHeaps, 0);
      assert.equal(result.audioSession, 'playback'); assert.equal(result.mediaState, 'playing');
      assert.equal(result.standaloneIDL, true); assert.equal(result.orientationIDL, true); assert.equal(result.managedSource, true);
      assert.ok(result.heap.maximum >= 8192 && result.heap.maximum <= 16384);
      assert.ok(result.heap.initial >= 256 && result.heap.initial <= 512);
      assert.equal(result.heap.bytes, result.heap.initial * 65536);
      assert.equal(fixture.requests()['/scenario'], devices.indexOf(device) + 1);
    } catch (error) {
      console.error(JSON.stringify(fixture.requests()));
      if (base) console.error(await command(base + '/execute/sync', 'POST', {
        script: 'return [document.readyState,document.visibilityState,window.mobileErrors,document.body?.innerText,document.querySelector("video")?.readyState]', args: [],
      }).catch(String));
      await mkdir('.test-output', { recursive: true });
      simctl('io', device.udid, 'screenshot', '.test-output/safari-failure.png');
      throw error;
    } finally {
      if (base) await command(base, 'DELETE').catch(error => console.error(String(error)));
      if (device.state !== 'Booted') simctl('shutdown', device.udid);
    }
  }
} finally {
  driver.kill();
  await fixture.close();
}
