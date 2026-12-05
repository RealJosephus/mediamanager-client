import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';

function box(type: string, ...parts: Buffer[]) {
  const body = Buffer.concat(parts), head = Buffer.alloc(8);
  head.writeUInt32BE(body.length + 8); head.write(type, 4, 'ascii');
  return Buffer.concat([head, body]);
}
function track(kind: string, ...entries: Buffer[]) {
  const count = Buffer.alloc(8); count.writeUInt32BE(entries.length, 4);
  return box('trak', box('mdia', box('hdlr', Buffer.alloc(8), Buffer.from(kind)),
    box('minf', box('stbl', box('stsd', count, ...entries)))));
}
const ftyp = box('ftyp', Buffer.from('isom'));
const avc = (profile: number) => box('avc1', Buffer.alloc(78), box('avcC', Buffer.from([1, profile, 0, 40])));
const aac = box('mp4a', Buffer.alloc(28), box('esds', Buffer.alloc(4),
  Buffer.from([3, 22, 0, 1, 0, 4, 17, 0x40]), Buffer.alloc(12), Buffer.from([5, 2, 0x12, 0x10])));

test('reads actual AVC profile and AAC object type past an extended media payload without fetching its bytes', async () => {
  const moov = box('moov', track('vide', avc(110)), track('soun', aac));
  const big = 2 ** 32 + 100, tail = ftyp.length + big;
  const mdat = Buffer.alloc(16); mdat.writeUInt32BE(1); mdat.write('mdat', 4); mdat.writeBigUInt64BE(BigInt(big), 8);
  const beginning = Buffer.concat([ftyp, mdat]);
  let total = 0;
  const sparse = { size: tail + moov.length, slice(start: number, end: number) {
    total += end - start;
    if (start >= tail) return new Blob([moov.subarray(start - tail, end - tail)]);
    assert.ok(end <= beginning.length);
    return new Blob([beginning.subarray(start, end)]);
  } } as Blob;
  assert.deepEqual(await inspectLocalMedia(sparse), { hasAudio: true, audioTrackCount: 1, contentType: 'video/mp4; codecs="avc1.6e0028,mp4a.40.2"' });
  assert.ok(total < 1000);
  assert.deepEqual(await inspectLocalMedia(new Blob([ftyp, box('moov', track('vide', avc(100)))])),
    { hasAudio: false, audioTrackCount: 0, contentType: 'video/mp4; codecs="avc1.640028"' });
  const alternate = box('moov', track('soun', aac, aac), track('soun', aac));
  assert.deepEqual(await inspectLocalMedia(new Blob([ftyp, alternate])),
    { hasAudio: true, audioTrackCount: 2, contentType: 'audio/mp4; codecs="mp4a.40.2"' });
  assert.equal(await inspectLocalMedia(new Blob([ftyp, box('moov', track('soun', box('mp4a', Buffer.alloc(28))))])), undefined);
});

test('probes the Dolby Vision profile and level signalled in the actual sample entry', async () => {
  for (const [entry, atom, profile, level] of [['dvh1', 'dvcC', 5, 5], ['dvhe', 'dvvC', 8, 12]] as const) {
    const config = box(atom, Buffer.from([1, 0, profile << 1, (level << 3) | 5, 0]));
    const sample = (children: Buffer[]) => new Blob([ftyp, box('moov', track('vide', box(entry, Buffer.alloc(78), ...children)))]);
    assert.deepEqual(await inspectLocalMedia(sample([config])), { hasAudio: false, audioTrackCount: 0,
      contentType: `video/mp4; codecs="${entry}.${String(profile).padStart(2, '0')}.${String(level).padStart(2, '0')}"` });
    assert.equal(await inspectLocalMedia(sample([])), undefined);
  }
});

test('preserves MP4 sample entry, profile space, compatibility bits and constraints for HEVC', async () => {
  const c = Buffer.alloc(23);
  c.set([1, 0x62, 0xa0, 0, 0, 1, 0xb0, 0, 8, 0, 0, 0, 153]);
  function media(entry: string, value: Buffer) {
    return new Blob([ftyp, box('moov', track('vide', box(entry, Buffer.alloc(78), box('hvcC', value))))]);
  }
  for (const entry of ['hvc1', 'hev1']) {
    assert.equal((await inspectLocalMedia(media(entry, c)))?.contentType, `video/mp4; codecs="${entry}.A2.80000005.H153.B0.00.08"`);
  }
  assert.equal(await inspectLocalMedia(media('hvc1', c.subarray(0, 13))), undefined);
  c[0] = 0;
  assert.equal(await inspectLocalMedia(media('hvc1', c)), undefined);
});

test('uses AV1 and VP9 profile, bit depth, chroma and HDR metadata for direct playback', async () => {
  function media(entry: string, config: Buffer, ...extra: Buffer[]) {
    return new Blob([ftyp, box('moov', track('vide', box(entry, Buffer.alloc(78), config, ...extra)))]);
  }
  const hdr = box('colr', Buffer.from('nclx'), Buffer.from([0, 9, 0, 16, 0, 9, 0x80]));
  const av1 = box('av1C', Buffer.from([0x81, 13, 0x4e, 0]));
  assert.equal((await inspectLocalMedia(media('av01', av1, hdr)))?.contentType, 'video/mp4; codecs="av01.0.13M.10.0.112.09.16.09.1"');
  assert.equal((await inspectLocalMedia(media('av01', av1)))?.contentType, 'video/mp4; codecs="av01.0.13M.10"');
  const pro = box('av1C', Buffer.from([0x81, 0x4e, 0xe0, 0]));
  assert.equal((await inspectLocalMedia(media('av01', pro, hdr)))?.contentType, 'video/mp4; codecs="av01.2.14H.12.0.000.09.16.09.1"');
  assert.equal(await inspectLocalMedia(media('av01', box('av1C', Buffer.from([0x81, 13, 0x20, 0])))), undefined);
  const config = Buffer.from([1, 0, 0, 0, 2, 51, 0xa3, 9, 18, 9, 0, 0]);
  assert.equal((await inspectLocalMedia(media('vp09', box('vpcC', config))))?.contentType, 'video/mp4; codecs="vp09.02.51.10.01.09.18.09.01"');
  config[4] = 0;
  assert.equal(await inspectLocalMedia(media('vp09', box('vpcC', config))), undefined);
  assert.equal(await inspectLocalMedia(media('vp09', box('vpcC', config.subarray(0, 11)))), undefined);
});

test('reads video and audio WebM tracks and delegates unsupported or incomplete containers', async () => {
  function element(id: number[], data: Buffer) { return Buffer.concat([Buffer.from([...id, 0x80 + data.length]), data]); }
  const header = (name: string) => element([0x1a,0x45,0xdf,0xa3], element([0x42,0x82], Buffer.from(name)));
  const entry = (type: number, name: string) => element([0xae], Buffer.concat([
    element([0x83], Buffer.from([type])), element([0x86], Buffer.from(name))]));
  const tracks = element([0x16,0x54,0xae,0x6b], Buffer.concat([entry(1, 'V_VP8'), entry(2, 'A_OPUS'), entry(2, 'A_OPUS')]));
  const segment = Buffer.concat([Buffer.from([0x18,0x53,0x80,0x67,0xff]), tracks]);
  assert.deepEqual(await inspectLocalMedia(new Blob([header('webm'), segment])), { hasAudio: true, audioTrackCount: 2, contentType: 'video/webm; codecs="vp8,opus"' });
  assert.equal(await inspectLocalMedia(new Blob([header('matroska'), segment])), undefined);
  assert.equal(await inspectLocalMedia(new Blob([header('webm'), segment.subarray(0, -1)])), undefined);
  assert.equal(await inspectLocalMedia(new Blob([new Uint8Array(0)])), undefined);
});

test('identifies standalone FLAC from STREAMINFO independently of the filename and MIME type', async () => {
  const header = Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
  const file = new File([header, Buffer.alloc(34), Buffer.from([0xff, 0xf8])], 'audio.bin', { type: 'application/octet-stream' });
  assert.deepEqual(await inspectLocalMedia(file), { hasAudio: true, audioTrackCount: 1, contentType: 'audio/flac' });
  assert.equal(await inspectLocalMedia(file.slice(0, 42)), undefined);
  header[4] = 4;
  assert.equal(await inspectLocalMedia(new Blob([header, Buffer.alloc(64)])), undefined);
});

test('checks two aligned MP3 frames past ID3 artwork without reading the tag payload', async () => {
  // MPEG-1 Layer III at 44.1 kHz, first 128 kb/s without padding, then 160 kb/s with padding.
  const audio = Buffer.alloc(417 + 523);
  audio.set([0xff, 0xfb, 0x90, 0x64]);
  audio.set([0xff, 0xfb, 0xa2, 0x64], 417);
  const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0x10, 4, 0, 0, 0]);
  const offset = 10 + 4 * 128 ** 3 + 10;
  let bytes = 0;
  const file = { size: offset + audio.length, slice(start: number, end: number) {
    bytes += end - start;
    if (start === 0 && end <= 12) return new Blob([tag, Buffer.alloc(2)]);
    assert.ok(start >= offset);
    return new Blob([audio.subarray(start - offset, end - offset)]);
  } } as Blob;
  const expected = { hasAudio: true, audioTrackCount: 1, contentType: 'audio/mpeg' };
  assert.deepEqual(await inspectLocalMedia(file), expected);
  assert.ok(bytes <= 24);
  assert.deepEqual(await inspectLocalMedia(new Blob([audio])), expected);
  for (const [header, length] of [[[0xff, 0xf3, 0x84, 0], 192], [[0xff, 0xe3, 0x88, 0], 576]] as const) {
    const frame = Buffer.alloc(length);
    frame.set(header);
    assert.deepEqual(await inspectLocalMedia(new Blob([frame, frame])), expected);
  }
  assert.equal(await inspectLocalMedia(new Blob([audio.subarray(0, -1)])), undefined);
  audio[418] = 0xf1; // An AAC sync word at the predicted position is not a second MP3 frame.
  assert.equal(await inspectLocalMedia(new Blob([audio])), undefined);
  tag[9] = 128;
  assert.equal(await inspectLocalMedia(new Blob([tag, audio])), undefined);
});
