import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyAccountOperations(session, address, connect, kind) {
  const initialPassword = kind !== 'emby';
  const name = 'Test reader ' + randomUUID().slice(0, 8);
  const renamed = name + ' renamed';
  const password = randomUUID();
  const replacement = randomUUID();
  async function view(page) {
    const state = await session.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid, 'Invalid account form');
    for (const secret of [password, replacement]) assert.ok(!JSON.stringify(state).includes(secret), 'Password must not appear in the admin snapshot');
    return state;
  }
  async function perform(state, id, fields) {
    const result = await session.performAdminAction(id, fields, state.baselineSnapshot);
    assert.equal(result.outcome, 'completed', result.message);
  }
  const users = await view('users');
  for (const page of ['sessions', 'devices']) {
    const clients = await view(page);
    assert.ok(clients.schema.sections.some(section => section.fields.some(field =>
      field.kind === 'status-card' && field.id !== 'empty')), page);
  }
  assert.equal(Object.hasOwn(users.values, 'initialPassword'), initialPassword);
  await perform(users, 'createUser', { newUsername: name, ...(initialPassword && { initialPassword: password }) });
  const added = (await view('users')).pages.find(entry => entry.label === name);
  assert.ok(added);
  const id = added.value.slice(5);
  // UserDto.HasPassword defaults to true even after a reset on some servers.
  async function checkLogin(username, password) {
    const user = await connect({ address, username, password }, {
      locale: 'en-US', appVersion: '1', deviceId: randomUUID(),
      storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'account-check'),
    });
    try { assert.equal(user.userId, id); }
    finally { await user.signOut(); }
  }
  await checkLogin(name, initialPassword ? password : '');
  const account = await view(added.value);
  await perform(account, 'renameUser', { accountName: renamed });
  const changed = await view(added.value);
  assert.equal(changed.values.accountName, renamed);
  await perform(changed, 'changePassword', { newPassword: replacement, repeatPassword: replacement });
  await checkLogin(renamed, replacement);
  const protectedAccount = await view(added.value);
  await perform(protectedAccount, 'resetPassword', {});
  await checkLogin(renamed, '');
  await perform(await view('users'), 'deleteUser', { deletedUser: id, confirmName: renamed });
  assert.equal((await view('users')).pages.some(row => row.value === added.value), false);
}
