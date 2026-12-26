import assert from 'node:assert/strict';
import test from 'node:test';
import { inputOverlap, inputScrollTarget } from '../../apps/tv/input-viewport.ts';

test('TV input stays above a floating or docked keyboard when Next moves focus without a new inset', () => {
  for (const keyboard of [null, undefined, { screenY: 720, height: 0 }, { screenY: 720, height: 320 },
    { screenY: 400, height: 0 }, { screenY: 400, height: 320 }]) {
    const viewport = 565 - inputOverlap(720, 123, 565, true, keyboard);
    const top = 463 - 123;
    const field = 66;
    const offset = Math.min(inputScrollTarget(top, field, viewport), 565 - viewport);
    assert.ok(offset > 0);
    assert.ok(top - offset >= 0);
    assert.ok(123 + top - offset + field <= 400);
  }
  assert.equal(inputOverlap(720, 123, 565, false), 0);
  assert.equal(inputOverlap(720, 123, 260, true, { screenY: 400, height: 320 }), 0);
  assert.equal(inputScrollTarget(10, 52, 200), 0);
  assert.equal(inputScrollTarget(280, 46, 60), 274);
  assert.equal(inputScrollTarget(280, 72, 60), 280);
});
