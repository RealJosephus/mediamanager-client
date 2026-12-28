import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createMemoryBackend, createScopedStorage, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { readRemoteSubtitle } from '../../packages/libmedia-custom/src/remote-subtitle.ts';
import { parseSami, samiStates } from '../../packages/libmedia-custom/src/sami.ts';
import { documentText } from '../../packages/libmedia-custom/src/document-text.ts';
import subtitleLabels from '../../packages/plugins/subtitle-labels.mjs';
import { downloadTask, restoreDownloadOptions } from './download-task.mjs';

export const subtitleSample = '1\r\n00:00:01,000 --> 00:00:04,000\r\nAt the observatory\r\n\r\n';

export async function verifySamiDocument(t, { editor, viewer, id, read, types, extension }) {
  const page = 'metadata:subtitles:' + id;
  const open = () => editor.loadAdminState(page, 'form');
  const before = await open();
  const script = '<SAMI>\r\n<HEAD><STYLE><!-- .ENCC {Name: English; lang:en} .FRCC {Name: French; lang:fr} --></STYLE></HEAD>\r\n'
    + '<BODY>\r\n<SYNC Start=1000><P Class=ENCC>Opening</P><P Class=FRCC>Ouverture</P>\r\n'
    + '<SYNC Start=3000><P Class=ENCC>&nbsp;</P><P Class=FRCC>Encore</P>\r\n'
    + '<SYNC Start=5000><P Class=ENCC>&nbsp;</P><P Class=FRCC>&nbsp;</P>\r\n</BODY></SAMI>';
  assert.equal((await editor.performAdminAction('uploadSubtitle', {
    subtitleLanguage: 'eng', forced: false, hearingImpaired: false,
    uploadSubtitle: extension + ':' + Buffer.from(script).toString('base64'),
  }, before.baselineSnapshot)).outcome, 'completed');
  const [track] = await externalTracks(read, id, 1);
  try {
    const stream = await viewer.prepare(id, 0, types, true, { mediaSourceId: id, subtitleStreamIndex: track.Index });
    try {
      const offered = stream.externalSubtitles.find(entry => entry.index === track.Index);
      t.diagnostic(JSON.stringify({ extension, codec: track.Codec, selected: stream.subtitleIndex, format: offered?.format,
        route: offered && new URL(offered.url).pathname.split('/').pop() }));
      assert.equal(stream.subtitleIndex, track.Index);
      assert.equal(offered?.format, 'sami');
      const file = await readRemoteSubtitle(offered.url, offered.format, t.signal, stream.rangeHeaders);
      const doc = parseSami(await documentText(file, true, t.signal));
      assert.deepEqual(doc.tracks.map(channel => channel.language), ['en', 'fr']);
      const english = samiStates(doc, 'encc'), french = samiStates(doc, 'frcc');
      assert.deepEqual(english.times, [1000, 3000, 5000]);
      assert.deepEqual(french.times, english.times);
      assert.deepEqual(english.states.map(lines => lines.flatMap(line => line.children)), [['Opening'], [], []]);
      assert.deepEqual(french.states.map(lines => lines.flatMap(line => line.children)), [['Ouverture'], ['Encore'], []]);
    } finally { await viewer.update(stream.id, 'stop', 0, true); }
  } finally {
    assert.equal((await editor.performAdminAction('removeTrack' + track.Index, {}, (await open()).baselineSnapshot)).outcome, 'completed');
    await externalTracks(read, id, 0);
  }
}

export async function verifySubtitleGrant(t, { kind, plugin, linked, address, provision, account, id, read }) {
  const username = 'Caption editor', password = randomUUID();
  const user = await (await provision('/Users/New', { Name: username, Password: password })).json();
  const grant = enabled => provision('/Users/' + user.Id + '/Policy', { ...user.Policy, IsAdministrator: false,
    EnableAllFolders: true, EnableSubtitleManagement: enabled });
  await grant(true);
  const writes = [], privileged = [];
  const context = {
    deviceId: randomUUID(), appVersion: '1', locale: 'zh-CN',
    storage: createScopedStorage(createMemoryBackend(), 'source-' + kind, 'captions'),
    async fetch(input, init) {
      const path = new URL(input).pathname;
      if (path.endsWith('/MetadataEditor') || path.includes('/System/Configuration')) privileged.push(path);
      if (path.includes('/Subtitles') && init?.method !== 'GET' && init?.method) writes.push([init.method, path]);
      return fetch(input, init);
    },
  };
  await plugin.connectSource({ address, username, password }, context);
  const session = await plugin.restoreSource(context);
  t.after(() => session.signOut());
  assert.equal(session.loadAdminState, undefined);
  assert.equal(session.saveAdminState, undefined);
  await session.presentation({ television: false, locale: 'zh-CN' });
  const movie = await session.details(id);
  const page = 'metadata:subtitles:' + id;
  assert.equal(movie.metadataPage, page);
  assert.equal(movie.metadataPageLabel, subtitleLabels['Manage subtitles'][1]);
  await assert.rejects(session.loadItemAdminState('metadata:' + id), /forbidden/);
  const open = () => session.loadItemAdminState(page, 'form', 'zh-CN');
  const first = await open();
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal((await session.performAdminAction('searchSubtitles', {
    queryLanguage: 'eng', exactMatch: false, queryForced: 'any', queryImpaired: 'any',
  }, first.baselineSnapshot)).outcome, 'completed');
  const result = await open();
  assert.ok(result.schema.sections.some(section => section.fields.some(field => field.id === 'emptyResults')));
  const payload = { subtitleLanguage: 'eng', forced: false, hearingImpaired: false,
    uploadSubtitle: 'srt:' + Buffer.from(subtitleSample).toString('base64') };
  assert.equal((await session.performAdminAction('uploadSubtitle', payload, result.baselineSnapshot)).outcome, 'completed');
  const [track] = await externalTracks(read, id, 1);
  const updated = await open();
  const fields = updated.schema.sections.flatMap(section => section.fields);
  assert.ok(fields.some(field => field.id === 'track' + track.Index));
  assert.ok(!fields.some(field => field.id.startsWith('removeTrack')));
  await assert.rejects(session.performAdminAction('removeTrack' + track.Index, {}, updated.baselineSnapshot));
  let checkRevoked;
  if (linked) {
    const otherContext = { ...context, deviceId: randomUUID(), storage: createScopedStorage(createMemoryBackend(), 'source-emby', 'captions') };
    await linked.connectSource({ address, username, password }, otherContext);
    const other = await linked.restoreSource(otherContext);
    t.after(() => other.signOut());
    assert.equal(other.loadAdminState, undefined);
    await other.presentation({ television: false, locale: 'zh-CN' });
    assert.equal((await other.details(id)).metadataPage, page);
    const openLinked = () => other.loadItemAdminState(page, 'form', 'zh-CN');
    const view = await openLinked();
    assert.ok(validateUiSchema(view.schema).valid);
    const ids = view.schema.sections.flatMap(section => section.fields.map(field => field.id));
    assert.ok(ids.includes('track' + track.Index) && ids.includes('searchSubtitles'));
    assert.ok(!ids.includes('uploadSubtitle') && !ids.some(key => key.startsWith('removeTrack')));
    const search = state => other.performAdminAction('searchSubtitles', {
      queryLanguage: 'eng', exactMatch: false, queryForced: 'yes', queryImpaired: 'any',
    }, state.baselineSnapshot);
    assert.equal((await search(view)).outcome, 'completed');
    const results = await openLinked();
    assert.ok(results.schema.sections.some(section => section.fields.some(field => field.id === 'emptyResults')));
    checkRevoked = async () => {
      await assert.rejects(search(results), /forbidden/);
      await assert.rejects(openLinked(), /forbidden/);
      await other.presentation({ television: false });
      assert.equal((await other.details(id)).metadataPage, undefined);
    };
  }
  await grant(false);
  await checkRevoked?.();
  await assert.rejects(session.performAdminAction('uploadSubtitle', payload, updated.baselineSnapshot), /forbidden/);
  await assert.rejects(open(), /forbidden/);
  await session.presentation({ television: false });
  assert.equal((await session.details(id)).metadataPage, undefined);
  assert.deepEqual(privileged, []);
  assert.deepEqual(writes, [['POST', '/Videos/' + id + '/Subtitles']]);
  const elevated = await account.loadAdminState(page, 'form');
  assert.equal((await account.performAdminAction('removeTrack' + track.Index, {}, elevated.baselineSnapshot)).outcome, 'completed');
  await externalTracks(read, id, 0);
}

async function editSubtitlePermissions(owner, userId, download, remove) {
  const page = 'user:' + userId;
  const capture = () => owner.loadAdminState(page, 'form', 'en-US');
  const state = await capture();
  const fields = state.schema.sections.find(group => group.id === 'policy.').fields;
  const read = 'policy.EnableSubtitleDownloading', erase = 'policy.EnableSubtitleManagement';
  for (const [id, label] of [[read, 'Allow subtitle downloads'], [erase, 'Allow subtitle deletion']]) {
    const field = fields.find(entry => entry.id === id);
    assert.equal(field.kind, 'switch');
    assert.equal(field.label, label);
    assert.equal(field.labelKey, undefined);
  }
  const edits = { [read]: download, [erase]: remove };
  const lyric = 'policy.EnableLyricManagement';
  if (state.values[lyric] === 'choose') edits[lyric] = 'deny';
  const saved = await owner.saveAdminState(edits, state.baselineSnapshot);
  for (const value of [saved.values, (await capture()).values]) {
    assert.deepEqual([value[read], value[erase], value['policy.IsAdministrator']], [download, remove, false]);
  }
}

export async function verifyLinkedSubtitleGrants(t, { admin, owner, plugin, address, id }) {
  const username = 'Caption delegate';
  const user = await (await admin('Users/New', 'POST', { Name: username })).json();
  const path = 'Users/' + user.Id, page = 'metadata:subtitles:' + id;
  const reads = [], writes = [];
  const context = {
    deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
    storage: createScopedStorage(createMemoryBackend(), 'source-emby', 'caption-delegate'),
    async fetch(input, init) {
      const url = new URL(input);
      if (url.pathname.includes('/Subtitles')) {
        if ((init?.method ?? 'GET') === 'GET') reads.push(url);
        else writes.push(url.pathname);
      }
      assert.ok(!url.pathname.endsWith('/MetadataEditor'));
      return fetch(input, init);
    },
  };
  async function grant(download, remove) {
    await editSubtitlePermissions(owner, user.Id, download, remove);
    const { Policy } = await (await admin(path)).json();
    assert.deepEqual([Policy.IsAdministrator, Policy.EnableSubtitleDownloading, Policy.EnableSubtitleManagement], [false, download, remove]);
  }
  const current = await (await admin(path)).json();
  await admin(path + '/Policy', 'POST', { ...current.Policy, IsAdministrator: false, EnableAllFolders: true,
    EnableContentDeletion: false, EnableContentDeletionFromFolders: [], EnableSubtitleDownloading: false, EnableSubtitleManagement: false });
  await grant(true, false);
  await plugin.connectSource({ address, username, password: '' }, context);
  const session = await plugin.restoreSource(context);
  t.after(() => session.signOut());
  assert.equal(session.loadAdminState, undefined);
  const fields = state => state.schema.sections.flatMap(section => section.fields.map(field => field.id));
  const open = () => session.loadItemAdminState(page, 'form');
  const act = (view, key, values) => session.performAdminAction(key, values, view.baselineSnapshot);
  const query = { queryLanguage: 'eng', exactMatch: true, queryForced: 'yes', queryImpaired: 'any' };
  await session.presentation({ television: false });
  assert.equal((await session.details(id)).metadataPage, page);
  await assert.rejects(session.loadItemAdminState('metadata:' + id), /forbidden/);
  const first = await open();
  assert.ok(validateUiSchema(first.schema).valid);
  assert.ok(fields(first).includes('searchSubtitles'));
  assert.ok(!fields(first).some(name => name === 'uploadSubtitle' || name.startsWith('removeTrack')));
  assert.equal((await act(first, 'searchSubtitles', query)).outcome, 'completed');
  const results = await open();
  assert.ok(fields(results).includes('emptyResults'));
  assert.equal(reads.length, 1);
  assert.equal(reads[0].searchParams.get('IsForced'), 'true');
  assert.ok(reads[0].searchParams.get('MediaSourceId'));
  await grant(false, true);
  await assert.rejects(act(results, 'searchSubtitles', query), /forbidden/);
  const removal = await open();
  assert.ok(!fields(removal).includes('searchSubtitles'));
  const remove = fields(removal).find(name => name.startsWith('removeTrack'));
  assert.ok(remove);
  await grant(false, false);
  await assert.rejects(act(removal, remove, {}), /forbidden/);
  await assert.rejects(open(), /forbidden/);
  await session.presentation({ television: false });
  assert.equal((await session.details(id)).metadataPage, undefined);
  const restricted = await plugin.restoreSource(context);
  assert.equal(restricted.loadItemAdminState, undefined);
  assert.equal(restricted.performAdminAction, undefined);
  assert.deepEqual(writes, []);
}

async function externalTracks(read, sourceId, count) {
  const deadline = Date.now() + 60_000;
  do {
    const current = (await read()).MediaSources.find(source => source.Id === sourceId);
    assert.ok(current);
    const rows = current.MediaStreams.filter(track => track.Type === 'Subtitle' && track.IsExternal);
    if (rows.length === count) return rows;
    await delay(500);
  } while (Date.now() < deadline);
  assert.fail('Expected ' + count + ' external subtitle tracks after refresh');
}

export async function verifySubtitleProvider(t, { runtime, root, id, read, request, provision, manager, emby,
  address, connectLinked, restoreLinked }) {
  const directory = join(root, 'caption-provider'), name = 'observatory-captions';
  const film = (await read()).Name;
  assert.ok(film);
  const page = 'metadata:subtitles:' + id, query = { queryLanguage: 'jpn', exactMatch: true, queryForced: 'no', queryImpaired: 'yes' };
  const bytes = Buffer.from(subtitleSample);
  let downloads = 0, concurrentFailure;
  const origin = createServer(async (req, res) => {
    if (req.url !== '/evening.srt') return res.writeHead(404).end();
    try {
      if (++downloads === 1) {
        // Change only the subtitle list while the provider is fetching its bytes.
        // A write lock held for the whole download would deadlock this request.
        await provision('/Videos/' + id + '/Subtitles', { Language: 'fra', Format: 'srt',
          IsForced: false, IsHearingImpaired: false, Data: Buffer.from(subtitleSample.replace('observatory', 'pier')).toString('base64') });
        await runtime.metadata.drain();
        await externalTracks(read, id, 1);
      }
      res.writeHead(200, { 'Content-Type': 'application/x-subrip' }).end(bytes);
    } catch (error) {
      concurrentFailure = error;
      res.writeHead(500).end();
    }
  });
  origin.listen(0, '127.0.0.1');
  await once(origin, 'listening');
  t.after(() => new Promise(resolve => origin.close(resolve)));
  const url = 'http://127.0.0.1:' + origin.address().port + '/evening.srt';
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Observatory Captions', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  await context.register("subtitle", { name: "Observatory Captions", supportedMediaTypes: ["Movie"],',
    '    async search(request, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (request.IsAutomated && request.Name !== ' + JSON.stringify(film) + ') return [];',
    '      if (request.TwoLetterISOLanguageName !== "ja" || !request.IsPerfectMatch) return [];',
    '      return [{ id: "evening", Name: "Evening edition", Format: "srt", IsHashMatch: true,',
    '        ThreeLetterISOLanguageName: "jpn", Forced: false, HearingImpaired: true },',
    '        { id: "forced", Name: "Signs", Format: "srt", IsHashMatch: true, Forced: true, HearingImpaired: true },',
    '        { id: "unmarked", Name: "Unmarked", Format: "srt", IsHashMatch: true, Forced: false }];',
    '    },',
    '    async getSubtitles(id, { signal }) {',
    '      if (id !== "evening") throw Error("Unknown track");',
    '      const response = await fetch(' + JSON.stringify(url) + ', { signal });',
    '      if (!response.ok) throw Error("Subtitle download failed");',
    '      return { bytes: new Uint8Array(await response.arrayBuffer()), format: "srt", language: "ja", hearingImpaired: true };',
    '    },',
    '  });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  t.after(() => runtime.plugins.uninstall(name));
  const action = (client, state, key, values = query) => client.performAdminAction(key, values, state.baselineSnapshot);
  async function search(client) {
    await action(client, await client.loadAdminState(page, 'form'), 'searchSubtitles');
    const result = await client.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(result.schema).valid);
    return result;
  }
  async function download(client) {
    const result = await search(client);
    const matches = result.schema.sections.flatMap(section => section.fields).filter(field => field.id.startsWith('match'));
    assert.equal(matches.length, 1);
    const [match] = matches;
    assert.match(match.label, /Observatory Captions.*Evening edition/);
    assert.match(match.description, /Hearing impaired/);
    return action(client, result, 'downloadSubtitle0');
  }
  async function verify(client, language, content) {
    const [track] = await externalTracks(read, id, 1);
    assert.equal(track.Language, language);
    const stream = await request('Videos/' + id + '/' + id + '/Subtitles/' + track.Index + '/Stream.srt');
    assert.match(await stream.text(), content);
    const updated = await client.loadAdminState(page, 'form');
    await action(client, updated, 'removeTrack' + track.Index, {});
    await externalTracks(read, id, 0);
  }
  await assert.rejects(download(manager), /configuration-changed/);
  if (concurrentFailure) throw concurrentFailure;
  assert.equal(downloads, 1);
  await verify(manager, 'fra', /At the pier/);
  for (const client of [manager, emby]) {
    const found = await search(client);
    await action(client, found, 'previewSubtitle0');
    const preview = await client.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(preview.schema).valid);
    const rows = preview.schema.sections.flatMap(section => section.fields);
    assert.equal(rows.find(field => field.id === 'line2').description, 'At the observatory');
    assert.doesNotMatch(JSON.stringify(preview), /_evening|evening\.srt/);
    await externalTracks(read, id, 0);
    assert.equal((await action(client, preview, 'downloadSubtitle0')).outcome, 'completed');
    await verify(client, 'jpn', /At the observatory/);
  }
  assert.equal(downloads, 5);
  await t.test('a delegated Emby account can preview and download, then remove only after a policy change', async child => {
    const username = 'Subtitle delegate', password = randomUUID();
    const user = await (await provision('/emby/Users/New', { Name: username, Password: password })).json();
    await provision('/emby/Users/' + user.Id + '/Policy', {
      ...user.Policy, IsAdministrator: false, EnableAllFolders: true, EnableContentDeletion: false,
      EnableSubtitleDownloading: false, EnableSubtitleManagement: false,
    });
    const grant = (download, remove) => editSubtitlePermissions(emby, user.Id, download, remove);
    const account = () => manager.loadAdminState('user:' + user.Id, 'form', 'en-US');
    const allow = 'policy.EnableEmbySubtitleDownloading', erase = 'policy.EnableEmbySubtitleDeletion';
    const rights = state => [state.values[allow], state.values[erase], state.values['policy.EnableSubtitleManagement']];
    const form = await account();
    assert.ok(validateUiSchema(form.schema).valid);
    assert.deepEqual(rights(form), [false, false, false]);
    const enabled = await manager.saveAdminState({ [allow]: true }, form.baselineSnapshot);
    assert.deepEqual(rights(enabled), [true, false, false]);
    const context = { deviceId: randomUUID(), appVersion: '1', locale: 'en-US',
      storage: createScopedStorage(createMemoryBackend(), 'source-emby', 'provider-delegate'),
      async fetch(url, init) {
        assert.ok(!new URL(url).pathname.endsWith('/MetadataEditor'));
        return fetch(url, init);
      } };
    await connectLinked({ address, username, password }, context);
    const session = await restoreLinked(context);
    child.after(() => session.signOut());
    assert.equal(session.loadAdminState, undefined);
    const open = () => session.loadItemAdminState(page, 'form');
    const fields = view => view.schema.sections.flatMap(section => section.fields);
    const initial = await open();
    assert.ok(!fields(initial).some(field => field.id === 'uploadSubtitle'));
    await action(session, initial, 'searchSubtitles');
    await action(session, await open(), 'previewSubtitle0');
    const preview = await open();
    assert.equal(fields(preview).find(field => field.id === 'line2').description, 'At the observatory');
    await externalTracks(read, id, 0);
    await action(session, preview, 'downloadSubtitle0');
    const [track] = await externalTracks(read, id, 1);
    assert.equal(track.Language, 'jpn');
    const file = 'Videos/' + id + '/' + id + '/Subtitles/' + track.Index + '/Stream.srt';
    assert.match(await (await request(file)).text(), /At the observatory/);
    const downloaded = await open();
    const remove = 'removeTrack' + track.Index;
    assert.ok(!fields(downloaded).some(field => field.id === remove));
    await grant(false, true);
    await assert.rejects(manager.saveAdminState({ [allow]: false }, enabled.baselineSnapshot), /configuration-changed/);
    assert.deepEqual(rights(await account()), [false, true, false]);
    await assert.rejects(action(session, downloaded, 'searchSubtitles'), /forbidden/);
    const removal = await open();
    assert.ok(fields(removal).some(field => field.id === remove));
    assert.ok(!fields(removal).some(field => field.id === 'searchSubtitles'));
    await grant(false, false);
    await assert.rejects(action(session, removal, remove, {}), /forbidden/);
    assert.match(await (await request(file)).text(), /At the observatory/);
    assert.deepEqual(rights(await manager.saveAdminState({ [erase]: true }, (await account()).baselineSnapshot)), [false, true, false]);
    assert.equal((await action(session, await open(), remove, {})).outcome, 'completed');
    await externalTracks(read, id, 0);
    await grant(false, false);
    await assert.rejects(open(), /forbidden/);
    assert.deepEqual(rights(await account()), [false, false, false]);
    assert.equal(downloads, 7);
  });
  await t.test('subtitle language and provider selection apply to both scheduled downloads and a full movie refresh', async () => {
    const library = (await manager.loadAdminState('libraries')).pages.find(page => page.label === 'Movies');
    assert.ok(library);
    const start = await downloadTask(manager, runtime, 'TaskDownloadMissingSubtitles');
    const original = (await (await request('Library/VirtualFolders')).json()).find(folder => folder.Name === 'Movies');
    const field = 'options.SubtitleFetchers', languages = 'options.SubtitleDownloadLanguages';
    const options = await manager.loadAdminState(library.value);
    const rows = options.values[field];
    assert.deepEqual(rows.map(row => [row.name, row.enabled]), [['Observatory Captions', 'yes']]);
    const refresh = () => runtime.metadata.refresh(id, { MetadataRefreshMode: 'FullRefresh', ImageRefreshMode: 'None' });
    try {
      const active = await manager.saveAdminState({ [languages]: ['jpn'] }, options.baselineSnapshot);
      assert.deepEqual(active.values[languages], ['jpn']);
      await start();
      const [track] = await externalTracks(read, id, 1);
      assert.equal(track.Language, 'jpn');
      assert.equal(track.IsHearingImpaired, true);
      await start();
      assert.equal(downloads, 8, 'The same subtitle is never fetched twice');
      const off = await manager.saveAdminState({ [field]: [{ ...rows[0], enabled: 'no' }] }, active.baselineSnapshot);
      assert.equal(off.values[field][0].enabled, 'no');
      await verify(manager, 'jpn', /At the observatory/);
      await refresh();
      await start();
      assert.equal(downloads, 8);
      await externalTracks(read, id, 0);
      await manager.saveAdminState({ [field]: rows }, off.baselineSnapshot);
      await refresh();
      assert.equal(downloads, 9);
      const updated = (await read()).MediaSources.find(source => source.Id === id);
      assert.deepEqual(updated.MediaStreams.filter(row => row.Type === 'Subtitle' && row.IsExternal)
        .map(row => [row.Language, row.IsHearingImpaired]), [['jpn', true]]);
    } finally {
      await restoreDownloadOptions({ request, provision }, original,
        ['SubtitleDownloadLanguages', 'SubtitleFetcherOrder', 'DisabledSubtitleFetchers']);
    }
    await verify(manager, 'jpn', /At the observatory/);
  });
  await runtime.plugins.setEnabled(name, false);
  const disabled = await search(manager);
  assert.ok(disabled.schema.sections.some(section => section.fields.some(field => field.id === 'emptyResults')));
}

export async function verifySubtitles(t, account, kind, id, read, request) {
  const item = await read();
  const sources = item.MediaSources;
  assert.equal(sources.length, 1);
  const sourceId = sources[0].Id;
  t.diagnostic(JSON.stringify({ kind, sourceId, id, fields: Object.keys(sources[0]).sort() }));
  const main = await account.loadAdminState('metadata:' + id, 'form');
  const link = main.pages.find(page => page.value === 'metadata:subtitles:' + id);
  assert.ok(link);
  const open = async () => {
    const view = await account.loadAdminState(link.value, 'form');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.ok(!item.Path || !JSON.stringify(view).includes(item.Path));
    return view;
  };
  const tracks = count => externalTracks(read, sourceId, count);
  const fields = state => state.schema.sections.flatMap(section => section.fields);
  const act = (state, action, values) => account.performAdminAction(action, values, state.baselineSnapshot);
  const search = await open();
  const languages = fields(search).find(field => field.id === 'queryLanguage').options;
  assert.ok(languages.some(option => option.value === 'eng'));
  assert.equal((await act(search, 'searchSubtitles', { queryLanguage: 'eng', exactMatch: true,
    queryForced: 'any', queryImpaired: 'any' })).outcome, 'completed');
  const result = await open();
  assert.ok(fields(result).some(field => field.id === 'emptyResults'));
  assert.equal(result.values.exactMatch, true);
  if (kind === 'emby') {
    // Emby exposes remote downloads and removal. The real file was scanned
    // with the video so deletion can be exercised without an upload route.
    assert.ok(!fields(result).some(field => field.id === 'uploadSubtitle'));
  } else {
    await tracks(0);
    const upload = fields(result).find(field => field.id === 'uploadSubtitle');
    assert.equal(upload.attachment, 'file');
    assert.ok(upload.extensions.includes('srt'));
    assert.equal((await act(result, 'uploadSubtitle', {
      subtitleLanguage: 'eng', forced: true, hearingImpaired: true,
      uploadSubtitle: 'srt:' + Buffer.from(subtitleSample).toString('base64'),
    })).outcome, 'completed');
  }
  const [track] = await tracks(1);
  t.diagnostic(JSON.stringify({ index: track.Index, language: track.Language, forced: track.IsForced,
    hearingImpaired: track.IsHearingImpaired, codec: track.Codec }));
  // Emby normalizes the ISO 639-2 sidecar suffix to an ISO 639-1 stream language.
  assert.equal(track.Language, kind === 'emby' ? 'en' : 'eng');
  if (kind !== 'emby') {
    assert.equal(track.IsForced, true);
    assert.equal(track.IsHearingImpaired, true);
  }
  const stream = await request('Videos/' + id + '/' + sourceId + '/Subtitles/' + track.Index + '/Stream.srt');
  assert.match(await stream.text(), /At the observatory/);
  const after = await open();
  const remove = 'removeTrack' + track.Index;
  assert.ok(fields(after).some(field => field.id === remove));
  assert.equal((await act(after, remove, {})).outcome, 'completed');
  await tracks(0);
  assert.ok(fields(await open()).some(field => field.id === 'emptyTracks'));
}
