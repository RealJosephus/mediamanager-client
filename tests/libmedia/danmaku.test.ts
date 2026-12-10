import assert from 'node:assert/strict';
import { test } from 'node:test';
import { layoutDanmaku, visibleDanmaku } from '../../apps/web/src/danmaku-layout.ts';
import { groupLocalMedia } from '../../packages/libmedia-custom/src/local-library.ts';

test('places scrolling and fixed comments without collisions and resolves seeks directly on the media timeline', () => {
  const layout = layoutDanmaku([
    { timeSeconds: 0, text: 'first', mode: 'scroll' }, { timeSeconds: 0, text: 'fixed', mode: 'bottom' },
    { timeSeconds: 0.1, text: 'crowded', mode: 'top' }, { timeSeconds: 2, text: 'second', mode: 'scroll' },
    { timeSeconds: 4, text: 'top', mode: 'top' },
  ], 300, 48, () => 40);
  const atThree = visibleDanmaku(layout, 3);
  assert.deepEqual(atThree.map(({ cue, x }) => [cue.comment.text, x, cue.y]), [['first', 150, 0], ['fixed', 127, 24], ['second', 250, 0]]);
  assert.ok(atThree[0]!.x + atThree[0]!.cue.width < atThree[2]!.x);
  assert.deepEqual(visibleDanmaku(layout, 30), []);
  assert.deepEqual(visibleDanmaku(layout, 3), atThree);
  assert.deepEqual(visibleDanmaku(layout, -2), []);
  assert.deepEqual(visibleDanmaku(layout, 4).map(row => row.cue.comment.text), ['first', 'second', 'top']);
});

test('groups XML with its most specific authorized local title and omits unrelated XML from playback', () => {
  const files = ['Box/Moon.mkv', 'Box/Moon.Cut.mp4', 'Box/Moon.Cut.xml', 'Box/bonus/Moon.xml', 'Box/Moon.XML', 'Box/Moon.XML']
    .map(path => Object.defineProperty(new File([], path.split('/').pop()!), 'webkitRelativePath', { value: path }) as File);
  assert.deepEqual(groupLocalMedia(files, true).map(title => title.commentFiles.map(file => file.webkitRelativePath)),
    [['Box/Moon.XML'], ['Box/Moon.Cut.xml']]);
  assert.deepEqual(groupLocalMedia([new File([], 'Film.xml')], false), []);
  assert.ok(groupLocalMedia([new File([], 'Film.xml'), new File([], 'Film.mp4'), new File([], 'Film.mkv')], false)
    .every(title => title.commentFiles.length === 0));
});
