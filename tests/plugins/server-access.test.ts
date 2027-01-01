import assert from 'node:assert/strict';
import test from 'node:test';
import { beginConnectionFlow as manager } from '../../packages/plugins/source-mediamanager/catalog.mjs';
import { beginConnectionFlow as jellyfin } from '../../packages/plugins/source-jellyfin/catalog.mjs';
import { beginConnectionFlow as emby } from '../../packages/plugins/source-emby/catalog.mjs';
import { connectionCopy, serverPage } from '../../packages/plugins/connection-copy.mjs';
import {
  createMemoryBackend, createScopedStorage, defaultValuesForSchema, pluginInputValues, validateUiSchema,
  type SourceConnectionFlow, type SourceFetch, type SourcePluginFieldValues,
} from '../../packages/plugin-sdk/src/index.ts';

function context(transport: SourceFetch, locale = 'en-US') {
  return { deviceId: 'Living room', appVersion: '1.0', locale, address: 'https://test.invalid/mounted', nativeApi: true,
    storage: createScopedStorage(createMemoryBackend(), 'source-fixture', 'operation'), fetch: transport };
}

test('a connection header preserves the complete review and its warnings at the page limits', () => {
  const address = 'https://test.invalid/mounted';
  const full = { title: 'Review', ...connectionCopy(...Array.from({ length: 128 }, (_, i) =>
    ({ kind: 'warning' as const, text: String(i) }))) };
  assert.deepEqual(serverPage(full, address, 'Original'), full);
  const long = { title: 'Review', ...connectionCopy({ kind: 'warning', text: 'a'.repeat(8192) }) };
  assert.deepEqual(serverPage(long, address, 'Original'), long);
  const page = { title: 'Review', description: 'Check the destination' };
  assert.deepEqual(serverPage(page, address, 'Living\nRoom\u202e').blocks?.[0],
    { kind: 'identity', label: 'Living Room', text: address });
  assert.deepEqual(serverPage(page, address, 'a'.repeat(257)).blocks?.[0], { kind: 'identity', text: address });
});

test('recovery redirects return an explicit terminal link without navigating or persisting its address', async () => {
  for (const begin of [manager, jellyfin, emby]) {
    for (const PinFile of ['https://account.example.org/recovery', 'http://local.example.org/recovery',
      'https://username:never-share@example.org/recovery']) {
      const ctx = context(async input => {
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://test.invalid');
        if (url.pathname.endsWith('/System/Info/Public')) {
          return Response.json({ Id: 'one', Version: '12.4', StartupWizardCompleted: true });
        }
        assert.ok(url.pathname.endsWith('/Users/ForgotPassword'));
        return Response.json({ Action: 'PinCode', PinFile });
      });
      const flow = driver(await begin(ctx));
      const done = flow.submit({ username: 'Owner' });
      if (PinFile.includes('never-share')) await assert.rejects(done, /response/);
      else {
        const page = await done;
        assert.equal(page.submitLabel, undefined);
        assert.equal(page.schema, undefined);
        assert.equal(page.externalUrl, PinFile.startsWith('https:') ? PinFile : undefined);
        if (!page.externalUrl) assert.ok(page.description?.includes(PinFile));
      }
      assert.deepEqual(await ctx.storage.listKeys(), []);
    }
  }
});

function driver(flow: SourceConnectionFlow) {
  let page = flow.page;
  function inputs() {
    assert.ok(page.schema && validateUiSchema(page.schema).valid);
    return defaultValuesForSchema(page.schema);
  }
  return { get page() { return page; }, inputs, async submit(changes: SourcePluginFieldValues = {}) {
    const values = pluginInputValues(page.schema, { ...page.schema && inputs(), ...changes });
    page = await flow.submit(values, AbortSignal.timeout(2000));
    return page;
  } };
}

for (const [family, begin, version, minimal] of [
  ['MediaManager', manager, '13.0.0', false], ['Jellyfin', jellyfin, '10.9.11', false], ['Jellyfin', jellyfin, '10.11.11', false],
  ['Emby', emby, '4.9.1.0', false], ['Emby', emby, '4.9.1.0', true],
] as const) test(family + ' ' + version + (minimal ? ' language-only' : '') + ' reviews multiple libraries, credentials and supported settings before writing', async () => {
  const older = version === '10.9.11', foreign = family === 'Emby';
  let complete = false, firstName = 'Initial';
  const base = foreign ? '/mounted/emby/' : '/mounted/';
  const writes: string[] = [], paths: string[] = [];
  const settings = { ...!older && !foreign && { ServerName: 'Initial' }, UICulture: 'en-US',
    ...!minimal && { PreferredMetadataLanguage: 'en', MetadataCountryCode: 'US' }, Future: { Preserve: true } };
  const ctx = context(async (input, init) => {
    const url = new URL(String(input)), headers = new Headers(init?.headers);
    assert.ok(url.pathname.startsWith(base));
    assert.equal(url.origin, 'https://test.invalid');
    assert.equal(init?.credentials, 'omit');
    assert.equal(init?.redirect, 'error');
    const auth = headers.get(foreign ? 'X-Emby-Authorization' : 'Authorization');
    assert.ok(auth && !auth.includes('Token='));
    if (family !== 'MediaManager') assert.match(auth, /Android/i);
    const path = url.pathname.slice(base.length);
    if (path === 'System/Info/Public') return Response.json({ ProductName: family, Id: 'one', Version: version,
      ServerName: 'Private server', StartupWizardCompleted: complete });
    if (minimal) assert.ok(!['Localization/Countries', 'Localization/Cultures'].includes(path));
    if (path === 'Localization/Countries') return Response.json([{ DisplayName: 'Canada', TwoLetterISORegionName: 'CA' }]);
    if (path === 'Localization/Cultures') return Response.json([{ DisplayName: 'French', TwoLetterISOLanguageName: 'fr' }]);
    if (path === 'Localization/Options') return Response.json([{ Name: 'English', Value: 'en-US' }]);
    if (path === 'Environment/Drives') {
      assert.equal(url.searchParams.get('purpose'), family === 'MediaManager' ? 'library' : null);
      return Response.json([{ Type: 'Directory', Path: '/films' }]);
    }
    if (path === 'Environment/DirectoryContents') {
      if (foreign) assert.equal(JSON.parse(String(init?.body)).path, '/films');
      else assert.ok(['/films', '/series', '/recent'].includes(url.searchParams.get('path')!));
      return Response.json([{ Type: 'File', Path: '/films/private' }]);
    }
    if (init?.method !== 'POST') {
      if (path === 'Startup/Configuration') return Response.json(settings, { headers: { ETag: '"review"' } });
      if (path === 'Startup/User') return Response.json({ Name: firstName, Password: null });
      assert.equal(path, 'Library/VirtualFolders' + (foreign ? '/Query' : ''));
      return Response.json(foreign ? { Items: [] } : []);
    }
    writes.push(path);
    const body = init.body && JSON.parse(String(init.body));
    if (path === 'Startup/User') {
      assert.deepEqual(body, { Name: 'Owner', Password: 'a + b' });
      firstName = body.Name;
    } else if (path === 'Startup/Configuration') {
      assert.deepEqual(body, { ...settings, ...!minimal && { PreferredMetadataLanguage: 'fr', MetadataCountryCode: 'CA' } });
      assert.equal(headers.get('if-match'), family === 'MediaManager' ? '"review"' : null);
    } else if (path === 'Library/VirtualFolders') {
      assert.equal(url.searchParams.get('refreshLibrary'), 'false');
      paths.push(...body.LibraryOptions.PathInfos.map((row: { Path: string }) => row.Path));
    } else if (path === 'Startup/RemoteAccess') {
      assert.deepEqual(body, { ...!foreign && { EnableRemoteAccess: true },
        ...(older || foreign) && { EnableAutomaticPortMapping: false } });
    } else if (path === 'Startup/Complete') complete = true;
    else assert.fail(path);
    return new Response(null, { status: 204 });
  });
  const setup = await begin(ctx);
  const session = driver(setup);
  const checkTarget = (name = older || foreign ? 'Private server' : 'Initial') => {
    const { blocks, description } = session.page;
    assert.deepEqual(blocks?.[0], { kind: 'identity', label: name, text: ctx.address });
    assert.equal(blocks?.filter(block => block.kind === 'identity').length, 1);
    assert.equal(description, blocks?.map(block => [block.label, block.text].filter(Boolean).join('\n')).join('\n\n'));
  };
  checkTarget('Private server');
  if (begin === manager) {
    assert.equal(session.page.choiceButtons, true);
    await session.submit({ initialLibrary: 'empty' });
  } else assert.equal(session.page.choiceButtons, undefined);
  const initial = session.inputs();
  if (begin === manager) {
    assert.equal(session.page.formButtons, true);
    assert.equal((await session.submit({ action: 'back' })).title, 'Set up server');
    await session.submit({ initialLibrary: 'empty' });
    assert.deepEqual(session.inputs(), initial);
    assert.deepEqual(writes, []);
  }
  assert.equal(Object.hasOwn(initial, 'ServerName'), !older && !foreign);
  for (const key of ['PreferredMetadataLanguage', 'MetadataCountryCode']) assert.equal(Object.hasOwn(initial, key), !minimal);
  assert.equal(Object.hasOwn(initial, 'mapping'), older || foreign);
  if (foreign) assert.match((await session.submit()).description!, /accept the terms/);
  await session.submit({ network: true, remote: true, terms: true, PreferredMetadataLanguage: 'fr', MetadataCountryCode: 'CA' });
  checkTarget();
  await session.submit({ action: 'browse' });
  checkTarget();
  await session.submit({ action: '0' });
  checkTarget();
  assert.deepEqual(session.page.blocks?.[1], { kind: 'path', text: '/films' });
  assert.doesNotMatch(JSON.stringify(session.page), /private/);
  await session.submit({ action: 'use' });
  checkTarget();
  await session.submit({ libraryName: 'Movies', scanAfterCreate: false });
  await session.submit({ action: 'manual' });
  const duplicate = await session.submit({ libraryName: 'movies', libraryPath: '/series', collection: 'tvshows', scanAfterCreate: false });
  assert.match(duplicate.description!, /already exists/);
  checkTarget();
  assert.equal(duplicate.blocks?.[1]?.kind, 'warning');
  assert.equal(session.inputs().libraryPath, '/series');
  const drafts = await session.submit({ libraryName: 'Shows' });
  checkTarget();
  assert.deepEqual(drafts.blocks?.filter(block => block.kind === 'fact'), [
    { kind: 'fact', label: '+ Movies', text: 'Movies' }, { kind: 'fact', label: '+ Shows', text: 'Shows' },
  ]);
  assert.doesNotMatch(drafts.description!, /\/films|\/series/);
  assert.match(drafts.details!.text, /Movies.*\/films/);
  assert.match(drafts.details!.text, /Shows.*\/series/);
  const edit = await session.submit({ action: 'edit' });
  checkTarget();
  assert.equal(edit.backChoice, 'cancel');
  assert.deepEqual(edit.choiceHints?.slice(0, 2).map(hint => hint.description), ['Movies', 'Shows']);
  assert.equal(edit.details?.text, drafts.details?.text);
  await session.submit({ action: '0' });
  assert.equal(session.inputs().libraryName, 'Movies');
  assert.match((await session.submit({ extra: '/films' })).description!, /already in this library/);
  await session.submit({ extra: '/recent' });
  const review = await session.submit();
  checkTarget();
  assert.equal(review.title, 'Set up administrator');
  assert.match(review.description!, /Movies · Shows/);
  assert.doesNotMatch(review.description!, /\/films|\/series/);
  assert.match(review.details!.text, /Movies.*\/films/);
  assert.match(review.details!.text, /Shows.*\/series/);
  const conflicting = { ...session.inputs(), username: 'Owner', password: 'a + b', confirm: 'other' };
  await assert.rejects(session.submit(conflicting), /Passwords do not match/);
  // Independent hosts may call the plugin directly. It still has to recheck the credentials.
  const mismatch = await setup.submit(conflicting, AbortSignal.timeout(2000));
  assert.doesNotMatch(JSON.stringify(mismatch), /a \+ b/);
  assert.deepEqual(writes, []);
  const done = await session.submit({ username: 'Owner', password: 'a + b', confirm: 'a + b' });
  checkTarget();
  assert.equal(done.title, 'Server setup complete');
  assert.deepEqual(paths, ['/films', '/recent', '/series']);
  assert.deepEqual(writes, ['Startup/User', 'Startup/Configuration', 'Library/VirtualFolders', 'Library/VirtualFolders',
    'Startup/RemoteAccess', 'Startup/Complete']);
  assert.deepEqual(await ctx.storage.listKeys(), []);
});

test('a replaced setup target or a changed configuration invalidates the entire review before a write', async () => {
  for (const change of ['id', 'revision', 'settings', 'account', 'library']) {
    let changed = false;
    const writes: string[] = [];
    const flow = driver(await manager(context(async (input, init) => {
      const path = new URL(String(input)).pathname.slice('/mounted/'.length);
      if (init?.method === 'POST') { writes.push(path); return new Response(null, { status: 204 }); }
      const replaced = changed ? change : '';
      if (path === 'System/Info/Public') return Response.json({ Id: replaced === 'id' ? 'two' : 'one',
        Version: '13.0.0', StartupWizardCompleted: false });
      if (path === 'Startup/Configuration') return Response.json({ ServerName: replaced === 'settings' ? 'New' : 'Old' },
        { headers: { ETag: replaced === 'revision' ? '"next"' : '"first"' } });
      if (path === 'Startup/User') return Response.json({ Name: replaced === 'account' ? 'Changed' : 'Owner' });
      if (path === 'Library/VirtualFolders') return Response.json(replaced === 'library' ? [{ Name: 'MOVIES' }] : []);
      return Response.json([{ Name: 'English', Value: 'en-US', DisplayName: 'Sample',
        TwoLetterISORegionName: 'US', TwoLetterISOLanguageName: 'en' }]);
    })));
    await flow.submit({ initialLibrary: 'empty' });
    await flow.submit();
    await flow.submit({ action: 'manual' });
    await flow.submit({ libraryName: 'Movies', libraryPath: '/films' });
    await flow.submit();
    changed = true;
    const submission = flow.submit({ password: 'discarded-password', confirm: 'discarded-password' });
    if (change === 'library') {
      const conflict = await submission;
      assert.match(conflict.description!, /already exists/);
      assert.equal(flow.inputs().libraryName, 'Movies');
      assert.equal(flow.inputs().libraryPath, '/films');
      assert.equal(flow.inputs().collection, 'movies');
      assert.doesNotMatch(JSON.stringify(conflict), /discarded-password/);
      await flow.submit({ libraryName: 'Renamed' });
      await flow.submit();
      assert.equal(flow.inputs().password ?? '', '');
      assert.equal(flow.inputs().confirm ?? '', '');
      assert.match(flow.page.description!, /Renamed/);
    } else await assert.rejects(submission, /configuration-changed/, change);
    assert.deepEqual(writes, []);
  }
});

test('a lost library response preserves the other draft and a reopened server skips import and password creation', async () => {
  const writes: string[] = [], folders: { Name: string; CollectionType: string; Locations: string[] }[] = [];
  let settings = { ServerName: 'First', UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' };
  const ctx = context(async (input, init) => {
    const url = new URL(String(input)), path = url.pathname.slice('/mounted/'.length);
    const configured = writes.includes('Startup/User');
    if (path === 'System/Info/Public') return Response.json({ Id: 'one', Version: '13.0.0',
      StartupWizardCompleted: writes.includes('Startup/Complete'),
      SetupProgress: { HasAccount: configured, HasPassword: configured } });
    if (init?.method === 'POST') {
      writes.push(path);
      if (path === 'Startup/Configuration') settings = JSON.parse(String(init.body));
      if (path === 'Library/VirtualFolders') {
        folders.push({ Name: url.searchParams.get('name')!, CollectionType: url.searchParams.get('collectionType')!,
          Locations: [JSON.parse(String(init.body)).LibraryOptions.PathInfos[0].Path] });
        if (folders.length === 1) throw Error('connection lost');
      }
      return new Response(null, { status: 204 });
    }
    if (path === 'Startup/Configuration') return Response.json(settings, { headers: { ETag: configured ? '"after"' : '"before"' } });
    if (path === 'Startup/User') return Response.json({ Name: configured ? 'Admin' : '' });
    if (path === 'Library/VirtualFolders') return Response.json(folders);
    return Response.json([{ Name: 'English', Value: 'en-US', DisplayName: 'Sample',
      TwoLetterISORegionName: 'US', TwoLetterISOLanguageName: 'en' }]);
  });
  const session = driver(await manager(ctx));
  await session.submit({ initialLibrary: 'empty' });
  await session.submit({ ServerName: 'Home' });
  for (const name of ['Films', 'Series']) {
    await session.submit({ action: 'manual' });
    await session.submit({ libraryName: name, libraryPath: '/' + name });
  }
  await session.submit();
  const interrupted = await session.submit({ username: 'Admin', password: 'private', confirm: 'private' });
  assert.match(interrupted.description!, /\nFilms\s+\+ Series/);
  assert.match(interrupted.details!.text, /\+ Series.*\/Series/);
  assert.doesNotMatch(interrupted.details!.text, /\/Films/);
  assert.doesNotMatch(JSON.stringify(interrupted), /private/);
  const reopened = driver(await manager(ctx));
  assert.equal(reopened.page.title, 'Continue server setup');
  assert.equal(reopened.inputs().initialLibrary, undefined);
  await reopened.submit();
  await reopened.submit();
  assert.equal(reopened.inputs().password, undefined);
  await session.submit();
  assert.equal(session.inputs().password, undefined);
  assert.equal((await session.submit()).title, 'Server setup complete');
  assert.deepEqual(writes, ['Startup/User', 'Startup/Configuration', 'Library/VirtualFolders', 'Library/VirtualFolders', 'Startup/Complete']);
  assert.deepEqual(folders.map(row => row.Name), ['Films', 'Series']);
});

test('recovering the last setup acknowledgement never replays credentials or finishes on a different server', async () => {
  const writes: string[] = [];
  let state = 'initial';
  const session = driver(await manager(context(async (input, init) => {
    const path = new URL(String(input)).pathname.slice('/mounted/'.length);
    if (init?.method === 'POST') {
      writes.push(path);
      if (path === 'Startup/Complete') state = 'offline';
      return new Response(null, { status: 204 });
    }
    if (path === 'System/Info/Public') {
      if (state === 'offline') throw Error('unreachable');
      return Response.json({ Id: state === 'replaced' ? 'two' : 'one', Version: '13.0.0',
        ProductName: state === 'different' ? 'Jellyfin Server' : 'MediaManager Server',
        StartupWizardCompleted: !['initial', 'stale'].includes(state),
        SetupProgress: { HasAccount: false, HasPassword: false } });
    }
    if (path === 'Startup/Configuration') return Response.json({ ServerName: 'Home' }, { headers: { ETag: '"review"' } });
    if (path === 'Startup/User') return Response.json({ Name: 'Owner' });
    if (path === 'Library/VirtualFolders') return Response.json([]);
    return Response.json([{ Name: 'English', Value: 'en-US', DisplayName: 'Sample',
      TwoLetterISORegionName: 'US', TwoLetterISOLanguageName: 'en' }]);
  })));
  await session.submit({ initialLibrary: 'empty' });
  await session.submit();
  await session.submit();
  await session.submit({ password: 'private', confirm: 'private' });
  for (state of ['offline', 'replaced', 'different', 'stale', 'done']) {
    assert.equal(session.page.submitLabel, 'Check saved changes');
    assert.doesNotMatch(JSON.stringify(session.page), /private/);
    assert.equal(session.page.schema, undefined);
    assert.equal(session.page.choiceButtons, undefined);
    await session.submit();
    assert.deepEqual(writes, ['Startup/User', 'Startup/Configuration', 'Startup/Complete']);
  }
  assert.equal(session.page.title, 'Server setup complete');
});

test('a same-name library with different content or locations cannot silently absorb a setup draft', async () => {
  for (const conflict of ['type', 'path', 'ambiguous']) {
    const writes: string[] = [];
    const settings = { ServerName: 'Home', UICulture: 'en-US', MetadataCountryCode: 'US', PreferredMetadataLanguage: 'en' };
    const session = driver(await manager(context(async (input, init) => {
      const path = new URL(String(input)).pathname.slice('/mounted/'.length);
      if (init?.method === 'POST') {
        writes.push(path);
        assert.equal(path, 'Library/VirtualFolders');
        throw Error('connection lost');
      }
      if (path === 'System/Info/Public') return Response.json({ Id: 'one', Version: '13.0.0', StartupWizardCompleted: false,
        SetupProgress: { HasAccount: true, HasPassword: true } });
      if (path === 'Startup/Configuration') return Response.json(settings, { headers: { ETag: '"current"' } });
      if (path === 'Startup/User') return Response.json({ Name: 'Admin' });
      if (path === 'Library/VirtualFolders') return Response.json(!writes.length ? [] : [
        { Name: 'Films', CollectionType: conflict === 'type' ? 'tvshows' : 'movies', Locations: [conflict === 'path' ? '/other' : '/data'] },
        ...conflict === 'ambiguous' ? [{ Name: 'FILMS', CollectionType: 'movies', Locations: ['/data'] }] : [],
      ]);
      return Response.json([{ Name: 'English', Value: 'en-US', DisplayName: 'Sample',
        TwoLetterISORegionName: 'US', TwoLetterISOLanguageName: 'en' }]);
    })));
    await session.submit();
    await session.submit({ action: 'manual' });
    await session.submit({ libraryName: 'Films', libraryPath: '/data' });
    await session.submit();
    const rejected = await session.submit();
    assert.match(rejected.description!, /already exists/);
    assert.equal(session.inputs().libraryName, 'Films');
    assert.equal(session.inputs().libraryPath, '/data');
    assert.equal(session.inputs().collection, 'movies');
    assert.deepEqual(writes, ['Library/VirtualFolders']);
  }
});

test('resuming a partially configured instance requires review and keeps the original password and network policy', async () => {
  const writes: string[] = [];
  const flow = driver(await manager(context(async (input, init) => {
    const path = new URL(String(input)).pathname.slice('/mounted/'.length);
    if (init?.method === 'POST') {
      writes.push(path);
      return new Response(null, { status: path === 'Startup/User' ? 403 : 204 });
    }
    if (path === 'System/Info/Public') return Response.json({ Id: 'one', Version: '13.0.0',
      StartupWizardCompleted: writes.includes('Startup/Complete') });
    if (path === 'Startup/Configuration') return Response.json({ ServerName: 'Current' }, { headers: { ETag: '"review"' } });
    if (path === 'Startup/User') return Response.json({ Name: 'Owner' });
    if (path === 'Library/VirtualFolders') return Response.json([{ Name: 'Existing library' }]);
    return Response.json([{ Name: 'English', Value: 'en-US', DisplayName: 'Sample',
      TwoLetterISORegionName: 'US', TwoLetterISOLanguageName: 'en' }]);
  })));
  await flow.submit({ initialLibrary: 'empty' });
  await flow.submit();
  await flow.submit();
  const resume = await flow.submit({ password: 'attempted', confirm: 'attempted' });
  assert.match(resume.description!, /already has a password/);
  assert.doesNotMatch(JSON.stringify(resume), /attempted/);
  assert.deepEqual(writes, ['Startup/User']);
  assert.deepEqual(flow.inputs(), { action: 'finish' });
  assert.equal((await flow.submit()).title, 'Server setup complete');
  assert.deepEqual(writes, ['Startup/User', 'Startup/Configuration', 'Startup/Complete']);
});

test('a managed switch probes without the previous administrator credential and never replays activation', async () => {
  const direction = 'from-jellyfin';
  for (const kind of ['session', 'admin-key']) for (const state of ['ready', 'lost', 'wrong', 'same', 'rollback']) {
    const previous = 'original', serverId = state === 'same' ? previous : 'imported';
    const id = 'review', token = 'admin-credential';
    const calls: { path: string; auth: string; action?: string; redirect?: string }[] = [];
    const ctx = context(async (input, init) => {
      const path = new URL(String(input)).pathname;
      const auth = new Headers(init?.headers).get('Authorization') ?? '';
      const action = init?.body && JSON.parse(String(init.body)).action;
      calls.push({ path, auth, action, redirect: init?.redirect });
      if (path === '/mounted/System/Info/Public') {
        return Response.json({ ProductName: 'MediaManager', Version: '13.0.0', StartupWizardCompleted: true,
          Id: state === 'wrong' ? 'unknown' : state === 'rollback' ? previous : serverId });
      }
      if (action === 'activate') {
        if (state !== 'ready') throw Error('restarting');
        return Response.json({ id, state: 'switching' });
      }
      if (action !== 'status') throw Error('request');
      return Response.json({ id, direction, receipt: { serverId, verified: true, output: '/ready', schema: 'media' },
        activation: { serverId, serverName: 'Imported', previous: '/previous', httpPort: 8096 },
        ...calls.length > 1 ? { state: 'failed', problem: 'startup' } : { state: 'done' } });
    });
    await ctx.storage.set(kind, JSON.stringify({ address: ctx.address,
      ...kind === 'session' ? { login: { AccessToken: token, ServerId: previous } } : { token, serverId: previous } }));
    const connection = await manager({ ...ctx, guideTopic: direction });
    assert.equal(calls.length, 0);
    const flow = driver(connection);
    await flow.submit({ location: 'local' });
    const waiting = await flow.submit({ switchServer: true });
    assert.ok(waiting.pollIntervalMs);
    assert.doesNotMatch(waiting.description!, /sign in with a Jellyfin account/i);
    assert.ok(connection.poll);
    let result = await connection.poll(AbortSignal.timeout(2000));
    if (state === 'rollback') {
      for (let i = 0; i < 2; i++) result = await connection.poll(AbortSignal.timeout(2000));
      assert.match(result.description!, /Switch failed/);
      assert.equal(defaultValuesForSchema(result.schema!).switchServer, false);
    } else if (state === 'same') {
      assert.match(result.description!, /Check the active instance/);
      assert.equal(result.submitLabel, undefined);
    } else if (state === 'wrong') {
      assert.match(result.description!, /Do not enter your password/);
      assert.equal(result.submitLabel, 'Check progress');
    } else {
      assert.equal(result.title, 'Verification complete');
      assert.match(result.description!, /sign in with a Jellyfin account.*imported.*Before switching back/is);
    }
    assert.equal(result.returnToSignIn, undefined);
    assert.equal(result.pollIntervalMs, undefined);
    await connection.dispose?.();
    assert.deepEqual(calls.map(call => call.action ?? 'probe'),
      ['status', 'activate', 'probe', ...state === 'rollback' ? ['probe', 'probe', 'status'] : []]);
    for (const call of calls) {
      assert.equal(call.redirect, 'error');
      assert.equal(call.path, call.action ? '/mounted/System/Migrations' : '/mounted/System/Info/Public');
      assert.equal(call.auth.includes(token), !!call.action);
    }
  }
});

test('a first import returns to sign-in only after the same address serves the reviewed identity', async () => {
  const ticket = 'a'.repeat(36);
  for (const result of ['verified', 'lost-response', 'wrong-server', 'wrong-product', 'unconfigured', 'disconnected']) {
    const remote = result === 'wrong-product';
    let switching = false;
    const actions: string[] = [];
    const ctx = context(async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.origin, 'https://test.invalid');
      assert.ok(!url.search || !switching && url.pathname === '/mounted/System/Info/Public' && url.search === '?setup=true');
      assert.equal(init?.redirect, 'error');
      assert.doesNotMatch(new Headers(init?.headers).get('Authorization') ?? '', /Token=/);
      if (url.pathname === '/mounted/System/Info/Public') {
        assert.equal(init?.body, undefined);
        if (switching && result === 'disconnected') throw Error('restarting');
        return Response.json({ ProductName: switching && result === 'wrong-product' ? 'Other' : 'MediaManager',
          Version: '13.0.0', ServerName: switching ? 'Unverified name' : 'Studio 107',
          Id: switching ? result === 'wrong-server' ? 'unrelated' : 'destination' : 'blank',
          StartupWizardCompleted: switching && result !== 'unconfigured' });
      }
      assert.equal(url.pathname, '/mounted/Startup/Import');
      assert.ok(!switching);
      const body = JSON.parse(String(init?.body));
      actions.push(body.action);
      if (body.action === 'status') {
        assert.deepEqual(body, { action: 'status', startupServerId: 'blank', direction: 'from-jellyfin' });
        return Response.json({ ticket, state: 'done', id: 'review', direction: body.direction,
          activation: { serverId: 'destination', serverName: 'Imported', remote, httpPort: 8097, httpsPort: 8921,
            baseUrl: '/relocated', previous: '/private' },
          receipt: { output: '/ready', serverId: 'destination', verified: true, ready: true } });
      }
      assert.deepEqual(body, { action: 'activate', id: 'review', serverId: 'destination', confirm: true, remote,
        direction: 'from-jellyfin', startupServerId: 'blank', ticket });
      switching = true;
      if (result === 'lost-response') throw Error('restarting');
      return Response.json({ id: 'review', state: 'switching' });
    });
    const connection = await manager(ctx);
    const flow = driver(connection);
    assert.equal(flow.page.choiceButtons, true);
    const original = { kind: 'identity', text: ctx.address, label: 'Studio 107' };
    const backup = await flow.submit({ initialLibrary: 'from-backup' });
    assert.deepEqual(backup.blocks?.[0], original);
    assert.equal(backup.description!.split(ctx.address).length, 2);
    const returned = await flow.submit({ navigation: 'back' });
    assert.deepEqual(returned.blocks?.[0], original);
    assert.equal(returned.blocks?.length, 1);
    const deployment = await flow.submit({ initialLibrary: 'from-jellyfin' });
    assert.deepEqual(deployment.blocks?.[0], original);
    const reviewed = await flow.submit();
    assert.equal(reviewed.choiceButtons, true);
    assert.deepEqual(reviewed.blocks?.[0], original);
    assert.ok(!JSON.stringify(reviewed).includes(ticket));
    const label = reviewed.schema?.sections[0]?.fields[0]?.options?.[0]?.label;
    assert.equal(label, remote ? 'Allow remote access and switch' : 'Switch and sign in');
    const page = await flow.submit({ decision: 'switch' });
    assert.deepEqual(page.blocks?.[0], { kind: 'identity', text: ctx.address });
    assert.doesNotMatch(page.description!, /Studio 107|Unverified name/);
    assert.ok(page.pollIntervalMs);
    assert.ok(connection.poll);
    const next = await connection.poll(AbortSignal.timeout(2000));
    assert.equal(next.returnToSignIn, result === 'verified' || result === 'lost-response' ? true : undefined);
    assert.equal(!!next.pollIntervalMs, result === 'disconnected');
    if (result === 'disconnected') {
      let stalled = next;
      for (let i = 1; i < 20; i++) stalled = await connection.poll(AbortSignal.timeout(2000));
      assert.match(stalled.description!, /could not be verified/);
      assert.match(stalled.description!, /HTTP · 8097\s+HTTPS · 8921\s+\/relocated/);
      assert.match(stalled.description!, /Imported · destination/);
      assert.deepEqual(stalled.blocks?.[0], { kind: 'identity', text: ctx.address });
      assert.equal(stalled.blocks?.[1]?.kind, 'warning');
      assert.equal(stalled.description!.split(ctx.address).length, 2);
      assert.doesNotMatch(stalled.description!, /\/private/);
      assert.match(stalled.details!.text, /\/private.*MEDIAMANAGER_TARGET/s);
      assert.ok(!JSON.stringify(stalled).includes(ticket));
      assert.equal(stalled.returnToSignIn, undefined);
      assert.equal(stalled.pollIntervalMs, undefined);
      assert.ok((await connection.submit({}, AbortSignal.timeout(2000))).pollIntervalMs);
    } else if (!next.returnToSignIn) {
      assert.match(next.description!, /Do not enter your password/);
      assert.equal(next.submitLabel, 'Check progress');
    }
    await connection.dispose?.();
    assert.deepEqual(actions, ['status', 'activate']);
    assert.deepEqual(await ctx.storage.listKeys(), []);
  }
});

test('recovery posts secrets only in the selected server body and discards rejected codes', async () => {
  for (const begin of [manager, jellyfin, emby]) {
    const foreign = begin === emby;
    let attempts = 0;
    const ctx = context(async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.search, '');
      const path = url.pathname.slice((foreign ? '/mounted/emby/' : '/mounted/').length);
      if (path === 'System/Info/Public') return Response.json({ Id: 'one', Version: '12.4', StartupWizardCompleted: true });
      const type = new Headers(init?.headers).get('Content-Type');
      assert.equal(type, foreign ? 'application/x-www-form-urlencoded; charset=UTF-8' : 'application/json');
      const body = foreign ? Object.fromEntries(new URLSearchParams(String(init?.body))) : JSON.parse(String(init?.body));
      if (path === 'Users/ForgotPassword') {
        assert.deepEqual(body, { EnteredUsername: 'Test + owner' });
        return Response.json({ Action: 'PinCode', PinFile: '/private/pin.json' });
      }
      assert.equal(path, 'Users/ForgotPassword/Pin');
      attempts++;
      if (attempts === 1) return new Response(null, { status: 404 });
      assert.deepEqual(body, { Pin: 'AC-81-00-2B' });
      return Response.json({ Success: true, UsersReset: ['Test + owner'] });
    });
    const flow = driver(await begin(ctx));
    assert.match((await flow.submit({ username: 'Test + owner' })).description!, /private\/pin/);
    const retry = await flow.submit({ pin: 'expired-value' });
    assert.deepEqual(retry.blocks?.[0], { kind: 'identity', text: ctx.address });
    assert.equal(flow.inputs().pin, '');
    assert.doesNotMatch(JSON.stringify(retry), /expired-value/);
    const done = await flow.submit({ pin: 'AC-81-00-2B' });
    assert.deepEqual(done.blocks?.[0], { kind: 'identity', text: ctx.address });
    assert.match(done.description!, foreign ? /blank password/ : /code you entered/);
    assert.doesNotMatch(JSON.stringify(done), /AC-81-00-2B/);
    assert.deepEqual(await ctx.storage.listKeys(), []);
  }
});
