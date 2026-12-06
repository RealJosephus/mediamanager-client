import assert from 'node:assert/strict';
import test from 'node:test';
import { chapterTitleAt } from '../../packages/libmedia-custom/src/chapters.ts';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';

function sizeBytes(value: number, version: number) {
  const bytes = Buffer.alloc(4);
  if (version === 3) bytes.writeUInt32BE(value);
  else for (let i = 3; i >= 0; i--) { bytes[i] = value % 128; value = Math.floor(value / 128); }
  return bytes;
}

function frame(version: number, id: string, data: Buffer, flags = 0) {
  return Buffer.concat([Buffer.from(id), sizeBytes(data.length, version), Buffer.from([0, flags]), data]);
}

function chapter(id: string, start: number, end: number, ...subframes: Buffer[]) {
  const times = Buffer.alloc(16, 0xff);
  times.writeUInt32BE(start); times.writeUInt32BE(end, 4);
  return Buffer.concat([Buffer.from(id + '\0'), times, ...subframes]);
}

function recording(version: number, flags: number, body: Buffer) {
  const audio = Buffer.alloc(417);
  audio.set([0xff, 0xfb, 0x90, 0x64]);
  const tag = Buffer.concat([Buffer.from([0x49, 0x44, 0x33, version, 0, flags]), sizeBytes(body.length, 4), body]);
  return new Blob([tag,
    ...(flags & 0x10 ? [Buffer.concat([Buffer.from([0x33, 0x44, 0x49, version, 0, flags]), sizeBytes(body.length, 4)])] : []),
    audio, audio]);
}

function unsynchronised(bytes: Buffer) {
  const result: number[] = [];
  for (const [i, byte] of bytes.entries()) {
    result.push(byte);
    if (byte === 0xff && (i + 1 === bytes.length || bytes[i + 1] === 0 || bytes[i + 1]! >= 0xe0)) result.push(0);
  }
  return Buffer.from(result);
}

test('leading ID3 chapters follow the verified ADTS or FLAC audio payload', async () => {
  const body = frame(3, 'CHAP', chapter('one', 250, 2000, frame(3, 'TIT2', Buffer.from('\x03Opening'))));
  const tag = recording(3, 0, body).slice(0, 10 + body.length);
  const aac = Buffer.from([0xff, 0xf1, 0x50, 0x80, 1, 0x1f, 0xfc, 0]);
  const flac = Buffer.concat([Buffer.from('fLaC'), Buffer.from([0x80, 0, 0, 34]), Buffer.alloc(34), Buffer.from([0xff, 0xf8])]);
  for (const [contentType, audio] of [['audio/aac', Buffer.concat([aac, aac])], ['audio/flac', flac]] as const) {
    assert.deepEqual(await inspectLocalMedia(new Blob([tag, audio])), { contentType, hasAudio: true, audioTrackCount: 1,
      chapters: [{ start: 0.25, end: 2, title: 'Opening' }] });
  }
});

test('reads nested and overlapping ID3 chapters while seeking past cover art in both tag versions', async () => {
  for (const version of [3, 4]) {
    const cover = frame(version, 'APIC', Buffer.alloc(2 * 1024 * 1024));
    const extended = version === 3 ? Buffer.concat([sizeBytes(6, 3), Buffer.alloc(6)]) : Buffer.from([0, 0, 0, 6, 1, 0]);
    const title = version === 3 ? Buffer.from('\u0000Après\0', 'latin1') : Buffer.from('\u0003Après\0');
    const outer = frame(version, 'CHAP', chapter('outer', 500, 14000, cover, frame(version, 'TIT2', title)));
    const inner = frame(version, 'CHAP', chapter('inner', 3000, 6812, frame(version, 'TIT2',
      Buffer.concat([Buffer.from([1, 0xfe, 0xff]), Buffer.from('第二章\0', 'utf16le').swap16()]))));
    const source = recording(version, version === 3 ? 0x40 : 0x50, Buffer.concat([extended, cover, inner, outer]));
    let read = 0;
    const file = { size: source.size, slice(start: number, end: number) {
      read += end - start;
      assert.ok(read < 512, 'chapter lookup read an image payload');
      return source.slice(start, end);
    } } as Blob;
    const probe = await inspectLocalMedia(file);
    assert.equal(probe?.contentType, 'audio/mpeg');
    assert.deepEqual(probe.chapters, [
      { start: 0.5, end: 14, title: 'Après' }, { start: 3, end: 6.812, title: '第二章' },
    ]);
    assert.equal(chapterTitleAt(probe.chapters, 0), undefined);
    assert.equal(chapterTitleAt(probe.chapters, 2), 'Après');
    assert.equal(chapterTitleAt(probe.chapters, 6.811), '第二章');
    assert.equal(chapterTitleAt(probe.chapters, 6.812), 'Après');
    assert.equal(chapterTitleAt(probe.chapters, 14), undefined);
  }
});

test('decodes escaped chapter payloads and keeps malformed metadata optional for direct playback', async () => {
  for (const version of [3, 4]) {
    const title = frame(version, 'TIT2', Buffer.concat([Buffer.from([1, 0xff, 0xfe]), Buffer.from('Résumé', 'utf16le')]));
    const body = chapter('part', 120, 4200, title);
    const bytes = version === 3 ? unsynchronised(frame(3, 'CHAP', body))
      : frame(4, 'CHAP', unsynchronised(Buffer.concat([Buffer.from([7]), sizeBytes(body.length, 4), body])), 0x43);
    const result = await inspectLocalMedia(recording(version, version === 3 ? 0x80 : 0, bytes));
    assert.deepEqual(result?.chapters, [{ start: 0.12, end: 4.2, title: 'Résumé' }]);
    for (const invalid of [bytes.subarray(0, 11), frame(version, 'CHAP', Buffer.alloc(22, 1)),
      frame(version, 'CHAP', body, version === 3 ? 0x40 : 0x04)]) {
      assert.deepEqual(await inspectLocalMedia(recording(version, 0, invalid)),
        { contentType: 'audio/mpeg', hasAudio: true, audioTrackCount: 1 });
    }
  }
});
