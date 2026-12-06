import assert from 'node:assert/strict';
import test from 'node:test';
import { inspectLocalMedia } from '../../packages/libmedia-custom/src/local-media.ts';

function block(type: number, body: Buffer) {
  const header = Buffer.alloc(4);
  header[0] = type; header.writeUIntBE(body.length, 1, 3);
  return Buffer.concat([header, body]);
}
function length(value: number) {
  const result = Buffer.alloc(4);
  result.writeUInt32LE(value);
  return result;
}
const streamInfo = Buffer.concat([Buffer.from('fLaC'), block(0, Buffer.alloc(34))]);

test('reads mixed-case FLAC chapter fields without loading picture blocks, the vendor, or base64 covers', async () => {
  const picture = Buffer.alloc(2 * 1024 * 1024);
  const fields = [Buffer.from('chapter002Name=第二章'), Buffer.concat([Buffer.from('METADATA_BLOCK_PICTURE='), picture]),
    Buffer.from('CHAPTER002=01:00:01.125'), Buffer.from('CHAPTER001NAME=Après la pluie'),
    Buffer.from('CHAPTER003=01:00:02.5'), Buffer.from('CHAPTER004=00:65:00'), Buffer.from('CHAPTER001=00:00:00.000')];
  const comments = Buffer.concat([length(picture.length), picture, length(fields.length),
    ...fields.flatMap(field => [length(field.length), field])]);
  const source = new Blob([streamInfo, block(6, picture), block(0x84, comments), Buffer.from([0xff, 0xf8])]);
  let bytes = 0;
  const file = { size: source.size, slice(start: number, end: number) {
    bytes += end - start;
    return source.slice(start, end);
  } } as Blob;
  assert.deepEqual(await inspectLocalMedia(file), { contentType: 'audio/flac', hasAudio: true, audioTrackCount: 1,
    chapters: [{ start: 0, title: 'Après la pluie' }, { start: 3601.125, title: '第二章' }, { start: 3602.5, title: '' }] });
  assert.ok(bytes < 512, 'chapter lookup read an unrelated metadata payload');
});

test('malformed FLAC metadata preserves the direct audio route', async () => {
  for (const comments of [length(10000), Buffer.concat([length(0), length(4097)]),
    Buffer.concat([length(0), length(1), length(60), Buffer.from('CHAPTER001=')])]) {
    assert.deepEqual(await inspectLocalMedia(new Blob([streamInfo, block(0x84, comments), Buffer.alloc(4)])),
      { contentType: 'audio/flac', hasAudio: true, audioTrackCount: 1 });
  }
});
