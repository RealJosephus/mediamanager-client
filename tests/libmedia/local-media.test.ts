import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';
import { engineChapters } from '../../packages/libmedia-custom/src/chapters.ts';
import { chapterTitleAt } from '../../packages/app-state/src/timeline.ts';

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

test('requires a subtitle decoder only for supported timed tracks, independently of video MIME support', async () => {
  for (const [kind, codec] of [['sbtl', 'tx3g'], ['subt', 'stpp'], ['text', 'wvtt'], ['clcp', 'c708'], ['clcp', 'c608'],
    ['text', 'text'], ['sbtl', 'none']] as const) {
    const moov = box('moov', track('vide', avc(100)), track(kind, box(codec, Buffer.alloc(38))));
    const result = await inspectLocalMedia(new Blob([ftyp, moov]));
    assert.ok(result?.contentType.startsWith('video/mp4'));
    assert.equal(result?.subtitleDecoder, codec === 'text' || codec === 'none' ? undefined : true);
  }
});

test('reads both Nero chapter list versions without making direct playback depend on chapter metadata', async () => {
  const entry = (seconds: number, title: string) => {
    const text = Buffer.from(title), header = Buffer.alloc(9);
    header.writeBigUInt64BE(BigInt(seconds * 10_000_000));
    header[8] = text.length;
    return Buffer.concat([header, text]);
  };
  const movie = (data: Buffer) => new Blob([ftyp, box('moov', track('vide', avc(100)), box('udta', box('chpl', data)))]);
  for (const version of [0, 1]) {
    const header = Buffer.alloc(version === 0 ? 5 : 9);
    header[0] = version;
    header[header.length - 1] = 3;
    const data = Buffer.concat([header, entry(15, 'Après la pluie'), entry(1, 'Arrival'), entry(5, '')]);
    const chapters = (await inspectLocalMedia(movie(data)))?.chapters;
    assert.deepEqual(chapters, [{ start: 1, title: 'Arrival' }, { start: 5, title: '' }, { start: 15, title: 'Après la pluie' }]);
    assert.equal(chapterTitleAt(chapters, 0), undefined);
    assert.equal(chapterTitleAt(chapters, 4.99), 'Arrival');
    assert.equal(chapterTitleAt(chapters, 5), undefined);
    assert.equal(chapterTitleAt(chapters, 15), 'Après la pluie');
    const truncated = await inspectLocalMedia(movie(data.subarray(0, -1)));
    assert.equal(truncated?.contentType, 'video/mp4; codecs="avc1.640028"');
    assert.equal(truncated?.chapters, undefined);
  }
});

test('follows local QuickTime text references across chunks and applies the chapter track edit list', async () => {
  function words(...values: number[]) {
    const data = Buffer.alloc(values.length * 4);
    values.forEach((value, i) => data.writeUInt32BE(value, i * 4));
    return data;
  }
  const intro = Buffer.from([0, 5, ...Buffer.from('Intro'), 0, 0]);
  const snow = Buffer.from([0, 4, 0xfe, 0xff, 0x96, 0xea]);
  const gap = Buffer.alloc(65536), last = Buffer.from([0, 0]);
  const payload = box('mdat', intro, snow, gap, last);
  const first = ftyp.length + 8, second = first + intro.length + snow.length + gap.length;
  const expectedType = 'audio/mp4; codecs="mp4a.40.2"';
  function book({ wide = false, edited = false, reference = 2, local = true, chunkOffset = second,
    sampleSize = intro.length, timedSamples = 3 } = {}) {
    const sampleEntry = Buffer.alloc(8); sampleEntry.writeUInt16BE(1, 6);
    const offsets = wide ? Buffer.alloc(16) : words(first, chunkOffset);
    if (wide) { offsets.writeBigUInt64BE(BigInt(first)); offsets.writeBigUInt64BE(BigInt(chunkOffset), 8); }
    const stbl = box('stbl', box('stsd', words(0, 1), box('text', sampleEntry)),
      box('stsz', words(0, 0, 3, sampleSize, snow.length, last.length)), box('stts', words(0, 1, timedSamples, 2000)),
      box('stsc', words(0, 2, 1, 2, 1, 2, 1, 1)), box(wide ? 'co64' : 'stco', words(0, 2), offsets));
    const dinf = box('dinf', box('dref', words(0, 1), box('url ', words(local ? 1 : 0))));
    const id = (value: number) => words(0x01000000, 0, 0, 0, 0, value);
    const edits = edited ? box('edts', box('elst', words(0, 2, 1000, 0xffffffff, 0x10000, 4000, 1000, 0x10000))) : Buffer.alloc(0);
    const text = box('trak', box('tkhd', id(2)), edits, box('mdia', box('mdhd', id(1000)),
      box('hdlr', words(0, 0), Buffer.from('text')), box('minf', dinf, stbl)));
    const sound = box('trak', track('soun', aac).subarray(8), box('tref', box('chap', words(reference))));
    const blob = new Blob([ftyp, payload, box('moov', box('mvhd', words(0, 0, 0, 1000)), text, sound)]);
    const reads: [number, number][] = [];
    const file = { size: blob.size, slice(start: number, end: number) {
      reads.push([start, end]);
      return blob.slice(start, end);
    } } as Blob;
    return { file, reads };
  }
  const source = book();
  assert.deepEqual((await inspectLocalMedia(source.file))?.chapters, [
    { start: 0, end: 2, title: 'Intro' }, { start: 2, end: 4, title: '\u96ea' }, { start: 4, end: 6, title: '' },
  ]);
  assert.ok(source.reads.every(([start, end]) => end <= first + intro.length + snow.length || start >= second));
  assert.deepEqual((await inspectLocalMedia(book({ wide: true, edited: true }).file))?.chapters, [
    { start: 1, end: 2, title: 'Intro' }, { start: 2, end: 4, title: '\u96ea' }, { start: 4, end: 5, title: '' },
  ]);
  for (const options of [{ reference: 3 }, { local: false }, { chunkOffset: 4 }, { wide: true, chunkOffset: 2 ** 32 + second },
    { sampleSize: 2 }, { sampleSize: 2 ** 30 }, { timedSamples: 4 }]) {
    const result = await inspectLocalMedia(book(options).file);
    assert.equal(result?.contentType, expectedType);
    assert.equal(result?.chapters, undefined);
  }
});

test('respects chapter time bases, gaps and missing timestamps from the decoder', () => {
  const timeBase = { num: 1, den: 1_000_000_000 };
  const chapter = (start: bigint, end: bigint, title: string) => ({ start, end, timeBase, metadata: { title } });
  const chapters = engineChapters([chapter(15_000_000_000n, -1n, 'Finale'), chapter(-1n, 0n, 'Unknown'),
    chapter(0n, 5_000_000_000n, 'Opening'), { ...chapter(0n, 0n, 'Invalid'), timeBase: { num: 1, den: 0 } }]);
  assert.equal(chapters.length, 2);
  assert.equal(chapterTitleAt(chapters, 4.99), 'Opening');
  assert.equal(chapterTitleAt(chapters, 5), undefined);
  assert.equal(chapterTitleAt(chapters, 15), 'Finale');
});

test('reads FLAC and Apple Lossless tracks from their MP4 configuration boxes', async () => {
  const flac = Buffer.alloc(42); flac.writeUInt32BE(0x80000022, 4);
  const alac = Buffer.alloc(28); alac.writeUInt32BE(4096, 4); alac[9] = 24; alac[13] = 2; alac.writeUInt32BE(48000, 24);
  const entry = (name: string, tag: string, record: Buffer) => box(name, Buffer.alloc(28), box(tag, record));
  const movie = (...entries: Buffer[]) => new Blob([ftyp, box('moov', ...entries.map(value => track('soun', value)))]);
  assert.deepEqual(await inspectLocalMedia(movie(entry('fLaC', 'dfLa', flac), entry('alac', 'alac', alac))),
    { hasAudio: true, audioTrackCount: 2, contentType: 'audio/mp4; codecs="fLaC,alac"' });
  assert.equal(await inspectLocalMedia(movie(entry('alac', 'alac', alac.subarray(0, -1)))), undefined);
  alac[13] = 0;
  assert.equal(await inspectLocalMedia(movie(entry('alac', 'alac', alac))), undefined);
  flac[4] = 0x84;
  assert.equal(await inspectLocalMedia(movie(entry('fLaC', 'dfLa', flac))), undefined);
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

function ebml(id: number, ...parts: Buffer[]) {
  const body = Buffer.concat(parts), tag = Buffer.alloc(Math.ceil((32 - Math.clz32(id)) / 8));
  tag.writeUIntBE(id, 0, tag.length);
  let width = 1;
  while (body.length >= 2 ** (7 * width) - 1) width++;
  const size = Buffer.alloc(width);
  size.writeUIntBE(2 ** (7 * width) + body.length, 0, width);
  return Buffer.concat([tag, size, body]);
}
const ebmlHeader = (name: string) => ebml(0x1a45dfa3, ebml(0x4282, Buffer.from(name)));
const segmentHeader = Buffer.from([0x18, 0x53, 0x80, 0x67, 0xff]);
const webmTrack = (type: number, name: string) => ebml(0xae, ebml(0x83, Buffer.from([type])), ebml(0x86, Buffer.from(name)));

test('reads video and audio WebM tracks and delegates unsupported or incomplete containers', async () => {
  const tracks = ebml(0x1654ae6b, webmTrack(1, 'V_VP8'), webmTrack(2, 'A_OPUS'), webmTrack(2, 'A_OPUS'));
  const segment = Buffer.concat([segmentHeader, tracks]);
  assert.deepEqual(await inspectLocalMedia(new Blob([ebmlHeader('webm'), segment])), { hasAudio: true, audioTrackCount: 2, contentType: 'video/webm; codecs="vp8,opus"' });
  assert.equal(await inspectLocalMedia(new Blob([ebmlHeader('matroska'), segment])), undefined);
  assert.equal(await inspectLocalMedia(new Blob([ebmlHeader('webm'), segment.subarray(0, -1)])), undefined);
  assert.equal(await inspectLocalMedia(new Blob([new Uint8Array(0)])), undefined);
});

test('finds indexed WebM chapters beyond the probe without scanning intervening media', async () => {
  const tracks = ebml(0x1654ae6b, webmTrack(1, 'V_VP8'));
  const uintElement = (id: number, value: number) => {
    const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(value));
    return ebml(id, bytes);
  };
  const atom = (seconds: number, title: string, ...fields: Buffer[]) => ebml(0xb6, uintElement(0x91, seconds * 1e9),
    ebml(0x80, ebml(0x85, Buffer.from(title))), ...fields);
  const edition = ebml(0x45b9, uintElement(0x45db, 1), atom(5, 'Hidden', uintElement(0x98, 1)),
    atom(0, 'Opening'), atom(8.125, 'Après la pluie', uintElement(0x92, 12e9)));
  const chapters = ebml(0x1043a770, ebml(0x45b9, atom(0, 'Alternate')), edition);
  const position = 128 * 1024;
  async function inspect(tail: Uint8Array<ArrayBuffer>, seekPosition = position) {
    const seek = ebml(0x114d9b74, ebml(0x4dbb, ebml(0x53ab, Buffer.from([0x10, 0x43, 0xa7, 0x70])), uintElement(0x53ac, seekPosition)));
    const gap = ebml(0xec, Buffer.alloc(position - tracks.length - seek.length - 4));
    const header = Buffer.concat([ebmlHeader('webm'), segmentHeader]);
    const source = new Blob([header, seek, tracks, gap, tail]), offset = header.length + position;
    const reads: number[] = [];
    const result = await inspectLocalMedia({ size: source.size, slice(start: number, end: number) {
      assert.ok(end <= 65536 || (start >= offset && end <= source.size), 'read outside the header or chapter element');
      reads.push(end - start); return source.slice(start, end);
    } } as Blob);
    assert.ok(result);
    assert.equal(result.contentType, 'video/webm; codecs="vp8"');
    return { chapters: result.chapters, reads };
  }
  const result = await inspect(chapters);
  assert.equal(chapterTitleAt(result.chapters, 4), 'Opening');
  assert.equal(chapterTitleAt(result.chapters, 5), undefined);
  assert.equal(chapterTitleAt(result.chapters, 8.125), 'Après la pluie');
  assert.equal(chapterTitleAt(result.chapters, 12), undefined);
  assert.equal((await inspect(chapters, position + 1)).chapters, undefined);
  assert.equal((await inspect(chapters.subarray(0, -1))).chapters, undefined);
  assert.equal((await inspect(ebml(0x1043a770, ebml(0x45b9, uintElement(0x45dd, 1), atom(0, 'Ordered'))))).chapters, undefined);
  const oversized = await inspect(ebml(0x1043a770, Buffer.alloc(65537)));
  assert.equal(oversized.chapters, undefined);
  assert.deepEqual(oversized.reads, [12, 65536, 12]);
});

function oggPage(packet: Buffer, flags: number, sequence: number, serial = 17, segments?: number[]) {
  const header = Buffer.alloc(27);
  const laces = segments ? Buffer.from(segments) : Buffer.alloc(Math.floor(packet.length / 255) + 1, 255);
  if (!segments) laces[laces.length - 1] = packet.length % 255;
  header.write('OggS'); header[5] = flags; header[26] = laces.length;
  header.writeUInt32LE(serial, 14); header.writeUInt32LE(sequence, 18);
  return Buffer.concat([header, laces, packet]);
}

test('identifies single-stream Ogg audio from its first two pages without reading the full comments', async () => {
  const opus = Buffer.alloc(19);
  opus.write('OpusHead'); opus[8] = 1; opus[9] = 2;
  const surround = Buffer.concat([opus, Buffer.from([4, 2, 0, 4, 1, 2, 3, 5])]);
  surround[9] = 6; surround[18] = 1;
  const vorbis = Buffer.alloc(30);
  vorbis.write('\x01vorbis'); vorbis[11] = 2; vorbis.writeUInt32LE(48000, 12); vorbis[28] = 0xb8; vorbis[29] = 1;
  const data = oggPage(Buffer.from([0xf8, 0xff, 0xfe]), 4, 2);
  for (const [packet, codec, marker] of [[opus, 'opus', 'OpusTags'], [surround, 'opus', 'OpusTags'],
    [vorbis, 'vorbis', '\x03vorbis']] as const) {
    const comments = Buffer.alloc(64000); comments.write(marker);
    const id = oggPage(packet, 2, 0), tags = oggPage(comments, 0, 1);
    const file = new File([id, tags, data], 'unknown.bin', { type: 'application/octet-stream' });
    let read = 0;
    const counted = { size: file.size, slice(start: number, end: number) { read += end - start; return file.slice(start, end); } } as Blob;
    assert.deepEqual(await inspectLocalMedia(counted), { hasAudio: true, audioTrackCount: 1, contentType: 'audio/ogg; codecs="' + codec + '"' });
    assert.ok(read <= 612);
    assert.equal(await inspectLocalMedia(new Blob([id, oggPage(packet, 2, 0, 18), tags, data])), undefined);
    assert.equal(await inspectLocalMedia(new Blob([id, oggPage(comments, 0, 1, 18), data])), undefined);
    assert.equal(await inspectLocalMedia(new Blob([id, tags.subarray(0, -1)])), undefined);
    assert.equal(await inspectLocalMedia(new Blob([id, oggPage(Buffer.from('not tags'), 0, 1), data])), undefined);
  }
  const invalidMapping = Buffer.from(surround); invalidMapping[21] = 6;
  assert.equal(await inspectLocalMedia(new Blob([oggPage(invalidMapping, 2, 0), oggPage(Buffer.from('OpusTags'), 0, 1), data])), undefined);
});

test('reads Ogg chapter fields split across pages and skips large picture values', async () => {
  const size = (n: number) => { const length = Buffer.alloc(4); length.writeUInt32LE(n); return length; };
  const opus = Buffer.alloc(19);
  opus.write('OpusHead'); opus[8] = 1; opus[9] = 2;
  const id = oggPage(opus, 2, 0), signature = Buffer.from('OpusTags');
  const vendor = Buffer.alloc(255 - signature.length - 12 - Buffer.byteLength('CHAPTER001NAME=Pr') - 1);
  const fields = [Buffer.from('CHAPTER001NAME=Prélude'), Buffer.concat([Buffer.from('METADATA_BLOCK_PICTURE='), Buffer.alloc(140000)]),
    Buffer.from('chapter001=00:00:02.500'), Buffer.from('CHAPTER002NAME=第二章'), Buffer.from('CHAPTER002=00:00:08.000')];
  const packet = Buffer.concat([signature, size(vendor.length), vendor, size(fields.length), ...fields.flatMap(f => [size(f.length), f])]);
  // The é in Prélude is split between two pages.
  const pages = [oggPage(packet.subarray(0, 255), 0, 1, 17, [255])];
  let at = 255;
  while (packet.length - at >= 65025) {
    pages.push(oggPage(packet.subarray(at, at + 65025), 1, pages.length + 1, 17, Array(255).fill(255)));
    at += 65025;
  }
  pages.push(oggPage(packet.subarray(at), 1, pages.length + 1));
  const audio = oggPage(Buffer.from([0xf8, 0xff, 0xfe]), 4, pages.length + 1);
  const source = new Blob([id, ...pages, audio]);
  let bytes = 0;
  const counted = { size: source.size, slice(start: number, end: number) {
    bytes += end - start;
    return source.slice(start, end);
  } } as Blob;
  const direct = { hasAudio: true, audioTrackCount: 1, contentType: 'audio/ogg; codecs="opus"' };
  assert.deepEqual(await inspectLocalMedia(counted), { ...direct, chapters: [
    { start: 2.5, title: 'Prélude' }, { start: 8, title: '第二章' },
  ] });
  assert.ok(bytes < 2500, 'chapter lookup read the picture payload');
  for (const [offset, value] of [[5, 0], [14, 18], [18, 19]] as const) {
    const broken = Buffer.from(pages[1]!);
    broken[offset] = value;
    assert.deepEqual(await inspectLocalMedia(new Blob([id, pages[0]!, broken, ...pages.slice(2), audio])), direct);
  }
  const field = Buffer.from('CHAPTER001=00:00:02.500'), body = Buffer.concat([signature, size(0), size(1), size(field.length), field]);
  const truncated = oggPage(body, 0, 1, 17, [body.length - 4, 4]);
  assert.deepEqual(await inspectLocalMedia(new Blob([id, truncated, audio])), direct);
  const full = Buffer.concat([body, Buffer.alloc(255 - body.length)]);
  assert.deepEqual(await inspectLocalMedia(new Blob([id, oggPage(full, 0, 1, 17, [255]), oggPage(Buffer.alloc(0), 1, 2), audio])),
    { ...direct, chapters: [{ start: 2.5, title: '' }] });
});

test('identifies standalone FLAC from STREAMINFO independently of the filename and MIME type', async () => {
  const header = Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x80, 0, 0, 34]);
  const file = new File([header, Buffer.alloc(34), Buffer.from([0xff, 0xf8])], 'audio.bin', { type: 'application/octet-stream' });
  assert.deepEqual(await inspectLocalMedia(file), { hasAudio: true, audioTrackCount: 1, contentType: 'audio/flac' });
  assert.equal(await inspectLocalMedia(file.slice(0, 42)), undefined);
  header[4] = 4;
  assert.equal(await inspectLocalMedia(new Blob([header, Buffer.alloc(64)])), undefined);
});

test('reads PCM and floating-point WAVE formats past padded metadata without loading the samples', async () => {
  function chunk(name: string, value: Buffer) {
    const header = Buffer.alloc(8);
    header.write(name); header.writeUInt32LE(value.length, 4);
    return Buffer.concat([header, value, Buffer.alloc(value.length % 2)]);
  }
  function wave(tag: number, bits: number, extended = false, change?: (format: Buffer) => void) {
    const format = Buffer.alloc(extended ? 40 : 16);
    format.writeUInt16LE(extended ? 0xfffe : tag); format.writeUInt16LE(2, 2);
    format.writeUInt32LE(48000, 4); format.writeUInt32LE(48000 * 2 * bits / 8, 8);
    format.writeUInt16LE(2 * bits / 8, 12); format.writeUInt16LE(bits, 14);
    if (extended) {
      format.writeUInt16LE(22, 16); format.writeUInt16LE(bits, 18);
      format.writeUInt32LE(tag, 24); Buffer.from('00001000800000aa00389b71', 'hex').copy(format, 28);
    }
    change?.(format);
    return new Blob([chunk('RIFF', Buffer.concat([Buffer.from('WAVE'), chunk('JUNK', Buffer.alloc(65537)),
      chunk('fmt ', format), chunk('data', Buffer.alloc(9600))]))]);
  }
  for (const [tag, bits, extended] of [[1, 16, false], [1, 24, true], [3, 32, false], [3, 64, true]] as const) {
    const file = wave(tag, bits, extended);
    let read = 0;
    const counted = { size: file.size, slice(start: number, end: number) { read += end - start; return file.slice(start, end); } } as Blob;
    assert.deepEqual(await inspectLocalMedia(counted), { hasAudio: true, audioTrackCount: 1, contentType: 'audio/wav' });
    assert.ok(read <= 80);
  }
  assert.equal(await inspectLocalMedia(wave(2, 16)), undefined);
  assert.equal(await inspectLocalMedia(wave(1, 24, true, format => { format[39] = 0; })), undefined);
  assert.equal(await inspectLocalMedia(wave(1, 16, false, format => { format.writeUInt16LE(1, 12); })), undefined);
  assert.equal(await inspectLocalMedia(wave(1, 16).slice(0, -1)), undefined);
});

test('reads RF64 and BW64 lengths beyond 4 GiB without reading metadata payloads or audio', async () => {
  const metadataSize = 0x1_0000_0001, dataSize = 0x1_0000_0004;
  const prefix = Buffer.alloc(92), data = Buffer.alloc(8);
  const dataOffset = prefix.length + metadataSize + 1, total = dataOffset + data.length + dataSize;
  prefix.writeUInt32LE(0xffffffff, 4); prefix.write('WAVEds64', 8);
  prefix.writeUInt32LE(40, 16); prefix.writeBigUInt64LE(BigInt(total - 8), 20);
  prefix.writeBigUInt64LE(BigInt(dataSize), 28); prefix.writeUInt32LE(1, 44);
  prefix.write('JUNK', 48); prefix.writeBigUInt64LE(BigInt(metadataSize), 52);
  prefix.write('fmt ', 60); prefix.writeUInt32LE(16, 64);
  prefix.writeUInt16LE(1, 68); prefix.writeUInt16LE(1, 70);
  prefix.writeUInt32LE(48000, 72); prefix.writeUInt32LE(96000, 76);
  prefix.writeUInt16LE(2, 80); prefix.writeUInt16LE(16, 82);
  prefix.write('JUNK', 84); prefix.writeUInt32LE(0xffffffff, 88);
  data.write('data'); data.writeUInt32LE(0xffffffff, 4);
  let bytesRead = 0;
  const file = { size: total, slice(start: number, end: number) {
    bytesRead += end - start;
    if (start >= 0 && end <= prefix.length) return new Blob([prefix.subarray(start, end)]);
    if (start === dataOffset && end === dataOffset + 8) return new Blob([data]);
    throw Error('Read outside a header at ' + start);
  } } as Blob;
  for (const magic of ['RF64', 'BW64']) {
    prefix.write(magic, 0); bytesRead = 0;
    assert.deepEqual(await inspectLocalMedia(file), { hasAudio: true, audioTrackCount: 1, contentType: 'audio/wav' });
    assert.ok(bytesRead <= 104);
  }
  assert.equal(await inspectLocalMedia(new Blob([prefix])), undefined);
  prefix.writeUInt32LE(2, 44); // Truncated ds64 table.
  assert.equal(await inspectLocalMedia(file), undefined);
  prefix.writeUInt32LE(1, 44); prefix.write('bext', 48); // The oversized JUNK chunk has no length.
  assert.equal(await inspectLocalMedia(file), undefined);
  prefix.write('JUNK', 48); prefix.writeBigUInt64LE(1n << 54n, 28);
  assert.equal(await inspectLocalMedia(file), undefined);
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

test('identifies aligned ADTS AAC frames with bounded reads even after a large ID3 tag', async () => {
  function frame(size: number, flags = 0xf1) {
    const bytes = Buffer.alloc(size);
    // AAC LC, 44.1 kHz, stereo. The 13-bit frame size includes the header.
    bytes.set([0xff, flags, 0x50, 0x80 | (size >> 11), (size >> 3) & 255, ((size & 7) << 5) | 31, 0xfc]);
    return bytes;
  }
  const first = frame(8191), second = frame(29, 0xf0);
  second[2]! |= 2; // Private bit and CRC protection may change between frames.
  const expected = { hasAudio: true, audioTrackCount: 1, contentType: 'audio/aac' };
  assert.deepEqual(await inspectLocalMedia(new Blob([first, second])), expected);
  const tag = Buffer.from([0x49, 0x44, 0x33, 4, 0, 0, 4, 0, 0, 0]);
  const offset = 10 + 4 * 128 ** 3;
  const reads: number[][] = [];
  const tagged = { size: offset + first.length + second.length, slice(start: number, end: number) {
    reads.push([start, end]);
    if (!start) return new Blob([tag, Buffer.alloc(2)]);
    const bytes = start === offset ? first : second;
    return new Blob([bytes.subarray(0, end - start)]);
  } } as Blob;
  assert.deepEqual(await inspectLocalMedia(tagged), expected);
  assert.deepEqual(reads, [[0, 12], [offset, offset + 8], [offset + 8191, offset + 8198]]);
  assert.deepEqual(await inspectLocalMedia(new Blob([frame(35, 0xf9), frame(22, 0xf8)])), expected);
  assert.equal(await inspectLocalMedia(new Blob([first, second.subarray(0, -1)])), undefined);
  for (const [index, value] of [[0, 0xfe], [1, 0xf3], [1, 0xf9], [2, 0x90], [2, 0x54], [3, 0x40]] as const) {
    const different = Buffer.from(second);
    different[index] = value;
    assert.equal(await inspectLocalMedia(new Blob([first, different])), undefined);
  }
  const protectedBlocks = frame(14, 0xf0), reservedRate = frame(20), reservedProfile = frame(20, 0xf9);
  protectedBlocks[6]! |= 1;
  reservedRate[2] = 0x7c;
  reservedProfile[2] = 0xd0;
  for (const invalid of [frame(7), frame(9, 0xf0), protectedBlocks, reservedRate, reservedProfile]) {
    assert.equal(await inspectLocalMedia(new Blob([invalid, invalid])), undefined);
  }
});
