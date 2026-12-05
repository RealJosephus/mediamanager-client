import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { serveMobileFixture } from './mobile-fixture.mjs';

const adb = (...args) => execFileSync('adb', args, { encoding: 'utf8', timeout: 20000 }).trim();
const pkg = 'com.android.chrome';
const fixture = await serveMobileFixture(process.env.LIBMEDIA_DIST);
const target = 'http://127.0.0.1:' + fixture.port + '/scenario?device=android';
let browser, port;
try {
  assert.match(adb('shell', 'pm', 'path', pkg), /package:/);
  adb('reverse', 'tcp:' + fixture.port, 'tcp:' + fixture.port);
  port = adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote');
  adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', target, pkg);
  const deadline = Date.now() + 70000;
  for (;;) {
    // Use the ordinary first-run choices on the fresh emulator image.
    const hierarchy = adb('shell', 'uiautomator', 'dump', '/dev/tty');
    let tapped = false;
    for (const node of hierarchy.matchAll(/<node\b[^>]+>/g)) {
      if (!/text="(?:Use without an account|Continue without an account|Accept &amp; continue|No thanks|Got it|Skip)"/i.test(node[0])) continue;
      const bounds = /bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/.exec(node[0]);
      if (bounds) {
        adb('shell', 'input', 'tap', String((+bounds[1] + +bounds[3]) >> 1), String((+bounds[2] + +bounds[4]) >> 1));
        tapped = true; break;
      }
    }
    if (!tapped) {
      const tabs = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json()).catch(() => []);
      if (tabs.some(tab => tab.type === 'page' && tab.url.startsWith(target))) break;
    }
    if (Date.now() > deadline) throw Error('Chrome did not open the fixture: ' + hierarchy.slice(-10000));
    await sleep(500);
  }
  browser = await chromium.connectOverCDP('http://127.0.0.1:' + port);
  const page = browser.contexts()[0].pages().find(item => item.url().startsWith(target));
  assert.ok(page);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.locator('button:enabled').click();
  await page.waitForFunction(() => window.mobilePlayback?.done || window.mobileErrors?.length, null, { timeout: 90000 });
  const result = await page.evaluate(() => window.mobilePlayback);
  const api = adb('shell', 'getprop', 'ro.build.version.sdk');
  const fingerprint = adb('shell', 'getprop', 'ro.build.fingerprint');
  console.log(JSON.stringify({ api, fingerprint, browser: browser.version(), sha256: fixture.sha256, requests: fixture.requests(), ...result }));
  assert.deepEqual(errors, []); assert.deepEqual(result.errors, []);
  assert.match(result.userAgent, /Android/); assert.ok(result.touchPoints > 0);
  assert.equal(result.done, true); assert.equal(result.completed, 20); assert.equal(result.directHeaps, 0);
  assert.equal(result.mediaState, 'playing'); assert.equal(fixture.requests()['/scenario'], 1);
  assert.equal(result.standaloneIDL, false);
  const max = result.deviceMemory > 0 && result.deviceMemory <= 2 ? 8192 : result.deviceMemory > 0 && result.deviceMemory <= 4 ? 16384 : 32768;
  assert.ok(result.heap.maximum <= max && result.heap.maximum >= 8192);
  assert.ok(result.heap.initial >= 256 && result.heap.initial <= 512);
  assert.equal(result.heap.bytes, result.heap.initial * 65536);
} finally {
  await browser?.close();
  if (port) adb('forward', '--remove', 'tcp:' + port);
  adb('reverse', '--remove', 'tcp:' + fixture.port);
  await fixture.close();
}
