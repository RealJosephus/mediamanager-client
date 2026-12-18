import assert from 'node:assert/strict';
import test from 'node:test';
import { skipTarget } from '../../packages/host-core/osd/controls.mjs';

test('rapid skips count each press even when the decoder reports intermediate positions', () => {
  let step: ReturnType<typeof skipTarget> | undefined;
  const targets = [7, 7, 12, 17, 17, 22].map((time, index) => {
    step = skipTarget(step, time, 60, 5, index * 125);
    assert.equal(step.total, (index + 1) * 5);
    return step.target;
  });
  assert.deepEqual(targets, [12, 17, 22, 27, 32, 37]);

  const back = skipTarget(step, 27, 60, -10, 750);
  assert.equal(back.target, 27);
  assert.equal(back.total, -10);
  const start = skipTarget(back, 32, 60, -30, 875);
  assert.equal(start.target, 0);
  assert.equal(start.total, -37);
});

test('each pending target expires independently and unrelated seeks reset skip feedback', () => {
  const first = skipTarget(null, 7, 60, 5, 0);
  const second = skipTarget(first, 7, 60, 5, 500);
  assert.equal(skipTarget(second, 12, 60, 5, 999).target, 22);
  assert.equal(skipTarget(second, 12, 60, 5, 1000).target, 17);
  assert.equal(skipTarget(second, 7, 60, 5, 1500).target, 12);

  const scrub = skipTarget(second, 15, 60, 5, 600);
  assert.equal(scrub.target, 20);
  assert.equal(scrub.total, 5);
  assert.equal(skipTarget(scrub, 12, 60, 5, 700).target, 17);
});
