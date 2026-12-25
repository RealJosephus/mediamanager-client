import assert from 'node:assert/strict';
import test from 'node:test';
import { createLibraryHub } from '../../packages/app-state/src/library.ts';
import { directoryRows } from '../../packages/app-state/src/files.ts';
import { homeSlots } from '../../packages/app-state/src/home.ts';
import { videoActions } from '../../packages/app-state/src/video.ts';
import { mediaListing } from '../../packages/app-state/src/media-directory.ts';
import type { SourcePlugin, SourceVfsEntry, SourceVfsVideo } from '../../packages/plugin-sdk/src/index.ts';

const file = (name: string, parent = ''): SourceVfsEntry => ({ path: parent + '/' + name, name, kind: 'file', size: 16 });
const folder = (name: string, parent = ''): SourceVfsEntry => ({ ...file(name, parent), kind: 'directory' });

test('a full folder matches the longest common owner, including normalized names, DVD pairs, comments and covers', () => {
  const rows = mediaListing('/', [
    'Café.2.en.SRT', 'Cafe\u0301.2.fr.idx', 'Café.2.fr.SUB', 'Café.2.xml', 'Café.2-Poster.jpg', 'Café.2.flac',
    'Café.MKV', 'Café.2.MP4', 'Café.ass', 'Café.mka', 'Café.incomplete.sub', 'Café.2.idx',
    'Café.2.banner.png', 'Café.3.en.ssa', 'folder.jpg',
  ].map(name => file(name)));
  const films = rows.flatMap(row => row.video ? [row.video] : []);
  assert.equal(films.length, 2);
  assert.deepEqual(films[0]!.subtitles.map(caption => caption.file.name), ['Café.3.en.ssa', 'Café.ass']);
  assert.deepEqual(films[0]!.audio.map(entry => entry.name), ['Café.mka']);
  assert.deepEqual(films[0]!.artwork, []);
  assert.deepEqual(films[1]!.audio.map(entry => entry.name), ['Café.2.flac']);
  assert.deepEqual(films[1]!.subtitles.map(caption => [caption.file.name, caption.data?.name]), [
    ['Cafe\u0301.2.fr.idx', 'Café.2.fr.SUB'], ['Café.2.en.SRT', undefined],
  ]);
  assert.deepEqual(films[1]!.comments.map(entry => entry.name), ['Café.2.xml']);
  assert.deepEqual(films[1]!.artwork.map(entry => entry.name), ['Café.2-Poster.jpg']);
  const single = mediaListing('/', [file('Poster.jpg'), file('Evening.mov')])[1]?.video;
  assert.equal(single?.artwork[0]?.name, 'Poster.jpg');
});

test('ambiguous companions stay unattached and a directory cannot smuggle an alias or a sibling', () => {
  const rows = mediaListing('/', ['Film.mkv', 'Film.2.mov', 'FILM.2.avi', 'film.2.en.srt', 'film.2.xml',
    'Film.2.dts', 'Film.idx', 'Film.sub', 'Film.Sub'].map(name => file(name)));
  for (const { video } of rows) if (video) {
    assert.deepEqual(video.subtitles, []);
    assert.deepEqual(video.audio, []);
    assert.deepEqual(video.comments, []);
  }
  for (const input of [
    [file('..')], [file('a/b')], [file('a\\b')], [file('')], [file('one'), folder('one')],
    [file('other', '/next')], [{ ...file('film.mkv'), path: 'https://other.invalid/file' }],
    [{ ...file('film.mkv'), size: Number.MAX_SAFE_INTEGER + 2 }],
  ]) assert.throws(() => mediaListing('/', input), /response/);
});

function provider(read: (path: string, signal?: AbortSignal) => Promise<readonly SourceVfsEntry[]>,
  selected: SourceVfsVideo[], expose = true, declare = true): SourcePlugin {
  return {
    manifest: { id: 'test-directory', name: 'Files', slot: 'source', version: '1.0.0',
      sourceCapabilities: declare ? ['vfs', 'playback'] : ['playback'] },
    async connect() {
      return {
        serverName: 'Server', serverId: 'server', userId: 'owner', accountKind: 'user', playable: true,
        listDirectory: read,
        ...expose && { selectVfsVideo: async (video: SourceVfsVideo) => { selected.push(video); return 'item'; } },
        details: async id => ({ id, versionId: 'edition', type: 'movie', title: 'Film', position: 0, duration: 120,
          overview: '', chapters: [], versions: [{ id: 'edition', name: 'Film', position: 0, duration: 120, chapters: [] }] }),
        prepare: async () => { throw Error('A directory read must not allocate a stream'); },
        async signOut() {},
      };
    },
  };
}
const credentials = { pluginId: 'test-directory', values: {}, deviceId: 'device' };

test('a directory-only source has no catalog requests and a sorted companion match selects the original row', async t => {
  const selected: SourceVfsVideo[] = [];
  const hub = createLibraryHub([provider(async () => [
    file('Film 10.MKV'), file('Film 2.fr.srt'), file('Film 2.mp4'), folder('Archive'), file('Photo.jpg'),
  ], selected)], '1');
  t.after(() => hub.close());
  const slot = await hub.connectSlot(credentials);
  const scope = await hub.connectionOverview();
  assert.equal(scope.landing, 'home');
  assert.deepEqual(homeSlots(scope), []);
  assert.deepEqual(homeSlots({ ...scope, locked: [slot.slotId] }).map(row => row.slotId), [slot.slotId]);
  assert.deepEqual(homeSlots({ ...scope, unavailable: [slot.slotId] }).map(row => row.slotId), [slot.slotId]);
  const page = await hub.browseFiles(slot.slotId);
  const collator = new Intl.Collator('en-US', { numeric: true, sensitivity: 'base' });
  assert.deepEqual(directoryRows(page, '', collator).map(row => row.index), [3, 2, 0, 1, 4]);
  const results = directoryRows(page, ' FR.SRT ', collator);
  assert.deepEqual(results.map(row => row.index), [2, 1]);
  const detail = await hub.openFileVideo(slot.slotId, page.revision, results[0]!.index);
  assert.equal(selected[0]?.file.name, 'Film 2.mp4');
  assert.deepEqual(videoActions(detail, { played() {}, favorite() {} }), []);
});

test('only an authorized listing can bind a video ID and a changed sidecar invalidates the displayed selection', async t => {
  const selected: SourceVfsVideo[] = [];
  let version = 'one', reverse = false;
  const hub = createLibraryHub([provider(async path => {
    if (path === '/') return [folder('Movies'), file('Private.txt')];
    assert.equal(path, '/Movies');
    const files = [file('Film.mkv', path), { ...file('Film.en.srt', path), revision: version, token: 'private' }];
    return reverse ? files.reverse() : files;
  }, selected)], '1');
  t.after(() => hub.close());
  const a = await hub.connectSlot(credentials), b = await hub.connectSlot(credentials);
  const root = await hub.browseFiles(a.slotId);
  const target = { revision: root.revision, directory: 0 };
  await assert.rejects(hub.browseFiles(b.slotId, target), /configuration-changed/);
  await assert.rejects(hub.browseFiles(a.slotId, { ...target, directory: 1 }), /forbidden/);
  const directory = await hub.browseFiles(a.slotId, target);
  assert.deepEqual(directory.trail, ['/', 'Movies']);
  assert.deepEqual(directory.entries[0]!.companions?.subtitles, ['Film.en.srt']);
  assert.ok(!JSON.stringify(directory).includes('private'));
  await assert.rejects(hub.browseFiles(a.slotId, target), /configuration-changed/);
  await assert.rejects(hub.openFileVideo(a.slotId, directory.revision, 1), /forbidden/);
  version = 'two';
  await assert.rejects(hub.openFileVideo(a.slotId, directory.revision, 0), /configuration-changed/);
  assert.equal(selected.length, 0);
  const current = await hub.browseFiles(a.slotId, { revision: directory.revision, ancestor: 1 });
  reverse = true;
  const video = await hub.openFileVideo(a.slotId, current.revision, 0);
  assert.equal(video.slotId, a.slotId);
  assert.equal(video.id, 'item');
  assert.equal(selected[0]?.subtitles[0]?.file.revision, 'two');
  assert.ok(!JSON.stringify(selected).includes('private'));
  const back = await hub.browseFiles(a.slotId, { revision: current.revision, ancestor: 0 });
  assert.deepEqual(back.trail, ['/']);
  await hub.closeFiles(a.slotId);
  await assert.rejects(hub.browseFiles(a.slotId, { revision: back.revision, directory: 0 }), /configuration-changed/);
});

test('the admin path picker and an undeclared file method confer no personal directory access', async t => {
  for (const declare of [true, false]) {
    const hub = createLibraryHub([provider(async () => { throw Error('unexpected directory request'); }, [], !declare, declare)], '1');
    t.after(() => hub.close());
    const slot = await hub.connectSlot(credentials);
    assert.ok(!slot.capabilities.includes('vfs'));
    await assert.rejects(hub.browseFiles(slot.slotId), /forbidden/);
  }
});

test('revocation cancels the provider read and discards a late directory reply', async t => {
  const opened = Promise.withResolvers<AbortSignal>(), done = Promise.withResolvers<SourceVfsEntry[]>();
  const hub = createLibraryHub([provider(async (_, signal) => { opened.resolve(signal!); return done.promise; }, [])], '1');
  t.after(() => hub.close());
  const slot = await hub.connectSlot(credentials);
  const pending = hub.browseFiles(slot.slotId);
  const signal = await opened.promise;
  await hub.release();
  assert.ok(signal.aborted);
  done.resolve([file('Film.mkv')]);
  await assert.rejects(pending, /configuration-changed/);
});
