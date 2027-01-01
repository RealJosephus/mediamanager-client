import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createMemoryBackend, createScopedStorage, defaultValuesForSchema, pluginInputValues, validateUiSchema,
} from '../../packages/plugin-sdk/src/index.ts';

export async function openConnectionForm(begin, address) {
  assert.equal(new URL(address).hostname, '127.0.0.1');
  const storage = createScopedStorage(createMemoryBackend(), 'setup-test', randomUUID());
  const flow = await begin({ address, appVersion: '1.0', locale: 'en-US', deviceId: randomUUID(), storage });
  let page = flow.page;
  function inputs() {
    assert.ok(page.schema && validateUiSchema(page.schema).valid, 'Expected a valid pre-login form');
    return defaultValuesForSchema(page.schema);
  }
  async function submit(changes = {}) {
    const values = pluginInputValues(page.schema, { ...inputs(), ...changes });
    page = await flow.submit(values, AbortSignal.timeout(30000));
    return page;
  }
  return { inputs, submit, get page() { return page; }, async dispose() {
    await flow.dispose?.();
    assert.deepEqual(await storage.listKeys(), []);
  } };
}

export async function provisionFirstAccount({ begin, kind, address, username, password }) {
  const flow = await openConnectionForm(begin, address);
  try {
    if (flow.page.title === 'Server access') await flow.submit({ action: 'setup' });
    if (flow.page.choiceButtons) {
      assert.equal(flow.page.title, 'Set up server');
      await flow.submit({ initialLibrary: 'empty' });
    }
    assert.equal(flow.page.title, 'Server settings');
    assert.deepEqual(flow.page.progress, { labels: ['Server settings', 'Media libraries', 'Set up administrator'], current: 0 });
    const initial = flow.inputs();
    if (kind === 'emby') {
      // Check the real server's options and consent boundary without accepting
      // any external terms. The fixture owner provisions the disposable account.
      assert.equal(initial.terms, false);
      const review = await flow.submit();
      assert.equal(review.title, 'Server settings');
      assert.match(review.description, /accept the terms/);
      return;
    }
    const libraries = await flow.submit({
      ...Object.hasOwn(initial, 'ServerName') && { ServerName: 'First run acceptance' },
      UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en', network: true, remote: true,
    });
    assert.equal(libraries.title, 'Media libraries');
    assert.equal(libraries.progress.current, 1);
    const review = await flow.submit();
    assert.equal(review.title, 'Set up administrator');
    assert.equal(review.progress.current, 2);
    assert.equal(flow.inputs().password, '');
    const completed = await flow.submit({ username, password, confirm: password });
    assert.equal(completed.title, 'Server setup complete');
    assert.equal(completed.submitLabel, undefined);
  } finally { await flow.dispose(); }
}

export async function verifyFirstRun(t, freshInstance, begin) {
  const state = await freshInstance(t);
  const name = 'Studio operator', password = randomUUID();
  await provisionFirstAccount({ begin, kind: 'mediamanager', address: state.origin + '/media', username: name, password });
  await state.reopen();
  const address = state.origin + '/media';
  const token = await state.login(name, password);
  assert.deepEqual((await state.request('/Startup/Configuration', { token })).body, {
    ServerName: 'First run acceptance', UICulture: 'en-US', PreferredMetadataLanguage: 'en', MetadataCountryCode: 'US',
  });
  assert.equal((await state.request('/Startup/Configuration')).status, 401);
  assert.equal(state.runtime.networkConfiguration.EnableRemoteAccess, true);
  const flow = await openConnectionForm(begin, address);
  try {
    assert.equal(flow.page.title, 'Account recovery');
    const pinPage = await flow.submit({ username: name });
    const data = join(state.root, 'data');
    const files = (await readdir(data)).filter(file => /^passwordreset[a-f0-9]{32}\.json$/iu.test(file));
    assert.equal(files.length, 1);
    const file = join(data, files[0]);
    assert.ok(pinPage.description.includes(file));
    const { Pin, UserName } = JSON.parse(await readFile(file, 'utf8'));
    assert.equal(UserName, name);
    assert.ok(!JSON.stringify(pinPage).includes(Pin));
    assert.equal(flow.inputs().pin, '');
    const result = await flow.submit({ pin: Pin });
    assert.equal(result.title, 'Password reset');
    assert.ok(!JSON.stringify(result).includes(Pin));
    await assert.rejects(stat(file), { code: 'ENOENT' });
    assert.ok(await state.login(name, Pin));
    assert.deepEqual(state.errors, []);
  } finally { await flow.dispose(); }
}
