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

function source(ids?: Readonly<Record<string, number>>, version?: string, linked = false) {
  const identifiers: Array<{ Key: string; Name: string; Type?: string | number }> = info.ExternalIdInfos.map(row => ({ ...row }));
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
  const content: { ContentType?: string; ContentTypeOptions?: { Name: string; Value: string }[] } = {};
  const classifications: string[] = [];
  const refreshes: Array<Record<string, string>> = [];
  const afterRead: Array<() => void> = [];
  let loseReply = false, runtime = '9007199254740993';
  const afterWrite: Array<() => void> = [];
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'System/Info/Public') return Response.json({ Version: version });
    if (path === 'Users/' + user) return Response.json({ Id: user, Policy: { IsAdministrator: elevated } });
    if (path === 'Users/' + user + '/Items/' + id) {
      const response = new Response(JSON.stringify(values).slice(0, -1) + ',"RunTimeTicks":' + runtime + '}');
      afterRead.shift()?.();
      return response;
    }
    const match = new Headers(init?.headers).get('if-match');
    if (path === 'Items/' + id + '/MetadataEditor') {
      if (match && match !== tag) throw Object.assign(new Error('request'), { status: 412 });
      return Response.json({ ...info, ExternalIdInfos: identifiers, ...content }, { headers: malformed ? {} : { ETag: tag } });
    }
    if (path.startsWith('Items/' + id + '/ContentType?')) {
      assert.equal(init?.method, 'POST');
      assert.equal(match, version ? null : tag);
      assert.equal(init?.body, undefined);
      const params = new URLSearchParams(path.split('?')[1]);
      assert.deepEqual([...params.keys()], ['ContentType']);
      content.ContentType = params.get('ContentType')!;
      classifications.push(content.ContentType);
      tag = '"folder-' + classifications.length + '"';
      return new Response(null, { status: 204 });
    }
    if (path.startsWith('Items/' + id + '/Refresh?')) {
      assert.equal(init?.method, 'POST');
      assert.equal(match, version ? null : tag);
      assert.equal(init?.body, undefined);
      refreshes.push(Object.fromEntries(new URLSearchParams(path.split('?')[1])));
      if (loseReply) throw new Error('request');
      return new Response(null, { status: 204 });
    }
    assert.equal(path, 'Items/' + id);
    assert.equal(init?.method, 'POST');
    assert.equal(match, version ? null : tag);
    posts.push(String(init.body));
    const payload = JSON.parse(posts.at(-1)!);
    if (Object.hasOwn(payload, 'RunTimeTicks')) {
      runtime = /"RunTimeTicks":(\d+|null)/.exec(posts.at(-1)!)![1]!;
      delete payload.RunTimeTicks;
    }
    Object.assign(values, payload);
    afterWrite.shift()?.();
    return new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid', {
    currentUser: user, metadataFormat: linked ? 'linked' : 'item', metadataLockIds: ids,
    reviewConfiguration: version ? undefined : configurationEditor(request),
  });
  return { ...editor, afterRead, afterWrite, identifiers, posts, values, refreshes, content, classifications, lose() { loseReply = true; },
    revoke() { elevated = false; }, change(next = 'two') { tag = '"' + next + '"'; }, hideTag() { malformed = true; } };
}

const types = [{ Name: 'Inherit', Value: '' }, { Name: 'Movies', Value: 'movies' }, { Name: 'Shows', Value: 'tvshows' }];

test('external identifiers distinguish media roles and retain exact keys across a localized edit', async () => {
  const editor = source();
  const track = { Key: 'MusicBrainzTrack', Name: 'MusicBrainz', Type: 'Track' };
  editor.identifiers.push(track, { Key: 'musicbrainztrack', Name: 'Duplicate' },
    { Key: 'MusicBrainzRecording', Name: 'MusicBrainz', Type: 14 },
    { Key: 'MusicBrainzArtist', Name: 'MusicBrainz', Type: 'OtherArtist' },
    { Key: 'LegacyOne', Name: 'Catalog', Type: 'Print' }, { Key: 'LegacyTwo', Name: 'Catalog', Type: 'Print' });
  editor.values.Type = 'Audio';
  const original = { MUSICBRAINZTRACK: 'a'.repeat(32), Independent: 'remote-id' };
  editor.values.ProviderIds = original;
  const state = await editor.loadAdminState(page, 'form', 'zh-CN');
  assert.ok(validateUiSchema(state.schema).valid);
  const fields = state.schema.sections.find(group => group.id === 'providers')!.fields;
  const label = (name: string) => fields.find(field => field.id === 'provider:' + name)?.label;
  assert.equal(label('musicbrainztrack'), 'MusicBrainz · 音轨');
  assert.equal(label('musicbrainzrecording'), 'MusicBrainz · 录音');
  assert.equal(label('musicbrainzartist'), 'MusicBrainz · 其他艺人');
  assert.equal(label('independent'), 'Independent');
  assert.equal(label('legacyone'), 'Catalog · Print · LegacyOne');
  assert.equal(label('legacytwo'), 'Catalog · Print · LegacyTwo');
  const edits = { 'provider:musicbrainztrack': 'b'.repeat(32), 'provider:musicbrainzrecording': 'c'.repeat(32) };
  track.Type = 'Album';
  await assert.rejects(editor.saveAdminState(edits, state.baselineSnapshot), /configuration-changed/);
  assert.equal(editor.posts.length, 0);
  track.Type = 'Track';
  await editor.saveAdminState(edits, state.baselineSnapshot);
  assert.deepEqual(editor.values.ProviderIds, { ...original, MUSICBRAINZTRACK: 'b'.repeat(32), MusicBrainzRecording: 'c'.repeat(32) });
});

test('a folder classification is a separate, reviewed change and can return to inheritance', async () => {
  for (const version of [undefined, '10.9.11', '10.11.11', '12.4']) {
    const editor = source(undefined, version);
    Object.assign(editor.values, { Type: 'Folder', IsFolder: true });
    editor.content.ContentTypeOptions = types;
    const state = await editor.loadAdminState(page, 'form', 'es-ES');
    assert.ok(validateUiSchema(state.schema).valid);
    const section = state.schema.sections.find(group => group.id === 'classification');
    assert.equal(section?.title, 'Tipo de contenido de la carpeta');
    assert.equal(section?.fields[0]?.options?.[0]?.label, 'Heredar de la carpeta superior');
    assert.equal(state.values.folderType, '');
    assert.doesNotMatch(JSON.stringify(state), /private-original|secret-source/);
    assert.ok(!state.editableFields!.includes('folderType'));
    await assert.rejects(editor.saveAdminState({ folderType: 'movies' }, state.baselineSnapshot), /forbidden/);
    const submit = (values: Record<string, unknown>) => editor.performAdminAction('setFolderType', values, state.baselineSnapshot);
    for (const draft of [{}, { folderType: 'photos' }, { folderType: '' }, { folderType: 'movies', title: 'Ignored' }]) {
      await assert.rejects(submit(draft), /invalid-setting/);
    }
    assert.equal((await submit({ folderType: 'tvshows' })).outcome, 'completed');
    await assert.rejects(submit({ folderType: 'movies' }), /configuration-changed/);
    const next = await editor.loadAdminState(page);
    assert.equal(next.values.folderType, 'tvshows');
    await editor.performAdminAction('setFolderType', { folderType: '' }, next.baselineSnapshot);
    assert.deepEqual(editor.classifications, ['tvshows', '']);
    assert.deepEqual(editor.posts, []);
    assert.deepEqual(editor.refreshes, []);
  }
});

test('folder changes recheck the directory, permission, current override and supported choices', async () => {
  const editor = source();
  editor.content.ContentTypeOptions = types;
  const state = await editor.loadAdminState(page);
  const submit = () => editor.performAdminAction('setFolderType', { folderType: 'movies' }, state.baselineSnapshot);
  editor.values.Path = 'renamed';
  await assert.rejects(submit(), /configuration-changed/);
  editor.values.Path = 'private-original';
  editor.content.ContentType = 'tvshows';
  await assert.rejects(submit(), /configuration-changed/);
  delete editor.content.ContentType;
  editor.content.ContentTypeOptions = types.slice(0, 1);
  await assert.rejects(submit(), /configuration-changed/);
  editor.content.ContentTypeOptions = types;
  editor.change();
  await assert.rejects(submit(), /configuration-changed/);
  editor.revoke();
  await assert.rejects(submit(), /forbidden/);
  assert.deepEqual(editor.classifications, []);
  for (const variant of ['unavailable', 'virtual', 'emby', 'missing-path']) {
    const limited = variant === 'emby' ? source(undefined, '4.9.1.1', true) : source();
    if (variant !== 'unavailable') limited.content.ContentTypeOptions = types;
    if (variant === 'virtual') limited.values.IsVirtualItem = true;
    if (variant === 'missing-path') delete limited.values.Path;
    const form = await limited.loadAdminState(page);
    assert.ok(!Object.hasOwn(form.values, 'folderType'));
    await assert.rejects(limited.performAdminAction('setFolderType', { folderType: 'movies' }, form.baselineSnapshot), /forbidden/);
    assert.deepEqual(limited.classifications, []);
  }
});

test('recursive upstream refreshes cannot replace the original images in a photo library', async () => {
  for (const linked of [true, false]) for (const type of ['Photo', 'PhotoAlbum', 'Folder']) {
    const editor = source(undefined, linked ? '4.9.1.0' : '10.11.11', linked);
    editor.values.Type = type;
    const state = await editor.loadAdminState(page);
    const keys = state.schema.sections.flatMap(section => section.fields).map(field => field.id);
    assert.ok(!keys.includes('refreshImages'));
    const queue = (values: Record<string, unknown>) => editor.performAdminAction('queueRefresh', values, state.baselineSnapshot);
    await assert.rejects(queue({ refreshMode: 'all', refreshImages: true }), /forbidden/);
    await queue({ refreshMode: 'all' });
    assert.equal(editor.refreshes[0]?.ReplaceAllImages, 'false');
  }
});

test('localized metadata controls preserve provider keys, server labels and credit values', async () => {
  const editor = source(metadataLockIds);
  const state = await editor.loadAdminState(page, 'form', 'zh-CN');
  const fields = state.schema.sections.flatMap(section => section.fields);
  assert.notEqual(state.schema.sections[0]?.title, 'Title and description');
  assert.equal(state.pages?.[0]?.value, 'metadata:images:' + id);
  assert.notEqual(state.pages?.[0]?.label, 'Edit images');
  const title = fields.find(field => field.id === 'title');
  assert.ok(title && title.label !== 'Title');
  const job = fields.find(field => field.id === 'people')?.columns?.find(column => column.id === 'job');
  const guest = job?.options?.find(option => option.value === 'GuestStar');
  assert.ok(guest && guest.label !== 'Guest star' && guest.label !== guest.value);
  const credit = { name: 'Actor', job: guest.value, role: 'Title' };
  const saved = await editor.saveAdminState({ people: [credit] }, state.baselineSnapshot);
  assert.deepEqual(saved.values.people, [credit]);
  assert.equal(fields.find(field => field.id === 'provider:imdb')?.label, 'IMDb');
  assert.equal(fields.find(field => field.id === 'country')?.options?.find(option => option.value === 'GB')?.label, 'United Kingdom (GB)');
});

test('scalar saves carry fresh mandatory lists on Jellyfin 10 and omit untouched optional lists on later servers', async () => {
  for (const version of ['10.9.11', '10.10.7', '10.11.11', '12.0', '12.4', undefined]) {
    const editor = source(undefined, version);
    const before = await editor.loadAdminState(page);
    const mode = before.schema.sections.flatMap(section => section.fields).find(field => field.id === 'refreshMode');
    assert.match(mode?.description ?? '', /locked/);
    editor.values.Tags = ['Upstream edit'];
    editor.values.ProviderIds = { Unlisted: 'newer' };
    editor.values.Genres = ['Nature'];
    await editor.saveAdminState({ locked: false }, before.baselineSnapshot);
    assert.ok(editor.posts[0]);
    const post = JSON.parse(editor.posts[0]);
    assert.equal(post.LockData, false);
    assert.ok(!('People' in post));
    assert.deepEqual([post.Tags, post.Genres, post.ProviderIds], version?.startsWith('10.')
      ? [['Upstream edit'], ['Nature'], { Unlisted: 'newer' }] : [undefined, undefined, undefined]);
    if (version?.startsWith('10.')) {
      for (const key of ['Tags', 'Genres', 'ProviderIds']) delete editor.values[key];
      const state = await editor.loadAdminState(page);
      await editor.saveAdminState({ locked: true }, state.baselineSnapshot);
      assert.ok(editor.posts[1]);
      const saved = JSON.parse(editor.posts[1]);
      assert.deepEqual([saved.Tags, saved.Genres, saved.ProviderIds], [[], [], {}]);
    }
  }
});

test('refresh options follow the server protocol, release and item type and never become metadata edits', async () => {
  for (const [version, linked, previews] of [
    ['10.9.11', false, false], ['10.10.1', false, false], ['10.10.2', false, true],
    ['4.9.1.0', true, false], ['4.9.1.1', true, true], [undefined, false, true],
  ] as const) {
    const editor = source(undefined, version, linked);
    const state = await editor.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.equal(state.values.refreshMode, linked ? 'missing' : 'scan');
    assert.equal('refreshPreviews' in state.values, previews);
    assert.ok(!state.editableFields!.includes('refreshMode'));
    const queue = (values: Record<string, unknown>) => editor.performAdminAction('queueRefresh', values, state.baselineSnapshot);
    await assert.rejects(editor.saveAdminState({ refreshMode: 'all' }, state.baselineSnapshot), /forbidden/);
    if (linked) await assert.rejects(queue({ refreshMode: 'scan' }), /invalid-setting/);
    else await assert.rejects(queue({ refreshMode: 'scan', refreshImages: true }), /forbidden/);
    if (!previews) await assert.rejects(queue({ refreshMode: 'all', refreshImages: true, refreshPreviews: true }), /forbidden/);
    assert.equal(editor.refreshes.length, 0);
    const settings = { refreshMode: 'all', refreshImages: true, ...previews && { refreshPreviews: true } };
    const result = await queue(settings);
    assert.equal(result.outcome, 'completed');
    assert.match(result.message, /queued/i);
    await assert.rejects(queue(settings), /configuration-changed/);
    assert.deepEqual(editor.refreshes, [{ Recursive: 'true', MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'FullRefresh',
      ReplaceAllMetadata: 'true', ReplaceAllImages: 'true', ...previews && { [linked ? 'ReplaceThumbnailImages' : 'RegenerateTrickplay']: 'true' } }]);
    editor.values.Type = 'Book';
    const book = await editor.loadAdminState(page);
    assert.equal('refreshPreviews' in book.values, false);
    assert.deepEqual(editor.posts, []);
  }
});

test('refresh uses the inspected revision, rechecks permission and consumes a submission even if the response is lost', async () => {
  const editor = source();
  const queue = async () => {
    const state = await editor.loadAdminState(page);
    return () => editor.performAdminAction('queueRefresh', { refreshMode: 'scan' }, state.baselineSnapshot);
  };
  const stale = await queue();
  editor.change();
  await assert.rejects(stale(), /configuration-changed/);
  const current = await queue();
  editor.values.Name = 'Another title';
  await assert.rejects(current(), /configuration-changed/);
  assert.equal(editor.refreshes.length, 0);
  const interrupted = await queue();
  editor.lose();
  await assert.rejects(interrupted(), /^Error: request$/);
  await assert.rejects(interrupted(), /configuration-changed/);
  assert.deepEqual(editor.refreshes, [{ Recursive: 'true', MetadataRefreshMode: 'Default', ImageRefreshMode: 'Default',
    ReplaceAllMetadata: 'false', ReplaceAllImages: 'false', RegenerateTrickplay: 'false' }]);
  const denied = await queue();
  editor.revoke();
  await assert.rejects(denied(), /forbidden/);
  assert.equal(editor.refreshes.length, 1);
});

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
  const changed = await editor.saveAdminState({ runtime: '01:02:03.1234567' }, next.baselineSnapshot);
  assert.equal(changed.values.runtime, '01:02:03.1234567');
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

test('opening metadata discards a torn scan result once, reauthorizes and never retries a submission', async () => {
  const editor = source();
  editor.afterRead.push(() => {
    editor.identifiers.push({ Key: 'Other', Name: 'New identifier' });
    editor.values.Name = 'Rescanned';
    editor.change();
  });
  const form = await editor.loadAdminState(page);
  assert.equal(form.values.title, 'Rescanned');
  assert.ok(form.schema.sections.flatMap(section => section.fields).some(field => field.id === 'provider:other'));
  const stale = source();
  const first = await stale.loadAdminState(page);
  stale.afterRead.push(stale.change);
  await assert.rejects(stale.saveAdminState({ title: 'Edited' }, first.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(stale.posts, []);
  const revoked = source();
  revoked.afterRead.push(() => { revoked.change(); revoked.revoke(); });
  await assert.rejects(revoked.loadAdminState(page), /forbidden/);
  const busy = source();
  busy.afterRead.push(busy.change, () => busy.change('three'));
  await assert.rejects(busy.loadAdminState(page), /configuration-changed/);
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

test('metadata confirms complete credits and exact values before issuing another editor revision', async () => {
  const editor = source();
  const view = await editor.loadAdminState(page);
  const people = [{ name: 'Jamie', job: 'Actor', role: 'Narrator' }, { name: 'Jules', job: 'Actor', role: 'Guest' }];
  editor.afterWrite.push(() => {
    (editor.values.People as unknown[]).reverse();
    editor.values.Overview = 'First\r\nSecond';
    editor.values.CustomRating = 'Other device';
  });
  const saved = await editor.saveAdminState({ title: '  Crook  ', people, overview: 'First\nSecond' }, view.baselineSnapshot);
  assert.equal(saved.values.title, 'Crook');
  assert.deepEqual(saved.values.people, [...people].reverse());
  editor.afterWrite.push(() => {
    const submitted = editor.values.People as Array<{ Role: string }>;
    [submitted[0]!.Role, submitted[1]!.Role] = [submitted[1]!.Role, submitted[0]!.Role];
  });
  const save = () => editor.saveAdminState({ people, title: 'Other' }, saved.baselineSnapshot);
  await assert.rejects(save(), { message: 'configuration-unverified' });
  await assert.rejects(save(), /configuration-changed/);
  assert.equal(editor.posts.length, 2);
  const fresh = await editor.loadAdminState(page);
  editor.afterWrite.push(() => { editor.values.Name = 'Unchanged'; });
  await assert.rejects(editor.saveAdminState({ title: 'New' }, fresh.baselineSnapshot), /configuration-unverified/);
  assert.equal(editor.posts.length, 3);
});
