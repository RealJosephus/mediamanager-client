import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

export async function verifyFolderClassification(account, id, request) {
  const path = 'Items/' + id;
  const read = async () => {
    const reply = await request(path + '/MetadataEditor', 'GET');
    assert.equal(reply.status, 200);
    return reply.json();
  };
  const set = async type => {
    const reply = await request(path + '/ContentType?' + new URLSearchParams({ ContentType: type }), 'POST');
    assert.equal(reply.status, 204);
  };
  const current = async () => (await read()).ContentType ?? '';
  assert.equal(await current(), '');
  // The movies library has a fixed root type. The server offers the override
  // controls on that path only while an explicit classification exists.
  await set('tvshows');
  try {
    for (const [before, after] of [['tvshows', 'movies'], ['movies', '']]) {
      assert.equal(await current(), before);
      const state = await account.loadAdminState('metadata:' + id, 'form');
      assert.ok(validateUiSchema(state.schema).valid);
      assert.equal(state.values.folderType, before);
      const field = state.schema.sections.flatMap(section => section.fields).find(row => row.id === 'folderType');
      assert.ok(field.options.some(choice => choice.value === after));
      const result = await account.performAdminAction('setFolderType', { folderType: after }, state.baselineSnapshot);
      assert.equal(result.outcome, 'completed');
      assert.equal(await current(), after);
    }
    const restored = await account.loadAdminState('metadata:' + id, 'form');
    assert.equal(restored.values.folderType ?? '', '');
  } finally {
    if (await current()) await set('');
  }
}

export async function verifyIdentification(t, account, id, server) {
  const page = 'metadata:identify:' + id;
  const main = await account.loadAdminState('metadata:' + id, 'form');
  assert.ok(main.pages.some(row => row.value === page));
  const open = async () => {
    const state = await account.loadAdminState(page, 'form');
    assert.ok(validateUiSchema(state.schema).valid);
    const fields = state.schema.sections.flatMap(section => section.fields);
    return {
      field: key => fields.find(field => field.id === key),
      async act(key, values = state.values) {
        assert.ok(fields.some(field => field.id === key), key);
        const result = await account.performAdminAction(key, values, state.baselineSnapshot);
        assert.equal(result.outcome, 'completed');
      },
      values: state.values,
    };
  };
  const form = await open();
  assert.ok(form.field('lookupName') && form.field('lookupYear'));
  const editors = main.schema.sections.flatMap(section => section.fields);
  const providerLabels = new Map(editors.filter(field => field.id.startsWith('provider:'))
    .map(field => [field.id.slice('provider:'.length), field.label]));
  for (const key of ['imdb', 'tmdb', 'tmdbcollection']) {
    const field = form.field('lookup:' + key);
    if (field) assert.equal(field.label, providerLabels.get(key));
  }
  if (server) assert.equal(form.field('lookup:imdb').label, 'IMDb');
  if (form.field('lookup:tmdb') && form.field('lookup:tmdbcollection')) {
    assert.notEqual(form.field('lookup:tmdb').label, form.field('lookup:tmdbcollection').label);
  }
  await form.act('findMetadata', { ...form.values, lookupName: 'Observatory fixture without a catalog match', lookupYear: 2026 });
  const empty = await open();
  assert.ok(empty.field('emptyMatches') || empty.field('candidate0'));
  if (!server) return;
  const { runtime, root, read } = server;
  const name = 'concert-identification', directory = join(root, name);
  await mkdir(directory);
  await writeFile(join(directory, 'package.json'), JSON.stringify({
    name, version: '1.0.0', license: 'GPL-3.0-only', type: 'module',
    mediamanager: { id: name, name: 'Concert Catalog', entry: 'index.js' },
  }));
  await writeFile(join(directory, 'index.js'), [
    'export async function activate(context) {',
    '  await context.register("metadata", { id: context.id, name: "Concert Catalog", providers: [{',
    '    id: "concert-movie", name: "Concert Catalog", kind: "remote", itemTypes: ["Movie"],',
    '    async search(lookup, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (lookup.Name !== "Evening concert" || lookup.Year !== 2026) return [];',
    '      return [{ Name: "Evening concert", ProductionYear: 2026, ProviderIds: { Imdb: "tt0000510" } }];',
    '    },',
    '    async getMetadata(lookup, { signal }) {',
    '      signal.throwIfAborted();',
    '      if (lookup.ProviderIds.Imdb !== "tt0000510") return { HasMetadata: false };',
    '      return { HasMetadata: true, Item: { Type: "Movie", Name: "Evening concert", ProductionYear: 2026,',
    '        ProviderIds: { Imdb: "tt0000510" }, Overview: "Recorded in the restored hall." } };',
    '    },',
    '  }] });',
    '}',
  ].join('\n'));
  assert.equal((await runtime.plugins.install(directory)).status, 'active');
  t.after(() => runtime.plugins.uninstall(name));
  await empty.act('reviseLookup');
  const update = await open();
  await update.act('findMetadata', { ...update.values, lookupName: 'Evening concert', lookupYear: 2026 });
  const result = await open();
  assert.match(result.field('candidate0').label, /Concert Catalog/);
  await result.act('selectMatch0');
  const match = await open();
  assert.notEqual((await read()).Name, 'Evening concert');
  await match.act('applyMatch', { replaceImages: false });
  const after = await read();
  assert.equal(after.Name, 'Evening concert');
  assert.equal(after.ProviderIds.Imdb, 'tt0000510');
  assert.equal(after.Overview, 'Recorded in the restored hall.');
  await runtime.plugins.setEnabled(name, false);
  const refresh = await open();
  await refresh.act('findMetadata', { ...refresh.values, lookupName: 'Evening concert', lookupYear: 2026 });
  assert.ok((await open()).field('emptyMatches'));
}

export async function verifyMetadata(t, source, kind, id, read, inspectSaved) {
  const model = await source.presentation({ television: false });
  assert.equal(model.administrator, true);
  const detail = await source.details(id);
  const page = detail.metadataPage;
  assert.ok(page, 'The administrator can open the editor for this movie');
  const original = await read();
  const first = await source.loadAdminState(page);
  assert.deepEqual(Object.keys(first.baselineSnapshot).sort(), kind === 'emby' ? ['revision'] : ['page', 'revision']);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.equal(first.values.title, original.Name);
  assert.equal(first.values.year, original.ProductionYear);
  assert.equal(first.values.locked, original.LockData);
  assert.ok(first.editableFields.includes('provider:imdb'));
  assert.ok(!JSON.stringify(first).includes(original.Path));
  const fieldLocks = ['Name', 'Tags'];
  const nativeLocks = ['Name', 'Tags', 0x454d0001, 0x454d0002, 0x454d0003, 0x454d0004, 0x454d0005, 0x454d0006, 0x454d0007];
  if (kind === 'emby' || kind === 'mediamanager') fieldLocks.push('OriginalTitle', 'SortName', 'CommunityRating', 'CriticRating', 'Tagline');
  if (kind === 'mediamanager') fieldLocks.push('PremiereDate', 'ProductionYear');
  const edits = {
    title: 'Ridge walk (revised)', overview: 'A new mountain route.\nAnother day in the highlands.',
    rating: 7.5, critics: 81, tagline: 'Around the summit', sortTitle: 'Highland journey',
    tags: [{ name: 'Ridge' }, { name: 'North' }], genres: [{ name: 'Documentary' }],
    studios: [{ name: 'Mountain Films' }], 'provider:imdb': 'tt0133093', fieldLocks,
    people: [{ name: 'Riley Story', job: 'Actor', role: 'Guide' }, { name: 'Jordan Archer', job: 'Director', role: '' }],
  };
  const editor = await source.saveAdminState(edits, first.baselineSnapshot);
  const after = await read();
  const names = rows => (rows ?? []).map(row => typeof row === 'string' ? row : row.Name).sort();
  const changed = await source.loadAdminState(page, 'form');
  t.diagnostic(JSON.stringify({ kind, type: after.Type, fields: Object.keys(edits).filter(key =>
    JSON.stringify(changed.values[key]) === JSON.stringify(edits[key])), linked: !!after.TagItems, locked: after.LockData,
    people: after.People?.map(row => row.Type), years: [original.ProductionYear, after.ProductionYear] }));
  assert.ok(validateUiSchema(editor.schema).valid);
  assert.equal(after.Name, edits.title);
  assert.equal(after.Overview.replaceAll('\r\n', '\n'), edits.overview);
  assert.equal(after.CommunityRating, edits.rating);
  const movies = model.library.views.find(view => view.kind === 'movies' && view.name === 'Movies');
  assert.ok(movies);
  const tab = movies.tabs.includes('movies') ? 'movies' : 'videos';
  assert.ok(movies.metadataFilters[tab].lock);
  const matches = async (filters, sort = 'title') => {
    const result = await source.libraryPage(model.revision, { viewId: movies.id, tab, offset: 0, limit: 48, filters, sort });
    return result.entries.some(row => row.id === id);
  };
  assert.equal(await matches({ hasMetadata: ['overview', 'imdb'], metadataLocked: !!after.LockData }), true);
  assert.equal(await matches({ hasMetadata: ['overview', 'imdb'], metadataLocked: !!after.LockData }, 'release'), true);
  for (const field of ['overview', 'imdb']) assert.equal(await matches({ missingMetadata: [field] }), false, field);
  assert.equal(await matches({ metadataLocked: !after.LockData }), false);
  if (kind !== 'emby') {
    const rating = after.OfficialRating ? 'hasMetadata' : 'missingMetadata';
    assert.equal(await matches({ [rating]: ['official-rating'] }), true);
    assert.equal(await matches({ [after.OfficialRating ? 'missingMetadata' : 'hasMetadata']: ['official-rating'] }), false);
  }
  const ranked = await source.libraryPage(model.revision, {
    viewId: movies.id, tab,
    sort: 'rating', descending: true, offset: 0, limit: 48,
  });
  const edited = ranked.entries.find(row => row.id === id);
  assert.equal(edited?.title, edits.title);
  assert.equal(edited?.communityRating, edits.rating);
  assert.equal(after.CriticRating, edits.critics);
  assert.deepEqual(after.Taglines, [edits.tagline]);
  assert.equal(after.ForcedSortName, edits.sortTitle);
  assert.equal(after.ProductionYear, original.ProductionYear);
  assert.equal(after.LockData, original.LockData);
  assert.deepEqual(names(after.TagItems ?? after.Tags), ['North', 'Ridge']);
  assert.deepEqual(names(after.GenreItems ?? after.Genres), ['Documentary']);
  assert.deepEqual(names(after.Studios), ['Mountain Films']);
  assert.deepEqual(after.LockedFields.slice().sort(), (kind === 'mediamanager' ? nativeLocks : [...fieldLocks]).sort());
  assert.deepEqual([...changed.values.fieldLocks].sort(), [...fieldLocks].sort());
  assert.deepEqual(names(after.People), ['Jordan Archer', 'Riley Story']);
  assert.equal(after.People.find(row => row.Name === 'Riley Story').Role, 'Guide');
  await inspectSaved?.();
  assert.equal(changed.values['provider:imdb'], edits['provider:imdb']);
  assert.equal(changed.values.title, edits.title);
  assert.deepEqual(names(changed.values.tags.map(row => row.name)), ['North', 'Ridge']);
  await assert.rejects(source.saveAdminState({ title: 'Outdated' }, first.baselineSnapshot), /configuration-changed/);
  const restore = Object.fromEntries(Object.keys(edits).map(key => [key, first.values[key]]));
  const restored = await source.saveAdminState(restore, changed.baselineSnapshot);
  assert.equal(restored.values.title, original.Name);
  const final = await read();
  assert.equal(final.Name, original.Name);
  assert.equal(final.LockData, original.LockData);
  assert.deepEqual(final.LockedFields, original.LockedFields);
  assert.deepEqual(names(final.People), names(original.People));
  assert.deepEqual(names(final.TagItems ?? final.Tags), names(original.TagItems ?? original.Tags));
  assert.deepEqual([...restored.values.fieldLocks].sort(), [...first.values.fieldLocks].sort());
  assert.equal(restored.values['provider:imdb'], first.values['provider:imdb']);
  assert.equal(await matches({ missingMetadata: ['imdb'] }), !first.values['provider:imdb']);
  if (kind === 'jellyfin') {
    const missing = { missingMetadata: ['imdb', 'tmdb'] };
    const expected = !first.values['provider:imdb'] && !first.values['provider:tmdb'];
    assert.equal(await matches(missing, 'release'), expected);
    const query = { viewId: movies.id, tab, filters: missing, sort: 'title', offset: 0 };
    const full = await source.libraryPage(model.revision, { ...query, limit: 48 });
    const paged = [];
    while (query.offset !== null) {
      const page = await source.libraryPage(model.revision, { ...query, limit: 2 });
      assert.equal(page.total, full.total);
      assert.ok(page.next === null || page.next > query.offset);
      paged.push(...page.entries.map(row => row.id));
      query.offset = page.next;
    }
    assert.deepEqual(paged, full.entries.map(row => row.id));
  }
  assert.equal(await matches({ missingMetadata: ['overview'] }), !original.Overview);
  return restored;
}

export async function verifyMetadataRefresh(t, source, id, nfo, read) {
  const page = (await source.details(id)).metadataPage;
  assert.ok(page);
  const original = await read(), state = await source.loadAdminState(page);
  const before = await readFile(nfo, 'utf8');
  const tagline = 'A signal from the mountains';
  assert.equal(state.values.tagline, '');
  assert.match(before, /<\/movie>/i);
  const next = before.replace(/<tagline\b[^>]*>[^<]*<\/tagline>/ig, '')
    .replace(/<\/movie>/i, '<tagline>' + tagline + '</tagline></movie>');
  await writeFile(nfo, next);
  const values = { refreshMode: 'missing', refreshImages: false,
    ...Object.hasOwn(state.values, 'refreshPreviews') && { refreshPreviews: false } };
  const submitted = await source.performAdminAction('queueRefresh', values, state.baselineSnapshot);
  assert.equal(submitted.outcome, 'completed');
  assert.match(submitted.message, /queued/i);
  const until = Date.now() + 60_000;
  let latest;
  do {
    latest = await read();
    if (latest.Taglines?.includes(tagline)) break;
    await delay(500);
  } while (Date.now() < until);
  t.diagnostic(JSON.stringify({ previews: 'refreshPreviews' in values, found: latest.Taglines?.includes(tagline),
    locked: latest.LockData, preserved: latest.Name === original.Name }));
  assert.deepEqual(latest.Taglines, [tagline]);
  assert.equal(latest.Name, original.Name);
  assert.equal(latest.ProductionYear, original.ProductionYear);
  const updated = await source.loadAdminState(page);
  assert.equal(updated.values.tagline, tagline);
  return updated;
}
