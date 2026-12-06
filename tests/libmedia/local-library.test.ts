import assert from 'node:assert/strict';
import test from 'node:test';
import { groupLocalMedia } from '../../packages/libmedia-custom/src/local-library.ts';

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
