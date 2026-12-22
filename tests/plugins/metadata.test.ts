import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor, metadataLockIds } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32), page = 'metadata:' + id;
const info = { Cultures: [{ Name: 'English', TwoLetterISOLanguageName: 'en' }],
  Countries: [{ DisplayName: 'United Kingdom', TwoLetterISORegionName: 'GB' }],
  ExternalIdInfos: [{ Key: 'Tmdb', Name: 'TMDB' }, { Key: 'Imdb', Name: 'IMDb' }],
  ParentalRatingOptions: [{ Name: 'G' }, { Name: 'R' }] };

function source(ids?: Readonly<Record<string, number>>) {
  const values: Record<string, unknown> = {
    Id: id, Type: 'Series', Name: 'Cliffs', Status: 'Continuing', DisplayOrder: 'absolute',
    LockData: true, LockedFields: ['Tags'], AirDays: ['Monday'], AirTime: '20:00', Tags: ['Rivers'],
    OriginalLanguage: 'en', PreferredMetadataLanguage: 'fr', CustomRating: 'old provider',
    ProviderIds: { IMDB: 'tt4154796', Tmdb: '18', Independent: 'remote-id' }, DateCreated: '2000-12-01T22:03:04.1234567Z',
    People: [{ Name: 'Guide', Type: 'Actor', Role: 'Host', SortOrder: 11 }], Path: 'private-original',
    MediaSources: [{ Path: 'secret-source', RunTimeTicks: 1 }],
  };
  let elevated = true, tag = '"one"', malformed = false;
  const posts: string[] = [];
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'Users/' + user) return Response.json({ Id: user, Policy: { IsAdministrator: elevated } });
    if (path === 'Users/' + user + '/Items/' + id) {
      return new Response(JSON.stringify(values).slice(0, -1) + ',"RunTimeTicks":9007199254740993}');
    }
    const match = new Headers(init?.headers).get('if-match');
    if (path === 'Items/' + id + '/MetadataEditor') {
      if (match && match !== tag) throw Object.assign(new Error('request'), { status: 412 });
      return Response.json(info, { headers: malformed ? {} : { ETag: tag } });
    }
    assert.equal(path, 'Items/' + id);
    assert.equal(init?.method, 'POST');
    assert.equal(match, tag);
    posts.push(String(init.body));
    Object.assign(values, JSON.parse(posts.at(-1)!));
    return new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid', {
    currentUser: user, metadataFormat: 'item', reviewConfiguration: configurationEditor(request), metadataLockIds: ids,
  });
  return { ...editor, posts, values, revoke() { elevated = false; }, change() { tag = '"two"'; }, hideTag() { malformed = true; } };
}

test('metadata snapshots stay inside the source and merge untouched fields without replacing casts or clocks', async () => {
  const editor = source();
  const original = await editor.loadAdminState(page);
  assert.ok(validateUiSchema(original.schema).valid);
  assert.deepEqual(Object.keys(original.baselineSnapshot).sort(), ['page', 'revision']);
  assert.doesNotMatch(JSON.stringify(original), /private-original|secret-source|9007199254740993|RunTimeTicks|MediaSources/);
  assert.equal(original.values['provider:imdb'], 'tt4154796');
  assert.equal(original.values.language, 'fr');
  editor.change();
  editor.values.Overview = 'Written from another connection';
  editor.values.ProviderIds = { IMDB: 'tt4154796', Tmdb: '18', Independent: 'newer' };
  const next = await editor.saveAdminState({ title: 'Rivers', 'provider:tmdb': '25', added: '2024-02-29',
    weekdays: ['Tuesday'], airTime: '', originalLanguage: '' }, original.baselineSnapshot);
  assert.equal(next.values.title, 'Rivers');
  assert.equal(editor.posts.length, 1);
  assert.match(editor.posts[0]!, /"RunTimeTicks":9007199254740993[,}]/);
  const post = JSON.parse(editor.posts[0]!);
  for (const key of ['Path', 'MediaSources', 'People', 'Tags', 'Studios', 'LockedFields']) assert.ok(!(key in post), key);
  assert.equal(post.Overview, 'Written from another connection');
  assert.equal(post.DisplayOrder, 'absolute');
  assert.equal(post.DateCreated, '2024-02-29T22:03:04.1234567Z');
  assert.equal(post.CustomRating, 'old provider');
  assert.equal(post.PreferredMetadataLanguage, 'fr');
  assert.deepEqual(post.AirDays, ['Tuesday']);
  assert.equal(post.AirTime, null);
  assert.equal(post.OriginalLanguage, null);
  assert.deepEqual(post.ProviderIds, { IMDB: 'tt4154796', Tmdb: '25', Independent: 'newer' });
  assert.equal(post.LockData, true);
  await assert.rejects(editor.saveAdminState({ title: 'Stale' }, original.baselineSnapshot), /configuration-changed/);
  await editor.saveAdminState({ runtime: '01:02:03.1234567' }, next.baselineSnapshot);
  assert.match(editor.posts[1]!, /"RunTimeTicks":37231234567[,}]/);
});

test('known locks are editable while unknown enum values survive a change and take part in conflict checks', async () => {
  const editor = source();
  editor.values.LockedFields = [4, 'Overview', 41];
  const { values, baselineSnapshot } = await editor.loadAdminState(page);
  assert.deepEqual(values.fieldLocks, ['Tags', 'Overview']);
  const next = await editor.saveAdminState({ fieldLocks: ['Name', 'Tags'] }, baselineSnapshot);
  assert.deepEqual(JSON.parse(editor.posts[0]!).LockedFields, ['Name', 'Tags', 41]);
  editor.values.LockedFields = ['Name', 'Tags', 42];
  await assert.rejects(editor.saveAdminState({ fieldLocks: [] }, next.baselineSnapshot), /configuration-changed/);
  editor.values.ProviderIds = {};
  await assert.rejects(editor.saveAdminState({ 'provider:independent': 'edited' }, next.baselineSnapshot), /configuration-changed/);
  assert.equal(editor.posts.length, 1);
});

test('only the source declaring extra field locks can display, set and clear them', async () => {
  for (const ids of [metadataLockIds, undefined]) {
    const editor = source(ids);
    editor.values.LockedFields = [0x454d0002, 4, -11];
    const first = await editor.loadAdminState(page);
    assert.deepEqual(first.values.fieldLocks, ids ? ['SortName', 'Tags'] : ['Tags']);
    const change = { fieldLocks: ['ProductionYear', 'Tags'] };
    if (ids) {
      const next = await editor.saveAdminState(change, first.baselineSnapshot);
      assert.deepEqual(next.values.fieldLocks, change.fieldLocks);
      assert.deepEqual(JSON.parse(editor.posts[0]!).LockedFields, [0x454d0007, 'Tags', -11]);
      await editor.saveAdminState({ fieldLocks: [] }, next.baselineSnapshot);
      assert.deepEqual(JSON.parse(editor.posts[1]!).LockedFields, [-11]);
    } else {
      await assert.rejects(editor.saveAdminState(change, first.baselineSnapshot), /invalid-setting/);
      assert.equal(editor.posts.length, 0);
      await editor.saveAdminState({ fieldLocks: [] }, first.baselineSnapshot);
      assert.deepEqual(JSON.parse(editor.posts[0]!).LockedFields, [0x454d0002, -11]);
    }
  }
});

test('metadata rejects changed fields, malformed values, missing validators and revoked elevation before POST', async () => {
  const editor = source();
  const { baselineSnapshot } = await editor.loadAdminState(page);
  editor.change();
  editor.values.Name = 'Updated elsewhere';
  await assert.rejects(editor.saveAdminState({ title: 'Outdated' }, baselineSnapshot), /configuration-changed/);
  await assert.rejects(editor.saveAdminState({ 'provider:missing': 'x' }, baselineSnapshot), /forbidden/);
  for (const values of [{ added: '2023-02-29' }, { 'provider:imdb': 'not-valid' }, { runtime: '00:60:00' },
    { runtime: '256204778:48:05.4775808' }, { tags: [{ name: 'X' }, { name: 'x' }] },
    { people: [{ name: 'Chris', role: 'Hero', job: 'New position' }] }]) {
    await assert.rejects(editor.saveAdminState(values, baselineSnapshot), /invalid-setting/);
  }
  editor.hideTag();
  await assert.rejects(editor.saveAdminState({ overview: 'Missing tag' }, baselineSnapshot), /response/);
  editor.revoke();
  await assert.rejects(editor.saveAdminState({ overview: 'Lost access' }, baselineSnapshot), /forbidden/);
  await assert.rejects(editor.loadAdminState(page), /forbidden/);
  assert.deepEqual(editor.posts, []);
});
