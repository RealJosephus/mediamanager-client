import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), one = '2'.repeat(32), two = '3'.repeat(32);
const page = 'user-copy:' + user;

test('account copy is unavailable without an explicit source capability', async () => {
  const editor = adminOperations(async () => { throw new Error('unexpected request'); }, 'https://library.invalid', { currentUser: user });
  await assert.rejects(editor.loadAdminState(page), /forbidden/);
});

for (const manager of [true, false]) {
  test((manager ? 'MediaManager' : 'Emby') + ' reviews the actual accounts and prevents replay after an uncertain copy', async () => {
    const rows = [user, one, two].map((Id, index) => ({ Id, Name: 'Listener ' + index, Configuration: { CustomPrefs: 'private' },
      Policy: { IsAdministrator: Id === user, IsDisabled: false, RemoteClientBitrateLimit: 7000 } }));
    const options = ['userdata', 'userpolicy', 'userconfiguration', 'unknown'];
    let lost = false;
    const writes: unknown[] = [];
    const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
      if (path === 'Users') return Response.json(rows);
      if (path === 'Users/CopyDataOptions') return Response.json({ DataOptions: options.map(Id => ({ Id, Name: Id })) });
      const row = rows.find(candidate => path === 'Users/' + candidate.Id);
      if (row) return Response.json(row, { headers: { ETag: '"review-' + row.Id + '"' } });
      assert.equal(path, 'Users/' + user + '/CopyData');
      assert.equal(init?.method, 'POST');
      const tags = [user, two, one].map(id => '"review-' + id + '"').join(', ');
      assert.equal(new Headers(init?.headers).get('if-match'), manager ? tags : null);
      writes.push(JSON.parse(String(init?.body)));
      if (lost) throw new Error('request');
      return new Response(null, { status: 204 });
    };
    const editor = adminOperations(request, 'https://library.invalid', {
      currentUser: user, copyAccounts: true, reviewConfiguration: manager ? configurationEditor(request) : undefined,
    });
    async function open(locale = 'en-US') {
      const state = await editor.loadAdminState(page, 'form', locale);
      assert.ok(validateUiSchema(state.schema).valid);
      assert.doesNotMatch(JSON.stringify(state), /private|review-|unknown|RemoteClientBitrateLimit/);
      return { values: state.values, fields: state.schema.sections[0]!.fields,
        act: (name: string, values = state.values) => editor.performAdminAction(name, values, state.baselineSnapshot) };
    }
    const selection = { copyTargets: [two, one], copyOptions: ['userpolicy', 'userdata'] };
    const start = await open('zh-CN');
    assert.equal(start.fields[0]?.label, '目标账号');
    await assert.rejects(start.act('copyData', {}), /forbidden/);
    for (const copyTargets of [[], [user], [one, one], ['4'.repeat(32)]]) {
      await assert.rejects(start.act('reviewCopy', { ...selection, copyTargets }), /invalid-setting/);
    }
    await assert.rejects(start.act('reviewCopy', { ...selection, copyOptions: ['unknown'] }), /invalid-setting/);
    await start.act('reviewCopy', selection);
    const review = await open();
    assert.match(review.fields.find(field => field.id === 'copyPrivileges')!.label, /grants administrator access/);
    assert.match(review.fields.find(field => field.id === 'copyData')!.confirmMessage!, /Listener 2.*Listener 1/);
    await review.act('editCopy');
    const edit = await open();
    assert.deepEqual(edit.values, selection);
    await edit.act('reviewCopy');
    const confirm = await open();
    rows[2]!.Policy.RemoteClientBitrateLimit = 1;
    await assert.rejects(confirm.act('copyData'), /configuration-changed/);
    rows[2]!.Policy.RemoteClientBitrateLimit = 7000;
    rows[0]!.Policy.IsAdministrator = false;
    await assert.rejects(confirm.act('copyData'), /forbidden/);
    rows[0]!.Policy.IsAdministrator = true;
    options.splice(1, 1);
    await assert.rejects(confirm.act('copyData'), /configuration-changed/);
    options.push('userpolicy');
    assert.equal(writes.length, 0);
    lost = true;
    await assert.rejects(confirm.act('copyData'), /request/);
    await assert.rejects(confirm.act('copyData'), /configuration-changed/);
    assert.deepEqual(writes, [{ ToUserIds: [two, one], CopyOptions: ['userpolicy', 'userdata'] }]);
    lost = false;
    await (await open()).act('reviewCopy', { ...selection, copyOptions: ['userconfiguration'] });
    const settings = await open();
    assert.ok(settings.fields.every(field => field.id !== 'copyPrivileges'));
    await settings.act('copyData');
    assert.equal(writes.length, 2);
    assert.deepEqual(writes[1], { ToUserIds: [two, one], CopyOptions: ['userconfiguration'] });
  });
}
