import assert from 'node:assert/strict';
import test from 'node:test';
import { inputOverlap, inputScrollTarget, reviewHeight, reviewScrollTarget } from '../../apps/tv/input-viewport.ts';

test('TV inline reviews expose both adjacent actions when playback reduces the form viewport', () => {
  for (const scale of [1, 214 / 160]) {
    const viewport = (578 - 182) / scale;
    const top = 333 / scale;
    const size = reviewHeight(720 / scale, viewport);
    const offset = reviewScrollTarget(top, size, viewport);
    assert.ok(size >= 64);
    assert.ok(top - offset >= 64);
    assert.ok(top - offset + size + 64 <= viewport);
  }
  assert.equal(reviewScrollTarget(10, 100, 300), 0);
  assert.equal(reviewHeight(720, 0), 720 * 0.34);
});

test('TV input stays above a floating or docked keyboard when Next moves focus without a new inset', () => {
  for (const keyboard of [null, undefined, { screenY: 720, height: 0 }, { screenY: 720, height: 320 },
    { screenY: 719.99997, height: 0 }, { screenY: 696, height: 24 },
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

test('TV form clearance survives fractional display coordinates and follows a taller docked keyboard', () => {
  const scale = Math.fround(214 / 160);
  const screen = 720 / scale;
  const keyboard = { screenY: Math.fround(screen), height: 0 };
  assert.ok(keyboard.screenY < screen);
  const y = 123 / scale, height = 565 / scale;
  const visible = height - inputOverlap(screen, y, height, true, keyboard);
  assert.ok((y + visible) * scale <= 400);
  const taller = { screenY: 220, height: screen - 220 };
  assert.ok(Math.abs(y + height - inputOverlap(screen, y, height, true, taller) - 212) < 0.001);
  assert.equal(inputOverlap(screen, y, height, false, undefined), 0);
});

test('moving up to the title reveals the preceding section buttons inside the reduced metadata viewport', () => {
  const scale = 214 / 160;
  const screen = 720 / scale, y = 182 / scale, height = (481 - 182) / scale;
  const title = 331 / scale, field = 65 / scale;
  // The final section row is 57 pixels tall with a label and gap of 59
  // pixels between the bottom of the buttons and the top of the editor.
  const buttonBottom = title - 59 / scale, buttonTop = buttonBottom - 57 / scale;
  for (const keyboard of [undefined, { screenY: 400 / scale, height: 320 / scale }]) {
    const visible = height - inputOverlap(screen, y, height, true, keyboard);
    const offset = inputScrollTarget(title, field, visible);
    assert.ok(title + field - offset <= visible);
    assert.ok((buttonTop + buttonBottom) / 2 >= offset, 'the center of the preceding action must remain visible');
    if (keyboard) assert.ok(buttonTop >= offset);
  }
});

test('the first metadata edit preserves the focused row as the change review takes space', () => {
  const scale = 214 / 160;
  const screen = 720 / scale, y = 182 / scale;
  const row = 405 / scale, size = 66 / scale;
  const keyboard = { screenY: 400 / scale, height: 320 / scale };
  for (const height of [506 / scale, 320 / scale]) {
    const padding = inputOverlap(screen, y, height, true, keyboard);
    const target = inputScrollTarget(row, size, height - padding);
    // Even the last row can scroll clear of the keyboard using content padding.
    const offset = Math.min(target, row + size + padding - height);
    assert.ok(row - offset >= 0);
    assert.ok(y + row - offset + size <= keyboard.screenY);
  }
});
