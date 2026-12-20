import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyEmbyEncoding(owner, read) {
  const before = await read();
  const view = await owner.loadAdminState('encoding');
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === 'TranscodingTempPath').kind, 'directory-picker');
  assert.equal(fields.find(field => field.id === 'DownMixAudioBoost').step, 0.1);
  assert.equal(view.values.EnableThrottling, before.EnableThrottling);
  assert.equal(typeof view.values.EnableThrottling, 'boolean');
  assert.ok(!Object.hasOwn(view.values, 'CodecConfigurations'));
  await assert.rejects(owner.saveAdminState({ CodecConfigurations: [] }, view.baselineSnapshot), /forbidden/);
  await assert.rejects(owner.saveAdminState({ DownMixAudioBoost: 1.05 }, view.baselineSnapshot), /invalid-setting/);
  try {
    const saved = await owner.saveAdminState({ EnableThrottling: !before.EnableThrottling }, view.baselineSnapshot);
    assert.equal(saved.values.EnableThrottling, !before.EnableThrottling);
    const updated = await read();
    assert.equal(updated.EnableThrottling, !before.EnableThrottling);
    assert.deepEqual(updated.CodecConfigurations, before.CodecConfigurations);
    assert.equal(updated.HardwareAccelerationMode, before.HardwareAccelerationMode);
    await assert.rejects(owner.saveAdminState({ EnableThrottling: before.EnableThrottling }, view.baselineSnapshot), /configuration-changed/);
  } finally {
    const current = await owner.loadAdminState('encoding');
    await owner.saveAdminState({ EnableThrottling: before.EnableThrottling }, current.baselineSnapshot);
    assert.equal((await read()).EnableThrottling, before.EnableThrottling);
  }
}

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
  const overview = await view('system');
  assert.ok(String(overview.values.server).includes(session.serverId), 'The dashboard must belong to this server');
  assert.ok((await view('activity')).schema.sections[0].fields.length > 0);
  for (const page of ['sessions', 'devices']) {
    const clients = await view(page);
    assert.ok(clients.schema.sections.some(section => section.fields.some(field =>
      field.kind === 'status-card' && field.id !== 'empty')), page);
  }
  // The upstream editor invalidates the previous revision whenever another page opens.
  const application = 'Reader ' + randomUUID().slice(0, 8);
  await perform(await view('keys'), 'createKey', { application });
  const created = await view('keys');
  const keySection = created.schema.sections.find(section => section.title === application);
  assert.ok(keySection, 'Missing the application created by this run');
  const field = prefix => keySection.fields.find(entry => entry.id.startsWith(prefix)).id;
  const disclosed = await session.performAdminAction(field('revealKey:'), {}, created.baselineSnapshot);
  assert.ok(typeof disclosed.secret === 'string' && disclosed.secret.length > 0);
  assert.ok(!JSON.stringify(created).includes(disclosed.secret), 'A snapshot must not include keys');
  const latest = await view('keys');
  const revoke = latest.schema.sections.find(section => section.title === application).fields.find(entry => entry.id.startsWith('revokeKey:'));
  await perform(latest, revoke.id, {});
  assert.ok(!(await view('keys')).schema.sections.some(section => section.title === application));
  const users = await view('users');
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
