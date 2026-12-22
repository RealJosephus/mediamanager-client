import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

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
