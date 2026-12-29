import assert from 'node:assert/strict';
import { rangeHeaders } from '../../packages/plugins/media-range-headers.mjs';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { openMatroskaWindows } from '../../packages/libmedia-custom/src/cluster-window.ts';
import { concat, ebmlElement, ebmlUint, ebmlVintSize } from '../libmedia/ebml.ts';

const element = (id, ...children) => ebmlElement(ebmlUint(id), concat(...children));
const integer = (id, n) => element(id, ebmlUint(n));
const text = (id, value) => element(id, Buffer.from(value));
const ffmpeg = (args, input) => execFileSync('ffmpeg', ['-loglevel', 'error', ...args, 'pipe:1'], { input });

// The usual muxers number tracks sequentially. Mux known, decodable packets
// with explicit TrackNumbers and relative cue positions for both audio choices.
function makeMovie() {
  const picture = ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=size=128x72', '-frames:v', '1',
    '-c:v', 'mjpeg', '-threads', '1', '-f', 'image2pipe']);
  const audio = [480, 960].map(frequency => ffmpeg(['-f', 'lavfi', '-i',
    'sine=frequency=' + frequency + ':sample_rate=48000:duration=1', '-f', 's16le']));
  const ebml = element(0x1a45dfa3, integer(0x4286, 1), integer(0x42f7, 1), integer(0x42f2, 4),
    integer(0x42f3, 8), text(0x4282, 'matroska'), integer(0x4287, 4), integer(0x4285, 2));
  const info = element(0x1549a966, integer(0x2ad7b1, 1000000), text(0x4d80, 'Test'), text(0x5741, 'Test'));
  const track = (number, type, codec, ...options) => element(0xae, integer(0xd7, number),
    integer(0x73c5, number), integer(0x83, type), text(0x86, codec), ...options);
  const frequency = Buffer.alloc(8);
  frequency.writeDoubleBE(48000);
  const tracks = element(0x1654ae6b,
    track(1, 1, 'V_MJPEG', element(0xe0, integer(0xb0, 128), integer(0xba, 72))),
    ...[257, 65540].map(n => track(n, 2, 'A_PCM/INT/LIT', element(0xe1,
      element(0xb5, frequency), integer(0x9f, 1), integer(0x6264, 16)))),
    track(4097, 17, 'S_TEXT/UTF8'));
  const block = (n, data) => element(0xa3, ebmlVintSize(n), Uint8Array.of(0, 0, 0x80), data);
  const before = concat(integer(0xe7, 0), block(257, audio[0]));
  const remaining = concat(block(1, picture), block(65540, audio[1]));
  const line = 'Same subtitle, same offset';
  const subtitle = element(0xa0, element(0xa1, ebmlVintSize(4097), Uint8Array.of(0, 0, 0), Buffer.from(line)), integer(0x9b, 1000));
  const cluster = element(0x1f43b675, before, remaining, subtitle);
  // The next uncued Cluster contains no audio to remove. Every short Void
  // expands from three to six bytes in the sparse transport.
  const tail = padding => element(0x1f43b675, integer(0xe7, 40),
    ...Array.from({ length: 8 }, (_, index) => concat(element(0xec, Uint8Array.of(padding)),
      element(0xa3, ebmlVintSize(1), Uint8Array.of(0, index * 30, 0x80), picture))));
  const cues = start => {
    const position = (n, relative) => element(0xb7, integer(0xf7, n), element(0xf1, Uint8Array.of(start >> 8, start)), integer(0xf0, relative));
    return element(0x1c53bb6b, element(0xbb, integer(0xb3, 0),
      position(1, before.length), position(4097, before.length + remaining.length)));
  };
  const index = cues(info.length + tracks.length + cues(0).length);
  return { bytes: Buffer.from(concat(ebml, element(0x18538067, info, tracks, index, cluster, tail(73)))),
    restoredTail: Buffer.from(tail(0)), audio, line, picture };
}

export async function verifyWideTracks(t, { load, listen, proxy }) {
  const { bytes, restoredTail, audio, line, picture } = makeMovie();
  const origin = await listen(t, createServer((req, res) => {
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    if (!range) return res.writeHead(400).end();
    const start = Number(range[1]), end = Number(range[2]);
    res.writeHead(206, { 'Content-Type': 'video/x-matroska', ETag: '"wide"',
      'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length, 'Content-Length': end + 1 - start });
    res.end(bytes.subarray(start, end + 1));
  }));
  const { bindStreamDeliveryQuery, negotiateStreamDelivery } = await load('src/playback/stream-delivery.js');
  const storage = {
    async openResponse() { assert.fail('Unexpected storage fallback'); },
    async resolveStreamDelivery() {
      return { mode: 'redirect-proxy', source: { url: origin + '/numbered.mkv', redirectAllowed: false } };
    },
  };
  const server = await listen(t, createServer(async (req, res) => {
    try {
      const { searchParams } = new URL(req.url, 'http://localhost');
      const selection = bindStreamDeliveryQuery(searchParams, req.headers.range);
      const result = await negotiateStreamDelivery(storage, '/numbered.mkv', 'video/x-matroska', selection, proxy,
        { matroskaProxy: { mode: 'external', proxy } });
      await result.send(req, res);
    } catch (error) { t.diagnostic(error.stack); res.destroy(error); }
  }));
  const decode = (file, i) => ffmpeg(['-i', 'pipe:0', '-map', '0:a:' + i, '-f', 's16le'], file);
  for (const [i, id] of [257, 65540].entries()) {
    assert.deepEqual(decode(bytes, i), audio[i]);
    const selected = [];
    const windows = await openMatroskaWindows({ rangeHeaders, descriptor: { endpoint: server + '/movie?streamDelivery=auto',
      windowRedirect: proxy.url + '/stream',
      windowParameter: 'mkvWindow', tracksParameter: 'mkvTracks', layoutParameter: 'mkvLayout' },
      signal: t.signal, audioIndices: [3, 7], selectedAudioIndex: i ? 7 : 3,
      async fetcher(input, init) {
        const response = await fetch(input, init);
        if (new URL(input).searchParams.has('mkvWindow')) {
          assert.equal(new URL(response.url).origin, proxy.url);
          assert.equal(response.headers.get('X-Stream-Window-Layout'), 'sparse');
          selected.push(response.headers.get('X-Stream-Keep-Tracks'));
        }
        return response;
      } });
    assert.ok(windows);
    const io = windows.createLoader(class {});
    await io.open();
    try {
      const recovered = Buffer.alloc(bytes.length);
      for (let offset = 0; offset < bytes.length;) {
        const n = await io.read(recovered.subarray(offset, offset + 8191));
        assert.ok(n > 0);
        offset += n;
      }
      assert.deepEqual(selected, ['1,' + id + ',4097', '1,' + id + ',4097']);
      assert.deepEqual(recovered.subarray(-restoredTail.length), restoredTail);
      assert.notDeepEqual(recovered.subarray(-restoredTail.length), bytes.subarray(-restoredTail.length));
      const frames = file => ffmpeg(['-i', 'pipe:0', '-map', '0:v:0', '-fps_mode', 'passthrough',
        '-pix_fmt', 'rgb24', '-threads', '1', '-f', 'rawvideo'], file);
      const expectedFrames = frames(bytes);
      assert.equal(expectedFrames.length, 9 * 128 * 72 * 3);
      assert.deepEqual(frames(recovered), expectedFrames);
      assert.equal(windows.stats().strippedTracks, 1);
      assert.ok(windows.stats().strippedBytes > 90000);
      assert.deepEqual(decode(recovered, i), audio[i]);
      assert.equal(recovered.indexOf(audio[1 - i]), -1);
      for (const packet of [picture, line, audio[i]]) {
        assert.ok(bytes.indexOf(packet) > 0);
        assert.equal(recovered.indexOf(packet), bytes.indexOf(packet));
      }
      const caption = ffmpeg(['-i', 'pipe:0', '-map', '0:s:0', '-f', 'srt'], recovered);
      assert.ok(caption.includes(line));
    } finally { await io.stop(); }
  }
}
