import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, itemOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';
import { itemEditor } from '../../packages/plugins/metadata-page.mjs';
import { restoreUserAccess } from '../../packages/plugins/media-browser-auth.mjs';
import { previewRows, subtitlePreview } from '../../packages/plugins/subtitle-preview.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32), other = '9'.repeat(32);
const page = 'metadata:subtitles:' + id, remote = 'Items/' + id + '/RemoteSearch/Subtitles/';
const item = 'Users/' + user + '/Items/' + id;
const draft = { queryLanguage: 'zh-tw', exactMatch: true, queryForced: 'any', queryImpaired: 'any' };
const upload = { uploadSubtitle: 'srt:YQ==', forced: true, hearingImpaired: false, subtitleLanguage: 'eng' };

function setup(kind: 'item' | 'linked' | 'manager', selectedSource = id) {
  const account = { Id: user, Policy: { IsAdministrator: true } };
  const tracks = [{ Index: 3, Type: 'Subtitle', Codec: 'srt', Path: '/private/film.en.srt', Language: 'eng', IsExternal: true },
    { Index: 2, Type: 'Subtitle', Codec: 'ass', Language: 'jpn', IsExternal: false }];
  const sources = [{ Id: other, MediaStreams: [] }, { Id: selectedSource, ItemId: id, MediaStreams: tracks }];
  const results = Array.from({ length: 14 }, (_, index) => ({ Id: 'private+key&' + index, Name: 'Film ' + index,
    ProviderName: 'Provider A', Forced: true, IsHashMatch: true, Language: 'zh-tw', Format: 'srt', DownloadCount: 34,
    HearingImpaired: undefined as boolean | undefined, IsHearingImpaired: undefined as boolean | undefined }));
  const writes: { path: string; method: string; body: unknown }[] = [];
  let searches = 0, previews = 0, tag = '"one"', networkError = false;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    const validator = new Headers(init?.headers).get('if-match');
    if (path === 'Users/' + user) return Response.json(account);
    if (path === item) return Response.json({ Name: 'Short film', Id: id, Type: 'Movie', MediaSources: sources });
    if (path === 'Providers/Subtitles/Subtitles/private%2Bkey%2613') {
      assert.equal(init?.method ?? 'GET', 'GET');
      previews++;
      return new Response(Array.from({ length: 49 }, (_, i) => '<i>Caption ' + i + '</i>').join('\r\n'));
    }
    if (path === 'Items/' + id + '/MetadataEditor') {
      if (validator) assert.equal(validator, tag);
      return Response.json({ Cultures: [
        { DisplayName: 'English', ThreeLetterISOLanguageName: 'eng' },
        { DisplayName: 'Traditional Chinese', TwoLetterISOLanguageName: 'zh-tw', ThreeLetterISOLanguageName: 'zho' },
      ] }, { headers: { ETag: tag } });
    }
    const param = kind === 'linked' ? '&MediaSourceId=' + encodeURIComponent(selectedSource) : '';
    if (path === remote + 'zh-tw?IsPerfectMatch=true' + param
      || kind === 'linked' && path === remote + 'zh-tw?IsPerfectMatch=true' + param + '&IsForced=true&IsHearingImpaired=false') {
      searches++;
      return Response.json(results);
    }
    assert.ok(init?.method);
    assert.equal(validator, kind === 'manager' ? tag : null);
    writes.push({ path, method: init.method, body: init.body && JSON.parse(String(init.body)) });
    if (networkError) throw new Error('request');
    return new Response(null, { status: 204 });
  };
  return { ...adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: kind === 'linked' ? 'linked' : 'item',
    reviewConfiguration: kind === 'manager' ? configurationEditor(request) : undefined }),
    account, sources, tracks, results, writes, searches: () => searches, previews: () => previews,
    change: () => { tag = '"two"'; }, lose: () => { networkError = true; } };
}

test('provider previews preserve declared text and never present binary, login or credential responses', async () => {
  const text = '<SAMI><HEAD><meta charset="windows-1252"></HEAD>\r\n<SYNC Start=1>D\u00e9but';
  const document = await subtitlePreview(new Response(Buffer.from(text, 'latin1')));
  assert.equal(previewRows(document, 0)[1]!.line, '<SYNC Start=1>D\u00e9but');
  const long = 'a'.repeat(2047) + '\u{1f316}' + 'b'.repeat(100000);
  const full = await subtitlePreview(new Response(Buffer.from('\uFEFF' + long, 'utf16le')));
  const rows = full.offsets.flatMap((_, page) => previewRows(full, page));
  assert.equal(rows.map(row => row.line).join(''), long);
  assert.ok(rows.every((row, i) => row.index === i && row.line.isWellFormed()));
  for (const body of [new Response('<!doctype html><title>Login</title>'), new Response('foo\0bar'),
    new Response('error', { headers: { 'Content-Type': 'application/problem+json' } }),
    new Response('login', { headers: { 'Content-Type': 'text/plain, text/html' } }),
    new Response('truncated', { headers: { 'Content-Length': '40' } }),
    new Response('https://subtitle.invalid/?api_key=private'), new Response('caption', { status: 206 }),
    new Response('too large', { headers: { 'Content-Length': String(16 * 1024 * 1024 + 1) } })]) {
    await assert.rejects(subtitlePreview(body), /response/);
  }
  let cancelled = false;
  const chunk = new Uint8Array(1024 * 1024);
  const streamed = new Response(new ReadableStream({ pull(controller) { controller.enqueue(chunk); }, cancel() { cancelled = true; } }));
  await assert.rejects(subtitlePreview(streamed), /response/);
  assert.ok(cancelled);
});

test('uploads are scoped to one reviewed video and one confirmed file', async () => {
  const editor = setup('manager');
  const first = await editor.loadAdminState(page);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.doesNotMatch(JSON.stringify(first), /private|\.srt|"one"/);
  const fields = first.schema.sections.flatMap(section => section.fields);
  assert.ok(fields.some(field => field.id === 'removeTrack3'));
  assert.ok(!fields.some(field => field.id === 'removeTrack2'));
  assert.equal(editor.searches(), 0);
  for (const bad of [{ forced: 'true' }, { uploadSubtitle: 'exe:YQ==' }, { subtitleLanguage: '../en' }, { path: '/replace' }]) {
    await assert.rejects(editor.performAdminAction('uploadSubtitle', { ...upload, ...bad }, first.baselineSnapshot), /invalid-setting/);
  }
  editor.change();
  await assert.rejects(editor.performAdminAction('uploadSubtitle', upload, first.baselineSnapshot), /configuration-changed/);
  assert.equal(editor.writes.length, 0);
  const next = await editor.loadAdminState(page);
  await editor.performAdminAction('uploadSubtitle', upload, next.baselineSnapshot);
  await assert.rejects(editor.performAdminAction('uploadSubtitle', upload, next.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(editor.writes, [{ path: 'Videos/' + id + '/Subtitles', method: 'POST',
    body: { Language: 'eng', Format: 'srt', Data: 'YQ==', IsForced: true, IsHearingImpaired: false } }]);
});

test('a subtitle-only grant permits downloads while isolating the settings root, unrelated items and removal', async () => {
  const account = { Id: user, Policy: { EnableSubtitleManagement: true, IsAdministrator: false, IsDisabled: false } };
  const writes: string[] = [];
  const editor = itemOperations(async (path, init) => {
    if (path === 'Users/' + user) return Response.json(account);
    if (path === item) return Response.json({ Name: 'Film', Type: 'Movie', Id: id,
      MediaStreams: [{ Type: 'Subtitle', Index: 3, IsExternal: true }] });
    if (path === 'Localization/Cultures') return Response.json([{ TwoLetterISOLanguageName: 'zh-tw' }]);
    if (path === remote + 'zh-tw?IsPerfectMatch=true') return Response.json([{ Id: 'result', Name: 'Caption' }]);
    if (path === remote + 'result' && init?.method === 'POST') {
      writes.push(path);
      return new Response(null, { status: 204 });
    }
    throw new Error('Unexpected route ' + path);
  }, 'https://library.invalid', user);
  const open = () => editor.loadItemAdminState(page);
  for (const target of ['', 'users', 'metadata:' + id, 'metadata:images:' + id, 'metadata:lyrics:' + id, page + '/other']) {
    await assert.rejects(editor.loadItemAdminState(target), /forbidden/);
  }
  const first = await open();
  assert.ok(first.schema.sections.every(section => section.fields.every(field => field.id !== 'removeTrack3')));
  await assert.rejects(editor.performAdminAction('removeTrack3', {}, first.baselineSnapshot), /invalid-setting|forbidden/);
  await editor.performAdminAction('searchSubtitles', draft, first.baselineSnapshot);
  await editor.performAdminAction('downloadSubtitle0', draft, (await open()).baselineSnapshot);
  const last = await open();
  account.Policy.EnableSubtitleManagement = false;
  await assert.rejects(editor.performAdminAction('searchSubtitles', draft, last.baselineSnapshot), /forbidden/);
  account.Policy.EnableSubtitleManagement = account.Policy.IsDisabled = true;
  await assert.rejects(open(), /forbidden/);
  assert.deepEqual(writes, [remote + 'result']);
});

test('linked download and removal grants are independent, revocable and excluded from offline restoration', async () => {
  const policy = { IsAdministrator: false, EnableSubtitleDownloading: true, EnableSubtitleManagement: false };
  const account = { Id: user, Policy: policy };
  const movie = { Id: id, Type: 'Movie', Name: 'Film', MediaSources: [{ Id: 'mediasource_12', ItemId: id,
    MediaStreams: [{ Type: 'Subtitle', IsExternal: true, Index: 3, Path: '/private/sub.srt' }] }] };
  const writes: string[] = [];
  const editor = itemOperations(async (path, init) => {
    if (path === 'Users/' + user) return Response.json(account);
    if (path === item) return Response.json(movie);
    if (path === 'Localization/Cultures') return Response.json([{ TwoLetterISOLanguageName: 'zh-tw' }]);
    if (path === remote + 'zh-tw?IsPerfectMatch=true&MediaSourceId=mediasource_12') {
      return Response.json([{ Id: 'track', Name: 'Selected language' }]);
    }
    if (init?.method !== 'POST') throw new Error('Unexpected request');
    writes.push(path);
    return new Response(null, { status: 204 });
  }, 'https://library.invalid', user, false, { linked: true });
  const open = () => editor.loadItemAdminState(page);
  const search = async () => {
    const view = await open();
    assert.ok(!view.schema.sections.some(section => section.id === 'subtitleFile'
      || section.fields.some(field => field.id.startsWith('removeTrack'))));
    await editor.performAdminAction('searchSubtitles', draft, view.baselineSnapshot);
    return (await open()).baselineSnapshot;
  };
  assert.equal(itemEditor(movie, policy, true).metadataPage, page);
  assert.equal(itemEditor(movie, policy, false).metadataPage, undefined);
  const offline = await restoreUserAccess(async () => { throw Error('offline'); }, account, 'server');
  assert.equal(itemEditor(movie, offline.Policy, true).metadataPage, undefined);
  for (const otherPage of ['users', 'metadata:' + id, 'metadata:lyrics:' + id, 'metadata:delete:' + id]) {
    await assert.rejects(editor.loadItemAdminState(otherPage), /forbidden/);
  }
  await editor.performAdminAction('downloadSubtitle0', draft, await search());
  const before = await search();
  policy.EnableSubtitleDownloading = false;
  policy.EnableSubtitleManagement = true;
  await assert.rejects(editor.performAdminAction('downloadSubtitle0', draft, before), /forbidden/);
  const remove = await open();
  assert.ok(!remove.schema.sections.some(section => section.id === 'subtitleSearch'));
  await assert.rejects(editor.performAdminAction('searchSubtitles', draft, remove.baselineSnapshot), /forbidden/);
  await editor.performAdminAction('removeTrack3', {}, remove.baselineSnapshot);
  const stale = await open();
  policy.EnableSubtitleManagement = false;
  await assert.rejects(editor.performAdminAction('removeTrack3', {}, stale.baselineSnapshot), /forbidden/);
  assert.equal(itemEditor(movie, policy, true).metadataPage, undefined);
  assert.deepEqual(writes, [remote + 'track?MediaSourceId=mediasource_12', 'Videos/' + id + '/Subtitles/3/Delete?MediaSourceId=mediasource_12']);
});

test('linked sources retain opaque media identifiers for all subtitle actions', async () => {
  const editor = setup('linked', 'mediasource_15');
  const open = async () => (await editor.loadAdminState(page)).baselineSnapshot;
  await editor.performAdminAction('searchSubtitles', draft, await open());
  await editor.performAdminAction('downloadSubtitle0', draft, await open());
  await editor.performAdminAction('removeTrack3', {}, await open());
  assert.deepEqual(editor.writes.map(row => row.path), [remote + 'private%2Bkey%260?MediaSourceId=mediasource_15',
    'Videos/' + id + '/Subtitles/3/Delete?MediaSourceId=mediasource_15']);
  editor.sources[1]!.Id = 'unsafe/path';
  await assert.rejects(open(), /response/);
  editor.sources[1]!.Id = 'mediasource_15';
  editor.sources[1]!.ItemId = other;
  await assert.rejects(open(), /configuration-changed/);
});

for (const kind of ['linked', 'item', 'manager'] as const) {
  test(kind + ' previews one verified provider response, pages offline and returns to the selected results', async () => {
    const editor = setup(kind);
    const open = async () => {
      const state = await editor.loadAdminState(page);
      assert.ok(validateUiSchema(state.schema).valid);
      assert.doesNotMatch(JSON.stringify(state), /private/);
      const fields = state.schema.sections.flatMap(section => section.fields);
      return { find: (name: string) => fields.find(field => field.id === name),
        act: (name: string) => editor.performAdminAction(name, draft, state.baselineSnapshot) };
    };
    editor.results[0]!.Format = 'sup';
    await (await open()).act('searchSubtitles');
    const list = await open();
    assert.ok(!list.find('previewSubtitle0'));
    await assert.rejects(list.act('previewSubtitle13'), /forbidden/);
    await list.act('nextSubtitles');
    const second = await open();
    editor.results[13]!.Name = 'Replaced';
    await assert.rejects(second.act('previewSubtitle13'), /configuration-changed/);
    assert.equal(editor.previews(), 0);
    editor.results[13]!.Name = 'Film 13';
    await second.act('previewSubtitle13');
    const first = await open();
    assert.equal(first.find('line0')?.description, '<i>Caption 0</i>');
    assert.ok(!first.find('line24'));
    await first.act('nextPreview');
    await (await open()).act('nextPreview');
    const last = await open();
    assert.equal(last.find('line48')?.description, '<i>Caption 48</i>');
    await assert.rejects(last.act('nextPreview'), /forbidden/);
    await last.act('previousPreview');
    const middle = await open();
    assert.equal(middle.find('line24')?.description, '<i>Caption 24</i>');
    await middle.act('subtitleResults');
    const back = await open();
    assert.ok(back.find('previewSubtitle13'));
    assert.equal(editor.previews(), 1);
    assert.equal(editor.writes.length, 0);
    await back.act('previewSubtitle13');
    editor.tracks[0]!.Path = '/private/replaced.srt';
    await assert.rejects(open(), /configuration-changed/);
  });

  test(kind + ' exposes only one reviewed removal per shared file and names every affected language', async () => {
    const editor = setup(kind);
    const original = editor.tracks[0]!;
    original.Codec = 'dvdsub';
    original.Path = '/private/film.idx';
    const french = { ...original, Index: 4, Language: 'fra' };
    editor.tracks.push(french, { ...original, Index: 7, Path: 'https://storage.invalid/film.idx' });
    const open = async () => editor.loadAdminState(page);
    const first = await open();
    assert.ok(validateUiSchema(first.schema).valid);
    const actions = first.schema.sections.flatMap(section => section.fields).filter(field => field.id.startsWith('removeTrack'));
    assert.deepEqual(actions.map(action => action.id), ['removeTrack4']);
    assert.match(actions[0]!.confirmMessage!, /3 .*eng.*\n4 .*fra/);
    assert.doesNotMatch(JSON.stringify(first), /private|storage\.invalid/);
    await assert.rejects(editor.performAdminAction('removeTrack3', {}, first.baselineSnapshot), /invalid-setting|forbidden/);
    french.Path = '/private/other.idx';
    await assert.rejects(editor.performAdminAction('removeTrack4', {}, first.baselineSnapshot), /configuration-changed/);
    assert.equal(editor.writes.length, 0);
    french.Path = original.Path;
    await editor.performAdminAction('removeTrack4', {}, (await open()).baselineSnapshot);
    assert.deepEqual(editor.writes.map(row => row.path), ['Videos/' + id + '/Subtitles/4' +
      (kind === 'linked' ? '/Delete?MediaSourceId=' + id : '')]);
  });

  test(kind + ' distinguishes missing accessibility flags from false and rechecks them before downloading', async () => {
    const editor = setup(kind);
    const open = () => editor.loadAdminState(page);
    const filter = { ...draft, queryForced: 'yes', queryImpaired: 'no' };
    const first = await open();
    const row = editor.results[13]!;
    const flag = kind === 'linked' ? 'IsHearingImpaired' : 'HearingImpaired';
    row[flag] = false;
    editor.results[7]![flag] = true;
    await assert.rejects(editor.performAdminAction('searchSubtitles', { ...filter, queryForced: true }, first.baselineSnapshot), /invalid-setting/);
    await editor.performAdminAction('searchSubtitles', filter, first.baselineSnapshot);
    const found = await open();
    assert.ok(validateUiSchema(found.schema).valid);
    assert.equal(found.values.queryImpaired, 'no');
    const matches = found.schema.sections.flatMap(section => section.fields).filter(field => field.id.startsWith('match'));
    assert.equal(matches.length, 1);
    assert.match(matches[0]!.label!, /Film 13/);
    await assert.rejects(editor.performAdminAction('downloadSubtitle0', { ...filter, queryImpaired: 'unknown' },
      found.baselineSnapshot), /invalid-setting/);
    row[flag] = undefined;
    await assert.rejects(editor.performAdminAction('downloadSubtitle0', filter, found.baselineSnapshot), /configuration-changed/);
    assert.equal(editor.writes.length, 0);
    row[flag] = false;
    await editor.performAdminAction('downloadSubtitle0', filter, found.baselineSnapshot);
    assert.ok(editor.writes[0]!.path.startsWith(remote + 'private%2Bkey%2613'));
  });

  test(kind + ' rechecks the edition, external track index and privileges before removal', async () => {
    const editor = setup(kind);
    const first = await editor.loadAdminState(page);
    if (kind === 'linked') assert.ok(!first.schema.sections.some(section => section.id === 'subtitleFile'));
    editor.tracks[0]!.Path = '/private/replacement.srt';
    await assert.rejects(editor.performAdminAction('removeTrack3', {}, first.baselineSnapshot), /configuration-changed/);
    const next = await editor.loadAdminState(page);
    editor.account.Policy.IsAdministrator = false;
    await assert.rejects(editor.performAdminAction('removeTrack3', {}, next.baselineSnapshot), /forbidden/);
    editor.account.Policy.IsAdministrator = true;
    const final = await editor.loadAdminState(page);
    editor.lose();
    await assert.rejects(editor.performAdminAction('removeTrack3', {}, final.baselineSnapshot), /request/);
    await assert.rejects(editor.performAdminAction('removeTrack3', {}, final.baselineSnapshot), /configuration-changed/);
    const suffix = kind === 'linked' ? '/Delete?MediaSourceId=' + id : '';
    assert.deepEqual(editor.writes, [{ path: 'Videos/' + id + '/Subtitles/3' + suffix,
      method: kind === 'linked' ? 'POST' : 'DELETE', body: undefined }]);
    editor.sources[0]!.Id = id;
    await assert.rejects(editor.loadAdminState(page), /configuration-changed/);
  });

  test(kind + ' search binds each download to the visible candidate, language and match settings', async () => {
    const editor = setup(kind);
    const open = async () => {
      const view = await editor.loadAdminState(page);
      assert.ok(validateUiSchema(view.schema).valid);
      assert.doesNotMatch(JSON.stringify(view), /private/);
      return view.baselineSnapshot;
    };
    await editor.performAdminAction('searchSubtitles', draft, await open());
    const first = await open();
    await assert.rejects(editor.performAdminAction('downloadSubtitle13', draft, first), /forbidden/);
    await editor.performAdminAction('nextSubtitles', draft, first);
    const next = await open();
    await assert.rejects(editor.performAdminAction('downloadSubtitle13', { ...draft, exactMatch: false }, next), /invalid-setting/);
    editor.results[13]!.Name = 'Replacement';
    await assert.rejects(editor.performAdminAction('downloadSubtitle13', draft, next), /configuration-changed/);
    editor.results[13]!.Name = 'Film 13';
    editor.results[13]!.DownloadCount++;
    await editor.performAdminAction('downloadSubtitle13', draft, next);
    const suffix = kind === 'linked' ? '?MediaSourceId=' + id : '';
    assert.deepEqual(editor.writes, [{ path: remote + 'private%2Bkey%2613' + suffix, method: 'POST', body: undefined }]);
  });
}
