import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import lyricLabels from '../../packages/plugins/lyric-labels.mjs';
import { downloadTask, restoreDownloadOptions } from './download-task.mjs';

async function checkSongFilter(source, id, hasLyrics) {
  const { revision, library } = await source.presentation({ television: false });
  const music = library.views.find(view => view.kind === 'music' && view.name === 'Music');
  assert.ok(music?.canFilterLyrics);
  for (const lyrics of [true, false]) {
    const page = await source.libraryPage(revision, { viewId: music.id, tab: 'songs', filters: { lyrics }, offset: 0, limit: 48 });
    assert.equal(page.entries.some(row => row.id === id), lyrics === hasLyrics, 'lyrics present: ' + lyrics);
    assert.equal(page.entries.some(row => row.title === 'Clock return'), !lyrics);
  }
}

export async function verifyLinkedLyrics(account, viewer, id, first, source = viewer) {
  await checkSongFilter(source, id, true);
  const details = await account.loadAdminState('metadata:' + id, 'form');
  const page = details.pages.find(row => row.value === 'metadata:lyrics:' + id);
  assert.ok(page, 'the audio item links to the lyric stream editor');
  const view = await account.loadAdminState(page.value, 'form');
  assert.ok(validateUiSchema(view.schema).valid);
  const fields = view.schema.sections.flatMap(section => section.fields);
  assert.equal(fields.find(field => field.id === 'line0')?.description, first);
  assert.equal(fields.find(field => field.id === 'line0')?.label, '00:00.500');
  assert.ok(fields.find(field => field.id === 'deleteLyrics')?.confirmMessage);
  for (const action of ['uploadLyrics', 'searchLyrics', 'downloadLyrics']) assert.ok(!fields.some(field => field.id === action));
  assert.equal((await viewer.lyrics(id))[0]?.text, first);
  const result = await account.performAdminAction('deleteLyrics', {}, view.baselineSnapshot);
  assert.equal(result.outcome, 'completed', result.message);
  const deadline = Date.now() + 30_000;
  while ((await viewer.lyrics(id)).length && Date.now() < deadline) await delay(250);
  assert.deepEqual(await viewer.lyrics(id), []);
  await checkSongFilter(source, id, false);
  const cleared = await account.loadAdminState(page.value, 'form');
  assert.ok(!cleared.schema.sections.some(section => section.fields.some(field => field.id === 'deleteLyrics')));
}

export async function verifyLyricGrant(t, { plugin, address, provision, account, runtime }) {
  const username = 'Lyric editor', password = randomUUID();
  const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
  const grant = enabled => provision('/Users/' + user.Id + '/Policy', { ...user.Policy, IsAdministrator: false,
    EnableAllFolders: true, EnableSubtitleManagement: false, EnableLyricManagement: enabled });
  const writes = [], privileged = [];
  const context = {
    deviceId: randomUUID(), appVersion: '1', locale: 'zh-CN',
    storage: createScopedStorage(createMemoryBackend(), 'source-mediamanager', 'lyric-access'),
    async fetch(input, init) {
      const path = new URL(input).pathname;
      if (path.endsWith('/MetadataEditor') || path.startsWith('/System/Configuration')) privileged.push(path);
      if (path.endsWith('/Lyrics') && ['POST', 'DELETE'].includes(init?.method)) writes.push(init.method);
      return fetch(input, init);
    },
  };
  await grant(true);
  await plugin.connectSource({ address, username, password }, context);
  const session = await plugin.restoreSource(context);
  t.after(() => session.signOut());
  assert.equal(session.loadAdminState, undefined);
  assert.equal(session.saveAdminState, undefined);
  async function song() {
    await session.presentation({ television: false, locale: 'zh-CN' });
    const track = (await session.browseTracks('', 0)).entries.find(row => row.title === 'Clock change');
    assert.ok(track);
    return track;
  }
  const track = await song(), page = track.metadataPage;
  assert.equal(page, 'metadata:lyrics:' + track.id);
  assert.equal(track.metadataPageLabel, lyricLabels['Manage lyrics'][1]);
  const open = () => session.loadItemAdminState(page, 'form', 'zh-CN');
  await assert.rejects(session.loadItemAdminState('metadata:' + track.id), /forbidden/);
  await assert.rejects(session.loadItemAdminState('metadata:subtitles:' + track.id), /forbidden/);
  const first = await open();
  assert.ok(validateUiSchema(first.schema).valid);
  const upload = { uploadLyrics: 'lrc:' + Buffer.from('[00:01.00]First crossing\n').toString('base64') };
  await session.performAdminAction('uploadLyrics', upload, first.baselineSnapshot);
  await runtime.metadata.drain();
  assert.equal((await account.lyrics(track.id))[0]?.text, 'First crossing');
  const saved = await open();
  await grant(false);
  await assert.rejects(session.performAdminAction('deleteLyrics', {}, saved.baselineSnapshot), /forbidden/);
  await assert.rejects(open(), /forbidden/);
  assert.equal((await song()).metadataPage, undefined);
  assert.deepEqual(writes, ['POST']);
  await grant(true);
  assert.equal((await song()).metadataPage, page);
  await session.performAdminAction('deleteLyrics', {}, (await open()).baselineSnapshot);
  await runtime.metadata.drain();
  assert.deepEqual(await account.lyrics(track.id), []);
  await grant(false);
  assert.deepEqual(writes, ['POST', 'DELETE']);
  assert.deepEqual(privileged, []);
}

async function installLyrics(t, { runtime, root }) {
  const name = 'concert-lyrics', directory = join(root, name);
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Concert Lyrics', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  const song = () => ({ format: "lrc", bytes: new TextEncoder().encode("[00:01.25]Concert opening\\n[00:03.50]The last train\\n") });',
    '  const teaser = text => ({ format: "lrc", bytes: new TextEncoder().encode("[00:01.25]" + text + "\\n") });',
    '  await context.register("lyric", { name: "Concert Lyrics", order: 10,',
    '    search(input) { return input.songName === "Clock change"',
    '      ? [{ id: "evening", providerName: "Archive", metadata: null, lyrics: teaser("Archive preview") }] : []; },',
    '    getLyrics() { throw Error("Unexpected lower-priority download"); },',
    '  });',
    '  await context.register("lyric", { name: "Concert Lyrics", order: 1,',
    '    async search(input, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (input.songName !== "Clock change") return [];',
    '      return [{ id: "evening", providerName: "Concert Lyrics", metadata: { IsSynced: true, Title: input.songName }, lyrics: teaser("Concert opening") }];',
    '    },',
    '    async getLyrics(id, { signal }) {',
    '      signal.throwIfAborted();',
    '      return id === "evening" ? song() : null;',
    '    },',
    '  });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  t.after(() => runtime.plugins.uninstall(name));
}

async function verifyLyricTask(t, account, { runtime, root, request, provision }, waitForLyrics, remove) {
  const name = 'ferry-lyrics', directory = join(root, name);
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Ferry Lyrics', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  const song = () => ({ format: "lrc", bytes: new TextEncoder().encode("[00:02.25]Harbour departure\\n") });',
    '  await context.register("lyric", { name: "Ferry Lyrics", order: 4,',
    '    search(input) {',
    '      if (!input.isAutomated || input.songName !== "Clock change") return [];',
    '      return [{ id: "evening", providerName: "Ferry Lyrics", metadata: null, lyrics: song() }];',
    '    },',
    '    getLyrics(id) { return id === "evening" ? song() : null; },',
    '  });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  t.after(() => runtime.plugins.uninstall(name));
  const library = (await account.loadAdminState('libraries')).pages.find(page => page.label === 'Music');
  assert.ok(library);
  const read = async () => (await (await request('Library/VirtualFolders')).json()).find(folder => folder.Name === 'Music');
  const original = await read();
  const field = 'options.LyricFetchers';
  const start = await downloadTask(account, runtime, 'TaskDownloadMissingLyrics');
  try {
    const view = await account.loadAdminState(library.value);
    assert.ok(validateUiSchema(view.schema).valid);
    const rows = view.values[field];
    assert.deepEqual(rows.map(row => [row.name, row.enabled]), [['Concert Lyrics', 'yes'], ['Ferry Lyrics', 'yes']]);
    const [concert, ferry] = rows;
    const preferred = await account.saveAdminState({ [field]: [ferry, concert] }, view.baselineSnapshot);
    assert.deepEqual(preferred.values[field].map(row => row.name), ['Ferry Lyrics', 'Concert Lyrics']);
    assert.deepEqual((await read()).LibraryOptions.LyricFetcherOrder, ['Ferry Lyrics', 'Concert Lyrics']);
    await start();
    await waitForLyrics([['Harbour departure', 2.25]]);
    const edited = [{ ...ferry, enabled: 'no' }, concert];
    const disabled = await account.saveAdminState({ [field]: edited }, preferred.baselineSnapshot);
    assert.deepEqual(disabled.values[field], edited);
    const { LibraryOptions } = await read();
    assert.deepEqual(LibraryOptions.DisabledLyricFetchers, ['Ferry Lyrics']);
    assert.deepEqual(LibraryOptions.PathInfos, original.LibraryOptions.PathInfos);
    await start();
    await waitForLyrics([['Harbour departure', 2.25]]);
    await remove();
    await start();
    await waitForLyrics([['Concert opening', 1.25], ['The last train', 3.5]]);
    await remove();
    const beforeDisable = await account.loadAdminState(library.value);
    await runtime.plugins.setEnabled(name, false);
    await assert.rejects(account.saveAdminState({ [field]: rows }, beforeDisable.baselineSnapshot), /configuration-changed/);
    assert.deepEqual((await read()).LibraryOptions.DisabledLyricFetchers, ['Ferry Lyrics']);
  } finally {
    await restoreDownloadOptions({ request, provision }, original, ['LyricFetcherOrder', 'DisabledLyricFetchers']);
  }
}

export async function verifyLyrics(t, account, server) {
  const track = (await account.browseTracks('', 0)).entries.find(row => row.title === 'Clock change');
  assert.ok(track, 'scanned audio item');
  const id = track.id;
  assert.equal(track.metadataPage, 'metadata:' + id);
  const details = await account.loadAdminState(track.metadataPage, 'form');
  const page = details.pages.find(row => row.value === 'metadata:lyrics:' + id);
  assert.ok(page, 'a song links to lyric management');
  async function open() {
    const view = await account.loadAdminState(page.value, 'form');
    assert.ok(validateUiSchema(view.schema).valid);
    const fields = view.schema.sections.flatMap(section => section.fields);
    return {
      field: key => fields.find(row => row.id === key),
      async act(key, values = {}) {
        assert.ok(fields.some(row => row.id === key), key);
        const result = await account.performAdminAction(key, values, view.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
      },
    };
  }
  async function waitForLyrics(expected) {
    const deadline = Date.now() + 60_000;
    do {
      const lines = (await account.lyrics(id)).filter(line => line.text.trim()).map(({ text, start }) => [text, start]);
      if (lines.length === expected.length || Date.now() >= deadline) return assert.deepEqual(lines, expected);
      await delay(500);
    } while (true);
  }
  async function remove() {
    await (await open()).act('deleteLyrics');
    await waitForLyrics([]);
    if (server) assert.deepEqual(await server.emby.lyrics(id), []);
    assert.equal((await open()).field('deleteLyrics'), undefined);
  }
  assert.deepEqual(await account.lyrics(id), []);
  await (await open()).act('searchLyrics');
  const empty = await open();
  assert.ok(empty.field('emptyMatches'));
  await empty.act('currentLyrics');
  const first = server ? 'Evening <begins> &amp; ends' : 'Evening begins';
  const bytes = Buffer.from('[00:00.50]' + first + '\r\n[00:02.30]The train is here\r\n');
  await (await open()).act('uploadLyrics', { uploadLyrics: 'lrc:' + bytes.toString('base64') });
  await waitForLyrics([[first, 0.5], ['The train is here', 2.3]]);
  const uploaded = await open();
  assert.equal(uploaded.field('line0').label, '00:00.500');
  assert.equal(uploaded.field('line1').description, 'The train is here');
  if (server) {
    const alternate = await server.emby.lyrics(id);
    assert.deepEqual(alternate.map(({ text, start }) => [text, start]), [[first, 0.5], ['The train is here', 2.3]]);
    assert.equal(alternate[0].end, 2.3);
    await checkSongFilter(account, id, true);
    await verifyLinkedLyrics(server.emby.admin, server.emby, id, first, server.emby.presentation);
    await waitForLyrics([]);
    await checkSongFilter(account, id, false);
  } else {
    await remove();
    return;
  }
  const enhanced = Buffer.from('[00:01.00]<00:01.00>North <00:01.75>bound<00:02.30>\n');
  await (await open()).act('uploadLyrics', { uploadLyrics: 'elrc:' + enhanced.toString('base64') });
  await waitForLyrics([['North bound', 1]]);
  const [line] = await account.lyrics(id);
  assert.deepEqual(line.cues.map(({ start }) => start), [1, 1.75]);
  assert.match((await open()).field('line0').description, /00:01\.750–00:02\.300 bound/);
  assert.deepEqual((await server.emby.lyrics(id)).map(({ text, start }) => [text, start]), [['North bound', 1]]);
  await remove();
  await installLyrics(t, server);
  await (await open()).act('searchLyrics');
  const results = await open();
  assert.match(results.field('match0').label, /Concert Lyrics/);
  assert.match(results.field('match0').label, /Archive/);
  assert.equal(results.field('match1'), undefined);
  await results.act('previewLyrics0');
  const preview = await open();
  assert.equal(preview.field('line0').label, '00:01.250');
  assert.equal(preview.field('line1').description, 'The last train');
  assert.deepEqual(await account.lyrics(id), []);
  await preview.act('downloadLyrics');
  await waitForLyrics([['Concert opening', 1.25], ['The last train', 3.5]]);
  await remove();
  await t.test('library provider order and exclusions control the missing lyrics task without overwriting existing lines',
    child => verifyLyricTask(child, account, server, waitForLyrics, remove));
  await server.runtime.plugins.setEnabled('concert-lyrics', false);
  await (await open()).act('searchLyrics');
  assert.ok((await open()).field('emptyMatches'));
}
