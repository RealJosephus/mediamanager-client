import assert from 'node:assert/strict';
import test from 'node:test';
import { validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';
import { adminOperations } from '../../packages/plugins/media-browser-admin.mjs';
import { configurationEditor } from '../../packages/plugins/source-mediamanager/configuration-admin.mjs';

const user = '1'.repeat(32), id = '2'.repeat(32), item = 'Items/' + id;
const page = 'metadata:images:' + id;
const gallery = page + ':online';
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const preview = 'data:image/png;base64,' + png;
const token = '"private-tag"';

for (const kind of ['jellyfin', 'mediamanager', 'emby']) test(kind + ' protects splashscreen previews, replacements and deletes', async () => {
  const asset = 'Branding/Splashscreen';
  const file = '/private/branding/custom.png';
  let version = 0, location: string | null = null, race = false, writes = 0, lost = false;
  const tag = () => '"brand-' + version + '"';
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === 'System/Configuration/branding') {
      assert.equal(init?.method, undefined);
      return Response.json({ SplashscreenEnabled: false, SplashscreenLocation: location }, { headers: { ETag: tag() } });
    }
    if (path === asset + '?Format=Png') {
      if (race) {
        version++;
        if (kind === 'jellyfin') location = null;
      }
      return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
    }
    assert.equal(path, asset);
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('if-match'), kind === 'mediamanager' ? tag() : null);
    writes++;
    version++;
    if (init?.method === 'POST') {
      assert.equal(headers.get('content-type'), 'image/png');
      assert.equal(init.body, png);
      location = file;
    } else {
      assert.equal(init?.method, 'DELETE');
      location = null;
    }
    if (lost) throw Error('request');
    return new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid/', { splashscreen: kind !== 'emby',
    ...(kind === 'mediamanager' && { reviewConfiguration: configurationEditor(request) }) });
  const open = async () => {
    const view = await editor.loadAdminState('Branding', undefined, 'zh-CN');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), ['page', 'revision']);
    assert.doesNotMatch(JSON.stringify(view), /private|brand-\d|data:image/);
    assert.ok(!view.editableFields?.includes('SplashscreenLocation'));
    return view;
  };
  const before = await open();
  const upload = 'uploadSplashscreen', remove = 'deleteSplashscreen', field = 'previewSplashscreen';
  const section = before.schema.sections.find(group => group.id === 'splashscreen');
  if (kind === 'emby') {
    assert.equal(section, undefined);
    await assert.rejects(editor.readAdminImage(before.baselineSnapshot, field), /forbidden/);
    await assert.rejects(editor.performAdminAction(upload, { [upload]: preview }, before.baselineSnapshot));
    assert.equal(writes, 0);
    return;
  }
  assert.deepEqual(section?.fields.map(value => value.id), [upload]);
  assert.equal(section?.fields[0]?.attachment, 'image');
  await assert.rejects(editor.performAdminAction(remove, {}, before.baselineSnapshot), /forbidden/);
  await assert.rejects(editor.performAdminAction(upload, { [upload]: 'text' }, before.baselineSnapshot), /invalid-setting/);
  await assert.rejects(editor.performAdminAction(upload, { [upload]: preview, CustomCss: 'x' }, before.baselineSnapshot), /invalid-setting/);
  await editor.performAdminAction(upload, { [upload]: preview }, before.baselineSnapshot);
  await assert.rejects(editor.performAdminAction(upload, { [upload]: preview }, before.baselineSnapshot), /configuration-changed/);
  const current = (await open()).baselineSnapshot;
  assert.equal(await editor.readAdminImage(current, field), preview);
  race = true;
  await assert.rejects(editor.readAdminImage(current, field), /configuration-changed/);
  await assert.rejects(editor.performAdminAction(remove, {}, current), /configuration-changed/);
  assert.equal(writes, 1);
  race = false;
  location = file;
  lost = true;
  const stale = (await open()).baselineSnapshot;
  await assert.rejects(editor.performAdminAction(upload, { [upload]: preview }, stale), /request/);
  await assert.rejects(editor.performAdminAction(remove, {}, stale), /configuration-changed/);
  lost = false;
  await editor.performAdminAction(remove, {}, (await open()).baselineSnapshot);
  assert.equal(writes, 3);
  assert.equal(location, null);
});

test('a preserved hidden splashscreen stays reviewable when public display is off', async () => {
  let present = false, writes = 0;
  const editor = adminOperations(async (path, init) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '13.0.0' });
    if (path === 'System/Configuration/branding') return Response.json({ SplashscreenEnabled: false });
    if (path === 'Branding/Splashscreen?Format=Png') {
      if (!present) throw Object.assign(Error('request'), { status: 404 });
      return new Response(Buffer.from(png, 'base64'));
    }
    assert.equal(path, 'Branding/Splashscreen');
    assert.equal(init?.method, 'POST');
    present = true;
    writes++;
    return new Response(null, { status: 204 });
  }, 'https://library.invalid/', { splashscreen: { locationMode: () => 'preserved' } });
  const first = await editor.loadAdminState('Branding');
  assert.equal(first.values.brandingWarning, undefined);
  await editor.performAdminAction('uploadSplashscreen', { uploadSplashscreen: preview }, first.baselineSnapshot);
  const active = await editor.loadAdminState('Branding');
  assert.equal(active.values.SplashscreenEnabled, false);
  assert.ok(!JSON.stringify(active).includes(png));
  assert.equal(await editor.readAdminImage(active.baselineSnapshot, 'previewSplashscreen'), preview);
  present = false;
  await assert.rejects(editor.performAdminAction('deleteSplashscreen', {}, active.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 1);
});

test('a hidden splashscreen path uses the displayed image as a private revision', async () => {
  let enabled = false, image = '', writes = 0, denied = false;
  const editor = adminOperations(async (path, init) => {
    if (path === 'System/Info/Public') return Response.json({ Version: '10.10.7' });
    if (path === 'System/Configuration/branding') {
      if (init?.method === 'POST') {
        enabled = JSON.parse(String(init.body)).SplashscreenEnabled;
        image = '';
        writes++;
        return new Response(null, { status: 204 });
      }
      return Response.json({ SplashscreenEnabled: enabled });
    }
    if (path === 'Branding/Splashscreen?Format=Png') {
      assert.equal(enabled, true);
      if (denied) throw Object.assign(Error('forbidden'), { status: 403 });
      if (!image) throw Object.assign(Error('request'), { status: 404 });
      return new Response(Buffer.from(image, 'base64'));
    }
    assert.equal(path, 'Branding/Splashscreen');
    assert.equal(init?.method, 'POST');
    image = String(init.body);
    writes++;
    return new Response(null, { status: 204 });
  }, 'https://library.invalid/', { splashscreen: { locationMode: version => version === '10.10.7' ? 'reset' : 'visible' } });
  const open = () => editor.loadAdminState('Branding');
  const disabled = await open();
  assert.ok(disabled.values.brandingWarning);
  assert.ok(!disabled.editableFields?.includes('brandingWarning'));
  const upload = { uploadSplashscreen: preview };
  await assert.rejects(editor.performAdminAction('uploadSplashscreen', upload, disabled.baselineSnapshot), /forbidden/);
  const active = await editor.saveAdminState({ SplashscreenEnabled: true }, disabled.baselineSnapshot);
  assert.ok(validateUiSchema(active.schema).valid);
  await editor.performAdminAction('uploadSplashscreen', upload, active.baselineSnapshot);
  const current = await open();
  assert.ok(!JSON.stringify(current).includes(png));
  assert.equal(await editor.readAdminImage(current.baselineSnapshot, 'previewSplashscreen'), preview);
  denied = true;
  await assert.rejects(editor.performAdminAction('deleteSplashscreen', {}, current.baselineSnapshot), /forbidden/);
  denied = false;
  image = '';
  await assert.rejects(editor.readAdminImage(current.baselineSnapshot, 'previewSplashscreen'), /configuration-changed/);
  await assert.rejects(editor.performAdminAction('deleteSplashscreen', {}, current.baselineSnapshot), /configuration-changed/);
  await assert.rejects(editor.saveAdminState({ CustomCss: 'body {}' }, current.baselineSnapshot), /configuration-changed/);
  assert.equal(writes, 2);
});

for (const kind of ['jellyfin', 'emby', 'mediamanager']) test(kind + ' profile pictures stay bound to the reviewed account and image', async () => {
  const route = 'Users/' + user, photo = route + '/Images/Primary';
  const page = 'user:' + user;
  const account = { Id: user, Name: 'Reader', PrimaryImageTag: '', Configuration: { PlayDefaultAudioTrack: true },
    Policy: { EnableMediaPlayback: true } };
  let writes = 0, conflict = false, previews = 0, replaceWhileReading = false;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    if (path === route) return Response.json(account, { headers: { ETag: token } });
    if (path.startsWith(photo + '?')) {
      previews++;
      assert.equal(new URLSearchParams(path.split('?')[1]).get('Tag'), account.PrimaryImageTag);
      if (replaceWhileReading) account.PrimaryImageTag = 'replaced-in-flight';
      return new Response(Buffer.from(png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
    }
    const headers = new Headers(init?.headers);
    assert.equal(headers.get('if-match'), kind === 'mediamanager' ? token : null);
    if (conflict) throw Object.assign(new Error('stale'), { status: 412 });
    writes++;
    if (init?.body) {
      assert.equal(path, photo);
      assert.equal(init.method, 'POST');
      assert.equal(init.body, png);
      assert.equal(headers.get('content-type'), 'image/png');
      account.PrimaryImageTag = 'first-tag';
    } else {
      assert.equal(init?.method, kind === 'emby' ? 'POST' : 'DELETE');
      assert.equal(path, photo + (kind === 'emby' ? '/Delete' : ''));
      account.PrimaryImageTag = '';
    }
    return new Response(null, { status: 204 });
  };
  const editor = adminOperations(request, 'https://library.invalid/', { postDeletes: kind === 'emby',
    ...(kind === 'mediamanager' && { reviewConfiguration: configurationEditor(request) }) });
  let first = await editor.loadAdminState(page);
  assert.ok(validateUiSchema(first.schema).valid);
  const send = (file: string) => editor.performAdminAction('uploadProfileImage', { uploadProfileImage: file }, first.baselineSnapshot);
  await assert.rejects(send('data:image/png;base64,bm90LWFuLWltYWdl'), /invalid-setting/);
  await assert.rejects(editor.readAdminImage(first.baselineSnapshot, 'previewProfileImage'), /forbidden/);
  await assert.rejects(editor.performAdminAction('deleteProfileImage', {}, first.baselineSnapshot), /forbidden/);
  if (kind === 'mediamanager') {
    conflict = true;
    await assert.rejects(send(preview), /configuration-changed/);
    conflict = false;
    await assert.rejects(send(preview), /configuration-changed/);
    first = await editor.loadAdminState(page);
  }
  assert.equal(writes, 0);
  await send(preview);
  await assert.rejects(send(preview), /configuration-changed/);
  const updated = await editor.loadAdminState(page);
  assert.ok(validateUiSchema(updated.schema).valid);
  assert.doesNotMatch(JSON.stringify(updated), /first-tag|private-tag|data:image/);
  assert.equal(await editor.readAdminImage(updated.baselineSnapshot, 'previewProfileImage'), preview);
  await assert.rejects(editor.readAdminImage(updated.baselineSnapshot, 'previewPrimary'), /forbidden/);
  account.PrimaryImageTag = 'changed/elsewhere';
  const remove = () => editor.performAdminAction('deleteProfileImage', {}, updated.baselineSnapshot);
  await assert.rejects(editor.readAdminImage(updated.baselineSnapshot, 'previewProfileImage'), /configuration-changed/);
  assert.equal(previews, 1);
  const pending = await editor.loadAdminState(page);
  replaceWhileReading = true;
  await assert.rejects(editor.readAdminImage(pending.baselineSnapshot, 'previewProfileImage'), /configuration-changed/);
  assert.equal(previews, 2);
  await assert.rejects(editor.performAdminAction('deleteProfileImage', {}, pending.baselineSnapshot), /configuration-changed/);
  await assert.rejects(remove(), /configuration-changed/);
  assert.equal(writes, 1);
  const last = await editor.loadAdminState(page);
  await assert.rejects(remove(), /configuration-changed/);
  await editor.performAdminAction('deleteProfileImage', {}, last.baselineSnapshot);
  assert.equal(writes, 2);
  assert.equal(account.PrimaryImageTag, '');
});

function setup(linked = false) {
  const account = { Id: user, Policy: { IsAdministrator: true } };
  const media = { Id: id, Type: 'Movie', Name: 'Short film', Path: 'Z:\\private\\Gallery\\Bay.jpg' };
  const writes: string[] = [], reads: string[] = [];
  const rows = Array.from({ length: 10 }, (_, index) => ({ ImageType: 'Backdrop', ImageIndex: index,
    Path: '/private/location/' + index + '.png', Width: 1, Height: 1 }));
  const offers = Array.from({ length: 10 }, (_, index) => ({ Type: 'Primary', ProviderName: 'North & South', Language: 'en',
    Url: 'https://art.example/full/' + index + '?quality=1&licensed=yes', ThumbnailUrl: 'https://art.example/preview/' + index }));
  let changing = false, loseReply = false, revision = token, unavailable = false;
  const request: Parameters<typeof adminOperations>[0] = async (path, init) => {
    const url = new URL(path, 'https://library.invalid/');
    assert.equal(url.origin, 'https://library.invalid');
    const match = new Headers(init?.headers).get('if-match');
    if (path === 'Users/' + user) return Response.json(account);
    if (path === 'Users/' + user + '/' + item) return Response.json(media);
    if (url.pathname === '/' + item + '/Images') {
      if (!linked && !match) assert.equal(url.searchParams.get('EnableImageRevision'), 'true');
      if (match && match !== revision) throw Object.assign(new Error('request'), { status: 412 });
      return Response.json(rows, { headers: { ETag: revision } });
    }
    if (path === item + '/RemoteImages/Providers') return Response.json(unavailable ? [] :
      [{ Name: 'North & South', SupportedImages: ['Primary', 'Backdrop', 'Unrecognized'] }]);
    if (url.pathname === '/' + item + '/RemoteImages') {
      reads.push(path);
      assert.equal(url.searchParams.get('Type'), 'Primary');
      assert.equal(url.searchParams.get('ProviderName'), 'North & South');
      assert.equal(url.searchParams.get('IncludeAllLanguages'), 'true');
      const start = Number(url.searchParams.get('StartIndex')), limit = Number(url.searchParams.get('Limit'));
      assert.equal(limit, 8);
      return Response.json({ TotalRecordCount: offers.length, Images: offers.slice(start, start + limit) });
    }
    if (init?.method === 'POST' || init?.method === 'DELETE') {
      assert.equal(match, linked ? null : revision);
      writes.push(path);
      if (loseReply) throw new Error('request');
      return new Response(null, { status: 204 });
    }
    assert.ok(path.startsWith(item + '/Images/Backdrop/') || path.startsWith(item + '/Images/Primary?'));
    return new Response(Buffer.from(changing ? png.replace('mNk', 'mNn') : png, 'base64'), { headers: { 'Content-Type': 'image/png' } });
  };
  return { ...adminOperations(request, 'https://library.invalid', { currentUser: user, metadataFormat: linked ? 'linked' : 'item',
    reviewConfiguration: linked ? undefined : configurationEditor(request) }), account, writes, reads, offers, media, rows,
    change() { changing = true; }, revoke() { account.Policy.IsAdministrator = false; }, lose() { loseReply = true; },
    update() { revision = '"new"'; }, disable() { unavailable = true; } };
}

test('photo originals can be previewed without offering local or provider replacement', async () => {
  for (const linked of [true, false]) {
    const editor = setup(linked);
    editor.media.Type = 'Photo';
    const primary = { ImageType: 'Primary', ImageIndex: 0, Path: 'file:///Z:/private/Gallery/bay.jpg', Width: 1, Height: 1 };
    editor.rows.push(primary);
    for (const identity of [primary.Path, '', editor.media.Path]) {
      primary.Path = identity;
      const state = await editor.loadAdminState(page);
      assert.ok(validateUiSchema(state.schema).valid);
      assert.doesNotMatch(JSON.stringify(state), /private|Bay\.jpg/i);
      const fields = state.schema.sections.flatMap(section => section.fields).map(field => field.id);
      assert.ok(fields.includes('previewPrimary') && fields.includes('uploadBackdrop'));
      assert.ok(!fields.includes('uploadPrimary') && !fields.includes('deletePrimary'));
      assert.equal(await editor.readAdminImage(state.baselineSnapshot, 'previewPrimary'), preview);
      await assert.rejects(editor.performAdminAction('deletePrimary', {}, state.baselineSnapshot), /forbidden/);
      await assert.rejects(editor.performAdminAction('uploadPrimary', { uploadPrimary: preview }, state.baselineSnapshot), /forbidden/);
    }
    const remote = await editor.loadAdminState(gallery);
    const choice = remote.schema.sections[0]!.fields.find(field => field.id === 'imageProvider');
    assert.deepEqual(choice?.options?.map(option => option.label), ['North & South · Backdrop']);
    primary.Path = 'Z:\\private\\metadata\\cover.png';
    const separate = await editor.loadAdminState(page);
    editor.media.Path = primary.Path;
    await assert.rejects(editor.performAdminAction('deletePrimary', {}, separate.baselineSnapshot), /configuration-changed/);
    assert.deepEqual(editor.writes, []);
    editor.media.Type = 'PhotoAlbum';
    const album = await editor.loadAdminState(page);
    await editor.performAdminAction('deletePrimary', {}, album.baselineSnapshot);
    assert.deepEqual(editor.writes, [item + '/Images/Primary' + (linked ? '/Delete' : '')]);
  }
});

test('online image results are paged, private, rechecked and cannot accept caller-supplied URLs', async () => {
  const editor = setup();
  const inputs = { imageProvider: '0', allImageLanguages: true };
  const open = async () => {
    const state = await editor.loadAdminState(gallery);
    assert.ok(validateUiSchema(state.schema).valid);
    assert.doesNotMatch(JSON.stringify(state), /art\.example|private|licensed/);
    return state.baselineSnapshot;
  };
  const start = await open();
  assert.equal(editor.reads.length, 0);
  await assert.rejects(editor.performAdminAction('searchImages', { ...inputs, imageProvider: '2' }, start), /invalid-setting/);
  await editor.performAdminAction('searchImages', inputs, start);
  const first = await open();
  assert.equal(await editor.readAdminImage(first, 'candidate0'), editor.offers[0]!.ThumbnailUrl);
  await assert.rejects(editor.readAdminImage(first, 'candidate8'), /forbidden/);
  await assert.rejects(editor.performAdminAction('download0', { ...inputs, url: 'https://unknown.example' }, first), /invalid-setting/);
  await assert.rejects(editor.performAdminAction('download0', { ...inputs, allImageLanguages: false }, first), /invalid-setting/);
  await editor.performAdminAction('laterResults', inputs, first);
  const second = await open();
  assert.equal(await editor.readAdminImage(second, 'candidate9'), editor.offers[9]!.ThumbnailUrl);
  const saved = editor.offers[9]!.Url;
  editor.offers[9]!.Url = 'https://art.example/new';
  await assert.rejects(editor.performAdminAction('download9', inputs, second), /configuration-changed/);
  assert.deepEqual(editor.writes, []);
  editor.offers[9]!.Url = saved;
  await editor.performAdminAction('download9', inputs, second);
  await assert.rejects(editor.performAdminAction('download9', inputs, second), /configuration-changed/);
  const written = new URL(String(editor.writes[0]), 'https://library.invalid');
  assert.equal(written.pathname, '/' + item + '/RemoteImages/Download');
  assert.deepEqual(Object.fromEntries(written.searchParams), { Type: 'Primary', ProviderName: 'North & South', ImageUrl: saved });
  assert.equal(editor.writes.length, 1);
  const next = await open();
  editor.disable();
  await assert.rejects(editor.performAdminAction('download8', inputs, next), /configuration-changed/);
  editor.revoke();
  await assert.rejects(editor.readAdminImage(next, 'candidate8'), /forbidden/);
  await assert.rejects(editor.loadAdminState(page), /forbidden/);
});

test('same-sized image changes, stale positions and lost responses cannot result in an unreviewed write', async () => {
  const linked = setup(true);
  const first = await linked.loadAdminState(page);
  assert.ok(validateUiSchema(first.schema).valid);
  assert.doesNotMatch(JSON.stringify(first), /private/);
  assert.equal(await linked.readAdminImage(first.baselineSnapshot, 'previewBackdrop1'), preview);
  linked.change();
  await assert.rejects(linked.performAdminAction('deleteBackdrop1', {}, first.baselineSnapshot), /configuration-changed/);
  await assert.rejects(linked.performAdminAction('laterBackdrop1', {}, first.baselineSnapshot), /configuration-changed/);
  assert.deepEqual(linked.writes, []);
  await linked.performAdminAction('laterImages', {}, first.baselineSnapshot);
  const second = await linked.loadAdminState(page);
  await assert.rejects(linked.readAdminImage(first.baselineSnapshot, 'previewBackdrop1'), /configuration-changed/);
  await assert.rejects(linked.performAdminAction('deleteBackdrop1', {}, second.baselineSnapshot), /forbidden/);
  await linked.performAdminAction('deleteBackdrop9', {}, second.baselineSnapshot);
  assert.deepEqual(linked.writes, [item + '/Images/Backdrop/9/Delete']);

  const editor = setup();
  const a = await editor.loadAdminState(page);
  editor.update();
  await assert.rejects(editor.performAdminAction('uploadPrimary', { uploadPrimary: preview }, a.baselineSnapshot), /configuration-changed/);
  const b = await editor.loadAdminState(page);
  editor.lose();
  const upload = () => editor.performAdminAction('uploadPrimary', { uploadPrimary: preview }, b.baselineSnapshot);
  await assert.rejects(upload(), /request/);
  await assert.rejects(upload(), /configuration-changed/);
  assert.deepEqual(editor.writes, [item + '/Images/Primary']);
});
