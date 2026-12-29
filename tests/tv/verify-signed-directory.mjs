import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

export function verifySignedDirectory(requests) {
  const reads = requests.filter(row => row.signedMovie);
  for (const row of reads) {
    assert.ok(!row.status && row.at < row.until, 'The TV must never reopen an expired input: ' + JSON.stringify(row));
  }
  const opens = reads.filter(row => row.method === 'GET' && row.from === 0);
  assert.deepEqual([...new Set(opens.map(row => row.phase))], [1, 2, 3]);
  const [first, renewed, resumed] = [1, 2, 3].map(phase => opens.find(row => row.phase === phase));
  assert.ok(renewed.at < first.until && renewed.until > first.until, 'The paused decoder must use a renewed address before the first cutoff');
  assert.ok(resumed.at >= renewed.until && resumed.until > renewed.until, 'Returning from Home must use a newly authorized input');
  console.log('The TV decoder opened three scoped movie URLs, renewing before the first cutoff and reopening after the second.');
}

if (import.meta.main) {
  const [log, sqlite] = process.argv.slice(2);
  const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  verifySignedDirectory(requests);
  const database = new DatabaseSync(sqlite, { readOnly: true });
  try {
    const rows = database.prepare("SELECT value FROM plugin_storage WHERE plugin_id='source-alist' AND storage_key LIKE 'watch.%'").all();
    assert.equal(rows.length, 1);
    const state = JSON.parse(rows[0].value);
    assert.ok(state.position >= 24 && state.position < 40 && state.duration >= 59 && !state.played, JSON.stringify(state));
  } finally { database.close(); }
}
