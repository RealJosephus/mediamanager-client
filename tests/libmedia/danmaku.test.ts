import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commentClock, commentDensity, commentRasterScale, commentTimeline, danmakuFont, layoutDanmaku, visibleDanmaku } from '../../apps/web/src/danmaku-layout.ts';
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

test('the player short side determines type size and only the raster follows monitor density', () => {
  assert.deepEqual([180, 540, 720, 1080, 1440, 2160].map(h => danmakuFont(h * 16 / 9, h)), [16, 16, 21, 32, 43, 64]);
  assert.equal(danmakuFont(390, 844), danmakuFont(844, 390));
  assert.equal(commentRasterScale(390, 844, 3), 3);
  assert.equal(5120 * commentRasterScale(5120, 2880, 2), 4096);
  for (const ratio of [1, 1.25, 1.5, 2]) {
    const w = 1920 / ratio, h = 1080 / ratio;
    assert.ok(Math.abs(danmakuFont(w, h) * commentRasterScale(w, h, ratio) - 32) <= 1);
    const layout = layoutDanmaku([{ text: 'a', timeSeconds: 0 }], w, h, () => 40);
    assert.equal(w / layout.speed, 6);
  }
});

test('comments arrive on video time and move at display cadence in proportion to playback rate', () => {
  for (const rate of [0.5, 1, 2, 4]) {
    const sample = commentClock();
    const layout = commentTimeline([{ timeSeconds: 0, text: 'first' }, { timeSeconds: 2, text: 'next' }], 600, 180, () => 46);
    const positions = new Set<number>();
    for (let tick = 0; tick <= 60; tick++) {
      // The decoder reports 25 timestamps per second to a 60 Hz display.
      const time = Math.floor(tick * 25 / 60) / 25 * rate;
      const frame = sample({ time, rate, paused: false }, 0, tick * 1000 / 60);
      const visible = layout.visible(frame);
      assert.equal(visible.length, time >= 2 ? 2 : 1);
      const x = visible[0]!.x;
      positions.add(x);
      assert.ok(Math.abs(x - (600 - 100 * rate * tick / 60)) < 0.001);
      if (visible[1]) assert.ok(visible[0]!.cue.y !== visible[1].cue.y || x + visible[0]!.cue.width < visible[1].x);
    }
    assert.equal(positions.size, 61);
  }
});

test('changing rate keeps active lanes and native media timestamps, pause and stalls freeze motion', () => {
  const sample = commentClock();
  const layout = commentTimeline([{ timeSeconds: 0, text: 'A' }, { timeSeconds: 1, text: 'B' }], 600, 24, () => 70);
  const tick = (time: number, now: number, rate = 1, paused = false, offset = 0) => sample({ time, rate, paused }, offset, now);
  assert.equal(layout.window(tick(0, 0), 2).length, 2);
  const before = layout.visible(tick(.1, 100))[0]!;
  const faster = tick(.1, 100, 2);
  assert.equal(layout.visible(faster)[0]!.x, before.x);
  assert.deepEqual(layout.window(faster, 2).map(cue => cue.start), [0, 1]);
  const stalled = layout.visible(tick(.1, 200, 2))[0]!.x;
  assert.equal(stalled, before.x - 20);
  assert.equal(layout.visible(tick(.1, 400, 2))[0]!.x, stalled);
  assert.equal(layout.visible(tick(.1, 450, 2, true))[0]!.x, stalled);
  assert.equal(layout.visible(tick(.1, 600, 2, true))[0]!.x, stalled);
  assert.deepEqual(layout.visible(tick(30, 610, 2, true)), []);
  assert.equal(layout.visible(tick(.2, 620, 1, true))[0]!.x, 580);
  assert.equal(layout.visible(tick(.1, 630, 1, true))[0]!.x, 590);
  assert.equal(layout.visible(tick(.1, 640, 1, true, .1))[0]!.x, 600);
});

test('a paused subtitle change moves a whole comment lane without changing timing or native prediction', () => {
  const layout = commentTimeline([
    { timeSeconds: 0, text: 'first' }, { timeSeconds: 1, text: 'tail' },
    { timeSeconds: 1, text: 'bottom', mode: 'bottom' },
  ], 600, 240, () => 40);
  const sample = commentClock();
  const tick = (subtitleRows: number) => sample({ time: 2, paused: true, rate: 1, subtitleRows }, 0, 1000);
  const original = layout.visible(tick(0));
  assert.deepEqual(original.map(row => row.cue.y), [0, 0, 216]);
  const blocked = tick(7 | 7 << 27);
  const moved = layout.visible(blocked);
  assert.equal(moved.length, 3);
  assert.deepEqual(moved.map(row => row.x), original.map(row => row.x));
  assert.equal(moved[0]!.cue.y, moved[1]!.cue.y);
  assert.ok(moved.every(row => row.cue.y >= 24 && row.cue.y + layout.lineHeight <= 216));
  assert.ok(Math.abs(moved[2]!.cue.y - moved[0]!.cue.y) >= layout.lineHeight);
  assert.deepEqual(layout.window(blocked, 6), moved.map(row => row.cue));
  assert.equal(layout.visible(blocked)[0]!.cue, moved[0]!.cue);
  assert.deepEqual(layout.visible(tick((1 << 30) - 1)), []);
  assert.deepEqual(layout.visible(tick(0)), original);
});

test('playback rate stacks with personal scroll speed without a jump or a duplicate rate factor', () => {
  const sample = commentClock();
  const layout = commentTimeline([{ text: 'A', timeSeconds: 1 }, { text: 'B', timeSeconds: 2 }],
    600, 360, () => 50, { speed: 1.5, area: 100, fontScale: 1, opacity: 100 });
  const tick = (time: number, now: number, rate: number) => sample({ time, rate, paused: false }, .5, now);
  const a = tick(1.5, 0, 1);
  assert.deepEqual(layout.window(a, 2).map(cue => cue.start), [1, 2]);
  assert.equal(layout.visible(a)[0]!.x, 600);
  assert.equal(layout.visible(tick(1.6, 100, 1))[0]!.x, 585);
  assert.equal(layout.visible(tick(1.6, 100, 2))[0]!.x, 585);
  assert.equal(layout.visible(tick(1.8, 200, 2))[0]!.x, 555);
  assert.ok(Math.abs(layout.visible(tick(1.85, 300, .5))[0]!.x - 547.5) < 1e-6);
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
