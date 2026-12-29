import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, type AdminRequest } from '../../packages/plugins/media-browser-admin.mjs';
import { storageAdmin } from '../../packages/plugins/source-mediamanager/storage-admin.mjs';
import labels from '../../packages/plugins/source-mediamanager/admin-labels.mjs';

function fixture() {
  const values = { baseUrl: 'https://storage.example/', login: 'viewer', pageSize: 64 };
  const declared = {
    type: 'sample', label: 'Remote library', required: ['baseUrl'], scope: ['baseUrl', 'login'], permissions: ['create', 'replace'],
    defaults: { baseUrl: '', login: '', pageSize: 100 }, fields: [
      { id: 'baseUrl', kind: 'text', label: 'Server URL' },
      { id: 'login', kind: 'text', label: 'Username' },
      { id: 'password', kind: 'secret', label: 'Password' },
      { id: 'pageSize', kind: 'number', label: 'Items per page', integer: true, min: 1 },
    ],
  };
  const instance = { type: 'sample', id: 'Films', available: true, editable: true, values,
    assigned: ['password'], permissions: ['create'], writes: ['create'], config: { password: 'private-original' } };
  const profile = { id: 'LAN', url: 'https://edge.example/', separateKey: true };
  const data = { revision: 'one', libraryRoots: null as string[] | null, types: [declared], instances: [instance], mounts: [] as Record<string, unknown>[],
    streamProxy: { selected: 'disabled', profiles: [profile] } };
  const writes: Record<string, unknown>[] = [];
  const request: AdminRequest = async (path, init) => {
    assert.equal(path, 'Storage/Management');
    if (!init?.method) return Response.json(data);
    assert.equal(init.method, 'POST');
    const body = JSON.parse(String(init.body));
    assert.equal(body.revision, data.revision);
    writes.push(body);
    if (body.action === 'update-instance') {
      instance.values = body.values;
      instance.permissions = body.permissions;
      if (body.secrets.password === null) instance.assigned = [];
    } else if (body.action === 'create-mount') {
      const { action, revision, ...binding } = body;
      assert.ok(action && revision);
      data.mounts.push({ ...binding, path: '/locations/media', editable: true, removable: true, pinned: false });
    } else if (body.action === 'update-proxy') {
      profile.url = body.url;
      if (body.secrets.sealingSecret === null) profile.separateKey = false;
    } else if (body.action === 'remove-proxy') data.streamProxy.profiles = [];
    else throw Error('unexpected');
    data.revision += '/next';
    return Response.json(data);
  };
  const session = adminOperations(request, 'https://library.example/', { labels, extension: storageAdmin(request), backups: 'none' });
  async function load(page: string, locale?: string) {
    const view = await session.loadAdminState(page, undefined, locale);
    assert.equal(validateUiSchema(view.schema).valid, true);
    assert.deepEqual(Object.keys(view.baselineSnapshot), ['page', 'revision']);
    assert.doesNotMatch(JSON.stringify(view), /private-original|private-replacement/);
    return view;
  }
  async function open(name: string) {
    const index = await load('storage-connections');
    const page = index.pages!.find(row => row.label.includes(name));
    assert.ok(page);
    return load(page.value);
  }
  const act = (view: SourceAdminState, action: string, inputs = {}) => session.performAdminAction(action, inputs, view.baselineSnapshot);
  return { instance, data, writes, load, open, act };
}

test('storage connection forms preserve provider translations even when they match an administrator message', async () => {
  const { load, data } = fixture();
  const provider = data.types[0]!;
  provider.label = 'Password';
  Object.assign(provider.fields[1]!, { label: { 'en-US': 'Account', fr: 'Password' },
    description: { 'en-US': 'Help', 'fr-FR': 'Server URL' } });
  const index = await load('storage-connections', 'fr-FR');
  const entry = index.pages!.find(row => row.label.includes('Password'));
  assert.ok(entry);
  const form = await load(entry.value, 'fr-FR');
  const fields = form.schema.sections.flatMap(section => section.fields);
  const login = fields.find(field => field.id === 'setting.login')!;
  assert.equal(login.label, 'Password');
  assert.equal(login.description, 'Server URL');
  assert.notEqual(fields.find(field => field.id === 'setting.baseUrl')!.label, 'Server URL');
});

test('storage connection edits use provider declarations and single-use revisions without echoing credentials', async () => {
  const { instance, writes, open, act } = fixture();
  const view = await open('Films');
  assert.equal(view.values['setting.password'], '');
  assert.equal(view.actionDraftKeys?.['setting.password'], undefined);
  assert.equal(view.actionDraftKeys?.['clear.setting.password'], undefined);
  assert.ok(view.actionDraftKeys?.['setting.login']);
  await assert.rejects(act(view, 'removeProxy'), /forbidden/);
  await assert.rejects(act(view, 'saveInstance', { 'setting.login': 'different' }), /invalid-setting/);
  await assert.rejects(act(view, 'saveInstance', { rights: ['delete'] }), /invalid-setting/);
  await assert.rejects(act(view, 'saveInstance', { 'setting.password': 'private-replacement', 'clear.setting.password': true }), /invalid-setting/);
  assert.equal(writes.length, 0);
  const settings = { 'setting.pageSize': 123 };
  await act(view, 'saveInstance', settings);
  assert.deepEqual(writes[0], { action: 'update-instance', id: 'Films', type: 'sample',
    values: { ...instance.values, pageSize: 123 }, secrets: {}, permissions: ['create'], revision: 'one' });
  await assert.rejects(act(view, 'saveInstance', settings), /configuration-changed/);
  const next = await open('Films');
  await act(next, 'saveInstance', { 'setting.password': 'private-replacement', 'setting.login': 'moved' });
  assert.deepEqual(writes[1]!.secrets, { password: 'private-replacement' });
  await act(await open('Films'), 'saveInstance', { 'clear.setting.password': true });
  assert.deepEqual(writes[2]!.secrets, { password: null });
  assert.equal((await open('Films')).values['clear.setting.password'], undefined);
});

test('connection forms edit declared host and origin lists without exposing JSON or accepting URL credentials', async () => {
  const { data, instance, writes, open, act } = fixture();
  const provider = data.types[0]!;
  Object.assign(provider.defaults, { upstream: [], origins: [] });
  Object.assign(instance.values, { upstream: ['home.local'], origins: ['http://nas:8080'] });
  Object.assign(provider, { fields: [...provider.fields,
    { id: 'upstream', label: 'Servers', kind: 'json', shape: 'array', editor: 'http-hosts' },
    { id: 'origins', label: 'Origins', kind: 'json', shape: 'array', editor: 'http-origins' }] });
  const view = await open('Films');
  const fields = view.schema.sections[0]!.fields;
  assert.equal(fields.find(field => field.id === 'setting.upstream')?.kind, 'record-list');
  assert.ok(view.actionDraftKeys?.['setting.upstream']);
  assert.deepEqual(view.values['setting.upstream'], [{ host: 'home.local' }]);
  assert.equal(view.values['setting.origins'], 'http://nas:8080');
  for (const host of ['', ' ', '::1', 'user:pass@files', 'home:89', 'home/files', 'http://home', 'nas?key', 1]) {
    await assert.rejects(act(view, 'saveInstance', { 'setting.upstream': [{ host }] }), /invalid-setting/);
  }
  await assert.rejects(act(view, 'saveInstance', { 'setting.upstream': '["home.local"]' }), /invalid-setting/);
  await assert.rejects(act(view, 'saveInstance', { 'setting.upstream': [{ host: 'home', token: 'no' }] }), /invalid-setting/);
  assert.equal(writes.length, 0);
  await act(view, 'saveInstance', { 'setting.upstream': [{ host: 'localhost ' }, { host: '[0:0:0:0:0:0:0:1]' }],
    'setting.origins': 'https://NAS:443/\nhttp://[::1]:8080' });
  const next = await open('Films');
  assert.deepEqual(next.values['setting.upstream'], [{ host: 'localhost' }, { host: '[::1]' }]);
  assert.equal(next.values['setting.origins'], 'https://nas\nhttp://[::1]:8080');
});

test('connection forms refuse unexpected secrets, provider changes and late saves from other records', async () => {
  const { data, instance, writes, open, act } = fixture();
  const view = await open('Films');
  data.revision += '/other';
  await assert.rejects(act(view, 'saveInstance', { 'setting.password': 'private-replacement' }), /configuration-changed/);
  const draft = await open('Films');
  await open('Add streaming proxy');
  await assert.rejects(act(draft, 'saveInstance'), /configuration-changed/);
  Object.assign(instance.values, { password: 'private-original' });
  await assert.rejects(open('Films'), /response/);
  assert.equal(writes.length, 0);
});

test('mounts are read only by default and permissions cannot exceed the selected adapter', async () => {
  const { open, act, writes } = fixture();
  const view = await open('Add mount');
  assert.deepEqual(view.values['permission.0'], []);
  const inputs = { identityRoot: 'E:\\Movies', returnAccess: 'Keep the original drive mounted.' };
  await assert.rejects(act(view, 'saveMount', { ...inputs, 'permission.0': ['replace'] }), /invalid-setting/);
  await assert.rejects(act(view, 'saveMount', { ...inputs, root: '/films/../other' }), /invalid-setting/);
  await assert.rejects(act(view, 'saveMount', { ...inputs, identityRoot: 'https://example.test/?token=private' }), /invalid-setting/);
  assert.equal((await act(view, 'saveMount', inputs)).returnToParent, true);
  assert.deepEqual(writes, [{ revision: 'one', action: 'create-mount', instanceId: 'Films', root: '/', ...inputs,
    purpose: 'library', style: 'windows', caseSensitive: false, writes: [] }]);
  assert.ok(!(await open('Films')).schema.sections.some(section => section.id === 'remove'));
});

test('a different proxy destination requires fresh keys and an active proxy cannot be removed', async () => {
  const { open, act, data, writes } = fixture();
  const view = await open('LAN');
  const url = 'https://other.example/';
  const signingSecret = 'private-replacement';
  await assert.rejects(act(view, 'saveProxy', { url }), /invalid-setting/);
  await assert.rejects(act(view, 'saveProxy', { url, signingSecret }), /invalid-setting/);
  await assert.rejects(act(view, 'saveProxy', { url: 'https://user:pass@other.example/' }), /invalid-setting/);
  await act(view, 'saveProxy', { url, signingSecret, 'clear.sealingSecret': true });
  assert.deepEqual(writes[0], { revision: 'one', action: 'update-proxy', id: 'LAN', url, secrets: { signingSecret, sealingSecret: null } });
  data.streamProxy.selected = 'LAN';
  await assert.rejects(act(await open('LAN'), 'removeProxy'), /forbidden/);
  data.streamProxy.selected = 'disabled';
  const removing = await open('LAN');
  assert.equal((await act(removing, 'removeProxy')).returnToParent, true);
  assert.equal(data.streamProxy.profiles.length, 0);
});
