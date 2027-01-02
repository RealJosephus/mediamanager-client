import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export async function adb(...args) {
  const { stdout } = await exec('adb', args, { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

export async function screen(run = adb, deadline) {
  const file = '/data/local/tmp/mediamanager-window.xml';
  let xml;
  for (let attempt = 1; ; attempt++) {
    await run('shell', 'rm', '-f', file);
    let interrupted, report = '';
    try { report = await run('shell', 'uiautomator', 'dump', file, '2>&1'); }
    catch (error) {
      // The adb client can hit its own execFile deadline after the device
      // has finished the dump. A fresh complete XML document is still required.
      const timedOut = error.code === null && error.killed === true && error.signal === 'SIGTERM';
      if (!timedOut && error.code !== 137 && error.code !== 139) throw error;
      interrupted = error;
    }
    // UIAutomator can exit after it has already written a complete snapshot.
    try { xml = await run('exec-out', 'cat', file); }
    catch (error) { if (error.code !== 1) throw error; xml = ''; }
    if (/<hierarchy\b/.test(xml) && xml.trimEnd().endsWith('</hierarchy>')) break;
    if (deadline === undefined ? attempt >= 3 : Date.now() >= deadline) {
      throw Error('Android did not write a complete UI hierarchy' + (report ? ': ' + report.trim() : ''), { cause: interrupted });
    }
    await sleep(300);
  }
  const items = [...xml.matchAll(/<node\b[^>]+>/g)].flatMap(([node]) => {
    const attr = key => new RegExp('\\b' + key + '="([^"]*)"').exec(node)?.[1] ?? '';
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attr('bounds'));
    if (!bounds) return [];
    return [{ label: attr('text') || attr('content-desc'), pkg: attr('package'), id: attr('resource-id'), type: attr('class'), clickable: attr('clickable') === 'true',
      enabled: attr('enabled') === 'true', top: +bounds[2], bottom: +bounds[4],
      x: Math.floor((+bounds[1] + +bounds[3]) / 2), y: Math.floor((+bounds[2] + +bounds[4]) / 2) }];
  });
  // The freshly booted launcher can stall while Chrome or its installation menu is in the foreground.
  const launcherStalled = items.some(item => /^Pixel Launcher isn.t responding$/i.test(item.label));
  // Chrome can defer its notification offer until after playback, covering the installation menu.
  const chromeOffer = items.some(item => item.pkg === 'com.android.chrome' && item.label === 'Chrome notifications make things easier');
  const dismiss = launcherStalled && items.find(item => item.pkg === 'android' && item.label === 'Wait')
    || chromeOffer && items.find(item => item.pkg === 'com.android.chrome' && item.label === 'No thanks');
  if (dismiss) {
    await run('shell', 'input', 'tap', String(dismiss.x), String(dismiss.y));
    return [];
  }
  return items;
}

export const tap = item => adb('shell', 'input', 'tap', String(item.x), String(item.y));
const labels = items => items.map(item => item.label).filter(Boolean);

function chromeFirstRunControls(items) {
  const chrome = items.filter(item => item.pkg === 'com.android.chrome');
  const welcome = chrome.find(item => item.label === 'Welcome to Chrome' && !item.clickable);
  const account = chrome.find(item => item.id === 'com.android.chrome:id/signin_fre_continue_button'
    || item.label === 'Add account to device');
  const buttons = chrome.filter(item => item.clickable && item.enabled && item.bottom > item.top);
  const dismiss = buttons.find(item => /^(Use without an account|Continue without an account|Stay signed out)$/.test(item.label)
    && (item.id === 'com.android.chrome:id/signin_fre_dismiss_button'
      || (account?.label === 'Add account to device' && (!item.id || item.id.endsWith('/0_resource_name_obfuscated')))));
  if (account || dismiss || chrome.some(item => item.id.startsWith('com.android.chrome:id/signin_fre_'))) {
    // The sign-in actions are stacked inside a ScrollView. Wait for a usable
    // portion of the lower button, clear of the account action above it.
    if (dismiss && (!account || (dismiss.top >= account.bottom
      && dismiss.bottom - dismiss.top >= (account.bottom - account.top) / 2))) {
      return { button: dismiss };
    }
    return { signingIn: true, scroll: welcome && account && welcome.bottom < account.top ? welcome : undefined };
  }
  return { button: buttons.find(item => /^(Accept &amp; continue|No thanks|Got it|Skip)$/.test(item.label)) };
}

export async function advanceChromeFirstRun(items, run = adb, deadline) {
  if (items.some(item => item.pkg === 'com.google.android.gms')) {
    const activities = await run('shell', 'dumpsys', 'activity', 'activities');
    const resumed = activities.split('\n').find(line => /topResumedActivity|mResumedActivity/.test(line));
    if (!/ com\.google\.android\.gms\/(?:com\.google\.android\.gms)?\.auth\.uiflows\.addaccount\.\w+Activity\b/.test(resumed ?? '')) return;
    await run('shell', 'input', 'keyevent', 'KEYCODE_BACK');
    return 'Returned from Google account setup';
  }
  const { button, scroll, signingIn } = chromeFirstRunControls(items);
  if (scroll && scroll.y > 60) {
    // A cold device can interpret a swipe as a tap. Start on the inert
    // welcome heading, never inside the button that adds a Google account.
    await run('shell', 'input', 'swipe', String(scroll.x), String(scroll.y),
      String(scroll.x), String(Math.max(30, scroll.y - 240)), '350');
    return 'Scrolled the Chrome welcome screen';
  }
  if (!button) return signingIn ? 'Waiting for the Chrome signed-out action' : undefined;
  // Chrome can reflow both buttons while loading policy or settling a scroll.
  const next = chromeFirstRunControls(await screen(run, deadline)).button;
  if (!next || button.id !== next.id || button.label !== next.label || button.x !== next.x || button.y !== next.y) {
    return 'Waiting for Chrome controls to settle';
  }
  await run('shell', 'input', 'tap', String(next.x), String(next.y));
  return 'Selected ' + next.label;
}

async function findAndTap(predicate, action, scrollMenu = false) {
  const until = Date.now() + 20000;
  let items;
  do {
    items = await screen();
    const target = items.find(predicate);
    if (target) { await tap(target); return target.label; }
    if (scrollMenu) {
      const rows = items.filter(item => item.pkg === 'com.android.chrome' && (item.id.endsWith('/menu_item_text')
        || /^(New tab|New Incognito tab|History|Downloads|Bookmarks|Recent tabs|Settings)$/.test(item.label)))
        .sort((a, b) => a.y - b.y);
      if (rows.length >= 2 && rows.at(-1).y - rows[0].y > 80) {
        await adb('shell', 'input', 'swipe', String(rows.at(-1).x), String(rows.at(-1).y),
          String(rows[0].x), String(rows[0].y), '350');
      }
    }
    await sleep(350);
  } while (Date.now() < until);
  throw Error(action + ' was unavailable: ' + JSON.stringify(labels(items)));
}

async function webApks() {
  const list = await adb('shell', 'pm', 'list', 'packages', 'org.chromium.webapk.');
  return list.split(/\s+/).filter(name => name.startsWith('package:')).map(name => name.slice(8));
}

// Chrome's own Add to Home screen menu can precede a WebAPK install. Only
// the launcher's confirmation of this specific pin completes the shortcut
// path. Wait for the dialog to disappear before navigating to the launcher.
export function installationAction(items, pinning) {
  const confirm = items.find(item => /^Install$/i.test(item.label))
    ?? items.find(item => /^(Add|Add automatically)$/i.test(item.label))
    ?? items.find(item => /^Add to Home screen$/i.test(item.label) && item.clickable && item.type.endsWith('Button'));
  if (confirm && confirm.enabled && confirm.clickable && /^(Add|Add automatically|Add to Home screen)$/i.test(confirm.label)
      && ['com.google.android.apps.nexuslauncher', 'com.android.launcher3'].includes(confirm.pkg)
      && items.some(item => item.pkg === confirm.pkg && item.label === 'MM Playback')) pinning = confirm.pkg;
  const pinned = !!pinning && !confirm && items.some(item =>
    item.pkg === 'com.android.chrome' && item.label === 'Playback complete'
    || item.pkg === pinning && item.clickable && /^MM Playback\b/i.test(item.label));
  return { confirm, pinning, pinned };
}

export async function installFromChrome(requestInstall) {
  const previous = await webApks();
  let choice;
  if (await requestInstall()) choice = 'Browser install prompt';
  else {
    await findAndTap(item => /:id\/menu_button$/.test(item.id) || item.label === 'More options', 'Chrome menu');
    choice = await findAndTap(item => /^(Add to Home screen|Install app)$/i.test(item.label), 'Chrome installation menu', true);
  }
  const confirmations = [];
  let lastScreen, lastLabels, pinning;
  const until = Date.now() + 90000;
  do {
    const installed = (await webApks()).find(name => !previous.includes(name));
    if (installed) {
      await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
      const launch = await adb('shell', 'am', 'start', '-a', 'android.intent.action.MAIN', '-c', 'android.intent.category.LAUNCHER', '-p', installed);
      if (!launch.includes('Starting:') || launch.includes('Error')) throw Error('Cannot launch ' + installed + ': ' + launch);
      return { kind: 'WebAPK', package: installed, choice, confirmations };
    }
    lastScreen = await screen();
    const displayed = JSON.stringify(labels(lastScreen));
    if (displayed !== lastLabels) {
      console.log('Android installation screen', displayed);
      lastLabels = displayed;
    }
    const action = installationAction(lastScreen, pinning);
    if (action.pinned) break;
    const { confirm } = action;
    if (confirm) { await tap(confirm); confirmations.push(confirm.label); }
    pinning = action.pinning;
    await sleep(700);
  } while (Date.now() < until);

  // Chrome can pin a launcher shortcut when Android does not provision a WebAPK.
  await adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  const size = [...(await adb('shell', 'wm', 'size')).matchAll(/(\d+)x(\d+)/g)].at(-1);
  if (!size) throw Error('Android did not report its screen size');
  const width = Number(size[1]), y = String(Math.round(Number(size[2]) * 0.5));
  for (let page = 0; page < 3; page++) {
    const items = await screen();
    console.log('Launcher page', page + 1, labels(items));
    const icon = items.find(item => /^MM Playback\b/i.test(item.label) && item.clickable && item.pkg !== 'com.android.chrome');
    if (icon) {
      await tap(icon);
      return { kind: 'Launcher shortcut', launcher: icon.pkg, choice, confirmations };
    }
    await adb('shell', 'input', 'swipe', String(Math.round(width * 0.85)), y, String(Math.round(width * 0.15)), y, '300');
    await sleep(450);
  }
  const shortcuts = (await adb('shell', 'dumpsys', 'shortcut')).split('\n')
    .filter(line => /MM Playback|127\.0\.0\.1|webapk/i.test(line)).slice(0, 20);
  throw Error('No installed launcher entry: ' + JSON.stringify({ choice, confirmations, lastScreen: labels(lastScreen), shortcuts }));
}

export async function playFromLauncher(installation, playStandalone) {
  const deadline = Date.now() + 45000;
  let items, attempts = 1, lastTap = Date.now();
  do {
    items = await screen();
    const play = items.find(item => item.label === 'Play twenty titles');
    if (play) { await tap(play); return; }
    // Chrome can expose only the installed Web View to UIAutomator while the page is already interactive.
    if (await playStandalone()) return;
    // The launcher may still be animating when it first exposes the pinned icon.
    const icon = installation.launcher && items.find(item => item.pkg === installation.launcher && item.clickable && /^MM Playback\b/i.test(item.label));
    if (icon && attempts < 3 && Date.now() - lastTap > 3000) {
      await tap(icon); attempts++; lastTap = Date.now();
    }
    await sleep(350);
  } while (Date.now() < deadline);
  const activity = (await adb('shell', 'dumpsys', 'activity', 'activities')).split('\n').filter(line => /mResumedActivity|topResumedActivity/.test(line));
  throw Error('Installed player did not open: ' + JSON.stringify({ attempts, activity, screen: labels(items) }));
}
