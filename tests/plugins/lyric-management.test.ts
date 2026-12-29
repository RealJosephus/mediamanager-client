import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations, itemOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { itemEditor } from '../../packages/plugins/metadata-page.mjs';
import lyricLabels from '../../packages/plugins/lyric-labels.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32);
const page = 'metadata:lyrics:' + id, local = 'Audio/' + id + '/Lyrics', remote = 'Audio/' + id + '/RemoteSearch/Lyrics';

test('linked lyric review follows the preferred edition, pages text and only removes a freshly reviewed local track', async () => {
  const policy = { IsAdministrator: true, EnableSubtitleManagement: true };
  const local = { Type: 'Subtitle', Index: 3, IsExternal: true, Path: 'Concert.lrc', Codec: 'lrc' };
  const source = { Id: 'mediasource_17', ItemId: id, DefaultSubtitleStreamIndex: 5, MediaStreams: [
    { Type: 'Audio', Index: 0 }, local, { Type: 'Subtitle', Index: 5, IsExternal: false },
    { Type: 'Subtitle', Index: 7, IsExternal: true, Path: 'https://example.test/remote.lrc' },
  ] };
  let first = 'Harbour &lt;b&gt;lights&lt;/b&gt; &amp;amp;';
  const writes: string[] = [];
  const session = adminOperations(async (path, init) => {
    if (path === 'Users/' + user) return Response.json({ Id: user, Policy: policy });
    if (path === 'Users/' + user + '/Items/' + id + '?Fields=MediaSources,MediaStreams') {
      return Response.json({ Id: id, Type: 'Audio', Name: 'Concert', MediaSources: [
        { Id: 'other', ItemId: user, MediaStreams: [local] }, source,
      ] });
    }
    if (path.startsWith('Items/' + id + '/mediasource_17/Subtitles/')) {
      assert.equal(init?.cache, 'no-store');
      if (path.endsWith('/5/Stream.js')) return Response.json({ TrackEvents: [{ Text: 'Embedded lyrics' }] });
      if (path.endsWith('/7/Stream.js')) return Response.json({ TrackEvents: [{ Text: 'Remote lyrics' }] });
      assert.ok(path.endsWith('/3/Stream.js'));
      return Response.json({ TrackEvents: Array.from({ length: 25 }, (_, n) =>
        ({ Text: n ? 'Line ' + n : first, StartPositionTicks: (n + 1) * 10_000_000 })) });
    }
    assert.equal(init?.method, 'POST');
    writes.push(path);
    return new Response(null, { status: 204 });
  }, 'https://library.invalid', { currentUser: user, metadataFormat: 'linked' });
  const load = async () => {
    const state = await session.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /Concert\.lrc|mediasource_17|remote\.lrc/);
    const fields = state.schema.sections.flatMap(section => section.fields);
    return { field: (name: string) => fields.find(field => field.id === name),
      act: (name: string) => session.performAdminAction(name, {}, state.baselineSnapshot) };
  };
  const embedded = await load();
  assert.equal(embedded.field('line0')?.description, 'Embedded lyrics');
  for (const name of ['searchLyrics', 'uploadLyrics', 'deleteLyrics']) {
    assert.equal(embedded.field(name), undefined);
    await assert.rejects(embedded.act(name), /forbidden/);
  }
  await embedded.act('previewLyrics2');
  const remote = await load();
  assert.equal(remote.field('line0')?.description, 'Remote lyrics');
  assert.equal(remote.field('deleteLyrics'), undefined);
  await remote.act('previewLyrics0');
  const timed = await load();
  assert.equal(timed.field('line0')?.description, 'Harbour <b>lights</b> &amp;');
  assert.equal(timed.field('line0')?.label, '00:01.000');
  assert.equal(timed.field('line24'), undefined);
  await timed.act('nextLyrics');
  const tail = await load();
  assert.equal(tail.field('line24')?.description, 'Line 24');
  assert.match(tail.field('deleteLyrics')!.confirmMessage!, /Concert/);
  policy.EnableSubtitleManagement = false;
  await assert.rejects(tail.act('deleteLyrics'), /forbidden/);
  policy.EnableSubtitleManagement = true;
  first = 'Changed since review';
  await assert.rejects(tail.act('deleteLyrics'), /configuration-changed/);
  assert.deepEqual(writes, []);
  await (await load()).act('previewLyrics0');
  const renewed = await load();
  local.Path = 'Replacement.lrc';
  await assert.rejects(renewed.act('deleteLyrics'), /configuration-changed/);
  assert.deepEqual(writes, []);
  await (await load()).act('previewLyrics0');
  const current = await load();
  await current.act('deleteLyrics');
  await assert.rejects(current.act('deleteLyrics'), /configuration-changed/);
  assert.deepEqual(writes, ['Videos/' + id + '/Subtitles/3/Delete?MediaSourceId=mediasource_17']);
  policy.IsAdministrator = false;
  await assert.rejects(load(), /forbidden/);
});

test('a lyric grant is specific to the signed-in user and audio sidecars', async () => {
  for (const self of [true, false]) {
    const policy = { IsAdministrator: false, EnableLyricManagement: true, EnableSubtitleManagement: false };
    const track = { Id: id, Type: 'Audio', Name: 'Arrival' };
    const writes: string[] = [];
    let active = user;
    const session = itemOperations(async (path, init) => {
      if (path === (self ? 'Users/Me' : 'Users/' + user)) return Response.json({ Id: active, Policy: policy });
      if (path === 'Users/' + user + '/Items/' + id) return Response.json(track);
      if (path === local && !init?.method) return Response.json({ Lyrics: [{ Text: 'Above the hills' }] });
      if (path === local && init?.method === 'DELETE') {
        writes.push(path);
        return new Response(null, { status: 204 });
      }
      throw new Error('Unexpected request ' + path);
    }, 'https://library.invalid', user, self);
    assert.deepEqual(itemEditor(track, policy, false, 'zh-CN'), { metadataPage: page, metadataPageLabel: lyricLabels['Manage lyrics']![1] });
    assert.deepEqual(itemEditor(track, policy, true), {});
    assert.deepEqual(itemEditor({ ...track, Type: 'MusicAlbum' }, policy, false), {});
    assert.deepEqual(itemEditor({ ...track, Type: 'Movie' }, policy, false), {});
    const open = () => session.loadItemAdminState(page);
    for (const invalid of ['users', 'metadata:' + id, 'metadata:subtitles:' + id, 'metadata:images:' + id]) {
      await assert.rejects(session.loadItemAdminState(invalid), /forbidden/);
    }
    const state = await open();
    assert.ok(validateUiSchema(state.schema).valid);
    const upload = state.schema.sections[0]!.fields.find(field => field.id === 'uploadLyrics');
    assert.ok(upload);
    assert.equal(upload.maxBytes, self ? 16 * 1024 * 1024 : undefined);
    const remove = () => session.performAdminAction('deleteLyrics', {}, state.baselineSnapshot);
    active = id;
    await assert.rejects(remove(), /forbidden/);
    active = user;
    policy.EnableLyricManagement = false;
    await assert.rejects(remove(), /forbidden/);
    assert.deepEqual(itemEditor(track, policy, false), {});
    assert.equal(writes.length, 0);
    policy.EnableLyricManagement = true;
    await session.performAdminAction('deleteLyrics', {}, (await open()).baselineSnapshot);
    assert.deepEqual(writes, [local]);
  }
});

function setup(manager: boolean) {
  const account = { Id: user, Policy: { IsAdministrator: true } };
  const song = { Id: id, Type: 'Audio', Name: 'Track', Path: '/private/recording.flac' };
  const data = { Metadata: { Title: 'Track', Artist: 'Avery', IsSynced: true },
    Lyrics: Array.from({ length: 28 }, (_, i) => ({ Text: 'Line ' + i, Start: i * 10_000_000 + 5_000_000 })) };
  const results = Array.from({ length: 11 }, (_, i) => ({ Id: 'private+key&' + i, ProviderName: 'Songs',
    Lyrics: structuredClone(data) }));
  const downloads = results.map(row => ({ id: row.Id, lyrics: structuredClone(row.Lyrics) }));
  const previews: string[] = [];
  const writes: unknown[] = [];
  const checks = { reads: 0, conflicts: 0, rejectWrite: false };
  let present = true;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'Users/' + user) return Response.json(account);
    if (path === 'Users/' + user + '/Items/' + id) return Response.json(song);
    if (path === 'Items/' + id + '/MetadataEditor') {
      if (init?.method === 'GET') {
        assert.equal(new Headers(init.headers).get('if-match'), '"song-etag-0142"');
        checks.reads++;
        if (checks.conflicts > 0) {
          checks.conflicts--;
          data.Lyrics[0]!.Text = 'Refreshed by scan';
          throw Object.assign(Error('request'), { status: 412 });
        }
      }
      return Response.json({}, { headers: { ETag: '"song-etag-0142"' } });
    }
    if (path === remote) return Response.json(results);
    if (path.startsWith('Providers/Lyrics/')) {
      assert.equal(init?.cache, 'no-store');
      assert.equal(init?.method ?? 'GET', 'GET');
      previews.push(path);
      const file = downloads.find(row => path === 'Providers/Lyrics/' + encodeURIComponent(row.id));
      if (!file) throw Object.assign(Error('request'), { status: 404 });
      return Response.json(file.lyrics);
    }
    if (path === local && !init?.method) {
      if (!present) throw Object.assign(new Error('request'), { status: 404 });
      return Response.json(data);
    }
    assert.ok(init?.method);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('if-match'), manager ? '"song-etag-0142"' : null);
    writes.push([path, init.method, headers.get('content-type'), init.body instanceof ArrayBuffer ? Buffer.from(init.body) : init.body]);
    if (checks.rejectWrite) throw Object.assign(Error('request'), { status: 412 });
    present = init.method !== 'DELETE';
    return present ? Response.json(data) : new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: 'item',
    reviewConfiguration: manager ? configurationEditor(request) : undefined });
  async function open() {
    const state = await editor.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /private|song-etag-0142/);
    const fields = state.schema.sections[0]!.fields;
    return { fields, act: (name: string, values = {}) => editor.performAdminAction(name, values, state.baselineSnapshot) };
  }
  return { open, results, account, data, writes, song, downloads, previews, checks };
}

test('MediaManager discards a torn initial lyrics read once and never replays navigation or writes', async () => {
  const { open, checks, writes } = setup(true);
  checks.conflicts = 1;
  const initial = await open();
  assert.equal(checks.reads, 2);
  assert.equal(initial.fields.find(row => row.id === 'line0')!.description, 'Refreshed by scan');
  await initial.act('nextLyrics');
  checks.conflicts = 1;
  await assert.rejects(open(), /configuration-changed/);
  assert.equal(checks.reads, 3);
  checks.conflicts = 2;
  await assert.rejects(open(), /configuration-changed/);
  assert.equal(checks.reads, 5);
  const current = await open();
  checks.conflicts = 1;
  await assert.rejects(current.act('deleteLyrics'), /configuration-changed/);
  assert.equal(checks.reads, 7);
  assert.deepEqual(writes, []);
  checks.rejectWrite = true;
  await assert.rejects((await open()).act('deleteLyrics'), /configuration-changed/);
  assert.equal(checks.reads, 9);
  assert.deepEqual(writes, [[local, 'DELETE', null, undefined]]);
});

for (const manager of [false, true]) {
  const label = manager ? 'MediaManager' : 'Jellyfin';
  test(label + ' lyrics preserve text bytes and reject stale edits, missing grants and unrelated items', async () => {
    const { open, data, account, song, writes } = setup(manager);
    const initial = await open();
    assert.ok(initial.fields.find(row => row.id === 'uploadLyrics')?.extensions?.includes('elrc'));
    assert.ok(initial.fields.some(row => row.label === '00:00.500' && row.description === 'Line 0'));
    await initial.act('nextLyrics');
    const next = await open();
    assert.ok(next.fields.some(row => row.id === 'line27'));
    data.Lyrics[27]!.Text = 'Another session';
    await assert.rejects(next.act('deleteLyrics'), /configuration-changed/);
    const current = await open();
    await current.act('deleteLyrics');
    await assert.rejects(current.act('deleteLyrics'), /configuration-changed/);
    const empty = await open();
    assert.ok(!empty.fields.some(row => row.id === 'deleteLyrics'));
    const bytes = Buffer.from([0xef, 0xbb, 0xbf, ...Buffer.from('[00:02.30]Opening\r\n')]);
    const file = 'lrc:' + bytes.toString('base64');
    await assert.rejects(empty.act('uploadLyrics', { uploadLyrics: 'exe:YQ==' }), /invalid-setting/);
    await assert.rejects(empty.act('uploadLyrics', { uploadLyrics: file, path: 'elsewhere' }), /invalid-setting/);
    await empty.act('uploadLyrics', { uploadLyrics: file });
    const final = await open();
    account.Policy.IsAdministrator = false;
    await assert.rejects(final.act('deleteLyrics'), /forbidden/);
    account.Policy.IsAdministrator = true;
    song.Type = 'Movie';
    await assert.rejects(open(), /configuration-changed/);
    assert.deepEqual(writes, [[local, 'DELETE', null, undefined],
      [local + '?fileName=lyrics.lrc', 'POST', 'text/plain', bytes]]);
  });

  test(label + ' lyric previews bind to the exact selected provider, timed lines and page', async () => {
    const { open, results, writes } = setup(manager);
    await (await open()).act('searchLyrics');
    const first = await open();
    await assert.rejects(first.act('previewLyrics10'), /forbidden/);
    await first.act('nextLyrics');
    await (await open()).act('previewLyrics10');
    const preview = await open();
    assert.ok(preview.fields.some(row => row.id === 'lyricDetails' && row.label?.includes('Songs')));
    await preview.act('nextLyrics');
    const end = await open();
    assert.ok(end.fields.some(row => row.id === 'line27'));
    results[10]!.Lyrics.Lyrics[0]!.Start++;
    await assert.rejects(end.act('downloadLyrics'), /configuration-changed/);
    assert.deepEqual(writes, []);
    results[10]!.Lyrics.Lyrics[0]!.Start--;
    await end.act('lyricResults');
    await (await open()).act('previewLyrics10');
    await (await open()).act('downloadLyrics');
    assert.deepEqual(writes, [[remote + '/private%2Bkey%2610', 'POST', null, undefined]]);
  });

  test(label + ' resolves a shared download identifier once and rechecks the full file before saving', async () => {
    const { open, results, downloads, previews, writes } = setup(manager);
    const second = structuredClone(results[0]!);
    second.ProviderName = 'Also listed';
    second.Lyrics.Lyrics[0]!.Text = 'Another preview';
    results.splice(1, 0, second);
    const file = downloads[0]!.lyrics;
    file.Lyrics[0]!.Text = 'Downloadable text';
    await (await open()).act('searchLyrics');
    const list = await open();
    assert.ok(list.fields.find(field => field.id === 'match0')?.label.includes('Also listed'));
    assert.ok(!list.fields.find(field => field.id === 'match1')?.label.includes('Also listed'));
    assert.equal(previews.length, 0);
    await list.act('previewLyrics0');
    const first = await open();
    assert.equal(first.fields.find(field => field.id === 'line0')?.description, 'Downloadable text');
    await first.act('nextLyrics');
    const next = await open();
    assert.deepEqual(previews, ['Providers/Lyrics/private%2Bkey%260']);
    file.Lyrics[27]!.Start++;
    await assert.rejects(next.act('downloadLyrics'), /configuration-changed/);
    file.Lyrics[27]!.Start--;
    results.splice(1, 1);
    await assert.rejects(next.act('downloadLyrics'), /configuration-changed/);
    results.splice(1, 0, second);
    downloads.shift();
    await assert.rejects(next.act('downloadLyrics'), /configuration-changed/);
    assert.deepEqual(writes, []);
  });
}
