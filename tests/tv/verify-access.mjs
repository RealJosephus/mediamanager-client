import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [log, database, offset] = process.argv.slice(2);
const first = Number(offset);
assert.ok(Number.isSafeInteger(first) && first >= 0);
const requests = (await readFile(log, 'utf8')).trimEnd().split('\n').slice(first).map(line => JSON.parse(line));
const access = requests.filter(row => row.path.startsWith('Users/ForgotPassword') || row.path === 'Users/AuthenticateByName');
assert.deepEqual(access.map(row => [row.path, row.method, row.status]), [
  ['Users/ForgotPassword', 'POST', undefined],
  ['Users/AuthenticateByName', 'POST', undefined],
], 'Cancel recovery without submitting a PIN. Sign in exactly once across both launches.');
const restored = requests.slice(requests.indexOf(access[1]) + 1).filter(row => row.path === 'Users/Me');
assert.ok(restored.length && restored.every(row => row.method === 'GET' && !row.status));
for (const suffix of ['', '-wal', '-journal']) {
  const contents = await readFile(database + suffix).catch(error => {
    if (!suffix || error.code !== 'ENOENT') throw error;
  });
  if (!suffix) assert.ok(contents.length);
  assert.ok(!contents?.includes('tv-fixture-password'), 'The login password must stay out of the media database');
}
console.log('Verified recovery cancellation, one interactive login and saved access after a cold launch.');
