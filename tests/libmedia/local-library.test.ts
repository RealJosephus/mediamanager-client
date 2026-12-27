import assert from 'node:assert/strict';
import test from 'node:test';
import { groupLocalMedia, inspectLocalSelection, localAudio, localPhoto, readVobSubTracks } from '../../packages/libmedia-custom/src/local-library.ts';
import { vobSubTiming } from '../../packages/libmedia-custom/src/vobsub-index.ts';

function file(path: string) {
  const file = new File([], path.split('/').at(-1)!);
  Object.defineProperty(file, 'webkitRelativePath', { value: path });
  return file;
}

test('associates deduplicated sidecars only with the most specific local title in the same folder', () => {
  const paths = ['Box/Movie.mp4', 'Box/Movie.Extended.mkv', 'Box/Movie.Extended.en.mka', 'Box/Movie.Extended.en.mka',
    'Box/Movie.ja.dts', 'Box/bonus/Movie.mka', 'Box/Movie2.flac', 'Box/poster.jpg', 'Box/Recording.oga', 'Box/Book.m4b'];
  const files = paths.map(file);
  const titles = groupLocalMedia(files, true);
  assert.deepEqual(titles.map(t => [t.file.webkitRelativePath, t.companions.map(c => c.pathKey)]), [
    [paths[0], [paths[4]]], [paths[1], [paths[2]]], [paths[5], []], [paths[6], []], [paths[8], []], [paths[9], []],
  ]);
  assert.ok(groupLocalMedia(files, false).every(t => !t.companions.length));
  assert.equal(groupLocalMedia([file('Movie.mp4'), file('Movie.mka')], true).length, 2);
});

test('classifies local images and standalone audio without passing photographs to a decoder queue', () => {
  const photo = new File([], 'Camera', { type: 'image/jpeg' });
  const song = new File([], 'Recording', { type: 'audio/ogg' });
  const files = [photo, file('Cover.AVIF'), file('Folder/Scan.tiff'), song, file('Book.M4B'), file('Film.mkv')];
  assert.deepEqual(files.filter(localPhoto), files.slice(0, 3));
  assert.deepEqual(files.filter(localAudio), files.slice(3, 5));
  for (const directory of [false, true])
    assert.deepEqual(groupLocalMedia(files, directory).map(item => item.file), files.slice(3));
});

test('associates subtitle sidecars with the longest same-folder title and preserves language labels', () => {
  const all = ['Box/Movie.mp4', 'Box/Movie.Part.mkv', 'Box/Movie.Part.zh-Hant.sdh.vtt', 'Box/Movie.vtt',
    'Box/Movie.Part.zh-Hant.sdh.vtt', 'Box/other/Movie.Part.vtt', 'Box/Another.vtt',
    'Box/Movie.Part.ja.ASS', 'Box/Movie.en.ssa', 'Box/other/Movie.en.ssa', 'Box/Movie.Part.pt-BR.SRT',
    'Box/Movie.Part.pt-BR.SRT', 'Box/other/Movie.Part.pt-BR.srt', 'Box/Movie.ja.SUP', 'Box/Movie.Part.zh.MKS',
    'Box/other/Movie.Part.zh.MKS'].map(file);
  const titles = groupLocalMedia(all, true);
  assert.deepEqual(titles.map(t => t.captions.map(c => [c.label, c.language])), [
    [['Movie.vtt', 'und'], ['Movie.en.ssa', 'en'], ['Movie.ja.SUP', 'ja']],
    [['Movie.Part.zh-Hant.sdh.vtt', 'zh-hant'], ['Movie.Part.ja.ASS', 'ja'], ['Movie.Part.pt-BR.SRT', 'pt-br'], ['Movie.Part.zh.MKS', 'zh']],
  ]);
});

test('matches explicitly picked subtitles to one title and keeps standalone audio in the queue', () => {
  const movie = new File([], 'Film.mp4'), caption = new File([], 'Film.Cut.en.SRT');
  const titles = groupLocalMedia([new File([], 'Film.Cut.mkv'), caption, movie,
    new File([], 'Film.flac'), new File([], 'Other.vtt'), caption], false);
  assert.deepEqual(titles.map(t => [t.file.name, t.captions.map(c => c.label), t.companions.length]), [
    ['Film.Cut.mkv', ['Film.Cut.en.SRT'], 0], ['Film.mp4', [], 0], ['Film.flac', [], 0],
  ]);
  const ambiguous = groupLocalMedia([movie, new File([], 'Film.mkv'), new File([], 'Film.en.ssa')], false);
  assert.deepEqual(ambiguous.map(t => t.captions), [[], []]);
  assert.deepEqual(groupLocalMedia([caption], false), []);
});

test('reports ambiguous, orphaned and incomplete companions while retaining independently playable audio', () => {
  const files = ['Box/Scene.mp4', 'Box/Scene.mkv', 'Box/Scene.en.vtt', 'Box/Scene.flac', 'Box/Scene.xml',
    'Box/Scene.Extended.mkv', 'Box/Scene.Extended.en.vtt', 'Box/Other.xml', 'Box/Other.sub', 'Box/Other.idx',
    'Box/Other.ja.idx', 'Box/Scene.Extended.en.mka'].map(file);
  const { titles, unmatched } = inspectLocalSelection(files, true);
  assert.deepEqual(titles.map(({ file }) => file.name), ['Scene.mp4', 'Scene.mkv', 'Scene.flac', 'Scene.Extended.mkv']);
  assert.deepEqual(titles.map(entry => [entry.captions.length, entry.companions.length, entry.commentFiles.length]),
    [[0, 0, 0], [0, 0, 0], [0, 0, 0], [1, 1, 0]]);
  assert.deepEqual(unmatched.map(({ file, reason }) => [file.name, reason]), [
    ['Scene.en.vtt', 'ambiguousVideo'], ['Scene.flac', 'ambiguousVideo'], ['Scene.xml', 'ambiguousVideo'],
    ['Other.xml', 'missingVideo'], ['Other.idx', 'missingVideo'], ['Other.ja.idx', 'missingVobSub'],
  ]);
  const loose = inspectLocalSelection([file('Film.mov'), file('Film.fr.flac')], false);
  assert.equal(loose.titles.length, 2);
  assert.equal(loose.unmatched[0]?.reason, 'audioNeedsFolder');
});

test('associates timestamped DVB dumps with the matching video and language only', () => {
  const movie = file('Box/Film.mp4'), first = file('Box/Film.en.DVB'), second = file('Box/Film.es.dvbsub');
  const [title] = groupLocalMedia([movie, first, second, file('Other/Film.de.dvb')], true);
  assert.deepEqual(title?.captions.map(track => [track.input, track.language]), [[first, 'en'], [second, 'es']]);
});

test('requires a unique matching DVD index and data file in the same selection', () => {
  const movie = file('Box/Film.mp4'), idx = file('Box/Film.en.IDX'), sub = file('Box/Film.en.sub');
  const titles = groupLocalMedia([sub, file('Box/Film.ja.idx'), idx, movie, file('Other/Film.ja.sub')], true);
  assert.deepEqual(titles.map(t => [t.file, t.captions]), [[movie, [{ input: idx, language: 'en', label: idx.name, vobSubData: sub }]]]);
  assert.equal(groupLocalMedia([sub, idx, movie, idx], false)[0]!.captions.length, 1);
  assert.deepEqual(groupLocalMedia([sub, idx, movie, new File([], sub.name)], false)[0]!.captions, []);
  assert.deepEqual(groupLocalMedia([sub, idx, movie, new File([], idx.name)], false)[0]!.captions, []);
  assert.deepEqual(groupLocalMedia([sub, idx], false), []);
});

test('preserves VobSub header bytes and isolates the timestamps of each language', async () => {
  const header = '# Edition \u00e9\r\nsize: 720x480\r\npalette: 000000,ffffff\r\n';
  const first = 'id: en, index: 0\r\ntimestamp: 00:00:01:000, filepos: 00000000\r\n';
  const empty = 'id: --, index: 1\r\n';
  const last = 'id: ja, index: 2\r\ntimestamp: 00:00:07:000, filepos: 00000800';
  const index = new File([header, first, empty, last], 'Film.idx');
  const tracks = await readVobSubTracks(index, new AbortController().signal);
  assert.deepEqual(tracks.map(track => [track.index, track.language]), [[0, 'en'], [2, 'ja']]);
  assert.deepEqual(await Promise.all(tracks.map(track => track.input.text())), [header + first, header + last]);
});

test('reads UTF-8 and legacy DVD track titles independently for the same language', async () => {
  const cue = 'timestamp: 00:00:00:000, filepos: 00000000';
  const index = new File([
    'id: fr, index: 0\r\nalt: Sc\u00e8nes coup\u00e9es\r\n', cue, '\r\n',
    'id: fr, index: 1\r\nalt: Commentaire du r', Uint8Array.of(0xe9), 'alisateur\r\n', cue, '\r\n',
    'id: fr, index: 2\r\nalt: Unused\r\nid: fr, index: 3\r\n', cue,
  ], 'Film.idx');
  const tracks = await readVobSubTracks(index, new AbortController().signal);
  assert.deepEqual(tracks.map(track => [track.index, track.title]), [
    [0, 'Sc\u00e8nes coup\u00e9es'], [1, 'Commentaire du r\u00e9alisateur'], [3, undefined],
  ]);
});

test('applies signed VobSub cell delays and preserves cues starting before the movie', () => {
  const index = ['time offset: -1500', 'id: en, index: 0', 'delay: +00:00:01:000',
    'timestamp: 00:00:00:000, filepos: 00000000', 'delay: -00:00:00:500',
    'timestamp: 00:00:06:000, filepos: 00000800'].join('\r\n');
  const corrected = vobSubTiming(index);
  assert.equal(corrected.origin, -500);
  assert.match(corrected.text, /timestamp: 00:00:00:000, filepos: 00000000/);
  assert.match(corrected.text, /timestamp: 00:00:05:500, filepos: 00000800/);
  assert.doesNotMatch(corrected.text, /delay:|time offset:/);
});
