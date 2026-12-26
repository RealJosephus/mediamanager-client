import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { provisionFirstAccount } from './first-run.mjs';

function editor(session, secrets) {
  function check(document) {
    for (const secret of secrets) assert.equal(JSON.stringify(document).includes(secret), false);
    return document;
  }
  async function load(page) {
    const view = check(await session.loadAdminState(page));
    assert.ok(validateUiSchema(view.schema).valid, 'Expected valid controls on ' + (page ?? 'overview'));
    if (page) assert.deepEqual(Object.keys(view.baselineSnapshot), ['page', 'revision']);
    return view;
  }
  async function open(label) {
    const menu = await load('storage-connections');
    const page = menu.pages.find(row => row.label === label || row.label.startsWith(label + ' · '));
    assert.ok(page, 'Expected ' + label + ' in the connection list.');
    return load(page.value);
  }
  async function submit(label, action, changes = {}) {
    const view = await open(label);
    const section = view.schema.sections.find(group => group.fields.some(field => field.id === action));
    assert.ok(section, 'Expected ' + action + ' on ' + label);
    for (const id of Object.keys(changes)) assert.ok(section.fields.some(field => field.id === id), 'Missing field ' + id);
    const outcome = await session.performAdminAction(action, changes, view.baselineSnapshot);
    assert.equal(check(outcome).outcome, 'completed');
    return view;
  }
  return { load, open, submit, check };
}

export async function provisionProxies(session, endpoints) {
  const ui = editor(session, endpoints.flatMap(row => [row.signingSecret, row.sealingSecret]));
  const first = await ui.load();
  assert.ok(first.pages.some(page => page.value === 'storage-connections'));
  for (const profile of endpoints) {
    await ui.submit('Add streaming proxy', 'saveProxy', profile);
    const saved = await ui.open('Streaming proxy · ' + profile.name);
    assert.equal(saved.values.url, new URL(profile.url).href);
    assert.equal(saved.values.signingSecret, '');
    assert.equal(saved.values.sealingSecret, '');
  }
  const overview = await ui.load();
  assert.equal(overview.values.streamProxy, 'disabled');
  const reviewed = ui.check(await session.saveAdminState({ streamProxy: endpoints[0].name }, overview.baselineSnapshot));
  assert.equal(reviewed.values.streamProxy, endpoints[0].name);
}

async function storageService(t, listen) {
  const calls = [];
  const address = await listen(t, createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString('utf8');
    calls.push({ path: req.url, authorization: req.headers.authorization, body });
    if (req.method === 'PROPFIND' && req.url.startsWith('/dav/')) {
      res.writeHead(207, { 'Content-Type': 'application/xml; charset=utf-8' });
      return res.end('<d:multistatus xmlns:d="DAV:"><d:response><d:href>' + req.url
        + '</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop>'
        + '<d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>');
    }
    if (req.method === 'POST' && req.url === '/api/fs/get') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ code: 200, message: 'success', data: { name: '', is_dir: true, size: 0 } }));
    }
    res.writeHead(404).end();
  }));
  return { calls, address };
}

export async function verifyStorageConnections(t, freshInstance, begin, connect, listen) {
  const state = await freshInstance(t);
  const local = join(state.root, 'films');
  await mkdir(local);
  const file = 'proof.nfo';
  await writeFile(join(local, file), 'Mounted from the client.');
  await provisionFirstAccount({ begin, address: state.origin + '/media', username: 'Volume operator',
    password: randomUUID(), kind: 'mediamanager' });
  const service = await storageService(t, listen);
  const davPassword = randomUUID(), changed = randomUUID(), token = randomUUID(), folderPassword = randomUUID();
  const secrets = [davPassword, changed, token, folderPassword];
  const username = 'médiathèque';
  const client = createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'storage-editor');
  const login = async () => {
    const apiKey = (await state.runtime.apiKeys.create('Volume provisioning')).AccessToken;
    const session = await connect({ address: state.origin + '/media', loginMethod: 'api-key', apiKey },
      { storage: client, locale: 'en-US', deviceId: randomUUID(), appVersion: '1' });
    const ui = editor(session, secrets);
    return { ...ui, async checkMount(instanceId) {
      const overview = await ui.load();
      assert.deepEqual(Object.keys(overview.baselineSnapshot), ['page', 'revision']);
      const status = Object.keys(overview.values).find(id => id.startsWith('mountStatus.') &&
        overview.values[id].split(' · ')[0] === instanceId);
      assert.ok(status, 'Missing status for the mounted instance');
      const index = status.slice('mountStatus.'.length);
      const result = await session.performAdminAction('checkMount.' + index, {}, overview.baselineSnapshot);
      assert.equal(result.outcome, 'completed', result.message);
      assert.match(result.message, /Directory reached\./);
    } };
  };
  let ui = await login();
  await ui.submit('Add Local folder', 'saveInstance', { name: 'Local', 'setting.root': local });
  await ui.submit('Add WebDAV', 'saveInstance', { name: 'Network', 'setting.baseUrl': service.address + '/dav/',
    'setting.username': username, 'setting.password': davPassword });
  await ui.submit('Add AList', 'saveInstance', { name: 'Archive', 'setting.baseUrl': service.address,
    'setting.token': token, 'setting.password': folderPassword });
  const hosts = [{ host: '127.0.0.1' }, { host: 'nas.home' }, { host: '[::1]' }];
  await ui.submit('Add HTTP', 'saveInstance', { name: 'Remote', 'setting.allowedPrivateHosts': hosts });
  const hostList = await ui.open('Remote');
  const control = hostList.schema.sections.flatMap(section => section.fields).find(field => field.id === 'setting.allowedPrivateHosts');
  assert.equal(control.kind, 'record-list');
  assert.deepEqual(hostList.values['setting.allowedPrivateHosts'], hosts);
  await ui.submit('Remote', 'saveInstance', { 'setting.allowedPrivateHosts': [] });
  assert.deepEqual((await ui.open('Remote')).values['setting.allowedPrivateHosts'], []);
  await ui.submit('Remote', 'removeInstance');
  const ids = ['Local', 'Network', 'Archive'];
  const identity = id => 'Y:\\' + id;
  for (const id of ids) {
    await ui.submit('Add mount', 'saveMount', { instance: id, identityRoot: identity(id),
      returnAccess: 'Keep the original drive mounted.' });
  }
  const read = () => state.runtime.storage.mediaFileSystem.readFile(identity('Local') + '\\' + file, 'utf8');
  assert.equal(await read(), 'Mounted from the client.');
  const checkDav = async password => {
    await ui.checkMount('Network');
    const call = service.calls.at(-1);
    assert.ok(call.path.startsWith('/dav/'));
    const expected = 'Basic ' + Buffer.from(username + ':' + password, 'utf8').toString('base64');
    assert.ok(call.authorization === expected);
  };
  const checkAList = async () => {
    await ui.checkMount('Archive');
    const call = service.calls.at(-1);
    assert.equal(call.path, '/api/fs/get');
    assert.ok(call.authorization === token && JSON.parse(call.body).password === folderPassword);
  };
  await checkDav(davPassword);
  await checkAList();
  const updating = await ui.submit('Network', 'saveInstance', { 'setting.pageSize': 67, 'setting.password': '' });
  assert.equal(updating.values['setting.password'], '');
  await checkDav(davPassword);
  await ui.submit('Network', 'saveInstance', { 'setting.password': changed });
  await checkDav(changed);
  const verifyPrivacy = async () => {
    const stored = await readFile(state.runtime.backups.storageConfigurationPath, 'utf8');
    for (const secret of secrets) assert.equal(stored.includes(secret), false);
    for (const key of await client.listKeys()) ui.check(await client.get(key));
  };
  await verifyPrivacy();
  await state.reopen();
  ui = await login();
  await checkDav(changed);
  await checkAList();
  assert.equal((await ui.open('Network')).values['setting.pageSize'], 67);
  assert.equal(await read(), 'Mounted from the client.');
  await ui.submit('Network', 'saveInstance', { 'setting.username': '', 'clear.setting.password': true });
  await ui.checkMount('Network');
  assert.equal(service.calls.at(-1).authorization, undefined);
  for (const id of ids) {
    await ui.submit('Mount · ' + identity(id), 'removeMount');
    await ui.submit(id, 'removeInstance');
  }
  assert.equal(await readFile(join(local, file), 'utf8'), 'Mounted from the client.');
  assert.ok(!state.runtime.storage.configuration().instances.some(row => ids.includes(row.id)));
  await verifyPrivacy();
  assert.deepEqual(state.errors, []);
}
