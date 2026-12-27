import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { embyAdmin } from '../../packages/plugins/source-emby/admin.mjs';

const guid = 'e73bbd09-16e6-40c3-8d38-b0ec6abdcd80', title = 'Reader & Lists';
const root = 'https://server.example/sub/emby/';
const page = 'package:' + guid;

function fixture(receipt: 'saved' | 'pending' | 'unreadable' | 'duplicate' | 'wrong' = 'saved') {
  const versions = ['Release', 'Beta'].map(classification => ({
    versionStr: '2.1.4.0', classification, description: '<b>New lists</b>',
    sourceUrl: 'https://owner:password@archives.example/plugin.zip?token=private#hidden',
    checksum: classification + '-build',
  }));
  const pkg = { name: title, owner: 'Books', targetSystem: 'Server', guid, isPremium: true,
    shortDescription: 'Organize your books', versions };
  const plugin = { Id: guid, Version: '2.0.0.0', Name: title, CanUninstall: true };
  const installed = [plugin];
  const writes: string[] = [];
  let admin = true;
  const request = async (path: string, init?: RequestInit) => {
    const url = new URL(path, root);
    assert.ok(url.href.startsWith(root));
    assert.equal(url.username, '');
    if (init?.method === 'POST') {
      assert.equal(init.body, undefined);
      writes.push(path);
      if (receipt === 'saved') {
        if (url.pathname.endsWith('/Delete')) installed.length = 0;
        else plugin.Version = url.searchParams.get('version')!;
      } else if (receipt === 'duplicate') installed.push({ ...plugin, Id: guid.replaceAll('-', '').toUpperCase() });
      else if (receipt === 'wrong') plugin.Version = '3.0.0.0';
      return new Response(null, { status: 204 });
    }
    if (path === 'Users/operator') return Response.json({ Id: 'operator', ServerId: 'server', Policy: { IsAdministrator: admin } });
    if (path === 'Plugins') {
      if (writes.length && receipt === 'unreadable') throw new Error('Connection closed');
      return Response.json(installed);
    }
    if (path === 'Packages?TargetSystems=Server&IsAdult=false&PackageType=UserInstalled') {
      return Response.json([pkg, { ...pkg, targetSystem: 'Client' }, { ...pkg, isAdult: true }, { ...pkg, packageType: 'System' }]);
    }
    if (path === 'Packages/Reader%20%26%20Lists?AssemblyGuid=' + guid) return Response.json(pkg);
    throw Error('Unexpected request ' + path);
  };
  const session = embyAdmin(request, 'operator', 'server', 'en-US', root);
  return { session, writes, pkg, plugin, installed, revoke() { admin = false; } };
}

test('Emby release channels select a reviewed server build without exposing an archive or its credentials', async () => {
  const { session, writes, pkg } = fixture();
  const menu = await session.loadAdminState('plugins');
  assert.deepEqual(menu.pages?.map(item => item.value), ['installed', 'packages']);
  await assert.rejects(session.loadAdminState('repositories'), /forbidden/);
  await assert.rejects(session.loadAdminState('plugin:' + guid), /forbidden/);
  const catalog = await session.loadAdminState('packages');
  assert.deepEqual(catalog.pages?.map(item => item.value), [page]);
  const view = await session.loadAdminState(page);
  assert.ok(validateUiSchema(view.schema).valid);
  assert.deepEqual(Object.keys(view.baselineSnapshot), ['revision']);
  assert.doesNotMatch(JSON.stringify(view), /private|password|hidden|<b>/);
  assert.match(String(view.values.installed), /2\.0\.0\.0/);
  assert.match(String(view.values['release:0']), /Premium plugin/);
  assert.match(String(view.values['release:1']), /New lists/);
  const beta = view.schema.sections.flatMap(section => section.fields).find(field => field.id === 'install:1');
  assert.ok(beta);
  assert.match(beta.confirmMessage ?? '', /Reader & Lists 2\.1\.4\.0 · Beta/);
  assert.match(beta.confirmMessage ?? '', /https:\/\/archives\.example\/plugin\.zip…/);
  pkg.versions.reverse();
  const submit = () => session.performAdminAction(beta.id, {}, view.baselineSnapshot);
  assert.equal((await submit()).outcome, 'completed');
  assert.deepEqual(writes, ['Packages/Installed/Reader%20%26%20Lists?updateClass=Beta&AssemblyGuid=' + guid + '&version=2.1.4.0']);
  await assert.rejects(submit(), /forbidden|configuration-changed/);
  assert.equal(writes.length, 1);
});

test('Emby revalidates the offered build, channel, owner and existing version before installation', async () => {
  for (const change of ['channel', 'digest', 'address', 'owner', 'premium', 'version', 'removed', 'duplicate', 'role']) {
    const { session, pkg, plugin, installed, writes, revoke } = fixture();
    const view = await session.loadAdminState(page);
    const release = pkg.versions[0]!;
    if (change === 'channel') release.classification = 'Dev';
    if (change === 'digest') release.checksum += '-replaced';
    if (change === 'address') release.sourceUrl += '-changed';
    if (change === 'owner') pkg.owner = 'Other';
    if (change === 'premium') pkg.isPremium = false;
    if (change === 'version') plugin.Version = '3.0.0.0';
    if (change === 'removed') installed.length = 0;
    if (change === 'duplicate') pkg.versions.push({ ...release });
    if (change === 'role') revoke();
    await assert.rejects(session.performAdminAction('install:0', {}, view.baselineSnapshot),
      change === 'role' ? /forbidden/ : /configuration-changed/, change);
    assert.deepEqual(writes, [], change);
  }
});

test('Emby removes only a uniquely installed plugin whose current permissions match the confirmation', async () => {
  const { session, writes, plugin, installed } = fixture();
  const original = await session.loadAdminState('installed');
  assert.ok(validateUiSchema(original.schema).valid);
  const controls = original.schema.sections.flatMap(section => section.fields.filter(field => field.kind === 'danger-action'));
  assert.deepEqual(controls.map(control => control.id), ['plugin:Uninstall:0']);
  await assert.rejects(session.performAdminAction('plugin:Disable:0', {}, original.baselineSnapshot), /forbidden/);
  plugin.CanUninstall = false;
  await assert.rejects(session.performAdminAction('plugin:Uninstall:0', {}, original.baselineSnapshot), /configuration-changed/);
  const protectedView = await session.loadAdminState('installed');
  assert.equal(protectedView.schema.sections.some(section => section.fields.some(field => field.kind === 'danger-action')), false);
  plugin.CanUninstall = true;
  installed.push({ ...plugin, Id: guid.replaceAll('-', '').toUpperCase(), Version: '1.0.0.0' });
  await assert.rejects(session.loadAdminState('installed'), /response/);
  assert.deepEqual(writes, []);
  installed.pop();
  const reviewed = await session.loadAdminState('installed');
  assert.equal((await session.performAdminAction('plugin:Uninstall:0', {}, reviewed.baselineSnapshot)).outcome, 'completed');
  assert.deepEqual(writes, ['Plugins/' + guid + '/Delete']);
});

test('Emby requires a visible package change, consumes the review and never repeats an uncertain write', async () => {
  for (const receipt of ['pending', 'unreadable', 'duplicate', 'wrong', 'same-version'] as const) {
    for (const remove of [false, true]) {
      if (remove && receipt === 'same-version') continue;
      const { session, writes, plugin } = fixture(receipt === 'same-version' ? 'saved' : receipt);
      if (receipt === 'same-version') plugin.Version = '2.1.4.0';
      const state = await session.loadAdminState(remove ? 'installed' : page);
      const submit = () => session.performAdminAction(remove ? 'plugin:Uninstall:0' : 'install:1', {}, state.baselineSnapshot);
      const outcome = await submit();
      assert.equal(outcome.outcome, 'blocked', receipt);
      assert.equal(outcome.refresh, true, receipt);
      assert.match(outcome.message, /could not be verified/);
      assert.doesNotMatch(outcome.message, /private|password|hidden|Connection closed/);
      await assert.rejects(submit(), /forbidden|configuration-changed/);
      assert.equal(writes.length, 1, receipt);
    }
  }
});
