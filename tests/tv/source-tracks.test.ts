import assert from 'node:assert/strict';
import test from 'node:test';
import { sourceTracks } from '../../apps/tv/source-tracks.ts';
import type { PlaybackTrack } from '../../apps/tauri/playback/tracks.ts';

function track(kind: PlaybackTrack['kind'], id: number, selected: boolean, sourceIndex?: number): PlaybackTrack {
  return { kind, id, selected, title: null, language: null, sourceIndex };
}
const edition = {
  playMethod: 'DirectPlay' as const, audioIndices: [1, 2], subtitleIndices: [3, 5, 6],
  externalSubtitles: [{ index: 5, url: 'https://example.test/5.srt', format: 'srt' as const, isDefault: false, isForced: false }],
};

test('TV restores the edition indices against the current decoder and distinguishes attached subtitles', () => {
  const first = sourceTracks({ revision: 1, tracks: [
    track('audio', 8, true, 2), track('audio', 9, false, 1),
    track('subtitle', 3, false), track('subtitle', 4, true), track('subtitle', 5, false),
  ] }, edition, new Map([[5, 5]]));
  assert.equal(first.audio.selected, 2);
  assert.equal(first.subtitle.selected, 6);
  const next = sourceTracks({ revision: 2, tracks: [
    track('audio', 4, false, 1), track('audio', 7, true, 2),
    track('subtitle', 10, true), track('subtitle', 11, false), track('subtitle', 12, false),
  ] }, edition, new Map([[5, 10]]));
  assert.equal(next.audio.id(first.audio.selected!), 7);
  assert.equal(next.subtitle.id(first.subtitle.selected!), 12);
  assert.equal(next.subtitle.selected, 5);
  assert.equal(next.subtitle.id(-1), 0);
});

test('TV does not mistake a reduced HLS track list for the original edition', () => {
  const mapped = sourceTracks({ revision: 4, tracks: [track('audio', 1, true, 1), track('subtitle', 1, false, 3)] },
    { ...edition, playMethod: 'Transcode' }, new Map());
  assert.equal(mapped.audio.selected, undefined);
  assert.equal(mapped.subtitle.id(3), undefined);
  assert.equal(mapped.subtitle.selected, -1);
});
