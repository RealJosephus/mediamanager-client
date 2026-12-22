import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32);
const page = 'metadata:lyrics:' + id, local = 'Audio/' + id + '/Lyrics', remote = 'Audio/' + id + '/RemoteSearch/Lyrics';

function setup(manager: boolean) {
  const account = { Id: user, Policy: { IsAdministrator: true } };
  const song = { Id: id, Type: 'Audio', Name: 'Track', Path: '/private/recording.flac' };
  const data = { Metadata: { Title: 'Track', Artist: 'Avery', IsSynced: true },
    Lyrics: Array.from({ length: 28 }, (_, i) => ({ Text: 'Line ' + i, Start: i * 10_000_000 + 5_000_000 })) };
  const results = Array.from({ length: 11 }, (_, i) => ({ Id: 'private+key&' + i, ProviderName: 'Songs',
    Lyrics: structuredClone(data) }));
  const writes: unknown[] = [];
  let present = true;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'Users/' + user) return Response.json(account);
    if (path === 'Users/' + user + '/Items/' + id) return Response.json(song);
    if (path === 'Items/' + id + '/MetadataEditor') return Response.json({}, { headers: { ETag: '"review"' } });
    if (path === remote) return Response.json(results);
    if (path === local && !init?.method) {
      if (!present) throw Object.assign(new Error('request'), { status: 404 });
      return Response.json(data);
    }
    assert.ok(init?.method);
    const headers = new Headers(init.headers);
    assert.equal(headers.get('if-match'), manager ? '"review"' : null);
    writes.push([path, init.method, headers.get('content-type'), init.body instanceof ArrayBuffer ? Buffer.from(init.body) : init.body]);
    present = init.method !== 'DELETE';
    return present ? Response.json(data) : new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: 'item',
    reviewConfiguration: manager ? configurationEditor(request) : undefined });
  async function open() {
    const state = await editor.loadAdminState(page);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /private|review"/);
    const fields = state.schema.sections[0]!.fields;
    return { fields, act: (name: string, values = {}) => editor.performAdminAction(name, values, state.baselineSnapshot) };
  }
  return { open, results, account, data, writes, song };
}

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
}
