import assert from 'node:assert/strict';
import test from 'node:test';
import { BackStack } from '../../packages/app-state/src/back-stack.ts';

test('each input goes only to the highest live layer and equal layers use the last registration', () => {
  const stack = new BackStack();
  const calls: string[] = [];
  const prompt = stack.register('confirmation', () => { calls.push('question'); });
  const workspace = stack.register('workspace', () => { calls.push('workspace'); });
  const detail = stack.register('detail', () => { calls.push('detail'); }, 2);
  const player = stack.register('stage', () => { calls.push('player'); });
  const sheet = stack.register('drawer', () => { calls.push('sheet'); });
  const inner = stack.register('drawer', () => { calls.push('inner'); });
  assert.equal(stack.depth, 7);
  for (const release of [prompt, inner, sheet, player, workspace, detail]) {
    assert.ok(stack.consume('system'));
    release(); release();
  }
  assert.deepEqual(calls, ['question', 'inner', 'sheet', 'player', 'workspace', 'detail']);
  assert.equal(stack.depth, 0);
  assert.equal(stack.consume('remote'), false);
});

test('a pending back action consumes repeated input even after its owner unmounts', async () => {
  const stack = new BackStack();
  const wait = Promise.withResolvers<void>();
  let calls = 0;
  stack.register('page', () => { calls++; });
  const remove = stack.register('stage', () => wait.promise);
  stack.consume('history');
  remove();
  assert.ok(stack.consume('keyboard'));
  assert.equal(calls, 0);
  wait.resolve();
  await wait.promise;
  stack.consume('pointer');
  assert.equal(calls, 1);
});
