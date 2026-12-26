import assert from 'node:assert/strict';
import test from 'node:test';
import { commentLanes, commentLayers, commentWindow, laneCount, lineMetrics, placeComments, windowSeconds } from '../../apps/tv/danmaku-timeline.ts';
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
