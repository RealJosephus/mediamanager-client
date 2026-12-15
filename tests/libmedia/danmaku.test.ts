import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentDensity, layoutDanmaku, visibleDanmaku } from '../../apps/web/src/danmaku-layout.ts';
import { groupLocalMedia } from '../../packages/libmedia-custom/src/local-library.ts';

test('heatmap keeps steady dialogue low and preserves nearby peaks in the presence of a much larger outlier', () => {
  const comments = (index: number, count: number) =>
    Array.from({ length: count }, () => ({ timeSeconds: index * 6 + 3, text: 'test' }));
  const even = Array.from({ length: 240 }, (_, index) => comments(index, 20)).flat();
  const regular = commentDensity(even, 1440, 0)!;
  assert.ok(regular.every(height => height > 0 && height < .2));
  const busy = [...even, ...comments(55, 14), ...comments(130, 24)];
  const normal = commentDensity(busy, 1440, 0)!;
  const burst = commentDensity([...busy, ...comments(190, 2000)], 1440, 0)!;
  assert.ok(burst[55]! > .5 && burst[55]! < burst[130]! && burst[130]! < burst[190]!);
  assert.equal(burst[55], normal[55]);
  assert.ok(burst.every(height => height >= 0 && height < 1));
  const isolated = commentDensity(comments(0, 1), 1440, 6)!;
  assert.ok(isolated[1]! > isolated[0]! && isolated[1]! < .15 && isolated[3] === 0);
  assert.equal(commentDensity(comments(0, 1), 1440, -6), undefined);
  assert.equal(commentDensity(even, Infinity, 0), undefined);
});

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
