import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validImageAttachment, validateUiSchema } from '../../packages/plugin-sdk/src/index.ts';

const albumName = 'Coastal walks';
const frame = 'Harbour 01';
const camera = 'Rangefinder';

// A real IFD0 Make entry in the first JPEG, independent of the image decoder.
function withCamera(bytes) {
  assert.equal(bytes.readUInt16BE(0), 0xffd8);
  const label = Buffer.from(camera + '\0', 'ascii');
  const tiff = Buffer.alloc(26);
  tiff.write('II'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8);
  tiff.writeUInt16LE(0x10f, 10); tiff.writeUInt16LE(2, 12);
  tiff.writeUInt32LE(label.length, 14); tiff.writeUInt32LE(tiff.length, 18);
  const exif = Buffer.concat([Buffer.from('Exif\0\0'), tiff, label]);
  const marker = Buffer.from([255, 225, 0, 0]);
  marker.writeUInt16BE(exif.length + 2, 2);
  return Buffer.concat([bytes.subarray(0, 2), marker, exif, bytes.subarray(2)]);
}

export async function makePhotoFixture(directory) {
  const album = join(directory, albumName);
  await mkdir(album, { recursive: true });
  const encode = ['-nostdin', '-loglevel', 'error', '-f', 'lavfi', '-i'];
  execFileSync('ffmpeg', [...encode, 'color=red:size=960x480:rate=1', '-frames:v', '41',
    '-threads', '1', '-q:v', '2', join(album, 'Harbour %02d.jpg')]);
  const first = join(album, frame + '.jpg');
  await writeFile(first, withCamera(await readFile(first)));
  execFileSync('ffmpeg', [...encode, 'color=blue:size=128x72:rate=4', '-t', '2', '-an',
    '-c:v', 'libx264', '-profile:v', 'baseline', '-threads', '1', join(album, 'Waves.mp4')]);
}

async function verifyImage(address, origin, width) {
  const url = new URL(address);
  assert.equal(url.origin, origin);
  const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
  assert.equal(response.status, 200);
  assert.match(response.headers.get('Content-Type'), /^image\//i);
  const input = Buffer.from(await response.arrayBuffer());
  const probe = JSON.parse(execFileSync('ffprobe', ['-loglevel', 'error', '-show_entries', 'stream=width,height',
    '-of', 'json', 'pipe:0'], { input }));
  assert.deepEqual(probe.streams.map(item => [item.width, item.height]), [[width, width / 2]]);
  const [red, green, blue] = execFileSync('ffmpeg', ['-loglevel', 'error', '-i', 'pipe:0', '-vf', 'scale=1:1',
    '-pix_fmt', 'rgb24', '-frames:v', '1', '-f', 'rawvideo', 'pipe:1'], { input });
  assert.ok(red > 220 && green < 25 && blue < 25);
}

export async function verifyPhotos(t, { catalog, origin, kind, query, eventually }) {
  // Check server enumeration independently, including the video filtered by
  // the source. Wait for the last JPEG and its metadata during upstream scans.
  let counts = {};
  async function indexed() {
    const { Items } = await query('Users/' + catalog.userId + '/Items?' + new URLSearchParams({
      Recursive: 'true', IncludeItemTypes: 'Photo,PhotoAlbum,Video', SortBy: 'SortName', Limit: '100',
    }));
    counts = {};
    for (const item of Items) counts[item.Type] = (counts[item.Type] || 0) + 1;
    return counts.Photo === 41 && counts.PhotoAlbum === 1 && counts.Video >= 1 ? Items : undefined;
  }
  let rows;
  try { rows = eventually ? await eventually('the scanned photo album and its companion video', indexed) : await indexed(); }
  finally { t.diagnostic('Scanned item types: ' + JSON.stringify(counts)); }
  assert.ok(rows);
  const album = rows.find(row => row.Type === 'PhotoAlbum');
  assert.equal(album.Name, albumName);
  const members = await query('Users/' + catalog.userId + '/Items?' + new URLSearchParams({
    ParentId: album.Id, Recursive: 'false', Limit: '100',
  }));
  assert.equal(members.Items.filter(item => item.Type === 'Photo').length, 41);
  assert.ok(members.Items.some(item => item.Type === 'Video' && item.Name === 'Waves'));
  const root = await catalog.browsePhotos('', 0);
  assert.equal(root.entries.find(item => item.kind === 'album')?.id, album.Id);
  assert.ok(root.entries.every(item => !item.metadataPage));
  const first = await catalog.browsePhotos('', 0, album.Id);
  assert.equal(first.next, 40);
  const last = await catalog.browsePhotos('', first.next, album.Id);
  assert.equal(last.next, null);
  const stills = [...first.entries, ...last.entries];
  assert.ok(stills.every(item => item.kind === 'photo'));
  assert.equal(stills.length, 41);
  assert.deepEqual(new Set(stills.map(item => item.id)), new Set(members.Items.filter(item => item.Type === 'Photo').map(item => item.Id)));
  const found = await catalog.browsePhotos('Harbour 41', 0);
  assert.deepEqual(found.entries.map(item => item.id), [stills.at(-1).id]);
  const cover = stills.find(item => item.title === frame);
  assert.ok(cover);
  const source = kind === 'mediamanager' ? catalog.presentation : catalog;
  const { revision, library } = await source.presentation({ television: false });
  const view = library.views.find(view => view.name === 'Pictures');
  assert.ok(view?.canListFilters);
  const page = (tab, offset = 0, filters = {}) => source.libraryPage(revision, {
    viewId: view.id, tab, offset, limit: 40, sort: 'title', filters,
  });
  // Emby can restrict a home video view to its own list of Subviews.
  // Exercise each advertised tab independently of the standalone gallery.
  for (const tab of ['photos', 'photo-albums']) {
    if (kind === 'emby' && !view.tabs.includes(tab)) {
      t.diagnostic('Pictures does not advertise ' + tab + ' on this Emby version');
      continue;
    }
    assert.ok(view.tabs.includes(tab));
    const choices = await source.libraryFilters(revision, { viewId: view.id, tab });
    assert.ok(choices.tags && choices.years);
    const first = await page(tab);
    const expected = tab === 'photos' ? stills : [album];
    if (tab === 'photos') assert.equal(first.next, 40);
    const last = first.next === null ? undefined : await page(tab, first.next);
    if (last) assert.equal(last.next, null);
    const all = [...first.entries, ...last?.entries ?? []];
    assert.equal(all.length, expected.length);
    assert.deepEqual(new Set(all.map(row => row.id)), new Set(expected.map(row => row.id ?? row.Id)));
    const target = all.at(-1);
    const favorites = () => page(tab, 0, { favorite: true });
    assert.deepEqual((await favorites()).entries, []);
    await catalog.setFavorite(target.id, true);
    try {
      const selected = await favorites();
      assert.deepEqual(selected.entries.map(row => [row.id, row.favorite]), [[target.id, true]]);
      assert.equal(selected.next, null);
    } finally { await catalog.setFavorite(target.id, false); }
    assert.deepEqual((await favorites()).entries, []);
  }
  const detail = await catalog.photo(cover.id);
  assert.equal(detail.title, frame);
  assert.equal(detail.id, cover.id);
  assert.equal(detail.kind, 'photo');
  assert.ok(detail.createdAt);
  if (kind === 'mediamanager') {
    assert.equal(detail.cameraMake, camera);
    assert.deepEqual([cover.width, cover.height], [960, 480]);
  }
  await verifyImage(cover.thumbnailUrl, origin, 480);
  await verifyImage(detail.imageUrl, origin, 960);
  await assert.rejects(catalog.photo(album.Id), /response/);
}

export async function verifyPhotoEditing(account, directory, request) {
  const file = join(directory, albumName, frame + '.jpg');
  const original = await readFile(file);
  await account.presentation({ television: false });
  const root = await account.browsePhotos('', 0);
  const album = root.entries.find(row => row.kind === 'album' && row.title === albumName);
  assert.ok(album?.metadataPage);
  const listing = await account.browsePhotos('', 0, album.id);
  const photo = listing.entries.find(row => row.kind === 'photo' && row.title === frame);
  assert.ok(photo?.metadataPage);
  assert.equal((await account.photo(photo.id)).metadataPage, photo.metadataPage);
  for (const entry of [album, photo]) {
    const form = await account.loadAdminState(entry.metadataPage, 'form');
    assert.ok(validateUiSchema(form.schema).valid);
    assert.equal(form.values.title, entry.title);
    const inspect = async () => {
      const response = await request('Users/' + account.userId + '/Items/' + entry.id);
      assert.equal(response.status, 200);
      return response.json();
    };
    const prior = await inspect();
    const caption = 'Recorded during the first crossing in May.';
    const changed = await account.saveAdminState({ overview: caption }, form.baselineSnapshot);
    assert.equal(changed.values.overview, caption);
    assert.equal((await inspect()).Overview, caption);
    await account.saveAdminState({ overview: prior.Overview ?? '' }, changed.baselineSnapshot);
    assert.equal((await inspect()).Overview ?? '', prior.Overview ?? '');
    const editor = await account.loadAdminState('metadata:images:' + entry.id, 'form');
    assert.ok(validateUiSchema(editor.schema).valid);
    const fields = editor.schema.sections.flatMap(section => section.fields).map(field => field.id);
    if (entry === album) assert.ok(fields.includes('uploadPrimary'));
    else {
      assert.ok(fields.includes('previewPrimary'));
      assert.ok(!fields.includes('deletePrimary') && !fields.includes('uploadPrimary'));
      assert.ok(validImageAttachment(await account.readAdminImage(editor.baselineSnapshot, 'previewPrimary')));
      await assert.rejects(account.performAdminAction('deletePrimary', {}, editor.baselineSnapshot), /forbidden/);
    }
  }
  assert.deepEqual(await readFile(file), original);
}
