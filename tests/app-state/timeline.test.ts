import test from 'node:test';
import assert from 'node:assert/strict';
import { chapterIndexAt, chapterTitleAt, resumeChapterIndex, segmentAt, timelineChapters, timelineFrame, timelineSheets } from '../../packages/app-state/src/timeline.ts';

test('one broken preview sheet falls back without displacing other frames or surviving a change of player', () => {
  const source = { kind: 'tiles' as const, urlTemplate: 'https://example.test/{index}.jpg',
    width: 256, height: 128, columns: 2, rows: 3, intervalSeconds: 1.5, frameCount: 400 };
  let draws = 0;
  const sheets = timelineSheets(source, () => { draws++; });
  const first = sheets.frame(0)!, last = sheets.frame(8.99)!, second = sheets.frame(9)!;
  assert.deepEqual([last.url, last.column, last.row, last.aspectRatio], [first.url, 1, 2, 2]);
  assert.notEqual(first.url, second.url);
  sheets.settle(second.url, true);
  sheets.settle(first.url, false);
  sheets.settle(first.url, true);
  assert.equal(sheets.cached(first.url), false);
  assert.equal(sheets.frame(0), undefined);
  assert.equal(sheets.frame(8.99), undefined);
  assert.equal(sheets.cached(second.url), true);
  assert.deepEqual(sheets.frame(9), second);
  assert.equal(draws, 1);
  assert.deepEqual(timelineSheets(source, () => {}).frame(0), first);
  for (let index = 2; index < 66; index++) sheets.settle(sheets.frame(index * 9)!.url, true);
  assert.deepEqual(sheets.frame(0), first);
  assert.equal(sheets.cached(second.url), false);
  assert.equal(timelineFrame({ ...source, width: NaN }, 1), undefined);
  assert.equal(timelineFrame({ ...source, intervalSeconds: Infinity }, 1), undefined);
  assert.equal(timelineFrame({ ...source, rows: 2.5 }, 1), undefined);
});

test('a sparse thumbnail list falls back before its first entry and across a missing image only', () => {
  const sheets = timelineSheets({ kind: 'images', aspectRatio: 2, frames: [
    { time: 5, url: 'https://example.test/a.jpg' }, { time: 10, url: 'https://example.test/b.jpg' },
  ] }, () => {});
  assert.equal(sheets.frame(2), undefined);
  sheets.settle(sheets.frame(5)!.url, false);
  assert.equal(sheets.frame(9), undefined);
  assert.equal(sheets.frame(10)?.url, 'https://example.test/b.jpg');
});

test('the scrubber omits regular server numbering regardless of language without removing navigation points', () => {
  for (const label of ['章节 N', '第 N 章', 'Chapter 0N', 'Kapitel N', 'N. Bölüm', 'الفصل N', 'チャプターN', 'N', '']) {
    const chapters = Array.from({ length: 19 }, (_, i) => ({
      start: i * 300, title: label.replace('N', String(i + 1)),
    }));
    assert.equal(timelineChapters(chapters), undefined);
    assert.equal(chapterIndexAt(chapters, 901), 3);
  }
  const points = (titles: string[]) => titles.map((title, i) => ({ title, start: 300 * i }));
  assert.equal(timelineChapters(points(['الفصل ١', 'الفصل ٢', 'الفصل ٣'])), undefined);
  assert.equal(timelineChapters(points(['第１章', '第２章'])), undefined);
  const numbered = points(['Chapter 1', 'Chapter 2', 'Chapter 3']);
  for (const chapters of [
    points(['Intro', 'Break', 'Credits']), points(['Chapter 1', 'Part 2', 'Chapter 3']),
    points(['Chapter 1', 'Chapter 2', 'Chapter 4']), points(['Chapter 1', 'Chapter 2', 'Finale']),
    numbered.map((chapter, i) => ({ ...chapter, start: [0, 300, 599.9][i]! })),
    numbered.map(chapter => ({ ...chapter, start: chapter.start + 1 })),
    [{ start: 0, title: '' }, { start: 19, title: '' }],
  ]) assert.equal(timelineChapters(chapters), chapters);
});

test('chapter selection follows nested ends, gaps and the saved edition clock', () => {
  const chapters = [{ title: 'Outer', start: 2, end: 9 }, { title: '', start: 4, end: 7 }, { title: 'Next', start: 10 }];
  const resume = (position: number) => resumeChapterIndex({ chapters, position, duration: 12 });
  assert.deepEqual([NaN, 0, 2, 4, 6.99, 7, 9, 10, 12].map(resume), [-1, -1, 0, 1, 1, 0, -1, 2, -1]);
  assert.equal(chapterTitleAt(chapters, 5), undefined);
  assert.equal(chapterTitleAt(chapters, 7), 'Outer');
  const opening = [{ title: 'Start', start: 0 }, { title: 'Act one', start: 2, end: 5 }];
  assert.equal(chapterIndexAt(opening, 0), 0);
  assert.equal(resumeChapterIndex({ chapters: opening, position: 0, duration: 8 }), -1);
  assert.equal(chapterIndexAt(opening, 5), -1);
});

test('skip actions respect kind, source order, inferred boundaries and the active edition clock', () => {
  const opening = { kind: 'intro', start: 5, end: 15 } as const;
  const recap = { kind: 'recap', start: 8, end: 12 } as const;
  const preview = { ...recap, kind: 'preview' } as const;
  const credits = { kind: 'outro', start: 80, end: 120, inferredEnd: true } as const;
  const segments = [opening, recap, preview, credits];
  assert.equal(segmentAt(segments, 4.99, 90), undefined);
  assert.equal(segmentAt(segments, 5, 90)?.segment, opening);
  assert.equal(segmentAt(segments, 12, 90)?.segment, opening);
  assert.equal(segmentAt(segments, 15, 90), undefined);
  assert.equal(segmentAt(segments, 10, 90, { introSkip: 'never' }), undefined);
  for (const introSkip of ['ask', 'automatic'] as const) {
    assert.equal(segmentAt([{ ...opening, inferredEnd: true }], 8, 90, { introSkip }), undefined);
    assert.equal(segmentAt([{ ...opening, end: 100 }], 8, 90, { introSkip }), undefined);
  }
  const choices = { recapSkip: 'automatic', previewSkip: 'ask', outroSkip: 'automatic' } as const;
  const active = segmentAt(segments, 8, 90, choices)!;
  assert.equal(active.segment, recap);
  assert.equal(active.automatic, true);
  assert.equal(segmentAt(segments, 9, 90, choices, new Set([active.key]))?.segment, preview);
  const last = segmentAt(segments, 80, 90, choices)!;
  assert.equal(last.automatic, false);
  assert.equal(last.end, 90);
  assert.equal(segmentAt(segments, 90, 90, choices), undefined);
  assert.equal(segmentAt(segments, 10, NaN, choices), undefined);
});
