import { execFile } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';

const exec = promisify(execFile);
export async function adb(...args) {
  const { stdout } = await exec('adb', args, { timeout: 20000, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

export async function screen() {
  const file = '/data/local/tmp/mediamanager-window.xml';
  await adb('shell', 'uiautomator', 'dump', file);
  const xml = await adb('exec-out', 'cat', file);
  return [...xml.matchAll(/<node\b[^>]+>/g)].flatMap(([node]) => {
    const attr = key => new RegExp('\\b' + key + '="([^"]*)"').exec(node)?.[1] ?? '';
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(attr('bounds'));
    if (!bounds) return [];
    return [{ label: attr('text') || attr('content-desc'), id: attr('resource-id'), type: attr('class'),
      x: Math.floor((+bounds[1] + +bounds[3]) / 2), y: Math.floor((+bounds[2] + +bounds[4]) / 2) }];
  });
}

export const tap = item => adb('shell', 'input', 'tap', String(item.x), String(item.y));
const labels = items => items.map(item => item.label).filter(Boolean);
async function findAndTap(predicate, action, timeout = 20000) {
  const until = Date.now() + timeout;
  let items;
  do {
    items = await screen();
    const target = items.find(predicate);
    if (target) { await tap(target); return target.label; }
    await sleep(350);
  } while (Date.now() < until);
  throw Error(action + ' was unavailable: ' + JSON.stringify(labels(items)));
}

async function webApks() {
  const list = await adb('shell', 'pm', 'list', 'packages', 'org.chromium.webapk.');
  return list.split(/\s+/).filter(name => name.startsWith('package:')).map(name => name.slice(8));
}

export async function installFromChrome(requestInstall) {
  const previous = await webApks();
  let choice;
  if (await requestInstall()) choice = 'Browser install prompt';
  else {
    await findAndTap(item => /:id\/menu_button$/.test(item.id) || item.label === 'More options', 'Chrome menu');
    choice = await findAndTap(item => /^(Add to Home screen|Install app)$/i.test(item.label), 'Chrome installation menu');
  }
  const confirmations = [];
  let lastScreen, lastLabels;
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
    const confirm = lastScreen.find(item => /^(Install|Add|Add automatically|Add to Home screen)$/i.test(item.label)
      && !item.id.endsWith('/menu_item_text'));
    if (confirm) { await tap(confirm); confirmations.push(confirm.label); }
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
    const icon = items.find(item => /^MM Playback\b/i.test(item.label));
    if (icon) { await tap(icon); return { kind: 'Launcher shortcut', choice, confirmations }; }
    await adb('shell', 'input', 'swipe', String(Math.round(width * 0.85)), y, String(Math.round(width * 0.15)), y, '300');
    await sleep(450);
  }
  const shortcuts = (await adb('shell', 'dumpsys', 'shortcut')).split('\n')
    .filter(line => /MM Playback|127\.0\.0\.1|webapk/i.test(line)).slice(0, 20);
  throw Error('No installed launcher entry: ' + JSON.stringify({ choice, confirmations, lastScreen: labels(lastScreen), shortcuts }));
}

export async function playFromLauncher() {
  await findAndTap(item => item.label === 'Play twenty titles', 'Installed player', 40000);
}
