import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

export function playlistReader(t, address, timeout = 60000) {
  const signal = AbortSignal.any([t.signal, AbortSignal.timeout(timeout)]);
  const read = async url => {
    assert.equal(url.origin, address);
    const response = await fetch(url, { signal, redirect: 'error' });
    assert.equal(response.status, 200, url.pathname);
    return response;
  };
  const first = (body, base) => {
    assert.ok(body.startsWith('#EXTM3U'));
    const path = body.split(/\r?\n/).find(line => line && !line.startsWith('#'));
    assert.ok(path);
    return new URL(path, base);
  };
  return { signal, read, first };
}

export function decodeFrames(input) {
  const probe = execFileSync('ffprobe', ['-v', 'error', '-count_frames',
    '-show_entries', 'stream=codec_name,nb_read_frames', '-of', 'json', 'pipe:0'],
  { input, timeout: 15000 });
  const { streams } = JSON.parse(probe.toString());
  for (const codec of ['h264', 'aac']) assert.ok(streams.some(row => row.codec_name === codec && Number(row.nb_read_frames) > 0), codec);
}

export async function verifyOnDemandPlayback(t, { address, catalog, stream, admin, itemId }) {
  const { signal, read, first } = playlistReader(t, address);
  const sessions = async () => {
    const response = await fetch(address + '/Sessions', { signal, headers: { Authorization: 'MediaBrowser Token="' + admin + '"' } });
    assert.equal(response.status, 200);
    return response.json();
  };
  let playing;
  try {
    assert.equal(stream.isHls, true);
    assert.equal(stream.extension, 'm3u8');
    assert.equal(stream.audioIndex, 2);
    const master = new URL(stream.url);
    assert.equal(master.searchParams.get('PlaySessionId'), stream.id);
    const variant = first(await (await read(master)).text(), master);
    const playlist = await (await read(variant)).text();
    assert.match(playlist, /^#EXT-X-PLAYLIST-TYPE:VOD\s*$/m);
    assert.match(playlist, /^#EXT-X-ENDLIST\s*$/m);
    const init = playlist.match(/^#EXT-X-MAP:URI="([^"]+)"/m)?.[1];
    assert.ok(init);
    const header = Buffer.from(await (await read(new URL(init, variant))).arrayBuffer());
    const fragment = Buffer.from(await (await read(first(playlist, variant))).arrayBuffer());
    const media = Buffer.concat([header, fragment]);
    decodeFrames(media);
    // The test movie contains 480 Hz and 960 Hz audio. Check the samples
    // actually played, independent of the selected index on the session.
    const samples = execFileSync('ffmpeg', ['-nostdin', '-v', 'error', '-i', 'pipe:0', '-map', '0:a:0',
      '-ac', '1', '-ar', '48000', '-f', 's16le', 'pipe:1'], { input: media, timeout: 15000, maxBuffer: 8 * 1024 * 1024 });
    assert.ok(samples.length >= 96000);
    let crossings = 0;
    for (let i = 2; i < 96000; i += 2) if (samples.readInt16LE(i - 2) <= 0 && samples.readInt16LE(i) > 0) crossings++;
    assert.ok(Math.abs(crossings - 960) < 70, 'Unexpected first second of the selected audio track: ' + crossings);
    // Match Web's order. Opening an HLS segment can register the job
    // before the player starts reporting this playback session.
    for (const [event, position] of [['start', 0], ['progress', 1]]) {
      await catalog.update(stream.id, event, position, false);
      const current = (await sessions()).filter(row => row.NowPlayingItem?.Id === itemId);
      assert.equal(current.length, 1);
      const [row] = current;
      if (playing) assert.equal(row.Id, playing.Id);
      playing = row;
      assert.equal(row.PlayState.PlayMethod, 'Transcode');
      assert.equal(row.PlayState.AudioStreamIndex, stream.audioIndex);
      assert.equal(row.TranscodingInfo.VideoCodec, 'h264');
      assert.equal(row.TranscodingInfo.AudioCodec, 'aac');
      assert.ok(row.TranscodingInfo.TranscodeReasons.includes('ContainerNotSupported'));
    }
  } finally { await catalog.update(stream.id, 'stop', 0, true); }
  const ended = (await sessions()).find(row => row.Id === playing.Id);
  assert.ok(ended);
  assert.ok(!ended.NowPlayingItem && !ended.TranscodingInfo);
}
