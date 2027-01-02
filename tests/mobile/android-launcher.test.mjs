import assert from 'node:assert/strict';
import test from 'node:test';
import { advanceChromeFirstRun, installationAction, screen } from './android-launcher.mjs';

const xml = '<hierarchy rotation="0"><node text="Play" bounds="[10,20][30,60]" /></hierarchy>';
const stopped = code => Object.assign(Error('UIAutomator stopped'), { code });

test('only a confirmed launcher pin can finish the shortcut installation before the WebAPK deadline', async () => {
  const launcher = 'com.google.android.apps.nexuslauncher';
  const capture = (pkg, label = 'MM Playback') => screen(async (_mode, command) => command === 'cat' ? `<hierarchy>
    <node text="${label}" package="${pkg}" bounds="[40,280][420,336]" />
    <node text="Add to home screen" package="${pkg}" class="android.widget.Button" enabled="true"
      clickable="true" bounds="[340,740][700,840]" />
    </hierarchy>` : '');
  const dialog = await capture(launcher);
  const { confirm, pinning, pinned } = installationAction(dialog);
  assert.equal(confirm.label, 'Add to home screen');
  assert.equal(pinning, launcher);
  assert.equal(pinned, false);
  assert.equal(installationAction(dialog, pinning).pinned, false);
  assert.equal(installationAction([], pinning).pinned, false);
  const chrome = [{ pkg: 'com.android.chrome', label: 'Playback complete' }];
  assert.equal(installationAction(chrome, pinning).pinned, true);
  assert.equal(installationAction([{ pkg: launcher, label: 'MM Playback', clickable: true }], pinning).pinned, true);
  for (const other of [await capture('com.android.chrome'), await capture(launcher, 'Other app')]) {
    const pending = installationAction(other);
    assert.equal(pending.pinning, undefined);
    assert.equal(installationAction(chrome, pending.pinning).pinned, false);
  }
});

test('reads a fresh complete UI dump even if UIAutomator exits after writing it', async () => {
  const commands = [];
  const nodes = await screen(async (mode, command) => {
    commands.push([mode, command]);
    if (command === 'uiautomator') throw stopped(137);
    return command === 'cat' ? xml : '';
  });
  assert.deepEqual(commands, [['shell', 'rm'], ['shell', 'uiautomator'], ['exec-out', 'cat']]);
  assert.deepEqual(nodes.map(({ label, x, y }) => [label, x, y]), [['Play', 20, 40]]);
});

test('requires a fresh complete device hierarchy when the adb client times out during a dump', async () => {
  const timedOut = Object.assign(stopped(null), { killed: true, signal: 'SIGTERM' });
  let data = xml, dumps = 0;
  const run = async (_mode, command) => {
    if (command === 'rm') data = '';
    if (command === 'uiautomator') {
      assert.equal(data, '');
      if (++dumps === 2) data = xml.replace('Play', 'Ready');
      throw timedOut;
    }
    return data;
  };
  assert.deepEqual((await screen(run)).map(item => item.label), ['Ready']);
  await assert.rejects(screen(run, Date.now()), error => error.cause === timedOut);
  const terminated = Object.assign(stopped(null), { killed: false, signal: 'SIGTERM' });
  await assert.rejects(screen(async (_mode, command) => { if (command === 'uiautomator') throw terminated; }), terminated);
});

test('discards stale and incomplete snapshots and retries with a new dump', async () => {
  let data = xml, dumps = 0;
  const nodes = await screen(async (_mode, command) => {
    if (command === 'rm') data = '';
    if (command === 'uiautomator') {
      assert.equal(data, '');
      dumps++;
      if (dumps === 1) throw stopped(139);
      data = dumps === 2 ? '<hierarchy><node' : xml.replace('Play', 'Installed');
    }
    if (command === 'cat' && !data) throw stopped(1);
    return data;
  });
  assert.equal(dumps, 3);
  assert.deepEqual(nodes.map(node => node.label), ['Installed']);
});

test('allows the cold Chrome welcome screen to become accessible within its first-run deadline', async () => {
  let dumps = 0;
  const nodes = await screen(async (_mode, command) => {
    if (command === 'uiautomator') { dumps++; return dumps <= 3 ? 'ERROR: could not get idle state.' : ''; }
    if (command === 'cat') return dumps <= 3 ? '' : xml;
    return '';
  }, Date.now() + 5000);
  assert.equal(dumps, 4);
  assert.equal(nodes[0].label, 'Play');
  await assert.rejects(screen(async (_mode, command) => command === 'uiautomator' ? 'ERROR: null root node' : '', Date.now()),
    /complete UI hierarchy: ERROR: null root node/);
});

test('reports persistent incomplete dumps and propagates other adb failures', async () => {
  await assert.rejects(screen(async () => '<hierarchy>'), /complete UI hierarchy/);
  const denied = stopped(126);
  await assert.rejects(screen(async (_mode, command) => { if (command === 'uiautomator') throw denied; }), denied);
});

test('dismisses the system launcher stall and keeps unrelated prompts visible', async () => {
  const taps = [];
  const capture = (name, pkg) => screen(async (_mode, command, ...args) => {
    if (command === 'input') taps.push(args);
    if (command === 'cat') return `<hierarchy>
      <node text="${name} isn't responding" package="android" bounds="[5,5][15,15]" />
      <node text="Wait" package="${pkg}" bounds="[20,40][40,60]" />
    </hierarchy>`;
    return '';
  });
  assert.deepEqual(await capture('Pixel Launcher', 'android'), []);
  assert.equal((await capture('Chrome', 'android')).length, 2);
  assert.equal((await capture('Pixel Launcher', 'com.android.chrome')).length, 2);
  assert.deepEqual(taps, [['tap', '30', '50']]);
});

test('declines only the Chrome notification offer that can cover the install menu', async () => {
  const taps = [];
  const offer = 'Chrome notifications make things easier';
  const capture = (name, pkg) => screen(async (_mode, command, ...args) => {
    if (command === 'input') taps.push(args);
    if (command === 'cat') return `<hierarchy>
      <node text="${name}" package="${pkg}" bounds="[5,5][15,15]" />
      <node text="No thanks" package="com.android.chrome" bounds="[20,40][40,60]" />
    </hierarchy>`;
    return '';
  });
  assert.deepEqual(await capture(offer, 'com.android.chrome'), []);
  assert.equal((await capture('Another offer', 'com.android.chrome')).length, 2);
  assert.equal((await capture(offer, 'example.app')).length, 2);
  assert.deepEqual(taps, [['tap', '30', '50']]);
});

const welcome = '<node text="Welcome to Chrome" package="com.android.chrome" clickable="false" bounds="[48,410][672,490]" />';
const account = '<node text="Add account to device" package="com.android.chrome" resource-id="com.android.chrome:id/signin_fre_continue_button" clickable="true" enabled="true" bounds="[48,800][672,896]" />';
const dismiss = '<node text="Use without an account" package="com.android.chrome" resource-id="com.android.chrome:id/signin_fre_dismiss_button" clickable="true" enabled="true" bounds="[48,896][672,992]" />';

async function firstRunInputs(nodes, next = nodes, activity = '') {
  const inputs = [];
  let dumps = 0;
  const run = async (_mode, command, ...args) => {
    if (command === 'input') inputs.push(args);
    if (command === 'cat') return '<hierarchy>' + (dumps++ ? next : nodes) + '</hierarchy>';
    if (command === 'dumpsys') return '    topResumedActivity=ActivityRecord{46e780d u0 ' + activity + ' t8}';
    return '';
  };
  await advanceChromeFirstRun(await screen(run), run);
  return inputs;
}

test('scrolls the inert heading when the signed-out action is clipped, never the add-account button', async () => {
  for (const partial of ['', dismiss.replace('672,992', '672,906')]) {
    assert.deepEqual(await firstRunInputs(welcome + account + partial), [['swipe', '360', '450', '360', '210', '350']]);
  }
  assert.deepEqual(await firstRunInputs(welcome + account + dismiss), [['tap', '360', '944']]);
  assert.deepEqual(await firstRunInputs(account + dismiss.replace('signin_fre_dismiss_button', '0_resource_name_obfuscated')),
    [['tap', '360', '944']]);
});

test('rechecks the signed-out action after reflow and rejects account actions and unrelated prompts', async () => {
  const before = welcome + account + dismiss;
  const shifted = welcome + account.replace('800', '896').replace('672,896', '672,992')
    + dismiss.replace('896', '992').replace('672,992', '672,1088');
  assert.deepEqual(await firstRunInputs(before, shifted), []);
  assert.deepEqual(await firstRunInputs(before, welcome + account + dismiss.replace('enabled="true"', 'enabled="false"')), []);
  for (const decoy of [dismiss.replace('dismiss_button', 'continue_button'), dismiss.replace('Use without an account', 'Continue'),
    dismiss.replace('Use without an account', 'Skip'), dismiss.replace('package="com.android.chrome"', 'package="com.google.android.gms"')]) {
    assert.deepEqual(await firstRunInputs(account + decoy), []);
  }
});

test('backs out of the observed Google add-account error without tapping any Google controls', async () => {
  const error = '<node text="Something went wrong" package="com.google.android.gms" bounds="[65,422][637,544]" />';
  assert.deepEqual(await firstRunInputs(error, error, 'com.google.android.gms/.auth.uiflows.addaccount.ErrorActivity'),
    [['keyevent', 'KEYCODE_BACK']]);
  assert.deepEqual(await firstRunInputs(error, error, 'com.google.android.gms/.other.ErrorActivity'), []);
  assert.deepEqual(await firstRunInputs(error, error, 'com.android.chrome/.Main'), []);
});
