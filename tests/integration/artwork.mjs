import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { validImageAttachment, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

// The wire contract is checked independently of the plugin. Decode the returned
// file as servers may transcode or strip ancillary chunks on upload.
export function artworkSamples() {
  const image = (color, size) => execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-f', 'lavfi',
    '-i', 'color=c=' + color + ':size=' + size, '-frames:v', '1', '-threads', '1', '-c:v', 'png', '-f', 'image2pipe', 'pipe:1']);
  return [image('red', '160x96'), image('blue', '192x128')];
}

export async function assertArtwork(response, color) {
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /^image\//iu);
  const bytes = Buffer.from(await response.arrayBuffer());
  const pixels = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1',
    '-threads', '1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', 'pipe:1'], { input: bytes });
  assert.ok(pixels.length >= 3);
  const offset = Math.floor(pixels.length / 6) * 3;
  const [r, g, b] = pixels.subarray(offset, offset + 3);
  assert.ok(g < 30 && (color === 'red' ? r > 225 && b < 30 : b > 225 && r < 30), 'Unexpected artwork color');
}

export async function verifyArtwork(t, source, kind, id, original) {
  const metadata = await source.loadAdminState('metadata:' + id, 'form');
  const page = metadata.pages.find(option => option.value === 'metadata:images:' + id);
  assert.ok(page);
  const open = async () => {
    const view = await source.loadAdminState(page.value, 'form');
    assert.ok(validateUiSchema(view.schema).valid);
    assert.deepEqual(Object.keys(view.baselineSnapshot).sort(), kind === 'emby' ? ['revision'] : ['page', 'revision']);
    assert.deepEqual(view.values, {});
    assert.ok(!JSON.stringify(view).includes('data:image/'));
    return view;
  };
  const initial = await open();
  const field = (view, key) => view.schema.sections.flatMap(group => group.fields).find(option => option.id === key);
  if (original) {
    assert.ok(validImageAttachment(original));
    assert.equal(field(initial, 'previewPrimary')?.kind, 'image-preview');
    assert.ok(validImageAttachment(await source.readAdminImage(initial.baselineSnapshot, 'previewPrimary')));
  } else assert.equal(field(initial, 'previewPrimary'), undefined);
  assert.equal(field(initial, 'previewBackdrop0'), undefined);
  const gallery = await source.loadAdminState(initial.pages[0].value, 'form');
  assert.ok(validateUiSchema(gallery.schema).valid);
  assert.ok(field(gallery, 'noProviders') || field(gallery, 'searchImages'));
  await assert.rejects(source.readAdminImage(initial.baselineSnapshot, 'previewPrimary'), /configuration-changed/);
  const act = async (state, key, payload) => {
    const button = field(state, key);
    assert.equal(button?.kind, 'danger-action', key);
    assert.equal(button.attachment, payload ? 'image' : undefined);
    const result = await source.performAdminAction(key, payload ? { [key]: payload } : {}, state.baselineSnapshot);
    assert.equal(result.outcome, 'completed', key);
    return open();
  };
  const preview = async (state, key, color) => {
    assert.equal(field(state, key)?.kind, 'image-preview', key);
    const data = await source.readAdminImage(state.baselineSnapshot, key);
    assert.ok(validImageAttachment(data));
    await assertArtwork(await fetch(data), color);
  };
  const [a, b] = artworkSamples();
  const jpeg = execFileSync('ffmpeg', ['-nostdin', '-loglevel', 'error', '-i', 'pipe:0', '-frames:v', '1',
    '-threads', '1', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1'], { input: b });
  const red = 'data:image/png;base64,' + a.toString('base64');
  const blue = 'data:image/jpeg;base64,' + jpeg.toString('base64');
  let state = await act(await open(), 'uploadPrimary', red);
  await preview(state, 'previewPrimary', 'red');
  state = await act(state, 'uploadPrimary', blue);
  await preview(state, 'previewPrimary', 'blue');
  state = await act(state, 'uploadBackdrop', red);
  state = await act(state, 'uploadBackdrop', blue);
  await preview(state, 'previewBackdrop0', 'red');
  await preview(state, 'previewBackdrop1', 'blue');
  state = await act(state, 'laterBackdrop0');
  await preview(state, 'previewBackdrop0', 'blue');
  await preview(state, 'previewBackdrop1', 'red');
  state = await act(state, 'deleteBackdrop1');
  assert.equal(field(state, 'previewBackdrop1'), undefined);
  await preview(state, 'previewBackdrop0', 'blue');
  state = await act(state, 'deleteBackdrop0');
  state = await act(state, 'deletePrimary');
  assert.equal(field(state, 'previewPrimary'), undefined);
  if (original) state = await act(state, 'uploadPrimary', original);
  assert.deepEqual(state.schema, initial.schema);
  t.diagnostic(kind + ' returned to the original image list after PNG and JPEG edits');
}

export async function verifyArtworkProtocol(t, kind, id, request) {
  const item = 'Items/' + id, path = item + '/Images';
  const inspect = async () => (await request(path)).json();
  const providers = await (await request(item + '/RemoteImages/Providers')).json();
  assert.ok(Array.isArray(providers));
  const remote = await (await request(item + '/RemoteImages?Type=Primary&ProviderName=IsolatedFixture&Limit=1')).json();
  assert.deepEqual(remote.Images, []);
  t.diagnostic(JSON.stringify({ kind, providerFields: Object.keys(providers[0] ?? {}).sort(), remote: Object.keys(remote).sort() }));
  const initial = await inspect();
  assert.ok(!initial.some(row => ['Backdrop', 'Primary'].includes(row.ImageType)), 'The isolated film must have no existing cover or backdrops');
  const [red, blue] = artworkSamples();
  const check = async (target, color) => assertArtwork(await request(path + target + '?format=Png'), color);
  const upload = async (type, image) => {
    const response = await request(path + '/' + type, 'POST', image);
    t.diagnostic(type + ' ' + response.status);
  };
  const remove = target => request(path + target + (kind === 'emby' ? '/Delete' : ''), kind === 'emby' ? 'POST' : 'DELETE');
  await upload('Primary', red);
  await check('/Primary', 'red');
  await upload('Primary', blue);
  await check('/Primary', 'blue');
  await upload('Backdrop', red);
  await upload('Backdrop', blue);
  const images = await inspect();
  t.diagnostic(JSON.stringify(images.map(({ ImageType, ImageIndex, Width, Height, ImageTag, Size }) =>
    ({ ImageType, ImageIndex, Width, Height, tagged: !!ImageTag, sized: Size > 0 }))));
  assert.equal(images.filter(row => row.ImageType === 'Primary').length, 1);
  assert.deepEqual(images.filter(row => row.ImageType === 'Backdrop').map(row => row.ImageIndex), [0, 1]);
  await check('/Backdrop/0', 'red');
  await check('/Backdrop/1', 'blue');
  await request(path + '/Backdrop/0/Index?newIndex=1', 'POST');
  await check('/Backdrop/0', 'blue');
  await check('/Backdrop/1', 'red');
  await remove('/Backdrop/1');
  await check('/Backdrop/0', 'blue');
  await remove('/Backdrop/0');
  await remove('/Primary');
  assert.deepEqual(await inspect(), initial);
}
