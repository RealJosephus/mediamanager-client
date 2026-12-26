import assert from 'node:assert/strict';
import test from 'node:test';
import { updateReceiverQueue } from '../../packages/app-state/src/playback-receiver.ts';

test('a remote selection keeps its own edition and tracks when the same item occurs again', () => {
  const selected = updateReceiverQueue({ type: 'play', itemId: 'a', position: 30, audio: 4, subtitle: -1, versionId: 'cut',
    queue: { itemIds: ['a', 'a', 'b'], index: 1 } })!;
  const active = selected.entries[1]!;
  assert.equal(active.versionId, 'cut');
  assert.equal(active.audio, 4);
  assert.equal(active.subtitle, -1);
  assert.ok(!('position' in active));
  const next = updateReceiverQueue({ type: 'enqueue', placement: 'next', itemIds: ['a', 'c'] }, selected)!;
  const last = updateReceiverQueue({ type: 'enqueue', placement: 'last', itemIds: ['d', 'a'] }, next)!;
  assert.equal(last.index, 1);
  assert.equal(last.entries[1], active);
  assert.deepEqual(last.entries.map(entry => entry.itemId), ['a', 'a', 'a', 'c', 'b', 'd', 'a']);
  assert.equal(new Set(last.entries.map(entry => entry.queueId)).size, 7);
  assert.deepEqual(selected.entries.map(entry => entry.itemId), ['a', 'a', 'b']);
  const previous = updateReceiverQueue({ type: 'previous' }, last)!;
  assert.equal(previous.index, 0);
  assert.equal(updateReceiverQueue({ type: 'previous' }, previous), undefined);
  assert.equal(updateReceiverQueue({ type: 'next' }, previous)!.entries[1], active);
  let queue = last;
  for (let index = 2; index < 7; index++) {
    queue = updateReceiverQueue({ type: 'next' }, queue)!;
    assert.equal(queue.index, index);
    const entry = queue.entries[index]!;
    assert.deepEqual([entry.versionId, entry.audio, entry.subtitle], [undefined, undefined, undefined]);
  }
  assert.equal(updateReceiverQueue({ type: 'next' }, queue), undefined);
  assert.equal(updateReceiverQueue({ type: 'play', itemId: 'b', position: 0 }, queue)!.entries.length, 1);
});

test('native ID providers allocate once per occurrence and never again during navigation', () => {
  let serial = 0;
  const nativeId = () => String(++serial);
  const initial = updateReceiverQueue({ type: 'play', itemId: 'v', position: 0,
    queue: { itemIds: ['v', 'v'], index: 0 } }, undefined, nativeId)!;
  const inserted = updateReceiverQueue({ type: 'enqueue', placement: 'next', itemIds: ['v'] }, initial, nativeId)!;
  const next = updateReceiverQueue({ type: 'next' }, inserted, nativeId)!;
  assert.deepEqual(next.entries.map(entry => entry.queueId), ['1', '3', '2']);
  assert.equal(next.index, 1);
  assert.equal(serial, 3);
});

test('idle receivers can start from an insertion but reject inconsistent item references', () => {
  for (const placement of ['next', 'last'] as const) {
    const queue = updateReceiverQueue({ type: 'enqueue', placement, itemIds: ['b', 'a'] })!;
    assert.equal(queue.index, 0);
    assert.equal(queue.entries[0]!.itemId, 'b');
    assert.throws(() => updateReceiverQueue({ type: 'enqueue', placement, itemIds: ['b', ' '] }, queue), /queue/);
  }
  assert.equal(updateReceiverQueue({ type: 'next' }), undefined);
  assert.throws(() => updateReceiverQueue({ type: 'play', itemId: 'a', position: 0,
    queue: { itemIds: ['a', 'b'], index: 1 } }), /queue/);
});
