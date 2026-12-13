import assert from 'node:assert/strict';
import test from 'node:test';
import { computeMiniPlayerArchPath } from '../../apps/web/src/mini-player-arc.ts';

test('computeMiniPlayerArchPath generates concentric 58px pill shoulder arcs in LTR and RTL', () => {
  const ltr = computeMiniPlayerArchPath(504, false);
  const rtl = computeMiniPlayerArchPath(504, true);

  assert.match(ltr, /^M 4\.54 16\.00 A 27\.70 27\.70 0 0 1 29\.00 1\.30 L 475\.00 1\.30 A 27\.70 27\.70 0 0 1 499\.46 16\.00$/);
  assert.match(rtl, /^M 499\.46 16\.00 A 27\.70 27\.70 0 0 0 475\.00 1\.30 L 29\.00 1\.30 A 27\.70 27\.70 0 0 0 4\.54 16\.00$/);

  const clamped = computeMiniPlayerArchPath(90, false);
  assert.match(clamped, /L 151\.00 1\.30/);
});
