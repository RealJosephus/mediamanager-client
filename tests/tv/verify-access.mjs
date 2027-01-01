import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const [log, database, offset] = process.argv.slice(2);
const first = Number(offset);
assert.ok(Number.isSafeInteger(first) && first >= 0);
const requests = (await readFile(log, 'utf8')).trimEnd().split('\n').slice(first).map(line => JSON.parse(line));
const access = requests.filter(row => row.path.startsWith('Users/ForgotPassword') || row.path === 'Users/AuthenticateByName');
assert.deepEqual(access.map(row => [row.path, row.method, row.status, row.reset]), [
  ['Users/ForgotPassword', 'POST', undefined, undefined],
  ['Users/ForgotPassword', 'POST', undefined, undefined],
  ['Users/ForgotPassword/Pin', 'POST', 404, undefined],
  ['Users/ForgotPassword/Pin', 'POST', undefined, true],
  ['Users/AuthenticateByName', 'POST', undefined, undefined],
], 'Cancel the first request, retry a rejected code and sign in exactly once across both launches.');
const restored = requests.slice(requests.indexOf(access.at(-1)) + 1).filter(row => row.path === 'Users/Me');
assert.ok(restored.length && restored.every(row => row.method === 'GET' && !row.status));
for (const suffix of ['', '-wal', '-journal']) {
  const contents = await readFile(database + suffix).catch(error => {
    if (!suffix || error.code !== 'ENOENT') throw error;
  });
  if (!suffix) assert.ok(contents.length);
  for (const secret of ['tv-fixture-password', '98765432', '69380527']) {
    assert.ok(!contents?.includes(secret), 'Recovery codes and passwords must stay out of the media database');
  }
}
console.log('Verified cancellation, recovery retry, sign-in with the reset password and saved access after a cold launch.');
