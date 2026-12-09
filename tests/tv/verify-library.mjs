import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';

const [log, sqlite] = process.argv.slice(2);
const requests = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
assert.equal(requests.filter(request => request.path === 'Users/AuthenticateByName').length, 1, 'The same account must survive restart');
const browse = requests.filter(request => /\/Items$/.test(request.path));
assert.ok(browse.length >= 2, 'The restarted app must re-open the server library');
assert.ok(requests.some(request => /\/stream$/.test(request.path) && request.method === 'GET' && request.range), 'libmpv must perform an HTTP range read');
const start = requests.findIndex(request => request.path === 'Sessions/Playing');
const stop = requests.findIndex(request => request.path === 'Sessions/Playing/Stopped');
assert.ok(start >= 0 && stop > start, 'The originating server must receive the ordered playback session');
assert.ok(requests[start].position >= 310_000_000 && requests[stop].position >= requests[start].position, JSON.stringify({ start: requests[start], stop: requests[stop] }));
if (sqlite) {
  const database = new DatabaseSync(sqlite, { readOnly: true });
  try {
    const progress = database.prepare('SELECT slot_id, media_source_id, position_seconds, synced FROM watch_progress').get();
    assert.ok(progress?.slot_id && progress.media_source_id === '2'.repeat(32) && progress.position_seconds >= 31 && progress.synced === 1, JSON.stringify(progress));
  } finally { database.close(); }
}
console.log('Resumed a ranged libmpv stream, reported the originating session, and restored the account after restart.');
