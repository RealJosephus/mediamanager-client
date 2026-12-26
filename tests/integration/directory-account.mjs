import assert from 'node:assert/strict';
import { randomUUID, scryptSync } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { connectSource } from '../../packages/plugins/source-mediamanager/catalog.mjs';

export async function verifyDirectoryAccount({ root, runtime, session, address, provision }) {
  const id = 'test-directory', directory = join(root, id);
  const username = 'Directory ' + randomUUID().slice(0, 8);
  const local = randomUUID(), external = randomUUID(), replacement = randomUUID();
  const account = await (await provision('/Users/New', { Name: username, Password: local })).json();
  const salt = randomUUID(), digest = scryptSync(external, salt, 32).toString('hex');
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name: id, version: '1.0.0', type: 'module', mediamanager: { id, name: 'Test directory', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), `import { scryptSync, timingSafeEqual } from 'node:crypto';
    const hash = password => scryptSync(password, '${salt}', 32);
    let credential = Buffer.from('${digest}', 'hex');
    const assigned = account => account.Id.replaceAll('-', '') === '${account.Id}';
    export async function activate(context) {
      await context.register('authentication', {
        key: 'main', name: 'Reading room',
        authenticate(account, password, { signal }) {
          signal.throwIfAborted();
          return assigned(account) && timingSafeEqual(credential, hash(password));
        },
        changePassword(account, password, { signal }) {
          signal.throwIfAborted();
          if (!assigned(account) || !password) return false;
          credential = hash(password);
          return true;
        }
      });
    }`);
  const key = 'policy.AuthenticationProviderId';
  const load = async () => {
    const form = await session.loadAdminState('user:' + account.Id);
    assert.ok(validateUiSchema(form.schema).valid);
    const text = JSON.stringify(form);
    for (const secret of [local, external, replacement, 'MediaManager.Authentication.', 'DefaultAuthenticationProvider']) {
      assert.equal(text.includes(secret), false);
    }
    return form;
  };
  const choices = form => form.schema.sections.flatMap(section => section.fields).find(field => field.id === key).options;
  const choose = (form, label) => {
    const option = choices(form).find(row => row.label === label);
    assert.ok(option, label);
    return session.saveAdminState({ [key]: option.value }, form.baselineSnapshot);
  };
  function signIn(password) {
    return connectSource({ address, username, password }, { locale: 'en-US', appVersion: '1', deviceId: randomUUID(),
      storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'test-directory') });
  }
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  try {
    const initial = await load();
    assert.equal(choices(initial).find(row => row.value === initial.values[key]).label, 'Default provider');
    await runtime.plugins.setEnabled(id, false);
    await assert.rejects(choose(initial, 'Reading room'), /forbidden|configuration-changed/);
    await runtime.plugins.setEnabled(id, true);
    const saved = await choose(await load(), 'Reading room');
    assert.equal(choices(saved).find(row => row.value === saved.values[key]).label, 'Reading room');
    await assert.rejects(signIn(local), /unauthorized/);
    const listener = await signIn(external);
    try {
      assert.equal(listener.userId, account.Id);
      const state = await listener.loadAccountState();
      const result = await listener.performAccountAction('changePassword', {
        currentPassword: external, newPassword: replacement, repeatPassword: replacement,
      }, state.baselineSnapshot);
      assert.equal(result.outcome, 'completed', result.message);
    } finally { await listener.signOut(); }
    await assert.rejects(signIn(external), /unauthorized/);
    await (await signIn(replacement)).signOut();
    await runtime.plugins.setEnabled(id, false);
    const missing = await load();
    assert.equal(choices(missing).find(row => row.value === missing.values[key]).label, 'Current provider is unavailable');
    await assert.rejects(signIn(local), /unauthorized/);
    await choose(missing, 'Default provider');
    await (await signIn(local)).signOut();
  } finally {
    await runtime.plugins.uninstall(id);
    const users = await session.loadAdminState('users');
    const result = await session.performAdminAction('deleteUser', { deletedUser: account.Id, confirmName: username }, users.baselineSnapshot);
    assert.equal(result.outcome, 'completed', result.message);
  }
}
