import { makeSpokenFixture, verifySpoken } from './music-quality.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMemoryBackend, createScopedStorage } from '../../packages/plugin-sdk/src/index.ts';
import { verifyShelfEditing } from './books.mjs';

// Each comic contains two images. The ZIP also contains ComicInfo.xml.
const samples = [
  ['text.epub', 'Tidal Text.epub', 10_000_000],
  ['pages.cbz', 'Tidal Panels.cbz', 30_000],
  ['layout.pdf', 'Tidal Atlas.pdf', 20_000],
  ['password-protected.pdf', 'Tidal Cipher.pdf', null],
  ['pages.cbr', 'Tidal Copper.cbr', 20_000],
  ['pages.cb7', 'Tidal Silver.cb7', 20_000],
  ['pages.cbt', 'Tidal Sheets.cbt', 20_000],
];

export async function verifyUpstreamBooks(t, { kind, version, root, serverId, plugin, admin, eventually,
  username, password, guest, directory, serverDirectory = '/books' }) {
  const jellyfin = kind === 'jellyfin';
  const adminOnly = jellyfin && Number(version.split('.')[0]) >= 13;
  const fixtures = jellyfin ? samples : samples.filter(([, name]) => !/\.(cb7|cbt)$/.test(name));
  const generated = await mkdtemp(join(tmpdir(), 'upstream-books-'));
  t.after(() => rm(generated, { recursive: true, force: true }));
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', [
    fileURLToPath(new URL('../browser/book-fixtures.py', import.meta.url)), generated,
  ]);
  const books = join(directory, 'Documents');
  await mkdir(books, { recursive: true });
  const spoken = await makeSpokenFixture(jellyfin ? books : join(directory, 'Spoken', 'Author'));
  if (!jellyfin) {
    const album = join(directory, 'Spoken', 'Glacier', 'Winter passes');
    await mkdir(album, { recursive: true });
    for (const index of [1, 2, 3]) {
      execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'anullsrc=r=16000:cl=mono', '-t', '720',
        '-metadata', 'title=Winter pass ' + index, '-metadata', 'album=Winter passes', '-metadata', 'track=' + index,
        '-metadata', 'artist=Glacier', '-metadata', 'album_artist=Glacier', '-c:a', 'flac', join(album, '0' + index + ' - Pass.flac')]);
    }
  }
  for (const [source, name] of fixtures) {
    const file = source === 'password-protected.pdf' ? new URL('../browser/fixtures/' + source, import.meta.url) : join(generated, source);
    await copyFile(file, join(books, name));
  }
  const serverPath = name => serverDirectory.includes('\\') ? win32.join(serverDirectory, name) : serverDirectory + '/' + name;
  if (!jellyfin) await admin('Library/VirtualFolders?name=Spoken&collectionType=audiobooks&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: serverPath('Spoken') }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      EnableAudioResume: true, MinResumeDurationSeconds: 300, MinResumePct: 1, MaxResumePct: 99,
      TypeOptions: ['MusicArtist', 'MusicAlbum', 'Audio'].map(Type => ({ Type, MetadataFetchers: [], ImageFetchers: [] })) },
  });
  await admin('Library/VirtualFolders?name=Books&collectionType=books&refreshLibrary=false', 'POST', {
    LibraryOptions: { PathInfos: [{ Path: serverPath('Documents') }], EnableRealtimeMonitor: false, EnableInternetProviders: false,
      TypeOptions: [{ Type: 'Book', MetadataFetchers: [], ImageFetchers: [] }] },
  });
  await admin('Library/Refresh', 'POST');
  const backend = createMemoryBackend();
  async function connect(account, slot, secret = '') {
    const writes = [];
    const context = {
      appVersion: '1.0', locale: 'en-US', deviceId: randomUUID(),
      storage: createScopedStorage(backend, 'source-' + kind, slot),
      async fetch(input, options) {
        const url = new URL(input);
        assert.equal(url.origin, root.origin);
        if (options.method && options.method !== 'GET') writes.push([options.method, url.pathname.slice(root.pathname.length)]);
        return fetch(input, options);
      },
    };
    const session = await plugin.connectSource({ address: root.href, username: account, password: secret }, context);
    t.after(() => session.signOut());
    assert.equal(session.serverId, serverId);
    return { session, context, writes };
  }
  const name = 'Book reader ' + randomUUID().slice(0, 8);
  await admin('Users/New', 'POST', { Name: name });
  const { session: reader, context, writes } = await connect(name, 'books');
  const { session: observer } = await connect(guest, 'observer');
  const writer = adminOnly ? await connect(username, 'book-writer', password) : undefined;
  assert.notEqual(reader.userId, observer.userId);

  const query = new URLSearchParams({ UserId: reader.userId, Recursive: 'true', IncludeItemTypes: 'Book', Fields: 'Path' });
  const runtime = ticks => jellyfin ? (version.startsWith('10.') ? 10_000_000 : ticks) : null;
  const items = await eventually('book indexing and runtime probes', async () => {
    const page = await (await admin('Items?' + query)).json();
    const byName = new Map(page.Items.map(item => [win32.basename(item.Path ?? ''), item]));
    if (fixtures.every(([, name, ticks]) => byName.has(name) && (byName.get(name).RunTimeTicks ?? 0) === (runtime(ticks) ?? 0))) return byName;
  });
  const shelf = await reader.browseBooks('', 0);
  const atlas = items.get('Tidal Atlas.pdf');
  const found = await reader.browseBooks('Atlas', 0);
  assert.deepEqual(found.entries.map(entry => entry.id), [atlas.Id]);
  assert.equal(found.entries[0].metadataPage, undefined);
  assert.equal(found.next, null);
  const readState = async (user, id) => (await (await admin('Users/' + user + '/Items/' + id)).json()).UserData;

  for (const [, file, ticks] of fixtures) {
    const { Id: id, Name: title } = items.get(file);
    assert.ok(shelf.entries.some(entry => entry.id === id && entry.title === title));
    const book = await reader.bookManifest(id);
    const format = extname(file).slice(1);
    const known = runtime(ticks) !== null;
    assert.deepEqual([book.id, book.title, book.format, book.durationKnown], [id, title, format, known]);
    const url = new URL(book.url);
    assert.equal(url.origin, root.origin);
    assert.equal(url.pathname, root.pathname + 'Items/' + id + '/File');
    const headers = { Range: 'bytes=8-47' };
    const denied = await fetch(new URL(url.pathname, root), { headers, redirect: 'error' });
    await denied.body?.cancel();
    assert.ok([401, 403].includes(denied.status));
    const bytes = await readFile(join(books, file));
    const partial = await fetch(url, { headers, redirect: 'error' });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get('Content-Range'), 'bytes 8-47/' + bytes.length);
    assert.deepEqual(Buffer.from(await partial.arrayBuffer()), bytes.subarray(8, 48));

    await reader.setFavorite(id, true);
    const baseline = await readState(reader.userId, id);
    const otherBefore = await readState(observer.userId, id);
    assert.equal(baseline.IsFavorite, true);
    const progress = format === 'epub' ? { fraction: 0.375 } : { page: 1 };
    const before = writes.length;
    await reader.reportBookProgress(id, { ...progress, finished: true });
    await reader.reportBookProgress(id, progress);
    assert.deepEqual(writes.slice(before), known && !adminOnly ? Array(2).fill(['POST', 'UserItems/' + id + '/UserData']) : []);
    const after = await readState(reader.userId, id);
    if (known) {
      let saved = after, original = baseline;
      if (writer) {
        assert.deepEqual(after, baseline);
        const owner = writer.session;
        await owner.bookManifest(id);
        await owner.setFavorite(id, true);
        original = await readState(owner.userId, id);
        const count = writer.writes.length;
        await owner.reportBookProgress(id, { ...progress, finished: true });
        await owner.reportBookProgress(id, progress);
        assert.deepEqual(writer.writes.slice(count), Array(2).fill(['POST', 'UserItems/' + id + '/UserData']));
        saved = await readState(owner.userId, id);
        assert.deepEqual(await readState(reader.userId, id), baseline);
      }
      assert.equal(saved.PlaybackPositionTicks, format === 'epub' ? 3_750_000 : 10_000);
      assert.equal(saved.Played, true);
      assert.equal(saved.IsFavorite, true);
      assert.equal(saved.PlayCount, original.PlayCount);
    } else assert.deepEqual(after, baseline);
    const restored = await plugin.restoreSource(context);
    const reopened = await restored.bookManifest(id);
    assert.equal(restored.serverId, serverId);
    assert.equal(reopened.position, format === 'epub' ? 0.375 : 1);
    assert.equal(reopened.finished, true);
    assert.deepEqual(await readState(observer.userId, id), otherBefore);
    const other = await observer.bookManifest(id);
    assert.deepEqual([other.position, other.finished], [0, false]);
  }
  await t.test('editing a book from the shelf preserves file bytes, runtime and both readers', async () => {
    const { session: manager } = await connect(username, 'book-editor', password);
    await verifyShelfEditing({ manager, reader, observer, id: atlas.Id, file: join(books, 'Tidal Atlas.pdf'),
      read: async path => (await admin(path)).json(), reopen: () => plugin.restoreSource(context) });
  });
  if (!jellyfin) {
    const views = await (await admin('Users/' + reader.userId + '/Views')).json();
    t.diagnostic('Library types ' + JSON.stringify(views.Items.map(item => [item.Type, item.CollectionType])));
    const spoken = views.Items.find(view => view.CollectionType === 'audiobooks');
    const page = await eventually('spoken album and loose audio indexing', async () => {
      const page = await (await admin('Users/' + reader.userId + '/Items?Recursive=true&ParentId=' + spoken.Id +
        '&Fields=ParentId,Chapters,Overview,CanDownload,ProviderIds')).json();
      if (page.Items.filter(row => row.Type === 'Audio' && row.RunTimeTicks > 0).length === 4 &&
        page.Items.some(row => row.Type === 'Audio' && row.AlbumId)) return page;
    });
    t.diagnostic('Spoken hierarchy ' + JSON.stringify(page.Items.map(row => [row.Id, row.Name, row.Type, row.ParentId,
      row.AlbumId, row.Album, row.SupportsResume, row.PlayAccess])));
  }
  // Jellyfin can finish the document scan while the M4B is still waiting for ffprobe.
  const spokenItem = await eventually('M4B indexing and runtime probe', async () => {
    const items = (await (await admin('Items?UserId=' + reader.userId + '&Recursive=true&Fields=Path,Chapters')).json()).Items;
    return items.find(item => win32.basename(item.Path ?? '') === win32.basename(spoken) && item.RunTimeTicks > 0);
  });
  t.diagnostic('M4B scan ' + JSON.stringify([spokenItem.Type, spokenItem.MediaType, spokenItem.Chapters?.length, spokenItem.RunTimeTicks]));
  await verifySpoken(t, { catalog: reader, observer, file: spoken, kind, origin: root.origin, readState });
  t.diagnostic('Verified ' + fixtures.length + ' book files and two accounts on ' + kind + ' ' + version);
}
