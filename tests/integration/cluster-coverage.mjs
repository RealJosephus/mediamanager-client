import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { parseMatroskaHeaderIndex, parseMatroskaCues } from '../../packages/libmedia-custom/src/matroska-cues.ts';

// Verify the entire file. A few filtered keyframe Clusters can yield the
// correct selected audio while still transferring most of the other track.
export async function verifyClusterCoverage(original, output, windows, ordinal) {
  const file = await readFile(original);
  const header = parseMatroskaHeaderIndex(file, file.length);
  assert.ok(header?.cuesInline);
  const cues = parseMatroskaCues(header.cuesInline, header.segmentDataOffset, header.timestampScaleNs, header.segmentEnd);
  const indexed = new Set(cues.map(entry => entry.clusterOffset));
  assert.ok(indexed.size > 0 && header.clusterOffsets.length > indexed.size, 'Exercise Clusters between keyframes');
  assert.deepEqual(windows.map(extent => Number(extent.split('-')[0])), header.clusterOffsets);
  const packets = (path, track) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-select_streams', 'a:' + track,
    '-show_entries', 'packet=stream_index', '-of', 'json', path], { encoding: 'utf8' })).packets.length;
  assert.ok(packets(original, 1 - ordinal) > 0);
  assert.equal(packets(output, 1 - ordinal), 0);
  for (const track of ['0:v:0', '0:a:' + ordinal]) {
    const hash = path => execFileSync('ffmpeg', ['-v', 'error', '-i', path, '-map', track, '-f', 'hash', '-'], { encoding: 'utf8' });
    assert.equal(hash(output), hash(original));
  }
}
