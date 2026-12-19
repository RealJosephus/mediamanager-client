import test from 'node:test';
import assert from 'node:assert/strict';
import { chapterIndexAt, chapterTitleAt, resumeChapterIndex, segmentAt } from '../../packages/app-state/src/timeline.ts';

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
