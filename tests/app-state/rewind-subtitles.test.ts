import assert from 'node:assert/strict';
import test from 'node:test';
import { rewindSubtitles } from '../../packages/app-state/src/rewind-subtitles.ts';

function session(selected: number | undefined, tracks = [-1, 0, 1, 2]) {
  const state = { selected, errors: 0, ms: 0, calls: [] as number[], expire: undefined as (() => void) | undefined };
  const timer = rewindSubtitles({ fullIndex: 2, forcedIndices: [0] }, async () => ({
    selected: state.selected, selectable: id => tracks.includes(id),
    async select(id) { state.calls.push(id); state.selected = id; },
  }), () => state.errors++, (work, ms) => {
    state.ms = ms;
    state.expire = work;
    return () => { if (state.expire === work) state.expire = undefined; };
  });
  return { timer, state };
}

test('rewind captions require a switchable provider-selected dialogue track, with captions off or forced', async () => {
  for (const { timer, state } of [session(1), session(2), session(undefined), session(-1, [-1, 0])]) {
    await timer.skip(10);
    assert.deepEqual(state.calls, []);
    assert.equal(state.expire, undefined);
  }
  for (const initial of [-1, 0]) {
    const { timer, state } = session(initial);
    await timer.skip(4);
    assert.equal(state.ms, 12000);
    assert.equal(timer.current(), 2);
    assert.equal(timer.persistent(2), initial);
    await timer.skip(11);
    assert.equal(state.ms, 25000);
    await timer.skip(30);
    assert.equal(state.ms, 30000);
    assert.deepEqual(state.calls, [2]);
    state.expire!();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(state.calls, [2, initial]);
    assert.equal(timer.current(), undefined);
  }
});

test('manual changes, decoder replacement and failed writes cannot resurrect a rewind track', async () => {
  const { timer, state } = session(-1);
  await Promise.all([timer.skip(5), timer.skip(5)]);
  assert.equal(state.ms, 24000);
  const old = state.expire!;
  timer.cancel();
  old();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.selected, 2);
  assert.equal(timer.persistent(2), 2);
  state.selected = 0;
  await timer.skip(15);
  state.selected = 1;
  state.expire!();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(state.selected, 1);
  const failing = rewindSubtitles({ fullIndex: 2, forcedIndices: [] }, async () => ({
    selected: -1, selectable: () => true, select: async () => { throw Error('Decoder closed'); },
  }), () => state.errors++);
  await failing.skip(2);
  assert.equal(state.errors, 1);
  assert.equal(failing.current(), undefined);
  const request = timer.skip(5);
  timer.cancel();
  await request;
  assert.equal(state.expire, undefined);
});
