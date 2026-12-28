import assert from 'node:assert/strict';
import test from 'node:test';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { inlineNetwork } from '../../packages/plugins/source-emby/network-admin.mjs';
import { libraryEditor } from '../../packages/plugins/source-mediamanager/library-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const address = 'https://library.example/subpath';
const id = 'a'.repeat(32);

test('overview and full server settings require a matching readback even after a successful HTTP response', async () => {
  for (const page of [undefined, 'server']) {
    let writes = 0;
    const config = { ServerName: 'Cinema', MinResumePct: 5, MaxResumePct: 90, EnableMetrics: false };
    const request = async (path: string, init?: RequestInit) => {
      assert.equal(path, 'System/Configuration');
      if (init?.method !== 'POST') return Response.json(config, { headers: { ETag: '"' + writes + '"' } });
      assert.equal(new Headers(init.headers).get('if-match'), '"' + writes + '"');
      writes++;
      const received = JSON.parse(String(init.body));
      // Simulate a partial write and then an unrelated concurrent edit.
      config.ServerName = received.ServerName;
      if (writes > 1) {
        Object.assign(config, received);
        config.MinResumePct = 10;
      }
      return new Response(null, { status: 204 });
    };
    const admin = adminOperations(request, address, { backups: 'none', reviewConfiguration: configurationEditor(request) });
    const changes = { ServerName: 'Screening room', EnableMetrics: true };
    const first = await admin.loadAdminState(page);
    await assert.rejects(admin.saveAdminState(changes, first.baselineSnapshot), /configuration-unverified/);
    await assert.rejects(admin.saveAdminState(changes, first.baselineSnapshot), /configuration-changed/);
    assert.equal(writes, 1);
    const next = await admin.loadAdminState(page);
    const saved = await admin.saveAdminState({ EnableMetrics: true }, next.baselineSnapshot);
    assert.equal(saved.values.EnableMetrics, true);
    assert.equal(config.MinResumePct, 10);
    assert.equal(writes, 2);
  }
});

test('plugin receipts compare credentials privately and distinguish unordered members from ordered lists', async () => {
  const page = 'plugin:' + id;
  const config = { ApiKey: 'private-original', Rules: [{ a: 1, b: 2 }] };
  let writes = 0;
  const admin = adminOperations(async (route, init) => {
    if (route === 'web/ConfigurationPages') return Response.json([]);
    assert.equal(route, 'Plugins/' + id + '/Configuration');
    if (init?.method !== 'POST') return Response.json(config);
    writes++;
    // The first save ignores the changed credential. Subsequent writes
    // reorder object properties, then also reorder the actual rule list.
    const next = JSON.parse(String(init.body));
    if (writes > 1) {
      config.ApiKey = next.ApiKey;
      config.Rules = next.Rules.map(({ a, b }: { a: number; b: number }) => ({ b, a }));
      if (writes === 3) config.Rules.reverse();
    }
    return new Response(null, { status: 204 });
  }, address);
  const first = await admin.loadAdminState(page);
  assert.doesNotMatch(JSON.stringify(first), /private-/);
  await assert.rejects(admin.saveAdminState({ ApiKey: 'private-new' }, first.baselineSnapshot),
    { message: 'configuration-unverified' });
  const second = await admin.loadAdminState(page);
  const rules = [{ a: 3, b: 4 }, { a: 5, b: 6 }];
  const saved = await admin.saveAdminState({ Rules: JSON.stringify(rules), ApiKey: 'private-new' }, second.baselineSnapshot);
  assert.doesNotMatch(JSON.stringify(saved), /private-/);
  assert.equal(config.ApiKey, 'private-new');
  await assert.rejects(admin.saveAdminState({ Rules: JSON.stringify([...rules].reverse()) }, saved.baselineSnapshot),
    { message: 'configuration-unverified' });
  assert.equal(writes, 3);
});

test('a replaced form cannot write, publish a late response or retry an uncertain commit', async () => {
  for (const block of ['check', 'write', 'confirm', 'disconnect'] as const) {
    const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
    let saved = 'Original', pending = false, writes = 0;
    const admin = adminOperations(async (path, init) => {
      assert.equal(path, 'System/Configuration');
      const send = init?.method === 'POST';
      if (send) {
        writes++;
        saved = JSON.parse(String(init.body)).ServerName;
        if (block === 'disconnect' && pending) throw Error('socket closed after writing');
      }
      const response = Response.json({ ServerName: saved });
      if (pending && block === (send ? 'write' : writes ? 'confirm' : 'check')) {
        pending = false;
        entered.resolve();
        await finish.promise;
      }
      return response;
    }, address);
    const first = await admin.loadAdminState('server');
    pending = true;
    const change = () => admin.saveAdminState({ ServerName: 'First' }, first.baselineSnapshot);
    const attempted = assert.rejects(change(), block === 'check' ? /configuration-changed/ : /configuration-unverified/);
    if (block === 'disconnect') {
      await attempted;
      pending = false;
    } else {
      await entered.promise;
      if (block !== 'check') await assert.rejects(change(), /configuration-changed/);
    }
    const next = await admin.loadAdminState('server');
    finish.resolve();
    await attempted;
    await assert.rejects(change(), /configuration-changed/);
    assert.equal(writes, block === 'check' ? 0 : 1);
    const receipt = await admin.saveAdminState({ ServerName: 'Second' }, next.baselineSnapshot);
    assert.equal(receipt.values.ServerName, 'Second');
  }
});

test('account receipts bind both rating scores, access membership and preferences to the reviewed account', async () => {
  const first = 'b'.repeat(32), second = 'c'.repeat(32);
  const account = { Id: id, Name: 'Reader', Configuration: { PlayDefaultAudioTrack: true },
    Policy: { MaxParentalRating: 7, MaxParentalSubRating: 1, EnabledFolders: [] as string[] } };
  let writes = 0;
  const admin = adminOperations(async (route, init) => {
    if (route === 'Users/' + id) return Response.json(account);
    if (route === 'Localization/ParentalRatings') return Response.json([
      { Name: 'General', RatingScore: { score: 7, subScore: 1 } }, { Name: 'Fantasy', RatingScore: { score: 7, subScore: 2 } },
    ]);
    if (route === 'Library/MediaFolders?IsHidden=false') return Response.json({ Items: [
      { Id: first, Name: 'Family' }, { Id: second, Name: 'Sports' },
    ] });
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init.body));
    writes++;
    if (writes <= 3) {
      assert.equal(route, 'Users/' + id + '/Policy');
      if (writes === 1) assert.equal(body.MaxParentalSubRating, 2);
      if (writes === 2) account.Policy.EnabledFolders = [second];
      if (writes === 3) Object.assign(account.Policy, body, { EnabledFolders: [second, first.toUpperCase()] });
    } else {
      assert.equal(route, 'Users/' + id + '/Configuration');
      if (writes === 5) Object.assign(account, { Configuration: body, Id: second });
    }
    return new Response(null, { status: 204 });
  }, address);
  const apply = async (changes: Record<string, unknown>) => {
    const view = await admin.loadAdminState('user:' + id);
    return admin.saveAdminState(changes, view.baselineSnapshot);
  };
  const rating = { 'policy.MaxParentalRating': 'rating.7.2' };
  const folders = { 'policy.EnabledFolders': [first, second] };
  await assert.rejects(apply(rating), /configuration-unverified/);
  await assert.rejects(apply(folders), /configuration-unverified/);
  const verified = await apply({ ...rating, ...folders });
  assert.equal(verified.values['policy.MaxParentalRating'], 'rating.7.2');
  await assert.rejects(apply({ 'preferences.PlayDefaultAudioTrack': false }), /configuration-unverified/);
  await assert.rejects(apply({ 'preferences.PlayDefaultAudioTrack': false }), /configuration-unverified/);
  assert.equal(writes, 5);
});

test('library receipts distinguish omitted overrides, ignored image rules and a replacement with the same name', async () => {
  const root = 'Library/VirtualFolders';
  const options = { EnableRealtimeMonitor: false, TypeOptions: [] };
  const folder = { ItemId: id, Name: 'Films', CollectionType: 'movies', Locations: ['/videos'], LibraryOptions: options };
  let writes = 0;
  const request = async (route: string, init?: RequestInit) => {
    if (route === root) return Response.json([folder]);
    if (route.startsWith('Libraries/AvailableOptions?')) return Response.json({
      TypeOptions: [{ Type: 'Movie', SupportedImageTypes: ['Primary'] }],
    });
    if (route === 'Localization/Cultures') return Response.json([{ TwoLetterISOLanguageName: 'en', ThreeLetterISOLanguageName: 'eng' }]);
    if (route === 'Localization/Countries') return Response.json([{ TwoLetterISORegionName: 'US' }]);
    if (route === 'System/Configuration') return Response.json({ MinResumePct: 7 });
    assert.equal(route, root + '/LibraryOptions');
    assert.equal(init?.method, 'POST');
    const body = JSON.parse(String(init.body));
    assert.equal(body.Id, id);
    writes++;
    if (writes === 1) assert.equal(body.LibraryOptions.MinResumePct, 7);
    if (writes === 2) assert.equal(body.LibraryOptions.TypeOptions[0].ImageOptions[0].Limit, 4);
    if (writes === 4) {
      Object.assign(options, body.LibraryOptions);
      folder.ItemId = 'c'.repeat(32);
    }
    return new Response(null, { status: 204 });
  };
  const admin = adminOperations(request, address, { libraryEditor: libraryEditor(request) });
  const apply = async (changes: Record<string, unknown>, page = 'library:Films') => {
    const view = await admin.loadAdminState(page);
    return admin.saveAdminState(changes, view.baselineSnapshot);
  };
  await assert.rejects(apply({ 'options.MinResumePct': 7 }), /configuration-unverified/);
  await assert.rejects(apply({ 'options.image.Primary.Limit': 4 }, 'library:Films:type:Movie'), /configuration-unverified/);
  await assert.rejects(apply({ 'options.EnableRealtimeMonitor': true }), /configuration-unverified/);
  await assert.rejects(apply({ 'options.EnableRealtimeMonitor': true }), /configuration-unverified/);
  assert.equal(writes, 4);
});

test('automatic guide days may serialize as absent, but an explicit guide length must survive', async () => {
  let days: number | undefined = 7;
  const admin = adminOperations(async (route, init) => {
    assert.equal(route.toLowerCase(), 'system/configuration/livetv');
    if (init?.method !== 'POST') return Response.json({ GuideDays: days });
    if (JSON.parse(String(init.body)).GuideDays === null) days = undefined;
    return new Response(null, { status: 204 });
  }, address);
  const initial = await admin.loadAdminState('LiveTv');
  const current = await admin.saveAdminState({ GuideDays: 'auto' }, initial.baselineSnapshot);
  assert.equal(current.values.GuideDays, 'auto');
  await assert.rejects(admin.saveAdminState({ GuideDays: '9' }, current.baselineSnapshot), /configuration-unverified/);
});

test('a write-only certificate does not hide a missing network edit or relax verification on readable endpoints', async () => {
  let secret = '';
  const config: Record<string, unknown> = { HttpServerPortNumber: 8096, EnableRemoteAccess: true };
  const admin = adminOperations(async (route, init) => {
    assert.equal(route, 'System/Configuration');
    if (init?.method !== 'POST') return Response.json(config);
    secret = JSON.parse(String(init.body)).CertificatePassword;
    return new Response(null, { status: 204 });
  }, address, { inlineNetwork });
  const start = await admin.loadAdminState('network');
  const next = await admin.saveAdminState({ CertificatePassword: 'new-private' }, start.baselineSnapshot);
  assert.equal(secret, 'new-private');
  assert.doesNotMatch(JSON.stringify(next), /private/);
  await assert.rejects(admin.saveAdminState({ CertificatePassword: 'other-private', EnableRemoteAccess: false }, next.baselineSnapshot),
    /configuration-unverified/);
  config.CertificatePassword = 'previous-private';
  const visible = await admin.loadAdminState('network');
  await assert.rejects(admin.saveAdminState({ CertificatePassword: 'new-private' }, visible.baselineSnapshot), /configuration-unverified/);
});

test('server provider lists require the requested order and cannot submit after the template owner is replaced', async () => {
  const page = 'provider-defaults', path = 'System/Configuration';
  const entered = Promise.withResolvers<void>(), finish = Promise.withResolvers<void>();
  const defaults = { DisabledMetadataSavers: [], LocalMetadataReaderOrder: [], DisabledMetadataFetchers: [],
    MetadataFetcherOrder: ['First', 'Second'], DisabledImageFetchers: [], ImageFetcherOrder: [] };
  const doc = { MetadataOptions: [{ ItemType: 'Movie', ...defaults, Token: 'private-original' }] };
  let writes = 0;
  const admin = adminOperations(async (route, init) => {
    if (route.startsWith('Libraries/AvailableOptions?')) return Response.json({
      TypeOptions: [{ Type: 'Movie', MetadataFetchers: [{ Name: 'First' }, { Name: 'Second' }] }],
    });
    if (route === path + '/MetadataOptions/Default') {
      entered.resolve();
      await finish.promise;
      return Response.json({ ...defaults, Token: 'private-template' });
    }
    assert.equal(route, path);
    if (init?.method !== 'POST') return Response.json(doc);
    writes++;
    return new Response(null, { status: 204 });
  }, address);
  const initial = await admin.loadAdminState(page);
  const add = { types: [{ row: 't.0', type: 'Movie' }, { row: '', type: 'Book' }] };
  const pending = assert.rejects(admin.saveAdminState(add, initial.baselineSnapshot), /configuration-changed/);
  await entered.promise;
  const detail = await admin.loadAdminState(page + ':Movie');
  finish.resolve();
  await pending;
  assert.equal(writes, 0);
  assert.doesNotMatch(JSON.stringify(detail), /private-/);
  const edits = { MetadataFetcherOrder: [{ name: 'Second' }, { name: 'First' }] };
  await assert.rejects(admin.saveAdminState(edits, detail.baselineSnapshot), /configuration-unverified/);
  await assert.rejects(admin.saveAdminState(edits, detail.baselineSnapshot), /configuration-changed/);
  const fresh = await admin.loadAdminState(page);
  await assert.rejects(admin.saveAdminState(add, fresh.baselineSnapshot), /configuration-unverified/);
  assert.equal(writes, 2);
});
