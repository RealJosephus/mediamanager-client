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
    'Box/Movie.ja.dts', 'Box/bonus/Movie.mka', 'Box/Movie2.flac', 'Box/poster.jpg'];
  const files = paths.map(file);
  const titles = groupLocalMedia(files, true);
  assert.deepEqual(titles.map(t => [t.file.webkitRelativePath, t.companions.map(c => c.pathKey)]), [
    [paths[0], [paths[4]]], [paths[1], [paths[2]]], [paths[5], []], [paths[6], []],
  ]);
  assert.ok(groupLocalMedia(files, false).every(t => !t.companions.length));
  assert.equal(groupLocalMedia([file('Movie.mp4'), file('Movie.mka')], true).length, 2);
});
