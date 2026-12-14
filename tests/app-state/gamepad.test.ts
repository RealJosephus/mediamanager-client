import assert from 'node:assert/strict';
import test from 'node:test';
import { directionalTarget, gamepadReader } from '../../packages/app-state/src/gamepad.ts';

test('controller actions latch, release with hysteresis and only repeat movement', () => {
  const pad = (button = -1, x = 0, y = 0) => ({
    buttons: Array.from({ length: 16 }, (_, index) => ({ pressed: index === button })), axes: [x, y],
  });
  const read = gamepadReader(true);
  assert.equal(read(pad(0), 0), undefined);
  assert.equal(read(pad(), 10), undefined);
  assert.equal(read(pad(0), 20), 'accept');
  assert.equal(read(pad(0), 5000), undefined);
  assert.equal(read(pad(13), 5010), 'down');
  assert.equal(read(pad(13), 5359), undefined);
  assert.equal(read(pad(13), 5360), 'down');
  assert.equal(read(pad(13), 5449), undefined);
  assert.equal(read(pad(13), 5450), 'down');
  assert.equal(read(pad(-1, -0.8, 0.3), 5500), 'left');
  assert.equal(read(pad(-1, -0.42), 5850), 'left');
  assert.equal(read(pad(-1, -0.31), 6000), undefined);
  assert.equal(read(pad(-1, -0.42), 6200), undefined);
  assert.equal(read(pad(-1, 0.1, -0.8), 6260), 'up');
  assert.equal(read(pad(2), 6300), 'menu');
  assert.equal(read(pad(1), 6400), 'back');
  assert.equal(read(pad(1), 8400), undefined);
});

test('directional focus respects row neighbors, then scores off-axis distance and reading order', () => {
  const box = (left: number, top: number, height = 60) => ({ left, top, width: 30, height });
  const origin = box(100, 100);
  const wrapped = box(160, 100, 90), next = box(100, 200), near = box(110, 110);
  const grid = new Set([wrapped, next]);
  const items = [origin, wrapped, near, next];
  assert.equal(directionalTarget(origin, items, 'down', item => grid.has(item)), next);
  assert.equal(directionalTarget(origin, items, 'right', item => grid.has(item)), wrapped);
  assert.equal(directionalTarget(origin, items, 'right'), near);
  assert.equal(directionalTarget(origin, items, 'up'), undefined);
  const same = box(100, 140), other = box(90, 110);
  assert.equal(directionalTarget(origin, [near, same], 'down'), same);
  assert.equal(directionalTarget(origin, [near, other], 'down'), near);
  assert.equal(directionalTarget(origin, [other, near], 'down'), other);
  const shorter = box(100, 139);
  assert.equal(directionalTarget(origin, [near, shorter], 'down'), shorter);
  const longer = box(100, 141);
  assert.equal(directionalTarget(origin, [longer, near], 'down'), near);
  assert.equal(directionalTarget(wrapped, [origin, next], 'left', () => true), origin);
});
