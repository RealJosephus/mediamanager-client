import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { chromium } from 'playwright';
import { serveMobileFixture } from './mobile-fixture.mjs';
import { adb, advanceChromeFirstRun, installFromChrome, playFromLauncher, screen } from './android-launcher.mjs';

const pkg = 'com.android.chrome';
const fixture = await serveMobileFixture(process.env.LIBMEDIA_DIST);
const target = 'http://127.0.0.1:' + fixture.port + '/scenario?device=android';
const landing = new URL('/launch?device=android', target).href;
let browser, port;
// Android can replace Chrome between pinning and launching a standalone
// activity. Reconnect to that process without opening or reloading a page.
async function connectChrome(timeout = 3000) {
  if (browser?.isConnected()) return browser;
  const chrome = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout });
  if (browser) console.log('Reconnected to the launcher Chrome process', chrome.version());
  browser = chrome;
  browser.once('disconnected', () => {
    if (!fixture.receipts.has('android-home')) console.log('Chrome disconnected before installed playback finished');
  });
  return chrome;
}

try {
  assert.match(await adb('shell', 'pm', 'path', pkg), /package:/);
  await adb('reverse', 'tcp:' + fixture.port, 'tcp:' + fixture.port);
  port = await adb('forward', 'tcp:0', 'localabstract:chrome_devtools_remote');
  // First-run Chrome can replay the launch intent after leaving its account picker.
  // Only navigate to the measured page once the browser is ready.
  const openFixture = () => adb('shell', 'am', 'start', '-a', 'android.intent.action.VIEW', '-d', landing, pkg);
  await openFixture();
  let lastOpen = Date.now();
  const deadline = Date.now() + 70000;
  for (;;) {
    // Use the ordinary first-run choices on the fresh emulator image.
    const hierarchy = await screen(adb, deadline);
    const action = await advanceChromeFirstRun(hierarchy, adb, deadline);
    if (action) console.log('Chrome first run', action);
    else {
      const tabs = await fetch('http://127.0.0.1:' + port + '/json/list').then(r => r.json()).catch(() => []);
      if (hierarchy.some(item => item.pkg === pkg) && tabs.some(tab => tab.type === 'page' && tab.url === landing)) break;
      if (Date.now() - lastOpen > 8000 && hierarchy.some(item => item.pkg === 'com.google.android.apps.nexuslauncher')) {
        await openFixture();
        lastOpen = Date.now();
      }
    }
    if (Date.now() > deadline) throw Error('Chrome did not open the fixture: ' + JSON.stringify(hierarchy.map(item => item.label).filter(Boolean)));
    await sleep(500);
  }
  await connectChrome(30000);
  const pages = browser.contexts()[0].pages().filter(item => item.url() === landing);
  const page = pages.find(item => !item.isClosed());
  assert.ok(page);
  await page.bringToFront();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.getByRole('link', { name: 'Open playback test', exact: true }).click();
  await page.waitForURL(target);
  await page.getByRole('button', { name: 'Play twenty titles' }).click();
  await page.waitForFunction(() => window.mobilePlayback?.done || window.mobileErrors?.length, null, { timeout: 90000 });
  const result = await page.evaluate(() => window.mobilePlayback);
  const api = await adb('shell', 'getprop', 'ro.build.version.sdk');
  const fingerprint = await adb('shell', 'getprop', 'ro.build.fingerprint');
  function verify(receipt, home, installation) {
    console.log(JSON.stringify({ api, fingerprint, browser: browser.version(), sha256: fixture.sha256, requests: fixture.requests(), installation, ...receipt }));
    assert.ok(receipt, 'Missing ' + (home ? 'installed' : 'browser') + ' playback receipt');
    assert.deepEqual(receipt.errors, []);
    assert.match(receipt.userAgent, /Android/); assert.ok(receipt.touchPoints > 0);
    assert.equal(receipt.done, true); assert.equal(receipt.completed, 20); assert.equal(receipt.directHeaps, 0);
    assert.deepEqual(receipt.presentedCycles, Array.from({ length: 20 }, (_, i) => String(i)));
    assert.ok(receipt.replayed.time > 0 && receipt.replayed.time < receipt.replayed.duration);
    assert.ok(receipt.replayEvents.filter(([name]) => name === 'emptied').length <= 1);
    assert.equal(receipt.mediaState, 'playing'); assert.equal(receipt.workerState, 'activated');
    assert.ok(receipt.offlineIconBytes > 0);
    assert.equal(receipt.standaloneIDL, false); assert.equal(receipt.displayStandalone, home);
    const max = receipt.deviceMemory > 0 && receipt.deviceMemory <= 2 ? 8192 : receipt.deviceMemory > 0 && receipt.deviceMemory <= 4 ? 16384 : 32768;
    assert.ok(receipt.heap.maximum <= max && receipt.heap.maximum >= 8192);
    assert.ok(receipt.heap.initial >= 256 && receipt.heap.initial <= 512);
    assert.equal(receipt.heap.bytes, receipt.heap.initial * 65536);
  }
  verify(result, false);
  assert.deepEqual(errors, []); assert.equal(fixture.requests()['/scenario'], 1);
  const session = await page.context().newCDPSession(page);
  console.log('Chrome installation diagnostics', await session.send('Page.getInstallabilityErrors'));
  await session.detach();
  const installation = await installFromChrome(async () => {
    const button = page.getByRole('button', { name: 'Install MM Playback' });
    if (!(await button.isVisible())) return false;
    await button.click();
    return true;
  });
  console.log('Launcher entry', installation);
  await playFromLauncher(installation, async () => {
    const active = await connectChrome().catch(() => undefined);
    if (!active) return false;
    for (const installed of active.contexts().flatMap(context => context.pages())) {
      if (installed.url() !== target) continue;
      const state = await installed.locator('html').evaluate(() => ({
        standalone: matchMedia('(display-mode: standalone)').matches,
        visible: document.visibilityState === 'visible', errors: window.mobileErrors ?? [],
      }), null, { timeout: 1200 }).catch(() => undefined);
      if (!state?.standalone || !state.visible) continue;
      assert.deepEqual(state.errors, [], 'The installed page reported a startup error');
      const play = installed.getByRole('button', { name: 'Play twenty titles', exact: true });
      if (!await play.isVisible().catch(() => false)) continue;
      installed.once('crash', () => console.error('The standalone Chrome renderer crashed'));
      try { await play.click({ timeout: 1500 }); }
      catch (error) {
        if (error.name === 'TimeoutError' || installed.isClosed()) continue;
        throw error;
      }
      console.log('Started playback in the visible standalone Chrome page');
      return true;
    }
    return false;
  });
  const until = Date.now() + 100000;
  // A physical UIAutomator tap can start the page without using CDP.
  await connectChrome().catch(reason => console.log('Chrome inspection not yet available', String(reason)));
  while (!fixture.receipts.has('android-home') && Date.now() < until) await sleep(300);
  verify(fixture.receipts.get('android-home'), true, installation);
} catch (error) {
  // Closing the CDP browser can take the installed window back to the launcher.
  // Inspect the foreground app and both playback sessions before cleanup.
  try {
    const activity = (await adb('shell', 'dumpsys', 'activity', 'activities')).split('\n')
      .filter(line => /mResumedActivity|topResumedActivity/.test(line));
    console.error('Foreground activity', activity);
    const exits = await adb('shell', 'dumpsys', 'activity', 'exit-info', pkg).catch(() => '');
    console.error('Recent Chrome process exits', exits.split(/\r?\n/)
      .filter(line => /ApplicationExitInfo|\b(?:reason|subreason|process|status|timestamp|pss|rss)=/.test(line)).slice(0, 40));
    const installed = await adb('shell', 'dumpsys', 'package', pkg).catch(() => '');
    console.error('Chrome package', installed.split(/\r?\n/).filter(line => /versionName=|lastUpdateTime=/.test(line)).slice(0, 4));
    const active = port ? await connectChrome().catch(() => undefined) : undefined;
    for (const tab of active?.contexts().flatMap(context => context.pages()) ?? []) {
      if (tab.url() !== target) continue;
      const state = await tab.locator('html').evaluate(() => {
        const video = document.querySelector('video');
        return { visible: document.visibilityState, focused: document.hasFocus(), message: document.querySelector('p')?.textContent,
          playback: window.mobilePlayback, video: video && { url: video.currentSrc, time: video.currentTime, paused: video.paused,
            ended: video.ended, ready: video.readyState, network: video.networkState, error: video.error?.message,
            frames: video.getVideoPlaybackQuality().totalVideoFrames } };
      }, null, { timeout: 3000 }).catch(reason => String(reason));
      console.error('Android playback state', JSON.stringify(state));
    }
    console.error('Foreground controls', (await screen()).map(item => item.label).filter(Boolean));
  } catch (diagnosticsError) { console.error('Could not inspect Android playback', diagnosticsError); }
  throw error;
} finally {
  await browser?.close();
  if (port) await adb('forward', '--remove', 'tcp:' + port);
  await adb('reverse', '--remove', 'tcp:' + fixture.port);
  await fixture.close();
}
