import assert from 'node:assert/strict';
import test from 'node:test';
import { screen } from './android-launcher.mjs';

const xml = '<hierarchy rotation="0"><node text="Play" bounds="[10,20][30,60]" /></hierarchy>';
const stopped = code => Object.assign(Error('UIAutomator stopped'), { code });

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
