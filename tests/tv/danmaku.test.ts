import assert from 'node:assert/strict';
import test from 'node:test';
import { commentLanes, commentLayers, commentWindow, laneCount, lineMetrics, placeComments, windowSeconds } from '../../apps/tv/danmaku-timeline.ts';
import { playingLanes, protectComments } from '../../apps/tv/danmaku-rows.ts';
import { assignCommentRows, occupiedRows } from '../../packages/app-state/src/subtitle-rows.ts';
import { commentDefaults, commentMaskMode, commentWrites, InvalidRule, InvalidRuleFile, previewRules, readSettings, restoreComments, ruleFile,
  stepOffset, validOffset } from '../../packages/app-state/src/danmaku.ts';
import { danmakuFont, layoutDanmaku, visibleDanmaku } from '../../apps/web/src/danmaku-layout.ts';
import { commentPort } from '../../apps/tv/danmaku-port.ts';

test('TV bursts reserve bounded lanes across fixed and scrolling comments and recover on reverse seeks', () => {
  const burst = Array.from({ length: 60_000 }, (_, i) => ({ timeSeconds: Math.floor(i / 1000), text: String(i),
    mode: (['bottom', 'top', 'scroll'] as const)[i % 3] }));
  const placed = placeComments(burst.reverse());
  const ends = new Array(laneCount).fill(0);
  for (const cue of placed) {
    assert.ok(cue.start >= ends[cue.lane]);
    ends[cue.lane] = cue.end;
  }
  for (const start of [45, 0, 51, 15, -3, 36]) {
    const window = commentWindow(placed, start);
    assert.deepEqual(window, placed.filter(cue => cue.end > start && cue.start < start + 2 * windowSeconds));
    assert.ok(window.length <= laneCount * 3);
  }
  const settings = { offset: -3.5, rules: [{ id: '0', kind: 'regex', pattern: 'spoiler', enabled: true }] };
  assert.deepEqual(readSettings(JSON.parse(JSON.stringify(settings))), settings);
  assert.throws(() => readSettings({ ...settings, rules: [{ ...settings.rules[0], pattern: '[' }] }));
});

test('TV comments clear the measured OSD and each lane belongs to exactly one renderer', () => {
  const cues = placeComments([{ text: 'head', mode: 'top', timeSeconds: 0 }, { text: 'crawl', timeSeconds: 0 },
    { text: 'foot', mode: 'bottom', timeSeconds: 0 }]);
  assert.deepEqual(commentLayers(cues, 'off'), { overlay: cues, masked: [] });
  assert.deepEqual(commentLayers(cues, 'scroll'), { overlay: [cues[0], cues[2]], masked: [cues[1]] });
  assert.deepEqual(commentLayers(cues, 'all'), { overlay: [], masked: cues });
  for (const height of [540, 720, 1080]) for (const area of [25, 50, 75, 100]) for (const fontScale of [.75, 1, 1.25, 1.5]) {
    const layout = { ...commentDefaults, area, fontScale };
    const controls = { top: 108, bottom: 180 };
    const { top, step, lineHeight } = lineMetrics(height, layout, controls);
    const lanes = commentLanes(layout);
    assert.ok(top >= Math.max(controls.top, height * .17));
    assert.ok(lanes === 1 || step >= lineHeight);
    assert.ok(top + (lanes - 1) * step + lineHeight <= height - controls.bottom);
    assert.equal(lineMetrics(height, layout).top, 0);
  }
});

test('subtitle bands use half-open bounds and preserve the high bit across a whole screen', () => {
  assert.equal(occupiedRows(0, 10, 300), 1);
  assert.equal(occupiedRows(10, 20, 300), 2);
  assert.equal(occupiedRows(9, 21, 300), 7);
  assert.equal(occupiedRows(290, 330, 300), 1 << 29);
  assert.equal(occupiedRows(-5, 301, 300), (1 << 30) - 1);
  for (const [top, bottom, height] of [[5, 5, 300], [20, 2, 300], [-10, 0, 300], [300, 310, 300], [0, 1, 0]] as const) {
    assert.equal(occupiedRows(top, bottom, height), 0);
  }
});

test('comment placement fits the maximum number of complete lines even when old anchors fragment the gaps', () => {
  const previous = new Map<number, number>([[1, 20], [99, 40]]);
  const origins = new Set(Array.from({ length: 15 }, (_, i) => i));
  assignCommentRows(origins, previous, 1 | (1 << 29), 300, 0, 20, 20, 15);
  assert.deepEqual([...previous.values()].sort((a, b) => a - b), Array.from({ length: 14 }, (_, i) => 10 + 20 * i));
  assert.equal(previous.has(99), false);
  for (const height of [540, 721, 1080]) for (const area of [25, 50, 100]) for (const fontScale of [.75, 1, 1.5]) {
    const layout = { ...commentDefaults, area, fontScale };
    const { top, bottom, step, lineHeight, lanes } = lineMetrics(height, layout, { top: 96, bottom: 116 });
    const all = new Set(Array.from({ length: lanes }, (_, i) => i));
    const assigned = new Map<number, number>();
    for (const blocked of [7, 7 << 27, 3 << 6 | 7 << 14 | 15 << 22, 0x15555555, (1 << 30) - 1, 0]) {
      assignCommentRows(all, assigned, blocked, height, top, lineHeight, step, lanes, bottom);
      // Independent integer scan of the drawable area. There is no need to skip
      // an earlier free slot when every comment occupies the same line height.
      let fit = 0;
      for (let y = top; y + lineHeight <= bottom;) {
        if (occupiedRows(y, y + lineHeight, height) & blocked) y++;
        else { fit++; y += lineHeight; }
      }
      assert.equal(assigned.size, Math.min(lanes, fit));
      const positions = [...assigned.values()].sort((a, b) => a - b);
      positions.forEach((y, index) => {
        assert.ok(y >= top && y + lineHeight <= bottom);
        assert.equal(occupiedRows(y, y + lineHeight, height) & blocked, 0);
        if (index) assert.ok(y - positions[index - 1]! >= lineHeight);
      });
    }
  }
});

test('TV fixed and masked cues on the same lane share one stable path without changing their clocks', () => {
  const cues = placeComments([{ text: 'heading', mode: 'top', timeSeconds: 0 },
    { text: 'footer', mode: 'bottom', timeSeconds: 0 }, { text: 'next', mode: 'scroll', timeSeconds: 4 }]);
  const metrics = lineMetrics(720, commentDefaults);
  assert.equal(cues[0]?.lane, cues[2]?.lane);
  const live = playingLanes(cues, 1), blocked = 7 | (7 << 27);
  const moved = protectComments(cues, live, new Map(), blocked, 720, metrics);
  const { overlay, masked } = commentLayers(moved.cues, 'scroll');
  assert.equal(overlay.length, 2);
  assert.equal(masked.length, 1);
  assert.equal(overlay[0]?.y, masked[0]?.y);
  for (const cue of [...overlay, ...masked]) {
    assert.ok(cue.y !== undefined);
    assert.equal(occupiedRows(cue.y, cue.y + metrics.lineHeight, 720) & blocked, 0);
  }
  assert.deepEqual(moved.cues?.map(({ y: _y, ...cue }) => cue), cues);
  const changed = protectComments(cues, live, moved.positions, 7 << 27, 720, metrics);
  assert.deepEqual(changed.positions, moved.positions);
  const all = protectComments(cues, live, changed.positions, (1 << 30) - 1, 720, metrics);
  assert.deepEqual(all.cues, []);
  const cleared = protectComments(cues, live, changed.positions, 0, 720, metrics);
  assert.equal(cleared.cues, cues);
  assert.equal(cleared.positions.size, 0);
  assert.equal(playingLanes(cues, 4), 1);
  assert.equal(playingLanes(cues, 12), 0);
});

test('the TV lookahead cannot consume the only free line before its current occupant leaves', () => {
  const metrics = lineMetrics(300, commentDefaults);
  const cues = placeComments([{ text: 'current', mode: 'bottom', timeSeconds: 0 },
    { text: 'future', mode: 'top', timeSeconds: 3 }]);
  const mask = ((1 << 30) - 1) ^ (3 << 8);
  const current = protectComments(cues, playingLanes(cues, 1), new Map(), mask, 300, metrics);
  assert.deepEqual(current.cues?.map(c => c.text), ['current']);
  const next = protectComments(cues, playingLanes(cues, 4), current.positions, mask, 300, metrics);
  assert.deepEqual(next.cues?.map(c => c.text), ['future']);
});

test('teardown discards late services, rejects pending work and releases a TV VM only once', async () => {
  let releases = 0, exchanges = 0, disposals = 0;
  const slow = Promise.withResolvers<string>();
  const port = commentPort({ async exchange() { exchanges++; return '[{"service":"get","id":9,"args":["cache"]}]'; },
    release() { releases++; } }, () => slow.promise, () => { disposals++; });
  const result = port.call('load');
  await new Promise(resolve => setImmediate(resolve));
  port.close(); port.close(); slow.resolve('old title');
  await assert.rejects(result, /closed/);
  await assert.rejects(port.call('window'), /closed/);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual([exchanges, releases, disposals], [1, 1, 1]);
});

test('screen settings change actual lanes, type size and scrolling time on both renderers', () => {
  const comments = Array.from({ length: 60 }, (_, i) => ({ timeSeconds: 0, text: String(i), mode: 'scroll' as const }));
  const small = { opacity: 60, area: 25, fontScale: 1.5, speed: .5 };
  const full = { ...commentDefaults, speed: 2 };
  const sparse = placeComments(comments, small), dense = placeComments(comments, full);
  assert.equal(sparse.length, 1);
  assert.equal(dense.length, 10);
  assert.equal(sparse[0]!.end, 16);
  assert.deepEqual(commentWindow(sparse, 12), sparse);
  assert.equal(commentWindow(sparse, 16).length, 0);
  assert.equal(dense[0]!.end, 4);
  for (const area of [25, 50, 75, 100]) {
    const layout = { ...small, area };
    const { step, lineHeight } = lineMetrics(720, layout);
    assert.ok((commentLanes(layout) - 1) * step + lineHeight <= 720 * area / 100);
  }
  assert.ok(lineMetrics(720, small).font > lineMetrics(720, full).font);
  assert.ok(danmakuFont(1280, 720, small) > danmakuFont(1280, 720, full));
  assert.deepEqual([540, 720, 1080, 2160].map(height => lineMetrics(height, full).font), [21, 28, 42, 84]);
  const web = layoutDanmaku(comments, 1200, 720, () => 120, small);
  assert.ok(web.placed.length > 0 && web.placed.every(c => c.y + web.lineHeight <= 180));
  assert.equal(visibleDanmaku(web, 6)[0]!.x, 600);
  assert.equal(visibleDanmaku(layoutDanmaku(comments, 1200, 720, () => 120, full), 6).length, 0);
});

test('mask exceptions default on, persist independently and stay out of filter files', () => {
  const legacy = restoreComments('{"rules":[],"offset":0}');
  assert.equal(commentMaskMode(legacy, true), 'off');
  assert.equal(commentMaskMode(legacy, false), 'scroll');
  for (const unmaskControls of [true, false]) for (const unmaskFixed of [true, false]) {
    const saved = restoreComments(JSON.stringify({ ...legacy, unmaskControls, unmaskFixed }));
    assert.equal(commentMaskMode(saved, true), unmaskControls ? 'off' : unmaskFixed ? 'scroll' : 'all');
    assert.equal(commentMaskMode(saved, false), unmaskFixed ? 'scroll' : 'all');
    assert.deepEqual(JSON.parse(ruleFile(saved)), legacy);
  }
});

test('rule previews preserve local typography and identify invalid rows without applying a partial import', () => {
  const settings = readSettings({ rules: [{ kind: 'keyword', enabled: false, pattern: 'local' }],
    offset: -599.9, layout: { ...commentDefaults, area: 75 } });
  const original = JSON.stringify(settings);
  assert.deepEqual(restoreComments(original), settings);
  assert.deepEqual(restoreComments('{'), { rules: [], offset: 0 });
  assert.throws(() => readSettings({ ...settings, layout: { ...settings.layout, speed: 0 } }), /filter/);
  const text = ruleFile(settings);
  assert.deepEqual(Object.keys(JSON.parse(text)), ['rules', 'offset']);
  assert.deepEqual(previewRules('\uFEFF' + text, commentDefaults), { ...settings, layout: commentDefaults });
  assert.throws(() => previewRules(JSON.stringify({ offset: 0, rules: [
    ...settings.rules, { kind: 'regex', enabled: true, pattern: '[' },
  ] })), e => e instanceof InvalidRule && e.number === 2);
  assert.throws(() => previewRules('{"offset": 1,\n "rules": [\n }'), e => e instanceof InvalidRuleFile && e.line === 3);
  assert.equal(JSON.stringify(settings), original);
  for (const offset of [-600, 0, 6.7, 600]) assert.equal(validOffset(offset), true);
  for (const offset of [-600.1, 1.11, 600.1, Infinity, NaN]) assert.equal(validOffset(offset), false);
  assert.equal(stepOffset(-599.9, -.5), -600);
  assert.equal(stepOffset(599.9, .5), 600);
});

test('only the newest pending edit is written and a failed save can be retried', async () => {
  const pending = Promise.withResolvers<void>();
  const writes = commentWrites();
  const offsets: number[] = [], results: boolean[] = [];
  const save = (offset: number) => writes.save({ rules: [], offset }, async value => {
    offsets.push(restoreComments(value).offset);
    if (offset === 1) await pending.promise;
    if (offset === 3) throw Error('unavailable');
  }, ok => results.push(ok));
  save(1);
  await Promise.resolve();
  save(2); save(3);
  assert.deepEqual(offsets, [1]);
  pending.resolve();
  await writes.flush();
  assert.deepEqual(offsets, [1, 3]);
  assert.deepEqual(results, [false]);
  save(4);
  await writes.flush();
  assert.deepEqual(results, [false, true]);
});
