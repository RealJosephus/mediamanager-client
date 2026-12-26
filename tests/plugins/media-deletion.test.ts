import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema, type SourceAdminState } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, itemOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { itemEditor } from '../../packages/plugins/metadata-page.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32), folder = '3'.repeat(32);
const target = 'Items/' + id, detail = 'Users/' + user + '/' + target;
const page = 'metadata:delete:' + id, manage = 'metadata:manage:' + id;

function fixture(kind: 'item' | 'linked' | 'manager', admin = false) {
  const policy = { IsDisabled: false, IsAdministrator: admin, EnableContentDeletion: false,
    EnableContentDeletionFromFolders: [folder], EnableSubtitleManagement: true };
  const row = { Id: id, Type: 'Episode', Name: 'Wave', SeriesName: 'Tides', ParentIndexNumber: 1, IndexNumber: 2,
    Path: '/shows/tides/02.mkv', CanDelete: true, RecursiveItemCount: 17, MediaSources: [{ Id: id, Size: 345 }] };
  const state = { tag: '"first"', paths: [row.Path], deleted: false, uncertain: false, account: user };
  const calls: string[] = [], writes: [string, string | null][] = [];
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    const method = init?.method ?? 'GET';
    calls.push(method + ' ' + path);
    if (method === 'GET') {
      if (path === (kind === 'manager' && !admin ? 'Users/Me' : 'Users/' + user)) return Response.json({ Id: state.account, Policy: policy });
      if (path === detail) {
        if (state.deleted) throw Object.assign(new Error('request'), { status: 404 });
        return Response.json(row);
      }
      if (kind !== 'item' && path === target + '/DeleteInfo') return Response.json({ Paths: state.paths }, { headers: { ETag: state.tag } });
      throw new Error('Unexpected read ' + path);
    }
    writes.push([method + ' ' + path, new Headers(init?.headers).get('if-match')]);
    if (state.uncertain) throw new Error('request');
    state.deleted = true;
    return new Response(null, { status: 204 });
  };
  const review = kind === 'manager' ? configurationEditor(request) : undefined;
  const source = itemOperations(request, 'https://library.invalid', user, kind === 'manager',
    { linked: kind === 'linked', reviewDeletion: review });
  const root = adminOperations(request, 'https://library.invalid', {
    currentUser: user, metadataFormat: kind === 'linked' ? 'linked' : 'item', reviewConfiguration: review,
  });
  const load = (name = page, locale = 'en-US') => admin ? root.loadAdminState(name, undefined, locale) : source.loadItemAdminState(name, 'form', locale);
  const submit = (view: SourceAdminState, values = {}) =>
    (admin ? root : source).performAdminAction('deleteMedia', values, view.baselineSnapshot);
  return { policy, row, state, calls, writes, load, submit };
}

for (const kind of ['item', 'linked', 'manager'] as const) {
  test(kind + ' item editor separates media deletion, sidecars and global administration', async () => {
    const { policy, row, calls, writes, load, submit } = fixture(kind);
    assert.equal(itemEditor(row, policy, kind === 'linked', 'zh-CN').metadataPage, manage);
    assert.equal(itemEditor(row, policy, kind === 'linked', 'zh-CN').metadataPageLabel, '管理条目');
    const entry = await load(manage);
    assert.ok(validateUiSchema(entry.schema).valid);
    assert.deepEqual(entry.pages?.map(link => link.value), kind === 'linked' ? [page] : ['metadata:subtitles:' + id, page]);
    assert.ok(!calls.some(path => path.includes('DeleteInfo')));
    await assert.rejects(submit(entry), /forbidden/);
    for (const invalid of ['users', 'metadata:' + id, 'metadata:images:' + id, page + '/other']) {
      await assert.rejects(load(invalid), /forbidden/);
    }
    const view = await load();
    assert.ok(validateUiSchema(view.schema).valid);
    const fields = view.schema.sections[0]!.fields;
    assert.equal(fields.find(field => field.id === 'mediaPath0')?.description, row.Path);
    assert.match(fields.find(field => field.id === 'deleteMedia')!.confirmMessage!, /Tides · 1×2 · Wave/);
    assert.ok(!JSON.stringify(view.baselineSnapshot).includes(row.Path));
    await assert.rejects(submit(view, { id: folder }), /forbidden/);
    assert.deepEqual(writes, []);
    const result = await submit(view);
    assert.equal(result.itemRemoved, true);
    assert.equal(result.refresh, false);
    await assert.rejects(submit(view), /configuration-changed/);
    assert.deepEqual(writes, [[kind === 'linked' ? 'POST ' + target + '/Delete' : 'DELETE ' + target, kind === 'manager' ? '"first"' : null]]);
    assert.equal(calls.at(-1), 'GET ' + detail);
    assert.equal(calls.filter(path => path.includes('DeleteInfo')).length, kind === 'item' ? 0 : 2);
  });
}

test('a series confirmation includes the episode count and is bound to the reviewed scope', async () => {
  const { row, load, submit, writes } = fixture('manager', true);
  row.Type = 'Series';
  const first = await load();
  const fields = first.schema.sections[0]!.fields;
  assert.equal(fields.find(field => field.id === 'mediaCount')?.description, '17');
  assert.equal(fields.at(-1)?.label, 'Delete entire series');
  assert.match(fields.at(-1)!.confirmMessage!, /all its contents/);
  row.RecursiveItemCount++;
  await assert.rejects(submit(first), /configuration-changed/);
  const next = await load();
  row.MediaSources[0]!.Size++;
  await assert.rejects(submit(next), /configuration-changed/);
  assert.deepEqual(writes, []);
});

test('private revisions reject stale confirmations, account and path substitutions, and lost grants', async () => {
  for (const change of ['policy', 'user', 'type', 'path', 'version', 'tag', 'paths', 'permission', 'another view']) {
    const { load, submit, row, policy, state, writes } = fixture('manager');
    const view = await load();
    if (change === 'policy') policy.EnableContentDeletionFromFolders = [];
    if (change === 'user') state.account = folder;
    if (change === 'type') row.Type = 'BoxSet';
    if (change === 'path') row.Path += '.old';
    if (change === 'version') row.MediaSources[0]!.Id = folder;
    if (change === 'tag') state.tag = '"second"';
    if (change === 'paths') state.paths.push('/sibling.mkv');
    if (change === 'permission') row.CanDelete = false;
    if (change === 'another view') await load();
    await assert.rejects(submit(view), /configuration-changed|forbidden/, change);
    assert.deepEqual(writes, [], change);
  }
});

test('a malformed preview or ambiguous transport outcome cannot trigger an extra delete', async () => {
  const { load, submit, state, writes } = fixture('manager');
  state.paths = ['https://secret.invalid/video?token=hidden'];
  await assert.rejects(load(), /response/);
  state.paths = ['/isolated/item.mkv'];
  state.tag = 'W/"weak"';
  await assert.rejects(load(), /response/);
  state.tag = '"current"';
  state.uncertain = true;
  const view = await load();
  await assert.rejects(submit(view), /request/);
  await assert.rejects(submit(view), /configuration-changed/);
  assert.equal(writes.length, 1);
});
