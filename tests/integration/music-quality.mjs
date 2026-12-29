import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { inspectBookChapters } from '../../packages/libmedia-custom/src/local-media.ts';
import { musicProfiles } from '../../packages/app-state/src/music-profiles.ts';
import { PlaybackRecovery } from '../../packages/app-state/src/playback-recovery.ts';

const title = 'Clock change';
const longerTitle = 'Clock return';

export async function makeSpokenFixture(directory) {
  const title = 'Tidal Reading', folder = join(directory, title);
  await mkdir(folder, { recursive: true });
  const file = join(folder, title + '.m4b');
  execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=22050:duration=720',
    '-f', 'ffmetadata', '-i', 'pipe:0', '-map', '0:a', '-map_chapters', '1', '-metadata', 'title=' + title,
    '-metadata', 'album=' + title, '-c:a', 'aac', '-b:a', '32k', '-f', 'ipod', file], {
    input: ';FFMETADATA1\n[CHAPTER]\nTIMEBASE=1/1000\nSTART=0\nEND=360000\ntitle=Arrival\n'
      + '[CHAPTER]\nTIMEBASE=1/1000\nSTART=360000\nEND=720000\ntitle=Return\n',
  });
  return file;
}

export async function verifySpoken(t, { catalog, file, observer, origin, kind, readState }) {
  const list = async session => (await session.browseAudiobooks('', 0)).entries.filter(entry => kind !== 'emby' || entry.title === 'Tidal Reading');
  const [book] = await list(catalog);
  assert.ok(book?.isAudiobook, '12-minute M4B indexed as an audiobook');
  t.diagnostic(JSON.stringify({ kind, title: book.title, duration: book.duration, chapters: book.chapters, position: book.position }));
  assert.ok(Math.abs(book.duration - 720) < 1);
  assert.equal(book.position, 0);
  const stream = await catalog.prepareTrack(book.id, musicProfiles);
  let chapters = book.chapters;
  try {
    assert.equal(new URL(stream.url).origin, origin);
    assert.equal(stream.playMethod, 'DirectPlay');
    const response = await fetch(stream.url, { redirect: 'error', signal: AbortSignal.timeout(20000) });
    assert.equal(response.status, 200);
    const digest = data => createHash('sha256').update(data).digest('hex');
    assert.equal(digest(new Uint8Array(await response.arrayBuffer())), digest(await readFile(file)));
    if (!chapters.length && kind !== 'mediamanager') {
      chapters = await inspectBookChapters(stream.url, AbortSignal.timeout(15000));
      t.diagnostic('Embedded chapters ' + JSON.stringify(chapters));
    }
    await catalog.update(stream.id, 'start', 0, false);
    await catalog.update(stream.id, 'progress', 367, false);
  } finally { await catalog.update(stream.id, 'stop', 370, true); }
  // Upstream servers may acknowledge a stopped event before persisting the
  // account's bookmark. Require the exact value from a fresh catalog read.
  let [saved] = await list(catalog);
  for (let i = 0; readState && saved?.position !== 370 && i < 24; i++) {
    await delay(500);
    [saved] = await list(catalog);
  }
  if (readState) {
    const { PlaybackPositionTicks, Played, LastPlayedDate, PlayCount } = await readState(catalog.userId, book.id);
    t.diagnostic('Spoken position ' + JSON.stringify({ catalog: saved?.position, PlaybackPositionTicks, Played, LastPlayedDate, PlayCount }));
  }
  assert.equal(saved?.position, 370);
  assert.equal((await list(observer))[0].position, 0);
  assert.ok(chapters?.some(chapter => chapter.start === 360 && chapter.title === 'Return'));
  const presentation = typeof catalog.presentation === 'function' ? catalog : catalog.presentation;
  const model = await presentation.presentation({ television: false });
  const view = model.library.views.find(view => view.kind === (kind === 'emby' ? 'audiobooks' : 'books'));
  assert.ok(view?.tabs.includes('audiobooks'), JSON.stringify(model.library.views.map(row => [row.kind, row.tabs])));
  const { entries } = await presentation.libraryPage(model.revision, { viewId: view.id, tab: 'audiobooks', offset: 0, limit: 48 });
  if (kind === 'emby') {
    const loose = entries.find(row => row.id === saved.id);
    assert.equal(loose?.kind, 'audiobook');
    assert.equal(loose.position, 370);
    assert.deepEqual(loose.chapters, saved.chapters);
    const album = entries.find(row => row.kind === 'album' && row.title === 'Winter passes');
    assert.ok(album, JSON.stringify(entries.map(row => [row.id, row.kind, row.title])));
    const initial = await catalog.albumTracks(album.id);
    assert.deepEqual(initial.map(track => track.trackNumber), [1, 2, 3]);
    assert.ok(initial.every(track => track.isAudiobook && !track.continueHere && !entries.some(row => row.id === track.id)));
    const second = initial[1], part = await catalog.prepareTrack(second.id, musicProfiles);
    try {
      const bytes = await fetch(part.url, { headers: { Range: 'bytes=0-31' }, signal: AbortSignal.timeout(20000) });
      assert.equal(bytes.status, 206);
      assert.equal(new Uint8Array(await bytes.arrayBuffer()).byteLength, 32);
      await catalog.update(part.id, 'start', 0, false);
      await catalog.update(part.id, 'progress', 367, false);
    } finally { await catalog.update(part.id, 'stop', 370, true); }
    let tracks = await catalog.albumTracks(album.id);
    for (let i = 0; i < 24 && !tracks.some(track => track.continueHere && track.position === 370); i++) {
      await delay(500);
      tracks = await catalog.albumTracks(album.id);
    }
    assert.deepEqual(tracks.filter(track => track.continueHere).map(track => [track.id, track.position]), [[second.id, 370]]);
    assert.ok(!(await observer.albumTracks(album.id)).some(track => track.continueHere));
    const single = await presentation.libraryPage(model.revision, { viewId: view.id, tab: 'audiobooks', offset: 0, limit: 1 });
    assert.equal(single.entries.length, 1);
    assert.ok(single.next !== null);
    const following = await presentation.libraryPage(model.revision, { viewId: view.id, tab: 'audiobooks', offset: single.next, limit: 1 });
    assert.deepEqual([...single.entries, ...following.entries].map(row => row.id), entries.map(row => row.id));
  } else {
    const card = entries.find(row => row.id === book.id);
    assert.equal(card?.kind, 'audiobook');
    assert.equal(card.position, 370);
    assert.deepEqual(card.chapters ?? [], saved.chapters);
  }
  t.diagnostic('Verified the spoken library tab and account-scoped continuation on ' + kind);
}

export async function makeMusicFixture(directory, includeLongerTrack = false) {
  const album = join(directory, 'Test Orchestra', 'Live');
  await mkdir(album, { recursive: true });
  function make(name, first, second) {
    const file = join(album, name + '.flac');
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=' + first,
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=' + second,
      '-filter_complex', '[0:a][1:a]concat=n=2:v=0:a=1[out]', '-map', '[out]', '-ac', '2', '-c:a', 'flac',
      '-metadata', 'title=' + name, '-metadata', 'artist=Test Orchestra', '-metadata', 'album=Live', '-metadata', 'genre=Classical', file]);
    return file;
  }
  if (includeLongerTrack) make(longerTitle, 28, 8);
  return make(title, 5, 11);
}

export async function verifyMusicQuality(t, { catalog, file, origin, eventually, kind, musicResponses }) {
  // The files are named after their titles. A successful name lookup can
  // precede the probe that assigns duration and genre to the same item.
  const find = async (name = title) => {
    const expected = name === longerTitle ? 36 : 16;
    return (await catalog.browseTracks('', 0)).entries.find(track =>
      track.title === name && Math.abs(track.duration - expected) < 0.01);
  };
  const song = eventually ? await eventually('probed 16-second FLAC', find) : await find();
  assert.ok(song, 'scanned audio track');
  const longer = kind === 'emby' ? await eventually('probed 36-second FLAC', () => find(longerTitle)) : undefined;
  await t.test('the signed-in account receives an instant mix for the scanned track', async () => {
    const tracks = await catalog.instantMix(song.id);
    assert.ok(tracks.length > 0 && tracks.length <= 200);
    const visible = (await catalog.browseTracks('', 0)).entries;
    for (const entry of tracks) {
      const current = visible.find(track => track.id === entry.id);
      assert.ok(current, 'Every mix result must be visible to the requesting account');
      assert.deepEqual([entry.title, entry.duration], [current.title, current.duration]);
      assert.equal(entry.streamUrl, undefined);
    }
    if (musicResponses) {
      const observed = musicResponses.get('Items/' + song.id + '/InstantMix');
      assert.equal(observed.user, catalog.userId);
      assert.deepEqual(tracks.map(track => track.id), observed.ids);
    }
    if (kind !== 'emby') assert.equal(tracks[0].id, song.id);
  });
  await t.test('scanned genre pages open their own tracks and use the genre as a mix seed', async () => {
    const locate = async () => (await catalog.browseMusicGenres('Classical', 0)).entries.find(entry => entry.title === 'Classical');
    const genre = eventually ? await eventually('indexed music genre', locate) : await locate();
    assert.ok(genre);
    const page = await catalog.browseGenreTracks(genre.id, song.title, 0);
    assert.ok(page.entries.some(row => row.id === song.id && row.title === song.title));
    if (kind !== 'emby') assert.equal(genre.canMix, true);
    if (genre.canMix) {
      const tracks = await catalog.instantMix(genre.id);
      if (kind !== 'emby') assert.ok(tracks.some(row => row.id === song.id));
      if (musicResponses) {
        const observed = musicResponses.get('Items/' + genre.id + '/InstantMix');
        assert.equal(observed.user, catalog.userId);
        assert.deepEqual(tracks.map(track => track.id), observed.ids);
      }
    }
  });
  await t.test('music suggestions use the listening account history and reflect removing a favorite', async () => {
    const source = kind === 'mediamanager' ? catalog.presentation : catalog;
    const { revision, library } = await source.presentation({ television: false, locale: 'en-US' });
    const view = library.views.find(view => view.kind === 'music');
    assert.ok(view?.tabs.includes('suggestions'));
    const read = () => source.libraryPage(revision, { viewId: view.id, tab: 'suggestions', offset: 0, limit: 48 });
    const contains = (page, label) => page.suggestionGroups.some(row => row.label === label && row.items.some(item => item.id === song.id));
    await source.setPlayed(song.id, true);
    try {
      await catalog.setFavorite(song.id, true);
      try {
        const page = await read();
        assert.ok(page.suggestionGroups.some(row => row.label === 'Recently added'));
        for (const label of ['Recently played', 'Frequently played', 'Favorite songs']) assert.ok(contains(page, label), label);
        assert.equal(page.entries.filter(item => item.id === song.id && item.kind === 'track').length, 1);
        assert.equal(page.next, null);
      } finally { await catalog.setFavorite(song.id, false); }
      const after = await read();
      assert.equal(contains(after, 'Favorite songs'), false);
      assert.ok(contains(after, 'Recently played'));
    } finally { await source.setPlayed(song.id, false); }
  });
  await t.test('a playlist is a distinct mix seed for the listening account', async () => {
    const source = kind === 'mediamanager' ? catalog.presentation : catalog;
    const { revision } = await source.presentation({ television: false });
    const { id } = await source.editPlaylist(revision, { type: 'create', name: 'Concert radio', itemIds: [song.id] });
    // Jellyfin schedules artwork and metadata saves after acknowledging a
    // create. Review a settled selection before asking for a mix.
    const read = () => source.mediaList(revision, id, 0);
    let list = await read();
    if (eventually) list = await eventually('the indexed playlist and its revision', async () => {
      const before = list;
      await delay(250);
      list = await read();
      return list.membershipRevision === before.membershipRevision && list.entries[0]?.card.id === song.id && list;
    });
    const eligible = kind !== 'emby' || musicResponses.get(id).type === 'Audio';
    assert.equal(!!list.canMix, eligible);
    assert.deepEqual(list.entries.map(row => row.card.id), [song.id]);
    const tracks = await catalog.instantMix(list.id);
    const reviewed = await source.mediaList(revision, id, 0, { playback: true });
    assert.equal(!!reviewed.canMix, eligible);
    assert.equal(reviewed.membershipRevision, list.membershipRevision);
    if (musicResponses) {
      const observed = musicResponses.get('Items/' + id + '/InstantMix');
      assert.equal(observed.user, catalog.userId);
      assert.deepEqual(tracks.map(track => track.id), observed.ids);
      t.diagnostic(JSON.stringify({ kind, type: musicResponses.get(id).type, eligible, tracks: tracks.length }));
    }
    if (kind !== 'emby') assert.ok(tracks.length > 0);
    assert.ok(tracks.length <= 200);
    const visible = (await catalog.browseTracks('', 0)).entries;
    assert.ok(tracks.every(entry => visible.some(track => track.id === entry.id && track.title === entry.title)));
  });
  const digest = data => createHash('sha256').update(data).digest('hex');
  const hash = digest(await readFile(file));
  t.diagnostic('FLAC SHA-256 ' + hash);
  async function bytes(stream) {
    assert.equal(new URL(stream.url).origin, origin);
    const response = await fetch(stream.url, { signal: AbortSignal.timeout(20000), redirect: 'error' });
    if (!response.ok) {
      // Upstream errors can echo the complete signed URL. Keep only the exception type and known diagnostics.
      const error = await response.text();
      const names = error.match(/\b[A-Za-z.]+Exception\b/g) ?? [];
      const message = error.split(/[\r\n]/, 1)[0].replace(/\S*[:/\\?=&]\S*|\S{16,}|[^a-zA-Z0-9 .-]/g, ' ').replace(/\s+/g, ' ').slice(0, 144);
      t.diagnostic(JSON.stringify({ operation: 'Audio', message, start: stream.timelineStartMs, quality: stream.selectedQualityId,
        exceptions: [...new Set(names)].slice(0, 5), reasons: error.match(/(?:exited|exit) (?:with )?code:? -?\d+|after \d+ ms|\d+ bytes|premiere|limit|simultaneous|ffmpeg|transcod\w*|not found|denied|already exists/ig)?.slice(0, 8) }));
    }
    if (response.status !== 200) throw Object.assign(Error('media-http-' + response.status), { status: response.status });
    return Buffer.from(await response.arrayBuffer());
  }
  async function play(stream, start, end, verify) {
    try {
      await catalog.update(stream.id, 'start', start, false);
      await verify(await bytes(stream));
    } finally { await catalog.update(stream.id, 'stop', end, true); }
  }
  const original = await catalog.prepareTrack(song.id, musicProfiles);
  await play(original, 0, 6.125, data => {
    assert.equal(original.playMethod, 'DirectPlay');
    assert.equal(digest(data), hash);
    assert.ok(original.qualities.some(option => option.id === 'mp3:128000'));
    if (kind !== 'emby') assert.equal(original.qualities.some(option => option.id === 'mp3:320000'), false, 'stereo MP3 ceiling');
  });
  const select = (qualityId, positionMs, track = song, edition = original) => catalog.prepareTrack(track.id, musicProfiles,
    { positionMs, trackDurationMs: track.duration * 1000, qualityId, mediaSourceId: edition.mediaSourceId });
  // Probe short, low-bitrate streams independently. A completed encoder
  // process does not guarantee that the server returned any media bytes.
  const cues = [[6125, 128000, 8], [14500, 96000, 14.5]];
  if (kind === 'emby') cues.push([14500, 128000, 14.5], [14500, 64000, 14.5], [14500, 256000, 14.5]);
  const failures = [];
  for (const [positionMs, rate, stop] of cues) {
    await verifyEncoding(positionMs, rate, stop).catch(error => failures.push(error));
  }
  if (kind === 'emby') {
    assert.ok(longer);
    const reference = digest(await readFile(join(dirname(file), longerTitle + '.flac')));
    const edition = await catalog.prepareTrack(longer.id, musicProfiles);
    await play(edition, 0, 34.5, data => assert.equal(digest(data), reference));
    for (const rate of [96000, 64000]) {
      await verifyEncoding(34500, rate, 34.5, longer, edition, 36).catch(error => failures.push(error));
    }
  }
  async function verifyEncoding(positionMs, rate, stop, track = song, edition = original, seconds = 16) {
    const recovery = new PlaybackRecovery();
    let encoded = await select('mp3:' + rate, positionMs, track, edition);
    const verify = data => {
      assert.notEqual(encoded.id, edition.id);
      assert.equal(encoded.mediaSourceId, edition.mediaSourceId);
      assert.equal(encoded.selectedQualityId, 'mp3:' + rate);
      assert.equal(encoded.playMethod, 'Transcode');
      const bitrate = [...new URL(encoded.url).searchParams].find(([key]) => key.toLowerCase() === 'audiobitrate');
      const pcm = execFileSync('ffmpeg', ['-v', 'error', '-f', 'mp3', '-i', 'pipe:0', '-f', 's16le', '-ar', '48000', '-ac', '1', 'pipe:1'],
        { input: data, maxBuffer: 2 * 1024 * 1024 });
      const duration = pcm.length / 96000, start = encoded.timelineStartMs ?? 0;
      const offset = Math.round((positionMs - start) * 48) * 2;
      let cycles = 0;
      for (let i = offset + 24000; i < offset + 120000 && i + 3 < pcm.length; i += 2)
        if (pcm.readInt16LE(i) <= 0 && pcm.readInt16LE(i + 2) > 0) cycles++;
      t.diagnostic(JSON.stringify({ positionMs, start, rate, negotiated: Number(bitrate?.[1]), bytes: data.length, duration, cycles }));
      assert.equal(Number(bitrate?.[1]), rate);
      const windowMs = kind === 'emby' ? rate <= 96000 ? 20000 : 10000 : 5000;
      const latestStart = Math.max(0, seconds * 1000 - windowMs);
      assert.equal(start, Math.min(latestStart, positionMs));
      assert.ok(start >= 0 && start <= positionMs);
      assert.ok(Math.abs(duration + start / 1000 - seconds) < 0.15, 'MP3 duration ' + duration + ' at origin ' + start);
      assert.ok(Math.abs(cycles - 880) <= 3, 'expected the second passage, measured ' + cycles + ' Hz');
    };
    // Use the player's bounded refresh decision. Retire the failed session
    // before repeating the media request with a new grant for the same cue.
    try { await play(encoded, positionMs / 1000, stop, verify); }
    catch (error) {
      const retry = recovery.nextMusic(encoded, error);
      if (!retry) throw error;
      assert.deepEqual(retry, { mediaSourceId: edition.mediaSourceId, qualityId: 'mp3:' + rate });
      t.diagnostic(JSON.stringify({ operation: 'Refresh audio', positionMs, status: error.status, rate }));
      const previous = encoded;
      encoded = await select(retry.qualityId, positionMs, track, retry);
      assert.notEqual(encoded.id, previous.id);
      assert.equal(encoded.timelineStartMs, previous.timelineStartMs);
      await play(encoded, positionMs / 1000, stop, verify);
    }
  }
  const resumed = await select('original', 14500);
  await play(resumed, 14.5, 15, data => {
    assert.equal(resumed.mediaSourceId, original.mediaSourceId);
    assert.equal(resumed.playMethod, 'DirectPlay');
    assert.equal(digest(data), hash);
  });
  // Repeat the same edition. The item and source are deliberately identical,
  // so only the grant identity can distinguish the two queue occurrences.
  const playing = await catalog.prepareTrack(song.id, musicProfiles);
  await catalog.update(playing.id, 'start', 0, false);
  let queued;
  try {
    queued = await catalog.prepareNextTrack(song.id, musicProfiles, { positionMs: 0 });
    assert.ok(queued.id && queued.id !== playing.id);
    assert.equal(queued.mediaSourceId, playing.mediaSourceId);
    assert.equal(queued.playMethod, 'DirectPlay');
    assert.equal(digest(await bytes(queued)), hash);
    await catalog.update(playing.id, 'progress', 15.75, false);
    assert.equal(digest(await bytes(playing)), hash);
  } finally { await catalog.update(playing.id, 'stop', 16, true); }
  await play(queued, 0, 3, data => assert.equal(digest(data), hash));
  t.diagnostic('Distinct queued grants survived simultaneous reads and the preceding stop');
  if (failures.length) throw new AggregateError(failures, 'One or more MP3 cues failed');
}
