import assert from 'node:assert/strict';
import test from 'node:test';
import { changeReceiverQueue, receiverHasNext, updateReceiverQueue } from '../../packages/app-state/src/playback-receiver.ts';

test('receiver edits follow the exact occurrence through moves, removals and shuffle restoration', () => {
  const start = updateReceiverQueue({ type: 'play', itemId: 'film', position: 13, versionId: 'cut', audio: 2,
    queue: { itemIds: ['film', 'film', 'extra', 'film'], index: 1 } })!;
  const [a, b, c, d] = start.entries;
  const moved = changeReceiverQueue({ type: 'move-entry', queueId: d!.queueId, index: 0 }, start);
  assert.ok(moved?.action === 'update');
  assert.equal(moved.queue.index, 2);
  assert.deepEqual(moved.queue.entries, [d, a, b, c]);
  assert.deepEqual(start.entries, [a, b, c, d]);
  assert.equal(moved.queue.entries[moved.queue.index], b);
  const selected = changeReceiverQueue({ type: 'select-entry', queueId: a!.queueId }, moved.queue);
  assert.ok(selected?.action === 'open');
  assert.equal(selected.queue.index, 1);
  assert.equal(selected.queue.entries[1]?.versionId, undefined);
  const shuffled = updateReceiverQueue({ type: 'shuffle', enabled: true }, moved.queue)!;
  const remove = (queueIds: string[]) => changeReceiverQueue({ type: 'remove-entries', queueIds }, shuffled);
  for (const ids of [[], [a!.queueId, 'absent'], [b!.queueId, b!.queueId]]) assert.equal(remove(ids), undefined);
  for (const index of [-1, 0.1, 4]) assert.equal(changeReceiverQueue({ type: 'move-entry', queueId: a!.queueId, index }, shuffled), undefined);
  assert.equal(changeReceiverQueue({ type: 'select-entry', queueId: 'absent' }, shuffled), undefined);
  const kept = remove([a!.queueId, c!.queueId]);
  assert.ok(kept?.action === 'update');
  const restored = updateReceiverQueue({ type: 'shuffle', enabled: false }, kept.queue)!;
  assert.deepEqual(restored.entries, [d, b]);
  assert.equal(restored.entries[restored.index], b);
  assert.equal(restored.entries[restored.index]?.audio, 2);
  const next = remove([b!.queueId]);
  assert.ok(next?.action === 'open');
  assert.equal(next.queue.index, 0);
  assert.equal(next.queue.entries[0], shuffled.entries[1]);
  assert.deepEqual(remove(start.entries.map(entry => entry.queueId)), { action: 'stop' });
});

test('shuffle preserves the selected occurrence and inserts in both playback orders', () => {
  const original = updateReceiverQueue({ type: 'play', itemId: 'v', versionId: 'cut', position: 13, audio: 2,
    queue: { itemIds: ['v', 'v', 'end'], index: 1 } })!;
  const active = original.entries[1]!;
  const shuffle = { type: 'shuffle', enabled: true } as const;
  const shuffled = updateReceiverQueue(shuffle, original)!;
  assert.equal(shuffled.entries[0], active);
  assert.equal(shuffled.index, 0);
  assert.deepEqual(new Set(shuffled.entries), new Set(original.entries));
  assert.equal(updateReceiverQueue(shuffle, shuffled), shuffled);
  const inserted = updateReceiverQueue({ type: 'enqueue', placement: 'next', itemIds: ['v', 'bonus'] }, shuffled)!;
  const appended = updateReceiverQueue({ type: 'enqueue', placement: 'last', itemIds: ['extra'] }, inserted)!;
  const next = updateReceiverQueue({ type: 'next' }, appended)!;
  const restored = updateReceiverQueue({ type: 'shuffle', enabled: false }, next)!;
  assert.deepEqual(restored.entries.map(row => row.itemId), ['v', 'v', 'v', 'bonus', 'end', 'extra']);
  assert.equal(restored.entries[1], active);
  assert.equal(restored.index, 2);
  assert.equal(restored.entries[restored.index], appended.entries[1]);
  assert.equal(restored.entries[restored.index]?.audio, undefined);
  assert.deepEqual(new Set(restored.entries), new Set(appended.entries));
  assert.equal(restored.original, undefined);
  assert.deepEqual(original.entries.map(row => row.itemId), ['v', 'v', 'end']);
});

test('repeat and navigation keep the same queue identities until a new play replaces the queue', () => {
  const last = updateReceiverQueue({ type: 'play', itemId: 'b', position: 0, queue: { itemIds: ['a', 'b'], index: 1 } })!;
  assert.equal(receiverHasNext(last), false);
  assert.equal(updateReceiverQueue({ type: 'repeat', mode: 'all' }), undefined);
  assert.equal(updateReceiverQueue({ type: 'shuffle', enabled: true }), undefined);
  const one = updateReceiverQueue({ type: 'repeat', mode: 'one' }, last)!;
  assert.equal(receiverHasNext(one), true);
  assert.deepEqual(updateReceiverQueue({ type: 'next' }, one), one);
  const all = updateReceiverQueue({ type: 'repeat', mode: 'all' }, one)!;
  const restart = updateReceiverQueue({ type: 'next' }, all)!;
  assert.equal(restart.index, 0);
  assert.equal(restart.entries, last.entries);
  assert.equal(restart.repeat, 'all');
  assert.equal(updateReceiverQueue({ type: 'previous' }, restart), undefined);
  assert.equal(receiverHasNext(updateReceiverQueue({ type: 'repeat', mode: 'none' }, all)), false);
  const single = updateReceiverQueue({ type: 'play', itemId: 'a', position: 0 }, all)!;
  assert.equal(single.repeat, 'none');
  assert.equal(single.shuffled, false);
  assert.equal(receiverHasNext(single), false);
  const loop = updateReceiverQueue({ type: 'repeat', mode: 'all' }, single)!;
  assert.equal(updateReceiverQueue({ type: 'next' }, loop)?.entries[0], single.entries[0]);
});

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
