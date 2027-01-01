import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readRemoteSubtitle } from '../../packages/libmedia-custom/src/remote-subtitle.ts';
import { presentationGraphics, writeBilingualVobSub } from '../subtitles/bitmap-fixture.mjs';

export function probeVobSub(filename, input) {
  const { streams, packets } = JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-show_streams', '-show_packets',
    '-show_data_hash', 'sha256', '-show_entries', 'stream=index,codec_name:packet=pts_time,stream_index,data_hash',
    '-of', 'json', filename], { input, encoding: 'utf8' }));
  return streams.map(stream => {
    assert.equal(stream.codec_name, 'dvd_subtitle');
    const cues = packets.filter(packet => packet.stream_index === stream.index);
    assert.ok(cues.length);
    return cues.map(packet => [Number(packet.pts_time), packet.data_hash]);
  });
}

export async function makeLibraryVobSub(root, movie) {
  const english = join(root, 'dialogue.sup'), french = join(root, 'commentary.sup');
  await writeFile(english, presentationGraphics());
  await writeFile(french, presentationGraphics({ x: 120, y: 120 }));
  const base = movie.slice(0, -4) + '.dvd';
  await writeBilingualVobSub(english, french, base + '.idx', base + '.sub');
  const packets = probeVobSub(base + '.idx');
  assert.equal(packets.length, 2);
  assert.notDeepEqual(packets[0], packets[1]);
  await rename(base + '.sub', base + '.SuB');
  return packets;
}

export async function verifyLibraryVobSub(t, viewer, id, types, packets) {
  const options = { mediaSourceId: id, supportsExternalAudio: true, preferSeparateSubtitles: true };
  const stream = await viewer.prepare(id, 0, types, true, options);
  try {
    assert.equal(stream.playMethod, 'DirectPlay');
    const tracks = stream.externalSubtitles.filter(track => track.format === 'mks');
    assert.deepEqual(tracks.map(track => track.language?.slice(0, 2)), ['en', 'fr']);
    assert.deepEqual(stream.subtitleIndices, tracks.map(track => track.index));
    assert.equal(new Set(tracks.map(track => track.url)).size, 2);
    await Promise.all(tracks.map(async (track, index) => {
      const url = new URL(track.url);
      assert.ok(url.pathname.endsWith('/Subtitles/' + track.index + '/0/Stream.dvdsub'));
      url.search = '';
      assert.ok([401, 403].includes((await fetch(url)).status));
      const file = await readRemoteSubtitle(track.url, track.format, t.signal, stream.rangeHeaders);
      const bytes = Buffer.from(await file.arrayBuffer());
      assert.deepEqual(probeVobSub('pipe:0', bytes), [packets[index]]);
      const slice = await fetch(track.url, { headers: { Range: 'bytes=8-47' } });
      assert.equal(slice.status, 206);
      assert.deepEqual(Buffer.from(await slice.arrayBuffer()), bytes.subarray(8, 48));
    }));
  } finally { await viewer.update(stream.id, 'stop', 0, true); }
}
