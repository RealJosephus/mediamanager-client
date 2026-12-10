import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const records = (await readFile(process.argv[2], 'utf8')).trim().split('\n').map(line => JSON.parse(line)).filter(r => r.reader);
assert.ok(records.some(r => r.reader === 'catalog' && r.userId === '1'.repeat(32)));
assert.ok(!records.some(r => r.reader === 'forbidden'));
for (const title of ['EPUB chapters', 'ZIP comic', 'RAR comic', 'Solid 7z comic', 'Tar comic', 'PDF pages', 'Locked PDF']) {
  const reads = records.filter(r => r.reader === 'file' && r.title === title);
  assert.ok(reads.length, title);
  if (['EPUB chapters', 'ZIP comic'].includes(title)) {
    assert.ok(reads.every(r => r.range && r.end - r.start + 1 < r.size), title + ' must use partial ranges');
  }
  const saves = records.filter(r => r.reader === 'save' && r.title === title);
  if (title === 'Tar comic' || title === 'Locked PDF') assert.deepEqual(saves, [], 'Null-runtime progress belongs only to the account SQLite store');
  else {
    assert.ok(saves.length && saves.every(r => r.userId === '1'.repeat(32)), title);
    if (title === 'EPUB chapters') assert.ok(saves.at(-1).ticks > 0 && saves.at(-1).ticks < 10000000);
    else assert.equal(saves.at(-1).ticks, 10000, title);
    if (title === 'PDF pages') assert.equal(saves.at(-1).played, true);
  }
}
