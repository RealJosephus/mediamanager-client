import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { delayQueue, parseDelay } from '../../packages/app-state/src/track-delay.ts';

test('track delay edits allow signed whole milliseconds only, including both boundaries', () => {
  for (const [source, value] of [['-100000', -100000], ['+100000', 100000], ['−17', -17], [' -0 ', 0], ['0031', 31]] as const) {
    assert.equal(parseDelay(source), value);
  }
  for (const text of ['100001', '-100001', '', ' ', '.', '-', '1e3', '0x10', '1.5', '12px', 'NaN']) {
    assert.equal(parseDelay(text), undefined);
  }
});

test('track delays coalesce rapid edits, roll back to the last acknowledgment and ignore replaced media', async () => {
  const results: [number, boolean][] = [], written: number[] = [];
  const queue = delayQueue(0, (v, failed) => results.push([v, failed]));
  const first = Promise.withResolvers<void>();
  const pending = queue.submit(12, ms => { written.push(ms); return first.promise; });
  void queue.submit(23, ms => { written.push(ms); });
  void queue.submit(34, ms => { written.push(ms); throw new Error('Rejected'); });
  assert.deepEqual(written, [12]);
  first.resolve();
  await pending;
  assert.deepEqual(written, [12, 34]);
  assert.deepEqual(results, [[12, true]]);
  const last = Promise.withResolvers<void>();
  const replaced = queue.submit(900, ms => { written.push(ms); return last.promise; });
  void queue.submit(882, ms => { written.push(ms); });
  queue.close();
  last.resolve();
  await replaced;
  assert.deepEqual(written, [12, 34, 900]);
  assert.deepEqual(results, [[12, true]]);
});
